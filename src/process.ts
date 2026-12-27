import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname, delimiter } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const OUTPUT_LIMIT = 64_000;
const TERMINATION_MS = 2_000;

export type CommandResult = {
  code: number | null;
  output: string;
  /** Процесс остановлен по времени или вместе с этапом. */
  stopped: boolean;
};
export type CommandOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
};

const groups = new Set<number>();

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // Отрицательный pid адресует всю группу: vitest и серверы, запущенные тестами.
    process.kill(-pid, signal);
  } catch {
    // Группа уже завершилась.
  }
}

process.on("exit", () => {
  for (const pid of groups) killGroup(pid, "SIGKILL");
});

/** Прерывание программы проходит через `exit`, где завершаются дочерние процессы. */
export function exitOnSignals(): void {
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));
}

/** Окружение команд приложения. Ключи и личные настройки в него не попадают. */
export function applicationEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    // Приложению нужен тот же Node 26, на котором работает агент.
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    HOME: home,
    TMPDIR: home,
    LANG: "C.UTF-8",
    CI: "true",
    NO_COLOR: "1",
  };
}

/** Запускает команду отдельной группой процессов и не оставляет её потомков. */
export async function runCommand(
  command: string,
  args: string[],
  { cwd, env, timeoutMs = 120_000, signal }: CommandOptions,
): Promise<CommandResult> {
  const limit = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  if (limit.aborted) return { code: null, output: "", stopped: true };

  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-OUTPUT_LIMIT);
    });
  }
  const closed = once(child, "close").catch(() => undefined);
  const { pid } = child;
  if (pid === undefined) {
    const [error] = (await once(child, "error")) as [Error];
    return { code: null, output: error.message, stopped: false };
  }

  groups.add(pid);
  let killTimer: NodeJS.Timeout | undefined;
  const stop = () => {
    killGroup(pid, "SIGTERM");
    killTimer = setTimeout(() => killGroup(pid, "SIGKILL"), TERMINATION_MS);
  };
  limit.addEventListener("abort", stop, { once: true });
  const [code] = (await once(child, "exit")) as [number | null];
  const stopped = limit.aborted;
  limit.removeEventListener("abort", stop);
  clearTimeout(killTimer);
  killGroup(pid, "SIGKILL");
  groups.delete(pid);
  // Поток вывода закрывается после завершения потомков, остаток ждём недолго.
  await Promise.race([closed, sleep(1_000)]);
  return { code, output, stopped };
}

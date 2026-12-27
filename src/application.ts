import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { CodeError } from "./domain.ts";
import { applicationEnvironment, runCommand, type CommandResult } from "./process.ts";
import type { Workspace } from "./repository.ts";

export type Checks = { passed: boolean; output: string };
export type Regression = {
  failedOnBase: boolean;
  failedTests: number;
  runtimeErrors: number;
  testFiles: string[];
  output: string;
};

const MAX_OUTPUT = 8_000;
const TEST_FILE = /^tests\/.+\.test\.ts$/;
const IMPORT_FAILURE =
  /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find module|Failed to resolve import|does not provide an export|Transform failed/;

const vitestReport = z.object({
  // Vitest 5.1 этого поля не пишет, поэтому наборы без тестов считаются отдельно.
  numRuntimeErrorTestSuites: z.number().optional(),
  testResults: z.array(
    z.object({
      status: z.string(),
      message: z.string().optional(),
      assertionResults: z.array(
        z.object({
          title: z.string().optional(),
          status: z.string(),
          failureMessages: z.array(z.string()).nullish(),
        }),
      ),
    }),
  ),
});

/** Разбирает отчёт Vitest: упал ли сам тест, а не его загрузка. */
export function readRegression(report: unknown, exitCode: number | null) {
  const parsed = vitestReport.safeParse(report);
  if (!parsed.success)
    return { failedOnBase: false, failedTests: 0, runtimeErrors: 1, messages: [] };
  const { testResults, numRuntimeErrorTestSuites = 0 } = parsed.data;
  const failed = testResults
    .flatMap((suite) => suite.assertionResults)
    .filter((item) => item.status === "failed");
  const broken = testResults.filter(
    (suite) =>
      suite.status === "failed" && !suite.assertionResults.some((item) => item.status === "failed"),
  );
  const messages = [
    ...failed.map((item) => `${item.title ?? ""}: ${(item.failureMessages ?? []).join("\n")}`),
    ...broken.map((suite) => suite.message ?? ""),
  ];
  const importFailures = failed.filter((item) =>
    (item.failureMessages ?? []).some((message) => IMPORT_FAILURE.test(message)),
  );
  const runtimeErrors = Math.max(numRuntimeErrorTestSuites, broken.length) + importFailures.length;
  return {
    failedOnBase: exitCode !== null && exitCode !== 0 && failed.length > 0 && runtimeErrors === 0,
    failedTests: failed.length,
    runtimeErrors,
    messages,
  };
}

export const testFilesOf = (paths: string[]) => paths.filter((path) => TEST_FILE.test(path));

/** Команды приложения в рабочей копии: установка, проверки и запуск новых тестов. */
export class Application {
  readonly #workspace: Workspace;
  #installed: Promise<void> | undefined;

  constructor(workspace: Workspace) {
    this.#workspace = workspace;
  }

  /** Пути компьютера не нужны модели и не должны попасть в issue или PR. */
  #relative(output: string): string {
    const { root, home } = this.#workspace;
    return output.replaceAll(`${root}/`, "").replaceAll(root, ".").replaceAll(home, "~");
  }

  #run(command: string, args: string[], signal?: AbortSignal): Promise<CommandResult> {
    const { root, home } = this.#workspace;
    return runCommand(command, args, { cwd: root, env: applicationEnvironment(home), signal });
  }

  /** Ставит зависимости один раз. Скрипты пакетов не выполняются, сеть не обязательна. */
  install(signal?: AbortSignal): Promise<void> {
    this.#installed ??= this.#install(signal);
    return this.#installed;
  }

  async #install(signal?: AbortSignal): Promise<void> {
    const store = resolve(process.env.APP_PNPM_STORE ?? "var/pnpm-store");
    const args = ["install", "--frozen-lockfile", "--ignore-scripts", "--prefer-offline"];
    // Проверка возраста пакетов ходит в сеть. Суммы из lock-файла сверяются в любом случае.
    args.push("--config.trustLockfile=true", "--store-dir", store);
    const { code, output } = await this.#run("pnpm", args, signal);
    if (code !== 0) throw new CodeError("APPLICATION_SETUP_FAILED", output.slice(-2_000));
  }

  /** Форматирует изменённые файлы, чтобы линтер проверял смысл, а не отступы. */
  async format(signal?: AbortSignal): Promise<void> {
    const paths = Object.keys(await this.#workspace.changedFiles());
    // Ошибка синтаксиса здесь не важна, её покажут тесты и линтер.
    if (paths.length > 0) await this.#run("pnpm", ["exec", "oxfmt", ...paths], signal);
  }

  /** `make test`, затем `make lint` до первой неудачи. */
  async runChecks(signal?: AbortSignal): Promise<Checks> {
    await this.install(signal);
    await this.format(signal);
    let output = "";
    for (const target of ["test", "lint"]) {
      const result = await this.#run("make", [target], signal);
      const note = result.stopped ? "\nОстановлено по времени" : "";
      output += `$ make ${target}\n${this.#relative(result.output).slice(-MAX_OUTPUT)}${note}\n`;
      if (result.code !== 0) return { passed: false, output };
    }
    return { passed: true, output };
  }

  /** Запускает новые тесты на исходных src и public. Кандидат затем восстанавливается. */
  async checkRegression(testFiles: string[], signal?: AbortSignal): Promise<Regression> {
    await this.install(signal);
    const reportPath = join(this.#workspace.home, "vitest-report.json");
    await rm(reportPath, { force: true });
    const args = ["exec", "vitest", "run", ...testFiles, "--reporter=json"];
    const result = await this.#workspace.withBaseSources(() =>
      this.#run("pnpm", [...args, `--outputFile=${reportPath}`], signal),
    );
    const report: unknown = await readFile(reportPath, "utf8")
      .then((text) => JSON.parse(text))
      .catch(() => undefined);
    const { messages, ...outcome } = readRegression(report, result.stopped ? null : result.code);
    const output = this.#relative([...messages, result.output].join("\n")).slice(0, MAX_OUTPUT);
    return { ...outcome, testFiles, output };
  }
}

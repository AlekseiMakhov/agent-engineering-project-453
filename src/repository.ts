import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { CodeError, type SdkEvent } from "./domain.ts";

const run = promisify(execFile);

export const repositorySchema = z.union([
  z.object({ files: z.record(z.string(), z.string()), ref: z.string().optional() }),
  z.object({ url: z.string().min(1), ref: z.string().optional() }),
]);
export type Repository = z.infer<typeof repositorySchema>;

/** Имя вида OWNER/NAME, чтобы запуски с GitHub и без него делили одно состояние. */
export function repositoryName(repository: Repository): string {
  if (!("url" in repository)) return "files";
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(repository.url);
  return match?.[1] ?? repository.url;
}

export type Workspace = { root: string; baseSha: string; remove(): Promise<void> };

/** Git получает только PATH: ключи модели, токен и личные настройки ему не видны. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    timeout: 120_000,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "file:https",
    },
  });
  return stdout.trim();
}

function assertFilePath(path: string): void {
  const parts = path.split("/");
  const denied = parts.some(
    (part) =>
      ["", ".", "..", ".git", "node_modules"].includes(part.toLowerCase()) ||
      part.toLowerCase().startsWith(".env"),
  );
  if (denied || path.includes("\\") || path.includes("\0")) {
    throw new CodeError("PATH_DENIED", path);
  }
}

function cloneSource(url: string): string {
  if (URL.canParse(url) && new URL(url).protocol === "https:") {
    const { username, password } = new URL(url);
    if (username || password) throw new CodeError("REPOSITORY_URL_DENIED", "адрес содержит ключ");
    return url;
  }
  const path = resolve(url.replace(/^file:\/\//, ""));
  if (!existsSync(path)) throw new CodeError("REPOSITORY_URL_DENIED", "нужен https или путь");
  return path;
}

async function fromFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    assertFilePath(path);
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await git(root, "init", "--quiet", "--initial-branch=main");
  await git(root, "add", "--all", "--force");
  const author = ["-c", "user.name=incident-agent", "-c", "user.email=agent@localhost"];
  await git(root, ...author, "commit", "--quiet", "--allow-empty", "--message=Base");
}

async function fromUrl(root: string, url: string, ref: string | undefined): Promise<void> {
  const source = cloneSource(url);
  try {
    await git(root, "clone", "--quiet", "--no-checkout", "--", source, ".");
  } catch (error) {
    throw new CodeError("REPOSITORY_UNAVAILABLE", (error as { stderr?: string }).stderr?.trim());
  }
  const revision = `${ref ?? "HEAD"}^{commit}`;
  const sha = await git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", revision)
    // Ревизии нет в репозитории, значит событие пришло от другого кода.
    .catch(() => {
      throw new CodeError("SOURCE_REF_MISMATCH", `ревизия ${ref ?? "HEAD"} не найдена`);
    });
  await git(root, "checkout", "--quiet", "--detach", sha);
}

/** Создаёт отдельную Git-копию приложения и сверяет её ревизию с релизом события. */
export async function createWorkspace(
  repository: Repository,
  event: SdkEvent,
  workRoot: string,
): Promise<Workspace> {
  await mkdir(workRoot, { recursive: true });
  const root = await mkdtemp(join(workRoot, "app-"));
  const remove = () => rm(root, { recursive: true, force: true });
  try {
    if ("files" in repository) {
      if (repository.ref !== undefined && repository.ref !== event.release) {
        throw new CodeError("SOURCE_REF_MISMATCH", "ref не совпал с release события");
      }
      await fromFiles(root, repository.files);
    } else {
      await fromUrl(root, repository.url, repository.ref);
    }
    const baseSha = await git(root, "rev-parse", "HEAD");
    if ("url" in repository && baseSha !== event.release) {
      throw new CodeError("SOURCE_REF_MISMATCH", "SHA копии не совпал с release события");
    }
    return { root, baseSha, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { CodeError } from "./domain.ts";

const identitySchema = z.object({
  repository: z.string(),
  incidentKey: z.string(),
  release: z.string(),
});
export type Identity = z.infer<typeof identitySchema>;

/** Только внешние ссылки. Поля перечислены явно, чтобы в файл не попал ответ API целиком. */
const publicationSchema = z.object({
  issueUrl: z.string(),
  issueNumber: z.int(),
});

const stateSchema = identitySchema.extend({
  stage: z.enum([
    "INVESTIGATING",
    "INVESTIGATED",
    "ISSUE_OPENED",
    "REPAIRING",
    "REGRESSION_CONFIRMED",
    "VERIFIED_LOCAL",
  ]),
  baseSha: z.string(),
  updatedAt: z.string(),
  publication: publicationSchema.optional(),
});
export type State = z.infer<typeof stateSchema>;

/** Пишет JSON через временный файл, чтобы сбой не оставил половину записи. */
export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readState(path: string): Promise<State | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return stateSchema.parse(JSON.parse(text));
  } catch {
    // Файл не перезаписывается: в нём может быть единственная ссылка на прежнюю задачу.
    throw new CodeError("STATE_INVALID", path);
  }
}

/** Состояние одного инцидента: стадия последнего запуска и ссылки на внешние записи. */
export class StateFile {
  readonly #path: string;
  readonly #identity: Identity;
  #publication: State["publication"];

  private constructor(path: string, identity: Identity, publication: State["publication"]) {
    this.#path = path;
    this.#identity = identity;
    this.#publication = publication;
  }

  /** Файл другого репозитория, инцидента или версии приложения не используется. */
  static async open(path: string, identity: Identity): Promise<StateFile> {
    const state = await readState(path);
    const same = (field: keyof Identity) =>
      state?.[field].toLowerCase() === identity[field].toLowerCase();
    if (state && !(["repository", "incidentKey", "release"] as const).every(same)) {
      throw new CodeError("STATE_INPUT_MISMATCH", path);
    }
    return new StateFile(path, identity, state?.publication);
  }

  get publication(): State["publication"] {
    return this.#publication;
  }

  /** Сохраняет стадию. Прежние ссылки остаются, пока их не заменит новая публикация. */
  async save(
    stage: State["stage"],
    baseSha: string,
    publication: State["publication"] = this.#publication,
  ): Promise<void> {
    this.#publication = publication;
    const updatedAt = new Date().toISOString();
    const state = { ...this.#identity, stage, baseSha, updatedAt, publication };
    await writeJson(this.#path, stateSchema.parse(state));
  }
}

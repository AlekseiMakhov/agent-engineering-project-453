import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { CodeError } from "./domain.ts";

const identitySchema = z.object({
  repository: z.string(),
  incidentKey: z.string(),
  release: z.string(),
});
const stateSchema = identitySchema.extend({
  stage: z.string(),
  baseSha: z.string(),
  updatedAt: z.string(),
  publication: z.looseObject({}).optional(),
});
export type Identity = z.infer<typeof identitySchema>;
export type State = z.infer<typeof stateSchema>;

/** Читает прежнее состояние и не даёт смешать в одном файле разные инциденты. */
export async function loadState(path: string, identity: Identity): Promise<State | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const state = stateSchema.parse(JSON.parse(text));
  const same = (Object.keys(identity) as (keyof Identity)[]).every(
    (field) => state[field] === identity[field],
  );
  if (!same) throw new CodeError("STATE_INPUT_MISMATCH", path);
  return state;
}

/** Пишет JSON через временный файл, чтобы сбой не оставил половину записи. */
export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temporary, path);
}

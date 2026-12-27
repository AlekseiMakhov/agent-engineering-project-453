import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { sha256, type Evidence, type SdkEvent } from "./domain.ts";

export type ToolResult =
  | { ok: true; data: unknown; evidence?: Evidence[] }
  | { ok: false; error: string; truncated?: true };

const MAX_LINES = 80;
const MAX_FILE_BYTES = 128_000;
const READABLE_DIRECTORIES = ["src", "public", "tests"];
const READABLE_FILES = ["README.md", "Makefile", "package.json", "tsconfig.json"];

type ToolDefinition = {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string | string[] }>;
    required: string[];
    additionalProperties: false;
  };
};

/** Описания инструментов, которые видит модель. От них считается `toolsHash`. */
export const toolDefinitions: ToolDefinition[] = [
  {
    name: "read_event",
    description: "Возвращает событие ошибки, выбранное для расследования, и его свидетельство.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "list_files",
    description: "Возвращает пути всех файлов приложения, доступных для чтения через read_file.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description:
      `Читает строки файла приложения и возвращает свидетельство. Доступны каталоги ${READABLE_DIRECTORIES.join(", ")} ` +
      `и файлы ${READABLE_FILES.join(", ")}. Путь указывается от корня приложения, например src/server.ts. ` +
      `Границы from и to входят в диапазон, не больше ${MAX_LINES} строк за вызов. При null читаются строки 1-${MAX_LINES}.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        from: { type: ["integer", "null"] },
        to: { type: ["integer", "null"] },
      },
      required: ["path", "from", "to"],
      additionalProperties: false,
    },
  },
];

const readFileArguments = z.object({
  path: z.string(),
  from: z.int().min(1).nullish(),
  to: z.int().min(1).nullish(),
});

const failure = (error: string): ToolResult => ({ ok: false, error });

function isReadable(path: string): boolean {
  if (READABLE_FILES.includes(path)) return true;
  if (path.includes("\\") || path.includes("\0")) return false;
  const [directory, ...rest] = path.split("/");
  return (
    READABLE_DIRECTORIES.includes(directory ?? "") &&
    rest.length > 0 &&
    // Отсекает пустые сегменты, «.», «..», .git и .env.
    rest.every((part) => part !== "" && !part.startsWith(".") && part !== "node_modules")
  );
}

/** Инструменты одного этапа: читают только выбранное событие и рабочую копию приложения. */
export class Toolbox {
  readonly #root: string;
  readonly #event: SdkEvent;
  readonly #outputBytes: number;

  constructor(options: { root: string; event: SdkEvent; outputBytes: number }) {
    this.#root = realpathSync(options.root);
    this.#event = options.event;
    this.#outputBytes = options.outputBytes;
  }

  call(name: string, args: unknown): ToolResult {
    const result = this.#dispatch(name, args);
    if (Buffer.byteLength(JSON.stringify(result)) > this.#outputBytes) {
      return { ok: false, error: "OUTPUT_LIMIT: request a narrower range", truncated: true };
    }
    return result;
  }

  #dispatch(name: string, args: unknown): ToolResult {
    if (name === "read_event") return this.#readEvent();
    if (name === "list_files") return this.#listFiles();
    if (name === "read_file") return this.#readFile(args);
    return failure("TOOL_DENIED");
  }

  #readEvent(): ToolResult {
    const id = `event:${this.#event.event_id}`;
    return {
      ok: true,
      data: this.#event,
      evidence: [{ id, kind: "event", value: this.#event }],
    };
  }

  #listFiles(): ToolResult {
    const paths = READABLE_FILES.filter((path) =>
      lstatSync(join(this.#root, path), { throwIfNoEntry: false })?.isFile(),
    );
    const visit = (directory: string) => {
      const info = lstatSync(join(this.#root, directory), { throwIfNoEntry: false });
      if (!info?.isDirectory()) return;
      for (const entry of readdirSync(join(this.#root, directory), { withFileTypes: true })) {
        const path = `${directory}/${entry.name}`;
        // Ссылка здесь не каталог и не файл, поэтому обход за неё не выходит.
        if (!isReadable(path)) continue;
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile()) paths.push(path);
      }
    };
    for (const directory of READABLE_DIRECTORIES) visit(directory);
    return { ok: true, data: paths.toSorted() };
  }

  #readFile(args: unknown): ToolResult {
    const parsed = readFileArguments.safeParse(args);
    if (!parsed.success) return failure("INVALID_ARGUMENTS");
    const { path } = parsed.data;
    const from = parsed.data.from ?? 1;
    const to = parsed.data.to ?? from + MAX_LINES - 1;
    if (!isReadable(path)) return failure("PATH_DENIED");
    if (to < from) return failure("INVALID_ARGUMENTS");
    if (to - from >= MAX_LINES) return failure("LINE_LIMIT");

    const target = join(this.#root, path);
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info) return failure("FILE_NOT_FOUND");
    // Совпадение с realpath исключает символические ссылки на любом уровне пути.
    if (!info.isFile() || realpathSync(target) !== target) return failure("PATH_DENIED");
    if (info.size > MAX_FILE_BYTES) return failure("FILE_LIMIT");

    const content = readFileSync(target, "utf8");
    const data = { path, from, lines: content.split("\n").slice(from - 1, to) };
    const id = `source:${path}:${from}-${to}:${sha256(content).slice(0, 12)}`;
    return { ok: true, data, evidence: [{ id, kind: "source", value: data }] };
  }
}

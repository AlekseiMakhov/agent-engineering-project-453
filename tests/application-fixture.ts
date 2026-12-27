import { readFileSync } from "node:fs";
import { incidentKey } from "../src/domain.ts";
import { makeEvent, makeReport, readEvent, readSearch } from "./helpers.ts";

const dependency = (name: string) =>
  readFileSync(new URL(`../docker/app-deps/current/${name}`, import.meta.url), "utf8");

/** Маленькое приложение с настоящими зависимостями incident-lab и тем же дефектом поиска. */
export const applicationFiles = {
  "package.json": dependency("package.json"),
  "pnpm-lock.yaml": dependency("pnpm-lock.yaml"),
  Makefile: "test:\n\tpnpm exec vitest run\nlint:\n\tpnpm exec oxfmt --check src tests public\n",
  "README.md": "# Магазин\n\nПоиск находит товар по части названия.\n",
  "public/api.js":
    "export function searchUrl(term) {\n  return `/api/search?query=${encodeURIComponent(term)}`;\n}\n",
  "src/telemetry.ts": "export const telemetry = true;\n",
  "src/search.ts":
    'const names = ["Книга", "Блокнот"];\n\nexport function searchProducts(params: URLSearchParams) {\n  const query = params.get("q");\n  if (query === null) throw new Error("Missing required search parameter q");\n  return names.filter((name) => name.includes(query));\n}\n',
  "tests/existing.test.ts":
    'import { expect, test } from "vitest";\nimport { searchProducts } from "../src/search.ts";\n\ntest("finds a product", () => {\n  expect(searchProducts(new URLSearchParams("q=Кни"))).toEqual(["Книга"]);\n});\n',
};

const imports =
  'import { expect, test } from "vitest";\nimport { searchUrl } from "../public/api.js";\nimport { searchProducts } from "../src/search.ts";\n';

/** Намеренно не отформатирован: форматирование берёт на себя workflow. */
export const regressionTest = `${imports}test("client search reaches the server", () => {
    const url = new URL(searchUrl("Блок"), 'http://localhost')
    expect(searchProducts(url.searchParams)).toEqual(["Блокнот"])
})\n`;
export const testImports = imports;
export const fixedApi = applicationFiles["public/api.js"].replace("?query=", "?q=");

export const write = (path: string, content: string) => ({
  id: `write-${path}`,
  name: "write_file",
  arguments: { path, content },
});

/** Расследование, затем вызовы этапа исправления и его отчёт. */
export function makeRepairInput(calls: object[], overrides = {}) {
  const report = makeReport(undefined, { incidentKey: incidentKey(makeEvent()) });
  return {
    phase: "repair",
    repository: { files: applicationFiles },
    event: makeEvent(),
    model: {
      provider: "scripted",
      replies: [
        { calls: [readEvent, readSearch] },
        { report },
        ...(calls.length > 0 ? [{ calls }] : []),
        { report },
      ],
    },
    ...overrides,
  };
}

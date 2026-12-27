import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Toolbox, type ToolResult } from "../src/tools.ts";
import { files, makeEvent, temporaryDirectory, writeFiles } from "./helpers.ts";

function makeToolbox(t: TestContext, extra: Record<string, string> = {}, outputBytes = 26_000) {
  const root = temporaryDirectory(t);
  writeFiles(root, { ...files, ...extra });
  return { root, toolbox: new Toolbox({ root, event: makeEvent(), outputBytes }) };
}
const errorOf = (result: ToolResult) => (result.ok ? "OK" : result.error);

test("read_event возвращает событие и его свидетельство", (t) => {
  const event = makeEvent();
  assert.deepEqual(makeToolbox(t).toolbox.call("read_event", {}), {
    ok: true,
    data: event,
    evidence: [{ id: "event:e1", kind: "event", value: event }],
  });
});

test("read_file возвращает диапазон, а в id стоят границы запроса", (t) => {
  const { toolbox } = makeToolbox(t);
  const result = toolbox.call("read_file", { path: "public/api.js", from: 1, to: 1 });
  assert.ok(result.ok);
  assert.deepEqual(result.data, {
    path: "public/api.js",
    from: 1,
    lines: ["export function searchUrl(term) {"],
  });
  const whole = toolbox.call("read_file", { path: "public/api.js", from: null, to: null });
  assert.ok(whole.ok);
  assert.match(whole.evidence![0]!.id, /^source:public\/api\.js:1-80:[\da-f]{12}$/);
});

test("id исходника одинаков в разных копиях и меняется вместе с файлом", (t) => {
  const idOf = (extra = {}) => {
    const result = makeToolbox(t, extra).toolbox.call("read_file", { path: "src/search.ts" });
    assert.ok(result.ok);
    return result.evidence![0]!.id;
  };
  assert.equal(idOf(), idOf());
  assert.notEqual(idOf(), idOf({ "src/search.ts": "export {};\n" }));
});

test("диапазон длиннее 80 строк отклоняется", (t) => {
  const { toolbox } = makeToolbox(t);
  const read = (from: number, to: number) =>
    errorOf(toolbox.call("read_file", { path: "README.md", from, to }));
  assert.equal(read(1, 80), "OK");
  assert.equal(read(1, 81), "LINE_LIMIT");
  assert.equal(read(5, 4), "INVALID_ARGUMENTS");
  assert.equal(read(0, 4), "INVALID_ARGUMENTS");
});

test("пути вне разрешённых каталогов отклоняются", (t) => {
  const secret = temporaryDirectory(t);
  writeFiles(secret, { "key.txt": "secret" });
  const { root, toolbox } = makeToolbox(t, { ".env": "KEY=1", "src/.env": "KEY=1", "a.txt": "" });
  symlinkSync(join(secret, "key.txt"), join(root, "src/link.ts"));
  symlinkSync(secret, join(root, "src/linked"));
  const denied = [
    "../key.txt",
    "src/../.env",
    "src/.env",
    "src//search.ts",
    "/etc/passwd",
    ".env",
    ".git/config",
    "a.txt",
    "src",
    "src/link.ts",
    "src/linked/key.txt",
    "src/node_modules/x.js",
    "src\\search.ts",
  ];
  for (const path of denied) {
    assert.equal(errorOf(toolbox.call("read_file", { path })), "PATH_DENIED", path);
  }
  assert.equal(errorOf(toolbox.call("read_file", { path: "src/none.ts" })), "FILE_NOT_FOUND");
});

test("большой файл, большой ответ и чужой инструмент отклоняются", (t) => {
  const large = makeToolbox(t, { "src/large.ts": "x".repeat(128_001) }).toolbox;
  assert.equal(errorOf(large.call("read_file", { path: "src/large.ts" })), "FILE_LIMIT");
  assert.equal(errorOf(large.call("write_file", { path: "src/a.ts", content: "" })), "TOOL_DENIED");
  const narrow = makeToolbox(t, {}, 100).toolbox;
  assert.deepEqual(narrow.call("read_event", {}), {
    ok: false,
    error: "OUTPUT_LIMIT: request a narrower range",
    truncated: true,
  });
});

test("list_files показывает только читаемые файлы приложения", (t) => {
  const outside = temporaryDirectory(t);
  writeFiles(outside, { "key.ts": "secret" });
  const { root, toolbox } = makeToolbox(t, {
    "src/deep/a.ts": "",
    "tests/a.test.ts": "",
    "src/.env": "KEY=1",
    "src/node_modules/x.js": "",
    ".git/config": "",
    ".github/workflows/check.yml": "",
    Dockerfile: "",
  });
  symlinkSync(outside, join(root, "src/linked"));
  symlinkSync(join(outside, "key.ts"), join(root, "src/link.ts"));
  const result = toolbox.call("list_files", {});
  assert.deepEqual(result, {
    ok: true,
    data: ["README.md", "public/api.js", "src/deep/a.ts", "src/search.ts", "tests/a.test.ts"],
  });
  for (const path of result.ok ? (result.data as string[]) : []) {
    assert.equal(errorOf(toolbox.call("read_file", { path })), "OK", path);
  }
});

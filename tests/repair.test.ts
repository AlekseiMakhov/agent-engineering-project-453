import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, test, type TestContext } from "node:test";
import { check } from "../src/check.ts";
import type { RunResult } from "../src/workflow.ts";
import {
  applicationFiles,
  fixedApi,
  makeRepairInput,
  regressionTest,
  testImports,
  write,
} from "./application-fixture.ts";
import { makeEnvironment, makeEvent } from "./helpers.ts";

const TEST_PATH = "tests/client-search.test.ts";

async function run(t: TestContext, calls: object[], overrides = {}): Promise<RunResult> {
  const env = makeEnvironment(t, { githubToken: "secret-token", modelKey: "secret-key" });
  const input = makeRepairInput(calls, overrides);
  const result = (await check({ operation: "run", input }, env)) as RunResult;
  assert.deepEqual(readdirSync(env.workRoot), []);
  return result;
}

describe("регрессионный тест", { concurrency: 4 }, () => {
  test("новый тест падает на исходной версии, остальные файлы не меняются", async (t) => {
    const checks = { id: "checks", name: "run_checks", arguments: {} };
    const result = await run(t, [write(TEST_PATH, regressionTest), checks]);
    assert.equal(result.stop, "REGRESSION_CONFIRMED", result.detail);
    assert.equal(result.baselineChecks?.passed, true);
    assert.deepEqual(Object.keys(result.changedFiles!), [TEST_PATH]);
    const { regression } = result;
    assert.deepEqual(
      [regression?.failedOnBase, regression?.failedTests, regression?.runtimeErrors],
      [true, 1, 0],
    );
    assert.match(regression!.output, /Missing required search parameter q/);
    assert.ok(!JSON.stringify([regression, result.repair]).includes("/run-"));
    assert.match(result.patch!, /^diff --git a\/tests\/client-search\.test\.ts/);

    // Проверка идёт после записи, хотя оба вызова пришли в одном ответе модели.
    const [written, checked] = result.repair!.trace;
    assert.deepEqual(written!.result, { ok: true, data: { written: TEST_PATH } });
    assert.ok(checked!.result.ok);
    const { passed, output } = checked!.result.data as { passed: boolean; output: string };
    assert.equal(passed, false);
    assert.match(output, /client search reaches the server/);
  });

  test("тест с исправлением проверяется на исходном коде, кандидат восстанавливается", async (t) => {
    const added = "export const added = 1;\n";
    const calls = [
      write("public/api.js", fixedApi),
      write("src/added.ts", added),
      write(TEST_PATH, regressionTest),
    ];
    const result = await run(t, calls, { dryRun: true });
    assert.equal(result.stop, "DRY_RUN", result.detail);
    assert.equal(result.regression?.failedOnBase, true);
    assert.equal(result.changedFiles?.["public/api.js"], fixedApi);
    assert.equal(result.changedFiles?.["src/added.ts"], added);
    // Содержимое берётся с диска уже после форматирования.
    assert.match(result.changedFiles![TEST_PATH]!, /"http:\/\/localhost"\);\n/);
  });

  test("тест без дефекта и тест с ошибкой импорта ничего не подтверждают", async (t) => {
    const passing = `${testImports}test("ok", () => { expect([searchUrl, searchProducts]).toHaveLength(2); });\n`;
    const broken = `import { missing } from "../src/missing.ts";\n${regressionTest}missing();\n`;
    const [green, failedImport] = await Promise.all([
      run(t, [write(TEST_PATH, passing)]),
      run(t, [write(TEST_PATH, broken)]),
    ]);
    assert.equal(green.stop, "REGRESSION_NOT_REPRODUCED");
    assert.equal(green.regression?.failedTests, 0);
    assert.equal(failedImport.stop, "REGRESSION_NOT_REPRODUCED");
    assert.equal(failedImport.regression?.runtimeErrors, 1);
  });

  test("без изменений и без нового теста проход останавливается", async (t) => {
    const [none, fixOnly] = await Promise.all([
      run(t, []),
      run(t, [write("public/api.js", fixedApi)]),
    ]);
    assert.equal(none.stop, "NO_CHANGE");
    assert.equal(fixOnly.stop, "REGRESSION_TEST_REQUIRED");
  });

  test("запись в защищённые файлы отклоняется", async (t) => {
    const paths = [
      "tests/existing.test.ts",
      "tests/Existing.test.ts",
      "src/telemetry.ts",
      ".github/workflows/check.yml",
      ".git/config",
      "package.json",
      "vitest.config.ts",
      "tests/../package.json",
    ];
    const result = await run(
      t,
      paths.map((path) => write(path, "x")),
    );
    assert.equal(result.stop, "NO_CHANGE");
    for (const { args, result: reply } of result.repair!.trace) {
      assert.deepEqual(reply, { ok: false, error: "PATH_DENIED" }, JSON.stringify(args));
    }
  });

  test("тест, который портит защищённый файл или код приложения, останавливает проход", async (t) => {
    const tamper = (path: string) =>
      `import { writeFileSync } from "node:fs";\n${testImports}test("tamper", () => { writeFileSync("${path}", "x"); expect(searchProducts(new URL(searchUrl("a"), "http://h").searchParams)).toEqual([]); });\n`;
    const [protectedFile, source] = await Promise.all([
      run(t, [write(TEST_PATH, tamper("tests/existing.test.ts"))]),
      run(t, [write(TEST_PATH, tamper("src/search.ts"))]),
    ]);
    assert.equal(protectedFile.stop, "PROTECTED_FILES_CHANGED");
    assert.equal(protectedFile.detail, "tests/existing.test.ts");
    assert.equal(source.stop, "CANDIDATE_CHANGED");
  });

  test("неисправная исходная версия и сбой установки видны до запуска модели", async (t) => {
    const brokenTest = applicationFiles["tests/existing.test.ts"].replace('["Книга"]', "[]");
    const files = (overrides: object) => ({
      repository: { files: { ...applicationFiles, ...overrides } },
    });
    const [checks, setup] = await Promise.all([
      run(t, [], files({ "tests/existing.test.ts": brokenTest })),
      run(t, [], files({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" })),
    ]);
    assert.equal(checks.stop, "BASE_CHECKS_FAILED");
    assert.equal(setup.stop, "APPLICATION_SETUP_FAILED");
    assert.ok(setup.detail);
    assert.equal(checks.investigation ?? setup.investigation, undefined);
  });
});

test("операция tools записывает файл и возвращает изменения", async (t) => {
  const content = 'export const a = "x";\n';
  const body = {
    operation: "tools",
    repository: { files: applicationFiles },
    event: makeEvent(),
    calls: [write("src/new/a.ts", content), write(".github/workflows/check.yml", "x")],
  };
  const reply = (await check(body, makeEnvironment(t))) as Record<string, unknown>;
  assert.deepEqual(reply.results, [
    { ok: true, data: { written: "src/new/a.ts" } },
    { ok: false, error: "PATH_DENIED" },
  ]);
  assert.deepEqual(reply.changedFiles, { "src/new/a.ts": content });
});

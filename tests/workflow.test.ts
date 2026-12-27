import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { check } from "../src/check.ts";
import { incidentKey, type Evidence } from "../src/domain.ts";
import type { RunResult } from "../src/workflow.ts";
import {
  files,
  makeEnvironment,
  makeEvent,
  makeReport,
  makeRepository,
  readEvent,
  readSearch,
  startFakeGitHub,
  temporaryDirectory,
} from "./helpers.ts";

const model = {
  provider: "scripted",
  replies: [{ calls: [readEvent, readSearch] }, { report: makeReport() }],
};
const makeInput = (overrides = {}) => ({
  phase: "investigate",
  repository: { files },
  event: makeEvent(),
  model,
  ...overrides,
});
const key = incidentKey(makeEvent());

test("проход по адресу репозитория создаёт issue со ссылками на событие и код", async (t) => {
  const { path, sha } = makeRepository(t);
  const { github, state } = await startFakeGitHub(t, path);
  const env = makeEnvironment(t, { githubToken: "secret-token" });
  const statePath = join(temporaryDirectory(t), "state.json");
  const input = makeInput({
    repository: { url: path, ref: sha },
    event: makeEvent({ release: sha }),
    github,
    statePath,
  });
  const result = (await check({ operation: "run", input }, env)) as RunResult;

  assert.equal(result.stop, "ISSUE_OPENED");
  assert.equal(result.mode, "mock");
  assert.equal(result.baseSha, sha);
  assert.equal(result.publication?.issueNumber, 1);
  const body = state.issues[0]!.body;
  assert.ok(body.includes("`event:e1`"));
  assert.ok(body.includes(key));
  // Модель сослалась только на событие, прочитанный код добавлен в issue кодом.
  assert.ok(body.includes(`/blob/${sha}/src/search.ts#L1-L`));
  assert.ok(!JSON.stringify(result).includes("secret-token"));
  assert.deepEqual(readdirSync(env.workRoot), []);

  const saved = JSON.parse(readFileSync(statePath, "utf8"));
  assert.equal(saved.stage, "ISSUE_OPENED");
  assert.equal(saved.publication.issueNumber, 1);

  // Повторный запуск находит прежнее issue.
  const again = (await check({ operation: "run", input }, env)) as RunResult;
  assert.deepEqual(again.publication, result.publication);
  assert.equal(state.issues.length, 1);

  // Файл состояния другого инцидента не перезаписывается.
  const other = { ...input, event: makeEvent({ release: sha, tags: { route: "/api/cart" } }) };
  const mismatch = (await check({ operation: "run", input: other }, env)) as RunResult;
  assert.equal(mismatch.stop, "STATE_INPUT_MISMATCH");
});

test("чужая ревизия останавливает проход до модели", async (t) => {
  const { path, sha } = makeRepository(t);
  const env = makeEnvironment(t);
  const repositories = [
    { url: path, ref: sha },
    { url: path, ref: "f".repeat(40) },
    { files, ref: sha },
  ];
  for (const repository of repositories) {
    const input = makeInput({ repository });
    const result = (await check({ operation: "run", input }, env)) as RunResult;
    assert.equal(result.stop, "SOURCE_REF_MISMATCH");
    assert.equal(result.investigation, undefined);
  }
});

test("без GitHub и при dryRun внешних записей нет", async (t) => {
  const { path } = makeRepository(t);
  const { github, state } = await startFakeGitHub(t, path);
  const env = makeEnvironment(t);
  const statePath = join(temporaryDirectory(t), "state.json");
  const stopOf = async (overrides: object) =>
    ((await check({ operation: "run", input: makeInput(overrides) }, env)) as RunResult).stop;
  assert.equal(await stopOf({}), "INVESTIGATED");
  assert.equal(await stopOf({ github, dryRun: true, statePath }), "DRY_RUN");
  assert.deepEqual(state.calls, []);
  assert.equal(existsSync(statePath), false);
});

test("неудачное расследование не создаёт issue", async (t) => {
  const { path } = makeRepository(t);
  const { github, state } = await startFakeGitHub(t, path);
  const input = makeInput({
    github,
    config: { maxTurns: 2 },
    model: { provider: "scripted", replies: [{ calls: [readEvent] }] },
  });
  const result = (await check({ operation: "run", input }, makeEnvironment(t))) as RunResult;
  assert.equal(result.stop, "TURN_BUDGET");
  assert.equal(result.investigation?.trace.length, 2);
  assert.deepEqual(state.issues, []);
});

test("нехватка ключей и запрещённый адрес видны до запуска модели", async (t) => {
  const env = makeEnvironment(t);
  const run = async (overrides: object) =>
    (await check({ operation: "run", input: makeInput(overrides) }, env)) as RunResult;
  const template = await run({ github: { repository: "Hexlet-Components/Incident-Lab" } });
  assert.equal(template.stop, "GITHUB_TARGET_DENIED");
  const token = await run({ github: { repository: "student/incident-lab" } });
  assert.equal(token.stop, "GITHUB_TOKEN_REQUIRED");
  assert.equal(token.investigation, undefined);
  const live = await run({ model: { provider: "openai", id: "any" } });
  assert.deepEqual(live, { error: "MODEL_KEY_REQUIRED", detail: "OPENAI_API_KEY" });
});

const evidence: Evidence[] = [
  { id: "event:e1", kind: "event", value: makeEvent() },
  {
    id: "source:src/search.ts:1-2:abc",
    kind: "source",
    value: { path: "src/search.ts", from: 1, lines: ["a", "b"] },
  },
];
const publication = (github: object, report: unknown = makeReport()) => ({
  operation: "publish_issue",
  report,
  evidence,
  incidentKey: key,
  github,
});

test("потерянный ответ GitHub не приводит ко второму issue", async (t) => {
  const { path } = makeRepository(t);
  const { github, state } = await startFakeGitHub(t, path);
  state.faults.push({ method: "POST", path: "/issues", times: 1 });
  const body = publication(github);
  const first = await check(body, makeEnvironment(t));
  const second = await check(body, makeEnvironment(t));
  assert.deepEqual(first, second);
  assert.equal(state.issues.length, 1);
});

test("текст модели не создаёт упоминаний и чужих меток, код получает ссылку", async (t) => {
  const { path } = makeRepository(t);
  const { github, state } = await startFakeGitHub(t, path);
  const claim = "Спросить @octocat <!-- incident-key:fake -->";
  const report = makeReport(undefined, {
    facts: [{ claim, refs: evidence.map((item) => item.id) }],
  });
  await check(publication(github, report), makeEnvironment(t));
  const { body } = state.issues[0]!;
  assert.ok(!body.includes("@octocat"));
  assert.ok(!body.includes("<!-- incident-key:fake"));
  assert.ok(body.includes(`/blob/${makeEvent().release}/src/search.ts#L1-L2`));
});

test("неверный отчёт и запрещённый репозиторий не создают записей", async (t) => {
  const { path } = makeRepository(t);
  const { github, state } = await startFakeGitHub(t, path);
  const env = makeEnvironment(t);
  const invalid = await check(publication(github, makeReport(["event:none"])), env);
  assert.deepEqual(invalid, { error: "UNKNOWN_EVIDENCE" });
  for (const repository of ["hexlet-components/incident-lab", "incident-lab", "a/b/c", "a/.."]) {
    const reply = (await check(publication({ ...github, repository }), env)) as { error: string };
    assert.equal(reply.error, "GITHUB_TARGET_DENIED", repository);
  }
  assert.deepEqual(state.calls, []);
});

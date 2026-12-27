import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CodeError } from "./domain.ts";
import { takeSecrets } from "./secrets.ts";
import { writeJson } from "./state.ts";
import { runWorkflow } from "./workflow.ts";

const SUCCESS = ["ISSUE_OPENED", "INVESTIGATED", "DRY_RUN"];

const { values } = parseArgs({
  options: {
    input: { type: "string" },
    output: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});
if (!values.input) {
  console.error(
    "Использование: node src/cli.ts --input ВХОД.json [--output ЖУРНАЛ.json] [--dry-run]",
  );
  process.exit(2);
}

try {
  const input = JSON.parse(await readFile(values.input, "utf8")) as Record<string, unknown>;
  if (values["dry-run"]) input.dryRun = true;
  const startedAt = new Date().toISOString();
  const result = await runWorkflow(input, { secrets: takeSecrets(), workRoot: "var/work" });
  const time = startedAt.replaceAll(/[:.]/g, "-");
  const output = values.output ?? `var/runs/${time}-${result.incidentKey}.json`;
  await writeJson(output, { startedAt, ...result });

  const { investigation: stage } = result;
  console.log(`Итог: ${result.stop} (mode=${result.mode}, модель ${result.model})`);
  if (result.detail) console.log(`Причина: ${result.detail}`);
  if (stage) {
    console.log(`Обращений к модели: ${stage.turns}, вызовов инструментов: ${stage.calls}`);
    for (const { name, args, result: reply } of stage.trace) {
      console.log(`  ${name} ${JSON.stringify(args)} -> ${reply.ok ? "ok" : reply.error}`);
    }
    if (stage.validationErrors.length > 0) {
      console.log(`Отклонённые отчёты: ${stage.validationErrors.join(", ")}`);
    }
  }
  if (result.publication) console.log(`Issue: ${result.publication.issueUrl}`);
  console.log(`Журнал: ${output}`);
  process.exitCode = SUCCESS.includes(result.stop) ? 0 : 1;
} catch (error) {
  if (error instanceof z.ZodError) console.error(z.prettifyError(error));
  else console.error(error instanceof CodeError ? `Итог: ${error.message}` : error);
  process.exitCode = 1;
}

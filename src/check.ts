import { z } from "zod";
import {
  CodeError,
  configSchema,
  eventSchema,
  evidenceSchema,
  incidentKey as keyOf,
} from "./domain.ts";
import { githubSchema, publishIssue } from "./github.ts";
import { ingest } from "./ingest.ts";
import { investigate } from "./investigate.ts";
import { createModel, modelSchema } from "./model.ts";
import { createWorkspace, repositorySchema } from "./repository.ts";
import { Toolbox } from "./tools.ts";
import { runWorkflow, type Environment } from "./workflow.ts";

const stageSchema = z.object({
  repository: repositorySchema,
  event: eventSchema,
  config: configSchema.prefault({}),
});
const toolsSchema = stageSchema.extend({
  calls: z.array(z.object({ name: z.string(), arguments: z.unknown() })),
});
const investigateSchema = stageSchema.extend({ model: modelSchema });
const ingestSchema = z.object({
  events: z.string(),
  filters: z.object({ runId: z.string().optional(), release: z.string().optional() }).optional(),
});
const publishSchema = z.object({
  report: z.unknown(),
  evidence: z.array(evidenceSchema),
  incidentKey: z.string().min(1),
  github: githubSchema,
});

async function withToolbox<T>(
  input: z.infer<typeof stageSchema>,
  env: Environment,
  action: (toolbox: Toolbox, baseSha: string) => T | Promise<T>,
): Promise<T> {
  const workspace = await createWorkspace(input.repository, input.event, env.workRoot);
  try {
    const { event, config } = input;
    const toolbox = new Toolbox({ root: workspace.root, event, outputBytes: config.outputBytes });
    return await action(toolbox, workspace.baseSha);
  } finally {
    await workspace.remove();
  }
}

type Operation = (body: Record<string, unknown>, env: Environment) => Promise<unknown>;

const operations = new Map<unknown, Operation>([
  ["run", (body, env) => runWorkflow(body.input, env)],
  [
    "ingest",
    async (body) => {
      const { events, filters } = ingestSchema.parse(body);
      return ingest(events, filters);
    },
  ],
  [
    "tools",
    async (body, env) => {
      const input = toolsSchema.parse(body);
      return withToolbox(input, env, (toolbox, baseSha) => ({
        results: input.calls.map((call) => toolbox.call(call.name, call.arguments)),
        // Инструменты этого этапа только читают, поэтому изменений нет.
        changedFiles: {},
        baseSha,
      }));
    },
  ],
  [
    "investigate",
    async (body, env) => {
      const input = investigateSchema.parse(body);
      const { event, config } = input;
      const session = await createModel(input.model, env.secrets);
      return withToolbox(input, env, async (toolbox) => ({
        mode: session.mode,
        ...(await investigate({
          event,
          config,
          toolbox,
          session,
          incidentKey: keyOf(event),
        })),
      }));
    },
  ],
  [
    "publish_issue",
    async (body, env) =>
      publishIssue({ ...publishSchema.parse(body), token: env.secrets.githubToken }),
  ],
]);

/** Адаптер автопроверки: разбирает запрос и вызывает те же функции, что и CLI. */
export async function check(body: unknown, env: Environment): Promise<unknown> {
  try {
    const request = z.record(z.string(), z.unknown()).parse(body);
    const operation = operations.get(request.operation);
    if (!operation) throw new CodeError("UNKNOWN_OPERATION");
    return await operation(request, env);
  } catch (error) {
    if (error instanceof CodeError) {
      return { error: error.code, ...(error.detail ? { detail: error.detail } : {}) };
    }
    if (error instanceof z.ZodError) {
      return { error: "INVALID_INPUT", detail: z.prettifyError(error) };
    }
    console.error(error);
    return { error: "INTERNAL_ERROR" };
  }
}

import { z } from "zod";
import {
  CodeError,
  configSchema,
  eventSchema,
  incidentKey as keyOf,
  sha256,
  type SdkEvent,
} from "./domain.ts";
import { assertTarget, githubSchema, publishIssue, type Issue } from "./github.ts";
import { investigate, type Stage } from "./investigate.ts";
import { createModel, modelSchema } from "./model.ts";
import { createWorkspace, repositorySchema } from "./repository.ts";
import type { Secrets } from "./secrets.ts";
import { loadState, writeJson } from "./state.ts";
import { Toolbox } from "./tools.ts";

export const inputSchema = z.object({
  repository: repositorySchema,
  event: eventSchema,
  model: modelSchema,
  config: configSchema.prefault({}),
  github: githubSchema.optional(),
  phase: z.enum(["investigate", "repair", "ci"]).default("repair"),
  statePath: z.string().min(1).optional(),
  dryRun: z.boolean().default(false),
});
export type WorkflowInput = z.input<typeof inputSchema>;

export type RunResult = {
  mode: "mock" | "live";
  model: string;
  incidentKey: string;
  stop: string;
  detail?: string;
  baseSha?: string;
  event: SdkEvent;
  investigation?: Stage;
  publication?: Issue;
  durationMs: number;
  configHash: string;
  inputHash: string;
  toolsHash?: string;
};

export type Environment = { secrets: Secrets; workRoot: string };

/** Проход по инциденту. Модель влияет только на отчёт, переходы между этапами решает код. */
export async function runWorkflow(value: unknown, env: Environment): Promise<RunResult> {
  const started = performance.now();
  const input = inputSchema.parse(value);
  const { event, github, config } = input;
  const incidentKey = keyOf(event);
  const session = await createModel(input.model, env.secrets);
  const result: RunResult = {
    mode: session.mode,
    model: session.id,
    incidentKey,
    stop: "",
    event,
    durationMs: 0,
    configHash: sha256(config),
    inputHash: sha256({ repository: input.repository, event }),
  };

  const execute = async (): Promise<string> => {
    if (input.phase !== "investigate") throw new CodeError("PHASE_NOT_IMPLEMENTED", input.phase);
    const publishing = github !== undefined && !input.dryRun;
    // Запрещённый адрес и нехватка токена выясняются до расхода на модель.
    if (publishing) assertTarget(github, env.secrets.githubToken);

    const repository = "url" in input.repository ? input.repository.url : "files";
    const identity = {
      repository: github?.repository ?? repository,
      incidentKey,
      release: event.release ?? "",
    };
    const statePath = input.dryRun ? undefined : input.statePath;
    if (statePath) await loadState(statePath, identity);
    const save = async (stage: string) => {
      if (!statePath) return;
      const { baseSha, publication } = result;
      const updatedAt = new Date().toISOString();
      await writeJson(statePath, { ...identity, stage, baseSha, updatedAt, publication });
    };

    const workspace = await createWorkspace(input.repository, event, env.workRoot);
    try {
      result.baseSha = workspace.baseSha;
      const toolbox = new Toolbox({
        root: workspace.root,
        event,
        outputBytes: config.outputBytes,
      });
      const stage = await investigate({ event, incidentKey, toolbox, session, config });
      result.investigation = stage;
      result.toolsHash = stage.toolsHash;
      if (stage.stop !== "COMPLETE") {
        if (stage.detail) result.detail = stage.detail;
        return stage.stop;
      }
      if (input.dryRun) return "DRY_RUN";
      // Вопросы попадают в issue для человека, а итог явно говорит, что причина не найдена.
      const needsContext = stage.report?.decision === "needs_context";
      if (!publishing) {
        await save("INVESTIGATED");
        return needsContext ? "NEEDS_CONTEXT" : "INVESTIGATED";
      }
      result.publication = await publishIssue({
        report: stage.report,
        evidence: stage.evidence,
        incidentKey,
        github,
        token: env.secrets.githubToken,
      });
      await save("ISSUE_OPENED");
      return needsContext ? "NEEDS_CONTEXT" : "ISSUE_OPENED";
    } finally {
      await workspace.remove();
    }
  };

  try {
    result.stop = await execute();
  } catch (error) {
    if (!(error instanceof CodeError)) throw error;
    result.stop = error.code;
    if (error.detail) result.detail = error.detail;
  }
  result.durationMs = Math.round(performance.now() - started);
  return result;
}

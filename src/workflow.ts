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
import { createWorkspace, repositoryName, repositorySchema } from "./repository.ts";
import type { Secrets } from "./secrets.ts";
import { StateFile } from "./state.ts";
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

    const state =
      input.statePath && !input.dryRun
        ? await StateFile.open(input.statePath, {
            repository: github?.repository ?? repositoryName(input.repository),
            incidentKey,
            release: event.release ?? "",
          })
        : undefined;

    const workspace = await createWorkspace(input.repository, event, env.workRoot);
    try {
      const { baseSha } = workspace;
      result.baseSha = baseSha;
      await state?.save("INVESTIGATING", baseSha);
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
      await state?.save("INVESTIGATED", baseSha);
      if (!publishing) {
        return needsContext ? "NEEDS_CONTEXT" : "INVESTIGATED";
      }
      result.publication = await publishIssue({
        report: stage.report,
        evidence: stage.evidence,
        incidentKey,
        github,
        token: env.secrets.githubToken,
        knownNumber: state?.publication?.issueNumber,
      });
      await state?.save("ISSUE_OPENED", baseSha, result.publication);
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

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
import { Application, type Checks } from "./application.ts";
import { investigate } from "./investigate.ts";
import { createModel, modelSchema } from "./model.ts";
import { repair, validateCandidate, type Candidate } from "./repair.ts";
import { createWorkspace, repositoryName, repositorySchema } from "./repository.ts";
import type { Secrets } from "./secrets.ts";
import type { Stage } from "./stage.ts";
import { StateFile } from "./state.ts";
import { Toolbox } from "./tools.ts";
import { assertRoute, type Verification } from "./verify.ts";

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

export type RunResult = Candidate & {
  mode: "mock" | "live";
  model: string;
  incidentKey: string;
  stop: string;
  detail?: string;
  baseSha?: string;
  event: SdkEvent;
  baseline?: Verification;
  baselineChecks?: Checks;
  investigation?: Stage;
  repair?: Stage;
  patch?: string;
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
    if (input.phase === "ci") throw new CodeError("PHASE_NOT_IMPLEMENTED", input.phase);
    const publishing = github !== undefined && !input.dryRun;
    // Запрещённый адрес и нехватка токена выясняются до расхода на модель.
    if (publishing) assertTarget(github, env.secrets.githubToken);
    const { route } = event.tags;
    if (input.phase === "repair") assertRoute(route);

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
      const { root, baseTests } = workspace;
      const { outputBytes } = config;
      const application = new Application(workspace);
      if (input.phase === "repair") {
        await application.install();
        const [baseline, checks] = await Promise.all([
          application.verify(route, baseSha),
          application.runChecks(),
        ]);
        result.baseline = baseline;
        result.baselineChecks = checks;
        // На неисправной исходной версии падение нового теста ничего бы не доказало.
        if (!checks.passed || !baseline.controlsPassed) return "BASE_CHECKS_FAILED";
        if (baseline.targetPassed) return "ALREADY_FIXED";
      }

      const common = { event, incidentKey, session, config };
      const reading = new Toolbox({ root, event, outputBytes });
      const stage = await investigate({ ...common, toolbox: reading });
      result.investigation = stage;
      result.toolsHash = stage.toolsHash;
      if (stage.stop !== "COMPLETE") {
        if (stage.detail) result.detail = stage.detail;
        return stage.stop;
      }
      // Вопросы попадают в issue для человека, а итог явно говорит, что причина не найдена.
      const needsContext = stage.report?.decision === "needs_context";
      await state?.save("INVESTIGATED", baseSha);
      if (publishing) {
        result.publication = await publishIssue({
          report: stage.report,
          evidence: stage.evidence,
          incidentKey,
          github,
          token: env.secrets.githubToken,
          knownNumber: state?.publication?.issueNumber,
        });
        await state?.save("ISSUE_OPENED", baseSha, result.publication);
      }
      if (input.phase === "investigate" && input.dryRun) return "DRY_RUN";
      if (needsContext) return "NEEDS_CONTEXT";
      if (input.phase === "investigate") return publishing ? "ISSUE_OPENED" : "INVESTIGATED";

      await state?.save("REPAIRING", baseSha);
      const writing = new Toolbox({
        root,
        event,
        outputBytes,
        repair: { application, baseTests, baseSha },
      });
      result.repair = await repair({ ...common, toolbox: writing }, stage);
      result.toolsHash = result.repair.toolsHash;
      result.changedFiles = await workspace.changedFiles();
      result.patch = await workspace.patch();
      if (result.repair.stop !== "COMPLETE") {
        if (result.repair.detail) result.detail = result.repair.detail;
        return result.repair.stop;
      }
      const title = `fix: ${stage.report?.title ?? incidentKey}`;
      const refusal = await validateCandidate(workspace, application, result, { route, title });
      result.patch = await workspace.patch();
      if (refusal) return refusal;
      await state?.save("VERIFIED_LOCAL", baseSha);
      return input.dryRun ? "DRY_RUN" : "VERIFIED_LOCAL";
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

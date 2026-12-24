/** Reserve an independent review performed by the coordinator in its own session. */
import { readCodexSession } from "../shared/codex_running_model.ts";
import { requireOwnedRun } from "./authority.ts";
import { observeClaudeSettings } from "./claude.ts";
import type { CoordinatorIdentity } from "./identity.ts";
import { preparePrHandoff, type PrHandoffSource } from "./pr_handoff.ts";
import type { WorkerRef } from "./record.ts";
import { type DirectorOptions, recordOutcome } from "./run.ts";

/** The verified coordinator as its own reviewer, on the model and effort its session records. */
export async function directReviewWorker(
  { tool, sessionId }: Pick<CoordinatorIdentity, "tool" | "sessionId">,
  options: DirectorOptions = {},
): Promise<WorkerRef> {
  if (tool === "claude-code") {
    const env = options.env ?? ((name: string) => Deno.env.get(name));
    const model = "claude-opus-5-6";
    const { effort, ultracode } = await observeClaudeSettings(sessionId, model, env("HOME"));
    if (effort === "unknown" || ultracode === "on") {
      throw new Error("Direct review requires the verified Opus session and effort, not Ultracode");
    }
    return { tool, model, effort, ultracode: false };
  }
  const session = await readCodexSession(options);
  if (session.threadId !== sessionId) throw new Error("The coordinator session changed");
  const turns = session.text.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((
    row,
  ) => row.type === "turn_context");
  const latest = turns.at(-1)?.payload;
  if (latest?.model !== "gpt-6.3-astra" || typeof latest?.effort !== "string" || !latest.effort) {
    throw new Error("Direct review requires the verified Astra session and effort");
  }
  return { tool, model: "gpt-6.3-astra", effort: latest.effort };
}

export async function prepareDirectReview(
  runId: string,
  target: { repository: string; number: number; worktree: string; instructions: string },
  source: PrHandoffSource,
  options: DirectorOptions = {},
) {
  const { identity } = await requireOwnedRun(runId, options);
  const worker = await directReviewWorker(identity, options);
  const prepared = await preparePrHandoff(
    runId,
    {
      ...target,
      skill: "pr-review",
      worker,
      directReview: true,
    },
    source,
    options,
  );
  try {
    await recordOutcome(runId, prepared.key, prepared.handoffId, {
      reportedModel: worker.model,
      observedEffort: worker.effort!,
      sessionRef: identity.sessionId,
    }, options);
  } catch (error) {
    try {
      await recordOutcome(runId, prepared.key, prepared.handoffId, { notStarted: true }, options);
    } catch { /* Preserve an uncertain claim for recovery. */ }
    throw error;
  }
  return { ...prepared, direct: true };
}

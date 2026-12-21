/** Reserve an independent review performed by the coordinator in its own Codex session. */
import { readCodexSession } from "../shared/codex_running_model.ts";
import { requireOwnedRun } from "./authority.ts";
import { preparePrHandoff, type PrHandoffSource } from "./pr_handoff.ts";
import { type DirectorOptions, recordOutcome } from "./run.ts";

export async function prepareDirectReview(
  runId: string,
  target: { repository: string; number: number; worktree: string; instructions: string },
  source: PrHandoffSource,
  options: DirectorOptions = {},
) {
  const { identity } = await requireOwnedRun(runId, options);
  const session = await readCodexSession(options);
  if (session.threadId !== identity.sessionId) throw new Error("The coordinator session changed");
  const turns = session.text.split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((
    row,
  ) => row.type === "turn_context");
  const latest = turns.at(-1)?.payload;
  if (latest?.model !== "gpt-6.3-astra" || typeof latest?.effort !== "string" || !latest.effort) {
    throw new Error("Direct review requires the verified Astra session and effort");
  }
  const effort = latest.effort as string;
  const prepared = await preparePrHandoff(
    runId,
    {
      ...target,
      skill: "pr-review",
      worker: { tool: "codex", model: "gpt-6.3-astra", effort },
      directReview: true,
    },
    source,
    options,
  );
  try {
    await recordOutcome(runId, prepared.key, prepared.handoffId, {
      reportedModel: "gpt-6.3-astra",
      observedEffort: effort,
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

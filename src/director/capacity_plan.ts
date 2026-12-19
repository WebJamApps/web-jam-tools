/** Apply the live agy Claude/GPT window independently of other provider allowances. */
import type { PlanEvidence } from "./plan.ts";
import { type Capacity, readAgyClaudeUsage } from "./quota.ts";
import { modelIdentity } from "./model_identity.ts";
import { CODEX_LABELS } from "./dispatch.ts";

export async function withAgyClaudeCapacity(
  evidence: PlanEvidence,
  read: () => Promise<{ status: Capacity; resetAt?: string }> = readAgyClaudeUsage,
): Promise<PlanEvidence> {
  const hasAgyClaude = Object.values(evidence.choices).some((choices) =>
    choices.some((choice) => choice.tool === "agy" && choice.allowance === "agy-claude-gpt")
  );
  if (!hasAgyClaude) return evidence;
  const { status } = await read();
  return {
    ...evidence,
    choices: Object.fromEntries(
      Object.entries(evidence.choices).map(([key, choices]) => [
        key,
        choices.map((choice) =>
          choice.tool === "agy" && choice.allowance === "agy-claude-gpt"
            ? { ...choice, workerAvailable: choice.workerAvailable && status === "available" }
            : choice
        ),
      ]),
    ),
  };
}

/** All Codex workers and reviewers draw from the same recorded allowance. */
export async function withCodexCapacity(
  evidence: PlanEvidence,
  read: () => Promise<{ status: Capacity; resetAt?: string }>,
): Promise<PlanEvidence> {
  const codexNames = new Set(Object.values(CODEX_LABELS).map((name) => name.toLowerCase()));
  const isCodexReviewer = (name: string) => codexNames.has(modelIdentity(name) ?? "");
  if (
    !Object.values(evidence.choices).some((choices) =>
      choices.some((choice) => choice.tool === "codex" || isCodexReviewer(choice.reviewer))
    )
  ) return evidence;
  const { status } = await read();
  return {
    ...evidence,
    choices: Object.fromEntries(
      Object.entries(evidence.choices).map(([key, choices]) => [
        key,
        choices.map((choice) => ({
          ...choice,
          workerAvailable: choice.workerAvailable &&
            (choice.tool !== "codex" || status === "available"),
          reviewerAvailable: choice.reviewerAvailable &&
            (!isCodexReviewer(choice.reviewer) || status === "available"),
        })),
      ]),
    ),
  };
}

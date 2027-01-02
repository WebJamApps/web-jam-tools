/** Select an eligible, currently available independent reviewer before reserving work. */
import { reviewerAllowanceFor } from "../director/capacity_plan.ts";
import { readClaudeCapacity } from "../director/claude_capacity.ts";
import { readCodexBalances } from "../director/codex_capacity.ts";
import { directorModels } from "../director/launch_models.ts";
import { modelIdentity } from "../director/model_identity.ts";
import { readAgyBalances } from "../director/quota.ts";
import { readReviewRanks, reviewerEligible } from "../director/reviewer_eligibility.ts";

export async function availableIndependentReviewer(
  workerLabel: string,
  required?: string,
): Promise<string> {
  const [ranks, codex, claude, agy] = await Promise.all([
    readReviewRanks(),
    readCodexBalances(),
    readClaudeCapacity(),
    readAgyBalances(),
  ]);
  const capacity = {
    codex: codex.status,
    "claude-code": claude.status,
    "agy-gemini": agy.gemini.status,
    "agy-claude-gpt": agy.claude.status,
  };
  for (const { model } of directorModels()) {
    if (required && model !== required) continue;
    const identity = modelIdentity(model);
    const allowance = reviewerAllowanceFor(model);
    if (
      identity === "sol" || (modelIdentity(workerLabel) === "astra" && identity === "terra") ||
      !allowance || capacity[allowance] !== "available"
    ) continue;
    if (reviewerEligible(workerLabel, model, [], ranks)) return model;
  }
  throw new Error("No independent reviewer with verified current capacity is available");
}

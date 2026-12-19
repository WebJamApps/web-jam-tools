/** Apply the live agy Claude/GPT window independently of other provider allowances. */
import type { PlanEvidence } from "./plan.ts";
import { type Capacity, readAgyClaudeUsage } from "./quota.ts";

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

/** Apply the live agy Claude/GPT window independently of other provider allowances. */
import type { PlanEvidence } from "./plan.ts";
import { type Capacity, readAgyClaudeUsage } from "./quota.ts";
import { modelIdentity } from "./model_identity.ts";
import { CODEX_LABELS } from "./dispatch.ts";
import type { Allowance } from "./operator_capacity.ts";

/** Recheck each selected allowance, including the independent Codex reviewer. */
export async function withToolCapacity(
  evidence: PlanEvidence,
  read: (allowance: Allowance) => Promise<Capacity>,
): Promise<PlanEvidence> {
  const names: Allowance[] = ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"];
  const needed = new Set(
    Object.values(evidence.choices).flatMap((choices) => choices.map((choice) => choice.allowance)),
  );
  const codexNames = new Set(Object.values(CODEX_LABELS).map((name) => name.toLowerCase()));
  if (
    Object.values(evidence.choices).some((choices) =>
      choices.some((choice) => codexNames.has(modelIdentity(choice.reviewer) ?? ""))
    )
  ) needed.add("codex");
  const results = await Promise.all(
    names.map((name) => needed.has(name) ? read(name) : Promise.resolve("unknown" as const)),
  );
  const status = new Map(names.map((name, index) => [name, results[index]]));
  return {
    ...evidence,
    choices: Object.fromEntries(
      Object.entries(evidence.choices).map(([key, choices]) => [
        key,
        choices.map((choice) => ({
          ...choice,
          workerAvailable: choice.workerAvailable && status.get(choice.allowance) === "available",
          reviewerAvailable: choice.reviewerAvailable &&
            (!codexNames.has(modelIdentity(choice.reviewer) ?? "") ||
              status.get("codex") === "available"),
        })),
      ]),
    ),
  };
}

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

/** A current human report may veto an allowance; it never proves availability. */
export async function withOperatorLimits(
  evidence: PlanEvidence,
  read: (allowance: Allowance) => Promise<Capacity | "none">,
): Promise<PlanEvidence> {
  const names: Allowance[] = ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"];
  const statuses = await Promise.all(names.map((name) => read(name)));
  const exhausted = new Set(
    names.filter((_, index) => statuses[index] === "exhausted" || statuses[index] === "unknown"),
  );
  const codexNames = new Set(Object.values(CODEX_LABELS).map((name) => name.toLowerCase()));
  return {
    ...evidence,
    choices: Object.fromEntries(
      Object.entries(evidence.choices).map(([key, choices]) => [
        key,
        choices.map((choice) => ({
          ...choice,
          workerAvailable: choice.workerAvailable && !exhausted.has(choice.allowance),
          reviewerAvailable: choice.reviewerAvailable && !(exhausted.has("codex") &&
            codexNames.has(modelIdentity(choice.reviewer) ?? "")),
        })),
      ]),
    ),
  };
}

/** Apply live tool allowances and reconcile missing-capacity questions without premature prompts. */
import {
  pairAvailable,
  type PlanChoice,
  type PlanEvidence,
  type PlannedIssue,
  SHARED_ALLOWANCE_WAIT,
} from "./plan.ts";
import { type Capacity, readAgyClaudeUsage } from "./quota.ts";
import { modelIdentity } from "./model_identity.ts";
import { availableReviewer } from "./launch_models.ts";
import {
  type Allowance,
  recordCapacityQuestion,
  retireCapacityQuestions,
} from "./operator_capacity.ts";
import { reviewerAllowances } from "./record.ts";
import type { DirectorOptions } from "./run.ts";

const ALLOWANCES: readonly Allowance[] = [
  "codex",
  "claude-code",
  "agy-gemini",
  "agy-claude-gpt",
];

/** The one allowance a review by this model draws on, as its reservation will record it. */
export function reviewerAllowanceFor(name: string): Allowance | undefined {
  if (!availableReviewer(name)) return undefined;
  const found = reviewerAllowances(name);
  return found.length === 1 ? found[0] : undefined;
}

function isCodexReviewer(name: string): boolean {
  return reviewerAllowanceFor(name) === "codex";
}

function waitReasonForChoices(
  choices: PlanChoice[],
  status: Map<Allowance, Capacity>,
): string | undefined {
  const eligible = choices.filter((choice) => choice.eligible && choice.reviewerEligible);
  if (!eligible.length) return undefined;
  if (eligible.some(pairAvailable)) {
    return undefined;
  }
  const preferred =
    [...eligible].sort((a, b) => a.minutes - b.minutes || a.worker.localeCompare(b.worker))[0];
  const workerStatus = status.get(preferred.allowance);
  const reviewAllowance = reviewerAllowanceFor(preferred.reviewer);
  const reviewerStatus = reviewAllowance && status.get(reviewAllowance);
  if (!preferred.workerAvailable) {
    if (workerStatus === "exhausted") {
      return `Waiting for ${preferred.allowance} capacity (exhausted or denied)`;
    }
    if (workerStatus === "unknown") {
      return `Waiting for verified ${preferred.allowance} capacity`;
    }
    if (preferred.missingEstimate) {
      const review = reviewAllowance && !preferred.reviewerAvailable
        ? ` and ${reviewAllowance === "codex" ? "Codex" : reviewAllowance} review capacity`
        : "";
      return `Waiting for a ${preferred.allowance} estimate${review}`;
    }
    return `Waiting for sufficient ${preferred.allowance} capacity`;
  }
  if (!preferred.reviewerAvailable && reviewAllowance) {
    if (reviewerStatus === "exhausted") {
      return `Waiting for ${reviewAllowance} review capacity (exhausted or denied)`;
    }
    if (reviewerStatus === "unknown") {
      return `Waiting for verified ${reviewAllowance} review capacity`;
    }
    return `Waiting for sufficient ${reviewAllowance} review capacity`;
  }
  return preferred.fitsCapacity === false
    ? "Waiting for sufficient capacity through review"
    : undefined;
}

/** Recheck each selected allowance, including the independent reviewer. */
export async function withToolCapacity(
  evidence: PlanEvidence,
  read: (allowance: Allowance) => Promise<Capacity>,
): Promise<PlanEvidence> {
  const needed = new Set(
    Object.values(evidence.choices).flatMap((choices) => choices.map((choice) => choice.allowance)),
  );
  for (const choice of Object.values(evidence.choices).flat()) {
    const allowance = reviewerAllowanceFor(choice.reviewer);
    if (allowance) needed.add(allowance);
  }
  const results = await Promise.all(
    ALLOWANCES.map((name) => needed.has(name) ? read(name) : Promise.resolve("unknown" as const)),
  );
  const status = new Map(ALLOWANCES.map((name, index) => [name, results[index]]));
  const nextChoices = Object.fromEntries(
    Object.entries(evidence.choices).map(([key, choices]) => [
      key,
      choices.map((choice) => {
        const reviewer = reviewerAllowanceFor(choice.reviewer);
        return {
          ...choice,
          workerAvailable: choice.workerAvailable && status.get(choice.allowance) === "available",
          reviewerAvailable: choice.reviewerAvailable &&
            (reviewer
              ? status.get(reviewer) === "available"
              : modelIdentity(choice.reviewer) === "josh"),
        };
      }),
    ]),
  );
  const pendingReasons: Record<string, string> = { ...(evidence.pendingReasons ?? {}) };
  for (const [key, choices] of Object.entries(nextChoices)) {
    if (pendingReasons[key]) continue;
    const reason = waitReasonForChoices(choices, status);
    if (reason) pendingReasons[key] = reason;
  }
  return {
    ...evidence,
    choices: nextChoices,
    ...(Object.keys(pendingReasons).length ? { pendingReasons } : {}),
  };
}

export async function withAgyClaudeCapacity(
  evidence: PlanEvidence,
  read: () => Promise<{ status: Capacity; resetAt?: string }> = readAgyClaudeUsage,
): Promise<PlanEvidence> {
  const worker = (choice: PlanChoice) => choice.allowance === "agy-claude-gpt";
  const reviewer = (choice: PlanChoice) =>
    reviewerAllowanceFor(choice.reviewer) === "agy-claude-gpt";
  const hasAgyClaude = Object.values(evidence.choices).some((choices) =>
    choices.some((choice) => worker(choice) || reviewer(choice))
  );
  if (!hasAgyClaude) return evidence;
  const { status } = await read();
  return {
    ...evidence,
    choices: Object.fromEntries(
      Object.entries(evidence.choices).map(([key, choices]) => [
        key,
        choices.map((choice) => ({
          ...choice,
          workerAvailable: choice.workerAvailable && (!worker(choice) || status === "available"),
          reviewerAvailable: choice.reviewerAvailable &&
            (!reviewer(choice) || status === "available"),
        })),
      ]),
    ),
  };
}

/** All Codex workers and reviewers draw from the same recorded allowance. */
export async function withCodexCapacity(
  evidence: PlanEvidence,
  read: () => Promise<{ status: Capacity; resetAt?: string }>,
): Promise<PlanEvidence> {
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
  const statuses = await Promise.all(ALLOWANCES.map((name) => read(name)));
  const exhausted = new Set(
    ALLOWANCES.filter((_, index) =>
      statuses[index] === "exhausted" || statuses[index] === "unknown"
    ),
  );
  return {
    ...evidence,
    choices: Object.fromEntries(
      Object.entries(evidence.choices).map(([key, choices]) => [
        key,
        choices.map((choice) => {
          const reviewer = reviewerAllowanceFor(choice.reviewer);
          return {
            ...choice,
            workerAvailable: choice.workerAvailable && !exhausted.has(choice.allowance),
            reviewerAvailable: choice.reviewerAvailable &&
              (!reviewer || !exhausted.has(reviewer)),
          };
        }),
      ]),
    ),
  };
}

/**
 * Determine which allowances need a human question (only when an assignment could otherwise start)
 * and which allowances are now resolved by a verified reading so any open question can be retired.
 */
export function neededCapacityQuestions(
  plan: PlannedIssue[],
  evidence: PlanEvidence,
  statuses: Partial<Record<Allowance, Capacity>>,
  options: { queueAllowsNewWork?: boolean } = {},
): { ask: Allowance[]; resolved: Allowance[] } {
  const resolved = ALLOWANCES.filter((name) =>
    statuses[name] === "available" || statuses[name] === "exhausted"
  );
  const candidates = plan.filter((item) => item.status === "candidate");
  const freePlaces = Math.max(0, evidence.places - candidates.length);
  if (freePlaces === 0 || options.queueAllowsNewWork === false) {
    return { ask: [], resolved };
  }
  const usedReviewers = new Map<string, number>();
  for (const item of candidates) {
    if (!item.choice) continue;
    usedReviewers.set(item.choice.reviewer, (usedReviewers.get(item.choice.reviewer) ?? 0) + 1);
  }
  const ask = new Set<Allowance>();
  for (const item of plan) {
    if (item.status !== "waiting" || !item.choice) continue;
    if (
      item.reason === "Waiting for prerequisites" ||
      item.reason === "Waiting for an available place" ||
      item.reason === "Waiting for an independent reviewer" ||
      item.reason === SHARED_ALLOWANCE_WAIT ||
      item.reason.startsWith("PR history")
    ) continue;
    const choice = item.choice;
    if (!choice.eligible || !choice.reviewerEligible) continue;
    const reviewerCapacity = evidence.reviewerSlots[choice.reviewer] ?? 0;
    if (reviewerCapacity <= (usedReviewers.get(choice.reviewer) ?? 0)) continue;
    const workerStatus = statuses[choice.allowance];
    const reviewer = reviewerAllowanceFor(choice.reviewer);
    const reviewerStatus = reviewer && statuses[reviewer];
    if (workerStatus === "exhausted" || reviewerStatus === "exhausted") continue;
    if (workerStatus === "unknown") ask.add(choice.allowance);
    if (reviewer && reviewerStatus === "unknown" && workerStatus === "available") {
      ask.add(reviewer);
    }
  }
  return { ask: [...ask], resolved };
}

export function capacityQuestionText(allowance: Allowance): string {
  if (allowance === "codex") {
    return "Codex capacity could not be verified from the session or local app server; please confirm whether Codex has usable capacity for this work and independent review.";
  }
  return `Capacity for ${allowance} could not be verified; please confirm whether ${allowance} has usable capacity for this work.`;
}

/**
 * Retire resolved capacity questions and record (or reuse) one unanswered question per missing
 * allowance that currently blocks an assignment that could otherwise start.
 */
export async function reconcilePlanCapacityQuestions(
  runId: string,
  plan: PlannedIssue[],
  evidence: PlanEvidence,
  statuses: Partial<Record<Allowance, Capacity>>,
  options: DirectorOptions & { queueAllowsNewWork?: boolean } = {},
): Promise<{ asked: Allowance[]; retired: number }> {
  const { ask, resolved } = neededCapacityQuestions(plan, evidence, statuses, {
    queueAllowsNewWork: options.queueAllowsNewWork,
  });
  const retired = await retireCapacityQuestions(
    runId,
    resolved,
    (allowance) =>
      statuses[allowance] === "exhausted"
        ? `Resolved by verified ${allowance} exhaustion/denial reading.`
        : `Resolved by verified ${allowance} capacity reading.`,
    options,
  );
  const asked: Allowance[] = [];
  for (const allowance of ask) {
    const result = await recordCapacityQuestion(
      runId,
      allowance,
      capacityQuestionText(allowance),
      options,
    );
    if (result.created) asked.push(allowance);
  }
  return { asked, retired };
}

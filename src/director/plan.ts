/** Advisory whole-run plan. Every launch still goes through its live dispatch checks. */
import { type DiscoverySnapshot, issueKey } from "./discovery.ts";
import { modelIdentity } from "./model_identity.ts";
import { allowanceForWorker, type Assignment, type WorkerTool } from "./record.ts";
import { availableReviewer, CODEX_LABELS, supportedNewLaunch } from "./launch_models.ts";
import { hasPostMergeManualStep } from "./readiness.ts";
import { DIRECTOR_TERMINAL_LIMIT } from "./terminal_capacity.ts";

export interface PlanChoice {
  worker: string;
  tool: WorkerTool;
  effort: string;
  allowance: NonNullable<Assignment["allowance"]>;
  reviewer: string;
  eligible: boolean;
  reviewerEligible: boolean;
  /** A negative through-review estimate holds the pair independently of provider readings. */
  fitsCapacity?: boolean;
  /** A saved plan can predate measurement of this allowance. */
  missingEstimate?: boolean;
  workerAvailable: boolean;
  reviewerAvailable: boolean;
  /** Estimated total effort to approval, with uncertainty retained for the coordinator. */
  minutes: number;
  uncertain: boolean;
}

export function pairAvailable(choice: PlanChoice): boolean {
  return choice.fitsCapacity !== false && choice.workerAvailable === true &&
    choice.reviewerAvailable === true;
}

export interface PlanEvidence {
  /** Remaining background places available in this terminal (0..DIRECTOR_TERMINAL_LIMIT). */
  places: number;
  active: string[];
  manual: string[];
  contributors: Record<string, string[]>;
  choices: Record<string, PlanChoice[]>;
  /** Available independent-review places by model, after accounting for active work. */
  reviewerSlots: Record<string, number>;
  /** Safe reason why a dependency-clear issue remains pending (e.g. failed PR history read). */
  pendingReasons?: Record<string, string>;
  /** Actual cause when no terminal place is currently available (local job, uncertain launch, etc.). */
  waitPlaceDetail?: string;
  /** Per-allowance fit diagnostics (shortfall window/figures, unsized competing claims, missing evidence). */
  allowanceDiagnostics?: Partial<
    Record<
      NonNullable<Assignment["allowance"]>,
      import("./terminal_capacity.ts").AllowanceFitEvaluation
    >
  >;
  /** Read-only map of issues currently owned by another Director run. */
  ownedByOtherRun?: Record<string, string>;
}

export interface PlannedIssue {
  key: string;
  status: "active" | "manual" | "waiting" | "candidate";
  reason: string;
  criticalMinutes: number;
  sharedBy: number;
  /** Josh's work remains visible alongside any implementation assignment. */
  manualPending?: boolean;
  /** Open prerequisite keys blocking this issue when status is waiting on prerequisites. */
  blockedBy?: string[];
  /** Another Director run currently owning this issue (read-only). */
  ownedByRun?: string;
  /** Detailed cause when waiting for a terminal place. */
  waitDetail?: string;
  choice?: PlanChoice;
}

function validTool(choice: PlanChoice): boolean {
  if (choice.tool === "codex") {
    // Advisory plans may name a Codex family. Handoffs require the exact slug.
    const slug = Object.entries(CODEX_LABELS).find(([, label]) =>
      label.toLowerCase() === choice.worker.toLowerCase()
    )?.[0];
    return supportedNewLaunch(choice.tool, slug ?? choice.worker);
  }
  return (choice.tool !== "agy" || choice.effort === "high") &&
    supportedNewLaunch(choice.tool, choice.worker);
}

/** Prioritize shared prerequisites and long remaining paths without treating the plan as authority. */
export function planDiscovery(snapshot: DiscoverySnapshot, evidence: PlanEvidence): PlannedIssue[] {
  if (
    !snapshot || !evidence || !Number.isSafeInteger(evidence.places) || evidence.places < 0 ||
    evidence.places > DIRECTOR_TERMINAL_LIMIT ||
    !Array.isArray(evidence.active) || !Array.isArray(evidence.manual) ||
    !evidence.choices || !evidence.contributors || !evidence.reviewerSlots ||
    snapshot.cycles.length ||
    Object.values(evidence.reviewerSlots).some((count) => !Number.isSafeInteger(count) || count < 0)
  ) {
    throw new Error("Planning evidence is missing or cyclic");
  }
  const issues = new Map(snapshot.issues.map((issue) => [issueKey(issue.ref), issue]));
  if (issues.size !== snapshot.issues.length) throw new Error("Duplicate planning issue");
  const active = new Set(evidence.active.map((key) => key.toLowerCase()));
  const manual = new Set(evidence.manual.map((key) => key.toLowerCase()));
  for (const [key, issue] of issues) {
    if (
      issue.labels.some((label) => label.toLowerCase() === "josh") &&
      !hasPostMergeManualStep(issue.body)
    ) manual.add(key);
  }
  const ready = new Set(snapshot.dependencyClear.map((issue) => issueKey(issue.ref)));
  if ([...active, ...manual, ...ready].some((key) => !issues.has(key))) {
    throw new Error("Planning refers to an unknown issue");
  }
  const dependents = new Map<string, Set<string>>();
  const blockersByIssue = new Map<string, Set<string>>();
  for (const edge of snapshot.dependencies) {
    const issue = issueKey(edge.issue), blocker = issueKey(edge.blockedBy);
    if (!issues.has(issue) || !issues.has(blocker)) throw new Error("Unknown dependency");
    const children = dependents.get(blocker) ?? new Set<string>();
    children.add(issue);
    dependents.set(blocker, children);
    if (issues.get(blocker)?.state === "open") {
      const openBlockers = blockersByIssue.get(issue) ?? new Set<string>();
      openBlockers.add(blocker);
      blockersByIssue.set(issue, openBlockers);
    }
  }
  const best = new Map<string, PlanChoice>();
  const retained = new Map<string, PlanChoice>();
  const feasible = new Map<string, PlanChoice[]>();
  for (const [key, issue] of issues) {
    if (issue.epic || issue.state !== "open" || active.has(key) || manual.has(key)) continue;
    const contributors = evidence.contributors[key];
    const choices = evidence.choices[key];
    if (
      !Array.isArray(contributors) || contributors.some((item) => typeof item !== "string") ||
      !Array.isArray(choices)
    ) continue;
    const authors = contributors.map(modelIdentity);
    if (authors.some((item) => item === undefined)) continue;
    const eligiblePairs = choices.filter((choice) =>
      choice && typeof choice.worker === "string" && !!choice.worker.trim() &&
      ["codex", "claude-code", "agy"].includes(choice.tool) &&
      typeof choice.effort === "string" && !!choice.effort.trim() &&
      validTool(choice) &&
      !!choice.allowance && choice.allowance === allowanceForWorker({
          model: choice.worker,
          tool: choice.tool,
          effort: choice.effort,
        }) &&
      typeof choice.reviewer === "string" && !!choice.reviewer.trim() &&
      !!modelIdentity(choice.worker) && modelIdentity(choice.worker) !== "josh" &&
      availableReviewer(choice.reviewer) &&
      modelIdentity(choice.worker) !== modelIdentity(choice.reviewer) &&
      !authors.includes(modelIdentity(choice.reviewer)) &&
      choice.eligible === true && choice.reviewerEligible === true &&
      Number.isFinite(choice.minutes) && choice.minutes > 0 && typeof choice.uncertain === "boolean"
    );
    eligiblePairs.sort((a, b) => a.minutes - b.minutes || a.worker.localeCompare(b.worker));
    if (eligiblePairs[0]) retained.set(key, eligiblePairs[0]);
    const viable = eligiblePairs.filter(pairAvailable);
    feasible.set(key, viable);
    if (viable[0]) best.set(key, viable[0]);
  }
  const distances = new Map<string, number>();
  const visiting = new Set<string>();
  function critical(key: string): number {
    if (distances.has(key)) return distances.get(key)!;
    if (visiting.has(key)) throw new Error("Cyclic planning dependencies");
    visiting.add(key);
    const duration = best.get(key)?.minutes ?? 0;
    const value = duration + Math.max(0, ...[...(dependents.get(key) ?? [])].map(critical));
    visiting.delete(key);
    distances.set(key, value);
    return value;
  }
  const result: PlannedIssue[] = [];
  for (const [key, issue] of issues) {
    if (issue.epic || issue.state !== "open") continue;
    const choice = best.get(key);
    const heldPair = !choice && ready.has(key) ? retained.get(key) : undefined;
    const status = active.has(key)
      ? "active"
      : manual.has(key)
      ? "manual"
      : ready.has(key) && choice
      ? "candidate"
      : "waiting";
    const capacityReason = heldPair
      ? (!heldPair.workerAvailable && !heldPair.reviewerAvailable
        ? "Waiting for verified worker and reviewer capacity"
        : !heldPair.reviewerAvailable
        ? "Waiting for verified reviewer capacity"
        : !heldPair.workerAvailable
        ? "Waiting for verified worker capacity"
        : "Waiting for sufficient capacity through review")
      : "No verified available worker and independent reviewer";
    const reason = status === "active"
      ? "Existing work remains owned"
      : status === "manual"
      ? "Josh's manual work remains pending"
      : !ready.has(key)
      ? "Waiting for prerequisites"
      : !choice
      ? (evidence.pendingReasons?.[key] ?? capacityReason)
      : "Dependency-clear with independent review";
    const openBlockers = !ready.has(key) && status === "waiting"
      ? [...(blockersByIssue.get(key) ?? [])].sort()
      : [];
    const ownedByRun = status === "active" ? evidence.ownedByOtherRun?.[key] : undefined;
    result.push({
      key,
      status,
      reason,
      criticalMinutes: critical(key),
      sharedBy: dependents.get(key)?.size ?? 0,
      ...(issue.labels.some((label) => label.toLowerCase() === "josh")
        ? { manualPending: true }
        : {}),
      ...(openBlockers.length ? { blockedBy: openBlockers } : {}),
      ...(ownedByRun ? { ownedByRun } : {}),
      ...(choice ? { choice } : heldPair ? { choice: heldPair } : {}),
    });
  }
  result.sort((a, b) =>
    b.criticalMinutes - a.criticalMinutes || b.sharedBy - a.sharedBy || a.key.localeCompare(b.key)
  );
  // Local live jobs are already deducted once; use the remaining places directly.
  let places = evidence.places;
  let selected = new Map<string, PlanChoice>();
  function assign(
    key: string,
    current: Map<string, PlanChoice>,
    seen: Set<string>,
  ): Map<string, PlanChoice> | undefined {
    for (const choice of feasible.get(key) ?? []) {
      const reviewer = choice.reviewer;
      if (seen.has(reviewer)) continue;
      const capacity = evidence.reviewerSlots[reviewer] ?? 0;
      if (capacity === 0) continue;
      const occupants = [...current].filter(([, assigned]) => assigned.reviewer === reviewer);
      if (occupants.length < capacity) {
        const next = new Map(current);
        next.set(key, choice);
        return next;
      }
      for (const [occupant] of occupants) {
        const remaining = new Map(current);
        remaining.delete(occupant);
        const relocated = assign(occupant, remaining, new Set([...seen, reviewer]));
        if (relocated) {
          relocated.set(key, choice);
          return relocated;
        }
      }
    }
    return undefined;
  }
  for (const item of result) {
    if (item.status !== "candidate") continue;
    if (places === 0) {
      item.status = "waiting";
      item.reason = "Waiting for an available place";
      if (evidence.waitPlaceDetail) item.waitDetail = evidence.waitPlaceDetail;
      continue;
    }
    const next = assign(item.key, selected, new Set());
    if (!next) {
      item.status = "waiting";
      item.reason = "Waiting for an independent reviewer";
      continue;
    }
    selected = next;
    places--;
  }
  for (const item of result) {
    if (item.status === "candidate") item.choice = selected.get(item.key);
  }
  return result;
}

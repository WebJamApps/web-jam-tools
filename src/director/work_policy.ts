/** Recheck the whole plan and merge queue immediately before a new issue handoff. */
import { type DiscoveryProducer, refreshDirectorDiscovery } from "./discovery_seam.ts";
import { reviewerAllowanceFor } from "./capacity_plan.ts";
import { exactReviewer, sameReviewer } from "./launch_models.ts";
import { modelIdentity } from "./model_identity.ts";
import { planDiscovery, type PlanEvidence, questionHeld } from "./plan.ts";
import { type QueueSource, refreshReviewQueue } from "./queue_run.ts";
import { activeAssignment, allowanceForWorker, isActive, type WorkerRef } from "./record.ts";
import { type DirectorOptions, requireNoQuestion } from "./run.ts";
import { readRun } from "./store.ts";
import { DirectorRefusal } from "./identity.ts";
import type { PendingReservationRef } from "./terminal_capacity.ts";
import { splitTrackedWork } from "./urgent_selection.ts";
import { readReviewRanks, reviewerEligible, type ReviewRanks } from "./reviewer_eligibility.ts";

export async function verifyNewWorkPolicy(
  runId: string,
  target: { repository: string; number: number; worker: WorkerRef },
  source: {
    discover: DiscoveryProducer;
    plan: (pending?: PendingReservationRef) => Promise<PlanEvidence>;
    queue: QueueSource;
    reviewRanks?: () => Promise<ReviewRanks>;
  },
  options: DirectorOptions = {},
  pending?: PendingReservationRef,
): Promise<string> {
  const snapshot = await refreshDirectorDiscovery(runId, source.discover, options);
  const run = await readRun(runId, options);
  if (!("record" in run)) throw new DirectorRefusal("unreadable", "The active run cannot be read");
  const key = `${target.repository}#${target.number}`.toLowerCase();
  const active = run.record.assignments.filter((item) => isActive(item) && item.targetKind !== "pr")
    .filter((item) =>
      !(pending && pending.runId === runId && item.key.toLowerCase() === key &&
        item.status === "intended" && item.handoffs.at(-1)?.id === pending.handoffId &&
        item.worker.model === target.worker.model && item.worker.tool === target.worker.tool &&
        item.worker.effort === target.worker.effort &&
        item.worker.ultracode === target.worker.ultracode)
    )
    .map((item) => item.key.toLowerCase());
  const evidence = await source.plan(pending);
  const tracked = splitTrackedWork(run.record.scope, snapshot, active);
  const plan = planDiscovery(snapshot, {
    ...evidence,
    active: [...new Set([...evidence.active, ...tracked.inside])],
    held: questionHeld(run.record, snapshot),
  });
  const candidate = plan.find((item) => item.key === key);
  if (
    candidate?.status !== "candidate" || candidate.choice?.worker !== target.worker.model ||
    candidate.choice.tool !== target.worker.tool ||
    candidate.choice.effort !== target.worker.effort ||
    candidate.choice.allowance !== allowanceForWorker(target.worker)
  ) {
    const workerAllowance = allowanceForWorker(target.worker);
    const workerDiag = workerAllowance
      ? evidence.allowanceDiagnostics?.[workerAllowance]
      : undefined;
    const reviewAllowance = candidate?.choice && reviewerAllowanceFor(candidate.choice.reviewer);
    const reviewDiag = evidence.allowanceDiagnostics?.[reviewAllowance ?? "codex"];
    const detail = candidate?.waitDetail ??
      (workerDiag && !workerDiag.fits ? workerDiag.detail : undefined) ??
      (reviewDiag && !reviewDiag.fits ? reviewDiag.detail : undefined) ??
      (candidate?.status === "waiting" ? candidate.reason : undefined);
    throw new DirectorRefusal(
      "conflict",
      detail
        ? `The current plan does not select this worker and issue: ${detail}`
        : "The current plan does not select this worker and issue",
    );
  }
  let eligible = false;
  try {
    const ranks = await (source.reviewRanks ?? (() => readReviewRanks(options.env)))();
    eligible = reviewerEligible(
      target.worker.model,
      candidate.choice.reviewer,
      evidence.contributors[key],
      ranks,
    );
  } catch {
    throw new DirectorRefusal("unreadable", "Reviewer eligibility cannot be verified");
  }
  if (!eligible) {
    throw new DirectorRefusal("conflict", "The reviewer is not independent and eligible");
  }
  const queue = await refreshReviewQueue(runId, source.queue, undefined, options);
  if (!queue.mayAssignNewIssues) {
    throw new DirectorRefusal("conflict", "The review queue is at its limit or unreadable");
  }
  // Josh may have been asked something while the queue was read.
  const latest = await readRun(runId, options);
  if (!("record" in latest)) {
    throw new DirectorRefusal("unreadable", "The active run cannot be read");
  }
  requireNoQuestion(latest.record, key);
  // The exact model keeps the tool and version that this capacity was reserved for.
  const reviewer = candidate.choice.reviewer;
  if (pending) {
    // The launch uses up a reservation that was sized for one reviewer, so no other can stand in.
    const saved = await readRun(pending.runId, options);
    const held = "record" in saved ? activeAssignment(saved.record, pending.key) : undefined;
    const reserved = pending.reviewer ?? held?.issueReviewer;
    if (!held || (reserved !== undefined && !sameReviewer(reserved, reviewer))) {
      throw new DirectorRefusal("conflict", "The independent reviewer changed before launch");
    }
  }
  return exactReviewer(reviewer) ?? modelIdentity(reviewer)!;
}

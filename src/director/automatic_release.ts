/** The owner's evidence check. Call only under the ownership lock and then the run lock. */
import {
  type AllowanceReleaseRequest,
  type AllowanceReservation,
  type Assignment,
  attemptReservation,
  type ContinuationRecord,
  isActive,
  prestartRefusalReason,
  releaseAllowanceShares,
  reservationRoles,
  type RunRecord,
} from "./record.ts";
import { localRecoverySource } from "./recovery_source.ts";
import type { DirectorOptions } from "./run.ts";
import { isDirectCoordinatorReview, readAttemptActivity } from "./terminal_capacity.ts";

function candidates(record: RunRecord, assignment: Assignment) {
  const handoff = assignment.handoffs.at(-1);
  if (
    record.status === "complete" || !isActive(assignment) || !handoff ||
    isDirectCoordinatorReview(record, assignment)
  ) return [];
  const knownOwner = (generation?: number) =>
    generation === undefined ||
    generation === record.coordinator.generation ||
    record.previousCoordinators.some((owner) => owner.generation === generation);
  if (
    !knownOwner(handoff.coordinatorGeneration) ||
    !knownOwner(handoff.launchRefusal?.coordinatorGeneration)
  ) return [];
  const { worker, continuation, worktree } = assignment;
  const knownContinuation = (item: ContinuationRecord) =>
    knownOwner(item.coordinatorGeneration) &&
    (!item.native || (item.native.sessionId === worker.sessionRef && !!item.native.delivery)) &&
    (!item.external || item.external.sessionId === worker.sessionRef);
  const { outcome, started } = handoff;
  const refusal = prestartRefusalReason(assignment);
  const verified = assignment.status === "dispatched" && outcome?.status === "dispatched" &&
    worker.sessionRef && outcome.sessionRef === worker.sessionRef &&
    outcome.reportedModel === worker.model &&
    (!started ||
      (started.sessionRef === worker.sessionRef && started.reportedModel === worker.model &&
        (!started.worktree || !worktree || started.worktree === worktree)));
  if (!refusal && !verified) return [];

  const requests: AllowanceReleaseRequest[] = [];
  const handoffId = handoff.id;
  function consider(
    continuationId: string | undefined,
    refused: boolean,
    at: string,
    reservation: AllowanceReservation = attemptReservation(
      assignment,
      continuationId ? "continuation" : "original",
    ),
  ) {
    if (reservation.releasedAt) return;
    const shares = reservation.allowances.flatMap((allowance) => {
      const roles = reservationRoles(record, assignment, handoffId, reservation, allowance);
      if (
        roles.includes("reviewer") ||
        reservation.releases?.some((item) => item.allowance === allowance)
      ) return [];
      return [{ allowance, roles, amount: reservation.minimums?.[allowance] }];
    });
    if (!shares.length) return;
    requests.push({
      runId: record.runId,
      coordinatorSessionId: record.coordinator.sessionId,
      coordinatorGeneration: record.coordinator.generation,
      key: assignment.key,
      handoffId,
      continuationId,
      worker,
      worktree,
      shares,
      basis: refused ? "launch-refused" : "turn-ended",
      reason: refused ? "Verified refusal before delivery" : "Verified terminal worker turn",
      evidence: `${worker.tool}:${continuationId ?? handoffId}:${at}`,
    });
  }
  // Resolve an inherited estimate before changing the original that supplied it.
  const observed = continuation?.outcome;
  if (
    continuation && knownContinuation(continuation) &&
    observed?.status === "observed" &&
    (!observed.attempted || observed.turnStatus)
  ) {
    consider(continuation.id, !observed.attempted, observed.recordedAt);
  }
  // A refusal can reserve its successor atomically. Only the archived receipt proves
  // that the predecessor was refused, never the mere existence of its successor.
  for (const prior of assignment.previousContinuations ?? []) {
    if (assignment.previousContinuations!.filter((item) => item.id === prior.id).length !== 1) {
      continue;
    }
    const saved = assignment.settledContinuations?.find((item) => item.id === prior.id);
    if (
      saved && knownOwner(prior.coordinatorGeneration) && !saved.attempted &&
      prior.outcome?.status === "observed" &&
      !prior.outcome.attempted && prior.recovery?.decision === "refused-before-delivery"
    ) {
      consider(prior.id, true, prior.outcome.recordedAt, saved.allowanceReservation);
    } else if (
      saved?.attempted && saved.allowanceReservation.activityUnverified &&
      knownContinuation(prior) &&
      prior.outcome?.status === "observed" && prior.outcome.attempted &&
      prior.outcome.turnStatus
    ) {
      consider(prior.id, false, prior.outcome.recordedAt, saved.allowanceReservation);
    }
  }
  if (refusal && handoff.launchRefusal) consider(undefined, true, handoff.launchRefusal.recordedAt);
  else if (
    outcome?.turnStatus && (!continuation || continuation.allowanceReservation ||
      continuation.outcome?.status === "observed")
  ) {
    consider(undefined, false, outcome.recordedAt);
  }
  return requests;
}

export function needsReleaseCheck(record: RunRecord): boolean {
  return record.assignments.some((item) => candidates(record, item).length > 0);
}

/** Unreadable activity must not lose the outcome or silently free the worker in another run. */
export async function reconcileAllowances(
  record: RunRecord,
  options: DirectorOptions,
  now: string,
) {
  const inspect = options.inspectAllowanceWorker ?? localRecoverySource(options);
  let next = record;
  for (const [index, assignment] of record.assignments.entries()) {
    const requests = candidates(record, assignment);
    if (!requests.length) continue;
    let active;
    try {
      if ((await inspect(structuredClone(assignment))).worker === "stopped") {
        active = await readAttemptActivity(record, assignment, options);
      }
    } catch { /* Keep this attempt until the owner can verify activity. */ }
    for (const request of requests) {
      if (active && !active(request.continuationId)) {
        next = releaseAllowanceShares(next, request, now);
        continue;
      }
      // An intended PR is already counted in full. For an observed turn also
      // preserve conflicting activity for Directors that can only read this record.
      if (request.basis === "launch-refused" && !request.continuationId) continue;
      if (request.continuationId && request.continuationId !== assignment.continuation?.id) {
        continue;
      }
      const attempt = request.continuationId
        ? assignment.continuation!
        : assignment.handoffs.at(-1)!;
      if (attempt.allowanceReservation?.activityUnverified) continue;
      if (next === record) next = structuredClone(record);
      const copy = next.assignments[index];
      const target = request.continuationId ? copy.continuation! : copy.handoffs.at(-1)!;
      target.allowanceReservation = {
        ...attemptReservation(copy, request.continuationId ? "continuation" : "original"),
        activityUnverified: true,
      };
    }
  }
  return next;
}

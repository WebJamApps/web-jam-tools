/** Rebuild advisory state after a takeover without retrying an uncertain external action. */
import type { DiscoveryProducer } from "./discovery_seam.ts";
import type { PlanEvidence } from "./plan.ts";
import { replanRun } from "./plan_run.ts";
import { type QueueSource, refreshReviewQueue } from "./queue_run.ts";
import { revalidateOperatorLimits } from "./operator_capacity.ts";
import {
  type NativeContinuationDependencies,
  observeNativeContinuation,
} from "./native_continue.ts";
import {
  ACTIVE_STATUSES,
  allowanceForWorker,
  type Assignment,
  assignmentAllowances,
  hasBlockingQuestion,
  hasPendingWriteForPr,
  nativeDeliveryOwner,
  prestartRefusalReason,
  type RunRecord,
} from "./record.ts";
import { type ListRequest, verifyListRequest } from "./invocation.ts";
import { readHumanMessages } from "./human_messages.ts";
import {
  type DirectorOptions,
  finishRecovery,
  type ReadUnder,
  recoverFailedPrLaunch,
  releaseRecoveryHold,
  resumeRun,
} from "./run.ts";
import { readRun } from "./store.ts";
import { workerChecks } from "./worker_notices.ts";

function unresolvedIntent(
  record: import("./record.ts").RunRecord,
  intent: { assignment: string; handoffId: string; status: string },
): boolean {
  if (intent.status !== "launching") return true;
  const outcome = record.assignments.find((assignment) =>
    assignment.key.toLowerCase() === intent.assignment.toLowerCase() &&
    assignment.handoffs.some((handoff) => handoff.id === intent.handoffId)
  )?.handoffs.find((handoff) => handoff.id === intent.handoffId)?.outcome;
  return !outcome || !["dispatched", "failed"].includes(outcome.status);
}

/** Whether Josh's list request still stands after a restart, or why it cannot be confirmed. */
async function recoveredListRequest(
  run: RunRecord,
  options: DirectorOptions,
): Promise<ListRequest | { unverified: string }> {
  try {
    return await verifyListRequest(
      run,
      ({ tool = "codex", sessionId }) => readHumanMessages({ tool, sessionId }, options),
    );
  } catch (error) {
    return { unverified: error instanceof Error ? error.message : String(error) };
  }
}

export interface RecoverySources {
  nativeReceipt?: NativeContinuationDependencies;
  discover?: DiscoveryProducer;
  plan?: () => Promise<PlanEvidence>;
  queue?: QueueSource;
  /** Reads the actual worker and worktree, including any uncommitted work; never starts a worker. */
  inspect?: (assignment: Assignment) => Promise<{
    worker: "running" | "stopped" | "unknown";
    worktree: "unchanged" | "changed" | "unknown" | "none";
    publication?: { author: string; digest: string };
  }>;
}

/** Recheck a held worker and the remaining plan before allowing a guarded retry. */
export async function reconcileHeldAssignment(
  runId: string,
  key: string,
  sources: {
    nativeReceipt?: NativeContinuationDependencies;
    inspect: NonNullable<RecoverySources["inspect"]>;
    checkPlan: (record: import("./record.ts").RunRecord, key: string) => Promise<boolean>;
    checkObsoletePlan?: (record: import("./record.ts").RunRecord, key: string) => Promise<boolean>;
    checkUnusedRepairRelease?: (
      record: import("./record.ts").RunRecord,
      key: string,
    ) => Promise<{ live: import("./pull_requests.ts").PullRequest; baseTip: string } | false>;
  },
  options: DirectorOptions = {},
) {
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.recoveryPending !== undefined ||
    !saved.record.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase())
  ) {
    throw new Error("The assignment has no recovery hold");
  }
  const current = saved.record.assignments.find((item) =>
    item.key.toLowerCase() === key.toLowerCase() && ACTIVE_STATUSES.includes(item.status)
  );
  const transfer = saved.record.transferIntents?.find((item) =>
    item.assignment.toLowerCase() === key.toLowerCase() && item.status !== "completed"
  );
  if (
    current?.continuation?.native &&
    ((current.skill === "work-issue" && current.continuation.outcome?.status !== "observed") ||
      (current.skill === "fix-pr" &&
        saved.record.recoveryReceiptHolds?.some((hold) =>
          hold.key.toLowerCase() === key.toLowerCase() &&
          hold.continuationId === current.continuation?.id
        )))
  ) {
    if (current.skill === "work-issue") {
      const evidence = await sources.inspect(structuredClone(current));
      if (evidence?.worker !== "stopped" || !["unchanged", "changed"].includes(evidence.worktree)) {
        throw new Error("The issue worker or checkout is unverified");
      }
    }
    return await observeNativeContinuation(
      runId,
      key,
      current.continuation.id,
      options,
      sources.nativeReceipt,
    );
  }
  if (/^pr:/i.test(key) && !transfer) {
    if (
      [...saved.record.routingIntents ?? [], ...saved.record.staleIntents ?? []].some((intent) =>
        intent.assignment.toLowerCase() === key.toLowerCase() &&
        unresolvedIntent(saved.record, intent)
      )
    ) throw new Error("An earlier launch outcome remains uncertain");
    const latest = current ??
      saved.record.assignments.findLast((item) => item.key.toLowerCase() === key.toLowerCase());
    const action = latest?.prAction;
    const handoff = latest?.handoffs.at(-1);
    if (!latest || latest.targetKind !== "pr" || !action || !latest.pullRequest || !handoff) {
      throw new Error("The held pull request has no verifiable saved attempt");
    }
    if (
      saved.record.repairCheckouts?.some((claim) =>
        !["consumed", "cancelled"].includes(claim.status) &&
        claim.repository.toLowerCase() === latest.repository.toLowerCase() &&
        claim.number === latest.number
      )
    ) throw new Error("An unresolved repair checkout claim remains");
    if (current?.status === "dispatched") {
      const observed = await sources.inspect(structuredClone(current));
      if (observed?.worker === "running") {
        throw new Error(
          "A pull request worker is still running; reconnect and keep its assignment",
        );
      }
      throw new Error("A dispatched pull request worker cannot be cleared as a failed launch");
    }
    if (current?.status === "identity-mismatch") {
      throw new Error("The pull request worker identity mismatch requires reconciliation");
    }
    if (action.launchConsumed === true) {
      throw new Error(
        "An external action outcome remains uncertain: the PR launch was already consumed",
      );
    }
    if (
      handoff.started || latest.worker.sessionRef || handoff.outcome?.sessionRef ||
      latest.continuation
    ) {
      throw new Error("An external action outcome remains uncertain");
    }
    if (
      saved.record.reviewPosts?.some((post) =>
        post.handoffId === handoff.id ||
        (post.key.toLowerCase() === key.toLowerCase() && post.head === action.head &&
          post.baseTip === action.baseTip &&
          (post.baseBranch === undefined || post.baseBranch === action.baseBranch))
      )
    ) {
      throw new Error("A guarded review post already exists for this pull request attempt");
    }
    if (hasPendingWriteForPr(saved.record, latest.repository, latest.number, action.head)) {
      throw new Error("An outstanding write blocks releasing this pull request hold");
    }
    if (
      !prestartRefusalReason(latest)
    ) {
      throw new Error(
        "A recorded launch refusal before worker start is required to clear this PR hold",
      );
    }
    if (current) {
      if (
        (current.status !== "intended" && current.status !== "uncertain") ||
        (handoff.outcome && handoff.outcome.status !== "uncertain")
      ) {
        throw new Error("The active pull request attempt cannot be recorded as failed");
      }
    } else if (latest.status !== "failed" || handoff.outcome?.status !== "failed") {
      throw new Error("The saved pull request attempt is not a recorded failed launch");
    }
    const evidence = await sources.inspect(structuredClone(latest));
    if (evidence?.worker === "running") {
      throw new Error("A conflicting reviewer or worker process is still running");
    }
    if (!evidence || evidence.worker !== "stopped" || evidence.worktree !== "unchanged") {
      throw new Error("Worker or worktree evidence is not safe for PR recovery");
    }
    const currentPlan = await sources.checkPlan(structuredClone(saved.record), key) === true;
    const obsolete = !currentPlan && sources.checkObsoletePlan &&
      await sources.checkObsoletePlan(structuredClone(saved.record), key) === true;
    const unusedRelease = !currentPlan && !obsolete && latest.skill === "fix-pr" &&
        sources.checkUnusedRepairRelease
      ? await sources.checkUnusedRepairRelease(structuredClone(saved.record), key)
      : false;
    const validUnusedRelease = unusedRelease &&
      unusedRelease.live.state === "open" &&
      unusedRelease.live.repository.toLowerCase() === latest.repository.toLowerCase() &&
      unusedRelease.live.number === latest.number &&
      unusedRelease.live.baseBranch === action.baseBranch &&
      /^[0-9a-f]{40}$/i.test(unusedRelease.live.head) &&
      unusedRelease.live.head !== action.head &&
      /^[0-9a-f]{40}$/i.test(unusedRelease.baseTip);
    if (!currentPlan && !obsolete && !validUnusedRelease) {
      throw new Error("The current PR queue or review eligibility does not authorize recovery");
    }
    return await recoverFailedPrLaunch(
      runId,
      key,
      handoff.id,
      JSON.stringify(saved.record),
      prestartRefusalReason(latest)!,
      options,
      obsolete
        ? async (record) => {
          const refreshed = record.assignments.findLast((item) =>
            item.key.toLowerCase() === key.toLowerCase()
          );
          if (!refreshed) return false;
          const observed = await sources.inspect(structuredClone(refreshed));
          return observed?.worker === "stopped" && observed.worktree === "unchanged" &&
            await sources.checkObsoletePlan!(record, key) === true;
        }
        : validUnusedRelease
        ? async (record) => {
          const refreshed = record.assignments.findLast((item) =>
            item.key.toLowerCase() === key.toLowerCase()
          );
          if (!refreshed) return false;
          const observed = await sources.inspect(structuredClone(refreshed));
          if (observed?.worker !== "stopped" || observed.worktree !== "unchanged") return false;
          const again = await sources.checkUnusedRepairRelease!(record, key);
          return !!again && JSON.stringify(again) === JSON.stringify(unusedRelease);
        }
        : undefined,
      validUnusedRelease
        ? { live: unusedRelease.live, observedBaseTip: unusedRelease.baseTip }
        : undefined,
    );
  }
  const prelaunch = [...saved.record.routingIntents ?? [], ...saved.record.staleIntents ?? []]
    .some((intent) =>
      intent.assignment.toLowerCase() === key.toLowerCase() &&
      (intent.status === "intended" || intent.status === "verified") &&
      current?.status === "intended" && current.handoffs.at(-1)?.id === intent.handoffId
    );
  if (
    [...saved.record.routingIntents ?? [], ...saved.record.staleIntents ?? []].some((intent) =>
      intent.assignment.toLowerCase() === key.toLowerCase() && intent.status === "launching" &&
      unresolvedIntent(saved.record, intent)
    )
  ) throw new Error("An earlier launch outcome remains uncertain");
  if (!current) {
    if (
      transfer || saved.record.routingIntents?.some((item) =>
        item.assignment.toLowerCase() === key.toLowerCase() && unresolvedIntent(saved.record, item)
      ) ||
      saved.record.staleIntents?.some((item) =>
        item.assignment.toLowerCase() === key.toLowerCase() && unresolvedIntent(saved.record, item)
      )
    ) {
      throw new Error("An unresolved handoff remains");
    }
  } else {
    const observed = transfer
      ? saved.record.assignments.find((item) =>
        item.key.toLowerCase() === key.toLowerCase() &&
        item.handoffs.at(-1)?.id === transfer.previousHandoffId && item.status === "released"
      )
      : current;
    if (
      !observed || current.prAction?.launchConsumed || observed.status === "uncertain" ||
      observed.status === "identity-mismatch" ||
      (!observed.handoffs.at(-1)?.outcome && !prelaunch) ||
      observed.continuation && !observed.continuation.outcome
    ) {
      throw new Error("An external action outcome remains uncertain");
    }
    const evidence = prelaunch && !transfer && observed === current && !observed.continuation &&
        !observed.worker.sessionRef && !observed.worktree && !observed.handoffs.at(-1)?.outcome
      ? { worker: "stopped" as const, worktree: "none" as const }
      : await sources.inspect(structuredClone(observed));
    if (
      !evidence || evidence.worker !== "stopped" ||
      evidence.worktree !== (observed.worktree ? "unchanged" : "none")
    ) {
      throw new Error("Worker or worktree evidence is not safe for a retry");
    }
  }
  if (await sources.checkPlan(structuredClone(saved.record), key) !== true) {
    throw new Error("The remaining plan does not authorize this retry");
  }
  return await releaseRecoveryHold(runId, key, JSON.stringify(saved.record), options);
}

export async function resumeAndReconcile(
  runId: string | undefined,
  sources: RecoverySources | ((runId: string, owner: ReadUnder) => RecoverySources),
  options: DirectorOptions = {},
) {
  const resumed = await resumeRun(runId, { ...options, markRecovery: true });
  if (resumed.kind !== "resumed") return resumed;
  const id = resumed.record.runId;
  // Everything read and saved from here on belongs to the owner that this resume made.
  const readUnder = resumed.record.coordinator;
  const recoveryOptions = { ...options, markRecovery: true, readUnder };
  const currentSources = typeof sources === "function" ? sources(id, readUnder) : sources;
  if (!currentSources.queue || !currentSources.inspect) {
    throw new Error("Fresh queue and worker evidence are required for recovery");
  }
  if (resumed.record.scope.kind !== "prs") {
    if (!currentSources.discover || !currentSources.plan) {
      throw new Error("Fresh discovery and planning evidence are required for recovery");
    }
    await replanRun(id, currentSources.discover, await currentSources.plan(), recoveryOptions);
  }
  await refreshReviewQueue(id, currentSources.queue, undefined, recoveryOptions);
  const current = await readRun(id, recoveryOptions);
  if (!("record" in current)) throw new Error("The run cannot be read during recovery");
  const operatorLimits = await revalidateOperatorLimits(id, recoveryOptions);
  const unverifiedAllowances = new Set(
    operatorLimits.reports.filter((item) => item.status === "unverified").map((item) =>
      item.allowance
    ),
  );
  const report = [];
  const checks = workerChecks(current.record);
  const holds = new Set<string>();
  const receiptHolds: NonNullable<import("./record.ts").RunRecord["recoveryReceiptHolds"]> = [];
  for (
    const assignment of current.record.assignments.filter((item) =>
      ACTIVE_STATUSES.includes(item.status)
    )
  ) {
    let evidence: Awaited<ReturnType<NonNullable<RecoverySources["inspect"]>>>;
    try {
      evidence = await currentSources.inspect(structuredClone(assignment));
    } catch {
      evidence = { worker: "unknown", worktree: "unknown" };
    }
    if (
      !evidence || !["running", "stopped", "unknown"].includes(evidence.worker) ||
      !["unchanged", "changed", "unknown", "none"].includes(evidence.worktree) ||
      (assignment.worktree && evidence.worktree === "none")
    ) {
      evidence = { worker: "unknown", worktree: "unknown" };
    }
    const pendingHandoff = !assignment.handoffs.at(-1)?.outcome;
    // launchConsumed records a worker launch, not publication. Once its handoff is
    // observed as dispatched it is no longer an unknown launch outcome.
    const uncertainPush = assignment.prAction?.launchConsumed === true &&
      assignment.handoffs.at(-1)?.outcome?.status !== "dispatched";
    const allowance = assignment.allowance ?? allowanceForWorker(assignment.worker);
    const unverifiedLimit = !operatorLimits.valid ||
      (allowance !== undefined && unverifiedAllowances.has(allowance));
    const continuation = assignment.continuation;
    const priorHold = resumed.record.recoveryHolds?.some((item) =>
      item.toLowerCase() === assignment.key.toLowerCase()
    );
    const priorReceipt = resumed.record.recoveryReceiptHolds?.some((item) =>
      item.key.toLowerCase() === assignment.key.toLowerCase() &&
      item.continuationId === continuation?.id &&
      [current.record.coordinator, ...current.record.previousCoordinators].some((owner) =>
        item.coordinatorSessionId === owner.sessionId &&
        item.coordinatorGeneration === owner.generation &&
        (owner.generation === current.record.coordinator.generation ||
          (continuation?.native &&
            owner.generation >= (continuation.coordinatorGeneration ?? Infinity)))
      )
    );
    if (
      ((assignment.skill === "fix-pr" && assignment.prAction) ||
        (assignment.skill === "work-issue" && continuation?.native)) &&
      continuation &&
      continuation.outcome?.status !== "observed" &&
      (continuation.native || continuation.external) && assignment.status === "dispatched" &&
      assignment.handoffs.at(-1)?.outcome?.status === "dispatched" &&
      (continuation.native
        ? nativeDeliveryOwner(current.record, assignment)
        : continuation.coordinatorGeneration === current.record.coordinator.generation &&
          continuation.external?.coordinatorSessionId === current.record.coordinator.sessionId) &&
      (!priorHold || priorReceipt) && !pendingHandoff && !unverifiedLimit &&
      !hasBlockingQuestion(current.record, assignment.key, assignmentAllowances(assignment))
    ) {
      receiptHolds.push({
        key: assignment.key.toLowerCase(),
        continuationId: continuation.id,
        coordinatorSessionId: current.record.coordinator.sessionId,
        coordinatorGeneration: current.record.coordinator.generation,
      });
    }
    if (
      evidence.worker !== "stopped" || evidence.worktree === "changed" ||
      evidence.worktree === "unknown" || pendingHandoff || uncertainPush ||
      unverifiedLimit ||
      assignment.status === "uncertain" || assignment.status === "identity-mismatch" ||
      (assignment.continuation && assignment.continuation.outcome?.status !== "observed")
    ) holds.add(assignment.key);
    const check = checks.find((item) => item.key === assignment.key);
    report.push({
      ...(check ? { nextCheck: check.nextCheck } : {}),
      key: assignment.key,
      worker: evidence.worker,
      worktree: evidence.worktree,
      pendingHandoff,
      uncertainPush,
    });
  }
  const transfers = (current.record.transferIntents ?? []).filter((intent) =>
    intent.status !== "completed"
  );
  for (const intent of transfers) holds.add(intent.assignment);
  for (const intent of current.record.routingIntents ?? []) {
    if (unresolvedIntent(current.record, intent)) holds.add(intent.assignment);
  }
  for (const intent of current.record.staleIntents ?? []) {
    if (unresolvedIntent(current.record, intent)) holds.add(intent.assignment);
  }
  for (const claim of current.record.repairCheckouts ?? []) {
    if (!["consumed", "cancelled"].includes(claim.status)) {
      holds.add(`pr:${claim.repository.toLowerCase()}#${claim.number}`);
    }
  }
  for (const post of current.record.reviewPosts ?? []) {
    if (post.status === "posting") holds.add(post.key);
  }
  const safeReceiptHolds = receiptHolds.filter((item) =>
    [...holds].some((key) => key.toLowerCase() === item.key) &&
    !transfers.some((intent) => intent.assignment.toLowerCase() === item.key) &&
    ![...current.record.routingIntents ?? [], ...current.record.staleIntents ?? []].some((intent) =>
      intent.assignment.toLowerCase() === item.key && unresolvedIntent(current.record, intent)
    ) &&
    !current.record.repairCheckouts?.some((claim) =>
      !["consumed", "cancelled"].includes(claim.status) &&
      `pr:${claim.repository}#${claim.number}`.toLowerCase() === item.key
    ) &&
    !current.record.reviewPosts?.some((post) =>
      post.status === "posting" && post.key.toLowerCase() === item.key
    )
  );
  const outstandingTransfers = transfers.map((intent) => intent.id);
  let saved = await finishRecovery(
    id,
    JSON.stringify(current.record),
    [...holds],
    recoveryOptions,
    safeReceiptHolds,
  );
  // Persist the hold first. A crash or an unavailable history leaves a repeatable observation,
  // never a fresh delivery. The observer rechecks the exact run under both locks.
  for (const hold of safeReceiptHolds) {
    const assignment = saved.assignments.find((item) =>
      item.continuation?.id === hold.continuationId
    );
    if (!assignment?.continuation?.native) continue;
    if (
      assignment.skill === "work-issue" &&
      !report.some((item) =>
        item.key === assignment.key && item.worker === "stopped" &&
        (item.worktree === "changed" || item.worktree === "unchanged")
      )
    ) continue;
    try {
      saved = await observeNativeContinuation(
        id,
        hold.key,
        hold.continuationId,
        recoveryOptions,
        currentSources.nativeReceipt,
      );
    } catch {
      const latest = await readRun(id, recoveryOptions);
      if (
        !("record" in latest) ||
        JSON.stringify(latest.record.coordinator) !== JSON.stringify(saved.coordinator)
      ) {
        throw new Error("Run ownership changed during receipt recovery");
      }
      saved = latest.record;
    }
  }
  return {
    kind: "reconciled" as const,
    record: saved,
    assignments: report.map((item) => {
      const assignment = saved.assignments.find((a) =>
        a.key === item.key && ACTIVE_STATUSES.includes(a.status)
      );
      const native = assignment?.continuation?.native;
      if (assignment?.skill !== "work-issue" || !native) return item;
      return { ...item, delivery: native.delivery ? "verified" : "unknown" };
    }),
    outstandingTransfers,
    operatorLimits: operatorLimits.reports,
    ...(saved.scope.kind === "prs"
      ? { listRequest: await recoveredListRequest(saved, recoveryOptions) }
      : {}),
  };
}

/** Rebuild advisory state after a takeover without retrying an uncertain external action. */
import {
  isUserTurnBoundary,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import { claudeSessionRecord } from "../../scripts/running-model.ts";
import { verifyAgySession } from "./agy.ts";
import { observeClaudeSettings, verifyClaudeSettings } from "./claude.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import {
  deliverReservedAgyContinuation,
  deliverReservedClaudeContinuation,
  type ResumeAgyOptions,
  type ResumeClaudeOptions,
  verifyAgyWorktree,
} from "./dispatch.ts";
import { verifyExternalReceipt } from "./external_receipt.ts";
import { invocationDigest } from "./invocation.ts";
import type { PlanEvidence } from "./plan.ts";
import { replanRun } from "./plan_run.ts";
import { worktreeFingerprint } from "./progress.ts";
import { type QueueSource, refreshReviewQueue } from "./queue_run.ts";
import { revalidateOperatorLimits } from "./operator_capacity.ts";
import {
  type NativeContinuationDependencies,
  observeNativeContinuation,
} from "./native_continue.ts";
import {
  ACTIVE_STATUSES,
  activeAssignment,
  allowanceForWorker,
  type Assignment,
  assignmentAllowances,
  blocksRunningWork,
  type ContinuationRecord,
  type ContinuationRecoveryDecision,
  hasBlockingQuestion,
  hasPendingWriteForPr,
  nativeDeliveryOwner,
  prestartRefusalReason,
  reservationReleased,
  type RunRecord,
} from "./record.ts";
import { type ListRequest, verifyListRequest } from "./invocation.ts";
import { readHumanMessages } from "./human_messages.ts";
import {
  type DirectorOptions,
  finishRecovery,
  type ReadUnder,
  reconcileWorkerAllowances,
  recoverFailedPrLaunch,
  refuseAgyTransfer,
  releaseRecoveryHold,
  resolveIssueContinuation,
  resumeRun,
} from "./run.ts";
import { readRun } from "./store.ts";
import { workerChecks } from "./worker_notices.ts";
import { agyWorkerRunningState } from "./terminal_capacity.ts";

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
  let saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.recoveryPending !== undefined ||
    !saved.record.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase())
  ) {
    throw new Error("The assignment has no recovery hold");
  }
  // An unused launch of an interrupted transfer to Antigravity ends here, so it can be made again.
  const launching = saved.record.transferIntents?.find((item) =>
    item.assignment.toLowerCase() === key.toLowerCase() && item.status === "launching"
  );
  if (launching) {
    // Only the launch and the hold that were read here may end. Another recovery can come between.
    const launchId = activeAssignment(saved.record, key)?.handoffs.at(-1)?.launchId;
    const { generation } = saved.record.coordinator;
    saved = {
      ...saved,
      record: await refuseAgyTransfer(runId, launching.id, launchId, options, { key, generation }),
    };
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
      { ...options, inspectAllowanceWorker: sources.inspect },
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
  const currentSources = typeof sources === "function" ? sources(id, readUnder) : sources;
  if (!currentSources.queue || !currentSources.inspect) {
    throw new Error("Fresh queue and worker evidence are required for recovery");
  }
  const recoveryOptions = {
    ...options,
    markRecovery: true,
    readUnder,
    inspectAllowanceWorker: currentSources.inspect,
  };
  await reconcileWorkerAllowances(id, recoveryOptions);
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
        (assignment.skill === "work-issue" &&
          (continuation?.native ||
            assignment.worker.tool === "codex" && continuation?.external))) &&
      continuation &&
      continuation.outcome?.status !== "observed" &&
      (continuation.native || continuation.external) && assignment.status === "dispatched" &&
      assignment.handoffs.at(-1)?.outcome?.status === "dispatched" &&
      (continuation.native
        ? nativeDeliveryOwner(current.record, assignment)
        : continuation.coordinatorGeneration === current.record.coordinator.generation &&
          continuation.external?.coordinatorSessionId === current.record.coordinator.sessionId) &&
      (!priorHold || priorReceipt) && !pendingHandoff && !unverifiedLimit &&
      !blocksRunningWork(current.record, assignment.key, assignmentAllowances(assignment))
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

export interface TrustedLaunchTrace {
  schema: 1;
  source: "codex-rollout" | "launcher-trace";
  complete: true;
  runId: string;
  key: string;
  continuationId: string;
  coordinatorSessionId: string;
  coordinatorGeneration?: number;
  workerTool: "agy" | "claude-code";
  sessionRef: string;
  model: string;
  worktree: string;
  startedAt: string;
  stoppedAt: string;
  stoppedBeforeProvider: true;
  stoppedAtStage: "verifyCoordinator" | "agy_resume_guard" | "handle-agy-tasks.sh" | "preflight";
  reason: string;
  providerInvoked: false;
  priorTurn: string;
}

/** Verify that a supplied launch trace proves an older invocation stopped before provider entry.
 * Older Director versions emitted no output that occurs solely before delivery for a saved
 * attempt, so every older attempt without a launcher receipt stays on hold. */
export async function verifyTrustedLaunchTrace(
  trace: unknown,
  context: {
    record: RunRecord;
    assignment: Assignment;
    continuation: ContinuationRecord;
    realPath?: (path: string) => Promise<string>;
  },
): Promise<{ ok: false; reason: string }> {
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) {
    return { ok: false, reason: "Launch trace is missing or malformed" };
  }
  const t = trace as Record<string, unknown>;
  if (t.schema !== 1) return { ok: false, reason: "Unsupported launch trace schema" };
  if (t.source !== "codex-rollout" && t.source !== "launcher-trace") {
    return {
      ok: false,
      reason: "Evidence source cannot prove pre-provider refusal for this invocation",
    };
  }
  if (t.complete !== true) return { ok: false, reason: "Launch trace is incomplete" };
  if (t.stoppedBeforeProvider !== true || t.providerInvoked !== false) {
    return { ok: false, reason: "Launch trace does not prove the provider never ran" };
  }
  if (
    !["verifyCoordinator", "agy_resume_guard", "handle-agy-tasks.sh", "preflight"].includes(
      String(t.stoppedAtStage),
    )
  ) {
    return { ok: false, reason: "Launch trace stop stage is not a verified pre-provider gate" };
  }
  if (typeof t.reason !== "string" || !t.reason.trim()) {
    return { ok: false, reason: "Launch trace lacks a refusal reason" };
  }
  if (
    t.runId !== context.record.runId ||
    typeof t.key !== "string" ||
    t.key.toLowerCase() !== context.assignment.key.toLowerCase() ||
    t.continuationId !== context.continuation.id ||
    t.workerTool !== context.assignment.worker.tool ||
    t.sessionRef !== context.assignment.worker.sessionRef ||
    t.model !== context.assignment.worker.model
  ) {
    return { ok: false, reason: "Launch trace does not match this run, assignment, or worker" };
  }
  if (
    t.coordinatorGeneration !== undefined &&
    context.continuation.coordinatorGeneration !== undefined &&
    t.coordinatorGeneration !== context.continuation.coordinatorGeneration
  ) {
    return { ok: false, reason: "Launch trace coordinator generation does not match this attempt" };
  }
  const allCoordinators = [context.record.coordinator, ...context.record.previousCoordinators];
  const expectedCoordinator = context.continuation.coordinatorGeneration !== undefined
    ? allCoordinators.find((c) => c.generation === context.continuation.coordinatorGeneration)
    : allCoordinators.find((c) => c.sessionId === t.coordinatorSessionId);
  if (!expectedCoordinator || t.coordinatorSessionId !== expectedCoordinator.sessionId) {
    return { ok: false, reason: "Launch trace coordinator session does not match this attempt" };
  }
  const realPath = context.realPath ?? Deno.realPath;
  if (
    typeof t.worktree !== "string" || !t.worktree.startsWith("/") || !context.assignment.worktree
  ) {
    return { ok: false, reason: "Launch trace worktree is missing" };
  }
  try {
    const [traceReal, savedReal] = await Promise.all([
      realPath(t.worktree),
      realPath(context.assignment.worktree),
    ]);
    if (traceReal !== savedReal) {
      return { ok: false, reason: "Launch trace checkout does not match the saved worktree" };
    }
  } catch {
    return { ok: false, reason: "Launch trace checkout could not be resolved" };
  }
  const startedAt = typeof t.startedAt === "string" ? Date.parse(t.startedAt) : NaN;
  const stoppedAt = typeof t.stoppedAt === "string" ? Date.parse(t.stoppedAt) : NaN;
  const intendedAt = Date.parse(context.continuation.intendedAt);
  if (
    !Number.isFinite(startedAt) || !Number.isFinite(stoppedAt) || !Number.isFinite(intendedAt) ||
    stoppedAt < startedAt
  ) {
    return { ok: false, reason: "Launch trace timestamps are invalid" };
  }
  // Reject reproductions captured on a later run rather than the original invocation.
  if (startedAt < intendedAt - 5_000 || startedAt > intendedAt + 5 * 60_000) {
    return {
      ok: false,
      reason: "Launch trace timestamp does not match the original continuation invocation",
    };
  }
  if (context.continuation.outcome?.recordedAt) {
    const recordedAt = Date.parse(context.continuation.outcome.recordedAt);
    if (Number.isFinite(recordedAt) && stoppedAt > recordedAt + 5_000) {
      return {
        ok: false,
        reason: "Launch trace ended after the attempt outcome was already recorded",
      };
    }
  }
  if (t.priorTurn !== undefined && (typeof t.priorTurn !== "string" || !t.priorTurn.trim())) {
    return { ok: false, reason: "Launch trace priorTurn is invalid" };
  }
  return {
    ok: false,
    reason:
      "Older continuation attempts without a launcher receipt cannot prove pre-delivery refusal from saved rollout output alone; keeping on hold",
  };
}

type TranscriptInspection =
  | { kind: "unchanged"; transcriptPath: string }
  | { kind: "arrived-finished"; transcriptPath: string }
  | { kind: "arrived-not-finished"; transcriptPath: string }
  | { kind: "older-terminal"; transcriptPath: string; lastTurn: string }
  | { kind: "conflict"; reason: string }
  | { kind: "unreadable"; reason: string };

type TranscriptRow = Record<string, unknown>;

function parseCompleteRows(text: string, allowTrailingPartial = false): TranscriptRow[] | null {
  if (text.length > 50_000_000) return null;
  const lines = text.split("\n");
  if (!text.endsWith("\n")) {
    if (!allowTrailingPartial) return null;
    lines.pop();
  }
  const rows: TranscriptRow[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      rows.push(parsed as TranscriptRow);
    } catch {
      return null;
    }
  }
  return rows;
}

function unwrapAgyPrompt(content: unknown): string | undefined {
  if (typeof content !== "string") return undefined;
  const wrapped = content.match(
    /^<USER_REQUEST>\n([\s\S]*)\n<\/USER_REQUEST>(?:\n<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>)?(?:\n<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>)?$/,
  );
  return wrapped ? wrapped[1] : content;
}

function extractClaudePrompt(row: TranscriptRow): string | undefined {
  const content = (row.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text") {
    return typeof content[0].text === "string" ? content[0].text : undefined;
  }
  return undefined;
}

async function locateWorkerTranscript(
  tool: "agy" | "claude-code",
  sessionId: string,
  env: (name: string) => string | undefined,
): Promise<string | undefined> {
  try {
    if (tool === "claude-code") {
      return await claudeSessionRecord(sessionId, env("HOME"));
    }
    const log = await Deno.readTextFile(
      env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
    );
    const rows = parseCompleteRows(log);
    if (!rows) return undefined;
    const paths = new Set(
      rows.filter((row) => row.conversationId === sessionId).map((row) => row.transcriptPath),
    );
    if (paths.size !== 1 || typeof [...paths][0] !== "string") return undefined;
    return [...paths][0] as string;
  } catch {
    return undefined;
  }
}

async function inspectExternalTranscript(
  tool: "agy" | "claude-code",
  assignment: Assignment,
  continuation: ContinuationRecord,
  env: (name: string) => string | undefined,
  workerIdle: boolean,
): Promise<TranscriptInspection> {
  const sessionId = assignment.worker.sessionRef;
  if (!sessionId) return { kind: "unreadable", reason: "Worker session reference is missing" };
  const located = await locateWorkerTranscript(tool, sessionId, env);
  const receipt = continuation.external;
  if (receipt) {
    if (!located || located !== receipt.transcriptPath) {
      return {
        kind: "conflict",
        reason: "Worker conversation transcript path changed or could not be verified",
      };
    }
    let text: string;
    try {
      text = await Deno.readTextFile(receipt.transcriptPath);
    } catch {
      return { kind: "unreadable", reason: "Conversation transcript could not be read" };
    }
    if (text.length < receipt.prefixLength) {
      return { kind: "conflict", reason: "Conversation transcript shrank below saved prefix" };
    }
    if (await invocationDigest(text.slice(0, receipt.prefixLength)) !== receipt.prefixDigest) {
      return { kind: "conflict", reason: "Conversation transcript prefix no longer matches" };
    }
    if (text.length === receipt.prefixLength) {
      return { kind: "unchanged", transcriptPath: receipt.transcriptPath };
    }
    try {
      if (await verifyExternalReceipt(tool, receipt)) {
        return { kind: "arrived-finished", transcriptPath: receipt.transcriptPath };
      }
    } catch { /* fall through to suffix inspection */ }
    const suffix = text.slice(receipt.prefixLength);
    const rows = parseCompleteRows(suffix, !workerIdle);
    if (!rows) {
      return { kind: "conflict", reason: "Conversation transcript suffix is unreadable" };
    }
    if (tool === "claude-code") {
      const users = rows.filter((row) => isUserTurnBoundary(row as TranscriptEntry));
      if (users.length === 1 && users[0].sessionId === receipt.sessionId) {
        const promptText = extractClaudePrompt(users[0]);
        if (
          typeof promptText === "string" &&
          await invocationDigest(promptText) === receipt.promptDigest
        ) {
          return { kind: "arrived-not-finished", transcriptPath: receipt.transcriptPath };
        }
      }
      return {
        kind: "conflict",
        reason: "Conversation transcript contains unexpected or mismatched events",
      };
    }
    const users = rows.filter((row) => row.type === "USER_INPUT" && row.source === "USER_EXPLICIT");
    if (
      users.length === 1 &&
      typeof users[0].step_index === "number" &&
      users[0].step_index > Number(receipt.priorTurn)
    ) {
      const promptText = unwrapAgyPrompt(users[0].content);
      if (
        typeof promptText === "string" &&
        await invocationDigest(promptText) === receipt.promptDigest
      ) {
        return { kind: "arrived-not-finished", transcriptPath: receipt.transcriptPath };
      }
    }
    return {
      kind: "conflict",
      reason: "Conversation transcript contains unexpected or mismatched events",
    };
  }
  // Older saved attempt without an external receipt.
  if (!located) {
    return { kind: "unreadable", reason: "Conversation transcript could not be located" };
  }
  let text: string;
  try {
    text = await Deno.readTextFile(located);
  } catch {
    return { kind: "unreadable", reason: "Conversation transcript could not be read" };
  }
  const rows = parseCompleteRows(text);
  if (!rows || rows.length === 0) {
    return { kind: "unreadable", reason: "Conversation transcript is incomplete or empty" };
  }
  // A supplied priorTurn cannot vouch for a transcript that advanced later.
  const predatesAttempt = (time: unknown) =>
    typeof time === "string" &&
    Date.parse(time) < Date.parse(continuation.intendedAt);
  if (tool === "claude-code") {
    const last = rows.findLast((row) =>
      isUserTurnBoundary(row as TranscriptEntry) ||
      (row.type === "assistant" && row.isSidechain !== true && row.isApiErrorMessage !== true)
    );
    const msg = last?.message as { stop_reason?: unknown } | undefined;
    if (
      !last || last.type !== "assistant" || last.sessionId !== sessionId ||
      !predatesAttempt(last.timestamp) || msg?.stop_reason !== "end_turn" ||
      typeof last.uuid !== "string" || !last.uuid
    ) {
      return { kind: "conflict", reason: "Conversation transcript is not at a terminal turn" };
    }
    return { kind: "older-terminal", transcriptPath: located, lastTurn: last.uuid };
  }
  const last = rows.findLast((row) =>
    row.type === "USER_INPUT" || (row.source === "MODEL" && row.type === "PLANNER_RESPONSE")
  );
  if (
    !last || last.source !== "MODEL" || last.type !== "PLANNER_RESPONSE" ||
    last.status !== "DONE" || typeof last.content !== "string" || !last.content.trim() ||
    !predatesAttempt(last.created_at) || last.tool_calls || typeof last.step_index !== "number"
  ) {
    return { kind: "conflict", reason: "Conversation transcript is not at a terminal turn" };
  }
  return { kind: "older-terminal", transcriptPath: located, lastTurn: String(last.step_index) };
}

async function claudeWorkerIdle(session: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) return false;
  const result = await new Deno.Command("pgrep", {
    args: ["-f", `claude.*${session}`],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).output();
  if (result.code === 1) return true;
  if (result.code === 0) return false;
  throw new Error("Cannot check Claude worker process");
}

async function defaultCheckRemoteWork(
  assignment: Assignment,
): Promise<"none" | "changed" | "unknown"> {
  if (!assignment.worktree) return "unknown";
  try {
    const branchOut = await new Deno.Command("git", {
      args: ["branch", "--show-current"],
      cwd: assignment.worktree,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    const headOut = await new Deno.Command("git", {
      args: ["rev-parse", "HEAD"],
      cwd: assignment.worktree,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!branchOut.success || !headOut.success) return "unknown";
    const branch = new TextDecoder().decode(branchOut.stdout).trim();
    const localHead = new TextDecoder().decode(headOut.stdout).trim();
    if (!branch || !/^[0-9a-f]{40}$/i.test(localHead)) return "unknown";
    const remoteOut = await new Deno.Command("git", {
      args: ["ls-remote", "origin", `refs/heads/${branch}`],
      cwd: assignment.worktree,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!remoteOut.success) return "unknown";
    const savedPr = assignment.pullRequest;
    const remoteText = new TextDecoder().decode(remoteOut.stdout).trim();
    let remoteHead: string | undefined;
    if (remoteText) {
      const parsedHead = remoteText.split("\t")[0];
      if (
        !/^[0-9a-f]{40}$/i.test(parsedHead) || remoteText !== parsedHead + "\trefs/heads/" + branch
      ) return "unknown";
      remoteHead = parsedHead;
      if (remoteHead !== localHead) {
        const ancestor = await new Deno.Command("git", {
          args: ["--no-replace-objects", "merge-base", "--is-ancestor", remoteHead, localHead],
          cwd: assignment.worktree,
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).output();
        if (!ancestor.success) return ancestor.code === 1 ? "changed" : "unknown";
      }
    } else if (savedPr) {
      return "changed";
    }
    const prOut = await new Deno.Command("gh", {
      args: [
        "pr",
        "list",
        "-R",
        assignment.repository,
        "--state",
        "all",
        "--head",
        branch,
        "--json",
        "number,state,headRefOid,headRefName,baseRefName,baseRefOid",
      ],
      cwd: assignment.worktree,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!prOut.success) return "unknown";
    const prs = JSON.parse(new TextDecoder().decode(prOut.stdout)) as Array<{
      number?: number;
      state?: string;
      headRefOid?: string;
      headRefName?: string;
      baseRefName?: string;
      baseRefOid?: string;
    }>;
    if (!Array.isArray(prs)) return "unknown";
    if (!savedPr) {
      if (prs.length > 0) return "changed";
    } else {
      if (prs.length !== 1) return "changed";
      const [pr] = prs;
      if (
        typeof pr?.number !== "number" ||
        typeof pr.state !== "string" ||
        !/^[0-9a-f]{40}$/i.test(pr.headRefOid ?? "") ||
        typeof pr.headRefName !== "string" ||
        typeof pr.baseRefName !== "string" ||
        !pr.baseRefName ||
        !/^[0-9a-f]{40}$/i.test(pr.baseRefOid ?? "") ||
        typeof savedPr.baseBranch !== "string" ||
        !savedPr.baseBranch ||
        !/^[0-9a-f]{40}$/i.test(savedPr.baseTip ?? "") ||
        (savedPr.reportedBase !== undefined && !/^[0-9a-f]{40}$/i.test(savedPr.reportedBase))
      ) return "unknown";
      if (
        pr.number !== savedPr.number ||
        pr.state !== "OPEN" ||
        pr.headRefName !== branch ||
        pr.headRefOid !== remoteHead ||
        (savedPr.verifiedHead !== undefined && pr.headRefOid !== savedPr.verifiedHead) ||
        pr.baseRefName !== savedPr.baseBranch ||
        (savedPr.reportedBase !== undefined && pr.baseRefOid !== savedPr.reportedBase)
      ) {
        return "changed";
      }
      const targetOut = await new Deno.Command("git", {
        args: ["ls-remote", "origin", `refs/heads/${pr.baseRefName}`],
        cwd: assignment.worktree,
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!targetOut.success) return "unknown";
      const targetText = new TextDecoder().decode(targetOut.stdout).trim();
      const targetTip = targetText.split("\t")[0];
      if (
        !targetText ||
        !/^[0-9a-f]{40}$/i.test(targetTip) ||
        targetText !== targetTip + "\trefs/heads/" + pr.baseRefName
      ) {
        return "unknown";
      }
      if (targetTip !== savedPr.baseTip) {
        return "changed";
      }
    }
    return "none";
  } catch {
    return "unknown";
  }
}

export interface IssueContinuationRecoveryOptions {
  director?: DirectorOptions;
  /** Optional parsed trusted launch trace for older attempts without a launcher receipt. */
  trace?: unknown;
  /** When set and pre-delivery refusal is proven, atomically reserve ONE successor and deliver once. */
  retryPrompt?: string;
  /** Required before retrying a verified refusal: rechecks current plan, scope, labels, blockers and allowance. */
  checkPlan?: (record: RunRecord, key: string) => Promise<boolean>;
  checkRemoteWork?: (assignment: Assignment) => Promise<"none" | "changed" | "unknown">;
  verifyWorktree?: (path: string, repo: string, number: number) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
  isIdle?: (assignment: Assignment) => Promise<boolean>;
  verifySession?: (assignment: Assignment) => Promise<boolean>;
  realPath?: (path: string) => Promise<string>;
  claudeSettings?: typeof observeClaudeSettings;
  agyDelivery?: ResumeAgyOptions;
  claudeDelivery?: ResumeClaudeOptions;
}

export type IssueContinuationRecoveryResult =
  | {
    kind: "already-recovered";
    decision: ContinuationRecoveryDecision;
    successorContinuationId?: string;
  }
  | {
    kind: "retried";
    decision: ContinuationRecoveryDecision;
    successorContinuationId: string;
    outcome: unknown;
  }
  | {
    kind: "retry-failed";
    decision: ContinuationRecoveryDecision;
    successorContinuationId: string;
    obstacle: string;
    outcome?: unknown;
  }
  | {
    kind:
      | "refused-before-delivery"
      | "message-arrived-finished"
      | "message-arrived-active"
      | "message-arrived-incomplete"
      | "indeterminate";
    decision: ContinuationRecoveryDecision;
  };

/**
 * Guarded recovery for an uncertain issue continuation (current or older installation record).
 * Checks the exact attempt under ownership + run locks, keeps the original attempt with its
 * finding, never resends a delivered prompt, and reserves at most one successor per verified refusal.
 */
export async function recoverIssueContinuation(
  runId: string,
  key: string,
  continuationId: string,
  options: IssueContinuationRecoveryOptions = {},
): Promise<IssueContinuationRecoveryResult> {
  const dir = options.director ?? {};
  const env = dir.env ?? ((name: string) => Deno.env.get(name));
  const retryPrompt = options.retryPrompt;
  if (retryPrompt !== undefined && !retryPrompt.trim()) {
    throw new Error("Retry instructions must not be empty");
  }
  const resolved = await resolveIssueContinuation(
    runId,
    key,
    continuationId,
    async (record) => {
      const assignment = activeAssignment(record, key);
      const continuation = assignment?.continuation;
      if (
        !assignment || assignment.status !== "dispatched" || assignment.targetKind === "pr" ||
        assignment.skill !== "work-issue" || !assignment.worker.sessionRef ||
        !assignment.worktree || !["agy", "claude-code"].includes(assignment.worker.tool) ||
        !continuation || continuation.id !== continuationId ||
        continuation.outcome?.status === "observed"
      ) {
        throw new Error(`No unresolved external issue continuation ${continuationId} for ${key}`);
      }
      const tool = assignment.worker.tool as "agy" | "claude-code";
      const hasOtherIntents =
        (record.transferIntents ?? []).some((i) =>
          i.assignment.toLowerCase() === key.toLowerCase() && i.status !== "completed"
        ) || [...record.routingIntents ?? [], ...record.staleIntents ?? []].some((i) =>
          i.assignment.toLowerCase() === key.toLowerCase() && unresolvedIntent(record, i)
        );
      const clearHold = !hasOtherIntents;

      // A receipt proves this attempt only when its independent bindings agree. Resolve
      // the original owner by generation, not by the coordinator now recovering it.
      const external = continuation.external;
      const launch = continuation.launch;
      const owners = [record.coordinator, ...record.previousCoordinators].filter((owner) =>
        owner.generation === continuation.coordinatorGeneration
      );
      if (
        reservationReleased(continuation.allowanceReservation) ||
        (external && (
          owners.length !== 1 || owners[0].sessionId !== external.coordinatorSessionId ||
          external.sessionId !== assignment.worker.sessionRef ||
          (external.worktreeDigest !== undefined && assignment.worktreeDigest !== undefined &&
            external.worktreeDigest !== assignment.worktreeDigest)
        )) ||
        (launch && (
          !external || launch.tool !== tool || launch.worktree !== assignment.worktree ||
          launch.promptDigest !== external.promptDigest ||
          (external.worktreeDigest !== undefined &&
            launch.worktreeDigest !== external.worktreeDigest) ||
          (assignment.worktreeDigest !== undefined &&
            launch.worktreeDigest !== assignment.worktreeDigest)
        ))
      ) {
        return {
          decision: "indeterminate" as const,
          evidenceSource: "insufficient" as const,
          reason:
            "Continuation launch, reservation, or conversation evidence conflicts with the original assignment",
        };
      }

      let workerState: "idle" | "running-self" | "other-busy" | "unknown" = "unknown";
      try {
        if (options.isIdle) {
          workerState = await options.isIdle(structuredClone(assignment)) ? "idle" : "running-self";
        } else if (tool === "agy") {
          workerState = await agyWorkerRunningState(
            assignment.worker.sessionRef,
            assignment.worktree,
            dir,
          );
        } else {
          workerState = await claudeWorkerIdle(assignment.worker.sessionRef)
            ? "idle"
            : "running-self";
        }
      } catch {
        workerState = "unknown";
      }
      const idleKnown = workerState !== "unknown";
      const workerIdle = workerState === "idle";

      let sessionOk = false;
      try {
        sessionOk = options.verifySession
          ? await options.verifySession(structuredClone(assignment))
          : tool === "agy"
          ? await verifyAgySession(
            assignment.worker.sessionRef,
            assignment.worker.model,
            env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
            assignment.worktree,
          )
          : await verifyClaudeSettings(
            assignment.worker.sessionRef,
            assignment.worker.model,
            assignment.worker.effort ?? "high",
            env("HOME"),
          );
      } catch {
        sessionOk = false;
      }

      let worktreeOk = false;
      let currentDigest: string | undefined;
      try {
        worktreeOk = await (options.verifyWorktree ?? verifyAgyWorktree)(
          assignment.worktree,
          assignment.repository,
          assignment.number,
        );
        if (worktreeOk) {
          currentDigest = await (options.fingerprint ?? worktreeFingerprint)(assignment.worktree);
        }
      } catch {
        worktreeOk = false;
        currentDigest = undefined;
      }

      const transcript = await inspectExternalTranscript(
        tool,
        assignment,
        continuation,
        env,
        idleKnown && workerIdle,
      );
      const expectedBeforeDigest = continuation.launch?.worktreeDigest ??
        continuation.external?.worktreeDigest ??
        assignment.worktreeDigest;
      const launchAllowsDelivery = launch !== undefined &&
        launch.state === "delivering" &&
        launch.tool === tool &&
        launch.worktree === assignment.worktree &&
        (continuation.external === undefined ||
          launch.promptDigest === continuation.external.promptDigest);

      // 1. Message arrived and finished in transcript.
      if (transcript.kind === "arrived-finished") {
        if (!launchAllowsDelivery) {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason: launch?.state === "refused"
              ? "Conflicting evidence: launcher recorded refusal yet the continuation prompt arrived in the transcript"
              : "Conflicting evidence: launcher did not record delivery for this attempt, yet a matching prompt arrived in the transcript",
          };
        }
        if (
          !idleKnown || !workerIdle || !sessionOk || !worktreeOk || !currentDigest ||
          !/^[0-9a-f]{64}$/i.test(currentDigest)
        ) {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason:
              "Delivered turn appears finished in transcript, but worker idle state, session identity, or checkout fingerprint could not be verified",
          };
        }
        let observedEffort = assignment.worker.effort ?? "high";
        let observedUltracode: "on" | "off" | "unknown" = "unknown";
        if (tool === "claude-code") {
          try {
            const settings = await (options.claudeSettings ?? observeClaudeSettings)(
              assignment.worker.sessionRef,
              assignment.worker.model,
              env("HOME"),
            );
            if (
              settings.effort !== assignment.worker.effort ||
              (assignment.worker.ultracode && settings.ultracode !== "on")
            ) {
              return {
                decision: "indeterminate" as const,
                evidenceSource: "insufficient" as const,
                reason: "Delivered Claude session settings do not match the saved assignment",
              };
            }
            observedEffort = settings.effort;
            observedUltracode = settings.ultracode;
          } catch {
            return {
              decision: "indeterminate" as const,
              evidenceSource: "insufficient" as const,
              reason: "Delivered Claude session settings could not be verified",
            };
          }
        }
        const remoteState = await (options.checkRemoteWork ?? defaultCheckRemoteWork)(assignment);
        if (remoteState !== "none") {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason: remoteState === "changed"
              ? "Delivered turn finished locally, but unexpected remote branch or pull request activity conflicts with the saved checkout"
              : "Delivered turn finished locally, but remote repository state could not be verified",
          };
        }
        return {
          decision: "message-arrived-finished" as const,
          evidenceSource: "transcript" as const,
          reason:
            "Verified receiving conversation, delivered prompt, new terminal turn, and resulting checkout",
          clearHold,
          finished: {
            turnStatus: "finished" as const,
            observableChange: expectedBeforeDigest !== undefined
              ? currentDigest !== expectedBeforeDigest
              : true,
            observedEffort,
            observedUltracode,
            worktreeDigest: currentDigest,
          },
        };
      }

      // 2. Message arrived in transcript, turn not yet terminal -> NEVER resend.
      if (transcript.kind === "arrived-not-finished") {
        if (!launchAllowsDelivery) {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason: launch?.state === "refused"
              ? "Conflicting evidence: launcher recorded refusal yet the continuation prompt arrived in the transcript"
              : "Conflicting evidence: launcher did not record delivery for this attempt, yet a matching prompt arrived in the transcript",
          };
        }
        if (!sessionOk || !worktreeOk) {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason:
              "Continuation prompt arrived in transcript, but worker session identity or checkout could not be verified; preserve hold without resending",
          };
        }
        if (workerState === "running-self") {
          return {
            decision: "message-arrived-active" as const,
            evidenceSource: "transcript" as const,
            reason:
              "Continuation prompt arrived in the verified conversation and the worker turn is still running; reconnect without resending",
          };
        }
        if (workerState === "idle") {
          return {
            decision: "message-arrived-incomplete" as const,
            evidenceSource: "transcript" as const,
            reason:
              "Continuation prompt arrived in the verified conversation without a terminal turn; preserve checkout and never resend",
          };
        }
        return {
          decision: "indeterminate" as const,
          evidenceSource: "insufficient" as const,
          reason:
            "Continuation prompt arrived in transcript, but worker or checkout ownership is ambiguous; preserve hold without resending",
        };
      }

      // 3. Check for proven refusal before delivery was possible.
      let refusalProof:
        | {
          source: "launcher-receipt";
          reason: string;
        }
        | undefined;
      let missingReason: string | undefined;

      if (continuation.launch?.state === "refused" && continuation.launch.refusalCode) {
        refusalProof = {
          source: "launcher-receipt",
          reason: `${continuation.launch.refusalCode}${
            continuation.launch.refusalReason ? `: ${continuation.launch.refusalReason}` : ""
          }`,
        };
      } else if (continuation.launch?.state === "delivering") {
        missingReason =
          "Launcher recorded that delivery could start and no delivery receipt appeared in the transcript; delivery remains possible";
      } else if (continuation.launch?.state === "reserved") {
        missingReason =
          "Reserved continuation has no recorded pre-delivery refusal; delivery remains possible";
      } else if (!continuation.launch && !continuation.external) {
        if (options.trace === undefined) {
          missingReason =
            "Older continuation lacks a launcher receipt and no complete trusted launch trace was provided";
        } else {
          const checked = await verifyTrustedLaunchTrace(options.trace, {
            record,
            assignment,
            continuation,
            realPath: options.realPath,
          });
          missingReason = `Supplied launch trace is not conclusive: ${checked.reason}`;
        }
      } else {
        missingReason =
          "Continuation lacks a durable pre-delivery refusal receipt; delivery remains possible";
      }

      if (refusalProof) {
        const remoteState = await (options.checkRemoteWork ?? defaultCheckRemoteWork)(assignment);
        const transcriptClean = continuation.external
          ? transcript.kind === "unchanged"
          : transcript.kind === "older-terminal";
        if (!transcriptClean) {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason: transcript.kind === "conflict" || transcript.kind === "unreadable"
              ? `Transcript check failed: ${transcript.reason}`
              : "Conversation transcript advanced beyond the prior turn; refusing to clear attempt",
          };
        }
        if (!idleKnown || !workerIdle) {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason:
              "Worker is running or its process state is unknown; cannot prove pre-delivery refusal",
          };
        }
        if (!sessionOk) {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason: "Worker conversation identity could not be verified",
          };
        }
        if (
          !worktreeOk || !currentDigest || !expectedBeforeDigest ||
          currentDigest !== expectedBeforeDigest
        ) {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason: "Saved checkout changed or could not be verified unchanged",
          };
        }
        if (remoteState !== "none") {
          return {
            decision: "indeterminate" as const,
            evidenceSource: "insufficient" as const,
            reason: remoteState === "changed"
              ? "Unexpected remote branch or pull request activity was observed for this issue"
              : "Remote repository state could not be verified",
          };
        }

        if (retryPrompt !== undefined) {
          if (hasBlockingQuestion(record, key, assignmentAllowances(assignment))) {
            throw new Error("A pending question or missing permission blocks retrying this issue");
          }
          if (
            record.usageLimits?.some((limit) =>
              limit.assignment.toLowerCase() === key.toLowerCase() && !limit.resolvedAt &&
              limit.tool === assignment.worker.tool && limit.model === assignment.worker.model &&
              limit.sessionRef === assignment.worker.sessionRef
            )
          ) {
            throw new Error("An unresolved usage limit blocks retrying this issue");
          }
          if (
            !options.checkPlan || await options.checkPlan(structuredClone(record), key) !== true
          ) {
            throw new Error(
              "The current plan, scope, permissions, or allowance does not authorize retrying this issue",
            );
          }
        }

        return {
          decision: "refused-before-delivery" as const,
          evidenceSource: refusalProof.source,
          reason: refusalProof.reason,
          clearHold,
          reserveSuccessor: retryPrompt !== undefined,
        };
      }

      return {
        decision: "indeterminate" as const,
        evidenceSource: "insufficient" as const,
        reason: missingReason ??
          (transcript.kind === "conflict" || transcript.kind === "unreadable"
            ? transcript.reason
            : "Delivery remains possible or evidence is incomplete"),
      };
    },
    dir,
  );

  if (resolved.alreadyRecovered) {
    return {
      kind: "already-recovered",
      decision: resolved.decision,
      ...(resolved.successorContinuationId
        ? { successorContinuationId: resolved.successorContinuationId }
        : {}),
    };
  }

  if (
    resolved.decision.decision === "refused-before-delivery" &&
    resolved.successorContinuationId && retryPrompt !== undefined
  ) {
    const assignment = activeAssignment(resolved.record, key);
    const tool = assignment?.worker.tool;
    try {
      const outcome = tool === "agy"
        ? await deliverReservedAgyContinuation(
          runId,
          key,
          resolved.successorContinuationId,
          resolved.record,
          retryPrompt,
          {
            director: dir,
            ...(options.verifyWorktree ? { verifyWorktree: options.verifyWorktree } : {}),
            ...(options.fingerprint ? { fingerprint: options.fingerprint } : {}),
            ...options.agyDelivery,
          },
        )
        : await deliverReservedClaudeContinuation(
          runId,
          key,
          resolved.successorContinuationId,
          resolved.record,
          retryPrompt,
          {
            director: dir,
            ...(options.verifyWorktree ? { verifyWorktree: options.verifyWorktree } : {}),
            ...(options.fingerprint ? { fingerprint: options.fingerprint } : {}),
            ...options.claudeDelivery,
          },
        );
      if (outcome.turn === "unknown" || outcome.turn === "failed") {
        const after = await readRun(runId, dir);
        const launchRefusal = "record" in after
          ? activeAssignment(after.record, key)?.continuation?.launch?.refusalCode
          : undefined;
        return {
          kind: "retry-failed",
          decision: resolved.decision,
          successorContinuationId: resolved.successorContinuationId,
          obstacle: launchRefusal
            ? `Retry refused before delivery (${launchRefusal}); inspect the specific obstacle before trying again`
            : `Retry ended with ${outcome.turn} turn status; inspect the saved conversation and obstacle before trying again`,
          outcome,
        };
      }
      return {
        kind: "retried",
        decision: resolved.decision,
        successorContinuationId: resolved.successorContinuationId,
        outcome,
      };
    } catch (error) {
      return {
        kind: "retry-failed",
        decision: resolved.decision,
        successorContinuationId: resolved.successorContinuationId,
        obstacle: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    kind: resolved.decision.decision,
    decision: resolved.decision,
  };
}

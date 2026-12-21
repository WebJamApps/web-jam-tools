/**
 * src/director/run.ts — one coordinator per run and one owner per assignment, across processes
 * ("Both surfaces" and "Recovery after interruptions" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Every operation first verifies the running Codex session as a permitted coordinator, then
 * changes the record only under the run's lock. Only the session recorded as the run's
 * coordinator may change it; `$director resume` is the one way another session takes a run over,
 * and the earlier session's later changes are refused. An assignment becomes active only under the
 * ownership lock shared by every run, after every other run's record has been read: if another
 * run holds it, or a record cannot be read, the claim is refused.
 */
import {
  type CoordinatorCheckOptions,
  type CoordinatorIdentity,
  DirectorRefusal,
  verifyCoordinator,
} from "./identity.ts";
import { restrictionAllows, sameSelection, workerRestriction } from "./urgent_selection.ts";
import {
  ACTIVE_STATUSES,
  activeAssignment,
  addApprovalRef,
  addHandoffIntent,
  addPendingQuestion,
  addRoutingIntent,
  addTransferIntent,
  addUsageLimit,
  advanceTransfer,
  answerQuestion,
  type ApprovalRef,
  assignmentAllowances,
  assignmentKey,
  type AssignmentProgress,
  beginContinuation,
  consumeApproval,
  type CoordinatorRecord,
  endAssignment,
  type HandoffEvidence,
  type HandoffRequest,
  hasBlockingQuestion,
  launchRoutingIntent,
  newRunRecord,
  observeContinuation,
  type PendingQuestion,
  recordHandoffOutcome,
  recordLaunchRefusal,
  recordPrFailedLaunchRecovery,
  RecordRuleError,
  resolveUsageLimit,
  reviewObstacle,
  type RoutingIntent,
  type RunRecord,
  type RunScope,
  setAssignmentProgress,
  type StaleIntent,
  takeOver,
  type TransferIntent,
  transitionStale,
  type UsageLimit,
  type VerifiedRepairTarget,
  verifiedWorktreeTurn,
  verifyRoutingIntent,
} from "./record.ts";
import {
  listRuns,
  newRunId,
  ownershipLockPath,
  publishRecord,
  readRun,
  runPaths,
  RunStoreError,
  saveRecord,
  type StoreOptions,
  withFileLock,
} from "./store.ts";
import { type PullRequestSource, refreshPullRequests } from "./pull_request_refresh.ts";
import {
  type DirectorInvocation,
  invocationMatchesScope,
  namesResume,
  readDirectorInvocation,
  sameInvocation,
} from "./invocation.ts";

export interface DirectorOptions extends CoordinatorCheckOptions, StoreOptions {
  /** Require the target to have been recorded as outstanding in this run at claim time. */
  requireCandidate?: boolean;
  /** A resume must reconcile its evidence before starting any new or continued work. */
  markRecovery?: boolean;
  now?: () => Date;
  /** Test-only evidence provider; the CLI always reads the live human session. */
  readInvocation?: (
    identity: CoordinatorIdentity,
    options: CoordinatorCheckOptions,
  ) => Promise<DirectorInvocation>;
  /** Optional provider hook for local read-only `account/rateLimits/read` inspection. */
  readCodexAccount?: (context: {
    codexHome?: string;
    modelProvider?: string;
    timeoutMs?: number;
    env?: (name: string) => string | undefined;
  }) => Promise<unknown>;
  /** Bounded wait for the local Codex app-server rate-limit query. */
  codexAppServerTimeoutMs?: number;
  /** In-memory per-planning-pass cache for Codex capacity readings; never persisted. */
  codexCapacityCache?: import("./codex_capacity.ts").CodexCapacityCache;
}

async function invocation(
  identity: CoordinatorIdentity,
  options: DirectorOptions,
): Promise<DirectorInvocation> {
  try {
    return await (options.readInvocation ?? readDirectorInvocation)(identity, options);
  } catch (error) {
    throw new DirectorRefusal(
      "missing",
      `The Director invocation cannot be verified: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

function invocationUsed(record: RunRecord, call: DirectorInvocation): boolean {
  return [record.coordinator, ...record.previousCoordinators].some((coordinator) =>
    coordinator.sessionId === call.sessionId && coordinator.invocation?.messageId === call.messageId
  );
}

function nowIso(options: DirectorOptions): string {
  return (options.now?.() ?? new Date()).toISOString();
}

async function recheckIdentity(
  expected: CoordinatorIdentity,
  options: DirectorOptions,
): Promise<void> {
  const actual = await verifyCoordinator(options);
  if (actual.sessionId !== expected.sessionId || actual.author !== expected.author) {
    throw new DirectorRefusal(
      "conflict",
      "The coordinator identity changed while waiting for a lock",
    );
  }
}

/** Report record-rule and storage failures as refusals; nothing was saved when one is thrown. */
async function refusing<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof RecordRuleError) throw new DirectorRefusal("conflict", error.message);
    if (error instanceof RunStoreError) throw new DirectorRefusal("unreadable", error.message);
    throw error;
  }
}

function describeScope(scope: RunScope): string {
  if (scope.kind === "epic") return `Epic ${scope.repository}#${scope.epic}`;
  if (scope.kind === "prs") return `Pull requests in ${scope.repository}`;
  return `Urgent issues in ${scope.repository}${
    scope.selection ? ` selected by ${scope.selection.query}` : ""
  }`;
}

function sameScope(a: RunScope, b: RunScope): boolean {
  if (a.kind !== b.kind || a.repository.toLowerCase() !== b.repository.toLowerCase()) return false;
  if (a.kind === "urgent" && b.kind === "urgent") return sameSelection(a.selection, b.selection);
  return a.kind !== "epic" || (b.kind === "epic" && a.epic === b.epic);
}

/** Read the run for a change by `identity`, refusing anything it may not change. */
async function readOwned(
  runId: string,
  identity: CoordinatorIdentity,
  options: DirectorOptions,
  expected?: DirectorInvocation,
): Promise<RunRecord> {
  const call = await invocation(identity, options);
  if (expected && !sameInvocation(expected, call)) {
    throw new DirectorRefusal(
      "conflict",
      "The Director invocation changed while waiting for the lock",
    );
  }
  const read = await readRun(runId, options);
  if ("missing" in read) {
    throw new DirectorRefusal("unreadable", `Run ${runId} has no saved record`);
  }
  if ("unreadable" in read) throw new DirectorRefusal("unreadable", read.unreadable);
  const { coordinator, status } = read.record;
  if (coordinator.sessionId !== identity.sessionId) {
    throw new DirectorRefusal(
      "conflict",
      `Run ${runId} is coordinated by session ${coordinator.sessionId} (${coordinator.author}); another session takes it over only through $director resume`,
    );
  }
  if (status === "complete") throw new DirectorRefusal("conflict", `Run ${runId} is complete`);
  if (
    coordinator.invocation?.messageId !== call.messageId ||
    coordinator.invocation.timestamp !== call.timestamp ||
    coordinator.invocation.digest !== call.digest
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The current Director invocation does not own this run; resume it first",
    );
  }
  return read.record;
}

async function save(
  record: RunRecord,
  options: DirectorOptions,
  preserveMonitor = false,
): Promise<RunRecord> {
  const next: RunRecord = { ...record, updatedAt: nowIso(options) };
  if (!preserveMonitor) delete next.monitorWait;
  await saveRecord(next, options);
  return next;
}

/**
 * Start a run for `scope`, coordinated by this session. Refuses when an unfinished run already
 * covers the same scope, or when any run cannot be read to tell.
 */
export function startRun(scope: RunScope, options: DirectorOptions = {}): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    if (/^resume(?:\s|$)/i.test(call.arguments.trim())) {
      throw new DirectorRefusal("conflict", "A resume invocation cannot start a new run");
    }
    if (!invocationMatchesScope(call.arguments, scope)) {
      throw new DirectorRefusal("conflict", "The requested Director scope contradicts this run");
    }
    return await withFileLock(ownershipLockPath(options), async () => {
      await recheckIdentity(identity, options);
      if (!sameInvocation(call, await invocation(identity, options))) {
        throw new DirectorRefusal(
          "conflict",
          "The Director invocation changed while waiting for the lock",
        );
      }
      for (const run of await listRuns(options)) {
        if ("unreadable" in run) {
          throw new DirectorRefusal(
            "unreadable",
            `Run ${run.runId} cannot be read, so whether it already covers ${
              describeScope(scope)
            } is unknown: ${run.unreadable}`,
          );
        }
        if (
          "record" in run && run.record.status !== "complete" && sameScope(run.record.scope, scope)
        ) {
          throw new DirectorRefusal(
            "conflict",
            `Run ${run.runId} already coordinates ${describeScope(scope)}; resume it instead`,
          );
        }
        if ("record" in run && invocationUsed(run.record, call)) {
          throw new DirectorRefusal(
            "conflict",
            "This human Director invocation already belongs to another run",
          );
        }
      }
      const now = options.now?.() ?? new Date();
      const runId = newRunId(now);
      const record = newRunRecord({
        runId,
        scope,
        coordinator: {
          sessionId: identity.sessionId,
          author: identity.author,
          invocation: { messageId: call.messageId, timestamp: call.timestamp, digest: call.digest },
        },
        now: now.toISOString(),
      });
      await publishRecord(record, options);
      return record;
    }, options);
  });
}

export interface ResumeCandidate {
  runId: string;
  repository?: string;
  goal?: string;
  /** The saved filter of a selected Urgent queue. */
  selection?: string;
  workerRestriction?: string[];
  status?: string;
  updatedAt?: string;
  unreadable?: string;
}

export type ResumeResult =
  | { kind: "resumed"; record: RunRecord; previousCoordinator?: CoordinatorRecord }
  | { kind: "choose"; candidates: ResumeCandidate[] }
  | { kind: "none" };

/**
 * Resume a run in this session. With no run named, one unfinished run resumes; several, or any
 * that cannot be read, are returned for Josh to choose between by repository and goal. A
 * different session's run is taken over: the earlier coordinator can no longer change it.
 */
export function resumeRun(
  runId: string | undefined,
  options: DirectorOptions = {},
): Promise<ResumeResult> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      await recheckIdentity(identity, options);
      if (!sameInvocation(call, await invocation(identity, options))) {
        throw new DirectorRefusal(
          "conflict",
          "The Director invocation changed while waiting for the lock",
        );
      }
      const runs = await listRuns(options);
      let target = runId;
      if (target === undefined) {
        const candidates = runs.flatMap((run): ResumeCandidate[] => {
          if ("unreadable" in run) return [{ runId: run.runId, unreadable: run.unreadable }];
          if (!("record" in run) || run.record.status === "complete") return [];
          const { scope, status, updatedAt } = run.record;
          return [{
            runId: run.runId,
            repository: scope.repository,
            goal: scope.goal,
            ...(scope.kind === "urgent" && scope.selection
              ? {
                selection: scope.selection.query,
                ...(scope.workerRestriction ? { workerRestriction: scope.workerRestriction } : {}),
              }
              : {}),
            status,
            updatedAt,
          }];
        });
        if (candidates.length === 0) return { kind: "none" };
        if (candidates.length > 1 || candidates[0].unreadable) {
          return { kind: "choose", candidates };
        }
        target = candidates[0].runId;
      }
      const resumeId = target;
      const unique = runs.filter((run) =>
            "record" in run && run.record.status !== "complete"
          ).length === 1 && !runs.some((run) => "unreadable" in run);
      const paths = runPaths(resumeId, options);
      return await withFileLock(paths.lock, async (): Promise<ResumeResult> => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while waiting for the lock",
          );
        }
        const read = await readRun(resumeId, options);
        if ("missing" in read) {
          throw new DirectorRefusal("unreadable", `Run ${resumeId} has no saved record`);
        }
        if ("unreadable" in read) throw new DirectorRefusal("unreadable", read.unreadable);
        const record = read.record;
        if (record.status === "complete") {
          throw new DirectorRefusal("conflict", `Run ${resumeId} is complete`);
        }
        const same = record.coordinator.sessionId === identity.sessionId &&
          record.coordinator.invocation?.messageId === call.messageId &&
          record.coordinator.invocation.timestamp === call.timestamp &&
          record.coordinator.invocation.digest === call.digest;
        if (same) {
          if (
            record.status === "active" && record.monitorWait === undefined &&
            (!options.markRecovery || record.recoveryPending !== undefined)
          ) {
            return { kind: "resumed", record };
          }
          return {
            kind: "resumed",
            record: await save({
              ...record,
              status: "active",
              ...(options.markRecovery
                ? { recoveryPending: record.recoveryPending ?? crypto.randomUUID() }
                : {}),
            }, options),
          };
        }
        if (!namesResume(call, resumeId, unique)) {
          throw new DirectorRefusal(
            "conflict",
            "A different invocation must explicitly resume this run",
          );
        }
        if (
          runs.some((run) =>
            "record" in run && run.runId !== resumeId && invocationUsed(run.record, call)
          )
        ) {
          throw new DirectorRefusal(
            "conflict",
            "This human Director invocation already belongs to another run",
          );
        }
        const next = takeOver(
          record,
          {
            sessionId: identity.sessionId,
            author: identity.author,
            invocation: {
              messageId: call.messageId,
              timestamp: call.timestamp,
              digest: call.digest,
            },
          },
          nowIso(options),
        );
        if (options.markRecovery) next.recoveryPending = crypto.randomUUID();
        return {
          kind: "resumed",
          record: await save(next, options),
          previousCoordinator: record.coordinator,
        };
      }, options);
    }, options);
  });
}

function activeKeys(record: RunRecord): Set<string> {
  return new Set(
    record.assignments.filter((item) => ACTIVE_STATUSES.includes(item.status)).map((item) =>
      item.key
    ),
  );
}

/**
 * Change the run as its coordinator. `change` is pure. It cannot hand the run to another session
 * or make an assignment active: that is {@link resumeRun} and {@link claimAssignment}.
 */
function changeRun(
  runId: string,
  change: (record: RunRecord) => RunRecord,
  protectedChange: boolean,
  options: DirectorOptions = {},
  verifiedCompletion = false,
  preserveMonitor = false,
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(runPaths(runId, options).lock, async () => {
      await recheckIdentity(identity, options);
      if (!sameInvocation(call, await invocation(identity, options))) {
        throw new DirectorRefusal(
          "conflict",
          "The Director invocation changed while waiting for the lock",
        );
      }
      const record = await readOwned(runId, identity, options, call);
      const next = change(structuredClone(record));
      if (
        next.runId !== record.runId || next.schema !== record.schema ||
        next.createdAt !== record.createdAt || next.updatedAt !== record.updatedAt ||
        JSON.stringify(next.coordinator) !== JSON.stringify(record.coordinator) ||
        JSON.stringify(next.previousCoordinators) !== JSON.stringify(record.previousCoordinators)
      ) {
        throw new DirectorRefusal("conflict", "A change cannot alter the run's coordinators");
      }
      if (JSON.stringify(next.scope) !== JSON.stringify(record.scope)) {
        throw new DirectorRefusal("conflict", "A change cannot alter the run scope");
      }
      if (
        !protectedChange &&
        [
          "assignments",
          "pendingQuestions",
          "approvals",
          "usageLimits",
          "routingIntents",
          "transferIntents",
          "staleIntents",
          "repairCheckouts",
          "pullRequests",
          "reviewReceipts",
          "reviewPosts",
          "reviewQueue",
          "monitorWait",
          "recoveryPending",
          "recoveryHolds",
          "prRecoveryDecisions",
          "coordinatorAlerts",
        ].some((
          key,
        ) => JSON.stringify(next[key]) !== JSON.stringify(record[key]))
      ) {
        throw new DirectorRefusal("conflict", "Protected state requires its dedicated transition");
      }
      if (
        next.status === "complete" &&
        next.assignments.some((item) => ACTIVE_STATUSES.includes(item.status))
      ) {
        throw new DirectorRefusal("conflict", "A run with active assignments cannot complete");
      }
      if (next.status === "complete" && !verifiedCompletion) {
        throw new DirectorRefusal("conflict", "Completion requires a fresh final verification");
      }
      if (
        next.status === "complete" &&
        (record.recoveryPending !== undefined || (record.recoveryHolds?.length ?? 0) > 0)
      ) {
        throw new DirectorRefusal("conflict", "Recovery must finish before the run can complete");
      }
      const before = activeKeys(record);
      for (const key of before) {
        const wasCandidate = record.issues.some((issue) =>
          issue.key.toLowerCase() === key.toLowerCase() && issue.status === "outstanding"
        );
        if (
          wasCandidate &&
          !next.issues.some((issue) =>
            issue.key.toLowerCase() === key.toLowerCase() && issue.status === "outstanding"
          )
        ) {
          throw new DirectorRefusal(
            "conflict",
            `${key} cannot leave the run while its assignment is active`,
          );
        }
      }
      const added = [...activeKeys(next)].filter((key) => !before.has(key));
      if (added.length > 0) {
        throw new DirectorRefusal(
          "conflict",
          `${added.join(", ")} can become active only through claimAssignment`,
        );
      }
      return await save(next, options, preserveMonitor);
    }, options);
  });
}

/** Finish only after a fresh complete PR list and a known terminal outcome for every tracked item. */
export async function completePrRun(
  runId: string,
  source: import("./queue_run.ts").QueueSource,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  const queue = await (await import("./queue_run.ts")).refreshReviewQueue(
    runId,
    source,
    undefined,
    options,
  );
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.scope.kind !== "prs" || !saved.record.pullRequests ||
    saved.record.pullRequests.some((item) => item.pullRequest.state === "open") ||
    queue.uncertain > 0 || queue.items.some((item) => item.action !== "closed") ||
    saved.record.assignments.some((item) => ACTIVE_STATUSES.includes(item.status)) ||
    saved.record.repairCheckouts?.some((item) =>
      !["consumed", "cancelled"].includes(item.status)
    ) ||
    saved.record.pendingQuestions.some((question) => !question.answer) ||
    saved.record.recoveryPending !== undefined || (saved.record.recoveryHolds?.length ?? 0) > 0
  ) {
    throw new DirectorRefusal("conflict", "The PR run still has open, unknown or active work");
  }
  const snapshot = JSON.stringify({
    pullRequests: saved.record.pullRequests,
    assignments: saved.record.assignments,
    repairCheckouts: saved.record.repairCheckouts,
    questions: saved.record.pendingQuestions,
    queue: saved.record.reviewQueue,
  });
  return await changeRun(
    runId,
    (record) => {
      if (
        JSON.stringify({
          pullRequests: record.pullRequests,
          assignments: record.assignments,
          repairCheckouts: record.repairCheckouts,
          questions: record.pendingQuestions,
          queue: record.reviewQueue,
        }) !== snapshot
      ) {
        throw new DirectorRefusal("conflict", "The PR run changed during final verification");
      }
      return { ...record, status: "complete" };
    },
    true,
    options,
    true,
  );
}

/** Final verification of an Epic or Urgent run never closes a GitHub issue. */
export async function completeIssueRun(
  runId: string,
  discovery: import("./discovery_seam.ts").DiscoveryProducer,
  queueSource: import("./queue_run.ts").QueueSource,
  verifyTrackedIssue: (key: string) => Promise<boolean>,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  const queue = await (await import("./queue_run.ts")).refreshReviewQueue(
    runId,
    queueSource,
    undefined,
    options,
  );
  const snapshot = await (await import("./discovery_seam.ts")).refreshDirectorDiscovery(
    runId,
    discovery,
    options,
  );
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.scope.kind === "prs" || !snapshot.selectedComplete ||
    snapshot.cycles.length > 0 || snapshot.unverified.length > 0 || queue.uncertain > 0 ||
    queue.items.some((item) => item.action !== "closed") ||
    saved.record.assignments.some((item) => ACTIVE_STATUSES.includes(item.status)) ||
    saved.record.repairCheckouts?.some((item) =>
      !["consumed", "cancelled"].includes(item.status)
    ) ||
    saved.record.pendingQuestions.some((question) => !question.answer) ||
    saved.record.recoveryPending !== undefined || (saved.record.recoveryHolds?.length ?? 0) > 0
  ) {
    throw new DirectorRefusal("conflict", "The issue run still has open, unknown or active work");
  }
  try {
    for (const issue of saved.record.issues) {
      if (!await verifyTrackedIssue(issue.key)) throw new Error("unverified");
    }
  } catch {
    throw new DirectorRefusal("unreadable", "A tracked issue's completion cannot be verified");
  }
  const expected = JSON.stringify({
    issues: saved.record.issues,
    dependencies: saved.record.dependencies,
    assignments: saved.record.assignments,
    repairCheckouts: saved.record.repairCheckouts,
    questions: saved.record.pendingQuestions,
    queue: saved.record.reviewQueue,
  });
  return await changeRun(
    runId,
    (record) => {
      if (
        JSON.stringify({
          issues: record.issues,
          dependencies: record.dependencies,
          assignments: record.assignments,
          repairCheckouts: record.repairCheckouts,
          questions: record.pendingQuestions,
          queue: record.reviewQueue,
        }) !== expected
      ) {
        throw new DirectorRefusal("conflict", "The issue run changed during final verification");
      }
      return { ...record, status: "complete" };
    },
    true,
    options,
    true,
  );
}

export function updateRun(
  runId: string,
  change: (record: RunRecord) => RunRecord,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(runId, change, false, options);
}

export function requireRecovered(record: RunRecord, key?: string): void {
  if (record.status !== "active") throw new DirectorRefusal("conflict", "The run is paused");
  if (record.recoveryPending !== undefined) {
    throw new DirectorRefusal(
      "conflict",
      "The run must finish restart reconciliation before launch",
    );
  }
  if (key && record.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase())) {
    throw new DirectorRefusal("conflict", "This assignment is held for restart reconciliation");
  }
}

/** Remove one hold after a caller has rechecked its exact saved assignment and evidence. */
export function releaseRecoveryHold(
  runId: string,
  key: string,
  expected: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      if (
        record.recoveryPending !== undefined || JSON.stringify(record) !== expected ||
        !record.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase())
      ) {
        throw new DirectorRefusal("conflict", "The recovery hold changed before release");
      }
      record.recoveryHolds = record.recoveryHolds.filter((item) =>
        item.toLowerCase() !== key.toLowerCase()
      );
      return record;
    },
    true,
    options,
  );
}

/** Clear the recovery hold only if all evidence was checked against this exact saved state. */
export function finishRecovery(
  runId: string,
  expected: string,
  holds: string[],
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      if (typeof record.recoveryPending !== "string" || JSON.stringify(record) !== expected) {
        throw new DirectorRefusal("conflict", "The run changed during recovery");
      }
      delete record.recoveryPending;
      record.recoveryHolds = [
        ...new Set([...(record.recoveryHolds ?? []), ...holds].map((key) => key.toLowerCase())),
      ];
      return record;
    },
    true,
    options,
  );
}

/** Start a local wait only after fresh independent evidence establishes that only merges help. */
export async function prepareMonitorWait(
  runId: string,
  idle: ((record: RunRecord) => Promise<"only-merges" | "other-work" | "unknown">) | undefined,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  if (!idle) throw new DirectorRefusal("unreadable", "Fresh idle evidence is required");
  const identity = await verifyCoordinator(options);
  const prior = await readOwned(runId, identity, options);
  const queue = prior.reviewQueue as { items?: unknown; uncertain?: unknown } | undefined;
  if (
    prior.status !== "active" || prior.monitorWait !== undefined ||
    prior.recoveryPending !== undefined ||
    (prior.recoveryHolds?.length ?? 0) > 0 ||
    prior.assignments.some((item) => ACTIVE_STATUSES.includes(item.status)) ||
    prior.repairCheckouts?.some((item) => !["consumed", "cancelled"].includes(item.status)) ||
    prior.pendingQuestions.some((item) => !item.answer) || !queue ||
    !Array.isArray(queue.items) || queue.uncertain !== 0 ||
    !queue.items.some((item) => item?.action === "ready") ||
    queue.items.some((item) => !item || !["ready", "closed"].includes(item.action)) ||
    (prior.scope.kind === "prs" && !prior.pullRequests)
  ) throw new DirectorRefusal("conflict", "The run is not verified idle waiting only for merges");
  let evidence: string;
  try {
    evidence = await idle(structuredClone(prior));
  } catch {
    evidence = "unknown";
  }
  if (evidence !== "only-merges") {
    throw new DirectorRefusal(
      "unreadable",
      "Whether only merges can advance the run is unknown or false",
    );
  }
  return await changeRun(
    runId,
    (current) => {
      if (JSON.stringify(current) !== JSON.stringify(prior)) {
        throw new DirectorRefusal("conflict", "The run changed while idle evidence was checked");
      }
      return { ...current, monitorWait: { id: crypto.randomUUID(), startedAt: nowIso(options) } };
    },
    true,
    options,
    false,
    true,
  );
}

/** A non-default queue limit needs a still-valid, run-scoped decision from Josh. */
export function queueLimitAuthorized(record: RunRecord, limit: number | null): boolean {
  const target = limit === null ? "unlimited" : String(limit);
  return record.approvals.some((approval) =>
    approval.action === "queue-limit" &&
    approval.target === target && approval.scope === "run" && !approval.consumedAt
  );
}

/** Publish a freshly inspected queue only if its tracked targets and authority remain unchanged. */
export function recordQueueSnapshot(
  runId: string,
  expected: { fingerprint: string; previousQueue: unknown; previousLimit: number | null },
  snapshot: {
    items: import("./review_queue.ts").QueueItemDecision[];
    ready: number;
    uncertain: number;
    mayAssignNewIssues: boolean;
    invalidReceipts?: string[];
    limit: number | null;
    refreshedAt: string;
  },
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      const current = JSON.stringify({
        pullRequests: record.pullRequests,
        reviewReceipts: record.reviewReceipts,
        repairCheckouts: record.repairCheckouts,
        assignments: record.assignments.map((item) => ({
          key: item.key,
          status: item.status,
          pullRequest: item.pullRequest,
        })),
      });
      if (
        current !== expected.fingerprint ||
        JSON.stringify(record.reviewQueue) !== JSON.stringify(expected.previousQueue)
      ) {
        throw new DirectorRefusal("conflict", "Tracked PRs or queue state changed during refresh");
      }
      const prior = record.reviewQueue === undefined
        ? 4
        : (record.reviewQueue as { limit?: unknown } | null)?.limit;
      if (
        prior !== expected.previousLimit || (snapshot.limit !== null &&
          (!Number.isSafeInteger(snapshot.limit) || snapshot.limit < 0)) ||
        (expected.previousLimit !== 4 && !queueLimitAuthorized(record, expected.previousLimit)) ||
        (snapshot.limit !== expected.previousLimit && !queueLimitAuthorized(record, snapshot.limit))
      ) {
        throw new DirectorRefusal("conflict", "Queue limit or its approval changed during refresh");
      }
      const invalid = new Set(snapshot.invalidReceipts ?? []);
      const receipts = record.reviewReceipts?.filter((item) =>
        !invalid.has(`${item.repository.toLowerCase()}#${item.number}`)
      );
      return {
        ...record,
        reviewQueue: snapshot,
        ...(receipts ? { reviewReceipts: receipts } : {}),
      };
    },
    true,
    options,
  );
}

/** Refresh against GitHub and publish only if no concurrent update changed the tracked list. */
export async function refreshPullRequestRun(
  runId: string,
  source: PullRequestSource,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  const identity = await verifyCoordinator(options);
  const call = await invocation(identity, options);
  const current = await readOwned(runId, identity, options, call);
  if (current.scope.kind !== "prs") throw new DirectorRefusal("conflict", "Not a PR run");
  const previous = current.pullRequests ?? [];
  const tracked = await refreshPullRequests(source, current.scope.repository, previous);
  return await changeRun(
    runId,
    (record) => {
      if (JSON.stringify(record.pullRequests ?? []) !== JSON.stringify(previous)) {
        throw new DirectorRefusal("conflict", "Pull request state changed during refresh");
      }
      const retained = record.reviewReceipts?.filter((receipt) =>
        receipt.repository.toLowerCase() !== record.scope.repository.toLowerCase() ||
        tracked.some((item) =>
          item.pullRequest.number === receipt.number &&
          item.pullRequest.state === "open" && item.pullRequest.head === receipt.head &&
          item.pullRequest.baseBranch === receipt.baseBranch &&
          item.baseTip === receipt.baseTip
        )
      );
      return {
        ...record,
        pullRequests: tracked,
        ...(retained ? { reviewReceipts: retained } : {}),
      };
    },
    true,
    options,
  );
}

export function recordQuestion(
  runId: string,
  question: Omit<PendingQuestion, "answer">,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(runId, (record) => addPendingQuestion(record, question), true, options);
}

/** Record at most one shared unanswered capacity question per allowance in the run. */
export async function recordAllowanceQuestion(
  runId: string,
  allowance: NonNullable<PendingQuestion["allowance"]>,
  text: string,
  options: DirectorOptions = {},
): Promise<{ question: PendingQuestion; created: boolean }> {
  let result: { question: PendingQuestion; created: boolean } | undefined;
  await changeRun(
    runId,
    (record) => {
      const existing = record.pendingQuestions.find((question) =>
        !question.answer && question.allowance === allowance
      );
      if (existing) {
        result = { question: existing, created: false };
        return record;
      }
      const created: PendingQuestion = {
        id: crypto.randomUUID(),
        text,
        from: `codex ${record.coordinator.sessionId}`,
        allowance,
        askedAt: nowIso(options),
      };
      result = { question: created, created: true };
      return addPendingQuestion(record, created);
    },
    true,
    options,
  );
  return result!;
}

/** Retire unanswered capacity questions once verified readings resolve those allowances. */
export async function retireAllowanceQuestions(
  runId: string,
  allowances: readonly NonNullable<PendingQuestion["allowance"]>[],
  reason: (allowance: NonNullable<PendingQuestion["allowance"]>) => string,
  options: DirectorOptions = {},
): Promise<number> {
  if (!allowances.length) return 0;
  const targetSet = new Set(allowances);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) ||
    !saved.record.pendingQuestions.some((question) =>
      !question.answer && question.allowance && targetSet.has(question.allowance)
    )
  ) return 0;
  let retired = 0;
  await changeRun(
    runId,
    (record) => {
      let next = record;
      const now = nowIso(options);
      for (const question of record.pendingQuestions) {
        if (!question.answer && question.allowance && targetSet.has(question.allowance)) {
          next = answerQuestion(next, question.id, reason(question.allowance), now);
          retired++;
        }
      }
      return next;
    },
    true,
    options,
  );
  return retired;
}

export function recordAnswer(
  runId: string,
  id: string,
  answer: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => answerQuestion(record, id, answer, nowIso(options)),
    true,
    options,
  );
}

export function recordApproval(
  runId: string,
  approval: ApprovalRef,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(runId, (record) => addApprovalRef(record, approval), true, options);
}

export function useApproval(
  runId: string,
  id: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(runId, (record) => consumeApproval(record, id, nowIso(options)), true, options);
}

/**
 * Record the intended handoff for an assignment before dispatch, making this run its owner.
 * Refuses when another run holds it, when any other run's record cannot be read, or when this run
 * holds it already (including an earlier handoff whose outcome is uncertain).
 */
export function claimAssignment(
  runId: string,
  request: HandoffRequest,
  options: DirectorOptions = {},
): Promise<{ record: RunRecord; key: string; handoffId: string }> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    const key = assignmentKey(request.repository, request.number, request.targetKind);
    return await withFileLock(ownershipLockPath(options), async () => {
      for (const run of await listRuns(options)) {
        if (run.runId === runId) continue;
        if ("unreadable" in run) {
          throw new DirectorRefusal(
            "unreadable",
            `Run ${run.runId} cannot be read, so whether it owns ${key} is unknown: ${run.unreadable}`,
          );
        }
        const held = "record" in run ? activeAssignment(run.record, key) : undefined;
        if (held) {
          throw new DirectorRefusal(
            "conflict",
            `${key} is owned by run ${run.runId} (${held.worker.tool} ${held.worker.model}, ${held.status})`,
          );
        }
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while waiting for the lock",
          );
        }
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, key);
        if (record.scope.kind === "prs" || request.targetKind === "pr") {
          throw new DirectorRefusal(
            "conflict",
            "Pull request assignments require PR identity and discovery",
          );
        }
        // Independent review stays outside this check; it only limits implementation workers.
        if (request.skill === "work-issue" && workerRestriction(record.scope)) {
          const { modelIdentity } = await import("./model_identity.ts");
          if (!restrictionAllows(record.scope, modelIdentity(request.worker.model))) {
            throw new DirectorRefusal(
              "conflict",
              `${key} cannot use ${request.worker.model}: Josh limited implementation to ${
                workerRestriction(record.scope)!.join(", ")
              }`,
            );
          }
        }
        const handoffId = crypto.randomUUID();
        if (options.requireCandidate) {
          const candidates = record.issues.filter((issue) =>
            issue.key.toLowerCase() === key.toLowerCase()
          );
          const ready = record.readyCandidates;
          if (
            candidates.length !== 1 || candidates[0].status !== "outstanding" ||
            !Array.isArray(ready) || ready.some((item) => typeof item !== "string") ||
            ready.filter((item) => item === key.toLowerCase()).length !== 1
          ) {
            throw new DirectorRefusal(
              "conflict",
              `${key} is not an outstanding candidate in this run`,
            );
          }
        }
        const next = addHandoffIntent(record, request, handoffId, nowIso(options));
        return { record: await save(next, options), key, handoffId };
      }, options);
    }, options);
  });
}

/** Reserve a PR review or repair under the same cross-run ownership lock as issue work. */
type RepairCheckout = NonNullable<RunRecord["repairCheckouts"]>[number];

/** Replace one unconsumed checkout claim while excluding competing owners and writes. */
export function refreshCreatedRepairCheckout(
  runId: string,
  expected: RunRecord,
  claimId: string,
  tip: string,
  live: import("./pull_requests.ts").PullRequest,
  recheck: () => Promise<void>,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      const original = expected.repairCheckouts?.find((item) => item.id === claimId);
      if (
        !original || original.status !== "created" || !original.digest ||
        !/^[0-9a-f]{40}$/i.test(tip) || tip === original.baseTip
      ) {
        throw new DirectorRefusal("conflict", "The created repair checkout cannot be refreshed");
      }
      const key = assignmentKey(original.repository, original.number, "pr").toLowerCase();
      for (const entry of await listRuns(options)) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
        }
        if (
          entry.record.assignments.some((item) =>
            isActiveForPr(item, original.repository, original.number) ||
            ACTIVE_STATUSES.includes(item.status) && item.skill === "fix-pr" &&
              item.worktree === original.path
          ) || entry.record.repairCheckouts?.some((item) =>
            !["consumed", "cancelled"].includes(item.status) &&
            (item.path === original.path ||
              item.repository.toLowerCase() === original.repository.toLowerCase() &&
                item.number === original.number) &&
            (entry.runId !== runId || item.id !== claimId)
          )
        ) throw new DirectorRefusal("conflict", "The repair has conflicting ownership");
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        const record = await readOwned(runId, identity, options, call);
        if (
          JSON.stringify(record) !== JSON.stringify(expected) ||
          record.recoveryPending !== undefined ||
          hasBlockingQuestion(record, key, []) ||
          record.transferIntents?.some((item) =>
            item.assignment.toLowerCase() === key && item.status !== "completed"
          ) ||
          [...record.routingIntents ?? [], ...record.staleIntents ?? []].some((item) =>
            item.assignment.toLowerCase() === key && (item.status !== "launching" ||
              !record.assignments.some((a) =>
                a.key.toLowerCase() === key && a.handoffs.some((h) =>
                  h.id === item.handoffId &&
                  ["dispatched", "failed"].includes(h.outcome?.status ?? "")
                )
              ))
          )
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The repair record or its recovery evidence changed",
          );
        }
        await recheck();
        const old = record.repairCheckouts!.find((item) => item.id === claimId)!;
        old.status = "cancelled";
        const replacement: RepairCheckout = {
          ...old,
          id: crypto.randomUUID(),
          status: "created",
          baseTip: tip,
          headBranch: live.headBranch,
        };
        record.repairCheckouts!.push(replacement);
        const tracked = record.pullRequests?.find((item) =>
          item.pullRequest.repository.toLowerCase() === original.repository.toLowerCase() &&
          item.pullRequest.number === original.number
        );
        if (tracked) {
          tracked.pullRequest = live;
          tracked.baseTip = tip;
          delete tracked.approval;
        }
        record.recoveryHolds = record.recoveryHolds?.filter((item) => item.toLowerCase() !== key);
        return await save(record, options);
      }, options);
    }, options);
  });
}

/** Claim an exact PR before any worktree creation, under the same lock as PR handoffs. */
export function reserveRepairCheckout(
  runId: string,
  claim: RepairCheckout,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return refusing(async () => {
    if (claim.status !== "reserved" || claim.digest !== undefined) {
      throw new DirectorRefusal("conflict", "An unstarted checkout claim is required");
    }
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      for (const entry of await listRuns(options)) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
        }
        if (
          entry.record.assignments.some((item) =>
            isActiveForPr(item, claim.repository, claim.number) ||
            ACTIVE_STATUSES.includes(item.status) && item.skill === "fix-pr" &&
              item.worktree === claim.path
          ) ||
          entry.record.repairCheckouts?.some((item) =>
            !["consumed", "cancelled"].includes(item.status) &&
            (item.path === claim.path ||
              item.repository.toLowerCase() === claim.repository.toLowerCase() &&
                item.number === claim.number)
          )
        ) {
          throw new DirectorRefusal("conflict", "The pull request already has active work");
        }
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        const record = await readOwned(runId, identity, options, call);
        const key = assignmentKey(claim.repository, claim.number, "pr");
        requireRecovered(record, key);
        if (hasBlockingQuestion(record, key, [])) {
          throw new DirectorRefusal("conflict", "A pending decision blocks the repair");
        }
        if (record.scope.kind === "prs") {
          const tracked = record.pullRequests?.find((item) =>
            item.pullRequest.repository.toLowerCase() === claim.repository.toLowerCase() &&
            item.pullRequest.number === claim.number
          );
          if (
            !tracked || tracked.obstacle || tracked.pullRequest.state !== "open" ||
            tracked.pullRequest.draft !== (claim.draft === true) ||
            tracked.pullRequest.head !== claim.head ||
            (claim.headBranch !== undefined &&
              tracked.pullRequest.headBranch !== claim.headBranch) ||
            tracked.pullRequest.baseBranch !== claim.baseBranch || tracked.baseTip !== claim.baseTip
          ) {
            throw new DirectorRefusal("conflict", "The pull request changed or is outside the run");
          }
        } else if (
          !record.assignments.some((item) =>
            item.repository.toLowerCase() === claim.repository.toLowerCase() &&
            item.pullRequest?.number === claim.number
          )
        ) {
          throw new DirectorRefusal("conflict", "The pull request is outside the run");
        }
        return await save(
          { ...record, repairCheckouts: [...record.repairCheckouts ?? [], claim] },
          options,
        );
      }, options);
    }, options);
  });
}

/** Advance only the matching one-use checkout claim; interrupted creation stays reserved. */
export function advanceRepairCheckout(
  runId: string,
  id: string,
  from: RepairCheckout["status"],
  to: "fetching" | "creating" | "created" | "cancelled",
  digest: string | undefined,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      const claim = record.repairCheckouts?.find((item) => item.id === id);
      const allowed = from === "reserved" && ["fetching", "created", "cancelled"].includes(to) ||
        from === "fetching" && ["creating", "cancelled"].includes(to) ||
        from === "creating" && to === "created";
      if (
        !claim || claim.status !== from || !allowed ||
        (to === "created" ? !digest || !/^[0-9a-f]{64}$/i.test(digest) : digest !== undefined)
      ) {
        throw new DirectorRefusal("conflict", "The repair checkout claim changed");
      }
      claim.status = to;
      if (digest) claim.digest = digest;
      return record;
    },
    true,
    options,
  );
}

export function claimPullRequestAction(
  runId: string,
  request: HandoffRequest,
  handoffId: string,
  options: DirectorOptions = {},
): Promise<{ record: RunRecord; key: string; handoffId: string }> {
  return refusing(async () => {
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(handoffId)) {
      throw new DirectorRefusal("conflict", "Invalid PR handoff identifier");
    }
    if (
      request.targetKind !== "pr" || !request.pullRequest || !request.prAction ||
      request.number !== request.pullRequest.number ||
      !["fix-pr", "pr-review"].includes(request.skill)
    ) {
      throw new DirectorRefusal("conflict", "An exact PR action and target are required");
    }
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    const key = assignmentKey(request.repository, request.number, "pr");
    return await withFileLock(ownershipLockPath(options), async () => {
      for (const run of await listRuns(options)) {
        if (!("record" in run)) {
          throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
        }
        const held = run.record.assignments.find((item) =>
          isActiveForPr(item, request.repository, request.number) ||
          request.skill === "fix-pr" && ACTIVE_STATUSES.includes(item.status) &&
            item.skill === "fix-pr" && item.worktree === request.prAction!.worktree
        );
        if (held) throw new DirectorRefusal("conflict", `${key} already has active work`);
        const checkout = run.record.repairCheckouts?.find((item) =>
          !["consumed", "cancelled"].includes(item.status) &&
          (item.repository.toLowerCase() === request.repository.toLowerCase() &&
              item.number === request.number ||
            request.skill === "fix-pr" && item.path === request.prAction!.worktree)
        );
        if (
          checkout &&
          (run.runId !== runId || request.skill !== "fix-pr" ||
            checkout.repository.toLowerCase() !== request.repository.toLowerCase() ||
            checkout.number !== request.number || checkout.status !== "created" ||
            checkout.path !== request.prAction!.worktree ||
            checkout.digest !== request.prAction!.worktreeDigest ||
            checkout.head !== request.prAction!.head ||
            checkout.baseTip !== request.prAction!.baseTip ||
            checkout.baseBranch !== request.prAction!.baseBranch)
        ) {
          throw new DirectorRefusal("conflict", `${key} has a different active checkout claim`);
        }
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while waiting for ownership",
          );
        }
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, key);
        if (record.scope.kind === "prs") {
          const tracked = record.pullRequests?.find((item) =>
            item.pullRequest.repository.toLowerCase() === request.repository.toLowerCase() &&
            item.pullRequest.number === request.number
          );
          const checkout = record.repairCheckouts?.find((item) =>
            item.repository.toLowerCase() === request.repository.toLowerCase() &&
            item.number === request.number && item.status === "created"
          );
          if (
            !tracked || tracked.pullRequest.state !== "open" || tracked.obstacle ||
            tracked.pullRequest.head !== request.prAction!.head ||
            (checkout?.headBranch !== undefined &&
              checkout.headBranch !== tracked.pullRequest.headBranch) ||
            tracked.pullRequest.baseBranch !== request.prAction!.baseBranch ||
            tracked.baseTip !== request.prAction!.baseTip
          ) {
            throw new DirectorRefusal("conflict", "The PR has moved or is outside the run");
          }
        } else if (
          !record.assignments.some((item) =>
            item.repository.toLowerCase() === request.repository.toLowerCase() &&
            item.pullRequest?.number === request.number
          )
        ) {
          throw new DirectorRefusal("conflict", "The PR is not tracked by this run");
        }
        const next = addHandoffIntent(record, request, handoffId, nowIso(options));
        const checkout = next.repairCheckouts?.find((item) =>
          item.repository.toLowerCase() === request.repository.toLowerCase() &&
          item.number === request.number && item.status === "created"
        );
        if (checkout) checkout.status = "consumed";
        return { record: await save(next, options), key, handoffId };
      }, options);
    }, options);
  });
}

function isActiveForPr(
  item: RunRecord["assignments"][number],
  repository: string,
  number: number,
): boolean {
  return ACTIVE_STATUSES.includes(item.status) &&
    item.repository.toLowerCase() === repository.toLowerCase() &&
    item.pullRequest?.number === number;
}

/** Atomically consume the exact prepared Antigravity PR handoff immediately before launch. */
export function consumeAgyPrLaunch(
  runId: string,
  key: string,
  handoffId: string,
  model: string,
  expected: NonNullable<RunRecord["assignments"][number]["prAction"]>,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return consumePrLaunch(runId, key, handoffId, "agy", model, expected, options);
}

export function consumePrLaunch(
  runId: string,
  key: string,
  handoffId: string,
  tool: "agy" | "claude-code",
  model: string,
  expected: NonNullable<RunRecord["assignments"][number]["prAction"]>,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, key);
      const item = activeAssignment(record, key);
      if (
        !item || item.status !== "intended" || item.worker.tool !== tool ||
        item.worker.model !== model || item.handoffs.at(-1)?.id !== handoffId ||
        item.handoffs.at(-1)?.launchRefusal ||
        !item.prAction || item.prAction.launchConsumed ||
        JSON.stringify(item.prAction) !== JSON.stringify(expected)
      ) {
        throw new DirectorRefusal("conflict", "The prepared PR launch is stale or consumed");
      }
      item.prAction.launchConsumed = true;
      return record;
    },
    true,
    options,
  );
}

/** Durably record a pre-start launcher refusal and hold the PR without consuming the launch. */
export function recordPrLaunchRefusal(
  runId: string,
  key: string,
  handoffId: string,
  tool: "agy" | "claude-code",
  reason: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, key);
      const next = recordLaunchRefusal(record, key, handoffId, {
        recordedAt: nowIso(options),
        tool,
        reason,
        coordinatorGeneration: record.coordinator.generation,
      });
      next.recoveryHolds = [
        ...new Set([...(next.recoveryHolds ?? []), key].map((item) => item.toLowerCase())),
      ];
      return next;
    },
    true,
    options,
  );
}

/**
 * Atomically record a proven failed PR launch, save the recovery decision, and clear only
 * that PR's recovery hold under the cross-run ownership lock and the run lock.
 */
export function recoverFailedPrLaunch(
  runId: string,
  key: string,
  handoffId: string,
  expected: string,
  reason: string,
  options: DirectorOptions = {},
  revalidate?: (record: RunRecord) => Promise<boolean>,
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      await recheckIdentity(identity, options);
      if (!sameInvocation(call, await invocation(identity, options))) {
        throw new DirectorRefusal(
          "conflict",
          "The Director invocation changed while waiting for ownership",
        );
      }
      const runs = await listRuns(options);
      if (runs.some((entry) => "unreadable" in entry)) {
        throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while waiting for the lock",
          );
        }
        const record = await readOwned(runId, identity, options, call);
        if (record.recoveryPending !== undefined || JSON.stringify(record) !== expected) {
          throw new DirectorRefusal("conflict", "The recovery hold changed before release");
        }
        const latest = activeAssignment(record, key) ??
          record.assignments.findLast((item) => item.key.toLowerCase() === key.toLowerCase());
        if (!latest || latest.targetKind !== "pr") {
          throw new DirectorRefusal("conflict", "The held target is not a pull request attempt");
        }
        for (const entry of runs) {
          if (!("record" in entry) || entry.runId === runId) continue;
          if (
            entry.record.assignments.some((item) =>
              isActiveForPr(item, latest.repository, latest.number)
            ) ||
            entry.record.repairCheckouts?.some((claim) =>
              !["consumed", "cancelled"].includes(claim.status) &&
              claim.repository.toLowerCase() === latest.repository.toLowerCase() &&
              claim.number === latest.number
            )
          ) {
            throw new DirectorRefusal("conflict", "Another run actively owns this pull request");
          }
        }
        if (revalidate && await revalidate(structuredClone(record)) !== true) {
          throw new DirectorRefusal("conflict", "The fresh PR recovery evidence changed");
        }
        const next = recordPrFailedLaunchRecovery(record, {
          key,
          handoffId,
          reason,
          now: nowIso(options),
        });
        return await save(next, options);
      }, options);
    }, options);
  });
}

/** Save the identity emitted by the consumed agy launch before its worker may post a review. */
export function recordAgyPrStart(
  runId: string,
  key: string,
  handoffId: string,
  sessionRef: string,
  model: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return recordPrWorkerStart(runId, key, handoffId, sessionRef, model, "agy", options);
}

export function recordClaudePrStart(
  runId: string,
  key: string,
  handoffId: string,
  sessionRef: string,
  model: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return recordPrWorkerStart(runId, key, handoffId, sessionRef, model, "claude-code", options);
}

function recordPrWorkerStart(
  runId: string,
  key: string,
  handoffId: string,
  sessionRef: string,
  model: string,
  tool: "agy" | "claude-code",
  options: DirectorOptions,
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, key);
      const assignment = activeAssignment(record, key), handoff = assignment?.handoffs.at(-1);
      if (
        !assignment || assignment.targetKind !== "pr" || assignment.worker.tool !== tool ||
        assignment.worker.model !== model ||
        assignment.status !== "intended" || assignment.prAction?.launchConsumed !== true ||
        !handoff || handoff.id !== handoffId ||
        handoff.outcome || handoff.started || handoff.launchRefusal ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(sessionRef)
      ) throw new DirectorRefusal("conflict", "The PR worker start is not current");
      handoff.started = { sessionRef, reportedModel: model };
      return record;
    },
    true,
    options,
  );
}

/** Record what the worker's own result showed after dispatch; see `recordHandoffOutcome`. */
export function recordOutcome(
  runId: string,
  key: string,
  handoffId: string,
  evidence: HandoffEvidence,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => recordHandoffOutcome(record, key, handoffId, evidence, nowIso(options)),
    true,
    options,
  );
}

/** Record a later terminal event without replacing the verified handoff identity. */
export function recordCodexTerminal(
  runId: string,
  key: string,
  handoffId: string,
  sessionId: string,
  turnStatus: "finished" | "failed",
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      const assignment = activeAssignment(record, key);
      const handoff = assignment?.handoffs.at(-1);
      if (
        !assignment || assignment.worker.tool !== "codex" || assignment.status !== "dispatched" ||
        assignment.worker.sessionRef !== sessionId || handoff?.id !== handoffId ||
        handoff.outcome?.status !== "dispatched" || handoff.outcome.sessionRef !== sessionId ||
        handoff.outcome.turnStatus !== undefined
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The Codex handoff changed or already has a terminal result",
        );
      }
      handoff.outcome.turnStatus = turnStatus;
      return record;
    },
    true,
    options,
  );
}

/** Record a blocked result and its question in one locked write. */
export function recordOutcomeAndQuestion(
  runId: string,
  key: string,
  handoffId: string,
  evidence: HandoffEvidence,
  question: Omit<PendingQuestion, "answer"> | undefined,
  limit: UsageLimit | undefined,
  options: DirectorOptions = {},
  holdUncertain = false,
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      const next = recordHandoffOutcome(record, key, handoffId, evidence, nowIso(options));
      const withQuestion = question ? addPendingQuestion(next, question) : next;
      const updated = limit && activeAssignment(withQuestion, key)?.status === "dispatched"
        ? addUsageLimit(withQuestion, limit)
        : withQuestion;
      if (holdUncertain) {
        const status = activeAssignment(updated, key)?.status;
        if (status === "uncertain" || status === "identity-mismatch") {
          updated.recoveryHolds = [
            ...new Set([...(updated.recoveryHolds ?? []), key].map((item) => item.toLowerCase())),
          ];
        }
      }
      return updated;
    },
    true,
    options,
  );
}

/** Reserve one continuation under the same lock that protects all assignment changes. */
export async function claimContinuation(
  runId: string,
  key: string,
  options: DirectorOptions = {},
  repairTarget?: VerifiedRepairTarget,
): Promise<{ record: RunRecord; continuationId: string }> {
  const continuationId = crypto.randomUUID();
  const record = await changeRun(
    runId,
    (current) => {
      requireRecovered(current, key);
      const assignment = activeAssignment(current, key);
      if (
        assignment?.skill === "fix-pr" && assignment.prAction &&
        !assignment.continuation?.outcome?.attempted
      ) {
        const handoff = assignment.handoffs.at(-1);
        const saved = handoff?.verifiedTarget;
        if (
          !saved || !repairTarget || JSON.stringify(saved) !== JSON.stringify(repairTarget) ||
          saved.coordinatorSessionId !== current.coordinator.sessionId ||
          saved.coordinatorGeneration !== current.coordinator.generation ||
          saved.handoffId !== handoff?.id || saved.workerSession !== assignment.worker.sessionRef ||
          saved.worktree !== assignment.worktree
        ) {
          throw new DirectorRefusal("conflict", "A current verified repair target is required");
        }
      }
      return beginContinuation(current, key, continuationId, nowIso(options));
    },
    true,
    options,
  );
  return { record, continuationId };
}

/** Attach a single native follow-up to its already reserved continuation. */
export function recordNativeContinuation(
  runId: string,
  key: string,
  id: string,
  evidence: NonNullable<NonNullable<RunRecord["assignments"][number]["continuation"]>["native"]>,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, key);
      const assignment = activeAssignment(record, key), continuation = assignment?.continuation;
      if (
        !assignment || assignment.worker.tool !== "codex" || !continuation ||
        continuation.id !== id || continuation.outcome || continuation.native ||
        assignment.worker.sessionRef !== evidence.sessionId ||
        assignment.worktreeDigest !== evidence.worktreeDigest ||
        record.coordinator.sessionId !== evidence.coordinatorSessionId
      ) {
        throw new DirectorRefusal("conflict", "The native continuation changed before preparation");
      }
      continuation.native = evidence;
      return record;
    },
    true,
    options,
  );
}

export function recordContinuation(
  runId: string,
  key: string,
  continuationId: string,
  evidence: HandoffEvidence,
  ended: boolean,
  observableChange: boolean | undefined,
  question: Omit<PendingQuestion, "answer"> | undefined,
  limit: UsageLimit | undefined,
  options: DirectorOptions = {},
  worktreeSnapshot?: { path: string; digest: string },
): Promise<RunRecord> {
  return changeRun(
    runId,
    (current) => {
      const next = observeContinuation(
        current,
        key,
        continuationId,
        evidence,
        ended,
        observableChange,
        nowIso(options),
      );
      let verified = next;
      const assignment = activeAssignment(next, key);
      if (
        assignment?.worktree && assignment.continuation?.outcome?.status === "observed" &&
        assignment.continuation.outcome.attempted
      ) {
        const digest = worktreeSnapshot?.path === assignment.worktree &&
            /^[0-9a-f]{64}$/i.test(worktreeSnapshot.digest)
          ? worktreeSnapshot.digest
          : undefined;
        verified = setAssignmentProgress(next, key, assignment.handoffs.at(-1)!.id, {
          worktree: assignment.worktree,
          ...(digest ? { worktreeDigest: digest } : {}),
        });
      }
      const withQuestion = question ? addPendingQuestion(verified, question) : verified;
      return limit ? addUsageLimit(withQuestion, limit) : withQuestion;
    },
    true,
    options,
  );
}

export function recordObstacleReview(
  runId: string,
  key: string,
  summary: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (current) => reviewObstacle(current, key, summary, crypto.randomUUID(), nowIso(options)),
    true,
    options,
  );
}

/** Resume after a limit only when a fresh trusted capacity source reports availability. */
export async function restoreUsageCapacity(
  runId: string,
  limitId: string,
  capacity: ((limit: UsageLimit) => Promise<"available" | "exhausted" | "unknown">) | undefined,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  if (!capacity) throw new DirectorRefusal("unreadable", "Fresh capacity evidence is required");
  const identity = await verifyCoordinator(options);
  const record = await readOwned(runId, identity, options);
  const limit = record.usageLimits?.find((item) => item.id === limitId && !item.resolvedAt);
  if (!limit) throw new DirectorRefusal("conflict", "No active usage limit matches");
  let status: string;
  try {
    status = await capacity({ ...limit });
  } catch {
    status = "unknown";
  }
  if (status !== "available") {
    throw new DirectorRefusal("unreadable", "Capacity is unavailable or unknown");
  }
  return await changeRun(
    runId,
    (current) => {
      const latest = current.usageLimits?.find((item) => item.id === limitId);
      if (JSON.stringify(latest) !== JSON.stringify(limit)) {
        throw new DirectorRefusal(
          "conflict",
          "Usage-limit evidence changed",
        );
      }
      return resolveUsageLimit(current, limitId, nowIso(options));
    },
    true,
    options,
  );
}

export function recordRoutingIntent(
  runId: string,
  intent: RoutingIntent,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(runId, (record) => addRoutingIntent(record, intent), true, options);
}

export function recordStaleTransition(
  runId: string,
  intent: StaleIntent,
  from?: "intended" | "verified",
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      if (intent.status === "launching") requireRecovered(record, intent.assignment);
      return transitionStale(record, intent, from);
    },
    true,
    options,
  );
}

export function recordRoutingReadback(
  runId: string,
  id: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(runId, (record) => verifyRoutingIntent(record, id), true, options);
}

export function claimRoutingLaunch(
  runId: string,
  id: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, record.routingIntents?.find((item) => item.id === id)?.assignment);
      return launchRoutingIntent(record, id);
    },
    true,
    options,
  );
}

/** Atomically retain the previous worker and reserve its replacement. */
export function recordTransferIntent(
  runId: string,
  request: HandoffRequest,
  intent: TransferIntent,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, intent.assignment);
      return addTransferIntent(record, request, intent, nowIso(options));
    },
    true,
    options,
  );
}

export function advanceTransferIntent(
  runId: string,
  id: string,
  from: "intended" | "verified",
  to: "verified" | "launching",
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      if (to === "launching") {
        requireRecovered(
          record,
          record.transferIntents?.find((item) => item.id === id)?.assignment,
        );
      }
      return advanceTransfer(record, id, from, to);
    },
    true,
    options,
  );
}

/** Verify the replacement identity and complete its transfer in the same locked write. */
export function recordTransferOutcome(
  runId: string,
  id: string,
  key: string,
  handoffId: string,
  evidence: HandoffEvidence,
  question: Omit<PendingQuestion, "answer"> | undefined,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      const next = recordHandoffOutcome(
        record,
        key,
        handoffId,
        evidence.notStarted ? {} : evidence,
        nowIso(options),
      );
      const completed = activeAssignment(next, key)?.status === "dispatched"
        ? advanceTransfer(next, id, "launching", "completed")
        : next;
      return question ? addPendingQuestion(completed, question) : completed;
    },
    true,
    options,
  );
}

/** Persist checkout and PR progress without changing ownership or reopening a handoff. */
export function recordAssignmentProgress(
  runId: string,
  key: string,
  handoffId: string,
  progress: AssignmentProgress,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => setAssignmentProgress(record, key, handoffId, progress),
    true,
    options,
  );
}

/** Publish the post-turn fingerprint only for the exact still-owned PR worker. */
export function recordVerifiedPrWorktree(
  runId: string,
  expected: RunRecord["assignments"][number],
  digest: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      const current = activeAssignment(record, expected.key);
      if (
        !current || JSON.stringify(current) !== JSON.stringify(expected) ||
        current.status !== "dispatched" ||
        current.skill !== "fix-pr" || !current.worktree || !current.handoffs.at(-1)?.id ||
        !verifiedWorktreeTurn(current) ||
        (current.worktreeDigest !== undefined && current.worktreeDigest !== digest &&
          (!current.worktreeObservedTurn ||
            current.worktreeObservedTurn === verifiedWorktreeTurn(current))) ||
        !/^[0-9a-f]{64}$/i.test(digest)
      ) {
        throw new DirectorRefusal("conflict", "The PR worker changed during checkout inspection");
      }
      return setAssignmentProgress(record, current.key, current.handoffs.at(-1)!.id, {
        worktree: current.worktree,
        worktreeDigest: digest,
      });
    },
    true,
    options,
  );
}

/** Save an independently located checkout only while the guarded issue owner is unchanged. */
export function associateVerifiedIssueWorktree(
  runId: string,
  expected: RunRecord["assignments"][number],
  checkout: { path: string; digest: string },
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return refusing(async () => {
    if (
      expected.skill !== "work-issue" || expected.targetKind === "pr" ||
      !checkout.path.startsWith("/tmp/agy-worktrees/") || !/^[0-9a-f]{64}$/.test(checkout.digest)
    ) {
      throw new DirectorRefusal("conflict", "Invalid worker checkout evidence");
    }
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      for (const entry of await listRuns(options)) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "Issue ownership is unreadable");
        }
        if (
          entry.runId !== runId &&
          entry.record.assignments.some((item) =>
            item.key.toLowerCase() === expected.key.toLowerCase() &&
            ACTIVE_STATUSES.includes(item.status)
          )
        ) throw new DirectorRefusal("conflict", "Another run owns the issue");
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        const record = await readOwned(runId, identity, options, call);
        const current = activeAssignment(record, expected.key);
        if (
          !current || JSON.stringify(current) !== JSON.stringify(expected) ||
          current.status !== "dispatched" || !verifiedWorktreeTurn(current) ||
          (current.worktree !== undefined && current.worktree !== checkout.path) ||
          (current.worktreeDigest !== undefined && current.worktreeDigest !== checkout.digest &&
            (!current.worktreeObservedTurn ||
              current.worktreeObservedTurn === verifiedWorktreeTurn(current))) ||
          !current.handoffs.at(-1)?.id
        ) {
          throw new DirectorRefusal("conflict", "The worker changed during checkout inspection");
        }
        return await save(
          setAssignmentProgress(record, current.key, current.handoffs.at(-1)!.id, {
            worktree: checkout.path,
            worktreeDigest: checkout.digest,
          }),
          options,
        );
      }, options);
    }, options);
  });
}

/** Associate a freshly verified worker PR without racing another run's PR claim. */
export function associateVerifiedIssuePr(
  runId: string,
  expected: RunRecord["assignments"][number],
  handoffId: string,
  number: number,
  head: string,
  options: DirectorOptions = {},
  base?: { baseBranch: string; reportedBase: string; baseTip: string },
): Promise<RunRecord> {
  return refusing(async () => {
    if (
      !Number.isSafeInteger(number) || number < 1 || expected.skill !== "work-issue" ||
      expected.targetKind === "pr" || !/^[0-9a-f]{40}$/i.test(head) ||
      (base !== undefined &&
        (!base.baseBranch?.trim() || !/^[0-9a-f]{40}$/i.test(base.reportedBase) ||
          !/^[0-9a-f]{40}$/i.test(base.baseTip)))
    ) throw new DirectorRefusal("conflict", "Invalid worker PR evidence");
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      for (const entry of await listRuns(options)) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
        }
        if (
          entry.record.assignments.some((item) =>
            isActiveForPr(item, expected.repository, number) &&
            !(entry.runId === runId && item.key.toLowerCase() === expected.key.toLowerCase())
          ) || entry.record.repairCheckouts?.some((item) =>
            item.repository.toLowerCase() === expected.repository.toLowerCase() &&
            item.number === number &&
            !["consumed", "cancelled"].includes(item.status)
          )
        ) throw new DirectorRefusal("conflict", "Another worker owns the pull request");
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal("conflict", "The coordinator changed");
        }
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, expected.key);
        const current = activeAssignment(record, expected.key);
        if (
          !current || JSON.stringify(current) !== JSON.stringify(expected) ||
          current.status !== "dispatched" ||
          current.handoffs.at(-1)?.id !== handoffId ||
          hasBlockingQuestion(record, expected.key, assignmentAllowances(current))
        ) {
          throw new DirectorRefusal("conflict", "The worker or pending questions changed");
        }
        let next = setAssignmentProgress(record, expected.key, handoffId, {
          pullRequest: { number },
        });
        const linked = activeAssignment(next, expected.key)!.pullRequest!;
        linked.verifiedHead = head;
        if (base) {
          linked.baseBranch = base.baseBranch;
          linked.reportedBase = base.reportedBase;
          linked.baseTip = base.baseTip;
        }
        const turn = current.continuation
          ? current.continuation.outcome?.status === "observed" &&
              current.continuation.outcome.attempted
            ? current.continuation.outcome.turnStatus
            : undefined
          : current.handoffs.at(-1)?.outcome?.turnStatus;
        if (turn === "finished") {
          next = endAssignment(
            next,
            expected.key,
            handoffId,
            "completed",
            "Verified worker pull request is ready for review",
          );
        }
        return await save(next, options);
      }, options);
    }, options);
  });
}

/** Complete, fail or release an assignment, freeing it for a new owner. */
export function finishAssignment(
  runId: string,
  key: string,
  handoffId: string,
  status: "completed" | "failed" | "released",
  reason: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => endAssignment(record, key, handoffId, status, reason),
    true,
    options,
  );
}

/** End a verified PR turn only while its owner and pending questions still match the inspection. */
export function finishVerifiedPrAssignment(
  runId: string,
  assignment: RunRecord["assignments"][number],
  handoffId: string,
  status: "completed" | "failed",
  reason: string,
  options: DirectorOptions = {},
  receipt?: {
    repository: string;
    number: number;
    head: string;
    baseBranch: string;
    baseTip: string;
    reviewer: string;
    approved?: boolean;
  },
  verifiedHead?: string,
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      const current = activeAssignment(record, assignment.key);
      if (
        !current || JSON.stringify(current) !== JSON.stringify(assignment) ||
        hasBlockingQuestion(record, assignment.key, assignmentAllowances(current))
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The PR worker or pending questions changed during verification",
        );
      }
      const next = endAssignment(record, assignment.key, handoffId, status, reason);
      if (verifiedHead !== undefined) {
        if (assignment.skill !== "fix-pr" || !/^[0-9a-f]{40}$/i.test(verifiedHead)) {
          throw new DirectorRefusal("conflict", "The repaired head is invalid");
        }
        const finished = next.assignments.findLast((item) =>
          item.key === assignment.key && item.handoffs.at(-1)?.id === handoffId
        );
        if (!finished?.pullRequest) {
          throw new DirectorRefusal("conflict", "The repair target is unavailable");
        }
        finished.pullRequest.verifiedHead = verifiedHead;
      }
      if (receipt) {
        const action = assignment.prAction;
        if (
          status !== "completed" || assignment.skill !== "pr-review" || !action ||
          receipt.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
          receipt.number !== assignment.number || receipt.head !== action.head ||
          receipt.baseBranch !== action.baseBranch ||
          receipt.baseTip !== action.baseTip || !receipt.reviewer.trim()
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The review receipt does not match the reviewed action",
          );
        }
        next.reviewReceipts = [
          ...(next.reviewReceipts ?? []).filter((item) =>
            item.repository.toLowerCase() !== receipt.repository.toLowerCase() ||
            item.number !== receipt.number
          ),
          receipt,
        ];
        if (next.scope.kind === "prs") {
          const tracked = next.pullRequests?.filter((item) =>
            item.pullRequest.number === receipt.number && item.pullRequest.state === "open" &&
            item.pullRequest.head === receipt.head &&
            item.pullRequest.baseBranch === receipt.baseBranch &&
            item.baseTip === receipt.baseTip
          ) ?? [];
          if (tracked.length !== 1) {
            throw new DirectorRefusal("conflict", "The tracked pull request changed during review");
          }
          next.pullRequests = next.pullRequests?.map((item) => {
            if (
              item.pullRequest.number !== receipt.number || item.pullRequest.state !== "open" ||
              item.pullRequest.head !== receipt.head ||
              item.pullRequest.baseBranch !== receipt.baseBranch ||
              item.baseTip !== receipt.baseTip
            ) {
              return item;
            }
            if (receipt.approved === false) {
              const { approval: _approval, ...withoutApproval } = item;
              return withoutApproval;
            }
            return {
              ...item,
              approval: {
                head: receipt.head,
                baseBranch: receipt.baseBranch,
                baseTip: receipt.baseTip,
                reviewer: receipt.reviewer,
              },
            };
          });
        }
      }
      return next;
    },
    true,
    options,
  );
}

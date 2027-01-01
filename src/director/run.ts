/**
 * src/director/run.ts — one coordinator per run and one owner per assignment, across processes
 * ("Both surfaces" and "Recovery after interruptions" in
 * `skills/director/design.md`).
 *
 * Every operation first verifies the running Codex session as a permitted coordinator, then
 * changes the record only under the run's lock. Only the session recorded as the run's
 * coordinator may change it; `$director resume` is the one way another session takes a run over,
 * and the earlier session's later changes are refused. An assignment becomes active only under the
 * ownership lock shared by every run, after every other run's record has been read: if another
 * run holds it, or a record cannot be read, the claim is refused.
 */
import { resolve } from "@std/path";
import { UncertainAuthorship } from "../../hooks/lib/agent_messages.ts";
import {
  patchStates,
  validPatchPathSyntax,
  validPendingPatchPathSyntax,
} from "./inventory_record.ts";
import { fromFileUrl } from "@std/path";
import { ConfirmedSource, keepSourceBranches, listedSourceFor } from "./confirmed_source.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { reassignedRepairHead } from "./reassigned_repair_target.ts";
import { readLaunchReservations, verifyCodexOverride } from "./codex_reservation_override.ts";
import {
  type CodexWorkerIdentity,
  type CoordinatorCheckOptions,
  type CoordinatorIdentity,
  DirectorRefusal,
  sameCoordinatorIdentity,
  sameWorkerTurn,
  verifyCodexWorker,
  verifyCoordinator,
} from "./identity.ts";
import {
  restrictionAllows,
  sameRestriction,
  sameSelection,
  workerRestriction,
} from "./urgent_selection.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";
import { inspectToolCapacity } from "./tool_capacity.ts";
import {
  ACTIVE_STATUSES,
  activeAssignment,
  addApprovalRef,
  addHandoffIntent,
  addOperationalBlocker,
  addPendingQuestion,
  addRoutingIntent,
  addTransferIntent,
  addUsageLimit,
  advanceReassignmentBase,
  advanceTransfer,
  type AllowanceReservation,
  answerQuestion,
  type ApprovalRef,
  type Assignment,
  assignmentAllowances,
  assignmentKey,
  type AssignmentProgress,
  beginContinuation,
  bindClaim,
  blocksRunningWork,
  clarifying,
  consumeApproval,
  type ContinuationEvidenceSource,
  continuationHold,
  type ContinuationLaunchEvidence,
  type ContinuationRecoveryDecision,
  type ContinuationRecoveryKind,
  type CoordinatorRecord,
  currentOperationalBlockerStep,
  endAssignment,
  findFinalContinuationRecovery,
  type HandoffEvidence,
  type HandoffRequest,
  hasBlockingQuestion,
  hasPendingWriteForPr,
  isRunTrackedIssue,
  latestAttemptedContinuation,
  launchRoutingIntent,
  type NativeContinuationRead,
  type NativeDelivery,
  newRunRecord,
  NOTICE_SCHEMA,
  observeContinuation,
  OPERATIONAL_BLOCKER_STEPS,
  type OperationalBlocker,
  type OperationalBlockerObservation,
  type OperationalBlockerPullRequest,
  type OperationalBlockerStep,
  type PendingQuestion,
  questionHold,
  questionPullRequest,
  recordContinuationRecovery,
  recordHandoffOutcome,
  recordLaunchRefusal,
  recordNativeRead,
  recordPrFailedLaunchRecovery,
  RecordRuleError,
  repliedElsewhere,
  reservationReleased,
  resolveUsageLimit,
  reviewObstacle,
  routedReviewer,
  type RoutingIntent,
  type RunRecord,
  type RunScope,
  sameCoordinator,
  sameRepairPushBinding,
  setAssignmentProgress,
  spellClaim,
  type StaleIntent,
  supportedRepository,
  takeOver,
  type TerminalOrigin,
  type TransferIntent,
  transitionStale,
  unclearUntil,
  type UsageLimit,
  type VerifiedRepairTarget,
  verifiedWorktreeTurn,
  verifyRoutingIntent,
} from "./record.ts";
import type { PullRequestReading } from "./review_queue.ts";
import {
  type AgyProcessInfo,
  buildAllowanceReservation,
  codexWindowLabel,
  continuationNeeds,
  countTerminalLiveJobs,
  DIRECTOR_TERMINAL_LIMIT,
  type DirectorAllowance,
  evaluateAllowanceFit,
  type ExternalLocalJob,
  latestReservation,
  readCoordinatorNativeListing,
  readExternalLocalJobs,
  resolveTerminalOriginDetail,
  sameTerminalOrigin,
  savedTerminalFailure,
  type SharedCodexTerminalCheck,
  siblingNativeJobs,
  type TerminalProofPurpose,
  type TmuxPaneInfo,
  verifyPendingClaimNotRunning,
  verifyPendingReservation,
} from "./terminal_capacity.ts";
import type { NativeListing } from "./native_capacity.ts";
import {
  CLAUDE_WINDOWS_REQUIRED,
  type ClaudeCapacityCache,
  readClaudeCapacity,
} from "./claude_capacity.ts";
import { codexSnapshotEnd, readCodexSnapshot } from "./codex_capacity.ts";
import { type Capacity, readAgyBalances } from "./quota.ts";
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
import { issueKey, type IssueRef } from "./discovery.ts";
import { githubDiscovery } from "./discovery_github.ts";
import { isBranchName } from "./branch_target.ts";
import {
  type IssuePrLink,
  matchesLink,
  savedLink,
  savedLinksFor,
  stillSelected,
  verifyIssueLink,
} from "./issue_pr_links.ts";
import {
  matchingPullRequests,
  openPrHistory,
  type PrHistoryReader,
  referencesIssue,
} from "./pr_history.ts";
import type { PrWorktreeSource } from "./pr_worktree_progress.ts";
import { spelled } from "./pr_reading.ts";
import { githubPullRequests } from "./pull_requests.ts";
import { type PullRequestSource, refreshPullRequests } from "./pull_request_refresh.ts";
import { latestHumanSkillCall, readConversation, readHumanMessages } from "./human_messages.ts";
import { judgeReply, type ReplyEvidence, replyEvidence } from "./question_reading.ts";
import { replyToQuestion } from "./question_reply.ts";
import { repeatsQuestion, sameDecision, sameWording } from "./question_wording.ts";
import { parseDirectorRepairArgs, repairTargetFromArgs } from "./repair_args.ts";
import {
  authorizesForcePush,
  forceTargetForRepair,
  type HumanImperative,
  isForceImperativeConsumed,
  latestForceImperative,
} from "./repair_imperative.ts";
import {
  assertReplyMatchesRepair,
  extractLegacyRepairQuestion,
  formatRepairForcePushQuestion,
  matchesLegacyRepairQuestion,
  matchesRepairPushSnapshot,
  repairPushBindingFromSnapshot,
} from "./repair_question.ts";
import { repairSnapshot, type SnapshotDeps } from "./repair_snapshot.ts";
import { needsReleaseCheck, reconcileAllowances } from "./automatic_release.ts";
import { classifyWorkerNotices, workerChecks } from "./worker_notices.ts";
import {
  type DirectorInvocation,
  epicRepositoryProblem,
  invocationDigest,
  invocationMatchesScope,
  namesResume,
  readDirectorInvocation,
  sameInvocation,
  urgentScopeProblem,
} from "./invocation.ts";
import { asksToResume, epicRequestProblem } from "./work_request.ts";
import { canWithdraw, withdrawalEvidence } from "./terminal_recovery.ts";

export interface DirectorOptions extends CoordinatorCheckOptions, StoreOptions {
  terminalRecovery?: import("./terminal_recovery.ts").TerminalSources;
  /** Require the target to have been recorded as outstanding in this run at claim time. */
  requireCandidate?: boolean;
  /** A resume must reconcile its evidence before starting any new or continued work. */
  markRecovery?: boolean;
  /**
   * The owner that a command read its evidence under. Every save of the run that gets these options
   * then refuses once the run has changed hands. Leave it out when a worker's outcome is saved: that
   * stays true whoever owns the run.
   */
  readUnder?: ReadUnder;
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
  /** In-memory per-planning-pass caches for provider readings; never persisted. */
  claudeCapacityCache?: ClaudeCapacityCache;
  codexCapacityCache?: import("./codex_capacity.ts").CodexCapacityCache;
  /** Test or adapter seam to supply a verified terminal origin directly. */
  readTerminalOrigin?: () => Promise<TerminalOrigin | undefined>;
  /** Test or adapter seam for `tmux display-message` pane verification. */
  readTmuxPane?: (tmux: string, pane: string) => Promise<TmuxPaneInfo | undefined>;
  /** Test or adapter seam for caller ancestor PID verification. */
  readCallerPids?: () => Promise<number[] | undefined>;
  /** Test or adapter seam for shared Codex app-server tmux terminal verification. */
  verifySharedCodexTerminal?: (
    pane: TmuxPaneInfo,
    expectedPairingKey?: string,
    threadId?: string,
    purpose?: TerminalProofPurpose,
  ) => Promise<SharedCodexTerminalCheck>;
  /** Bounded timeout (ms) for local terminal / shared-server verification probes. */
  terminalProbeTimeoutMs?: number;
  /** Report a safe terminal-verification failure at a delivery boundary. */
  reportTerminalFailure?: (reason: string) => void;
  /** The provider's current worker identity and liveness, independent of checkout progress. */
  inspectAllowanceWorker?: import("./recovery.ts").RecoverySources["inspect"];
  /** Test or adapter seam for live local external jobs/helpers outside Director records. */
  readExternalJobs?: (origin?: TerminalOrigin) => Promise<ExternalLocalJob[]>;
  /** Test or adapter seam for the coordinator's unfiltered native worker listing. */
  readNativeListing?: (sessionId: string, options: DirectorOptions) => Promise<NativeListing>;
  /** Require a fresh `collaboration.list_agents` call even when caller ancestry is mocked. */
  requireFreshNativeListing?: boolean;
  /** Test or adapter seam for per-process Antigravity checkout/conversation inspection. */
  readAgyProcesses?: () => Promise<AgyProcessInfo[]>;
  /** Optional measured allowance remaining fractions for atomic reservation checks under ownership lock. */
  readAllowanceBalances?: () => Promise<Partial<Record<DirectorAllowance, number[]>>>;
  /** Minimum remaining fraction required per allowance for the launch being reserved. */
  allowanceMinimums?: Partial<Record<DirectorAllowance, number>>;
  /** Injection for disposable host fixtures whose coordinator entry is not yet installed. */
  readConversation?: typeof readConversation;
  /** Read one pull request from GitHub before a question about it is saved. */
  readPullRequest?: import("./pull_request_refresh.ts").PullRequestSource["read"];
  /** Optional repair snapshot override for isolated tests; production uses repairSnapshot. */
  repairSnapshot?: typeof repairSnapshot;
  /** Optional snapshot deps forwarded in isolated tests (runGit, readPr, readChecks, etc.). */
  repairSnapshotDeps?: Omit<SnapshotDeps, "allowOpenQuestionId">;
  /** Optional checks report path when verifying a prepared-repair question answer. */
  repairChecksFile?: string;
}

/** No worker started when the launcher could not verify consent or fit the reservation. */
export class LaunchEvidenceRefusal extends DirectorRefusal {}

async function invocation(
  identity: CoordinatorIdentity,
  options: DirectorOptions,
): Promise<DirectorInvocation> {
  try {
    return await (options.readInvocation ?? readDirectorInvocation)(identity, options);
  } catch (error) {
    const Failure = error instanceof UncertainAuthorship ? LaunchEvidenceRefusal : DirectorRefusal;
    throw new Failure(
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
  if (!sameCoordinatorIdentity(expected, actual)) {
    throw new DirectorRefusal(
      "conflict",
      "The coordinator identity changed while waiting for a lock",
    );
  }
}

/** Require the coordinator and the human request that this step began with. No lock holds either. */
async function requireSameOwner(
  identity: CoordinatorIdentity,
  call: DirectorInvocation,
  options: DirectorOptions,
): Promise<void> {
  await recheckIdentity(identity, options);
  if (!sameInvocation(call, await invocation(identity, options))) {
    throw new DirectorRefusal(
      "conflict",
      "The Director invocation changed while waiting for the lock or the last checks",
      "request-changed",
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
  if (scope.kind === "prs") {
    return `Pull requests in ${scope.repository}${scope.order ? " (oldest first)" : ""}`;
  }
  return `Urgent issues in ${scope.repository}${
    scope.selection ? ` selected by ${scope.selection.query}` : ""
  }`;
}

function sameScope(a: RunScope, b: RunScope): boolean {
  if (a.kind !== b.kind || a.repository.toLowerCase() !== b.repository.toLowerCase()) return false;
  if (a.kind === "urgent" && b.kind === "urgent") return sameSelection(a.selection, b.selection);
  return a.kind !== "epic" || (b.kind === "epic" && a.epic === b.epic);
}

/** Refuse a `scope` that the human's own request does not ask for, saying why when it is known. */
function requireScope(call: DirectorInvocation, scope: RunScope): void {
  if (asksToResume(call.arguments)) {
    throw new DirectorRefusal(
      "conflict",
      "A request to resume a run does not ask to start this work. Nothing was started.",
    );
  }
  const problem = scope.kind === "epic"
    ? epicRepositoryProblem(call.arguments, scope.repository) ??
      epicRequestProblem(call.arguments, scope)
    : scope.kind === "urgent"
    ? urgentScopeProblem(call.arguments)
    : undefined;
  if (problem) throw new DirectorRefusal("conflict", `${problem}. Nothing was started.`);
  if (!invocationMatchesScope(call.arguments, scope)) {
    throw new DirectorRefusal(
      "conflict",
      "The requested Director scope contradicts this run. Nothing was started.",
    );
  }
}

/**
 * The one unfinished run that a repeated work request for `scope` continues, or nothing when there
 * is none. Anything that leaves the match in doubt is refused, so no second run can start.
 */
function matchingRunId(
  runs: Awaited<ReturnType<typeof listRuns>>,
  scope: RunScope,
): string | undefined {
  const matches: RunRecord[] = [];
  for (const run of runs) {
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
    ) matches.push(run.record);
  }
  if (matches.length > 1) {
    throw new DirectorRefusal(
      "conflict",
      `Which work do you mean? ${matches.length} unfinished runs cover ${describeScope(scope)}: ${
        matches.map((run) => `"${run.scope.goal}"`).join(", ")
      }`,
    );
  }
  const saved = matches[0]?.scope;
  if (
    saved?.kind === "prs" && scope.kind === "prs" && saved.order !== scope.order &&
    !(saved.order === undefined && scope.order === "oldest-first")
  ) {
    throw new DirectorRefusal(
      "conflict",
      `${describeScope(saved)} is already under way in a different order. Which order do you want?`,
    );
  }
  if (
    saved?.kind === "urgent" && scope.kind === "urgent" &&
    !sameRestriction(saved.workerRestriction, scope.workerRestriction)
  ) {
    throw new DirectorRefusal(
      "conflict",
      `${
        describeScope(saved)
      } is already under way with different workers. Which workers do you want?`,
    );
  }
  return matches[0]?.runId;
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
  if (!sameCoordinator(coordinator, identity)) {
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
  requireSameHands(read.record, options.readUnder);
  return read.record;
}

async function save(
  record: RunRecord,
  options: DirectorOptions,
  preserveMonitor = false,
): Promise<RunRecord> {
  const savedAt = nowIso(options);
  const next: RunRecord = {
    ...record,
    updatedAt: savedAt,
    pendingQuestions: record.pendingQuestions.map((question) => ({ savedAt, ...question })),
  };
  if (!preserveMonitor) delete next.monitorWait;
  await saveRecord(next, options);
  return next;
}

function savedPlanBudget(record: RunRecord): number {
  const raw = (record.planJudgments as { places?: unknown } | undefined)?.places;
  if (
    typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 &&
    raw <= DIRECTOR_TERMINAL_LIMIT
  ) {
    return raw;
  }
  return DIRECTOR_TERMINAL_LIMIT;
}

export function savedPlanMinimums(
  record: RunRecord,
): Partial<Record<DirectorAllowance, number>> | undefined {
  const raw = (record.planJudgments as { minimums?: unknown } | undefined)?.minimums;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return raw as Partial<Record<DirectorAllowance, number>>;
}

/** One reading of the provider balances, and the time until which all of it can be relied on. */
interface AllowanceReading {
  balances: Partial<Record<DirectorAllowance, number[]>>;
  windowLabels: Partial<Record<DirectorAllowance, string[]>>;
  validUntil: number;
  /** One of its windows may reset at any time, so the balances have to be read again before use. */
  resetUnknown?: boolean;
}

/**
 * A capacity decision. Its provider reading may be used again until it expires. Everything else that
 * it relied on, such as other work and operator reports, is judged again each time.
 */
export interface CapacityApproval {
  reading?: AllowanceReading;
  validUntil: number;
}

const APPROVAL_MS = 5 * 60_000;

function requireUnexpired({ validUntil }: CapacityApproval, options: DirectorOptions): void {
  if (!(Date.parse(nowIso(options)) < validUntil)) {
    throw new DirectorRefusal(
      "unreadable",
      "The capacity evidence expired; check it again",
      "evidence-expired",
    );
  }
}

/** Read the balances of `allowances`. A window that resets, or an old source, ends it sooner. */
async function readAllowances(
  allowances: readonly DirectorAllowance[],
  options: DirectorOptions,
): Promise<AllowanceReading> {
  const latest = Date.parse(nowIso(options)) + APPROVAL_MS;
  if (options.readAllowanceBalances) {
    const balances = await options.readAllowanceBalances();
    return { balances, windowLabels: {}, validUntil: latest };
  }
  const [claude, codex, agy] = await Promise.all([
    allowances.includes("claude-code") ? readClaudeCapacity({ env: options.env }) : undefined,
    allowances.includes("codex")
      ? readCodexSnapshot({ ...options, codexCapacityCache: undefined })
      : undefined,
    allowances.some((name) => name === "agy-gemini" || name === "agy-claude-gpt")
      ? readAgyBalances(options.now?.(), options.env)
      : undefined,
  ]);
  const windows = (v: { status: string; weekly?: number; fiveHour?: number }) =>
    v.status === "exhausted"
      ? [0]
      : v.status !== "available" || v.weekly === undefined || v.fiveHour === undefined
      ? []
      : [v.weekly, v.fiveHour];
  const ends = [
    claude?.resetAt,
    codex && codexSnapshotEnd(codex),
    ...allowances.map((name) =>
      name === "agy-gemini"
        ? agy?.gemini.resetAt
        : name === "agy-claude-gpt"
        ? agy?.claude.resetAt
        : undefined
    ),
  ].flatMap((end) => end === undefined ? [] : [typeof end === "number" ? end : Date.parse(end)]);
  return {
    balances: {
      ...(claude ? { "claude-code": claude.remaining } : {}),
      ...(codex
        ? {
          codex: codex.status === "exhausted"
            ? [0]
            : codex.status === "available"
            ? codex.remaining
            : [],
        }
        : {}),
      ...(agy ? { "agy-gemini": windows(agy.gemini), "agy-claude-gpt": windows(agy.claude) } : {}),
    },
    windowLabels: {
      ...(codex && codex.status !== "exhausted" && codex.windows.length === codex.remaining.length
        ? { codex: codex.windows.map((window) => codexWindowLabel(window.durationMinutes)) }
        : {}),
      ...(agy ? { "agy-gemini": ["weekly", "5h"], "agy-claude-gpt": ["weekly", "5h"] } : {}),
    },
    validUntil: Math.min(latest, ...ends),
    resetUnknown: !!claude && (claude.resetUnknown || !claude.resetAt),
  };
}

async function reserveTerminalAndAllowance(input: {
  identity: CoordinatorIdentity;
  record: RunRecord;
  runs: RunRecord[];
  assignment: Pick<
    RunRecord["assignments"][number],
    "skill" | "worker" | "allowance" | "prAction" | "issueReviewer"
  >;
  directReview?: boolean;
  usePlanBudget?: boolean;
  reviewerOverride?: string;
  reviewerTool?: import("./record.ts").WorkerRef["tool"];
  requestMinimums?: Partial<Record<DirectorAllowance, number>>;
  /** Whether each allowance needs a current provider reading or operator report before launch. */
  currentCapacity?: "all";

  verifyFallbackBalances?: boolean;
  /** Only a verified retry may replace the exact reservation it retired. */
  allowRetired?: boolean;
  /** The assignment being continued, which may already hold a share, such as a pending review. */
  continuing?: Assignment;
  exclude?: {
    runId: string;
    key: string;
    handoffId?: string;
    continuationId?: string;
    onlyIntended?: boolean;
  };
  /** Balances read a moment ago, to judge again against the work that is reserved now. */
  reading?: AllowanceReading;
  options: DirectorOptions;
}): Promise<{
  terminalOrigin?: TerminalOrigin;
  allowanceReservation?: AllowanceReservation;
  approval: CapacityApproval;
  /**
   * Read the local work again, without this attempt, and judge the places and the same balances by
   * it. Other work starts without these locks.
   */
  requirePlace: () => Promise<void>;
}> {
  const approval: CapacityApproval = {
    validUntil: input.reading?.validUntil ?? Date.parse(nowIso(input.options)) + APPROVAL_MS,
  };
  if (input.exclude?.onlyIntended) {
    const claimed = activeAssignment(input.record, input.exclude.key)?.handoffs.at(-1);
    const saved = claimed?.allowanceReservation;
    const retiredRetry = input.allowRetired && saved?.releasedAt !== undefined &&
      !saved.releases?.length && claimed?.launchRetiredAt === saved.releasedAt;
    if (claimed && reservationReleased(saved) && !retiredRetry) {
      throw new DirectorRefusal("conflict", "The saved allowance reservation was already released");
    }
    if (
      claimed && (
        claimed.coordinatorGeneration === undefined ||
        claimed.coordinatorGeneration !== input.record.coordinator.generation
      )
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The pending reservation belongs to an earlier or unverified coordinator generation",
      );
    }
  }
  const { worker, issueReviewer, prAction } = input.assignment;
  const reviewer = input.reviewerOverride ?? issueReviewer ?? prAction?.reviewer;
  if (
    !supportedNewLaunch(worker.tool, worker.model) ||
    (worker.tool === "agy" && worker.effort !== "high") ||
    (reviewer !== undefined && !availableReviewer(reviewer))
  ) throw new DirectorRefusal("conflict", "The worker or reviewer is unavailable for launch");
  /** The terminal that the first look proved, which every later look has to find again. */
  let currentTerminal: TerminalOrigin | undefined;
  const readPlace = async () => {
    // Terminal ownership and sibling activity are proven afresh at every look, the last one included.
    const terminalResolution = await resolveTerminalOriginDetail(input.options, "capacity");
    const origin = terminalResolution.origin;
    if (currentTerminal && sameTerminalOrigin(currentTerminal, origin) !== true) {
      const reason = terminalResolution.failureReason ?? "the terminal changed";
      throw new DirectorRefusal(
        "conflict",
        `The terminal could not be verified again (${reason}); reconcile it before delivery`,
        "launch-stale",
      );
    }
    currentTerminal = origin;
    if (input.exclude?.onlyIntended) {
      const pending = activeAssignment(input.record, input.exclude.key);
      if (
        pending &&
        sameTerminalOrigin(pending.handoffs.at(-1)?.terminalOrigin, origin) !== true
      ) {
        const reason = !pending.handoffs.at(-1)?.terminalOrigin
          ? "the saved terminal is missing"
          : terminalResolution.failureReason ?? "the terminal changed";
        throw new DirectorRefusal(
          "conflict",
          `The pending reservation has no matching verified terminal (${reason}); reconcile it before delivery`,
          "launch-stale",
        );
      }
    }
    let externalJobs: ExternalLocalJob[];
    try {
      externalJobs = [
        ...await readExternalLocalJobs(origin, input.options),
        ...await siblingNativeJobs(terminalResolution, input.runs),
      ];
    } catch {
      throw new DirectorRefusal("unreadable", "External local worker activity cannot be verified");
    }
    if (input.directReview) {
      return { externalJobs, nativeListing: { "/root": "running" } as NativeListing };
    }
    let nativeListing: NativeListing;
    try {
      nativeListing = await readCoordinatorNativeListing(input.identity.sessionId, input.options);
    } catch (error) {
      throw new DirectorRefusal(
        "unreadable",
        `Native worker activity cannot be verified: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (input.exclude?.onlyIntended) {
      await verifyPendingClaimNotRunning({
        runs: input.runs,
        exclude: input.exclude,
        coordinatorSessionId: input.identity.sessionId,
        nativeListing,
        externalJobs,
      });
    }
    const budget = input.usePlanBudget ? savedPlanBudget(input.record) : DIRECTOR_TERMINAL_LIMIT;
    const report = await countTerminalLiveJobs({
      options: input.options,
      currentTerminal: origin,
      terminalOriginFailure: terminalResolution.failureReason,
      capacityBlocked: terminalResolution.capacityBlocked,
      coordinatorSessionId: input.identity.sessionId,
      runs: input.runs,
      nativeListing,
      externalJobs,
      budget,
      exclude: input.exclude,
    });
    if (report.remaining < 1) {
      throw new DirectorRefusal(
        "conflict",
        report.waitReason
          ? `No workstream place is available: ${report.waitReason}`
          : "No workstream place is available in this terminal",
        "terminal-busy",
      );
    }
    return { externalJobs, nativeListing };
  };
  const place = await readPlace();
  // Checking a saved worker again keeps each estimate it holds until a new one replaces it.
  const held = input.record.assignments.find((item) => item === input.assignment);
  const given = input.requestMinimums ?? input.options.allowanceMinimums;
  const minimums = {
    ...savedPlanMinimums(input.record),
    ...(held ? latestReservation(held)?.minimums : undefined),
    ...given,
  };
  const allowanceReservation = buildAllowanceReservation(
    input.assignment,
    nowIso(input.options),
    minimums,
    input.reviewerOverride,
    input.reviewerTool,
  );
  let judgeAllowances:
    | ((place: Awaited<ReturnType<typeof readPlace>>) => Promise<void>)
    | undefined;
  if (allowanceReservation) {
    let reading = input.reading;
    try {
      reading ??= await readAllowances(allowanceReservation.allowances, input.options);
    } catch {
      throw new DirectorRefusal(
        "unreadable",
        "Shared allowance balances cannot be verified",
        "allowance",
      );
    }
    const { balances, windowLabels } = reading;
    approval.reading = reading;
    approval.validUntil = Math.min(approval.validUntil, reading.validUntil);
    judgeAllowances = async ({ nativeListing, externalJobs }) => {
      const reservationReading = {
        coordinatorSessionId: input.identity.sessionId,
        runs: input.runs,
        nativeListing,
        externalJobs,
        exclude: input.exclude,
      };
      const active = await readLaunchReservations(input.record, input.options, reservationReading);
      const needed = input.continuing
        ? await continuationNeeds(
          reservationReading,
          input.record,
          input.continuing,
          allowanceReservation,
        )
        : undefined;
      /**
       * Judge provider windows and operator reports together, by the rules that every tool uses. A
       * reported outage always stops the work. Missing evidence does so only where it is required.
       */
      const requireCurrent = async (allowance: DirectorAllowance, provider: Capacity) => {
        const { status, operator } = await inspectToolCapacity(
          input.record.runId,
          allowance,
          input.options,
          { provider: () => Promise.resolve({ status: provider }) },
        );
        if (provider !== "available" && operator.validUntil) {
          approval.validUntil = Math.min(approval.validUntil, Date.parse(operator.validUntil));
        }
        if (status === "exhausted") {
          throw new DirectorRefusal(
            "conflict",
            `The ${allowance} allowance is reported unavailable`,
            "allowance-reported-out",
          );
        }
        // A report that can no longer be verified may still be true, whatever the balance says.
        if (operator.invalid) {
          throw new DirectorRefusal(
            "unreadable",
            `The saved report about the ${allowance} allowance cannot be verified`,
            "outage-report-unverified",
          );
        }
        if (status !== "available" && input.currentCapacity) {
          throw new DirectorRefusal(
            "unreadable",
            `Missing current ${allowance} capacity evidence for this launch`,
            "allowance",
          );
        }
      };
      const unsized: DirectorAllowance[] = [];
      for (const allowance of allowanceReservation.allowances) {
        const remaining = balances[allowance];
        const requiredNeed = needed
          ? needed.get(allowance)
          : allowanceReservation.minimums?.[allowance];
        if (requiredNeed === "unknown") {
          const proposed = allowanceReservation.minimums?.[allowance];
          if (
            proposed !== undefined && remaining?.length &&
            remaining.some((amount) => amount - active.minimums[allowance] + 1e-9 < proposed)
          ) {
            throw new DirectorRefusal(
              "conflict",
              `Insufficient ${allowance} capacity for this launch`,
              "allowance",
            );
          }
          throw new DirectorRefusal(
            "unreadable",
            `Cannot size this assignment's own outstanding ${allowance} reservation`,
          );
        }
        const required = requiredNeed;
        if (allowance === "claude-code" && required && !remaining?.length) {
          throw new DirectorRefusal(
            "unreadable",
            CLAUDE_WINDOWS_REQUIRED,
            "allowance",
          );
        }
        if (allowance === "agy-claude-gpt" && remaining?.length !== 2) {
          throw new DirectorRefusal(
            "unreadable",
            "Both agy Claude allowance windows are required",
            "allowance",
          );
        }
        if (!remaining || remaining.length === 0) {
          if (active.counts[allowance] > 0) {
            throw new DirectorRefusal(
              "unreadable",
              active.unsized[allowance] > 0
                ? `Missing estimate for competing ${allowance} reservations; cannot verify remaining balance`
                : `Cannot size overlapping ${allowance} reservations against a current balance`,
              "allowance",
            );
          }
          await requireCurrent(allowance, "unknown");
          continue;
        }
        const fit = evaluateAllowanceFit({
          allowance,
          remaining,
          windowLabels: windowLabels[allowance],
          activeReserved: active.minimums[allowance],
          activeCount: active.counts[allowance],
          unsized: active.unsized[allowance],
          required: required ?? (active.counts[allowance] > 0 ? undefined : 0),
        });
        if (!fit.fits) {
          if (fit.reason === "missing-evidence" && required === undefined) {
            // Without an estimate, only a balance that is already committed settles the question.
            if (remaining.every((amount) => amount - active.minimums[allowance] > 1e-9)) {
              unsized.push(allowance);
              continue;
            }
            throw new DirectorRefusal(
              "conflict",
              `Active reservations already commit the remaining ${allowance} allowance`,
              "allowance",
            );
          }
          if (fit.reason === "unsized-reservation" || fit.reason === "missing-evidence") {
            throw new DirectorRefusal(
              "unreadable",
              fit.detail ??
                `Cannot size overlapping ${allowance} reservations against a current balance`,
              "allowance",
            );
          }
          const Failure = allowance === "codex" && input.record.codexReservationOverride
            ? LaunchEvidenceRefusal
            : DirectorRefusal;
          throw new Failure(
            "conflict",
            fit.detail ??
              `Remaining ${allowance} allowance cannot fit this launch alongside active reservations`,
            "allowance",
          );
        }
        await requireCurrent(allowance, "available");
      }
      if (unsized.length) throw new UnsizedLaunch(unsized);
    };
    await judgeAllowances(place);
    requireUnexpired(approval, input.options);
  }
  // Provider reads can take time. A stop or new invocation during that wait must
  // also hold when this worker needs no measured allowance or the balance is ample.
  const owner = input.record.coordinator;
  const final = await invocation(input.identity, input.options);
  if (
    owner.invocation &&
    !sameInvocation(final, {
      ...owner.invocation,
      sessionId: owner.sessionId,
    })
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The Director invocation changed during the capacity check",
    );
  }
  return {
    ...(currentTerminal ? { terminalOrigin: currentTerminal } : {}),
    ...(allowanceReservation ? { allowanceReservation } : {}),
    approval,
    requirePlace: async () => {
      const latest = await readPlace();
      await judgeAllowances?.(latest);
    },
  };
}

/** Create the run that `call` asks for. The caller holds the ownership lock and has checked it. */
async function createRun(
  scope: RunScope,
  identity: CoordinatorIdentity,
  call: DirectorInvocation,
  runs: Awaited<ReturnType<typeof listRuns>>,
  options: DirectorOptions,
): Promise<RunRecord> {
  for (const run of runs) {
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
  const record = newRunRecord({
    runId: newRunId(now),
    scope,
    coordinator: {
      tool: identity.tool,
      sessionId: identity.sessionId,
      author: identity.author,
      invocation: { messageId: call.messageId, timestamp: call.timestamp, digest: call.digest },
    },
    now: now.toISOString(),
  });
  await publishRecord(record, options);
  return record;
}

/** Run `change` for Josh's current request under the ownership lock, with every saved run. */
function withRequest<T>(
  options: DirectorOptions,
  change: (
    identity: CoordinatorIdentity,
    call: DirectorInvocation,
    runs: Awaited<ReturnType<typeof listRuns>>,
  ) => Promise<T>,
): Promise<T> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      await requireSameOwner(identity, call, options);
      return await change(identity, call, await listRuns(options));
    }, options);
  });
}

/**
 * Start a run for `scope`, coordinated by this session. Refuses when an unfinished run already
 * covers the same scope, or when any run cannot be read to tell.
 */
export function startRun(scope: RunScope, options: DirectorOptions = {}): Promise<RunRecord> {
  return withRequest(options, async (identity, call, runs) => {
    requireScope(call, scope);
    return await createRun(scope, identity, call, runs, options);
  });
}

/**
 * Continue the one unfinished run that a work request for `scope` means, or start one when there
 * is none. Both happen under one lock, so two first requests cannot each find nothing.
 */
export function startOrResumeRun(
  scope: RunScope,
  options: DirectorOptions = {},
): Promise<{ kind: "started" | "resumed"; record: RunRecord }> {
  return withRequest(options, async (identity, call, runs) => {
    requireScope(call, scope);
    const target = matchingRunId(runs, scope);
    if (target === undefined) {
      return { kind: "started", record: await createRun(scope, identity, call, runs, options) };
    }
    return await takeControl(target, scope, identity, call, runs, options);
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
  return withRequest(options, async (identity, call, runs): Promise<ResumeResult> => {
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
          ...(scope.kind === "prs" && scope.order ? { order: scope.order } : {}),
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
    return await takeControl(target, undefined, identity, call, runs, options);
  });
}

/**
 * Make `call` the request that controls a run. An explicit resume names the run. A repeated work
 * request gives its `requested` scope instead. The caller holds the ownership lock.
 */
async function takeControl(
  resumeId: string,
  requested: RunScope | undefined,
  identity: CoordinatorIdentity,
  call: DirectorInvocation,
  runs: Awaited<ReturnType<typeof listRuns>>,
  options: DirectorOptions,
): Promise<Extract<ResumeResult, { kind: "resumed" }>> {
  const unique =
    runs.filter((run) => "record" in run && run.record.status !== "complete").length === 1 &&
    !runs.some((run) => "unreadable" in run);
  const paths = runPaths(resumeId, options);
  return await withFileLock(
    paths.lock,
    async (): Promise<Extract<ResumeResult, { kind: "resumed" }>> => {
      await requireSameOwner(identity, call, options);
      const read = await readRun(resumeId, options);
      if ("missing" in read) {
        throw new DirectorRefusal("unreadable", `Run ${resumeId} has no saved record`);
      }
      if ("unreadable" in read) throw new DirectorRefusal("unreadable", read.unreadable);
      const record = read.record;
      if (record.status === "complete") {
        throw new DirectorRefusal("conflict", `Run ${resumeId} is complete`);
      }
      // The saved order may have changed while waiting for the run lock.
      if (requested) matchingRunId([{ runId: resumeId, record }], requested);
      const same = sameCoordinator(record.coordinator, identity) &&
        record.coordinator.invocation?.messageId === call.messageId &&
        record.coordinator.invocation.timestamp === call.timestamp &&
        record.coordinator.invocation.digest === call.digest;
      if (same) {
        const moved = await classifyWorkerNotices(record, options.env);
        if (
          !moved && record.status === "active" && record.monitorWait === undefined &&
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
      // A request takes over only if it is new and was provably sent after the owner's.
      const owner = record.coordinator.invocation;
      if (requested && !owner) {
        throw new DirectorRefusal(
          "conflict",
          `Run ${resumeId} does not say which request controls it, so whether this one is newer is unknown; ask to resume it instead`,
        );
      }
      if (
        invocationUsed(record, call) ||
        (owner && !(Date.parse(call.timestamp) > Date.parse(owner.timestamp)))
      ) {
        throw new DirectorRefusal(
          "conflict",
          "This request is not newer than the one that controls the run; ask to resume it again",
        );
      }
      // The scope was matched before the run lock, so it is matched again under it.
      if (
        requested ? !sameScope(record.scope, requested) : !namesResume(call, resumeId, unique)
      ) {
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
          tool: identity.tool,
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
      // Only a verified, newer explicit request may add an order to a legacy run.
      if (
        next.scope.kind === "prs" && next.scope.order === undefined &&
        requested?.kind === "prs" && requested.order === "oldest-first"
      ) next.scope = { ...next.scope, order: requested.order };
      if (options.markRecovery) next.recoveryPending = crypto.randomUUID();
      await classifyWorkerNotices(next, options.env);
      return {
        kind: "resumed",
        record: await save(next, options),
        previousCoordinator: record.coordinator,
      };
    },
    options,
  );
}

function activeKeys(record: RunRecord): Set<string> {
  return new Set(
    record.assignments.filter((item) => ACTIVE_STATUSES.includes(item.status)).map((item) =>
      item.key
    ),
  );
}

/**
 * Change the run as its coordinator. `change` runs under the run lock. It cannot hand the run to another session
 * or make an assignment active: that is {@link resumeRun} and {@link claimAssignment}.
 */
function changeRun(
  runId: string,
  /** Returns the changed record, or undefined to leave the saved one untouched. */
  change: (record: RunRecord) => RunRecord | undefined | Promise<RunRecord | undefined>,
  protectedChange: boolean,
  options: DirectorOptions = {},
  verifiedCompletion = false,
  preserveMonitor = false,
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(runPaths(runId, options).lock, async () => {
      await requireSameOwner(identity, call, options);
      const record = await readOwned(runId, identity, options, call);
      const next = await change(structuredClone(record));
      if (next === undefined) return record;
      if (
        next.runId !== record.runId ||
        (next.schema !== record.schema && !(protectedChange && next.schema === NOTICE_SCHEMA)) ||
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
          "codexReservationOverride",
          "pendingQuestions",
          "approvals",
          "usageLimits",
          "routingIntents",
          "transferIntents",
          "staleIntents",
          "repairCheckouts",
          "recoveryReceiptHolds",
          "pullRequests",
          "pullRequestsReadAt",
          "pullRequestsRefreshedAt",
          "reviewReceipts",
          "reviewPosts",
          "reviewQueue",
          "monitorWait",
          "recoveryPending",
          "recoveryHolds",
          "prRecoveryDecisions",
          "continuationRecoveryDecisions",
          "operationalBlockers",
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

/** Recheck under both locks. Saving the record is the point of revocation. */
export async function recoverTerminalPermissions(runId: string, options: DirectorOptions = {}) {
  const saved = await readRun(runId, options);
  if (!("record" in saved) || !saved.record.assignments.some(canWithdraw)) return;
  const owner = options.readUnder ?? saved.record.coordinator;
  for (const before of saved.record.assignments.filter(canWithdraw)) {
    const inspect = async (record: RunRecord, a: Assignment) => {
      try {
        return await withdrawalEvidence(record, a, options);
      } catch {
        return;
      }
    };
    const first = await inspect(saved.record, before);
    if (!first) continue;
    await withFileLock(ownershipLockPath(options), () =>
      changeRun(
        runId,
        async (record) => {
          const a = activeAssignment(record, before.key);
          if (
            !a || !canWithdraw(a) || a.continuation!.id !== before.continuation!.id ||
            record.coordinator.generation !== saved.record.coordinator.generation
          ) return;
          const second = await inspect(record, a);
          if (!second || JSON.stringify(second) !== JSON.stringify(first)) return;
          const current = await readRun(runId, options);
          if (!("record" in current) || JSON.stringify(current.record) !== JSON.stringify(record)) {
            return;
          }
          a.continuation!.withdrawal = {
            ...second,
            generation: record.coordinator.generation,
            recordedAt: nowIso(options),
          };
          return record;
        },
        true,
        { ...options, readUnder: owner },
        false,
        true,
      ), options);
  }
}

/** Save the worker outcome and any proven releases in one owner-authenticated write. */
function changeWorkerRun(
  runId: string,
  change: Parameters<typeof changeRun>[1],
  options: DirectorOptions,
  preserveMonitor = false,
) {
  return refusing(() =>
    withFileLock(ownershipLockPath(options), () =>
      changeRun(
        runId,
        async (record) => {
          const changed = await change(record);
          const next = await reconcileAllowances(changed ?? record, options, nowIso(options));
          return next === record && !changed ? undefined : next;
        },
        true,
        options,
        false,
        preserveMonitor,
      ), options)
  );
}

/** Read-only fast path. The decision itself always uses a fresh record under both locks. */
export async function reconcileWorkerAllowances(runId: string, options: DirectorOptions = {}) {
  const saved = await readRun(runId, options);
  if ("record" in saved && needsReleaseCheck(saved.record)) {
    await changeWorkerRun(runId, () => undefined, options, true);
  }
}

/** Only an authenticated owner may publish a legacy conversion. A repeat is read-only. */
export async function reconcileWorkerNotices(runId: string, options: DirectorOptions = {}) {
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) ||
    (!needsReleaseCheck(saved.record) &&
      !saved.record.pendingQuestions.some((q) => !q.answer && q.assignment))
  ) return;
  await changeWorkerRun(
    runId,
    async (record) => await classifyWorkerNotices(record, options.env) ? record : undefined,
    options,
  );
}

/** Status is a private preview. It never updates the run, dispatches or sends a notification. */
export async function workerStatus(
  runId: string,
  options: DirectorOptions = {},
  inspect?: import("./recovery.ts").RecoverySources["inspect"],
) {
  const identity = await verifyCoordinator(options);
  const record = await readOwned(runId, identity, options);
  const snapshot = JSON.stringify(record);
  await classifyWorkerNotices(record, options.env);
  const checks = await Promise.all(
    workerChecks(record).map(async (check) => {
      if (!inspect) return check;
      const assignment = activeAssignment(record, check.key)!;
      const observation = await inspect(structuredClone(assignment)).catch(() => ({
        worker: "unknown",
        worktree: "unknown",
      }));
      return { ...check, observation };
    }),
  );
  if (snapshot !== JSON.stringify(await readOwned(runId, identity, options))) {
    throw new DirectorRefusal("conflict", "The worker or owner changed during observation");
  }
  return {
    runId,
    status: record.status,
    generation: record.coordinator.generation,
    pendingQuestions: record.pendingQuestions.filter((q) => !q.answer),
    checks,
  };
}

/** The owner of the run as this command starts to read. */
async function ownedNow(runId: string, options: DirectorOptions): Promise<ReadUnder> {
  const identity = await verifyCoordinator(options);
  return (await readOwned(runId, identity, options, await invocation(identity, options)))
    .coordinator;
}

/** Finish only after a fresh complete PR list and a known terminal outcome for every tracked item. */
export async function completePrRun(
  runId: string,
  source: import("./queue_run.ts").QueueSource,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  const began = await ownedNow(runId, options);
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
      requireSameHands(record, began);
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
  const began = await ownedNow(runId, options);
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
      requireSameHands(record, began);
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

/** Accept only an explicit coordinator assessment of the current operator instruction. */
export async function attestCodexOverride(
  runId: string,
  input: unknown,
  options: DirectorOptions = {},
) {
  if (
    !input || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).sort().join(",") !== "acceptExistingCodexReservations,digest" ||
    !("acceptExistingCodexReservations" in input) ||
    input.acceptExistingCodexReservations !== true ||
    !("digest" in input) || typeof input.digest !== "string"
  ) {
    throw new Error("An explicit Codex reservation override judgment is required");
  }
  const digest = input.digest;
  const saved = await changeRun(
    runId,
    async (record) => ({
      ...record,
      codexReservationOverride: await verifyCodexOverride(record, options, digest),
    }),
    true,
    options,
  );
  return { recorded: true, expiresAt: saved.codexReservationOverride!.expiresAt };
}

/** The owner that a change's evidence was read under. */
export type ReadUnder = Pick<CoordinatorRecord, "invocation">;

/**
 * Refuse evidence from before the run's latest change of hands. A run can leave a session and come
 * back to it while that session reads, and what it read is then older than the run.
 */
function requireSameHands(record: RunRecord, since: ReadUnder | undefined): void {
  if (since && JSON.stringify(since.invocation) !== JSON.stringify(record.coordinator.invocation)) {
    throw new DirectorRefusal(
      "conflict",
      "The run changed hands while its evidence was read. Read it again",
    );
  }
}

/** Save a change. `since` is the owner that its evidence was read under. */
export function updateRun(
  runId: string,
  change: (record: RunRecord) => RunRecord,
  options: DirectorOptions = {},
  since?: ReadUnder,
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireSameHands(record, since);
      return change(record);
    },
    false,
    options,
  );
}

/** Save which issues the run selects. Selecting one again restores what its finished work holds. */
export function updateSelection(
  runId: string,
  change: (record: RunRecord) => RunRecord,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeCommitments(runId, change, false, options);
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
  recheck?: () => Promise<void>,
): Promise<RunRecord> {
  return changeRun(
    runId,
    async (record) => {
      if (
        record.recoveryPending !== undefined || JSON.stringify(record) !== expected ||
        !record.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase())
      ) {
        throw new DirectorRefusal("conflict", "The recovery hold changed before release");
      }
      await recheck?.();
      record.recoveryHolds = record.recoveryHolds.filter((item) =>
        item.toLowerCase() !== key.toLowerCase()
      );
      record.recoveryReceiptHolds = record.recoveryReceiptHolds?.filter((item) =>
        item.key.toLowerCase() !== key.toLowerCase()
      );
      // Adopting a reconciled pre-launch handoff binds its pending reservation to this generation.
      const reconciled = activeAssignment(record, key);
      const reconciledHandoff = reconciled?.handoffs.at(-1);
      if (
        reconciled?.status === "intended" && reconciledHandoff &&
        reconciledHandoff.coordinatorGeneration !== undefined &&
        !reconciledHandoff.outcome && !reconciledHandoff.started && !reconciledHandoff.launchRefusal
      ) {
        const validClaim = reconciledHandoff.allowanceReservation &&
          reconciledHandoff.allowanceClaim === spellClaim(record, reconciled, reconciledHandoff);
        reconciledHandoff.coordinatorGeneration = record.coordinator.generation;
        if (validClaim) bindClaim(record, key);
      }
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
  receiptHolds: NonNullable<RunRecord["recoveryReceiptHolds"]> = [],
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
      record.recoveryReceiptHolds = receiptHolds;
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
  await reconcileWorkerNotices(runId, options);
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
  expected: {
    fingerprint: string;
    previousQueue: unknown;
    previousLimit: number | null;
    readUnder?: ReadUnder;
  },
  snapshot: {
    items: import("./review_queue.ts").QueueItemDecision[];
    ready: number;
    uncertain: number;
    mayAssignNewIssues: boolean;
    invalidReceipts?: string[];
    orderedPullRequests?: string;
    readings: import("./review_queue.ts").PullRequestReading[];
    limit: number | null;
    readAt: string;
    refreshedAt: string;
  },
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeCommitments(
    runId,
    (record) => {
      requireSameHands(record, expected.readUnder);
      const checks = workerChecks(record);
      const current = JSON.stringify({
        selectedIssueRefs: record.selectedIssueRefs,
        pullRequests: record.pullRequests,
        reviewReceipts: record.reviewReceipts,
        repairCheckouts: record.repairCheckouts,
        ...queueQuestions(record),
        ...(record.scope.kind === "prs" && record.scope.order === "oldest-first"
          ? { recoveryHolds: record.recoveryHolds }
          : {}),
        ...(checks.length ? { checks } : {}),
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

/**
 * Change a run in a way that can restore what its finished work holds, such as a pull request that
 * reopened. Every capacity decision holds the ownership lock, so none of them can miss the change.
 * Asking or settling a question uses it too, because one message can concern questions in several
 * runs.
 */
function changeCommitments(...change: Parameters<typeof changeRun>): Promise<RunRecord> {
  const options = change[3];
  return refusing(() =>
    withFileLock(ownershipLockPath(options), () => changeRun(...change), options)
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
  const previous = current.pullRequests ?? [], readAt = nowIso(options);
  const tracked = await refreshPullRequests(
    source,
    current.scope.repository,
    previous,
    current.scope.order,
  );
  return await changeCommitments(
    runId,
    (record) => {
      requireSameHands(record, current.coordinator);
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
        ...keepSourceBranches(record),
        pullRequests: tracked,
        pullRequestsReadAt: readAt,
        pullRequestsRefreshedAt: nowIso(options),
        ...(retained ? { reviewReceipts: retained } : {}),
      };
    },
    true,
    options,
  );
}

type NewQuestion = Omit<PendingQuestion, "answer">;

/**
 * The save check of every question. Read from GitHub that its pull request is open before the run
 * lock, then return the locked step, which checks what the question holds and saves it.
 */
async function checkedQuestion(
  runId: string,
  question: NewQuestion,
  options: DirectorOptions,
): Promise<(record: RunRecord, at?: string) => RunRecord> {
  const saved = await readRun(runId, options);
  if (!("record" in saved)) throw new DirectorRefusal("unreadable", "The run cannot be read");
  const about = questionPullRequest(addPendingQuestion(saved.record, question), question);
  if (about) {
    const name = `${about.repository}#${about.number}`;
    const read = options.readPullRequest ??
      (await import("./pull_requests.ts")).githubPullRequests().read;
    const live = await read(about.repository, about.number).catch(() => undefined);
    if (
      live?.number !== about.number ||
      live.repository.toLowerCase() !== about.repository.toLowerCase()
    ) {
      throw new DirectorRefusal(
        "unreadable",
        `GitHub did not show whether ${name} is still open, so the question was not saved`,
      );
    }
    if (live.state !== "open") {
      throw new DirectorRefusal(
        "conflict",
        `${name} is already ${live.state}, so there is nothing to ask about it`,
      );
    }
  }
  return (record, at) => {
    if (JSON.stringify(questionPullRequest(record, question)) !== JSON.stringify(about)) {
      throw new DirectorRefusal("conflict", "The question's pull request changed; ask again");
    }
    return addPendingQuestion(record, at ? { ...question, askedAt: at, savedAt: at } : question);
  };
}

export async function recordQuestion(
  runId: string,
  question: NewQuestion,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  const add = await refusing(() => checkedQuestion(runId, question, options));
  return await changeRun(runId, (record) => add(record), true, options);
}

export interface RepairForcePushRequest {
  handoffId: string;
  target: string;
  repoDir: string;
  localCommit: string;
  remoteCommit: string;
  baseCommit: string;
  checksFile: string;
  reason: string;
  outstandingCi?: string;
}

export type RepairForcePushResult =
  | { alreadyAuthorized: true; created: false; imperative: HumanImperative }
  | { alreadyAuthorized: false; created: boolean; question: PendingQuestion };

/** What a question holds, as the `ask` and `answer` commands name it. */
export type QuestionTarget =
  | { assignment: string }
  | { holds: "pull-request"; pullRequest: { repository: string; number: number } }
  | { holds: "run"; pullRequest: { repository: string; number: number } | null };

const samePullRequest = (one: PendingQuestion["pullRequest"], other: typeof one) =>
  one?.number === other?.number &&
  one?.repository.toLowerCase() === other?.repository.toLowerCase();

/** Whether a text puts a saved question's decision to Josh in other words. */
const restates = ({ text, pullRequest, assignment }: PendingQuestion, other: string): boolean => {
  const [, repository, number] = /^pr:(.+)#(\d+)$/.exec(assignment ?? "") ?? [];
  const assigned = repository ? { repository, number: Number(number) } : undefined;
  return sameDecision(text, other, pullRequest ?? assigned);
};
const asksAgain = (question: PendingQuestion, other: string): boolean =>
  repeatsQuestion(question.text, other) || restates(question, other);

/**
 * Never ask again what Josh has answered, or what already has a follow-up. The same question for
 * the same work returns the saved one, and so does the same decision in other words after a listed
 * choice. The same choices are refused once he replied in his own words. After a listed choice,
 * they can be a new decision.
 */
function alreadyReplied(
  record: RunRecord,
  target: QuestionTarget,
  text: string,
  /** The questions of every other run. A follow-up saved there can be about one of this run's. */
  others: readonly PendingQuestion[],
): PendingQuestion | undefined {
  for (const question of record.pendingQuestions.toReversed()) {
    const clarified = clarifying([...record.pendingQuestions, ...others], question.id).length > 0;
    if ((!question.answer && !clarified) || !asksAgain(question, text)) continue;
    const run = !question.assignment && !question.allowance && question.holds !== "pull-request";
    const same = "assignment" in target
      ? question.assignment === target.assignment
      : target.holds === "run"
      ? run && (question.pullRequest === undefined ||
        samePullRequest(question.pullRequest, target.pullRequest))
      : question.holds === "pull-request" &&
        samePullRequest(question.pullRequest, target.pullRequest);
    const ownWords = question.answer?.reading !== undefined || clarified;
    if (same && sameWording(question.text, text)) return question;
    if (same && !ownWords && restates(question, text)) return question;
    if (ownWords && (same || (run && !question.pullRequest))) {
      throw new DirectorRefusal(
        "conflict",
        `Josh has already replied to these choices in question ${question.id}; follow his words`,
      );
    }
  }
}

/** A coordinator must name the actual decision separately, even on a blocked turn. */
export function requestWorkerDecision(
  runId: string,
  key: string,
  text: string,
  options: DirectorOptions = {},
) {
  return requestDecision(runId, { assignment: key }, text, options);
}

/** Save the coordinator's question once; asking the same thing again returns the saved one. */
export async function requestDecision(
  runId: string,
  target: QuestionTarget,
  text: string,
  options: DirectorOptions = {},
): Promise<{ question: PendingQuestion; created: boolean }> {
  if (/^\s*\d+[.)]\s/m.test(text) && /\bforce(?:\s+|-)push\b/i.test(text)) {
    throw new DirectorRefusal(
      "conflict",
      "Never ask Josh to choose a number to authorize a force push; use ask --force-push",
    );
  }
  if (!text.trim() || (!text.includes("?") && !/^\s*1[.)]\s/m.test(text))) {
    throw new DirectorRefusal(
      "conflict",
      "Ask a specific decision, as a question or a numbered list",
    );
  }
  const id = crypto.randomUUID();
  const matches = (question: PendingQuestion) =>
    question.from === "coordinator" && sameWording(question.text, text) && !question.answer &&
    ("assignment" in target
      ? question.assignment === target.assignment
      : question.holds === target.holds &&
        samePullRequest(question.pullRequest, target.pullRequest));
  const owned = await readOwned(runId, await verifyCoordinator(options), options);
  // Only a repeat can have a follow-up in another run, so an unreadable run stops no new question.
  const elsewhere = async (record: RunRecord) =>
    record.pendingQuestions.some((question) => asksAgain(question, text))
      ? (await otherRuns(runId, options)).flatMap((run) => run.pendingQuestions)
      : [];
  const replied = alreadyReplied(owned, target, text, await elsewhere(owned));
  if (replied) return { question: replied, created: false };
  const question = { id, ...target, from: "coordinator", text, askedAt: nowIso(options) };
  // A question that is already saved needs no new check of its pull request.
  const add = owned.pendingQuestions.some(matches)
    ? undefined
    : await refusing(() => checkedQuestion(runId, question, options));
  const record = await changeCommitments(
    runId,
    async (record) => {
      // Josh can have replied in another run while GitHub was read.
      if (alreadyReplied(record, target, text, await elsewhere(record))) {
        throw new DirectorRefusal("conflict", "Josh has just replied to this question; read it");
      }
      if (record.pendingQuestions.some(matches)) return;
      if (!add) throw new DirectorRefusal("conflict", "The saved question changed; ask again");
      // Josh's reply could not be matched to either of two questions with the same wording.
      const twin = record.pendingQuestions.find((item) =>
        sameWording(item.text, text) && !item.answer
      );
      if (twin) {
        throw new DirectorRefusal(
          "conflict",
          `An unanswered question with this wording is saved for ${
            questionHold(twin)
          }; say in the wording what this one is about`,
        );
      }
      // Josh can answer only a saved question, so it counts as asked from now.
      return add(record, nowIso(options));
    },
    true,
    { ...options, readUnder: options.readUnder ?? owned.coordinator },
  );
  const result = record.pendingQuestions.find(matches)!;
  return { question: result, created: result.id === id };
}

/**
 * Prepare and save one bound force-push request for a verified repair outside the PR-list rebase
 * policy. First checks whether Josh has already given a valid unused instruction for this repair;
 * reuses an identical pending request across retries without writing or alerting again.
 */
export async function requestRepairForcePush(
  runId: string,
  key: string,
  input: RepairForcePushRequest,
  options: DirectorOptions = {},
): Promise<RepairForcePushResult> {
  let target;
  try {
    const selector = parseDirectorRepairArgs([
      "--director-run",
      runId,
      "--assignment",
      key,
      "--handoff",
      input.handoffId,
      "--target",
      input.target,
      "--repo-dir",
      input.repoDir,
    ]);
    target = repairTargetFromArgs(selector);
  } catch (error) {
    throw new DirectorRefusal(
      "conflict",
      error instanceof Error ? error.message : String(error),
    );
  }
  const id = crypto.randomUUID();
  let result: RepairForcePushResult | undefined;
  const saved = await changeCommitments(
    runId,
    async (record) => {
      const assignment = activeAssignment(record, key);
      if (!assignment || assignment.key !== key || assignment.skill !== "fix-pr") {
        throw new DirectorRefusal("conflict", "Name an active fix-pr assignment for this repair");
      }
      if (record.scope.kind === "prs" && assignment.prAction?.action === "repair-base") {
        throw new DirectorRefusal(
          "conflict",
          "Repository PR-list rebases do not require a separate force-push question",
        );
      }
      const existing = record.pendingQuestions.find((question) =>
        !question.answer && question.assignment === key &&
        question.from === "coordinator" && question.repairPush !== undefined
      );
      const snapshotRequest = {
        runId,
        target,
        repoDir: input.repoDir,
        checksFile: resolve(input.repoDir, input.checksFile),
        prepared: {
          localCommit: input.localCommit,
          remoteCommit: input.remoteCommit,
          baseCommit: input.baseCommit,
        },
      };
      const snapshotDeps: SnapshotDeps = {
        ...options,
        ...options.repairSnapshotDeps,
        ...(existing ? { allowOpenQuestionId: existing.id } : {}),
      };
      let snapshot;
      try {
        snapshot = await (options.repairSnapshot ?? repairSnapshot)(snapshotRequest, snapshotDeps);
      } catch (error) {
        throw new DirectorRefusal(
          "conflict",
          error instanceof Error ? error.message : String(error),
        );
      }
      if (!snapshot.historyRewritten) {
        throw new DirectorRefusal("conflict", "The prepared update does not require a force push");
      }
      let text: string;
      try {
        text = formatRepairForcePushQuestion(snapshot, {
          reason: input.reason,
          outstandingCi: input.outstandingCi,
        });
      } catch (error) {
        throw new DirectorRefusal(
          "conflict",
          error instanceof Error ? error.message : String(error),
        );
      }
      const binding = repairPushBindingFromSnapshot(snapshot);
      if (existing) {
        if (existing.text === text && sameRepairPushBinding(existing.repairPush, binding)) {
          result = { alreadyAuthorized: false, created: false, question: existing };
          return undefined;
        }
        throw new DirectorRefusal(
          "conflict",
          "An open force-push request for this assignment has different evidence",
        );
      }
      const others = (await listRuns(options)).filter((run) => run.runId !== runId);
      const unreadable = others.find((run) => "unreadable" in run);
      if (unreadable) {
        throw new DirectorRefusal(
          "unreadable",
          `Run ${unreadable.runId} cannot be read, so repair ambiguity cannot be verified`,
        );
      }
      const open = others.flatMap((run) =>
        "record" in run && run.record.status !== "complete" ? [run.record] : []
      );
      const answeredQuestion = record.pendingQuestions.find((question) =>
        question.answer !== undefined && question.repairPush !== undefined &&
        matchesRepairPushSnapshot(question.repairPush, snapshot)
      );
      {
        const { tool = "codex", sessionId } = record.coordinator;
        const messages = await readHumanMessages({ tool, sessionId }, {
          env: options.env,
          readConversation: options.readConversation,
        }).catch(() => undefined);
        if (messages) {
          let imperative: HumanImperative | undefined;
          try {
            imperative = latestForceImperative(
              messages,
              sessionId,
              forceTargetForRepair([record, ...open], snapshot),
            );
          } catch {
            // No valid current force-push instruction yet.
          }
          if (imperative) {
            try {
              assertReplyMatchesRepair([record, ...open], snapshot, imperative);
            } catch (error) {
              throw new DirectorRefusal("conflict", (error as Error).message);
            }
            if (answeredQuestion) {
              const reply = answeredQuestion.answer?.reply;
              if (
                !reply || reply.sessionId !== imperative.sessionId ||
                reply.messageId !== imperative.messageId || reply.timestamp !== imperative.timestamp
              ) {
                throw new DirectorRefusal(
                  "conflict",
                  "The latest instruction does not match the saved decision for this repair",
                );
              }
            }
            const sentAt = Date.parse(imperative.timestamp);
            const coordSince = Date.parse(record.coordinator.since);
            if (
              Number.isFinite(sentAt) && Number.isFinite(coordSince) && sentAt >= coordSince &&
              !(await isForceImperativeConsumed(record, imperative))
            ) {
              result = { alreadyAuthorized: true, created: false, imperative };
              return undefined;
            }
          }
        }
      }
      if (answeredQuestion) {
        result = { alreadyAuthorized: false, created: false, question: answeredQuestion };
        return undefined;
      }
      return addPendingQuestion(record, {
        id,
        assignment: key,
        from: "coordinator",
        text,
        repairPush: binding,
        askedAt: nowIso(options),
      });
    },
    true,
    options,
  );
  if (result) return result;
  const created = saved.pendingQuestions.find((question) => question.id === id)!;
  return { alreadyAuthorized: false, created: true, question: created };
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
        from: `${record.coordinator.tool ?? "codex"} ${record.coordinator.sessionId}`,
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

export type AnswerTarget =
  | { assignment: string }
  | { pullRequest: { repository: string; number: number } }
  | { wholeRun: true };

/** Whether an `answer` command names what this question holds. */
function answersQuestion(target: AnswerTarget, question: PendingQuestion): boolean {
  if ("assignment" in target) return question.assignment === target.assignment;
  if ("pullRequest" in target) {
    return question.holds === "pull-request" &&
      samePullRequest(question.pullRequest, target.pullRequest);
  }
  // An older question with no assignment and no allowance is about the whole run.
  return !question.assignment && !question.allowance && question.holds !== "pull-request";
}

/** Every other run. One conversation can show the questions of several. */
async function otherRuns(runId: string, options: DirectorOptions): Promise<RunRecord[]> {
  const others = (await listRuns(options)).filter((run) => run.runId !== runId);
  const unreadable = others.find((run) => "unreadable" in run);
  if (unreadable) {
    throw new DirectorRefusal(
      "unreadable",
      `Run ${unreadable.runId} cannot be read, so whether Josh has already replied there is unknown`,
    );
  }
  return others.flatMap((run) => "record" in run ? [run.record] : []);
}

const repliesTo = async (record: RunRecord, id: string, options: DirectorOptions) =>
  await replyEvidence(
    record,
    await otherRuns(record.runId, options),
    id,
    options.readConversation ?? readConversation,
    options.env,
  );

/**
 * Show the coordinator everything Josh sent in this run, from every session that coordinated it, so
 * it can judge a reply that picks none of a question's choices. Changes nothing.
 */
export function challengeReply(
  runId: string,
  id: string,
  options: DirectorOptions = {},
): Promise<ReplyEvidence> {
  return refusing(async () => {
    const record = await readOwned(runId, await verifyCoordinator(options), options);
    await classifyWorkerNotices(record, options.env);
    return await repliesTo(record, id, options);
  });
}

/**
 * Save the coordinator's reading of Josh's words as the answer, or the one follow-up they need. The
 * messages are read again under the run lock, so a correction he has just sent is never missed.
 */
export async function attestReply(
  runId: string,
  id: string,
  input: unknown,
  options: DirectorOptions = {},
): Promise<PendingQuestion> {
  const saved = await changeCommitments(
    runId,
    async (record) => {
      await classifyWorkerNotices(record, options.env);
      const now = nowIso(options);
      const change = judgeReply(await repliesTo(record, id, options), input, now);
      if (!change) return undefined;
      if (change.answer) {
        const { text, reply, reading, direction } = change.answer;
        return answerQuestion(record, id, text, now, reply, {
          reading,
          ...(direction ? { direction } : {}),
        });
      }
      Object.assign(record.pendingQuestions.find((question) => question.id === id)!, change);
      return record;
    },
    true,
    options,
  );
  return saved.pendingQuestions.find((question) => question.id === id)!;
}

/**
 * Answer one question with a message from Josh in the current coordinator's conversation. The
 * message is matched under the run lock by the rules in question_reply.ts. Repeating it returns the
 * saved answer and changes nothing.
 */
export function recordAnswer(
  runId: string,
  id: string,
  messageId: string,
  options: DirectorOptions = {},
  /** What the caller says the question holds. It has to be what was saved with the question. */
  target?: AnswerTarget,
): Promise<RunRecord> {
  const unverified = () =>
    new DirectorRefusal(
      "conflict",
      "Josh's reply to this question cannot be verified in the coordinator's session; read it with challenge-reply",
    );
  return changeCommitments(
    runId,
    async (record) => {
      await classifyWorkerNotices(record, options.env);
      const matches = record.pendingQuestions.filter((question) => question.id === id);
      if (matches.length !== 1) throw unverified();
      const question = matches[0];
      if (target && !answersQuestion(target, question)) {
        throw new DirectorRefusal(
          "conflict",
          question.allowance
            ? `This question is about ${question.allowance} capacity; only a verified reading settles it`
            : `This question has another target; use answer ${runId} ${
              questionHold(question)
            } ${id} <reply-id>`,
        );
      }
      const { tool = "codex", sessionId, invocation: request } = record.coordinator;
      const saved = question.answer;
      if (saved?.reply?.messageId === messageId) {
        const { reply } = saved;
        const sameOwner = reply.tool === tool && reply.sessionId === sessionId;
        if (!sameOwner) {
          // A new owner can repeat an already-saved reply only when that messageId is not a
          // distinct message in the current owner's own session (e.g. per-session step indices).
          const currentMessages = await readHumanMessages({ tool, sessionId }, {
            env: options.env,
            readConversation: options.readConversation,
          }).catch(() => undefined);
          if (!currentMessages || currentMessages.some((m) => m.messageId === messageId)) {
            throw unverified();
          }
        }
        const [original, ...copies] = (await readHumanMessages(reply, {
          env: options.env,
          readConversation: options.readConversation,
        }).catch(() => []))
          .filter((message) => message.messageId === messageId);
        if (
          !original || copies.length > 0 || original.timestamp !== reply.timestamp ||
          original.text !== saved.text
        ) throw unverified();
        return undefined;
      }
      const others = await otherRuns(runId, options);
      const open = others.filter(({ status }) => status !== "complete");
      if (!request) throw unverified();
      const since = Date.parse(request.timestamp);
      const conversation = await (options.readConversation ?? readConversation)({
        tool,
        sessionId,
      }, {
        env: options.env,
        acting: true,
      }).catch(() => {
        throw unverified();
      });
      const readRepair = async (
        binding: {
          assignment: string;
          handoffId: string;
          repository: string;
          pullRequest: number;
          localCommit: string;
          remoteCommit: string;
          baseCommit: string;
        },
      ) => {
        const active = activeAssignment(record, binding.assignment);
        if (!active || active.key !== binding.assignment || !active.worktree) return undefined;
        const selector = parseDirectorRepairArgs([
          "--director-run",
          runId,
          "--assignment",
          binding.assignment,
          "--handoff",
          binding.handoffId,
          "--target",
          `${binding.repository}#${binding.pullRequest}`,
          "--repo-dir",
          active.worktree,
        ]);
        const target = repairTargetFromArgs(selector);
        const checksFile = options.repairChecksFile
          ? resolve(active.worktree, options.repairChecksFile)
          : `/tmp/fix-pr-${binding.pullRequest}-checks.json`;
        return await (options.repairSnapshot ?? repairSnapshot)(
          {
            runId,
            target,
            repoDir: active.worktree,
            checksFile,
            prepared: {
              localCommit: binding.localCommit,
              remoteCommit: binding.remoteCommit,
              baseCommit: binding.baseCommit,
            },
          },
          {
            ...options,
            ...options.repairSnapshotDeps,
            allowOpenQuestionId: question.id,
          },
        );
      };
      let reply;
      if (question.repairPush) {
        const binding = question.repairPush;
        if (
          binding.runId !== record.runId ||
          binding.coordinatorSessionId !== record.coordinator.sessionId ||
          binding.coordinatorGeneration !== record.coordinator.generation ||
          binding.assignment !== question.assignment
        ) throw unverified();
        const snapshot = await readRepair(binding).catch(() => undefined);
        if (!snapshot?.historyRewritten || !matchesRepairPushSnapshot(binding, snapshot)) {
          throw unverified();
        }
        const repairForcePush = forceTargetForRepair([record, ...open], snapshot);
        reply = replyToQuestion(
          conversation,
          [record, ...open],
          { runId, id },
          messageId,
          since,
          { repairForcePush },
        );
        if (
          reply && authorizesForcePush(reply.text, repairForcePush) &&
          await isForceImperativeConsumed(record, {
            sessionId,
            messageId: reply.messageId,
            timestamp: reply.timestamp,
          })
        ) throw unverified();
      } else {
        reply = replyToQuestion(
          conversation,
          [record, ...open],
          { runId, id },
          messageId,
          since,
        );
        if (!reply) {
          const legacy = extractLegacyRepairQuestion(record, question);
          if (legacy) {
            const snapshot = await readRepair(legacy).catch(() => undefined);
            if (
              snapshot?.historyRewritten && matchesLegacyRepairQuestion(record, question, snapshot)
            ) {
              const repairForcePush = forceTargetForRepair([record, ...open], snapshot);
              reply = replyToQuestion(
                conversation,
                [record, ...open],
                { runId, id },
                messageId,
                since,
                { repairForcePush },
              );
              if (
                reply && authorizesForcePush(reply.text, repairForcePush) &&
                await isForceImperativeConsumed(record, {
                  sessionId,
                  messageId: reply.messageId,
                  timestamp: reply.timestamp,
                })
              ) throw unverified();
            }
          }
        }
      }
      if (
        !reply || latestHumanSkillCall([reply]) || !(Date.parse(reply.timestamp) >= since) ||
        !((reply.typedAt ?? Date.parse(reply.timestamp)) >= since)
      ) throw unverified();
      const ref = { tool, sessionId, messageId, timestamp: reply.timestamp };
      const questions = [record, ...others].flatMap((run) => run.pendingQuestions);
      // His words before a follow-up left this unclear, even when they now look like a choice.
      const asked = unclearUntil(questions, id);
      if (asked && !(Date.parse(ref.timestamp) > Date.parse(asked))) {
        throw new DirectorRefusal(
          "conflict",
          "Josh was asked to clear this up; wait for what he sends after that",
        );
      }
      const { settled, unclear } = repliedElsewhere(questions, id, ref);
      const [used] = [...settled, ...unclear];
      if (used) {
        throw new DirectorRefusal(
          "conflict",
          `That message already replied to question ${used.id}; wait for what Josh sends about this one`,
        );
      }
      return answerQuestion(record, id, reply.text, nowIso(options), ref);
    },
    true,
    options,
  );
}

/** Record an approval. A function is called under the run lock, to check its evidence there. */
export function recordApproval(
  runId: string,
  approval: ApprovalRef | ((record: RunRecord) => Promise<ApprovalRef>),
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    async (record) =>
      addApprovalRef(record, typeof approval === "function" ? await approval(record) : approval),
    true,
    options,
  );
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
    await reconcileWorkerAllowances(runId, options);
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    const key = assignmentKey(request.repository, request.number, request.targetKind);
    return await withFileLock(ownershipLockPath(options), async () => {
      const allRuns = await listRuns(options);
      const otherRunRecords: RunRecord[] = [];
      for (const run of allRuns) {
        if (run.runId === runId) continue;
        if ("unreadable" in run) {
          throw new DirectorRefusal(
            "unreadable",
            `Run ${run.runId} cannot be read, so whether it owns ${key} is unknown: ${run.unreadable}`,
          );
        }
        if ("record" in run) {
          otherRunRecords.push(run.record);
          const held = activeAssignment(run.record, key);
          if (held) {
            throw new DirectorRefusal(
              "conflict",
              `${key} is owned by run ${run.runId} (${held.worker.tool} ${held.worker.model}, ${held.status})`,
            );
          }
        }
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await requireSameOwner(identity, call, options);
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, key);
        const held = activeAssignment(record, key);
        if (held) {
          throw new DirectorRefusal(
            "conflict",
            `${key} is already ${held.status} for ${held.worker.tool} ${held.worker.model} in this run; verify that handoff before starting another`,
          );
        }
        if (record.scope.kind === "prs" || request.targetKind === "pr") {
          throw new DirectorRefusal(
            "conflict",
            "Pull request assignments require PR identity and discovery",
          );
        }
        requireNoQuestion(record, key);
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
        const reserved = await reserveTerminalAndAllowance({
          identity,
          record,
          runs: [...otherRunRecords, record],
          assignment: {
            skill: request.skill,
            worker: request.worker,
            prAction: request.prAction,
            issueReviewer: request.issueReviewer,
          },
          usePlanBudget: true,
          requestMinimums: request.allowanceReservation?.minimums,
          options,
        });
        const next = addHandoffIntent(
          record,
          {
            ...request,
            coordinatorGeneration: record.coordinator.generation,
            ...(reserved.terminalOrigin ? { terminalOrigin: reserved.terminalOrigin } : {}),
            ...(reserved.allowanceReservation
              ? { allowanceReservation: reserved.allowanceReservation }
              : {}),
          },
          handoffId,
          nowIso(options),
        );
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
  reassessedIssues?: string[],
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      await recheckIdentity(identity, options);
      if (!sameInvocation(call, await invocation(identity, options))) {
        throw new DirectorRefusal(
          "conflict",
          "The Director invocation changed while waiting for ownership",
        );
      }
      const original = expected.repairCheckouts?.find((item) => item.id === claimId);
      const reassessed = expected.scope.kind !== "prs" && original?.linkedIssues === undefined &&
        !!reassessedIssues?.length;
      const sourceBranch = original && savedClaimSource(expected, original);
      if (
        !original || original.status !== "created" || !original.digest ||
        !/^[0-9a-f]{40}$/i.test(tip) || (!reassessed && tip === original.baseTip) ||
        live.state !== "open" ||
        live.repository.toLowerCase() !== original.repository.toLowerCase() ||
        live.number !== original.number ||
        live.head !== original.head ||
        live.baseBranch !== original.baseBranch ||
        live.draft !== (original.draft === true) ||
        live.headRepository?.toLowerCase() !== original.repository.toLowerCase() ||
        !sourceBranch?.branch || !sourceBranch.confirms(live.headBranch)
      ) {
        throw new DirectorRefusal("conflict", "The created repair checkout cannot be refreshed");
      }
      let linkedIssues: Set<string> | undefined;
      if (expected.scope.kind === "prs") {
        const matches = (expected.pullRequests ?? []).filter((item) =>
          item.pullRequest.repository.toLowerCase() === original.repository.toLowerCase() &&
          item.pullRequest.number === original.number
        );
        const tracked = matches.length === 1 ? matches[0] : undefined;
        if (
          !tracked || tracked.obstacle || tracked.pullRequest.state !== "open" ||
          tracked.pullRequest.head !== original.head ||
          tracked.pullRequest.baseBranch !== original.baseBranch ||
          tracked.pullRequest.draft !== (original.draft === true) ||
          tracked.pullRequest.headRepository?.toLowerCase() !== original.repository.toLowerCase() ||
          (tracked.pullRequest.headBranch !== undefined &&
            !sourceBranch.confirms(tracked.pullRequest.headBranch))
        ) {
          throw new DirectorRefusal("conflict", "The tracked pull request cannot be verified");
        }
      } else {
        const links = savedLinksFor(expected, original.repository, original.number);
        if (links.length === 0) {
          throw new DirectorRefusal(
            "conflict",
            "The linked PR for this repair checkout is missing",
          );
        }
        if (links.length > 1) {
          throw new DirectorRefusal(
            "conflict",
            "Duplicate issue links exist for this repair checkout",
          );
        }
        const link = links[0];
        if (
          JSON.stringify(reassessed ? reassessedIssues : original.linkedIssues) !==
            JSON.stringify(link.issues.map(issueKey).sort())
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The original issue selection changed or is unavailable",
          );
        }
        if (link.unverified) {
          throw new DirectorRefusal(
            "conflict",
            "The issue link for this repair checkout is unverified",
          );
        }
        const selected = new Set(expected.selectedIssueRefs?.map(issueKey));
        if (!link.issues.length || !link.issues.every((issue) => selected.has(issueKey(issue)))) {
          throw new DirectorRefusal(
            "conflict",
            "The linked issues for this repair checkout are no longer selected",
          );
        }
        if (!Array.isArray(link.owners) || link.owners.some((owner) => owner !== runId)) {
          throw new DirectorRefusal(
            "conflict",
            "Another run owns the linked PR for this repair checkout",
          );
        }
        if (
          link.head !== original.head || link.baseBranch !== original.baseBranch ||
          link.draft !== (original.draft === true) ||
          link.headRepository?.toLowerCase() !== original.repository.toLowerCase() ||
          !isBranchName(link.headBranch) || !sourceBranch.confirms(link.headBranch) ||
          !/^[0-9a-f]{40}$/i.test(link.baseTip)
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The original repair link references cannot be verified",
          );
        }
        linkedIssues = new Set(link.issues.map(issueKey));
      }
      const key = assignmentKey(original.repository, original.number, "pr").toLowerCase();
      for (const entry of await listRuns(options)) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
        }
        if (
          entry.record.assignments.some((item) => {
            const targetsPr = isActiveForPr(item, original.repository, original.number) ||
              (ACTIVE_STATUSES.includes(item.status) && item.skill === "fix-pr" &&
                item.worktree === original.path);
            const matchesThisPr =
              (item.repository.toLowerCase() === original.repository.toLowerCase() &&
                (item.number === original.number && item.targetKind === "pr" ||
                  item.pullRequest?.number === original.number)) ||
              (item.skill === "fix-pr" && item.worktree === original.path);
            const possibleLaunch = matchesThisPr && (
              (item.prAction?.launchConsumed === true &&
                !["completed", "failed"].includes(item.status)) ||
              (item.continuation !== undefined &&
                item.continuation.outcome?.status !== "observed") ||
              item.handoffs.some((handoff) => !handoff.outcome)
            );
            const ownsLinkedIssue = !!linkedIssues && item.targetKind !== "pr" &&
              ACTIVE_STATUSES.includes(item.status) &&
              linkedIssues.has(item.key.toLowerCase());
            return targetsPr || possibleLaunch || ownsLinkedIssue;
          }) || entry.record.repairCheckouts?.some((item) =>
            !["consumed", "cancelled"].includes(item.status) &&
            (item.path === original.path ||
              item.repository.toLowerCase() === original.repository.toLowerCase() &&
                item.number === original.number) &&
            (entry.runId !== runId || item.id !== claimId)
          ) ||
          hasPendingWriteForPr(entry.record, original.repository, original.number, original.head)
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The repair has conflicting ownership, a possible launch, or a pending write",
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
        if (
          JSON.stringify(record) !== JSON.stringify(expected) ||
          record.recoveryPending !== undefined ||
          hasBlockingQuestion(record, key, []) ||
          record.recoveryReceiptHolds?.some((item) => item.key.toLowerCase() === key) ||
          hasPendingWriteForPr(record, original.repository, original.number, original.head) ||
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
          ...(reassessed ? { linkedIssues: reassessedIssues } : {}),
          id: crypto.randomUUID(),
          status: "created",
          baseTip: tip,
          headBranch: live.headBranch,
        };
        // Reconciliation of an issue repair always verifies a queue link.
        delete replacement.assignmentOnly;
        record.repairCheckouts!.push(replacement);
        if (reassessed) {
          record.decisions.push({
            id: replacement.id,
            decidedAt: nowIso(options),
            summary:
              `Reassessed ${original.repository}#${original.number} because ${claimId} lacked its issue list. Replaced with ${replacement.id} at ${tip} for ${
                reassessedIssues!.join(", ")
              }.`,
          });
        }
        if (record.scope.kind === "prs") {
          const tracked = record.pullRequests!.find((item) =>
            item.pullRequest.repository.toLowerCase() === original.repository.toLowerCase() &&
            item.pullRequest.number === original.number
          )!;
          tracked.pullRequest = live;
          tracked.baseTip = tip;
          delete tracked.approval;
        } else {
          const link = savedLinksFor(record, original.repository, original.number)[0]!;
          link.baseTip = tip;
          link.reportedBase = live.base;
          link.headBranch = live.headBranch!;
          link.owners = [runId];
        }
        if (record.reviewReceipts) {
          record.reviewReceipts = record.reviewReceipts.filter((receipt) =>
            !(receipt.repository.toLowerCase() === original.repository.toLowerCase() &&
              receipt.number === original.number && (reassessed || receipt.baseTip !== tip))
          );
        }
        record.recoveryHolds = record.recoveryHolds?.filter((item) => item.toLowerCase() !== key);
        return await save(record, options);
      }, options);
    }, options);
  });
}

/** Refuse to start work that a question holds. Allowance questions have their own checks. */
export function requireNoQuestion(record: RunRecord, key: string): void {
  if (hasBlockingQuestion(record, key, [])) {
    throw new DirectorRefusal("conflict", `A question waiting for Josh holds ${key}`);
  }
}

/** The decisions that can hold a pull request; allowance questions never do. */
export function holdingQuestions(record: RunRecord): RunRecord["pendingQuestions"] {
  return record.pendingQuestions.filter((question) => !question.allowance);
}

/** The questions that a queue refresh applied, for its comparison with the run it is saved to. */
export function queueQuestions(record: RunRecord) {
  const pendingQuestions = holdingQuestions(record);
  const ordered = record.scope.kind === "prs" && record.scope.order === "oldest-first";
  return ordered || pendingQuestions.length ? { pendingQuestions } : {};
}

export function orderedQueueDigest(record: RunRecord): Promise<string> {
  return invocationDigest(JSON.stringify({
    pullRequests: record.pullRequests,
    pendingQuestions: holdingQuestions(record),
    recoveryHolds: record.recoveryHolds,
    prAttributions: record.prAttributions,
    smallFixAssessments: record.smallFixAssessments,
  }));
}

type QueueItem = import("./review_queue.ts").QueueItemDecision;
type LiveStarts = import("./queue_run.ts").LiveStarts;

/** The launch overlaps other reservations and could fit; only its own estimates are missing. */
export class UnsizedLaunch extends DirectorRefusal {
  constructor(readonly allowances: readonly DirectorAllowance[]) {
    super(
      "unreadable",
      `Cannot size overlapping ${allowances.join(" and ")} reservations against a current balance`,
      "allowance",
    );
  }
}

/** Whether the queue asks for a review or repair of this item. */
export const needsWork = (item: Pick<QueueItem, "action">): boolean =>
  ["review", "repair-base", "fix-small", "fix-implementer"].includes(item.action);

/** The open queue items that nobody owns and no hold or question blocks, in queue order. */
export function unheldQueueItems(record: RunRecord, items: readonly QueueItem[]): QueueItem[] {
  return items.filter((item) => {
    if (item.action === "closed") return false;
    const key = assignmentKey(item.repository, item.number, "pr");
    if (
      hasBlockingQuestion(record, key, []) ||
      record.recoveryHolds?.some((hold) => hold.toLowerCase() === key.toLowerCase())
    ) return false;
    return !record.assignments.some((assignment) =>
      isActiveForPr(assignment, item.repository, item.number)
    ) &&
      !record.repairCheckouts?.some((checkout) =>
        !["cancelled", "consumed"].includes(checkout.status) &&
        checkout.repository.toLowerCase() === item.repository.toLowerCase() &&
        checkout.number === item.number
      );
  });
}

/** The unheld queue items that need work, in queue order. */
export const availableQueueItems = (record: RunRecord, items: readonly QueueItem[]): QueueItem[] =>
  unheldQueueItems(record, items).filter(needsWork);

/**
 * An ordered run may start only the oldest available item in its refreshed queue. A newer one may
 * pass an older one only when `live`, read again just before this claim, still finds under the
 * lock that the older one cannot start. `mustStart` applies the same check to the target.
 */
async function requireOldestQueued(
  record: RunRecord,
  repository: string,
  number: number,
  live: LiveStarts | undefined,
  mustStart = false,
): Promise<void> {
  if (record.scope.kind !== "prs" || record.scope.order !== "oldest-first") return;
  const queue = record.reviewQueue as
    | { items?: QueueItem[]; orderedPullRequests?: string }
    | undefined;
  const open = (record.pullRequests ?? []).filter((item) => item.pullRequest.state === "open");
  if (
    !queue || !Array.isArray(queue.items) || !open.length ||
    queue.orderedPullRequests !== await orderedQueueDigest(record) ||
    open.some((item, index) =>
      queue.items![index]?.number !== item.pullRequest.number ||
      queue.items![index]?.repository.toLowerCase() !== item.pullRequest.repository.toLowerCase()
    )
  ) {
    throw new DirectorRefusal(
      "unreadable",
      "The ordered PR queue must be refreshed before starting work",
    );
  }
  for (const item of unheldQueueItems(record, queue.items)) {
    const target = item.repository.toLowerCase() === repository.toLowerCase() &&
      item.number === number;
    if (target && !needsWork(item)) break;
    if (target && !mustStart) return;
    const maybePassed = item.cannotStart || !needsWork(item);
    const check = target || maybePassed
      ? await live?.check(item.repository, item.number)
      : undefined;
    if (target) {
      if (check?.status === "startable") return;
      throw new DirectorRefusal(
        "conflict",
        `The pull request cannot be prepared now: ${
          check?.reason ?? "no live check shows that a worker could start it"
        }`,
      );
    }
    if (check ? check.status !== "cannot-start" : needsWork(item)) {
      const reason = check?.status === "startable" ? "it can start now" : check?.reason;
      throw new DirectorRefusal(
        "conflict",
        `The target is not the oldest eligible pull request; ${item.repository}#${item.number} comes first: ${
          reason ?? item.reason
        }`,
      );
    }
  }
  throw new DirectorRefusal(
    "conflict",
    "The target is not the oldest eligible pull request; it needs no new work",
  );
}

/** Refuse, reserving nothing, when a claim of this PR action would find no place or allowance. */
export async function checkPrLaunch(
  record: RunRecord,
  runs: RunRecord[],
  request: {
    skill: "fix-pr" | "pr-review";
    worker: import("./record.ts").WorkerRef;
    reviewer: string;
    reviewerTool: import("./record.ts").WorkerRef["tool"];
    directReview: boolean;
    exclude?: { runId: string; key: string; onlyIntended?: boolean };
  },
  options: DirectorOptions = {},
): Promise<void> {
  await reserveTerminalAndAllowance({
    identity: await verifyCoordinator(options),
    record,
    runs,
    assignment: { skill: request.skill, worker: request.worker },
    ...(request.skill === "fix-pr"
      ? { reviewerOverride: request.reviewer, reviewerTool: request.reviewerTool }
      : {}),
    directReview: request.directReview,
    exclude: request.exclude,
    options,
  });
}

/** Whether a run already works on this pull request or holds its repair checkout path. */
export function holdsRepair(
  record: RunRecord,
  claim: Pick<RepairCheckout, "repository" | "number" | "path">,
): boolean {
  return record.assignments.some((item) =>
    isActiveForPr(item, claim.repository, claim.number) ||
    ACTIVE_STATUSES.includes(item.status) && item.skill === "fix-pr" && item.worktree === claim.path
  ) ||
    !!record.repairCheckouts?.some((item) =>
      !["consumed", "cancelled"].includes(item.status) &&
      (item.path === claim.path ||
        item.repository.toLowerCase() === claim.repository.toLowerCase() &&
          item.number === claim.number)
    );
}

/** The source branch of a checkout claim, from the name it saved and the one its run tracks. */
export function savedClaimSource(record: RunRecord, claim: RepairCheckout): ConfirmedSource {
  return new ConfirmedSource(
    claim.headBranch,
    record.scope.kind === "prs"
      ? listedSourceFor(record, claim.repository, claim.number, claim)
      : undefined,
  );
}

/**
 * Retire one unused checkout reservation when the PR's source head changed, while excluding
 * competing owners, possible launches, unpublished local work and outstanding writes.
 */
export function releaseUnusedRepairCheckout(
  runId: string,
  expected: RunRecord,
  claimId: string,
  live: import("./pull_requests.ts").PullRequest,
  tip: string,
  recheck: () => Promise<void>,
  options: DirectorOptions = {},
  reason: "source-head-changed" | "repair-obsolete" = "source-head-changed",
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      await recheckIdentity(identity, options);
      if (!sameInvocation(call, await invocation(identity, options))) {
        throw new DirectorRefusal(
          "conflict",
          "The Director invocation changed while waiting for ownership",
        );
      }
      const original = expected.repairCheckouts?.find((item) => item.id === claimId);
      const sourceBranch = original && savedClaimSource(expected, original);
      if (
        !original || !["reserved", "fetching", "creating", "created"].includes(original.status) ||
        (original.status === "created" && !original.digest) ||
        live.state !== "open" ||
        live.repository.toLowerCase() !== original.repository.toLowerCase() ||
        live.number !== original.number ||
        live.baseBranch !== original.baseBranch ||
        live.draft !== (original.draft === true) ||
        live.headRepository?.toLowerCase() !== original.repository.toLowerCase() ||
        !sourceBranch?.branch || !sourceBranch.confirms(live.headBranch) ||
        !/^[0-9a-f]{40}$/i.test(live.head) ||
        (reason === "source-head-changed" && live.head === original.head) ||
        (reason === "repair-obsolete" && (live.head !== original.head ||
          original.status !== "created")) ||
        !/^[0-9a-f]{40}$/i.test(tip)
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The unused repair checkout reservation cannot be released",
        );
      }
      const key = assignmentKey(original.repository, original.number, "pr").toLowerCase();
      for (const entry of await listRuns(options)) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
        }
        if (
          entry.record.assignments.some((item) => {
            const targetsPr = isActiveForPr(item, original.repository, original.number) ||
              (ACTIVE_STATUSES.includes(item.status) && item.skill === "fix-pr" &&
                item.worktree === original.path);
            const matchesThisPr =
              (item.repository.toLowerCase() === original.repository.toLowerCase() &&
                (item.number === original.number && item.targetKind === "pr" ||
                  item.pullRequest?.number === original.number)) ||
              (item.skill === "fix-pr" && item.worktree === original.path);
            const possibleLaunch = matchesThisPr && (
              (item.prAction?.launchConsumed === true &&
                !["completed", "failed"].includes(item.status)) ||
              (item.continuation !== undefined &&
                item.continuation.outcome?.status !== "observed") ||
              item.handoffs.some((handoff) => !handoff.outcome)
            );
            return targetsPr || possibleLaunch;
          }) ||
          entry.record.repairCheckouts?.some((item) =>
            !["consumed", "cancelled"].includes(item.status) &&
            (item.path === original.path ||
              item.repository.toLowerCase() === original.repository.toLowerCase() &&
                item.number === original.number) &&
            (entry.runId !== runId || item.id !== claimId)
          ) ||
          hasPendingWriteForPr(entry.record, original.repository, original.number, original.head)
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The repair has competing ownership, a possible launch, or a pending write",
          );
        }
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await requireSameOwner(identity, call, options);
        const record = await readOwned(runId, identity, options, call);
        if (
          JSON.stringify(record) !== JSON.stringify(expected) ||
          record.recoveryPending !== undefined ||
          hasBlockingQuestion(record, key, []) ||
          record.recoveryReceiptHolds?.some((item) => item.key.toLowerCase() === key) ||
          hasPendingWriteForPr(record, original.repository, original.number, original.head) ||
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
        old.release = {
          reason,
          observedHead: live.head,
          observedBaseTip: tip,
          coordinatorSessionId: record.coordinator.sessionId,
          coordinatorGeneration: record.coordinator.generation,
          releasedAt: nowIso(options),
        };
        const tracked = record.pullRequests?.find((item) =>
          item.pullRequest.repository.toLowerCase() === original.repository.toLowerCase() &&
          item.pullRequest.number === original.number
        );
        if (tracked) {
          tracked.pullRequest = live;
          tracked.baseTip = tip;
          delete tracked.obstacle;
          delete tracked.approval;
        }
        if (reason === "repair-obsolete" && record.scope.kind !== "prs") {
          const link = savedLinksFor(record, original.repository, original.number)[0];
          if (link) {
            link.baseTip = tip;
            link.reportedBase = live.base;
          }
        }
        record.recoveryHolds = record.recoveryHolds?.filter((item) => item.toLowerCase() !== key);
        return await save(record, options);
      }, options);
    }, options);
  });
}

/** A worker can publish a PR before discovery has recorded a queue link. */
function observedIssueKeys(record: RunRecord, repository: string, number: number) {
  const keys = record.assignments.filter((item) =>
    item.targetKind !== "pr" && item.skill === "work-issue" && item.status === "completed" &&
    item.repository.toLowerCase() === repository.toLowerCase() &&
    item.pullRequest?.number === number && item.pullRequest.verifiedHead
  ).map((item) => item.key.toLowerCase());
  if (record.selectedIssueRefs) {
    const selected = new Set(record.selectedIssueRefs.map(issueKey));
    if (keys.some((key) => !selected.has(key))) return [];
  }
  return [...new Set(keys)].sort();
}

/** Recheck issue ownership while holding the same lock used to claim the PR. */
function mayClaimIssuePr(
  record: RunRecord,
  records: RunRecord[],
  repository: string,
  number: number,
  evidence: RepairCheckout | NonNullable<Assignment["prAction"]>,
) {
  const link = savedLink(record, repository, number);
  if (!link) {
    return !("linkedIssues" in evidence) &&
      record.assignments.some((item) =>
        item.targetKind !== "pr" && item.repository.toLowerCase() === repository.toLowerCase() &&
        item.pullRequest?.number === number
      );
  }
  if (link.unverified || !matchesLink(record, repository, number, evidence)) return false;
  if ("path" in evidence ? link.draft !== !!evidence.draft : !evidence.linkedIssues) return false;
  const issues = new Set(link.issues.map(issueKey));
  return !records.some((run) =>
    run.assignments.some((item) =>
      item.targetKind !== "pr" && ACTIVE_STATUSES.includes(item.status) &&
      issues.has(item.key.toLowerCase())
    )
  );
}

/** Compare the coordinator and saved target without invalidating unrelated queue progress. */
function requireSamePr(
  record: RunRecord,
  before: RunRecord,
  repository: string,
  number: number,
) {
  const target = (run: RunRecord) => [
    run.coordinator,
    savedLink(run, repository, number),
    run.pullRequests?.find(({ pullRequest: pr }) =>
      pr.number === number && pr.repository.toLowerCase() === repository.toLowerCase()
    ),
  ];
  if (spelled(target(record)) !== spelled(target(before))) {
    throw new DirectorRefusal("conflict", "The coordinator or saved PR target changed");
  }
}

export function prCheckouts(record: RunRecord, repository: string, number: number) {
  return record.repairCheckouts?.filter((claim) =>
    claim.number === number && claim.repository.toLowerCase() === repository.toLowerCase()
  ) ?? [];
}

/** The queue read can finish just before a competing issue or checkout is claimed. */
function requireLinkedOwnership(
  record: RunRecord,
  runs: RunRecord[],
  claim: RepairCheckout | Assignment,
) {
  const { repository, number } = claim;
  const link = savedLink(record, repository, number);
  const evidence = "path" in claim ? claim : claim.prAction!;
  if (!link && !("linkedIssues" in evidence)) return;
  const path = "path" in claim
    ? claim.path
    : claim.skill === "fix-pr"
    ? claim.prAction!.worktree
    : "";
  // An existing handoff pins its original links for recovery, not for a new launch.
  const selected = new Set(record.selectedIssueRefs?.map(issueKey));
  if (
    !link || !link.issues.every((issue) => selected.has(issueKey(issue))) ||
    !mayClaimIssuePr(record, runs, repository, number, evidence) ||
    runs.some((run) => run.runId !== record.runId && holdsRepair(run, { repository, number, path }))
  ) {
    throw new DirectorRefusal("conflict", "The linked PR reservation is no longer exclusive");
  }
}

function changePrReservation(
  before: RunRecord,
  attempt: RepairCheckout | Assignment,
  change: (record: RunRecord) => RunRecord | undefined,
  options: DirectorOptions,
  checkRelease = false,
) {
  if (!savedLink(before, attempt.repository, attempt.number)) {
    return checkRelease
      ? changeWorkerRun(before.runId, change, options)
      : changeRun(before.runId, change, true, options);
  }
  return withFileLock(ownershipLockPath(options), async () => {
    const runs = (await listRuns(options)).map((entry) => {
      if (!("record" in entry)) {
        throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
      }
      return entry.record;
    });
    return await changeRun(
      before.runId,
      (record) => {
        requireLinkedOwnership(record, runs, attempt);
        const next = change(record);
        return checkRelease && next ? reconcileAllowances(next, options, nowIso(options)) : next;
      },
      true,
      options,
    );
  }, options);
}

/** Claim an exact PR before any worktree creation, under the same lock as PR handoffs. */
export function reserveRepairCheckout(
  runId: string,
  claim: RepairCheckout,
  options: DirectorOptions = {},
  live?: LiveStarts,
  before?: RunRecord,
): Promise<RunRecord> {
  return refusing(async () => {
    if (claim.status !== "reserved" || claim.digest !== undefined || claim.assignmentOnly) {
      throw new DirectorRefusal("conflict", "An unstarted checkout claim is required");
    }
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      const records: RunRecord[] = [];
      for (const entry of await listRuns(options)) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
        }
        records.push(entry.record);
        if (holdsRepair(entry.record, claim)) {
          throw new DirectorRefusal("conflict", "The pull request already has active work");
        }
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        const record = await readOwned(runId, identity, options, call);
        const key = assignmentKey(claim.repository, claim.number, "pr");
        requireRecovered(record, key);
        if (before) requireSamePr(record, before, claim.repository, claim.number);
        await requireOldestQueued(record, claim.repository, claim.number, live, true);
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
            !savedClaimSource(record, claim).confirms(claim.headBranch) ||
            tracked.pullRequest.baseBranch !== claim.baseBranch || tracked.baseTip !== claim.baseTip
          ) {
            throw new DirectorRefusal("conflict", "The pull request changed or is outside the run");
          }
        } else if (
          !mayClaimIssuePr(record, records, claim.repository, claim.number, claim)
        ) {
          throw new DirectorRefusal("conflict", "The pull request is outside the run");
        }
        const issueLink = savedLink(record, claim.repository, claim.number);
        const linkedIssues = issueLink?.issues.map(issueKey).sort();
        if (
          claim.linkedIssues && JSON.stringify(claim.linkedIssues) !== JSON.stringify(linkedIssues)
        ) {
          throw new DirectorRefusal("conflict", "The issue selection changed before reservation");
        }
        let savedClaim = linkedIssues ? { ...claim, linkedIssues } : claim;
        if (record.scope.kind !== "prs" && !issueLink) {
          const keys = observedIssueKeys(record, claim.repository, claim.number);
          if (!keys.length) {
            throw new DirectorRefusal("conflict", "The repair has no verified issue assignment");
          }
          savedClaim = { ...claim, assignmentOnly: true, linkedIssues: keys };
        }
        return await save(
          { ...record, repairCheckouts: [...record.repairCheckouts ?? [], savedClaim] },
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
  expected?: { reserved: RunRecord; prior?: Assignment },
): Promise<RunRecord> {
  const original = expected?.reserved.repairCheckouts?.find((item) => item.id === id);
  const change = (record: RunRecord) => {
    const claim = record.repairCheckouts?.find((item) => item.id === id);
    if (expected) {
      if (
        !original || expected.reserved.runId !== runId ||
        spelled(record.coordinator) !== spelled(expected.reserved.coordinator) ||
        spelled(claim) !== spelled({ ...original, status: from })
      ) {
        throw new DirectorRefusal("conflict", "The repair checkout claim changed");
      }
    }
    // A changed target or pending decision can prevent work without preventing cleanup.
    if (expected && original && to !== "cancelled") {
      const key = assignmentKey(original.repository, original.number, "pr");
      requireRecovered(record, key);
      requireSamePr(record, expected.reserved, original.repository, original.number);
      if (
        hasBlockingQuestion(record, key, []) ||
        expected.prior && !record.assignments.some((a) => spelled(a) === spelled(expected.prior))
      ) throw new DirectorRefusal("conflict", "The repair checkout is no longer available");
    }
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
  };
  return expected && original && to !== "cancelled"
    ? changePrReservation(expected.reserved, original, change, options)
    : changeRun(runId, change, true, options);
}

export function claimPullRequestAction(
  runId: string,
  request: HandoffRequest,
  handoffId: string,
  options: DirectorOptions = {},
  live?: LiveStarts,
  before?: RunRecord,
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
      const allRuns = await listRuns(options);
      const runRecords: RunRecord[] = [];
      for (const run of allRuns) {
        if (!("record" in run)) {
          throw new DirectorRefusal("unreadable", "PR ownership is unreadable");
        }
        runRecords.push(run.record);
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
            checkout.path !== request.prAction!.worktree || checkout.sourceUnknown ||
            checkout.digest !== request.prAction!.worktreeDigest ||
            checkout.head !== request.prAction!.head ||
            checkout.baseTip !== request.prAction!.baseTip ||
            new ConfirmedSource(checkout.headBranch, request.prAction!.headBranch).conflicts ||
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
        requireNoQuestion(record, key);
        if (before) {
          const { repository, number } = request;
          requireSamePr(record, before, repository, number);
          if (
            spelled(prCheckouts(record, repository, number)) !==
              spelled(prCheckouts(before, repository, number))
          ) {
            throw new DirectorRefusal("conflict", "The repair checkout changed before handoff");
          }
        }
        if (request.skill === "pr-review") {
          await requireOldestQueued(record, request.repository, request.number, live);
        }
        const checkout = record.repairCheckouts?.find((item) =>
          item.repository.toLowerCase() === request.repository.toLowerCase() &&
          item.number === request.number && item.status === "created"
        );
        if (checkout && record.scope.kind !== "prs") {
          const links = savedLinksFor(record, request.repository, request.number);
          const keys = checkout.linkedIssues;
          // Missing links must never turn a linked or legacy claim into an assignment-only one.
          const matches = links.length === 0
            ? checkout.assignmentOnly && request.prAction!.linkedIssues === undefined &&
              spelled(keys) ===
                spelled(observedIssueKeys(record, request.repository, request.number))
            : links.length === 1 &&
              spelled(keys) === spelled(links[0].issues.map(issueKey).sort()) &&
              spelled(keys) === spelled(request.prAction!.linkedIssues);
          if (!keys?.length || !matches) {
            throw new DirectorRefusal(
              "conflict",
              "The original issue selection changed or is unavailable",
            );
          }
        }
        if (record.scope.kind === "prs") {
          const tracked = record.pullRequests?.find((item) =>
            item.pullRequest.repository.toLowerCase() === request.repository.toLowerCase() &&
            item.pullRequest.number === request.number
          );
          if (request.skill === "fix-pr" && !checkout) {
            await requireOldestQueued(record, request.repository, request.number, live);
          }
          if (
            !tracked || tracked.pullRequest.state !== "open" || tracked.obstacle ||
            tracked.pullRequest.head !== request.prAction!.head ||
            !new ConfirmedSource(request.prAction!.headBranch, checkout?.headBranch)
              .confirms(tracked.pullRequest.headBranch) ||
            tracked.pullRequest.baseBranch !== request.prAction!.baseBranch ||
            tracked.baseTip !== request.prAction!.baseTip
          ) {
            throw new DirectorRefusal("conflict", "The PR has moved or is outside the run");
          }
        } else if (
          !mayClaimIssuePr(
            record,
            runRecords,
            request.repository,
            request.number,
            request.prAction!,
          )
        ) {
          throw new DirectorRefusal("conflict", "The PR is not tracked by this run");
        }
        const reserved = await reserveTerminalAndAllowance({
          identity,
          record,
          runs: runRecords.map((item) => item.runId === runId ? record : item),
          assignment: { skill: request.skill, worker: request.worker, prAction: request.prAction },
          directReview: request.prAction?.directReview === true,
          requestMinimums: request.allowanceReservation?.minimums,
          exclude: { runId, key, onlyIntended: true },
          options,
        });
        const next = addHandoffIntent(
          record,
          {
            ...request,
            coordinatorGeneration: record.coordinator.generation,
            ...(reserved.terminalOrigin ? { terminalOrigin: reserved.terminalOrigin } : {}),
            ...(reserved.allowanceReservation
              ? { allowanceReservation: reserved.allowanceReservation }
              : {}),
          },
          handoffId,
          nowIso(options),
        );
        if (checkout) {
          const reservedClaim = next.repairCheckouts!.find((item) => item.id === checkout.id)!;
          reservedClaim.status = "consumed";
        }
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

function requirePendingPr(
  record: RunRecord,
  key: string,
  handoffId: string,
  before: RunRecord,
  failed = false,
) {
  // Report a recovery hold first on launch, but still let the same unstarted attempt fail.
  if (!failed) requireRecovered(record, key);
  const item = activeAssignment(record, key);
  const latest = item?.handoffs.at(-1);
  if (
    !item?.prAction || item.status !== "intended" || item.prAction.launchConsumed ||
    item.worker.sessionRef || item.endedReason || latest?.id !== handoffId ||
    latest.started || latest.launchRefusal || latest.outcome ||
    latest.coordinatorGeneration !== record.coordinator.generation ||
    spelled(record.coordinator) !== spelled(before.coordinator) ||
    spelled(item) !== spelled(activeAssignment(before, key))
  ) throw new DirectorRefusal("conflict", "The PR handoff is no longer pending");
  if (failed) return item;
  requireSamePr(record, before, item.repository, item.number);
  const checkouts = (run: RunRecord) => prCheckouts(run, item.repository, item.number);
  if (
    spelled(checkouts(record)) !== spelled(checkouts(before)) ||
    hasBlockingQuestion(record, key, [])
  ) {
    throw new DirectorRefusal("conflict", "The checkout or pending decisions changed");
  }
  return item;
}

/** Finish a preparation or fail only its own unstarted attempt, under the same run lock. */
export function finishPrPreparation(
  claim: { record: RunRecord; key: string; handoffId: string },
  failed: boolean,
  options: DirectorOptions,
) {
  const { record: before, key, handoffId } = claim;
  const change = (record: RunRecord) => {
    requirePendingPr(record, key, handoffId, before, failed);
    return failed
      ? recordHandoffOutcome(record, key, handoffId, { notStarted: true }, nowIso(options))
      : undefined;
  };
  return failed
    ? changeRun(before.runId, change, true, options)
    : changePrReservation(before, activeAssignment(before, key)!, change, options);
}

/** Refuse an obsolete review before the wrapper can bind. Never release a bound or held launch. */
export function refuseStaleReview(
  before: RunRecord,
  key: string,
  handoffId: string,
  reason: string,
  confirm: (attempt: Assignment) => Promise<boolean>,
  options: DirectorOptions,
) {
  return withFileLock(ownershipLockPath(options), () =>
    changeRun(
      before.runId,
      async (record) => {
        const item = requirePendingPr(record, key, handoffId, before);
        const handoff = item.handoffs.at(-1)!;
        if (
          spelled(record) !== spelled(before) || item.skill !== "pr-review" ||
          item.worker.tool !== "agy" || item.continuation || handoff.agyPrRoute ||
          item.prAction?.action !== "review" || !item.prAction.linkedIssues?.length ||
          hasBlockingQuestion(record, key, assignmentAllowances(item)) ||
          hasPendingWriteForPr(record, item.repository, item.number, item.prAction.head) ||
          record.reviewReceipts?.some((receipt) =>
            receipt.repository.toLowerCase() === item.repository.toLowerCase() &&
            receipt.number === item.number && receipt.head === item.prAction!.head
          )
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The pending review changed or has a pending write",
          );
        }
        const now = nowIso(options);
        const refused = recordLaunchRefusal(record, key, handoffId, {
          tool: "agy",
          reason,
          recordedAt: now,
          coordinatorGeneration: record.coordinator.generation,
        });
        // The process check needs the pre-start refusal. Publish neither record until it passes.
        if (!await confirm(structuredClone(activeAssignment(refused, key)!))) {
          throw new DirectorRefusal("conflict", "The unused review could not be verified");
        }
        return recordHandoffOutcome(refused, key, handoffId, { notStarted: true }, now);
      },
      true,
      { ...options, readUnder: before.coordinator },
    ), options);
}

/** Only one verified Director can bind the pending handoff to its live wrapper. */
export function bindAgyPrLaunch(
  before: RunRecord,
  key: string,
  handoffId: string,
  challengeDigest: string,
  options: DirectorOptions,
) {
  return changePrReservation(before, activeAssignment(before, key)!, (record) => {
    const item = requirePendingPr(record, key, handoffId, before);
    const handoff = item.handoffs.at(-1)!;
    if (item.worker.tool !== "agy" || handoff.agyPrRoute) {
      throw new DirectorRefusal("conflict", "This PR launch already has a launcher");
    }
    handoff.agyPrRoute = { pid: Deno.pid, parent: Deno.ppid, challengeDigest };
    return record;
  }, options);
}

/** Atomically consume the exact prepared Antigravity PR handoff immediately before launch. */
export function consumeAgyPrLaunch(
  runId: string,
  key: string,
  handoffId: string,
  model: string,
  expected: NonNullable<RunRecord["assignments"][number]["prAction"]>,
  options: DirectorOptions = {},
  before?: RunRecord,
): Promise<RunRecord> {
  return consumePrLaunch(runId, key, handoffId, "agy", model, expected, options, before);
}

type LaunchedAssignment = RunRecord["assignments"][number];
type LaunchedHandoff = LaunchedAssignment["handoffs"][number];

/**
 * Free a current launch that was refused before it started anything, so that it can be prepared once
 * more. A transfer took over earlier work, so it keeps that work and returns to its
 * last verified step without a place or an allowance. Only launching it again reserves them.
 */
function releaseUnusedLaunch(
  record: RunRecord,
  { key, repository, prAction }: LaunchedAssignment,
  handoffId: string,
  now: string,
): RunRecord {
  const next = structuredClone(record);
  const transfer = next.transferIntents?.find((item) =>
    item.nextHandoffId === handoffId && item.status === "launching"
  );
  if (transfer) {
    transfer.status = "verified";
    const handoff = activeAssignment(next, key)?.handoffs.at(-1);
    if (handoff) {
      delete handoff.cliLaunch;
      handoff.launchRetiredAt = now;
      if (handoff.allowanceReservation) handoff.allowanceReservation.releasedAt = now;
    }
    return next;
  }
  const checkout = next.repairCheckouts?.findLast((item) =>
    item.repository.toLowerCase() === repository.toLowerCase() &&
    item.path === prAction?.worktree
  );
  if (
    checkout?.status === "consumed" && checkout.head === prAction?.head &&
    checkout.baseTip === prAction.baseTip
  ) checkout.status = "created";
  return recordHandoffOutcome(next, key, handoffId, { notStarted: true }, now);
}

/** What the last look at a target found that the rest of its launch relies on. */
export interface LaunchEvidence {
  /** Newer readings of the run's pull requests, which decide what other reviews still hold. */
  readings?: PullRequestReading[];
  /** When the evidence ends. */
  validUntil?: string;
  /** Read again what may end at any time. It is asked for once the used launch was saved. */
  again?: () => Promise<LaunchEvidence>;
}

/** A refused target can still have verified observations that the rollback must retain. */
export class ObservedLaunchRefusal extends Error {
  constructor(readonly original: unknown, readonly readings: PullRequestReading[]) {
    super(original instanceof Error ? original.message : "The launch target was refused", {
      cause: original,
    });
  }
}

/** What a launch relies on outside its record. The locks are held, so none of these may take one. */
export interface LaunchChecks {
  /** Require that nobody works in the checkout, which means looking for processes. */
  idle?: () => Promise<void>;
  /** Compare the checkout. This comes after every slower check. */
  checkout?: () => Promise<void>;
}
export interface LaunchGate extends LaunchChecks {
  /** Read the live issue or pull request and the selection again, once the balances were read. */
  target?: (record: RunRecord) => Promise<LaunchEvidence | void>;
  /** Start the worker at once, before the locks are given up. */
  start?: (saved: RunRecord) => void;
}

const unclaimed = () =>
  new DirectorRefusal(
    "conflict",
    "The prepared turn no longer holds its allowance; prepare it again",
    "launch-stale",
  );

/**
 * Require that the latest handoff holds its reservation and matching claim whenever its work draws
 * on an allowance. A released pair is permitted only for a verified retry that still matches the
 * retired attempt.
 */
function requireSameClaim(
  record: RunRecord,
  key: string,
  { allowRetired = false }: { allowRetired?: boolean } = {},
): void {
  const assignment = activeAssignment(record, key), handoff = assignment?.handoffs.at(-1);
  if (!assignment || !handoff) throw unclaimed();
  const needed = assignmentAllowances(assignment, routedReviewer(record, assignment)) ?? [];
  if (!needed.length) return;
  const held = handoff.allowanceReservation;
  const released = reservationReleased(held);
  const retiredRetry = allowRetired && held?.releasedAt !== undefined && !held.releases?.length &&
    handoff.launchRetiredAt !== undefined && held.releasedAt === handoff.launchRetiredAt;
  if (
    !held || (released && !retiredRetry) ||
    handoff.allowanceClaim !== spellClaim(record, assignment, handoff) ||
    held.allowances.toSorted().join() !== needed.toSorted().join()
  ) throw unclaimed();
}

/**
 * Require that an attempt still holds what was claimed for exactly this work, worker and reviewer,
 * and that this is what the two of them draw on now.
 */
function requireClaim(
  record: RunRecord,
  assignment: LaunchedAssignment,
  attempt: Pick<
    LaunchedHandoff,
    "id" | "launchId" | "coordinatorGeneration" | "allowanceReservation" | "allowanceClaim"
  >,
): void {
  const needed = assignmentAllowances(assignment, routedReviewer(record, assignment)) ?? [];
  const held = attempt.allowanceReservation;
  if (
    !needed.length ||
    held && held.releasedAt === undefined &&
      attempt.allowanceClaim === spellClaim(record, assignment, attempt) &&
      held.allowances.toSorted().join() === needed.toSorted().join()
  ) return;
  throw unclaimed();
}

/**
 * Save that a prepared Codex launch was refused before it was used, so that its work can be prepared
 * again. Its command authenticated the request when it began, and a newer request does not change
 * that nothing started. A launch that was used, replaced or put on hold is left as it is, and so is
 * one that was prepared under another `generation`: its coordinator may have spawned a native worker.
 */
export function settleUnusedLaunch(
  runId: string,
  key: string,
  handoffId: string,
  worker: { model: string; effort?: string; launchId?: string; generation: number },
  options: DirectorOptions = {},
): Promise<void> {
  return refusing(() =>
    withFileLock(runPaths(runId, options).lock, async () => {
      const read = await readRun(runId, options);
      if (!("record" in read) || read.record.status === "complete") return;
      const { record } = read, item = activeAssignment(record, key), last = item?.handoffs.at(-1);
      const on = (keys?: string[]) =>
        keys?.some((held) => held.toLowerCase() === key.toLowerCase());
      if (
        !item || !last || item.status !== "intended" || item.worker.tool !== "codex" ||
        item.worker.model !== worker.model || item.worker.effort !== worker.effort ||
        last.id !== handoffId || last.launchId !== worker.launchId || last.cliLaunch ||
        last.coordinatorGeneration !== worker.generation ||
        last.started || last.outcome || last.launchRefusal || item.prAction?.launchConsumed ||
        on(record.recoveryHolds) || record.recoveryPending ||
        // A transfer that is not launching was released already, and keeps its work.
        record.transferIntents?.some((intent) =>
          intent.nextHandoffId === handoffId && intent.status !== "launching"
        )
      ) return;
      await save(releaseUnusedLaunch(record, item, handoffId, nowIso(options)), options);
    }, options)
  );
}

/** Refuse a rerouted or corrected issue once the decision that chose its worker has expired. */
function requireRoute(record: RunRecord, handoffId: string, options: DirectorOptions): void {
  const routed = record.routingIntents?.find((intent) => intent.handoffId === handoffId);
  const stale = record.staleIntents?.find((intent) => intent.handoffId === handoffId);
  if (!routed && !stale) return;
  const validUntil = Date.parse(routed?.capacityValidUntil ?? stale?.validUntil ?? "");
  if (Date.parse(nowIso(options)) < validUntil) return;
  throw new DirectorRefusal(
    "conflict",
    "The decision that chose this worker expired before it started",
    "launch-stale",
  );
}

/** Use up a prepared launch once, under the locks that also decide who owns the run. */
function consumeLaunch(
  runId: string,
  key: string,
  handoffId: string,
  name: string,
  isCurrent: (item: LaunchedAssignment, handoff: LaunchedHandoff, record: RunRecord) => boolean,
  consume: (item: LaunchedAssignment, handoff: LaunchedHandoff) => void,
  options: DirectorOptions = {},
  { target, idle, checkout, start }: LaunchGate = {},
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      const entries = await listRuns(options);
      if (entries.some((entry) => "unreadable" in entry)) {
        throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
      }
      const runs = entries.flatMap((entry) => "record" in entry ? [entry.record] : []);
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await requireSameOwner(identity, call, options);
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, key);
        const item = activeAssignment(record, key);
        const handoff = item?.handoffs.at(-1);
        if (
          !item || item.status !== "intended" || !handoff || handoff.id !== handoffId ||
          handoff.launchRefusal || handoff.cliLaunch || !isCurrent(item, handoff, record)
        ) {
          throw new DirectorRefusal(
            "conflict",
            `The prepared ${name} is stale or consumed`,
            "launch-stale",
          );
        }
        if (item.prAction) requireLinkedOwnership(record, runs, item);
        const transfer = record.transferIntents?.find((intent) =>
          intent.nextHandoffId === handoffId
        );
        if (transfer && transfer.status !== "launching") {
          throw new DirectorRefusal(
            "conflict",
            "The transfer must be checked and launched again",
            "launch-stale",
          );
        }
        const unused = structuredClone(record),
          releasable = !!transfer || item.worker.tool === "codex";
        let used = false;
        let observedReadings = false;
        /** Nothing was started, so the launch can be prepared or made again. */
        const refuse = async (error: unknown): Promise<never> => {
          if (releasable) {
            await save(releaseUnusedLaunch(unused, item, handoffId, nowIso(options)), options);
          } else if (used || observedReadings) await save(unused, options);
          throw error;
        };
        /** The last word on a launch. What it reads quickly comes after what it reads slowly. */
        const requireCurrent = async ({ approval, requirePlace }: typeof reserved) => {
          await idle?.();
          if (releasable) await requirePlace();
          await checkout?.();
          await requireSameOwner(identity, call, options);
          if (transfer) requireTransferEvidence(record, transfer, options);
          requireRoute(record, handoffId, options);
          if (releasable) requireUnexpired(approval, options);
        };
        const reserve = async () => {
          const reviewerOverride = routedReviewer(record, item);
          if (hasBlockingQuestion(record, key, assignmentAllowances(item, reviewerOverride))) {
            throw new DirectorRefusal("conflict", `${key} has a pending question`);
          }
          if (releasable) requireClaim(record, item, handoff);
          return await reserveTerminalAndAllowance({
            identity,
            record,
            runs: runs.map((run) => run.runId === runId ? record : run),
            assignment: item,
            usePlanBudget: record.scope.kind !== "prs",
            reviewerOverride,
            requestMinimums: handoff.allowanceReservation?.minimums,
            currentCapacity: releasable ? "all" : undefined,
            exclude: { runId, key, handoffId, onlyIntended: true },
            options,
          });
        };
        const reserved = await reserve().catch(refuse);
        /** Judge the rest of the launch by what was just read, and no longer than that holds. */
        const rely = (found: LaunchEvidence | void) => {
          const { approval } = reserved;
          if (found?.validUntil !== undefined) {
            approval.validUntil = Math.min(approval.validUntil, Date.parse(found.validUntil));
          }
          if (found?.readings) {
            const observedAt = nowIso(options);
            record.reviewQueue = { ...(record.reviewQueue as object), readings: found.readings };
            // A reading counts only up to when its run was saved.
            record.updatedAt = observedAt;
            unused.reviewQueue = { ...(unused.reviewQueue as object), readings: found.readings };
            unused.updatedAt = observedAt;
            observedReadings = true;
          }
          return found?.again;
        };
        // Reading the balances took time. The live target is remote, so it is read only here.
        const again = await (async () => {
          let found: LaunchEvidence | void;
          try {
            found = await target?.(record);
          } catch (error) {
            if (error instanceof ObservedLaunchRefusal) {
              rely({ readings: error.readings });
              throw error.original;
            }
            throw error;
          }
          const last = rely(found);
          await requireCurrent(reserved);
          return last;
        })().catch(refuse);
        handoff.terminalOrigin = reserved.terminalOrigin;
        handoff.allowanceReservation = reserved.allowanceReservation;
        bindClaim(record, key);
        consume(item, handoff);
        const saved = await save(record, options);
        used = true;
        // Saving takes time as well.
        await (async () => {
          rely(await again?.());
          await requireCurrent(reserved);
        })().catch(refuse);
        start?.(saved);
        return saved;
      }, options);
    }, options);
  });
}

export function consumePrLaunch(
  runId: string,
  key: string,
  handoffId: string,
  tool: "agy" | "claude-code" | "codex",
  model: string,
  expected: NonNullable<LaunchedAssignment["prAction"]>,
  options: DirectorOptions = {},
  /** The run as the caller judged it. */
  before?: RunRecord,
  gate?: LaunchGate,
): Promise<RunRecord> {
  return consumeLaunch(
    runId,
    key,
    handoffId,
    "PR launch",
    (item, _handoff, record) =>
      !!requirePendingPr(record, key, handoffId, before ?? record) &&
      item.worker.tool === tool && item.worker.model === model &&
      JSON.stringify(item.prAction) === JSON.stringify(expected),
    (item) => item.prAction!.launchConsumed = true,
    options,
    gate,
  );
}

/**
 * Use up the one CLI launch of a prepared Codex handoff, and save what recovery later compares: the
 * digest of its whole instruction and the folder that it runs in.
 */
export function consumeCodexLaunch(
  runId: string,
  key: string,
  handoffId: string,
  worker: { model: string; effort?: string; launchId?: string },
  launch: NonNullable<LaunchedHandoff["cliLaunch"]>,
  options: DirectorOptions = {},
  gate?: LaunchGate,
): Promise<RunRecord> {
  return consumeLaunch(
    runId,
    key,
    handoffId,
    "Codex launch",
    (item, handoff, record) =>
      item.worker.tool === "codex" && item.worker.model === worker.model &&
      item.worker.effort === worker.effort && !handoff.started && !handoff.outcome &&
      handoff.launchId === worker.launchId &&
      handoff.coordinatorGeneration === record.coordinator.generation &&
      (!item.prAction ||
        (!item.prAction.launchConsumed && item.prAction.promptDigest === launch.promptDigest)),
    (_item, handoff) => handoff.cliLaunch = launch,
    options,
    gate,
  );
}

/** Use up the one launch of a transfer to Antigravity, right before its wrapper starts the worker. */
export function consumeAgyTransfer(
  runId: string,
  key: string,
  handoffId: string,
  launch: NonNullable<LaunchedHandoff["cliLaunch"]>,
  { isCurrent, ...gate }: LaunchGate & { isCurrent: (record: RunRecord) => boolean },
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return consumeLaunch(
    runId,
    key,
    handoffId,
    "Antigravity transfer",
    (item, handoff, record) =>
      item.worker.tool === "agy" && !handoff.started && !handoff.outcome &&
      isCurrent(record),
    (_item, handoff) => handoff.cliLaunch = launch,
    options,
    gate,
  );
}

/**
 * The replacement of a transfer to Antigravity whose current launch started nothing. A launch is used
 * up under the locks before its worker starts, and one that ended can no longer be used.
 */
function unusedAgyTransfer(
  record: RunRecord,
  id: string,
  launchId: string | undefined,
): { item: LaunchedAssignment; handoffId: string } | undefined {
  const intent = record.transferIntents?.find((entry) => entry.id === id);
  const item = intent && activeAssignment(record, intent.assignment), last = item?.handoffs.at(-1);
  return intent?.status === "launching" && item?.worker.tool === "agy" &&
      item.status === "intended" && last?.id === intent.nextHandoffId && !!launchId &&
      last.launchId === launchId && !last.cliLaunch && !last.started &&
      !last.outcome
    ? { item, handoffId: last.id }
    : undefined;
}

/**
 * Save that a launch of a transfer to Antigravity was refused before it started. Its work stays
 * owned, and only a newly checked launch may start it. A launch that was used is left as it is.
 * Recovery gives the hold that it saw, and ends nothing once that hold or its coordinator is gone.
 */
export function refuseAgyTransfer(
  runId: string,
  id: string,
  launchId: string | undefined,
  options: DirectorOptions = {},
  held?: { key: string; generation: number },
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      const key = held?.key.toLowerCase();
      const last = held && activeAssignment(record, held.key)?.handoffs.at(-1);
      if (
        held &&
        (record.coordinator.generation !== held.generation || last?.launchId !== launchId ||
          !record.recoveryHolds?.some((item) => item.toLowerCase() === key))
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The recovery hold or its launch changed; read it again",
        );
      }
      const unused = unusedAgyTransfer(record, id, launchId);
      return unused && releaseUnusedLaunch(record, unused.item, unused.handoffId, nowIso(options));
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
  bound?: RunRecord,
): Promise<RunRecord> {
  const change = (record: RunRecord) => {
    requireRecovered(record, key);
    if (bound) {
      const item = requirePendingPr(record, key, handoffId, bound);
      const route = item.handoffs.at(-1)?.agyPrRoute;
      if (tool !== "agy" || route?.pid !== Deno.pid || route.parent !== Deno.ppid) {
        throw new DirectorRefusal("conflict", "The Antigravity launcher changed");
      }
    }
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
  };
  // Scope this exception to saving the refusal. Launch and recovery always use the strict reader.
  const refusalOptions = {
    ...options,
    readInvocation: options.readInvocation ??
      ((identity: CoordinatorIdentity) =>
        readDirectorInvocation(identity, options, "record-refusal")),
  };
  return bound
    ? changePrReservation(bound, activeAssignment(bound, key)!, change, refusalOptions, true)
    : changeWorkerRun(runId, change, refusalOptions);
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
  unusedSourceChange?: {
    live: import("./pull_requests.ts").PullRequest;
    observedBaseTip: string;
  },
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
        await requireSameOwner(identity, call, options);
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
          if (!("record" in entry)) continue;
          if (
            hasPendingWriteForPr(
              entry.record,
              latest.repository,
              latest.number,
              latest.prAction?.head,
            )
          ) {
            throw new DirectorRefusal(
              "conflict",
              "A pending write blocks releasing this pull request hold",
            );
          }
          if (entry.runId === runId) continue;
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
        const checked = await reconcileAllowances(record, options, nowIso(options));
        const next = recordPrFailedLaunchRecovery(checked, {
          key,
          handoffId,
          reason,
          now: nowIso(options),
          ...(unusedSourceChange
            ? {
              unusedRepairRelease: {
                observedHead: unusedSourceChange.live.head,
                observedBaseTip: unusedSourceChange.observedBaseTip,
              },
            }
            : {}),
        });
        if (unusedSourceChange) {
          const tracked = next.pullRequests?.find((item) =>
            item.pullRequest.repository.toLowerCase() === latest.repository.toLowerCase() &&
            item.pullRequest.number === latest.number
          );
          if (tracked) {
            tracked.pullRequest = unusedSourceChange.live;
            tracked.baseTip = unusedSourceChange.observedBaseTip;
            delete tracked.obstacle;
            delete tracked.approval;
          }
        }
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
  worktree?: string,
): Promise<RunRecord> {
  return recordWorkerStart(
    runId,
    key,
    handoffId,
    sessionRef,
    model,
    "agy",
    true,
    worktree,
    options,
  );
}

export function recordClaudePrStart(
  runId: string,
  key: string,
  handoffId: string,
  sessionRef: string,
  model: string,
  options: DirectorOptions = {},
  worktree?: string,
): Promise<RunRecord> {
  return recordWorkerStart(
    runId,
    key,
    handoffId,
    sessionRef,
    model,
    "claude-code",
    true,
    worktree,
    options,
  );
}

/** Attach a verified Antigravity conversation ID and checkout to a reserved issue/transfer handoff as soon as it starts. */
export function recordAgyWorkerStart(
  runId: string,
  key: string,
  handoffId: string,
  sessionRef: string,
  model: string,
  worktree?: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return recordWorkerStart(
    runId,
    key,
    handoffId,
    sessionRef,
    model,
    "agy",
    false,
    worktree,
    options,
  );
}

/** Save the session of a Codex CLI worker once its record shows the requested turn. */
export function recordCodexWorkerStart(
  runId: string,
  key: string,
  handoffId: string,
  sessionRef: string,
  model: string,
  pullRequest: boolean,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return recordWorkerStart(
    runId,
    key,
    handoffId,
    sessionRef,
    model,
    "codex",
    pullRequest,
    undefined,
    options,
  );
}

function recordWorkerStart(
  runId: string,
  key: string,
  handoffId: string,
  sessionRef: string,
  model: string,
  tool: "agy" | "claude-code" | "codex",
  requirePrAction: boolean,
  worktree: string | undefined,
  options: DirectorOptions,
): Promise<RunRecord> {
  return refusing(async () => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionRef)) {
      throw new DirectorRefusal("conflict", "The worker session identifier is invalid");
    }
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      for (const entry of await listRuns(options)) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "Worker session ownership is unreadable");
        }
        const duplicate = entry.record.assignments.some((item) =>
          ACTIVE_STATUSES.includes(item.status) &&
          !(entry.runId === runId && item.key.toLowerCase() === key.toLowerCase()) &&
          item.worker.tool === tool &&
          (item.worker.sessionRef === sessionRef ||
            item.handoffs.at(-1)?.started?.sessionRef === sessionRef ||
            item.handoffs.at(-1)?.outcome?.sessionRef === sessionRef)
        );
        if (duplicate) {
          throw new DirectorRefusal(
            "conflict",
            `Conversation ${sessionRef} is already owned by another active assignment`,
          );
        }
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while recording worker start",
          );
        }
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, key);
        const assignment = activeAssignment(record, key), handoff = assignment?.handoffs.at(-1);
        if (
          !assignment || assignment.worker.tool !== tool ||
          assignment.worker.model !== model || assignment.status !== "intended" ||
          (requirePrAction &&
            (assignment.targetKind !== "pr" || assignment.prAction?.launchConsumed !== true)) ||
          !handoff || handoff.id !== handoffId ||
          handoff.outcome || handoff.started || handoff.launchRefusal ||
          reservationReleased(handoff.allowanceReservation) ||
          (worktree !== undefined && !worktree.startsWith("/"))
        ) throw new DirectorRefusal("conflict", "The worker start is not current");
        handoff.started = {
          sessionRef,
          reportedModel: model,
          ...(worktree ? { worktree } : {}),
        };
        return await save(record, options);
      }, options);
    }, options);
  });
}

/** Record what the worker's own result showed after dispatch; see `recordHandoffOutcome`. */
export function recordOutcome(
  runId: string,
  key: string,
  handoffId: string,
  evidence: HandoffEvidence,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeWorkerRun(
    runId,
    (record) => recordHandoffOutcome(record, key, handoffId, evidence, nowIso(options)),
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
  /** The verified turn, when the CLI started this worker. */
  verifiedTurn?: string,
): Promise<RunRecord> {
  return changeWorkerRun(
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
      if (verifiedTurn) handoff.verifiedTurn = verifiedTurn;
      return record;
    },
    options,
  );
}

/** Record a blocked result and its question in one locked write. */
export async function recordOutcomeAndQuestion(
  runId: string,
  key: string,
  handoffId: string,
  evidence: HandoffEvidence,
  question: Omit<PendingQuestion, "answer"> | undefined,
  limit: UsageLimit | undefined,
  options: DirectorOptions = {},
  holdUncertain = false,
): Promise<RunRecord> {
  const add = question && await refusing(() => checkedQuestion(runId, question, options));
  return await changeWorkerRun(
    runId,
    (record) => {
      const next = recordHandoffOutcome(record, key, handoffId, evidence, nowIso(options));
      const withQuestion = add ? add(next) : next;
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
    options,
  );
}

/** Reserve one continuation under the shared ownership lock, rechecking origin and terminal places. */
export function claimContinuation(
  runId: string,
  key: string,
  options: DirectorOptions = {},
  repairTarget?: VerifiedRepairTarget,
  repairRecheck?: (
    record: RunRecord,
  ) => Promise<Awaited<ReturnType<typeof import("./stopped_repair.ts").verifyStoppedRepair>>>,
  currentCapacity?: "all",
): Promise<{ record: RunRecord; continuationId: string }> {
  return refusing(async () => {
    await reconcileWorkerAllowances(runId, options);
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    const continuationId = crypto.randomUUID();
    return await withFileLock(ownershipLockPath(options), async () => {
      const allRuns = await listRuns(options);
      const runRecords: RunRecord[] = [];
      for (const entry of allRuns) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
        }
        runRecords.push(entry.record);
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await requireSameOwner(identity, call, options);
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, key);
        const assignment = activeAssignment(record, key);
        if (!assignment) {
          throw new DirectorRefusal("conflict", `${key} has no verified active session`);
        }
        if (assignment.skill === "fix-pr" && assignment.prAction && repairRecheck) {
          const verified = await repairRecheck(record);
          if (
            JSON.stringify(assignment) !== JSON.stringify(verified.assignment) ||
            !assignment.pullRequest || !assignment.worktree || !assignment.worker.sessionRef
          ) {
            throw new DirectorRefusal("conflict", "The stopped repair assignment changed");
          }
          const action = assignment.prAction, handoff = assignment.handoffs.at(-1)!;
          const { pr, tip, checkout } = verified.target;
          const original = consumedCheckouts(
            record,
            assignment,
            reassignedRepairHead(record, assignment) ? "transferred" : "original",
          );
          if (original.length !== 1 || !pr.headBranch) {
            throw new DirectorRefusal("conflict", "The stopped repair checkout changed");
          }
          if (tip !== action.baseTip) {
            record.repairCheckouts!.push({
              ...original[0],
              id: crypto.randomUUID(),
              baseTip: tip,
              headBranch: pr.headBranch,
            });
          }
          if (handoff.verifiedTarget) {
            handoff.previousVerifiedTargets ??= [];
            handoff.previousVerifiedTargets.push(handoff.verifiedTarget);
          }
          action.baseTip = tip;
          assignment.pullRequest.baseTip = tip;
          assignment.pullRequest.baseBranch = pr.baseBranch;
          if (
            assignment.pullRequest.reportedBase && assignment.pullRequest.reportedBase !== pr.base
          ) {
            handoff.previousReportedBases ??= [];
            handoff.previousReportedBases.push(assignment.pullRequest.reportedBase);
          }
          assignment.pullRequest.reportedBase = pr.base;
          handoff.verifiedTarget = {
            runId,
            coordinatorSessionId: record.coordinator.sessionId,
            coordinatorGeneration: record.coordinator.generation,
            assignment: assignment.key,
            handoffId: handoff.id,
            workerTool: assignment.worker.tool,
            workerModel: assignment.worker.model,
            workerSession: assignment.worker.sessionRef,
            workerAuthor: verified.workerAuthor,
            repository: assignment.repository,
            number: assignment.pullRequest.number,
            branch: pr.headBranch,
            head: pr.head,
            baseBranch: pr.baseBranch,
            reportedBase: pr.base,
            baseTip: tip,
            worktree: assignment.worktree,
            checkoutBranch: `fix-pr/${assignment.pullRequest.number}`,
            localHead: checkout.head,
            verifiedAt: nowIso(options),
          };
          const tracked = record.pullRequests?.find((item) =>
            item.pullRequest.repository.toLowerCase() === assignment.repository.toLowerCase() &&
            item.pullRequest.number === assignment.pullRequest!.number
          );
          if (tracked) {
            tracked.pullRequest = pr;
            tracked.baseTip = tip;
            delete tracked.approval;
          }
        } else if (
          assignment.skill === "fix-pr" && assignment.prAction &&
          !assignment.continuation?.outcome?.attempted
        ) {
          const handoff = assignment.handoffs.at(-1);
          const saved = handoff?.verifiedTarget;
          if (
            !saved || !repairTarget || JSON.stringify(saved) !== JSON.stringify(repairTarget) ||
            saved.coordinatorSessionId !== record.coordinator.sessionId ||
            saved.coordinatorGeneration !== record.coordinator.generation ||
            saved.handoffId !== handoff?.id ||
            saved.workerSession !== assignment.worker.sessionRef ||
            saved.worktree !== assignment.worktree
          ) {
            throw new DirectorRefusal("conflict", "A current verified repair target is required");
          }
        } else if (assignment.skill === "fix-pr" && assignment.prAction) {
          throw new DirectorRefusal("conflict", "The stopped repair must be revalidated");
        }
        const reserved = await reserveTerminalAndAllowance({
          identity,
          record,
          runs: runRecords.map((item) => item.runId === runId ? record : item),
          assignment,
          usePlanBudget: record.scope.kind !== "prs",
          reviewerOverride: routedReviewer(record, assignment),
          currentCapacity,
          exclude: { runId, key, handoffId: assignment.handoffs.at(-1)?.id },
          continuing: assignment,
          options,
        });
        const next = beginContinuation(record, key, continuationId, nowIso(options), reserved);
        return { record: await save(next, options), continuationId };
      }, options);
    }, options);
  });
}

/** The last checks of a claimed continuation. The locks are held, so they may not take one. */
export interface ContinuationDelivery {
  /** Its provider balances are used again. Everything else is judged from what is saved now. */
  approval: CapacityApproval;
  /** Check the checkout and the pull request again, which can be slow. */
  checkout: () => Promise<void>;
  /** Check that the worker is still idle after the turn that was verified. */
  worker: () => Promise<void>;
  /** Compare the checkout and the session once more, after every slower check. */
  settled?: () => Promise<void>;
  /** Start the turn at once, before the locks are given up. */
  start?: () => void;
}

/** Save that a claimed continuation was never sent. What the worker held before it counts again. */
const neverSent = (
  record: RunRecord,
  key: string,
  continuationId: string,
  options: DirectorOptions,
): RunRecord =>
  observeContinuation(
    record,
    key,
    continuationId,
    { notStarted: true },
    true,
    undefined,
    nowIso(options),
  );

/**
 * Save that a claimed continuation was never sent, for the command that claimed it. A newer request
 * may own the run by now, which does not change that. One that has an end is left as it is.
 */
export function settleUnsentContinuation(
  runId: string,
  key: string,
  continuationId: string,
  options: DirectorOptions = {},
): Promise<void> {
  return refusing(() =>
    withFileLock(runPaths(runId, options).lock, async () => {
      const read = await readRun(runId, options);
      const pending = "record" in read
        ? activeAssignment(read.record, key)?.continuation
        : undefined;
      if (!("record" in read) || pending?.id !== continuationId || pending.outcome) return;
      await save(neverSent(read.record, key, continuationId, options), options);
    }, options)
  );
}

/**
 * Judge a claimed continuation under the ownership and run locks, leaving out its own claim. Nothing
 * was sent when it is refused, and that is saved before the locks are given up. With `attach` the
 * changed record is saved, and everything that saving could outlast is checked once more.
 */
async function judgeContinuation(
  runId: string,
  key: string,
  continuationId: string,
  options: DirectorOptions,
  delivery?: ContinuationDelivery,
  attach?: (record: RunRecord) => RunRecord,
): Promise<{ record: RunRecord; approval: CapacityApproval }> {
  let approval: CapacityApproval | undefined;
  const record = await refusing(async () => {
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    /** Returns the last check, which is made again after a save. */
    const judge = async (record: RunRecord): Promise<() => Promise<void>> => {
      requireRecovered(record, key);
      const assignment = activeAssignment(record, key), pending = assignment?.continuation;
      if (
        !assignment || assignment.status !== "dispatched" || pending?.id !== continuationId ||
        pending.withdrawal || pending.outcome ||
        pending.coordinatorGeneration !== record.coordinator.generation
      ) throw new DirectorRefusal("conflict", "The continuation is no longer current");
      const hold = continuationHold(record, assignment);
      if (hold) throw new DirectorRefusal("conflict", hold);
      const reviewerOverride = routedReviewer(record, assignment);
      requireClaim(record, assignment, pending);
      // Neither the checkout nor other live work waits for these locks, and checking either one takes
      // time. So the capacity is judged after the checkout was checked, and then it is checked again.
      await delivery?.checkout();
      const reading = delivery?.approval.reading;
      const runs = (await listRuns(options)).map((entry) => {
        if ("record" in entry) return entry.runId === runId ? record : entry.record;
        throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
      });
      const reserved = await reserveTerminalAndAllowance({
        identity,
        record,
        runs,
        assignment,
        usePlanBudget: record.scope.kind !== "prs",
        reviewerOverride,
        requestMinimums: pending.allowanceReservation?.minimums,
        currentCapacity: "all",
        exclude: { runId, key, handoffId: assignment.handoffs.at(-1)?.id, continuationId },
        reading: reading?.resetUnknown ? undefined : reading,
        options,
      });
      approval = reserved.approval;
      if (sameTerminalOrigin(pending.terminalOrigin, reserved.terminalOrigin) !== true) {
        throw new DirectorRefusal("conflict", "The reserved terminal changed or is missing");
      }
      await delivery?.checkout();
      return async () => {
        if (delivery) {
          await delivery.worker();
          await reserved.requirePlace();
          await delivery.settled?.();
        }
        await requireSameOwner(identity, call, options);
        requireUnexpired(reserved.approval, options);
      };
    };
    return await withFileLock(
      ownershipLockPath(options),
      () =>
        withFileLock(runPaths(runId, options).lock, async () => {
          await requireSameOwner(identity, call, options);
          const record = await readOwned(runId, identity, options, call);
          const unsent = structuredClone(record);
          try {
            const requireCurrent = await judge(record);
            await requireCurrent();
            delivery?.start?.();
            if (!attach) return record;
            const attached = await save(attach(record), options);
            await requireCurrent();
            return attached;
          } catch (error) {
            // Whoever asked for this may own the run no more, so its end is saved here. One that was
            // attached earlier may have been sent.
            const pending = activeAssignment(unsent, key)?.continuation;
            if (pending?.id === continuationId && !pending.outcome && !pending.native) {
              await save(neverSent(unsent, key, continuationId, options), options);
            }
            throw error;
          }
        }, options),
      options,
    );
  });
  return { record, approval: approval! };
}

/**
 * Check the capacity of a claimed continuation again, with new provider readings, after it was
 * prepared. That takes time, so `confirmContinuation` has the last word.
 */
export async function recheckContinuation(
  runId: string,
  key: string,
  continuationId: string,
  options: DirectorOptions = {},
): Promise<CapacityApproval> {
  return (await judgeContinuation(runId, key, continuationId, options)).approval;
}

/**
 * The last step before a continuation is sent. One that is not sent by `start` has to be sent without
 * reading or awaiting anything after this.
 */
export async function confirmContinuation(
  runId: string,
  key: string,
  continuationId: string,
  delivery: ContinuationDelivery,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return (await judgeContinuation(runId, key, continuationId, options, delivery)).record;
}

/** Attach external transcript delivery evidence to its already reserved continuation. */
export function recordExternalContinuation(
  runId: string,
  key: string,
  id: string,
  evidence: import("./external_receipt.ts").ExternalReceipt,
  digest: string,
  repairRefsDigest?: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, key);
      const assignment = activeAssignment(record, key), continuation = assignment?.continuation;
      const expectedDigest = assignment?.worktreeDigest ??
        (assignment?.skill === "fix-pr" ? assignment.prAction?.worktreeDigest : undefined);
      if (
        !assignment || !["claude-code", "agy", "codex"].includes(assignment.worker.tool) ||
        !continuation || continuation.id !== id || continuation.withdrawal ||
        continuation.outcome || continuation.external ||
        reservationReleased(continuation.allowanceReservation) ||
        assignment.worker.sessionRef !== evidence.sessionId ||
        !/^[a-f0-9]{64}$/i.test(digest) || expectedDigest !== digest ||
        (assignment.skill === "fix-pr"
          ? !repairRefsDigest || !/^[a-f0-9]{64}$/.test(repairRefsDigest)
          : repairRefsDigest !== undefined)
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The external continuation changed before preparation",
        );
      }
      continuation.external = {
        ...evidence,
        coordinatorSessionId: record.coordinator.sessionId,
        ...(repairRefsDigest ? { repairRefsDigest } : { worktreeDigest: digest }),
      };
      return record;
    },
    true,
    options,
  );
}

/** Durably bind pre-delivery launch metadata (launcher PID/startTime, token digest, checkout) before invoking the wrapper/provider. */
export function recordContinuationLaunch(
  runId: string,
  key: string,
  id: string,
  launch: Omit<ContinuationLaunchEvidence, "updatedAt">,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, key);
      const assignment = activeAssignment(record, key);
      const continuation = assignment?.continuation;
      if (
        !assignment || assignment.status !== "dispatched" ||
        assignment.worker.tool !== launch.tool || !assignment.worktree ||
        !continuation || continuation.id !== id || continuation.withdrawal ||
        continuation.outcome || continuation.launch ||
        (continuation.coordinatorGeneration !== undefined &&
          continuation.coordinatorGeneration !== record.coordinator.generation) ||
        !["reserved", "delivering"].includes(launch.state) ||
        !/^[a-f0-9]{64}$/i.test(launch.promptDigest) ||
        !/^[a-f0-9]{64}$/i.test(launch.worktreeDigest)
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The continuation launch evidence cannot be attached to this attempt",
        );
      }
      continuation.launch = {
        ...launch,
        updatedAt: nowIso(options),
      };
      return record;
    },
    true,
    options,
  );
}

/**
 * Atomically record the trusted launcher's final decision before returning ("refused") or before
 * handing control to the provider ("delivering"). Only transitions a live "reserved" attempt.
 */
export function transitionContinuationLaunch(
  runId: string,
  key: string,
  id: string,
  transition:
    | { state: "delivering"; expectedTokenDigest?: string; expectedTerminalOrigin?: TerminalOrigin }
    | {
      state: "refused";
      refusalCode: string;
      refusalReason?: string;
      expectedTokenDigest?: string;
    },
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    const execute = async () =>
      await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while recording launcher state",
          );
        }
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, key);
        const assignment = activeAssignment(record, key);
        const continuation = assignment?.continuation;
        const launch = continuation?.launch;
        if (
          !assignment || assignment.status !== "dispatched" || !continuation ||
          continuation.id !== id || continuation.withdrawal || continuation.outcome !== undefined ||
          !launch ||
          launch.state !== "reserved" ||
          (continuation.coordinatorGeneration !== undefined &&
            continuation.coordinatorGeneration !== record.coordinator.generation) ||
          (transition.expectedTokenDigest !== undefined &&
            launch.tokenDigest !== transition.expectedTokenDigest)
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The continuation launch reservation is not active",
          );
        }
        const now = nowIso(options);
        if (transition.state === "refused") {
          if (!/^[a-z0-9-]+$/.test(transition.refusalCode)) {
            throw new DirectorRefusal("conflict", "Invalid launcher refusal code");
          }
          continuation.launch = {
            ...launch,
            state: "refused",
            refusalCode: transition.refusalCode,
            ...(transition.refusalReason?.trim()
              ? { refusalReason: transition.refusalReason.trim() }
              : {}),
            updatedAt: now,
          };
        } else {
          if (hasBlockingQuestion(record, key, assignmentAllowances(assignment))) {
            throw new DirectorRefusal("conflict", "A pending question blocks continuation");
          }
          if (
            transition.expectedTerminalOrigin &&
            sameTerminalOrigin(continuation.terminalOrigin, transition.expectedTerminalOrigin) !==
              true
          ) throw new DirectorRefusal("conflict", "The saved continuation terminal changed");
          const terminalFailure = await savedTerminalFailure(continuation.terminalOrigin, options);
          if (terminalFailure) {
            options.reportTerminalFailure?.(terminalFailure);
            throw new DirectorRefusal("conflict", terminalFailure);
          }
          continuation.launch = {
            ...launch,
            state: "delivering",
            updatedAt: now,
          };
        }
        return await save(record, options);
      }, options);
    if (transition.state === "delivering") {
      return await withFileLock(ownershipLockPath(options), async () => {
        const entries = await listRuns(options);
        if (entries.some((entry) => "unreadable" in entry)) {
          throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
        }
        return await execute();
      }, options);
    }
    return await execute();
  });
}

/**
 * Resolve an unresolved issue continuation under both the cross-run ownership lock and run lock.
 * When `retry` is true and a pre-delivery refusal is proven, atomically reserves ONE successor
 * before releasing the locks so competing recoveries find that successor and never double-deliver.
 */
export function resolveIssueContinuation(
  runId: string,
  key: string,
  continuationId: string,
  evaluate: (
    record: RunRecord,
    runs: RunRecord[],
  ) => Promise<{
    decision: ContinuationRecoveryKind;
    evidenceSource: ContinuationEvidenceSource;
    reason: string;
    clearHold?: boolean;
    reserveSuccessor?: boolean;
    finished?: {
      turnStatus: "finished" | "blocked" | "failed";
      observableChange: boolean;
      observedEffort: string;
      observedUltracode: "on" | "off" | "unknown";
      worktreeDigest: string;
    };
  }>,
  options: DirectorOptions = {},
): Promise<{
  alreadyRecovered: boolean;
  record: RunRecord;
  decision: ContinuationRecoveryDecision;
  successorContinuationId?: string;
}> {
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
      const entries = await listRuns(options);
      if (entries.some((entry) => "unreadable" in entry)) {
        throw new DirectorRefusal("unreadable", "Issue ownership is unreadable");
      }
      const runs = entries.flatMap((entry) => "record" in entry ? [entry.record] : []);
      for (const other of runs) {
        if (other.runId === runId) continue;
        if (activeAssignment(other, key)) {
          throw new DirectorRefusal("conflict", `Another run (${other.runId}) owns ${key}`);
        }
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while waiting for the run lock",
          );
        }
        const record = await readOwned(runId, identity, options, call);
        if (record.recoveryPending !== undefined) {
          throw new DirectorRefusal(
            "conflict",
            "The run must finish restart reconciliation before recovering a continuation",
          );
        }
        const existingFinal = findFinalContinuationRecovery(record, key, continuationId);
        if (existingFinal) {
          return {
            alreadyRecovered: true,
            record,
            decision: existingFinal,
            ...(existingFinal.successorContinuationId
              ? { successorContinuationId: existingFinal.successorContinuationId }
              : {}),
          };
        }
        const refreshedRuns = runs.map((item) => item.runId === runId ? record : item);
        const assessed = await evaluate(structuredClone(record), structuredClone(refreshedRuns));
        const assignment = activeAssignment(record, key);
        if (!assignment) {
          throw new DirectorRefusal("conflict", `${key} has no active assignment in this run`);
        }
        let reserveMeta:
          | {
            successorId: string;
            terminalOrigin?: TerminalOrigin;
            allowanceReservation?: AllowanceReservation;
          }
          | undefined;
        if (assessed.decision === "refused-before-delivery" && assessed.reserveSuccessor) {
          const reserved = await reserveTerminalAndAllowance({
            identity,
            record,
            runs: refreshedRuns,
            assignment,
            usePlanBudget: record.scope.kind !== "prs",
            exclude: {
              runId,
              key,
              handoffId: assignment.handoffs.at(-1)?.id,
              continuationId,
            },
            options,
          });
          reserveMeta = {
            successorId: crypto.randomUUID(),
            ...reserved,
          };
        }
        const next = recordContinuationRecovery(record, {
          key,
          continuationId,
          decision: assessed.decision,
          evidenceSource: assessed.evidenceSource,
          reason: assessed.reason,
          now: nowIso(options),
          clearHold: assessed.clearHold,
          finished: assessed.finished,
          reserveSuccessor: reserveMeta,
        });
        const saved = await save(
          await reconcileAllowances(next, options, nowIso(options)),
          options,
        );
        const decision = saved.continuationRecoveryDecisions!.at(-1)!;
        return {
          alreadyRecovered: false,
          record: saved,
          decision,
          ...(reserveMeta ? { successorContinuationId: reserveMeta.successorId } : {}),
        };
      }, options);
    }, options);
  });
}

/** Confirm a native follow-up and attach it to its reserved continuation in the same step. */
export async function recordNativeContinuation(
  runId: string,
  key: string,
  id: string,
  evidence: NonNullable<NonNullable<RunRecord["assignments"][number]["continuation"]>["native"]>,
  delivery: ContinuationDelivery,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  const attach = (record: RunRecord) => {
    const assignment = activeAssignment(record, key), continuation = assignment?.continuation;
    if (
      !assignment || assignment.worker.tool !== "codex" || !continuation ||
      continuation.id !== id || continuation.withdrawal || continuation.outcome ||
      continuation.native ||
      reservationReleased(continuation.allowanceReservation) ||
      continuation.coordinatorGeneration !== record.coordinator.generation ||
      evidence.read !== undefined || evidence.delivery !== undefined ||
      assignment.worker.sessionRef !== evidence.sessionId ||
      assignment.worktreeDigest !== evidence.worktreeDigest ||
      record.coordinator.sessionId !== evidence.coordinatorSessionId
    ) {
      throw new DirectorRefusal("conflict", "The native continuation changed before preparation");
    }
    continuation.native = evidence;
    return record;
  };
  return (await judgeContinuation(runId, key, id, options, delivery, attach)).record;
}

/** Atomically record a Codex worker's verified read under the ownership and run locks. */
export function recordNativeContinuationRead(
  runId: string,
  key: string,
  id: string,
  worker: CodexWorkerIdentity,
  recheck: (
    record: RunRecord,
    currentWorker: CodexWorkerIdentity,
    allRuns: RunRecord[],
  ) => Promise<Omit<NativeContinuationRead, "recordedAt">>,
  options: DirectorOptions = {},
): Promise<{ record: RunRecord; read: NativeContinuationRead }> {
  return refusing(() =>
    withFileLock(ownershipLockPath(options), async () => {
      const entries = await listRuns(options);
      const allRuns: RunRecord[] = [];
      for (const entry of entries) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
        }
        allRuns.push(entry.record);
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        const currentWorker = await verifyCodexWorker(options);
        if (!sameWorkerTurn(worker, currentWorker)) {
          throw new DirectorRefusal(
            "conflict",
            "The worker identity or active turn changed while waiting for the lock",
          );
        }
        const saved = await readRun(runId, options);
        if (!("record" in saved)) {
          throw new DirectorRefusal(
            "missing" in saved ? "missing" : "unreadable",
            "missing" in saved
              ? `Run ${runId} does not exist`
              : `Run ${runId} cannot be read: ${saved.unreadable}`,
          );
        }
        if (saved.record.status !== "active") {
          throw new DirectorRefusal("conflict", `Run ${runId} is not active`);
        }
        requireRecovered(saved.record, key);
        const readEvidence = await recheck(saved.record, currentWorker, allRuns);
        const next = recordNativeRead(
          saved.record,
          key,
          id,
          readEvidence,
          nowIso(options),
        );
        const persisted = await save(next, options);
        const read = activeAssignment(persisted, key)?.continuation?.native?.read;
        if (!read) {
          throw new DirectorRefusal("conflict", "The worker read could not be verified after save");
        }
        return { record: persisted, read };
      }, options);
    }, options)
  );
}

export async function recordContinuation(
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
  receiptExpected?: string,
  recheckNativeReceipt?: () => Promise<NativeDelivery | undefined>,
): Promise<RunRecord> {
  const add = question && await refusing(() => checkedQuestion(runId, question, options));
  return await changeWorkerRun(
    runId,
    async (current) => {
      if (receiptExpected !== undefined && JSON.stringify(current) !== receiptExpected) {
        throw new DirectorRefusal(
          "conflict",
          "The continuation changed during receipt observation",
        );
      }
      const delivery = await recheckNativeReceipt?.();
      const pending = activeAssignment(current, key);
      if (
        pending?.continuation?.native &&
        (!delivery || !receiptExpected ||
          delivery.observedGeneration !== current.coordinator.generation)
      ) {
        throw new DirectorRefusal(
          "conflict",
          pending.skill === "fix-pr"
            ? "The native repair delivery has not been verified"
            : "The native issue delivery has not been verified",
        );
      }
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
      if (delivery && assignment?.continuation?.native) {
        assignment.continuation.native.delivery = delivery;
      }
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
      const withQuestion = add ? add(verified) : verified;
      const receiptHold = receiptExpected !== undefined &&
        withQuestion.recoveryReceiptHolds?.find((item) =>
          item.key.toLowerCase() === key.toLowerCase() &&
          item.continuationId === continuationId &&
          item.coordinatorSessionId === withQuestion.coordinator.sessionId &&
          item.coordinatorGeneration === withQuestion.coordinator.generation
        );
      if (
        receiptHold &&
        activeAssignment(withQuestion, key)?.continuation?.outcome?.status === "observed" &&
        !question && !limit && !evidence.noticeReason
      ) {
        withQuestion.recoveryHolds = withQuestion.recoveryHolds?.filter((item) =>
          item.toLowerCase() !== key.toLowerCase()
        );
        withQuestion.recoveryReceiptHolds = withQuestion.recoveryReceiptHolds?.filter((item) =>
          item !== receiptHold
        );
      }
      return limit ? addUsageLimit(withQuestion, limit) : withQuestion;
    },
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
      requireSameHands(current, record.coordinator);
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
  return changeRun(
    runId,
    (record) => {
      requireSameClaim(record, intent.assignment);
      return addRoutingIntent(record, intent);
    },
    true,
    options,
  );
}

/** Save a route that is about to start its worker, unless its decision expires before or meanwhile. */
async function saveRoute(
  before: RunRecord,
  next: RunRecord,
  handoffId: string,
  options: DirectorOptions,
  recheck?: (saved: RunRecord) => Promise<void>,
): Promise<RunRecord> {
  requireRoute(next, handoffId, options);
  const saved = await save(next, options);
  try {
    requireRoute(next, handoffId, options);
    await recheck?.(saved);
  } catch (error) {
    await save(before, options);
    throw error;
  }
  return saved;
}

export function recordStaleTransition(
  runId: string,
  intent: StaleIntent,
  from?: "intended" | "verified",
  options: DirectorOptions = {},
  /** Until when the triage behind a launch is current. */
  validUntil?: string,
): Promise<RunRecord> {
  if (intent.status !== "launching") {
    return changeRun(runId, (record) => transitionStale(record, intent, from), true, options);
  }
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      const allRuns = await listRuns(options);
      const runRecords: RunRecord[] = [];
      for (const entry of allRuns) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
        }
        runRecords.push(entry.record);
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, intent.assignment);
        const assignment = activeAssignment(record, intent.assignment);
        const claimed = assignment?.handoffs.at(-1);
        if (!assignment || !claimed) {
          throw new DirectorRefusal("conflict", "The assignment is unavailable");
        }
        requireClaim(record, assignment, claimed);
        const reserved = await reserveTerminalAndAllowance({
          identity,
          record,
          runs: runRecords.map((item) => item.runId === runId ? record : item),
          assignment,
          usePlanBudget: true,
          exclude: {
            runId,
            key: intent.assignment,
            handoffId: intent.handoffId,
            onlyIntended: true,
          },
          options,
        });
        const next = transitionStale(record, intent, from);
        const handoff = activeAssignment(next, intent.assignment)?.handoffs.at(-1);
        if (handoff) {
          handoff.coordinatorGeneration = next.coordinator.generation;
          if (reserved.terminalOrigin) handoff.terminalOrigin = reserved.terminalOrigin;
          if (reserved.allowanceReservation) {
            handoff.allowanceReservation = reserved.allowanceReservation;
          }
        }
        bindClaim(next, intent.assignment);
        const saved = next.staleIntents!.find((item) => item.id === intent.id)!;
        if (validUntil !== undefined) saved.validUntil = validUntil;
        return await saveRoute(record, next, intent.handoffId, options);
      }, options);
    }, options);
  });
}

export function recordRoutingReadback(
  runId: string,
  expected: RoutingIntent,
  readback: () => Promise<void>,
  options: DirectorOptions = {},
  report?: Pick<TransferSizing, "sourceRef" | "observedAt" | "validUntil">,
): Promise<RunRecord> {
  return changeRun(
    runId,
    async (record) => {
      requireRecovered(record, expected.assignment);
      const current = record.routingIntents?.find((item) => item.id === expected.id);
      if (JSON.stringify(current) !== JSON.stringify(expected)) {
        throw new DirectorRefusal(
          "conflict",
          "The fallback route changed before readback",
        );
      }
      requireSameClaim(record, expected.assignment);
      // Verify the exact active handoff before the external edit. A failed write or
      // readback leaves the persisted intent pending for recovery.
      const next = verifyRoutingIntent(record, expected.id);
      if (report) {
        const verified = next.routingIntents!.find((item) => item.id === expected.id)!;
        verified.capacitySourceRef = report.sourceRef;
        verified.capacityObservedAt = report.observedAt;
        verified.capacityValidUntil = report.validUntil;
      }
      await readback();
      return next;
    },
    true,
    options,
  );
}

export function claimRoutingLaunch(
  runId: string,
  id: string,
  options: DirectorOptions = {},
  /** The report that the launch was just judged by. */
  report?: Pick<TransferSizing, "sourceRef" | "observedAt" | "validUntil" | "endUnknown">,
  /** Recheck any skipped allowance with an unknown reset time after saving the launch. */
  recheck?: (saved: RunRecord) => Promise<void>,
): Promise<RunRecord> {
  return refusing(async () => {
    if (report?.endUnknown && !recheck) {
      throw new DirectorRefusal(
        "conflict",
        "Skipped allowance with unknown reset time must be rechecked after saving",
      );
    }
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      const allRuns = await listRuns(options);
      const runRecords: RunRecord[] = [];
      for (const entry of allRuns) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
        }
        runRecords.push(entry.record);
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        const record = await readOwned(runId, identity, options, call);
        const intent = record.routingIntents?.find((item) => item.id === id);
        requireRecovered(record, intent?.assignment);
        const assignment = intent ? activeAssignment(record, intent.assignment) : undefined;
        if (!intent || intent.status !== "verified" || !assignment) {
          throw new DirectorRefusal("conflict", "Verified route is no longer available");
        }
        const expectedWorker = intent.workerLabel === "Neon"
          ? { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" }
          : { tool: "codex" as const, model: "gpt-6.1-terra", effort: "xhigh" };
        const runs = runRecords.map((item) => item.runId === runId ? record : item);
        const exclude = verifyPendingReservation({
          runs,
          runId,
          coordinatorSessionId: identity.sessionId,
          claim: {
            runId,
            key: intent.assignment,
            handoffId: intent.handoffId,
            routeId: id,
            worker: expectedWorker,
            reviewer: intent.reviewer,
          },
          expectedMinimums: options.allowanceMinimums ?? savedPlanMinimums(record),
        });
        requireClaim(record, assignment, assignment.handoffs.at(-1)!);
        const reserved = await reserveTerminalAndAllowance({
          identity,
          record,
          runs,
          assignment,
          usePlanBudget: true,
          reviewerOverride: intent.reviewer,
          currentCapacity: "all",
          exclude,
          options,
        });
        const next = launchRoutingIntent(record, id);
        const handoff = activeAssignment(next, intent.assignment)?.handoffs.at(-1);
        if (handoff) {
          handoff.coordinatorGeneration = next.coordinator.generation;
          if (reserved.terminalOrigin) handoff.terminalOrigin = reserved.terminalOrigin;
          if (reserved.allowanceReservation) {
            handoff.allowanceReservation = reserved.allowanceReservation;
          }
        }
        bindClaim(next, intent.assignment);
        const saved = next.routingIntents!.find((item) => item.id === id)!;
        if (report) {
          saved.capacitySourceRef = report.sourceRef;
          saved.capacityObservedAt = report.observedAt;
          saved.capacityValidUntil = report.validUntil;
        }
        return await saveRoute(record, next, intent.handoffId, options, recheck);
      }, options);
    }, options);
  });
}

/** The evidence that chose and sized a transfer. The route and the assessment expire separately. */
export interface TransferSizing {
  minimums?: Partial<Record<DirectorAllowance, number>>;
  assessment?: { saved: string; validUntil: string };
  sourceRef: string;
  observedAt: string;
  validUntil: string;
  endUnknown?: boolean;
  /** Recheck any skipped allowance with an unknown reset time after saving the launch. */
  recheck?: (saved: RunRecord) => Promise<void>;
}

/** Bind a pending transfer to the evidence that its current step relies on. */
function bindTransfer(
  intent: TransferIntent,
  { sourceRef, observedAt, validUntil, assessment }: TransferSizing,
): void {
  intent.capacitySourceRef = sourceRef;
  intent.capacityObservedAt = observedAt;
  intent.capacityValidUntil =
    assessment && Date.parse(assessment.validUntil) < Date.parse(validUntil)
      ? assessment.validUntil
      : validUntil;
  if (assessment) intent.assessment = assessment.saved;
  else delete intent.assessment;
}

/** The balances that a transfer's reservation was judged by can expire before its other evidence. */
function limitTransfer(intent: TransferIntent, { validUntil }: CapacityApproval): void {
  if (validUntil < Date.parse(intent.capacityValidUntil)) {
    intent.capacityValidUntil = new Date(validUntil).toISOString();
  }
}

/**
 * Refuse a transfer whose evidence expired, or whose assessment was replaced since it was read. A
 * reassignment that Josh ordered is verified by its own checks instead.
 */
export function requireTransferEvidence(
  record: RunRecord,
  intent: TransferIntent,
  options: DirectorOptions = {},
): void {
  if (intent.repairReassignment) return;
  if (
    !(Date.parse(nowIso(options)) < Date.parse(intent.capacityValidUntil)) ||
    (intent.assessment !== undefined &&
      JSON.stringify(record.transferAssessment) !== intent.assessment)
  ) {
    throw new DirectorRefusal("conflict", "The transfer assessment changed or expired");
  }
}

/** Atomically retain the previous worker and reserve its replacement under ownership lock. */
export function recordTransferIntent(
  runId: string,
  request: HandoffRequest,
  intent: TransferIntent,
  options: DirectorOptions = {},
  recheckReassignment?: () => Promise<void>,
  sizing?: TransferSizing,
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    if (sizing) bindTransfer(intent, sizing);
    return await withFileLock(ownershipLockPath(options), async () => {
      const allRuns = await listRuns(options);
      const runRecords: RunRecord[] = [];
      for (const entry of allRuns) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
        }
        runRecords.push(entry.record);
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        const record = await readOwned(runId, identity, options, call);
        requireRecovered(record, intent.assignment);
        if (intent.repairReassignment) {
          if (!recheckReassignment) {
            throw new DirectorRefusal(
              "conflict",
              "Reassignment evidence must be rechecked under the ownership lock",
            );
          }
          await recheckReassignment();
        }
        const reserved = await reserveTerminalAndAllowance({
          identity,
          record,
          runs: runRecords.map((item) => item.runId === runId ? record : item),
          assignment: { skill: request.skill, worker: request.worker, prAction: request.prAction },
          usePlanBudget: record.scope.kind !== "prs",
          reviewerOverride: intent.reviewer,
          currentCapacity: intent.repairReassignment ? "all" : undefined,
          requestMinimums: request.allowanceReservation?.minimums,
          exclude: { runId, key: intent.assignment, handoffId: intent.previousHandoffId },
          options,
        });
        limitTransfer(intent, reserved.approval);
        requireTransferEvidence(record, intent, options);
        const next = addTransferIntent(
          record,
          {
            ...request,
            coordinatorGeneration: record.coordinator.generation,
            ...(reserved.terminalOrigin ? { terminalOrigin: reserved.terminalOrigin } : {}),
            ...(reserved.allowanceReservation
              ? { allowanceReservation: reserved.allowanceReservation }
              : {}),
          },
          intent,
          nowIso(options),
        );
        return await save(next, options);
      }, options);
    }, options);
  });
}

/** The change that a transfer step makes outside the run. The locks are held, so it takes none. */
export interface TransferEdit {
  /** Read the target again. Returns the edit that it still needs, which also verifies the result. */
  prepare: () => Promise<(() => Promise<void>) | undefined>;
}

/**
 * Take the next step of a transfer under both locks, so that no takeover, question or assessment can
 * come between its checks and its effects: the current owner, the pending handoff, the newest
 * assessment and a reservation of what that one asks for. An `edit` is made after all of them.
 */
export function advanceTransferIntent(
  runId: string,
  id: string,
  from: "intended" | "verified",
  to: "verified" | "launching",
  options: DirectorOptions = {},
  recheckReassignment?: () => Promise<void>,
  sizing?: TransferSizing,
  edit?: TransferEdit,
  /** The earlier worker and its checkout, checked again before an edit and before a launch. */
  { idle, checkout }: LaunchChecks = {},
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options);
    const call = await invocation(identity, options);
    return await withFileLock(ownershipLockPath(options), async () => {
      const allRuns = await listRuns(options);
      const runRecords: RunRecord[] = [];
      for (const entry of allRuns) {
        if (!("record" in entry)) {
          throw new DirectorRefusal("unreadable", "Workstream ownership is unreadable");
        }
        runRecords.push(entry.record);
      }
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await requireSameOwner(identity, call, options);
        const record = await readOwned(runId, identity, options, call);
        let next = structuredClone(record);
        const intent = next.transferIntents?.find((item) => item.id === id);
        if (!intent || intent.status !== from) {
          throw new DirectorRefusal("conflict", "Transfer transition is not current");
        }
        requireRecovered(record, intent.assignment);
        const assignment = activeAssignment(record, intent.assignment)!;
        if (
          hasBlockingQuestion(
            record,
            intent.assignment,
            assignmentAllowances(assignment, intent.reviewer),
          )
        ) {
          throw new DirectorRefusal("conflict", `${intent.assignment} has a pending question`);
        }
        if (intent.repairReassignment) {
          if (to === "verified") {
            throw new DirectorRefusal(
              "conflict",
              "Use the reassignment verification under the ownership lock",
            );
          }
          if (!recheckReassignment) {
            throw new DirectorRefusal(
              "conflict",
              "Reassignment evidence must be rechecked before launch",
            );
          }
          await recheckReassignment();
        }
        if (sizing) bindTransfer(intent, sizing);
        if (to === "launching" && sizing?.endUnknown && !sizing.recheck) {
          throw new DirectorRefusal(
            "conflict",
            "Skipped allowance with unknown reset time must be rechecked after saving",
          );
        }
        requireSameClaim(record, intent.assignment, {
          allowRetired: from === "verified" && to === "launching",
        });
        const reserved = await reserveTerminalAndAllowance({
          identity,
          record,
          runs: runRecords.map((item) => item.runId === runId ? record : item),
          assignment,
          usePlanBudget: record.scope.kind !== "prs",
          reviewerOverride: intent.reviewer,
          currentCapacity: intent.repairReassignment ? "all" : undefined,
          allowRetired: from === "verified" && to === "launching",
          // The transfer's own assessment sizes it, not the run's plan for other work.
          requestMinimums: sizing?.minimums ??
            assignment.handoffs.at(-1)?.allowanceReservation?.minimums,
          exclude: {
            runId,
            key: intent.assignment,
            handoffId: intent.nextHandoffId,
            onlyIntended: true,
          },
          options,
        });
        limitTransfer(intent, reserved.approval);
        // Nothing is saved for evidence that already ended. The slow reads below come before the edit.
        const current = async () => {
          await idle?.();
          await reserved.requirePlace();
          await checkout?.();
          await requireSameOwner(identity, call, options);
          requireTransferEvidence(record, intent, options);
          requireUnexpired(reserved.approval, options);
        };
        const reserve = (target: RunRecord) => {
          const handoff = activeAssignment(target, intent.assignment)!.handoffs.at(-1)!;
          handoff.coordinatorGeneration = target.coordinator.generation;
          delete handoff.launchRetiredAt;
          if (reserved.terminalOrigin) handoff.terminalOrigin = reserved.terminalOrigin;
          if (reserved.allowanceReservation) {
            handoff.allowanceReservation = reserved.allowanceReservation;
          }
          if (target === next && to === "launching") handoff.launchId = crypto.randomUUID();
          bindClaim(target, intent.assignment);
        };
        reserve(next);
        // A verified retry must first renew its exact retired reservation, then transition.
        next = advanceTransfer(next, id, from, to);
        const apply = await edit?.prepare();
        await current();
        if (apply) {
          // An interrupted edit may still have been made, so its share is held before it starts, with
          // the evidence for that share.
          const pending = structuredClone(record);
          reserve(pending);
          Object.assign(pending.transferIntents!.find((item) => item.id === id)!, intent, {
            status: from,
          });
          await save(pending, options);
          try {
            await current();
          } catch (error) {
            // The edit certainly did not start, so the earlier claim stands.
            await save(record, options);
            throw error;
          }
          await apply();
        }
        const saved = await save(next, options);
        try {
          // Saving takes time as well, and nothing may start on evidence that ended meanwhile.
          if (to === "launching") {
            await current();
            await sizing?.recheck?.(saved);
          }
        } catch (error) {
          await save(
            releaseUnusedLaunch(next, assignment, intent.nextHandoffId, nowIso(options)),
            options,
          );
          throw error;
        }
        return saved;
      }, options);
    }, options);
  });
}

/** Verify a pending explicit reassignment while all repair ownership is locked. */
export function verifyReassignmentIntent(
  runId: string,
  id: string,
  recheck: () => Promise<void | { baseTip?: string }>,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return refusing(async () => {
    const identity = await verifyCoordinator(options), call = await invocation(identity, options);
    return await withFileLock(
      ownershipLockPath(options),
      () =>
        withFileLock(runPaths(runId, options).lock, async () => {
          await recheckIdentity(identity, options);
          const record = await readOwned(runId, identity, options, call);
          const intent = record.transferIntents?.find((item) => item.id === id);
          requireRecovered(record, intent?.assignment);
          if (!intent?.repairReassignment || !["intended", "verified"].includes(intent.status)) {
            throw new DirectorRefusal("conflict", "The pending reassignment is unavailable");
          }
          const evidence = await recheck();
          const updated = evidence?.baseTip
            ? advanceReassignmentBase(record, id, evidence.baseTip)
            : record;
          if (intent.status === "verified") {
            return updated === record ? record : await save(updated, options);
          }
          return await save(advanceTransfer(updated, id, "intended", "verified"), options);
        }, options),
    );
  });
}

/** Verify the replacement identity and complete its transfer in the same locked write. */
export async function recordTransferOutcome(
  runId: string,
  id: string,
  key: string,
  handoffId: string,
  evidence: HandoffEvidence,
  question: Omit<PendingQuestion, "answer"> | undefined,
  options: DirectorOptions = {},
  /** Which launch ended this way. An earlier one says nothing about the current one. */
  launchId?: string,
): Promise<RunRecord> {
  const add = question && await refusing(() => checkedQuestion(runId, question, options));
  return await changeWorkerRun(
    runId,
    (record) => {
      const intent = record.transferIntents?.find((item) => item.id === id);
      const item = activeAssignment(record, key), last = item?.handoffs.at(-1);
      if (item && last && last.id === handoffId && !evidence.sessionRef) {
        if (launchId && (intent?.status === "verified" || last.launchId !== launchId)) return;
        const unstarted = item.worker.tool === "agy"
          ? !!unusedAgyTransfer(record, id, launchId ?? last.launchId)
          : evidence.notStarted && intent?.status === "launching" && item.status === "intended" &&
            !last.started;
        if (unstarted) return releaseUnusedLaunch(record, item, handoffId, nowIso(options));
      }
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
      return add ? add(completed) : completed;
    },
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

export async function checkInventoryOwnership(
  expected: RunRecord,
  key: string,
  options: DirectorOptions,
) {
  const prior = activeAssignment(expected, key);
  if (!prior || prior.skill === "pr-review") {
    throw new DirectorRefusal("conflict", "Worker checkout is missing");
  }
  for (const item of await listRuns(options)) {
    if (!("record" in item)) {
      throw new DirectorRefusal("unreadable", "Work ownership is unreadable");
    }
    if (
      item.record.assignments.some((a) =>
        ACTIVE_STATUSES.includes(a.status) &&
        !(item.runId === expected.runId && a.key === prior.key) &&
        (a.key.toLowerCase() === key.toLowerCase() ||
          (prior.worktree && a.worktree === prior.worktree) ||
          (prior.pullRequest && isActiveForPr(a, prior.repository, prior.pullRequest.number)))
      )
    ) {
      throw new DirectorRefusal("conflict", "Competing assignment owns this work");
    }
  }
  return prior;
}

/** Read outside the locks, then compare the owner, assignment and checkout
 * claims again under the same lock order used to reserve them. */
export async function recordWorkInventory(
  expected: RunRecord,
  key: string,
  inventory:
    | { handoffId: string; register: string }
    | { handoffId: string; retire: string; disposition: "applied" | "discarded" }
    | NonNullable<RunRecord["assignments"][number]["inventory"]>,
  options: DirectorOptions = {},
) {
  return await withFileLock(ownershipLockPath(options), async () => {
    const prior = await checkInventoryOwnership(expected, key, options);
    return await changeRun(
      expected.runId,
      (r) => {
        requireRecovered(r, key);
        const a = activeAssignment(r, key);
        const isPatchOp = "register" in inventory || "retire" in inventory;
        const validStatus = isPatchOp
          ? (a?.status === "intended" || a?.status === "dispatched")
          : a?.status === "dispatched";
        if (
          !a || !validStatus ||
          JSON.stringify(r.coordinator) !== JSON.stringify(expected.coordinator) ||
          JSON.stringify(a) !== JSON.stringify(prior) ||
          JSON.stringify(r.repairCheckouts) !== JSON.stringify(expected.repairCheckouts) ||
          a.handoffs.at(-1)?.id !== inventory.handoffId ||
          (!isPatchOp &&
            (verifiedWorktreeTurn(a) !== inventory.turn ||
              a.worktreeObservedTurn !== inventory.turn))
        ) throw new DirectorRefusal("conflict", "Worker changed during inventory");
        if ("register" in inventory) {
          const valid = a.worktree
            ? validPatchPathSyntax(inventory.register, a.worktree)
            : validPendingPatchPathSyntax(inventory.register);
          if (!valid) throw new DirectorRefusal("conflict", "Invalid patch path");
          const handoff = a.handoffs.at(-1)!;
          const paths = handoff.registeredPatches ??= [];
          if (!paths.includes(inventory.register)) paths.push(inventory.register);
          if (handoff.retiredPatches) {
            handoff.retiredPatches = handoff.retiredPatches.filter((item) =>
              item.path !== inventory.register
            );
            if (!handoff.retiredPatches.length) delete handoff.retiredPatches;
          }
        } else if ("retire" in inventory) {
          if (
            inventory.disposition !== "applied" && inventory.disposition !== "discarded"
          ) throw new DirectorRefusal("conflict", "Invalid patch retirement disposition");
          const known = a.handoffs.some((h) => h.registeredPatches?.includes(inventory.retire)) ||
            a.inventory?.entries.some((e) => e.layer === "patch" && e.path === inventory.retire) ||
            a.inventory?.omitted.some((o) => o.layer === "patch" && o.path === inventory.retire);
          if (!known) {
            throw new DirectorRefusal("conflict", "Cannot retire an unregistered patch path");
          }
          const previous = patchStates(a.handoffs).get(inventory.retire);
          if (previous && previous !== "active") {
            if (previous !== inventory.disposition) {
              throw new DirectorRefusal(
                "conflict",
                "Patch was already retired with a different disposition",
              );
            }
          } else {
            const retired = a.handoffs.at(-1)!.retiredPatches ??= [];
            retired.push({ path: inventory.retire, disposition: inventory.disposition });
          }
        } else a.inventory = inventory;
        return r;
      },
      true,
      options,
    );
  }, options);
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
  { head, readAt }: { head: string; readAt: string },
  options: DirectorOptions = {},
  base?: { baseBranch: string; reportedBase: string; baseTip: string },
): Promise<RunRecord> {
  return refusing(async () => {
    if (
      !Number.isSafeInteger(number) || number < 1 || expected.skill !== "work-issue" ||
      expected.targetKind === "pr" || !/^[0-9a-f]{40}$/i.test(head) ||
      (base !== undefined &&
        (!base.baseBranch || !/^[0-9a-f]{40}$/i.test(base.reportedBase) ||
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
          blocksRunningWork(record, expected.key, assignmentAllowances(current))
        ) {
          throw new DirectorRefusal("conflict", "The worker or pending questions changed");
        }
        let next = setAssignmentProgress(record, expected.key, handoffId, {
          pullRequest: { number },
        });
        const linked = activeAssignment(next, expected.key)!.pullRequest!;
        Object.assign(linked, { verifiedHead: head, readAt, refreshedAt: nowIso(options) });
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

function clearSettledPrHold(record: RunRecord, assignment: RunRecord["assignments"][number]) {
  const key = assignment.key.toLowerCase();
  if (!record.recoveryHolds?.some((held) => held.toLowerCase() === key)) return;
  if (
    record.recoveryReceiptHolds?.some((h) => h.key.toLowerCase() === key) ||
    record.transferIntents?.some((t) =>
      t.assignment.toLowerCase() === key && t.status !== "completed"
    ) ||
    [...record.routingIntents ?? [], ...record.staleIntents ?? []].some((t) =>
      t.assignment.toLowerCase() === key && t.handoffId !== assignment.handoffs.at(-1)?.id
    ) ||
    hasPendingWriteForPr(
      record,
      assignment.repository,
      assignment.number,
      assignment.pullRequest?.verifiedHead ?? assignment.prAction?.head,
    ) ||
    record.repairCheckouts?.some((c) =>
      !["consumed", "cancelled"].includes(c.status) &&
      c.number === assignment.number &&
      c.repository.toLowerCase() === assignment.repository.toLowerCase()
    )
  ) throw new DirectorRefusal("conflict", "The pull request still has a pending operation");
  record.recoveryHolds = record.recoveryHolds.filter((held) => held.toLowerCase() !== key);
}

/** A refusal is neither a failed launch nor a completed review. */
export function releaseStoppedReviewer(
  snapshot: RunRecord,
  assignment: RunRecord["assignments"][number],
  confirm: () => Promise<string | undefined>,
  options: DirectorOptions,
) {
  const { key } = assignment;
  return withFileLock(
    ownershipLockPath(options),
    () =>
      changeRun(
        snapshot.runId,
        async (record) => {
          const current = activeAssignment(record, key);
          if (
            JSON.stringify(snapshot) !== JSON.stringify(record) || !current ||
            JSON.stringify(current) !== JSON.stringify(assignment) ||
            current.skill !== "pr-review" || current.status !== "dispatched" ||
            !current.prAction || current.continuation ||
            blocksRunningWork(record, key, assignmentAllowances(current)) ||
            record.pendingQuestions.some((q) =>
              q.assignment?.toLowerCase() === key.toLowerCase() &&
              q.answer && Date.parse(q.askedAt) >= Date.parse(current.handoffs.at(-1)!.intendedAt)
            ) ||
            record.recoveryReceiptHolds?.some((hold) =>
              hold.key.toLowerCase() === key.toLowerCase()
            ) ||
            hasPendingWriteForPr(record, current.repository, current.number, current.prAction.head)
          ) {
            throw new DirectorRefusal(
              "conflict",
              "The review owner, decision or pending write changed",
            );
          }
          const reason = await confirm();
          if (!reason) throw new DirectorRefusal("conflict", "The stopped review is unresolved");
          const next = endAssignment(record, key, current.handoffs.at(-1)!.id, "released", reason);
          clearSettledPrHold(next, current);
          return next;
        },
        true,
        { ...options, readUnder: snapshot.coordinator },
      ),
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
  verified?: { head: string; readAt: string },
  confirmTerminal?: () => Promise<boolean>,
): Promise<RunRecord> {
  // The refs that a repair verified can need another review, whose share comes back with them.
  return changeCommitments(
    runId,
    async (record) => {
      const current = activeAssignment(record, assignment.key);
      if (
        !current || JSON.stringify(current) !== JSON.stringify(assignment) ||
        blocksRunningWork(record, assignment.key, assignmentAllowances(current))
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The PR worker or pending questions changed during verification",
        );
      }
      if (status === "failed" && verified === undefined) {
        const link = savedLink(record, assignment.repository, assignment.number);
        if (
          !link || !current.prAction?.linkedIssues ||
          !matchesLink(record, assignment.repository, assignment.number, current.prAction) ||
          (!confirmTerminal && stillSelected(record, link)) ||
          hasPendingWriteForPr(record, assignment.repository, assignment.number, link.head) ||
          record.reviewPosts?.some((post) => post.handoffId === handoffId) ||
          assignment.skill === "pr-review" &&
            record.reviewReceipts?.some((receipt) =>
              receipt.repository.toLowerCase() === assignment.repository.toLowerCase() &&
              receipt.number === assignment.number && receipt.head === link.head &&
              receipt.baseTip === link.baseTip
            )
        ) {
          throw new DirectorRefusal(
            "conflict",
            "The issue selection or publication evidence changed",
          );
        }
        if (confirmTerminal && !await confirmTerminal()) {
          throw new DirectorRefusal("conflict", "The closed pull request or worker changed");
        }
      }
      const next = endAssignment(record, assignment.key, handoffId, status, reason);
      if (verified) {
        if (assignment.skill !== "fix-pr" || !/^[0-9a-f]{40}$/i.test(verified.head)) {
          throw new DirectorRefusal("conflict", "The repaired head is invalid");
        }
        const finished = next.assignments.findLast((item) =>
          item.key === assignment.key && item.handoffs.at(-1)?.id === handoffId
        );
        if (!finished?.pullRequest) {
          throw new DirectorRefusal("conflict", "The repair target is unavailable");
        }
        Object.assign(finished.pullRequest, {
          verifiedHead: verified.head,
          readAt: verified.readAt,
          refreshedAt: nowIso(options),
        });
        clearSettledPrHold(next, finished);
      } else if (receipt || confirmTerminal) {
        clearSettledPrHold(next, current);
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
            throw new DirectorRefusal(
              "conflict",
              "The tracked pull request changed during review",
            );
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

export interface OperationalBlockerObservationInput extends OperationalBlockerObservation {
  /** Linked pull request coordinates observed with the stopped operation, when applicable. */
  pullRequest?: OperationalBlockerPullRequest;
}

export interface OperationalBlockerCandidateIssue {
  ref: IssueRef;
  title: string;
  body: string;
  state: "open" | "closed";
  epic: boolean;
  labels: string[];
}

export interface OperationalBlockerRequest {
  /** Affected issue (`Owner/Repo#number`) in this run. */
  issue: string;
  /** Stopped Director operation (`repair`, `review`, `issue`, `continuation`, `checkout`). */
  operation: OperationalBlockerStep;
  /** Linked pull request when the stopped operation targets a PR. */
  pullRequest?: { repository: string; number: number };
  /** Affected assignment key in this run when applicable. */
  assignment?: string;
  /** Stopped handoff id on `assignment` when applicable. */
  handoffId?: string;
  /** Candidate open tooling issues in supported repositories to verify live from GitHub. */
  candidates: IssueRef[];
}

export interface OperationalBlockerContext {
  checkout?: RepairCheckout;
  record: RunRecord;
  issue: string;
  operation: OperationalBlockerStep;
  pullRequest?: { repository: string; number: number };
  assignment?: string;
  handoffId?: string;
}

export interface OperationalBlockerSource {
  observe(
    context: OperationalBlockerContext,
  ): Promise<OperationalBlockerObservationInput | null | undefined>;
  liveTarget(context: OperationalBlockerContext): Promise<string>;
  toolRevision(): Promise<string>;
  issue(ref: IssueRef): Promise<OperationalBlockerCandidateIssue>;
  verifyIssuePrLink?(context: OperationalBlockerContext): Promise<void>;
}

export interface OperationalBlockerChallenge {
  runId: string;
  coordinatorTool: CoordinatorIdentity["tool"];
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  issue: string;
  operation: OperationalBlockerStep;
  pullRequest?: OperationalBlockerPullRequest;
  assignment?: string;
  handoffId?: string;
  observation: OperationalBlockerObservation;
  liveTarget: string;
  toolRevision: string;
  candidates: OperationalBlockerCandidateIssue[];
  digest: string;
}

const OB_SHA1_RE = /^[0-9a-f]{40}$/i;
const OB_SHA256_RE = /^[0-9a-f]{64}$/i;
const OB_ISSUE_KEY_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)$/;
const OB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseIssueKeyRef(key: string, label: string): IssueRef {
  const match = OB_ISSUE_KEY_RE.exec(key);
  if (!match) throw new DirectorRefusal("conflict", `${label} must be Owner/Repo#number`);
  const repo = match[1];
  const number = Number(match[2]);
  if (
    repo.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(number) || number < 1
  ) {
    throw new DirectorRefusal("conflict", `${label} must be Owner/Repo#number`);
  }
  return { repo, number };
}

function validateObservationInput(
  raw: unknown,
  requestPr?: { repository: string; number: number },
): {
  observation: OperationalBlockerObservation;
  pullRequest?: OperationalBlockerPullRequest;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DirectorRefusal(
      "unreadable",
      "The stopped operation's failure observation is missing or unreadable",
    );
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(["ref", "check", "target", "observedAt", "digest", "pullRequest"]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new DirectorRefusal(
        "unreadable",
        `Unexpected observation field "${key}"; keep raw logs and worker text out of blocker evidence`,
      );
    }
  }
  const ref = obj.ref;
  const check = obj.check;
  const target = obj.target;
  const observedAt = obj.observedAt;
  const digest = obj.digest;
  if (
    typeof ref !== "string" || ref.length === 0 || ref.length > 256 || /\s/.test(ref) ||
    hasControlCharacter(ref) ||
    typeof check !== "string" || check.trim().length === 0 || check.length > 256 ||
    hasControlCharacter(check) ||
    typeof target !== "string" || target.trim().length === 0 || target.length > 256 ||
    hasControlCharacter(target) ||
    typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt)) ||
    typeof digest !== "string" || !OB_SHA256_RE.test(digest)
  ) {
    throw new DirectorRefusal(
      "unreadable",
      "The stopped operation's failure observation is incomplete or malformed",
    );
  }
  let pullRequest: OperationalBlockerPullRequest | undefined;
  if (obj.pullRequest !== undefined) {
    const pr = obj.pullRequest;
    if (!pr || typeof pr !== "object" || Array.isArray(pr)) {
      throw new DirectorRefusal("unreadable", "Observed pull request metadata is malformed");
    }
    const prObj = pr as Record<string, unknown>;
    const allowedPr = new Set(["repository", "number", "head", "baseBranch", "baseTip"]);
    for (const key of Object.keys(prObj)) {
      if (!allowedPr.has(key)) {
        throw new DirectorRefusal("unreadable", "Unexpected field in observed pull request");
      }
    }
    if (
      typeof prObj.repository !== "string" || !OB_REPO_RE.test(prObj.repository) ||
      prObj.repository.split("/").some((part) => part === "." || part === "..") ||
      typeof prObj.number !== "number" || !Number.isSafeInteger(prObj.number) || prObj.number < 1 ||
      (prObj.head !== undefined &&
        (typeof prObj.head !== "string" || !OB_SHA1_RE.test(prObj.head))) ||
      (prObj.baseBranch !== undefined &&
        (typeof prObj.baseBranch !== "string" || prObj.baseBranch.trim().length === 0 ||
          hasControlCharacter(prObj.baseBranch))) ||
      (prObj.baseTip !== undefined &&
        (typeof prObj.baseTip !== "string" || !OB_SHA1_RE.test(prObj.baseTip)))
    ) {
      throw new DirectorRefusal("unreadable", "Observed pull request metadata is invalid");
    }
    if (
      requestPr &&
      (requestPr.repository.toLowerCase() !== prObj.repository.toLowerCase() ||
        requestPr.number !== prObj.number)
    ) {
      throw new DirectorRefusal(
        "conflict",
        "Observed pull request does not match the requested pull request",
      );
    }
    pullRequest = {
      repository: prObj.repository,
      number: prObj.number,
      ...(prObj.head !== undefined ? { head: prObj.head as string } : {}),
      ...(prObj.baseBranch !== undefined ? { baseBranch: prObj.baseBranch as string } : {}),
      ...(prObj.baseTip !== undefined ? { baseTip: prObj.baseTip as string } : {}),
    };
  } else if (requestPr) {
    pullRequest = { repository: requestPr.repository, number: requestPr.number };
  }
  return {
    observation: {
      ref,
      check,
      target,
      observedAt,
      digest: digest.toLowerCase(),
    },
    ...(pullRequest ? { pullRequest } : {}),
  };
}

type ResolvedOperationalBlockerAttempt =
  | {
    kind: "assignment";
    assignment: Assignment;
    handoff: Assignment["handoffs"][number];
    assignmentKey: string;
    handoffId: string;
    pullRequest?: { repository: string; number: number };
    link?: IssuePrLink;
  }
  | {
    kind: "checkout";
    checkout: NonNullable<RunRecord["repairCheckouts"]>[number];
    pullRequest: { repository: string; number: number };
    link: IssuePrLink;
  };

function resolveCurrentOperationalAttempt(
  record: RunRecord,
  canonicalIssue: string,
  request: OperationalBlockerRequest,
): ResolvedOperationalBlockerAttempt {
  const issueLower = canonicalIssue.toLowerCase();
  if (request.handoffId !== undefined && request.assignment === undefined) {
    throw new DirectorRefusal("conflict", "A stopped handoff requires its assignment");
  }
  if (request.operation === "checkout" && request.assignment === undefined) {
    const activeCheckouts = (record.repairCheckouts ?? []).filter((rc) =>
      ["reserved", "fetching", "creating", "created"].includes(rc.status)
    );
    const matches: Array<{
      checkout: NonNullable<RunRecord["repairCheckouts"]>[number];
      link: IssuePrLink;
    }> = [];
    for (const rc of activeCheckouts) {
      if (
        request.pullRequest && (
          rc.repository.toLowerCase() !== request.pullRequest.repository.toLowerCase() ||
          rc.number !== request.pullRequest.number
        )
      ) continue;
      const link = savedLink(record, rc.repository, rc.number);
      if (
        !link || link.unverified || !stillSelected(record, link) ||
        !link.issues.some((item) => issueKey(item) === issueLower)
      ) continue;
      matches.push({ checkout: rc, link });
    }
    if (matches.length === 0) {
      throw new DirectorRefusal(
        "conflict",
        `No active repair checkout linked to ${canonicalIssue} was found`,
      );
    }
    if (matches.length > 1) {
      throw new DirectorRefusal(
        "conflict",
        `Multiple active repair checkouts match ${canonicalIssue}; specify --pr`,
      );
    }
    const { checkout, link } = matches[0];
    return {
      kind: "checkout",
      checkout,
      pullRequest: { repository: checkout.repository, number: checkout.number },
      link,
    };
  }

  // Only the latest assignment entry for a given key can be a current attempt.
  const latestByKey = new Map<string, Assignment>();
  for (const item of record.assignments) {
    latestByKey.set(item.key.toLowerCase(), item);
  }

  let targetAssignment: Assignment;
  if (request.assignment !== undefined) {
    const requestedLower = request.assignment.toLowerCase();
    const allForKey = record.assignments.filter((item) =>
      item.key.toLowerCase() === requestedLower
    );
    if (allForKey.length === 0) {
      throw new DirectorRefusal(
        "conflict",
        `Assignment ${request.assignment} does not belong to run ${record.runId}`,
      );
    }
    const latest = latestByKey.get(requestedLower)!;
    if (latest.status === "completed" || latest.status === "released") {
      throw new DirectorRefusal(
        "conflict",
        `Assignment ${latest.key} is ${latest.status} and is no longer a current stopped attempt`,
      );
    }
    if (request.handoffId !== undefined) {
      const latestHandoff = latest.handoffs.at(-1);
      if (!latestHandoff || latestHandoff.id !== request.handoffId) {
        const knownEarlier = allForKey.some((item) =>
          item.handoffs.some((h) => h.id === request.handoffId)
        );
        throw new DirectorRefusal(
          "conflict",
          knownEarlier
            ? `Handoff ${request.handoffId} is superseded and is no longer the current handoff on assignment ${latest.key}`
            : `Handoff ${request.handoffId} does not belong to assignment ${request.assignment}`,
        );
      }
    }
    targetAssignment = latest;
  } else {
    const currentCandidates = [...latestByKey.values()].filter((item) => {
      if (item.status === "completed" || item.status === "released") return false;
      const matchesIssue = item.targetKind !== "pr"
        ? item.key.toLowerCase() === issueLower
        : (item.prAction?.linkedIssues?.some((linked) => linked.toLowerCase() === issueLower) ??
          false);
      if (!matchesIssue) return false;
      if (!request.pullRequest) return true;
      if (item.targetKind === "pr") {
        return item.repository.toLowerCase() === request.pullRequest.repository.toLowerCase() &&
          item.number === request.pullRequest.number;
      }
      return item.pullRequest !== undefined &&
        item.repository.toLowerCase() === request.pullRequest.repository.toLowerCase() &&
        item.pullRequest.number === request.pullRequest.number;
    });
    if (currentCandidates.length === 0) {
      throw new DirectorRefusal(
        "conflict",
        `No current stopped assignment found for affected issue ${canonicalIssue}`,
      );
    }
    if (currentCandidates.length > 1) {
      throw new DirectorRefusal(
        "conflict",
        `Multiple current assignments match affected issue ${canonicalIssue}; specify --assignment`,
      );
    }
    targetAssignment = currentCandidates[0];
  }

  const currentHandoff = targetAssignment.handoffs.at(-1);
  if (!currentHandoff) {
    throw new DirectorRefusal(
      "conflict",
      `Assignment ${targetAssignment.key} has no current handoff`,
    );
  }
  if (request.handoffId !== undefined && currentHandoff.id !== request.handoffId) {
    throw new DirectorRefusal(
      "conflict",
      `Handoff ${request.handoffId} is not the current handoff on assignment ${targetAssignment.key}`,
    );
  }

  const derivedStep = currentOperationalBlockerStep(targetAssignment);
  if (!derivedStep || derivedStep !== request.operation) {
    throw new DirectorRefusal(
      "conflict",
      `Operation "${request.operation}" does not match current attempt step "${
        derivedStep ?? "unknown"
      }" on assignment ${targetAssignment.key}`,
    );
  }

  let resolvedPr: { repository: string; number: number } | undefined;
  let link: IssuePrLink | undefined;
  if (targetAssignment.targetKind === "pr") {
    const linkedIssues = targetAssignment.prAction?.linkedIssues ?? [];
    if (!linkedIssues.some((linked) => linked.toLowerCase() === issueLower)) {
      throw new DirectorRefusal(
        "conflict",
        `Pull request assignment ${targetAssignment.key} is not linked to affected issue ${canonicalIssue}`,
      );
    }
    resolvedPr = { repository: targetAssignment.repository, number: targetAssignment.number };
    if (
      request.pullRequest && (
        request.pullRequest.repository.toLowerCase() !== resolvedPr.repository.toLowerCase() ||
        request.pullRequest.number !== resolvedPr.number
      )
    ) {
      throw new DirectorRefusal(
        "conflict",
        `Pull request ${request.pullRequest.repository}#${request.pullRequest.number} does not match assignment ${targetAssignment.key}`,
      );
    }
    const saved = savedLink(record, resolvedPr.repository, resolvedPr.number);
    if (
      !saved || !targetAssignment.prAction ||
      !matchesLink(record, resolvedPr.repository, resolvedPr.number, {
        ...targetAssignment.prAction,
        baseTip: saved.baseTip,
      }) ||
      !stillSelected(record, saved) ||
      !saved.issues.some((item) => issueKey(item) === issueLower)
    ) {
      throw new DirectorRefusal(
        "conflict",
        `Pull request assignment ${targetAssignment.key} lacks a verified current issue-to-PR link for ${canonicalIssue}`,
      );
    }
    link = saved;
  } else {
    if (targetAssignment.key.toLowerCase() !== issueLower) {
      throw new DirectorRefusal(
        "conflict",
        `Issue assignment ${targetAssignment.key} does not match affected issue ${canonicalIssue}`,
      );
    }
    if (targetAssignment.pullRequest) {
      resolvedPr = {
        repository: targetAssignment.repository,
        number: targetAssignment.pullRequest.number,
      };
      if (
        request.pullRequest && (
          request.pullRequest.repository.toLowerCase() !== resolvedPr.repository.toLowerCase() ||
          request.pullRequest.number !== resolvedPr.number
        )
      ) {
        throw new DirectorRefusal(
          "conflict",
          `Pull request ${request.pullRequest.repository}#${request.pullRequest.number} does not match assignment ${targetAssignment.key}`,
        );
      }
      link = savedLink(record, resolvedPr.repository, resolvedPr.number);
    } else if (request.pullRequest) {
      throw new DirectorRefusal(
        "conflict",
        `Issue assignment ${targetAssignment.key} has no linked pull request; refusing unrelated pull request ${request.pullRequest.repository}#${request.pullRequest.number}`,
      );
    }
  }

  return {
    kind: "assignment",
    assignment: targetAssignment,
    handoff: currentHandoff,
    assignmentKey: targetAssignment.key,
    handoffId: currentHandoff.id,
    ...(resolvedPr ? { pullRequest: resolvedPr } : {}),
    ...(link ? { link } : {}),
  };
}

/** Read-only default evidence source for verifying a stopped operation against live GitHub & git. */
export function defaultOperationalBlockerSource(deps: {
  discoveryIssue?: (ref: IssueRef) => Promise<OperationalBlockerCandidateIssue>;
  pullRequests?: PullRequestSource;
  issueHistory?: () => PrHistoryReader;
  prWorktree?: PrWorktreeSource;
  repoDir?: string;
} = {}): OperationalBlockerSource {
  const readIssue = deps.discoveryIssue ?? githubDiscovery().issue;
  const prs = deps.pullRequests ?? githubPullRequests();
  const readHistory = () => (deps.issueHistory ? deps.issueHistory() : openPrHistory());
  const repoDir = deps.repoDir ?? fromFileUrl(new URL("../..", import.meta.url));
  const resolveAssignment = (ctx: OperationalBlockerContext): Assignment | undefined => {
    if (!ctx.assignment) return undefined;
    const latest = ctx.record.assignments.findLast((item) =>
      item.key.toLowerCase() === ctx.assignment!.toLowerCase()
    );
    if (!latest || latest.status === "completed" || latest.status === "released") return undefined;
    if (ctx.handoffId && latest.handoffs.at(-1)?.id !== ctx.handoffId) return undefined;
    return latest;
  };
  async function livePrTarget(
    ctx: OperationalBlockerContext,
    prRef: { repository: string; number: number },
    assignment?: Assignment,
  ) {
    const pr = await prs.read(prRef.repository, prRef.number);
    if (
      pr.state !== "open" || pr.repository.toLowerCase() !== prRef.repository.toLowerCase() ||
      pr.number !== prRef.number ||
      pr.headRepository?.toLowerCase() !== pr.repository.toLowerCase()
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The linked pull request is not open in this repository",
      );
    }
    const saved = savedLink(ctx.record, pr.repository, pr.number);
    const expectedBaseBranch = assignment?.prAction?.baseBranch ?? saved?.baseBranch ??
      assignment?.pullRequest?.baseBranch;
    const expectedHead = assignment?.prAction?.head ?? saved?.head ??
      assignment?.pullRequest?.verifiedHead;
    const expectedHeadBranch = assignment?.prAction?.headBranch ?? saved?.headBranch;
    if (expectedBaseBranch && pr.baseBranch !== expectedBaseBranch) {
      throw new DirectorRefusal(
        "conflict",
        "The pull request base branch changed; reconcile before attributing an operational blocker",
      );
    }
    if (expectedHead && pr.head !== expectedHead) {
      throw new DirectorRefusal(
        "conflict",
        "The pull request source head changed; reconcile before attributing an operational blocker",
      );
    }
    if (expectedHeadBranch && pr.headBranch !== expectedHeadBranch) {
      throw new DirectorRefusal(
        "conflict",
        "The pull request source branch changed; reconcile before attributing an operational blocker",
      );
    }
    const baseTip = await prs.baseTip(pr.repository, pr.baseBranch);
    return {
      target: `${pr.baseBranch}:${baseTip}@${pr.head}`,
      livePr: pr,
      pullRequest: {
        repository: pr.repository,
        number: pr.number,
        head: pr.head,
        baseBranch: pr.baseBranch,
        baseTip,
      },
    };
  }
  return {
    issue: readIssue,
    async verifyIssuePrLink(ctx) {
      const assignment = resolveAssignment(ctx);
      if (assignment?.targetKind === "pr") {
        const link = savedLink(ctx.record, assignment.repository, assignment.number);
        if (!link) throw new Error("The original issue link is no longer current");
        await verifyIssueLink(ctx.record, link, readHistory());
        return;
      }
      if (ctx.pullRequest) {
        const saved = savedLink(ctx.record, ctx.pullRequest.repository, ctx.pullRequest.number);
        if (saved) {
          await verifyIssueLink(ctx.record, saved, readHistory());
          return;
        }
        const affected = parseIssueKeyRef(ctx.issue, "Affected issue");
        const openEntries = (await readHistory().read(ctx.pullRequest.repository)).filter((item) =>
          item.state === "open"
        );
        const matches = matchingPullRequests(openEntries, affected.repo, affected.number);
        const matched = matches.find((entry) =>
          entry.repository.toLowerCase() === ctx.pullRequest!.repository.toLowerCase() &&
          entry.number === ctx.pullRequest!.number
        );
        if (
          matches.length !== 1 || !matched ||
          !referencesIssue(matched.body, matched.repository, affected)
        ) {
          throw new DirectorRefusal(
            "conflict",
            `Pull request ${ctx.pullRequest.repository}#${ctx.pullRequest.number} is not uniquely linked to ${ctx.issue}`,
          );
        }
      }
    },
    async toolRevision() {
      const result = await new Deno.Command("git", {
        args: ["-C", repoDir, "rev-parse", "HEAD"],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!result.success) throw new Error("Unable to read installed tool revision");
      const sha = new TextDecoder().decode(result.stdout).trim();
      if (!OB_SHA1_RE.test(sha)) throw new Error("Invalid installed tool revision");
      return sha;
    },
    async liveTarget(ctx) {
      const assignment = resolveAssignment(ctx);
      if (ctx.pullRequest) return (await livePrTarget(ctx, ctx.pullRequest, assignment)).target;
      const issueRef = parseIssueKeyRef(ctx.issue, "Affected issue");
      const issue = await readIssue(issueRef);
      if (issueKey(issue.ref) !== issueKey(issueRef)) {
        throw new Error("GitHub returned a different affected issue");
      }
      return `${issue.ref.repo}#${issue.ref.number}:${issue.state}${
        assignment?.worktreeDigest ? `@${assignment.worktreeDigest}` : ""
      }`;
    },
    async observe(ctx) {
      // A refusal string, failed launch or identity hold is not evidence of
      // a particular tooling check. Reproduce the base-tip refusal read-only.
      if (!ctx.pullRequest) return null;
      const assignment = resolveAssignment(ctx);
      const handoff = assignment?.handoffs.at(-1);
      let claim: RepairCheckout;
      let check: string;
      let ref: string;
      let observedAt: string;
      if (ctx.operation === "checkout") {
        const checkout = ctx.checkout;
        if (
          !checkout || checkout.status !== "created" || !checkout.digest ||
          !matchesLink(ctx.record, checkout.repository, checkout.number, {
            ...checkout,
            baseTip: savedLink(ctx.record, checkout.repository, checkout.number)?.baseTip ?? "",
          }) ||
          ctx.record.assignments.some((item) =>
            isActiveForPr(item, checkout.repository, checkout.number)
          )
        ) return null;
        claim = checkout;
        check = "repair_checkout.baseTip";
        ref = `checkout:${claim.id}:${check}`;
        observedAt = new Date().toISOString();
      } else {
        if (
          !assignment || !handoff || assignment.targetKind !== "pr" ||
          assignment.skill !== "fix-pr" || assignment.status !== "dispatched" ||
          !assignment.prAction || !assignment.pullRequest || !assignment.worker.sessionRef ||
          !assignment.worktree || assignment.worktree !== assignment.prAction.worktree ||
          handoff.launchRefusal || handoff.outcome?.status !== "dispatched" ||
          handoff.notices?.some((notice) => notice.reason === "permission") ||
          currentOperationalBlockerStep(assignment) !== ctx.operation
        ) return null;
        const claims = consumedCheckouts(ctx.record, assignment, "any");
        if (claims.length !== 1) return null;
        claim = claims[0];
        check = "pr_worktree_progress.baseTip";
        if (ctx.operation === "continuation") {
          const turn = latestAttemptedContinuation(assignment);
          if (
            turn?.outcome?.status !== "observed" || !turn.outcome.attempted ||
            (turn.outcome.turnStatus !== "failed" && turn.outcome.turnStatus !== "finished")
          ) return null;
          observedAt = turn.outcome.recordedAt;
          ref = `continuation:${turn.id}:${check}`;
        } else {
          if (handoff.outcome.turnStatus !== "finished") return null;
          observedAt = handoff.outcome.recordedAt;
          ref = `handoff:${handoff.id}:${check}`;
        }
      }

      const { target, livePr, pullRequest } = await livePrTarget(ctx, ctx.pullRequest, assignment);
      const confirmed = new ConfirmedSource(
        assignment?.prAction?.headBranch,
        handoff?.verifiedTarget?.branch,
        claim.headBranch,
      );
      if (
        !confirmed.confirms(livePr.headBranch) || livePr.head !== claim.head ||
        livePr.baseBranch !== claim.baseBranch || pullRequest.baseTip === claim.baseTip ||
        (ctx.checkout && livePr.draft !== (claim.draft === true))
      ) return null;
      const source = deps.prWorktree ??
        (await import("./pr_worktree_progress.ts")).localPrWorktreeSource();
      const inspect = async () => {
        if (assignment && !await source.stopped(assignment)) return null;
        const head = await source.head(claim.path);
        if (!OB_SHA1_RE.test(head)) return null;
        const fingerprint = await source.verify(claim.repository, claim.number, claim.path, head);
        if (
          !OB_SHA256_RE.test(fingerprint) || await source.head(claim.path) !== head ||
          (ctx.checkout && (head !== claim.head || fingerprint !== claim.digest))
        ) return null;
        return { head, fingerprint };
      };
      const local = await inspect();
      if (!local) return null;
      const again = await inspect();
      if (again?.head !== local.head || again.fingerprint !== local.fingerprint) return null;

      const digest = await invocationDigest(JSON.stringify({
        assignment: assignment?.key,
        handoffId: handoff?.id,
        continuation: assignment ? latestAttemptedContinuation(assignment) : undefined,
        latestContinuation: assignment?.continuation,
        operation: ctx.operation,
        check,
        target,
        claimId: claim.id,
        baseTip: claim.baseTip,
        local,
      }));
      return { ref, check, target, observedAt, digest, pullRequest };
    },
  };
}

async function evaluateOperationalBlockerChallenge(
  record: RunRecord,
  identity: CoordinatorIdentity,
  request: OperationalBlockerRequest,
  source: OperationalBlockerSource,
): Promise<OperationalBlockerChallenge> {
  if (record.scope.kind === "prs") {
    throw new DirectorRefusal(
      "conflict",
      "A repository pull request list retains its original scope; operational blocker links apply only to Epic and Urgent runs",
    );
  }
  if (!record.coordinator.invocation) {
    throw new DirectorRefusal("unreadable", "Coordinator invocation is missing");
  }
  const affectedRef = parseIssueKeyRef(request.issue, "Affected issue");
  const canonicalIssue = `${affectedRef.repo}#${affectedRef.number}`;
  if (!isRunTrackedIssue(record, canonicalIssue)) {
    throw new DirectorRefusal(
      "conflict",
      `Affected issue ${canonicalIssue} is not an active selection or verified prerequisite of this run`,
    );
  }
  if (!OPERATIONAL_BLOCKER_STEPS.includes(request.operation)) {
    throw new DirectorRefusal("conflict", `Unsupported stopped operation: ${request.operation}`);
  }
  if (request.pullRequest) {
    const { repository, number } = request.pullRequest;
    if (
      typeof repository !== "string" || !OB_REPO_RE.test(repository) ||
      repository.split("/").some((part) => part === "." || part === "..") ||
      !Number.isSafeInteger(number) || number < 1
    ) {
      throw new DirectorRefusal("conflict", "Linked pull request reference is invalid");
    }
  }
  const resolved = resolveCurrentOperationalAttempt(record, canonicalIssue, request);
  const claimBase = resolved.kind === "checkout"
    ? resolved.checkout.baseTip
    : resolved.assignment.prAction?.baseTip;
  if (
    resolved.link &&
    (resolved.link.unverified || (claimBase && claimBase !== resolved.link.baseTip)) &&
    !source.verifyIssuePrLink
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The changed issue-to-PR link requires live verification",
    );
  }
  const resolvedAssignment = resolved.kind === "assignment" ? resolved.assignmentKey : undefined;
  const resolvedHandoffId = resolved.kind === "assignment" ? resolved.handoffId : undefined;
  const resolvedPr = resolved.pullRequest;
  if (!Array.isArray(request.candidates) || request.candidates.length === 0) {
    throw new DirectorRefusal(
      "conflict",
      "At least one candidate open tooling issue in a supported repository is required",
    );
  }
  const seenCandidates = new Set<string>();
  const normalizedRefs: IssueRef[] = [];
  for (const ref of request.candidates) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) {
      throw new DirectorRefusal("conflict", "Candidate tooling issue reference is invalid");
    }
    let key: string;
    try {
      key = issueKey(ref);
    } catch {
      throw new DirectorRefusal("conflict", "Candidate tooling issue reference is invalid");
    }
    const canonicalRepo = supportedRepository(ref.repo);
    if (!canonicalRepo) {
      throw new DirectorRefusal(
        "conflict",
        `Candidate tooling issue repository ${ref.repo} is not a supported WebJamApps repository`,
      );
    }
    if (key === canonicalIssue.toLowerCase()) {
      throw new DirectorRefusal(
        "conflict",
        "An operational blocker cannot point to the affected issue itself",
      );
    }
    if (seenCandidates.has(key)) {
      throw new DirectorRefusal("conflict", `Duplicate candidate tooling issue: ${key}`);
    }
    seenCandidates.add(key);
    normalizedRefs.push({ repo: canonicalRepo, number: ref.number });
  }
  const context: OperationalBlockerContext = {
    ...(resolved.kind === "checkout" ? { checkout: resolved.checkout } : {}),
    record,
    issue: canonicalIssue,
    operation: request.operation,
    ...(resolvedPr ? { pullRequest: resolvedPr } : {}),
    ...(resolvedAssignment !== undefined ? { assignment: resolvedAssignment } : {}),
    ...(resolvedHandoffId !== undefined ? { handoffId: resolvedHandoffId } : {}),
  };
  if (source.verifyIssuePrLink) {
    try {
      await source.verifyIssuePrLink(context);
    } catch (error) {
      if (error instanceof DirectorRefusal) throw error;
      throw new DirectorRefusal(
        "conflict",
        `The live issue-to-PR link cannot be verified: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  let rawObservation: OperationalBlockerObservationInput | null | undefined;
  try {
    rawObservation = await source.observe(context);
  } catch (error) {
    if (error instanceof DirectorRefusal) throw error;
    throw new DirectorRefusal(
      "unreadable",
      `The stopped operation's failure observation cannot be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const { observation, pullRequest } = validateObservationInput(
    rawObservation,
    resolvedPr,
  );
  if (!resolvedPr && pullRequest) {
    throw new DirectorRefusal(
      "conflict",
      `Observed pull request ${pullRequest.repository}#${pullRequest.number} is not linked to the resolved attempt`,
    );
  }
  let liveTarget: string;
  try {
    liveTarget = await source.liveTarget(context);
  } catch (error) {
    if (error instanceof DirectorRefusal) throw error;
    throw new DirectorRefusal(
      "unreadable",
      `The live target for the stopped operation cannot be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (
    typeof liveTarget !== "string" || liveTarget.trim().length === 0 || liveTarget.length > 256 ||
    hasControlCharacter(liveTarget)
  ) {
    throw new DirectorRefusal("unreadable", "The live target for the stopped operation is invalid");
  }
  if (liveTarget !== observation.target) {
    throw new DirectorRefusal(
      "conflict",
      "The live target changed since the failure was observed; reassess before recording a blocker",
    );
  }
  let toolRevision: string;
  try {
    toolRevision = await source.toolRevision();
  } catch (error) {
    if (error instanceof DirectorRefusal) throw error;
    throw new DirectorRefusal(
      "unreadable",
      `The installed tool revision cannot be read: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (typeof toolRevision !== "string" || !OB_SHA1_RE.test(toolRevision)) {
    throw new DirectorRefusal("unreadable", "The installed tool revision is invalid");
  }
  const verifiedCandidates: OperationalBlockerCandidateIssue[] = [];
  for (const ref of normalizedRefs) {
    let issue: OperationalBlockerCandidateIssue;
    try {
      issue = await source.issue(ref);
    } catch (error) {
      if (error instanceof DirectorRefusal) throw error;
      throw new DirectorRefusal(
        "unreadable",
        `Candidate tooling issue ${ref.repo}#${ref.number} cannot be read from GitHub: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (
      !issue || typeof issue !== "object" || Array.isArray(issue) ||
      !issue.ref || typeof issue.title !== "string" || typeof issue.body !== "string" ||
      typeof issue.epic !== "boolean" || !Array.isArray(issue.labels) ||
      issue.labels.some((label) => typeof label !== "string") ||
      (issue.state !== "open" && issue.state !== "closed")
    ) {
      throw new DirectorRefusal(
        "unreadable",
        `Candidate tooling issue ${ref.repo}#${ref.number} returned malformed evidence`,
      );
    }
    let returnedKey: string;
    try {
      returnedKey = issueKey(issue.ref);
    } catch {
      throw new DirectorRefusal("unreadable", "GitHub returned an invalid candidate reference");
    }
    if (returnedKey !== issueKey(ref)) {
      throw new DirectorRefusal("unreadable", "GitHub returned a different candidate issue");
    }
    const repo = supportedRepository(issue.ref.repo);
    if (!repo || issue.state !== "open") {
      throw new DirectorRefusal(
        "conflict",
        `Candidate tooling issue ${issue.ref.repo}#${issue.ref.number} must be open in a supported WebJamApps repository`,
      );
    }
    verifiedCandidates.push({
      ref: { repo, number: issue.ref.number },
      title: issue.title,
      body: issue.body,
      state: "open",
      epic: issue.epic,
      labels: [...issue.labels].sort(),
    });
  }
  verifiedCandidates.sort((a, b) => issueKey(a.ref).localeCompare(issueKey(b.ref)));
  const digest = await invocationDigest(JSON.stringify({
    purpose: "operational-blocker-match",
    runId: record.runId,
    coordinator: {
      tool: identity.tool,
      sessionId: identity.sessionId,
      generation: record.coordinator.generation,
      invocation: record.coordinator.invocation,
    },
    scope: record.scope,
    issue: canonicalIssue,
    operation: request.operation,
    ...(pullRequest ? { pullRequest } : {}),
    ...(resolvedAssignment !== undefined ? { assignment: resolvedAssignment } : {}),
    ...(resolvedHandoffId !== undefined ? { handoffId: resolvedHandoffId } : {}),
    // A pre-handoff checkout has no timestamped worker event. Each live probe
    // has its own read time, while the claim and check evidence must match.
    observation: resolved.kind === "checkout"
      ? { ...observation, observedAt: undefined, claimId: resolved.checkout.id }
      : observation,
    liveTarget,
    toolRevision: toolRevision.toLowerCase(),
    candidates: verifiedCandidates,
  }));
  return {
    runId: record.runId,
    coordinatorTool: identity.tool,
    coordinatorSessionId: identity.sessionId,
    coordinatorGeneration: record.coordinator.generation,
    issue: canonicalIssue,
    operation: request.operation,
    ...(pullRequest ? { pullRequest } : {}),
    ...(resolvedAssignment !== undefined ? { assignment: resolvedAssignment } : {}),
    ...(resolvedHandoffId !== undefined ? { handoffId: resolvedHandoffId } : {}),
    observation,
    liveTarget,
    toolRevision: toolRevision.toLowerCase(),
    candidates: verifiedCandidates,
    digest,
  };
}

/**
 * Inspect live failure observation, target, installed tool revision, and candidate open tooling
 * issues before the coordinator attests which single issue blocks the stopped step.
 */
export async function challengeOperationalBlocker(
  runId: string,
  request: OperationalBlockerRequest,
  options: DirectorOptions = {},
  source: OperationalBlockerSource = defaultOperationalBlockerSource(),
): Promise<OperationalBlockerChallenge> {
  const identity = await verifyCoordinator(options);
  const record = await readOwned(runId, identity, options);
  return await evaluateOperationalBlockerChallenge(record, identity, request, source);
}

/**
 * Validate and persist a coordinator's operational-blocker match judgment for this run only.
 * Rechecks ownership, generation, invocation, live target, observation, tool revision, and live
 * GitHub issue evidence under the ownership and run locks before saving atomically.
 */
export function attestOperationalBlocker(
  runId: string,
  request: OperationalBlockerRequest,
  input: unknown,
  options: DirectorOptions = {},
  source: OperationalBlockerSource = defaultOperationalBlockerSource(),
): Promise<OperationalBlocker> {
  return refusing(async () => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new DirectorRefusal(
        "conflict",
        "A structured operational blocker judgment with digest, matches and reason is required",
      );
    }
    const body = input as Record<string, unknown>;
    if ("workerMessage" in body) {
      throw new DirectorRefusal(
        "conflict",
        "A worker message alone cannot establish an operational blocker; verify the stopped check observation and repository issue evidence",
      );
    }
    if ("observation" in body && (body.observation === null || body.observation === undefined)) {
      throw new DirectorRefusal(
        "unreadable",
        "A missing or null observation cannot establish an operational blocker",
      );
    }
    const allowedInputKeys = new Set(["digest", "matches", "reason"]);
    for (const key of Object.keys(body)) {
      if (!allowedInputKeys.has(key)) {
        throw new DirectorRefusal(
          "conflict",
          `Unexpected judgment field "${key}"; supply only digest, matches and reason`,
        );
      }
    }
    const { digest, matches, reason } = body;
    if (typeof digest !== "string" || !OB_SHA256_RE.test(digest)) {
      throw new DirectorRefusal(
        "conflict",
        "A structured operational blocker judgment requires a valid challenge digest",
      );
    }
    if (!Array.isArray(matches)) {
      throw new DirectorRefusal(
        "conflict",
        "A structured operational blocker judgment requires a matches list",
      );
    }
    if (matches.length === 0) {
      throw new DirectorRefusal(
        "conflict",
        "No matching open tooling issue was verified; scope was not expanded",
      );
    }
    if (matches.length > 1) {
      throw new DirectorRefusal(
        "conflict",
        "Multiple plausible tooling issues remain; cannot expand scope without one unique verified match",
      );
    }
    const rawMatch = matches[0];
    if (
      !rawMatch || typeof rawMatch !== "object" || Array.isArray(rawMatch) ||
      Object.keys(rawMatch).sort().join(",") !== "number,repo" ||
      typeof (rawMatch as { repo?: unknown }).repo !== "string" ||
      typeof (rawMatch as { number?: unknown }).number !== "number"
    ) {
      throw new DirectorRefusal("conflict", "Matched tooling issue must name repo and number");
    }
    const matchRef = rawMatch as IssueRef;
    let matchKey: string;
    try {
      matchKey = issueKey(matchRef);
    } catch {
      throw new DirectorRefusal("conflict", "Matched tooling issue reference is invalid");
    }
    if (!supportedRepository(matchRef.repo)) {
      throw new DirectorRefusal(
        "conflict",
        `Matched tooling issue repository ${matchRef.repo} is not a supported WebJamApps repository`,
      );
    }
    if (
      typeof reason !== "string" || reason.trim().length === 0 || reason.length > 500 ||
      hasControlCharacter(reason)
    ) {
      throw new DirectorRefusal(
        "conflict",
        "A concise single-line reason binding the observed failure to the tooling issue is required",
      );
    }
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
      return await withFileLock(runPaths(runId, options).lock, async () => {
        await recheckIdentity(identity, options);
        if (!sameInvocation(call, await invocation(identity, options))) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while waiting for the lock",
          );
        }
        const record = await readOwned(runId, identity, options, call);
        const challenge = await evaluateOperationalBlockerChallenge(
          record,
          identity,
          request,
          source,
        );
        if (challenge.digest !== digest.toLowerCase()) {
          throw new DirectorRefusal(
            "conflict",
            "Operational blocker evidence changed; reassess before recording",
          );
        }
        const matched = challenge.candidates.find((candidate) =>
          issueKey(candidate.ref) === matchKey
        );
        if (!matched) {
          throw new DirectorRefusal(
            "conflict",
            `Matched tooling issue ${matchRef.repo}#${matchRef.number} is not in the verified challenge`,
          );
        }
        // Recheck coordinator identity, owning invocation, and run record immediately before
        // saving while both the ownership lock and run lock are held, after all async reads.
        await recheckIdentity(identity, options);
        const latestCall = await invocation(identity, options);
        if (!sameInvocation(call, latestCall)) {
          throw new DirectorRefusal(
            "conflict",
            "The Director invocation changed while verifying operational blocker evidence",
          );
        }
        const latestRecord = await readOwned(runId, identity, options, latestCall);
        if (
          latestRecord.coordinator.generation !== record.coordinator.generation ||
          latestRecord.updatedAt !== record.updatedAt
        ) {
          throw new DirectorRefusal(
            "conflict",
            "Run state changed while verifying operational blocker evidence; reassess before recording",
          );
        }
        const now = nowIso(options);
        const observedMs = Date.parse(challenge.observation.observedAt);
        const checkedAt = Number.isFinite(observedMs) && Date.parse(now) < observedMs
          ? challenge.observation.observedAt
          : now;
        const blocker: OperationalBlocker = {
          id: crypto.randomUUID(),
          issue: challenge.issue,
          ...(challenge.pullRequest ? { pullRequest: challenge.pullRequest } : {}),
          ...(challenge.operation === "checkout"
            ? (() => {
              const attempt = resolveCurrentOperationalAttempt(
                latestRecord,
                challenge.issue,
                request,
              );
              if (attempt.kind !== "checkout") {
                throw new DirectorRefusal("conflict", "Checkout changed");
              }
              return {
                checkoutLink: {
                  checkoutId: attempt.checkout.id,
                  link: structuredClone(attempt.link),
                },
              };
            })()
            : {}),
          ...(challenge.assignment !== undefined ? { assignment: challenge.assignment } : {}),
          ...(challenge.handoffId !== undefined ? { handoffId: challenge.handoffId } : {}),
          operation: challenge.operation,
          observation: challenge.observation,
          toolRevision: challenge.toolRevision,
          blockerIssue: `${matched.ref.repo}#${matched.ref.number}`,
          reason: reason.trim(),
          judgmentDigest: challenge.digest,
          coordinatorSessionId: latestRecord.coordinator.sessionId,
          coordinatorGeneration: latestRecord.coordinator.generation,
          lastCheckedAt: checkedAt,
          nextStep: "follow-upstream",
        };
        const next = addOperationalBlocker(latestRecord, blocker);
        await save(next, options);
        return blocker;
      }, options);
    }, options);
  });
}

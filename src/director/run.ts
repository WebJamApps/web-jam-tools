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
import { ConfirmedSource, keepSourceBranches, listedSourceFor } from "./confirmed_source.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { reassignedRepairHead } from "./reassigned_repair_target.ts";
import { launchReservations, verifyCodexOverride } from "./codex_reservation_override.ts";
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
import {
  ACTIVE_STATUSES,
  activeAssignment,
  addApprovalRef,
  addHandoffIntent,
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
  consumeApproval,
  continuationHold,
  type CoordinatorRecord,
  endAssignment,
  type HandoffEvidence,
  type HandoffRequest,
  hasBlockingQuestion,
  hasPendingWriteForPr,
  launchRoutingIntent,
  type NativeContinuationRead,
  type NativeDelivery,
  newRunRecord,
  NOTICE_SCHEMA,
  observeContinuation,
  type PendingQuestion,
  recordHandoffOutcome,
  recordLaunchRefusal,
  recordNativeRead,
  recordPrFailedLaunchRecovery,
  RecordRuleError,
  resolveUsageLimit,
  reviewObstacle,
  routedReviewer,
  type RoutingIntent,
  type RunRecord,
  type RunScope,
  sameCoordinator,
  setAssignmentProgress,
  spellClaim,
  type StaleIntent,
  takeOver,
  type TerminalOrigin,
  type TransferIntent,
  transitionStale,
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
  countTerminalLiveJobs,
  DIRECTOR_TERMINAL_LIMIT,
  type DirectorAllowance,
  evaluateAllowanceFit,
  type ExternalLocalJob,
  latestReservation,
  readCoordinatorNativeListing,
  readExternalLocalJobs,
  resolveTerminalOriginDetail,
  type SharedCodexTerminalCheck,
  type TmuxPaneInfo,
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
import { issueKey } from "./discovery.ts";
import { matchesLink, savedLink, stillSelected } from "./issue_pr_links.ts";
import { spelled } from "./pr_reading.ts";
import { type PullRequestSource, refreshPullRequests } from "./pull_request_refresh.ts";
import { latestHumanSkillCall, readConversation, readHumanMessages } from "./human_messages.ts";
import { replyToQuestion } from "./question_reply.ts";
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

export interface DirectorOptions extends CoordinatorCheckOptions, StoreOptions {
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
  ) => Promise<SharedCodexTerminalCheck>;
  /** Bounded timeout (ms) for local terminal / shared-server verification probes. */
  terminalProbeTimeoutMs?: number;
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
  const { worker, issueReviewer, prAction } = input.assignment;
  const reviewer = input.reviewerOverride ?? issueReviewer ?? prAction?.reviewer;
  if (
    !supportedNewLaunch(worker.tool, worker.model) ||
    (worker.tool === "agy" && worker.effort !== "high") ||
    (reviewer !== undefined && !availableReviewer(reviewer))
  ) throw new DirectorRefusal("conflict", "The worker or reviewer is unavailable for launch");
  const terminalResolution = await resolveTerminalOriginDetail(input.options);
  const currentTerminal = terminalResolution.origin;
  const readPlace = async () => {
    let externalJobs: ExternalLocalJob[];
    try {
      externalJobs = await readExternalLocalJobs(currentTerminal, input.options);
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
    const budget = input.usePlanBudget ? savedPlanBudget(input.record) : DIRECTOR_TERMINAL_LIMIT;
    const report = await countTerminalLiveJobs({
      currentTerminal,
      terminalOriginFailure: terminalResolution.failureReason,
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
          ? `No workstream place is available in this terminal: ${report.waitReason}`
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
      const activity = await countTerminalLiveJobs({
        coordinatorSessionId: input.identity.sessionId,
        runs: input.runs,
        nativeListing,
        externalJobs,
        exclude: input.exclude,
      });
      const active = await launchReservations(
        input.record,
        input.options,
        input.runs,
        input.exclude,
        activity.observed,
      );
      /**
       * Judge provider windows and operator reports together, by the rules that every tool uses. A
       * reported outage always stops the work. Missing evidence does so only where it is required.
       */
      const requireCurrent = async (allowance: DirectorAllowance, provider: Capacity) => {
        const { inspectToolCapacity } = await import("./tool_capacity.ts");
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
        const required = allowanceReservation.minimums?.[allowance];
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
          throw new DirectorRefusal(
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

/** Only an authenticated owner may publish a legacy conversion. A repeat is read-only. */
export async function reconcileWorkerNotices(runId: string, options: DirectorOptions = {}) {
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || !saved.record.pendingQuestions.some((q) => !q.answer && q.assignment)
  ) return;
  await changeRun(
    runId,
    async (record) => await classifyWorkerNotices(record, options.env) ? record : undefined,
    true,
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
      record.recoveryReceiptHolds = record.recoveryReceiptHolds?.filter((item) =>
        item.key.toLowerCase() !== key.toLowerCase()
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
        ...(record.scope.kind === "prs" && record.scope.order === "oldest-first"
          ? {
            pendingQuestions: holdingQuestions(record),
            recoveryHolds: record.recoveryHolds,
          }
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

export function recordQuestion(
  runId: string,
  question: Omit<PendingQuestion, "answer">,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(runId, (record) => addPendingQuestion(record, question), true, options);
}

/** A coordinator must name the actual decision separately, even on a blocked turn. */
export async function requestWorkerDecision(
  runId: string,
  key: string,
  text: string,
  options: DirectorOptions = {},
) {
  const id = crypto.randomUUID();
  const matches = (question: PendingQuestion) =>
    question.assignment === key &&
    question.from === "coordinator" && question.text === text && !question.answer;
  const record = await changeRun(
    runId,
    (record) => {
      const assignment = activeAssignment(record, key);
      if (
        !assignment || assignment.key !== key || !text.trim() ||
        (!text.includes("?") && !/^\s*1[.)]\s/m.test(text))
      ) {
        throw new DirectorRefusal("conflict", "Name an active assignment and a specific decision");
      }
      if (record.pendingQuestions.some(matches)) return;
      return addPendingQuestion(record, {
        id,
        assignment: key,
        from: "coordinator",
        text,
        askedAt: nowIso(options),
      });
    },
    true,
    options,
  );
  const question = record.pendingQuestions.find(matches)!;
  return { question, created: question.id === id };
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
  assignment?: string,
): Promise<RunRecord> {
  const unverified = () =>
    new DirectorRefusal(
      "conflict",
      "Josh's reply to this question cannot be verified in the coordinator's session",
    );
  return changeRun(
    runId,
    async (record) => {
      await classifyWorkerNotices(record, options.env);
      const matches = record.pendingQuestions.filter((question) => question.id === id);
      if (
        matches.length !== 1 || (assignment !== undefined && matches[0].assignment !== assignment)
      ) throw unverified();
      const saved = matches[0].answer;
      if (saved?.reply?.messageId === messageId) {
        const { reply } = saved;
        const [original, ...copies] = (await readHumanMessages(reply, options).catch(() => []))
          .filter((message) => message.messageId === messageId);
        if (
          !original || copies.length > 0 || original.timestamp !== reply.timestamp ||
          original.text !== saved.text
        ) throw unverified();
        return undefined;
      }
      const others = (await listRuns(options)).filter((run) => run.runId !== runId);
      const unreadable = others.find((run) => "unreadable" in run);
      if (unreadable) {
        throw new DirectorRefusal(
          "unreadable",
          `Run ${unreadable.runId} cannot be read, so whether Josh answered its question is unknown`,
        );
      }
      const open = others.flatMap((run) =>
        "record" in run && run.record.status !== "complete" ? [run.record] : []
      );
      const { tool = "codex", sessionId, invocation: request } = record.coordinator;
      if (!request) throw unverified();
      const since = Date.parse(request.timestamp);
      const conversation = await readConversation({ tool, sessionId }, {
        env: options.env,
        acting: true,
      }).catch(() => {
        throw unverified();
      });
      const reply = replyToQuestion(
        conversation,
        [record, ...open],
        { runId, id },
        messageId,
        since,
      );
      if (
        !reply || latestHumanSkillCall([reply]) || !(Date.parse(reply.timestamp) >= since)
      ) throw unverified();
      return answerQuestion(record, id, reply.text, nowIso(options), {
        tool,
        sessionId,
        messageId,
        timestamp: reply.timestamp,
      });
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

/** The decisions that can hold a pull request; allowance questions never do. */
export function holdingQuestions(record: RunRecord): RunRecord["pendingQuestions"] {
  return record.pendingQuestions.filter((question) => !question.allowance);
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
    listedSourceFor(record, claim.repository, claim.number, claim),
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
        !/^[0-9a-f]{40}$/i.test(live.head) || live.head === original.head ||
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
          reason: "source-head-changed",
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
        record.recoveryHolds = record.recoveryHolds?.filter((item) => item.toLowerCase() !== key);
        return await save(record, options);
      }, options);
    }, options);
  });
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
) {
  if (!savedLink(before, attempt.repository, attempt.number)) {
    return changeRun(before.runId, change, true, options);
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
        return change(record);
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
    if (claim.status !== "reserved" || claim.digest !== undefined) {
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
        if (record.scope.kind === "prs") {
          const tracked = record.pullRequests?.find((item) =>
            item.pullRequest.repository.toLowerCase() === request.repository.toLowerCase() &&
            item.pullRequest.number === request.number
          );
          const checkout = record.repairCheckouts?.find((item) =>
            item.repository.toLowerCase() === request.repository.toLowerCase() &&
            item.number === request.number && item.status === "created"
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
  const released = held?.releasedAt !== undefined;
  const retiredRetry = allowRetired && released && handoff.launchRetiredAt !== undefined &&
    held.releasedAt === handoff.launchRetiredAt;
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
          const last = rely(await target?.(record));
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
        const next = recordPrFailedLaunchRecovery(record, {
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
  /** The verified turn, when the CLI started this worker. */
  verifiedTurn?: string,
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
      if (verifiedTurn) handoff.verifiedTurn = verifiedTurn;
      if (handoff.allowanceReservation && !handoff.allowanceReservation.releasedAt) {
        handoff.allowanceReservation.releasedAt = nowIso(options);
      }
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
        pending.outcome || pending.coordinatorGeneration !== record.coordinator.generation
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

/** Attach a single native follow-up to its already reserved continuation. */
export function recordExternalContinuation(
  runId: string,
  key: string,
  id: string,
  evidence: import("./external_receipt.ts").ExternalReceipt,
  digest: string,
  repairRefsDigest: string,
  options: DirectorOptions = {},
): Promise<RunRecord> {
  return changeRun(
    runId,
    (record) => {
      requireRecovered(record, key);
      const assignment = activeAssignment(record, key), continuation = assignment?.continuation;
      if (
        !assignment || !["claude-code", "agy", "codex"].includes(assignment.worker.tool) ||
        !continuation || continuation.id !== id || continuation.outcome || continuation.external ||
        assignment.worker.sessionRef !== evidence.sessionId ||
        assignment.worktreeDigest !== digest ||
        !/^[a-f0-9]{64}$/.test(repairRefsDigest)
      ) {
        throw new DirectorRefusal(
          "conflict",
          "The external continuation changed before preparation",
        );
      }
      continuation.external = {
        ...evidence,
        coordinatorSessionId: record.coordinator.sessionId,
        repairRefsDigest,
      };
      return record;
    },
    true,
    options,
  );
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
      continuation.id !== id || continuation.outcome || continuation.native ||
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
  receiptExpected?: string,
  recheckNativeReceipt?: () => Promise<NativeDelivery | undefined>,
): Promise<RunRecord> {
  const commit = () =>
    changeRun(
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
          pending?.skill === "fix-pr" && pending.continuation?.native &&
          (!delivery || !receiptExpected ||
            delivery.observedGeneration !== current.coordinator.generation)
        ) {
          throw new DirectorRefusal("conflict", "The native repair delivery has not been verified");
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
        const withQuestion = question ? addPendingQuestion(verified, question) : verified;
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
      true,
      options,
    );
  return recheckNativeReceipt
    ? refusing(() => withFileLock(ownershipLockPath(options), commit, options))
    : commit();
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
        const next = advanceTransfer(record, id, from, to);
        const intent = next.transferIntents!.find((item) => item.id === id)!;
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
export function recordTransferOutcome(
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
  return changeRun(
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
          hasBlockingQuestion(record, expected.key, assignmentAllowances(current))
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
        hasBlockingQuestion(record, assignment.key, assignmentAllowances(current))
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

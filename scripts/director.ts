/** Laptop Director entry point. A Codex coordinator starts its Codex handoffs with its own agent tool. */
import { fromFileUrl } from "@std/path";
import { challengeCodexOverride } from "../src/director/codex_reservation_override.ts";
import {
  dispatchAgy,
  dispatchClaude,
  issueTarget,
  observeCodexHandoff,
  prepareCodexHandoff,
  resumeAgy,
  resumeClaude,
  selectedReadiness,
} from "../src/director/dispatch.ts";
import {
  type LaunchCodex,
  resumeCodex,
  startCodexHandoff,
  startReturnedHandoff,
} from "../src/director/codex_worker.ts";
import { githubExistingWorkWithHistory, githubReadiness } from "../src/director/readiness.ts";
import type { ReadinessSource } from "../src/director/readiness.ts";
import {
  activeAssignment,
  findFinalContinuationRecovery,
  OPERATIONAL_BLOCKER_STEPS,
  type OperationalBlockerStep,
  type RunScope,
} from "../src/director/record.ts";
import {
  createPrHistoryReader,
  openPrHistory,
  type PrHistoryReader,
} from "../src/director/pr_history.ts";
import {
  type DiscoveryProducer,
  refreshDirectorDiscovery,
} from "../src/director/discovery_seam.ts";
import {
  type DirectorIssue,
  discover,
  type DiscoverySource,
  issueKey,
  rememberDiscovery,
} from "../src/director/discovery.ts";
import { githubDiscovery } from "../src/director/discovery_github.ts";
import { pullRequestScopeFor } from "../src/director/pull_request_invocation.ts";
import { urgentScopeFor } from "../src/director/urgent_selection.ts";
import { approveUrgentEpic } from "../src/director/urgent_epic_approval.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import {
  attestCodexOverride,
  attestOperationalBlocker,
  attestReply,
  challengeOperationalBlocker,
  challengeReply,
  completeIssueRun,
  completePrRun,
  defaultOperationalBlockerSource,
  type DirectorOptions,
  type OperationalBlockerRequest,
  type OperationalBlockerSource,
  prepareMonitorWait,
  type QuestionTarget,
  reconcileWorkerNotices,
  recordAnswer,
  recordObstacleReview,
  refreshPullRequestRun,
  requestDecision,
  requestRepairForcePush,
  startOrResumeRun,
  workerStatus,
} from "../src/director/run.ts";
import {
  type IssueContinuationRecoveryOptions,
  reconcileHeldAssignment,
  recoverIssueContinuation,
  type RecoverySources,
  resumeAndReconcile,
} from "../src/director/recovery.ts";
import { type ClaudeCapacityCache, readClaudeCapacity } from "../src/director/claude_capacity.ts";
import { readAgyClaudeUsage } from "../src/director/quota.ts";
import { inspectToolCapacity } from "../src/director/tool_capacity.ts";
import {
  captureCoordinatorLimit,
  type CoordinatorLimitEvent,
} from "../src/director/coordinator_limit.ts";
import { githubPullRequests } from "../src/director/pull_requests.ts";
import { runLocalMonitor } from "../src/director/monitor_run.ts";
import { workerChecks } from "../src/director/worker_notices.ts";
import type { MonitorClock } from "../src/director/monitor.ts";
import type { PullRequestSource } from "../src/director/pull_request_refresh.ts";
import { replanRun } from "../src/director/plan_run.ts";
import type { PlanEvidence } from "../src/director/plan.ts";
import {
  attestPlan,
  challengePlan,
  githubPlanSource,
  type IssueWorkEvidence,
  type PlanSource,
  readAssessedPlan,
  refreshRoutedPlan,
} from "../src/director/plan_assessment.ts";
import {
  assessedStaleSource,
  attestStale,
  challengeStale,
} from "../src/director/stale_assessment.ts";
import {
  judgeIssueStart,
  type QueueSource,
  refreshReviewQueue,
} from "../src/director/queue_run.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { liveIdleEvidence } from "../src/director/idle_source.ts";
import { verifyNewWorkPolicy } from "../src/director/work_policy.ts";
import {
  attestDraftHandover,
  challengeDraftHandover,
  githubHandoverSource,
  type HandoverSource,
  heldDraftNotices,
} from "../src/director/draft_handover.ts";
import { releaseDraft } from "../src/director/draft_release.ts";
import { attestEpic, challengeEpic, epicAgrees } from "../src/director/epic_assessment.ts";
import {
  attestClosed,
  challengeClosed,
  type ClosedSource,
  closedVerified,
  githubClosedSource,
} from "../src/director/closed_assessment.ts";
import { isRunId, listRuns, readRun } from "../src/director/store.ts";
import { currentRoutingCapacity, routingCapacity } from "../src/director/routing_capacity.ts";
import type { PendingReservationRef } from "../src/director/terminal_capacity.ts";
import {
  assessedTransferCapacity,
  attestTransfer,
  challengeTransfer,
  currentTransferCapacity,
} from "../src/director/transfer_capacity.ts";
import { localRecoverySource } from "../src/director/recovery_source.ts";
import {
  liveObsoletePrRecoveryPlan,
  livePrRecoveryPlan,
  liveRecoveryPlan,
} from "../src/director/recovery_plan.ts";
import {
  liveUnusedRepairRelease,
  prepareRepairCheckout,
  reconcileRepairCheckout,
  type RepairCheckoutDependencies,
} from "../src/director/repair_checkout.ts";
import {
  type InventorySource,
  inventoryWork,
  registerPatch,
  retirePatch,
} from "../src/director/inventory.ts";
import {
  localPrWorktreeSource,
  observePrWorktree,
  type PrWorktreeSource,
} from "../src/director/pr_worktree_progress.ts";
import { checkIssueDraft, type DraftSources } from "../src/director/issue_draft.ts";
import { type IssuePrSource, observeIssuePr } from "../src/director/issue_pr_progress.ts";
import { type IssueWorktreeSource, observeIssueWorktree } from "../src/director/issue_worktree.ts";
import {
  observeNativeContinuation,
  prepareNativeContinuation,
  readNativeContinuationInstruction,
} from "../src/director/native_continue.ts";
import {
  type ExternalObservationDependencies,
  observeExternalContinuation,
} from "../src/director/external_continue.ts";
import {
  attestPrAttribution,
  challengePrAttribution,
  type PrAttributionSource,
} from "../src/director/pr_attribution.ts";
import { githubPrHandoffSource, withStartCheck } from "../src/director/pr_handoff_source.ts";
import { prepareDirectReview } from "../src/director/direct_review.ts";
import { attestSmallFix, challengeSmallFix } from "../src/director/small_fix_assessment.ts";
import {
  reconcilePlanCapacityQuestions,
  reviewerAllowanceFor,
  withAgyClaudeCapacity,
  withCodexCapacity,
  withOperatorLimits,
  withToolCapacity,
} from "../src/director/capacity_plan.ts";
import { CodexCapacityCache, readCodexCapacity } from "../src/director/codex_capacity.ts";
import {
  showLocalAlert,
  verifyAlertChannel,
  watchCoordinatorLimit,
} from "../src/director/limit_watch.ts";
import { readReviewRanks, withReviewerEligibility } from "../src/director/reviewer_eligibility.ts";
import {
  type Allowance,
  attestOperatorAvailability,
  attestOperatorLimit,
  type CapacityReading,
  challengeOperatorLimit,
  correctOperatorLimit,
  inspectOperatorCapacity,
  readProviderCapacity,
  reconcileOperatorLimit,
  type ResetInput,
} from "../src/director/operator_capacity.ts";
import { requireOwnedRun } from "../src/director/authority.ts";
import { verifyCoordinator } from "../src/director/identity.ts";
import { readDirectorInvocation } from "../src/director/invocation.ts";
import {
  deliverPrRepairTarget,
  finishPrHandoff,
  launchPrHandoff,
  preparePrHandoff,
  type PrHandoffSource,
  verifyPrRepairTarget,
} from "../src/director/pr_handoff.ts";
import type { ResolveCliDeps, resolveTargetCli } from "./resolve-fix-pr-target.ts";
import type { ClaudeOutcome, ClaudeTurn } from "../src/director/claude.ts";
import type { AgyOutcome } from "../src/director/agy.ts";
import { chooseEffort, codexEfforts, type EffortContext } from "../src/director/effort.ts";
import {
  decidedRoute,
  githubPickup,
  launchOpusFallback,
  type PickupSource,
  prepareOpusFallback,
  reconcileOpusFallback,
} from "../src/director/routing.ts";
import {
  githubTransferSource,
  launchOpusTransfer,
  prepareOpusTransfer,
  reconcileOpusTransfer,
  transferRecoveryEvidence,
  type TransferSource,
  transferTarget,
} from "../src/director/transfer.ts";
import {
  attestRepairReassignment,
  challengeRepairReassignment,
  checkPreparedRepairReassignment,
  prepareRepairReassignment,
  type ReassignmentSources,
} from "../src/director/repair_reassignment.ts";
import { verifyReassignmentIntent } from "../src/director/run.ts";
import {
  launchStaleCorrection,
  prepareStaleCorrection,
  reconcileStaleCorrection,
  type StaleSource,
} from "../src/director/stale.ts";

interface CommandOptions {
  assessmentInput?: unknown;
  closedSource?: ClosedSource;
  watchReady?: () => Promise<void>;
  director?: DirectorOptions;
  idleEvidence?: Parameters<typeof prepareMonitorWait>[1];
  monitorClock?: MonitorClock;
  recoveryInspect?: RecoverySources["inspect"];
  checkRecoveryPlan?: Parameters<typeof reconcileHeldAssignment>[2]["checkPlan"];
  coordinatorLimit?: () => Promise<CoordinatorLimitEvent | undefined>;
  displayCoordinatorAlert?: () => Promise<void>;
  readiness?: ReadinessSource;
  discover?: DiscoveryProducer;
  discoverySource?: DiscoverySource;
  verifyEpic?: (issue: DirectorIssue) => Promise<boolean>;
  verifyClosed?: (issue: DirectorIssue) => Promise<boolean>;
  verifyTrackedIssue?: (key: string) => Promise<boolean>;
  pullRequests?: PullRequestSource;
  planEvidence?: PlanEvidence;
  readPlanEvidence?: () => Promise<PlanEvidence>;
  planSource?: PlanSource;
  draftSources?: DraftSources;
  issuePrSource?: IssuePrSource;
  inventorySource?: InventorySource;
  issueWorktreeSource?: IssueWorktreeSource;
  prAttributionSource?: PrAttributionSource;
  handoverSource?: HandoverSource;
  queueSource?: QueueSource;
  repairCheckoutDependencies?: RepairCheckoutDependencies;
  prWorktreeSource?: PrWorktreeSource;
  stoppedRepairDependencies?: import("../src/director/stopped_repair.ts").StoppedRepairDependencies;
  externalObservationDependencies?: ExternalObservationDependencies;
  operationalBlockerSource?: OperationalBlockerSource;
  issueHistory?: () => import("../src/director/pr_history.ts").PrHistoryReader;
  queueLimit?: number | null;
  prHandoffSource?: PrHandoffSource;
  resolveRepairTarget?: typeof resolveTargetCli;
  resolveRepairDeps?: ResolveCliDeps;
  launchPrAgy?: typeof import("../src/director/agy.ts").runAgyPrAction;
  claudeBusy?: () => Promise<boolean>;
  codexLevels?: (model: string) => Promise<string[]>;
  pickup?: PickupSource;
  capacity?: PickupSource["capacity"];
  launch?: (turn: ClaudeTurn) => Promise<ClaudeOutcome>;
  launchCodex?: LaunchCodex;
  isCodexIdle?: typeof import("../src/director/codex_exec.ts").codexExecIdle;
  isIdle?: (session: string) => Promise<boolean>;
  verifySession?: (session: string, model: string, effort: string) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
  ultracodeEvidence?:
    import("../src/director/dispatch.ts").ClaudeDispatchOptions["ultracodeEvidence"];
  transferSource?: TransferSource;
  reassignmentSources?: ReassignmentSources;
  triage?: StaleSource;
  transferStopped?: (
    assignment: import("../src/director/record.ts").Assignment,
  ) => Promise<boolean>;
  launchTransfer?: typeof import("../src/director/agy.ts").runAgyTransfer;
  launchAgy?: (repo: string, number: number, model: string, home: string) => Promise<AgyOutcome>;
  agyClaudeUsage?: () => Promise<
    { status: import("../src/director/quota.ts").Capacity; resetAt?: string }
  >;
  agyGeminiUsage?: () => Promise<
    { status: import("../src/director/quota.ts").Capacity; resetAt?: string }
  >;
  toolCapacity?: (allowance: Allowance) => Promise<import("../src/director/quota.ts").Capacity>;
  codexCapacity?: () => Promise<
    { status: import("../src/director/quota.ts").Capacity; resetAt?: string }
  >;
  reviewRanks?: () => Promise<import("../src/director/reviewer_eligibility.ts").ReviewRanks>;
  verifyAgyWorktree?: (path: string, repo: string, number: number) => Promise<boolean>;
  isAgyIdle?: () => Promise<boolean>;
  verifyAgySession?: (session: string, model: string) => Promise<boolean>;
  continueAgy?: (
    input: Parameters<typeof import("../src/director/agy.ts").runAgyContinuation>[0],
  ) => Promise<AgyOutcome>;
  continuationRecovery?: Partial<IssueContinuationRecoveryOptions>;
}

function issueNumber(value: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) throw new Error("Issue number must be positive");
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error("Issue number is too large");
  return number;
}

function parseOperationalBlockerArgs(rest: string[]): {
  runId: string;
  request: OperationalBlockerRequest;
} {
  if (rest.length < 6) {
    throw new Error(
      "Usage: challenge-operational-blocker|attest-operational-blocker <run-id> <issue-repo> <issue> <operation> <candidate-repo> <candidate-issue> [<candidate-repo> <candidate-issue> ...] [--pr <pr-repo> <pr-number>] [--assignment <key>] [--handoff <handoff-id>]",
    );
  }
  const [runId, issueRepo, issueText, opText, ...tail] = rest;
  const affectedNumber = issueNumber(issueText);
  if (!OPERATIONAL_BLOCKER_STEPS.includes(opText as OperationalBlockerStep)) {
    throw new Error(`Unsupported operational blocker step: ${opText}`);
  }
  const operation = opText as OperationalBlockerStep;
  let pullRequest: { repository: string; number: number } | undefined;
  let assignment: string | undefined;
  let handoffId: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < tail.length; i++) {
    const token = tail[i];
    if (token === "--pr") {
      if (pullRequest || i + 2 >= tail.length) throw new Error("Invalid --pr option");
      pullRequest = { repository: tail[i + 1], number: issueNumber(tail[i + 2]) };
      i += 2;
      continue;
    }
    if (token === "--assignment") {
      if (assignment !== undefined || i + 1 >= tail.length) {
        throw new Error("Invalid --assignment option");
      }
      assignment = tail[++i];
      continue;
    }
    if (token === "--handoff") {
      if (handoffId !== undefined || i + 1 >= tail.length) {
        throw new Error("Invalid --handoff option");
      }
      handoffId = tail[++i];
      continue;
    }
    if (token.startsWith("--")) {
      throw new Error(`Unsupported operational blocker option: ${token}`);
    }
    positionals.push(token);
  }
  if (positionals.length < 2 || positionals.length % 2 !== 0) {
    throw new Error("Candidate tooling issues must be supplied as <repo> <issue> pairs");
  }
  const candidates = [];
  for (let i = 0; i < positionals.length; i += 2) {
    candidates.push({ repo: positionals[i], number: issueNumber(positionals[i + 1]) });
  }
  return {
    runId,
    request: {
      issue: `${issueRepo}#${affectedNumber}`,
      operation,
      ...(pullRequest ? { pullRequest } : {}),
      ...(assignment !== undefined ? { assignment } : {}),
      ...(handoffId !== undefined ? { handoffId } : {}),
      candidates,
    },
  };
}

function selectEffort(token: string | undefined, supported: string[]) {
  const contexts: Record<string, EffortContext> = {
    "auto:ordinary": "ordinary",
    "auto:sensitive": "sensitive",
    "auto:repeated-defect": "repeated-defect",
    "auto:new-finding": "new-finding",
  };
  const choice = chooseEffort({
    context: token && contexts[token] ? contexts[token] : "ordinary",
    supported,
    supportedDefault: "high",
    ...(token && !contexts[token] ? { explicit: token } : {}),
  });
  if ("error" in choice) throw new Error(choice.error);
  return choice;
}

/** A pull request with its full repository name, as `owner/repo#number`. */
function pullRequestRef(token: string): { repository: string; number: number } {
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(token);
  if (!match || !Number.isSafeInteger(Number(match[2]))) {
    throw new Error("Name the pull request as <owner/repo>#<number>");
  }
  return { repository: match[1], number: Number(match[2]) };
}

/** Read what an `ask` command holds. A command that leaves it out saves nothing. */
function askedQuestion(rest: string[]): { target: QuestionTarget; text: string } {
  const [, form, ...values] = rest;
  if (form === "--pr" && values.length === 2) {
    return {
      target: { holds: "pull-request", pullRequest: pullRequestRef(values[0]) },
      text: values[1],
    };
  }
  if (form === "--whole-run" && values[0] === "--about" && values.length === 3) {
    return {
      target: {
        holds: "run",
        pullRequest: values[1] === "none" ? null : pullRequestRef(values[1]),
      },
      text: values[2],
    };
  }
  if (form === "--whole-run" && values[0] !== "--about") {
    throw new Error(
      "Say what a question for the whole run is about: --about <owner/repo>#<number> or --about none",
    );
  }
  if (rest.length === 3 && !form.startsWith("--")) {
    return { target: { assignment: form }, text: values[0] };
  }
  throw new Error(
    "Say what the question holds: ask <run-id> <assignment> <question>, ask <run-id> --pr <owner/repo>#<number> <question> or ask <run-id> --whole-run --about <owner/repo>#<number>|none <question>",
  );
}

export async function directorCommand(
  args: string[],
  options: CommandOptions = {},
): Promise<unknown> {
  const [command, ...rest] = args;
  if ((command === "status" || command === "observe-workers") && rest.length === 1) {
    if (command === "observe-workers") {
      await reconcileWorkerNotices(rest[0], {
        ...options.director,
        inspectAllowanceWorker: options.recoveryInspect ?? options.director?.inspectAllowanceWorker,
      });
    }
    const inspect = command === "observe-workers"
      ? options.recoveryInspect ?? localRecoverySource(options.director)
      : undefined;
    return await workerStatus(rest[0], options.director, inspect);
  }
  if (command === "ask" && !(rest.length > 3 && rest[2] === "--force-push")) {
    const { target, text } = askedQuestion(rest);
    return await requestDecision(rest[0], target, text, options.director);
  }
  if (command === "ask" && rest.length >= 3 && rest[2] === "--force-push") {
    const [runId, assignment, , ...flags] = rest;
    const allowed = [
      "--handoff",
      "--target",
      "--repo-dir",
      "--expected-local",
      "--expected-remote",
      "--expected-base",
      "--checks-file",
      "--reason",
      "--outstanding-ci",
    ] as const;
    const values: Partial<Record<(typeof allowed)[number], string>> = {};
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i] as (typeof allowed)[number];
      if (!allowed.includes(flag) || values[flag] !== undefined) {
        throw new Error(`Unsupported or repeated ask --force-push argument: ${flags[i]}`);
      }
      const value = flags[++i];
      if (!value || value.startsWith("--")) throw new Error(`${flag} needs a value`);
      values[flag] = value;
    }
    const required = [
      "--handoff",
      "--target",
      "--repo-dir",
      "--expected-local",
      "--expected-remote",
      "--expected-base",
      "--checks-file",
      "--reason",
    ] as const;
    if (required.some((flag) => !values[flag])) {
      throw new Error("All prepared repair force-push fields are required");
    }
    return await requestRepairForcePush(
      runId,
      assignment,
      {
        handoffId: values["--handoff"]!,
        target: values["--target"]!,
        repoDir: values["--repo-dir"]!,
        localCommit: values["--expected-local"]!,
        remoteCommit: values["--expected-remote"]!,
        baseCommit: values["--expected-base"]!,
        checksFile: values["--checks-file"]!,
        reason: values["--reason"]!,
        ...(values["--outstanding-ci"] ? { outstandingCi: values["--outstanding-ci"] } : {}),
      },
      options.director,
    );
  }
  if (command === "answer" && rest[1]?.startsWith("--")) {
    const [id, form, ...values] = rest;
    if (
      !(form === "--pr" && values.length === 3) && !(form === "--whole-run" && values.length === 2)
    ) {
      throw new Error(
        "Use answer <run-id> --pr <owner/repo>#<number> <question-id> <reply-id> or answer <run-id> --whole-run <question-id> <reply-id>",
      );
    }
    const [question, reply] = values.slice(-2);
    const target = form === "--pr"
      ? { pullRequest: pullRequestRef(values[0]) }
      : { wholeRun: true as const };
    const saved = await recordAnswer(id, question, reply, options.director, target);
    return saved.pendingQuestions.find((entry) => entry.id === question);
  }
  if (
    command === "answer" &&
    (rest.length === 4 || (rest.length === 6 && rest[4] === "--checks-file"))
  ) {
    const [id, assignment, question, reply] = rest;
    const checksFile = rest.length === 6 ? rest[5] : undefined;
    if (checksFile !== undefined && (!checksFile.trim() || checksFile.startsWith("--"))) {
      throw new Error("--checks-file needs a value");
    }
    const answerOptions = checksFile
      ? { ...options.director, repairChecksFile: checksFile }
      : options.director;
    const saved = await recordAnswer(id, question, reply, answerOptions, { assignment });
    return saved.pendingQuestions.find((entry) => entry.id === question);
  }
  const nativeReceipt = {
    verifyWorktree: options.verifyAgyWorktree,
    fingerprint: options.fingerprint,
    repair: options.stoppedRepairDependencies,
  };
  if (
    [
      "prepare-pr",
      "prepare-direct-review",
      "prepare-repair-checkout",
      "resume-claude",
      "resume-codex",
      "resume-agy",
      "prepare-codex-continuation",
      "recover-issue-continuation",
    ].includes(command)
  ) {
    const marker = rest.indexOf("--minimums");
    if (marker !== -1) {
      if (marker !== rest.length - 2) throw new Error("--minimums must be the final option");
      let parsed: unknown;
      try {
        parsed = JSON.parse(rest[marker + 1]);
      } catch {
        throw new Error("Invalid allowance minimums");
      }
      if (
        !parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        Object.entries(parsed).length === 0 || Object.entries(parsed).some(([key, value]) =>
          !["codex", "claude-code", "agy-gemini", "agy-claude-gpt"].includes(key) ||
          typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1
        )
      ) {
        throw new Error("Invalid allowance minimums");
      }
      options = { ...options, director: { ...options.director, allowanceMinimums: parsed } };
      rest.splice(marker, 2);
    }
  }
  if (command === "watch-limit" && rest.length === 1) {
    return await watchCoordinatorLimit(rest[0], { ...options.director, ready: options.watchReady });
  }
  if (command === "read-codex-continuation" && rest.length === 3) {
    return await readNativeContinuationInstruction(rest[0], rest[1], rest[2], options.director, {
      verifyWorktree: options.verifyAgyWorktree,
      fingerprint: options.fingerprint,
      pullRequests: options.pullRequests,
      checkout: options.stoppedRepairDependencies?.checkout,
    });
  }
  if (command === "find-epics" && rest.length === 0) {
    const identity = await verifyCoordinator(options.director);
    await (options.director?.readInvocation ?? readDirectorInvocation)(
      identity,
      options.director ?? {},
    );
    return await (options.discoverySource ?? githubDiscovery()).openEpics();
  }
  let runId = rest[0];
  if (command === "resume" && rest.length === 0) {
    const identity = await verifyCoordinator(options.director);
    await (options.director?.readInvocation ?? readDirectorInvocation)(
      identity,
      options.director ?? {},
    );
    const runs = await listRuns(options.director);
    const candidates = runs.filter((item) => "record" in item && item.record.status !== "complete");
    if (!runs.some((item) => "unreadable" in item) && candidates.length === 1) {
      runId = candidates[0].runId;
    }
  }
  if (command === "challenge-codex-override" && rest.length === 1) {
    return await challengeCodexOverride(runId, options.director);
  }
  if (command === "attest-codex-override" && rest.length === 1) {
    return await attestCodexOverride(runId, options.assessmentInput, options.director);
  }
  if (
    command === "challenge-operational-blocker" || command === "attest-operational-blocker"
  ) {
    const { runId: blockerRunId, request } = parseOperationalBlockerArgs(rest);
    const source = options.operationalBlockerSource ?? defaultOperationalBlockerSource({
      discoveryIssue: options.discoverySource?.issue,
      pullRequests: options.pullRequests,
      issueHistory: options.issueHistory ?? options.prHandoffSource?.issueHistory ??
        options.queueSource?.issueHistory,
      prWorktree: options.prWorktreeSource ?? localPrWorktreeSource(options.director),
    });
    if (command === "challenge-operational-blocker") {
      return await challengeOperationalBlocker(blockerRunId, request, options.director, source);
    }
    return await attestOperationalBlocker(
      blockerRunId,
      request,
      options.assessmentInput,
      options.director,
      source,
    );
  }
  if (command === "challenge-limit" && (rest.length === 2 || rest.length === 3)) {
    return await challengeOperatorLimit(
      runId,
      rest[1] as Allowance,
      options.director ?? {},
      rest[2],
    );
  }
  if (command === "attest-limit" && rest.length === 2) {
    const input = options.assessmentInput;
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("A structured exhaustion judgment is required on stdin");
    }
    const body = input as Record<string, unknown>;
    const allowedKeys = new Set([
      "digest",
      "exhausted",
      "resetUntil",
      "resetAt",
      "timeZone",
      "messageId",
      "interveningDigest",
      "noSupersedingCorrection",
    ]);
    if (
      Object.keys(body).some((key) => !allowedKeys.has(key)) ||
      typeof body.digest !== "string" || body.exhausted !== true ||
      (body.resetUntil !== undefined && typeof body.resetUntil !== "string") ||
      (body.resetAt !== undefined && typeof body.resetAt !== "string") ||
      (body.timeZone !== undefined && typeof body.timeZone !== "string") ||
      (body.messageId !== undefined && typeof body.messageId !== "string") ||
      (body.interveningDigest !== undefined && typeof body.interveningDigest !== "string") ||
      (body.noSupersedingCorrection !== undefined &&
        typeof body.noSupersedingCorrection !== "boolean")
    ) {
      throw new Error("A structured exhaustion judgment is required on stdin");
    }
    const reset: ResetInput | undefined = body.resetUntil !== undefined ||
        body.resetAt !== undefined || body.timeZone !== undefined ||
        body.messageId !== undefined || body.interveningDigest !== undefined ||
        body.noSupersedingCorrection !== undefined
      ? {
        ...(body.resetUntil !== undefined ? { resetUntil: body.resetUntil as string } : {}),
        ...(body.resetAt !== undefined ? { resetAt: body.resetAt as string } : {}),
        ...(body.timeZone !== undefined ? { timeZone: body.timeZone as string } : {}),
        ...(body.messageId !== undefined ? { messageId: body.messageId as string } : {}),
        ...(body.interveningDigest !== undefined
          ? { interveningDigest: body.interveningDigest as string }
          : {}),
        ...(body.noSupersedingCorrection !== undefined
          ? { noSupersedingCorrection: body.noSupersedingCorrection as boolean }
          : {}),
      }
      : undefined;
    const recorded = await attestOperatorLimit(
      runId,
      rest[1] as Allowance,
      body.digest,
      true,
      options.director,
      reset,
    );
    return recorded.resetAt ? { recorded: true, ...recorded } : { recorded: true };
  }
  if (command === "correct-limit" && rest.length === 2) {
    const input = options.assessmentInput;
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("A structured correction judgment is required on stdin");
    }
    const body = input as Record<string, unknown>;
    const allowedKeys = new Set([
      "digest",
      "corrected",
      "available",
      "resetUntil",
      "resetAt",
      "timeZone",
    ]);
    if (
      Object.keys(body).some((key) => !allowedKeys.has(key)) ||
      typeof body.digest !== "string" || body.corrected !== true ||
      (body.available !== undefined && typeof body.available !== "boolean") ||
      (body.resetUntil !== undefined && typeof body.resetUntil !== "string") ||
      (body.resetAt !== undefined && typeof body.resetAt !== "string") ||
      (body.timeZone !== undefined && typeof body.timeZone !== "string")
    ) {
      throw new Error("A structured correction judgment is required on stdin");
    }
    const reset: ResetInput | undefined =
      body.resetUntil !== undefined || body.resetAt !== undefined || body.timeZone !== undefined
        ? {
          ...(body.resetUntil !== undefined ? { resetUntil: body.resetUntil as string } : {}),
          ...(body.resetAt !== undefined ? { resetAt: body.resetAt as string } : {}),
          ...(body.timeZone !== undefined ? { timeZone: body.timeZone as string } : {}),
        }
        : undefined;
    return await correctOperatorLimit(
      runId,
      rest[1] as Allowance,
      body.digest,
      {
        corrected: true,
        ...(body.available !== undefined ? { available: body.available as boolean } : {}),
      },
      options.director,
      reset,
    );
  }
  if (command === "attest-availability" && rest.length === 2) {
    const input = options.assessmentInput;
    if (
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).sort().join(",") !== "available,digest" ||
      typeof (input as { digest?: unknown }).digest !== "string" ||
      (input as { available?: unknown }).available !== true
    ) throw new Error("A structured availability judgment is required on stdin");
    const allowance = rest[1] as Allowance;
    await attestOperatorAvailability(
      runId,
      allowance,
      (input as { digest: string }).digest,
      true,
      options.director,
      allowance === "codex"
        ? options.codexCapacity
        : allowance === "agy-claude-gpt"
        ? options.agyClaudeUsage
        : allowance === "agy-gemini"
        ? options.agyGeminiUsage
        : undefined,
    );
    return { recorded: true };
  }
  if (command === "reconcile-limit" && rest.length === 2) {
    const allowance = rest[1] as Allowance;
    await reconcileOperatorLimit(
      runId,
      allowance,
      options.director,
      allowance === "codex"
        ? options.codexCapacity
        : allowance === "agy-claude-gpt"
        ? options.agyClaudeUsage
        : allowance === "agy-gemini"
        ? options.agyGeminiUsage
        : undefined,
    );
    return { reconciled: true };
  }
  if (
    (command === "challenge-human-closed" || command === "attest-human-closed") && rest.length >= 4
  ) {
    const issue = { repo: rest[1], number: issueNumber(rest[2]) };
    const comments = rest.slice(3).map(issueNumber);
    if (command === "challenge-human-closed") {
      return await challengeClosed(
        runId,
        issue,
        [],
        options.director,
        options.closedSource,
        comments,
      );
    }
    const input = options.assessmentInput;
    if (
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).sort().join(",") !== "complete,digest" ||
      typeof (input as { digest?: unknown }).digest !== "string" ||
      (input as { complete?: unknown }).complete !== true
    ) throw new Error("A structured completion judgment is required on stdin");
    await attestClosed(
      runId,
      issue,
      [],
      (input as { digest: string }).digest,
      true,
      options.director,
      options.closedSource,
      comments,
    );
    return { recorded: true };
  }
  if (
    (command === "challenge-closed" || command === "attest-closed") && rest.length >= 5 &&
    rest.length % 2 === 1
  ) {
    const issue = { repo: rest[1], number: issueNumber(rest[2]) };
    const pulls = [];
    for (let index = 3; index < rest.length; index += 2) {
      pulls.push({ repo: rest[index], number: issueNumber(rest[index + 1]) });
    }
    if (command === "challenge-closed") {
      return await challengeClosed(runId, issue, pulls, options.director, options.closedSource);
    }
    const input = options.assessmentInput;
    if (
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).sort().join(",") !== "complete,digest" ||
      typeof (input as { digest?: unknown }).digest !== "string" ||
      (input as { complete?: unknown }).complete !== true
    ) {
      throw new Error("A structured completion judgment is required on stdin");
    }
    await attestClosed(
      runId,
      issue,
      pulls,
      (input as { digest: string }).digest,
      true,
      options.director,
      options.closedSource,
    );
    return { recorded: true };
  }
  if (command === "challenge-epic" && rest.length === 4) {
    return await challengeEpic(
      runId,
      { repo: rest[1], number: issueNumber(rest[2]) },
      rest[3],
      options.director,
      options.discoverySource?.issue,
    );
  }
  if (command === "attest-epic" && rest.length === 4) {
    const input = options.assessmentInput;
    if (
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).sort().join(",") !== "agrees,digest" ||
      typeof (input as { digest?: unknown }).digest !== "string" ||
      (input as { agrees?: unknown }).agrees !== true
    ) {
      throw new Error("A structured design judgment is required on stdin");
    }
    await attestEpic(
      runId,
      { repo: rest[1], number: issueNumber(rest[2]) },
      rest[3],
      (input as { digest: string }).digest,
      true,
      options.director,
      options.discoverySource?.issue,
    );
    return { recorded: true };
  }
  const verifyEpic = options.verifyEpic ??
    (isRunId(runId ?? "")
      ? (issue: DirectorIssue) => epicAgrees(runId, issue, options.director)
      : undefined);
  const verifyClosed = options.verifyClosed ??
    (isRunId(runId ?? "")
      ? (issue: DirectorIssue) =>
        closedVerified(runId, issue, options.director, options.closedSource)
      : () => Promise.resolve(false));
  const startChecked = (id: string, queue: QueueSource) =>
    withStartCheck(id, queue, options.director, {
      attribution: options.prAttributionSource,
      pullRequests: options.pullRequests,
      recoveryInspect: options.recoveryInspect,
      repairPlace: options.repairCheckoutDependencies,
    });
  const handoverSource = () =>
    options.handoverSource ?? githubHandoverSource(options.pullRequests?.open);
  const queueSource = options.queueSource ??
    (isRunId(runId ?? "")
      ? startChecked(runId, {
        ...githubQueueSource(runId, options.director, options.pullRequests),
        issueHistory: () => activePass?.history ?? openPrHistory(),
      })
      : undefined);
  interface PlanningPass {
    history: PrHistoryReader;
    discoveries: Map<
      string,
      Promise<import("../src/director/discovery_seam.ts").DiscoverySnapshot>
    >;
    planSource: PlanSource;
    codexCache: CodexCapacityCache;
    claudeCache: ClaudeCapacityCache;
    readUnder?: DirectorOptions["readUnder"];
  }
  let activePass: PlanningPass | undefined;
  const passDirectorOptions = (): DirectorOptions => ({
    ...options.director,
    ...(activePass
      ? {
        codexCapacityCache: activePass.codexCache,
        claudeCapacityCache: activePass.claudeCache,
        ...(activePass.readUnder ? { readUnder: activePass.readUnder } : {}),
      }
      : {}),
  });
  const liveReading = async (allowance: Allowance): Promise<CapacityReading> => {
    if (options.toolCapacity) return { status: await options.toolCapacity(allowance) };
    const dir = passDirectorOptions();
    return await inspectToolCapacity(runId, allowance, dir, {
      provider: (name) => {
        const override = name === "codex"
          ? options.codexCapacity
          : name === "agy-claude-gpt"
          ? options.agyClaudeUsage
          : name === "agy-gemini"
          ? options.agyGeminiUsage
          : undefined;
        return override ? override() : readProviderCapacity(name, dir);
      },
    });
  };
  const liveCapacity = async (allowance: Allowance) => (await liveReading(allowance)).status;
  const applyCapacity = async (evidence: PlanEvidence) => {
    const dir = passDirectorOptions();
    return withReviewerEligibility(
      options.readPlanEvidence || options.planEvidence
        ? await withOperatorLimits(
          await withCodexCapacity(
            await withAgyClaudeCapacity(
              evidence,
              options.agyClaudeUsage ??
                (() => readAgyClaudeUsage(dir.now?.(), dir.env)),
            ),
            options.codexCapacity ?? (() => readCodexCapacity(dir)),
          ),
          async (allowance) => {
            if (!isRunId(runId ?? "")) return "unknown";
            const state = await inspectOperatorCapacity(runId, allowance, dir);
            if (
              state.expired && !state.invalid &&
              (allowance === "codex" || allowance === "agy-claude-gpt" ||
                allowance === "agy-gemini")
            ) return "none";
            return state.status;
          },
        )
        : await withToolCapacity(evidence, liveCapacity),
      await (options.reviewRanks ?? (() => readReviewRanks(dir.env)))(),
    );
  };
  function createPlanningPass(history: PrHistoryReader): PlanningPass {
    const codexCache = new CodexCapacityCache();
    const base = options.planSource;
    let planSource: PlanSource;
    if (base) {
      const inspectCache = new Map<string, Promise<"clean" | "active" | "history">>();
      const workCache = new Map<string, Promise<IssueWorkEvidence>>();
      planSource = {
        inspect(issue) {
          const key = issueKey(issue.ref);
          let pending = inspectCache.get(key);
          if (!pending) {
            pending = base.inspect(issue);
            inspectCache.set(key, pending);
          }
          return pending;
        },
        ...(base.inspectWork
          ? {
            inspectWork(issue, repositories, required) {
              const key = JSON.stringify([issueKey(issue.ref), repositories, required]);
              let pending = workCache.get(key);
              if (!pending) {
                pending = base.inspectWork!(issue, repositories, required);
                workCache.set(key, pending);
              }
              return pending;
            },
          }
          : {}),
        ...(base.nativeWorkers ? { nativeWorkers: base.nativeWorkers } : {}),
        ...(base.nativeListing ? { nativeListing: base.nativeListing } : {}),
        ...(base.capacities ? { capacities: base.capacities } : {}),
      };
    } else {
      planSource = githubPlanSource(options.director?.env, history);
    }
    return { history, discoveries: new Map(), planSource, codexCache, claudeCache: {} };
  }
  /**
   * What a pass reads belongs to the run's owner as the pass began. A resume changes the owner, so
   * its pass learns the new one from the resume itself.
   */
  async function withPlanningPass<T>(
    fn: () => Promise<T>,
    history = createPrHistoryReader(),
  ): Promise<T> {
    const previous = activePass;
    const pass = createPlanningPass(history);
    if (command !== "resume" && isRunId(runId ?? "")) {
      const saved = await readRun(runId, options.director);
      if ("record" in saved) pass.readUnder = saved.record.coordinator;
    }
    activePass = pass;
    try {
      return await fn();
    } finally {
      activePass = previous;
    }
  }
  const passPlanSource = () => activePass?.planSource ?? options.planSource;
  const passReadiness = (repoDir: string) =>
    options.readiness ??
      githubReadiness(
        githubExistingWorkWithHistory(
          repoDir,
          // Existing work means a branch or an open pull request, so one check reads only those.
          (repo) => (activePass?.history ?? openPrHistory()).read(repo),
        ),
      );
  const ownDiscovery = verifyEpic && rememberDiscovery(
    options.discoverySource ?? githubDiscovery(),
    verifyEpic,
    verifyClosed,
  );
  const rawDiscovery: DiscoveryProducer | undefined = options.discover ?? ownDiscovery?.discover;
  const discovery: DiscoveryProducer | undefined = rawDiscovery
    ? (scope) => {
      if (!activePass) return rawDiscovery(scope);
      const key = JSON.stringify(scope);
      let pending = activePass.discoveries.get(key);
      if (!pending) {
        pending = rawDiscovery(scope);
        activePass.discoveries.set(key, pending);
      }
      return pending;
    }
    : undefined;
  if ((command === "challenge-plan" || command === "attest-plan") && rest.length === 1) {
    if (!discovery) throw new Error("Planning requires fresh discovery");
    return await withPlanningPass(async () => {
      if (command === "challenge-plan") {
        return await challengePlan(runId, discovery, passDirectorOptions(), passPlanSource());
      }
      await attestPlan(
        runId,
        options.assessmentInput,
        discovery,
        passDirectorOptions(),
        passPlanSource(),
      );
      return { recorded: true };
    });
  }
  if ((command === "challenge-stale" || command === "attest-stale") && rest.length === 3) {
    if (!discovery) throw new Error("Triage requires fresh discovery");
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    const pickup = options.pickup ??
      (home
        ? githubPickup(home, () => Promise.reject(new Error("capacity is not used by triage")))
        : undefined);
    if (!pickup) throw new Error("Issue metadata is unavailable");
    return await withPlanningPass(async () => {
      if (command === "challenge-stale") {
        return await challengeStale(
          runId,
          rest[1],
          issueNumber(rest[2]),
          pickup,
          discovery,
          passDirectorOptions(),
          passPlanSource(),
        );
      }
      await attestStale(
        runId,
        rest[1],
        issueNumber(rest[2]),
        options.assessmentInput,
        pickup,
        discovery,
        passDirectorOptions(),
        passPlanSource(),
      );
      return { recorded: true };
    });
  }
  if ((command === "challenge-transfer" || command === "attest-transfer") && rest.length === 2) {
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    const pickup = options.pickup ??
      (home
        ? githubPickup(
          home,
          () => Promise.reject(new Error("transfer capacity is not used in its challenge")),
        )
        : undefined);
    if (!pickup) throw new Error("Transfer evidence is unavailable");
    return await withPlanningPass(async () => {
      const dir = passDirectorOptions();
      const sources = {
        snapshot: options.transferSource,
        stopped: options.transferStopped,
        capacities: options.planSource?.capacities
          ? () => options.planSource!.capacities!(runId, dir)
          : undefined,
        ranks: options.reviewRanks,
        attribution: options.prAttributionSource,
      };
      if (command === "challenge-transfer") {
        return await challengeTransfer(runId, rest[1], pickup, dir, sources);
      }
      await attestTransfer(
        runId,
        rest[1],
        options.assessmentInput,
        pickup,
        dir,
        sources,
      );
      return { recorded: true };
    });
  }
  if (
    (command === "challenge-repair-reassignment" || command === "attest-repair-reassignment" ||
        command === "prepare-repair-reassignment") && rest.length === 1 ||
    (command === "launch-repair-reassignment" || command === "reconcile-repair-reassignment") &&
      rest.length === 2
  ) {
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    const pickup = options.pickup ??
      (home
        ? githubPickup(home, () => Promise.reject(new Error("Opus fallback capacity is not used")))
        : undefined);
    if (!pickup) throw new Error("Repair reassignment evidence is unavailable");
    const sources = {
      ranks: options.reviewRanks,
      attribution: options.prAttributionSource,
      snapshot: options.transferSource,
      fingerprint: options.fingerprint,
      workerStopped: options.transferStopped,
      ...options.reassignmentSources,
    };
    const dir = options.director ?? {};
    if (command === "challenge-repair-reassignment") {
      return await challengeRepairReassignment(runId, dir, sources);
    }
    if (command === "attest-repair-reassignment") {
      await attestRepairReassignment(runId, options.assessmentInput, dir, sources);
      return { recorded: true };
    }
    if (command === "prepare-repair-reassignment") {
      return await prepareRepairReassignment(runId, pickup, dir, sources);
    }
    const recheck = async () => {
      await checkPreparedRepairReassignment(runId, rest[1], pickup, dir, sources);
    };
    if (command === "reconcile-repair-reassignment") {
      await verifyReassignmentIntent(
        runId,
        rest[1],
        () => checkPreparedRepairReassignment(runId, rest[1], pickup, dir, sources, true),
        dir,
      );
      return { reconciled: true };
    }
    const settings = {
      source: options.transferSource ?? githubTransferSource(pickup, dir),
      pickup,
      director: dir,
      recheckReassignment: recheck,
      stopped: sources.workerStopped,
      fingerprint: sources.fingerprint,
    };
    const launched = await launchOpusTransfer(runId, rest[1], settings);
    return await startReturnedHandoff(runId, launched, "", {
      ...settings,
      launch: options.launchCodex,
      target: transferTarget(settings),
    });
  }
  if (
    (command === "challenge-pr-authors" || command === "attest-pr-authors") && rest.length === 3
  ) {
    const ref = { repo: rest[1], number: issueNumber(rest[2]) };
    if (command === "challenge-pr-authors") {
      return await challengePrAttribution(
        runId,
        ref,
        options.director,
        options.prAttributionSource,
      );
    }
    await attestPrAttribution(
      runId,
      ref,
      options.assessmentInput,
      options.director,
      options.prAttributionSource,
    );
    return { recorded: true };
  }
  if ((command === "challenge-small-fix" || command === "attest-small-fix") && rest.length === 3) {
    if (!queueSource) throw new Error("A current PR queue is required");
    const ref = { repo: rest[1], number: issueNumber(rest[2]) };
    if (command === "challenge-small-fix") {
      return await challengeSmallFix(runId, ref, queueSource, options.director);
    }
    await attestSmallFix(runId, ref, options.assessmentInput, queueSource, options.director);
    return { recorded: true };
  }
  /** The judgments of the plan that was last read to approve work. */
  let approvedPlan: string | undefined;
  const readPlan = options.readPlanEvidence
    ? async () => await applyCapacity(await options.readPlanEvidence!())
    : discovery && isRunId(runId ?? "")
    ? async (pendingClaim?: PendingReservationRef) => {
      const evidence = await readAssessedPlan(
        runId,
        discovery,
        passDirectorOptions(),
        passPlanSource(),
        pendingClaim,
      );
      approvedPlan = evidence.judgments;
      return await applyCapacity(evidence);
    }
    : undefined;
  /**
   * The last look at an issue before its worker starts. All of it is read now, in one pass, so that
   * two of its checks never judge by different histories.
   */
  const startTarget = (
    readiness: ReturnType<typeof selectedReadiness>,
    pickup?: PickupSource,
  ) => {
    if (!queueSource || !discovery) {
      throw new Error("A current PR queue and discovery are required");
    }
    const look = issueTarget(readiness, {
      pickup,
      // Reading the whole scope again would keep every other command waiting for the locks.
      discover: options.discover ?? ownDiscovery?.recheck,
      queue: (record, issue) => judgeIssueStart(record, issue, queueSource, options.director),
      plan: () => approvedPlan,
    });
    return (record: import("../src/director/record.ts").RunRecord, key: string) =>
      withPlanningPass(() => look(record, key), openPrHistory());
  };
  if (command === "discover" && rest.length === 1) {
    return await refreshDirectorDiscovery(rest[0], discovery, options.director);
  }
  if (command === "approve-urgent-epic" && rest.length === 3) {
    if (!discovery || !/^[1-9][0-9]*$/.test(rest[2])) {
      throw new Error("Fresh Epic discovery is required");
    }
    return await approveUrgentEpic(rest[0], rest[1], Number(rest[2]), discovery, options.director);
  }
  if (command === "release-draft" && rest.length === 2) {
    return await releaseDraft(
      rest[0].includes("/") ? rest[0] : `WebJamApps/${rest[0]}`,
      issueNumber(rest[1]),
      options.director,
      options.pullRequests,
      options.prAttributionSource,
    );
  }
  if (command === "challenge-reply" && rest.length === 2) {
    return await challengeReply(rest[0], rest[1], options.director);
  }
  if (command === "attest-reply" && rest.length === 2) {
    return await attestReply(rest[0], rest[1], options.assessmentInput, options.director);
  }
  if (command === "challenge-draft-handover" && rest.length === 1) {
    return await challengeDraftHandover(rest[0], options.director, handoverSource());
  }
  if (command === "attest-draft-handover" && rest.length === 1) {
    return await attestDraftHandover(
      rest[0],
      options.assessmentInput,
      options.director,
      handoverSource(),
    );
  }
  if (command === "claude-usage" && rest.length === 0) {
    return await readClaudeCapacity(options.director);
  }
  if (command === "agy-claude-usage" && rest.length === 0) return await readAgyClaudeUsage();
  if (command === "capture-coordinator-limit" && rest.length === 1) {
    return await captureCoordinatorLimit(rest[0], options.coordinatorLimit, {
      ...options.director,
      display: options.displayCoordinatorAlert,
    });
  }
  if (command === "reconcile-held" && rest.length === 2) {
    const isPrKey = /^pr:/i.test(rest[1]);
    const savedForRecovery = isPrKey ? await readRun(rest[0], options.director) : undefined;
    const hasTransfer = isPrKey && savedForRecovery && "record" in savedForRecovery &&
      savedForRecovery.record.transferIntents?.some((item) =>
        item.assignment.toLowerCase() === rest[1].toLowerCase() && item.status !== "completed"
      );
    if (isPrKey && !hasTransfer) {
      const prQueueSource = options.queueSource ??
        (options.prHandoffSource
          ? {
            stoppedHandoffs: () => options.prHandoffSource!,
            ...(options.prHandoffSource.pullRequests
              ? { pullRequests: options.prHandoffSource.pullRequests }
              : {}),
            inspect: options.prHandoffSource.inspect,
          }
          : queueSource);
      if (!options.checkRecoveryPlan && !prQueueSource) {
        throw new Error("Fresh PR queue evidence is required");
      }
      return await withPlanningPass(async () => {
        const dir = passDirectorOptions();
        const queue = options.checkRecoveryPlan
          ? undefined
          : await refreshReviewQueue(rest[0], prQueueSource!, undefined, dir);
        // Refresh can settle a dispatched attempt under the owning locks. Do not
        // subsequently try to clear that attempt as an unstarted launch.
        if (queue && savedForRecovery && "record" in savedForRecovery) {
          const key = rest[1].toLowerCase();
          const prior = savedForRecovery.record.assignments.find((a) =>
            a.status === "dispatched" && a.key.toLowerCase() === key
          );
          if (
            prior && savedForRecovery.record.recoveryHolds?.some((h) => h.toLowerCase() === key)
          ) {
            const { record } = await requireOwnedRun(rest[0], dir);
            const last = record.assignments.findLast((a) => a.key.toLowerCase() === key);
            if (
              last && last.handoffs.at(-1)?.id === prior.handoffs.at(-1)?.id &&
              ["released", "completed", "failed"].includes(last.status) &&
              !record.recoveryHolds?.some((h) => h.toLowerCase() === key)
            ) return record;
          }
        }
        const prSource = options.prHandoffSource ??
          githubPrHandoffSource(rest[0], dir, {
            attribution: options.prAttributionSource,
            pullRequests: options.pullRequests ?? prQueueSource?.pullRequests,
            ...(options.queueSource ? { queue: options.queueSource } : {}),
            ...(options.recoveryInspect ? { recoveryInspect: options.recoveryInspect } : {}),
          });
        return await reconcileHeldAssignment(rest[0], rest[1], {
          nativeReceipt,
          inspect: options.recoveryInspect ?? localRecoverySource(dir),
          checkPlan: options.checkRecoveryPlan ??
            livePrRecoveryPlan(rest[0], prSource, queue!, dir),
          ...(!options.checkRecoveryPlan
            ? {
              checkObsoletePlan: liveObsoletePrRecoveryPlan(prSource, queue!),
              checkUnusedRepairRelease: liveUnusedRepairRelease(
                prSource,
                dir,
                options.repairCheckoutDependencies,
              ),
            }
            : {}),
        }, dir);
      });
    }
    if (!options.checkRecoveryPlan && (!discovery || !readPlan || !queueSource)) {
      throw new Error("Fresh worker and planning evidence are required");
    }
    const queue = options.checkRecoveryPlan
      ? undefined
      : await refreshReviewQueue(rest[0], queueSource!, undefined, options.director);
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    const pickup = options.pickup ??
      (home
        ? githubPickup(home, () => Promise.reject(new Error("capacity is not used by triage")))
        : undefined);
    let transferPickup: PickupSource | undefined;
    const transferSources = {
      snapshot: options.transferSource,
      stopped: options.transferStopped,
      capacities: options.planSource?.capacities
        ? () => options.planSource!.capacities!(rest[0], options.director ?? {})
        : undefined,
      ranks: options.reviewRanks,
      attribution: options.prAttributionSource,
    };
    transferPickup = options.pickup ?? (home
      ? githubPickup(home, () => {
        if (!transferPickup) throw new Error("Transfer evidence is unavailable");
        return assessedTransferCapacity(
          rest[0],
          rest[1],
          transferPickup,
          options.director,
          transferSources,
        );
      })
      : undefined);
    const issueCheck = options.checkRecoveryPlan ? undefined : liveRecoveryPlan(
      rest[0],
      discovery!,
      readPlan!,
      queue!,
      liveCapacity,
      options.director,
      pickup
        ? async (assignment) => {
          const decision = await assessedStaleSource(rest[0], pickup, options.director).assess(
            assignment.repository,
            assignment.number,
          );
          return JSON.stringify(decision.request.worker) === JSON.stringify(assignment.worker);
        }
        : undefined,
      async (assignment) => {
        const source = options.discoverySource ?? githubDiscovery();
        const ref = { repo: assignment.repository, number: assignment.number };
        const [issue, blockers] = await Promise.all([source.issue(ref), source.blockers(ref)]);
        const states = await Promise.all(blockers.map((blocker) => source.issue(blocker)));
        return {
          issue,
          clear: states.every((blocker, index) =>
            issueKey(blocker.ref) === issueKey(blockers[index]) && blocker.state === "closed"
          ),
        };
      },
    );
    return await withPlanningPass(() =>
      reconcileHeldAssignment(rest[0], rest[1], {
        nativeReceipt,
        inspect: options.recoveryInspect ??
          localRecoverySource(options.director, { fingerprint: options.fingerprint }),
        checkPlan: options.checkRecoveryPlan ?? (async (record, key) => {
          const transfer = record.transferIntents?.find((item) =>
            item.assignment.toLowerCase() === key.toLowerCase() &&
            ["intended", "verified"].includes(item.status)
          );
          if (!transfer) return await issueCheck!(record, key);
          if (!transferPickup || !queue) return false;
          if (transfer.repairReassignment) {
            const assignment = record.assignments.find((item) =>
              item.key.toLowerCase() === key.toLowerCase() &&
              item.handoffs.at(-1)?.id === transfer.nextHandoffId
            );
            const savedItems = (record.reviewQueue as { items?: typeof queue.items } | undefined)
              ?.items;
            const matches = (items: typeof queue.items | undefined) =>
              items?.filter((item) =>
                assignment?.pullRequest &&
                item.repository.toLowerCase() === assignment.repository.toLowerCase() &&
                item.number === assignment.pullRequest.number
              ) ?? [];
            const savedTarget = matches(savedItems), freshTarget = matches(queue.items);
            if (
              savedTarget.length !== 1 || freshTarget.length !== 1 ||
              ["blocked", "closed"].includes(freshTarget[0].action) ||
              JSON.stringify(savedTarget[0]) !== JSON.stringify(freshTarget[0])
            ) return false;
          } else if (
            queue.uncertain !== 0 ||
            JSON.stringify((record.reviewQueue as { items?: unknown } | undefined)?.items) !==
              JSON.stringify(queue.items)
          ) return false;
          return await transferRecoveryEvidence(record, key, {
            pickup: transferPickup,
            source: options.transferSource ??
              githubTransferSource(transferPickup, options.director),
            stopped: options.transferStopped,
            fingerprint: options.fingerprint,
            director: options.director,
            recheckReassignment: async (transferId) => {
              await checkPreparedRepairReassignment(
                rest[0],
                transferId,
                transferPickup!,
                options.director,
                {
                  ranks: options.reviewRanks,
                  attribution: options.prAttributionSource,
                  snapshot: options.transferSource,
                  fingerprint: options.fingerprint,
                  workerStopped: options.transferStopped,
                  ...options.reassignmentSources,
                },
                true,
              );
            },
          });
        }),
      }, options.director)
    );
  }
  if (command === "prepare-wait" && rest.length === 1) {
    if (!options.idleEvidence) {
      if (!queueSource) throw new Error("A current PR queue is required");
      await refreshReviewQueue(rest[0], queueSource, undefined, options.director);
    }
    return await prepareMonitorWait(
      rest[0],
      options.idleEvidence ?? (queueSource ? liveIdleEvidence(queueSource, discovery) : undefined),
      options.director,
    );
  }
  if (command === "monitor" && rest.length === 1) {
    // An active worker precludes a merge-only wait. Return its evidence to the owner now.
    const saved = await readRun(rest[0], options.director);
    if ("record" in saved && !saved.record.monitorWait && workerChecks(saved.record).length) {
      return await workerStatus(
        rest[0],
        options.director,
        options.recoveryInspect ?? localRecoverySource(options.director),
      );
    }
    return await runLocalMonitor(rest[0], options.pullRequests ?? githubPullRequests(), {
      ...options.director,
      clock: options.monitorClock,
    });
  }
  function checkPolicy(
    runId: string,
    repository: string,
    number: number,
    worker: import("../src/director/record.ts").WorkerRef,
  ) {
    if (!discovery || !readPlan || !queueSource) {
      throw new Error("Dispatch requires current planning and review queue evidence");
    }
    const source = {
      discover: discovery,
      plan: readPlan,
      queue: queueSource,
      reviewRanks: options.reviewRanks,
    };
    return async (pending?: PendingReservationRef) => {
      const dir = passDirectorOptions();
      await replanRun(runId, source.discover, await source.plan(pending), dir);
      return await verifyNewWorkPolicy(runId, { repository, number, worker }, source, dir, pending);
    };
  }
  function policy(...args: Parameters<typeof checkPolicy>) {
    const check = checkPolicy(...args);
    return async (pending?: PendingReservationRef) => {
      await check(pending);
    };
  }
  /** Take the run over and reconcile it. */
  const continueRun = (target: string | undefined) =>
    withPlanningPass(() =>
      resumeAndReconcile(target, (id, owner) => {
        if (activePass) activePass.readUnder = owner;
        const runDiscover: DiscoveryProducer = discovery && id === runId ? discovery : (scope) => {
          const raw: DiscoveryProducer = options.discover ?? ((current) =>
            discover(
              options.discoverySource ?? githubDiscovery(),
              current,
              options.verifyEpic ?? ((issue) => epicAgrees(id, issue, options.director)),
              options.verifyClosed ??
                ((issue) => closedVerified(id, issue, options.director, options.closedSource)),
            ));
          if (!activePass) return raw(scope);
          const key = `${id}\0${JSON.stringify(scope)}`;
          let pending = activePass.discoveries.get(key);
          if (!pending) {
            pending = raw(scope);
            activePass.discoveries.set(key, pending);
          }
          return pending;
        };
        return {
          discover: runDiscover,
          nativeReceipt,
          plan: readPlan,
          queue: options.queueSource ?? startChecked(id, {
            ...githubQueueSource(id, options.director, options.pullRequests),
            issueHistory: () => activePass?.history ?? openPrHistory(),
          }),
          inspect: options.recoveryInspect ??
            localRecoverySource(options.director, { fingerprint: options.fingerprint }),
        };
      }, options.director)
    );
  /** A repeated request continues its unfinished run. Only a request with no match starts one. */
  const startOrContinue = async (scope: RunScope) => {
    const result = await startOrResumeRun(scope, { ...options.director, markRecovery: true });
    // This request owns the run now. Resuming it by its ID gives recovery that run's own readers.
    return result.kind === "started"
      ? result.record
      : await directorCommand(["resume", result.record.runId], options);
  };
  if (command === "resume" && rest.length <= 1) return await continueRun(rest[0]);
  const codexResume = {
    director: options.director,
    launch: options.launchCodex,
    capacity: () => liveCapacity("codex"),
    isIdle: options.isCodexIdle,
    verifyWorktree: options.verifyAgyWorktree,
    fingerprint: options.fingerprint,
  };
  const codexStart = {
    director: options.director,
    launch: options.launchCodex,
    stopped: options.transferStopped,
    fingerprint: options.fingerprint,
  };
  if (command === "resume-claude" && rest.length === 3) {
    return await resumeClaude(rest[0], rest[1], rest[2], {
      ...options,
      verifyWorktree: options.verifyAgyWorktree,
      capacity: () => liveCapacity("claude-code"),
      repair: options.stoppedRepairDependencies,
    });
  }
  if (command === "resume-codex" && rest.length === 3) {
    return await resumeCodex(rest[0], rest[1], rest[2], {
      ...codexResume,
      repair: options.stoppedRepairDependencies,
    });
  }
  if (command === "resume-agy" && rest.length === 3) {
    return await resumeAgy(rest[0], rest[1], rest[2], {
      director: options.director,
      agyClaudeUsage: options.agyClaudeUsage,
      capacity: (allowance) => liveCapacity(allowance),
      isIdle: options.isAgyIdle,
      verifySession: options.verifyAgySession,
      verifyWorktree: options.verifyAgyWorktree,
      launch: options.continueAgy,
      fingerprint: options.fingerprint,
      repair: options.stoppedRepairDependencies,
    });
  }
  if (command === "prepare-codex-continuation" && rest.length === 3) {
    return await prepareNativeContinuation(
      rest[0],
      rest[1],
      rest[2],
      options.director,
      nativeReceipt,
    );
  }
  if (command === "observe-codex-continuation" && rest.length === 3) {
    return await observeNativeContinuation(
      rest[0],
      rest[1],
      rest[2],
      options.director,
      nativeReceipt,
    );
  }
  if (command === "observe-external-continuation" && rest.length === 3) {
    return await observeExternalContinuation(rest[0], rest[1], rest[2], options.director, {
      ...options.externalObservationDependencies,
      fingerprint: options.fingerprint ?? options.externalObservationDependencies?.fingerprint,
      repair: options.stoppedRepairDependencies ?? options.externalObservationDependencies?.repair,
    });
  }
  if (command === "recover-issue-continuation" && rest.length >= 3) {
    const [targetRunId, targetKey, targetContinuationId, ...flags] = rest;
    let retryPrompt: string | undefined;
    let tracePath: string | undefined;
    for (let index = 0; index < flags.length; index++) {
      const flag = flags[index];
      if (flag === "--retry") {
        if (retryPrompt !== undefined || index + 1 >= flags.length) {
          throw new Error("--retry requires instructions");
        }
        retryPrompt = flags[++index];
      } else if (flag === "--trace") {
        if (tracePath !== undefined || index + 1 >= flags.length) {
          throw new Error("--trace requires a file path");
        }
        tracePath = flags[++index];
      } else {
        throw new Error(`Unknown recover-issue-continuation option: ${flag}`);
      }
    }
    let trace: unknown = options.continuationRecovery?.trace;
    if (tracePath !== undefined) {
      try {
        trace = JSON.parse(await Deno.readTextFile(tracePath));
      } catch {
        throw new Error("The supplied launch trace file could not be read as JSON");
      }
    }
    const execute = async () => {
      const dir = passDirectorOptions();
      let checkPlan = options.continuationRecovery?.checkPlan ?? options.checkRecoveryPlan;
      if (retryPrompt !== undefined && !checkPlan) {
        if (!discovery || !readPlan || !queueSource) {
          throw new Error("Retrying a refused continuation requires fresh plan and queue evidence");
        }
        const alreadyRecovered = async () => {
          const current = await readRun(targetRunId, dir);
          return Boolean(
            "record" in current &&
              findFinalContinuationRecovery(current.record, targetKey, targetContinuationId),
          );
        };
        let queue: Awaited<ReturnType<typeof refreshReviewQueue>> | undefined;
        for (let attempt = 0; attempt < 2 && !await alreadyRecovered(); attempt += 1) {
          try {
            queue = await refreshReviewQueue(targetRunId, queueSource, undefined, dir);
            break;
          } catch (error) {
            if (
              !(error instanceof DirectorRefusal) ||
              error.message !== "Tracked PRs or queue state changed during refresh"
            ) throw error;
            if (await alreadyRecovered()) break;
            if (attempt === 1) throw error;
          }
        }
        const home = dir.env?.("HOME") ?? Deno.env.get("HOME");
        const pickup = options.pickup ??
          (home
            ? githubPickup(home, () => Promise.reject(new Error("capacity is not used by triage")))
            : undefined);
        checkPlan = queue
          ? liveRecoveryPlan(
            targetRunId,
            discovery,
            readPlan,
            queue,
            liveCapacity,
            dir,
            pickup
              ? async (assignment) => {
                const decision = await assessedStaleSource(targetRunId, pickup, dir).assess(
                  assignment.repository,
                  assignment.number,
                );
                return JSON.stringify(decision.request.worker) ===
                  JSON.stringify(assignment.worker);
              }
              : undefined,
            async (assignment) => {
              const source = options.discoverySource ?? githubDiscovery();
              const ref = { repo: assignment.repository, number: assignment.number };
              const [issue, blockers] = await Promise.all([
                source.issue(ref),
                source.blockers(ref),
              ]);
              const states = await Promise.all(blockers.map((blocker) => source.issue(blocker)));
              return {
                issue,
                clear: states.every((blocker, idx) =>
                  issueKey(blocker.ref) === issueKey(blockers[idx]) && blocker.state === "closed"
                ),
              };
            },
          )
          : () => Promise.resolve(false);
      }
      return await recoverIssueContinuation(targetRunId, targetKey, targetContinuationId, {
        ...options.continuationRecovery,
        director: dir,
        ...(trace !== undefined ? { trace } : {}),
        ...(retryPrompt !== undefined ? { retryPrompt } : {}),
        ...(checkPlan ? { checkPlan } : {}),
        ...(options.verifyAgyWorktree ? { verifyWorktree: options.verifyAgyWorktree } : {}),
        ...(options.fingerprint ? { fingerprint: options.fingerprint } : {}),
        agyDelivery: {
          director: dir,
          agyClaudeUsage: options.agyClaudeUsage,
          capacity: (allowance) => liveCapacity(allowance),
          isIdle: options.isAgyIdle,
          verifySession: options.verifyAgySession,
          verifyWorktree: options.verifyAgyWorktree,
          launch: options.continueAgy,
          fingerprint: options.fingerprint,
          ...options.continuationRecovery?.agyDelivery,
        },
        claudeDelivery: {
          director: dir,
          launch: options.launch,
          isIdle: options.isIdle,
          verifySession: options.verifySession,
          verifyWorktree: options.verifyAgyWorktree,
          fingerprint: options.fingerprint,
          ultracodeEvidence: options.ultracodeEvidence,
          capacity: () => liveCapacity("claude-code"),
          ...options.continuationRecovery?.claudeDelivery,
        },
      });
    };
    return retryPrompt !== undefined ? await withPlanningPass(execute) : await execute();
  }
  if (command === "review-obstacle" && rest.length === 3) {
    return await recordObstacleReview(rest[0], rest[1], rest[2], options.director);
  }
  if (command === "observe-codex" && rest.length === 4) {
    await observeCodexHandoff(rest[0], rest[1], rest[2], rest[3], options.director);
    return { observed: true };
  }
  if (command === "check-issue-draft" && rest.length === 2) {
    return await checkIssueDraft(runId, rest[1], options.director, options.draftSources);
  }
  if (command === "observe-issue-pr" && rest.length === 3) {
    return await observeIssuePr(
      rest[0],
      rest[1],
      issueNumber(rest[2]),
      options.director,
      options.issuePrSource,
    );
  }
  if (command === "register-patch" && rest.length === 4) {
    return await registerPatch(rest[0], rest[1], rest[2], rest[3], options.director);
  }
  if (
    command === "retire-patch" && rest.length === 5 &&
    (rest[4] === "applied" || rest[4] === "discarded")
  ) {
    return await retirePatch(rest[0], rest[1], rest[2], rest[3], rest[4], options.director);
  }
  if (command === "inventory-work" && rest.length === 3) {
    return await inventoryWork(
      rest[0],
      rest[1],
      rest[2],
      options.assessmentInput,
      options.director,
      options.inventorySource,
    );
  }
  if (command === "observe-issue-worktree" && rest.length === 2) {
    return await observeIssueWorktree(
      rest[0],
      rest[1],
      options.director,
      options.issueWorktreeSource,
    );
  }
  if (
    (command === "prepare-stale" && rest.length === 4) ||
    (command === "launch-stale" && rest.length === 4) ||
    (command === "reconcile-stale" && rest.length === 3)
  ) {
    const [runId, subject, third, fourth] = rest;
    const repoDir = command === "prepare-stale" ? fourth : third;
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    const pickup = options.pickup ??
      (home
        ? githubPickup(
          home,
          () => Promise.reject(new Error("capacity is not used by stale triage")),
        )
        : undefined);
    if (!pickup) throw new Error("Verified triage evidence is required");
    if (
      command === "launch-stale" && !options.triage && !options.planEvidence &&
      !options.readPlanEvidence
    ) {
      if (!discovery) throw new Error("A current discovery source is required");
      await withPlanningPass(() =>
        refreshRoutedPlan(
          runId,
          subject,
          pickup,
          discovery,
          options.director,
          passPlanSource(),
          "stale",
        )
      );
    }
    const settings = {
      director: options.director,
      pickup,
      triage: options.triage ?? assessedStaleSource(runId, pickup, options.director),
      ultracodeEvidence: options.ultracodeEvidence,
      discover: discovery,
      beforeLaunch: (
        repository: string,
        number: number,
        worker: import("../src/director/record.ts").WorkerRef,
        pending?: PendingReservationRef,
      ) => policy(runId, repository, number, worker)(pending),
      withPass: withPlanningPass,
      readiness: selectedReadiness(passReadiness(repoDir)),
    };
    if (command === "reconcile-stale") {
      await withPlanningPass(() => reconcileStaleCorrection(runId, subject, settings));
      return { reconciled: true };
    }
    if (command === "prepare-stale") {
      return await prepareStaleCorrection(runId, subject, issueNumber(third), settings);
    }
    const launched = await launchStaleCorrection(runId, subject, {
      ...settings,
      cwd: repoDir,
      prompt: fourth,
      launchAgy: options.launchAgy,
      launchClaude: options.launch,
      verifyWorktree: options.verifyAgyWorktree,
      fingerprint: options.fingerprint,
    });
    return await startReturnedHandoff(runId, launched, repoDir, {
      ...codexStart,
      target: startTarget(settings.readiness, pickup),
    });
  }
  if (
    (command === "prepare-opus-transfer" || command === "launch-opus-transfer" ||
      command === "reconcile-opus-transfer") && rest.length === 2
  ) {
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    let key = rest[1];
    if (command !== "prepare-opus-transfer") {
      const saved = await readRun(rest[0], options.director);
      if (!("record" in saved)) throw new Error("The transfer is unavailable");
      const intent = saved.record.transferIntents?.find((item) => item.id === rest[1]);
      if (!intent) throw new Error("The transfer is unavailable");
      key = intent.assignment;
    }
    let pickup: PickupSource | undefined;
    const sources = {
      snapshot: options.transferSource,
      stopped: options.transferStopped,
      capacities: options.planSource?.capacities
        ? () => options.planSource!.capacities!(rest[0], options.director ?? {})
        : undefined,
      ranks: options.reviewRanks,
      attribution: options.prAttributionSource,
    };
    const capacity = options.capacity ?? (() => {
      if (!pickup) throw new Error("Transfer evidence is unavailable");
      return assessedTransferCapacity(rest[0], key, pickup, options.director, sources);
    });
    pickup = options.pickup ?? (home
      ? {
        ...githubPickup(home, capacity),
        ...(options.capacity ? {} : {
          recheck: (report, record) => currentTransferCapacity(report, record, liveReading),
        }),
      }
      : undefined);
    if (!pickup) throw new Error("Verified capacity evidence is required");
    const settings = {
      source: options.transferSource ?? githubTransferSource(pickup, options.director),
      pickup,
      director: options.director,
      stopped: options.transferStopped,
      fingerprint: options.fingerprint,
    };
    if (command === "reconcile-opus-transfer") {
      await reconcileOpusTransfer(rest[0], rest[1], settings);
      return { reconciled: true };
    }
    if (command === "prepare-opus-transfer") {
      return await prepareOpusTransfer(rest[0], rest[1], settings);
    }
    const launched = await launchOpusTransfer(rest[0], rest[1], {
      ...settings,
      launchAgy: options.launchTransfer,
    });
    return await startReturnedHandoff(rest[0], launched, "", {
      ...codexStart,
      target: transferTarget(settings),
    });
  }
  if (command === "start-epic" && rest.length === 3) {
    return await startOrContinue({
      kind: "epic",
      repository: rest[0],
      epic: issueNumber(rest[1]),
      goal: rest[2],
    });
  }
  if (command === "start-urgent" && rest.length === 2) {
    // A filtered link is read from the human's own invocation, never from this command's arguments.
    const identity = await verifyCoordinator(options.director);
    const call = await (options.director?.readInvocation ?? readDirectorInvocation)(
      identity,
      options.director ?? {},
    );
    return await startOrContinue(urgentScopeFor(rest[0], rest[1], call.arguments));
  }
  if (command === "start-prs" && rest.length === 2) {
    const identity = await verifyCoordinator(options.director);
    const call = await (options.director?.readInvocation ?? readDirectorInvocation)(
      identity,
      options.director ?? {},
    );
    return await startOrContinue(pullRequestScopeFor(rest[0], rest[1], call.arguments));
  }
  if (command === "refresh-prs" && rest.length === 1) {
    return await refreshPullRequestRun(
      rest[0],
      options.pullRequests ?? githubPullRequests(),
      options.director,
    );
  }
  if (command === "plan" && rest.length === 1) {
    return await withPlanningPass(async () => {
      const dir = passDirectorOptions();
      const evidence = readPlan
        ? await readPlan()
        : options.planEvidence && await applyCapacity(options.planEvidence);
      if (!discovery || !evidence) {
        throw new Error("Planning requires verified discovery and capacity evidence");
      }
      const planned = await replanRun(rest[0], discovery, evidence, dir);
      const needed = new Set<Allowance>();
      for (const choices of Object.values(evidence.choices)) {
        for (const choice of choices) {
          needed.add(choice.allowance);
          const reviewer = reviewerAllowanceFor(choice.reviewer);
          if (reviewer) needed.add(reviewer);
        }
      }
      if (needed.size > 0) {
        const statuses: Partial<Record<Allowance, import("../src/director/quota.ts").Capacity>> =
          {};
        for (const name of needed) {
          statuses[name] = await liveCapacity(name);
        }
        const saved = await readRun(rest[0], dir);
        const queueState = "record" in saved
          ? (saved.record.reviewQueue as { mayAssignNewIssues?: unknown } | undefined)
          : undefined;
        const queueAllowsNewWork = queueState?.mayAssignNewIssues === false ? false : true;
        await reconcilePlanCapacityQuestions(rest[0], planned, evidence, statuses, {
          ...dir,
          queueAllowsNewWork,
        });
      }
      return planned;
    });
  }
  if (command === "queue" && rest.length === 1) {
    if (!queueSource) throw new Error("Queue inspection requires verified evidence");
    const { record: { coordinator: owner } } = await requireOwnedRun(rest[0], options.director);
    const queue = await refreshReviewQueue(
      rest[0],
      queueSource,
      options.queueLimit,
      options.director,
    );
    const notices = await heldDraftNotices(
      rest[0],
      owner,
      queue.items,
      options.director,
      handoverSource(),
    );
    return notices.length ? { ...queue, notices } : queue;
  }
  if (command === "complete-prs" && rest.length === 1) {
    if (!queueSource) throw new Error("Final verification requires verified PR evidence");
    return await completePrRun(rest[0], queueSource, options.director);
  }
  if (command === "complete-issues" && rest.length === 1) {
    if (!discovery || !queueSource) {
      throw new Error("Final verification requires discovery, queue and tracked-issue evidence");
    }
    const source = options.closedSource ?? githubClosedSource();
    const verifyTrackedIssue = options.verifyTrackedIssue ?? (async (key: string) => {
      const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)$/.exec(key);
      if (!match) return false;
      const issue = await source.issue({ repo: match[1], number: issueNumber(match[2]) });
      return issueKey(issue.ref) === key.toLowerCase() && issue.state === "closed" &&
        await closedVerified(rest[0], issue, options.director, source);
    });
    return await completeIssueRun(
      rest[0],
      discovery,
      queueSource,
      verifyTrackedIssue,
      options.director,
    );
  }
  if (command === "prepare-direct-review" && rest.length === 5) {
    return await withPlanningPass(async () => {
      const dir = passDirectorOptions();
      const source = options.prHandoffSource ??
        githubPrHandoffSource(runId, dir, {
          attribution: options.prAttributionSource,
          pullRequests: options.pullRequests,
        });
      return await prepareDirectReview(
        runId,
        {
          repository: rest[1],
          number: issueNumber(rest[2]),
          worktree: rest[3],
          instructions: rest[4],
        },
        source,
        dir,
      );
    });
  }
  if (command === "prepare-pr" && (rest.length === 9 || rest.length === 10)) {
    const [
      runId,
      repository,
      numberText,
      skill,
      tool,
      model,
      effort,
      worktree,
      instructions,
      ultra,
    ] = rest;
    if (
      !["pr-review", "fix-pr"].includes(skill) || !["codex", "claude-code", "agy"].includes(tool) ||
      (tool === "claude-code" ? !["on", "off"].includes(ultra) : ultra !== undefined)
    ) {
      throw new Error("Invalid PR handoff skill, worker or Ultracode setting");
    }
    const worker = tool === "claude-code"
      ? { tool: "claude-code" as const, model, effort, ultracode: ultra === "on" }
      : { tool: tool as "codex" | "agy", model, effort };
    return await withPlanningPass(async () => {
      const dir = passDirectorOptions();
      const prHandoffSource = options.prHandoffSource ??
        githubPrHandoffSource(runId, dir, {
          attribution: options.prAttributionSource,
          pullRequests: options.pullRequests,
        });
      return await preparePrHandoff(
        runId,
        {
          repository,
          number: issueNumber(numberText),
          skill: skill as "pr-review" | "fix-pr",
          worker,
          worktree,
          instructions,
        },
        prHandoffSource,
        dir,
      );
    });
  }
  if (command === "observe-pr-worktree" && rest.length === 2) {
    return await observePrWorktree(runId, rest[1], options.director, options.prWorktreeSource);
  }
  if (command === "reconcile-repair-checkout" && rest.length === 2) {
    const source = options.queueSource ??
      githubQueueSource(
        runId,
        options.director,
        options.pullRequests,
        options.recoveryInspect ?? localRecoverySource(options.director),
        true,
        undefined,
        undefined,
        rest[1],
      );
    return await reconcileRepairCheckout(
      runId,
      rest[1],
      source,
      options.director,
      { ...options.repairCheckoutDependencies, discover: discovery },
    );
  }
  if (command === "prepare-repair-checkout" && rest.length === 3) {
    const source = options.queueSource ?? startChecked(
      runId,
      githubQueueSource(
        runId,
        options.director,
        options.pullRequests,
        localRecoverySource(options.director),
        true,
      ),
    );
    return await prepareRepairCheckout(
      runId,
      rest[1],
      issueNumber(rest[2]),
      source,
      options.director,
      options.repairCheckoutDependencies,
    );
  }
  if ((command === "launch-pr" || command === "recheck-pr") && rest.length === 4) {
    const prHandoffSource = options.prHandoffSource ??
      githubPrHandoffSource(runId, options.director, {
        attribution: options.prAttributionSource,
        pullRequests: options.pullRequests,
      });
    return await launchPrHandoff(rest[0], rest[1], rest[2], rest[3], prHandoffSource, {
      director: options.director,
      launchClaude: options.launch,
      launchAgy: options.launchPrAgy,
      launchCodex: options.launchCodex,
      recheckOnly: command === "recheck-pr",
      claudeBusy: options.claudeBusy,
    });
  }
  if (command === "resolve-repair" && rest.length === 3) {
    return await verifyPrRepairTarget(rest[0], rest[1], rest[2], {
      director: options.director,
      resolveTarget: options.resolveRepairTarget,
      resolveDeps: options.resolveRepairDeps,
    });
  }
  if (command === "deliver-repair-target" && rest.length === 3) {
    return await deliverPrRepairTarget(rest[0], rest[1], rest[2], {
      director: options.director,
      resolveTarget: options.resolveRepairTarget,
      resolveDeps: options.resolveRepairDeps,
      claude: {
        launch: options.launch,
        isIdle: options.isIdle,
        verifySession: options.verifySession,
        verifyWorktree: options.verifyAgyWorktree,
        fingerprint: options.fingerprint,
        ultracodeEvidence: options.ultracodeEvidence,
        capacity: () => liveCapacity("claude-code"),
      },
      codex: codexResume,
      agy: {
        agyClaudeUsage: options.agyClaudeUsage,
        capacity: (allowance: "agy-gemini" | "agy-claude-gpt") => liveCapacity(allowance),
        isIdle: options.isAgyIdle,
        verifySession: options.verifyAgySession,
        verifyWorktree: options.verifyAgyWorktree,
        launch: options.continueAgy,
        fingerprint: options.fingerprint,
      },
    });
  }
  if (command === "finish-pr" && rest.length === 3) {
    const prHandoffSource = options.prHandoffSource ??
      githubPrHandoffSource(runId, options.director, {
        attribution: options.prAttributionSource,
        pullRequests: options.pullRequests,
      });
    return await finishPrHandoff(
      rest[0],
      rest[1],
      rest[2],
      prHandoffSource,
      options.director,
    );
  }
  if (
    (command === "prepare-opus-fallback" && rest.length === 4) ||
    ((command === "launch-opus-fallback" || command === "reconcile-opus-fallback") &&
      rest.length === 3)
  ) {
    const [runId, subject, third, fourth] = rest;
    const repoDir = command === "prepare-opus-fallback" ? fourth : third;
    const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
    const home = env("HOME");
    const derivedCapacity = async (pending?: PendingReservationRef) => {
      if (!readPlan) throw new Error("A current assessed plan is required");
      let key = command === "prepare-opus-fallback" ? `${subject}#${issueNumber(third)}` : "";
      if (!key) {
        const saved = await readRun(runId, options.director);
        if (!("record" in saved)) throw new Error("The run cannot be read");
        const intent = saved.record.routingIntents?.find((item) => item.id === subject);
        if (!intent) throw new Error("The fallback route is unavailable");
        key = intent.assignment;
      }
      return await routingCapacity(
        runId,
        key,
        readPlan,
        liveReading,
        passDirectorOptions(),
        pending,
      );
    };
    const chosen: PickupSource | undefined = options.pickup ??
      (home
        ? {
          ...githubPickup(home, options.capacity ?? derivedCapacity),
          // The report was read from the plan, which cannot be read again while a start holds the
          // run's lock. The allowances can.
          ...(options.capacity ? {} : {
            recheck: (report, record) => currentRoutingCapacity(report, record, liveReading),
          }),
        }
        : undefined);
    if (!chosen) throw new Error("A verified capacity and guarded pickup source is required");
    const pickup = decidedRoute(chosen);
    if (
      command === "launch-opus-fallback" && !options.planEvidence && !options.readPlanEvidence
    ) {
      if (!discovery) throw new Error("A current discovery source is required");
      await withPlanningPass(() =>
        refreshRoutedPlan(
          runId,
          subject,
          pickup,
          discovery,
          passDirectorOptions(),
          passPlanSource(),
        )
      );
    }
    const readiness = selectedReadiness(passReadiness(repoDir));
    const settings = {
      readiness,
      discover: discovery,
      pickup,
      director: options.director,
      beforeLaunch: (
        repository: string,
        number: number,
        worker: import("../src/director/record.ts").WorkerRef,
        pending?: PendingReservationRef,
      ) => policy(runId, repository, number, worker)(pending),
      withPass: withPlanningPass,
    };
    if (command === "prepare-opus-fallback") {
      return await prepareOpusFallback(runId, subject, issueNumber(third), settings);
    }
    if (command === "reconcile-opus-fallback") {
      await withPlanningPass(() => reconcileOpusFallback(runId, subject, settings));
      return { reconciled: true };
    }
    const launched = await launchOpusFallback(runId, subject, {
      ...settings,
      launchAgy: options.launchAgy,
      verifyWorktree: options.verifyAgyWorktree,
      fingerprint: options.fingerprint,
    });
    return await startReturnedHandoff(runId, launched, repoDir, {
      ...codexStart,
      target: startTarget(readiness, pickup),
    });
  }
  if (command === "dispatch-agy" && (rest.length === 5 || rest.length === 6)) {
    const [runId, repository, numberText, repoDir, model, selectedEffort] = rest;
    const selection = selectEffort(selectedEffort, ["high"]);
    const effort = selection.effort;
    const readiness = passReadiness(repoDir);
    const result = await dispatchAgy(runId, {
      repository,
      number: issueNumber(numberText),
      skill: "work-issue",
      worker: { tool: "agy", model, effort },
      selectionReason: selection.reason,
    }, {
      readiness,
      discover: discovery,
      beforeLaunch: checkPolicy(runId, repository, issueNumber(numberText), {
        tool: "agy",
        model,
        effort,
      }),
      withPass: withPlanningPass,
      director: options.director,
      agyClaudeUsage: options.agyClaudeUsage,
      capacity: (allowance) => liveCapacity(allowance),
      reviewerCapacity: liveCapacity,
      launch: options.launchAgy,
      verifyWorktree: options.verifyAgyWorktree,
      fingerprint: options.fingerprint,
    });
    return { selection, result };
  }
  if (
    (command === "dispatch-claude" || command === "handoff-codex") && rest.length >= 6 &&
    rest.length <= 8
  ) {
    const [runId, repository, numberText, repoDir, model] = rest;
    const effortToken = rest.length === 6 ? undefined : rest[5];
    const prompt = rest.length === 6 ? rest[5] : rest[6];
    if (rest.length === 8 && (command !== "dispatch-claude" || !["on", "off"].includes(rest[7]))) {
      throw new Error("Ultracode must be on or off for Claude Code");
    }
    const ultracode = rest.length === 8 && rest[7] === "on";
    const env = options.director?.env ?? ((name: string) => Deno.env.get(name));
    const home = env("CODEX_HOME") || (env("HOME") ? `${env("HOME")}/.codex` : undefined);
    const levels = command === "dispatch-claude"
      ? ["low", "medium", "high", "xhigh", "max"]
      : await (options.codexLevels ?? ((value: string) =>
        home
          ? codexEfforts(value, home)
          : Promise.reject(new Error("Codex model cache is unavailable"))))(model);
    const selection = selectEffort(effortToken, levels);
    const effort = selection.effort;
    const number = issueNumber(numberText);
    const readiness = selectedReadiness(passReadiness(repoDir));
    if (command === "dispatch-claude") {
      const result = await dispatchClaude(
        runId,
        {
          repository,
          number,
          skill: "work-issue",
          worker: { tool: "claude-code", model, effort, ultracode },
          selectionReason: selection.reason,
        },
        { cwd: repoDir, prompt, model, effort, ultracode },
        {
          readiness,
          discover: discovery,
          beforeLaunch: checkPolicy(runId, repository, number, {
            tool: "claude-code",
            model,
            effort,
            ultracode,
          }),
          withPass: withPlanningPass,
          fableChosen: false,
          director: options.director,
          launch: options.launch,
          ultracodeEvidence: options.ultracodeEvidence,
          capacity: () => liveCapacity("claude-code"),
          reviewerCapacity: liveCapacity,
        },
      );
      return { selection, result };
    }
    const result = await prepareCodexHandoff(
      runId,
      {
        repository,
        number,
        skill: "work-issue",
        worker: { tool: "codex", model, effort },
        selectionReason: selection.reason,
      },
      prompt,
      {
        readiness,
        discover: discovery,
        director: options.director,
        capacity: () => liveCapacity("codex"),
        reviewerCapacity: liveCapacity,
        beforeLaunch: checkPolicy(runId, repository, number, { tool: "codex", model, effort }),
        withPass: withPlanningPass,
      },
    );
    const started = await startCodexHandoff(runId, result, repoDir, {
      ...codexStart,
      target: startTarget(readiness),
    });
    return { selection, result: started };
  }
  const usage = [
    "Usage: director resume [run-id] | resume-claude|resume-agy|resume-codex <run-id> <assignment> <instructions> [--minimums JSON]",
    "prepare-wait|monitor <run-id>",
    "status|observe-workers <run-id> | ask <run-id> <assignment> <question> | ask <run-id> --pr <owner/repo>#<number> <question> | ask <run-id> --whole-run --about <owner/repo>#<number>|none <question> | ask <run-id> <assignment> --force-push --handoff <id> --target <repo#pr> --repo-dir <path> --expected-local <sha> --expected-remote <sha> --expected-base <sha> --checks-file <file> --reason <text> [--outstanding-ci <text>] | answer <run-id> <assignment> <question-id> <reply-id> [--checks-file <file>] | answer <run-id> --pr <owner/repo>#<number> <question-id> <reply-id> | answer <run-id> --whole-run <question-id> <reply-id>",
    "watch-limit <run-id>",
    "start-epic <repo> <issue> <goal> | start-urgent|start-prs <repo> <goal>",
    "find-epics | discover <run-id>",
    "challenge-epic <run-id> <repo> <issue> <absolute-design-path>",
    'attest-epic <run-id> <repo> <issue> <absolute-design-path> (stdin: {"digest":"...","agrees":true})',
    "challenge-closed <run-id> <issue-repo> <issue> <pr-repo> <pr> [<pr-repo> <pr> ...]",
    'attest-closed <same arguments> (stdin: {"digest":"...","complete":true})',
    "challenge-human-closed <run-id> <issue-repo> <issue> <comment-id> [<comment-id> ...]",
    'attest-human-closed <same arguments> (stdin: {"digest":"...","complete":true})',
    "challenge-plan <run-id>",
    'attest-plan <run-id> (stdin: {"digest":"...","places":3,"minimums":{...},"choices":[...]})',
    "challenge-stale|attest-stale <run-id> <repo> <issue> (attest reads structured judgment on stdin)",
    "challenge-transfer|attest-transfer <run-id> <assignment> (attest reads structured judgment on stdin)",
    "challenge-repair-reassignment|attest-repair-reassignment|prepare-repair-reassignment <run-id>",
    "launch-repair-reassignment|reconcile-repair-reassignment <run-id> <transfer-id>",
    "prepare-stale <run-id> <repo> <issue> <repo-dir> | launch-stale <run-id> <correction-id> <repo-dir> <instructions> | reconcile-stale <run-id> <correction-id> <repo-dir>",
    "prepare-opus-fallback <run-id> <repo> <issue> <repo-dir> | launch-opus-fallback|reconcile-opus-fallback <run-id> <route-id> <repo-dir>",
    "prepare-opus-transfer <run-id> <assignment> | launch-opus-transfer|reconcile-opus-transfer <run-id> <transfer-id>",
    "challenge-pr-authors <run-id> <repo> <pr>",
    'attest-pr-authors <run-id> <repo> <pr> (stdin: {"digest":"...","contributors":[...]} or {"digest":"...","unknownCommits":[...]})',
    "challenge-small-fix <run-id> <repo> <pr>",
    'attest-small-fix <run-id> <repo> <pr> (stdin: {"digest":"...","small":true,"workers":[...]})',
    "challenge-codex-override <run-id>",
    'attest-codex-override <run-id> (stdin: {"digest":"...","acceptExistingCodexReservations":true})',
    "challenge-operational-blocker <run-id> <issue-repo> <issue> <operation> <candidate-repo> <candidate-issue> [<candidate-repo> <candidate-issue> ...] [--pr <pr-repo> <pr-number>] [--assignment <key>] [--handoff <handoff-id>]",
    'attest-operational-blocker <same arguments> (stdin: {"digest":"...","matches":[{"repo":"...","number":17}],"reason":"..."})',
    "challenge-limit <run-id> <allowance> [<message-id>]",
    'attest-limit <run-id> <allowance> (stdin: {"digest":"...","exhausted":true[,"resetUntil":"...","timeZone":"...","messageId":"...","interveningDigest":"...","noSupersedingCorrection":true]})',
    'correct-limit <run-id> <allowance> (stdin: {"digest":"...","corrected":true[,"available":true|"resetUntil":"...","timeZone":"..."]})',
    'attest-availability <run-id> <allowance> (stdin: {"digest":"...","available":true})',
    "release-draft <repo> <pr> (the draft's own author)",
    "challenge-reply <run-id> <question-id>",
    'attest-reply <run-id> <question-id> (stdin: {"digest":"...","reply":"<ref>","fits":["<question-id>",...],"reading":"..."[,"rejects":true,"direction":"<ref>"][,"noLaterCorrection":true]}, or "followUp" or "missing" in place of "reading")',
    "challenge-draft-handover <run-id>",
    'attest-draft-handover <run-id> (stdin: {"digest":"...","messageId":"...","fits":[<pr>,...][,"several":true][,"question":"..."]})',
    "claude-usage",
    "reconcile-limit <run-id> <codex|claude-code|agy-gemini|agy-claude-gpt>",
    "refresh-prs|plan|queue|complete-prs|complete-issues <run-id>",
    "prepare-pr <run-id> <repo> <pr> <pr-review|fix-pr> <codex|claude-code|agy> <model> <effort> <worktree> <instructions> [on|off] [--minimums JSON]",
    "prepare-repair-checkout <run-id> <repo> <pr> [--minimums JSON]",
    "reconcile-repair-checkout <run-id> <claim-id>",
    "observe-pr-worktree <run-id> <assignment>",
    "register-patch <run-id> <assignment> <handoff-id> <patch-path>",
    "retire-patch <run-id> <assignment> <handoff-id> <patch-path> <applied|discarded>",
    'inventory-work <run-id> <assignment> <handoff-id> (stdin: {"files":["src/example.ts"],"patches":["review.patch"]})',
    "prepare-direct-review <run-id> <repo> <pr> <repo-dir> <instructions> [--minimums JSON]",
    "launch-pr|recheck-pr <run-id> <assignment> <handoff-id> <prepared-prompt> | resolve-repair|deliver-repair-target <run-id> <assignment> <handoff-id> | finish-pr <run-id> <assignment> <handoff-id>",
    "dispatch-agy <run-id> <repo> <issue> <repo-dir> <model> [effort]",
    "approve-urgent-epic <run-id> <repo> <issue>",
    "dispatch-claude|handoff-codex <run-id> <repo> <issue> <repo-dir> <model> [effort] <instructions> [on|off]",
    "observe-codex <run-id> <assignment> <handoff-id> <session-id>",
    "prepare-codex-continuation <run-id> <assignment> <instructions> [--minimums JSON] | read-codex-continuation <run-id> <assignment> <continuation-id> | observe-codex-continuation <run-id> <assignment> <continuation-id>",
    "observe-external-continuation <run-id> <assignment> <continuation-id>",
    "recover-issue-continuation <run-id> <assignment> <continuation-id> [--retry <instructions>] [--trace <trace-file>] [--minimums JSON]",
    "check-issue-draft <run-id> <assignment>",
    "observe-issue-worktree <run-id> <assignment> | observe-issue-pr <run-id> <assignment> <pull-request>",
  ].join("\n");
  if ((command === "--help" || command === "help") && rest.length === 0) return usage;
  throw new Error(usage);
}

async function startLimitWatcher(runId: string): Promise<void> {
  const env: Record<string, string> = {};
  for (
    const name of [
      "HOME",
      "DENO_DIR",
      "CODEX_HOME",
      "PATH",
      "USER",
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      // The phone alert is sent for the coordinator's own terminal tab.
      "TMUX",
      "TMUX_PANE",
    ]
  ) {
    const value = Deno.env.get(name);
    if (value !== undefined) env[name] = value;
  }
  // Codex cleans up a tool command's process group when it returns. When that command has no
  // controlling terminal, keep the observer in its own session so it survives that cleanup.
  // Preserve a controlling terminal when one is available for local alerts. Without --fork,
  // the child handle still controls startup failures and timeouts.
  let separateSession = Deno.build.os === "linux" && Boolean(Deno.env.get("CODEX_THREAD_ID"));
  if (separateSession) {
    try {
      const tty = await Deno.open("/dev/tty", { write: true });
      tty.close();
      separateSession = false;
    } catch { /* A tool call without a controlling terminal needs its own process session. */ }
  }
  const child = new Deno.Command(separateSession ? "/usr/bin/setsid" : Deno.execPath(), {
    args: [
      ...(separateSession ? [Deno.execPath()] : []),
      "task",
      "--config",
      fromFileUrl(new URL("../deno.json", import.meta.url)),
      "director",
      "watch-limit",
      runId,
    ],
    clearEnv: true,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const reader = child.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const readReady = async () => {
      let output = "";
      while (!output.includes("\n") && output.length < 32) {
        const chunk = await reader.read();
        if (chunk.done) break;
        output += new TextDecoder().decode(chunk.value);
      }
      return output;
    };
    const response = await Promise.race([
      readReady(),
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The local limit watcher did not start")), 5000);
      }),
    ]);
    if (response !== "READY\n") throw new Error("The local limit watcher could not start");
    child.unref();
  } catch (error) {
    try {
      child.kill("SIGTERM");
    } catch { /* already stopped */ }
    await child.status;
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock();
  }
}

if (import.meta.main) {
  let watchReadySent = false;
  try {
    let assessmentInput: unknown;
    if (
      [
        "inventory-work",
        "attest-epic",
        "attest-limit",
        "attest-codex-override",
        "attest-operational-blocker",
        "correct-limit",
        "attest-availability",
        "attest-closed",
        "attest-human-closed",
        "attest-plan",
        "attest-stale",
        "attest-transfer",
        "attest-repair-reassignment",
        "attest-pr-authors",
        "attest-draft-handover",
        "attest-reply",
        "attest-small-fix",
      ]
        .includes(Deno.args[0])
    ) {
      const decoder = new TextDecoder();
      let input = "", length = 0;
      for await (const chunk of Deno.stdin.readable) {
        length += chunk.byteLength;
        if (length > 256 * 1024) throw new Error("Assessment input is too large");
        input += decoder.decode(chunk, { stream: true });
      }
      assessmentInput = JSON.parse(input + decoder.decode());
    }
    const watchReady = Deno.args[0] === "watch-limit"
      ? async () => {
        await verifyAlertChannel();
        await Deno.stdout.write(new TextEncoder().encode("READY\n"));
        watchReadySent = true;
        Deno.stdout.close();
      }
      : undefined;
    const result = await directorCommand(Deno.args, { assessmentInput, watchReady });
    if (
      ["start-epic", "start-urgent", "start-prs"].includes(Deno.args[0]) &&
      result && typeof result === "object" && "runId" in result && typeof result.runId === "string"
    ) {
      await startLimitWatcher(result.runId);
    }
    if (
      ["resume", "start-epic", "start-urgent", "start-prs"].includes(Deno.args[0]) &&
      result && typeof result === "object" &&
      "kind" in result && result.kind === "reconciled" && "record" in result &&
      result.record && typeof result.record === "object" && "runId" in result.record &&
      typeof result.record.runId === "string"
    ) {
      await startLimitWatcher(result.record.runId);
    }
    if (Deno.args[0] === "watch-limit") Deno.exit(0);
    console.log(typeof result === "string" ? result : JSON.stringify(result, null, 2));
  } catch (error) {
    if (Deno.args[0] === "watch-limit" && watchReadySent) {
      try {
        await showLocalAlert(
          "Director limit watcher stopped; check the saved run before continuing.",
        );
      } catch { /* The terminal is unavailable; the saved run remains unchanged. */ }
    }
    console.error(error instanceof Error ? error.message : "Director failed");
    Deno.exitCode = 1;
  }
}

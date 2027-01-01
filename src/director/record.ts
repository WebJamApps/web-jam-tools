/**
 * src/director/record.ts — the private run record in "Recovery after interruptions" and the worker
 * ownership in "Both surfaces" (`skills/director/design.md`).
 *
 * The record keeps the run's scope, issues, cross-repository dependencies, assignments with their
 * worker and session references, worktrees and pull requests, pending questions, decisions and
 * references to approvals. An intended handoff is recorded before dispatch and its outcome after.
 * Everything here is pure: reading and writing the files is `store.ts`, ownership across runs is
 * `run.ts`. A record that fails validation is unreadable, and an unreadable record decides nothing.
 */
import {
  validInventory,
  validPendingPatchPathSyntax,
  type WorkInventory,
} from "./inventory_record.ts";
import { decideContinuation } from "./continuation.ts";
import { isBranchName } from "./branch_target.ts";
import { type TrackedPullRequest, validateTrackedPullRequests } from "./pull_request_refresh.ts";
import { AGY_MODEL_FAMILIES, agyModelLabel } from "../../hooks/lib/check_agy_model.ts";
import { modelIdentity } from "./model_identity.ts";
import type { PullRequestReading, SavedQueue } from "./review_queue.ts";
import { parseIssueListLink, type UrgentSelection, WORKER_LABELS } from "./urgent_selection.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { ACTIVE_REPOS, REPO_OWNER } from "../shared/repos.ts";

export const RECORD_SCHEMA = 1;
/** Old readers must refuse runs whose permission checks are separate from human questions. */
export const NOTICE_SCHEMA = 2;

export type RunStatus = "active" | "paused" | "complete";
export type RunScope =
  | { kind: "epic"; repository: string; epic: number; goal: string }
  | {
    kind: "urgent";
    repository: string;
    goal: string;
    /** The decoded filter of a GitHub issue list link; absent for the whole Urgent queue. */
    selection?: UrgentSelection;
    /** Model labels Josh separately restricted implementation to, including prerequisites. */
    workerRestriction?: string[];
  }
  | { kind: "prs"; repository: string; goal: string; order?: "oldest-first" };

/** The tools whose sessions can coordinate a run. */
export type CoordinatorTool = "codex" | "claude-code" | "agy";
const COORDINATOR_TOOLS: readonly CoordinatorTool[] = ["codex", "claude-code", "agy"];

export interface CoordinatorRecord {
  /** The tool that holds the session. Records saved before Claude Code could coordinate omit it. */
  tool?: CoordinatorTool;
  /** The session id that coordinates the run. */
  sessionId: string;
  author: string;
  since: string;
  /** Raised on every takeover, so a write from an earlier coordinator is told apart. */
  generation: number;
  /** Exact human Director invocation that authorized this coordinator for this run. */
  invocation?: { messageId: string; timestamp: string; digest: string };
  endedAt?: string;
}

/** Whether a session is this coordinator's own. Records saved without a tool are from Codex. */
export function sameCoordinator(
  coordinator: Pick<CoordinatorRecord, "tool" | "sessionId">,
  session: { tool: CoordinatorTool; sessionId: string },
): boolean {
  return coordinator.sessionId === session.sessionId &&
    (coordinator.tool ?? "codex") === session.tool;
}

export type WorkerTool = "codex" | "claude-code" | "agy";
export type WorkerSkill = "work-issue" | "fix-pr" | "pr-review";

export interface WorkerRef {
  tool: WorkerTool;
  /** The model the worker was started on. */
  model: string;
  effort?: string;
  /** Claude Code only. */
  ultracode?: boolean;
  /** The worker's session (Codex, Claude Code) or conversation (Antigravity) id. */
  sessionRef?: string;
}

export type AssignmentStatus =
  | "intended"
  | "dispatched"
  | "uncertain"
  | "identity-mismatch"
  | "completed"
  | "failed"
  | "released";

/** Statuses that hold the assignment: no second worker may start on it, in any run. */
export const ACTIVE_STATUSES: readonly AssignmentStatus[] = [
  "intended",
  "dispatched",
  "uncertain",
  "identity-mismatch",
];

export type HandoffOutcomeStatus = "dispatched" | "uncertain" | "identity-mismatch" | "failed";

export interface TerminalOrigin {
  kind: "tmux" | "tty" | "session";
  /** Verified stable terminal identity, never a tab title, tab number, or run ID alone. */
  id: string;
  tmuxSocket?: string;
  tmuxServerPid?: number;
  tmuxPane?: string;
  tty?: string;
}

export type ReservationAllowance = NonNullable<Assignment["allowance"]>;

/** Whose expected cost an amount covers. One amount can cover both roles on the same allowance. */
export type AllowanceRole = "worker" | "reviewer";

/** What established that the attempt can no longer spend the released amount. */
export type AllowanceReleaseBasis = "launch-refused" | "turn-ended" | "operator-accepted";

/** One released share of a reservation. The original amount stays in the reservation as evidence. */
export interface AllowanceRelease {
  allowance: ReservationAllowance;
  roles: AllowanceRole[];
  /** The amount originally reserved; absent when the reservation had no estimate. */
  amount?: number;
  releasedAt: string;
  basis: AllowanceReleaseBasis;
  reason: string;
  /** A reference to the evidence, never its private contents. */
  evidence: string;
  decidedBy: { sessionId: string; coordinatorGeneration: number };
  /** The operator's authorization; required for, and limited to, an operator-accepted release. */
  authorization?: string;
}

export interface AllowanceReservation {
  allowances: ReservationAllowance[];
  minimums?: Partial<Record<ReservationAllowance, number>>;
  reservedAt: string;
  /** The whole reservation was released when its turn ended. */
  releasedAt?: string;
  /** Shares released separately; every other share stays reserved. */
  releases?: AllowanceRelease[];
  /** Reconstructed from the assignment because the older record held no reservation. */
  inferred?: true;
  /** A saved turn end conflicted with activity, or activity could not be read. */
  activityUnverified?: true;
}

/** What a finished or refused continuation reserved, with any release decision made about it. */
export interface SettledContinuation {
  id: string;
  /** False when the worker verifiably never started. */
  attempted: boolean;
  allowanceReservation: AllowanceReservation;
}

export interface LaunchRefusal {
  recordedAt: string;
  tool: WorkerTool;
  reason: string;
  coordinatorGeneration: number;
}

export interface VerifiedRepairTarget {
  runId: string;
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  assignment: string;
  handoffId: string;
  workerTool: WorkerTool;
  workerModel: string;
  workerSession: string;
  workerAuthor: string;
  repository: string;
  number: number;
  branch: string;
  head: string;
  baseBranch: string;
  reportedBase: string;
  baseTip: string;
  worktree: string;
  checkoutBranch: string;
  localHead: string;
  verifiedAt: string;
}

export interface Handoff {
  /** Worker-reported paths only. Registration grants no permission to copy. */
  registeredPatches?: string[];
  /** Coordinator-recorded patch retirements after a patch was applied or discarded. */
  retiredPatches?: Array<{
    path: string;
    disposition: "applied" | "discarded";
  }>;
  id: string;
  /** Kept on the attempt even when a later continuation replaces the current turn. */
  notices?: WorkerNotice[];
  intendedAt: string;
  coordinatorGeneration?: number;
  terminalOrigin?: TerminalOrigin;
  allowanceReservation?: AllowanceReservation;
  /** What this attempt claimed, spelled by `spellClaim` apart from the reservation itself. */
  allowanceClaim?: string;
  started?: { sessionRef: string; reportedModel: string; worktree?: string };
  /** The one CLI launch of this handoff, saved before it runs: its exact instruction and folder. */
  cliLaunch?: { promptDigest: string; cwd: string };
  /** The current launch of a transfer. Launching it again replaces this, which ends the old one. */
  launchId?: string;
  /**
   * The digest of the whole last turn that Director verified in the session of a Codex worker that
   * the CLI started: its ID, end, instruction, settings and folder.
   */
  verifiedTurn?: string;
  /** When a transfer's prepared launch was given up unused. Only a new launch may start its work. */
  launchRetiredAt?: string;
  /** The verified launch-pr process. The one-use challenge itself travels only over stdin. */
  agyPrRoute?: { pid: number; parent: number; challengeDigest: string };
  launchRefusal?: LaunchRefusal;
  verifiedTarget?: VerifiedRepairTarget;
  previousVerifiedTargets?: VerifiedRepairTarget[];
  previousReportedBases?: string[];
  outcome?: {
    status: HandoffOutcomeStatus;
    recordedAt: string;
    reason: string;
    exitCode?: number;
    reportedModel?: string;
    observedEffort?: string | "unknown";
    observedUltracode?: "on" | "off" | "unknown";
    observedPermissionMode?: string | "unknown";
    turnStatus?: "finished" | "blocked" | "failed";
    /** Observed even when the worker's identity could not be verified. */
    sessionRef?: string;
  };
}

/** Durable pre-start evidence, including the outcome written by the original launcher. */
export function prestartRefusalReason(assignment: Assignment): string | undefined {
  const handoff = assignment.handoffs.at(-1);
  const outcome = handoff?.outcome;
  if (
    assignment.targetKind !== "pr" || !assignment.prAction ||
    assignment.prAction.launchConsumed === true || assignment.continuation ||
    assignment.worker.sessionRef || !handoff || handoff.started || outcome?.sessionRef ||
    outcome?.reportedModel || outcome?.turnStatus || outcome?.observedPermissionMode ||
    (outcome?.observedEffort && outcome.observedEffort !== "unknown") ||
    (outcome?.observedUltracode && outcome.observedUltracode !== "unknown") ||
    (outcome && outcome.status !== "uncertain" &&
      !(outcome.status === "failed" && outcome.reason === "The worker never started"))
  ) return undefined;
  if (handoff.launchRefusal) {
    if (handoff.launchRefusal.tool !== assignment.worker.tool) return undefined;
    return handoff.launchRefusal.reason.trim() || undefined;
  }
  return assignment.status === "failed" && outcome?.status === "failed" &&
      outcome.reason === "The worker never started"
    ? outcome.reason
    : undefined;
}

export interface RepairCheckoutRelease {
  reason: "source-head-changed" | "repair-obsolete";
  observedHead: string;
  observedBaseTip: string;
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  releasedAt: string;
}

export interface PrRecoveryDecision {
  id: string;
  key: string;
  repository: string;
  number: number;
  handoffId: string;
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  decision: "failed-launch-cleared" | "unused-repair-released";
  reason: string;
  head: string;
  observedHead?: string;
  baseBranch: string;
  baseTip: string;
  observedBaseTip?: string;
  recordedAt: string;
}

/** References and fingerprints recorded before returning an instruction to a Codex worker. */
export interface NativeContinuationRead {
  turnId: string;
  recordedAt: string;
  preparationRef: string;
  preparationDigest: string;
  followupCallId: string;
  followupMessageDigest: string;
  promptDigest: string;
  noticeDigest?: string;
  worktreeDigest: string;
  repairRefsDigest?: string;
}

/** A checked delivery, distinct from the worker's pre-return reservation and terminal status. */
export interface NativeDelivery {
  turnId: string;
  resultRef: string;
  resultDigest: string;
  observedGeneration: number;
}

/** A receipt can outlive its sender's ownership. It never transfers send authority. */
export function nativeDeliveryOwner(record: RunRecord, assignment: Assignment) {
  const continuation = assignment.continuation;
  const native = continuation?.native;
  const generation = continuation?.coordinatorGeneration;
  if (
    !native || !generation || generation > record.coordinator.generation ||
    assignment.worker.tool !== "codex" || assignment.worker.sessionRef !== native.sessionId ||
    assignment.handoffs.at(-1)?.outcome?.sessionRef !== native.sessionId ||
    assignment.worktreeDigest !== native.worktreeDigest || continuation.external
  ) return;
  const owners = [...record.previousCoordinators, record.coordinator].filter((item) =>
    item.generation === generation
  );
  const owner = owners[0];
  if (
    owners.length !== 1 || (owner.tool ?? "codex") !== "codex" ||
    owner.sessionId !== native.coordinatorSessionId ||
    !owner.invocation || (generation < record.coordinator.generation && !owner.endedAt)
  ) return;
  const intended = Date.parse(continuation.intendedAt);
  const delivered = native.read ? Date.parse(native.read.recordedAt) : intended;
  if (
    !(Date.parse(owner.since) <= intended && intended <= delivered) ||
    (owner.endedAt && !(delivered <= Date.parse(owner.endedAt)))
  ) return;
  if (assignment.skill === "fix-pr") {
    const handoff = assignment.handoffs.at(-1)!;
    const target = handoff.verifiedTarget;
    const action = assignment.prAction;
    if (
      !target || !action || !native.repairRefsDigest ||
      target.runId !== record.runId || target.handoffId !== handoff.id ||
      target.assignment.toLowerCase() !== assignment.key.toLowerCase() ||
      target.coordinatorGeneration !== generation ||
      target.coordinatorSessionId !== owner.sessionId ||
      target.workerTool !== "codex" || target.workerModel !== assignment.worker.model ||
      target.workerSession !== native.sessionId || target.worktree !== assignment.worktree ||
      target.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
      target.number !== assignment.pullRequest?.number || target.head !== action.head ||
      target.baseBranch !== action.baseBranch || target.baseTip !== action.baseTip
    ) return;
  }
  return owner;
}

export interface ContinuationLaunchEvidence {
  tool: "agy" | "claude-code";
  state: "reserved" | "refused" | "delivering";
  promptDigest: string;
  worktree: string;
  worktreeDigest: string;
  updatedAt: string;
  launcherPid?: number;
  launcherStartTime?: string;
  /** SHA-256 digest of the single-use resume token (never plaintext). */
  tokenDigest?: string;
  /** Short machine-readable reason code recorded by the trusted launcher on pre-delivery refusal. */
  refusalCode?: string;
  refusalReason?: string;
}

export type ContinuationRecoveryKind =
  | "refused-before-delivery"
  | "message-arrived-finished"
  | "message-arrived-active"
  | "message-arrived-incomplete"
  | "indeterminate";

export type ContinuationEvidenceSource =
  | "launcher-receipt"
  | "transcript"
  | "trusted-launch-trace"
  | "insufficient";

export interface ContinuationRecoveryFinding {
  decision: ContinuationRecoveryKind;
  evidenceSource: ContinuationEvidenceSource;
  reason: string;
  recordedAt: string;
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  successorContinuationId?: string;
}

export interface ContinuationRecoveryDecision {
  id: string;
  key: string;
  continuationId: string;
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  originalCoordinatorGeneration?: number;
  decision: ContinuationRecoveryKind;
  evidenceSource: ContinuationEvidenceSource;
  reason: string;
  successorContinuationId?: string;
  recordedAt: string;
}

export interface ContinuationRecord {
  /** Revokes only the guarded notice. Never an outcome or an allowance release. */
  withdrawal?: {
    generation: number;
    recordedAt: string;
    attemptDigest: string;
    preparationRef: string;
    preparationDigest: string;
    workerDigest: string;
    mergedHead: string;
    mergeCommit: string;
    tip: string;
    updatesDigest: string;
  };
  id: string;
  intendedAt: string;
  predecessorId?: string;
  coordinatorGeneration?: number;
  terminalOrigin?: TerminalOrigin;
  allowanceReservation?: AllowanceReservation;
  allowanceClaim?: string;
  /** What the worker held before this continuation, which counts again if it is never sent. */
  heldReservation?: AllowanceReservation;
  priorTurnStatus: "finished" | "blocked";
  priorPrompted: boolean;
  priorObservableChange?: boolean;
  askObstacle: boolean;
  native?: {
    path: string;
    coordinatorSessionId: string;
    sessionId: string;
    priorTurnId: string;
    worktreeDigest: string;
    promptDigest: string;
    noticeDigest?: string;
    repairRefsDigest?: string;
    read?: NativeContinuationRead;
    delivery?: NativeDelivery;
  };
  external?: import("./external_receipt.ts").ExternalReceipt & {
    coordinatorSessionId: string;
    repairRefsDigest?: string;
    worktreeDigest?: string;
  };
  launch?: ContinuationLaunchEvidence;
  recovery?: ContinuationRecoveryFinding;
  outcome?: {
    status: "observed" | "uncertain";
    recordedAt: string;
    reason: string;
    turnStatus?: "finished" | "blocked" | "failed";
    attempted: boolean;
    observableChange?: boolean;
    obstacleReviewed?: boolean;
    observedEffort?: string | "unknown";
    observedUltracode?: "on" | "off" | "unknown";
    observedPermissionMode?: string | "unknown";
  };
}

export interface Assignment {
  /** Issue keys are `Owner/Repo#number`; pull request keys have the `pr:` prefix. */
  key: string;
  repository: string;
  number: number;
  targetKind?: "issue" | "pr";
  skill: WorkerSkill;
  worker: WorkerRef;
  /** The allowance used by this tool/model pair, retained through restarts and handoffs. */
  allowance?: "codex" | "claude-code" | "agy-gemini" | "agy-claude-gpt";
  selectionReason?: string;
  /** Selected when the issue handoff was reserved. Older records default to Codex. */
  issueReviewer?: string;
  status: AssignmentStatus;
  handoffs: Handoff[];
  continuation?: ContinuationRecord;
  previousContinuations?: ContinuationRecord[];
  /** Earlier continuations' reservations, kept when the next one replaces their attempt. */
  settledContinuations?: SettledContinuation[];
  worktree?: string;
  /** Last verified unpublished work, including registered patches outside Git. */
  inventory?: WorkInventory;
  /** Fingerprint observed after the latest verified worker turn. */
  worktreeDigest?: string;
  /** Verified worker turn that produced the saved fingerprint. */
  worktreeObservedTurn?: string;
  pullRequest?: {
    number: number;
    review?: string;
    merge?: string;
    verifiedHead?: string;
    baseBranch?: string;
    reportedBase?: string;
    baseTip?: string;
    /** When the read that verified these refs began, and when it ended. Older records have neither. */
    readAt?: string;
    refreshedAt?: string;
  };
  prAction?: {
    /** For capacity reports after the PR leaves an issue or urgent queue. */
    title?: string;
    linkedIssues?: string[];
    /** Bind linked launch to the full inspection and independent selection at reservation. */
    inspectionDigest?: string;
    head: string;
    /** The source branch that was inspected for this handoff. Older actions do not have it. */
    headBranch?: string;
    /** No source branch was known when the list was replaced, so no later list can name it. */
    sourceUnknown?: true;
    baseBranch: string;
    baseTip: string;
    promptDigest: string;
    worktree: string;
    worktreeDigest: string;
    action: "review" | "fix-small" | "fix-implementer" | "repair-base";
    reviewer: string;
    /** The tool the reviewer was selected on, which decides the allowance it draws on. */
    reviewerTool?: WorkerRef["tool"];
    launchConsumed?: boolean;
    /** True when the coordinator performs the review inside its own session (0 background places). */
    directReview?: true;
  };
  endedReason?: string;
}

/** One message from Josh, in the tool and session that received it. */
export interface ReplyRef {
  tool: CoordinatorTool;
  sessionId: string;
  messageId: string;
  timestamp: string;
}

export interface RepairPushQuestionBinding {
  runId: string;
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  assignment: string;
  handoffId: string;
  repository: string;
  pullRequest: number;
  branch: string;
  localCommit: string;
  remoteCommit: string;
  baseCommit: string;
}

export interface PendingQuestion {
  id: string;
  text: string;
  /** Who asked: the coordinator or a worker, named by tool and session. */
  from: string;
  /** The question holds this assignment. */
  assignment?: string;
  /**
   * What a question without an assignment holds. An older one has neither this nor an allowance. It
   * holds the whole run, and what it is about is unknown.
   */
  holds?: "pull-request" | "run";
  /** The pull request it is about. A question for the whole run saves null when there is none. */
  pullRequest?: { repository: string; number: number } | null;
  /** When set, this capacity question is shared across retries for one allowance in the run. */
  allowance?: "codex" | "claude-code" | "agy-gemini" | "agy-claude-gpt";
  /** Bound prepared-repair force-push request; separate from the single-use push receipt. */
  repairPush?: RepairPushQuestionBinding;
  askedAt: string;
  /** When Director saved the question. Josh can answer it only after that. */
  savedAt?: string;
  /** `reply` is the message from Josh that supplied the text. */
  answer?: {
    text: string;
    answeredAt: string;
    reply?: ReplyRef;
    /** What the coordinator read in words that pick none of the choices. */
    reading?: string;
    /** The earlier message from Josh that the reading follows. */
    direction?: { text: string; reply: ReplyRef };
  };
  /** The one follow-up after an unclear reply. Show it in place of the question. */
  followUp?: {
    text: string;
    askedAt: string;
    /** Every question that the unclear reply could have been about. */
    about: string[];
    reply?: ReplyRef;
  };
  /** What is still unknown after an unclear reply to the follow-up. */
  missing?: { text: string; reply: ReplyRef };
}

/** The questions whose one follow-up also covers this one. A follow-up can be about several. */
export const clarifying = <Q extends PendingQuestion>(questions: readonly Q[], id: string): Q[] =>
  questions.filter(({ followUp }) => followUp?.about.includes(id));

/**
 * When Josh was last asked to clear this question up, or last left it unclear. Only what he sends
 * after that can settle it, whichever question the follow-up was saved under.
 */
export const unclearUntil = (
  questions: readonly PendingQuestion[],
  id: string,
): string | undefined =>
  clarifying(questions, id)
    .flatMap((
      { followUp, missing },
    ) => [followUp!.askedAt, ...missing ? [missing.reply.timestamp] : []])
    .sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);

/** The other questions that one message from Josh already replied to, in any run. */
export function repliedElsewhere<Q extends PendingQuestion>(
  questions: readonly Q[],
  id: string,
  reply: Omit<ReplyRef, "timestamp">,
): { settled: Q[]; unclear: Q[] } {
  // Two sessions or tools can number their messages alike.
  const same = (ref?: ReplyRef) =>
    ref?.messageId === reply.messageId && ref.sessionId === reply.sessionId &&
    ref.tool === reply.tool;
  const others = questions.filter((question) => question.id !== id);
  return {
    settled: others.filter(({ answer }) => same(answer?.reply)),
    unclear: others.filter(({ followUp, missing }) =>
      same(followUp?.reply) || same(missing?.reply)
    ),
  };
}

export function sameRepairPushBinding(
  a?: RepairPushQuestionBinding,
  b?: RepairPushQuestionBinding,
): boolean {
  return !!a && !!b &&
    a.runId === b.runId &&
    a.coordinatorSessionId === b.coordinatorSessionId &&
    a.coordinatorGeneration === b.coordinatorGeneration &&
    a.assignment === b.assignment &&
    a.handoffId === b.handoffId &&
    a.repository.toLowerCase() === b.repository.toLowerCase() &&
    a.pullRequest === b.pullRequest &&
    a.branch === b.branch &&
    a.localCommit === b.localCommit &&
    a.remoteCommit === b.remoteCommit &&
    a.baseCommit === b.baseCommit;
}

export interface WorkerNotice {
  id: string;
  turn: string;
  reason: "permission" | "blocked";
  recordedAt: string;
  worker: WorkerRef;
  evidence: HandoffEvidence;
  /** Earlier writers saved this entry among the human questions. Never manufacture a reply. */
  original?: PendingQuestion;
  transcriptTurn?: string;
}

/**
 * `run`: a decision Josh made for this run (such as the queue limit). `session`: authority given to
 * one coordinator session; it never passes to another. `force-push`: a reference only — the
 * guarded push prompt is the approval, so the record never supplies one.
 */
export type ApprovalScope = "run" | "session" | "force-push";

export interface ApprovalRef {
  id: string;
  action: string;
  target: string;
  scope: ApprovalScope;
  /** The tool of the session that received it. Records saved before Claude Code omit it. */
  tool?: CoordinatorTool;
  /** The coordinator session that received it. */
  sessionId: string;
  recordedAt: string;
  consumedAt?: string;
}

export interface UsageLimit {
  id: string;
  assignment: string;
  tool: WorkerTool;
  model: string;
  sessionRef: string;
  recordedAt: string;
  resetAt?: string;
  resolvedAt?: string;
}

export interface RoutingIntent {
  id: string;
  assignment: string;
  handoffId: string;
  originalLabel: "Opus";
  workerLabel: "Neon" | "Terra";
  reviewer: string;
  metadataDigest: string;
  capacitySourceRef: string;
  capacityObservedAt: string;
  capacityValidUntil: string;
  status: "intended" | "verified" | "launching";
  recordedAt: string;
}

export interface TransferIntent {
  id: string;
  assignment: string;
  previousHandoffId: string;
  nextHandoffId: string;
  previousSession: string;
  originalModel: string;
  previousLabel: "Opus" | "Neon" | "Luna";
  /** Direct operator request, saved as provenance rather than conversation text. */
  repairReassignment?: { sessionId: string; messageId: string; digest: string };
  workerLabel: "Neon" | "Terra";
  worktree: string;
  pullRequest?: number;
  branchHead: string;
  localBranch: string;
  baseCommit: string;
  /** Forward-verified base tips, starting with the original immutable baseCommit. */
  baseHistory?: string[];
  worktreeDigest: string;
  findingsDigest: string;
  checksDigest: string;
  /** How both digests above spell their entries. An older intent keeps GitHub's own order. */
  evidenceForm?: "any-order";
  pullRequestDigest: string;
  reviewer: string;
  metadataDigest: string;
  capacitySourceRef: string;
  capacityObservedAt: string;
  capacityValidUntil: string;
  /** The whole saved assessment that sized this transfer. Older transfers do not have it. */
  assessment?: string;
  status: "intended" | "verified" | "launching" | "completed";
  recordedAt: string;
}

export interface StaleIntent {
  id: string;
  assignment: string;
  handoffId: string;
  oldLabel: string;
  workerLabel: string;
  reason: string;
  evidenceRef: string;
  metadataDigest: string;
  /** Until when the triage that its launch relies on is current. */
  validUntil?: string;
  status: "intended" | "verified" | "launching";
}

export const OPERATIONAL_BLOCKER_STEPS = [
  "repair",
  "review",
  "issue",
  "continuation",
  "checkout",
] as const;

export type OperationalBlockerStep = (typeof OPERATIONAL_BLOCKER_STEPS)[number];

export const OPERATIONAL_BLOCKER_NEXT_STEPS = [
  "follow-upstream",
  "recheck-tool",
  "resume-step",
  "retired",
] as const;

export type OperationalBlockerNextStep = (typeof OPERATIONAL_BLOCKER_NEXT_STEPS)[number];

export const OPERATIONAL_BLOCKER_RETURN_STATUSES = [
  "pending",
  "returned",
  "retired",
  "still-blocked",
] as const;

export type OperationalBlockerReturnStatus = (typeof OPERATIONAL_BLOCKER_RETURN_STATUSES)[number];

export interface OperationalBlockerObservation {
  /** Opaque reference to the observed refusal/check (never raw logs or private contents). */
  ref: string;
  /** Short name of the check that refused the stopped step. */
  check: string;
  /** Verified live target identifier at observation time. */
  target: string;
  /** ISO-8601 timestamp when the failure was observed. */
  observedAt: string;
  /** SHA-256 digest of the canonical observed check evidence. */
  digest: string;
}

export interface OperationalBlockerPullRequest {
  repository: string;
  number: number;
  head?: string;
  baseBranch?: string;
  baseTip?: string;
}

export interface OperationalBlockerReturnOutcome {
  status: OperationalBlockerReturnStatus;
  checkedAt: string;
  toolRevision: string;
  reason: string;
  continuationId?: string;
}

export interface OperationalBlocker {
  id: string;
  /** Affected issue (`Owner/Repo#number`) from this run's selection or verified prerequisites. */
  issue: string;
  /** Linked pull request when the stopped operation targets a pull request. */
  pullRequest?: OperationalBlockerPullRequest;
  /** Historical proof captured at attestation; it grants no current queue authority. */
  checkoutLink?: {
    checkoutId: string;
    link: import("./issue_pr_links.ts").IssuePrLink;
  };
  /** Affected assignment key (`Owner/Repo#number` or `pr:Owner/Repo#number`) when applicable. */
  assignment?: string;
  /** Stopped handoff identifier on the affected assignment when applicable. */
  handoffId?: string;
  /** Stopped Director operation. */
  operation: OperationalBlockerStep;
  /** Verified failure observation reference (no raw logs or private contents). */
  observation: OperationalBlockerObservation;
  /** Installed tool revision observed when binding the match (40-char git SHA). */
  toolRevision: string;
  /** Matched open tooling issue (`Owner/Repo#number`) in a supported repository. */
  blockerIssue: string;
  /** Coordinator's concise rationale binding the observed failure to the tooling issue. */
  reason: string;
  /** SHA-256 digest binding the coordinator's judgment to the live evidence and tool revision. */
  judgmentDigest: string;
  /** Coordinator session and generation that verified and recorded this match. */
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  /** ISO-8601 timestamp of the latest verification check. */
  lastCheckedAt: string;
  /** Planned next step for this operational blocker link. */
  nextStep: OperationalBlockerNextStep;
  /** Verified return outcome once the upstream fix is rechecked. */
  returnOutcome?: OperationalBlockerReturnOutcome;
}

export interface RunRecord {
  schema: typeof RECORD_SCHEMA | typeof NOTICE_SCHEMA;
  runId: string;
  createdAt: string;
  updatedAt: string;
  status: RunStatus;
  scope: RunScope;
  coordinator: CoordinatorRecord;
  previousCoordinators: CoordinatorRecord[];
  /** Current discovery only. Older outstanding issues can outlive the selection. */
  selectedIssueRefs?: import("./discovery.ts").IssueRef[];
  issues: Array<{ key: string; status: "outstanding" | "completed" }>;
  dependencies: Array<{ issue: string; blockedBy: string }>;
  assignments: Assignment[];
  pendingQuestions: PendingQuestion[];
  decisions: Array<{ id: string; summary: string; decidedAt: string }>;
  approvals: ApprovalRef[];
  usageLimits?: UsageLimit[];
  /** Scoped operator consent. Never persist message text or amend the original commitments. */
  codexReservationOverride?: {
    digest: string;
    messageId: string;
    observedAt: string;
    expiresAt: string;
  };
  /** Standalone drafts that Josh handed over, by reference to his message and never its text. */
  draftHandovers?: import("./draft_handover.ts").DraftHandover[];
  /** Held standalone drafts that Josh has been told about, as `owner/repo#number`. */
  draftNotices?: string[];
  routingIntents?: RoutingIntent[];
  transferIntents?: TransferIntent[];
  staleIntents?: StaleIntent[];
  /** A run-owned claim made before creating a repair checkout. */
  repairCheckouts?: Array<{
    id: string;
    repository: string;
    number: number;
    head: string;
    headBranch?: string;
    /** No source branch was known when the list was replaced, so no later list can name it. */
    sourceUnknown?: true;
    baseBranch: string;
    draft?: true;
    draftAuthor?: import("./draft_author.ts").DraftAuthorProof;
    baseTip: string;
    path: string;
    /** Issue selection captured when this checkout was reserved. */
    linkedIssues?: string[];
    /** This reservation was made directly from observed issue work, without a queue link. */
    assignmentOnly?: true;
    status: "reserved" | "fetching" | "creating" | "created" | "consumed" | "cancelled";
    digest?: string;
    /** Recorded outcome when an unused reservation is released after the source head changed. */
    release?: RepairCheckoutRelease;
  }>;
  pullRequests?: TrackedPullRequest[];
  /** When the read that these pull requests come from began, and when it ended. */
  pullRequestsReadAt?: string;
  pullRequestsRefreshedAt?: string;
  reviewReceipts?: Array<
    {
      repository: string;
      number: number;
      head: string;
      baseBranch?: string;
      baseTip: string;
      reviewer: string;
      approved?: boolean;
    }
  >;
  reviewPosts?: Array<
    {
      key: string;
      handoffId: string;
      sessionId: string;
      reviewer: string;
      head: string;
      baseBranch?: string;
      baseTip: string;
      bodyDigest: string;
      status: "posting" | "posted";
    }
  >;
  recoveryPending?: string;
  recoveryHolds?: string[];
  /** Holds known to arise only from an unfinished continuation receipt. */
  recoveryReceiptHolds?: Array<
    {
      key: string;
      continuationId: string;
      coordinatorSessionId: string;
      coordinatorGeneration: number;
    }
  >;
  prRecoveryDecisions?: PrRecoveryDecision[];
  continuationRecoveryDecisions?: ContinuationRecoveryDecision[];
  /** Verified operational blockers linking a stopped step in this run to an open tooling issue. */
  operationalBlockers?: OperationalBlocker[];
  coordinatorAlerts?: Array<
    {
      id: string;
      sessionId: string;
      observedAt: string;
      resetAt?: string;
      /** Counted before each attempt. Absent on records from before phone results were saved. */
      phoneAttempts?: number;
      phonedAt?: string;
      /** When Director stopped trying to reach the phone. */
      phoneFailedAt?: string;
      displayedAt?: string;
    }
  >;
  /** Fields owned by later steps (wait deadline, alerts, usage limits) are kept on rewrite. */
  [key: string]: unknown;
}

/** A change the record's rules refuse. The record is left as it was. */
export class RecordRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordRuleError";
  }
}

const REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ISSUE_KEY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/;
const KEY_RE = /^(?:pr:)?[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/;
const SUPPORTED_REPOSITORIES = ACTIVE_REPOS.map((repo) => `${REPO_OWNER}/${repo}`);
const SHA1_RE = /^[0-9a-f]{40}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasWhitespaceOrControl(value: string): boolean {
  return /\s/.test(value) || hasControlChar(value);
}

/** Return the canonical `WebJamApps/<repo>` spelling when `repository` is supported. */
export function supportedRepository(repository: string): string | undefined {
  const lowered = repository.toLowerCase();
  return SUPPORTED_REPOSITORIES.find((item) => item.toLowerCase() === lowered);
}

/** Older records without `operationalBlockers` carry no saved operational links. */
export function operationalBlockersFor(record: RunRecord): readonly OperationalBlocker[] {
  return record.operationalBlockers ?? [];
}

/** Derive the operational blocker step that corresponds to an assignment's current state. */
export function currentOperationalBlockerStep(
  assignment: Assignment,
): OperationalBlockerStep | undefined {
  // An unstarted turn leaves the handoff current. Never fall back to it while
  // delivery is unresolved or once a later worker turn actually ran.
  const turns = [
    ...assignment.previousContinuations ?? [],
    ...(assignment.continuation ? [assignment.continuation] : []),
  ];
  for (const turn of turns.reverse()) {
    if (turn.outcome?.status !== "observed") return undefined;
    if (turn.outcome.attempted) return "continuation";
  }
  if (assignment.skill === "fix-pr") {
    if (assignment.targetKind !== "pr" || assignment.prAction?.action === "review") {
      return undefined;
    }
    return "repair";
  }
  if (assignment.skill === "pr-review") {
    if (assignment.targetKind !== "pr") return undefined;
    return "review";
  }
  if (assignment.skill === "work-issue") {
    if (assignment.targetKind === "pr") return undefined;
    return "issue";
  }
  return undefined;
}

/** The last delivered turn remains current when newer verified turns never started. */
export function latestAttemptedContinuation(
  assignment: Assignment,
): ContinuationRecord | undefined {
  return [
    ...assignment.previousContinuations ?? [],
    ...(assignment.continuation ? [assignment.continuation] : []),
  ]
    .findLast((turn) => turn.outcome?.status === "observed" && turn.outcome.attempted);
}

/** Whether a historical/saved operational blocker step is compatible with `assignment`'s skill. */
function assignmentAllowsOperationalStep(
  assignment: Assignment,
  operation: OperationalBlockerStep,
): boolean {
  if (assignment.skill === "fix-pr") {
    return assignment.targetKind === "pr" && assignment.prAction?.action !== "review" &&
      (operation === "repair" || operation === "continuation");
  }
  if (assignment.skill === "pr-review") {
    return assignment.targetKind === "pr" &&
      (operation === "review" || operation === "continuation");
  }
  if (assignment.skill === "work-issue") {
    return assignment.targetKind !== "pr" &&
      (operation === "issue" || operation === "continuation");
  }
  return false;
}

function reachableDependencyIssues(
  roots: Iterable<string>,
  dependencies: ReadonlyArray<{ issue: string; blockedBy: string }>,
): Set<string> {
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const root of roots) {
    const key = root.toLowerCase();
    if (!visited.has(key)) {
      visited.add(key);
      queue.push(key);
    }
  }
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const edge of dependencies) {
      if (edge.issue.toLowerCase() !== current) continue;
      const dep = edge.blockedBy.toLowerCase();
      if (!visited.has(dep)) {
        visited.add(dep);
        queue.push(dep);
      }
    }
  }
  return visited;
}

/** Whether `key` (`Owner/Repo#number`) is an active/tracked issue or verified prerequisite of `record`. */
export function isRunTrackedIssue(record: RunRecord, key: string): boolean {
  if (record.scope.kind === "prs" || !ISSUE_KEY_RE.test(key)) return false;
  const target = key.toLowerCase();
  const listed = record.issues.find((item) => item.key.toLowerCase() === target);
  if (listed) return listed.status === "outstanding";
  if (
    record.selectedIssueRefs?.some((ref) => `${ref.repo}#${ref.number}`.toLowerCase() === target)
  ) return true;
  const roots = [
    ...record.issues.filter((item) => item.status === "outstanding").map((item) => item.key),
    ...(record.selectedIssueRefs ?? []).map((ref) => `${ref.repo}#${ref.number}`),
  ];
  if (roots.length === 0) return false;
  return reachableDependencyIssues(roots, record.dependencies).has(target);
}
const TOOLS: readonly WorkerTool[] = ["codex", "claude-code", "agy"];
const SKILLS: readonly WorkerSkill[] = ["work-issue", "fix-pr", "pr-review"];
const ASSIGNMENT_STATUSES: readonly AssignmentStatus[] = [
  ...ACTIVE_STATUSES,
  "completed",
  "failed",
  "released",
];
const OUTCOMES: readonly HandoffOutcomeStatus[] = [
  "dispatched",
  "uncertain",
  "identity-mismatch",
  "failed",
];

export function assignmentKey(
  repository: string,
  number: number,
  kind: "issue" | "pr" = "issue",
): string {
  if (kind !== "issue" && kind !== "pr") {
    throw new RecordRuleError("Invalid assignment target kind");
  }
  if (
    !REPOSITORY_RE.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..")
  ) {
    throw new RecordRuleError(`Repository must be Owner/Repo: ${repository}`);
  }
  if (!Number.isInteger(number) || number < 1) {
    throw new RecordRuleError(`Issue or pull request number must be positive: ${number}`);
  }
  return `${kind === "pr" ? "pr:" : ""}${repository}#${number}`;
}

export function isActive(assignment: Assignment): boolean {
  return ACTIVE_STATUSES.includes(assignment.status);
}

export function activeAssignment(record: RunRecord, key: string): Assignment | undefined {
  return record.assignments.find((assignment) =>
    assignment.key.toLowerCase() === key.toLowerCase() && isActive(assignment)
  );
}

/**
 * The observed worker session for an active `fix-pr` handoff.
 * A native Codex worker must be dispatched through `observe-codex`. A live PR worker that Director
 * launched itself may also be verified, before any edit, once its consumed launch has recorded
 * `handoff.started`. A caller allows that by naming the run's coordinator, because Director
 * launches a Codex worker itself only for Claude Code.
 */
export function observedRepairWorkerSession(
  assignment: Assignment | undefined,
  startedUnder?: Pick<CoordinatorRecord, "tool">,
): string | undefined {
  if (!assignment || assignment.skill !== "fix-pr") return undefined;
  if (assignment.status === "dispatched" && assignment.worker.sessionRef?.trim()) {
    return assignment.worker.sessionRef;
  }
  const latest = assignment.handoffs.at(-1);
  if (
    startedUnder && assignment.status === "intended" && assignment.targetKind === "pr" &&
    (assignment.worker.tool !== "codex" || startedUnder.tool === "claude-code") &&
    assignment.prAction?.launchConsumed === true && !latest?.outcome &&
    latest?.started?.sessionRef?.trim() &&
    latest.started.reportedModel === assignment.worker.model
  ) {
    return latest.started.sessionRef;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Validation. Every field the ownership and recovery rules read is required and checked; a record
// that fails is unreadable, never partly trusted.

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(where: string, what: string): never {
  throw new Error(`${where}: ${what}`);
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.length === 0) fail(where, "must be a non-empty string");
  return value;
}

function optionalText(value: unknown, where: string): void {
  if (value !== undefined) text(value, where);
}

/** A mark for an unknown source branch never stands beside a readable one. */
function checkSourceUnknown(work: Obj, where: string): void {
  if (work.sourceUnknown === undefined) return;
  if (work.sourceUnknown !== true || isBranchName(work.headBranch)) {
    fail(`${where}.sourceUnknown`, "applies only to work without a source branch");
  }
}

function optionalSessionRef(value: unknown, where: string): void {
  if (value !== undefined && text(value, where).trim().length === 0) {
    fail(where, "must not be blank");
  }
}

/** Check one saved handover and give the draft that it names. */
function checkHandover(value: unknown, where: string): string {
  if (!isObj(value)) fail(where, "must be an object");
  if (value.linkedIssues !== undefined) {
    for (const key of list(value.linkedIssues, where)) text(key, where);
  }
  if (value.question !== undefined) {
    if (!isObj(value.question)) fail(`${where}.question`, "must be an object");
    if (Object.keys(value.question).some((key) => key !== "digest" && key !== "timestamp")) {
      fail(`${where}.question`, "has unknown fields");
    }
    if (!/^[0-9a-f]{64}$/.test(text(value.question.digest, `${where}.question.digest`))) {
      fail(`${where}.question.digest`, "must be a SHA-256 digest");
    }
    if (
      !Number.isFinite(Date.parse(text(value.question.timestamp, `${where}.question.timestamp`)))
    ) {
      fail(`${where}.question.timestamp`, "has no time");
    }
  }
  for (const field of ["headBranch", "author", "sessionId", "messageId"]) {
    text(value[field], `${where}.${field}`);
  }
  if (!/^[0-9a-f]{40}$/.test(text(value.head, `${where}.head`))) fail(where, "names no commit");
  if (!Number.isFinite(Date.parse(text(value.timestamp, `${where}.timestamp`)))) {
    fail(where, "has no time");
  }
  const number = positiveInt(value.number, `${where}.number`);
  return `${text(value.repository, `${where}.repository`).toLowerCase()}#${number}`;
}

function positiveInt(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    fail(where, "must be a positive integer");
  }
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], where: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    fail(where, `must be one of ${allowed.join(", ")}`);
  }
  return value as T;
}

function list(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) fail(where, "must be a list");
  return value;
}

function objects(value: unknown, where: string): Obj[] {
  return list(value, where).map((item, index) => {
    if (!isObj(item)) fail(`${where}[${index}]`, "must be an object");
    return item;
  });
}

function checkScope(value: unknown): void {
  if (!isObj(value)) fail("scope", "must be an object");
  const kind = oneOf(value.kind, ["epic", "urgent", "prs"], "scope.kind");
  const repository = text(value.repository, "scope.repository");
  if (
    !REPOSITORY_RE.test(repository) ||
    repository.split("/").some((part) => part === "." || part === "..")
  ) {
    fail("scope.repository", "must be Owner/Repo");
  }
  text(value.goal, "scope.goal");
  if (value.order !== undefined && (kind !== "prs" || value.order !== "oldest-first")) {
    fail("scope.order", "must be oldest-first on a PR run");
  }
  if (kind === "epic") positiveInt(value.epic, "scope.epic");
  if (kind !== "urgent") {
    for (const name of ["selection", "workerRestriction"]) {
      if (value[name] !== undefined) fail(`scope.${name}`, "applies only to an Urgent run");
    }
    return;
  }
  if (value.selection !== undefined) {
    if (!isObj(value.selection)) fail("scope.selection", "must be an object");
    text(value.selection.url, "scope.selection.url");
    text(value.selection.query, "scope.selection.query");
    if (value.selection.label !== undefined) text(value.selection.label, "scope.selection.label");
    try {
      const parsed = parseIssueListLink(value.selection.url as string);
      if (
        parsed.repository.toLowerCase() !== (value.repository as string).toLowerCase() ||
        parsed.selection.url !== value.selection.url ||
        parsed.selection.query !== value.selection.query ||
        parsed.selection.label !== value.selection.label
      ) throw new Error("inconsistent selection");
    } catch {
      fail("scope.selection", "does not match its repository and canonical query");
    }
  }
  if (value.workerRestriction !== undefined) {
    if (value.selection === undefined) {
      fail("scope.workerRestriction", "needs a saved Urgent selection");
    }
    const names = list(value.workerRestriction, "scope.workerRestriction");
    if (
      !names.length ||
      names.some((name) =>
        typeof name !== "string" || !(WORKER_LABELS as readonly string[]).includes(name)
      )
    ) fail("scope.workerRestriction", "must name known model labels");
  }
}

function checkReply(value: unknown, where: string): void {
  if (!isObj(value)) fail(where, "must be an object");
  oneOf(value.tool, COORDINATOR_TOOLS, `${where}.tool`);
  text(value.sessionId, `${where}.sessionId`);
  text(value.messageId, `${where}.messageId`);
  text(value.timestamp, `${where}.timestamp`);
}

function checkCoordinator(value: unknown, where: string): void {
  if (!isObj(value)) fail(where, "must be an object");
  if (value.tool !== undefined) oneOf(value.tool, COORDINATOR_TOOLS, `${where}.tool`);
  text(value.sessionId, `${where}.sessionId`);
  text(value.author, `${where}.author`);
  text(value.since, `${where}.since`);
  positiveInt(value.generation, `${where}.generation`);
  if (value.invocation !== undefined) {
    if (!isObj(value.invocation)) fail(`${where}.invocation`, "must be an object");
    text(value.invocation.messageId, `${where}.invocation.messageId`);
    const stamp = text(value.invocation.timestamp, `${where}.invocation.timestamp`);
    if (!Number.isFinite(Date.parse(stamp))) {
      fail(`${where}.invocation.timestamp`, "must be a valid timestamp");
    }
    if (!/^[0-9a-f]{64}$/.test(text(value.invocation.digest, `${where}.invocation.digest`))) {
      fail(`${where}.invocation.digest`, "must be a SHA-256 digest");
    }
  }
  optionalText(value.endedAt, `${where}.endedAt`);
}

function checkWorker(value: unknown, where: string): void {
  if (!isObj(value)) fail(where, "must be an object");
  oneOf(value.tool, TOOLS, `${where}.tool`);
  text(value.model, `${where}.model`);
  optionalText(value.effort, `${where}.effort`);
  optionalSessionRef(value.sessionRef, `${where}.sessionRef`);
  if (value.tool === "claude-code" && (!value.effort || typeof value.ultracode !== "boolean")) {
    fail(where, "Claude Code requires effort and ultracode settings");
  }
  if (value.tool === "agy" && !value.effort) fail(where, "Antigravity requires effort");
  if (value.tool !== "claude-code" && value.ultracode !== undefined) {
    fail(where, "only Claude Code supports Ultracode");
  }
  if (value.ultracode !== undefined && typeof value.ultracode !== "boolean") {
    fail(`${where}.ultracode`, "must be true or false");
  }
}

function checkTerminalOrigin(value: unknown, where: string): void {
  if (!isObj(value)) fail(where, "must be an object");
  const kind = oneOf(value.kind, ["tmux", "tty", "session"], `${where}.kind`);
  const id = text(value.id, `${where}.id`);
  if (id.trim().length === 0 || /[\r\n\0]/.test(id)) fail(`${where}.id`, "must be a clean id");
  if (value.tmuxSocket !== undefined) {
    if (!text(value.tmuxSocket, `${where}.tmuxSocket`).startsWith("/")) {
      fail(`${where}.tmuxSocket`, "must be an absolute path");
    }
  }
  if (value.tmuxServerPid !== undefined) positiveInt(value.tmuxServerPid, `${where}.tmuxServerPid`);
  if (value.tmuxPane !== undefined) {
    if (!/^%[0-9]+$/.test(text(value.tmuxPane, `${where}.tmuxPane`))) {
      fail(`${where}.tmuxPane`, "must be a tmux pane identifier");
    }
  }
  if (value.tty !== undefined) {
    if (!text(value.tty, `${where}.tty`).startsWith("/dev/")) {
      fail(`${where}.tty`, "must be a device path");
    }
  }
  if (
    kind === "tmux" &&
    (!value.tmuxSocket || value.tmuxServerPid === undefined || !value.tmuxPane)
  ) {
    fail(where, "tmux origin requires socket, server pid and pane");
  }
}

const KNOWN_ALLOWANCES = ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"] as const;
const RELEASE_BASES: readonly AllowanceReleaseBasis[] = [
  "launch-refused",
  "turn-ended",
  "operator-accepted",
];

function checkAllowanceReservation(value: unknown, where: string): void {
  if (!isObj(value)) fail(where, "must be an object");
  const allowances = list(value.allowances, `${where}.allowances`);
  if (
    allowances.length === 0 ||
    allowances.some((item) =>
      typeof item !== "string" || !(KNOWN_ALLOWANCES as readonly string[]).includes(item)
    )
  ) {
    fail(`${where}.allowances`, "must list known allowances");
  }
  if (value.minimums !== undefined) {
    if (!isObj(value.minimums)) fail(`${where}.minimums`, "must be an object");
    for (const [key, amount] of Object.entries(value.minimums)) {
      if (
        !(KNOWN_ALLOWANCES as readonly string[]).includes(key) ||
        typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0 || amount > 1
      ) {
        fail(`${where}.minimums.${key}`, "must be a fraction in (0, 1]");
      }
    }
  }
  text(value.reservedAt, `${where}.reservedAt`);
  if (value.releasedAt !== undefined) {
    if (!Number.isFinite(Date.parse(text(value.releasedAt, `${where}.releasedAt`)))) {
      fail(`${where}.releasedAt`, "must be a valid timestamp");
    }
    // Either the whole reservation ended or named shares were released; both at once would hide
    // the shares that the separate decision kept.
    if (value.releases !== undefined) {
      fail(`${where}.releasedAt`, "contradicts the separately released shares");
    }
  }
  if (value.activityUnverified !== undefined && value.activityUnverified !== true) {
    fail(`${where}.activityUnverified`, "must be true when present");
  }
  if (value.inferred !== undefined && value.inferred !== true) {
    fail(`${where}.inferred`, "must be true when present");
  }
  if (value.releases !== undefined) checkAllowanceReleases(value, allowances, where);
}

/** A release that cannot be tied to its reserved amount makes the record unreadable. */
function checkAllowanceReleases(reservation: Obj, allowances: unknown[], where: string): void {
  const releases = objects(reservation.releases, `${where}.releases`);
  if (releases.length === 0) fail(`${where}.releases`, "must hold a release");
  const minimums = (reservation.minimums ?? {}) as Obj;
  const seen = new Set<unknown>();
  releases.forEach((release, index) => {
    const at = `${where}.releases[${index}]`;
    const allowance = oneOf(release.allowance, KNOWN_ALLOWANCES, `${at}.allowance`);
    if (!allowances.includes(allowance) || seen.has(allowance)) {
      fail(`${at}.allowance`, "must name one reserved allowance once");
    }
    seen.add(allowance);
    const roles = list(release.roles, `${at}.roles`);
    if (
      roles.length === 0 || new Set(roles).size !== roles.length ||
      roles.some((role) => role !== "worker" && role !== "reviewer")
    ) {
      fail(`${at}.roles`, "must name the worker, the reviewer or both");
    }
    if (release.amount !== minimums[allowance]) {
      fail(`${at}.amount`, "must equal the reserved amount");
    }
    if (!Number.isFinite(Date.parse(text(release.releasedAt, `${at}.releasedAt`)))) {
      fail(`${at}.releasedAt`, "must be a valid timestamp");
    }
    const basis = oneOf(release.basis, RELEASE_BASES, `${at}.basis`);
    for (const field of ["reason", "evidence"] as const) {
      if (!text(release[field], `${at}.${field}`).trim()) {
        fail(`${at}.${field}`, "must not be blank");
      }
    }
    if (!isObj(release.decidedBy)) fail(`${at}.decidedBy`, "must be an object");
    text(release.decidedBy.sessionId, `${at}.decidedBy.sessionId`);
    positiveInt(
      release.decidedBy.coordinatorGeneration,
      `${at}.decidedBy.coordinatorGeneration`,
    );
    if (
      basis === "operator-accepted"
        ? !text(release.authorization, `${at}.authorization`).trim()
        : release.authorization !== undefined
    ) {
      fail(`${at}.authorization`, "belongs to an operator-accepted release and must not be blank");
    }
  });
}

function checkVerifiedRepairTarget(
  value: unknown,
  where: string,
  context: {
    runId: string;
    assignmentKey: string;
    repository: string;
    skill: WorkerSkill;
    worker: WorkerRef;
    handoffId: string;
    startedSession?: string;
    pullRequestNumber?: number;
    prAction?: Obj;
  },
): void {
  if (!isObj(value)) fail(where, "must be an object");
  if (context.skill !== "fix-pr") fail(where, "applies only to fix-pr assignments");
  if (text(value.runId, `${where}.runId`) !== context.runId) {
    fail(`${where}.runId`, "does not match the run");
  }
  text(value.coordinatorSessionId, `${where}.coordinatorSessionId`);
  positiveInt(value.coordinatorGeneration, `${where}.coordinatorGeneration`);
  if (
    text(value.assignment, `${where}.assignment`).toLowerCase() !==
      context.assignmentKey.toLowerCase()
  ) {
    fail(`${where}.assignment`, "does not match the assignment");
  }
  if (text(value.handoffId, `${where}.handoffId`) !== context.handoffId) {
    fail(`${where}.handoffId`, "does not match the handoff");
  }
  if (oneOf(value.workerTool, TOOLS, `${where}.workerTool`) !== context.worker.tool) {
    fail(`${where}.workerTool`, "does not match the worker tool");
  }
  if (text(value.workerModel, `${where}.workerModel`) !== context.worker.model) {
    fail(`${where}.workerModel`, "does not match the worker model");
  }
  const workerSession = text(value.workerSession, `${where}.workerSession`);
  if (!workerSession.trim()) fail(`${where}.workerSession`, "must not be blank");
  if (context.worker.sessionRef && workerSession !== context.worker.sessionRef) {
    fail(`${where}.workerSession`, "does not match the recorded worker session");
  }
  if (context.startedSession && workerSession !== context.startedSession) {
    fail(`${where}.workerSession`, "does not match the started worker session");
  }
  text(value.workerAuthor, `${where}.workerAuthor`);
  const repo = text(value.repository, `${where}.repository`);
  if (
    !REPOSITORY_RE.test(repo) ||
    repo.split("/").some((part) => part === "." || part === "..") ||
    repo.toLowerCase() !== context.repository.toLowerCase()
  ) {
    fail(`${where}.repository`, "does not match the assignment repository");
  }
  const number = positiveInt(value.number, `${where}.number`);
  if (context.pullRequestNumber !== undefined && number !== context.pullRequestNumber) {
    fail(`${where}.number`, "does not match the pull request");
  }
  const branch = text(value.branch, `${where}.branch`);
  if (branch === "dev" || branch === "main" || /^[+-]/.test(branch)) {
    fail(`${where}.branch`, "must name a non-protected branch");
  }
  const checkoutBranch = text(value.checkoutBranch, `${where}.checkoutBranch`);
  if (checkoutBranch !== branch && checkoutBranch !== `fix-pr/${number}`) {
    fail(`${where}.checkoutBranch`, "must match the pull request branch");
  }
  const baseBranch = text(value.baseBranch, `${where}.baseBranch`);
  if (/^[+-]/.test(baseBranch)) fail(`${where}.baseBranch`, "must be a valid branch");
  for (const field of ["head", "reportedBase", "baseTip", "localHead"] as const) {
    if (!/^[0-9a-f]{40}$/i.test(text(value[field], `${where}.${field}`))) {
      fail(`${where}.${field}`, "must be a commit SHA");
    }
  }
  if (!text(value.worktree, `${where}.worktree`).startsWith("/")) {
    fail(`${where}.worktree`, "must be absolute");
  }
  const verifiedAt = text(value.verifiedAt, `${where}.verifiedAt`);
  if (!Number.isFinite(Date.parse(verifiedAt))) {
    fail(`${where}.verifiedAt`, "must be a valid timestamp");
  }
  if (context.prAction) {
    if (value.head !== context.prAction.head) {
      fail(`${where}.head`, "does not match prAction.head");
    }
    if (value.baseBranch !== context.prAction.baseBranch) {
      fail(`${where}.baseBranch`, "does not match prAction.baseBranch");
    }
    if (value.baseTip !== context.prAction.baseTip) {
      fail(`${where}.baseTip`, "does not match prAction.baseTip");
    }
  }
}

function checkHandoff(
  value: Obj,
  where: string,
  context?: {
    runId: string;
    assignmentKey: string;
    repository: string;
    skill: WorkerSkill;
    worker: WorkerRef;
    pullRequestNumber?: number;
    prAction?: Obj;
  },
): void {
  const handoffId = text(value.id, `${where}.id`);
  text(value.intendedAt, `${where}.intendedAt`);
  if (value.coordinatorGeneration !== undefined) {
    positiveInt(value.coordinatorGeneration, `${where}.coordinatorGeneration`);
  }
  if (value.terminalOrigin !== undefined) {
    checkTerminalOrigin(value.terminalOrigin, `${where}.terminalOrigin`);
  }
  if (value.allowanceReservation !== undefined) {
    checkAllowanceReservation(value.allowanceReservation, `${where}.allowanceReservation`);
  }
  if (value.agyPrRoute !== undefined) {
    const route = value.agyPrRoute;
    if (
      !isObj(route) || !context?.prAction || context.worker.tool !== "agy" ||
      !["pr-review", "fix-pr"].includes(context.skill) ||
      typeof route.challengeDigest !== "string" || !/^[a-f0-9]{64}$/.test(route.challengeDigest)
    ) {
      fail(`${where}.agyPrRoute`, "invalid Antigravity PR launch binding");
    }
    positiveInt(route.pid, `${where}.agyPrRoute.pid`);
    positiveInt(route.parent, `${where}.agyPrRoute.parent`);
  }
  let startedSession: string | undefined;
  if (value.started !== undefined) {
    if (!isObj(value.started)) fail(`${where}.started`, "must be an object");
    startedSession = text(value.started.sessionRef, `${where}.started.sessionRef`);
    optionalSessionRef(value.started.sessionRef, `${where}.started.sessionRef`);
    text(value.started.reportedModel, `${where}.started.reportedModel`);
    if (value.started.worktree !== undefined) {
      if (!text(value.started.worktree, `${where}.started.worktree`).startsWith("/")) {
        fail(`${where}.started.worktree`, "must be absolute");
      }
    }
  }
  optionalText(value.launchId, `${where}.launchId`);
  optionalText(value.verifiedTurn, `${where}.verifiedTurn`);
  optionalText(value.allowanceClaim, `${where}.allowanceClaim`);
  optionalText(value.launchRetiredAt, `${where}.launchRetiredAt`);
  if (value.cliLaunch !== undefined) {
    if (
      !isObj(value.cliLaunch) ||
      (context && !["codex", "agy"].includes(context.worker.tool)) ||
      !/^[0-9a-f]{64}$/.test(
        text(value.cliLaunch.promptDigest, `${where}.cliLaunch.promptDigest`),
      ) ||
      !text(value.cliLaunch.cwd, `${where}.cliLaunch.cwd`).startsWith("/")
    ) fail(`${where}.cliLaunch`, "must be a CLI worker's instruction digest and absolute folder");
  }
  if (value.launchRefusal !== undefined) {
    if (!isObj(value.launchRefusal)) fail(`${where}.launchRefusal`, "must be an object");
    const stamp = text(value.launchRefusal.recordedAt, `${where}.launchRefusal.recordedAt`);
    if (!Number.isFinite(Date.parse(stamp))) {
      fail(`${where}.launchRefusal.recordedAt`, "must be a valid timestamp");
    }
    const tool = oneOf(value.launchRefusal.tool, TOOLS, `${where}.launchRefusal.tool`);
    if (context && tool !== context.worker.tool) {
      fail(`${where}.launchRefusal.tool`, "must match the assigned worker tool");
    }
    if (text(value.launchRefusal.reason, `${where}.launchRefusal.reason`).trim().length === 0) {
      fail(`${where}.launchRefusal.reason`, "must not be blank");
    }
    positiveInt(
      value.launchRefusal.coordinatorGeneration,
      `${where}.launchRefusal.coordinatorGeneration`,
    );
    if (value.started !== undefined) {
      fail(`${where}.launchRefusal`, "cannot coexist with a started worker");
    }
  }
  if (value.verifiedTarget !== undefined) {
    if (!context) fail(`${where}.verifiedTarget`, "missing assignment context");
    checkVerifiedRepairTarget(value.verifiedTarget, `${where}.verifiedTarget`, {
      ...context,
      handoffId,
      startedSession,
    });
  }
  if (value.previousVerifiedTargets !== undefined) {
    if (
      !context || !Array.isArray(value.previousVerifiedTargets) ||
      value.previousVerifiedTargets.length > 100
    ) {
      fail(`${where}.previousVerifiedTargets`, "invalid target history");
    }
    for (const target of value.previousVerifiedTargets) {
      if (!isObj(target) || !context.prAction) {
        fail(`${where}.previousVerifiedTargets`, "invalid target history");
      }
      checkVerifiedRepairTarget(target, `${where}.previousVerifiedTargets`, {
        ...context,
        prAction: { ...context.prAction, baseTip: target.baseTip },
        handoffId,
        startedSession,
      });
    }
  }
  if (
    value.previousReportedBases !== undefined &&
    (!Array.isArray(value.previousReportedBases) || value.previousReportedBases.length > 100 ||
      value.previousReportedBases.some((base: unknown) =>
        typeof base !== "string" || !/^[0-9a-f]{40}$/i.test(base)
      ))
  ) {
    fail(`${where}.previousReportedBases`, "invalid reported base history");
  }
  if (value.outcome === undefined) return;
  if (!isObj(value.outcome)) fail(`${where}.outcome`, "must be an object");
  const status = oneOf(value.outcome.status, OUTCOMES, `${where}.outcome.status`);
  text(value.outcome.recordedAt, `${where}.outcome.recordedAt`);
  text(value.outcome.reason, `${where}.outcome.reason`);
  optionalSessionRef(value.outcome.sessionRef, `${where}.outcome.sessionRef`);
  if (
    value.launchRefusal !== undefined &&
    (value.outcome.sessionRef !== undefined || status === "dispatched" ||
      status === "identity-mismatch")
  ) {
    fail(`${where}.launchRefusal`, "cannot coexist with observed worker execution");
  }
  optionalText(value.outcome.reportedModel, `${where}.outcome.reportedModel`);
  optionalText(value.outcome.observedEffort, `${where}.outcome.observedEffort`);
  optionalText(value.outcome.observedPermissionMode, `${where}.outcome.observedPermissionMode`);
  if (value.outcome.observedUltracode !== undefined) {
    oneOf(
      value.outcome.observedUltracode,
      ["on", "off", "unknown"],
      `${where}.outcome.observedUltracode`,
    );
  }
  if (value.outcome.turnStatus !== undefined) {
    oneOf(
      value.outcome.turnStatus,
      ["finished", "blocked", "failed"],
      `${where}.outcome.turnStatus`,
    );
  }
  if (value.outcome.exitCode !== undefined && !Number.isInteger(value.outcome.exitCode)) {
    fail(`${where}.outcome.exitCode`, "must be an integer");
  }
}

const RECOVERY_DECISIONS: readonly ContinuationRecoveryKind[] = [
  "refused-before-delivery",
  "message-arrived-finished",
  "message-arrived-active",
  "message-arrived-incomplete",
  "indeterminate",
];
const RECOVERY_EVIDENCE_SOURCES: readonly ContinuationEvidenceSource[] = [
  "launcher-receipt",
  "transcript",
  "trusted-launch-trace",
  "insufficient",
];

function checkContinuation(
  continuation: unknown,
  where: string,
  context: { skill: WorkerSkill; worker: WorkerRef },
): void {
  if (!isObj(continuation)) fail(where, "must be an object");
  text(continuation.id, `${where}.id`);
  const w = continuation.withdrawal;
  if (w !== undefined) {
    if (
      !isObj(w) || context.skill !== "fix-pr" || context.worker.tool !== "codex" ||
      !isObj(continuation.native) || !continuation.native.noticeDigest ||
      continuation.native.read ||
      continuation.native.delivery || continuation.launch || continuation.external ||
      continuation.outcome ||
      ![w.attemptDigest, w.preparationDigest, w.workerDigest, w.updatesDigest].every((v) =>
        typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
      ) ||
      ![w.mergedHead, w.mergeCommit, w.tip].every((v) =>
        typeof v === "string" && /^[a-f0-9]{40}$/.test(v)
      )
    ) fail(where, "invalid notice withdrawal");
    positiveInt(w.generation, where);
    text(w.preparationRef, where);
    text(w.recordedAt, where);
  }
  text(continuation.intendedAt, `${where}.intendedAt`);
  optionalText(continuation.predecessorId, `${where}.predecessorId`);
  optionalText(continuation.allowanceClaim, `${where}.allowanceClaim`);
  if (continuation.heldReservation !== undefined) {
    checkAllowanceReservation(continuation.heldReservation, `${where}.heldReservation`);
  }
  if (continuation.coordinatorGeneration !== undefined) {
    positiveInt(continuation.coordinatorGeneration, `${where}.coordinatorGeneration`);
  }
  if (continuation.terminalOrigin !== undefined) {
    checkTerminalOrigin(continuation.terminalOrigin, `${where}.terminalOrigin`);
  }
  if (continuation.allowanceReservation !== undefined) {
    checkAllowanceReservation(continuation.allowanceReservation, `${where}.allowanceReservation`);
  }
  oneOf(continuation.priorTurnStatus, ["finished", "blocked"], `${where}.priorTurnStatus`);
  if (
    typeof continuation.priorPrompted !== "boolean" ||
    typeof continuation.askObstacle !== "boolean" ||
    (continuation.priorObservableChange !== undefined &&
      typeof continuation.priorObservableChange !== "boolean")
  ) {
    fail(where, "invalid prior progress evidence");
  }
  if (continuation.native !== undefined) {
    if (!isObj(continuation.native)) fail(`${where}.native`, "must be an object");
    const native = continuation.native;
    const allowedNativeKeys = new Set([
      "path",
      "coordinatorSessionId",
      "sessionId",
      "priorTurnId",
      "worktreeDigest",
      "promptDigest",
      "noticeDigest",
      "repairRefsDigest",
      "read",
      "delivery",
    ]);
    if (Object.keys(native).some((key) => !allowedNativeKeys.has(key))) {
      fail(`${where}.native`, "unexpected native field");
    }
    for (
      const field of [
        "path",
        "coordinatorSessionId",
        "sessionId",
        "priorTurnId",
        "worktreeDigest",
        "promptDigest",
      ]
    ) text(native[field], `${where}.native.${field}`);
    if (
      typeof native.path !== "string" || !/^\/root\/director_[a-f0-9]{32}$/.test(native.path) ||
      typeof native.worktreeDigest !== "string" || !/^[a-f0-9]{64}$/.test(native.worktreeDigest) ||
      typeof native.promptDigest !== "string" || !/^[a-f0-9]{64}$/.test(native.promptDigest) ||
      (native.noticeDigest !== undefined &&
        (typeof native.noticeDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(native.noticeDigest) ||
          native.noticeDigest === native.promptDigest)) ||
      (native.repairRefsDigest !== undefined &&
        (typeof native.repairRefsDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(native.repairRefsDigest)))
    ) {
      fail(`${where}.native`, "invalid native evidence");
    }
    if (native.read !== undefined) {
      if (!isObj(native.read)) fail(`${where}.native.read`, "must be an object");
      const read = native.read;
      const allowedReadKeys = new Set([
        "turnId",
        "recordedAt",
        "preparationRef",
        "preparationDigest",
        "followupCallId",
        "followupMessageDigest",
        "promptDigest",
        "noticeDigest",
        "worktreeDigest",
        "repairRefsDigest",
      ]);
      if (Object.keys(read).some((key) => !allowedReadKeys.has(key))) {
        fail(`${where}.native.read`, "unexpected native read field");
      }
      for (
        const key of [
          "turnId",
          "recordedAt",
          "preparationRef",
          "preparationDigest",
          "followupCallId",
          "followupMessageDigest",
          "promptDigest",
          "worktreeDigest",
        ]
      ) text(read[key], `${where}.native.read.${key}`);
      if (
        read.turnId === native.priorTurnId ||
        typeof read.preparationRef !== "string" || read.preparationRef.length > 128 ||
        /\s/.test(read.preparationRef) ||
        typeof read.followupCallId !== "string" || read.followupCallId.length > 128 ||
        /\s/.test(read.followupCallId) ||
        typeof read.preparationDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(read.preparationDigest) ||
        typeof read.followupMessageDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(read.followupMessageDigest) ||
        read.followupMessageDigest === native.promptDigest ||
        read.promptDigest !== native.promptDigest ||
        read.worktreeDigest !== native.worktreeDigest ||
        read.noticeDigest !== native.noticeDigest ||
        read.repairRefsDigest !== native.repairRefsDigest
      ) {
        fail(`${where}.native.read`, "invalid native read evidence");
      }
    }
    if (native.delivery !== undefined) {
      const delivery = native.delivery;
      if (
        !isObj(delivery) ||
        Object.keys(delivery).some((name) =>
          !["turnId", "resultRef", "resultDigest", "observedGeneration"].includes(name)
        ) ||
        !isObj(continuation.outcome) || continuation.outcome.status !== "observed" ||
        typeof delivery.turnId !== "string" || !delivery.turnId ||
        delivery.turnId === native.priorTurnId ||
        (native.noticeDigest !== undefined &&
          (!isObj(native.read) || native.read.turnId !== delivery.turnId)) ||
        typeof delivery.resultRef !== "string" || !/^\S{1,128}$/.test(delivery.resultRef) ||
        typeof delivery.resultDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(delivery.resultDigest) ||
        !Number.isSafeInteger(delivery.observedGeneration) ||
        typeof continuation.coordinatorGeneration !== "number" ||
        (delivery.observedGeneration as number) < continuation.coordinatorGeneration
      ) fail(`${where}.native.delivery`, "invalid delivery evidence");
    }
  }
  if (continuation.external !== undefined) {
    const external = continuation.external;
    if (
      !isObj(external) || typeof external.sessionId !== "string" || !external.sessionId ||
      typeof external.transcriptPath !== "string" || !external.transcriptPath.startsWith("/") ||
      !Number.isSafeInteger(external.prefixLength) || (external.prefixLength as number) < 1 ||
      typeof external.priorTurn !== "string" || !external.priorTurn ||
      typeof external.coordinatorSessionId !== "string" || !external.coordinatorSessionId ||
      typeof external.prefixDigest !== "string" || !/^[a-f0-9]{64}$/.test(external.prefixDigest) ||
      typeof external.promptDigest !== "string" || !/^[a-f0-9]{64}$/.test(external.promptDigest) ||
      (external.checkoutIdentityDigest !== undefined &&
        (typeof external.checkoutIdentityDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(external.checkoutIdentityDigest))) ||
      (context.skill === "fix-pr"
        ? typeof external.repairRefsDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(external.repairRefsDigest)
        : external.repairRefsDigest !== undefined) ||
      (external.worktreeDigest !== undefined &&
        (typeof external.worktreeDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(external.worktreeDigest)))
    ) {
      fail(`${where}.external`, "invalid transcript evidence");
    }
  }
  if (continuation.launch !== undefined) {
    const launch = continuation.launch;
    if (!isObj(launch)) fail(`${where}.launch`, "must be an object");
    const tool = oneOf(launch.tool, ["agy", "claude-code"], `${where}.launch.tool`);
    if (tool !== context.worker.tool) {
      fail(`${where}.launch.tool`, "must match assigned worker tool");
    }
    const state = oneOf(
      launch.state,
      ["reserved", "refused", "delivering"],
      `${where}.launch.state`,
    );
    if (
      typeof launch.promptDigest !== "string" || !/^[a-f0-9]{64}$/.test(launch.promptDigest) ||
      typeof launch.worktree !== "string" || !launch.worktree.startsWith("/") ||
      typeof launch.worktreeDigest !== "string" || !/^[a-f0-9]{64}$/.test(launch.worktreeDigest)
    ) {
      fail(`${where}.launch`, "invalid continuation launch evidence");
    }
    const updatedAt = text(launch.updatedAt, `${where}.launch.updatedAt`);
    if (!Number.isFinite(Date.parse(updatedAt))) {
      fail(`${where}.launch.updatedAt`, "must be a valid timestamp");
    }
    if (launch.launcherPid !== undefined) {
      positiveInt(launch.launcherPid, `${where}.launch.launcherPid`);
    }
    if (
      launch.launcherStartTime !== undefined &&
      (typeof launch.launcherStartTime !== "string" || !/^[0-9]+$/.test(launch.launcherStartTime))
    ) {
      fail(`${where}.launch.launcherStartTime`, "must be numeric");
    }
    if (
      launch.tokenDigest !== undefined &&
      (typeof launch.tokenDigest !== "string" || !/^[a-f0-9]{64}$/.test(launch.tokenDigest))
    ) {
      fail(`${where}.launch.tokenDigest`, "must be a SHA-256 digest");
    }
    if (state === "refused") {
      const code = text(launch.refusalCode, `${where}.launch.refusalCode`);
      if (!/^[a-z0-9-]+$/.test(code)) fail(`${where}.launch.refusalCode`, "invalid reason code");
      optionalText(launch.refusalReason, `${where}.launch.refusalReason`);
    } else if (launch.refusalCode !== undefined || launch.refusalReason !== undefined) {
      fail(`${where}.launch`, "refusal details require refused state");
    }
  }
  if (continuation.recovery !== undefined) {
    const rec = continuation.recovery;
    if (!isObj(rec)) fail(`${where}.recovery`, "must be an object");
    oneOf(rec.decision, RECOVERY_DECISIONS, `${where}.recovery.decision`);
    oneOf(rec.evidenceSource, RECOVERY_EVIDENCE_SOURCES, `${where}.recovery.evidenceSource`);
    if (text(rec.reason, `${where}.recovery.reason`).trim().length === 0) {
      fail(`${where}.recovery.reason`, "must not be blank");
    }
    const stamp = text(rec.recordedAt, `${where}.recovery.recordedAt`);
    if (!Number.isFinite(Date.parse(stamp))) {
      fail(`${where}.recovery.recordedAt`, "must be a valid timestamp");
    }
    text(rec.coordinatorSessionId, `${where}.recovery.coordinatorSessionId`);
    positiveInt(rec.coordinatorGeneration, `${where}.recovery.coordinatorGeneration`);
    optionalText(rec.successorContinuationId, `${where}.recovery.successorContinuationId`);
  }
  if (continuation.outcome !== undefined) {
    if (!isObj(continuation.outcome)) fail(`${where}.outcome`, "must be an object");
    optionalText(continuation.outcome.observedEffort, `${where}.outcome.observedEffort`);
    optionalText(
      continuation.outcome.observedPermissionMode,
      `${where}.outcome.observedPermissionMode`,
    );
    if (continuation.outcome.observedUltracode !== undefined) {
      oneOf(
        continuation.outcome.observedUltracode,
        ["on", "off", "unknown"],
        `${where}.outcome.observedUltracode`,
      );
    }
    oneOf(continuation.outcome.status, ["observed", "uncertain"], `${where}.outcome.status`);
    text(continuation.outcome.recordedAt, `${where}.outcome.recordedAt`);
    text(continuation.outcome.reason, `${where}.outcome.reason`);
    if (continuation.outcome.turnStatus !== undefined) {
      oneOf(
        continuation.outcome.turnStatus,
        ["finished", "blocked", "failed"],
        `${where}.outcome.turnStatus`,
      );
    }
    if (
      typeof continuation.outcome.attempted !== "boolean" ||
      (continuation.outcome.observableChange !== undefined &&
        typeof continuation.outcome.observableChange !== "boolean") ||
      (continuation.outcome.obstacleReviewed !== undefined &&
        typeof continuation.outcome.obstacleReviewed !== "boolean")
    ) {
      fail(`${where}.outcome`, "invalid progress evidence");
    }
  }
}

function checkAssignment(value: Obj, where: string, runId: string): void {
  const key = text(value.key, `${where}.key`);
  if (!KEY_RE.test(key)) fail(`${where}.key`, "must be Owner/Repo#number");
  const repository = text(value.repository, `${where}.repository`);
  const number = positiveInt(value.number, `${where}.number`);
  if (value.targetKind !== undefined) {
    oneOf(value.targetKind, ["issue", "pr"], `${where}.targetKind`);
  }
  if (
    key.toLowerCase() !==
      assignmentKey(repository, number, value.targetKind === "pr" ? "pr" : "issue").toLowerCase()
  ) {
    fail(`${where}.key`, "does not match repository#number");
  }
  const skill = oneOf(value.skill, SKILLS, `${where}.skill`);
  checkWorker(value.worker, `${where}.worker`);
  if (
    value.allowance !== undefined &&
    value.allowance !== allowanceForWorker(value.worker as WorkerRef)
  ) {
    fail(`${where}.allowance`, "does not match the worker tool and model");
  }
  oneOf(value.status, ASSIGNMENT_STATUSES, `${where}.status`);
  const handoffs = objects(value.handoffs, `${where}.handoffs`);
  if (handoffs.length === 0) fail(`${where}.handoffs`, "must hold the intended handoff");
  const pullRequestNumber = isObj(value.pullRequest) && typeof value.pullRequest.number === "number"
    ? value.pullRequest.number
    : undefined;
  const prAction = isObj(value.prAction) ? value.prAction : undefined;
  handoffs.forEach((handoff, index) =>
    checkHandoff(handoff, `${where}.handoffs[${index}]`, {
      runId,
      assignmentKey: key,
      repository,
      skill,
      worker: value.worker as WorkerRef,
      pullRequestNumber,
      prAction,
    })
  );
  for (const h of handoffs) {
    if (h.registeredPatches !== undefined) {
      const paths = h.registeredPatches;
      if (
        skill === "pr-review" || !Array.isArray(paths) || paths.length > 4096 ||
        new Set(paths).size !== paths.length || !paths.every((p) =>
          typeof p === "string" && validPendingPatchPathSyntax(p)
        )
      ) fail(where, "invalid handoff patch paths");
    }
    if (h.retiredPatches !== undefined) {
      const retired = h.retiredPatches;
      if (
        skill === "pr-review" || !Array.isArray(retired) || retired.length > 4096 ||
        !retired.every((item) =>
          isObj(item) && Object.keys(item).sort().join(" ") === "disposition path" &&
          typeof item.path === "string" && validPendingPatchPathSyntax(item.path) &&
          (item.disposition === "applied" || item.disposition === "discarded")
        ) ||
        new Set(retired.map((item) => (item as { path: string }).path)).size !== retired.length
      ) fail(where, "invalid retired patch records");
    }
  }
  if (value.settledContinuations !== undefined) {
    const ids = new Set<unknown>([(value.continuation as Obj | undefined)?.id]);
    objects(value.settledContinuations, `${where}.settledContinuations`).forEach((item, index) => {
      const at = `${where}.settledContinuations[${index}]`;
      if (ids.has(text(item.id, `${at}.id`))) fail(`${at}.id`, "must name one continuation once");
      ids.add(item.id);
      if (typeof item.attempted !== "boolean") fail(`${at}.attempted`, "must be true or false");
      checkAllowanceReservation(item.allowanceReservation, `${at}.allowanceReservation`);
    });
  }
  if (value.continuation !== undefined) {
    checkContinuation(value.continuation, `${where}.continuation`, {
      skill,
      worker: value.worker as WorkerRef,
    });
  }
  if (value.previousContinuations !== undefined) {
    const history = list(value.previousContinuations, `${where}.previousContinuations`);
    if (history.length > 100) fail(`${where}.previousContinuations`, "too many saved attempts");
    history.forEach((item, index) =>
      checkContinuation(item, `${where}.previousContinuations[${index}]`, {
        skill,
        worker: value.worker as WorkerRef,
      })
    );
  }
  const latest = handoffs[handoffs.length - 1];
  if (value.status === "intended" && latest.outcome !== undefined) {
    fail(where, "an intended handoff cannot already have an outcome");
  }
  if (value.status === "uncertain" || value.status === "identity-mismatch") {
    if (!isObj(latest.outcome) || latest.outcome.status !== value.status) {
      fail(where, "handoff outcome must match its active status");
    }
  }
  if (value.status === "dispatched" || value.status === "completed") {
    if (
      !isObj(latest.outcome) || latest.outcome.status !== "dispatched" ||
      !isObj(value.worker) || !value.worker.sessionRef ||
      latest.outcome.reportedModel !== value.worker.model ||
      latest.outcome.sessionRef !== value.worker.sessionRef
    ) {
      fail(where, "dispatched work requires verified handoff and session evidence");
    }
  }
  optionalText(value.worktree, `${where}.worktree`);
  if (value.inventory !== undefined && !validInventory(value as unknown as Assignment)) {
    fail(where, "invalid assignment work inventory");
  }
  if (
    value.worktreeDigest !== undefined &&
    (!value.worktree ||
      !/^[0-9a-f]{64}$/i.test(text(value.worktreeDigest, `${where}.worktreeDigest`)))
  ) {
    fail(where, "worktree digest requires a worktree and a valid fingerprint");
  }
  if (
    value.worktreeObservedTurn !== undefined &&
    (!value.worktreeDigest || !/^(?:handoff|continuation):[0-9a-f-]+$/i.test(
      text(value.worktreeObservedTurn, `${where}.worktreeObservedTurn`),
    ))
  ) {
    fail(where, "worktree turn requires a fingerprint and a valid turn identifier");
  }
  optionalText(value.selectionReason, `${where}.selectionReason`);
  optionalText(value.issueReviewer, `${where}.issueReviewer`);
  optionalText(value.endedReason, `${where}.endedReason`);
  if (value.pullRequest !== undefined) {
    if (!isObj(value.pullRequest)) fail(`${where}.pullRequest`, "must be an object");
    positiveInt(value.pullRequest.number, `${where}.pullRequest.number`);
    if (
      value.pullRequest.verifiedHead !== undefined &&
      !/^[0-9a-f]{40}$/i.test(
        text(value.pullRequest.verifiedHead, `${where}.pullRequest.verifiedHead`),
      )
    ) {
      fail(where, "verified PR head must be a commit SHA");
    }
    optionalText(value.pullRequest.baseBranch, `${where}.pullRequest.baseBranch`);
    if (value.pullRequest.readAt !== undefined || value.pullRequest.refreshedAt !== undefined) {
      validateReadInterval(value.pullRequest, `${where}.pullRequest`);
    }
    if (
      value.pullRequest.reportedBase !== undefined &&
      !/^[0-9a-f]{40}$/i.test(
        text(value.pullRequest.reportedBase, `${where}.pullRequest.reportedBase`),
      )
    ) {
      fail(where, "reported PR base must be a commit SHA");
    }
    if (
      value.pullRequest.baseTip !== undefined &&
      !/^[0-9a-f]{40}$/i.test(
        text(value.pullRequest.baseTip, `${where}.pullRequest.baseTip`),
      )
    ) {
      fail(where, "verified PR base tip must be a commit SHA");
    }
    optionalText(value.pullRequest.review, `${where}.pullRequest.review`);
    optionalText(value.pullRequest.merge, `${where}.pullRequest.merge`);
  }
  if (value.prAction !== undefined) {
    if (!isObj(value.prAction)) fail(`${where}.prAction`, "must be an object");
    optionalText(value.prAction.title, `${where}.prAction.title`);
    for (const field of ["head", "baseTip"] as const) {
      if (!/^[0-9a-f]{40}$/i.test(text(value.prAction[field], `${where}.prAction.${field}`))) {
        fail(`${where}.prAction.${field}`, "must be a commit SHA");
      }
    }
    if (
      !/^[0-9a-f]{64}$/i.test(text(value.prAction.promptDigest, `${where}.prAction.promptDigest`))
    ) {
      fail(`${where}.prAction.promptDigest`, "must be a SHA-256 digest");
    }
    if (
      !/^[0-9a-f]{64}$/i.test(
        text(value.prAction.worktreeDigest, `${where}.prAction.worktreeDigest`),
      )
    ) {
      fail(`${where}.prAction.worktreeDigest`, "must be a SHA-256 digest");
    }
    const linked = value.prAction.linkedIssues;
    if (
      value.prAction.inspectionDigest !== undefined &&
      !/^[0-9a-f]{64}$/.test(text(value.prAction.inspectionDigest, "inspectionDigest"))
    ) fail(`${where}.prAction.inspectionDigest`, "must be a SHA-256 digest");
    if (
      linked !== undefined && (!Array.isArray(linked) || !linked.length ||
        new Set(linked).size !== linked.length ||
        linked.some((key) =>
          typeof key !== "string" || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+#[1-9]\d*$/.test(key)
        ))
    ) fail(`${where}.prAction.linkedIssues`, "requires distinct issue references");
    text(value.prAction.baseBranch, `${where}.prAction.baseBranch`);
    if (value.prAction.headBranch !== undefined && !isBranchName(value.prAction.headBranch)) {
      fail(`${where}.prAction.headBranch`, "must be a branch name");
    }
    checkSourceUnknown(value.prAction, `${where}.prAction`);
    const action = oneOf(value.prAction.action, [
      "review",
      "fix-small",
      "fix-implementer",
      "repair-base",
    ], `${where}.prAction.action`);
    text(value.prAction.reviewer, `${where}.prAction.reviewer`);
    if (value.prAction.reviewerTool !== undefined) {
      oneOf(value.prAction.reviewerTool, TOOLS, `${where}.prAction.reviewerTool`);
    }
    if ((value.skill === "pr-review") !== (action === "review")) {
      fail(`${where}.prAction.action`, "does not match the skill");
    }
    if (!text(value.prAction.worktree, `${where}.prAction.worktree`).startsWith("/")) {
      fail(`${where}.prAction.worktree`, "must be absolute");
    }
    if (!value.pullRequest || !["fix-pr", "pr-review"].includes(String(value.skill))) {
      fail(`${where}.prAction`, "requires a PR review or repair target");
    }
    if (value.prAction.launchConsumed !== undefined && value.prAction.launchConsumed !== true) {
      fail(`${where}.prAction.launchConsumed`, "must be true when present");
    }
    if (value.prAction.directReview !== undefined && value.prAction.directReview !== true) {
      fail(`${where}.prAction.directReview`, "must be true when present");
    }
  }
  if (
    value.targetKind === "pr" &&
    (!isObj(value.pullRequest) || value.pullRequest.number !== number ||
      value.prAction === undefined)
  ) {
    fail(where, "a PR assignment requires its exact action and target");
  }
  if (
    latest.launchRefusal !== undefined &&
    ((isObj(value.worker) && value.worker.sessionRef !== undefined) ||
      (isObj(value.prAction) && value.prAction.launchConsumed === true) ||
      value.status === "dispatched" || value.status === "completed" ||
      value.status === "identity-mismatch")
  ) {
    fail(where, "a launch refusal cannot coexist with a consumed or dispatched attempt");
  }
}

/** A read has a beginning and an end. */
function validateReadInterval(
  { readAt, refreshedAt }: Record<string, unknown>,
  where: string,
): void {
  const [began, ended] = [readAt, refreshedAt].map((time) =>
    typeof time === "string" ? Date.parse(time) : NaN
  );
  if (!(began <= ended)) fail(where, "must have a valid read interval");
}

/** The queue's readings can release a reviewer's allowance, so they are never partly trusted. */
function validateReadings(value: unknown): void {
  const where = "reviewQueue.readings", seen = new Set<string>();
  for (const reading of objects(value, where)) {
    const repository = text(reading.repository, `${where}.repository`);
    const key = `${repository.toLowerCase()}#${positiveInt(reading.number, `${where}.number`)}`;
    if (!KEY_RE.test(key) || seen.has(key)) fail(where, "invalid or duplicate pull request");
    seen.add(key);
    oneOf(reading.state, ["open", "closed", "merged"], `${where}.state`);
    optionalText(reading.baseBranch, `${where}.baseBranch`);
    for (const ref of ["head", "baseTip"]) {
      if (reading[ref] !== undefined && !/^[0-9a-f]{40}$/i.test(text(reading[ref], where))) {
        fail(`${where}.${ref}`, "must be a commit");
      }
    }
    for (const time of ["readAt", "refreshedAt"]) optionalText(reading[time], `${where}.${time}`);
    // A closed answer and one with refs can replace other reads, which takes both times. A bare
    // open one without them may still be true.
    if (
      reading.state === "closed" ||
      ["head", "baseBranch", "baseTip"].some((ref) => reading[ref] !== undefined) ||
      (reading.readAt !== undefined && reading.refreshedAt !== undefined)
    ) validateReadInterval(reading, where);
  }
}

/**
 * No read can end after its run was saved. The real time of one that says so is unknown, so it may have
 * been made at any moment before that save. A later save would make its own times look possible.
 */
function boundReads(record: RunRecord): void {
  const refreshedAt = record.updatedAt, readAt = new Date(0).toISOString();
  const possible = (read: Pick<PullRequestReading, "readAt" | "refreshedAt"> | null | undefined) =>
    ![read?.readAt, read?.refreshedAt].some((time) =>
      Date.parse(time ?? "") > Date.parse(refreshedAt)
    );
  const queue = record.reviewQueue as SavedQueue | null | undefined;
  const reads = [
    queue,
    ...queue?.readings ?? [],
    ...record.assignments.map((item) => item.pullRequest),
  ];
  for (const read of reads) {
    if (read && !possible(read)) Object.assign(read, { readAt, refreshedAt });
  }
  const tracked = {
    readAt: record.pullRequestsReadAt,
    refreshedAt: record.pullRequestsRefreshedAt,
  };
  if (!possible(tracked)) {
    Object.assign(record, { pullRequestsReadAt: readAt, pullRequestsRefreshedAt: refreshedAt });
  }
}

/** Validate a parsed record for `runId`, or throw naming the first field that is wrong. */
export function parseRunRecord(value: unknown, runId: string): RunRecord {
  if (!isObj(value)) fail("record", "must be an object");
  if (value.schema !== RECORD_SCHEMA && value.schema !== NOTICE_SCHEMA) {
    fail("schema", "unknown version");
  }
  if (value.runId !== runId) fail("runId", `must be ${runId}`);
  text(value.createdAt, "createdAt");
  text(value.updatedAt, "updatedAt");
  oneOf(value.status, ["active", "paused", "complete"], "status");
  if (
    value.recoveryPending !== undefined &&
    (typeof value.recoveryPending !== "string" || !/^[0-9a-f-]{36}$/i.test(value.recoveryPending))
  ) {
    fail("recoveryPending", "must identify a recovery");
  }
  if (
    value.recoveryHolds !== undefined &&
    (!Array.isArray(value.recoveryHolds) ||
      value.recoveryHolds.some((key: unknown) => typeof key !== "string" || !KEY_RE.test(key)) ||
      new Set(value.recoveryHolds.map((key: string) => key.toLowerCase())).size !==
        value.recoveryHolds.length)
  ) {
    fail("recoveryHolds", "must contain unique assignment keys");
  }
  if (value.recoveryReceiptHolds !== undefined) {
    if (!Array.isArray(value.recoveryReceiptHolds)) {
      fail("recoveryReceiptHolds", "must be an array");
    }
    const seen = new Set<string>();
    for (const item of value.recoveryReceiptHolds) {
      if (
        !isObj(item) || typeof item.key !== "string" || !KEY_RE.test(item.key) ||
        seen.has(item.key.toLowerCase()) || typeof item.continuationId !== "string" ||
        !item.continuationId ||
        typeof item.coordinatorSessionId !== "string" || !item.coordinatorSessionId ||
        !Number.isSafeInteger(item.coordinatorGeneration) ||
        (item.coordinatorGeneration as number) < 1 ||
        !Array.isArray(value.recoveryHolds) || !value.recoveryHolds.some((key: string) =>
          key.toLowerCase() === (item.key as string).toLowerCase()
        )
      ) {
        fail("recoveryReceiptHolds", "invalid continuation hold evidence");
      }
      seen.add(item.key.toLowerCase());
    }
  }
  if (value.prRecoveryDecisions !== undefined) {
    const ids = new Set<string>(), handoffs = new Set<string>();
    for (const item of objects(value.prRecoveryDecisions, "prRecoveryDecisions")) {
      const id = text(item.id, "prRecoveryDecisions.id");
      const key = text(item.key, "prRecoveryDecisions.key");
      const repository = text(item.repository, "prRecoveryDecisions.repository");
      const number = positiveInt(item.number, "prRecoveryDecisions.number");
      const handoffId = text(item.handoffId, "prRecoveryDecisions.handoffId");
      text(item.coordinatorSessionId, "prRecoveryDecisions.coordinatorSessionId");
      positiveInt(item.coordinatorGeneration, "prRecoveryDecisions.coordinatorGeneration");
      const decision = oneOf(
        item.decision,
        ["failed-launch-cleared", "unused-repair-released"],
        "prRecoveryDecisions.decision",
      );
      if (text(item.reason, "prRecoveryDecisions.reason").trim().length === 0) {
        fail("prRecoveryDecisions.reason", "must not be blank");
      }
      const headSha = text(item.head, "prRecoveryDecisions.head");
      const baseTipSha = text(item.baseTip, "prRecoveryDecisions.baseTip");
      if (
        !/^[0-9a-f]{40}$/i.test(headSha) ||
        !/^[0-9a-f]{40}$/i.test(baseTipSha)
      ) {
        fail("prRecoveryDecisions", "must carry valid commit SHAs");
      }
      if (decision === "unused-repair-released") {
        const observedHead = text(item.observedHead, "prRecoveryDecisions.observedHead");
        const observedBaseTip = text(item.observedBaseTip, "prRecoveryDecisions.observedBaseTip");
        if (
          !/^[0-9a-f]{40}$/i.test(observedHead) || observedHead === headSha ||
          !/^[0-9a-f]{40}$/i.test(observedBaseTip)
        ) {
          fail("prRecoveryDecisions", "unused-repair-released requires distinct observed commits");
        }
      } else {
        if (item.observedHead !== undefined || item.observedBaseTip !== undefined) {
          fail("prRecoveryDecisions", "observed commits apply only to unused-repair-released");
        }
      }
      text(item.baseBranch, "prRecoveryDecisions.baseBranch");
      const stamp = text(item.recordedAt, "prRecoveryDecisions.recordedAt");
      if (!Number.isFinite(Date.parse(stamp))) {
        fail("prRecoveryDecisions.recordedAt", "must be a valid timestamp");
      }
      if (
        ids.has(id) || handoffs.has(handoffId) ||
        key.toLowerCase() !== assignmentKey(repository, number, "pr").toLowerCase()
      ) {
        fail("prRecoveryDecisions", "invalid or duplicate PR recovery decision");
      }
      ids.add(id);
      handoffs.add(handoffId);
    }
  }
  if (value.draftHandovers !== undefined) {
    const drafts = new Set<string>();
    for (const item of objects(value.draftHandovers, "draftHandovers")) {
      drafts.add(checkHandover(item, "draftHandovers"));
    }
    if (drafts.size !== (value.draftHandovers as unknown[]).length) {
      fail("draftHandovers", "repeats a draft");
    }
  }
  if (value.draftNotices !== undefined) {
    for (const item of list(value.draftNotices, "draftNotices")) text(item, "draftNotices");
  }
  if (value.continuationRecoveryDecisions !== undefined) {
    const ids = new Set<string>();
    const finalized = new Set<string>();
    for (
      const item of objects(
        value.continuationRecoveryDecisions,
        "continuationRecoveryDecisions",
      )
    ) {
      const id = text(item.id, "continuationRecoveryDecisions.id");
      const key = text(item.key, "continuationRecoveryDecisions.key");
      const continuationId = text(
        item.continuationId,
        "continuationRecoveryDecisions.continuationId",
      );
      text(item.coordinatorSessionId, "continuationRecoveryDecisions.coordinatorSessionId");
      positiveInt(
        item.coordinatorGeneration,
        "continuationRecoveryDecisions.coordinatorGeneration",
      );
      if (item.originalCoordinatorGeneration !== undefined) {
        positiveInt(
          item.originalCoordinatorGeneration,
          "continuationRecoveryDecisions.originalCoordinatorGeneration",
        );
      }
      const decision = oneOf(
        item.decision,
        RECOVERY_DECISIONS,
        "continuationRecoveryDecisions.decision",
      );
      oneOf(
        item.evidenceSource,
        RECOVERY_EVIDENCE_SOURCES,
        "continuationRecoveryDecisions.evidenceSource",
      );
      if (text(item.reason, "continuationRecoveryDecisions.reason").trim().length === 0) {
        fail("continuationRecoveryDecisions.reason", "must not be blank");
      }
      optionalText(
        item.successorContinuationId,
        "continuationRecoveryDecisions.successorContinuationId",
      );
      const stamp = text(item.recordedAt, "continuationRecoveryDecisions.recordedAt");
      if (!Number.isFinite(Date.parse(stamp))) {
        fail("continuationRecoveryDecisions.recordedAt", "must be a valid timestamp");
      }
      if (!KEY_RE.test(key) || ids.has(id)) {
        fail("continuationRecoveryDecisions", "invalid or duplicate recovery decision");
      }
      if (decision === "refused-before-delivery" || decision === "message-arrived-finished") {
        if (finalized.has(continuationId)) {
          fail("continuationRecoveryDecisions", "duplicate final continuation recovery decision");
        }
        finalized.add(continuationId);
      }
      ids.add(id);
    }
  }
  if (value.coordinatorAlerts !== undefined) {
    objects(value.coordinatorAlerts, "coordinatorAlerts").forEach((item, index) => {
      text(item.id, `coordinatorAlerts[${index}].id`);
      text(item.sessionId, `coordinatorAlerts[${index}].sessionId`);
      text(item.observedAt, `coordinatorAlerts[${index}].observedAt`);
      optionalText(item.resetAt, `coordinatorAlerts[${index}].resetAt`);
      if (item.phoneAttempts !== undefined && item.phoneAttempts !== 0) {
        positiveInt(item.phoneAttempts, `coordinatorAlerts[${index}].phoneAttempts`);
      }
      optionalText(item.phonedAt, `coordinatorAlerts[${index}].phonedAt`);
      optionalText(item.phoneFailedAt, `coordinatorAlerts[${index}].phoneFailedAt`);
      optionalText(item.displayedAt, `coordinatorAlerts[${index}].displayedAt`);
    });
  }
  checkScope(value.scope);
  if (value.selectedIssueRefs !== undefined) {
    const seen = new Set<string>();
    for (const ref of objects(value.selectedIssueRefs, "selectedIssueRefs")) {
      const repo = text(ref.repo, "selectedIssueRefs.repo");
      const key = `${repo.toLowerCase()}#${positiveInt(ref.number, "selectedIssueRefs.number")}`;
      if (
        !/^[\w.-]+\/[\w.-]+$/.test(repo) || seen.has(key) ||
        !Array.isArray(value.issues) || !value.issues.some((issue) =>
          isObj(issue) &&
          typeof issue.key === "string" && issue.key.toLowerCase() === key
        )
      ) {
        fail("selectedIssueRefs", "requires distinct tracked issues");
      }
      seen.add(key);
    }
  }
  if (value.pullRequests !== undefined) {
    if (!isObj(value.scope) || value.scope.kind !== "prs") {
      fail("pullRequests", "requires PR scope");
    }
    validateTrackedPullRequests(
      value.pullRequests,
      text(value.scope.repository, "scope.repository"),
    );
  }
  if (value.repairCheckouts !== undefined) {
    const ids = new Set<string>(), active = new Set<string>();
    for (const claim of objects(value.repairCheckouts, "repairCheckouts")) {
      const id = text(claim.id, "repairCheckouts.id");
      const repository = text(claim.repository, "repairCheckouts.repository");
      const number = positiveInt(claim.number, "repairCheckouts.number");
      const key = assignmentKey(repository, number, "pr").toLowerCase();
      const status = oneOf(claim.status, [
        "reserved",
        "fetching",
        "creating",
        "created",
        "consumed",
        "cancelled",
      ], "repairCheckouts.status");
      const author = claim.draftAuthor;
      if (
        author !== undefined && (claim.draft !== true || !claim.headBranch ||
          !isObj(author) || !/^[0-9a-f]{40}$/.test(text(author.head, "draftAuthor.head")) ||
          !/^[0-9a-f]{64}$/.test(text(author.digest, "draftAuthor.digest")) ||
          (author.handover === undefined
            ? !/^(?:Codex|Claude Code) — /.test(text(author.author, "draftAuthor.author")) ||
              !text(author.checkout, "draftAuthor.checkout").startsWith("/")
            : author.checkout !== undefined))
      ) {
        fail("repairCheckouts", "invalid standalone author proof");
      }
      if (isObj(author) && author.handover !== undefined) {
        const { handover } = author, draft = checkHandover(handover, "draftAuthor.handover");
        if (
          !isObj(handover) || draft !== `${repository.toLowerCase()}#${number}` ||
          handover.head !== author.head || handover.author !== author.author
        ) fail("repairCheckouts", "the handover names another draft");
      }
      if (
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) || ids.has(id) ||
        !/^[0-9a-f]{40}$/i.test(text(claim.head, "repairCheckouts.head")) ||
        (claim.headBranch !== undefined && !text(claim.headBranch, "repairCheckouts.headBranch")) ||
        !/^[0-9a-f]{40}$/i.test(text(claim.baseTip, "repairCheckouts.baseTip")) ||
        !text(claim.baseBranch, "repairCheckouts.baseBranch") ||
        claim.path !== `/tmp/fix-pr-${number}` ||
        (claim.draft !== undefined && claim.draft !== true) ||
        (!["consumed", "cancelled"].includes(status) && active.has(key)) ||
        ((status === "created" || status === "consumed") &&
          (typeof claim.digest !== "string" || !/^[0-9a-f]{64}$/i.test(claim.digest))) ||
        (claim.digest !== undefined &&
          (typeof claim.digest !== "string" || !/^[0-9a-f]{64}$/i.test(claim.digest)))
      ) {
        fail("repairCheckouts", "invalid or duplicate claim");
      }
      checkSourceUnknown(claim, "repairCheckouts");
      if (
        claim.assignmentOnly !== undefined &&
        (claim.assignmentOnly !== true || claim.linkedIssues === undefined)
      ) {
        fail("repairCheckouts.assignmentOnly", "requires the original issue assignments");
      }
      if (claim.linkedIssues !== undefined) {
        const issues = claim.linkedIssues;
        if (
          !Array.isArray(issues) || !issues.length ||
          issues.some((issue) => typeof issue !== "string" || !issue) ||
          new Set(issues).size !== issues.length ||
          JSON.stringify(issues) !== JSON.stringify([...issues].sort())
        ) {
          fail("repairCheckouts.linkedIssues", "requires distinct sorted issue references");
        }
      }
      if (claim.release !== undefined) {
        if (status !== "cancelled" || !isObj(claim.release)) {
          fail("repairCheckouts.release", "applies only to a cancelled unused reservation");
        }
        oneOf(
          claim.release.reason,
          ["source-head-changed", "repair-obsolete"],
          "repairCheckouts.release.reason",
        );
        const observedHead = text(
          claim.release.observedHead,
          "repairCheckouts.release.observedHead",
        );
        const observedBaseTip = text(
          claim.release.observedBaseTip,
          "repairCheckouts.release.observedBaseTip",
        );
        if (
          !/^[0-9a-f]{40}$/i.test(observedHead) ||
          (claim.release.reason === "source-head-changed" && observedHead === claim.head) ||
          (claim.release.reason === "repair-obsolete" && observedHead !== claim.head) ||
          !/^[0-9a-f]{40}$/i.test(observedBaseTip)
        ) {
          fail("repairCheckouts.release", "must carry a changed observed head and valid base tip");
        }
        text(
          claim.release.coordinatorSessionId,
          "repairCheckouts.release.coordinatorSessionId",
        );
        positiveInt(
          claim.release.coordinatorGeneration,
          "repairCheckouts.release.coordinatorGeneration",
        );
        const releasedAt = text(claim.release.releasedAt, "repairCheckouts.release.releasedAt");
        if (!Number.isFinite(Date.parse(releasedAt))) {
          fail("repairCheckouts.release.releasedAt", "must be a valid timestamp");
        }
      }
      ids.add(id);
      if (!["consumed", "cancelled"].includes(status)) active.add(key);
    }
  }
  if (isObj(value.reviewQueue) && value.reviewQueue.readings !== undefined) {
    validateReadings(value.reviewQueue.readings);
  }
  optionalText(value.pullRequestsReadAt, "pullRequestsReadAt");
  optionalText(value.pullRequestsRefreshedAt, "pullRequestsRefreshedAt");
  if (value.reviewReceipts !== undefined) {
    const seen = new Set<string>();
    for (const receipt of objects(value.reviewReceipts, "reviewReceipts")) {
      const repository = text(receipt.repository, "reviewReceipts.repository");
      const number = positiveInt(receipt.number, "reviewReceipts.number");
      const key = `${repository.toLowerCase()}#${number}`;
      if (
        !Number.isSafeInteger(number) || !KEY_RE.test(key) || seen.has(key) ||
        !/^[0-9a-f]{40}$/i.test(text(receipt.head, "reviewReceipts.head")) ||
        !/^[0-9a-f]{40}$/i.test(text(receipt.baseTip, "reviewReceipts.baseTip"))
      ) {
        fail("reviewReceipts", "invalid or duplicate review receipt");
      }
      text(receipt.reviewer, "reviewReceipts.reviewer");
      optionalText(receipt.baseBranch, "reviewReceipts.baseBranch");
      if (receipt.approved !== undefined && typeof receipt.approved !== "boolean") {
        fail("reviewReceipts", "invalid approval state");
      }
      seen.add(key);
    }
  }
  if (value.reviewPosts !== undefined) {
    const seen = new Set<string>();
    for (const post of objects(value.reviewPosts, "reviewPosts")) {
      const handoff = text(post.handoffId, "reviewPosts.handoffId");
      if (
        seen.has(handoff) || !KEY_RE.test(text(post.key, "reviewPosts.key")) ||
        !/^[0-9a-f]{40}$/i.test(text(post.head, "reviewPosts.head")) ||
        !/^[0-9a-f]{40}$/i.test(text(post.baseTip, "reviewPosts.baseTip")) ||
        !/^[0-9a-f]{64}$/i.test(text(post.bodyDigest, "reviewPosts.bodyDigest"))
      ) fail("reviewPosts", "invalid or duplicate guarded post");
      text(post.sessionId, "reviewPosts.sessionId");
      text(post.reviewer, "reviewPosts.reviewer");
      optionalText(post.baseBranch, "reviewPosts.baseBranch");
      oneOf(post.status, ["posting", "posted"], "reviewPosts.status");
      seen.add(handoff);
    }
  }
  checkCoordinator(value.coordinator, "coordinator");
  objects(value.previousCoordinators, "previousCoordinators").forEach((item, index) =>
    checkCoordinator(item, `previousCoordinators[${index}]`)
  );
  objects(value.issues, "issues").forEach((item, index) => {
    text(item.key, `issues[${index}].key`);
    oneOf(item.status, ["outstanding", "completed"], `issues[${index}].status`);
  });
  objects(value.dependencies, "dependencies").forEach((item, index) => {
    text(item.issue, `dependencies[${index}].issue`);
    text(item.blockedBy, `dependencies[${index}].blockedBy`);
  });
  const assignments = objects(value.assignments, "assignments");
  const notices = new Set<string>();
  const active = new Set<string>();
  assignments.forEach((item, index) => {
    checkAssignment(item, `assignments[${index}]`, runId);
    for (const attempt of objects(item.handoffs, "handoffs")) {
      if (attempt.notices === undefined) continue;
      for (const notice of objects(attempt.notices, "notices")) {
        const id = text(notice.id, "notice.id");
        const turn = text(notice.turn, "notice.turn");
        checkWorker(notice.worker, "notice.worker");
        text(notice.recordedAt, "notice.recordedAt");
        oneOf(notice.reason, ["permission", "blocked"], "notice.reason");
        if (
          notices.has(id) || !isObj(notice.evidence) ||
          notice.evidence.turnStatus !== "blocked" ||
          (turn !== `handoff:${attempt.id}` && !/^continuation:.+/.test(turn))
        ) fail("notice", "invalid worker evidence");
        if (notice.original !== undefined) {
          const entry = notice.original;
          if (
            !isObj(entry) || entry.id !== id || entry.assignment !== item.key ||
            entry.answer !== undefined || entry.allowance !== undefined
          ) {
            fail("notice.original", "invalid prior entry");
          }
          for (const field of ["askedAt", "savedAt", "text", "from"]) text(entry[field], field);
          text(notice.transcriptTurn, "notice.transcriptTurn");
        }
        notices.add(id);
      }
    }
    if (!ACTIVE_STATUSES.includes(item.status as AssignmentStatus)) return;
    const canonicalKey = (item.key as string).toLowerCase();
    if (active.has(canonicalKey)) {
      fail(`assignments[${index}]`, `${item.key} has two active owners`);
    }
    active.add(canonicalKey);
  });
  if ((notices.size > 0) !== (value.schema === NOTICE_SCHEMA)) {
    fail("schema", "worker notices require the notice-aware reader");
  }
  if (value.status === "complete" && active.size > 0) {
    fail("status", "a complete run cannot own active assignments");
  }
  objects(value.pendingQuestions, "pendingQuestions").forEach((item, index) => {
    if (notices.has(String(item.id))) fail("pendingQuestions", "duplicate notice id");
    text(item.id, `pendingQuestions[${index}].id`);
    text(item.text, `pendingQuestions[${index}].text`);
    text(item.from, `pendingQuestions[${index}].from`);
    text(item.askedAt, `pendingQuestions[${index}].askedAt`);
    optionalText(item.savedAt, `pendingQuestions[${index}].savedAt`);
    optionalText(item.assignment, `pendingQuestions[${index}].assignment`);
    if (item.holds !== undefined) {
      const where = `pendingQuestions[${index}].holds`;
      oneOf(item.holds, ["pull-request", "run"], where);
      if (item.assignment !== undefined || item.allowance !== undefined) {
        fail(where, "cannot combine with an assignment or allowance");
      }
      if (
        item.pullRequest === undefined || (item.holds === "pull-request" && !item.pullRequest)
      ) fail(where, "must name the pull request it is about");
    }
    if (item.pullRequest !== undefined && item.pullRequest !== null) {
      const where = `pendingQuestions[${index}].pullRequest`;
      if (!isObj(item.pullRequest)) fail(where, "must be an object");
      if (!REPOSITORY_RE.test(text(item.pullRequest.repository, `${where}.repository`))) {
        fail(`${where}.repository`, "must be Owner/Repo");
      }
      positiveInt(item.pullRequest.number, `${where}.number`);
    }
    if (item.allowance !== undefined) {
      oneOf(
        item.allowance,
        ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"],
        `pendingQuestions[${index}].allowance`,
      );
    }
    if (item.repairPush !== undefined) {
      const where = `pendingQuestions[${index}].repairPush`;
      if (item.allowance !== undefined) {
        fail(where, "cannot combine repairPush with allowance");
      }
      if (!isObj(item.repairPush)) fail(where, "must be an object");
      if (text(item.repairPush.runId, `${where}.runId`) !== value.runId) {
        fail(`${where}.runId`, "does not match the run");
      }
      text(item.repairPush.coordinatorSessionId, `${where}.coordinatorSessionId`);
      positiveInt(item.repairPush.coordinatorGeneration, `${where}.coordinatorGeneration`);
      const boundAssignment = text(item.repairPush.assignment, `${where}.assignment`);
      if (typeof item.assignment !== "string" || boundAssignment !== item.assignment) {
        fail(`${where}.assignment`, "must match the question assignment");
      }
      text(item.repairPush.handoffId, `${where}.handoffId`);
      const repo = text(item.repairPush.repository, `${where}.repository`);
      if (
        !REPOSITORY_RE.test(repo) ||
        repo.split("/").some((part) => part === "." || part === "..")
      ) {
        fail(`${where}.repository`, "must be Owner/Repo");
      }
      positiveInt(item.repairPush.pullRequest, `${where}.pullRequest`);
      const branch = text(item.repairPush.branch, `${where}.branch`);
      if (branch === "dev" || branch === "main" || /^[+-]/.test(branch)) {
        fail(`${where}.branch`, "must name a non-protected branch");
      }
      for (const field of ["localCommit", "remoteCommit", "baseCommit"] as const) {
        if (
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(text(item.repairPush[field], `${where}.${field}`))
        ) {
          fail(`${where}.${field}`, "must be a full commit SHA");
        }
      }
    }
    if (item.answer !== undefined) {
      if (!isObj(item.answer)) fail(`pendingQuestions[${index}].answer`, "must be an object");
      text(item.answer.text, `pendingQuestions[${index}].answer.text`);
      text(item.answer.answeredAt, `pendingQuestions[${index}].answer.answeredAt`);
      const { reply, reading, direction } = item.answer,
        where = `pendingQuestions[${index}].answer`;
      if (reply !== undefined) checkReply(reply, `${where}.reply`);
      optionalText(reading, `${where}.reading`);
      if (reading !== undefined && reply === undefined) fail(`${where}.reading`, "needs a reply");
      if (direction !== undefined) {
        if (!isObj(direction)) fail(`${where}.direction`, "must be an object");
        text(direction.text, `${where}.direction.text`);
        checkReply(direction.reply, `${where}.direction.reply`);
      }
    }
    if (item.followUp !== undefined) {
      const where = `pendingQuestions[${index}].followUp`;
      if (!isObj(item.followUp)) fail(where, "must be an object");
      text(item.followUp.text, `${where}.text`);
      text(item.followUp.askedAt, `${where}.askedAt`);
      const { about, reply } = item.followUp;
      if (!Array.isArray(about) || !about.includes(item.id)) {
        fail(`${where}.about`, "must name this question");
      }
      about.forEach((id) => text(id, `${where}.about`));
      if (reply !== undefined) checkReply(reply, `${where}.reply`);
    }
    if (item.missing !== undefined) {
      const where = `pendingQuestions[${index}].missing`;
      if (!isObj(item.missing) || item.followUp === undefined) fail(where, "needs a follow-up");
      text(item.missing.text, `${where}.text`);
      checkReply(item.missing.reply, `${where}.reply`);
    }
  });
  objects(value.decisions, "decisions").forEach((item, index) => {
    text(item.id, `decisions[${index}].id`);
    text(item.summary, `decisions[${index}].summary`);
    text(item.decidedAt, `decisions[${index}].decidedAt`);
  });
  objects(value.approvals, "approvals").forEach((item, index) => {
    text(item.id, `approvals[${index}].id`);
    text(item.action, `approvals[${index}].action`);
    text(item.target, `approvals[${index}].target`);
    oneOf(item.scope, ["run", "session", "force-push"], `approvals[${index}].scope`);
    if (item.tool !== undefined) {
      oneOf(item.tool, COORDINATOR_TOOLS, `approvals[${index}].tool`);
    }
    text(item.sessionId, `approvals[${index}].sessionId`);
    text(item.recordedAt, `approvals[${index}].recordedAt`);
    if ((item.action === "force-push") !== (item.scope === "force-push")) {
      fail(`approvals[${index}]`, "force-push action and scope must agree");
    }
    optionalText(item.consumedAt, `approvals[${index}].consumedAt`);
  });
  if (value.usageLimits !== undefined) {
    objects(value.usageLimits, "usageLimits").forEach((item, index) => {
      const where = `usageLimits[${index}]`;
      text(item.id, `${where}.id`);
      text(item.assignment, `${where}.assignment`);
      oneOf(item.tool, TOOLS, `${where}.tool`);
      text(item.model, `${where}.model`);
      text(item.sessionRef, `${where}.sessionRef`);
      text(item.recordedAt, `${where}.recordedAt`);
      optionalText(item.resetAt, `${where}.resetAt`);
      optionalText(item.resolvedAt, `${where}.resolvedAt`);
    });
  }
  if (value.routingIntents !== undefined) {
    objects(value.routingIntents, "routingIntents").forEach((item, index) => {
      const where = `routingIntents[${index}]`;
      text(item.id, `${where}.id`);
      text(item.assignment, `${where}.assignment`);
      text(item.handoffId, `${where}.handoffId`);
      oneOf(item.originalLabel, ["Opus"], `${where}.originalLabel`);
      oneOf(item.workerLabel, ["Neon", "Terra"], `${where}.workerLabel`);
      text(item.reviewer, `${where}.reviewer`);
      text(item.metadataDigest, `${where}.metadataDigest`);
      text(item.capacitySourceRef, `${where}.capacitySourceRef`);
      text(item.capacityObservedAt, `${where}.capacityObservedAt`);
      text(item.capacityValidUntil, `${where}.capacityValidUntil`);
      oneOf(item.status, ["intended", "verified", "launching"], `${where}.status`);
      text(item.recordedAt, `${where}.recordedAt`);
    });
  }
  if (value.transferIntents !== undefined) {
    objects(value.transferIntents, "transferIntents").forEach((item, index) => {
      const where = `transferIntents[${index}]`;
      for (
        const field of [
          "id",
          "assignment",
          "previousHandoffId",
          "nextHandoffId",
          "previousSession",
          "originalModel",
          "worktree",
          "branchHead",
          "localBranch",
          "baseCommit",
          "worktreeDigest",
          "findingsDigest",
          "checksDigest",
          "pullRequestDigest",
          "reviewer",
          "metadataDigest",
          "capacitySourceRef",
          "recordedAt",
        ]
      ) text(item[field], `${where}.${field}`);
      oneOf(item.previousLabel, ["Opus", "Neon", "Luna"], `${where}.previousLabel`);
      if (item.repairReassignment !== undefined) {
        const request = item.repairReassignment;
        if (!isObj(request)) fail(`${where}.repairReassignment`, "must be an object");
        text(request.sessionId, `${where}.repairReassignment.sessionId`);
        text(request.messageId, `${where}.repairReassignment.messageId`);
        text(request.digest, `${where}.repairReassignment.digest`);
        if (!/^[0-9a-f]{64}$/i.test(request.digest as string)) {
          fail(`${where}.repairReassignment.digest`, "must be a SHA-256 digest");
        }
      }
      if ((item.previousLabel === "Luna") !== (item.repairReassignment !== undefined)) {
        fail(where, "Luna transfers require explicit repair reassignment provenance");
      }
      if (item.baseHistory !== undefined) {
        if (
          !item.repairReassignment || !Array.isArray(item.baseHistory) ||
          item.baseHistory.length < 2 ||
          item.baseHistory[0] !== item.baseCommit ||
          new Set(item.baseHistory).size !== item.baseHistory.length ||
          item.baseHistory.some((sha) => typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha))
        ) {
          fail(
            `${where}.baseHistory`,
            "requires distinct verified base commits beginning with the original",
          );
        }
      }
      oneOf(item.workerLabel, ["Neon", "Terra"], `${where}.workerLabel`);
      text(item.capacityObservedAt, `${where}.capacityObservedAt`);
      text(item.capacityValidUntil, `${where}.capacityValidUntil`);
      optionalText(item.assessment, `${where}.assessment`);
      if (item.pullRequest !== undefined) positiveInt(item.pullRequest, `${where}.pullRequest`);
      if (item.evidenceForm !== undefined) {
        oneOf(item.evidenceForm, ["any-order"], `${where}.evidenceForm`);
      }
      oneOf(item.status, ["intended", "verified", "launching", "completed"], `${where}.status`);
    });
  }
  if (value.staleIntents !== undefined) {
    objects(value.staleIntents, "staleIntents").forEach((item, index) => {
      const where = `staleIntents[${index}]`;
      for (
        const field of [
          "id",
          "assignment",
          "handoffId",
          "oldLabel",
          "workerLabel",
          "reason",
          "evidenceRef",
          "metadataDigest",
        ]
      ) text(item[field], `${where}.${field}`);
      optionalText(item.validUntil, `${where}.validUntil`);
      oneOf(item.status, ["intended", "verified", "launching"], `${where}.status`);
    });
  }
  if (value.operationalBlockers !== undefined) {
    if (!isObj(value.scope) || value.scope.kind === "prs") {
      fail("operationalBlockers", "does not apply to a pull request list run");
    }
    const allowedBlockerKeys = new Set([
      "id",
      "issue",
      "pullRequest",
      "checkoutLink",
      "assignment",
      "handoffId",
      "operation",
      "observation",
      "toolRevision",
      "blockerIssue",
      "reason",
      "judgmentDigest",
      "coordinatorSessionId",
      "coordinatorGeneration",
      "lastCheckedAt",
      "nextStep",
      "returnOutcome",
    ]);
    const allowedObservationKeys = new Set(["ref", "check", "target", "observedAt", "digest"]);
    const allowedPrKeys = new Set(["repository", "number", "head", "baseBranch", "baseTip"]);
    const allowedOutcomeKeys = new Set([
      "status",
      "checkedAt",
      "toolRevision",
      "reason",
      "continuationId",
    ]);
    const currentCoordinator = value.coordinator as CoordinatorRecord;
    const previousCoordinators = (value.previousCoordinators as CoordinatorRecord[]) ?? [];
    const allCoordinators = [...previousCoordinators, currentCoordinator];
    const currentGeneration = currentCoordinator.generation;
    const parsedAssignments = value.assignments as Assignment[];
    const parsedIssues = value.issues as Array<{ key: string; status: string }>;
    const parsedSelected = (value.selectedIssueRefs as Array<{ repo: string; number: number }>) ??
      [];
    const parsedDependencies = value.dependencies as Array<{ issue: string; blockedBy: string }>;
    const knownIssues = reachableDependencyIssues(
      [
        ...parsedIssues.map((item) => item.key),
        ...parsedSelected.map((ref) => `${ref.repo}#${ref.number}`),
      ],
      parsedDependencies,
    );
    const rawReviewQueue = isObj(value.reviewQueue) ? value.reviewQueue : undefined;
    const rawIssueLinks = Array.isArray(rawReviewQueue?.issueLinks)
      ? rawReviewQueue.issueLinks.filter(isObj)
      : [];
    const prLinkedInRun = (prRepoLower: string, prNumber: number, issueLower: string): boolean => {
      if (
        rawIssueLinks.some((link) =>
          typeof link.repository === "string" &&
          link.repository.toLowerCase() === prRepoLower &&
          link.number === prNumber &&
          Array.isArray(link.issues) &&
          link.issues.some((ref) =>
            isObj(ref) && typeof ref.repo === "string" && typeof ref.number === "number" &&
            `${ref.repo}#${ref.number}`.toLowerCase() === issueLower
          )
        )
      ) return true;
      return parsedAssignments.some((assignment) =>
        assignment.repository.toLowerCase() === prRepoLower && (
          (assignment.targetKind === "pr" && assignment.number === prNumber &&
            (assignment.prAction?.linkedIssues?.some((linked) =>
              linked.toLowerCase() === issueLower
            ) ?? false)) ||
          (assignment.targetKind !== "pr" && assignment.key.toLowerCase() === issueLower &&
            assignment.pullRequest?.number === prNumber)
        )
      );
    };
    const ids = new Set<string>();
    const activeLinks = new Set<string>();
    const activeJudgments = new Set<string>();
    const activeObsDigests = new Set<string>();
    const activeObsChecks = new Set<string>();
    const checkIssueKey = (raw: unknown, where: string): string => {
      const key = text(raw, where);
      if (!ISSUE_KEY_RE.test(key)) fail(where, "must be Owner/Repo#number");
      const [repo] = key.split("#");
      if (repo.split("/").some((part) => part === "." || part === "..")) {
        fail(where, "must be Owner/Repo#number");
      }
      return key;
    };
    const checkSingleLine = (raw: unknown, where: string, maxLength: number): string => {
      const valueText = text(raw, where);
      if (
        valueText.trim().length === 0 || valueText.length > maxLength ||
        hasControlChar(valueText)
      ) {
        fail(where, "must be a concise single-line value without raw log content");
      }
      return valueText;
    };
    const checkToken = (raw: unknown, where: string, maxLength = 256): string => {
      const valueText = text(raw, where);
      if (valueText.length > maxLength || hasWhitespaceOrControl(valueText)) {
        fail(where, "must be a reference without whitespace or control characters");
      }
      return valueText;
    };
    objects(value.operationalBlockers, "operationalBlockers").forEach((item, index) => {
      const where = `operationalBlockers[${index}]`;
      for (const key of Object.keys(item)) {
        if (!allowedBlockerKeys.has(key)) {
          fail(`${where}.${key}`, "unexpected field; keep raw logs and private contents out");
        }
      }
      const id = checkToken(item.id, `${where}.id`);
      if (ids.has(id)) fail(`${where}.id`, "duplicate operational blocker id");
      ids.add(id);
      const issue = checkIssueKey(item.issue, `${where}.issue`);
      const issueLower = issue.toLowerCase();
      const historical = item.checkoutLink;
      let historicalValid = false;
      if (historical !== undefined) {
        if (
          !isObj(historical) ||
          Object.keys(historical).sort().join(",") !== "checkoutId,link" || !isObj(historical.link)
        ) {
          fail(`${where}.checkoutLink`, "invalid historical checkout link");
        }
        const checkoutId = checkToken(historical.checkoutId, `${where}.checkoutLink.checkoutId`);
        const link = historical.link;
        const linkKeys = new Set([
          "issues",
          "repository",
          "number",
          "head",
          "headBranch",
          "headRepository",
          "baseBranch",
          "reportedBase",
          "baseTip",
          "draft",
          "owners",
          "unverified",
        ]);
        const repository = text(link.repository, `${where}.checkoutLink.link.repository`);
        const number = positiveInt(link.number, `${where}.checkoutLink.link.number`);
        const head = text(link.head, `${where}.checkoutLink.link.head`);
        const headBranch = text(link.headBranch, `${where}.checkoutLink.link.headBranch`);
        const baseBranch = text(link.baseBranch, `${where}.checkoutLink.link.baseBranch`);
        const linkedIssues = Array.isArray(link.issues) && link.issues.length > 0 &&
          link.issues.every((ref) =>
            isObj(ref) && typeof ref.repo === "string" &&
            Object.keys(ref).sort().join(",") === "number,repo" &&
            REPOSITORY_RE.test(ref.repo) && Number.isSafeInteger(ref.number) &&
            Number(ref.number) > 0
          );
        historicalValid = Object.keys(link).every((key) => linkKeys.has(key)) && linkedIssues &&
          (link.issues as Array<{ repo: string; number: number }>).some((ref) =>
            `${ref.repo}#${ref.number}`.toLowerCase() === issueLower
          ) &&
          SHA1_RE.test(head) && isBranchName(headBranch) && isBranchName(baseBranch) &&
          typeof link.baseTip === "string" && SHA1_RE.test(link.baseTip) &&
          typeof link.reportedBase === "string" && SHA1_RE.test(link.reportedBase) &&
          typeof link.headRepository === "string" &&
          link.headRepository.toLowerCase() === repository.toLowerCase() &&
          typeof link.draft === "boolean" && Array.isArray(link.owners) &&
          link.owners.every((owner) => typeof owner === "string") &&
          link.unverified !== true &&
          item.operation === "checkout" &&
          item.assignment === undefined && isObj(item.pullRequest) &&
          typeof item.pullRequest.repository === "string" &&
          item.pullRequest.repository.toLowerCase() === repository.toLowerCase() &&
          item.pullRequest.number === number &&
          Array.isArray(value.repairCheckouts) && value.repairCheckouts.some((claim) =>
            isObj(claim) && claim.id === checkoutId && typeof claim.repository === "string" &&
            claim.repository.toLowerCase() === repository.toLowerCase() &&
            claim.number === number &&
            claim.head === head && claim.baseBranch === baseBranch &&
            (claim.headBranch === undefined || claim.headBranch === headBranch)
          ) && isObj(item.observation) &&
          item.observation.ref === `checkout:${checkoutId}:repair_checkout.baseTip`;
        if (!historicalValid) {
          fail(`${where}.checkoutLink`, "does not match the recorded checkout");
        }
      }
      if (!knownIssues.has(issueLower) && !historicalValid) {
        fail(`${where}.issue`, "must reference a selected or prerequisite issue in this run");
      }
      const blockerIssue = checkIssueKey(item.blockerIssue, `${where}.blockerIssue`);
      const [blockerRepo] = blockerIssue.split("#");
      if (!supportedRepository(blockerRepo)) {
        fail(`${where}.blockerIssue`, "must be in a supported WebJamApps repository");
      }
      if (issueLower === blockerIssue.toLowerCase()) {
        fail(`${where}.blockerIssue`, "cannot point to the affected issue itself");
      }
      const operation = oneOf(item.operation, OPERATIONAL_BLOCKER_STEPS, `${where}.operation`);
      let prRepo: string | undefined;
      let prNumber: number | undefined;
      if (item.pullRequest !== undefined) {
        const pr = item.pullRequest;
        if (!isObj(pr)) fail(`${where}.pullRequest`, "must be an object");
        for (const key of Object.keys(pr)) {
          if (!allowedPrKeys.has(key)) fail(`${where}.pullRequest.${key}`, "unexpected field");
        }
        prRepo = text(pr.repository, `${where}.pullRequest.repository`);
        if (
          !REPOSITORY_RE.test(prRepo) ||
          prRepo.split("/").some((part) => part === "." || part === "..")
        ) {
          fail(`${where}.pullRequest.repository`, "must be Owner/Repo");
        }
        prNumber = positiveInt(pr.number, `${where}.pullRequest.number`);
        if (pr.head !== undefined && !SHA1_RE.test(text(pr.head, `${where}.pullRequest.head`))) {
          fail(`${where}.pullRequest.head`, "must be a commit SHA");
        }
        if (
          pr.baseBranch !== undefined && !isBranchName(pr.baseBranch)
        ) {
          fail(`${where}.pullRequest.baseBranch`, "must be a valid branch name");
        }
        if (
          pr.baseTip !== undefined &&
          !SHA1_RE.test(text(pr.baseTip, `${where}.pullRequest.baseTip`))
        ) {
          fail(`${where}.pullRequest.baseTip`, "must be a commit SHA");
        }
      }
      let refAssignment: Assignment | undefined;
      let assignmentKeyText: string | undefined;
      if (item.assignment !== undefined) {
        assignmentKeyText = text(item.assignment, `${where}.assignment`);
        if (!KEY_RE.test(assignmentKeyText)) {
          fail(`${where}.assignment`, "must be an assignment key");
        }
      }
      let handoffIdText: string | undefined;
      if (item.handoffId !== undefined) {
        if (assignmentKeyText === undefined) {
          fail(`${where}.handoffId`, "requires an assignment");
        }
        handoffIdText = checkToken(item.handoffId, `${where}.handoffId`);
      }
      if (assignmentKeyText !== undefined) {
        const matchedAssignments = parsedAssignments.filter((assignment) =>
          assignment.key.toLowerCase() === assignmentKeyText!.toLowerCase()
        );
        if (matchedAssignments.length === 0) {
          fail(`${where}.assignment`, "does not reference an assignment in this run");
        }
        refAssignment = handoffIdText !== undefined
          ? matchedAssignments.find((assignment) =>
            assignment.handoffs.some((handoff) => handoff.id === handoffIdText)
          )
          : matchedAssignments.at(-1);
        if (!refAssignment) {
          fail(`${where}.handoffId`, "does not reference a handoff on that assignment");
        }
        if (refAssignment.targetKind !== "pr") {
          if (refAssignment.key.toLowerCase() !== issueLower) {
            fail(`${where}.assignment`, "issue assignment does not match affected issue");
          }
        } else {
          const linkedIssues = refAssignment.prAction?.linkedIssues ?? [];
          if (!linkedIssues.some((linked) => linked.toLowerCase() === issueLower)) {
            fail(`${where}.assignment`, "pull request assignment is not linked to affected issue");
          }
        }
        if (!assignmentAllowsOperationalStep(refAssignment, operation)) {
          fail(`${where}.operation`, "does not match the referenced assignment's skill");
        }
      }
      if (prRepo !== undefined && prNumber !== undefined) {
        const prRepoLower = prRepo.toLowerCase();
        if (refAssignment) {
          if (refAssignment.targetKind === "pr") {
            if (
              refAssignment.repository.toLowerCase() !== prRepoLower ||
              refAssignment.number !== prNumber
            ) {
              fail(`${where}.pullRequest`, "does not match the referenced PR assignment");
            }
          } else {
            if (
              !refAssignment.pullRequest ||
              refAssignment.repository.toLowerCase() !== prRepoLower ||
              refAssignment.pullRequest.number !== prNumber
            ) {
              fail(`${where}.pullRequest`, "does not match the referenced issue assignment's PR");
            }
          }
        } else if (!historicalValid && !prLinkedInRun(prRepoLower, prNumber, issueLower)) {
          fail(`${where}.pullRequest`, "is not linked to the affected issue in this run");
        }
      }
      const observation = item.observation;
      if (!isObj(observation)) fail(`${where}.observation`, "must be an object");
      for (const key of Object.keys(observation)) {
        if (!allowedObservationKeys.has(key)) {
          fail(`${where}.observation.${key}`, "unexpected field; keep raw logs out");
        }
      }
      const obsRef = checkToken(observation.ref, `${where}.observation.ref`);
      const obsCheck = checkSingleLine(observation.check, `${where}.observation.check`, 256);
      const obsTarget = checkSingleLine(observation.target, `${where}.observation.target`, 256);
      const observedAt = text(observation.observedAt, `${where}.observation.observedAt`);
      const observedMs = Date.parse(observedAt);
      if (!Number.isFinite(observedMs)) {
        fail(`${where}.observation.observedAt`, "must be a valid timestamp");
      }
      const obsDigest = text(observation.digest, `${where}.observation.digest`);
      if (!SHA256_RE.test(obsDigest)) {
        fail(`${where}.observation.digest`, "must be a SHA-256 digest");
      }
      if (!SHA1_RE.test(text(item.toolRevision, `${where}.toolRevision`))) {
        fail(`${where}.toolRevision`, "must be a 40-character git revision");
      }
      checkSingleLine(item.reason, `${where}.reason`, 500);
      const judgmentDigest = text(item.judgmentDigest, `${where}.judgmentDigest`);
      if (!SHA256_RE.test(judgmentDigest)) {
        fail(`${where}.judgmentDigest`, "must be a SHA-256 digest");
      }
      const coordinatorSessionId = text(item.coordinatorSessionId, `${where}.coordinatorSessionId`);
      if (coordinatorSessionId.trim().length === 0) {
        fail(`${where}.coordinatorSessionId`, "must not be blank");
      }
      const generation = positiveInt(
        item.coordinatorGeneration,
        `${where}.coordinatorGeneration`,
      );
      if (generation > currentGeneration) {
        fail(`${where}.coordinatorGeneration`, "exceeds the run's current generation");
      }
      const ownersForGeneration = allCoordinators.filter((coord) =>
        coord.generation === generation
      );
      if (
        ownersForGeneration.length !== 1 ||
        ownersForGeneration[0].sessionId !== coordinatorSessionId
      ) {
        fail(
          `${where}.coordinatorSessionId`,
          "does not match the run's current or historical coordinator for that generation",
        );
      }
      const lastCheckedAt = text(item.lastCheckedAt, `${where}.lastCheckedAt`);
      const checkedMs = Date.parse(lastCheckedAt);
      if (!Number.isFinite(checkedMs) || checkedMs < observedMs) {
        fail(`${where}.lastCheckedAt`, "must be a valid timestamp at or after observedAt");
      }
      const nextStep = oneOf(item.nextStep, OPERATIONAL_BLOCKER_NEXT_STEPS, `${where}.nextStep`);
      if (item.returnOutcome !== undefined) {
        const outcome = item.returnOutcome;
        if (!isObj(outcome)) fail(`${where}.returnOutcome`, "must be an object");
        for (const key of Object.keys(outcome)) {
          if (!allowedOutcomeKeys.has(key)) {
            fail(`${where}.returnOutcome.${key}`, "unexpected field");
          }
        }
        const status = oneOf(
          outcome.status,
          OPERATIONAL_BLOCKER_RETURN_STATUSES,
          `${where}.returnOutcome.status`,
        );
        const outcomeAt = Date.parse(
          text(outcome.checkedAt, `${where}.returnOutcome.checkedAt`),
        );
        if (!Number.isFinite(outcomeAt) || outcomeAt < observedMs) {
          fail(
            `${where}.returnOutcome.checkedAt`,
            "must be a valid timestamp at or after observedAt",
          );
        }
        if (!SHA1_RE.test(text(outcome.toolRevision, `${where}.returnOutcome.toolRevision`))) {
          fail(`${where}.returnOutcome.toolRevision`, "must be a 40-character git revision");
        }
        checkSingleLine(outcome.reason, `${where}.returnOutcome.reason`, 500);
        if (outcome.continuationId !== undefined) {
          checkToken(outcome.continuationId, `${where}.returnOutcome.continuationId`);
        }
        if ((nextStep === "retired") !== (status === "retired")) {
          fail(`${where}.returnOutcome`, "retired status and nextStep must agree");
        }
      } else if (nextStep === "retired") {
        fail(`${where}.nextStep`, "retired operational blocker requires a returnOutcome");
      }
      if (nextStep !== "retired") {
        const linkKey = `${issueLower}\0${operation}\0${blockerIssue.toLowerCase()}`;
        if (activeLinks.has(linkKey)) {
          fail(where, "duplicate active operational blocker link");
        }
        activeLinks.add(linkKey);
        const judgmentKey = judgmentDigest.toLowerCase();
        if (activeJudgments.has(judgmentKey)) {
          fail(where, "duplicate active operational blocker for the same judgment digest");
        }
        activeJudgments.add(judgmentKey);
        const obsDigestKey = `${issueLower}\0${operation}\0${obsDigest.toLowerCase()}`;
        if (activeObsDigests.has(obsDigestKey)) {
          fail(where, "contradictory active operational blocker for the same observation");
        }
        activeObsDigests.add(obsDigestKey);
        const obsCheckKey = `${issueLower}\0${operation}\0${obsRef}\0${obsCheck}\0${obsTarget}`;
        if (activeObsChecks.has(obsCheckKey)) {
          fail(where, "contradictory active operational blocker for the same stopped check");
        }
        activeObsChecks.add(obsCheckKey);
      }
    });
  }
  boundReads(value as RunRecord);
  return value as RunRecord;
}

/** The original base remains immutable when a reserved reassignment tracks a later verified tip. */
export function transferBase(intent: TransferIntent): string {
  return intent.baseHistory?.at(-1) ?? intent.baseCommit;
}

// ---------------------------------------------------------------------------------------------
// Pure changes. Each returns a new record and leaves its input untouched.

function copy(record: RunRecord): RunRecord {
  return structuredClone(record);
}

export function transitionStale(
  record: RunRecord,
  intent: StaleIntent,
  from?: "intended" | "verified",
): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, intent.assignment);
  if (
    !assignment || assignment.status !== "intended" ||
    assignment.handoffs.at(-1)?.id !== intent.handoffId ||
    hasBlockingQuestion(next, intent.assignment, assignmentAllowances(assignment))
  ) throw new RecordRuleError("Stale correction no longer owns its handoff");
  next.staleIntents ??= [];
  const current = next.staleIntents.find((item) => item.id === intent.id);
  if (!from) {
    if (
      current || intent.status !== "intended" ||
      next.staleIntents.some((item) => item.handoffId === intent.handoffId)
    ) throw new RecordRuleError("Duplicate stale correction");
    next.staleIntents.push({ ...intent });
  } else {
    if (intent.status === "launching") requireLaunchReservation(assignment.handoffs.at(-1));
    if (
      !current || current.status !== from ||
      JSON.stringify({ ...current, status: intent.status }) !== JSON.stringify(intent) ||
      !((from === "intended" && intent.status === "verified") ||
        (from === "verified" && intent.status === "launching"))
    ) throw new RecordRuleError("Stale correction changed before transition");
    current.status = intent.status;
  }
  return next;
}

export function newRunRecord(input: {
  runId: string;
  scope: RunScope;
  coordinator: Pick<CoordinatorRecord, "tool" | "sessionId" | "author" | "invocation">;
  now: string;
}): RunRecord {
  const record: RunRecord = {
    schema: RECORD_SCHEMA,
    runId: input.runId,
    createdAt: input.now,
    updatedAt: input.now,
    status: "active",
    scope: input.scope,
    coordinator: { ...input.coordinator, since: input.now, generation: 1 },
    previousCoordinators: [],
    issues: [],
    dependencies: [],
    assignments: [],
    pendingQuestions: [],
    decisions: [],
    approvals: [],
  };
  try {
    return parseRunRecord(record, input.runId);
  } catch (error) {
    throw new RecordRuleError(`The run cannot start: ${(error as Error).message}`);
  }
}

/** Hand the run to a new coordinator session; the earlier one can no longer change it. */
export function takeOver(
  record: RunRecord,
  coordinator: Pick<CoordinatorRecord, "tool" | "sessionId" | "author" | "invocation">,
  now: string,
): RunRecord {
  const next = copy(record);
  next.previousCoordinators.push({ ...record.coordinator, endedAt: now });
  next.coordinator = {
    ...coordinator,
    since: now,
    generation: record.coordinator.generation + 1,
  };
  if (next.status === "paused") next.status = "active";
  return next;
}

export interface HandoffRequest {
  repository: string;
  number: number;
  targetKind?: "issue" | "pr";
  pullRequest?: { number: number };
  prAction?: Assignment["prAction"];
  skill: WorkerSkill;
  worker: WorkerRef;
  selectionReason?: string;
  issueReviewer?: string;
  coordinatorGeneration?: number;
  terminalOrigin?: TerminalOrigin;
  allowanceReservation?: AllowanceReservation;
}

function checkWorkerRequest(worker: WorkerRef): void {
  if (!TOOLS.includes(worker.tool)) throw new RecordRuleError(`Unknown worker tool ${worker.tool}`);
  if (!worker.model) throw new RecordRuleError("A worker must be started on a named model");
  if (worker.tool === "claude-code") {
    if (!worker.effort) throw new RecordRuleError("A Claude Code worker needs its effort setting");
    if (typeof worker.ultracode !== "boolean") {
      throw new RecordRuleError("A Claude Code worker needs its Ultracode setting");
    }
  }
  if (worker.tool === "agy" && !worker.effort) {
    throw new RecordRuleError("An Antigravity worker needs its supported effort setting");
  }
  if (worker.tool !== "claude-code" && worker.ultracode !== undefined) {
    throw new RecordRuleError("Only a Claude Code worker takes an Ultracode setting");
  }
  if (worker.sessionRef !== undefined) {
    throw new RecordRuleError("The session reference comes from the worker's result, not the plan");
  }
}

/** A new attempt needs its own reservation; one that was already released cannot pay for it. */
function freshReservation(reservation: AllowanceReservation): AllowanceReservation {
  if (reservationReleased(reservation)) {
    throw new RecordRuleError("A new attempt needs a fresh allowance reservation");
  }
  return structuredClone(reservation);
}

/** Old records may omit allowance; a new assignment records it when the identity is known. */
export function allowanceForWorker(worker: WorkerRef): Assignment["allowance"] {
  if (worker.tool === "codex") return "codex";
  if (worker.tool === "claude-code") return "claude-code";
  const label = agyModelLabel(worker.model, AGY_MODEL_FAMILIES);
  if (label === "Sonnet" || label === "Opus") return "agy-claude-gpt";
  // Every other agy family is a Gemini model on the one shared Gemini allowance.
  return label === undefined ? undefined : "agy-gemini";
}

/**
 * Record the intended handoff before dispatch. Refuses while this run already holds the
 * assignment, including an earlier handoff whose outcome is uncertain: it is verified first.
 */
export function addHandoffIntent(
  record: RunRecord,
  request: HandoffRequest,
  handoffId: string,
  now: string,
): RunRecord {
  const key = assignmentKey(request.repository, request.number, request.targetKind);
  if (!SKILLS.includes(request.skill)) throw new RecordRuleError(`Unknown skill ${request.skill}`);
  checkWorkerRequest(request.worker);
  if ((request.prAction === undefined) !== (request.pullRequest === undefined)) {
    throw new RecordRuleError("PR action and target must be recorded together");
  }
  if (
    request.targetKind === "pr" &&
    (!request.pullRequest || request.pullRequest.number !== request.number)
  ) {
    throw new RecordRuleError("PR assignment and target must match");
  }
  const held = activeAssignment(record, key);
  if (held) {
    throw new RecordRuleError(
      `${key} is already ${held.status} for ${held.worker.tool} ${held.worker.model} in this run; verify that handoff before starting another`,
    );
  }
  const next = copy(record);
  next.assignments.push({
    key,
    repository: request.repository,
    number: request.number,
    ...(request.targetKind ? { targetKind: request.targetKind } : {}),
    ...(request.pullRequest ? { pullRequest: { ...request.pullRequest } } : {}),
    ...(request.prAction
      ? { prAction: { ...request.prAction }, worktree: request.prAction.worktree }
      : {}),
    skill: request.skill,
    worker: { ...request.worker },
    ...(allowanceForWorker(request.worker)
      ? { allowance: allowanceForWorker(request.worker) }
      : {}),
    ...(request.selectionReason ? { selectionReason: request.selectionReason } : {}),
    ...(request.issueReviewer ? { issueReviewer: request.issueReviewer } : {}),
    status: "intended",
    handoffs: [{
      id: handoffId,
      intendedAt: now,
      ...(request.coordinatorGeneration !== undefined
        ? { coordinatorGeneration: request.coordinatorGeneration }
        : {}),
      ...(request.terminalOrigin ? { terminalOrigin: { ...request.terminalOrigin } } : {}),
      ...(request.allowanceReservation
        ? { allowanceReservation: freshReservation(request.allowanceReservation) }
        : {}),
    }],
  });
  bindClaim(next, assignmentKey(request.repository, request.number, request.targetKind));
  return next;
}

/** What the worker's own structured output showed. The exit status alone decides nothing. */
export interface HandoffEvidence {
  /** Set by the launcher for a reported stop, excluding quota-only interruptions. */
  noticeReason?: WorkerNotice["reason"];
  reportedModel?: string;
  observedEffort?: string | "unknown";
  observedUltracode?: "on" | "off" | "unknown";
  /** The mode Claude Code reported when the turn began. */
  observedPermissionMode?: string | "unknown";
  sessionRef?: string;
  exitCode?: number;
  /** Verified that the worker never started (for example the CLI could not be launched). */
  notStarted?: boolean;
  turnStatus?: "finished" | "blocked" | "failed";
  /** The digest of the verified turn in the session of a Codex worker that the CLI started. */
  verifiedTurn?: string;
}

/** Keep a quota-only stop with its allowance. A simultaneous tool refusal has its own notice. */
export function reportedTurn(outcome: {
  turn: NonNullable<HandoffEvidence["turnStatus"]> | "unknown";
  quota?: unknown;
  permissionBlocked?: boolean;
}): Pick<HandoffEvidence, "turnStatus" | "noticeReason"> {
  if (outcome.turn === "unknown") return {};
  if (outcome.turn !== "blocked" || (outcome.quota && !outcome.permissionBlocked)) {
    return { turnStatus: outcome.turn };
  }
  return {
    turnStatus: "blocked",
    noticeReason: outcome.permissionBlocked ? "permission" : "blocked",
  };
}

function saveWorkerNotice(
  record: RunRecord,
  { worker }: Assignment,
  handoff: Handoff,
  turn: string,
  evidence: HandoffEvidence,
  recordedAt: string,
) {
  if (!evidence.noticeReason) return;
  const { sessionRef, reportedModel, observedEffort, observedUltracode, exitCode } = evidence;
  const { observedPermissionMode } = evidence;
  (handoff.notices ??= []).push({
    id: crypto.randomUUID(),
    turn,
    reason: evidence.noticeReason,
    recordedAt,
    worker: { ...worker },
    evidence: {
      ...(sessionRef ? { sessionRef } : {}),
      ...(reportedModel ? { reportedModel } : {}),
      ...(observedEffort ? { observedEffort } : {}),
      ...(observedUltracode ? { observedUltracode } : {}),
      ...(observedPermissionMode ? { observedPermissionMode } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      turnStatus: "blocked",
    },
  });
  record.schema = NOTICE_SCHEMA;
}

/** A tool refusal never supplies permission to repeat an action, even on a different worker. */
export function workerRestriction(assignment: Assignment): WorkerNotice | undefined {
  return assignment.handoffs.at(-1)?.notices?.at(-1);
}

/** The mode of every Claude Code worker. Nobody is there to approve its commands. */
export const CLAUDE_WORKER_MODE = "auto";

/** Why a turn that began in `mode` holds its work. Evidence from other tools names no mode. */
function permissionModeHold(mode: string | undefined): string | undefined {
  if (mode === undefined || mode === CLAUDE_WORKER_MODE) return undefined;
  const found = mode === "unknown"
    ? "Claude Code did not report its permission mode"
    : `Claude Code started in ${mode} mode`;
  return `${found}; Director workers need ${CLAUDE_WORKER_MODE} mode, so the turn was stopped`;
}

function decideOutcome(
  worker: WorkerRef,
  evidence: HandoffEvidence,
): { status: HandoffOutcomeStatus; reason: string } {
  if (evidence.notStarted) return { status: "failed", reason: "The worker never started" };
  if (
    (evidence.observedEffort && evidence.observedEffort !== "unknown" &&
      evidence.observedEffort !== worker.effort) ||
    (evidence.observedUltracode && evidence.observedUltracode !== "unknown" &&
      worker.ultracode !== (evidence.observedUltracode === "on"))
  ) {
    return {
      status: "identity-mismatch",
      reason: "The observed worker settings differ from the requested settings",
    };
  }
  if (evidence.reportedModel !== undefined && evidence.reportedModel !== worker.model) {
    return {
      status: "identity-mismatch",
      reason: `The worker reported ${evidence.reportedModel}, not ${worker.model}`,
    };
  }
  const modeHold = permissionModeHold(evidence.observedPermissionMode);
  if (modeHold) return { status: "uncertain", reason: modeHold };
  if (!evidence.reportedModel || !evidence.sessionRef) {
    const missing = [!evidence.reportedModel && "model", !evidence.sessionRef && "session"]
      .filter(Boolean).join(" and ");
    return {
      status: "uncertain",
      reason: `The worker's result shows no ${missing}; verify before retrying`,
    };
  }
  if (
    worker.tool === "claude-code" &&
    (!evidence.observedEffort || evidence.observedEffort === "unknown")
  ) return { status: "uncertain", reason: "The applied effort could not be verified" };
  return { status: "dispatched", reason: "The worker reported the assigned model and its session" };
}

/**
 * Record a handoff's outcome after dispatch. An uncertain outcome can be replaced once the work is
 * verified; any other recorded outcome is final.
 */
export function recordHandoffOutcome(
  record: RunRecord,
  key: string,
  handoffId: string,
  evidence: HandoffEvidence,
  now: string,
): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, key);
  if (!assignment) throw new RecordRuleError(`${key} has no active assignment in this run`);
  const handoff = assignment.handoffs.find((item) => item.id === handoffId);
  if (!handoff) throw new RecordRuleError(`Handoff ${handoffId} does not belong to ${key}`);
  if (
    handoff.started &&
    (evidence.sessionRef !== handoff.started.sessionRef ||
      evidence.reportedModel !== handoff.started.reportedModel)
  ) {
    throw new RecordRuleError("The final worker identity differs from its observed start");
  }
  if (
    handoff.verifiedTarget &&
    ((evidence.sessionRef !== undefined &&
      evidence.sessionRef !== handoff.verifiedTarget.workerSession) ||
      (evidence.reportedModel !== undefined &&
        evidence.reportedModel !== handoff.verifiedTarget.workerModel))
  ) {
    throw new RecordRuleError("The final worker identity differs from the verified repair target");
  }
  if (handoff.outcome && handoff.outcome.status !== "uncertain") {
    throw new RecordRuleError(
      `Handoff ${handoffId} already recorded ${handoff.outcome.status}; it is not rewritten`,
    );
  }
  if (
    evidence.sessionRef !== undefined &&
    (typeof evidence.sessionRef !== "string" || evidence.sessionRef.trim().length === 0)
  ) {
    throw new RecordRuleError("A reported worker session must not be blank");
  }
  // A later observation that names no mode cannot settle a turn that began in the wrong one.
  const observedPermissionMode = evidence.observedPermissionMode ??
    handoff.outcome?.observedPermissionMode;
  const decided = decideOutcome(assignment.worker, { ...evidence, observedPermissionMode });
  if (
    handoff.launchRefusal &&
    (evidence.sessionRef || evidence.reportedModel ||
      (!evidence.notStarted && decided.status !== "uncertain"))
  ) {
    throw new RecordRuleError("A recorded launch refusal contradicts observed worker execution");
  }
  if (evidence.notStarted && (evidence.sessionRef || handoff.outcome?.sessionRef)) {
    throw new RecordRuleError("A reported session contradicts a worker that never started");
  }
  if (
    evidence.sessionRef && handoff.outcome?.sessionRef &&
    evidence.sessionRef !== handoff.outcome.sessionRef
  ) {
    throw new RecordRuleError("The reported session conflicts with the earlier observed session");
  }
  const observedSession = evidence.sessionRef ?? handoff.outcome?.sessionRef;
  handoff.outcome = { ...decided, recordedAt: now };
  if (evidence.exitCode !== undefined) handoff.outcome.exitCode = evidence.exitCode;
  if (evidence.reportedModel) handoff.outcome.reportedModel = evidence.reportedModel;
  handoff.outcome.observedEffort = evidence.observedEffort ?? "unknown";
  handoff.outcome.observedUltracode = evidence.observedUltracode ?? "unknown";
  if (observedPermissionMode) handoff.outcome.observedPermissionMode = observedPermissionMode;
  if (observedSession) handoff.outcome.sessionRef = observedSession;
  if (evidence.turnStatus) handoff.outcome.turnStatus = evidence.turnStatus;
  if (evidence.turnStatus && evidence.verifiedTurn) handoff.verifiedTurn = evidence.verifiedTurn;
  assignment.status = decided.status;
  if (decided.status === "dispatched") assignment.worker.sessionRef = evidence.sessionRef;
  saveWorkerNotice(next, assignment, handoff, `handoff:${handoffId}`, evidence, now);
  if (decided.status === "failed") {
    // The entire assignment is retired. A still-owned turn needs the owner's share check.
    assignment.endedReason = decided.reason;
    releaseEndedReservation(handoff.allowanceReservation, now);
  }
  return next;
}

/** Record a durable pre-start refusal on an unconsumed PR handoff without consuming it. */
export function recordLaunchRefusal(
  record: RunRecord,
  key: string,
  handoffId: string,
  refusal: LaunchRefusal,
): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, key);
  if (
    !assignment || assignment.targetKind !== "pr" || assignment.status !== "intended" ||
    !assignment.prAction || assignment.prAction.launchConsumed === true ||
    assignment.worker.sessionRef
  ) {
    throw new RecordRuleError(`${key} has no unconsumed intended PR handoff`);
  }
  const handoff = assignment.handoffs.at(-1);
  if (
    !handoff || handoff.id !== handoffId || handoff.started || handoff.outcome ||
    handoff.launchRefusal
  ) {
    throw new RecordRuleError(`Handoff ${handoffId} cannot record a pre-start launch refusal`);
  }
  if (
    refusal.tool !== assignment.worker.tool ||
    refusal.coordinatorGeneration !== next.coordinator.generation ||
    !refusal.reason.trim() || !Number.isFinite(Date.parse(refusal.recordedAt))
  ) {
    throw new RecordRuleError("Launch refusal metadata does not match the current attempt");
  }
  if (next.reviewPosts?.some((post) => post.handoffId === handoffId)) {
    throw new RecordRuleError("A guarded review post already exists for this handoff");
  }
  handoff.launchRefusal = {
    recordedAt: refusal.recordedAt,
    tool: refusal.tool,
    reason: refusal.reason.trim(),
    coordinatorGeneration: refusal.coordinatorGeneration,
  };
  return next;
}

/**
 * Fail closed when the run record shows any pending or outstanding remote write for this PR.
 */
export function hasPendingWriteForPr(
  record: RunRecord,
  repository: string,
  number: number,
  reservedHead?: string,
): boolean {
  const key = assignmentKey(repository, number, "pr").toLowerCase();
  const repoPrPrefix = `${repository}#${number}`.toLowerCase();
  if (
    record.reviewPosts?.some((post) => post.key.toLowerCase() === key && post.status === "posting")
  ) {
    return true;
  }
  if (
    record.approvals.some((approval) => {
      if (approval.scope !== "force-push") return false;
      const target = approval.target.toLowerCase();
      const targetsPr = target === repoPrPrefix || target.startsWith(`${repoPrPrefix} `);
      if (!targetsPr) return false;
      if (!approval.consumedAt) return true;
      // A later claim at the pushed commit proves this write landed.
      const [, , local, remote, base, extra] = target.split(" ");
      if (extra || ![local, remote, base].every((oid) => /^[0-9a-f]{40}$/.test(oid))) return true;
      return !reservedHead ||
        (reservedHead.toLowerCase() !== local && reservedHead.toLowerCase() === remote);
    })
  ) {
    return true;
  }
  return false;
}

/**
 * In one pure transition, record a proven pre-start failed PR launch (when still active),
 * record the PR recovery decision, and clear only that PR's recovery hold.
 */
export function recordPrFailedLaunchRecovery(
  record: RunRecord,
  input: {
    key: string;
    handoffId: string;
    reason: string;
    now: string;
    unusedRepairRelease?: { observedHead: string; observedBaseTip: string };
  },
): RunRecord {
  if (
    record.recoveryPending !== undefined ||
    !record.recoveryHolds?.some((item) => item.toLowerCase() === input.key.toLowerCase())
  ) {
    throw new RecordRuleError("The pull request has no active recovery hold");
  }
  let next = copy(record);
  const current = activeAssignment(next, input.key);
  const latest = current ??
    next.assignments.findLast((item) => item.key.toLowerCase() === input.key.toLowerCase());
  const action = latest?.prAction;
  const handoff = latest?.handoffs.at(-1);
  if (
    !latest || latest.targetKind !== "pr" || !action || !latest.pullRequest ||
    action.launchConsumed === true || latest.continuation || latest.worker.sessionRef ||
    !handoff || handoff.id !== input.handoffId || !prestartRefusalReason(latest)
  ) {
    throw new RecordRuleError("The pull request lacks durable pre-start refusal proof");
  }
  if (
    input.unusedRepairRelease &&
    (latest.skill !== "fix-pr" ||
      !/^[0-9a-f]{40}$/i.test(input.unusedRepairRelease.observedHead) ||
      input.unusedRepairRelease.observedHead === action.head ||
      !/^[0-9a-f]{40}$/i.test(input.unusedRepairRelease.observedBaseTip))
  ) {
    throw new RecordRuleError("Unused repair release requires a fix-pr attempt and changed head");
  }
  if (
    next.reviewPosts?.some((post) =>
      post.handoffId === handoff.id ||
      (post.key.toLowerCase() === input.key.toLowerCase() && post.head === action.head &&
        post.baseTip === action.baseTip &&
        (post.baseBranch === undefined || post.baseBranch === action.baseBranch))
    )
  ) {
    throw new RecordRuleError("A guarded review post already exists for this pull request attempt");
  }
  if (hasPendingWriteForPr(next, latest.repository, latest.number, action.head)) {
    throw new RecordRuleError("An outstanding write blocks releasing this pull request hold");
  }
  if (next.prRecoveryDecisions?.some((item) => item.handoffId === handoff.id)) {
    throw new RecordRuleError("A recovery decision was already recorded for this handoff");
  }
  if (current) {
    if (
      (current.status !== "intended" && current.status !== "uncertain") ||
      (handoff.outcome && handoff.outcome.status !== "uncertain")
    ) {
      throw new RecordRuleError("The active pull request attempt cannot be recorded as failed");
    }
    next = recordHandoffOutcome(
      next,
      input.key,
      input.handoffId,
      {
        notStarted: true,
        ...(handoff.outcome?.exitCode !== undefined ? { exitCode: handoff.outcome.exitCode } : {}),
      },
      input.now,
    );
  } else if (latest.status !== "failed" || handoff.outcome?.status !== "failed") {
    throw new RecordRuleError("The saved pull request attempt is not a recorded failed launch");
  }
  next.recoveryHolds = (next.recoveryHolds ?? []).filter((item) =>
    item.toLowerCase() !== input.key.toLowerCase()
  );
  next.prRecoveryDecisions ??= [];
  next.prRecoveryDecisions.push({
    id: crypto.randomUUID(),
    key: latest.key,
    repository: latest.repository,
    number: latest.number,
    handoffId: handoff.id,
    coordinatorSessionId: next.coordinator.sessionId,
    coordinatorGeneration: next.coordinator.generation,
    decision: input.unusedRepairRelease ? "unused-repair-released" : "failed-launch-cleared",
    reason: input.reason.trim() || prestartRefusalReason(latest)!,
    head: action.head,
    ...(input.unusedRepairRelease ? { observedHead: input.unusedRepairRelease.observedHead } : {}),
    baseBranch: action.baseBranch,
    baseTip: action.baseTip,
    ...(input.unusedRepairRelease
      ? { observedBaseTip: input.unusedRepairRelease.observedBaseTip }
      : {}),
    recordedAt: input.now,
  });
  return next;
}

export interface AssignmentProgress {
  worktree?: string;
  worktreeDigest?: string;
  pullRequest?: { number: number; review?: string; merge?: string };
}

/** Bind a freshly verified repair target to the current observed `fix-pr` handoff. */
export function setVerifiedRepairTarget(
  record: RunRecord,
  key: string,
  handoffId: string,
  target: VerifiedRepairTarget,
): RunRecord {
  const next = copy(record);
  if (
    next.status !== "active" || next.recoveryPending !== undefined ||
    next.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase())
  ) {
    throw new RecordRuleError("The run is not active or has pending recovery holds");
  }
  if (
    target.runId !== next.runId ||
    target.coordinatorSessionId !== next.coordinator.sessionId ||
    target.coordinatorGeneration !== next.coordinator.generation
  ) {
    throw new RecordRuleError(
      "The verified repair target does not match the active run and coordinator generation",
    );
  }
  const assignment = activeAssignment(next, key);
  const handoff = assignment?.handoffs.at(-1);
  const observedSession = observedRepairWorkerSession(assignment, next.coordinator);
  if (
    !assignment || assignment.skill !== "fix-pr" || !handoff || handoff.id !== handoffId ||
    !observedSession || observedSession !== target.workerSession ||
    assignment.worker.tool !== target.workerTool ||
    assignment.worker.model !== target.workerModel ||
    assignment.repository.toLowerCase() !== target.repository.toLowerCase() ||
    assignment.pullRequest?.number !== target.number ||
    !assignment.worktree
  ) {
    throw new RecordRuleError(
      "The verified repair target does not match the active observed handoff",
    );
  }
  if (
    handoff.verifiedTarget &&
    handoff.verifiedTarget.coordinatorGeneration > target.coordinatorGeneration
  ) {
    throw new RecordRuleError("A stale coordinator generation cannot overwrite a verified target");
  }
  handoff.verifiedTarget = { ...target };
  return parseRunRecord(next, next.runId);
}

/** Why a worker may not be continued now, whether its continuation is being claimed or delivered. */
export function continuationHold(record: RunRecord, assignment: Assignment): string | undefined {
  const { key, worker } = assignment;
  const allowances = assignmentAllowances(assignment, routedReviewer(record, assignment));
  if (hasBlockingQuestion(record, key, allowances)) return `${key} has a pending question`;
  if (workerRestriction(assignment)) {
    return `${key} requires inspection of the blocked tool and its permissions`;
  }
  const limited = record.usageLimits?.some((limit) =>
    limit.assignment.toLowerCase() === key.toLowerCase() && !limit.resolvedAt &&
    limit.tool === worker.tool && limit.model === worker.model &&
    limit.sessionRef === worker.sessionRef
  );
  return limited ? `${key} has an unresolved usage limit` : undefined;
}

/**
 * Every continuation the next one would replace, so its reservation evidence is never lost. An
 * older one that saved no reservation keeps the one inferred for it.
 */
export function priorContinuationReservations(assignment: Assignment): SettledContinuation[] {
  const settled = assignment.settledContinuations ?? [];
  const known = new Set(settled.map((item) => item.id));
  return [
    ...settled,
    ...(assignment.previousContinuations ?? []).filter((item) => !known.has(item.id)).map((
      item,
    ) => ({
      id: item.id,
      attempted: item.outcome?.attempted !== false,
      allowanceReservation: attemptReservation(
        { ...assignment, continuation: item },
        "continuation",
      ),
    })),
  ];
}

function settledContinuations(assignment: Assignment): SettledContinuation[] {
  const previous = assignment.continuation;
  return [
    ...priorContinuationReservations(assignment),
    ...(previous
      ? [{
        id: previous.id,
        attempted: previous.outcome?.attempted !== false,
        allowanceReservation: attemptReservation(assignment, "continuation"),
      }]
      : []),
  ];
}

/** Record a continuation intent before resuming the already verified session. */
export function beginContinuation(
  record: RunRecord,
  key: string,
  id: string,
  now: string,
  meta?: {
    terminalOrigin?: TerminalOrigin;
    allowanceReservation?: AllowanceReservation;
    predecessorId?: string;
  },
): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, key);
  if (!assignment || assignment.status !== "dispatched" || !assignment.worker.sessionRef) {
    throw new RecordRuleError(`${key} has no verified active session`);
  }
  if (assignment.continuation && assignment.continuation.outcome?.status !== "observed") {
    throw new RecordRuleError(`${key} already has an unresolved continuation`);
  }
  const previous = assignment.continuation;
  if (previous?.askObstacle && previous.outcome?.attempted && !previous.outcome.obstacleReviewed) {
    throw new RecordRuleError(`${key} requires review of the worker's obstacle response`);
  }
  const prior = assignment.continuation
    ? assignment.continuation.outcome?.turnStatus
    : assignment.handoffs.at(-1)?.outcome?.turnStatus;
  if (prior !== "finished" && prior !== "blocked") {
    throw new RecordRuleError(`${key} has no verified finished or blocked prior turn`);
  }
  const hold = continuationHold(next, assignment);
  if (hold) throw new RecordRuleError(hold);
  if (!id.trim()) throw new RecordRuleError("A continuation needs an id");
  const heldReservation = previous?.allowanceReservation ??
    assignment.handoffs.at(-1)?.allowanceReservation;

  const settled = settledContinuations(assignment);
  if (settled.some((item) => item.id === id)) {
    throw new RecordRuleError("A continuation needs a new id");
  }
  const priorPrompted = previous?.outcome?.obstacleReviewed
    ? false
    : previous?.outcome?.attempted
    ? true
    : previous?.priorPrompted ?? false;
  const priorObservableChange = previous?.outcome?.attempted
    ? previous.outcome.observableChange
    : previous?.priorObservableChange;
  if (priorPrompted && priorObservableChange === undefined) {
    throw new RecordRuleError(`${key} has unreadable progress evidence`);
  }
  const decision = decideContinuation({
    state: "paused",
    sessionRef: assignment.worker.sessionRef,
    authorizedWorkRemains: true,
    madeProgress: priorObservableChange ?? true,
    previousPromptWithoutProgress: priorPrompted,
  });
  if (decision.action !== "continue" && decision.action !== "ask-obstacle") {
    throw new RecordRuleError(`${key} cannot continue`);
  }
  if (previous) {
    assignment.previousContinuations ??= [];
    assignment.previousContinuations.push(previous);
  }
  if (settled.length) assignment.settledContinuations = settled;
  assignment.continuation = {
    id,
    intendedAt: now,
    ...(meta?.predecessorId ? { predecessorId: meta.predecessorId } : {}),
    coordinatorGeneration: record.coordinator.generation,
    ...(meta?.terminalOrigin ? { terminalOrigin: { ...meta.terminalOrigin } } : {}),
    ...(heldReservation ? { heldReservation: structuredClone(heldReservation) } : {}),
    ...(meta?.allowanceReservation
      ? { allowanceReservation: freshReservation(meta.allowanceReservation) }
      : {}),
    priorTurnStatus: prior,
    priorPrompted,
    priorObservableChange,
    askObstacle: decision.action === "ask-obstacle",
  };
  bindClaim(next, key);
  return next;
}

/** Record a verified worker read once before returning the instruction to that worker. */
export function recordNativeRead(
  record: RunRecord,
  key: string,
  id: string,
  read: Omit<NativeContinuationRead, "recordedAt">,
  now: string,
): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, key);
  const continuation = assignment?.continuation;
  const native = continuation?.native;
  if (
    !assignment || assignment.status !== "dispatched" || assignment.worker.tool !== "codex" ||
    !continuation || continuation.id !== id || continuation.withdrawal || continuation.outcome ||
    !native
  ) {
    throw new RecordRuleError(`${key} has no active prepared Codex continuation ${id}`);
  }
  if (native.read) {
    throw new RecordRuleError(`${key} continuation ${id} was already read`);
  }
  if (
    native.coordinatorSessionId !== next.coordinator.sessionId ||
    continuation.coordinatorGeneration !== next.coordinator.generation
  ) {
    throw new RecordRuleError(`${key} continuation ${id} belongs to a stale coordinator`);
  }
  if (reservationReleased(continuation.allowanceReservation)) {
    throw new RecordRuleError(`${key} continuation ${id} reservation is no longer active`);
  }
  native.read = {
    turnId: read.turnId,
    recordedAt: now,
    preparationRef: read.preparationRef,
    preparationDigest: read.preparationDigest,
    followupCallId: read.followupCallId,
    followupMessageDigest: read.followupMessageDigest,
    promptDigest: read.promptDigest,
    ...(read.noticeDigest !== undefined ? { noticeDigest: read.noticeDigest } : {}),
    worktreeDigest: read.worktreeDigest,
    ...(read.repairRefsDigest !== undefined ? { repairRefsDigest: read.repairRefsDigest } : {}),
  };
  next.updatedAt = now;
  return parseRunRecord(next, next.runId);
}

/** A missing or conflicting identity leaves the continuation held for reconciliation. */
export function observeContinuation(
  record: RunRecord,
  key: string,
  id: string,
  evidence: HandoffEvidence,
  ended: boolean,
  observableChange: boolean | undefined,
  now: string,
): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, key);
  const continuation = assignment?.continuation;
  if (
    !assignment || !continuation || continuation.id !== id || continuation.withdrawal ||
    continuation.outcome?.status === "observed"
  ) {
    throw new RecordRuleError(`${key} has no unresolved continuation ${id}`);
  }
  const observedPermissionMode = evidence.observedPermissionMode ??
    continuation.outcome?.observedPermissionMode;
  const modeHold = permissionModeHold(observedPermissionMode);
  const verified = ended && !modeHold && (
    (evidence.notStarted === true && !evidence.sessionRef && !evidence.reportedModel) ||
    (evidence.sessionRef === assignment.worker.sessionRef &&
      evidence.reportedModel === assignment.worker.model &&
      (assignment.worker.tool !== "claude-code" || !!evidence.observedEffort) &&
      evidence.observedEffort !== "unknown" &&
      (!evidence.observedEffort || evidence.observedEffort === assignment.worker.effort) &&
      (!evidence.observedUltracode || evidence.observedUltracode === "unknown" ||
        (evidence.observedUltracode === "on") === assignment.worker.ultracode) &&
      (evidence.turnStatus === "finished" || evidence.turnStatus === "blocked" ||
        evidence.turnStatus === "failed"))
  );
  const refusalNote = !verified && continuation.launch?.state === "refused" &&
      continuation.launch.refusalCode
    ? `Launcher refused before delivery (${continuation.launch.refusalCode})`
    : undefined;
  continuation.outcome = {
    status: verified ? "observed" : "uncertain",
    recordedAt: now,
    attempted: !evidence.notStarted && !refusalNote,
    reason: verified
      ? "The saved worker session reported its identity after the turn"
      : modeHold ?? refusalNote ?? "Continuation outcome needs verification",
  };
  continuation.outcome.observedEffort = evidence.observedEffort ?? "unknown";
  const handoff = assignment.handoffs.at(-1)!;
  saveWorkerNotice(next, assignment, handoff, `continuation:${id}`, evidence, now);
  continuation.outcome.observedUltracode = evidence.observedUltracode ?? "unknown";
  if (observedPermissionMode) continuation.outcome.observedPermissionMode = observedPermissionMode;
  if (verified && !evidence.notStarted && observableChange !== undefined) {
    continuation.outcome.observableChange = observableChange;
  }
  if (verified) {
    if (evidence.verifiedTurn) handoff.verifiedTurn = evidence.verifiedTurn;
    continuation.outcome.turnStatus = evidence.notStarted
      ? continuation.priorTurnStatus
      : evidence.turnStatus;
  }
  return next;
}

/** Return the recorded final recovery decision for an issue continuation, if one exists. */
export function findFinalContinuationRecovery(
  record: Pick<RunRecord, "continuationRecoveryDecisions">,
  key: string,
  continuationId: string,
): ContinuationRecoveryDecision | undefined {
  return record.continuationRecoveryDecisions?.find((item) =>
    item.continuationId === continuationId &&
    item.key.toLowerCase() === key.toLowerCase() &&
    (item.decision === "refused-before-delivery" ||
      item.decision === "message-arrived-finished")
  );
}

/** Record a guarded recovery finding for an unresolved issue continuation without losing the attempt. */
export function recordContinuationRecovery(
  record: RunRecord,
  input: {
    key: string;
    continuationId: string;
    decision: ContinuationRecoveryKind;
    evidenceSource: ContinuationEvidenceSource;
    reason: string;
    now: string;
    clearHold?: boolean;
    finished?: {
      turnStatus: "finished" | "blocked" | "failed";
      observableChange: boolean;
      observedEffort: string;
      observedUltracode: "on" | "off" | "unknown";
      worktreeDigest: string;
    };
    reserveSuccessor?: {
      successorId: string;
      terminalOrigin?: TerminalOrigin;
      allowanceReservation?: AllowanceReservation;
    };
  },
): RunRecord {
  let next = copy(record);
  const assignment = activeAssignment(next, input.key);
  const continuation = assignment?.continuation;
  if (
    !assignment || assignment.status !== "dispatched" || assignment.skill !== "work-issue" ||
    assignment.targetKind === "pr" || !continuation || continuation.id !== input.continuationId ||
    continuation.outcome?.status === "observed"
  ) {
    throw new RecordRuleError(
      `${input.key} has no unresolved issue continuation ${input.continuationId}`,
    );
  }
  if (!input.reason.trim()) throw new RecordRuleError("A recovery decision needs a reason");
  const priorFinal = findFinalContinuationRecovery(next, input.key, input.continuationId);
  if (priorFinal) {
    throw new RecordRuleError(`Continuation ${input.continuationId} was already recovered`);
  }
  const finding: ContinuationRecoveryFinding = {
    decision: input.decision,
    evidenceSource: input.evidenceSource,
    reason: input.reason.trim(),
    recordedAt: input.now,
    coordinatorSessionId: next.coordinator.sessionId,
    coordinatorGeneration: next.coordinator.generation,
    ...(input.reserveSuccessor
      ? { successorContinuationId: input.reserveSuccessor.successorId }
      : {}),
  };
  continuation.recovery = finding;
  next.continuationRecoveryDecisions ??= [];
  next.continuationRecoveryDecisions.push({
    id: crypto.randomUUID(),
    key: assignment.key,
    continuationId: continuation.id,
    coordinatorSessionId: next.coordinator.sessionId,
    coordinatorGeneration: next.coordinator.generation,
    ...(continuation.coordinatorGeneration !== undefined
      ? { originalCoordinatorGeneration: continuation.coordinatorGeneration }
      : {}),
    decision: input.decision,
    evidenceSource: input.evidenceSource,
    reason: input.reason.trim(),
    ...(input.reserveSuccessor
      ? { successorContinuationId: input.reserveSuccessor.successorId }
      : {}),
    recordedAt: input.now,
  });
  if (input.decision === "refused-before-delivery") {
    continuation.outcome = {
      status: "observed",
      recordedAt: input.now,
      attempted: false,
      turnStatus: continuation.priorTurnStatus,
      reason: `Restored prior stopped turn: ${input.reason.trim()}`,
      observedEffort: continuation.outcome?.observedEffort ?? "unknown",
      observedUltracode: continuation.outcome?.observedUltracode ?? "unknown",
    };
    if (input.clearHold) {
      next.recoveryHolds = next.recoveryHolds?.filter((item) =>
        item.toLowerCase() !== input.key.toLowerCase()
      );
      next.recoveryReceiptHolds = next.recoveryReceiptHolds?.filter((item) =>
        item.key.toLowerCase() !== input.key.toLowerCase()
      );
    }
    if (input.reserveSuccessor) {
      next = beginContinuation(next, input.key, input.reserveSuccessor.successorId, input.now, {
        terminalOrigin: input.reserveSuccessor.terminalOrigin,
        allowanceReservation: input.reserveSuccessor.allowanceReservation,
        predecessorId: input.continuationId,
      });
    }
  } else if (input.decision === "message-arrived-finished") {
    if (!input.finished || !assignment.worktree) {
      throw new RecordRuleError(
        "Finished continuation recovery requires verified turn and checkout",
      );
    }
    const observedPermissionMode = continuation.outcome?.observedPermissionMode;
    const modeHold = permissionModeHold(observedPermissionMode);
    if (modeHold) throw new RecordRuleError(modeHold);
    continuation.outcome = {
      status: "observed",
      recordedAt: input.now,
      attempted: true,
      turnStatus: input.finished.turnStatus,
      observableChange: input.finished.observableChange,
      observedEffort: input.finished.observedEffort,
      observedUltracode: input.finished.observedUltracode,
      ...(observedPermissionMode ? { observedPermissionMode } : {}),
      reason: `Verified delivered continuation result: ${input.reason.trim()}`,
    };
    next = setAssignmentProgress(next, input.key, assignment.handoffs.at(-1)!.id, {
      worktree: assignment.worktree,
      worktreeDigest: input.finished.worktreeDigest,
    });
    if (input.clearHold) {
      next.recoveryHolds = next.recoveryHolds?.filter((item) =>
        item.toLowerCase() !== input.key.toLowerCase()
      );
      next.recoveryReceiptHolds = next.recoveryReceiptHolds?.filter((item) =>
        item.key.toLowerCase() !== input.key.toLowerCase()
      );
    }
  } else if (
    input.decision === "indeterminate" || input.decision === "message-arrived-incomplete"
  ) {
    next.recoveryHolds = [
      ...new Set([...(next.recoveryHolds ?? []), input.key].map((item) => item.toLowerCase())),
    ];
  }
  return parseRunRecord(next, next.runId);
}

/** Record the coordinator's review of the same worker's obstacle response. */
export function reviewObstacle(
  record: RunRecord,
  key: string,
  summary: string,
  id: string,
  now: string,
): RunRecord {
  const next = copy(record);
  const continuation = activeAssignment(next, key)?.continuation;
  if (
    !continuation?.askObstacle || continuation.outcome?.status !== "observed" ||
    !continuation.outcome.attempted || continuation.outcome.obstacleReviewed || !summary.trim()
  ) {
    throw new RecordRuleError(`${key} has no unreviewed obstacle response`);
  }
  continuation.outcome.obstacleReviewed = true;
  next.decisions.push({ id, summary, decidedAt: now });
  return next;
}

/** Record progress only for the latest verified handoff; terminal work remains terminal. */
export function verifiedWorktreeTurn(assignment: Assignment): string | undefined {
  if (assignment.continuation) {
    const outcome = assignment.continuation.outcome;
    if (outcome?.status !== "observed") return undefined;
    return outcome.attempted && outcome.turnStatus
      ? `continuation:${assignment.continuation.id}`
      : !outcome.attempted
      ? assignment.worktreeObservedTurn
      : undefined;
  }
  const handoff = assignment.handoffs.at(-1);
  return handoff?.outcome?.status === "dispatched" && handoff.outcome.turnStatus
    ? `handoff:${handoff.id}`
    : undefined;
}

export function setAssignmentProgress(
  record: RunRecord,
  key: string,
  handoffId: string,
  progress: AssignmentProgress,
): RunRecord {
  const next = copy(record);
  const assignment = next.assignments.findLast((item) =>
    item.key.toLowerCase() === key.toLowerCase()
  );
  if (!assignment || assignment.handoffs.at(-1)?.id !== handoffId) {
    throw new RecordRuleError(`Handoff ${handoffId} is not the latest assignment for ${key}`);
  }
  if (assignment.status !== "dispatched" && assignment.status !== "completed") {
    throw new RecordRuleError(
      `${key} is ${assignment.status}; progress requires a verified handoff`,
    );
  }
  if (
    progress.worktreeDigest !== undefined &&
    (progress.worktree === undefined || !/^[0-9a-f]{64}$/i.test(progress.worktreeDigest))
  ) {
    throw new RecordRuleError("A worktree fingerprint needs its worktree");
  }
  if (progress.worktree !== undefined) {
    assignment.worktree = progress.worktree;
    if (progress.worktreeDigest) {
      assignment.worktreeDigest = progress.worktreeDigest;
      const turn = verifiedWorktreeTurn(assignment);
      if (turn) assignment.worktreeObservedTurn = turn;
      else delete assignment.worktreeObservedTurn;
    } else {
      delete assignment.worktreeDigest;
      delete assignment.worktreeObservedTurn;
    }
  }
  if (progress.pullRequest !== undefined) {
    const { number, review, merge } = progress.pullRequest;
    if (assignment.pullRequest && assignment.pullRequest.number !== number) {
      throw new RecordRuleError(`${key} already has a different pull request`);
    }
    assignment.pullRequest = { ...assignment.pullRequest, number };
    if (review !== undefined) assignment.pullRequest.review = review;
    if (merge !== undefined) assignment.pullRequest.merge = merge;
  }
  return next;
}

/**
 * End an assignment. Only dispatched work can complete; uncertain work is verified through
 * {@link recordHandoffOutcome} first. Failing or releasing frees the assignment for a new owner.
 */
export function endAssignment(
  record: RunRecord,
  key: string,
  handoffId: string,
  status: "completed" | "failed" | "released",
  reason: string,
): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, key);
  if (!assignment) throw new RecordRuleError(`${key} has no active assignment in this run`);
  if (assignment.continuation && assignment.continuation.outcome?.status !== "observed") {
    throw new RecordRuleError(
      `${key} has an unresolved continuation; verify it before ending the assignment`,
    );
  }
  if (assignment.handoffs.at(-1)?.id !== handoffId) {
    throw new RecordRuleError(`Handoff ${handoffId} is not the current owner of ${key}`);
  }
  if (status === "completed" && assignment.status !== "dispatched") {
    throw new RecordRuleError(
      `${key} is ${assignment.status}; only verified, dispatched work can complete`,
    );
  }
  if (!reason) throw new RecordRuleError("Ending an assignment needs a reason");
  assignment.status = status;
  assignment.endedReason = reason;
  return next;
}

/**
 * What a reviewer draws on, for planning and for reservations alike. The name can be short or an
 * exact model ID. Two allowances mean that the name leaves its tool open; none, that it needs none.
 */
export function reviewerAllowances(
  reviewer: string | undefined,
  tool?: WorkerRef["tool"],
): NonNullable<Assignment["allowance"]>[] {
  const id = reviewer?.trim().toLowerCase();
  if (!id) return [];
  if (tool === "codex" || tool === "claude-code") return [tool];
  if (tool === "agy") {
    return [
      ["sonnet", "opus"].includes(modelIdentity(id) ?? "") ? "agy-claude-gpt" : "agy-gemini",
    ];
  }
  // A bare "Sonnet" names no tool, so it holds both allowances that can run it.
  if (id === "sonnet") return ["claude-code", "agy-claude-gpt"];
  // An agy ID names its tool, so it draws what an agy worker on that model draws.
  if (agyModelLabel(id, AGY_MODEL_FAMILIES)) {
    const allowance = allowanceForWorker({ tool: "agy", model: id });
    return allowance ? [allowance] : [];
  }
  const name = modelIdentity(id) ?? "";
  if (["astra", "terra", "sol", "luna"].includes(name)) return ["codex"];
  if (["opus", "sonnet", "haiku"].includes(name)) return ["claude-code"];
  if (["neon", "hydrogen", "carbon", "helium"].includes(name)) return ["agy-gemini"];
  return [];
}

/**
 * Allowances an assignment depends on. Returns `undefined` when the worker's allowance cannot
 * be identified so callers fail closed against allowance-scoped capacity questions.
 */
export function assignmentAllowances(
  assignment: Pick<Assignment, "skill" | "worker" | "allowance" | "prAction" | "issueReviewer">,
  reviewerOverride?: string,
  reviewerTool?: WorkerRef["tool"],
): NonNullable<Assignment["allowance"]>[] | undefined {
  const worker = assignment.allowance ?? allowanceForWorker(assignment.worker);
  if (!worker) return undefined;
  const result = new Set<NonNullable<Assignment["allowance"]>>([worker]);
  if (reviewerOverride) {
    for (const allowance of reviewerAllowances(reviewerOverride, reviewerTool)) {
      result.add(allowance);
    }
  }
  if (assignment.skill === "fix-pr" && !reviewerOverride) {
    const reviewer = assignment.prAction?.reviewer;
    if (reviewer) {
      for (const allowance of reviewerAllowances(reviewer, assignment.prAction?.reviewerTool)) {
        result.add(allowance);
      }
    } else {
      result.add("codex");
    }
  } else if (assignment.skill === "work-issue" && !reviewerOverride) {
    const reviewer = reviewerAllowances(assignment.issueReviewer);
    if (!reviewer.length) result.add("codex");
    for (const allowance of reviewer) result.add(allowance);
  }
  return [...result];
}

/** The reviewer chosen when a fallback or a transfer gave an assignment its latest handoff. */
export function routedReviewer(record: RunRecord, assignment: Assignment): string | undefined {
  const id = assignment.handoffs.at(-1)?.id;
  return (record.transferIntents?.find((intent) => intent.nextHandoffId === id) ??
    record.routingIntents?.find((intent) => intent.handoffId === id))?.reviewer;
}

/**
 * Spell what an attempt claimed: for which run, work, attempt, launch, worker and reviewer, and how
 * much of each allowance. It is saved apart from the reservation, so a reservation that was changed, or
 * that belongs to other work, does not match it.
 */
export function spellClaim(
  record: RunRecord,
  assignment: Assignment,
  { id, launchId, coordinatorGeneration, allowanceReservation }: {
    id: string;
    launchId?: string;
    coordinatorGeneration?: number;
    allowanceReservation?: AllowanceReservation;
  },
): string {
  const { key, worker: { tool, model, effort }, prAction, issueReviewer } = assignment;
  const { allowances = [], minimums = {} } = allowanceReservation ?? {};
  return JSON.stringify({
    run: record.runId,
    work: key.toLowerCase(),
    // A refused launch keeps its attempt, so the next one is told apart by these two.
    attempt: [id, coordinatorGeneration ?? 0, launchId ?? ""],
    worker: [tool, model, effort ?? ""],
    reviewer: routedReviewer(record, assignment) ?? prAction?.reviewer ?? issueReviewer ?? "",
    amounts: allowances.map((name) => `${name}=${minimums[name] ?? "unsized"}`).toSorted(),
  });
}

/** Save what the latest attempt of an assignment claims, whenever its reservation is written. */
export function bindClaim(record: RunRecord, key: string): void {
  const assignment = activeAssignment(record, key);
  const attempt = assignment?.continuation && !assignment.continuation.outcome
    ? assignment.continuation
    : assignment?.handoffs.at(-1);
  if (assignment && attempt?.allowanceReservation) {
    attempt.allowanceClaim = spellClaim(record, assignment, attempt);
  }
}

/** The independent reviewer this handoff still has to pay for, or `undefined` for the default. */
function plannedReviewer(
  record: RunRecord,
  assignment: Assignment,
  handoffId: string,
): { reviewer?: string; reviewerTool?: WorkerRef["tool"] } {
  const routed = record.routingIntents?.find((item) => item.handoffId === handoffId)?.reviewer;
  if (routed) return { reviewer: routed };
  const transferred = record.transferIntents?.find((item) => item.nextHandoffId === handoffId)
    ?.reviewer;
  if (transferred) return { reviewer: transferred };
  if (assignment.prAction?.reviewer) {
    return {
      reviewer: assignment.prAction.reviewer,
      reviewerTool: assignment.prAction.reviewerTool,
    };
  }
  return { reviewer: assignment.issueReviewer };
}

/**
 * The worker's own allowance. An older Antigravity model that cannot be identified could be using
 * either of that tool's allowances.
 */
function workerAllowances(assignment: Assignment): ReservationAllowance[] {
  const known = assignment.allowance ?? allowanceForWorker(assignment.worker);
  return known ? [known] : ["agy-gemini", "agy-claude-gpt"];
}

/**
 * Whose cost one reserved allowance covers. A single saved amount for a worker and reviewer on the
 * same allowance cannot be divided, so an unidentified reviewer counts as sharing the worker's.
 */
export function reservationRoles(
  record: RunRecord,
  assignment: Assignment,
  handoffId: string,
  reservation: Pick<AllowanceReservation, "allowances">,
  allowance: ReservationAllowance,
): AllowanceRole[] {
  const worker = workerAllowances(assignment);
  if (!worker.includes(allowance)) return ["reviewer"];
  if (assignment.skill === "pr-review") return ["worker"];
  const { reviewer, reviewerTool } = plannedReviewer(record, assignment, handoffId);
  const pays = reviewer === undefined
    ? ["codex" as const]
    : reviewerAllowances(reviewer, reviewerTool);
  return pays.length === 0 || pays.includes(allowance) ||
      !reservation.allowances.some((item) => !worker.includes(item))
    ? ["worker", "reviewer"]
    : ["worker"];
}

/** Allowances an older attempt without a saved reservation may still spend. */
export function inferredAllowances(assignment: Assignment): ReservationAllowance[] {
  const result = new Set<ReservationAllowance>([
    ...workerAllowances(assignment),
    ...(assignmentAllowances(assignment) ?? []),
  ]);
  if (assignment.skill !== "pr-review") {
    const reviewer = assignment.prAction?.reviewer ?? assignment.issueReviewer;
    const reviewerLower = reviewer?.toLowerCase();
    const pays = reviewerAllowances(reviewer, assignment.prAction?.reviewerTool);
    if (
      reviewerLower === undefined ||
      (pays.length === 0 &&
        ["astra", "terra", "sol", "luna"].some((label) => reviewerLower.includes(label)))
    ) result.add("codex");
    for (const allowance of pays) result.add(allowance);
  }
  return [...result];
}

/** True once any share was released: that attempt can no longer launch on this reservation. */
export function reservationReleased(reservation: AllowanceReservation | undefined): boolean {
  return !!reservation && (reservation.releasedAt !== undefined || !!reservation.releases?.length);
}

function requireLaunchReservation(handoff: Handoff | undefined): void {
  if (reservationReleased(handoff?.allowanceReservation)) {
    throw new RecordRuleError("The saved allowance reservation was already released");
  }
}

/**
 * Settle a reservation when its turn ends. A reservation with separately released shares keeps the
 * shares that decision preserved.
 */
export function releaseEndedReservation(
  reservation: AllowanceReservation | undefined,
  now: string,
): void {
  if (reservation && !reservationReleased(reservation)) reservation.releasedAt = now;
}

export interface AllowanceReleaseRequest {
  runId: string;
  coordinatorSessionId: string;
  coordinatorGeneration: number;
  key: string;
  handoffId: string;
  /**
   * Names the current or an earlier continuation when its own reservation is released; absent for
   * the original turn.
   */
  continuationId?: string;
  worker: Pick<WorkerRef, "tool" | "model" | "sessionRef">;
  worktree?: string;
  /** The exact shares, roles and amounts the decision covers. */
  shares: Array<{ allowance: ReservationAllowance; roles: AllowanceRole[]; amount?: number }>;
  basis: AllowanceReleaseBasis;
  reason: string;
  evidence: string;
  authorization?: string;
}

/** The reservation of an attempt, reconstructed when its older record never saved one. */
export function attemptReservation(
  assignment: Assignment,
  attempt: "original" | "continuation",
): AllowanceReservation {
  const handoff = assignment.handoffs.at(-1)!;
  const saved = attempt === "original"
    ? handoff.allowanceReservation
    : assignment.continuation!.allowanceReservation;
  if (saved) return saved;
  const earlier = handoff.allowanceReservation;
  return {
    allowances: inferredAllowances(assignment),
    // An older continuation kept spending the original turn's still-reserved amounts.
    ...(attempt === "continuation" && earlier && !reservationReleased(earlier)
      ? {
        allowances: [...earlier.allowances],
        ...(earlier.minimums ? { minimums: { ...earlier.minimums } } : {}),
      }
      : {}),
    reservedAt: attempt === "original" ? handoff.intendedAt : assignment.continuation!.intendedAt,
    inferred: true,
  };
}

/**
 * Release exact shares of one attempt's reservation and close the attempt to further launches on
 * it. Serves the owner's automatic decision and Josh's authorized one. The caller establishes the
 * evidence under the ownership and run locks; this refuses any request that does not match the
 * current record. Ownership, holds, questions and possible writes stay as they are.
 */
export function releaseAllowanceShares(
  record: RunRecord,
  request: AllowanceReleaseRequest,
  now: string,
): RunRecord {
  if (
    request.runId !== record.runId || record.status === "complete" ||
    request.coordinatorSessionId !== record.coordinator.sessionId ||
    request.coordinatorGeneration !== record.coordinator.generation
  ) {
    throw new RecordRuleError("The release does not come from the run's current coordinator");
  }
  const next = copy(record);
  const assignment = activeAssignment(next, request.key);
  const handoff = assignment?.handoffs.at(-1);
  if (!assignment || !handoff || handoff.id !== request.handoffId) {
    throw new RecordRuleError(`Handoff ${request.handoffId} no longer holds ${request.key}`);
  }
  const session = assignment.worker.sessionRef ?? handoff.started?.sessionRef ??
    handoff.outcome?.sessionRef;
  if (
    request.worker.tool !== assignment.worker.tool ||
    request.worker.model !== assignment.worker.model ||
    request.worker.sessionRef !== session || request.worktree !== assignment.worktree
  ) {
    throw new RecordRuleError("The release does not match the assigned worker and checkout");
  }
  const continuation = assignment.continuation;
  const original = request.continuationId === undefined;
  const settled = original
    ? undefined
    : assignment.settledContinuations?.find((item) => item.id === request.continuationId);
  if (!original && !settled && continuation?.id !== request.continuationId) {
    throw new RecordRuleError("The release does not match the current continuation");
  }
  if (
    original && continuation && continuation.outcome?.status !== "observed" &&
    !continuation.allowanceReservation
  ) {
    throw new RecordRuleError("An unresolved continuation still depends on this reservation");
  }
  const mayHaveStarted = original
    ? !!session || !!handoff.outcome?.turnStatus || !!handoff.outcome?.reportedModel ||
      assignment.prAction?.launchConsumed === true
    : (settled?.attempted ?? continuation!.outcome?.attempted) === true;
  if (request.basis === "launch-refused" && mayHaveStarted) {
    throw new RecordRuleError("A launch that may have started was not refused");
  }
  if (request.basis === "turn-ended" && !session) {
    throw new RecordRuleError("An ended turn needs its worker session");
  }
  const reservation = settled?.allowanceReservation ??
    attemptReservation(assignment, original ? "original" : "continuation");
  if (reservation.releasedAt !== undefined) {
    throw new RecordRuleError("The reservation was already released");
  }
  if (request.shares.length === 0) throw new RecordRuleError("A release needs a selected share");
  const releases = [...(reservation.releases ?? [])];
  for (const share of request.shares) {
    if (
      !reservation.allowances.includes(share.allowance) ||
      releases.some((item) => item.allowance === share.allowance)
    ) {
      throw new RecordRuleError(`The ${share.allowance} share is not reserved or already released`);
    }
    if (share.amount !== reservation.minimums?.[share.allowance]) {
      throw new RecordRuleError(`The ${share.allowance} amount differs from the reservation`);
    }
    const roles = reservationRoles(next, assignment, handoff.id, reservation, share.allowance);
    if ([...share.roles].sort().join() !== [...roles].sort().join()) {
      throw new RecordRuleError(
        `The ${share.allowance} amount covers the ${roles.join(" and ")}; release exactly that`,
      );
    }
    releases.push({
      allowance: share.allowance,
      roles,
      ...(share.amount !== undefined ? { amount: share.amount } : {}),
      releasedAt: now,
      basis: request.basis,
      reason: request.reason,
      evidence: request.evidence,
      decidedBy: {
        sessionId: request.coordinatorSessionId,
        coordinatorGeneration: request.coordinatorGeneration,
      },
      ...(request.authorization !== undefined ? { authorization: request.authorization } : {}),
    });
  }
  delete reservation.activityUnverified;
  (original ? handoff : settled ?? continuation!).allowanceReservation = {
    ...reservation,
    releases,
  };
  if (settled) {
    const archived = assignment.previousContinuations?.find((item) => item.id === settled.id);
    if (archived) archived.allowanceReservation = settled.allowanceReservation;
  }
  try {
    return parseRunRecord(next, next.runId);
  } catch (error) {
    throw new RecordRuleError(`The release is invalid: ${(error as Error).message}`);
  }
}

type AllowanceFilter =
  | Assignment["allowance"]
  | readonly NonNullable<Assignment["allowance"]>[];

export function blocksAssignmentQuestion(
  question: PendingQuestion,
  key: string,
  allowance?: AllowanceFilter,
  /** The pull request an issue assignment works on, when it has one. */
  pullRequest?: { repository: string; number: number },
): boolean {
  if (question.answer) return false;
  if (question.assignment) {
    return question.assignment.toLowerCase() === key.toLowerCase();
  }
  if (question.holds === "pull-request" && question.pullRequest) {
    const { repository, number } = question.pullRequest;
    return assignmentKey(repository, number, "pr").toLowerCase() === key.toLowerCase() ||
      pullRequest?.number === number &&
        pullRequest.repository.toLowerCase() === repository.toLowerCase();
  }
  if (question.allowance) {
    if (allowance === undefined) return true;
    const relevant = Array.isArray(allowance) ? allowance : [allowance];
    return relevant.includes(question.allowance);
  }
  return true;
}

/** Whether a question stops new work on this key: planning, reserving, launching or resuming it. */
export function hasBlockingQuestion(
  record: Pick<RunRecord, "pendingQuestions"> & Partial<Pick<RunRecord, "assignments">>,
  key: string,
  allowance?: AllowanceFilter,
): boolean {
  const owner = record.assignments?.findLast((item) =>
    item.key.toLowerCase() === key.toLowerCase()
  );
  const pullRequest = owner?.pullRequest &&
    { repository: owner.repository, number: owner.pullRequest.number };
  return record.pendingQuestions.some((question) =>
    blocksAssignmentQuestion(question, key, allowance, pullRequest)
  );
}

/**
 * Whether a question stops work that is already running. Questions about a pull request or the whole
 * run hold only what starts later, so a running worker can still publish and finish.
 */
export function blocksRunningWork(
  record: Pick<RunRecord, "pendingQuestions">,
  key: string,
  allowance?: AllowanceFilter,
  /** A question whose own command makes this check. */
  exceptId?: string,
): boolean {
  return record.pendingQuestions.some((question) =>
    question.id !== exceptId && !!(question.assignment || question.allowance) &&
    blocksAssignmentQuestion(question, key, allowance)
  );
}

const pullRequestName = ({ repository, number }: { repository: string; number: number }) =>
  `${repository}#${number}`;

/** What a saved question holds, in the words of the `ask` and `answer` commands. */
export function questionHold(question: PendingQuestion): string {
  if (question.assignment) return question.assignment;
  if (question.holds === "pull-request" && question.pullRequest) {
    return `--pr ${pullRequestName(question.pullRequest)}`;
  }
  return question.allowance ? `${question.allowance} capacity` : "--whole-run";
}

/** One of this run's pull requests, whatever its state. The run's own handoffs prove nothing. */
function runPullRequest(
  record: RunRecord,
  { repository, number }: { repository: string; number: number },
): { repository: string; number: number } | undefined {
  const queue = record.reviewQueue as
    | { issueLinks?: { repository: string; number: number }[] }
    | undefined;
  const known = record.scope.kind === "prs"
    ? record.pullRequests?.map((item) => item.pullRequest) ?? []
    : [
      ...queue?.issueLinks ?? [],
      ...record.assignments.flatMap((item) =>
        item.targetKind !== "pr" && item.pullRequest
          ? [{ repository: item.repository, number: item.pullRequest.number }]
          : []
      ),
    ];
  const match = known.find((item) =>
    item.number === number && item.repository.toLowerCase() === repository.toLowerCase()
  );
  return match && { repository: match.repository, number };
}

/** The pull request a new question is about, from its review or repair assignment or the caller. */
export function questionPullRequest(
  record: RunRecord,
  question: Omit<PendingQuestion, "answer">,
): PendingQuestion["pullRequest"] {
  if (!question.assignment) {
    return question.pullRequest &&
      (runPullRequest(record, question.pullRequest) ?? question.pullRequest);
  }
  const assignment = activeAssignment(record, question.assignment);
  return assignment?.pullRequest && ["fix-pr", "pr-review"].includes(assignment.skill)
    ? { repository: assignment.repository, number: assignment.pullRequest.number }
    : undefined;
}

/** Refuse a question that does not say what it holds or names a pull request outside this run. */
function checkQuestionHold(record: RunRecord, question: Omit<PendingQuestion, "answer">): void {
  const { assignment, allowance, holds, pullRequest } = question;
  if ([assignment, allowance, holds].filter((item) => item !== undefined).length !== 1) {
    throw new RecordRuleError(
      "Say what the question holds: one assignment, one pull request or the whole run",
    );
  }
  if (assignment !== undefined) {
    if (activeAssignment(record, assignment)?.key !== assignment) {
      throw new RecordRuleError(
        `${assignment} is not an active assignment; name one, or a pull request with --pr`,
      );
    }
    return;
  }
  if (allowance !== undefined) return;
  if (pullRequest === undefined || (holds === "pull-request" && !pullRequest)) {
    throw new RecordRuleError(
      holds === "run"
        ? "Say which pull request the question is about, or that there is none"
        : "Name the pull request that the question holds",
    );
  }
  if (pullRequest && !runPullRequest(record, pullRequest)) {
    throw new RecordRuleError(
      `${
        pullRequestName(pullRequest)
      } is not one of this run's pull requests; refresh the queue or name one that is`,
    );
  }
}

export function addPendingQuestion(
  record: RunRecord,
  question: Omit<PendingQuestion, "answer">,
): RunRecord {
  checkQuestionHold(record, question);
  if (
    record.pendingQuestions.some((item) => item.id === question.id) ||
    record.assignments.some((item) =>
      item.handoffs.some((attempt) => attempt.notices?.some((notice) => notice.id === question.id))
    )
  ) {
    throw new RecordRuleError(`Question ${question.id} is already recorded`);
  }
  if (question.repairPush) {
    const rp = question.repairPush;
    if (question.allowance !== undefined) {
      throw new RecordRuleError("A repair force-push question cannot carry an allowance");
    }
    if (rp.runId !== record.runId || rp.assignment !== question.assignment) {
      throw new RecordRuleError("Repair force-push binding does not match the run or assignment");
    }
    if (
      !REPOSITORY_RE.test(rp.repository) ||
      rp.repository.split("/").some((part) => part === "." || part === "..") ||
      !Number.isSafeInteger(rp.pullRequest) || rp.pullRequest < 1 ||
      !Number.isSafeInteger(rp.coordinatorGeneration) || rp.coordinatorGeneration < 1 ||
      !rp.coordinatorSessionId.trim() || !rp.handoffId.trim() ||
      !rp.branch.trim() || rp.branch === "dev" || rp.branch === "main" || /^[+-]/.test(rp.branch) ||
      ![rp.localCommit, rp.remoteCommit, rp.baseCommit].every((sha) =>
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)
      )
    ) {
      throw new RecordRuleError("Repair force-push binding is incomplete or invalid");
    }
  }
  const next = copy(record), pullRequest = questionPullRequest(record, question);
  next.pendingQuestions.push({
    id: question.id,
    text: question.text,
    from: question.from,
    ...(question.assignment ? { assignment: question.assignment } : {}),
    ...(question.holds ? { holds: question.holds } : {}),
    ...(pullRequest !== undefined ? { pullRequest } : {}),
    ...(question.allowance ? { allowance: question.allowance } : {}),
    ...(question.repairPush ? { repairPush: { ...question.repairPush } } : {}),
    askedAt: question.askedAt,
    ...(question.savedAt ? { savedAt: question.savedAt } : {}),
  });
  return next;
}

/** Save a verified provider limit without carrying billing or extra-usage details. */
export function addUsageLimit(record: RunRecord, limit: UsageLimit): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, limit.assignment);
  if (
    !assignment || assignment.worker.tool !== limit.tool ||
    assignment.worker.model !== limit.model ||
    assignment.worker.sessionRef !== limit.sessionRef
  ) throw new RecordRuleError("Usage limit does not match a verified worker");
  next.usageLimits ??= [];
  if (
    next.usageLimits.some((item) =>
      item.assignment.toLowerCase() === limit.assignment.toLowerCase() && !item.resolvedAt &&
      item.tool === limit.tool && item.model === limit.model && item.sessionRef === limit.sessionRef
    )
  ) return next;
  next.usageLimits.push({ ...limit });
  return next;
}

/** A routing intent binds one pending label edit to an existing owned handoff. */
export function addRoutingIntent(record: RunRecord, intent: RoutingIntent): RunRecord {
  const next = copy(record);
  const assignment = activeAssignment(next, intent.assignment);
  if (
    !assignment || assignment.status !== "intended" ||
    assignment.handoffs.at(-1)?.id !== intent.handoffId || intent.status !== "intended"
  ) {
    throw new RecordRuleError("Routing intent does not match the owned handoff");
  }
  next.routingIntents ??= [];
  if (
    next.routingIntents.some((item) => item.id === intent.id || item.handoffId === intent.handoffId)
  ) {
    throw new RecordRuleError("Routing intent already exists");
  }
  next.routingIntents.push({ ...intent });
  // From here on the route names the reviewer, so the claim does too.
  bindClaim(next, intent.assignment);
  return next;
}

export function verifyRoutingIntent(record: RunRecord, id: string): RunRecord {
  const next = copy(record);
  const intent = next.routingIntents?.find((item) => item.id === id);
  const assignment = intent && activeAssignment(next, intent.assignment);
  if (
    !intent || intent.status !== "intended" || !assignment || assignment.status !== "intended" ||
    assignment.handoffs.at(-1)?.id !== intent.handoffId
  ) throw new RecordRuleError("Routing intent is no longer current");
  intent.status = "verified";
  return next;
}

/** Reserve the verified route once before returning a native handoff or starting a CLI. */
export function launchRoutingIntent(record: RunRecord, id: string): RunRecord {
  const next = copy(record);
  const intent = next.routingIntents?.find((item) => item.id === id);
  const assignment = intent && activeAssignment(next, intent.assignment);
  if (
    !intent || intent.status !== "verified" || !assignment || assignment.status !== "intended" ||
    assignment.handoffs.at(-1)?.id !== intent.handoffId
  ) throw new RecordRuleError("Verified route is no longer available");
  requireLaunchReservation(assignment.handoffs.at(-1));
  intent.status = "launching";
  return next;
}

/** Move ownership atomically while keeping the previous assignment in run history. */
export function addTransferIntent(
  record: RunRecord,
  request: HandoffRequest,
  intent: TransferIntent,
  now: string,
): RunRecord {
  const previous = activeAssignment(record, intent.assignment);
  if (previous && workerRestriction(previous)) {
    throw new RecordRuleError("Inspect the worker's blocked action before changing tools");
  }
  if (
    !previous || previous.status !== "dispatched" ||
    previous.handoffs.at(-1)?.id !== intent.previousHandoffId ||
    previous.worker.sessionRef !== intent.previousSession ||
    previous.worktree !== intent.worktree ||
    previous.pullRequest?.number !== intent.pullRequest || intent.status !== "intended" ||
    assignmentKey(request.repository, request.number, request.targetKind).toLowerCase() !==
      intent.assignment.toLowerCase() ||
    request.targetKind !== previous.targetKind ||
    request.skill !== previous.skill ||
    !record.assignments.some((item) =>
      item.key.toLowerCase() === intent.assignment.toLowerCase() &&
      item.worker.model === intent.originalModel
    )
  ) {
    throw new RecordRuleError("Transfer does not match the verified current assignment");
  }
  if (previous.targetKind === "pr") {
    const before = previous.prAction, after = request.prAction;
    if (
      !before || !after || request.pullRequest?.number !== previous.pullRequest?.number ||
      after.head !== before.head ||
      after.baseTip !== (intent.repairReassignment ? intent.baseCommit : before.baseTip) ||
      after.headBranch !== before.headBranch || after.baseBranch !== before.baseBranch ||
      after.worktree !== before.worktree || after.worktreeDigest !== intent.worktreeDigest ||
      after.action !== before.action ||
      after.reviewer !== (intent.repairReassignment ? before.reviewer : intent.reviewer) ||
      after.launchConsumed !== undefined
    ) {
      throw new RecordRuleError("Transfer PR action does not match the verified repair");
    }
  }
  const explicitRepair = record.scope.kind === "prs" && !!intent.repairReassignment &&
    intent.originalModel === "gpt-6-luna" && intent.previousLabel === "Luna" &&
    intent.workerLabel === "Terra" && previous.worker.tool === "codex" &&
    previous.worker.model === "gpt-6-luna" && previous.targetKind === "pr" &&
    previous.skill === "fix-pr" && previous.prAction?.action === "repair-base" &&
    previous.prAction.linkedIssues === undefined && request.prAction?.linkedIssues === undefined &&
    previous.prAction.reviewer.toLowerCase() === "astra" &&
    intent.reviewer.toLowerCase() === "astra" && request.worker.tool === "codex" &&
    request.worker.model === "gpt-6.1-terra" && request.worker.effort === "xhigh";
  const opusFallback = !intent.repairReassignment &&
    ["claude-opus-5-5", "claude-opus-5-6"].includes(intent.originalModel) &&
    (previous.worker.tool === "claude-code"
      ? previous.worker.model === intent.originalModel
      : previous.worker.tool === "agy" && previous.worker.model === "gemini-4-neon-high" &&
        record.transferIntents?.filter((prior) =>
            prior.assignment.toLowerCase() === intent.assignment.toLowerCase() &&
            prior.nextHandoffId === previous.handoffs[0]?.id && prior.status === "completed" &&
            prior.originalModel === intent.originalModel
          ).length === 1);
  if (
    (!explicitRepair && !opusFallback) ||
    previous.worker.model === request.worker.model ||
    !((request.worker.tool === "agy" && request.worker.model === "gemini-4-neon-high" &&
      request.worker.effort === "high") ||
      (request.worker.tool === "codex" && request.worker.model === "gpt-6.1-terra" &&
        request.worker.effort === "xhigh")) ||
    (previous.continuation?.askObstacle && !previous.continuation.outcome?.obstacleReviewed)
  ) {
    throw new RecordRuleError("Transfer is outside an approved reassignment or Opus fallback");
  }
  if (
    hasBlockingQuestion(
      record,
      intent.assignment,
      assignmentAllowances(
        { skill: request.skill, worker: request.worker, prAction: request.prAction },
        intent.reviewer,
      ),
    )
  ) {
    throw new RecordRuleError("A pending question prevents transfer");
  }
  if (
    record.transferIntents?.some((item) =>
      item.assignment.toLowerCase() === intent.assignment.toLowerCase() &&
      item.status !== "completed"
    )
  ) {
    throw new RecordRuleError("An earlier transfer remains unresolved");
  }
  const lastTurn = previous.continuation
    ? previous.continuation.outcome?.turnStatus
    : previous.handoffs.at(-1)?.outcome?.turnStatus;
  if (
    !lastTurn || (previous.continuation && previous.continuation.outcome?.status !== "observed")
  ) {
    throw new RecordRuleError("The previous worker turn is unresolved");
  }
  const claims = explicitRepair ? consumedCheckouts(record, previous) : [];
  if (explicitRepair && (claims.length !== 1 || !/^[0-9a-f]{40}$/i.test(intent.baseCommit))) {
    throw new RecordRuleError("The reassigned repair checkout is unverified");
  }
  const released = endAssignment(
    record,
    intent.assignment,
    intent.previousHandoffId,
    "released",
    explicitRepair
      ? "Reassigned at the operator's request"
      : "Transferred after a verified usage interruption",
  );
  const next = addHandoffIntent(released, request, intent.nextHandoffId, now);
  const current = activeAssignment(next, intent.assignment)!;
  current.worktree = previous.worktree;
  if (previous.pullRequest) current.pullRequest = { ...previous.pullRequest };
  if (explicitRepair && current.pullRequest) {
    current.pullRequest.baseBranch = request.prAction!.baseBranch;
    current.pullRequest.baseTip = intent.baseCommit;
    if (claims[0].baseTip !== intent.baseCommit) {
      next.repairCheckouts!.push({
        ...claims[0],
        id: crypto.randomUUID(),
        baseTip: intent.baseCommit,
      });
    }
    const tracked = next.pullRequests?.find((item) =>
      item.pullRequest.repository.toLowerCase() === current.repository.toLowerCase() &&
      item.pullRequest.number === current.pullRequest!.number
    );
    if (tracked) {
      if (
        tracked.pullRequest.state !== "open" ||
        tracked.pullRequest.head !== request.prAction!.head ||
        tracked.pullRequest.baseBranch !== request.prAction!.baseBranch
      ) {
        throw new RecordRuleError("The tracked pull request changed during reassignment");
      }
      tracked.baseTip = intent.baseCommit;
      delete tracked.obstacle;
      delete tracked.approval;
    }
  }
  next.transferIntents ??= [];
  if (next.transferIntents.some((item) => item.id === intent.id)) {
    throw new RecordRuleError("Transfer id already exists");
  }
  next.transferIntents.push({ ...intent });
  bindClaim(next, intent.assignment);
  return next;
}

export function advanceTransfer(
  record: RunRecord,
  id: string,
  from: "intended" | "verified" | "launching",
  to: "verified" | "launching" | "completed",
): RunRecord {
  const next = copy(record);
  const intent = next.transferIntents?.find((item) => item.id === id);
  const assignment = intent && activeAssignment(next, intent.assignment);
  if (
    !intent || intent.status !== from || !assignment ||
    assignment.handoffs.at(-1)?.id !== intent.nextHandoffId ||
    (to === "completed" ? assignment.status !== "dispatched" : assignment.status !== "intended") ||
    !((from === "intended" && to === "verified") || (from === "verified" && to === "launching") ||
      (from === "launching" && to === "completed"))
  ) {
    throw new RecordRuleError("Transfer transition is not current");
  }
  if (to === "launching") requireLaunchReservation(assignment.handoffs.at(-1));
  intent.status = to;
  return next;
}

/** Caller must prove forward ancestry and recheck all transfer evidence under the ownership lock. */
export function advanceReassignmentBase(record: RunRecord, id: string, tip: string): RunRecord {
  const next = copy(record);
  const intent = next.transferIntents?.find((item) => item.id === id);
  const assignment = intent && activeAssignment(next, intent.assignment);
  const action = assignment?.prAction;
  if (
    !intent?.repairReassignment || !["intended", "verified"].includes(intent.status) ||
    !assignment || assignment.status !== "intended" ||
    assignment.handoffs.at(-1)?.id !== intent.nextHandoffId ||
    !assignment.pullRequest || !action || action.baseTip !== transferBase(intent) ||
    !/^[0-9a-f]{40}$/.test(tip) || tip === action.baseTip ||
    (intent.baseHistory ?? [intent.baseCommit]).includes(tip)
  ) throw new RecordRuleError("The reassignment base cannot be advanced");
  const claims = consumedCheckouts(next, assignment, "any");
  if (
    claims.length !== 1 || next.repairCheckouts?.some((claim) =>
      claim.status === "consumed" &&
      claim.repository.toLowerCase() === assignment.repository.toLowerCase() &&
      claim.number === assignment.pullRequest!.number && claim.path === action.worktree &&
      claim.head === action.head && claim.baseBranch === action.baseBranch && claim.baseTip === tip
    )
  ) throw new RecordRuleError("The reassignment checkout claim is ambiguous");
  next.repairCheckouts!.push({ ...claims[0], id: crypto.randomUUID(), baseTip: tip });
  action.baseTip = tip;
  assignment.pullRequest.baseTip = tip;
  const tracked = next.pullRequests?.find((item) =>
    item.pullRequest.repository.toLowerCase() === assignment.repository.toLowerCase() &&
    item.pullRequest.number === assignment.pullRequest!.number
  );
  if (tracked) {
    if (
      tracked.pullRequest.state !== "open" || tracked.pullRequest.head !== action.head ||
      tracked.pullRequest.baseBranch !== action.baseBranch ||
      ![transferBase(intent), tip].includes(tracked.baseTip ?? "")
    ) {
      throw new RecordRuleError("The tracked pull request changed during base recovery");
    }
    tracked.baseTip = tip;
    delete tracked.obstacle;
    delete tracked.approval;
  }
  intent.baseHistory = [...(intent.baseHistory ?? [intent.baseCommit]), tip];
  return next;
}

/** A caller must check fresh capacity before invoking this transition. */
export function resolveUsageLimit(record: RunRecord, id: string, now: string): RunRecord {
  const next = copy(record);
  const limit = next.usageLimits?.find((item) => item.id === id);
  if (!limit || limit.resolvedAt) {
    throw new RecordRuleError("Usage limit is missing or already resolved");
  }
  limit.resolvedAt = now;
  return next;
}

/** Whether two reply references identify the exact same message in the same tool and session. */
export function sameReplyRef(a: ReplyRef | undefined, b: ReplyRef | undefined): boolean {
  if (!a || !b) return false;
  return a.tool === b.tool && a.sessionId === b.sessionId && a.messageId === b.messageId;
}

/** Record Josh's answer as the coordinator received it. Nothing a worker sends is an answer. */
export function answerQuestion(
  record: RunRecord,
  id: string,
  answer: string,
  now: string,
  reply?: ReplyRef,
  /** The coordinator's reading of words that pick none of the choices. */
  read: Pick<NonNullable<PendingQuestion["answer"]>, "reading" | "direction"> = {},
): RunRecord {
  const next = copy(record);
  const question = next.pendingQuestions.find((item) => item.id === id);
  if (!question) throw new RecordRuleError(`No pending question ${id}`);
  if (question.answer) throw new RecordRuleError(`Question ${id} is already answered`);
  if (reply) {
    const sent = Date.parse(reply.timestamp);
    if (!(sent >= Date.parse(question.askedAt))) {
      throw new RecordRuleError(`That reply was sent before question ${id} was asked`);
    }
    if (repliedElsewhere(next.pendingQuestions, id, reply).settled.length) {
      throw new RecordRuleError("That reply already answered another question");
    }
  }
  question.answer = { text: answer, answeredAt: now, ...(reply ? { reply } : {}), ...read };
  return next;
}

export function unansweredQuestions(record: RunRecord): PendingQuestion[] {
  return record.pendingQuestions.filter((item) => !item.answer);
}

export function addApprovalRef(record: RunRecord, approval: ApprovalRef): RunRecord {
  if ((approval.action === "force-push") !== (approval.scope === "force-push")) {
    throw new RecordRuleError("Force-push action and scope must agree");
  }
  if (record.approvals.some((item) => item.id === approval.id)) {
    throw new RecordRuleError(`Approval ${approval.id} is already recorded`);
  }
  const next = copy(record), { tool } = record.coordinator;
  if (approval.tool && approval.tool !== (tool ?? "codex")) {
    throw new RecordRuleError("An approval is recorded by the tool that received it");
  }
  next.approvals.push({ ...approval, ...(tool ? { tool } : {}) });
  return next;
}

/** An approval that Josh gave to one session ends with it, even where two tools share its id. */
const boundElsewhere = (
  approval: ApprovalRef,
  session: Pick<CoordinatorRecord, "tool" | "sessionId">,
): string | undefined =>
  approval.scope !== "session" ||
    sameCoordinator(approval, { ...session, tool: session.tool ?? "codex" })
    ? undefined
    : `Approval ${approval.id} belongs to ${
      approval.tool ?? "codex"
    } session ${approval.sessionId}; a saved record cannot transfer it`;

export function consumeApproval(record: RunRecord, id: string, now: string): RunRecord {
  const next = copy(record);
  const approval = next.approvals.find((item) => item.id === id);
  if (!approval) throw new RecordRuleError(`No approval ${id}`);
  if (approval.consumedAt) throw new RecordRuleError(`Approval ${id} was already used`);
  const elsewhere = boundElsewhere(approval, record.coordinator);
  if (elsewhere) throw new RecordRuleError(elsewhere);
  approval.consumedAt = now;
  return next;
}

export type ApprovalCheck = { applies: true } | { applies: false; reason: string };

/**
 * Whether a recorded approval still covers `request`. A saved record never grants permission:
 * a session-bound approval stays with its session, a used one stays used, and a force push is
 * approved only at the guarded push prompt.
 */
export function approvalApplies(
  record: RunRecord,
  id: string,
  request: { tool?: CoordinatorTool; sessionId: string; action: string; target: string },
): ApprovalCheck {
  const approval = record.approvals.find((item) => item.id === id);
  if (!approval) return { applies: false, reason: `No approval ${id} is recorded` };
  if (
    request.action === "force-push" || approval.action === "force-push" ||
    approval.scope === "force-push"
  ) {
    return {
      applies: false,
      reason: "A force push is approved only at the guarded push prompt, never from the record",
    };
  }
  if (approval.consumedAt) {
    return { applies: false, reason: `Approval ${id} was used at ${approval.consumedAt}` };
  }
  if (approval.action !== request.action || approval.target !== request.target) {
    return {
      applies: false,
      reason:
        `Approval ${id} covers ${approval.action} on ${approval.target}, not ${request.action} on ${request.target}`,
    };
  }
  const reason = boundElsewhere(approval, request);
  return reason ? { applies: false, reason } : { applies: true };
}

/**
 * Record one verified operational blocker on `record`, keeping it scoped strictly to this run.
 * Refuses PR-list runs, stale coordinator ownership/generation, untracked issues, mismatched
 * assignments/handoffs, duplicate active links, and malformed or private-log-bearing entries.
 */
export function addOperationalBlocker(
  record: RunRecord,
  blocker: OperationalBlocker,
): RunRecord {
  if (record.scope.kind === "prs") {
    throw new RecordRuleError(
      "A repository pull request list retains its original scope; operational blocker links apply only to Epic and Urgent runs",
    );
  }
  if (
    blocker.coordinatorSessionId !== record.coordinator.sessionId ||
    blocker.coordinatorGeneration !== record.coordinator.generation
  ) {
    throw new RecordRuleError(
      "Operational blocker does not match the current run coordinator and generation",
    );
  }
  if (!isRunTrackedIssue(record, blocker.issue)) {
    throw new RecordRuleError(
      `Affected issue ${blocker.issue} is not an active selection or verified prerequisite of this run`,
    );
  }
  if (blocker.checkoutLink) {
    const proof = blocker.checkoutLink;
    const links = (record.reviewQueue as
      | { issueLinks?: import("./issue_pr_links.ts").IssuePrLink[] }
      | undefined)?.issueLinks ?? [];
    if (
      blocker.operation !== "checkout" || blocker.assignment !== undefined ||
      !links.some((link) =>
        !link.unverified && JSON.stringify(link) === JSON.stringify(proof.link) &&
        link.issues.some((issue) =>
          `${issue.repo}#${issue.number}`.toLowerCase() === blocker.issue.toLowerCase()
        )
      ) ||
      !record.repairCheckouts?.some((claim) =>
        claim.id === proof.checkoutId && claim.status === "created" &&
        claim.repository.toLowerCase() === proof.link.repository.toLowerCase() &&
        claim.number === proof.link.number
      )
    ) {
      throw new RecordRuleError(
        "Historical checkout link does not match the current verified attempt",
      );
    }
  }
  if (blocker.handoffId !== undefined && blocker.assignment === undefined) {
    throw new RecordRuleError("An operational blocker handoff requires its assignment");
  }
  if (blocker.assignment !== undefined) {
    const matched = record.assignments.filter((item) =>
      item.key.toLowerCase() === blocker.assignment!.toLowerCase()
    );
    if (matched.length === 0) {
      throw new RecordRuleError(
        `Assignment ${blocker.assignment} does not belong to run ${record.runId}`,
      );
    }
    const targetAssignment = matched.at(-1)!;
    if (targetAssignment.status === "completed" || targetAssignment.status === "released") {
      throw new RecordRuleError(
        `Assignment ${targetAssignment.key} is ${targetAssignment.status} and is no longer a current stopped attempt`,
      );
    }
    if (blocker.handoffId !== undefined) {
      const currentHandoff = targetAssignment.handoffs.at(-1);
      if (!currentHandoff || currentHandoff.id !== blocker.handoffId) {
        const knownHistorical = matched.some((item) =>
          item.handoffs.some((h) => h.id === blocker.handoffId)
        );
        throw new RecordRuleError(
          knownHistorical
            ? `Handoff ${blocker.handoffId} is no longer the current handoff on assignment ${blocker.assignment}`
            : `Handoff ${blocker.handoffId} does not belong to assignment ${blocker.assignment}`,
        );
      }
    }
    if (
      targetAssignment.targetKind !== "pr" &&
      targetAssignment.key.toLowerCase() !== blocker.issue.toLowerCase()
    ) {
      throw new RecordRuleError(
        `Issue assignment ${targetAssignment.key} does not match affected issue ${blocker.issue}`,
      );
    }
    if (
      targetAssignment.targetKind === "pr" &&
      !(targetAssignment.prAction?.linkedIssues?.some((linked) =>
        linked.toLowerCase() === blocker.issue.toLowerCase()
      ))
    ) {
      throw new RecordRuleError(
        `Pull request assignment ${targetAssignment.key} is not linked to affected issue ${blocker.issue}`,
      );
    }
    const derivedStep = currentOperationalBlockerStep(targetAssignment);
    if (!derivedStep || derivedStep !== blocker.operation) {
      throw new RecordRuleError(
        `Operation ${blocker.operation} does not match current step ${
          derivedStep ?? "unknown"
        } on assignment ${targetAssignment.key}`,
      );
    }
    if (blocker.pullRequest) {
      if (targetAssignment.targetKind === "pr") {
        if (
          targetAssignment.repository.toLowerCase() !==
            blocker.pullRequest.repository.toLowerCase() ||
          targetAssignment.number !== blocker.pullRequest.number
        ) {
          throw new RecordRuleError(
            `Pull request ${blocker.pullRequest.repository}#${blocker.pullRequest.number} does not match assignment ${targetAssignment.key}`,
          );
        }
      } else {
        if (
          !targetAssignment.pullRequest ||
          targetAssignment.repository.toLowerCase() !==
            blocker.pullRequest.repository.toLowerCase() ||
          targetAssignment.pullRequest.number !== blocker.pullRequest.number
        ) {
          throw new RecordRuleError(
            `Pull request ${blocker.pullRequest.repository}#${blocker.pullRequest.number} does not match assignment ${targetAssignment.key}`,
          );
        }
      }
    }
  }
  const existing = record.operationalBlockers ?? [];
  if (existing.some((item) => item.id === blocker.id)) {
    throw new RecordRuleError(`Operational blocker ${blocker.id} is already recorded`);
  }
  if (blocker.nextStep !== "retired") {
    const issueLower = blocker.issue.toLowerCase();
    const blockerLower = blocker.blockerIssue.toLowerCase();
    const judgmentLower = blocker.judgmentDigest.toLowerCase();
    const obsDigestLower = blocker.observation.digest.toLowerCase();
    for (const item of existing) {
      if (item.nextStep === "retired") continue;
      if (
        item.issue.toLowerCase() === issueLower &&
        item.operation === blocker.operation &&
        item.blockerIssue.toLowerCase() === blockerLower
      ) {
        throw new RecordRuleError(
          `An active operational blocker for ${blocker.issue} (${blocker.operation}) -> ${blocker.blockerIssue} is already recorded`,
        );
      }
      if (item.judgmentDigest.toLowerCase() === judgmentLower) {
        throw new RecordRuleError(
          "An active operational blocker is already recorded for this challenge judgment",
        );
      }
      if (
        item.issue.toLowerCase() === issueLower &&
        item.operation === blocker.operation && (
          item.observation.digest.toLowerCase() === obsDigestLower || (
            item.observation.ref === blocker.observation.ref &&
            item.observation.check === blocker.observation.check &&
            item.observation.target === blocker.observation.target
          )
        )
      ) {
        throw new RecordRuleError(
          `An active operational blocker is already recorded for ${blocker.issue} (${blocker.operation}) observation ${blocker.observation.ref}`,
        );
      }
    }
  }
  const next = copy(record);
  next.operationalBlockers = [...(next.operationalBlockers ?? []), structuredClone(blocker)];
  try {
    return parseRunRecord(next, next.runId);
  } catch (error) {
    throw new RecordRuleError(error instanceof Error ? error.message : String(error));
  }
}

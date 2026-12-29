/** Verify a Director repair against the active assignment recorded by its coordinator. */
import { ConfirmedSource } from "./confirmed_source.ts";
import { reassignedRepairHead } from "./reassigned_repair_target.ts";
import {
  activeAssignment,
  assignmentAllowances,
  assignmentKey,
  blocksAssignmentQuestion,
  hasBlockingQuestion,
  observedRepairWorkerSession,
  type RunRecord,
  type VerifiedRepairTarget,
  verifiedWorktreeTurn,
  workerRestriction,
  type WorkerTool,
} from "./record.ts";

export interface RepairIdentity {
  /** The independently verified initiating Director session and its latest typed skill. */
  coordinatorSession: string;
  coordinatorSkill: string;
  /** Current coordinator generation; refuses stale or superseded ownership when supplied. */
  coordinatorGeneration?: number;
  workerTool: WorkerTool;
  workerSession: string;
  /** Permit an observed started Claude/agy PR worker before its first turn ends. */
  allowStartedPrWorker?: boolean;
  /**
   * Read-only verification only: permit checking a repair while this exact pending question is
   * still open so Director can verify which request Josh answered. Never waives any other
   * applicable question, worker restriction or publication permission check.
   */
  allowOpenQuestionId?: string;
}

export interface RepairTarget {
  repository: string;
  /** The issue or pull request used as the assignment key. */
  assignmentNumber: number;
  assignmentKind?: "issue" | "pr";
  pullRequest: number;
  handoffId: string;
}

export interface LiveRepairEvidence {
  worktree: string;
  originRepository: string;
  branch: string;
  checkoutBranch: string;
  pullRequest: number;
  head: string;
  baseBranch: string;
  reportedBase: string;
  baseTip: string;
  localHead: string;
}

/** This check only compares verified evidence; callers must obtain it from live session readers. */
export function verifyRepairAssignment(
  run: RunRecord,
  target: RepairTarget,
  identity: RepairIdentity,
): void {
  if (
    run.status !== "active" || run.recoveryPending !== undefined ||
    run.coordinator.sessionId !== identity.coordinatorSession ||
    identity.coordinatorSkill.split(":").at(-1) !== "director"
  ) {
    throw new Error("The initiating Director session is not the active coordinator");
  }
  if (
    identity.coordinatorGeneration !== undefined &&
    (!Number.isInteger(identity.coordinatorGeneration) || identity.coordinatorGeneration < 1 ||
      run.coordinator.generation !== identity.coordinatorGeneration)
  ) {
    throw new Error("The Director coordinator generation does not match");
  }
  if (target.assignmentKind === "pr" && target.assignmentNumber !== target.pullRequest) {
    throw new Error("The PR assignment must identify the repair target");
  }
  const key = assignmentKey(target.repository, target.assignmentNumber, target.assignmentKind);
  if (run.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase())) {
    throw new Error("The repair assignment is held for recovery reconciliation");
  }
  const assignment = activeAssignment(run, key);
  const openQuestionBlocks = assignment
    ? (identity.allowOpenQuestionId !== undefined
      ? run.pendingQuestions.some((question) =>
        question.id !== identity.allowOpenQuestionId &&
        blocksAssignmentQuestion(question, key, assignmentAllowances(assignment))
      )
      : hasBlockingQuestion(run, key, assignmentAllowances(assignment)))
    : false;
  if (assignment && (workerRestriction(assignment) || openQuestionBlocks)) {
    throw new Error("The repair action needs its original permission check");
  }
  const observedSession = observedRepairWorkerSession(
    assignment,
    identity.allowStartedPrWorker ? run.coordinator : undefined,
  );
  if (
    !assignment || assignment.skill !== "fix-pr" ||
    assignment.handoffs.at(-1)?.id !== target.handoffId ||
    assignment.pullRequest?.number !== target.pullRequest ||
    !identity.workerSession.trim() || assignment.worker.tool !== identity.workerTool ||
    !observedSession || observedSession !== identity.workerSession
  ) {
    throw new Error("The repair target or worker does not match the active verified handoff");
  }
  if (
    assignment.prAction && assignment.worktree &&
    assignment.prAction.worktree !== assignment.worktree
  ) {
    throw new Error("The repair checkout does not match the reserved PR action");
  }
  // Dispatch owns these optional extensions. A repair must wait until its current worker's
  // continuation and any transfer for this assignment have actually been reconciled.
  const continuation: unknown = (assignment as unknown as Record<string, unknown>).continuation;
  if (continuation !== undefined) {
    const outcome = object(continuation)?.outcome;
    if (object(outcome)?.status !== "observed") {
      throw new Error("The repair worker's continuation is unresolved");
    }
  }
  if (run.transferIntents !== undefined) {
    if (!Array.isArray(run.transferIntents)) throw new Error("Transfer evidence is unreadable");
    let lastHandoff: unknown;
    for (const entry of run.transferIntents) {
      const transfer = object(entry);
      if (!transfer || typeof transfer.assignment !== "string") {
        throw new Error("Transfer evidence is unreadable");
      }
      if (transfer.assignment.toLowerCase() !== key.toLowerCase()) continue;
      if (transfer.status !== "completed") {
        throw new Error("The repair worker's transfer is unresolved");
      }
      if (typeof transfer.nextHandoffId !== "string" || !transfer.nextHandoffId.trim()) {
        throw new Error("Transfer evidence is unreadable");
      }
      lastHandoff = transfer.nextHandoffId;
    }
    if (lastHandoff !== undefined && lastHandoff !== target.handoffId) {
      throw new Error("The repair worker's transfer was superseded");
    }
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function sha(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}

/**
 * Verify that a returned repair target stays bound to the active run, coordinator generation,
 * assignment, handoff, observed worker session, canonical checkout, origin, branch, PR and commits.
 */
export function verifyBoundRepairTarget(
  run: RunRecord,
  target: RepairTarget,
  identity: RepairIdentity,
  bound: VerifiedRepairTarget,
  live: LiveRepairEvidence,
): void {
  verifyRepairAssignment(run, target, {
    ...identity,
    allowOpenQuestionId: undefined,
    coordinatorGeneration: identity.coordinatorGeneration ?? run.coordinator.generation,
  });
  const key = assignmentKey(target.repository, target.assignmentNumber, target.assignmentKind);
  const assignment = activeAssignment(run, key)!;
  if (bound.runId !== run.runId) {
    throw new Error("The verified target belongs to another Director run");
  }
  if (
    bound.coordinatorSessionId !== run.coordinator.sessionId ||
    bound.coordinatorGeneration !== run.coordinator.generation
  ) {
    throw new Error("The verified target belongs to a stale coordinator generation");
  }
  if (bound.assignment.toLowerCase() !== key.toLowerCase()) {
    throw new Error("The verified target belongs to another assignment");
  }
  if (bound.handoffId !== target.handoffId) {
    throw new Error("The verified target belongs to another handoff");
  }
  if (
    bound.workerTool !== assignment.worker.tool ||
    bound.workerModel !== assignment.worker.model ||
    bound.workerSession !== identity.workerSession
  ) {
    throw new Error("The verified target does not match the observed worker session");
  }
  if (!bound.worktree.startsWith("/") || bound.worktree !== live.worktree) {
    throw new Error("The verified target checkout does not match the repair checkout");
  }
  if (
    bound.repository.toLowerCase() !== target.repository.toLowerCase() ||
    bound.repository.toLowerCase() !== live.originRepository.toLowerCase()
  ) {
    throw new Error("The verified target repository does not match the checkout origin");
  }
  if (bound.number !== target.pullRequest || bound.number !== live.pullRequest) {
    throw new Error("The verified target pull request does not match");
  }
  if (
    !bound.branch || bound.branch === "dev" || bound.branch === "main" ||
    bound.branch !== live.branch ||
    (bound.checkoutBranch !== bound.branch && bound.checkoutBranch !== `fix-pr/${bound.number}`) ||
    bound.checkoutBranch !== live.checkoutBranch ||
    !bound.baseBranch || bound.baseBranch !== live.baseBranch
  ) {
    throw new Error("The verified target branch does not match the live pull request or checkout");
  }
  if (
    !sha(bound.head) || !sha(bound.reportedBase) || !sha(bound.baseTip) || !sha(bound.localHead) ||
    bound.head !== live.head || bound.reportedBase !== live.reportedBase ||
    bound.baseTip !== live.baseTip || bound.localHead !== live.localHead ||
    (bound.localHead !== bound.head &&
      reassignedRepairHead(run, assignment) !== bound.localHead &&
      !(assignment.continuation?.outcome?.attempted &&
        assignment.worktreeObservedTurn === "continuation:" + assignment.continuation.id &&
        verifiedWorktreeTurn(assignment) === assignment.worktreeObservedTurn &&
        assignment.handoffs.at(-1)?.verifiedTarget === bound))
  ) {
    throw new Error("The verified target commit evidence does not match live refs");
  }
  const action = assignment.prAction;
  if (
    action &&
    (bound.head !== action.head || bound.baseBranch !== action.baseBranch ||
      bound.baseTip !== action.baseTip ||
      !new ConfirmedSource(action.headBranch).confirms(bound.branch))
  ) {
    throw new Error("The pull request commits or target branch moved since the handoff");
  }
}

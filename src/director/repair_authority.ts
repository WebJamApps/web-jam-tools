/** Verify a Director repair against the active assignment recorded by its coordinator. */
import { activeAssignment, assignmentKey, type RunRecord, type WorkerTool } from "./record.ts";

export interface RepairIdentity {
  /** The independently verified initiating Director session and its latest typed skill. */
  coordinatorSession: string;
  coordinatorSkill: string;
  workerTool: WorkerTool;
  workerSession: string;
}

export interface RepairTarget {
  repository: string;
  /** The issue or pull request used as the assignment key. */
  assignmentNumber: number;
  assignmentKind?: "issue" | "pr";
  pullRequest: number;
  handoffId: string;
}

/** This check only compares verified evidence; callers must obtain it from live session readers. */
export function verifyRepairAssignment(
  run: RunRecord,
  target: RepairTarget,
  identity: RepairIdentity,
): void {
  if (
    run.status !== "active" || run.coordinator.sessionId !== identity.coordinatorSession ||
    identity.coordinatorSkill.split(":").at(-1) !== "director"
  ) {
    throw new Error("The initiating Director session is not the active coordinator");
  }
  if (target.assignmentKind === "pr" && target.assignmentNumber !== target.pullRequest) {
    throw new Error("The PR assignment must identify the repair target");
  }
  const key = assignmentKey(target.repository, target.assignmentNumber, target.assignmentKind);
  const assignment = activeAssignment(run, key);
  if (
    !assignment || assignment.skill !== "fix-pr" || assignment.status !== "dispatched" ||
    assignment.handoffs.at(-1)?.id !== target.handoffId ||
    assignment.pullRequest?.number !== target.pullRequest ||
    !identity.workerSession.trim() || assignment.worker.tool !== identity.workerTool ||
    assignment.worker.sessionRef !== identity.workerSession
  ) {
    throw new Error("The repair target or worker does not match the active verified handoff");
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

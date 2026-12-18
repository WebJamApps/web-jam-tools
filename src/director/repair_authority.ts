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
  const key = assignmentKey(target.repository, target.pullRequest);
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
}

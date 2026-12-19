/** Director authorization for a specific repair, derived from the initiating human session. */
import { activeAssignment, type Assignment, assignmentKey, type RunRecord } from "./record.ts";
import { readRun, type StoreOptions } from "./store.ts";
import { type CoordinatorCheckOptions, verifyCoordinator } from "./identity.ts";
import { readCodexSession } from "../shared/codex_running_model.ts";
import { type RepairTarget, verifyRepairAssignment } from "./repair_authority.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import { latestHumanSkillCall } from "./human_messages.ts";
import { invocationDigest, invocationMatchesScope } from "./invocation.ts";

export interface RepairContextOptions extends StoreOptions, CoordinatorCheckOptions {
  /** Injection is for isolated tests; production uses the recorded human session. */
  readSession?: typeof readCodexSession;
  realPath?: (path: string) => Promise<string>;
}

export async function verifyDirectorRepair(
  runId: string,
  target: RepairTarget,
  repoDir: string,
  options: RepairContextOptions = {},
): Promise<{ run: RunRecord; assignment: Assignment; workerAuthor: string }> {
  const identity = await verifyCoordinator(options);
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (env("WJT_UNATTENDED") === "1") {
    throw new Error("An unattended session cannot authorize a Director repair");
  }
  const session = await (options.readSession ?? readCodexSession)({ env: options.env });
  const call = latestHumanSkillCall(session.text);
  if (
    session.threadId !== identity.sessionId || !call || call.cancelled ||
    call.name.split(":").at(-1) !== "director"
  ) {
    throw new Error("The initiating human session has no active Director call");
  }
  const read = await readRun(runId, options);
  if (!("record" in read)) throw new Error("The Director run cannot be read");
  if (
    !/^resume(?:\s|$)/i.test(call.arguments.trim()) &&
    !invocationMatchesScope(call.arguments, read.record.scope)
  ) {
    throw new Error("The human request contradicts this run's scope");
  }
  const digest = await invocationDigest(call.text);
  if (
    read.record.coordinator.invocation?.messageId !== call.messageId ||
    read.record.coordinator.invocation.timestamp !== call.timestamp ||
    read.record.coordinator.invocation.digest !== digest
  ) {
    throw new Error("The current human Director invocation did not authorize this run");
  }
  const assignment = activeAssignment(
    read.record,
    assignmentKey(target.repository, target.assignmentNumber, target.assignmentKind),
  );
  if (!assignment?.worker.sessionRef || !assignment.worktree) {
    throw new Error("The repair handoff has no verified worker or worktree");
  }
  verifyRepairAssignment(read.record, target, {
    coordinatorSession: identity.sessionId,
    coordinatorSkill: call.name,
    workerTool: assignment.worker.tool,
    workerSession: assignment.worker.sessionRef,
  });
  const canonical = options.realPath ?? Deno.realPath;
  if (await canonical(repoDir) !== await canonical(assignment.worktree)) {
    throw new Error("The checkout does not match the recorded repair worktree");
  }
  const workerAuthor = await verifiedWorkerAuthor(assignment.worker, options);
  return { run: read.record, assignment, workerAuthor };
}

/** Director authorization for a specific repair, derived from the initiating human session. */
import {
  ACTIVE_STATUSES,
  activeAssignment,
  type Assignment,
  assignmentKey,
  observedRepairWorkerSession,
  type RunRecord,
  sameCoordinator,
} from "./record.ts";
import { listRuns, readRun, type StoreOptions } from "./store.ts";
import { type CoordinatorCheckOptions, verifyCoordinator } from "./identity.ts";
import type { readCodexSession } from "../shared/codex_running_model.ts";
import { ConfirmedSource } from "./confirmed_source.ts";
import { type RepairTarget, verifyRepairAssignment } from "./repair_authority.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import {
  latestHumanSkillCall,
  type readConversation,
  readHumanMessages,
} from "./human_messages.ts";
import {
  invocationDigest,
  invocationMatchesScope,
  type ListRequest,
  verifyListRequest,
} from "./invocation.ts";
import { verifyLinkedAction } from "./issue_pr_links.ts";

export interface RepairContextOptions extends StoreOptions, CoordinatorCheckOptions {
  /** Injection is for isolated tests; production uses the recorded human session. */
  readSession?: typeof readCodexSession;
  /** Injection for disposable host fixtures whose coordinator entry is not yet installed. */
  readConversation?: typeof readConversation;
  realPath?: (path: string) => Promise<string>;
  /** Permit an observed started Claude/agy PR worker before its first turn ends. */
  allowStartedPrWorker?: boolean;
  /**
   * Read-only verification only: permit checking a repair while this exact pending question is
   * still open so Director can verify which request Josh answered. Never set on publication.
   */
  allowOpenQuestionId?: string;
  /** Optional expected coordinator generation; refuses if ownership advanced. */
  expectedGeneration?: number;
  /** Optional expected observed worker session; refuses if a different session is active. */
  expectedWorkerSession?: string;
}

export interface VerifiedDirectorRepair {
  run: RunRecord;
  assignment: Assignment;
  workerAuthor: string;
  workerSession: string;
  worktree: string;
  /** For a pull request run, the request from Josh that authorizes it, with any later limit. */
  listRequest?: ListRequest;
}

async function sameCanonicalPath(
  candidate: string | undefined,
  canonicalTarget: string,
  canonical: (path: string) => Promise<string>,
): Promise<boolean> {
  if (!candidate) return false;
  if (candidate === canonicalTarget) return true;
  try {
    return await canonical(candidate) === canonicalTarget;
  } catch {
    return false;
  }
}

export async function verifyDirectorRepair(
  runId: string,
  target: RepairTarget,
  repoDir: string,
  options: RepairContextOptions = {},
): Promise<VerifiedDirectorRepair> {
  const identity = await verifyCoordinator(options);
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (env("WJT_UNATTENDED") === "1") {
    throw new Error("An unattended session cannot authorize a Director repair");
  }
  const messages = await readHumanMessages(identity, {
    env,
    readCodex: options.readSession,
    readConversation: options.readConversation,
  });
  const call = latestHumanSkillCall(messages);
  if (
    !call || call.cancelled ||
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
  if (
    options.expectedGeneration !== undefined &&
    read.record.coordinator.generation !== options.expectedGeneration
  ) {
    throw new Error("The Director coordinator generation changed");
  }
  const listRequest = read.record.scope.kind === "prs"
    ? await verifyListRequest(
      read.record,
      (owner) =>
        sameCoordinator(owner, identity)
          ? Promise.resolve(messages)
          : readHumanMessages({ tool: owner.tool ?? "codex", sessionId: owner.sessionId }, options),
    )
    : undefined;
  const key = assignmentKey(target.repository, target.assignmentNumber, target.assignmentKind);
  const assignment = activeAssignment(read.record, key);
  const workerSession = observedRepairWorkerSession(
    assignment,
    options.allowStartedPrWorker ? read.record.coordinator : undefined,
  );
  if (!assignment || !workerSession || !assignment.worktree) {
    throw new Error("The repair handoff has no verified worker or worktree");
  }
  if (
    options.expectedWorkerSession !== undefined &&
    workerSession !== options.expectedWorkerSession
  ) {
    throw new Error("The observed worker session does not match the repair handoff");
  }
  verifyRepairAssignment(read.record, target, {
    coordinatorSession: identity.sessionId,
    coordinatorSkill: call.name,
    coordinatorGeneration: read.record.coordinator.generation,
    workerTool: assignment.worker.tool,
    workerSession,
    allowStartedPrWorker: options.allowStartedPrWorker === true,
    allowOpenQuestionId: options.allowOpenQuestionId,
  });
  const canonical = options.realPath ?? Deno.realPath;
  const canonicalRepoDir = await canonical(repoDir);
  const canonicalWorktree = await canonical(assignment.worktree);
  if (canonicalRepoDir !== canonicalWorktree) {
    throw new Error("The checkout does not match the recorded repair worktree");
  }
  if (
    assignment.prAction &&
    await canonical(assignment.prAction.worktree) !== canonicalWorktree
  ) {
    throw new Error("The repair checkout does not match the reserved PR action");
  }
  if (read.record.scope.kind === "prs") {
    if (read.record.scope.repository.toLowerCase() !== target.repository.toLowerCase()) {
      throw new Error("The repair pull request is outside this run's repository");
    }
    if (read.record.pullRequests !== undefined) {
      const tracked = read.record.pullRequests.find((item) =>
        item.pullRequest.repository.toLowerCase() === target.repository.toLowerCase() &&
        item.pullRequest.number === target.pullRequest
      );
      if (
        !tracked || tracked.pullRequest.state !== "open" || tracked.obstacle ||
        (assignment.prAction &&
          (assignment.prAction.sourceUnknown ||
            tracked.pullRequest.head !== assignment.prAction.head ||
            !new ConfirmedSource(
              assignment.prAction.headBranch,
              assignment.handoffs.at(-1)?.verifiedTarget?.branch,
            ).confirms(tracked.pullRequest.headBranch) ||
            tracked.pullRequest.baseBranch !== assignment.prAction.baseBranch ||
            tracked.baseTip !== assignment.prAction.baseTip))
      ) {
        throw new Error("The tracked pull request moved or is outside the run");
      }
    }
  }
  for (const entry of await listRuns(options)) {
    if (!("record" in entry)) {
      throw new Error("Director run ownership is unreadable");
    }
    if (entry.runId === runId) continue;
    for (const other of entry.record.assignments) {
      if (!ACTIVE_STATUSES.includes(other.status)) continue;
      if (
        other.repository.toLowerCase() === target.repository.toLowerCase() &&
        other.pullRequest?.number === target.pullRequest
      ) {
        throw new Error("Another Director run owns this pull request");
      }
      if (
        other.skill === "fix-pr" &&
        await sameCanonicalPath(other.worktree, canonicalWorktree, canonical)
      ) {
        throw new Error("Another Director run owns this repair checkout");
      }
    }
    for (const claim of entry.record.repairCheckouts ?? []) {
      if (["consumed", "cancelled"].includes(claim.status)) continue;
      const samePr = claim.repository.toLowerCase() === target.repository.toLowerCase() &&
        claim.number === target.pullRequest;
      if (samePr || await sameCanonicalPath(claim.path, canonicalWorktree, canonical)) {
        throw new Error("Another Director run holds a repair checkout for this pull request");
      }
    }
  }
  await verifyLinkedAction(read.record, assignment);
  const workerAuthor = await verifiedWorkerAuthor(
    { ...assignment.worker, sessionRef: workerSession },
    options,
  );
  return {
    run: read.record,
    assignment,
    workerAuthor,
    workerSession,
    worktree: canonicalWorktree,
    ...(listRequest ? { listRequest } : {}),
  };
}

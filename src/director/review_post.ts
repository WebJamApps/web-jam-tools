/** A guarded review post is recorded only by its verified assigned worker session. */
import type { Assignment, RunRecord } from "./record.ts";
import {
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  workerRestriction,
} from "./record.ts";
import { compareBaseToTip, isCommitSha } from "./branch_target.ts";
import { ConfirmedSource, listedSourceFor } from "./confirmed_source.ts";
import { invocationDigest } from "./invocation.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import type { DirectorOptions } from "./run.ts";
import { readRun, runPaths, saveRecord, withFileLock } from "./store.ts";
import { verifyLinkedAction } from "./issue_pr_links.ts";
import type { PrHistoryReader } from "./pr_history.ts";
import { observeClaudeSettings } from "./claude.ts";

export interface ReviewPostCapture {
  runId: string;
  assignment: Assignment;
  handoffId: string;
  author: string;
  /** The source branch that the read before the post confirmed. */
  headBranch: string;
  bodyDigest: string;
}

async function workerIdentity(assignment: Assignment, options: DirectorOptions): Promise<string> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const variable = assignment.worker.tool === "codex"
    ? "CODEX_THREAD_ID"
    : assignment.worker.tool === "claude-code"
    ? "CLAUDE_CODE_SESSION_ID"
    : "AGY_CONVERSATION_ID";
  const sessionRef = assignment.worker.sessionRef ??
    assignment.handoffs.at(-1)?.started?.sessionRef;
  if (!sessionRef || env(variable) !== sessionRef) {
    throw new Error("The posting session is not the assigned reviewer");
  }
  if (assignment.worker.tool === "claude-code") {
    const observed = await observeClaudeSettings(sessionRef, assignment.worker.model, env("HOME"));
    if (
      observed.effort !== assignment.worker.effort ||
      (observed.ultracode === "on" && !assignment.worker.ultracode)
    ) throw new Error("The Claude reviewer settings are unverified");
  }
  return await verifiedWorkerAuthor({ ...assignment.worker, sessionRef }, options);
}

/** Check the reviewed refs and return the source branch that every answer confirms. */
async function refs(
  assignment: Assignment,
  source: PullRequestSource,
  confirmed: ConfirmedSource,
): Promise<string> {
  const action = assignment.prAction;
  if (!action) throw new Error("Review action is unavailable");
  if (!isCommitSha(action.head) || !isCommitSha(action.baseTip) || !action.baseBranch) {
    throw new Error("Review action refs are invalid");
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const read = () => confirmed.read(source, assignment.repository, assignment.number);
    const before = await read();
    const beforeTip = await source.baseTip(assignment.repository, action.baseBranch);
    if (
      before.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
      before.number !== assignment.number ||
      before.state !== "open" ||
      before.headRepository?.toLowerCase() !== assignment.repository.toLowerCase() ||
      !confirmed.confirms(before.headBranch) ||
      before.head !== action.head ||
      before.baseBranch !== action.baseBranch ||
      !isCommitSha(before.base) ||
      !isCommitSha(beforeTip) ||
      beforeTip !== action.baseTip
    ) {
      throw new Error("The reviewed head or base changed");
    }
    if (before.base !== action.baseTip) {
      if (!source.compare) {
        throw new Error("Reported base comparison is unavailable");
      }
      const baseCompare = await source.compare(assignment.repository, before.base, action.baseTip);
      compareBaseToTip(baseCompare, before.base, action.baseTip);
    }
    const after = await read();
    const afterTip = await source.baseTip(assignment.repository, action.baseBranch);
    if (
      after.repository.toLowerCase() !== before.repository.toLowerCase() ||
      after.number !== before.number ||
      after.state !== before.state ||
      after.headRepository?.toLowerCase() !== before.headRepository.toLowerCase() ||
      !confirmed.confirms(after.headBranch) || !confirmed.branch ||
      after.head !== action.head ||
      after.baseBranch !== action.baseBranch ||
      !isCommitSha(after.base) ||
      !isCommitSha(afterTip) ||
      afterTip !== action.baseTip
    ) {
      throw new Error("The reviewed head or base changed");
    }
    if (after.base !== before.base) {
      if (attempt === 0) continue;
      throw new Error("The reviewed head or base changed");
    }
    return confirmed.branch;
  }
  throw new Error("The reviewed head or base changed");
}

export async function captureReviewPost(
  runId: string,
  handoffId: string,
  repo: string,
  number: number,
  head: string | undefined,
  body: string,
  options: DirectorOptions = {},
  source: PullRequestSource = githubPullRequests(),
  identity: typeof workerIdentity = workerIdentity,
  history?: PrHistoryReader,
): Promise<ReviewPostCapture> {
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.recoveryPending !== undefined
  ) throw new Error("The active run is unavailable");
  const matches = saved.record.assignments.filter((item) =>
    (item.status === "dispatched" ||
      (item.status === "intended" && ["agy", "claude-code"].includes(item.worker.tool) &&
        item.prAction?.launchConsumed === true &&
        item.handoffs.at(-1)?.started?.reportedModel === item.worker.model)) &&
    item.targetKind === "pr" && item.skill === "pr-review" &&
    item.repository.toLowerCase() === repo.toLowerCase() && item.number === number &&
    item.handoffs.at(-1)?.id === handoffId
  );
  if (matches.length !== 1) throw new Error("A unique dispatched review handoff is required");
  const assignment = matches[0], action = assignment.prAction;
  if (workerRestriction(assignment)) throw new Error("The stopped reviewer cannot retry the post");
  if (
    !action || head !== action.head ||
    hasBlockingQuestion(saved.record, assignment.key, assignmentAllowances(assignment))
  ) throw new Error("The review head or pending questions are not clear");
  const author = await identity(assignment, options);
  if (body.trimEnd().split(/\r?\n/).at(-1) !== `🤖 Reviewed by ${author}`) {
    throw new Error("The posting identity does not match the signed review");
  }
  if (
    saved.record.reviewReceipts?.some((receipt) =>
      receipt.repository.toLowerCase() === repo.toLowerCase() && receipt.number === number &&
      receipt.head === action.head && receipt.baseTip === action.baseTip &&
      receipt.baseBranch === action.baseBranch
    )
  ) throw new Error("A current review receipt already exists");
  // The list can follow a renamed branch. Only an older action, which has no name, relies on it.
  const headBranch = await refs(
    assignment,
    source,
    new ConfirmedSource(action.headBranch ?? listedSourceFor(saved.record, repo, number, action)),
  );
  // The action keeps the confirmed name, so a new list cannot change it before the post is saved.
  const { sourceUnknown: _unknown, ...known } = action;
  const named = { ...assignment, prAction: { ...known, headBranch } };
  const capture = {
    runId,
    assignment: named,
    handoffId,
    author,
    headBranch,
    bodyDigest: await invocationDigest(body),
  };
  await withFileLock(runPaths(runId, options).lock, async () => {
    const current = await readRun(runId, options);
    if (
      !("record" in current) || current.record.status !== "active" ||
      current.record.recoveryPending !== undefined ||
      JSON.stringify(activeAssignment(current.record, assignment.key)) !==
        JSON.stringify(assignment) ||
      hasBlockingQuestion(current.record, assignment.key, assignmentAllowances(assignment)) ||
      current.record.reviewPosts?.some((post) => post.handoffId === handoffId) ||
      await identity(assignment, options) !== author
    ) throw new Error("The review handoff changed or was already used");
    await verifyLinkedAction(current.record, assignment, history);
    const post = {
      key: assignment.key,
      handoffId,
      sessionId: assignment.worker.sessionRef ?? assignment.handoffs.at(-1)!.started!.sessionRef,
      reviewer: author,
      head: action.head,
      baseBranch: action.baseBranch,
      baseTip: action.baseTip,
      bodyDigest: capture.bodyDigest,
      status: "posting" as const,
    };
    const next: RunRecord = {
      ...current.record,
      updatedAt: (options.now?.() ?? new Date()).toISOString(),
      assignments: current.record.assignments.map((item) =>
        item.handoffs.at(-1)?.id === handoffId ? named : item
      ),
      reviewPosts: [...current.record.reviewPosts ?? [], post],
    };
    delete next.monitorWait;
    await saveRecord(next, options);
  }, options);
  return capture;
}

export async function saveReviewPost(
  capture: ReviewPostCapture,
  options: DirectorOptions = {},
  source: PullRequestSource = githubPullRequests(),
  identity: typeof workerIdentity = workerIdentity,
): Promise<void> {
  const assignment = capture.assignment;
  if (await identity(assignment, options) !== capture.author) {
    throw new Error("The posting session changed");
  }
  await refs(assignment, source, new ConfirmedSource(capture.headBranch));
  await withFileLock(runPaths(capture.runId, options).lock, async () => {
    const saved = await readRun(capture.runId, options);
    if (
      !("record" in saved) || saved.record.status !== "active" ||
      saved.record.recoveryPending !== undefined
    ) throw new Error("The run changed after the review post");
    const current = activeAssignment(saved.record, assignment.key);
    if (
      !current || JSON.stringify(current) !== JSON.stringify(assignment) ||
      current.handoffs.at(-1)?.id !== capture.handoffId ||
      hasBlockingQuestion(saved.record, current.key, assignmentAllowances(current))
    ) throw new Error("The assigned reviewer changed after the post");
    if (await identity(current, options) !== capture.author) {
      throw new Error("The reviewer changed");
    }
    const action = current.prAction!;
    const post = {
      key: current.key,
      handoffId: capture.handoffId,
      sessionId: current.worker.sessionRef ?? current.handoffs.at(-1)!.started!.sessionRef,
      reviewer: capture.author,
      head: action.head,
      baseBranch: action.baseBranch,
      baseTip: action.baseTip,
      bodyDigest: capture.bodyDigest,
      status: "posting" as const,
    };
    const existing = saved.record.reviewPosts?.filter((item) =>
      item.handoffId === capture.handoffId
    ) ?? [];
    if (
      existing.length !== 1 || JSON.stringify(existing[0]) !== JSON.stringify(post)
    ) throw new Error("The guarded post intent changed");
    const next: RunRecord = {
      ...saved.record,
      updatedAt: (options.now?.() ?? new Date()).toISOString(),
      reviewPosts: saved.record.reviewPosts!.map((item) =>
        item.handoffId === capture.handoffId ? { ...item, status: "posted" as const } : item
      ),
    };
    delete next.monitorWait;
    await saveRecord(next, options);
  }, options);
}

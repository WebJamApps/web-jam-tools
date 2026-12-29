/** Independently snapshot live GitHub, Git and Director evidence for a prepared repair. */
import { ConfirmedSource } from "./confirmed_source.ts";
import { gitLine, gitText, remoteCommit } from "./git_output.ts";
import { ReplayConflict, verifyRebaseRange } from "./rebase_evidence.ts";
import { invocationDigest } from "./invocation.ts";
import { verifyBoundRepairTarget } from "./repair_authority.ts";
import { verifiedWorktreeTurn } from "./record.ts";
import { localPrWorktreeSource, type PrWorktreeSource } from "./pr_worktree_progress.ts";
import { githubRepository } from "../../hooks/lib/fix_run.ts";
import { type RepairContextOptions, verifyDirectorRepair } from "./repair_context.ts";
import type { RepairTarget } from "./repair_authority.ts";
import type { RepairPushSnapshot } from "./repair_gate.ts";
import { authorizesForcePush } from "./repair_imperative.ts";
import {
  matchesLegacyRepairQuestion,
  matchesRepairPushSnapshot,
  matchesRepairPushTarget,
} from "./repair_question.ts";

export interface PreparedPush {
  localCommit: string;
  remoteCommit: string;
  baseCommit: string;
}
export interface SnapshotRequest {
  runId: string;
  target: RepairTarget;
  repoDir: string;
  checksFile: string;
  fixComment?: string;
  prepared: PreparedPush;
}
type CommandResult = { code: number; stdout: string };
export interface SnapshotDeps extends RepairContextOptions {
  checkout?: Pick<PrWorktreeSource, "verify" | "stopped">;
  runGit?: (args: string[], cwd: string) => Promise<CommandResult>;
  readPr?: (repo: string, number: number) => Promise<unknown>;
  readChecks?: (path: string) => Promise<string>;
}
async function git(args: string[], cwd: string): Promise<CommandResult> {
  const result = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "piped" })
    .output();
  return { code: result.code, stdout: gitText(result.stdout) };
}
async function pullRequest(repo: string, number: number): Promise<unknown> {
  const result = await new Deno.Command("gh", {
    args: [
      "pr",
      "view",
      String(number),
      "--repo",
      repo,
      "--json",
      "number,state,title,headRefName,headRefOid,baseRefName,baseRefOid,headRepository,isCrossRepository",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (result.code !== 0) throw new Error("The live pull request cannot be read");
  return JSON.parse(new TextDecoder().decode(result.stdout));
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function oid(value: unknown): value is string {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

/** Independently reconcile a failed or lost Git result against both authoritative heads. */
export async function repairPushLanded(
  snapshot: Pick<RepairPushSnapshot, "repository" | "pullRequest" | "targetBranch" | "localCommit">,
  repoDir: string,
  deps: SnapshotDeps = {},
): Promise<boolean> {
  const origin = await (deps.runGit ?? git)(
    ["remote", "get-url", "--push", "--all", "origin"],
    repoDir,
  );
  if (
    origin.code !== 0 ||
    githubRepository(gitLine(origin.stdout))?.toLowerCase() !== snapshot.repository.toLowerCase()
  ) {
    throw new Error("The push origin cannot be reconciled");
  }
  const ref = `refs/heads/${snapshot.targetBranch}`;
  const result = await (deps.runGit ?? git)(["ls-remote", "--heads", "origin", ref], repoDir);
  if (result.code !== 0) throw new Error("The remote ref cannot be reconciled");
  const head = remoteCommit(result.stdout, ref);
  const pr = await (deps.readPr ?? pullRequest)(snapshot.repository, snapshot.pullRequest);
  if (
    !object(pr) || pr.number !== snapshot.pullRequest || pr.state !== "OPEN" ||
    pr.isCrossRepository !== false || !object(pr.headRepository) ||
    typeof pr.headRepository.nameWithOwner !== "string" ||
    pr.headRepository.nameWithOwner.toLowerCase() !== snapshot.repository.toLowerCase() ||
    pr.headRefName !== snapshot.targetBranch || !oid(pr.headRefOid) || !oid(head) ||
    head !== pr.headRefOid
  ) throw new Error("The remote ref and pull request head cannot be reconciled");
  return head === snapshot.localCommit;
}
function checks(text: string, prepared: PreparedPush): string {
  const data: unknown = JSON.parse(text);
  if (
    !object(data) || data.localCommit !== prepared.localCommit ||
    data.baseCommit !== prepared.baseCommit ||
    !Array.isArray(data.checks) || data.checks.length === 0 || data.checks.length > 30
  ) throw new Error("The checks report is missing or belongs to different commits");
  const lines: string[] = [];
  for (const item of data.checks) {
    if (
      !object(item) || typeof item.name !== "string" ||
      !/^[A-Za-z0-9 ./_:-]{1,100}$/.test(item.name) || item.result !== "passed"
    ) {
      throw new Error("Every reported check must name a passing result");
    }
    lines.push(`${item.name}: passed`);
  }
  return lines.join("\n");
}

export async function repairSnapshot(
  request: SnapshotRequest,
  deps: SnapshotDeps = {},
): Promise<
  RepairPushSnapshot & { commentDigest?: string; checksDigest?: string; reportedBase?: string }
> {
  const verified = await verifyDirectorRepair(request.runId, request.target, request.repoDir, deps);
  const run = deps.runGit ?? git;
  const gitCommand = (args: string[]) => {
    let i = 0;
    if (args[i] === "--no-replace-objects") i++;
    if (args[i] === "-c") i += 2;
    return args[i];
  };
  const output = async (...args: string[]) => {
    const result = await run(args, request.repoDir);
    const command = gitCommand(args);
    if (command === "merge-tree" && result.code === 1) {
      throw new ReplayConflict("Conflicting replay", result.stdout);
    }
    if (result.code !== 0) throw new Error(`Git could not verify ${command}`);
    return result.stdout;
  };
  const call = async (...args: string[]) => gitLine(await output(...args));
  const readRebase = async (...args: string[]) => {
    const command = gitCommand(args);
    const result = await output(...args);
    return command === "cat-file" || command === "show" ? result : gitLine(result);
  };
  const origin = await call("remote", "get-url", "--push", "--all", "origin");
  const repo = githubRepository(origin);
  if (!repo || repo.toLowerCase() !== request.target.repository.toLowerCase()) {
    throw new Error("The push origin does not match the repair repository");
  }
  const pr = await (deps.readPr ?? pullRequest)(repo, request.target.pullRequest);
  if (
    !object(pr) || pr.number !== request.target.pullRequest || pr.state !== "OPEN" ||
    pr.isCrossRepository !== false ||
    !object(pr.headRepository) || typeof pr.headRepository.nameWithOwner !== "string" ||
    pr.headRepository.nameWithOwner.toLowerCase() !== repo.toLowerCase() ||
    typeof pr.headRefName !== "string" || !pr.headRefName || pr.headRefName === "dev" ||
    pr.headRefName === "main" || /^[+-]/.test(pr.headRefName) ||
    typeof pr.title !== "string" || !pr.title.trim() || !oid(pr.headRefOid) ||
    !oid(pr.baseRefOid) ||
    typeof pr.baseRefName !== "string" || !pr.baseRefName || /^[+-]/.test(pr.baseRefName)
  ) throw new Error("The live pull request is missing, malformed, forked or protected");
  const action = verified.assignment.prAction;
  const verifiedTarget = verified.assignment.handoffs.at(-1)?.verifiedTarget;
  if (!new ConfirmedSource(action?.headBranch, verifiedTarget?.branch).confirms(pr.headRefName)) {
    throw new Error("The pull request source branch changed since verification");
  }
  if (action && (pr.headRefOid !== action.head || pr.baseRefName !== action.baseBranch)) {
    throw new Error("The pull request head or base branch changed since the handoff");
  }
  await call("check-ref-format", `refs/heads/${pr.headRefName}`);
  await call("check-ref-format", `refs/heads/${pr.baseRefName}`);
  const localBranch = await call("symbolic-ref", "--quiet", "--short", "HEAD");
  if (localBranch !== pr.headRefName && localBranch !== `fix-pr/${request.target.pullRequest}`) {
    throw new Error("The local branch does not match the pull request");
  }
  const status = await call("status", "--porcelain");
  if (status) throw new Error("The repair worktree has uncommitted changes");
  const localCommit = await call("rev-parse", "--verify", "HEAD^{commit}");
  if (!oid(localCommit)) throw new Error("The local commit cannot be verified");
  const baseRef = `refs/heads/${pr.baseRefName}`;
  const baseTip = remoteCommit(await output("ls-remote", "--heads", "origin", baseRef), baseRef);
  if (!oid(baseTip) || baseTip !== request.prepared.baseCommit) {
    throw new Error("The live target branch cannot be verified");
  }
  if (action && baseTip !== action.baseTip) {
    throw new Error("The target branch tip changed since the handoff");
  }
  await call("merge-base", "--is-ancestor", baseTip, localCommit);
  const ref = `refs/heads/${pr.headRefName}`;
  const remoteHead = remoteCommit(await output("ls-remote", "--heads", "origin", ref), ref);
  if (!oid(remoteHead) || remoteHead !== pr.headRefOid) {
    throw new Error("The remote ref and live pull request head do not agree");
  }
  const ancestry = await run(
    ["merge-base", "--is-ancestor", remoteHead, localCommit],
    request.repoDir,
  );
  if (ancestry.code !== 0 && ancestry.code !== 1) {
    throw new Error("The remote ancestry cannot be verified");
  }
  if (
    localCommit !== request.prepared.localCommit || remoteHead !== request.prepared.remoteCommit
  ) {
    throw new Error("The prepared repair commits changed");
  }
  const report = await (deps.readChecks ?? Deno.readTextFile)(request.checksFile);
  const checkSummary = checks(report, request.prepared);
  let evidence;
  if (
    verified.run.scope.kind === "prs" && action?.action === "repair-base" && ancestry.code === 1
  ) {
    const { assignment, run: record, workerSession, workerAuthor, worktree } = verified;
    const turn = verifiedWorktreeTurn(assignment);
    const checkout = deps.checkout ?? localPrWorktreeSource();
    if (
      !verifiedTarget || verifiedTarget.workerAuthor !== workerAuthor || !turn ||
      assignment.worktreeObservedTurn !== turn || !assignment.worktreeDigest ||
      !await checkout.stopped(assignment) || !request.fixComment
    ) {
      throw new Error("Missing stopped worker, observed rebase checkout or comment");
    }
    await call(
      "--no-replace-objects",
      "merge-base",
      "--is-ancestor",
      verifiedTarget.reportedBase,
      baseTip,
    );
    verifyBoundRepairTarget(
      record,
      request.target,
      {
        coordinatorSession: record.coordinator.sessionId,
        coordinatorSkill: "director",
        workerTool: assignment.worker.tool,
        workerSession,
      },
      verifiedTarget,
      {
        worktree,
        originRepository: repo,
        branch: pr.headRefName,
        checkoutBranch: localBranch,
        pullRequest: request.target.pullRequest,
        head: remoteHead,
        baseBranch: pr.baseRefName,
        // Both reported bases must be ancestors of the same independently checked tip.
        reportedBase: verifiedTarget.reportedBase,
        baseTip,
        localHead: turn.startsWith("continuation:") ? verifiedTarget.localHead : action.head,
      },
    );
    await verifyRebaseRange(
      { repository: repo, ...request.prepared, reportedBase: pr.baseRefOid },
      readRebase,
    );
    if (
      await checkout.verify(repo, request.target.pullRequest, worktree, localCommit) !==
        assignment.worktreeDigest
    ) {
      throw new Error("The observed repair checkout changed");
    }
    evidence = {
      commentDigest: await invocationDigest(await Deno.readTextFile(request.fixComment)),
      checksDigest: await invocationDigest(report),
      reportedBase: pr.baseRefOid,
    };
  }
  const snapshot: RepairPushSnapshot = {
    runId: request.runId,
    coordinatorSession: verified.run.coordinator.sessionId,
    coordinatorGeneration: verified.run.coordinator.generation,
    coordinatorSince: verified.run.coordinator.since,
    assignmentKey: verified.assignment.key,
    handoffId: request.target.handoffId,
    workerTool: verified.assignment.worker.tool,
    workerSession: verified.assignment.worker.sessionRef!,
    workerModel: verified.assignment.worker.model,
    workerAuthor: verified.workerAuthor,
    repository: repo,
    pullRequest: request.target.pullRequest,
    title: pr.title,
    localBranch,
    targetBranch: pr.headRefName,
    localCommit,
    remoteCommit: remoteHead,
    baseCommit: baseTip,
    historyRewritten: ancestry.code === 1,
    checkSummary,
  };
  let recordedAnswer: RepairPushSnapshot["recordedAnswer"];
  if (deps.allowOpenQuestionId === undefined && snapshot.historyRewritten) {
    const tool = verified.run.coordinator.tool ?? "codex";
    const boundAnswers: NonNullable<RepairPushSnapshot["recordedAnswer"]>[] = [];
    const looseTarget = {
      repository: snapshot.repository,
      number: snapshot.pullRequest,
      branch: snapshot.targetBranch,
      uniquePrNumber: true,
      uniqueShortRepository: true,
      uniqueBranch: true,
    };
    let sawPreviousOwnerQuestion = false;
    for (const question of verified.run.pendingQuestions) {
      if (question.repairPush) {
        if (!matchesRepairPushTarget(question.repairPush, snapshot)) continue;
        if (!matchesRepairPushSnapshot(question.repairPush, snapshot)) {
          sawPreviousOwnerQuestion = true;
          continue;
        }
        const reply = question.answer?.reply;
        if (!reply || reply.tool !== tool) {
          throw new Error("The recorded force-push answer lacks valid reply provenance");
        }
        boundAnswers.push({
          sessionId: reply.sessionId,
          messageId: reply.messageId,
          timestamp: reply.timestamp,
        });
      } else if (
        question.answer && matchesLegacyRepairQuestion(verified.run, question, snapshot) &&
        authorizesForcePush(question.answer.text, looseTarget)
      ) {
        const reply = question.answer.reply;
        if (!reply || reply.tool !== tool) {
          throw new Error("The recorded force-push answer lacks valid reply provenance");
        }
        boundAnswers.push({
          sessionId: reply.sessionId,
          messageId: reply.messageId,
          timestamp: reply.timestamp,
        });
      }
    }
    if (boundAnswers.length === 0 && sawPreviousOwnerQuestion) {
      throw new Error("The coordinator changed since the force-push request was recorded");
    }
    if (boundAnswers.length > 0) {
      const first = boundAnswers[0];
      if (
        boundAnswers.some((item) =>
          item.sessionId !== first.sessionId || item.messageId !== first.messageId ||
          item.timestamp !== first.timestamp
        )
      ) {
        throw new Error("Conflicting recorded force-push answers exist for this repair attempt");
      }
      recordedAnswer = first;
    }
  }
  return {
    ...snapshot,
    ...(recordedAnswer ? { recordedAnswer } : {}),
    ...evidence,
  };
}

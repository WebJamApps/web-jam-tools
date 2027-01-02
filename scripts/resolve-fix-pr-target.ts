import { UncertainAuthorship } from "../hooks/lib/agent_messages.ts";
/**
 * scripts/resolve-fix-pr-target.ts
 *
 * Read-only `deno task fix-pr:resolve-target`: resolves the pull request a `/fix-pr` call names (a
 * GitHub link, `repo#N`, a bare number in this checkout, or a CircleCI build or job link) through the
 * shared parser and resolver in `hooks/lib/fix_run.ts`, then checks the pull request is open, in this
 * checkout's repository, from no fork, and not headed by `dev` or `main`.
 *
 * Two modes:
 * - `<the call's arguments>` resolves arguments passed on the command line.
 * - `--from-session [--repo-dir <path>] [--worker-task /root/<task>]` reads the call Josh typed in the live session through
 *   `readTypedSkillCall()` (the reader `deno task push` uses), requires its newest typed skill call to
 *   be fix-pr, and resolves that call's arguments. `--repo-dir` names the checkout whose `origin` the
 *   pull request must belong to; without it a bare number is refused. `--worker-task` selects the
 *   direct Terra child from native session records after the parent has started it.
 *
 * Prints `{ repo, number, branch, build }` as JSON on success; exits 1 with the refusal on stderr.
 * Design: ~/WebJamApps/web-jam-tools/skills/fix-pr/design.md, "Accepting CircleCI build
 * and job links" (Permissions and CLI).
 */

import { type CodexSkillCall, readCodexTypedSession } from "../hooks/lib/codex_session_reader.ts";
import {
  githubRepository,
  isFixPrSkill,
  parseFixPrAssignment,
  parseFixPrTarget,
  PR_FIELDS,
  type PullRequestState,
  readTypedSkillCall,
  resolveFixPrTarget,
  runGhCommand,
  type SessionEnv,
  type TargetResolverDeps,
} from "../hooks/lib/fix_run.ts";
import { parseDirectorRepairArgs, repairTargetFromArgs } from "../src/director/repair_args.ts";
import { type RepairContextOptions, verifyDirectorRepair } from "../src/director/repair_context.ts";
import { reassignedRepairHead } from "../src/director/reassigned_repair_target.ts";
import { compareBaseToTip, isCommitSha } from "../src/director/branch_target.ts";
import { gitLine, gitText, remoteCommit } from "../src/director/git_output.ts";
import type { VerifiedRepairTarget, WorkerTool } from "../src/director/record.ts";
import { findTerraRepairWorker } from "../src/shared/codex_running_model.ts";

export interface ResolvedFixPrTarget {
  repo: string;
  number: number;
  branch: string;
  build: number | null;
  assignment?: { model: "Terra"; effort: "xhigh"; messageRef: string; timestamp: string };
  worker?: { threadId: string; path: string; turnId: string };
}

export interface DirectorRepairBinding {
  runId: string;
  coordinatorSession: string;
  coordinatorGeneration: number;
  assignment: string;
  handoffId: string;
  workerTool: WorkerTool;
  workerModel: string;
  workerSession: string;
  workerAuthor: string;
  worktree: string;
  checkoutBranch: string;
  head: string;
  baseBranch: string;
  reportedBase: string;
  baseTip: string;
  localHead: string;
}

export interface DirectorBoundRepairTarget extends ResolvedFixPrTarget {
  director: DirectorRepairBinding;
}

export type ResolveCliResult =
  | { ok: true; target: ResolvedFixPrTarget | DirectorBoundRepairTarget }
  | { ok: false; reason: string };

export interface ResolveCliDeps extends TargetResolverDeps {
  /**
   * The GitHub repository of the checkout at `repoDir` (the working directory when omitted), or
   * null when it cannot be read.
   */
  checkoutRepo?: (repoDir?: string) => Promise<string | null>;
  /** The newest skill call typed in the live session; defaults to `readTypedSkillCall()`. */
  readSkillCall?: () => Promise<CodexSkillCall | null>;
  findTerraWorker?: typeof findTerraRepairWorker;
  /** The environment the session is found through; defaults to `Deno.env`. */
  env?: SessionEnv;
  verifyDirector?: typeof verifyDirectorRepair;
  directorOptions?: RepairContextOptions;
  checkoutBranch?: (repoDir: string) => Promise<string | null>;
  checkoutHead?: (repoDir: string) => Promise<string | null>;
  remoteRef?: (repoDir: string, ref: string) => Promise<string | null>;
  compareCommits?: (repo: string, base: string, head: string) => Promise<unknown>;
}

const DIRECTOR_PR_FIELDS =
  "number,state,headRefName,headRefOid,baseRefName,baseRefOid,headRepository,isCrossRepository";

interface DirectorPullRequestState {
  number?: unknown;
  state?: unknown;
  headRefName?: unknown;
  headRefOid?: unknown;
  baseRefName?: unknown;
  baseRefOid?: unknown;
  headRepository?: { nameWithOwner?: unknown } | null;
  isCrossRepository?: unknown;
}

/** The fields that `readLiveRepair` has checked. */
interface LivePullRequest {
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  baseRefOid: string;
}

async function currentBranch(repoDir: string): Promise<string | null> {
  try {
    const result = await new Deno.Command("git", {
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      cwd: repoDir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    return result.code === 0 ? gitLine(gitText(result.stdout)) || null : null;
  } catch {
    return null;
  }
}

async function currentHead(repoDir: string): Promise<string | null> {
  try {
    const result = await new Deno.Command("git", {
      args: ["rev-parse", "--verify", "HEAD^{commit}"],
      cwd: repoDir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const sha = new TextDecoder().decode(result.stdout).trim();
    return result.code === 0 && isCommitSha(sha) ? sha : null;
  } catch {
    return null;
  }
}

async function remoteRef(repoDir: string, ref: string): Promise<string | null> {
  try {
    const result = await new Deno.Command("git", {
      args: ["ls-remote", "--heads", "origin", ref],
      cwd: repoDir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (result.code !== 0) return null;
    const commit = remoteCommit(gitText(result.stdout), ref);
    return isCommitSha(commit) ? commit : null;
  } catch {
    return null;
  }
}

async function compareCommitsViaGh(
  repo: string,
  base: string,
  head: string,
  runGh: (args: string[]) => Promise<{ code: number; stdout: string }>,
): Promise<unknown> {
  const view = await runGh(["api", `repos/${repo}/compare/${base}...${head}`]);
  if (view.code !== 0) throw new Error("GitHub commit comparison could not be read");
  return JSON.parse(view.stdout);
}

/** Read a repair's live pull request with the remote tips of its branch and target, or refuse. */
async function readLiveRepair(
  target: { repository: string; pullRequest: number },
  repoDir: string,
  deps: ResolveCliDeps,
): Promise<{ pr: LivePullRequest; baseTip: string }> {
  const runGh = deps.runGh ?? runGhCommand;
  let pr: DirectorPullRequestState;
  try {
    const view = await runGh([
      "pr",
      "view",
      String(target.pullRequest),
      "--repo",
      target.repository,
      "--json",
      DIRECTOR_PR_FIELDS,
    ]);
    if (view.code !== 0) throw new Error("GitHub could not be read for the pull request");
    pr = JSON.parse(view.stdout);
  } catch (error) {
    if (error instanceof Error && error.message.includes("GitHub could not be read")) {
      throw error;
    }
    throw new Error("GitHub returned malformed pull request data");
  }
  if (
    !pr || typeof pr !== "object" || pr.number !== target.pullRequest ||
    typeof pr.headRefName !== "string" || typeof pr.baseRefName !== "string" ||
    !isCommitSha(pr.headRefOid) || !isCommitSha(pr.baseRefOid)
  ) {
    throw new Error("GitHub returned malformed pull request data");
  }
  if (pr.state !== "OPEN") {
    throw new Error(
      `pull request ${target.repository}#${target.pullRequest} is ${pr.state}, not open`,
    );
  }
  if (
    pr.isCrossRepository !== false ||
    typeof pr.headRepository?.nameWithOwner !== "string" ||
    pr.headRepository.nameWithOwner.toLowerCase() !== target.repository.toLowerCase()
  ) {
    throw new Error("the pull request comes from another repository (a fork)");
  }
  if (
    !pr.headRefName || pr.headRefName === "dev" || pr.headRefName === "main" ||
    /^[+-]/.test(pr.headRefName) || !pr.baseRefName || /^[+-]/.test(pr.baseRefName)
  ) {
    throw new Error(`the pull request's head branch '${pr.headRefName}' is protected`);
  }
  const readRemote = deps.remoteRef ?? remoteRef;
  const remoteHead = await readRemote(repoDir, `refs/heads/${pr.headRefName}`);
  if (!remoteHead || !isCommitSha(remoteHead)) {
    throw new Error("the remote pull request branch commit cannot be read");
  }
  if (remoteHead !== pr.headRefOid) {
    throw new Error("the remote pull request branch moved and disagrees with GitHub");
  }
  const baseTip = await readRemote(repoDir, `refs/heads/${pr.baseRefName}`);
  if (!baseTip || !isCommitSha(baseTip)) {
    throw new Error("the live target branch tip cannot be read");
  }
  if (pr.baseRefOid !== baseTip) {
    const compare = await (deps.compareCommits
      ? deps.compareCommits(target.repository, pr.baseRefOid, baseTip)
      : compareCommitsViaGh(target.repository, pr.baseRefOid, baseTip, runGh));
    compareBaseToTip(compare, pr.baseRefOid, baseTip);
  }
  return { pr: pr as LivePullRequest, baseTip };
}

/** Refuse a verified repair target when its pull request or target branch has moved since then. */
export async function recheckRepairTarget(
  target: VerifiedRepairTarget,
  deps: ResolveCliDeps = {},
): Promise<void> {
  const { repository, number, worktree } = target;
  const { pr, baseTip } = await readLiveRepair(
    { repository, pullRequest: number },
    worktree,
    deps,
  );
  if (
    pr.headRefName !== target.branch || pr.headRefOid !== target.head ||
    pr.baseRefName !== target.baseBranch || baseTip !== target.baseTip
  ) {
    throw new Error("The pull request or its target branch moved before delivery");
  }
}

async function resolveFromDirector(
  args: string[],
  deps: ResolveCliDeps,
): Promise<ResolveCliResult> {
  try {
    const selected = parseDirectorRepairArgs(args);
    const target = repairTargetFromArgs(selected);
    const inspect = async (
      expected?: { generation: number; workerSession: string },
    ): Promise<DirectorBoundRepairTarget> => {
      const verified = await (deps.verifyDirector ?? verifyDirectorRepair)(
        selected.runId,
        target,
        selected.repoDir,
        {
          ...deps.directorOptions,
          allowStartedPrWorker: true,
          ...(expected
            ? {
              expectedGeneration: expected.generation,
              expectedWorkerSession: expected.workerSession,
            }
            : {}),
        },
      );
      const checkout = await (deps.checkoutRepo ?? originRepo)(selected.repoDir);
      if (!checkout) throw new Error("the repair checkout's GitHub origin cannot be read");
      if (checkout.toLowerCase() !== target.repository.toLowerCase()) {
        throw new Error(`the target is in ${target.repository}, not this checkout's ${checkout}`);
      }
      const checkoutBranch = await (deps.checkoutBranch ?? currentBranch)(selected.repoDir);
      if (!checkoutBranch) throw new Error("the repair checkout branch cannot be read");
      const localHead = await (deps.checkoutHead ?? currentHead)(selected.repoDir);
      if (!localHead || !isCommitSha(localHead)) {
        throw new Error("the repair checkout HEAD commit cannot be read");
      }
      const { pr, baseTip } = await readLiveRepair(target, selected.repoDir, deps);
      if (checkoutBranch !== pr.headRefName && checkoutBranch !== `fix-pr/${target.pullRequest}`) {
        throw new Error("the repair checkout branch does not match the pull request");
      }
      if (
        localHead !== pr.headRefOid &&
        reassignedRepairHead(verified.run, verified.assignment) !== localHead
      ) {
        throw new Error("the repair checkout commit does not match the live pull request head");
      }
      const action = verified.assignment.prAction;
      if (action) {
        if (pr.headRefOid !== action.head) {
          throw new Error("the pull request head commit moved since the handoff");
        }
        if (pr.baseRefName !== action.baseBranch) {
          throw new Error("the pull request base branch changed since the handoff");
        }
        if (baseTip !== action.baseTip) {
          throw new Error("the target branch tip moved since the handoff");
        }
      }
      const recordedPr = verified.assignment.pullRequest;
      if (recordedPr?.verifiedHead && pr.headRefOid !== recordedPr.verifiedHead) {
        throw new Error("the pull request head commit moved since the recorded assignment");
      }
      if (recordedPr?.baseBranch && pr.baseRefName !== recordedPr.baseBranch) {
        throw new Error("the pull request base branch changed since the recorded assignment");
      }
      if (recordedPr?.baseTip && baseTip !== recordedPr.baseTip) {
        throw new Error("the target branch tip moved since the recorded assignment");
      }
      return {
        repo: target.repository,
        number: target.pullRequest,
        branch: pr.headRefName,
        build: null,
        director: {
          runId: verified.run.runId,
          coordinatorSession: verified.run.coordinator.sessionId,
          coordinatorGeneration: verified.run.coordinator.generation,
          assignment: verified.assignment.key,
          handoffId: target.handoffId,
          workerTool: verified.assignment.worker.tool,
          workerModel: verified.assignment.worker.model,
          workerSession: verified.workerSession,
          workerAuthor: verified.workerAuthor,
          worktree: verified.worktree,
          checkoutBranch,
          head: pr.headRefOid,
          baseBranch: pr.baseRefName,
          reportedBase: pr.baseRefOid,
          baseTip,
          localHead,
        },
      };
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const first = await inspect();
      const second = await inspect({
        generation: first.director.coordinatorGeneration,
        workerSession: first.director.workerSession,
      });
      if (JSON.stringify(first) === JSON.stringify(second)) {
        return { ok: true, target: second };
      }
      const { reportedBase: _firstBase, ...firstRest } = first.director;
      const { reportedBase: _secondBase, ...secondRest } = second.director;
      if (
        attempt === 0 &&
        first.repo === second.repo && first.number === second.number &&
        first.branch === second.branch &&
        JSON.stringify(firstRest) === JSON.stringify(secondRest)
      ) {
        continue;
      }
      return refuse(
        "Director repair ownership, worker, checkout or pull request refs changed during verification",
      );
    }
    return refuse("Director repair pull request base metadata kept changing during verification");
  } catch (error) {
    return refuse(
      error instanceof Error ? error.message : "the Director repair cannot be verified",
    );
  }
}

async function originRepo(repoDir?: string): Promise<string | null> {
  try {
    const result = await new Deno.Command("git", {
      args: ["remote", "get-url", "--push", "--all", "origin"],
      cwd: repoDir,
      stdout: "piped",
      stderr: "piped",
    }).output();
    return result.code === 0 ? githubRepository(new TextDecoder().decode(result.stdout)) : null;
  } catch {
    return null;
  }
}

const refuse = (reason: string): ResolveCliResult => ({ ok: false, reason });

/** Resolve and verify the target; every failure, including a lookup error, is a refusal. */
async function verifyTarget(
  callArgs: string,
  checkoutRepo: string | null,
  deps: ResolveCliDeps,
  call?: CodexSkillCall,
): Promise<ResolveCliResult> {
  const assignment = parseFixPrAssignment(callArgs);
  if (assignment.kind === "refused") return refuse(assignment.reason);
  if (
    assignment.kind === "terra" &&
    (!call?.messageRef || !call.timestamp || !Number.isFinite(Date.parse(call.timestamp)))
  ) {
    return refuse("the Terra assignment requires a readable human message reference and time");
  }
  // A link naming another repository is refused before any CircleCI or GitHub lookup.
  const parsed = parseFixPrTarget(callArgs);
  const named = parsed.ok ? parsed.target.repo : null;
  if (checkoutRepo && named && named.toLowerCase() !== checkoutRepo.toLowerCase()) {
    return refuse(`the target is in ${named}, not this checkout's ${checkoutRepo}`);
  }
  const resolution = await resolveFixPrTarget(callArgs, checkoutRepo, deps);
  if (resolution.kind !== "resolved") return refuse(resolution.reason);
  const { ref } = resolution;
  if (checkoutRepo && ref.repo.toLowerCase() !== checkoutRepo.toLowerCase()) {
    return refuse(`the target is in ${ref.repo}, not this checkout's ${checkoutRepo}`);
  }
  let pr: PullRequestState;
  try {
    const view = await (deps.runGh ?? runGhCommand)([
      "pr",
      "view",
      String(ref.number),
      "--repo",
      ref.repo,
      "--json",
      PR_FIELDS,
    ]);
    if (view.code !== 0) return refuse("GitHub could not be read for the pull request");
    pr = JSON.parse(view.stdout);
  } catch {
    return refuse("GitHub returned malformed pull request data");
  }
  if (
    !pr || typeof pr !== "object" || pr.number !== ref.number ||
    typeof pr.headRefName !== "string"
  ) {
    return refuse("GitHub returned malformed pull request data");
  }
  if (pr.state !== "OPEN") {
    return refuse(`pull request ${ref.repo}#${ref.number} is ${pr.state}, not open`);
  }
  if (
    pr.isCrossRepository !== false ||
    pr.headRepository?.nameWithOwner?.toLowerCase() !== ref.repo.toLowerCase()
  ) {
    return refuse("the pull request comes from another repository (a fork)");
  }
  if (!pr.headRefName || pr.headRefName === "dev" || pr.headRefName === "main") {
    return refuse(`the pull request's head branch '${pr.headRefName}' is protected`);
  }
  if (resolution.branch !== undefined && resolution.branch !== pr.headRefName) {
    return refuse("the pull request's head branch no longer matches the build");
  }
  return {
    ok: true,
    target: {
      repo: ref.repo,
      number: ref.number,
      branch: pr.headRefName,
      build: resolution.build ?? null,
      ...(assignment.kind === "terra" && call?.messageRef && call.timestamp
        ? {
          assignment: {
            model: "Terra" as const,
            effort: "xhigh" as const,
            messageRef: call.messageRef,
            timestamp: call.timestamp,
          },
        }
        : {}),
    },
  };
}

/** Why no typed call could be read, named as precisely as the environment allows. */
function noTypedCallReason(env: SessionEnv): string {
  const read = (name: string) => {
    try {
      return env(name);
    } catch {
      return undefined;
    }
  };
  if (read("WJT_UNATTENDED") === "1") return "an unattended run has no typed fix-pr call";
  const codex = read("CODEX_THREAD_ID");
  const claude = read("CLAUDE_CODE_SESSION_ID");
  if (codex && claude) {
    return "both CODEX_THREAD_ID and CLAUDE_CODE_SESSION_ID are set, so the session cannot be told";
  }
  if (!codex && !claude && !read("AGY_CONVERSATION_ID")) {
    return "no session is named (CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID or AGY_CONVERSATION_ID)";
  }
  return "no typed skill call could be read: the session record is missing or unreadable, " +
    "or this is a helper's turn";
}

/** `--from-session [--repo-dir <path>]`: verify the newest call typed in the live session. */
async function resolveFromSession(
  args: string[],
  deps: ResolveCliDeps,
): Promise<ResolveCliResult> {
  let repoDir: string | undefined;
  let workerTask: string | undefined;
  let fromSession = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--from-session") fromSession++;
    else if (arg === "--repo-dir" || arg.startsWith("--repo-dir=")) {
      if (repoDir !== undefined) return refuse("--repo-dir was given more than once");
      repoDir = arg === "--repo-dir" ? args[++i] : arg.slice("--repo-dir=".length);
      if (!repoDir || repoDir.startsWith("--")) {
        return refuse("--repo-dir requires a repository directory");
      }
    } else if (arg === "--worker-task") {
      if (workerTask !== undefined) return refuse("--worker-task was given more than once");
      workerTask = args[++i];
      if (!workerTask || !/^\/root\/[a-z0-9_]+$/.test(workerTask)) {
        return refuse("--worker-task requires a direct Codex task path");
      }
    } else {
      return refuse(`--from-session reads the call from the session; '${arg}' is not accepted`);
    }
  }
  if (fromSession !== 1) return refuse("--from-session was given more than once");
  const env = deps.env ?? ((name: string) => Deno.env.get(name));
  let call;
  try {
    call = await (deps.readSkillCall ?? (() => readTypedSkillCall(env)))();
  } catch (error) {
    if (error instanceof UncertainAuthorship) return refuse(error.message);
    throw error;
  }
  if (!call) return refuse(noTypedCallReason(env));
  if (!isFixPrSkill(call.name)) {
    return refuse(`the newest skill call typed in this session is '${call.name}', not fix-pr`);
  }
  // Only --repo-dir names a checkout to match. The task always runs with web-jam-tools as its
  // working directory, so reading that origin without --repo-dir would bind every call to
  // web-jam-tools: a target in another repository would be refused and a bare number would
  // resolve there instead of being refused for lack of a checkout.
  const checkoutRepo = repoDir === undefined
    ? null
    : await (deps.checkoutRepo ?? originRepo)(repoDir);
  if (repoDir !== undefined && !checkoutRepo) {
    return refuse(`the GitHub repository of --repo-dir '${repoDir}' could not be read`);
  }
  const result = await verifyTarget(call.arguments, checkoutRepo, deps, call);
  if (!result.ok || workerTask === undefined) return result;
  if (!result.target.assignment) return refuse("--worker-task requires a Terra assignment");
  try {
    const parent = await readCodexTypedSession({ env });
    if (
      !parent.latestSkillCall || parent.latestSkillCall.messageRef !== call.messageRef ||
      parent.latestSkillCall.timestamp !== call.timestamp ||
      parent.latestSkillCall.text !== call.text
    ) {
      return refuse("the originating Codex call changed during worker selection");
    }
    const worker = await (deps.findTerraWorker ?? findTerraRepairWorker)({
      parent: parent.threadId,
      taskPath: workerTask,
      after: result.target.assignment.timestamp,
    }, { env });
    const currentTarget = await verifyTarget(call.arguments, checkoutRepo, deps, call);
    if (!currentTarget.ok) return currentTarget;
    if (
      currentTarget.target.repo.toLowerCase() !== result.target.repo.toLowerCase() ||
      currentTarget.target.number !== result.target.number ||
      currentTarget.target.branch !== result.target.branch ||
      currentTarget.target.build !== result.target.build
    ) {
      return refuse("the pull request target changed during worker selection");
    }
    const currentParent = await readCodexTypedSession({ env });
    if (
      currentParent.threadId !== parent.threadId ||
      !currentParent.latestSkillCall ||
      currentParent.latestSkillCall.messageRef !== call.messageRef ||
      currentParent.latestSkillCall.timestamp !== call.timestamp ||
      currentParent.latestSkillCall.text !== call.text
    ) {
      return refuse("the originating Codex call changed during worker selection");
    }
    return { ok: true, target: { ...currentTarget.target, worker } };
  } catch {
    return refuse("the direct Terra worker evidence could not be verified");
  }
}

/** Explicit `<arguments>` or `--from-session [--repo-dir <path>]`; every failure is a refusal. */
export async function resolveTargetCli(
  args: string[],
  deps: ResolveCliDeps = {},
): Promise<ResolveCliResult> {
  if (
    args.includes("--director-run") ||
    args.some((arg) => ["--assignment", "--handoff", "--target"].includes(arg))
  ) return resolveFromDirector(args, deps);
  if (args.includes("--from-session")) return resolveFromSession(args, deps);
  const flag = args.find((arg) => arg.startsWith("--"));
  if (flag) {
    return refuse(`'${flag}' is not supported; pass the call's arguments or --from-session`);
  }
  return verifyTarget(args.join(" "), await (deps.checkoutRepo ?? originRepo)(), deps);
}

if (import.meta.main) {
  if (Deno.args.length === 1 && Deno.args[0] === "--help") {
    console.log("usage: deno task fix-pr:resolve-target <the /fix-pr call's arguments>");
    console.log(
      "       deno task fix-pr:resolve-target --from-session [--repo-dir <path>] [--worker-task /root/<task>]",
    );
    console.log(
      "       deno task director:resolve-repair --director-run <id> --assignment <repo#issue> --handoff <id> --target <repo#pr> --repo-dir <path>",
    );
    console.log("Prints { repo, number, branch, build } as JSON, or exits 1 with the refusal.");
    Deno.exit(0);
  }
  const result = await resolveTargetCli([...Deno.args]);
  if (!result.ok) {
    console.error(`Refused: ${result.reason}`);
    Deno.exit(1);
  }
  console.log(JSON.stringify(result.target));
}

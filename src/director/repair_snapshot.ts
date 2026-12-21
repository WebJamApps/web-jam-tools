/** Independently snapshot live GitHub, Git and Director evidence for a prepared repair. */
import { githubRepository } from "../../hooks/lib/fix_run.ts";
import { type RepairContextOptions, verifyDirectorRepair } from "./repair_context.ts";
import type { RepairTarget } from "./repair_authority.ts";
import type { RepairPushSnapshot } from "./repair_gate.ts";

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
  prepared: PreparedPush;
}
type CommandResult = { code: number; stdout: string };
export interface SnapshotDeps extends RepairContextOptions {
  runGit?: (args: string[], cwd: string) => Promise<CommandResult>;
  readPr?: (repo: string, number: number) => Promise<unknown>;
  readChecks?: (path: string) => Promise<string>;
}
async function git(args: string[], cwd: string): Promise<CommandResult> {
  const result = await new Deno.Command("git", { args, cwd, stdout: "piped", stderr: "piped" })
    .output();
  return { code: result.code, stdout: new TextDecoder().decode(result.stdout) };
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
): Promise<RepairPushSnapshot> {
  const verified = await verifyDirectorRepair(request.runId, request.target, request.repoDir, deps);
  const run = deps.runGit ?? git;
  const call = async (...args: string[]) => {
    const result = await run(args, request.repoDir);
    if (result.code !== 0) throw new Error(`Git could not verify ${args[0]}`);
    return result.stdout.trim();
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
  if (verifiedTarget && pr.headRefName !== verifiedTarget.branch) {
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
  const baseRemote = (await call("ls-remote", "--heads", "origin", baseRef)).split(/\s+/);
  if (
    baseRemote.length !== 2 || baseRemote[1] !== baseRef || !oid(baseRemote[0]) ||
    baseRemote[0] !== request.prepared.baseCommit
  ) {
    throw new Error("The live target branch cannot be verified");
  }
  if (action && baseRemote[0] !== action.baseTip) {
    throw new Error("The target branch tip changed since the handoff");
  }
  await call("merge-base", "--is-ancestor", baseRemote[0], localCommit);
  const ref = `refs/heads/${pr.headRefName}`;
  const remote = await call("ls-remote", "--heads", "origin", ref);
  const parts = remote.split(/\s+/);
  if (parts.length !== 2 || parts[1] !== ref || !oid(parts[0]) || parts[0] !== pr.headRefOid) {
    throw new Error("The remote ref and live pull request head do not agree");
  }
  const ancestry = await run(
    ["merge-base", "--is-ancestor", parts[0], localCommit],
    request.repoDir,
  );
  if (ancestry.code !== 0 && ancestry.code !== 1) {
    throw new Error("The remote ancestry cannot be verified");
  }
  const checkSummary = checks(
    await (deps.readChecks ?? Deno.readTextFile)(request.checksFile),
    request.prepared,
  );
  return {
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
    remoteCommit: parts[0],
    baseCommit: baseRemote[0],
    historyRewritten: ancestry.code === 1,
    checkSummary,
  };
}

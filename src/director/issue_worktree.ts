/** Associate the unique checkout created for an already guarded issue assignment. */
import { join } from "@std/path";
import { requireOwnedRun } from "./authority.ts";
import { verifyAgyWorktree } from "./dispatch.ts";
import { readGitEvidence, worktreeFingerprint } from "./progress.ts";
import type { WorkDestination } from "./inventory_record.ts";
import { githubPullRequests } from "./pull_requests.ts";
import { localRecoverySource } from "./recovery_source.ts";
import { activeAssignment, type Assignment } from "./record.ts";
import { associateVerifiedIssueWorktree, type DirectorOptions } from "./run.ts";
import { listRuns } from "./store.ts";

export interface IssueWorktreeSource {
  stopped(assignment: Assignment): Promise<boolean>;
  inspect(assignment: Assignment): Promise<{ path: string; digest: string }>;
}

/** No caller-supplied path: enumerate all local worktrees and require one matching issue branch. */
export function localIssueWorktreeSource(options: DirectorOptions = {}, deps: {
  list?: (directory: string) => Promise<string>;
  verify?: typeof verifyAgyWorktree;
  fingerprint?: typeof worktreeFingerprint;
  realPath?: typeof Deno.realPath;
  stopped?: (assignment: Assignment) => Promise<boolean>;
} = {}): IssueWorktreeSource {
  return {
    stopped: deps.stopped ?? (async (assignment) => {
      const observed = await localRecoverySource(options)(assignment);
      return observed.worker === "stopped";
    }),
    async inspect(assignment) {
      const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME");
      const [owner, repo] = assignment.repository.split("/");
      if (!home || owner.toLowerCase() !== "webjamapps" || !repo) {
        throw new Error("Repository unavailable");
      }
      const directory = join(home, "WebJamApps", repo);
      const list = deps.list ?? (async (cwd: string) => {
        const result = await new Deno.Command("git", {
          args: ["worktree", "list", "--porcelain", "-z"],
          cwd,
          stdin: "null",
          stdout: "piped",
          stderr: "null",
        }).output();
        if (!result.success || result.stdout.length > 8 * 1024 * 1024) {
          throw new Error("Worktree list unavailable");
        }
        return new TextDecoder().decode(result.stdout);
      });
      const raw = await list(directory);
      if (typeof raw !== "string" || !raw.endsWith("\0\0")) {
        throw new Error("Worktree list incomplete");
      }
      const matches: string[] = [];
      for (const block of raw.split("\0\0").filter(Boolean)) {
        const fields = block.split("\0"),
          paths = fields.filter((field) => field.startsWith("worktree "));
        const branches = fields.filter((field) => field.startsWith("branch "));
        if (paths.length !== 1 || branches.length > 1) throw new Error("Worktree list ambiguous");
        const branch = branches[0]?.slice("branch refs/heads/".length);
        if (branches.length && !branches[0].startsWith("branch refs/heads/")) {
          throw new Error("Worktree branch invalid");
        }
        const match = branch && /^agy\/([1-9][0-9]*)-[A-Za-z0-9._-]+$/.exec(branch);
        if (match?.[1] === String(assignment.number)) {
          matches.push(paths[0].slice("worktree ".length));
        }
      }
      if (matches.length !== 1 || !matches[0].startsWith("/tmp/agy-worktrees/")) {
        throw new Error("The issue does not have a unique isolated checkout");
      }
      const path = await (deps.realPath ?? Deno.realPath)(matches[0]);
      if (
        !await (deps.verify ?? verifyAgyWorktree)(path, assignment.repository, assignment.number)
      ) {
        throw new Error("The issue checkout origin or branch is unverified");
      }
      return { path, digest: await (deps.fingerprint ?? worktreeFingerprint)(path) };
    },
  };
}

/** A successful listing with the target present distinguishes a new branch
 * from missing access. Never treat a failed Git read as an absent branch. */
export async function issueDestination(
  a: Assignment,
  options: DirectorOptions = {},
  source: {
    inspect: IssueWorktreeSource["inspect"];
    git: typeof readGitEvidence;
    read: ReturnType<typeof githubPullRequests>["read"];
  } = {
    inspect: localIssueWorktreeSource(options).inspect,
    git: readGitEvidence,
    read: githubPullRequests().read,
  },
): Promise<WorkDestination> {
  const observed = await source.inspect(a);
  if (observed.path !== a.worktree || observed.digest !== a.worktreeDigest) {
    throw new Error("Issue checkout changed");
  }
  const git = async (...args: string[]) =>
    new TextDecoder("utf-8", { fatal: true }).decode(await source.git(observed.path, args))
      .trimEnd();
  const branch = await git("symbolic-ref", "--short", "HEAD");
  if (!branch.startsWith("agy/" + a.number + "-")) throw new Error("Unexpected issue branch");
  const repository = a.repository;
  const pr = a.pullRequest ? await source.read(repository, a.pullRequest.number) : undefined;
  if (
    pr &&
    (pr.number !== a.pullRequest?.number ||
      pr.repository.toLowerCase() !== repository.toLowerCase() || pr.state !== "open" ||
      pr.headBranch !== branch ||
      pr.headRepository?.toLowerCase() !== repository.toLowerCase() ||
      pr.head !== a.pullRequest?.verifiedHead || pr.baseBranch !== a.pullRequest?.baseBranch)
  ) throw new Error("Issue PR changed");
  const target = pr?.baseBranch ?? "dev";
  const refs = new Map<string, string>();
  const listing = await git(
    "ls-remote",
    "--heads",
    "origin",
    "refs/heads/" + target,
    "refs/heads/" + branch,
  );
  for (const row of listing.split("\n")) {
    const m = /^([a-f0-9]{40})\trefs\/heads\/(.+)$/.exec(row);
    if (!m || ![branch, target].includes(m[2]) || refs.has(m[2])) {
      throw new Error("Unreadable issue destination");
    }
    refs.set(m[2], m[1]);
  }
  const targetTip = refs.get(target), remote = refs.get(branch) ?? null;
  if (!targetTip || (pr && pr.head !== remote)) throw new Error("Unverified issue destination");
  const recordedTargetTip = a.pullRequest?.baseTip;
  return {
    repository,
    branch,
    target,
    targetTip,
    remote,
    ...(pr ? { pr: pr.number } : {}),
    ...(recordedTargetTip && recordedTargetTip !== targetTip
      ? { recordedTargetTip, targetMoved: true }
      : {}),
  };
}

export async function observeIssueWorktree(
  runId: string,
  key: string,
  options: DirectorOptions = {},
  source: IssueWorktreeSource = localIssueWorktreeSource(options),
) {
  const { record } = await requireOwnedRun(runId, options);
  const assignment = activeAssignment(record, key);
  if (
    !assignment || assignment.status !== "dispatched" || assignment.skill !== "work-issue" ||
    assignment.targetKind === "pr" || !assignment.worker.sessionRef ||
    assignment.handoffs.at(-1)?.outcome?.status !== "dispatched" ||
    (assignment.continuation && assignment.continuation.outcome?.status !== "observed")
  ) {
    throw new Error("A stopped, guarded issue assignment is required");
  }
  const runs = await listRuns(options);
  if (
    runs.some((item) => "unreadable" in item) ||
    runs.some((item) =>
      "record" in item && item.runId !== runId &&
      item.record.assignments.some((other) =>
        other.key.toLowerCase() === key.toLowerCase() &&
        ["intended", "dispatched", "uncertain", "identity-mismatch"].includes(other.status)
      )
    )
  ) {
    throw new Error("Issue ownership is ambiguous");
  }
  if (!await source.stopped(assignment)) {
    throw new Error("Worker identity or stopped state is unverified");
  }
  const before = await source.inspect(assignment);
  if (!await source.stopped(assignment)) {
    throw new Error("Worker resumed during checkout inspection");
  }
  const after = await source.inspect(assignment);
  if (
    JSON.stringify(before) !== JSON.stringify(after) || !/^[0-9a-f]{64}$/.test(after.digest) ||
    (assignment.worktree !== undefined && assignment.worktree !== after.path)
  ) {
    throw new Error("The worker checkout changed during inspection");
  }
  return await associateVerifiedIssueWorktree(runId, assignment, after, options);
}

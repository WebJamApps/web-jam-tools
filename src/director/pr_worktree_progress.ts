/** Capture a stopped PR repair worker's new checkout without trusting its report. */
import { requireOwnedRun } from "./authority.ts";
import type { WorkDestination } from "./inventory_record.ts";
import type { RunRecord } from "./record.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { localRecoverySource } from "./recovery_source.ts";
import { activeAssignment, type Assignment } from "./record.ts";
import { verifyRepairCheckout } from "./repair_checkout.ts";
import { type DirectorOptions, recordVerifiedPrWorktree } from "./run.ts";

export interface PrWorktreeSource {
  pullRequests: PullRequestSource;
  stopped(assignment: Assignment): Promise<boolean>;
  head(path: string): Promise<string>;
  verify(repository: string, number: number, path: string, head: string): Promise<string>;
}

export function localPrWorktreeSource(options: DirectorOptions = {}): PrWorktreeSource {
  const recovery = localRecoverySource(options);
  return {
    pullRequests: githubPullRequests(),
    async stopped(assignment) {
      const result = await recovery({
        ...assignment,
        worktree: undefined,
        worktreeDigest: undefined,
      });
      return result.worker === "stopped";
    },
    async head(path) {
      const result = await new Deno.Command("git", {
        args: ["rev-parse", "--verify", "HEAD^{commit}"],
        cwd: path,
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output();
      const value = new TextDecoder().decode(result.stdout).trim();
      if (!result.success || !/^[0-9a-f]{40}$/i.test(value)) {
        throw new Error("Repair head is unreadable");
      }
      return value;
    },
    verify: (repository, number, path, head) =>
      verifyRepairCheckout(repository, number, path, head, options),
  };
}

/** A repair's temporary fix-pr branch is never the publication destination. */
export async function repairDestination(
  record: RunRecord,
  a: Assignment,
  source: PrWorktreeSource,
): Promise<WorkDestination> {
  const action = a.prAction;
  const matches = record.repairCheckouts?.filter((c) =>
    c.status === "consumed" && c.path === a.worktree &&
    c.repository.toLowerCase() === a.repository.toLowerCase() && c.number === a.number &&
    c.head === action?.head && c.baseBranch === action.baseBranch && c.baseTip === action.baseTip
  );
  const branch = a.handoffs.at(-1)?.verifiedTarget?.branch ?? matches?.[0]?.headBranch;
  if (
    !action || !a.worktree || action.worktree !== a.worktree || matches?.length !== 1 || !branch ||
    (matches[0].headBranch && matches[0].headBranch !== branch)
  ) throw new Error("Unverified repair destination");
  const head = await source.head(a.worktree);
  const verified = await source.verify(a.repository, a.number, a.worktree, head);
  const pr = await source.pullRequests.read(a.repository, a.number);
  const tip = await source.pullRequests.baseTip(a.repository, action.baseBranch);
  if (
    verified !== a.worktreeDigest || pr.number !== a.number || pr.state !== "open" ||
    pr.repository.toLowerCase() !== a.repository.toLowerCase() ||
    pr.headRepository?.toLowerCase() !== a.repository.toLowerCase() || pr.headBranch !== branch ||
    ![action.head, head].includes(pr.head) || pr.baseBranch !== action.baseBranch ||
    tip !== action.baseTip
  ) {
    throw new Error("Repair destination changed");
  }
  return {
    repository: a.repository,
    branch,
    target: action.baseBranch,
    targetTip: tip,
    remote: pr.head,
    pr: a.number,
  };
}

export async function observePrWorktree(
  runId: string,
  key: string,
  options: DirectorOptions = {},
  source: PrWorktreeSource = localPrWorktreeSource(options),
) {
  const { record } = await requireOwnedRun(runId, options);
  const assignment = activeAssignment(record, key), action = assignment?.prAction;
  if (
    !assignment || assignment.status !== "dispatched" || !assignment.pullRequest ||
    assignment.skill !== "fix-pr" || !assignment.worker.sessionRef || !assignment.worktree ||
    !action ||
    assignment.worktree !== action.worktree ||
    assignment.handoffs.at(-1)?.outcome?.status !== "dispatched" ||
    (assignment.continuation && assignment.continuation.outcome?.status !== "observed")
  ) {
    throw new Error("A stopped verified PR repair worker is required");
  }
  const claims = (record.repairCheckouts ?? []).filter((claim) =>
    claim.status === "consumed" &&
    claim.repository.toLowerCase() === assignment.repository.toLowerCase() &&
    claim.number === assignment.pullRequest!.number &&
    claim.path === assignment.worktree && claim.head === action.head &&
    claim.baseTip === action.baseTip &&
    claim.baseBranch === action.baseBranch
  );
  if (claims.length !== 1) throw new Error("A matching guarded repair checkout claim is required");
  const sourceBranch = assignment.handoffs.at(-1)?.verifiedTarget?.branch ?? claims[0].headBranch;
  const inspect = async () => {
    if (!await source.stopped(assignment)) {
      throw new Error("The PR repair worker is not verified stopped");
    }
    const head = await source.head(assignment.worktree!);
    const digest = await source.verify(
      assignment.repository,
      assignment.pullRequest!.number,
      assignment.worktree!,
      head,
    );
    const pr = await source.pullRequests.read(
      assignment.repository,
      assignment.pullRequest!.number,
    );
    const base = await source.pullRequests.baseTip(assignment.repository, action.baseBranch);
    if (
      pr.repository.toLowerCase() !== assignment.repository.toLowerCase() ||
      pr.number !== assignment.pullRequest!.number ||
      pr.state !== "open" ||
      pr.headRepository?.toLowerCase() !== assignment.repository.toLowerCase() ||
      (sourceBranch !== undefined && pr.headBranch !== sourceBranch) ||
      pr.baseBranch !== action.baseBranch || base !== action.baseTip ||
      ![action.head, head].includes(pr.head) ||
      !/^[0-9a-f]{64}$/i.test(digest) || await source.head(assignment.worktree!) !== head
    ) {
      throw new Error("The PR or repair checkout changed");
    }
    return { head, digest, prHead: pr.head, base };
  };
  const first = await inspect(), second = await inspect();
  if (JSON.stringify(first) !== JSON.stringify(second)) {
    throw new Error("The PR repair evidence changed");
  }
  return await recordVerifiedPrWorktree(runId, assignment, second.digest, options);
}

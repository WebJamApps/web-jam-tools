/** Reserve an unowned PR before creating its isolated, non-destructive repair checkout. */
import { join } from "@std/path";
import { requireOwnedRun } from "./authority.ts";
import { verifiedPrCheckout } from "./agy_pr_guard.ts";
import { compareBaseToTip } from "./branch_target.ts";
import { githubOriginMatches } from "./origin.ts";
import type { QueueSource } from "./queue_run.ts";
import { reviewQueue } from "./review_queue.ts";
import { refreshReviewQueue } from "./queue_run.ts";
import { localRecoverySource } from "./recovery_source.ts";
import type { RecoverySources } from "./recovery.ts";
import {
  advanceRepairCheckout,
  type DirectorOptions,
  recordStartRefusal,
  refreshCreatedRepairCheckout,
  refreshPullRequestRun,
  releaseRecoveryHold,
  reserveRepairCheckout,
} from "./run.ts";
import { hasBlockingQuestion } from "./record.ts";
import { readRun } from "./store.ts";

type GitResult = { code: number; stdout: string };
type Git = (cwd: string, args: string[]) => Promise<GitResult>;
export interface RepairCheckoutDependencies {
  git?: Git;
  absent?: (path: string) => Promise<boolean>;
  verify?: typeof verifiedPrCheckout;
  realPath?: typeof Deno.realPath;
  inspectWorker?: NonNullable<RecoverySources["inspect"]>;
}

const git: Git = async (cwd, args) => {
  const result = await new Deno.Command("git", {
    args,
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (result.stdout.length > 1024 * 1024) throw new Error("Git checkout evidence is too large");
  return { code: result.code, stdout: new TextDecoder().decode(result.stdout).trim() };
};
const absent = async (path: string) => {
  try {
    await Deno.lstat(path);
    return false;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return true;
    throw error;
  }
};

/** Recheck the claimed checkout's origin, head, branch and shared target-clone identity. */
export async function verifyRepairCheckout(
  repository: string,
  number: number,
  path: string,
  head: string,
  options: DirectorOptions = {},
  dependencies: RepairCheckoutDependencies = {},
): Promise<string> {
  const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME"),
    repo = repository.split("/")[1];
  if (!home || !repo || path !== `/tmp/fix-pr-${number}`) {
    throw new Error("The repair checkout target is invalid");
  }
  const directory = join(home, "WebJamApps", repo), runGit = dependencies.git ?? git;
  const digest = await (dependencies.verify ?? verifiedPrCheckout)(repository, path, head);
  const [branchRead, common, checkoutCommon] = await Promise.all([
    runGit(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    runGit(directory, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    runGit(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  ]);
  const realPath = dependencies.realPath ?? Deno.realPath;
  if (
    branchRead.code !== 0 || branchRead.stdout !== `fix-pr/${number}` || common.code !== 0 ||
    checkoutCommon.code !== 0 ||
    await realPath(common.stdout) !== await realPath(checkoutCommon.stdout)
  ) {
    throw new Error("The repair checkout is not registered to the target repository");
  }
  return digest;
}

/** Prepare the checkout, saving why when an ordered run's oldest repair cannot start. */
export async function prepareRepairCheckout(
  ...given: Parameters<typeof createRepairCheckout>
): ReturnType<typeof createRepairCheckout> {
  try {
    return await createRepairCheckout(...given);
  } catch (error) {
    const [runId, repository, number, , options] = given;
    // A claim that got as far as local creation stays active, so it is not saved as a refusal.
    await recordStartRefusal(runId, { repository, number, skill: "fix-pr" }, error, options);
    throw error;
  }
}

async function createRepairCheckout(
  runId: string,
  repository: string,
  number: number,
  source: QueueSource,
  options: DirectorOptions = {},
  dependencies: RepairCheckoutDependencies = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  if (
    !source.pullRequests || !Number.isSafeInteger(number) || number < 1 ||
    repository.split("/")[0].toLowerCase() !== "webjamapps"
  ) throw new Error("A current PR source and supported repository are required");
  if (record.scope.kind === "prs") {
    if (record.scope.order === "oldest-first") {
      await refreshReviewQueue(runId, source, undefined, options);
    } else await refreshPullRequestRun(runId, source.pullRequests, options);
  }
  const initial = await source.inspect(repository, number);
  const pr = initial.pullRequest, action = reviewQueue([initial]).items[0]?.action;
  if (
    pr.repository.toLowerCase() !== repository.toLowerCase() || pr.number !== number ||
    pr.state !== "open" ||
    pr.headRepository?.toLowerCase() !== repository.toLowerCase() ||
    !["repair-base", "fix-small", "fix-implementer"].includes(action ?? "") ||
    initial.activeAuthor !== false || initial.repairInProgress !== false ||
    initial.repairAccess !== "allowed" ||
    !/^[0-9a-f]{40}$/i.test(pr.head) || !initial.currentBaseTip ||
    !/^[0-9a-f]{40}$/i.test(initial.currentBaseTip)
  ) {
    throw new Error("The PR does not have a verified unowned repair to prepare");
  }
  const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME"),
    repo = repository.split("/")[1];
  if (!home || !repo) throw new Error("The local repository is unavailable");
  const directory = join(home, "WebJamApps", repo), path = `/tmp/fix-pr-${number}`;
  const claim = {
    id: crypto.randomUUID(),
    repository,
    number,
    head: pr.head,
    ...(pr.headBranch ? { headBranch: pr.headBranch } : {}),
    baseBranch: pr.baseBranch,
    ...(pr.draft ? { draft: true as const } : {}),
    baseTip: initial.currentBaseTip,
    path,
    status: "reserved" as const,
  };
  await reserveRepairCheckout(runId, claim, options);
  let phase: "reserved" | "fetching" | "creating" = "reserved";
  try {
    const current = await source.inspect(repository, number);
    if (JSON.stringify(current) !== JSON.stringify(initial)) {
      throw new Error("The PR changed before checkout");
    }
    const runGit = dependencies.git ?? git;
    const origin = await runGit(directory, ["remote", "get-url", "origin"]);
    if (origin.code !== 0 || !githubOriginMatches(origin.stdout, repository)) {
      throw new Error("Repository origin is unverified");
    }
    const branch = `fix-pr/${number}`;
    const check = async () => {
      const live = await source.pullRequests!.read(repository, number);
      if (
        live.repository.toLowerCase() !== repository.toLowerCase() || live.number !== number ||
        live.state !== "open" || live.draft !== (claim.draft === true) ||
        live.head !== claim.head ||
        (claim.headBranch !== undefined && live.headBranch !== claim.headBranch) ||
        live.baseBranch !== claim.baseBranch ||
        live.headRepository?.toLowerCase() !== repository.toLowerCase() ||
        await source.pullRequests!.baseTip(repository, claim.baseBranch) !== claim.baseTip
      ) {
        throw new Error("The PR references changed");
      }
    };
    if (!await (dependencies.absent ?? absent)(path)) {
      const current = await readRun(runId, options);
      if (!("record" in current)) throw new Error("The run cannot be read");
      const prior = current.record.assignments.filter((assignment) =>
        assignment.status === "completed" &&
        assignment.skill === "fix-pr" &&
        assignment.repository.toLowerCase() === repository.toLowerCase() &&
        assignment.pullRequest?.number === number && assignment.worktree === path &&
        !!assignment.worktreeDigest &&
        assignment.endedReason === "Verified PR action result"
      );
      const verified = [];
      for (const assignment of prior) {
        const state = await (dependencies.inspectWorker ?? localRecoverySource(options))(
          assignment,
        );
        if (state.worker === "stopped" && state.worktree === "unchanged") verified.push(assignment);
      }
      if (verified.length !== 1) {
        throw new Error("The existing repair checkout has no unique verified stopped owner");
      }
      const digest = await verifyRepairCheckout(
        repository,
        number,
        path,
        claim.head,
        options,
        dependencies,
      );
      if (digest !== verified[0].worktreeDigest) {
        throw new Error("The existing repair checkout changed");
      }
      await check();
      const state = await (dependencies.inspectWorker ?? localRecoverySource(options))(verified[0]);
      if (
        state.worker !== "stopped" || state.worktree !== "unchanged" ||
        await verifyRepairCheckout(repository, number, path, claim.head, options, dependencies) !==
          digest ||
        JSON.stringify(await source.inspect(repository, number)) !== JSON.stringify(initial)
      ) {
        throw new Error("The existing repair checkout changed during inspection");
      }
      await advanceRepairCheckout(runId, claim.id, "reserved", "created", digest, options);
      return { claimId: claim.id, path, head: claim.head, baseTip: claim.baseTip };
    }
    const ref = await runGit(directory, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branch}`,
    ]);
    if (ref.code !== 1) throw new Error("The repair branch already exists or is unreadable");
    await check();
    await advanceRepairCheckout(runId, claim.id, "reserved", "fetching", undefined, options);
    phase = "fetching";
    if ((await runGit(directory, ["fetch", "origin", `refs/pull/${number}/head`])).code !== 0) {
      throw new Error("The PR head could not be fetched");
    }
    const fetched = await runGit(directory, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
    if (fetched.code !== 0 || fetched.stdout !== claim.head) {
      throw new Error("The fetched PR head changed");
    }
    await check();
    const latest = await requireOwnedRun(runId, options);
    if (
      latest.record.recoveryPending !== undefined || latest.record.recoveryHolds?.some((key) =>
        key.toLowerCase() === `pr:${repository}#${number}`.toLowerCase()
      ) ||
      !latest.record.repairCheckouts?.some((item) =>
        item.id === claim.id && item.status === "fetching"
      ) ||
      hasBlockingQuestion(latest.record, `pr:${repository}#${number}`, [])
    ) {
      throw new Error("The repair checkout claim or coordinator changed");
    }
    await advanceRepairCheckout(runId, claim.id, "fetching", "creating", undefined, options);
    phase = "creating";
    if ((await runGit(directory, ["worktree", "add", "-b", branch, path, claim.head])).code !== 0) {
      throw new Error("The isolated repair checkout could not be created");
    }
    const digest = await verifyRepairCheckout(
      repository,
      number,
      path,
      claim.head,
      options,
      dependencies,
    );
    await check();
    await advanceRepairCheckout(runId, claim.id, "creating", "created", digest, options);
    return { claimId: claim.id, path, head: claim.head, baseTip: claim.baseTip };
  } catch (error) {
    if (phase === "reserved") {
      await advanceRepairCheckout(runId, claim.id, "reserved", "cancelled", undefined, options);
    }
    throw error;
  }
}

/** Reconcile an interrupted claim without overwriting or deleting a branch or checkout. */
export async function reconcileRepairCheckout(
  runId: string,
  id: string,
  source: QueueSource,
  options: DirectorOptions = {},
  dependencies: RepairCheckoutDependencies = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  const claim = record.repairCheckouts?.find((item) => item.id === id);
  if (
    !claim || !["reserved", "fetching", "creating", "created"].includes(claim.status) ||
    !source.pullRequests ||
    record.recoveryPending !== undefined ||
    hasBlockingQuestion(record, `pr:${claim.repository}#${claim.number}`, [])
  ) {
    throw new Error("The interrupted repair checkout is unavailable");
  }
  const inspect = async () => {
    const item = await source.inspect(claim.repository, claim.number);
    const pr = item.pullRequest, action = reviewQueue([item]).items[0]?.action;
    if (
      pr.repository.toLowerCase() !== claim.repository.toLowerCase() ||
      pr.number !== claim.number ||
      pr.state !== "open" || pr.draft !== (claim.draft === true) || pr.head !== claim.head ||
      pr.baseBranch !== claim.baseBranch ||
      pr.headRepository?.toLowerCase() !== claim.repository.toLowerCase() ||
      (!item.currentBaseTip ||
        (item.currentBaseTip !== claim.baseTip && claim.status !== "created")) ||
      item.activeAuthor !== false || item.repairInProgress !== false ||
      item.repairAccess !== "allowed" ||
      !["repair-base", "fix-small", "fix-implementer"].includes(action ?? "")
    ) {
      throw new Error("The PR repair evidence changed");
    }
    return item;
  };
  const before = await inspect();
  if (before.currentBaseTip !== claim.baseTip) {
    const tracked = record.pullRequests?.find((item) =>
      item.pullRequest.repository.toLowerCase() === claim.repository.toLowerCase() &&
      item.pullRequest.number === claim.number
    );
    const original = tracked?.pullRequest, live = before.pullRequest;
    const tip = before.currentBaseTip!;
    if (
      !tracked || tracked.obstacle || !original?.headBranch || !live.headBranch ||
      original.headBranch !== live.headBranch || original.head !== claim.head ||
      (claim.headBranch !== undefined && claim.headBranch !== live.headBranch) ||
      original.baseBranch !== claim.baseBranch || original.state !== "open" ||
      original.headRepository?.toLowerCase() !== live.headRepository?.toLowerCase() ||
      !source.pullRequests.compare || !claim.digest
    ) throw new Error("The original repair references cannot be verified");
    const recheck = async () => {
      const current = await inspect();
      if (
        JSON.stringify(current) !== JSON.stringify(before) ||
        await source.pullRequests!.baseTip(claim.repository, claim.baseBranch) !== tip ||
        await verifyRepairCheckout(
            claim.repository,
            claim.number,
            claim.path,
            claim.head,
            options,
            dependencies,
          ) !== claim.digest
      ) {
        throw new Error("The PR or repair checkout changed during refresh");
      }
      compareBaseToTip(
        await source.pullRequests!.compare!(claim.repository, claim.baseTip, tip),
        claim.baseTip,
        tip,
      );
      const after = await inspect();
      if (
        JSON.stringify(after) !== JSON.stringify(before) ||
        await source.pullRequests!.baseTip(claim.repository, claim.baseBranch) !== tip ||
        await verifyRepairCheckout(
            claim.repository,
            claim.number,
            claim.path,
            claim.head,
            options,
            dependencies,
          ) !== claim.digest
      ) {
        throw new Error("The PR or repair checkout changed during refresh");
      }
    };
    await recheck();
    const refreshed = await refreshCreatedRepairCheckout(
      runId,
      record,
      id,
      tip,
      live,
      recheck,
      options,
    );
    const replacement = refreshed.repairCheckouts?.find((item) =>
      item.id !== id && item.status === "created" && item.path === claim.path &&
      item.baseTip === tip
    );
    if (!replacement) throw new Error("The refreshed checkout claim is unavailable");
    return { status: "created", claimId: replacement.id, path: claim.path, baseTip: tip };
  }
  const unstarted = claim.status === "reserved" || claim.status === "fetching";
  const safeToCancel = async () => {
    const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME"),
      repo = claim.repository.split("/")[1];
    if (!home || !repo || !await (dependencies.absent ?? absent)(claim.path)) return false;
    const directory = join(home, "WebJamApps", repo), runGit = dependencies.git ?? git;
    const origin = await runGit(directory, ["remote", "get-url", "origin"]);
    const branch = await runGit(directory, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/fix-pr/${claim.number}`,
    ]);
    return origin.code === 0 && githubOriginMatches(origin.stdout, claim.repository) &&
      branch.code === 1;
  };
  let digest: string | undefined;
  if (unstarted) {
    if (!await safeToCancel()) {
      throw new Error("An unexpected checkout or branch requires investigation");
    }
  } else {
    digest = await verifyRepairCheckout(
      claim.repository,
      claim.number,
      claim.path,
      claim.head,
      options,
      dependencies,
    );
    if (claim.status === "created" && digest !== claim.digest) {
      throw new Error("The saved repair checkout changed");
    }
  }
  const after = await inspect();
  if (
    JSON.stringify(before) !== JSON.stringify(after) || (unstarted && !await safeToCancel()) ||
    (digest && digest !== await verifyRepairCheckout(
          claim.repository,
          claim.number,
          claim.path,
          claim.head,
          options,
          dependencies,
        ))
  ) throw new Error("The repair checkout evidence changed");
  if (unstarted) {
    await advanceRepairCheckout(runId, id, claim.status, "cancelled", undefined, options);
  } else if (claim.status === "creating") {
    await advanceRepairCheckout(runId, id, "creating", "created", digest, options);
  }
  const current = await readRun(runId, options);
  if (!("record" in current)) throw new Error("The run cannot be read");
  const key = `pr:${claim.repository}#${claim.number}`;
  if (current.record.recoveryHolds?.some((item) => item.toLowerCase() === key.toLowerCase())) {
    await releaseRecoveryHold(runId, key, JSON.stringify(current.record), options);
  }
  return { status: unstarted ? "cancelled" : "created", path: claim.path };
}

/** Reserve an unowned PR before creating its isolated, non-destructive repair checkout. */
import { gitLine, gitText } from "./git_output.ts";
import { dirname, join } from "@std/path";
import { requireOwnedRun } from "./authority.ts";
import { verifiedPrCheckout } from "./agy_pr_guard.ts";
import { compareBaseToTip, isBranchName } from "./branch_target.ts";
import { ConfirmedSource } from "./confirmed_source.ts";
import { checkoutIdle } from "./checkout_publication.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import {
  compareReadings,
  readPullRequest,
  reservedInspection,
  sameInspection,
} from "./pr_reading.ts";
import { issueKey, withOperationalBlockers } from "./discovery.ts";
import { type DiscoveryProducer, readDirectorSelection } from "./discovery_seam.ts";
import { discoveryScopeFor } from "./urgent_selection.ts";
import { savedLink, savedLinksFor, verifyIssueLink } from "./issue_pr_links.ts";
import { githubOriginMatches } from "./origin.ts";
import { reviewQueue } from "./review_queue.ts";
import { type LiveStarts, type QueueSource, refreshForStart } from "./queue_run.ts";
import { localRecoverySource } from "./recovery_source.ts";
import type { RecoverySources } from "./recovery.ts";
import {
  advanceRepairCheckout,
  type DirectorOptions,
  refreshCreatedRepairCheckout,
  refreshPullRequestRun,
  releaseRecoveryHold,
  releaseUnusedRepairCheckout,
  reserveRepairCheckout,
  savedClaimSource,
} from "./run.ts";
import {
  type Assignment,
  assignmentAllowances,
  hasBlockingQuestion,
  hasPendingWriteForPr,
  type RunRecord,
} from "./record.ts";
import { DirectorRefusal } from "./identity.ts";
import { readRun, runPaths } from "./store.ts";
import { agyCheckoutIdle } from "./terminal_capacity.ts";

type GitResult = { code: number; stdout: string };
type Git = (cwd: string, args: string[]) => Promise<GitResult>;

export interface LocalRepairState {
  indexClean: boolean;
  separatePatches: string[];
  pendingWrites: string[];
}

export interface RepairCheckoutDependencies {
  discover?: DiscoveryProducer;
  git?: Git;
  absent?: (path: string) => Promise<boolean>;
  verify?: typeof verifiedPrCheckout;
  realPath?: typeof Deno.realPath;
  inspectWorker?: NonNullable<RecoverySources["inspect"]>;
  inspectLocalWork?: (claim: {
    runId: string;
    repository: string;
    number: number;
    path: string;
    head: string;
  }) => Promise<LocalRepairState>;
  possibleLaunch?: (claim: {
    runId: string;
    repository: string;
    number: number;
    path: string;
    head: string;
  }) => Promise<boolean>;
  checkoutIdle?: typeof checkoutIdle;
}

const git: Git = async (cwd, args) => {
  const result = await new Deno.Command("git", {
    args,
    cwd,
    env: { GIT_OPTIONAL_LOCKS: "0" },
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (result.stdout.length > 1024 * 1024) throw new Error("Git checkout evidence is too large");
  return { code: result.code, stdout: gitLine(gitText(result.stdout)) };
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

/**
 * Check, changing nothing, that the local clone can hold this repair. Return the stopped worker's
 * checkout to reuse, or nothing when a new one can be created; refuse with the reason otherwise.
 */
export async function inspectRepairPlace(
  runId: string,
  repository: string,
  number: number,
  head: string,
  options: DirectorOptions = {},
  dependencies: RepairCheckoutDependencies = {},
): Promise<{ assignment: Assignment; digest: string } | undefined> {
  const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME"),
    repo = repository.split("/")[1];
  if (!home || !repo) {
    throw new DirectorRefusal("unreadable", "The local repository is unavailable");
  }
  const directory = join(home, "WebJamApps", repo), path = `/tmp/fix-pr-${number}`;
  const runGit = dependencies.git ?? git;
  const origin = await runGit(directory, ["remote", "get-url", "origin"]);
  if (origin.code !== 0 || !githubOriginMatches(origin.stdout, repository)) {
    throw new DirectorRefusal("unreadable", "Repository origin is unverified");
  }
  if (await (dependencies.absent ?? absent)(path)) {
    const ref = await runGit(directory, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/fix-pr/${number}`,
    ]);
    if (ref.code !== 1) {
      throw new DirectorRefusal("conflict", "The repair branch already exists or is unreadable");
    }
    return undefined;
  }
  const current = await readRun(runId, options);
  if (!("record" in current)) throw new DirectorRefusal("unreadable", "The run cannot be read");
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
    const state = await (dependencies.inspectWorker ?? localRecoverySource(options))(assignment);
    if (state.worker === "stopped" && state.worktree === "unchanged") verified.push(assignment);
  }
  if (verified.length !== 1) {
    throw new DirectorRefusal(
      "conflict",
      "The existing repair checkout has no unique verified stopped owner",
    );
  }
  const digest = await verifyRepairCheckout(
    repository,
    number,
    path,
    head,
    options,
    dependencies,
  );
  if (digest !== verified[0].worktreeDigest) {
    throw new DirectorRefusal("conflict", "The existing repair checkout changed");
  }
  return { assignment: verified[0], digest };
}

export async function prepareRepairCheckout(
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
  let live: LiveStarts | undefined;
  if (record.scope.kind === "prs") {
    if (record.scope.order === "oldest-first") {
      live = await refreshForStart(runId, source, options);
    } else await refreshPullRequestRun(runId, source.pullRequests, options);
  }
  // The claim's live check uses this same evidence, so it judges exactly this repair.
  const initial = live
    ? await live.reread(repository, number, true)
    : await source.inspect(repository, number);
  const pr = initial.pullRequest, action = reviewQueue([initial]).items[0]?.action;
  if (
    pr.repository.toLowerCase() !== repository.toLowerCase() || pr.number !== number ||
    pr.state !== "open" ||
    pr.headRepository?.toLowerCase() !== repository.toLowerCase() ||
    !["repair-base", "fix-small", "fix-implementer"].includes(action ?? "") ||
    initial.activeAuthor !== false || initial.repairInProgress !== false ||
    initial.repairAccess !== "allowed" || !isBranchName(pr.headBranch) ||
    !/^[0-9a-f]{40}$/i.test(pr.head) || !initial.currentBaseTip ||
    !/^[0-9a-f]{40}$/i.test(initial.currentBaseTip)
  ) {
    throw new Error("The PR does not have a verified unowned repair to prepare");
  }
  const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME"),
    repo = repository.split("/")[1];
  if (!home || !repo) throw new Error("The local repository is unavailable");
  const directory = join(home, "WebJamApps", repo), path = `/tmp/fix-pr-${number}`;
  const link = savedLink(record, repository, number);
  const claim = {
    id: crypto.randomUUID(),
    repository,
    number,
    head: pr.head,
    headBranch: pr.headBranch,
    baseBranch: pr.baseBranch,
    ...(pr.draft ? { draft: true as const } : {}),
    ...(initial.draftAuthor ? { draftAuthor: initial.draftAuthor } : {}),
    baseTip: initial.currentBaseTip,
    path,
    ...(link ? { linkedIssues: link.issues.map(issueKey).sort() } : {}),
    status: "reserved" as const,
  };
  const expected = reservedInspection(initial, link ? runId : undefined);
  if (
    initial.publicationDigests && !sameInspection(initial, await source.inspect(repository, number))
  ) {
    throw new Error("The completed worker evidence changed before reserving the checkout");
  }
  const reserved = await reserveRepairCheckout(
    runId,
    claim,
    options,
    live,
    link ? record : undefined,
  );
  let phase: "reserved" | "fetching" | "creating" = "reserved";
  const advance = (
    to: Parameters<typeof advanceRepairCheckout>[3],
    digest?: string,
    prior?: Assignment,
  ) => advanceRepairCheckout(runId, claim.id, phase, to, digest, options, { reserved, prior });
  const recheck = async () => {
    if (!sameInspection(expected, await source.inspect(repository, number))) {
      throw new Error("The PR changed before checkout");
    }
  };
  try {
    await recheck();
    const runGit = dependencies.git ?? git, branch = `fix-pr/${number}`;
    const prior = await inspectRepairPlace(
      runId,
      repository,
      number,
      claim.head,
      options,
      dependencies,
    );
    const confirmed = new ConfirmedSource(claim.headBranch);
    const check = async () => {
      const live = await confirmed.read(source.pullRequests!, repository, number);
      if (
        live.repository.toLowerCase() !== repository.toLowerCase() || live.number !== number ||
        live.state !== "open" || live.draft !== (claim.draft === true) ||
        live.head !== claim.head ||
        !confirmed.confirms(live.headBranch) ||
        live.baseBranch !== claim.baseBranch ||
        live.headRepository?.toLowerCase() !== repository.toLowerCase() ||
        await source.pullRequests!.baseTip(repository, claim.baseBranch) !== claim.baseTip
      ) {
        throw new Error("The PR references changed");
      }
    };
    if (prior) {
      const { assignment, digest } = prior;
      await check();
      const state = await (dependencies.inspectWorker ?? localRecoverySource(options))(assignment);
      if (
        state.worker !== "stopped" || state.worktree !== "unchanged" ||
        await verifyRepairCheckout(repository, number, path, claim.head, options, dependencies) !==
          digest
      ) {
        throw new Error("The existing repair checkout changed during inspection");
      }
      await recheck();
      await advance("created", digest, assignment);
      return { claimId: claim.id, path, head: claim.head, baseTip: claim.baseTip };
    }
    await check();
    if (link) await recheck();
    await advance("fetching");
    phase = "fetching";
    if ((await runGit(directory, ["fetch", "origin", `refs/pull/${number}/head`])).code !== 0) {
      throw new Error("The PR head could not be fetched");
    }
    const fetched = await runGit(directory, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"]);
    if (fetched.code !== 0 || fetched.stdout !== claim.head) {
      throw new Error("The fetched PR head changed");
    }
    await check();
    if (link) await recheck();
    await advance("creating");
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
    if (link) await recheck();
    await advance("created", digest);
    return { claimId: claim.id, path, head: claim.head, baseTip: claim.baseTip };
  } catch (error) {
    if (phase === "reserved") {
      await advance("cancelled");
    }
    throw error;
  }
}

export function matchesPrCheckpoint(
  name: string,
  claimId: string,
  repository: string,
  number: number,
): boolean {
  const lower = name.toLowerCase();
  if (claimId && lower.includes(claimId.toLowerCase())) return true;
  const short = repository.split("/")[1]?.toLowerCase() ?? "";
  const numStr = String(number);
  const prefixes = [
    `fix-pr-${numStr}`,
    `pr:${repository.toLowerCase()}#${numStr}`,
    `${repository.toLowerCase()}#${numStr}`,
    `${short}#${numStr}`,
    `${short}-${numStr}`,
    `${short}_${numStr}`,
    `#${numStr}`,
  ];
  return prefixes.some((prefix) => {
    let idx = lower.indexOf(prefix);
    while (idx !== -1) {
      const after = lower[idx + prefix.length];
      if (after === undefined || !/[0-9]/.test(after)) return true;
      idx = lower.indexOf(prefix, idx + 1);
    }
    return false;
  });
}

async function defaultInspectLocalWork(
  claim: {
    runId: string;
    id: string;
    repository: string;
    number: number;
    path: string;
    head: string;
  },
  checkoutPresent: boolean,
  options: DirectorOptions,
  dependencies: RepairCheckoutDependencies,
): Promise<LocalRepairState> {
  const separatePatches: string[] = [];
  const pendingWrites: string[] = [];
  let indexClean = true;
  if (checkoutPresent) {
    const runGit = dependencies.git ?? git;
    const cached = await runGit(claim.path, ["diff", "--cached", "--quiet"]);
    if (cached.code === 1) indexClean = false;
    else if (cached.code !== 0) throw new Error("The repair checkout index is unreadable");
    const status = await runGit(claim.path, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignored",
    ]);
    if (status.code !== 0) throw new Error("The repair checkout status is unreadable");
    if (status.stdout !== "") indexClean = false;
  }
  const checkpointsDir = join(runPaths(claim.runId, options).dir, "checkpoints");
  try {
    for await (const entry of Deno.readDir(checkpointsDir)) {
      if (matchesPrCheckpoint(entry.name, claim.id, claim.repository, claim.number)) {
        separatePatches.push(join(checkpointsDir, entry.name));
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw new Error("The run checkpoints directory is unreadable");
    }
  }
  const parent = dirname(claim.path);
  const prefix = `fix-pr-${claim.number}`;
  try {
    for await (const entry of Deno.readDir(parent)) {
      if (
        entry.name === `${prefix}.patch` ||
        (entry.name.startsWith(`${prefix}-`) && entry.name.endsWith(".patch"))
      ) {
        separatePatches.push(join(parent, entry.name));
      } else if (
        entry.name === `${prefix}-comment.md` || entry.name === `${prefix}-checks.json`
      ) {
        pendingWrites.push(join(parent, entry.name));
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      throw new Error("The repair artifact directory is unreadable");
    }
  }
  return { indexClean, separatePatches, pendingWrites };
}

/** Recheck the consumed claim against its original checkout and a fresh same-branch PR. */
export function liveUnusedRepairRelease(
  source: import("./pr_handoff.ts").PrHandoffSource,
  options: DirectorOptions,
  dependencies: RepairCheckoutDependencies = {},
) {
  return async (record: RunRecord, key: string) => {
    const attempt = record.assignments.findLast((a) => a.key.toLowerCase() === key.toLowerCase());
    const action = attempt?.prAction;
    if (
      !attempt || attempt.skill !== "fix-pr" || !action ||
      hasBlockingQuestion(record, key, assignmentAllowances(attempt))
    ) return false;
    const { repository, number } = attempt;
    const claims = consumedCheckouts(record, attempt);
    if (!source.pullRequests || claims.length !== 1 || claims[0].number !== number) return false;
    const claim = claims[0];
    // Only the branch that the claim saved can show that the new head belongs to this repair.
    const confirmed = new ConfirmedSource(claim.headBranch);
    if (!confirmed.branch) return false;
    const live = await confirmed.read(source.pullRequests, repository, number);
    if (
      live.state !== "open" || live.repository.toLowerCase() !== repository.toLowerCase() ||
      live.number !== number || live.headRepository?.toLowerCase() !== repository.toLowerCase() ||
      !confirmed.confirms(live.headBranch) ||
      live.baseBranch !== claim.baseBranch ||
      live.draft !== !!claim.draft || live.head === claim.head
    ) return false;
    const baseTip = await source.pullRequests.baseTip(repository, live.baseBranch);
    if (
      !await agyCheckoutIdle(claim.path, undefined, options) ||
      await source.checkout(repository, claim.path, claim.head, "fix-pr") !== claim.digest
    ) return false;
    const target = { ...claim, runId: record.runId };
    const local = dependencies.inspectLocalWork
      ? await dependencies.inspectLocalWork(target)
      : await defaultInspectLocalWork(target, true, options, dependencies);
    if (!local.indexClean || local.pendingWrites.length || local.separatePatches.length) {
      return false;
    }
    return { live, baseTip };
  };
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
  if (!claim || record.recoveryPending !== undefined) {
    throw new Error("The interrupted repair checkout is unavailable");
  }
  if (claim.status === "cancelled" && claim.release) {
    return {
      status: "released" as const,
      nextStep:
        "Before preparing another repair, reconcile any preserved checkout and local branch with the operator.",
      claimId: claim.id,
      path: claim.path,
      head: claim.release.observedHead,
      baseTip: claim.release.observedBaseTip,
      released: false,
      release: claim.release,
    };
  }
  if (
    !["reserved", "fetching", "creating", "created"].includes(claim.status) ||
    !source.pullRequests ||
    hasBlockingQuestion(record, `pr:${claim.repository}#${claim.number}`, [])
  ) {
    throw new Error("The interrupted repair checkout is unavailable");
  }
  // An older claim may have no readable name. Its run then has to know the original branch, because
  // any live name would otherwise look right.
  const confirmed = savedClaimSource(record, claim);
  if (!confirmed.branch) {
    throw new Error("The original source branch of the repair checkout cannot be established");
  }
  const links = record.scope.kind === "prs"
    ? []
    : savedLinksFor(record, claim.repository, claim.number);
  if (record.scope.kind !== "prs" && links.length > 1) {
    throw new Error("Duplicate issue links exist for this repair checkout");
  }
  const savedIssueLink = links.length === 1 ? links[0] : undefined;
  const inspectIssues = savedIssueLink?.issues;
  const reassess = record.scope.kind !== "prs" && claim.status === "created" &&
    claim.linkedIssues === undefined;
  let freshKeys: string[] | undefined;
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
  const validateSameHead = (
    item: Awaited<ReturnType<QueueSource["inspect"]>>,
    allowObsolete = false,
  ) => {
    const pr = item.pullRequest, decision = reviewQueue([item]).items[0], action = decision?.action;
    if (
      pr.repository.toLowerCase() !== claim.repository.toLowerCase() ||
      pr.number !== claim.number ||
      pr.head !== claim.head ||
      !confirmed.confirms(pr.headBranch) ||
      pr.baseBranch !== claim.baseBranch ||
      pr.draft !== (claim.draft === true) ||
      pr.headRepository?.toLowerCase() !== claim.repository.toLowerCase() ||
      !item.currentBaseTip ||
      (item.currentBaseTip !== claim.baseTip && claim.status !== "created")
    ) {
      throw new Error("The PR repair evidence changed");
    }
    if (pr.state !== "open" || action === "closed") {
      throw new Error("The repair is no longer needed; the pull request is not open");
    }
    if (item.activeAuthor !== false || item.repairInProgress !== false) {
      throw new Error(
        item.obstacle ?? "The pull request has active work or unreadable ownership",
      );
    }
    if (item.repairAccess !== "allowed") {
      throw new Error("Repair access is not allowed for this pull request");
    }
    if ((action === "ready" || action === "review") && !allowObsolete) {
      throw new Error(
        "The repair is no longer needed; reassess the pull request before starting work",
      );
    }
    if (
      ![
        "repair-base",
        "fix-small",
        "fix-implementer",
        ...(allowObsolete ? ["ready", "review"] : []),
      ].includes(action ?? "")
    ) {
      throw new Error(
        decision?.reason
          ? `The PR repair cannot proceed: ${decision.reason}`
          : "The PR repair evidence changed",
      );
    }
    return item;
  };
  const validateLinkedEvidence = async (item: Awaited<ReturnType<QueueSource["inspect"]>>) => {
    if (record.scope.kind === "prs") return;
    if (!savedIssueLink) {
      throw new Error("The linked PR for this repair checkout is missing");
    }
    if (savedIssueLink.unverified) {
      throw new Error("The issue link for this repair checkout is unverified");
    }
    if (
      !reassess && JSON.stringify(claim.linkedIssues) !==
        JSON.stringify(savedIssueLink.issues.map(issueKey).sort())
    ) {
      throw new Error(
        "The original issue selection for this repair checkout changed or is unavailable",
      );
    }
    const selected = new Set(record.selectedIssueRefs?.map(issueKey));
    if (
      !savedIssueLink.issues.length ||
      !savedIssueLink.issues.every((issue) => selected.has(issueKey(issue)))
    ) {
      throw new Error("The linked issues for this repair checkout are no longer selected");
    }
    if (
      !Array.isArray(savedIssueLink.owners) ||
      savedIssueLink.owners.some((owner) => owner !== runId)
    ) {
      throw new Error("Another run owns the linked PR for this repair checkout");
    }
    if (
      savedIssueLink.head !== claim.head ||
      savedIssueLink.baseBranch !== claim.baseBranch ||
      savedIssueLink.draft !== (claim.draft === true) ||
      savedIssueLink.headRepository?.toLowerCase() !== claim.repository.toLowerCase() ||
      !isBranchName(savedIssueLink.headBranch) ||
      !confirmed.confirms(savedIssueLink.headBranch) ||
      !/^[0-9a-f]{40}$/i.test(savedIssueLink.baseTip)
    ) {
      throw new Error("The original repair link references cannot be verified");
    }
    if (
      !Array.isArray(item.ownerRuns) || item.ownerRuns.length !== 1 || item.ownerRuns[0] !== runId
    ) {
      throw new Error("The linked PR does not have this run as sole owner");
    }
    if (!source.issueHistory) throw new Error("The issue history is unavailable");
    if (!reassess) {
      await verifyIssueLink(record, savedIssueLink, source.issueHistory());
      return;
    }

    // Rebuild the selection independently. Never give a reservation authority merely
    // because today's queue still includes a completed author's PR.
    try {
      if (!dependencies.discover) throw new Error("Fresh issue discovery is unavailable");
      const { selectedIssueRefs, snapshot, ready } = await readDirectorSelection(
        withOperationalBlockers(
          discoveryScopeFor(record.scope, record.approvals),
          record.operationalBlockers,
        ),
        dependencies.discover,
      );
      const keys = savedIssueLink.issues.map(issueKey).sort();
      const known = new Set(keys);
      const selectedNow = new Set(selectedIssueRefs.map(issueKey));
      if (known.size !== keys.length || keys.some((key) => !selectedNow.has(key))) {
        throw new Error("The original issue selection is no longer complete");
      }
      if (
        snapshot.unverified.length || snapshot.cycles.length || snapshot.heldEpics?.length ||
        keys.some((key) => {
          const blockers = snapshot.dependencies.filter((edge) => issueKey(edge.issue) === key);
          return !ready.has(key) && (!blockers.length ||
            blockers.some((edge) => !known.has(issueKey(edge.blockedBy))));
        })
      ) throw new Error("Issue dependencies could not be verified for this repair");
      for (const item of record.assignments) {
        if (item.repository.toLowerCase() !== claim.repository.toLowerCase()) continue;
        const prior = item.targetKind === "pr"
          ? item.number === claim.number && item.prAction?.linkedIssues
          : item.pullRequest?.number === claim.number && [item.key.toLowerCase()];
        if (prior && prior.some((key) => !known.has(key))) {
          throw new Error("A previously associated issue is missing from the repair");
        }
      }
      const verified = await verifyIssueLink(
        record,
        savedIssueLink,
        source.issueHistory(),
        selectedIssueRefs,
      );
      if (JSON.stringify(verified) !== JSON.stringify(keys)) {
        throw new Error("The verified issue set changed");
      }
      freshKeys = verified;
    } catch (error) {
      throw new Error(
        `${claim.repository}#${claim.number}: ${
          error instanceof Error ? error.message : "Discovery failed"
        }. Checkout preserved. Reconcile again after verifying the issue links and dependencies.`,
      );
    }
  };
  const inspect = async () =>
    validateSameHead(await source.inspect(claim.repository, claim.number, inspectIssues));
  const rawBefore = await source.inspect(claim.repository, claim.number, inspectIssues);
  if (rawBefore.pullRequest.head !== claim.head) {
    if (record.scope.kind === "prs") {
      const tracked = record.pullRequests?.find((item) =>
        item.pullRequest.repository.toLowerCase() === claim.repository.toLowerCase() &&
        item.pullRequest.number === claim.number
      );
      if (
        !tracked || tracked.obstacle || tracked.pullRequest.baseBranch !== claim.baseBranch ||
        !confirmed.confirms(rawBefore.pullRequest.headBranch)
      ) {
        throw new Error("The original repair references cannot be verified");
      }
    }
    const inspectChangedSource = async (
      preloaded?: Awaited<ReturnType<QueueSource["inspect"]>>,
    ) => {
      const [live, item] = await Promise.all([
        confirmed.read(source.pullRequests!, claim.repository, claim.number),
        preloaded ? Promise.resolve(preloaded) : source.inspect(claim.repository, claim.number),
      ]);
      const liveTip = await source.pullRequests!.baseTip(claim.repository, live.baseBranch);
      const pr = item.pullRequest;
      const decision = reviewQueue([item]).items[0];
      if (
        live.repository.toLowerCase() !== claim.repository.toLowerCase() ||
        live.number !== claim.number || live.state !== "open" ||
        live.draft !== (claim.draft === true) ||
        !/^[0-9a-f]{40}$/i.test(live.head) || live.head === claim.head ||
        !/^[0-9a-f]{40}$/i.test(liveTip) ||
        live.baseBranch !== claim.baseBranch ||
        live.headRepository?.toLowerCase() !== claim.repository.toLowerCase() ||
        !confirmed.confirms(live.headBranch) ||
        pr.repository.toLowerCase() !== live.repository.toLowerCase() ||
        pr.number !== live.number || pr.state !== live.state || pr.draft !== live.draft ||
        pr.head !== live.head || !confirmed.confirms(pr.headBranch) ||
        pr.baseBranch !== live.baseBranch || pr.base !== live.base ||
        pr.headRepository !== live.headRepository ||
        item.currentBaseTip !== liveTip ||
        item.activeAuthor !== false || item.repairInProgress !== false ||
        !decision || decision.action === "blocked" || decision.action === "active"
      ) {
        throw new Error("The PR source-change evidence is incomplete or conflicting");
      }
      return { live, liveTip, item };
    };
    const verifyUnusedLocalState = async () => {
      if (dependencies.possibleLaunch) {
        if (
          await dependencies.possibleLaunch({
            runId,
            repository: claim.repository,
            number: claim.number,
            path: claim.path,
            head: claim.head,
          })
        ) {
          throw new Error("A worker launch remains possible for this repair reservation");
        }
      }
      if (!await agyCheckoutIdle(claim.path, undefined, options)) {
        throw new Error("An Antigravity worker process is active in this repair checkout");
      }
      const unstarted = claim.status === "reserved" || claim.status === "fetching";
      let checkoutPresent = !unstarted;
      if (unstarted) {
        if (!await safeToCancel()) {
          throw new Error("An unexpected checkout or branch requires investigation");
        }
      } else if (claim.status === "creating") {
        if (await (dependencies.absent ?? absent)(claim.path)) {
          checkoutPresent = false;
          if (!await safeToCancel()) {
            throw new Error("An unexpected repair branch requires investigation");
          }
        } else {
          await verifyRepairCheckout(
            claim.repository,
            claim.number,
            claim.path,
            claim.head,
            options,
            dependencies,
          );
        }
      } else {
        const digest = await verifyRepairCheckout(
          claim.repository,
          claim.number,
          claim.path,
          claim.head,
          options,
          dependencies,
        );
        if (!claim.digest || digest !== claim.digest) {
          throw new Error("The saved repair checkout changed");
        }
      }
      if (checkoutPresent && !await (dependencies.checkoutIdle ?? checkoutIdle)(claim.path)) {
        throw new Error("The repair checkout may have an active writer");
      }
      const local = dependencies.inspectLocalWork
        ? await dependencies.inspectLocalWork({
          runId,
          repository: claim.repository,
          number: claim.number,
          path: claim.path,
          head: claim.head,
        })
        : await defaultInspectLocalWork(
          {
            runId,
            id: claim.id,
            repository: claim.repository,
            number: claim.number,
            path: claim.path,
            head: claim.head,
          },
          checkoutPresent,
          options,
          dependencies,
        );
      if (!local.indexClean) {
        throw new Error("The repair checkout has index or local working-tree changes");
      }
      if (local.separatePatches.length > 0) {
        throw new Error("Separate repair patches require reconciliation before release");
      }
      if (local.pendingWrites.length > 0) {
        throw new Error("Pending local repair artifacts block releasing this reservation");
      }
    };
    const initial = await inspectChangedSource();
    const moved = (current: typeof initial) =>
      compareReadings(readPullRequest(initial.live), readPullRequest(current.live)) !== "same" ||
      current.liveTip !== initial.liveTip || !sameInspection(initial.item, current.item);
    const recheck = async () => {
      const current = await inspectChangedSource();
      if (moved(current)) {
        throw new Error("The PR changed during unused reservation release");
      }
      await verifyUnusedLocalState();
      const after = await inspectChangedSource();
      if (moved(after)) {
        throw new Error("The PR changed during unused reservation release");
      }
    };
    await recheck();
    const updated = await releaseUnusedRepairCheckout(
      runId,
      record,
      id,
      initial.live,
      initial.liveTip,
      recheck,
      options,
    );
    const releasedClaim = updated.repairCheckouts?.find((item) => item.id === id);
    if (!releasedClaim || releasedClaim.status !== "cancelled" || !releasedClaim.release) {
      throw new Error("The released repair checkout outcome is unavailable");
    }
    return {
      status: "released" as const,
      nextStep:
        "Before preparing another repair, reconcile any preserved checkout and local branch with the operator.",
      claimId: id,
      path: claim.path,
      head: initial.live.head,
      baseTip: initial.liveTip,
      released: true,
      release: releasedClaim.release,
    };
  }
  const before = validateSameHead(rawBefore, true);
  if (claim.status === "created" || claim.status === "creating") {
    await validateLinkedEvidence(before);
  }
  const verifyNoActiveRepairWorker = async () => {
    if (dependencies.possibleLaunch) {
      if (
        await dependencies.possibleLaunch({
          runId,
          repository: claim.repository,
          number: claim.number,
          path: claim.path,
          head: claim.head,
        })
      ) {
        throw new Error("A worker launch remains possible for this repair reservation");
      }
    }
    if (!await agyCheckoutIdle(claim.path, undefined, options)) {
      throw new Error("An Antigravity worker process is active in this repair checkout");
    }
    if (!await (dependencies.checkoutIdle ?? checkoutIdle)(claim.path)) {
      throw new Error("The repair checkout may have an active writer");
    }
  };
  const verifyRefreshLocalState = async () => {
    await verifyNoActiveRepairWorker();
    const digest = await verifyRepairCheckout(
      claim.repository,
      claim.number,
      claim.path,
      claim.head,
      options,
      dependencies,
    );
    if (digest !== claim.digest) {
      throw new Error("The saved repair checkout changed");
    }
    const local = dependencies.inspectLocalWork
      ? await dependencies.inspectLocalWork({
        runId,
        repository: claim.repository,
        number: claim.number,
        path: claim.path,
        head: claim.head,
      })
      : await defaultInspectLocalWork(
        {
          runId,
          id: claim.id,
          repository: claim.repository,
          number: claim.number,
          path: claim.path,
          head: claim.head,
        },
        true,
        options,
        dependencies,
      );
    if (!local.indexClean) {
      throw new Error("The repair checkout has index or local working-tree changes");
    }
    if (local.separatePatches.length > 0) {
      throw new Error("Separate repair patches require reconciliation before refresh");
    }
    if (local.pendingWrites.length > 0) {
      throw new Error("Pending local repair artifacts block refreshing this reservation");
    }
  };
  const currentAction = reviewQueue([before]).items[0]?.action;
  if (currentAction === "ready" || currentAction === "review") {
    if (claim.status !== "created" || !claim.digest) {
      throw new Error("A completed unused repair checkout is required for reassessment");
    }
    if (record.scope.kind === "prs") {
      const tracked = (record.pullRequests ?? []).filter((item) =>
        item.pullRequest.repository.toLowerCase() === claim.repository.toLowerCase() &&
        item.pullRequest.number === claim.number
      );
      const original = tracked[0]?.pullRequest;
      if (
        tracked.length !== 1 || tracked[0].obstacle || original.state !== "open" ||
        original.head !== claim.head || original.baseBranch !== claim.baseBranch ||
        original.draft !== (claim.draft === true) ||
        original.headRepository?.toLowerCase() !== claim.repository.toLowerCase() ||
        !confirmed.confirms(original.headBranch)
      ) {
        throw new Error("The original repair references cannot be verified");
      }
    }
    const tip = before.currentBaseTip!;
    if (tip !== claim.baseTip && !source.pullRequests.compare) {
      throw new Error("Live branch comparison is unavailable");
    }
    const verifyLive = async () => {
      const item = validateSameHead(
        await source.inspect(claim.repository, claim.number, inspectIssues),
        true,
      );
      await validateLinkedEvidence(item);
      const live = await confirmed.read(source.pullRequests!, claim.repository, claim.number);
      if (
        !sameInspection(before, item) ||
        compareReadings(readPullRequest(before.pullRequest), readPullRequest(live)) !== "same" ||
        await source.pullRequests!.baseTip(claim.repository, claim.baseBranch) !== tip
      ) {
        throw new Error("The PR changed during repair reassessment");
      }
    };
    const recheck = async () => {
      await verifyLive();
      if (tip !== claim.baseTip) {
        compareBaseToTip(
          await source.pullRequests!.compare!(claim.repository, claim.baseTip, tip),
          claim.baseTip,
          tip,
        );
        await verifyLive();
      }
      await verifyRefreshLocalState();
    };
    await recheck();
    const updated = await releaseUnusedRepairCheckout(
      runId,
      record,
      id,
      before.pullRequest,
      tip,
      recheck,
      options,
      "repair-obsolete",
    );
    return {
      status: "released" as const,
      claimId: id,
      path: claim.path,
      head: claim.head,
      baseTip: tip,
      released: true,
      release: updated.repairCheckouts?.find((item) => item.id === id)?.release,
    };
  }
  if (before.currentBaseTip !== claim.baseTip || reassess) {
    const live = before.pullRequest;
    const tip = before.currentBaseTip!;
    if (!claim.digest || claim.status !== "created") {
      throw new Error("A completed repair checkout reservation with a fingerprint is required");
    }
    if (tip !== claim.baseTip && !source.pullRequests.compare) {
      throw new Error("Live branch comparison is unavailable");
    }
    if (record.scope.kind === "prs") {
      const matches = (record.pullRequests ?? []).filter((item) =>
        item.pullRequest.repository.toLowerCase() === claim.repository.toLowerCase() &&
        item.pullRequest.number === claim.number
      );
      const tracked = matches.length === 1 ? matches[0] : undefined;
      const original = tracked?.pullRequest;
      if (
        !tracked || tracked.obstacle || !confirmed.confirms(live.headBranch) ||
        original?.head !== claim.head ||
        original.baseBranch !== claim.baseBranch || original.state !== "open" ||
        original.draft !== (claim.draft === true) ||
        original.headRepository?.toLowerCase() !== live.headRepository?.toLowerCase()
      ) throw new Error("The original repair references cannot be verified");
    }
    const recheck = async () => {
      const current = await inspect();
      await validateLinkedEvidence(current);
      if (
        !sameInspection(before, current) ||
        await source.pullRequests!.baseTip(claim.repository, claim.baseBranch) !== tip
      ) {
        throw new Error("The PR or repair checkout changed during refresh");
      }
      await verifyRefreshLocalState();
      if (tip !== claim.baseTip) {
        compareBaseToTip(
          await source.pullRequests!.compare!(claim.repository, claim.baseTip, tip),
          claim.baseTip,
          tip,
        );
      }
      const after = await inspect();
      await validateLinkedEvidence(after);
      if (
        !sameInspection(before, after) ||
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
      await verifyRefreshLocalState();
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
      freshKeys,
    );
    const replacement = refreshed.repairCheckouts?.find((item) =>
      item.id !== id && item.status === "created" && item.path === claim.path &&
      item.baseTip === tip
    );
    if (!replacement) throw new Error("The refreshed checkout claim is unavailable");
    const persisted = await readRun(runId, options);
    if (
      !("record" in persisted) ||
      !persisted.record.repairCheckouts?.some((item) =>
        item.id === replacement.id && JSON.stringify(item) === JSON.stringify(replacement)
      )
    ) throw new Error("The saved replacement could not be verified. Read the run before retrying");
    return { status: "created", claimId: replacement.id, path: claim.path, baseTip: tip };
  }
  const unstarted = claim.status === "reserved" || claim.status === "fetching";
  let digest: string | undefined;
  if (unstarted) {
    if (!await safeToCancel()) {
      throw new Error("An unexpected checkout or branch requires investigation");
    }
  } else {
    if (claim.status === "created") {
      await verifyNoActiveRepairWorker();
      const prKey = `pr:${claim.repository}#${claim.number}`.toLowerCase();
      if (
        hasPendingWriteForPr(record, claim.repository, claim.number, claim.head) ||
        record.recoveryReceiptHolds?.some((item) => item.key.toLowerCase() === prKey)
      ) {
        throw new Error("A pending write or delivery hold blocks reconciling this repair checkout");
      }
    }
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
  if (claim.status === "created" || claim.status === "creating") {
    await validateLinkedEvidence(after);
  }
  if (
    !sameInspection(before, after) || (unstarted && !await safeToCancel()) ||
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
    await releaseRecoveryHold(
      runId,
      key,
      JSON.stringify(current.record),
      options,
      claim.status === "created" ? verifyRefreshLocalState : undefined,
    );
  }
  return {
    status: unstarted ? "cancelled" : "created",
    path: claim.path,
    ...(unstarted ? {} : { claimId: claim.id, baseTip: claim.baseTip }),
  };
}

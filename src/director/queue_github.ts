/** Read current PR, local ownership, checks and branch facts without mutating either repository. */
import { join } from "@std/path";
import {
  BranchCheckError,
  compareBaseToTip,
  compareTipToHead,
  isBranchName,
  isCommitSha,
  ReportedBaseRefreshError,
} from "./branch_target.ts";
import {
  checksOutcome,
  compareReadings,
  readDetails,
  readPullRequest,
  withSourceBranch,
} from "./pr_reading.ts";
import type { QueueItemEvidence } from "./review_queue.ts";
import type { PullRequest } from "./pull_requests.ts";
import type { Assignment, RunRecord } from "./record.ts";
import {
  type BranchUpdate,
  githubPrAttributionSource,
  type RepairComment,
  type RepairDependencies,
  type RepairSequence,
  type RepairSource,
  signature,
  verifyRepairs,
} from "./pr_attribution.ts";
import type { DirectorOptions } from "./run.ts";
import { isoTimestampMs } from "../fix-pr/review_findings.ts";
import { referencesIssue } from "./pr_history.ts";
import { remoteCommit } from "./git_output.ts";
import { checkoutPublicationHold } from "./checkout_publication.ts";

export type QueueRead = (
  command: string,
  args: string[],
  cwd?: string,
) => Promise<{ code: number; stdout: string }>;

type Publications = ReadonlyMap<Assignment, { author: string }>;

function signedPublication(
  a: Assignment,
  author: string,
  details: Record<string, unknown>,
  pr: PullRequest,
) {
  if (a.skill === "work-issue") {
    return typeof details.body === "string" && signature(details.body, "Work") === author &&
      referencesIssue(
        details.body,
        pr.repository,
        { repo: a.repository, number: a.number },
        true,
      ) &&
      a.pullRequest?.baseBranch === pr.baseBranch;
  }
  const commit = a.pullRequest!.verifiedHead!;
  if (
    a.prAction?.headBranch !== pr.headBranch || a.prAction?.baseBranch !== pr.baseBranch ||
    !Array.isArray(details.comments)
  ) return false;
  const matching = details.comments.filter((c) =>
    typeof c?.body === "string" && signature(c.body, "Fixed") &&
    [...c.body.matchAll(/(?<![\w-])[0-9a-f]{7,40}(?![\w-])/gi)].some(([oid]) =>
      commit.startsWith(oid.toLowerCase())
    )
  );
  return matching.length === 1 && signature(matching[0].body, "Fixed") === author;
}

const runRead: QueueRead = async (command, args, cwd) => {
  const child = new Deno.Command(command, {
    args,
    cwd,
    env: { GIT_OPTIONAL_LOCKS: "0" },
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const timer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch { /* stopped */ }
  }, 30_000);
  try {
    const decoder = new TextDecoder();
    let stdout = "", size = 0;
    for await (const chunk of child.stdout) {
      size += chunk.byteLength;
      if (size > 8 * 1024 * 1024) throw new Error("Queue evidence is too large");
      stdout += decoder.decode(chunk, { stream: true });
    }
    stdout += decoder.decode();
    return { code: (await child.status).code, stdout };
  } catch (error) {
    try {
      child.kill("SIGKILL");
    } catch { /* stopped */ }
    await child.status;
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid queue evidence");
  }
  return value as Record<string, unknown>;
}

async function json(
  run: QueueRead,
  args: string[],
  unavailableCode: "githubQueueUnavailable" | "baseCompareUnavailable" | "tipCompareUnavailable" =
    "githubQueueUnavailable",
): Promise<Record<string, unknown>> {
  const result = await run("gh", args);
  if (result.code !== 0) throw new BranchCheckError(unavailableCode);
  return object(JSON.parse(result.stdout));
}

function version(value: unknown): number[] | undefined {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    return undefined;
  }
  const parts = value.split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? parts : undefined;
}

export function nodeVersionRequired(repository: string) {
  const nodeRepos = [
    "collegelutheran",
    "jammusic",
    "timshermanmusic",
    "web-jam-back",
    "webjamsocketcluster",
  ];
  return nodeRepos.includes(repository.split("/")[1]?.toLowerCase());
}

export function versionState(base: unknown, head: unknown): "current" | "needs-bump" | "unknown" {
  const a = version(object(base).version), b = version(object(head).version);
  if (!a || !b) return "unknown";
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] > a[i] ? "current" : "needs-bump";
  return "needs-bump";
}

async function packageVersion(run: QueueRead, repo: string, ref: string): Promise<unknown> {
  const value = await json(run, [
    "api",
    `repos/${repo}/contents/package.json?ref=${encodeURIComponent(ref)}`,
    "--method",
    "GET",
  ]);
  if (value.encoding !== "base64" || typeof value.content !== "string") {
    throw new Error("Package version is unavailable");
  }
  const bytes = Uint8Array.from(
    atob(value.content.replace(/\s/g, "")),
    (character) => character.charCodeAt(0),
  );
  return JSON.parse(new TextDecoder().decode(bytes));
}

/**
 * A draft additionally requires the checkout that its verified author released, or every checkout
 * that was checked when Josh handed it over. There can be none left.
 */
async function localOwnership(
  run: QueueRead,
  pr: PullRequest,
  headBranch: string,
  home: string,
  stoppedCheckout?: string | string[],
  claimedCheckout?: string,
  stoppedRepairCheckout?: string,
  claimedCheckoutHead?: string,
  finishingLinked = false,
  settledCheckouts?: ReadonlyArray<{ path: string; head: string; unused?: true }>,
  repairDirectory?: string,
  publications?: Publications,
): Promise<boolean | null | string> {
  if (
    (pr.draft && !finishingLinked && !stoppedCheckout && !stoppedRepairCheckout &&
      !(claimedCheckout && claimedCheckoutHead)) ||
    !pr.headRepository ||
    pr.headRepository.toLowerCase() !== pr.repository.toLowerCase()
  ) return null;
  const cwd = join(home, "WebJamApps", pr.repository.split("/")[1]);
  const origin = await run("git", ["remote", "get-url", "origin"], cwd);
  const allowed = [
    `https://github.com/${pr.repository}`,
    `https://github.com/${pr.repository}.git`,
    `git@github.com:${pr.repository}`,
    `git@github.com:${pr.repository}.git`,
  ];
  if (
    origin.code !== 0 ||
    !allowed.some((url) => url.toLowerCase() === origin.stdout.trim().toLowerCase())
  ) return null;
  const listing = await run("git", ["worktree", "list", "--porcelain", "-z"], cwd);
  if (listing.code !== 0 || !listing.stdout.endsWith("\0")) return null;
  const records = listing.stdout.split("\0\0").filter(Boolean).map((record) => record.split("\0"));
  if (!records.length || records.some((record) => !record[0]?.startsWith("worktree "))) return null;
  if (publications?.size) {
    for (const a of publications.keys()) {
      const branch = a.skill === "work-issue" ? headBranch : `fix-pr/${pr.number}`;
      if (
        !records.some((row) =>
          row[0] === "worktree " + a.worktree &&
          row.includes("branch refs/heads/" + branch) &&
          row.includes("HEAD " + a.pullRequest!.verifiedHead)
        )
      ) {
        return "The completed worker’s registered checkout, branch or commit changed";
      }
    }
    const ref = "refs/heads/" + headBranch;
    const live = await run("git", ["ls-remote", "--heads", "origin", ref], cwd);
    if (live.code !== 0 || remoteCommit(live.stdout, ref) !== pr.head) {
      return "Recheck the remote publication";
    }
  }
  const matching = records.filter((record) =>
    record.includes(`branch refs/heads/${headBranch}`) || record.includes(`HEAD ${pr.head}`) ||
    record.includes(`branch refs/heads/fix-pr/${pr.number}`)
  );
  if (
    !pr.draft &&
    settledCheckouts?.some(({ path }) =>
      !matching.some((row) =>
        row.includes(`worktree ${path}`) &&
        (row.includes(`branch refs/heads/${headBranch}`) ||
          row.includes(`branch refs/heads/fix-pr/${pr.number}`))
      )
    )
  ) return "The registered checkout or its branch changed";
  if (!matching.length) return false;
  const clean = async (path: string) => {
    const status = await run(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      path,
    );
    return status.code === 0 && status.stdout === "";
  };
  const exempt = await Promise.all(matching.map(async (record) => {
    if (
      claimedCheckout && record.includes(`worktree ${claimedCheckout}`) &&
      record.includes(`branch refs/heads/fix-pr/${pr.number}`) &&
      record.includes(`HEAD ${claimedCheckoutHead ?? pr.head}`)
    ) return true;
    const path = record[0].slice("worktree ".length);
    if (!pr.draft) {
      const proofs = settledCheckouts?.filter((item) => item.path === path) ?? [];
      if (proofs.length !== 1 || !record.includes(`HEAD ${proofs[0].head}`)) {
        return "Stopped checkout ownership and pending writes are not settled";
      }
      const hold = await checkoutPublicationHold(run, {
        path,
        localHead: proofs[0].head,
        unused: proofs[0].unused,
        liveHead: pr.head,
        number: pr.number,
        ownerAndWritesSettled: true,
        separatePatchesSettled: true,
      }, repairDirectory);
      return hold ?? true;
    }
    if (
      stoppedCheckout && [stoppedCheckout].flat().includes(path) &&
      record.includes(`branch refs/heads/${headBranch}`)
    ) {
      const gone = Array.isArray(stoppedCheckout) &&
        record.some((field) => field.startsWith("prunable"));
      return gone || await clean(path);
    }
    if (
      stoppedRepairCheckout && record.includes(`worktree ${stoppedRepairCheckout}`) &&
      record.includes(`branch refs/heads/fix-pr/${pr.number}`)
    ) return await clean(stoppedRepairCheckout);
    return false;
  }));
  if (exempt.every((item) => item === true)) return false;
  return exempt.find((item): item is string => typeof item === "string") ?? true;
}

/** All positive facts are checked against the same independently reread head and base. */
export async function githubQueueFacts(
  pr: PullRequest,
  baseTip: string,
  record: RunRecord,
  home: string,
  run: QueueRead = runRead,
  stoppedCheckout?: string | string[],
  claimedCheckout?: string,
  stoppedRepairCheckout?: string,
  claimedCheckoutHead?: string,
  finishingLinked = false,
  settledCheckouts?: ReadonlyArray<{ path: string; head: string; unused?: true }>,
  repairDirectory?: string,
  publications?: Publications,
): Promise<Partial<QueueItemEvidence>> {
  if (
    !isCommitSha(pr.head) || !isCommitSha(pr.base) || !isCommitSha(baseTip) ||
    !isBranchName(pr.baseBranch)
  ) {
    throw new BranchCheckError("prCommitMalformed");
  }
  const fields =
    "number,state,headRefOid,headRefName,headRepository,baseRefName,baseRefOid,mergeable,statusCheckRollup,reviews,comments" +
    (publications?.size ? ",body" : "");
  const details = await json(run, [
    "pr",
    "view",
    String(pr.number),
    "--repo",
    pr.repository,
    "--json",
    fields,
  ]);
  const first = readDetails(details), reading = first.fields;
  const found = compareReadings(readPullRequest(pr), first);
  if (found === "changed") throw new BranchCheckError("prRefsChanged");
  if (found === "base-changed") throw new ReportedBaseRefreshError("prMetadataIncomplete");
  if (
    found === "unreadable" || reading.state !== "OPEN" || !reading.headBranch ||
    !reading.headRepository || !reading.reviews || !reading.comments
  ) throw new BranchCheckError("prMetadataIncomplete");
  const pullRequest = withSourceBranch(pr, first);
  for (const [worker, proof] of publications ?? []) {
    if (!signedPublication(worker, proof.author, details, pullRequest)) {
      return {
        pullRequest,
        activeAuthor: null,
        repairInProgress: null,
        repairAccess: "unknown",
        obstacle: "Recheck the issue link and signed publication for the completed worker",
      };
    }
  }
  let reportedBaseState: "current" | "ancestor" = "current";
  if (pr.base !== baseTip) {
    const baseCompare = await json(
      run,
      [
        "api",
        `repos/${pr.repository}/compare/${pr.base}...${baseTip}`,
        "--method",
        "GET",
      ],
      "baseCompareUnavailable",
    );
    compareBaseToTip(baseCompare, pr.base, baseTip);
    reportedBaseState = "ancestor";
  }
  const active = await localOwnership(
    run,
    pr,
    reading.headBranch,
    home,
    stoppedCheckout,
    claimedCheckout,
    stoppedRepairCheckout,
    claimedCheckoutHead,
    finishingLinked,
    settledCheckouts,
    repairDirectory,
    publications,
  );
  if (active !== false) {
    return {
      pullRequest,
      activeAuthor: typeof active === "string" ? true : active,
      repairInProgress: typeof active === "string" ? true : active,
      repairAccess: "unknown",
      ...(active === null ? { obstacle: "Local branch ownership could not be verified" } : {}),
      ...(typeof active === "string" ? { obstacle: active } : {}),
    };
  }
  const compare = await json(
    run,
    [
      "api",
      `repos/${pr.repository}/compare/${baseTip}...${pr.head}`,
      "--method",
      "GET",
    ],
    "tipCompareUnavailable",
  );
  const headCompare = compareTipToHead(compare, baseTip, pr.head);
  const branch = {
    head: pr.head,
    baseBranch: pr.baseBranch,
    baseTip,
    reportedBase: pr.base,
    reportedBaseState,
    state: headCompare.state,
  };
  const short = pr.repository.split("/")[1].toLowerCase();
  let versionResult: "current" | "needs-bump" | "not-applicable" | "unknown" = "unknown";
  if (short === "web-jam-tools") versionResult = "not-applicable";
  else if (nodeVersionRequired(pr.repository)) {
    try {
      versionResult = versionState(
        await packageVersion(run, pr.repository, baseTip),
        await packageVersion(run, pr.repository, pr.head),
      );
    } catch { /* Missing version evidence stays unknown. */ }
  }
  const access = await json(run, ["api", `repos/${pr.headRepository}`, "--method", "GET"]);
  const permissions = access.permissions && typeof access.permissions === "object"
    ? object(access.permissions)
    : {};
  const repairAccess = permissions.push === true
    ? "allowed" as const
    : permissions.push === false
    ? "denied" as const
    : "unknown" as const;
  const findings = { reviews: details.reviews, comments: details.comments };
  const receipts = (record.reviewReceipts ?? []).filter((item) =>
    item.repository.toLowerCase() === pr.repository.toLowerCase() && item.number === pr.number &&
    item.head === pr.head && item.baseTip === baseTip && item.baseBranch === pr.baseBranch
  );
  if (receipts.length > 1) throw new BranchCheckError("reviewEvidenceAmbiguous");
  const receipt = receipts[0];
  const mergeable = details.mergeable === "MERGEABLE"
    ? "clean" as const
    : details.mergeable === "CONFLICTING"
    ? "conflicting" as const
    : "unknown" as const;
  const latest = await json(run, [
    "pr",
    "view",
    String(pr.number),
    "--repo",
    pr.repository,
    "--json",
    fields,
  ]);
  const confirmed = compareReadings(first, readDetails(latest));
  if (publications?.size && latest.body !== details.body) {
    throw new BranchCheckError("prEvidenceChanged");
  }
  if (confirmed === "base-changed") throw new ReportedBaseRefreshError("prEvidenceChanged");
  if (confirmed === "changed") throw new BranchCheckError("prEvidenceChanged");
  if (confirmed === "unreadable") throw new BranchCheckError("prMetadataIncomplete");
  return {
    pullRequest,
    activeAuthor: false,
    repairInProgress: false,
    repairAccess,
    branch,
    version: { head: pr.head, baseBranch: pr.baseBranch, baseTip, state: versionResult },
    review: {
      findings,
      head: pr.head,
      baseBranch: pr.baseBranch,
      baseTip,
      reviewedHead: receipt?.head ?? "",
      reviewedBaseBranch: receipt?.baseBranch ?? "",
      reviewedBaseTip: receipt?.baseTip ?? "",
      reviewer: receipt?.reviewer ?? "",
      independent: receipt ? true : null,
      checks: checksOutcome(details.statusCheckRollup),
      mergeable,
    },
  };
}

/** Every move of a branch that GitHub recorded, newest first, through the last page. */
async function branchUpdates(
  run: QueueRead,
  repo: string,
  branch: string,
): Promise<BranchUpdate[]> {
  const ref = `refs/heads/${branch}`;
  const result = await run("gh", [
    "api",
    `repos/${repo}/activity?ref=${encodeURIComponent(ref)}&per_page=100`,
    "--method",
    "GET",
    "--paginate",
    "--slurp",
  ]);
  if (result.code !== 0) throw new BranchCheckError("githubQueueUnavailable");
  const pages: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new Error("The branch history is malformed");
  }
  const updates = pages.flat().map((raw): BranchUpdate => {
    const { id, timestamp, activity_type: kind, before, after, ref: named } = object(raw);
    if (
      typeof id !== "number" || typeof timestamp !== "string" ||
      isoTimestampMs(timestamp) === undefined || typeof kind !== "string" ||
      !isCommitSha(before) || !isCommitSha(after) || named !== ref
    ) throw new Error("The branch history is malformed");
    return { id, at: timestamp, kind, before, after };
  });
  if (new Set(updates.map(({ id }) => id)).size !== updates.length) {
    throw new Error("The branch history repeats an update");
  }
  return updates;
}

function repairComment(raw: unknown): RepairComment {
  const { id, body, createdAt, includesCreatedEdit, authorAssociation } = object(raw);
  if (
    typeof id !== "string" || typeof body !== "string" || typeof createdAt !== "string" ||
    isoTimestampMs(createdAt) === undefined || typeof includesCreatedEdit !== "boolean" ||
    typeof authorAssociation !== "string"
  ) throw new BranchCheckError("prMetadataIncomplete");
  return {
    id,
    body,
    createdAt,
    edited: includesCreatedEdit,
    trusted: ["OWNER", "MEMBER", "COLLABORATOR"].includes(authorAssociation),
  };
}

/** GitHub's side of the check on later repairs, with the pull request and its target read apart. */
export function githubRepairSource(run: QueueRead = runRead): RepairSource {
  return {
    label: githubPrAttributionSource().label,
    async read(pr) {
      const details = await json(run, [
        "pr",
        "view",
        String(pr.number),
        "--repo",
        pr.repository,
        "--json",
        "number,state,headRefOid,headRefName,headRepository,baseRefName,baseRefOid,comments",
      ]);
      const reading = readDetails(details), { head, headBranch, base, baseBranch } = reading.fields;
      const found = compareReadings(readPullRequest(pr), reading);
      if (found === "changed" || reading.fields.state !== "OPEN") {
        throw new BranchCheckError("prRefsChanged");
      }
      if (
        found === "unreadable" || !head || !headBranch || !base || !baseBranch ||
        !Array.isArray(details.comments) || details.comments.length >= 100
      ) throw new BranchCheckError("prMetadataIncomplete");
      const tip = await json(run, [
        "api",
        `repos/${pr.repository}/commits/${encodeURIComponent(baseBranch)}`,
        "--method",
        "GET",
      ], "baseCompareUnavailable");
      if (!isCommitSha(tip.sha)) throw new BranchCheckError("baseCompareUnreadable");
      if (base !== tip.sha) {
        const compare = await json(run, [
          "api",
          `repos/${pr.repository}/compare/${base}...${tip.sha}`,
          "--method",
          "GET",
        ], "baseCompareUnavailable");
        compareBaseToTip(compare, base, tip.sha);
      }
      const { state: branch, mergeBase } = compareTipToHead(
        await json(run, [
          "api",
          `repos/${pr.repository}/compare/${tip.sha}...${head}`,
          "--method",
          "GET",
        ], "tipCompareUnavailable"),
        tip.sha,
        head,
      );
      return {
        head,
        headBranch,
        baseBranch,
        reportedBase: base,
        baseTip: tip.sha,
        branch,
        mergeBase,
        updates: await branchUpdates(run, pr.repository, headBranch),
        comments: details.comments.map(repairComment),
      };
    },
  };
}

/**
 * Who published each update of this pull request after `from`, or the first gap. The queue and the
 * checkout readers share this one check, and it writes nothing.
 */
export const verifiedRepairs = (
  pr: PullRequest,
  from: string,
  options: DirectorOptions = {},
  run?: QueueRead,
  dependencies?: RepairDependencies,
): Promise<RepairSequence> =>
  verifyRepairs(pr, from, githubRepairSource(run), options, dependencies);

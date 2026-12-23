/** Read current PR, local ownership, checks and branch facts without mutating either repository. */
import { join } from "@std/path";
import { selectCurrentReviewFindings } from "../fix-pr/review_findings.ts";
import {
  BranchCheckError,
  compareBaseToTip,
  compareTipToHead,
  detailsMoved,
  isBranchName,
  isCommitSha,
  ReportedBaseRefreshError,
  rereadFailure,
} from "./branch_target.ts";
import type { QueueItemEvidence } from "./review_queue.ts";
import type { PullRequest } from "./pull_requests.ts";
import type { RunRecord } from "./record.ts";

export type QueueRead = (
  command: string,
  args: string[],
  cwd?: string,
) => Promise<{ code: number; stdout: string }>;

const runRead: QueueRead = async (command, args, cwd) => {
  const child = new Deno.Command(command, {
    args,
    cwd,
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

function checks(value: unknown): "passed" | "failed" | "pending" | "unknown" {
  if (!Array.isArray(value) || !value.length || value.length >= 100) return "unknown";
  let pending = false;
  for (const raw of value) {
    const item = object(raw);
    if (item.__typename === "CheckRun") {
      if (item.status !== "COMPLETED") {
        if (
          !["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"].includes(
            String(item.status),
          )
        ) return "unknown";
        pending = true;
        continue;
      }
      if (
        ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STALE"].includes(
          String(item.conclusion),
        )
      ) return "failed";
      if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(String(item.conclusion))) return "unknown";
    } else if (item.__typename === "StatusContext") {
      if (item.state === "PENDING" || item.state === "EXPECTED") {
        pending = true;
        continue;
      }
      if (item.state === "FAILURE" || item.state === "ERROR") return "failed";
      if (item.state !== "SUCCESS") return "unknown";
    } else return "unknown";
  }
  return pending ? "pending" : "passed";
}

function version(value: unknown): number[] | undefined {
  if (typeof value !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    return undefined;
  }
  const parts = value.split(".").map(Number);
  return parts.every(Number.isSafeInteger) ? parts : undefined;
}

function versionState(base: unknown, head: unknown): "current" | "needs-bump" | "unknown" {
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

/** A draft additionally requires the verified stopped author's checkout. */
async function localOwnership(
  run: QueueRead,
  pr: PullRequest,
  headBranch: string,
  home: string,
  stoppedCheckout?: string,
  claimedCheckout?: string,
  stoppedRepairCheckout?: string,
  claimedCheckoutHead?: string,
): Promise<boolean | null> {
  if (
    (pr.draft && !stoppedCheckout && !stoppedRepairCheckout &&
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
  const matching = records.filter((record) =>
    record.includes(`branch refs/heads/${headBranch}`) || record.includes(`HEAD ${pr.head}`) ||
    record.includes(`branch refs/heads/fix-pr/${pr.number}`)
  );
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
    if (
      stoppedCheckout && record.includes(`worktree ${stoppedCheckout}`) &&
      record.includes(`branch refs/heads/${headBranch}`)
    ) return await clean(stoppedCheckout);
    if (
      stoppedRepairCheckout && record.includes(`worktree ${stoppedRepairCheckout}`) &&
      record.includes(`branch refs/heads/fix-pr/${pr.number}`)
    ) return await clean(stoppedRepairCheckout);
    return false;
  }));
  if (exempt.every(Boolean)) return false;
  return true;
}

/** All positive facts are checked against the same independently reread head and base. */
export async function githubQueueFacts(
  pr: PullRequest,
  baseTip: string,
  record: RunRecord,
  home: string,
  run: QueueRead = runRead,
  stoppedCheckout?: string,
  claimedCheckout?: string,
  stoppedRepairCheckout?: string,
  claimedCheckoutHead?: string,
): Promise<Partial<QueueItemEvidence>> {
  if (
    !isCommitSha(pr.head) || !isCommitSha(pr.base) || !isCommitSha(baseTip) ||
    !pr.baseBranch?.trim()
  ) {
    throw new BranchCheckError("prCommitMalformed");
  }
  const fields =
    "number,state,headRefOid,headRefName,headRepository,baseRefName,baseRefOid,mergeable,statusCheckRollup,reviews,comments";
  const details = await json(run, [
    "pr",
    "view",
    String(pr.number),
    "--repo",
    pr.repository,
    "--json",
    fields,
  ]);
  const headRepo = details.headRepository === null
    ? null
    : object(details.headRepository).nameWithOwner;
  const repoMatches = headRepo === null
    ? pr.headRepository === null
    : typeof headRepo === "string" && pr.headRepository !== null &&
      headRepo.toLowerCase() === pr.headRepository.toLowerCase();
  if (detailsMoved(details, pr)) throw new BranchCheckError("prRefsChanged");
  if (
    details.number !== pr.number || details.state !== "OPEN" ||
    details.headRefOid !== pr.head || details.baseRefName !== pr.baseBranch ||
    !isBranchName(details.headRefName) ||
    (pr.headBranch !== undefined && details.headRefName !== pr.headBranch) ||
    !repoMatches || !isCommitSha(details.baseRefOid) || !Array.isArray(details.reviews) ||
    !Array.isArray(details.comments) || details.reviews.length >= 100 ||
    details.comments.length >= 100
  ) {
    throw new BranchCheckError("prMetadataIncomplete");
  }
  if (details.baseRefOid !== pr.base) {
    throw new ReportedBaseRefreshError("prMetadataIncomplete");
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
    details.headRefName,
    home,
    stoppedCheckout,
    claimedCheckout,
    stoppedRepairCheckout,
    claimedCheckoutHead,
  );
  if (active !== false) {
    return {
      activeAuthor: active,
      repairInProgress: active,
      repairAccess: "unknown",
      ...(active === null ? { obstacle: "Local branch ownership could not be verified" } : {}),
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
  const nodeRepos = [
    "collegelutheran",
    "jammusic",
    "timshermanmusic",
    "web-jam-back",
    "webjamsocketcluster",
  ];
  const short = pr.repository.split("/")[1].toLowerCase();
  let versionResult: "current" | "needs-bump" | "not-applicable" | "unknown" = "unknown";
  if (short === "web-jam-tools") versionResult = "not-applicable";
  else if (nodeRepos.includes(short)) {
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
  selectCurrentReviewFindings(findings);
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
  if (JSON.stringify(latest) !== JSON.stringify(details)) {
    const failure = rereadFailure({
      ...latest,
      headRepository: latest.headRepository === null
        ? null
        : object(latest.headRepository).nameWithOwner,
    }, { ...pr, headBranch: details.headRefName });
    if (failure) throw new BranchCheckError(failure);
    // The rest must be as readable as it was the first time before a difference counts as a change.
    selectCurrentReviewFindings(latest);
    if (
      (latest.reviews as unknown[]).length >= 100 || (latest.comments as unknown[]).length >= 100 ||
      !["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(latest.mergeable as string) ||
      checks(latest.statusCheckRollup) === "unknown" &&
        checks(details.statusCheckRollup) !== "unknown"
    ) throw new BranchCheckError("prMetadataIncomplete");
    if (
      JSON.stringify({ ...latest, baseRefOid: details.baseRefOid }) === JSON.stringify(details)
    ) {
      throw new ReportedBaseRefreshError("prEvidenceChanged");
    }
    throw new BranchCheckError("prEvidenceChanged");
  }
  return {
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
      checks: checks(details.statusCheckRollup),
      mergeable,
    },
  };
}

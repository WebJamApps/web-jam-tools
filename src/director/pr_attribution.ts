/**
 * Bind the coordinator's contributor judgments to current PR commits and signed sources, and find
 * the changes that still await independent review.
 */
import { join } from "@std/path";
import { AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";
import { verifyDraftAuthor } from "./draft_author.ts";
import { DraftHold, isGithubRemote } from "./draft_publication.ts";
import { checkReviewForm } from "../../scripts/gh-write/guard.ts";
import { isoTimestampMs, stripFencedCodeBlocks } from "../fix-pr/review_findings.ts";
import { assessmentProvenance, requireOwnedRun } from "./authority.ts";
import {
  ChangedEvidenceError,
  compareBaseToTip,
  compareTipToHead,
  extractCompareCommits,
  isBranchName,
  isCommitSha,
} from "./branch_target.ts";
import { issueKey, type IssueRef } from "./discovery.ts";
import { gitLine, gitText } from "./git_output.ts";
import { DirectorRefusal } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import { modelIdentity } from "./model_identity.ts";
import { compareReadings, readDetails, readPullRequest, withSourceBranch } from "./pr_reading.ts";
import { githubPullRequests, type PullRequest } from "./pull_requests.ts";
import {
  linkedDraft,
  matchesLink,
  savedLink,
  tracksPullRequest,
  verifyIssueLink,
} from "./issue_pr_links.ts";
import { openPrHistory, type PrHistoryReader, referencesIssue } from "./pr_history.ts";
import type { RunRecord } from "./record.ts";
import { signedReviewer } from "./review_decision.ts";
import { statedRange } from "./review_range.ts";
import { type DirectorOptions, updateRun } from "./run.ts";

const ID_RE = /^[A-Za-z0-9_=-]{1,200}$/;
const TRUSTED_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];

/** Why the whole pull request has to be reviewed instead of the changes since an earlier review. */
const FULL_REVIEW = {
  "no-prior-review": "No earlier signed content review exists",
  "review-history-unavailable": "The review history is unavailable",
  "review-history-incomplete": "The review history is too long to read completely",
  "review-history-malformed": "The review history is malformed",
  "prior-review-invalid":
    "An earlier review lacks a valid ID, time, commit, form or reviewer signature, or was edited",
  "prior-review-ambiguous": "Earlier reviews share an ID or a submission time",
  "prior-review-not-independent": "Independent reviews do not cover every earlier commit",
  "review-range-unproven": "An earlier review does not clearly state which commits it covered",
  "checked-review-missing": "The review being checked is not in the review history exactly once",
  "receipt-mismatch": "A recorded review disagrees with GitHub",
  "branch-identity-mismatch": "The target or source branch changed after an earlier review",
  "target-history-unavailable": "The history of the target branch choice is unavailable",
  "compare-unavailable": "GitHub's comparison with the reviewed commit is unavailable",
  "git-objects-unavailable": "No local copy of this repository holds the Git objects",
  "missing-git-object": "A Git object needed to check the rebase is missing",
  "no-common-base": "The reviewed commit covers none of the current commits",
  "ambiguous-merge-base": "A series of commits has no single common base with its target",
  "non-linear-history": "The reviewed or rebased commits include a merge",
  "dropped-commit": "The rebase dropped a reviewed commit",
  "replay-conflict": "Replaying a reviewed commit conflicts",
  "replay-tree-mismatch": "A rebased commit differs from its reviewed commit",
  "replay-author-mismatch": "A rebased commit names a different author",
  "prefix-compare-unavailable": "GitHub's comparison with the rebased commits is unavailable",
  "prefix-compare-mismatch": "GitHub disagrees about the commits after the rebased ones",
} as const;
export type FullReviewReason = keyof typeof FULL_REVIEW;

/** A signed content review by a member of the repository. */
export interface PrReviewRecord {
  id: string;
  body: string;
  submittedAt: string;
  commit: string;
  /** Whether GitHub says that the text changed after it was posted. */
  edited: boolean;
}

/** What a run recorded about a review that it posted. */
export interface ReviewReceipt {
  reviewer: string;
  commit: string;
  baseTip?: string;
  baseBranch?: string;
  headBranch?: string;
  bodyDigest?: string;
}

/** Names the one review being checked, which must never prove its own independence. */
export interface CheckedReview {
  commit: string;
  bodyDigest: string;
}

export interface ReviewScope {
  /** `ancestor` and `rebased` start after an earlier review. `full` covers the pull request. */
  mode: "full" | "ancestor" | "rebased";
  fullReview?: { code: FullReviewReason; reason: string };
  head: string;
  baseTip: string;
  /** The branches that the range belongs to. The same commits on another branch need a new check. */
  headBranch: string;
  baseBranch: string;
  /** Commits that still await independent review. Empty never means approved. */
  awaitingCommits: string[];
  /** Commits that earlier independent reviews cover, by their current IDs. */
  coveredCommits: string[];
  /** The last covered commit, by its current ID. The remaining range starts after it. */
  startAfter?: string;
  priorReview?: { id: string; reviewer: string; submittedAt: string; commit: string };
}

export interface ReviewScopeOptions {
  /** The model that wrote each commit. A commit missing here has unresolved authorship. */
  commitAuthors: ReadonlyMap<string, string>;
  label: (author: string) => Promise<string>;
  /** GitHub's comparison of two commits. */
  compare: (repo: string, base: string, head: string) => Promise<unknown>;
  /** When the pull request last changed its target branch, if it ever did. */
  targetChangedAt: (ref: IssueRef) => Promise<string | undefined>;
  /** A local copy of the repository. Its Git objects are read and never changed. */
  gitDir?: string;
  receipts?: readonly ReviewReceipt[];
  checking?: CheckedReview;
}

export interface GithubPrAttributionOptions {
  env?: (name: string) => string | undefined;
  requireMatchingRange?: boolean;
}

export interface AwaitingReview {
  scope: ReviewScope;
  /** Authors of the changes that still await review. */
  awaiting: string[];
  /** Authors of the whole pull request, for ownership, repairs and recovery. */
  all: string[];
}

export interface PrAttributionFacts {
  ref: IssueRef;
  head: string;
  headBranch?: string;
  baseBranch?: string;
  baseTip: string;
  body: string;
  commits: string[];
  comments: Array<{ id: string; body: string }>;
  /** Where GitHub says that the pull request left its target. */
  mergeBase?: string;
  reviews?: PrReviewRecord[];
  /** Why the reviews could not be read. The current refs are still good. */
  reviewsProblem?: FullReviewReason;
}
export interface PrAttributionSource {
  issueHistory?: () => PrHistoryReader;
  read(ref: IssueRef): Promise<PrAttributionFacts>;
  label(author: string): Promise<string>;
  compare?: ReviewScopeOptions["compare"];
  targetChangedAt?: ReviewScopeOptions["targetChangedAt"];
  gitDir?(repo: string): string | undefined;
}
export const JUDGE_AGAIN = "its contributors have to be judged again";
/** The coordinator has not yet judged who wrote the pull request as it stands now. */
export class ContributorJudgmentError extends Error {}

const TARGET_CHANGES = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    timelineItems(last: 1, itemTypes: [BASE_REF_CHANGED_EVENT, AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT]) {
      nodes { ... on BaseRefChangedEvent { createdAt } ... on AutomaticBaseChangeSucceededEvent { createdAt } }
    }
  } }
}`;

interface ContributorJudgment {
  commit: string;
  source: string;
  model: string;
}
interface PrAssessment {
  key: string;
  digest: string;
  sessionId: string;
  contributors: ContributorJudgment[];
  /** Commits whose author cannot be verified; the pull request stays held while they are listed. */
  unknownCommits?: string[];
}

/**
 * Names that left the author roster and still identify past work (tier-order design, "Author
 * roster" and "Replacing the Hydrogen label"). Nothing new can be signed with them.
 */
const PAST_SIGNATURES: Readonly<Record<string, string>> = {
  "agy — Gemini Hydrogen": "Hydrogen",
  "Codex — GPT-6.1 Sol": "Sol",
  "Codex — GPT-6 Astra": "Astra",
  "Codex — GPT-6.2 Astra": "Astra",
  "Claude Code — Haiku 4.5": "Haiku",
  "Claude Code — Claude Haiku 4.5": "Haiku",
};

/**
 * The roster entry a signature names in full. The roster's own lookup finds a name anywhere in the
 * text, so this compares the whole name, leaving out only the effort and the word "Claude". Opus
 * is listed without a version, so a version may follow it. The tool must be one that runs the model.
 */
function signedEntry(author: string, roster: readonly string[]): string | undefined {
  const [, tool, signed] = /^(Codex|Claude Code|agy) — (.+?)(?:\s*\(High\))?\s*$/i.exec(author) ??
    [];
  if (!signed) return undefined;
  for (const entry of roster) {
    const claude = entry.startsWith("Claude ");
    const name = claude && !signed.startsWith("Claude ") ? `Claude ${signed}` : signed;
    const versioned = claude && !/\d$/.test(entry) && name.startsWith(`${entry} `) &&
      /^\d+\.\d+$/.test(name.slice(entry.length + 1));
    if (name !== entry && !versioned) continue;
    const onAgy = entry.startsWith("Gemini ") ||
      AGY_MODEL_FAMILIES.some(({ displayStem }) => `${displayStem} `.startsWith(`${name} `));
    const runs = tool === "agy" ? onAgy : tool === "Codex" ? entry.startsWith("GPT-") : claude;
    return runs ? entry : undefined;
  }
  return undefined;
}

/**
 * The exact Claude model a signature states, when its rank depends on that version. The roster
 * accepts more spellings than this reads, so a caller treats undefined as an unknown version.
 */
export function signedClaudeModel(author: string): string | undefined {
  const match = /^(Claude Code|agy) — (?:Claude )?(Sonnet|Opus) (\d+)\.(\d+)(?:\s*\(High\))?\s*$/i
    .exec(author);
  if (!match) return undefined;
  const [, tool, family, major, minor] = match;
  const model = `claude-${family.toLowerCase()}-${major}-${minor}${
    tool.toLowerCase() === "agy" ? "-high" : ""
  }`;
  return modelIdentity(model) ? model : undefined;
}

/** Keep signed content reviews by members. Anyone can post on a public pull request. */
function readReviews(raw: unknown): Pick<PrAttributionFacts, "reviews" | "reviewsProblem"> {
  if (raw === undefined) return { reviewsProblem: "review-history-unavailable" };
  if (!Array.isArray(raw)) return { reviewsProblem: "review-history-malformed" };
  if (raw.length >= 100) return { reviewsProblem: "review-history-incomplete" };
  const reviews: PrReviewRecord[] = [];
  for (const row of raw) {
    if (
      !row || typeof row !== "object" || typeof row.body !== "string" ||
      typeof row.state !== "string" || typeof row.authorAssociation !== "string" ||
      typeof row.includesCreatedEdit !== "boolean"
    ) return { reviewsProblem: "review-history-malformed" };
    const body = stripFencedCodeBlocks(row.body);
    if (
      !/^## PR Review Summary[ \t]*$/im.test(body) ||
      !/^### Checklist Verification[ \t]*$/im.test(body) ||
      ["DISMISSED", "PENDING"].includes(row.state) ||
      !TRUSTED_ASSOCIATIONS.includes(row.authorAssociation)
    ) continue;
    const { id, submittedAt } = row, commit = row.commit?.oid;
    if (
      typeof id !== "string" || !ID_RE.test(id) || !isCommitSha(commit) ||
      isoTimestampMs(submittedAt) === undefined
    ) return { reviewsProblem: "prior-review-invalid" };
    reviews.push({ id, body: row.body, submittedAt, commit, edited: row.includesCreatedEdit });
  }
  if (new Set(reviews.map(({ id }) => id)).size !== reviews.length) {
    return { reviewsProblem: "prior-review-ambiguous" };
  }
  return { reviews };
}

/** Ends the search for an earlier review that can narrow the range. */
class FullReview extends Error {
  constructor(readonly code: FullReviewReason) {
    super(FULL_REVIEW[code]);
  }
}

/** Run Git on the objects alone, without settings from this process or local object replacements. */
async function runGit(
  args: string[],
  { input, cwd, env = {} }: { input?: string; cwd?: string; env?: Record<string, string> } = {},
): Promise<{ code: number; stdout: string }> {
  // The installed command may read only the variables that it names, never the whole environment.
  const inherited = ["PATH", "HOME"].flatMap((key) => {
    const value = Deno.env.get(key);
    return value === undefined ? [] : [[key, value]];
  });
  const child = new Deno.Command("git", {
    args,
    cwd,
    clearEnv: true,
    env: {
      ...Object.fromEntries(inherited),
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_ATTR_NOSYSTEM: "1",
      ...env,
    },
    stdin: input === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  // Read while writing, so a long answer cannot block a long question.
  const output = child.output();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input)).then(() => writer.close()).catch(() => {});
  }
  const { code, stdout } = await output;
  return { code, stdout: gitText(stdout) };
}

/** The shared Git directory of a local copy whose every address is this GitHub repository. */
async function gitObjects(repoDir: string | undefined, repo: string): Promise<string> {
  const read = async (...args: string[]) => {
    const { code, stdout } = await runGit(["-C", repoDir!, ...args]);
    if (code !== 0) throw new FullReview("git-objects-unavailable");
    return gitLine(stdout);
  };
  if (!repoDir) throw new FullReview("git-objects-unavailable");
  // Nothing connects here, so read the recorded addresses. Git can rewrite them for a connection.
  const recorded = await read("config", "--get-regexp", "^remote\\.origin\\.(push)?url$");
  const addresses = recorded.split("\n").map((line) => line.slice(line.indexOf(" ") + 1));
  if (!addresses.every((address) => isGithubRemote(address, repo))) {
    throw new FullReview("git-objects-unavailable");
  }
  return await read("rev-parse", "--path-format=absolute", "--git-common-dir");
}

async function requireObjects(gitDir: string, ids: string[]): Promise<void> {
  const unique = [...new Set(ids)];
  const { code, stdout } = await runGit(
    ["--git-dir", gitDir, "cat-file", "--batch-check=%(objecttype)"],
    { input: unique.join("\n") + "\n" },
  );
  const types = gitLine(stdout).split("\n");
  if (
    code !== 0 || types.length !== unique.length ||
    types.some((type) => !["commit", "tree", "blob"].includes(type))
  ) throw new FullReview("missing-git-object");
}

interface SeriesCommit {
  sha: string;
  parents: string[];
  tree: string;
  /** The author and co-authors that Git records. */
  authors: string;
}

/** Every commit after the one place where a series left its target, oldest first. */
async function readSeries(
  gitDir: string,
  target: string,
  tip: string,
): Promise<{ base: string; commits: SeriesCommit[] }> {
  const bases = await runGit(["--git-dir", gitDir, "merge-base", "--all", target, tip]);
  const [base, ...others] = gitLine(bases.stdout).split("\n");
  if (bases.code !== 0 || others.length || !isCommitSha(base)) {
    throw new FullReview("ambiguous-merge-base");
  }
  const log = await runGit([
    "--git-dir",
    gitDir,
    "log",
    "-z",
    "--no-show-signature",
    "--reverse",
    "--topo-order",
    "--format=%H%x1f%P%x1f%T%x1f%an%x1f%ae%x1f%(trailers:key=Co-authored-by,separator=%x1e)",
    `${base}..${tip}`,
  ]);
  const commits = log.stdout.split("\0").filter(Boolean).map((row) => {
    const [sha, parents, tree, ...authors] = row.split("\x1f");
    return { sha, parents: parents?.split(" "), tree, authors: authors.join("\x1f") };
  });
  if (
    log.code !== 0 ||
    commits.some(({ sha, parents, tree }) => ![sha, tree, ...(parents ?? [""])].every(isCommitSha))
  ) throw new FullReview("missing-git-object");
  return { base, commits };
}

/** The objects that these commits changed, so an incomplete copy cannot pass as a complete one. */
async function changedObjects(gitDir: string, commits: string[]): Promise<string[]> {
  const { code, stdout } = await runGit(
    ["--git-dir", gitDir, "diff-tree", "--stdin", "-r", "-t", "-z", "--no-renames"],
    { input: commits.join("\n") + "\n" },
  );
  if (code !== 0) throw new FullReview("missing-git-object");
  return stdout.split("\0").filter((row) => row.startsWith(":"))
    .flatMap((row) => row.split(" ").slice(2, 4)).filter((id) => !/^0+$/.test(id));
}

/**
 * Show that the first current commits are the reviewed ones, moved to a new base. Each reviewed
 * commit is replayed onto its new parent and has to give exactly the new commit's tree.
 */
async function rebasedPrefix(
  reviewed: string,
  reviewedTarget: string,
  facts: PrAttributionFacts,
  options: ReviewScopeOptions,
): Promise<Omit<Reviewed, "mode">> {
  const gitDir = await gitObjects(options.gitDir, facts.ref.repo);
  await requireObjects(gitDir, [reviewed, reviewedTarget, facts.baseTip, ...facts.commits]);
  const before = await readSeries(gitDir, reviewedTarget, reviewed);
  const after = await readSeries(gitDir, facts.baseTip, facts.head);
  if (facts.mergeBase !== undefined && after.base !== facts.mergeBase) {
    throw new FullReview("ambiguous-merge-base");
  }
  if (!before.commits.length) throw new FullReview("no-common-base");
  const current = new Map(after.commits.map((commit) => [commit.sha, commit]));
  if (current.size !== facts.commits.length || facts.commits.some((sha) => !current.has(sha))) {
    throw new FullReview("missing-git-object");
  }
  if (facts.commits.length < before.commits.length) throw new FullReview("dropped-commit");
  const steps = before.commits.map((old, index) => ({
    old,
    oldParent: index ? before.commits[index - 1].sha : before.base,
    new: current.get(facts.commits[index])!,
    newParent: index ? facts.commits[index - 1] : after.base,
  }));
  if (
    steps.some((step) =>
      step.old.parents.join() !== step.oldParent || step.new.parents.join() !== step.newParent
    )
  ) throw new FullReview("non-linear-history");
  await requireObjects(gitDir, [
    ...steps.flatMap((step) => [step.old.tree, step.new.tree]),
    ...await changedObjects(gitDir, steps.flatMap((step) => [step.old.sha, step.new.sha])),
  ]);
  const scratch = await Deno.makeTempDir({ prefix: "review-replay-" });
  try {
    for (const step of steps) {
      if (step.old.authors !== step.new.authors) throw new FullReview("replay-author-mismatch");
      // Git writes the replayed trees to a temporary directory and leaves the repository alone.
      const { code, stdout } = await runGit([
        "-c",
        "core.attributesFile=/dev/null",
        "merge-tree",
        "--write-tree",
        "--no-messages",
        `--merge-base=${step.oldParent}`,
        step.newParent,
        step.old.sha,
      ], {
        cwd: scratch,
        env: {
          GIT_DIR: gitDir,
          GIT_OBJECT_DIRECTORY: scratch,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitDir, "objects"),
        },
      });
      if (code === 1) throw new FullReview("replay-conflict");
      if (code !== 0) throw new FullReview("missing-git-object");
      if (gitLine(stdout) !== step.new.tree) throw new FullReview("replay-tree-mismatch");
    }
  } finally {
    await Deno.remove(scratch, { recursive: true });
  }
  return {
    base: before.base,
    commits: facts.commits.slice(0, steps.length),
    reviewedIds: before.commits.map(({ sha }) => sha),
  };
}

/** Read one GitHub comparison: nothing when the start is not an ancestor of the head. */
async function commitsAfter(
  start: string,
  facts: PrAttributionFacts,
  options: ReviewScopeOptions,
  unavailable: FullReviewReason,
): Promise<string[] | undefined> {
  try {
    const comparison = await options.compare(facts.ref.repo, start, facts.head);
    if (compareTipToHead(comparison, start, facts.head).state !== "current") return undefined;
    if (start === facts.head) return [];
    const after = new Set(extractCompareCommits(comparison, facts.head));
    // Changes that came in from the target are not part of the pull request.
    return facts.commits.filter((sha) => after.has(sha));
  } catch {
    throw new FullReview(unavailable);
  }
}

interface Reviewed {
  mode: "ancestor" | "rebased";
  /** Where the reviewed series left its target, when that is known. */
  base?: string;
  commits: string[];
  /** The ID that each of these commits had when it was reviewed. */
  reviewedIds: string[];
}

/** The current commits that existed when this commit was reviewed. */
async function existedAt(
  reviewed: string,
  reviewedTarget: string,
  facts: PrAttributionFacts,
  options: ReviewScopeOptions,
): Promise<Reviewed> {
  const after = await commitsAfter(reviewed, facts, options, "compare-unavailable");
  if (after) {
    const commits = facts.commits.filter((sha) => !after.includes(sha));
    if (!commits.length) throw new FullReview("no-common-base");
    return { mode: "ancestor", base: facts.mergeBase, commits, reviewedIds: commits };
  }
  const prefix = await rebasedPrefix(reviewed, reviewedTarget, facts, options);
  const { commits } = prefix;
  const rest = await commitsAfter(commits.at(-1)!, facts, options, "prefix-compare-unavailable");
  if (rest?.join() !== facts.commits.slice(commits.length).join()) {
    throw new FullReview("prefix-compare-mismatch");
  }
  return { mode: "rebased", ...prefix };
}

interface EarlierReview extends PrReviewRecord {
  ms: number;
  bodyDigest: string;
  reviewer?: string;
  /** Set only when the text is verified and its signature names a model on the roster. */
  model?: string;
}

/**
 * Read who signed a review. Only a complete review form counts. An edit can change the signer or
 * the findings, so an edited review needs a run's own record of exactly the text that it has now.
 */
async function readSigned(
  review: PrReviewRecord,
  { label, receipts = [] }: ReviewScopeOptions,
): Promise<EarlierReview> {
  const reviewer = signedReviewer(review.body);
  const bodyDigest = await invocationDigest(review.body);
  const verified = checkReviewForm(review.body, "review").ok &&
    (!review.edited ||
      receipts.some((receipt) =>
        receipt.commit === review.commit && receipt.reviewer === reviewer &&
        receipt.bodyDigest === bodyDigest
      ));
  const name = verified && reviewer ? await label(reviewer).catch(() => "") : "";
  return {
    ...review,
    ms: isoTimestampMs(review.submittedAt)!,
    bodyDigest,
    reviewer,
    model: modelIdentity(name),
  };
}

/** Compare what runs recorded with GitHub. Returns the target tip recorded for the newest review. */
function checkReceipts(
  receipts: readonly ReviewReceipt[],
  earlier: EarlierReview[],
  checked: EarlierReview[],
  facts: PrAttributionFacts,
): string | undefined {
  let target: string | undefined;
  for (const receipt of receipts) {
    const matches = (review: EarlierReview) =>
      review.commit === receipt.commit && review.reviewer === receipt.reviewer &&
      (receipt.bodyDigest === undefined || review.bodyDigest === receipt.bodyDigest);
    if (!earlier.some(matches)) {
      if (checked.some(matches)) continue;
      throw new FullReview("receipt-mismatch");
    }
    if (
      (receipt.baseBranch !== undefined && receipt.baseBranch !== facts.baseBranch) ||
      (receipt.headBranch !== undefined && receipt.headBranch !== facts.headBranch)
    ) {
      throw new FullReview("branch-identity-mismatch");
    }
    if (receipt.baseTip !== undefined && matches(earlier.at(-1)!)) {
      if (target !== undefined && target !== receipt.baseTip) {
        throw new FullReview("receipt-mismatch");
      }
      target = receipt.baseTip;
    }
  }
  return target;
}

/** When the pull request last changed its target, or the beginning of time when it never did. */
async function targetChange(ref: IssueRef, options: ReviewScopeOptions): Promise<number> {
  try {
    const changedAt = await options.targetChangedAt(ref);
    if (changedAt === undefined) return -Infinity;
    const ms = isoTimestampMs(changedAt);
    if (ms !== undefined) return ms;
  } catch { /* An unknown history is reported below. */ }
  throw new FullReview("target-history-unavailable");
}

/**
 * The current commits that a review says it read, or undefined when it does not prove any. Only the
 * first review can leave its range out, because a first review covers the whole pull request.
 */
async function provenRange(
  { body, commit }: EarlierReview,
  first: boolean,
  { base, commits, reviewedIds }: Reviewed,
  facts: PrAttributionFacts,
  options: ReviewScopeOptions,
): Promise<string[] | undefined> {
  const claim = statedRange(body, commit);
  if (claim === undefined) return first ? commits : undefined;
  if (claim === "unproven") return undefined;
  if (claim.whole && !first) return undefined;
  const { start, author } = claim;
  const starts = start === undefined
    ? [0]
    : [base, ...reviewedIds].flatMap((id, index) => id?.startsWith(start) ? index : []);
  if (starts.length > 1) return undefined;
  let range = commits.slice(starts[0]);
  if (start !== undefined && !starts.length) {
    // The start can be an older target commit, for example when the target was merged in later.
    try {
      const comparison = await options.compare(facts.ref.repo, start, commit);
      const from = (comparison as { base_commit: { sha: string } }).base_commit.sha;
      if (!from.startsWith(start)) return undefined;
      if (compareTipToHead(comparison, from, commit).state !== "current") return undefined;
      const after = new Set(extractCompareCommits(comparison, commit));
      range = commits.filter((_, index) => after.has(reviewedIds[index]));
    } catch {
      return undefined;
    }
  }
  if (claim.whole && range.length !== commits.length) return undefined;
  if (claim.counts.some((count) => count !== range.length)) return undefined;
  // A review of one model's work proves nothing about another model's commits in that range.
  if (author === undefined) return range;
  const claimed = modelIdentity(author);
  const byAuthor = (sha: string) => modelIdentity(options.commitAuthors.get(sha) ?? "") === claimed;
  return claimed && range.every(byAuthor) ? range : undefined;
}

/**
 * Require independent reviews of every commit that the newest review saw. Each review gets credit
 * only for the range that it states, so commits that no stated range reaches stay uncovered. A
 * review counts for nothing when its reviewer wrote part of what it newly covers, or when the target
 * branch changed later: commits from the old target can join a pull request without anyone having
 * reviewed them.
 */
async function requireIndependentCover(
  earlier: EarlierReview[],
  newest: Reviewed,
  targetChangedAt: number,
  facts: PrAttributionFacts,
  options: ReviewScopeOptions,
): Promise<void> {
  const covered = new Set<string>();
  let unproven: FullReview | undefined;
  for (const review of earlier) {
    let seen: Reviewed;
    try {
      seen = review === earlier.at(-1)
        ? newest
        : await existedAt(review.commit, facts.baseTip, facts, options);
    } catch (error) {
      // GitHub may answer the next time, so a failed read is reported as it is.
      if (!(error instanceof FullReview) || /^(prefix-)?compare-/.test(error.code)) throw error;
      unproven = error;
      continue;
    }
    const stated = await provenRange(review, review === earlier[0], seen, facts, options);
    if (!stated) {
      unproven ??= new FullReview("review-range-unproven");
      continue;
    }
    if (stated.length === seen.commits.length) unproven = undefined;
    const range = stated.filter((sha) => !covered.has(sha));
    const authors = range.map((sha) => modelIdentity(options.commitAuthors.get(sha) ?? ""));
    if (
      review.model && review.ms > targetChangedAt &&
      authors.every((author) => author && author !== review.model)
    ) {
      for (const sha of range) covered.add(sha);
    }
  }
  if (!newest.commits.every((sha) => covered.has(sha))) {
    throw unproven ?? new FullReview("prior-review-not-independent");
  }
}

function requireCurrentRefs(
  { ref, head, headBranch, baseBranch, baseTip, commits }: PrAttributionFacts,
): Pick<ReviewScope, "head" | "headBranch" | "baseTip" | "baseBranch"> {
  issueKey(ref);
  if (
    !isBranchName(headBranch) || !isBranchName(baseBranch) ||
    ![head, baseTip, ...commits].every(isCommitSha) || commits.at(-1) !== head ||
    new Set(commits).size !== commits.length
  ) throw new Error("The current pull request refs are unknown or malformed");
  return { head, headBranch, baseTip, baseBranch };
}

/**
 * Find the changes on a pull request that still await independent review. Direct reviews and
 * Director share this comparison in Claude Code, Codex and Antigravity. Any doubt about an earlier
 * review selects the whole pull request. Unknown current refs refuse instead.
 */
export async function reviewScope(
  facts: PrAttributionFacts,
  options: ReviewScopeOptions,
): Promise<ReviewScope> {
  const refs = requireCurrentRefs(facts);
  try {
    if (!facts.reviews) throw new FullReview(facts.reviewsProblem ?? "review-history-unavailable");
    const signed = (await Promise.all(
      facts.reviews.map((review) => readSigned(review, options)),
    )).toSorted((a, b) => a.ms - b.ms);
    let earlier = signed;
    if (options.checking) {
      const { commit, bodyDigest } = options.checking;
      const named = signed.filter((item) =>
        item.commit === commit && item.bodyDigest === bodyDigest
      );
      if (named.length !== 1) throw new FullReview("checked-review-missing");
      earlier = signed.filter((item) => item.ms < named[0].ms);
    }
    const last = earlier.at(-1);
    if (!last) throw new FullReview("no-prior-review");
    if (new Set(signed.map(({ ms }) => ms)).size !== signed.length) {
      throw new FullReview("prior-review-ambiguous");
    }
    if (!last.reviewer || !last.model) throw new FullReview("prior-review-invalid");
    const changedAt = await targetChange(facts.ref, options);
    if (last.ms <= changedAt) throw new FullReview("branch-identity-mismatch");
    const checked = signed.filter((item) => !earlier.includes(item));
    const target = checkReceipts(options.receipts ?? [], earlier, checked, facts);
    const newest = await existedAt(
      last.commit,
      target ?? facts.baseTip,
      facts,
      options,
    );
    await requireIndependentCover(earlier, newest, changedAt, facts, options);
    const { mode, commits } = newest;
    const { id, reviewer, submittedAt, commit } = last;
    return {
      mode,
      ...refs,
      awaitingCommits: facts.commits.filter((sha) => !commits.includes(sha)),
      coveredCommits: commits,
      startAfter: mode === "ancestor" ? commit : commits.at(-1),
      priorReview: { id, reviewer, submittedAt, commit },
    };
  } catch (error) {
    if (!(error instanceof FullReview)) throw error;
    return {
      mode: "full",
      fullReview: { code: error.code, reason: error.message },
      ...refs,
      awaitingCommits: [...facts.commits],
      coveredCommits: [],
    };
  }
}

/** The remaining range and its authors. Refuses when nobody can say who wrote part of the range. */
export async function awaitingReview(
  facts: PrAttributionFacts,
  options: ReviewScopeOptions,
): Promise<AwaitingReview> {
  const scope = await reviewScope(facts, options);
  const known = (sha: string) => modelIdentity(options.commitAuthors.get(sha) ?? "") !== undefined;
  const unresolved = scope.awaitingCommits.filter((sha) => !known(sha));
  if (unresolved.length) throw unknownAuthors(unresolved);
  const authors = (commits: string[]) => [
    ...new Set(commits.filter(known).map((sha) => options.commitAuthors.get(sha)!)),
  ];
  return { scope, awaiting: authors(scope.awaitingCommits), all: authors(facts.commits) };
}

function unknownAuthors(commits: string[]): DirectorRefusal {
  const names = commits.map((commit) => commit.slice(0, 8)).join(", ");
  return new DirectorRefusal("conflict", `Nobody can verify who wrote commit ${names}`);
}

export function githubPrAttributionSource(
  options: GithubPrAttributionOptions = {},
): PrAttributionSource {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const prs = githubPullRequests();
  const ghJson = async (args: string[], errorMessage: string): Promise<Record<string, unknown>> => {
    const output = await new Deno.Command("gh", {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!output.success || output.stdout.length > 8 * 1024 * 1024) {
      throw new Error(errorMessage);
    }
    const data: unknown = JSON.parse(new TextDecoder().decode(output.stdout));
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("PR attribution evidence is malformed");
    }
    return data as Record<string, unknown>;
  };
  return {
    issueHistory: () => openPrHistory(),
    gitDir(repo) {
      const home = env("HOME");
      return home ? join(home, "WebJamApps", repo.split("/")[1]) : undefined;
    },
    compare(repo, base, head) {
      return ghJson(
        ["api", `repos/${repo}/compare/${base}...${head}`, "--method", "GET"],
        "Branch ancestry comparison is unavailable",
      );
    },
    async targetChangedAt(ref) {
      issueKey(ref);
      const [owner, name] = ref.repo.split("/");
      const answer = await ghJson([
        "api",
        "graphql",
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `number=${ref.number}`,
        "-f",
        `query=${TARGET_CHANGES}`,
      ], "The history of the target branch is unavailable");
      const field = (value: unknown, key: string): unknown =>
        value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
      const nodes = ["data", "repository", "pullRequest", "timelineItems", "nodes"]
        .reduce(field, answer as unknown);
      // The query asks for the last change alone. More than one leaves open which came last.
      if (Array.isArray(nodes) && nodes.length <= 1) {
        if (!nodes.length) return undefined;
        const changedAt = field(nodes[0], "createdAt");
        if (typeof changedAt === "string") return changedAt;
      }
      throw new Error("The history of the target branch is malformed");
    },
    async read(ref) {
      issueKey(ref);
      for (let attempt = 0; attempt < 2; attempt++) {
        const before = await prs.read(ref.repo, ref.number);
        if (before.state !== "open") throw new ChangedEvidenceError("The PR closed");
        if (
          before.headRepository?.toLowerCase() !== ref.repo.toLowerCase()
        ) throw new Error("The PR is forked");
        if (
          !isCommitSha(before.head) || !isCommitSha(before.base) || !isBranchName(before.baseBranch)
        ) {
          throw new Error("PR attribution commit evidence is malformed");
        }
        const baseTip = await prs.baseTip(ref.repo, before.baseBranch);
        if (!isCommitSha(baseTip)) throw new Error("The live base tip is unreadable");
        const details = await ghJson([
          "pr",
          "view",
          String(ref.number),
          "--repo",
          ref.repo,
          "--json",
          "number,state,headRefName,headRefOid,headRepository,baseRefName,baseRefOid,body,commits,comments,reviews",
        ], "PR attribution evidence is unavailable");
        const reading = readDetails(details);
        const found = compareReadings(readPullRequest(before), reading);
        if (found === "changed") {
          throw new ChangedEvidenceError("PR refs changed during attribution");
        }
        if (found === "base-changed") {
          if (attempt === 0) continue;
          throw new ChangedEvidenceError("PR refs changed during attribution");
        }
        if (
          found === "unreadable" || !reading.fields.headBranch ||
          typeof details.body !== "string" || !Array.isArray(details.commits) ||
          !details.commits.length || details.commits.length >= 100 ||
          !Array.isArray(details.comments) || details.comments.length >= 100
        ) throw new Error("PR attribution evidence is incomplete");
        const prCommits = details.commits.map((raw: unknown) => {
          if (
            !raw || typeof raw !== "object" || !isCommitSha((raw as Record<string, unknown>).oid)
          ) throw new Error("PR commit is malformed");
          return (raw as { oid: string }).oid;
        });
        if (new Set(prCommits).size !== prCommits.length) {
          throw new Error("PR commit evidence is malformed");
        }
        // A list that does not end at the head is incomplete, unless a new read shows a new head.
        const complete = prCommits.at(-1) === before.head;
        if (complete && before.base !== baseTip) {
          const baseCompare = await ghJson([
            "api",
            `repos/${ref.repo}/compare/${before.base}...${baseTip}`,
            "--method",
            "GET",
          ], "Reported base comparison is unavailable");
          compareBaseToTip(baseCompare, before.base, baseTip);
        }
        let commits: string[] = [];
        let mergeBase: string | undefined;
        if (complete) {
          const headCompare = await ghJson([
            "api",
            `repos/${ref.repo}/compare/${baseTip}...${before.head}`,
            "--method",
            "GET",
          ], "Branch ancestry comparison is unavailable");
          mergeBase = compareTipToHead(headCompare, baseTip, before.head).mergeBase;
          const comparedCommits = extractCompareCommits(headCompare, before.head);
          // Recovery relies on both the worker publication and the full comparison.
          // A normal attribution challenge can instead follow a refreshed target.
          if (
            options.requireMatchingRange && (comparedCommits.length !== prCommits.length ||
              prCommits.some((sha, i) => sha !== comparedCommits[i]))
          ) {
            throw new Error("The draft and target comparison disagree on the commit range");
          }
          commits = comparedCommits;
        }
        const comments = details.comments.map((raw: unknown) => {
          if (!raw || typeof raw !== "object") throw new Error("PR comment is malformed");
          const comment = raw as Record<string, unknown>;
          if (
            typeof comment.id !== "string" || !ID_RE.test(comment.id) ||
            typeof comment.body !== "string"
          ) throw new Error("PR comment is malformed");
          return { id: comment.id, body: comment.body };
        });
        if (new Set(comments.map((item) => item.id)).size !== comments.length) {
          throw new Error("PR comment evidence is ambiguous");
        }
        // The details name the source branch even when the first read left it out.
        const known = withSourceBranch(before, reading);
        const after = await prs.read(ref.repo, ref.number, known);
        const confirmed = compareReadings(readPullRequest(known), readPullRequest(after));
        if (confirmed === "unreadable") throw new Error("PR attribution evidence is incomplete");
        if (
          confirmed === "changed" || await prs.baseTip(ref.repo, before.baseBranch) !== baseTip
        ) throw new ChangedEvidenceError("PR refs changed during attribution");
        if (confirmed === "base-changed") {
          if (attempt === 0) continue;
          throw new ChangedEvidenceError("PR refs changed during attribution");
        }
        if (!complete) throw new Error("PR commit evidence is incomplete");
        return {
          ref,
          head: before.head,
          headBranch: known.headBranch,
          baseBranch: before.baseBranch,
          baseTip,
          body: details.body,
          commits,
          comments,
          mergeBase,
          ...readReviews(details.reviews),
        };
      }
      throw new ChangedEvidenceError("PR refs changed during attribution");
    },
    async label(author) {
      if (!/^(?:Codex|Claude Code|agy) — [^\r\n\0]+$/.test(author)) {
        throw new Error("Invalid signed author");
      }
      const past = author.replace(/\s*\(High\)\s*$/i, "");
      if (Object.hasOwn(PAST_SIGNATURES, past)) return PAST_SIGNATURES[past];
      const script = new URL("../../scripts/create-draft-pr.sh", import.meta.url).pathname;
      const ask = async (...args: string[]) => {
        const result = await new Deno.Command("bash", {
          args: [script, ...args],
          stdin: "null",
          stdout: "piped",
          stderr: "null",
        }).output();
        if (!result.success || result.stdout.length > 4096) {
          throw new Error("The signed author is not on the roster");
        }
        return new TextDecoder().decode(result.stdout).trim();
      };
      const entry = signedEntry(author, (await ask("--list-roster")).split("\n"));
      if (!entry) {
        throw new Error(
          "The signed author is not on the roster: it must name one model, in full, and its own tool",
        );
      }
      // The roster labels the entry itself, so no other text in the signature can decide it.
      const label = await ask("--author-label", `${author.split(" — ")[0]} — ${entry}`);
      if (!modelIdentity(label)) throw new Error("The signed author label is unknown");
      return label;
    },
  };
}

/**
 * Who signed the latest commit: the signed comment that names it, or else the one author who signed
 * everything. A release and Director's pickup both follow this rule.
 */
export function headAuthor({ head, body, comments }: PrAttributionFacts): string {
  const fixes = comments.flatMap((comment) => {
    const author = signature(comment.body, "Fixed");
    return author ? [{ author, body: comment.body }] : [];
  });
  const naming = fixes.filter((fix) =>
    [...fix.body.matchAll(/(?<![\w-])[0-9a-f]{7,40}(?![\w-])/gi)]
      .some(([commit]) => head.startsWith(commit.toLowerCase()))
  );
  const original = signature(body, "Work");
  const authors = [
    ...new Set([
      ...(original && !naming.length ? [original] : []),
      ...(naming.length ? naming : fixes).map(({ author }) => author),
    ]),
  ];
  if (!authors.length) throw new DraftHold("it has no signed author");
  if (authors.length > 1) {
    throw new DraftHold(
      `it is signed by ${
        authors.join(" and ")
      }, and no one signature says who made its latest commit`,
    );
  }
  return authors[0];
}

export function signature(body: string, kind: "Work" | "Fixed"): string | undefined {
  const lines = stripFencedCodeBlocks(body).trim().split(/\r?\n/);
  const prefix = `🤖 ${kind} by `;
  const signatures = lines.filter((line) => line.startsWith(prefix));
  return signatures.length === 1 && signatures[0] === lines.at(-1)
    ? signatures[0].slice(prefix.length)
    : undefined;
}

export async function challengePrAttribution(
  runId: string,
  ref: IssueRef,
  options: DirectorOptions = {},
  source: PrAttributionSource = githubPrAttributionSource(),
) {
  return (await readAttribution(runId, ref, options, source)).challenge;
}

async function readAttribution(
  runId: string,
  ref: IssueRef,
  options: DirectorOptions,
  source: PrAttributionSource,
) {
  const { record } = await requireOwnedRun(runId, options);
  const key = issueKey(ref);
  const link = savedLink(record, ref.repo, ref.number);
  if (!tracksPullRequest(record, ref)) throw new Error("The pull request is outside this run");
  const read = await source.read(ref);
  if (issueKey(read.ref) !== key) throw new Error("The pull request target changed");
  // Who wrote a commit does not depend on the reviews, so posting one must not end the judgment.
  const { reviews: _reviews, reviewsProblem: _problem, mergeBase: _mergeBase, ...judged } = read;
  // The judgment is bound to these facts, so the order of GitHub's list must not end it.
  const facts = { ...judged, comments: read.comments.toSorted((a, b) => a.id < b.id ? -1 : 1) };
  if (link) {
    if (
      !matchesLink(record, ref.repo, ref.number, facts) ||
      link.issues.some((issue) => !referencesIssue(facts.body, ref.repo, issue))
    ) {
      throw new Error("The linked PR changed. Refresh the review queue");
    }
    if (source.issueHistory) await verifyIssueLink(record, link, source.issueHistory());
  }
  const signed: Array<{ source: string; author: string; label: string }> = [];
  const original = signature(facts.body, "Work");
  if (original) {
    signed.push({ source: "body", author: original, label: await source.label(original) });
  }
  for (const comment of facts.comments) {
    const author = signature(comment.body, "Fixed");
    if (author) {
      signed.push({ source: `comment:${comment.id}`, author, label: await source.label(author) });
    }
  }
  const provenance = assessmentProvenance(record);
  const digest = await invocationDigest(
    JSON.stringify({ runId, provenance, facts, signed, linkedIssues: link?.issues }),
  );
  return { record, read, challenge: { runId, provenance, facts, signed, digest } };
}

function verifyJudgments(
  value: unknown,
  challenge: Awaited<ReturnType<typeof challengePrAttribution>>,
): ContributorJudgment[] {
  if (!Array.isArray(value) || value.length !== challenge.facts.commits.length) {
    throw new Error("Contributor judgments are incomplete");
  }
  const seen = new Set<string>();
  return value.map((raw) => {
    if (
      !raw || typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).sort().join(",") !== "commit,model,source"
    ) throw new Error("A contributor judgment is malformed");
    const item = raw as ContributorJudgment;
    const source = challenge.signed.find((entry) => entry.source === item.source);
    if (
      !source || !challenge.facts.commits.includes(item.commit) || seen.has(item.commit) ||
      typeof item.model !== "string" || !modelIdentity(item.model) ||
      modelIdentity(source.label) !== modelIdentity(item.model)
    ) throw new Error("A contributor judgment lacks a matching signed source");
    seen.add(item.commit);
    // Sonnet and Opus versions rank differently, so only the signature can state one, with its tool.
    // Without a readable version the family name stays, which ranks as its highest version.
    if (!["Sonnet", "Opus"].includes(source.label)) return item;
    const signed = signedClaudeModel(source.author);
    if (item.model.startsWith("claude-") && item.model !== signed) {
      throw new ContributorJudgmentError(
        `A contributor judgment must name ${signed ?? source.label}, as its signed source does`,
      );
    }
    return { ...item, model: signed ?? source.label };
  });
}

export async function attestPrAttribution(
  runId: string,
  ref: IssueRef,
  input: unknown,
  options: DirectorOptions = {},
  source: PrAttributionSource = githubPrAttributionSource(),
) {
  if (
    !input || typeof input !== "object" || Array.isArray(input) ||
    !["contributors,digest", "digest,unknownCommits"].includes(Object.keys(input).sort().join(","))
  ) throw new Error("A structured contributor judgment is required");
  const value = input as { digest?: unknown; contributors?: unknown; unknownCommits?: unknown };
  const unknown = value.unknownCommits;
  if (typeof value.digest !== "string" || !Array.isArray(unknown ?? value.contributors)) {
    throw new Error("A structured contributor judgment is required");
  }
  const challenge = await challengePrAttribution(runId, ref, options, source);
  if (
    challenge.digest !== value.digest ||
    (Array.isArray(unknown)
      ? !unknown.length || unknown.some((commit) => !challenge.facts.commits.includes(commit))
      : (value.contributors as unknown[]).length !== challenge.facts.commits.length)
  ) throw new Error("PR attribution evidence changed or is incomplete");
  const contributors = Array.isArray(unknown) ? [] : verifyJudgments(value.contributors, challenge);
  const assessment: PrAssessment = {
    key: issueKey(ref),
    digest: challenge.digest,
    sessionId: challenge.provenance.sessionId,
    contributors,
    ...(Array.isArray(unknown) ? { unknownCommits: unknown as string[] } : {}),
  };
  await updateRun(
    runId,
    (record) => ({
      ...record,
      prAttributions: [
        ...(Array.isArray(record.prAttributions) ? record.prAttributions : []).filter((
          entry: PrAssessment,
        ) => entry.key !== assessment.key),
        assessment,
      ],
    }),
    options,
    challenge.provenance,
  );
}

export async function assessedPrContributors(
  runId: string,
  ref: IssueRef,
  options: DirectorOptions = {},
  source: PrAttributionSource = githubPrAttributionSource(),
): Promise<string[]> {
  return (await assessedPrDetails(runId, ref, options, source)).contributors;
}

export async function assessedPrDetails(
  runId: string,
  ref: IssueRef,
  options: DirectorOptions = {},
  source: PrAttributionSource = githubPrAttributionSource(),
): Promise<{
  contributors: string[];
  implementer?: string;
  head: string;
  baseBranch?: string;
  baseTip: string;
}> {
  const { current, judgments } = await currentJudgments(runId, ref, options, source);
  const original = current.signed.filter((item) => item.source === "body");
  return {
    contributors: [...new Set(judgments.map((item) => item.model))],
    ...(original.length === 1
      ? { implementer: signedClaudeModel(original[0].author) ?? original[0].label }
      : {}),
    head: current.facts.head,
    ...(current.facts.baseBranch !== undefined ? { baseBranch: current.facts.baseBranch } : {}),
    baseTip: current.facts.baseTip,
  };
}

/**
 * The range that still awaits review, from the coordinator's current judgments. Pass the review
 * being checked in `checking` once it is posted, so the review before it sets the range.
 */
export async function assessedAwaitingReview(
  runId: string,
  ref: IssueRef,
  options: DirectorOptions = {},
  source: PrAttributionSource = githubPrAttributionSource(),
  checking?: CheckedReview,
): Promise<AwaitingReview> {
  const { record, read, judgments } = await currentJudgments(runId, ref, options, source);
  const unavailable = () => Promise.reject(new Error("This source cannot read GitHub"));
  return await awaitingReview(read, {
    commitAuthors: new Map(judgments.map((item) => [item.commit, item.model])),
    label: source.label,
    compare: source.compare ?? unavailable,
    targetChangedAt: source.targetChangedAt ?? unavailable,
    gitDir: source.gitDir?.(ref.repo),
    receipts: savedReceipts(record, ref),
    checking,
  });
}

function savedReceipts(record: RunRecord, ref: IssueRef): ReviewReceipt[] {
  const key = issueKey(ref).toLowerCase();
  const posts = (record.reviewPosts ?? []).filter((post) =>
    post.status === "posted" && post.key.toLowerCase() === `pr:${key}`
  ).map((post) => {
    // The handoff that posted the review names the source branch that it was given.
    const from = record.assignments.find((item) => item.handoffs.at(-1)?.id === post.handoffId);
    return { ...post, headBranch: from?.prAction?.headBranch };
  });
  const receipts = (record.reviewReceipts ?? []).filter((receipt) =>
    issueKey({ repo: receipt.repository, number: receipt.number }).toLowerCase() === key
  );
  return [...posts, ...receipts].map(({ head, ...receipt }) => ({ ...receipt, commit: head }));
}

async function currentJudgments(
  runId: string,
  ref: IssueRef,
  options: DirectorOptions,
  source: PrAttributionSource,
) {
  const { record } = await requireOwnedRun(runId, options);
  const entries = Array.isArray(record.prAttributions)
    ? record.prAttributions.filter((entry: PrAssessment) =>
      entry?.key === issueKey(ref)
    ) as PrAssessment[]
    : [];
  if (entries.length !== 1 || entries[0].sessionId !== record.coordinator.sessionId) {
    throw new ContributorJudgmentError("A current contributor judgment is required");
  }
  const { read, challenge: current } = await readAttribution(runId, ref, options, source);
  if (current.digest !== entries[0].digest || !Array.isArray(entries[0].contributors)) {
    throw new ContributorJudgmentError("PR attribution evidence changed");
  }
  if (entries[0].unknownCommits?.length) {
    throw unknownAuthors(entries[0].unknownCommits);
  }
  return { record, read, current, judgments: verifyJudgments(entries[0].contributors, current) };
}

/** Recheck the signed source and the author's release, without synthesizing an assignment. */
export async function releasedDraftCheckout(
  runId: string,
  pr: PullRequest,
  baseTip: string,
  options: DirectorOptions,
  source: PrAttributionSource = githubPrAttributionSource(),
  issues?: IssueRef[],
) {
  const { record } = await requireOwnedRun(runId, options);
  const ref = { repo: pr.repository, number: pr.number };
  const entries = Array.isArray(record.prAttributions)
    ? record.prAttributions.filter((a: PrAssessment) => a?.key === issueKey(ref)) as PrAssessment[]
    : [];
  if (entries.length !== 1 || (record.scope.kind !== "prs" && !linkedDraft(record, pr, issues))) {
    return;
  }
  const saved = entries[0];
  const current = await challengePrAttribution(runId, ref, options, source);
  if (
    saved.sessionId !== current.provenance.sessionId || saved.digest !== current.digest ||
    current.facts.baseTip !== baseTip || current.facts.head !== pr.head ||
    current.facts.baseBranch !== pr.baseBranch
  ) throw new DraftHold(JUDGE_AGAIN);
  if (saved.unknownCommits?.length) throw new DraftHold("the author of a commit is unknown");
  // Its latest commit can be a fix, signed in a comment by a different author.
  const latest = verifyJudgments(saved.contributors, current)
    .find(({ commit }) => commit === pr.head);
  const author = current.signed.find((entry) => entry.source === latest?.source);
  if (!author) throw new DraftHold("its latest commit has no signed author");
  if (author.author !== headAuthor(current.facts)) {
    throw new DraftHold(JUDGE_AGAIN);
  }
  return await verifyDraftAuthor(pr, author.author, options);
}

/**
 * Bind the coordinator's contributor judgments to current PR commits and signed sources, and find
 * the changes that still await independent review.
 */
import { join } from "@std/path";
import { AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";
import { parseTranscriptJsonl } from "../../hooks/lib/select_transcript_entry.ts";
import {
  agyLaunchAuthor,
  claudeSessionRecord,
  matchesClaudeModel,
} from "../../scripts/running-model.ts";
import { codexAuthor, findSessionFiles, readAuthorRoster } from "../shared/codex_running_model.ts";
import { claudeCommands } from "./claude_session.ts";
import { completedAgyEvidence } from "./completed_agy.ts";
import { readEnv, signedBy, verifyDraftAuthor } from "./draft_author.ts";
import {
  agyCommands,
  codexCommands,
  codexPending,
  directorPushes,
  DraftHold,
  isGithubRemote,
  mayHaveWritten,
  namesRepair,
  repairPushedBy,
  type SessionCommand,
  stillRepairing,
  type WrittenCommit,
  wroteCommits,
} from "./draft_publication.ts";
import { checkReviewForm } from "../../scripts/gh-write/guard.ts";
import { isoTimestampMs, stripFencedCodeBlocks } from "../fix-pr/review_findings.ts";
import { assessmentProvenance, requireOwnedRun } from "./authority.ts";
import {
  BranchCheckError,
  ChangedEvidenceError,
  compareBaseToTip,
  compareTipToHead,
  evidenceChanged,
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
import { type Assignment, assignmentKey, isActive, type RunRecord } from "./record.ts";
import { pushReceipts } from "./repair_receipt.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import { signedReviewer } from "./review_decision.ts";
import { statedRange } from "./review_range.ts";
import { type DirectorOptions, updateRun } from "./run.ts";
import { listRuns } from "./store.ts";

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
  /** When Git says that the change was first made. A rebase keeps it. */
  date: string;
  /** When Git wrote this commit object, in seconds. */
  written: number;
  /** Without the comment lines in which Git lists the files of a settled conflict. */
  message: string;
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
    "--format=%H%x1f%P%x1f%T%x1f%at%x1f%ct%x1f%B%x1f%an%x1f%ae%x1f%(trailers:key=Co-authored-by,separator=%x1e)",
    `${base}..${tip}`,
  ]);
  const commits = log.stdout.split("\0").filter(Boolean).map((row) => {
    const [sha, parents, tree, date, written, message, ...authors] = row.split("\x1f");
    return {
      sha,
      parents: parents?.split(" "),
      tree,
      date,
      written: Number(written),
      message: (message ?? "").replace(/^#.*$/gm, "").trim(),
      authors: authors.join("\x1f"),
    };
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

/** Replays commits and compares trees without writing to the repository. */
interface Replayer {
  /** The tree that a three-way merge gives, and the files in which Git had to leave a conflict. */
  merge(base: string | undefined, onto: string, commit: string): Promise<
    { tree: string; conflict: boolean; conflicts: string[] }
  >;
  /** Every changed file in full, so each line can be followed from one tree to the other. */
  diff(from: string, to: string): Promise<string>;
}

/** Git writes the replayed trees to a temporary directory and leaves the repository alone. */
async function withReplayer<T>(gitDir: string, use: (replay: Replayer) => Promise<T>): Promise<T> {
  const scratch = await Deno.makeTempDir({ prefix: "review-replay-" });
  const run = (args: string[]) =>
    runGit(["-c", "core.attributesFile=/dev/null", "-c", "merge.conflictStyle=diff3", ...args], {
      cwd: scratch,
      env: {
        GIT_DIR: gitDir,
        GIT_OBJECT_DIRECTORY: scratch,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitDir, "objects"),
      },
    });
  try {
    return await use({
      async merge(base, onto, commit) {
        const { code, stdout } = await run([
          "merge-tree",
          "--write-tree",
          "--no-messages",
          "--name-only",
          ...(base ? [`--merge-base=${base}`] : []),
          onto,
          commit,
        ]);
        const [tree, ...conflicts] = stdout.split("\n").filter(Boolean);
        if (code > 1 || !isCommitSha(tree)) throw new FullReview("missing-git-object");
        return { tree, conflict: code === 1, conflicts };
      },
      async diff(from, to) {
        const { code, stdout } = await run([
          "diff-tree",
          "-r",
          "-p",
          "-U99999999",
          "--no-renames",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          from,
          to,
        ]);
        if (code !== 0) throw new FullReview("missing-git-object");
        return stdout;
      },
    });
  } finally {
    await Deno.remove(scratch, { recursive: true });
  }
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
  await withReplayer(gitDir, async (replay) => {
    for (const step of steps) {
      if (step.old.authors !== step.new.authors) throw new FullReview("replay-author-mismatch");
      const { tree, conflict } = await replay.merge(step.oldParent, step.newParent, step.old.sha);
      if (conflict) throw new FullReview("replay-conflict");
      if (tree !== step.new.tree) throw new FullReview("replay-tree-mismatch");
    }
  });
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

/** One move of a branch, as GitHub recorded it. */
export interface BranchUpdate {
  id: number;
  at: string;
  /** GitHub's own word for the move, such as "push" or "force_push". */
  kind: string;
  before: string;
  after: string;
}

export interface RepairComment {
  id: string;
  body: string;
  createdAt: string;
  edited: boolean;
  /** Whether a member of the repository wrote it. Anyone can comment on a public repository. */
  trusted: boolean;
}

/** What GitHub says about the pull request, its target and its branch, from one consistent read. */
export interface RepairFacts {
  head: string;
  headBranch: string;
  baseBranch: string;
  /** The base that GitHub reports for the pull request. It can be older than the live tip. */
  reportedBase: string;
  /** The live tip of the target branch, which the reported base has to lead to. */
  baseTip: string;
  /** How the head stands to that tip. A branch that is behind can still be verified. */
  branch: "current" | "behind";
  /** GitHub's common ancestor of the live tip and the head. */
  mergeBase: string;
  /** Every recorded move of the source branch, newest first. */
  updates: BranchUpdate[];
  comments: RepairComment[];
}

export interface RepairSource {
  read(pr: PullRequest): Promise<RepairFacts>;
  /** The model label of a signed author. It refuses a name that is not on the roster. */
  label(author: string): Promise<string>;
}

export type RepairCheck =
  | "github"
  | "target-branch"
  | "history"
  | "changes"
  | "comment"
  | "repair-result"
  | "git-record"
  | "session"
  | "local-work";

/** The first thing that could not be verified. Every kind holds the update. */
export interface RepairGap {
  check: RepairCheck;
  /** `missing` evidence was read and is not there. `unreadable` evidence could not be read. */
  kind: "conflict" | "missing" | "unreadable" | "changed";
  reason: string;
  update?: { before: string; after: string };
}

/** One update of the branch with the model that made it and the one that pushed it. */
export interface VerifiedRepair {
  before: string;
  after: string;
  at: string;
  kind: "push" | "rewrite";
  author: string;
  label: string;
  /** Who pushed it. A session can push for its helper, and then both count as contributors. */
  publisher: string;
  comment: string;
  /** A Director assignment, or a session's own guarded push. */
  route: "delegated" | "guarded";
  /** The assignment and handoff, or the session and command, that published it. */
  evidence: string;
  /** Commits that this author added, oldest first. */
  added: string[];
  /** Earlier commits that a rewrite moved. Their changes stay with their own authors. */
  replayed: Array<{ from: string; to: string }>;
  /** Moved commits, by their new IDs, in which this author changed or resolved something. */
  adjusted: string[];
}

export type RepairSequence =
  | {
    verified: true;
    from: string;
    head: string;
    /** Whether the head has every commit of the live target. */
    branch: RepairFacts["branch"];
    repairs: VerifiedRepair[];
    digest: string;
  }
  | { verified: false; from: string; head: string; gap: RepairGap };

/** Test seams for evidence that a fixture cannot hold. */
export interface RepairDependencies {
  runs?: typeof listRuns;
  workerAuthor?: (assignment: Assignment, options: DirectorOptions) => Promise<string>;
}

class Gap extends Error {
  constructor(
    readonly check: RepairCheck,
    readonly kind: RepairGap["kind"],
    reason: string,
  ) {
    super(reason);
  }
}

/** GitHub and this computer's clock can disagree by this much about one push. */
const CLOCK_SECONDS = 60;
const brief = (commit: string) => commit.slice(0, 8);

/** The updates from a saved commit to the live head, oldest first, with none left out. */
function updatesSince(from: string, { head, updates }: RepairFacts): BranchUpdate[] {
  if (from === head && updates[0]?.after !== head) {
    throw new Gap("history", "conflict", "GitHub's branch history does not end at the live head");
  }
  // The oldest arrival at the saved commit, so nothing that happened after it is passed over.
  const start = updates.findLastIndex(({ after }) => after === from);
  if (start < 0) {
    throw new Gap("history", "missing", `GitHub's branch history does not hold ${brief(from)}`);
  }
  const since = updates.slice(0, start).reverse();
  let at = from;
  for (const { kind, before, after } of since) {
    if (before !== at) {
      throw new Gap(
        "history",
        "missing",
        `GitHub's branch history has no update from ${brief(at)} to ${brief(before)}`,
      );
    }
    if (kind !== "push" && kind !== "force_push") {
      throw new Gap("history", "conflict", `the branch was not only pushed to after ${brief(at)}`);
    }
    at = after;
  }
  if (at !== head) {
    throw new Gap("history", "missing", `GitHub's branch history ends at ${brief(at)}`);
  }
  return since;
}

interface FileChange {
  mode?: string;
  /** The whole file, line by line. Nothing when Git compares it as one piece. */
  lines: Array<{ mark: string; text: string }>;
}

/** Read a diff with full context. A line of a file's own text always has a mark before it. */
function fileChanges(diff: string): Map<string, FileChange> {
  const files = new Map<string, FileChange>();
  let file: FileChange = { lines: [] }, inText = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      files.set(line.slice("diff --git ".length), file = { lines: [] });
      inText = false;
    } else if (line.startsWith("@@ ")) inText = true;
    else if (!inText && /^(?:new|deleted)(?: file)? mode /.test(line)) file.mode = line;
    else if (inText && /^[-+ ]/.test(line)) {
      file.lines.push({ mark: line[0], text: line.slice(1) });
    } else if (inText && line.startsWith("\\ ")) {
      // The last line has no line ending, which is a difference of its own.
      file.lines.at(-1)!.text += "\0";
    }
  }
  return files;
}

/** One place that a diff changed. `start` and `end` count lines of the file chosen by `side`. */
interface Edit {
  start: number;
  end: number;
  removed: string[];
  added: string[];
}

function editsOf({ lines }: FileChange, side: "old" | "new"): Edit[] {
  const edits: Edit[] = [];
  let at = 0, edit: Edit | undefined;
  for (const { mark, text } of lines) {
    if (mark === " ") edit = undefined;
    else {
      if (!edit) edits.push(edit = { start: at, end: at, removed: [], added: [] });
      (mark === "-" ? edit.removed : edit.added).push(text);
    }
    if (mark === " " || mark === (side === "old" ? "-" : "+")) at++;
    if (edit) edit.end = at;
  }
  return edits;
}

/** The lines left after each of `others` takes away one line with the same text. */
function without(lines: readonly string[], ...others: Array<readonly string[]>): string[] {
  const left = [...lines];
  for (const text of others.flat()) {
    const at = left.indexOf(text);
    if (at >= 0) left.splice(at, 1);
  }
  return left;
}

/** One conflict that Git left in a file: the target's lines, the common ones and the commit's. */
interface Conflict {
  start: number;
  end: number;
  target: string[];
  common: string[];
  commit: string[];
}

function conflictsIn(lines: readonly string[]): Conflict[] {
  const found: Conflict[] = [];
  let open: Conflict | undefined, part: "target" | "common" | "commit" = "target";
  for (const [index, text] of lines.entries()) {
    if (!open) {
      if (!text.startsWith("<<<<<<< ")) continue;
      open = { start: index, end: index, target: [], common: [], commit: [] };
      part = "target";
    } else if (part === "target" && text.startsWith("||||||| ")) part = "common";
    else if (part === "common" && text === "=======") part = "commit";
    else if (part === "commit" && text.startsWith(">>>>>>> ")) {
      found.push({ ...open, end: index + 1 });
      open = undefined;
    } else open[part].push(text);
  }
  return found;
}

/** Whether a changed line of the commit is gone with nothing new in its place, or taken back. */
function losesInFile(
  replayed: FileChange,
  rewritten: FileChange,
  conflicted: boolean,
): boolean {
  // The replayed file, with a note of each line that the commit itself added.
  const expected = rewritten.lines.filter(({ mark }) => mark !== "+").map(({ text }) => text);
  const own = replayed.lines.filter(({ mark }) => mark !== "-").map(({ mark }) => mark === "+");
  const changes = editsOf(replayed, "new"), edits = editsOf(rewritten, "old");
  const conflicts = conflicted ? conflictsIn(expected) : [];
  const touches = (one: { start: number; end: number }, other: { start: number; end: number }) =>
    one.start <= other.end && one.end >= other.start;
  for (const conflict of conflicts) {
    const around = edits.filter((edit) => touches(edit, conflict));
    const inside = (index: number) => index >= conflict.start && index < conflict.end;
    const edited = (index: number) =>
      around.some(({ start, end }) => index >= start && index < end);
    const beside = expected.filter((_, index) => edited(index) && !inside(index));
    const result = [
      ...expected.filter((_, index) => inside(index) && !edited(index)),
      ...around.flatMap(({ added }) => added),
    ];
    const { target, common, commit } = conflict;
    const missing = without([...commit, ...beside], common, target, result);
    const fresh = without(result, target, common, commit, beside);
    // A line that the commit deleted, and that only the target's side still has.
    const restored = without(common, commit).some((text) =>
      target.includes(text) && result.includes(text)
    );
    const tookTarget = result.join("\n") === [...target, ...beside].join("\n");
    if (missing.length > fresh.length || restored || tookTarget) return true;
  }
  return edits.some((edit) => {
    if (conflicts.some((conflict) => touches(edit, conflict))) return false;
    const removed = without(edit.removed, edit.added), added = without(edit.added, edit.removed);
    const takesOwn = Array.from(
      { length: edit.end - edit.start },
      (_, index) => own[edit.start + index] && removed.includes(expected[edit.start + index]),
    ).some(Boolean);
    if (takesOwn && removed.length > added.length) return true;
    const gone = changes.filter((change) => touches(change, edit))
      .flatMap((change) => without(change.removed, change.added));
    return added.some((text) => gone.includes(text));
  });
}

/** The name that a diff gives a file which Git lists by its path alone. */
const diffName = (path: string) =>
  path.startsWith('"') ? `"a/${path.slice(1)} "b/${path.slice(1)}` : `a/${path} b/${path}`;

/**
 * Whether the rewrite lost something that this commit changed. `onto` is the tree before the
 * commit, `expected` is what replaying it gives and `actual` is what the rewrite holds. A line that
 * was written differently is a change by the repairer. One that is gone, or is back as it was, is
 * a loss.
 */
async function losesChange(
  replay: Replayer,
  onto: string,
  { tree: expected, conflicts }: { tree: string; conflicts: string[] },
  actual: string,
): Promise<boolean> {
  const [replayed, kept, rewritten] = (await Promise.all([
    replay.diff(onto, expected),
    replay.diff(onto, actual),
    replay.diff(expected, actual),
  ])).map(fileChanges);
  const conflicted = new Set(conflicts.map(diffName));
  // A conflict that left the file as the target has it took nothing from the commit.
  if ([...conflicted].some((name) => !kept.has(name))) return true;
  return [...replayed].some(([name, change]) => {
    const other = kept.get(name), edit = rewritten.get(name);
    if (!other || (change.mode && change.mode !== other.mode)) return true;
    return edit !== undefined && losesInFile(change, edit, conflicted.has(name));
  });
}

interface UpdateChanges extends Pick<VerifiedRepair, "kind" | "added" | "replayed" | "adjusted"> {
  /**
   * The commits that hold this repair's own work. An update that only moved earlier commits has
   * none of its own, so these are the moved ones.
   */
  written: WrittenCommit[];
}

/** Find a commit again after a rewrite. */
function movedCommit(
  commit: SeriesCommit,
  rest: readonly SeriesCommit[],
  candidates: readonly SeriesCommit[],
): number {
  const alike = (one: SeriesCommit, other: SeriesCommit) =>
    one.authors === other.authors && one.message === other.message && one.date === other.date;
  const exact = candidates.findIndex((item) => alike(commit, item));
  if (exact >= 0) return exact;
  // Git gives a new date to a conflict that is settled with a plain commit, and an amended commit
  // can have a new message. Either one alone finds the commit, unless it is plainly another one.
  const free = (item: SeriesCommit) =>
    item.parents.length === 1 && item.authors === commit.authors &&
    !rest.some((other) => alike(other, item));
  const named = candidates.findIndex((item) => free(item) && item.message === commit.message);
  return named >= 0
    ? named
    : candidates.findIndex((item) => free(item) && item.date === commit.date);
}

/**
 * What one update did to the pull request. An ordinary push only adds commits. A rewrite has to
 * hold every earlier commit again, and each is replayed to see what the rewrite made of it. A
 * change that is gone without a commit that removes it is a loss, and nobody can say who meant it.
 */
async function updateChanges(
  gitDir: string,
  baseTip: string,
  { before, after }: BranchUpdate,
): Promise<UpdateChanges> {
  const old = await readSeries(gitDir, baseTip, before);
  const now = await readSeries(gitDir, baseTip, after);
  const ancestry = await runGit([
    "--git-dir",
    gitDir,
    "merge-base",
    "--is-ancestor",
    before,
    after,
  ]);
  if (ancestry.code > 1) throw new FullReview("missing-git-object");
  const writtenAt = (ids: readonly string[]) =>
    now.commits.filter(({ sha }) => ids.includes(sha))
      .map(({ sha, written }) => ({ sha, at: written }));
  if (ancestry.code === 0) {
    const known = new Set(old.commits.map(({ sha }) => sha));
    const added = now.commits.map(({ sha }) => sha).filter((sha) => !known.has(sha));
    return { kind: "push", added, replayed: [], adjusted: [], written: writtenAt(added) };
  }
  // The target's own commit in each merge that brought the target into the branch.
  const merged = new Map<string, string>();
  for (const { sha, parents } of [...old.commits, ...now.commits]) {
    if (parents.length !== 2) continue;
    for (const parent of parents) {
      const { code } = await runGit(
        ["--git-dir", gitDir, "merge-base", "--is-ancestor", parent, baseTip],
      );
      if (code > 1) throw new FullReview("missing-git-object");
      if (code === 0) merged.set(sha, parent);
    }
  }
  return await withReplayer(gitDir, async (replay) => {
    const replayed: VerifiedRepair["replayed"] = [], adjusted: string[] = [];
    const remaining = [...now.commits], kept = new Set<string>();
    let tip = now.base;
    for (const [index, commit] of old.commits.entries()) {
      const same = remaining.findIndex(({ sha }) => sha === commit.sha);
      if (same >= 0) {
        // A rewrite can begin after this commit and leave it as it was.
        remaining.splice(0, same + 1);
        tip = commit.sha;
        kept.add(tip);
        continue;
      }
      const lost = () =>
        new Gap(
          "changes",
          "conflict",
          `the rewrite lost a change from commit ${brief(commit.sha)}`,
        );
      // A merge is compared with the target that it merged, which covers its own resolutions.
      const parent = commit.parents.length > 1 ? merged.get(commit.sha) : commit.parents[0];
      const at = commit.parents.length > 1
        ? remaining.findIndex((item) => parent !== undefined && merged.has(item.sha))
        : movedCommit(commit, old.commits.slice(index + 1), remaining);
      if (at < 0) {
        const [first, second, ...others] = commit.parents;
        if (others.length) throw lost();
        // A rebase leaves out a merge, or a commit that the target already holds. Neither is a
        // loss when Git made the whole merge itself, or when the commit would change nothing.
        const result = second
          ? await replay.merge(undefined, first, second)
          : await replay.merge(first, tip, commit.sha);
        const unchanged = second
          ? result.tree === commit.tree
          : await replay.diff(tip, result.tree) === "";
        if (result.conflict || !unchanged) throw lost();
        continue;
      }
      const moved = remaining[at];
      const onto = merged.get(moved.sha) ?? moved.parents[0];
      remaining.splice(0, at + 1);
      const result = await replay.merge(parent, onto, commit.sha);
      if (result.conflict || result.tree !== moved.tree) {
        if (await losesChange(replay, onto, result, moved.tree)) throw lost();
        adjusted.push(moved.sha);
      }
      replayed.push({ from: commit.sha, to: moved.sha });
      kept.add(moved.sha);
      tip = moved.sha;
    }
    const added = now.commits.map(({ sha }) => sha).filter((sha) => !kept.has(sha));
    const own = [...added, ...adjusted];
    const written = writtenAt(own.length ? own : replayed.map(({ to }) => to));
    return { kind: "rewrite", added, replayed, adjusted, written };
  });
}

/** The one signed comment for each update, found by the full commit IDs that it names. */
function signedComments(
  updates: readonly BranchUpdate[],
  history: ReadonlySet<string>,
  comments: readonly RepairComment[],
) {
  const signed = comments.flatMap((comment) => {
    const author = comment.trusted ? signature(comment.body, "Fixed") : undefined;
    if (!author) return [];
    const named = [...comment.body.matchAll(/(?<![\w-])[0-9a-f]{7,40}(?![\w-])/gi)].map(([id]) => ({
      id,
      commits: [...history].filter((commit) => commit.startsWith(id.toLowerCase())),
    }));
    // A comment can also name the commit that it started from, so its latest update is its own.
    const own = updates.findLastIndex(({ after }) =>
      named.some(({ commits }) => commits.length === 1 && commits[0] === after)
    );
    return [{ comment, author, named, own }];
  });
  return (index: number) => {
    const { after, at } = updates[index];
    const found = signed.filter(({ own }) => own === index);
    if (!found.length) {
      const unclear = signed.flatMap(({ named }) => named)
        .find(({ commits }) => commits.length > 1 && commits.includes(after));
      if (unclear) {
        throw new Gap(
          "comment",
          "conflict",
          `the short ID ${unclear.id} names more than one commit`,
        );
      }
      throw new Gap("comment", "missing", `no signed fix comment names ${brief(after)}`);
    }
    if (found.length > 1) {
      throw new Gap("comment", "conflict", `two signed fix comments name ${brief(after)}`);
    }
    const [{ comment, author }] = found;
    if (comment.edited) throw new Gap("comment", "conflict", "the signed fix comment was edited");
    if (Date.parse(comment.createdAt) < Date.parse(at) - CLOCK_SECONDS * 1000) {
      throw new Gap("comment", "conflict", "the signed fix comment is older than the push");
    }
    return { comment, author };
  };
}

/** When this computer's Git says that it pushed a commit to the branch, in whole seconds. */
async function recordedPush(gitDir: string, branch: string, update: BranchUpdate): Promise<number> {
  const { code, stdout } = await runGit([
    "--git-dir",
    gitDir,
    "log",
    "--walk-reflogs",
    "--no-show-signature",
    "--date=unix",
    "--format=%H%x00%gd%x00%gs",
    `refs/remotes/origin/${branch}`,
    "--",
  ]);
  const entries = (code === 0 ? stdout : "").split("\n").map((line) => line.split("\0"))
    .filter(([commit]) => commit === update.after);
  const pushes = entries.filter(([, , action]) => action === "update by push")
    .map(([, name]) => Number(/@\{(\d+)\}$/.exec(name)?.[1] ?? NaN));
  if (!pushes.length) {
    throw new Gap(
      "git-record",
      "missing",
      entries.length
        ? `Git on this computer fetched ${brief(update.after)} and has no record of pushing it`
        : `Git on this computer has no record of ${brief(update.after)} on this branch`,
    );
  }
  const near = pushes.filter((time) =>
    Math.abs(time - Date.parse(update.at) / 1000) <= CLOCK_SECONDS
  );
  if (near.length !== 1) {
    throw new Gap("git-record", "conflict", "Git's time for this push does not match GitHub's");
  }
  return near[0];
}

const SURFACES = ["Codex", "Claude Code", "agy"] as const;
type Surface = typeof SURFACES[number];

interface RepairSession {
  id: string;
  path: string;
  /** Missing when the record names this repair and cannot be read. */
  commands?: SessionCommand[];
  /** Calls that have no result yet, for a tool that lists only finished commands. */
  pending: string[];
}

const codexHome = (options: DirectorOptions) => {
  const env = readEnv(options);
  return join(env("CODEX_HOME") ?? join(env("HOME") ?? "", ".codex"), "sessions");
};

/** Codex names each record for the local day on which it began. A day is allowed for the zone. */
const codexRecords = async (options: DirectorOptions, startedBy: number): Promise<string[]> =>
  (await findSessionFiles(codexHome(options), ".jsonl")).filter((path) => {
    const [, day] = /rollout-(\d{4}-\d\d-\d\d)T[^/]*$/.exec(path) ?? [];
    return !day || Date.parse(day) <= (startedBy + 86_400) * 1000;
  });

const recordId = (path: string) =>
  /([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl$/.exec(path)?.[1] ??
    path.split("/").at(-1)!.slice(0, -".jsonl".length);

/** The complete lines of a record. One that is still being written can end in part of a line. */
async function recordText(path: string): Promise<string> {
  const text = await Deno.readTextFile(path);
  return text.slice(0, text.lastIndexOf("\n") + 1);
}

/** Every main session record that this tool keeps on this computer. */
async function sessionRecords(
  surface: Surface,
  until: number,
  options: DirectorOptions,
): Promise<string[]> {
  if (surface === "Codex") return await codexRecords(options, until);
  const home = readEnv(options)("HOME") ?? "";
  const root = join(home, surface === "agy" ? ".gemini/antigravity-cli/brain" : ".claude/projects");
  const paths: string[] = [];
  for await (const { name, isDirectory } of Deno.readDir(root)) {
    if (!isDirectory) continue;
    if (surface === "Claude Code") {
      for await (const file of Deno.readDir(join(root, name))) {
        if (file.isFile && file.name.endsWith(".jsonl")) paths.push(join(root, name, file.name));
      }
      continue;
    }
    // The full transcript keeps text that the ordinary one shortens.
    for (const file of ["transcript_full.jsonl", "transcript.jsonl"]) {
      const path = join(root, name, ".system_generated/logs", file);
      if (!await Deno.stat(path).catch(() => undefined)) continue;
      paths.push(path);
      break;
    }
  }
  return paths;
}

/** This tool's sessions that name the repair and were written to between two times. */
async function repairSessions(
  surface: Surface,
  [since, until]: readonly [number, number],
  pr: PullRequest,
  options: DirectorOptions,
  known: Map<string, { stamp: string; session?: RepairSession }>,
): Promise<RepairSession[]> {
  const target = { repository: pr.repository, branch: pr.headBranch!, number: pr.number };
  const sessions: RepairSession[] = [];
  for (const path of await sessionRecords(surface, until, options)) {
    const { mtime, size } = await Deno.stat(path);
    if (mtime && mtime.getTime() < since * 1000) continue;
    // A record that has not grown since the first read says the same thing on the second one.
    const stamp = `${mtime?.getTime()} ${size}`, earlier = known.get(path);
    if (earlier?.stamp === stamp) {
      if (earlier.session) sessions.push(earlier.session);
      continue;
    }
    const text = await recordText(path);
    const entry: { stamp: string; session?: RepairSession } = { stamp };
    known.set(path, entry);
    if (!namesRepair(text, target)) continue;
    const id = surface === "agy"
      ? path.slice(0, path.indexOf("/.system_generated/")).split("/").at(-1)!
      : recordId(path);
    try {
      // The Codex reader passes over rows of other kinds, so a damaged row is looked for here.
      if (/^(?!\{.*\}$)./m.test(text)) throw new Error("The session record is damaged");
      const commands = surface === "Codex"
        ? codexCommands(text, id)
        : surface === "agy"
        ? agyCommands(text, id)
        : claudeCommands({
          sessionId: id,
          path: await claudeSessionRecord(id, readEnv(options)("HOME")),
          // A computer that stops leaves an unfinished last line, which holds no result.
          rows: parseTranscriptJsonl(text, true),
        });
      const pending = surface === "Codex" ? codexPending(text) : [];
      entry.session = { id, path, commands, pending };
    } catch {
      entry.session = { id, path, pending: [] };
    }
    sessions.push(entry.session);
  }
  return sessions;
}

/** The first line of a record, which can be long, without the rest of a large file. */
async function firstLine(path: string): Promise<string> {
  const file = await Deno.open(path);
  let text = "";
  for await (const part of file.readable.pipeThrough(new TextDecoderStream())) {
    const end = part.indexOf("\n");
    if (end >= 0) return text + part.slice(0, end);
    text += part;
  }
  return text;
}

/** The helpers that a session started before a time, each with its own commands and models. */
async function sessionHelpers(
  surface: Surface,
  { id, path }: RepairSession,
  pushedAt: number,
  options: DirectorOptions,
): Promise<Array<RepairSession & { models: string[] }>> {
  // Antigravity signs only for the conversation itself.
  if (surface === "agy") return [];
  const helpers = [];
  if (surface === "Codex") {
    for (const file of await codexRecords(options, pushedAt)) {
      const head = await firstLine(file).then(JSON.parse).catch(() => undefined);
      const meta = head?.type === "session_meta" ? head.payload : undefined;
      const parent = meta?.source?.subagent?.thread_spawn?.parent_thread_id;
      if (parent !== id || (meta.parent_thread_id ?? parent) !== id) continue;
      const text = await recordText(file);
      helpers.push({
        id: String(meta.id),
        path: file,
        commands: codexCommands(text, String(meta.id)),
        pending: codexPending(text),
      });
    }
  } else {
    const folder = join(path.slice(0, -".jsonl".length), "subagents");
    const files = await findSessionFiles(folder, ".jsonl").catch((error) => {
      if (error instanceof Deno.errors.NotFound) return [];
      throw error;
    });
    for (const file of files) {
      const rows = parseTranscriptJsonl(await recordText(file), true)
        .filter((row) => row.sessionId === id).map((row) => ({ ...row, isSidechain: false }));
      const commands = claudeCommands({ sessionId: id, path: file, rows });
      helpers.push({ id: recordId(file), path: file, commands, pending: [] });
    }
  }
  return helpers.map((helper) => ({
    ...helper,
    models: [...new Set(helper.commands.map(({ model }) => model ?? ""))],
  }));
}

/** Whether this model is the one that a signature names, on the tool that it names. */
async function ranAs(
  surface: Surface,
  author: string,
  model: string,
  options: DirectorOptions,
): Promise<boolean> {
  if (surface !== "agy") return await signedBy(author, model, options);
  const roster = await (options.readRoster ?? readAuthorRoster)();
  try {
    return agyLaunchAuthor(model, roster) === author;
  } catch {
    return false;
  }
}

/** The signature of the model that a command ran on, in the roster's spelling. */
async function commandAuthor(
  surface: Surface,
  model: string,
  options: DirectorOptions,
): Promise<string | undefined> {
  if (surface === "Codex") return await codexAuthor(model, options).catch(() => undefined);
  const roster = await (options.readRoster ?? readAuthorRoster)();
  const [name, ...others] = roster.filter((entry) => matchesClaudeModel(model, entry));
  return name && !others.length ? `${surface} — ${name}` : undefined;
}

/** The separate line that names who pushed a helper's repair. */
function statedPublisher(body: string): string | undefined {
  const [stated, ...others] = [
    ...stripFencedCodeBlocks(body).matchAll(/^Published by: (.+?)[ \t]*$/gm),
  ].map(([, name]) => name);
  if (others.length) throw new Gap("comment", "conflict", "the fix comment names two publishers");
  return stated;
}

interface GuardedEvidence {
  gitDir: string;
  /** Sessions that Director gave a repair of this pull request. */
  assigned: ReadonlySet<string>;
  /** Each tool's sessions that name the repair. They are read once for the whole sequence. */
  sessions(surface: Surface): Promise<RepairSession[]>;
}

/**
 * Verify that one session's own guarded push published this update and its comment. A session can
 * sign for a helper that made the fix. Then exactly one helper that it started has to show, in its
 * own record, the commands that wrote this update's commits, and it ran on the signed model alone.
 */
async function guardedRepair(
  pr: PullRequest,
  update: BranchUpdate,
  { comment, author }: { comment: RepairComment; author: string },
  written: readonly WrittenCommit[],
  { gitDir, assigned, sessions: read }: GuardedEvidence,
  options: DirectorOptions,
): Promise<{ evidence: string; publisher: string }> {
  const pushedAt = await recordedPush(gitDir, pr.headBranch!, update);
  const surface = SURFACES.find((name) => author.startsWith(`${name} — `));
  if (!surface) throw new Gap("comment", "conflict", "the signature names no known tool");
  const repair = {
    repository: pr.repository,
    branch: pr.headBranch!,
    number: pr.number,
    before: update.before,
    head: update.after,
  };
  const unreadable = () =>
    new Gap("session", "unreadable", `a ${surface} session for this repair cannot be read`);
  const sessions = await read(surface).catch(() => {
    throw unreadable();
  });
  const found = [];
  let hold: DraftHold | undefined;
  for (const session of sessions) {
    if (!session.commands) continue;
    try {
      const home = readEnv(options)("HOME") ?? "";
      const pushed = repairPushedBy(session.commands, pushedAt, home, repair);
      if (pushed) found.push({ session, commands: session.commands, ...pushed });
    } catch (error) {
      if (!(error instanceof DraftHold)) throw error;
      hold ??= error;
    }
  }
  if (hold) throw new Gap("session", "conflict", hold.message);
  if (sessions.some(({ commands }) => !commands)) throw unreadable();
  if (!found.length) {
    throw new Gap(
      "session",
      "missing",
      `no ${surface} session shows the command that pushed ${brief(update.after)}`,
    );
  }
  if (found.length > 1) {
    throw new Gap("session", "conflict", "two sessions could both have pushed this commit");
  }
  const [{ session, commands, command, posts }] = found;
  if (assigned.has(session.id)) {
    throw new Gap(
      "repair-result",
      "missing",
      "Director's own worker pushed without a saved result",
    );
  }
  if (!command.model) {
    throw new Gap("session", "missing", "the session does not show which model pushed this commit");
  }
  const stated = statedPublisher(comment.body);
  if (stated && !await ranAs(surface, stated, command.model, options)) {
    throw new Gap("comment", "conflict", "the fix comment names another publisher");
  }
  let helper: RepairSession | undefined, publisher: string | undefined = author;
  if (!await ranAs(surface, author, command.model, options)) {
    const helpers = await sessionHelpers(surface, session, pushedAt, options).catch(() => {
      throw unreadable();
    });
    const home = readEnv(options)("HOME") ?? "";
    const wrote = helpers.filter((item) => wroteCommits(item.commands!, written, home, repair));
    // Another session that could have written one of them leaves the author open.
    const others = [session, ...helpers].filter((item) => item !== wrote[0]);
    if (
      wrote.length && others.some((item) => mayHaveWritten(item.commands!, written, home, repair))
    ) {
      throw new Gap("session", "conflict", "more than one session could have made this repair");
    }
    const signed = await Promise.all(
      wrote.flatMap(({ models }) => models).map((model) => ranAs(surface, author, model, options)),
    );
    if (signed.every(Boolean)) helper = wrote[0];
    if (!helper) {
      throw new Gap(
        "session",
        "conflict",
        `neither the session that pushed nor its helper for this repair ran as ${author}`,
      );
    }
    publisher = stated ?? await commandAuthor(surface, command.model, options);
    if (!publisher) {
      throw new Gap("session", "conflict", "the model that pushed is not on the author roster");
    }
  }
  const created = Math.floor(Date.parse(comment.createdAt) / 1000);
  const posted = posts.filter(({ start, end }) =>
    Math.floor(start / 1000) <= created && created <= Math.floor(end! / 1000)
  );
  if (posted.length !== 1) {
    throw new Gap(
      "session",
      "conflict",
      "the session did not post the signed comment that GitHub has",
    );
  }
  if (
    stillRepairing(commands, session.pending, repair) ||
    (helper && stillRepairing(helper.commands!, helper.pending, repair))
  ) {
    throw new Gap("session", "conflict", "the session that pushed is still working on this repair");
  }
  const by = helper ? ` for helper ${helper.id}` : "";
  return { evidence: `${surface} ${session.id} ${command.id} ${posted[0].id}${by}`, publisher };
}

interface DelegatedRepair {
  run: RunRecord;
  assignment: Assignment;
}

const TOOL_SURFACE = { "codex": "Codex", "claude-code": "Claude Code", "agy": "agy" } as const;

/**
 * Who pushed a repair that Director gave to a worker. The coordinator pushes it and saves a receipt,
 * and its own session shows the model that it ran on. Without a receipt, the worker's session has to
 * show its own guarded push. The comment can repeat the name, and it never proves one.
 */
async function delegatedPublisher(
  pr: PullRequest,
  update: BranchUpdate,
  signed: { comment: RepairComment; author: string },
  written: readonly WrittenCommit[],
  { run, assignment }: DelegatedRepair,
  guarded: GuardedEvidence,
  options: DirectorOptions,
): Promise<string> {
  const { worker } = assignment;
  const saved = await pushReceipts(run.runId, options).catch(() => {
    throw new Gap("repair-result", "unreadable", "Director's record of a push cannot be read");
  });
  const [receipt, ...others] = saved.filter(({ snapshot }) =>
    snapshot.localCommit === update.after
  );
  if (!receipt) {
    const own = {
      ...guarded,
      assigned: new Set<string>(),
      sessions: async (surface: Surface) =>
        (await guarded.sessions(surface)).filter(({ id }) => id === worker.sessionRef),
    };
    return (await guardedRepair(pr, update, signed, written, own, options)).publisher;
  }
  const { snapshot, status, commentDigest } = receipt;
  const coordinator = [run.coordinator, ...run.previousCoordinators].find((item) =>
    item.sessionId === snapshot.coordinatorSession &&
    item.generation === snapshot.coordinatorGeneration
  );
  if (
    others.length || !coordinator || !assignment.worktree || snapshot.runId !== run.runId ||
    snapshot.assignmentKey !== assignment.key ||
    snapshot.handoffId !== assignment.handoffs.at(-1)?.id ||
    snapshot.workerSession !== worker.sessionRef || snapshot.workerAuthor !== signed.author ||
    snapshot.repository.toLowerCase() !== pr.repository.toLowerCase() ||
    snapshot.pullRequest !== pr.number || snapshot.targetBranch !== pr.headBranch ||
    snapshot.remoteCommit !== update.before
  ) {
    throw new Gap(
      "repair-result",
      "conflict",
      "Director's record of its push does not match this update",
    );
  }
  if (status === "pending") {
    throw new Gap("repair-result", "conflict", "Director's push of this update is not settled");
  }
  if (commentDigest !== await invocationDigest(signed.comment.body)) {
    throw new Gap(
      "repair-result",
      "conflict",
      "Director's record of its push is for another fix comment",
    );
  }
  const pushedAt = await recordedPush(guarded.gitDir, pr.headBranch!, update);
  const surface = TOOL_SURFACE[coordinator.tool ?? "codex"];
  const session = (await guarded.sessions(surface).catch(() => []))
    .find(({ id }) => id === coordinator.sessionId);
  if (!session?.commands) {
    throw new Gap(
      "session",
      session ? "unreadable" : "missing",
      "the record of the coordinator that pushed cannot be found or read",
    );
  }
  if (
    stillRepairing(session.commands, session.pending, {
      repository: pr.repository,
      number: pr.number,
      branch: pr.headBranch!,
    })
  ) {
    throw new Gap("session", "conflict", "the session that pushed is still working on this repair");
  }
  // A session can change its model, so only the command that pushed says which one it was.
  const pushes = directorPushes(session.commands, pushedAt, readEnv(options)("HOME") ?? "", {
    runId: run.runId,
    handoffId: snapshot.handoffId,
    assignment: snapshot.assignmentKey,
    base: snapshot.baseCommit,
    worktree: assignment.worktree,
    repository: pr.repository,
    branch: pr.headBranch!,
    number: pr.number,
    before: update.before,
    head: update.after,
  });
  if (new Set(pushes.map(({ command }) => command.model)).size > 1) {
    throw new Gap("session", "conflict", "two models could both have pushed this commit");
  }
  const model = pushes.find(({ shown }) => shown)?.command.model;
  const publisher = model && await commandAuthor(surface, model, options);
  if (!publisher) {
    throw new Gap(
      "session",
      "missing",
      "the coordinator's session does not show which model pushed this commit",
    );
  }
  const stated = statedPublisher(signed.comment.body);
  if (stated && !await ranAs(surface, stated, model, options)) {
    throw new Gap("comment", "conflict", "the fix comment names another publisher");
  }
  return publisher;
}

/** Match one saved Director result to an update, or nothing when no assignment published it. */
async function delegatedRepair(
  pr: PullRequest,
  update: BranchUpdate,
  signed: { comment: RepairComment; author: string },
  written: readonly WrittenCommit[],
  repairs: readonly DelegatedRepair[],
  guarded: GuardedEvidence,
  options: DirectorOptions,
  { workerAuthor }: RepairDependencies,
): Promise<{ evidence: string; publisher: string } | undefined> {
  const { author } = signed;
  const found = repairs.filter(({ assignment }) =>
    assignment.pullRequest?.verifiedHead === update.after
  );
  if (!found.length) return undefined;
  if (found.length > 1) {
    throw new Gap("repair-result", "conflict", "two saved repairs claim the same commit");
  }
  const [{ run, assignment }] = found;
  const handoff = assignment.handoffs.at(-1), target = handoff?.verifiedTarget;
  const { prAction: action, worker } = assignment;
  if (
    !["Verified PR action result", "Verified repair checks failed"]
      .includes(assignment.endedReason ?? "") ||
    action?.head !== update.before || action.headBranch !== pr.headBranch ||
    action.baseBranch !== pr.baseBranch || handoff?.outcome?.status !== "dispatched" ||
    handoff.outcome.sessionRef !== worker.sessionRef ||
    (target &&
      (target.head !== update.before || target.branch !== pr.headBranch ||
        target.workerSession !== worker.sessionRef))
  ) {
    throw new Gap("repair-result", "conflict", "the saved repair does not match this update");
  }
  const read = workerAuthor ??
    (async () =>
      worker.tool === "agy"
        ? (await completedAgyEvidence(assignment, options)).author
        : await verifiedWorkerAuthor(worker, options));
  const verified = await read(assignment, options).catch(() => {
    throw new Gap(
      "repair-result",
      "unreadable",
      "the repair worker's own record cannot be verified",
    );
  });
  if (verified !== author || (target && target.workerAuthor !== author)) {
    throw new Gap("repair-result", "conflict", "the signed comment names another model's repair");
  }
  return {
    evidence: `${run.runId} ${assignment.key} ${handoff.id}`,
    publisher: await delegatedPublisher(pr, update, signed, written, found[0], guarded, options),
  };
}

/** Refuse work on this computer that belongs to the branch and that no update published. */
async function settledLocally(
  gitDir: string,
  { headBranch, number }: PullRequest,
  published: readonly string[],
): Promise<string> {
  const unreadable = () =>
    new Gap("local-work", "unreadable", "Git cannot read the local work for this branch");
  const branches = [`refs/heads/fix-pr/${number}`, `refs/heads/${headBranch}`];
  const refs = await runGit([
    "--git-dir",
    gitDir,
    "for-each-ref",
    "--format=%(refname)%00%(objectname)",
    ...branches,
  ]);
  const listing = await runGit(["--git-dir", gitDir, "worktree", "list", "--porcelain", "-z"]);
  if (refs.code !== 0 || listing.code !== 0) throw unreadable();
  for (const line of refs.stdout.split("\n").filter(Boolean)) {
    const [ref, tip] = line.split("\0");
    if (!branches.includes(ref)) continue;
    const inside = await Promise.all(
      published.map(async (commit) =>
        (await runGit(["--git-dir", gitDir, "merge-base", "--is-ancestor", tip, commit])).code === 0
      ),
    );
    if (!inside.includes(true)) {
      throw new Gap(
        "local-work",
        "conflict",
        `the local branch ${ref.slice("refs/heads/".length)} holds commits that were not published`,
      );
    }
  }
  const checkouts = listing.stdout.split("\0\0").filter(Boolean).map((row) => row.split("\0"))
    .filter((row) =>
      row[0] === `worktree /tmp/fix-pr-${number}` ||
      branches.some((ref) => row.includes(`branch ${ref}`))
    ).filter((row) => !row.some((field) => field.startsWith("prunable")));
  for (const row of checkouts) {
    const path = row[0].slice("worktree ".length);
    const status = await runGit(
      ["-C", path, "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { env: { GIT_OPTIONAL_LOCKS: "0" } },
    );
    if (status.code !== 0) throw unreadable();
    if (status.stdout || !published.some((commit) => row.includes(`HEAD ${commit}`))) {
      throw new Gap("local-work", "conflict", `the checkout ${path} holds unpublished work`);
    }
  }
  return JSON.stringify([refs.stdout, checkouts]);
}

/** Read GitHub, and say which check failed when it does not answer or the answer conflicts. */
async function readRepairs(pr: PullRequest, source: RepairSource): Promise<RepairFacts> {
  try {
    return await source.read(pr);
  } catch (error) {
    if (evidenceChanged(error)) {
      throw new Gap("github", "changed", "the pull request changed while it was being read");
    }
    const code = error instanceof BranchCheckError ? error.code : undefined;
    const target = code !== undefined && /^(?:base|tip)/.test(code);
    throw new Gap(
      target ? "target-branch" : "github",
      code !== undefined && /^(?:baseUnrelatedHistory|(?:base|tip)CompareInconsistent)$/.test(code)
        ? "conflict"
        : "unreadable",
      target
        ? `the target branch cannot be compared: ${(error as Error).message}`
        : "GitHub's evidence for this pull request cannot be read",
    );
  }
}

/**
 * Say who published each update of a pull request after a saved commit ("A finished draft with
 * later repairs" in `skills/director/design.md`). The answer is the complete sequence, or the first
 * check that failed. It reads GitHub, Git, Director's runs and the sessions on this computer, and
 * it changes none of them.
 *
 * A verified sequence says who published what. It is not an approval, and the caller still checks
 * the saved commit's own author.
 */
export async function verifyRepairs(
  pr: PullRequest,
  from: string,
  source: RepairSource,
  options: DirectorOptions = {},
  dependencies: RepairDependencies = {},
): Promise<RepairSequence> {
  let update: BranchUpdate | undefined;
  const records = new Map<string, { stamp: string; session?: RepairSession }>();
  const compared = new Map<string, UpdateChanges>();
  try {
    // Two complete reads in a row have to agree. Each one reads GitHub, Director's runs, the sessions
    // and the local work again, so a repair that starts or resumes in between is seen.
    let previous: string | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      update = undefined;
      const facts = await readRepairs(pr, source);
      const { repairs, local } = await repairsIn(facts);
      const read = JSON.stringify([from, facts, local, repairs]);
      if (read === previous) {
        const digest = await invocationDigest(read);
        const { head, branch } = facts;
        return { verified: true, from, head, branch, repairs, digest };
      }
      previous = read;
    }
    throw new Gap("github", "changed", "the evidence changed while it was being read");
  } catch (error) {
    if (!(error instanceof Gap)) throw error;
    const { check, kind, message: reason } = error;
    const at = update && { before: update.before, after: update.after };
    return {
      verified: false,
      from,
      head: pr.head,
      gap: { check, kind, reason, ...(at ? { update: at } : {}) },
    };
  }

  async function repairsIn(facts: RepairFacts) {
    const home = readEnv(options)("HOME");
    if (
      !home || !isCommitSha(from) || facts.head !== pr.head || facts.headBranch !== pr.headBranch ||
      facts.baseBranch !== pr.baseBranch ||
      pr.headRepository?.toLowerCase() !== pr.repository.toLowerCase()
    ) throw new Gap("github", "conflict", "this is not the pull request that was saved");
    const updates = updatesSince(from, facts);
    const objects = async <T>(read: () => Promise<T>): Promise<T> => {
      try {
        return await read();
      } catch (error) {
        if (!(error instanceof FullReview)) throw error;
        const conflict = error.code === "ambiguous-merge-base";
        throw new Gap("changes", conflict ? "conflict" : "unreadable", error.message);
      }
    };
    const gitDir = await objects(() =>
      gitObjects(join(home, "WebJamApps", pr.repository.split("/")[1]), pr.repository)
    );
    const history = new Set([facts.baseTip]);
    await objects(async () => {
      const tips = [from, ...updates.map(({ after }) => after)];
      await requireObjects(gitDir, [facts.baseTip, ...tips]);
      for (const tip of tips) {
        const { base, commits } = await readSeries(gitDir, facts.baseTip, tip);
        if (tip === facts.head && base !== facts.mergeBase) {
          throw new Gap(
            "target-branch",
            "conflict",
            "GitHub and Git disagree about where this branch left its target",
          );
        }
        for (const id of [base, tip, ...commits.map(({ sha }) => sha)]) history.add(id);
      }
    });
    const runs = await (dependencies.runs ?? listRuns)(options).catch(() => undefined);
    if (!runs || runs.some((run) => !("record" in run))) {
      throw new Gap("repair-result", "unreadable", "a saved Director run cannot be read");
    }
    const key = assignmentKey(pr.repository, pr.number, "pr").toLowerCase();
    const tracked = runs.flatMap((run) =>
      "record" in run
        ? run.record.assignments.filter((item) =>
          item.key.toLowerCase() === key && item.skill === "fix-pr"
        ).map((assignment) => ({ run: run.record, assignment }))
        : []
    );
    if (tracked.some(({ assignment }) => isActive(assignment))) {
      throw new Gap(
        "repair-result",
        "conflict",
        "a Director repair of this pull request is active",
      );
    }
    const assigned = new Set(
      tracked.flatMap(({ assignment }) => assignment.worker.sessionRef ?? []),
    );
    const commentFor = signedComments(updates, history, facts.comments);
    const seconds = (at: string) => Math.floor(Date.parse(at) / 1000);
    const cache = new Map<Surface, Promise<RepairSession[]>>();
    const guarded: GuardedEvidence = {
      gitDir,
      assigned,
      sessions(surface) {
        const span = [
          seconds(updates[0].at) - CLOCK_SECONDS,
          seconds(updates.at(-1)!.at) + CLOCK_SECONDS,
        ] as const;
        const read = cache.get(surface) ?? repairSessions(surface, span, pr, options, records);
        cache.set(surface, read);
        return read;
      },
    };
    const repairs: VerifiedRepair[] = [];
    for (const [index, next] of updates.entries()) {
      update = next;
      const compare = [facts.baseTip, next.before, next.after].join();
      const { written, ...changes } = compared.get(compare) ??
        await objects(() => updateChanges(gitDir, facts.baseTip, next));
      compared.set(compare, { written, ...changes });
      if (next.kind === "push" && changes.kind === "rewrite") {
        throw new Gap("history", "conflict", "GitHub calls a rewritten branch an ordinary push");
      }
      const signed = commentFor(index), { author, comment } = signed;
      const label = await source.label(author).catch(() => {
        throw new Gap("comment", "conflict", "the signature names no model on the author roster");
      });
      const delegated = await delegatedRepair(
        pr,
        next,
        signed,
        written,
        tracked,
        guarded,
        options,
        dependencies,
      );
      const proof = delegated ?? await guardedRepair(pr, next, signed, written, guarded, options);
      repairs.push({
        before: next.before,
        after: next.after,
        at: next.at,
        author,
        label,
        comment: comment.id,
        route: delegated ? "delegated" : "guarded",
        ...proof,
        ...changes,
      });
    }
    update = undefined;
    const published = [from, ...updates.map(({ after }) => after)];
    return { repairs, local: await settledLocally(gitDir, pr, published) };
  }
}

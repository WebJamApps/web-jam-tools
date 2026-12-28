/** Bind the coordinator's contributor judgments and review scope to current PR commits and signed sources. */
import { join } from "@std/path";
import { AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";
import { verifyDraftAuthor } from "./draft_author.ts";
import { DraftHold, isGithubRemote } from "./draft_publication.ts";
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
import { type DirectorOptions, updateRun } from "./run.ts";

const REVIEW_ID_RE = /^[A-Za-z0-9_=-]{1,200}$/;
const REVIEW_SUMMARY_HEADING_RE = /^## PR Review Summary[ \t]*$/im;
const REVIEW_STATES = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
  "PENDING",
]);
const ZERO_OID = "0".repeat(40);

export interface PrReviewRecord {
  id: string;
  body: string;
  submittedAt: string;
  commit: string;
  state?: string;
}

export interface ReviewBoundaryReceipt {
  id?: string;
  reviewer: string;
  commit: string;
  submittedAt?: string;
  bodyDigest?: string;
  body?: string;
  baseBranch?: string;
  baseTip?: string;
  headBranch?: string;
}

export interface ExcludeReviewTarget {
  id?: string;
  bodyDigest?: string;
  body?: string;
  submittedAt?: string;
  commit?: string;
}

export interface VerifiedPriorReview {
  id: string;
  reviewer: string;
  reviewerModel: string;
  submittedAt: string;
  commit: string;
  bodyDigest: string;
}

export type ReviewScopeMode = "full" | "ancestor" | "rebased-replay";

export type FullReviewReason =
  | "no-prior-review"
  | "review-history-unavailable"
  | "review-history-incomplete"
  | "review-history-malformed"
  | "review-history-ambiguous"
  | "prior-review-invalid"
  | "prior-review-ambiguous"
  | "prior-review-not-independent"
  | "receipt-mismatch"
  | "branch-identity-mismatch"
  | "compare-unavailable"
  | "git-objects-unavailable"
  | "missing-git-object"
  | "no-common-base"
  | "ambiguous-merge-base"
  | "non-linear-history"
  | "dropped-commit"
  | "replay-conflict"
  | "replay-tree-mismatch"
  | "replay-author-mismatch"
  | "prefix-compare-unavailable"
  | "prefix-compare-mismatch";

export interface ReviewScope {
  /** `"incremental"` when a verified prior review narrows awaiting changes; `"full"` otherwise. */
  scope: "incremental" | "full";
  mode: ReviewScopeMode;
  reason: string;
  fallbackCode?: FullReviewReason;
  head: string;
  headBranch?: string;
  baseBranch?: string;
  baseTip: string;
  /** Every commit on the PR (`baseTip...head`), preserved for full attribution and recovery. */
  allCommits: string[];
  /** Commits still awaiting independent review after the verified boundary (or all commits). */
  awaitingCommits: string[];
  /** Prefix commits verified as already covered by earlier independent review(s). */
  coveredCommits: string[];
  /** True when the verified boundary accounts for every commit on the PR (e.g. only target moved). */
  unchangedSinceReview: boolean;
  priorReview?: VerifiedPriorReview;
  /** Exclusive starting commit on the current branch when `scope === "incremental"`. */
  matchedCommit?: string;
}

export interface PrReviewScopeOptions {
  receipts?: readonly ReviewBoundaryReceipt[];
  excludeReview?: ExcludeReviewTarget;
  gitDir?: string;
  verifyOrigin?: boolean;
  oldCommitAuthors?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

export interface ComparePrReviewScopeOptions extends PrReviewScopeOptions {
  label: (author: string) => Promise<string>;
  compare?: (repo: string, base: string, head: string) => Promise<unknown>;
  commitAuthors?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
}

export interface GithubPrAttributionOptions {
  repoDir?: string;
  env?: (name: string) => string | undefined;
  requireMatchingRange?: boolean;
}

export interface PrAttributionFacts {
  ref: IssueRef;
  head: string;
  headBranch?: string;
  baseBranch?: string;
  base?: string;
  baseTip: string;
  /** Authoritative merge base of `baseTip...head` from GitHub compare, when available. */
  mergeBase?: string;
  body: string;
  commits: string[];
  comments: Array<{ id: string; body: string }>;
  /** Submitted PR reviews read from GitHub, when available and readable. */
  reviews?: PrReviewRecord[];
  /** Non-empty when GitHub review history was unavailable, truncated, or malformed. */
  reviewsProblem?: string;
}
export interface PrAttributionSource {
  issueHistory?: () => PrHistoryReader;
  read(ref: IssueRef): Promise<PrAttributionFacts>;
  label(author: string): Promise<string>;
  /** GitHub compare API for two commit SHAs (`repos/<repo>/compare/<base>...<head>`). */
  compare?(repo: string, base: string, head: string): Promise<unknown>;
  /** Local repository or `.git` directory holding Git objects for read-only rebase replay. */
  gitDir?(repo: string): string | undefined;
  /** Whether the default repository origin must be verified against `ref.repo`. */
  verifyOrigin?: boolean;
}
export const JUDGE_AGAIN = "its contributors have to be judged again";
/** The coordinator has not yet judged who wrote the pull request as it stands now. */
export class ContributorJudgmentError extends Error {}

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
  /** Verified review scope stored with the assessment; older records without it must reassess. */
  reviewScope?: ReviewScope;
  /** Authors of changes awaiting review (distinct from full PR `contributors`). */
  awaitingContributors?: string[];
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

function hasReviewSummaryHeading(body: string): boolean {
  return REVIEW_SUMMARY_HEADING_RE.test(stripFencedCodeBlocks(body));
}

function parseReviewCommit(raw: unknown): string | undefined {
  if (typeof raw === "string") return isCommitSha(raw) ? raw : undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const oid = (raw as Record<string, unknown>).oid;
  return isCommitSha(oid) ? oid : undefined;
}

function sortReviews(reviews: readonly PrReviewRecord[]): PrReviewRecord[] {
  return reviews.toSorted((a, b) => {
    const aMs = isoTimestampMs(a.submittedAt) ?? 0;
    const bMs = isoTimestampMs(b.submittedAt) ?? 0;
    return aMs !== bMs ? aMs - bMs : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function parseGithubReviews(
  rawReviews: unknown,
): { reviews?: PrReviewRecord[]; reviewsProblem?: string } {
  if (rawReviews === undefined) return { reviewsProblem: "Review history is unavailable" };
  if (!Array.isArray(rawReviews)) return { reviewsProblem: "Review history is malformed" };
  if (rawReviews.length >= 100) return { reviewsProblem: "Review history is truncated" };
  const seenIds = new Set<string>();
  const parsed: PrReviewRecord[] = [];
  for (const raw of rawReviews) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { reviewsProblem: "Review history is malformed" };
    }
    const row = raw as Record<string, unknown>;
    if (typeof row.body !== "string") return { reviewsProblem: "Review history is malformed" };
    const state = row.state;
    if (state !== undefined && (typeof state !== "string" || !REVIEW_STATES.has(state))) {
      return { reviewsProblem: "Review history is malformed" };
    }
    if (state === "PENDING") {
      if (row.submittedAt !== null && row.submittedAt !== undefined) {
        return { reviewsProblem: "Review history is malformed" };
      }
      continue;
    }
    if (typeof row.id === "string" && row.id.length > 0) {
      if (seenIds.has(row.id)) return { reviewsProblem: "Review history has duplicate review IDs" };
      seenIds.add(row.id);
    }
    const commit = parseReviewCommit(row.commit);
    const submittedAt = typeof row.submittedAt === "string" ? row.submittedAt : undefined;
    const validId = typeof row.id === "string" && REVIEW_ID_RE.test(row.id);
    const validTime = submittedAt !== undefined && isoTimestampMs(submittedAt) !== undefined;
    if (hasReviewSummaryHeading(row.body) && state !== "DISMISSED") {
      if (!validId || !validTime || !commit) {
        return { reviewsProblem: "An automated review has missing or malformed metadata" };
      }
      parsed.push({
        id: row.id as string,
        body: row.body,
        submittedAt,
        commit,
        ...(typeof state === "string" ? { state } : {}),
      });
      continue;
    }
    if (validId && validTime && commit) {
      parsed.push({
        id: row.id as string,
        body: row.body,
        submittedAt,
        commit,
        ...(typeof state === "string" ? { state } : {}),
      });
    }
  }
  return { reviews: sortReviews(parsed) };
}

export function githubPrAttributionSource(
  options: GithubPrAttributionOptions = {},
): PrAttributionSource {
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
    verifyOrigin: options.repoDir === undefined,
    gitDir(repo) {
      if (options.repoDir !== undefined) return options.repoDir;
      const home = options.env?.("HOME") ?? Deno.env.get("HOME");
      const name = repo.split("/")[1];
      if (!home || !name || name === "." || name === "..") return undefined;
      return join(home, "WebJamApps", name);
    },
    async compare(repo, base, head) {
      issueKey({ repo, number: 1 });
      if (!isCommitSha(base) || !isCommitSha(head)) {
        throw new Error("Branch ancestry comparison inputs are invalid");
      }
      return await ghJson([
        "api",
        `repos/${repo}/compare/${base}...${head}`,
        "--method",
        "GET",
      ], "Branch ancestry comparison is unavailable");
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
            typeof comment.id !== "string" || !REVIEW_ID_RE.test(comment.id) ||
            typeof comment.body !== "string"
          ) throw new Error("PR comment is malformed");
          return { id: comment.id, body: comment.body };
        });
        if (new Set(comments.map((item) => item.id)).size !== comments.length) {
          throw new Error("PR comment evidence is ambiguous");
        }
        const parsedReviews = parseGithubReviews(details.reviews);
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
          headBranch: reading.fields.headBranch,
          baseBranch: before.baseBranch,
          base: before.base,
          baseTip,
          ...(mergeBase ? { mergeBase } : {}),
          body: details.body,
          commits,
          comments,
          ...(parsedReviews.reviews !== undefined ? { reviews: parsedReviews.reviews } : {}),
          ...(parsedReviews.reviewsProblem !== undefined
            ? { reviewsProblem: parsedReviews.reviewsProblem }
            : {}),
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

function cleanGitEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env = Deno.env.toObject();
  for (
    const key of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_COMMON_DIR",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ]
  ) delete env[key];
  return { ...env, ...extra };
}

async function runGit(
  args: string[],
  options: { cwd?: string; env?: Record<string, string>; input?: string } = {},
): Promise<{ code: number; stdout: string }> {
  const child = new Deno.Command("git", {
    args,
    cwd: options.cwd,
    env: options.env ?? cleanGitEnv(),
    stdin: options.input !== undefined ? "piped" : "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  try {
    if (options.input !== undefined) {
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(options.input));
      await writer.close();
    }
    const output = await child.output();
    if (output.stdout.length > 8 * 1024 * 1024) return { code: 128, stdout: "" };
    return { code: output.code, stdout: gitText(output.stdout) };
  } catch {
    return { code: 128, stdout: "" };
  }
}

async function resolveGitCommonDir(
  repoDir: string,
  repo: string,
  verifyOrigin: boolean,
): Promise<string | undefined> {
  try {
    const stat = await Deno.stat(repoDir);
    if (!stat.isDirectory) return undefined;
  } catch {
    return undefined;
  }
  const common = await runGit(
    ["-C", repoDir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
  );
  if (common.code !== 0) return undefined;
  const gitCommonDir = gitLine(common.stdout);
  if (!gitCommonDir) return undefined;
  try {
    const objects = await Deno.stat(join(gitCommonDir, "objects"));
    if (!objects.isDirectory) return undefined;
  } catch {
    return undefined;
  }
  const fetchOrigin = await runGit(["--git-dir", gitCommonDir, "remote", "get-url", "origin"]);
  if (fetchOrigin.code !== 0) return verifyOrigin ? undefined : gitCommonDir;
  const pushOrigins = await runGit(
    ["--git-dir", gitCommonDir, "remote", "get-url", "--push", "--all", "origin"],
  );
  const urls = [
    ...gitLine(fetchOrigin.stdout).split("\n"),
    ...(pushOrigins.code === 0 ? gitLine(pushOrigins.stdout).split("\n") : []),
  ].filter(Boolean);
  if (!urls.length || !urls.every((url) => isGithubRemote(url, repo))) {
    return verifyOrigin ? undefined : gitCommonDir;
  }
  return gitCommonDir;
}

async function verifyObjectsExist(gitCommonDir: string, oids: readonly string[]): Promise<boolean> {
  const unique = [...new Set(oids)].filter((oid) => isCommitSha(oid) && oid !== ZERO_OID);
  if (!unique.length) return true;
  const result = await runGit(
    ["--git-dir", gitCommonDir, "cat-file", "--batch-check=%(objecttype)"],
    { input: `${unique.join("\n")}\n` },
  );
  if (result.code !== 0) return false;
  const lines = gitLine(result.stdout).split("\n");
  return lines.length === unique.length &&
    lines.every((line) => ["commit", "tree", "blob", "tag"].includes(line));
}

async function commitTouchedObjects(
  gitCommonDir: string,
  parent: string,
  commit: string,
): Promise<string[] | undefined> {
  const diff = await runGit(
    ["--git-dir", gitCommonDir, "diff-tree", "-r", "-t", "--no-commit-id", parent, commit],
  );
  if (diff.code !== 0) return undefined;
  const oids: string[] = [];
  for (const line of diff.stdout.split("\n")) {
    if (!line.startsWith(":")) continue;
    const header = line.split("\t", 1)[0];
    const parts = header.split(" ");
    if (parts.length < 5) return undefined;
    if (parts[2] !== ZERO_OID) oids.push(parts[2]);
    if (parts[3] !== ZERO_OID) oids.push(parts[3]);
  }
  return oids;
}

async function commitAuthorSignature(
  gitCommonDir: string,
  commit: string,
): Promise<{ name: string; email: string; coAuthors: string[] } | undefined> {
  const show = await runGit([
    "--git-dir",
    gitCommonDir,
    "show",
    "-s",
    "--format=%an%x00%ae%x00%(trailers:key=Co-authored-by,valueonly=true,separator=%x1f)",
    commit,
  ]);
  if (show.code !== 0) return undefined;
  const parts = gitLine(show.stdout).split("\0");
  if (parts.length !== 3) return undefined;
  const coAuthors = parts[2].split("\x1f").map((value) => value.trim()).filter(Boolean);
  return { name: parts[0], email: parts[1], coAuthors };
}

function lookupAuthor(
  map: ReadonlyMap<string, string> | Readonly<Record<string, string>> | undefined,
  commit: string,
): string | undefined {
  if (!map) return undefined;
  return map instanceof Map ? map.get(commit) : (map as Readonly<Record<string, string>>)[commit];
}

function parseRevListParents(
  output: string,
): Array<{ sha: string; parents: string[] }> | undefined {
  const lines = gitLine(output).split("\n").filter(Boolean);
  const rows: Array<{ sha: string; parents: string[] }> = [];
  for (const line of lines) {
    const parts = line.split(" ");
    if (!parts.length || !parts.every((part) => isCommitSha(part))) return undefined;
    rows.push({ sha: parts[0], parents: parts.slice(1) });
  }
  return rows;
}

type BoundaryResolution =
  | {
    ok: true;
    mode: "ancestor" | "rebased-replay";
    matchedCommit: string;
    coveredCommits: string[];
    awaitingCommits: string[];
    unchangedSinceReview: boolean;
  }
  | {
    ok: false;
    fallbackCode: FullReviewReason;
    reason: string;
  };

const failBoundary = (fallbackCode: FullReviewReason, reason: string): BoundaryResolution => ({
  ok: false,
  fallbackCode,
  reason,
});

function ancestorBoundary(
  reviewedCommit: string,
  facts: PrAttributionFacts,
  afterCommits: readonly string[],
  inconsistentCode: FullReviewReason,
): BoundaryResolution {
  const afterSet = new Set(afterCommits);
  const awaitingCommits = facts.commits.filter((sha) => afterSet.has(sha));
  const coveredCommits = facts.commits.filter((sha) => !afterSet.has(sha));
  if (!coveredCommits.length) {
    return failBoundary(
      "no-common-base",
      "The previously reviewed commit covers none of the current PR commits",
    );
  }
  if (!awaitingCommits.length || awaitingCommits.at(-1) !== facts.head) {
    return failBoundary(
      inconsistentCode,
      "Commit range after the previously reviewed commit is inconsistent with PR commits",
    );
  }
  return {
    ok: true,
    mode: "ancestor",
    matchedCommit: reviewedCommit,
    coveredCommits,
    awaitingCommits,
    unchangedSinceReview: false,
  };
}

async function uniqueMergeBase(
  gitCommonDir: string,
  baseRef: string,
  tipRef: string,
  label: string,
): Promise<{ ok: true; base: string } | { ok: false; res: BoundaryResolution }> {
  const run = await runGit(["--git-dir", gitCommonDir, "merge-base", "--all", baseRef, tipRef]);
  const bases = run.code === 0 ? gitLine(run.stdout).split("\n").filter(Boolean) : [];
  if (!bases.length || bases.some((sha) => !isCommitSha(sha))) {
    return {
      ok: false,
      res: failBoundary("no-common-base", `The ${label} has no common base with target history`),
    };
  }
  if (bases.length !== 1) {
    return {
      ok: false,
      res: failBoundary(
        "ambiguous-merge-base",
        `The ${label} has multiple common bases with target history`,
      ),
    };
  }
  return { ok: true, base: bases[0] };
}

async function verifyRebasedReplay(
  reviewedCommit: string,
  facts: PrAttributionFacts,
  options: ComparePrReviewScopeOptions,
  reviewedBaseTip?: string,
): Promise<BoundaryResolution> {
  if (!options.gitDir) {
    return failBoundary(
      "git-objects-unavailable",
      "Local Git objects are unavailable to verify the rebased history",
    );
  }
  const gitCommonDir = await resolveGitCommonDir(
    options.gitDir,
    facts.ref.repo,
    options.verifyOrigin === true,
  );
  if (!gitCommonDir) {
    return failBoundary(
      "git-objects-unavailable",
      "Local Git object database is unavailable or does not match this repository",
    );
  }
  const requiredCommits = [
    facts.baseTip,
    facts.head,
    reviewedCommit,
    ...(reviewedBaseTip ? [reviewedBaseTip] : []),
    ...facts.commits,
  ];
  if (!await verifyObjectsExist(gitCommonDir, requiredCommits)) {
    return failBoundary(
      "missing-git-object",
      "Required Git commit objects are missing from the local object database",
    );
  }
  if (reviewedBaseTip) {
    const ancestor = await runGit([
      "--git-dir",
      gitCommonDir,
      "merge-base",
      "--is-ancestor",
      reviewedBaseTip,
      facts.baseTip,
    ]);
    if (ancestor.code !== 0) {
      return failBoundary(
        "no-common-base",
        "The reviewed target history is not an ancestor of the current target tip",
      );
    }
  }
  const oldBaseCheck = await uniqueMergeBase(
    gitCommonDir,
    reviewedBaseTip ?? facts.baseTip,
    reviewedCommit,
    "reviewed commit",
  );
  if (!oldBaseCheck.ok) return oldBaseCheck.res;
  const oldBase = oldBaseCheck.base;
  if (oldBase === reviewedCommit) {
    return failBoundary(
      "no-common-base",
      "The reviewed commit contains no commits ahead of its target base",
    );
  }
  const currentBaseCheck = await uniqueMergeBase(
    gitCommonDir,
    facts.baseTip,
    facts.head,
    "current head",
  );
  if (!currentBaseCheck.ok) return currentBaseCheck.res;
  const currentBase = currentBaseCheck.base;
  if (facts.mergeBase !== undefined && currentBase !== facts.mergeBase) {
    return failBoundary(
      "ambiguous-merge-base",
      "The current branch common base disagrees with GitHub",
    );
  }
  const oldListRun = await runGit([
    "--git-dir",
    gitCommonDir,
    "rev-list",
    "--reverse",
    "--parents",
    `${oldBase}..${reviewedCommit}`,
  ]);
  const oldSeries = oldListRun.code === 0 ? parseRevListParents(oldListRun.stdout) : undefined;
  if (!oldSeries?.length || oldSeries.at(-1)?.sha !== reviewedCommit) {
    return failBoundary("missing-git-object", "The original reviewed commit series is incomplete");
  }
  for (let i = 0; i < oldSeries.length; i++) {
    const expectedParent = i === 0 ? oldBase : oldSeries[i - 1].sha;
    if (oldSeries[i].parents.length !== 1 || oldSeries[i].parents[0] !== expectedParent) {
      return failBoundary(
        "non-linear-history",
        "The original reviewed series contains a merge or non-linear history",
      );
    }
  }
  const newListRun = await runGit([
    "--git-dir",
    gitCommonDir,
    "rev-list",
    "--reverse",
    "--parents",
    `${currentBase}..${facts.head}`,
  ]);
  const newRows = newListRun.code === 0 ? parseRevListParents(newListRun.stdout) : undefined;
  const parentMap = newRows ? new Map(newRows.map((row) => [row.sha, row.parents])) : undefined;
  if (
    !parentMap || parentMap.size !== facts.commits.length ||
    facts.commits.some((sha) => !parentMap.has(sha))
  ) {
    return failBoundary(
      "missing-git-object",
      "Local current commit history does not match GitHub's commit series",
    );
  }
  if (facts.commits.length < oldSeries.length) {
    return failBoundary(
      "dropped-commit",
      "One or more previously reviewed commits were dropped during rebase",
    );
  }
  const prefix = facts.commits.slice(0, oldSeries.length);
  for (let i = 0; i < prefix.length; i++) {
    const expectedParent = i === 0 ? currentBase : prefix[i - 1];
    const parents = parentMap.get(prefix[i]);
    if (!parents || parents.length !== 1 || parents[0] !== expectedParent) {
      return failBoundary(
        "non-linear-history",
        "The rebased prefix contains a merge or non-linear history",
      );
    }
  }
  // Verify root trees and every touched blob/tree object exist before trusting any replay.
  const treeChecks = [oldBase, currentBase, ...oldSeries.map((c) => c.sha), ...prefix];
  const objectOids: string[] = [];
  for (const commit of treeChecks) {
    const tree = await runGit(["--git-dir", gitCommonDir, "rev-parse", `${commit}^{tree}`]);
    const oid = gitLine(tree.stdout);
    if (tree.code !== 0 || !isCommitSha(oid)) {
      return failBoundary(
        "missing-git-object",
        "A commit tree object is missing from the local object database",
      );
    }
    objectOids.push(oid);
  }
  for (let i = 0; i < oldSeries.length; i++) {
    const oldParent = i === 0 ? oldBase : oldSeries[i - 1].sha;
    const newParent = i === 0 ? currentBase : prefix[i - 1];
    const oldTouched = await commitTouchedObjects(gitCommonDir, oldParent, oldSeries[i].sha);
    const newTouched = await commitTouchedObjects(gitCommonDir, newParent, prefix[i]);
    if (!oldTouched || !newTouched) {
      return failBoundary(
        "missing-git-object",
        "A tree or blob object referenced by the rebased series is missing",
      );
    }
    objectOids.push(...oldTouched, ...newTouched);
  }
  if (!await verifyObjectsExist(gitCommonDir, objectOids)) {
    return failBoundary(
      "missing-git-object",
      "A tree or blob object referenced by the rebased series is missing",
    );
  }
  const tmpObjDir = await Deno.makeTempDir({ prefix: "pr-review-replay-" });
  try {
    const mergeEnv = cleanGitEnv({
      GIT_DIR: gitCommonDir,
      GIT_OBJECT_DIRECTORY: tmpObjDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitCommonDir, "objects"),
    });
    for (let i = 0; i < oldSeries.length; i++) {
      const oldParent = i === 0 ? oldBase : oldSeries[i - 1].sha;
      const oldCommit = oldSeries[i].sha;
      const newParent = i === 0 ? currentBase : prefix[i - 1];
      const newCommit = prefix[i];
      const oldAuthor = await commitAuthorSignature(gitCommonDir, oldCommit);
      const newAuthor = await commitAuthorSignature(gitCommonDir, newCommit);
      if (
        !oldAuthor || !newAuthor ||
        oldAuthor.name !== newAuthor.name || oldAuthor.email !== newAuthor.email ||
        oldAuthor.coAuthors.length !== newAuthor.coAuthors.length ||
        oldAuthor.coAuthors.some((entry, idx) => entry !== newAuthor.coAuthors[idx])
      ) {
        return failBoundary(
          "replay-author-mismatch",
          "A rebased commit changed author attribution relative to the reviewed commit",
        );
      }
      const oldModel = lookupAuthor(options.oldCommitAuthors, oldCommit);
      const newModel = lookupAuthor(options.commitAuthors, newCommit);
      if (
        oldModel !== undefined && newModel !== undefined &&
        modelIdentity(oldModel) !== modelIdentity(newModel)
      ) {
        return failBoundary(
          "replay-author-mismatch",
          "Signed model attribution changed across the rebased commit",
        );
      }
      const replay = await runGit([
        "merge-tree",
        "--write-tree",
        "--no-messages",
        `--merge-base=${oldParent}`,
        newParent,
        oldCommit,
      ], { env: mergeEnv });
      if (replay.code === 1) {
        return failBoundary(
          "replay-conflict",
          "Replaying a previously reviewed commit produced a three-way merge conflict",
        );
      }
      if (replay.code !== 0) {
        return failBoundary(
          "missing-git-object",
          "Git could not replay a previously reviewed commit from the object database",
        );
      }
      const replayedTree = gitLine(replay.stdout);
      const newTreeRun = await runGit([
        "--git-dir",
        gitCommonDir,
        "rev-parse",
        `${newCommit}^{tree}`,
      ]);
      const actualTree = gitLine(newTreeRun.stdout);
      if (
        newTreeRun.code !== 0 || !isCommitSha(replayedTree) || !isCommitSha(actualTree) ||
        replayedTree !== actualTree
      ) {
        return failBoundary(
          "replay-tree-mismatch",
          "A rebased commit tree differs from the clean three-way replay of the reviewed commit",
        );
      }
    }
  } finally {
    await Deno.remove(tmpObjDir, { recursive: true }).catch(() => {});
  }
  const matchedCommit = prefix.at(-1)!;
  const expectedAwaiting = facts.commits.slice(oldSeries.length);
  if (options.compare) {
    let tailCompare: unknown;
    try {
      tailCompare = await options.compare(facts.ref.repo, matchedCommit, facts.head);
    } catch {
      return failBoundary(
        "prefix-compare-unavailable",
        "GitHub comparison from the verified rebased prefix to head is unavailable",
      );
    }
    try {
      const tip = compareTipToHead(tailCompare, matchedCommit, facts.head);
      if (tip.state !== "current") {
        return failBoundary(
          "prefix-compare-mismatch",
          "GitHub comparison shows the verified prefix is not an ancestor of head",
        );
      }
      if (matchedCommit !== facts.head) {
        const after = new Set(extractCompareCommits(tailCompare, facts.head));
        const actualAwaiting = facts.commits.filter((sha) => after.has(sha));
        if (
          actualAwaiting.length !== expectedAwaiting.length ||
          actualAwaiting.some((sha, idx) => sha !== expectedAwaiting[idx])
        ) {
          return failBoundary(
            "prefix-compare-mismatch",
            "GitHub comparison disagrees with remaining commits after the verified prefix",
          );
        }
      }
    } catch {
      return failBoundary(
        "prefix-compare-mismatch",
        "GitHub comparison from the verified prefix to head is invalid or incomplete",
      );
    }
  }
  return {
    ok: true,
    mode: "rebased-replay",
    matchedCommit,
    coveredCommits: prefix,
    awaitingCommits: expectedAwaiting,
    unchangedSinceReview: expectedAwaiting.length === 0,
  };
}

async function resolveReviewedBoundary(
  reviewedCommit: string,
  facts: PrAttributionFacts,
  options: ComparePrReviewScopeOptions,
  reviewedBaseTip?: string,
): Promise<BoundaryResolution> {
  if (options.compare) {
    let cmp: unknown;
    try {
      cmp = await options.compare(facts.ref.repo, reviewedCommit, facts.head);
    } catch {
      return failBoundary(
        "compare-unavailable",
        "GitHub comparison from the previously reviewed commit to head is unavailable",
      );
    }
    let tip: { state: "current" | "behind"; mergeBase: string };
    try {
      tip = compareTipToHead(cmp, reviewedCommit, facts.head);
    } catch {
      return failBoundary(
        "compare-unavailable",
        "GitHub comparison from the previously reviewed commit to head is unreadable",
      );
    }
    if (tip.state === "current") {
      if (reviewedCommit === facts.head) {
        return {
          ok: true,
          mode: "ancestor",
          matchedCommit: facts.head,
          coveredCommits: [...facts.commits],
          awaitingCommits: [],
          unchangedSinceReview: true,
        };
      }
      try {
        return ancestorBoundary(
          reviewedCommit,
          facts,
          extractCompareCommits(cmp, facts.head),
          "compare-unavailable",
        );
      } catch {
        return failBoundary(
          "compare-unavailable",
          "GitHub commit range after the previously reviewed commit is incomplete",
        );
      }
    }
    return await verifyRebasedReplay(reviewedCommit, facts, options, reviewedBaseTip);
  }
  if (!options.gitDir) {
    return failBoundary(
      "compare-unavailable",
      "Neither GitHub compare nor local Git objects are available for boundary verification",
    );
  }
  const gitCommonDir = await resolveGitCommonDir(
    options.gitDir,
    facts.ref.repo,
    options.verifyOrigin === true,
  );
  if (!gitCommonDir) {
    return failBoundary(
      "git-objects-unavailable",
      "Local Git object database is unavailable or does not match this repository",
    );
  }
  if (!await verifyObjectsExist(gitCommonDir, [facts.baseTip, facts.head, reviewedCommit])) {
    return failBoundary(
      "missing-git-object",
      "Required Git commit objects are missing from the local object database",
    );
  }
  const ancestor = await runGit([
    "--git-dir",
    gitCommonDir,
    "merge-base",
    "--is-ancestor",
    reviewedCommit,
    facts.head,
  ]);
  if (ancestor.code === 0) {
    if (reviewedCommit === facts.head) {
      return {
        ok: true,
        mode: "ancestor",
        matchedCommit: facts.head,
        coveredCommits: [...facts.commits],
        awaitingCommits: [],
        unchangedSinceReview: true,
      };
    }
    const afterRun = await runGit([
      "--git-dir",
      gitCommonDir,
      "rev-list",
      "--reverse",
      `^${facts.baseTip}`,
      `^${reviewedCommit}`,
      facts.head,
    ]);
    const afterList = afterRun.code === 0
      ? gitLine(afterRun.stdout).split("\n").filter(Boolean)
      : [];
    if (afterRun.code !== 0 || !afterList.every((sha) => isCommitSha(sha))) {
      return failBoundary(
        "missing-git-object",
        "Could not compute commits after the previously reviewed commit",
      );
    }
    return ancestorBoundary(reviewedCommit, facts, afterList, "missing-git-object");
  }
  return await verifyRebasedReplay(reviewedCommit, facts, options, reviewedBaseTip);
}

interface ParsedCandidateReview {
  id: string;
  body: string;
  submittedAt: string;
  ms: number;
  commit: string;
  bodyDigest: string;
  reviewer?: string;
  reviewerModel?: string;
}

function matchesExcludeTarget(
  candidate: Pick<
    ParsedCandidateReview,
    "id" | "body" | "submittedAt" | "ms" | "commit" | "bodyDigest"
  >,
  target: ExcludeReviewTarget,
): boolean {
  const hasField = target.id !== undefined || target.bodyDigest !== undefined ||
    target.body !== undefined || target.submittedAt !== undefined || target.commit !== undefined;
  if (!hasField) throw new Error("Excluded review selector must name at least one field");
  if (target.id !== undefined && candidate.id !== target.id) return false;
  if (target.bodyDigest !== undefined && candidate.bodyDigest !== target.bodyDigest) return false;
  if (target.body !== undefined && candidate.body !== target.body) return false;
  if (target.commit !== undefined && candidate.commit !== target.commit) return false;
  if (target.submittedAt !== undefined) {
    const ms = isoTimestampMs(target.submittedAt);
    if (ms === undefined || ms !== candidate.ms) return false;
  }
  return true;
}

function receiptMatchesExcluded(
  receipt: ReviewBoundaryReceipt,
  exclude: ExcludeReviewTarget | undefined,
  excludedCandidates: readonly ParsedCandidateReview[],
): boolean {
  if (!exclude) return false;
  if (
    (exclude.id !== undefined && receipt.id === exclude.id) ||
    (exclude.bodyDigest !== undefined && receipt.bodyDigest === exclude.bodyDigest) ||
    (exclude.body !== undefined && receipt.body === exclude.body)
  ) return true;
  return excludedCandidates.some((excluded) =>
    (receipt.id !== undefined && receipt.id === excluded.id) ||
    (receipt.bodyDigest !== undefined && receipt.bodyDigest === excluded.bodyDigest) ||
    (receipt.body !== undefined && receipt.body === excluded.body) ||
    (receipt.id === undefined && receipt.bodyDigest === undefined && receipt.body === undefined &&
      receipt.commit === excluded.commit &&
      (excluded.reviewer === undefined || receipt.reviewer === excluded.reviewer))
  );
}

function verifyReceiptsAgainstReviews(
  receipts: readonly ReviewBoundaryReceipt[],
  candidates: readonly ParsedCandidateReview[],
  newest: ParsedCandidateReview & { reviewer: string; reviewerModel: string },
  facts: PrAttributionFacts,
  exclude: ExcludeReviewTarget | undefined,
  excludedCandidates: readonly ParsedCandidateReview[],
): { ok: true; reviewedBaseTip?: string } | {
  ok: false;
  fallbackCode: FullReviewReason;
  reason: string;
} {
  let reviewedBaseTip: string | undefined;
  for (const receipt of receipts) {
    if (receiptMatchesExcluded(receipt, exclude, excludedCandidates)) continue;
    if (
      (receipt.baseBranch !== undefined && facts.baseBranch !== undefined &&
        receipt.baseBranch !== facts.baseBranch) ||
      (receipt.headBranch !== undefined && facts.headBranch !== undefined &&
        receipt.headBranch !== facts.headBranch)
    ) {
      return {
        ok: false,
        fallbackCode: "branch-identity-mismatch",
        reason: "Recorded review receipt branch identity disagrees with current pull request refs",
      };
    }
    if (receipt.submittedAt !== undefined) {
      const receiptMs = isoTimestampMs(receipt.submittedAt);
      if (receiptMs === undefined || receiptMs > newest.ms) {
        return {
          ok: false,
          fallbackCode: "receipt-mismatch",
          reason: "Recorded review receipt time is invalid or newer than GitHub review history",
        };
      }
    }
    const matching = candidates.filter((candidate) => {
      if (receipt.id !== undefined) return candidate.id === receipt.id;
      if (receipt.commit !== candidate.commit) return false;
      if (candidate.reviewer !== undefined && candidate.reviewer !== receipt.reviewer) return false;
      return true;
    });
    if (matching.length === 0) {
      return {
        ok: false,
        fallbackCode: "receipt-mismatch",
        reason: "Recorded review receipt does not match any review on GitHub",
      };
    }
    const exact = matching.find((candidate) =>
      candidate.commit === receipt.commit &&
      candidate.reviewer === receipt.reviewer &&
      (receipt.id === undefined || candidate.id === receipt.id) &&
      (receipt.submittedAt === undefined ||
        (isoTimestampMs(receipt.submittedAt) === candidate.ms &&
          receipt.submittedAt === candidate.submittedAt)) &&
      (receipt.bodyDigest === undefined || candidate.bodyDigest === receipt.bodyDigest) &&
      (receipt.body === undefined || candidate.body === receipt.body)
    );
    if (!exact) {
      return {
        ok: false,
        fallbackCode: "receipt-mismatch",
        reason: "GitHub review evidence disagrees with the recorded review receipt",
      };
    }
    if (exact.id === newest.id && receipt.baseTip !== undefined) {
      if (!isCommitSha(receipt.baseTip)) {
        return {
          ok: false,
          fallbackCode: "receipt-mismatch",
          reason: "Recorded review receipt carries a malformed target base tip",
        };
      }
      if (reviewedBaseTip !== undefined && reviewedBaseTip !== receipt.baseTip) {
        return {
          ok: false,
          fallbackCode: "receipt-mismatch",
          reason: "Multiple recorded review receipts disagree on the reviewed target base tip",
        };
      }
      reviewedBaseTip = receipt.baseTip;
    }
  }
  return { ok: true, ...(reviewedBaseTip ? { reviewedBaseTip } : {}) };
}

function validateCurrentFacts(facts: PrAttributionFacts): void {
  issueKey(facts.ref);
  if (
    !isCommitSha(facts.head) || !isCommitSha(facts.baseTip) ||
    (facts.base !== undefined && !isCommitSha(facts.base)) ||
    (facts.mergeBase !== undefined && !isCommitSha(facts.mergeBase)) ||
    (facts.baseBranch !== undefined && !isBranchName(facts.baseBranch)) ||
    (facts.headBranch !== undefined && !isBranchName(facts.headBranch))
  ) {
    throw new Error("Current pull request refs are unknown or malformed");
  }
  if (
    !Array.isArray(facts.commits) || !facts.commits.length ||
    facts.commits.some((sha) => !isCommitSha(sha)) ||
    new Set(facts.commits).size !== facts.commits.length ||
    facts.commits.at(-1) !== facts.head
  ) {
    throw new Error("Current pull request commit list is unknown or malformed");
  }
}

function fullScope(
  facts: PrAttributionFacts,
  fallbackCode: FullReviewReason,
  reason: string,
): ReviewScope {
  return {
    scope: "full",
    mode: "full",
    reason,
    fallbackCode,
    head: facts.head,
    ...(facts.headBranch !== undefined ? { headBranch: facts.headBranch } : {}),
    ...(facts.baseBranch !== undefined ? { baseBranch: facts.baseBranch } : {}),
    baseTip: facts.baseTip,
    allCommits: [...facts.commits],
    awaitingCommits: [...facts.commits],
    coveredCommits: [],
    unchangedSinceReview: false,
  };
}

function problemToFallbackCode(problem: string): FullReviewReason {
  if (problem.includes("truncated")) return "review-history-incomplete";
  if (problem.includes("duplicate")) return "review-history-ambiguous";
  if (problem.includes("automated review")) return "prior-review-invalid";
  if (problem.includes("unavailable")) return "review-history-unavailable";
  return "review-history-malformed";
}

/**
 * Shared review comparison for Claude Code, Codex, and agy/Antigravity.
 * Identifies all changes still awaiting independent review on a pull request, verifying ancestor
 * and rebased histories against GitHub refs and local Git objects, and falling back to full PR
 * review whenever an earlier boundary cannot be proved.
 */
export async function comparePrReviewScope(
  facts: PrAttributionFacts,
  options: ComparePrReviewScopeOptions,
): Promise<ReviewScope> {
  validateCurrentFacts(facts);
  if (facts.reviewsProblem) {
    return fullScope(facts, problemToFallbackCode(facts.reviewsProblem), facts.reviewsProblem);
  }
  if (facts.reviews === undefined) {
    return fullScope(
      facts,
      "review-history-unavailable",
      "GitHub review history is unavailable; reviewing the full pull request",
    );
  }
  const reparsed = parseGithubReviews(facts.reviews);
  if (reparsed.reviewsProblem || !reparsed.reviews) {
    const problem = reparsed.reviewsProblem ?? "Review history is unavailable";
    return fullScope(facts, problemToFallbackCode(problem), problem);
  }
  const automatedRaw = reparsed.reviews.filter((row) =>
    hasReviewSummaryHeading(row.body) && row.state !== "DISMISSED"
  );
  const parsedCandidates: ParsedCandidateReview[] = [];
  for (const row of automatedRaw) {
    const ms = isoTimestampMs(row.submittedAt);
    if (!REVIEW_ID_RE.test(row.id) || ms === undefined || !isCommitSha(row.commit)) {
      return fullScope(
        facts,
        "prior-review-invalid",
        "An automated content review has missing or malformed metadata",
      );
    }
    const reviewer = signedReviewer(row.body);
    let reviewerModel: string | undefined;
    if (reviewer) {
      try {
        const label = await options.label(reviewer);
        const resolved = signedClaudeModel(reviewer) ?? label;
        if (modelIdentity(resolved)) reviewerModel = resolved;
      } catch {
        reviewerModel = undefined;
      }
    }
    parsedCandidates.push({
      id: row.id,
      body: row.body,
      submittedAt: row.submittedAt,
      ms,
      commit: row.commit,
      bodyDigest: await invocationDigest(row.body),
      ...(reviewer ? { reviewer } : {}),
      ...(reviewerModel ? { reviewerModel } : {}),
    });
  }
  const excludedCandidates: ParsedCandidateReview[] = [];
  const remainingCandidates: ParsedCandidateReview[] = [];
  for (const candidate of parsedCandidates) {
    if (options.excludeReview && matchesExcludeTarget(candidate, options.excludeReview)) {
      excludedCandidates.push(candidate);
    } else {
      remainingCandidates.push(candidate);
    }
  }
  if (!remainingCandidates.length) {
    return fullScope(
      facts,
      "no-prior-review",
      "No preceding signed automated content review exists; first review covers the full pull request",
    );
  }
  remainingCandidates.sort((a, b) => a.ms !== b.ms ? a.ms - b.ms : a.id < b.id ? -1 : 1);
  const newestMs = remainingCandidates.at(-1)!.ms;
  const newestTies = remainingCandidates.filter((entry) => entry.ms === newestMs);
  if (newestTies.length > 1) {
    return fullScope(
      facts,
      "prior-review-ambiguous",
      "Multiple automated content reviews share the newest submission time",
    );
  }
  const newest = newestTies[0];
  if (!newest.reviewer || !newest.reviewerModel) {
    return fullScope(
      facts,
      "prior-review-invalid",
      "The newest automated content review lacks a valid roster reviewer signature",
    );
  }
  const verifiedNewest = newest as ParsedCandidateReview & {
    reviewer: string;
    reviewerModel: string;
  };
  let reviewedBaseTip: string | undefined;
  if (options.receipts?.length) {
    const receiptCheck = verifyReceiptsAgainstReviews(
      options.receipts,
      remainingCandidates,
      verifiedNewest,
      facts,
      options.excludeReview,
      excludedCandidates,
    );
    if (!receiptCheck.ok) {
      return fullScope(facts, receiptCheck.fallbackCode, receiptCheck.reason);
    }
    reviewedBaseTip = receiptCheck.reviewedBaseTip;
  }
  const boundary = await resolveReviewedBoundary(
    verifiedNewest.commit,
    facts,
    options,
    reviewedBaseTip,
  );
  if (!boundary.ok) {
    return fullScope(facts, boundary.fallbackCode, boundary.reason);
  }
  if (options.commitAuthors) {
    const coveredSet = new Set<string>();
    const hasUnknownCovered = boundary.coveredCommits.some((commit) => {
      const author = lookupAuthor(options.commitAuthors, commit);
      return !author || !modelIdentity(author);
    });
    if (hasUnknownCovered) {
      return fullScope(
        facts,
        "prior-review-not-independent",
        "Authorship within the previously reviewed prefix cannot be verified",
      );
    }
    const newestReviewerId = modelIdentity(verifiedNewest.reviewerModel);
    const newestAuthoredCovered = boundary.coveredCommits.some((commit) =>
      modelIdentity(lookupAuthor(options.commitAuthors, commit) ?? "") === newestReviewerId
    );
    if (!newestAuthoredCovered) {
      for (const commit of boundary.coveredCommits) coveredSet.add(commit);
    } else {
      const targetCovered = new Set(boundary.coveredCommits);
      for (let i = 0; i < remainingCandidates.length; i++) {
        const candidate = remainingCandidates[i];
        if (!candidate.reviewer || !candidate.reviewerModel) continue;
        const rId = modelIdentity(candidate.reviewerModel);
        if (!rId) continue;
        const res = i === remainingCandidates.length - 1
          ? boundary
          : await resolveReviewedBoundary(candidate.commit, facts, options);
        if (!res.ok) continue;
        if (res.coveredCommits.some((commit) => !targetCovered.has(commit))) continue;
        const delta = res.coveredCommits.filter((commit) => !coveredSet.has(commit));
        if (!delta.length) continue;
        const independent = delta.every((commit) => {
          const author = lookupAuthor(options.commitAuthors, commit);
          const authorId = author ? modelIdentity(author) : undefined;
          return authorId !== undefined && authorId !== rId;
        });
        if (independent) {
          for (const commit of delta) coveredSet.add(commit);
        }
      }
    }
    if (boundary.coveredCommits.some((commit) => !coveredSet.has(commit))) {
      return fullScope(
        facts,
        "prior-review-not-independent",
        "The prior review boundary is not backed by independent coverage of its commits",
      );
    }
  }
  const priorReview: VerifiedPriorReview = {
    id: verifiedNewest.id,
    reviewer: verifiedNewest.reviewer,
    reviewerModel: verifiedNewest.reviewerModel,
    submittedAt: verifiedNewest.submittedAt,
    commit: verifiedNewest.commit,
    bodyDigest: verifiedNewest.bodyDigest,
  };
  const reason = boundary.mode === "ancestor"
    ? boundary.unchangedSinceReview
      ? `Prior review ${priorReview.id} already covers ${
        boundary.matchedCommit.slice(0, 8)
      }; recheck integration, findings, and current checks`
      : `Prior review ${priorReview.id} at ${
        priorReview.commit.slice(0, 8)
      } is an ancestor of head; reviewing ${boundary.awaitingCommits.length} subsequent commit(s)`
    : boundary.unchangedSinceReview
    ? `Prior review ${priorReview.id} replayed cleanly onto ${
      boundary.matchedCommit.slice(0, 8)
    } with no new commits; recheck integration, findings, and current checks`
    : `Prior review ${priorReview.id} at ${priorReview.commit.slice(0, 8)} replayed cleanly onto ${
      boundary.matchedCommit.slice(0, 8)
    }; reviewing ${boundary.awaitingCommits.length} subsequent commit(s)`;
  return {
    scope: "incremental",
    mode: boundary.mode,
    reason,
    head: facts.head,
    ...(facts.headBranch !== undefined ? { headBranch: facts.headBranch } : {}),
    ...(facts.baseBranch !== undefined ? { baseBranch: facts.baseBranch } : {}),
    baseTip: facts.baseTip,
    allCommits: [...facts.commits],
    awaitingCommits: boundary.awaitingCommits,
    coveredCommits: boundary.coveredCommits,
    unchangedSinceReview: boundary.unchangedSinceReview,
    priorReview,
    matchedCommit: boundary.matchedCommit,
  };
}

/**
 * Shared direct-review helper: compute awaiting review scope and resolved author sets from
 * authoritative facts and per-commit authorship, refusing clearance when current refs are unknown
 * or authorship within the resulting review scope is unresolved.
 */
export async function resolveAwaitingReview(
  facts: PrAttributionFacts,
  commitAuthors: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  options: Omit<ComparePrReviewScopeOptions, "commitAuthors"> & {
    unknownCommits?: readonly string[];
  },
): Promise<{
  reviewScope: ReviewScope;
  contributors: string[];
  awaitingContributors: string[];
  allContributors: string[];
}> {
  const reviewScope = await comparePrReviewScope(facts, { ...options, commitAuthors });
  const targetCommits = reviewScope.unchangedSinceReview
    ? reviewScope.allCommits
    : reviewScope.awaitingCommits;
  const unknownSet = new Set(options.unknownCommits ?? []);
  const unresolved = targetCommits.filter((commit) => {
    if (unknownSet.has(commit)) return true;
    const author = lookupAuthor(commitAuthors, commit);
    return !author || !modelIdentity(author);
  });
  if (unresolved.length) {
    throw new DirectorRefusal(
      "conflict",
      `Nobody can verify who wrote commit ${unresolved.map((c) => c.slice(0, 8)).join(", ")}`,
    );
  }
  const collect = (commits: readonly string[]) => {
    const models: string[] = [];
    for (const commit of commits) {
      const author = lookupAuthor(commitAuthors, commit);
      if (author && modelIdentity(author) && !models.includes(author)) models.push(author);
    }
    return models;
  };
  const allContributors = collect(reviewScope.allCommits);
  const awaitingContributors = collect(reviewScope.awaitingCommits);
  const contributors = reviewScope.unchangedSinceReview ? allContributors : awaitingContributors;
  return { reviewScope, contributors, awaitingContributors, allContributors };
}

function recordReceiptsForPr(record: RunRecord, ref: IssueRef): ReviewBoundaryReceipt[] {
  const key = issueKey(ref).toLowerCase();
  const prKey = `pr:${key}`;
  const receipts: ReviewBoundaryReceipt[] = [];
  for (const post of record.reviewPosts ?? []) {
    if (
      post.status === "posted" &&
      (post.key.toLowerCase() === prKey || post.key.toLowerCase() === key)
    ) {
      receipts.push({
        reviewer: post.reviewer,
        commit: post.head,
        bodyDigest: post.bodyDigest,
        baseTip: post.baseTip,
        ...(post.baseBranch !== undefined ? { baseBranch: post.baseBranch } : {}),
      });
    }
  }
  for (const receipt of record.reviewReceipts ?? []) {
    if (
      receipt.repository.toLowerCase() === ref.repo.toLowerCase() &&
      receipt.number === ref.number
    ) {
      receipts.push({
        reviewer: receipt.reviewer,
        commit: receipt.head,
        baseTip: receipt.baseTip,
        ...(receipt.baseBranch !== undefined ? { baseBranch: receipt.baseBranch } : {}),
      });
    }
  }
  return receipts;
}

function buildScopeOptions(
  record: RunRecord,
  ref: IssueRef,
  source: PrAttributionSource,
  reviewOptions?: PrReviewScopeOptions,
): ComparePrReviewScopeOptions {
  const receipts = [
    ...recordReceiptsForPr(record, ref),
    ...(reviewOptions?.receipts ?? []),
  ];
  const gitDir = reviewOptions?.gitDir ?? source.gitDir?.(ref.repo);
  const verifyOrigin = reviewOptions?.verifyOrigin ??
    (reviewOptions?.gitDir !== undefined ? false : source.verifyOrigin);
  return {
    label: (author) => source.label(author),
    ...(source.compare ? { compare: source.compare } : {}),
    ...(gitDir !== undefined ? { gitDir } : {}),
    ...(verifyOrigin !== undefined ? { verifyOrigin } : {}),
    ...(receipts.length ? { receipts } : {}),
    ...(reviewOptions?.excludeReview ? { excludeReview: reviewOptions.excludeReview } : {}),
    ...(reviewOptions?.oldCommitAuthors
      ? { oldCommitAuthors: reviewOptions.oldCommitAuthors }
      : {}),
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

function scopeIdentity(scope: ReviewScope) {
  return scope.scope === "incremental"
    ? {
      scope: scope.scope,
      mode: scope.mode,
      matchedCommit: scope.matchedCommit,
      awaitingCommits: scope.awaitingCommits,
      coveredCommits: scope.coveredCommits,
      unchangedSinceReview: scope.unchangedSinceReview,
      priorReview: scope.priorReview,
    }
    : { scope: "full" as const };
}

export async function challengePrAttribution(
  runId: string,
  ref: IssueRef,
  options: DirectorOptions = {},
  source: PrAttributionSource = githubPrAttributionSource(),
  reviewOptions?: PrReviewScopeOptions,
) {
  const { record } = await requireOwnedRun(runId, options);
  const key = issueKey(ref);
  const link = savedLink(record, ref.repo, ref.number);
  if (!tracksPullRequest(record, ref)) throw new Error("The pull request is outside this run");
  const read = await source.read(ref);
  if (issueKey(read.ref) !== key) throw new Error("The pull request target changed");
  // The judgment is bound to these facts, so the order of GitHub's list must not end it.
  const facts: PrAttributionFacts = {
    ...read,
    comments: read.comments.toSorted((a, b) => a.id < b.id ? -1 : 1),
    ...(read.reviews !== undefined ? { reviews: sortReviews(read.reviews) } : {}),
  };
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
  const scopeOptions = buildScopeOptions(record, ref, source, reviewOptions);
  const reviewScope = await comparePrReviewScope(facts, scopeOptions);
  const provenance = assessmentProvenance(record);
  const digestFacts = {
    ref: facts.ref,
    head: facts.head,
    ...(facts.baseBranch !== undefined ? { baseBranch: facts.baseBranch } : {}),
    baseTip: facts.baseTip,
    body: facts.body,
    commits: facts.commits,
    comments: facts.comments,
    ...(facts.reviews?.length ? { reviews: facts.reviews } : {}),
    ...(facts.reviewsProblem && facts.reviewsProblem !== "Review history is unavailable"
      ? { reviewsProblem: facts.reviewsProblem }
      : {}),
  };
  const digest = await invocationDigest(
    JSON.stringify({
      runId,
      provenance,
      facts: digestFacts,
      signed,
      reviewScope: scopeIdentity(reviewScope),
      linkedIssues: link?.issues,
    }),
  );
  return { runId, provenance, facts, signed, reviewScope, digest };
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
  reviewOptions?: PrReviewScopeOptions,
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
  const { record } = await requireOwnedRun(runId, options);
  const challenge = await challengePrAttribution(runId, ref, options, source, reviewOptions);
  if (
    challenge.digest !== value.digest ||
    (Array.isArray(unknown)
      ? !unknown.length || unknown.some((commit) => !challenge.facts.commits.includes(commit))
      : (value.contributors as unknown[]).length !== challenge.facts.commits.length)
  ) throw new Error("PR attribution evidence changed or is incomplete");
  const contributors = Array.isArray(unknown) ? [] : verifyJudgments(value.contributors, challenge);
  let reviewScope = challenge.reviewScope;
  let awaitingContributors: string[] = [];
  if (!Array.isArray(unknown)) {
    const commitAuthors = new Map(contributors.map((item) => [item.commit, item.model]));
    const scopeOptions = buildScopeOptions(record, ref, source, reviewOptions);
    reviewScope = await comparePrReviewScope(challenge.facts, { ...scopeOptions, commitAuthors });
    const awaitingSet = new Set(reviewScope.awaitingCommits);
    awaitingContributors = [
      ...new Set(
        contributors.filter((item) => awaitingSet.has(item.commit)).map((item) => item.model),
      ),
    ];
  }
  const assessment: PrAssessment = {
    key: issueKey(ref),
    digest: challenge.digest,
    sessionId: challenge.provenance.sessionId,
    contributors,
    reviewScope,
    awaitingContributors,
    ...(Array.isArray(unknown) ? { unknownCommits: unknown as string[] } : {}),
  };
  await updateRun(
    runId,
    (currentRecord) => ({
      ...currentRecord,
      prAttributions: [
        ...(Array.isArray(currentRecord.prAttributions) ? currentRecord.prAttributions : []).filter(
          (entry: PrAssessment) => entry.key !== assessment.key,
        ),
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
  reviewOptions?: PrReviewScopeOptions,
): Promise<string[]> {
  return (await assessedPrDetails(runId, ref, options, source, reviewOptions)).contributors;
}

export async function assessedPrDetails(
  runId: string,
  ref: IssueRef,
  options: DirectorOptions = {},
  source: PrAttributionSource = githubPrAttributionSource(),
  reviewOptions?: PrReviewScopeOptions,
): Promise<{
  contributors: string[];
  allContributors?: string[];
  awaitingContributors?: string[];
  reviewScope?: ReviewScope;
  implementer?: string;
  head: string;
  baseBranch?: string;
  baseTip: string;
}> {
  const { record } = await requireOwnedRun(runId, options);
  const entries = Array.isArray(record.prAttributions)
    ? record.prAttributions.filter((entry: PrAssessment) =>
      entry?.key === issueKey(ref)
    ) as PrAssessment[]
    : [];
  if (
    entries.length !== 1 || entries[0].sessionId !== record.coordinator.sessionId ||
    !entries[0].reviewScope
  ) {
    throw new ContributorJudgmentError("A current contributor judgment is required");
  }
  const current = await challengePrAttribution(runId, ref, options, source, reviewOptions);
  if (current.digest !== entries[0].digest || !Array.isArray(entries[0].contributors)) {
    throw new ContributorJudgmentError("PR attribution evidence changed");
  }
  if (entries[0].unknownCommits?.length) {
    throw new DirectorRefusal(
      "conflict",
      `Nobody can verify who wrote commit ${
        entries[0].unknownCommits.map((commit) => commit.slice(0, 8)).join(", ")
      }`,
    );
  }
  const judgments = verifyJudgments(entries[0].contributors, current);
  const commitAuthors = new Map(judgments.map((item) => [item.commit, item.model]));
  const scopeOptions = buildScopeOptions(record, ref, source, reviewOptions);
  const reviewScope = await comparePrReviewScope(current.facts, { ...scopeOptions, commitAuthors });
  if (
    JSON.stringify(scopeIdentity(entries[0].reviewScope)) !==
      JSON.stringify(scopeIdentity(reviewScope))
  ) {
    throw new ContributorJudgmentError("PR attribution evidence changed");
  }
  const allContributors = [...new Set(judgments.map((item) => item.model))];
  const awaitingSet = new Set(reviewScope.awaitingCommits);
  const awaitingContributors = [
    ...new Set(judgments.filter((item) => awaitingSet.has(item.commit)).map((item) => item.model)),
  ];
  const contributors = reviewScope.unchangedSinceReview ? allContributors : awaitingContributors;
  const original = current.signed.filter((item) => item.source === "body");
  return {
    contributors,
    allContributors,
    awaitingContributors,
    reviewScope,
    ...(original.length === 1
      ? { implementer: signedClaudeModel(original[0].author) ?? original[0].label }
      : {}),
    head: current.facts.head,
    ...(current.facts.baseBranch !== undefined ? { baseBranch: current.facts.baseBranch } : {}),
    baseTip: current.facts.baseTip,
  };
}

/** Recheck the signed source and the author's release, without synthesizing an assignment. */
export async function releasedDraftCheckout(
  runId: string,
  pr: PullRequest,
  baseTip: string,
  options: DirectorOptions,
  source: PrAttributionSource = githubPrAttributionSource(),
  issues?: IssueRef[],
  reviewOptions?: PrReviewScopeOptions,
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
  const current = await challengePrAttribution(runId, ref, options, source, reviewOptions);
  if (
    saved.sessionId !== current.provenance.sessionId || saved.digest !== current.digest ||
    !saved.reviewScope || current.facts.baseTip !== baseTip || current.facts.head !== pr.head ||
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

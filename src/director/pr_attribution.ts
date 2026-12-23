/** Bind the coordinator's contributor judgments to current PR commits and signed sources. */
import { AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";
import { verifyDraftAuthor } from "./draft_author.ts";
import { DraftHold } from "./draft_publication.ts";
import { stripFencedCodeBlocks } from "../fix-pr/review_findings.ts";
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
import { type DirectorOptions, updateRun } from "./run.ts";

export interface PrAttributionFacts {
  ref: IssueRef;
  head: string;
  baseBranch?: string;
  baseTip: string;
  body: string;
  commits: string[];
  comments: Array<{ id: string; body: string }>;
}
export interface PrAttributionSource {
  issueHistory?: () => PrHistoryReader;
  read(ref: IssueRef): Promise<PrAttributionFacts>;
  label(author: string): Promise<string>;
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

export function githubPrAttributionSource(requireMatchingRange = false): PrAttributionSource {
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
          "number,state,headRefName,headRefOid,headRepository,baseRefName,baseRefOid,body,commits,comments",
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
        if (complete) {
          const headCompare = await ghJson([
            "api",
            `repos/${ref.repo}/compare/${baseTip}...${before.head}`,
            "--method",
            "GET",
          ], "Branch ancestry comparison is unavailable");
          compareTipToHead(headCompare, baseTip, before.head);
          const comparedCommits = extractCompareCommits(headCompare, before.head);
          // Recovery relies on both the worker publication and the full comparison.
          // A normal attribution challenge can instead follow a refreshed target.
          if (
            requireMatchingRange && (comparedCommits.length !== prCommits.length ||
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
            typeof comment.id !== "string" || !/^[A-Za-z0-9_=-]{1,200}$/.test(comment.id) ||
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
          baseBranch: before.baseBranch,
          baseTip,
          body: details.body,
          commits,
          comments,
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
  const { record } = await requireOwnedRun(runId, options);
  const key = issueKey(ref);
  const link = savedLink(record, ref.repo, ref.number);
  if (!tracksPullRequest(record, ref)) throw new Error("The pull request is outside this run");
  const read = await source.read(ref);
  if (issueKey(read.ref) !== key) throw new Error("The pull request target changed");
  // The judgment is bound to these facts, so the order of GitHub's list must not end it.
  const facts = { ...read, comments: read.comments.toSorted((a, b) => a.id < b.id ? -1 : 1) };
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
  return { runId, provenance, facts, signed, digest };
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
  const { record } = await requireOwnedRun(runId, options);
  const entries = Array.isArray(record.prAttributions)
    ? record.prAttributions.filter((entry: PrAssessment) =>
      entry?.key === issueKey(ref)
    ) as PrAssessment[]
    : [];
  if (entries.length !== 1 || entries[0].sessionId !== record.coordinator.sessionId) {
    throw new ContributorJudgmentError("A current contributor judgment is required");
  }
  const current = await challengePrAttribution(runId, ref, options, source);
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
  const contributors = [
    ...new Set(
      verifyJudgments(entries[0].contributors, current).map((item) => item.model),
    ),
  ];
  const original = current.signed.filter((item) => item.source === "body");
  return {
    contributors,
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

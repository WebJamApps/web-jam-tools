/** Bind the coordinator's contributor judgments to current PR commits and signed sources. */
import { stripFencedCodeBlocks } from "../fix-pr/review_findings.ts";
import { assessmentProvenance, requireOwnedRun } from "./authority.ts";
import { issueKey, type IssueRef } from "./discovery.ts";
import { invocationDigest } from "./invocation.ts";
import { modelIdentity } from "./model_identity.ts";
import { githubPullRequests } from "./pull_requests.ts";
import { type DirectorOptions, updateRun } from "./run.ts";

export interface PrAttributionFacts {
  ref: IssueRef;
  head: string;
  baseTip: string;
  body: string;
  commits: string[];
  comments: Array<{ id: string; body: string }>;
}
export interface PrAttributionSource {
  read(ref: IssueRef): Promise<PrAttributionFacts>;
  label(author: string): Promise<string>;
}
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
}

export function githubPrAttributionSource(): PrAttributionSource {
  const prs = githubPullRequests();
  return {
    async read(ref) {
      issueKey(ref);
      const before = await prs.read(ref.repo, ref.number);
      if (
        before.state !== "open" || before.draft ||
        before.headRepository?.toLowerCase() !== ref.repo.toLowerCase()
      ) throw new Error("The PR is draft, closed or forked");
      const baseTip = await prs.baseTip(ref.repo, before.baseBranch);
      const output = await new Deno.Command("gh", {
        args: [
          "pr",
          "view",
          String(ref.number),
          "--repo",
          ref.repo,
          "--json",
          "number,headRefOid,baseRefOid,body,commits,comments",
        ],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!output.success || output.stdout.length > 8 * 1024 * 1024) {
        throw new Error("PR attribution evidence is unavailable");
      }
      const data: unknown = JSON.parse(new TextDecoder().decode(output.stdout));
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("PR attribution evidence is malformed");
      }
      const details = data as Record<string, unknown>;
      if (
        details.number !== ref.number || details.headRefOid !== before.head ||
        details.baseRefOid !== baseTip || typeof details.body !== "string" ||
        !Array.isArray(details.commits) || !details.commits.length ||
        details.commits.length >= 100 || !Array.isArray(details.comments) ||
        details.comments.length >= 100
      ) throw new Error("PR attribution evidence is incomplete");
      const commits = details.commits.map((raw: unknown) => {
        if (
          !raw || typeof raw !== "object" ||
          typeof (raw as Record<string, unknown>).oid !== "string" ||
          !/^[a-f0-9]{40}$/i.test((raw as { oid: string }).oid)
        ) throw new Error("PR commit is malformed");
        return (raw as { oid: string }).oid;
      });
      if (new Set(commits).size !== commits.length || commits.at(-1) !== before.head) {
        throw new Error("PR commit range changed");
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
      const after = await prs.read(ref.repo, ref.number);
      if (
        JSON.stringify(after) !== JSON.stringify(before) ||
        await prs.baseTip(ref.repo, before.baseBranch) !== baseTip
      ) throw new Error("PR refs changed during attribution");
      return { ref, head: before.head, baseTip, body: details.body, commits, comments };
    },
    async label(author) {
      if (!/^(?:Codex|Claude Code|agy) — [^\r\n\0]+$/.test(author)) {
        throw new Error("Invalid signed author");
      }
      const script = new URL("../../scripts/create-draft-pr.sh", import.meta.url).pathname;
      const result = await new Deno.Command("bash", {
        args: [script, "--author-label", author],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output();
      if (!result.success || result.stdout.length > 1024) {
        throw new Error("The signed author is not on the roster");
      }
      const label = new TextDecoder().decode(result.stdout).trim();
      if (!modelIdentity(label)) throw new Error("The signed author label is unknown");
      return label;
    },
  };
}

function signature(body: string, kind: "Work" | "Fixed"): string | undefined {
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
  const covered = record.scope.kind === "prs"
    ? record.scope.repository.toLowerCase() === ref.repo.toLowerCase() &&
      record.pullRequests?.some((item) =>
        item.pullRequest.number === ref.number && item.pullRequest.state === "open"
      )
    : record.assignments.some((assignment) =>
      assignment.repository.toLowerCase() === ref.repo.toLowerCase() &&
      assignment.pullRequest?.number === ref.number
    );
  if (!covered) throw new Error("The pull request is outside this run");
  const facts = await source.read(ref);
  if (issueKey(facts.ref) !== key) throw new Error("The pull request target changed");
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
  const digest = await invocationDigest(JSON.stringify({ runId, provenance, facts, signed }));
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
  for (const raw of value) {
    if (
      !raw || typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).sort().join(",") !== "commit,model,source"
    ) throw new Error("A contributor judgment is malformed");
    const item = raw as ContributorJudgment;
    if (
      !challenge.facts.commits.includes(item.commit) || seen.has(item.commit) ||
      typeof item.model !== "string" || !modelIdentity(item.model) ||
      !challenge.signed.some((entry) =>
        entry.source === item.source && modelIdentity(entry.label) === modelIdentity(item.model)
      )
    ) throw new Error("A contributor judgment lacks a matching signed source");
    seen.add(item.commit);
  }
  return value as ContributorJudgment[];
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
    Object.keys(input).sort().join(",") !== "contributors,digest"
  ) throw new Error("A structured contributor judgment is required");
  const value = input as { digest?: unknown; contributors?: unknown };
  if (typeof value.digest !== "string" || !Array.isArray(value.contributors)) {
    throw new Error("A structured contributor judgment is required");
  }
  const challenge = await challengePrAttribution(runId, ref, options, source);
  if (
    challenge.digest !== value.digest ||
    value.contributors.length !== challenge.facts.commits.length
  ) throw new Error("PR attribution evidence changed or is incomplete");
  const contributors = verifyJudgments(value.contributors, challenge);
  const assessment: PrAssessment = {
    key: issueKey(ref),
    digest: challenge.digest,
    sessionId: challenge.provenance.sessionId,
    contributors,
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
): Promise<{ contributors: string[]; implementer?: string }> {
  const { record } = await requireOwnedRun(runId, options);
  const entries = Array.isArray(record.prAttributions)
    ? record.prAttributions.filter((entry: PrAssessment) =>
      entry?.key === issueKey(ref)
    ) as PrAssessment[]
    : [];
  if (entries.length !== 1 || entries[0].sessionId !== record.coordinator.sessionId) {
    throw new Error("A current contributor judgment is required");
  }
  const current = await challengePrAttribution(runId, ref, options, source);
  if (current.digest !== entries[0].digest || !Array.isArray(entries[0].contributors)) {
    throw new Error("PR attribution evidence changed");
  }
  const contributors = [
    ...new Set(verifyJudgments(entries[0].contributors, current).map((item) => item.model)),
  ];
  const original = current.signed.filter((item) => item.source === "body");
  return { contributors, ...(original.length === 1 ? { implementer: original[0].label } : {}) };
}

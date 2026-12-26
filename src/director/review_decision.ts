/** Fail-closed review decisions; callers must obtain fresh evidence before each handoff. */
import {
  newestReviewIsAmbiguous,
  selectCurrentReviewFindings,
  stripFencedCodeBlocks,
} from "../fix-pr/review_findings.ts";

export type ReviewDecision =
  | { kind: "blocked"; reason: string }
  | { kind: "review"; reason: string }
  | { kind: "fix-implementer"; reason: string }
  | { kind: "fix-small"; reason: string }
  | { kind: "ready"; reviewer: string };

export interface ReviewEvidence {
  /** Raw gh review/comment payload, including every page. */
  findings: unknown;
  head: string;
  reviewedHead: string;
  baseBranch?: string;
  reviewedBaseBranch?: string;
  baseTip: string;
  reviewedBaseTip: string;
  reviewer: string;
  /** Result of checking the reviewer against all contributors and the named-model rules. */
  independent: boolean | null;
  checks: "passed" | "failed" | "pending" | "unknown";
  mergeable: "clean" | "conflicting" | "unknown";
  /** Explicit substantive assessment; absent or false sends Suggestions to the implementer. */
  onlySmallSuggestions?: boolean;
}

export function signedReviewer(body: string): string | undefined {
  const lines = stripFencedCodeBlocks(body).trim().split(/\r?\n/);
  const signatures = lines.filter((line) => /^🤖 Reviewed by /u.test(line));
  if (signatures.length !== 1 || signatures[0] !== lines.at(-1)) return undefined;
  const match = /^🤖 Reviewed by (\S.+ — \S.+)$/u.exec(signatures[0]);
  return match?.[1];
}

function section(body: string, name: string): string | undefined {
  const lines = body.split(/\r?\n/);
  const indexes = lines.flatMap((line, index) => line.trim() === name ? [index] : []);
  if (indexes.length !== 1) return undefined;
  const start = indexes[0] + 1;
  let end = start;
  while (
    end < lines.length && !/^#{1,3} /.test(lines[end]) && !/^🤖 Reviewed by /u.test(lines[end])
  ) end++;
  return lines.slice(start, end).join("\n").trim();
}

/** No approval, reviewer, check or findings read is inferred from an absent value. */
export function decideReview(evidence: ReviewEvidence): ReviewDecision {
  if (!evidence || !evidence.head || !evidence.baseTip) {
    return { kind: "blocked", reason: "Branch evidence is unreadable" };
  }
  let findings: ReturnType<typeof selectCurrentReviewFindings>;
  try {
    findings = selectCurrentReviewFindings(evidence.findings);
  } catch {
    return { kind: "blocked", reason: "Current findings are unreadable" };
  }
  if (
    !["passed", "failed"].includes(evidence.checks) ||
    !["clean", "conflicting"].includes(evidence.mergeable)
  ) {
    return { kind: "blocked", reason: "Checks or mergeability are unreadable or pending" };
  }
  if (evidence.checks === "failed" || evidence.mergeable === "conflicting") {
    return { kind: "fix-implementer", reason: "Checks fail or the branch conflicts" };
  }
  if (!findings.length) return { kind: "review", reason: "No current signed review" };
  if (
    evidence.head !== evidence.reviewedHead || evidence.baseTip !== evidence.reviewedBaseTip ||
    ((evidence.baseBranch !== undefined || evidence.reviewedBaseBranch !== undefined) &&
      (!evidence.baseBranch || evidence.baseBranch !== evidence.reviewedBaseBranch))
  ) {
    return { kind: "review", reason: "The reviewed head or base has changed" };
  }
  if (newestReviewIsAmbiguous((evidence.findings as { reviews: unknown[] }).reviews)) {
    return { kind: "blocked", reason: "The newest reviews have the same time and disagree" };
  }
  if (
    !evidence.reviewer || evidence.independent !== true ||
    findings.some((item) => signedReviewer(item.body) !== evidence.reviewer)
  ) {
    return { kind: "blocked", reason: "The reviewer signature or independence is unverified" };
  }
  let mustFix = false;
  let suggestion = false;
  for (const finding of findings) {
    const body = stripFencedCodeBlocks(finding.body);
    const verdicts = [...body.matchAll(/^\*\*(✅ Approved|🛑 Changes Requested)\*\*\s*$/gmu)];
    if (verdicts.length !== 1) {
      return { kind: "blocked", reason: "The review verdict is unreadable" };
    }
    const redSection = section(body, "### 🛑 Must Fix Items");
    const yellowSection = section(body, "### 🟡 Suggestions");
    const red = redSection !== undefined && /^- 🛑 \S/mu.test(redSection);
    const yellow = yellowSection !== undefined && /^- 🟡 \S/mu.test(yellowSection);
    const redCount = (body.match(/^- 🛑 /gmu) ?? []).length;
    const yellowCount = (body.match(/^- 🟡 /gmu) ?? []).length;
    if (
      redCount !== (redSection?.match(/^- 🛑 /gmu) ?? []).length ||
      yellowCount !== (yellowSection?.match(/^- 🟡 /gmu) ?? []).length
    ) {
      return { kind: "blocked", reason: "Finding sections are unreadable" };
    }
    if (verdicts[0][1] === "🛑 Changes Requested" && !red) {
      return { kind: "blocked", reason: "Must Fix findings are unreadable" };
    }
    if (verdicts[0][1] === "✅ Approved" && red) {
      return { kind: "blocked", reason: "The review verdict contradicts its findings" };
    }
    mustFix ||= red;
    suggestion ||= yellow;
    if (finding.source === "review") {
      if (
        verdicts[0][1] === "✅ Approved" &&
        (section(body, "### Must Fix Items") !== "✅ None" || redSection !== undefined)
      ) {
        return { kind: "blocked", reason: "Must Fix findings are unreadable" };
      }
      if (
        (!yellow && section(body, "### Suggestions") !== "✅ None") ||
        (yellow && section(body, "### Suggestions") !== undefined)
      ) {
        return { kind: "blocked", reason: "Suggestions are unreadable" };
      }
      const checklist = section(body, "### Checklist Verification");
      const rows = checklist?.split("\n").filter((line) => line.startsWith("- ")) ?? [];
      if (
        !rows.length || rows.some((line) => !/[✅🛑🟡🔵]/u.test(line)) ||
        (section(body, "### Nits") === undefined && section(body, "### 🔵 Nits") === undefined)
      ) {
        return { kind: "blocked", reason: "Review sections are incomplete" };
      }
      if (rows.some((line) => line.includes("🛑")) && !red) {
        return { kind: "blocked", reason: "The checklist contradicts the Must Fix findings" };
      }
      if (rows.some((line) => line.includes("🟡")) && !yellow) {
        return { kind: "blocked", reason: "The checklist contradicts the Suggestions" };
      }
    } else if (!red && !yellow) {
      return { kind: "blocked", reason: "Review follow-up findings are unreadable" };
    }
  }
  if (mustFix) return { kind: "fix-implementer", reason: "Must Fix findings remain" };
  if (suggestion) {
    return evidence.onlySmallSuggestions === true
      ? { kind: "fix-small", reason: "Only small Suggestions remain" }
      : { kind: "fix-implementer", reason: "Suggestions need implementer assessment" };
  }
  return { kind: "ready", reviewer: evidence.reviewer };
}

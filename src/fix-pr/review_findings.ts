/**
 * Selector and formatter for current `/fix-pr` automated review findings (web-jam-tools#2024).
 *
 * Collects the newest automated review (`## PR Review Summary` outside fenced code blocks)
 * together with every newer or simultaneous automated review follow-up PR comment
 * (`## PR Review Summary` + standalone `🤖 Reviewed by <tool> — <model>` outside fenced code
 * blocks), failing closed on malformed payloads or missing/unparseable timestamps.
 *
 * Design: ~/Dropbox/web-jam-llms/Token_Savings/fix-pr-design-2026-10-10.md,
 * "Reading current review findings".
 */

/** Raw GitHub pull request review entry returned by `gh pr view --json reviews,comments`. */
export interface RawReviewEntry {
  body?: unknown;
  submittedAt?: unknown;
}

/** Raw GitHub pull request comment entry returned by `gh pr view --json reviews,comments`. */
export interface RawCommentEntry {
  body?: unknown;
  createdAt?: unknown;
}

/** A selected automated review or automated review follow-up comment in chronological order. */
export interface SelectedReviewFinding {
  source: "review" | "comment";
  timestamp: string;
  body: string;
}

const SUMMARY_HEADING_RE = /^## PR Review Summary[ \t]*$/im;
const REVIEWER_SIGNATURE_RE = /^🤖 Reviewed by \S.*? — \S.*?\s*$/mu;
const ISO_8601_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,})/;

/**
 * Strip backtick fenced code blocks (` ``` `) so quoted headings or signatures inside
 * examples do not match as live automated review posts.
 */
export function stripFencedCodeBlocks(body: string): string {
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  let activeFenceLen = 0;

  for (const line of lines) {
    if (activeFenceLen === 0) {
      const open = FENCE_OPEN_RE.exec(line);
      if (open) {
        activeFenceLen = open[1].length;
        continue;
      }
      kept.push(line);
      continue;
    }

    const trimmed = line.trim();
    if (trimmed.length >= activeFenceLen && /^[`]+$/.test(trimmed)) {
      activeFenceLen = 0;
    }
  }

  return kept.join("\n");
}

/**
 * The time that an ISO-8601 timestamp names, or undefined. `Date.parse` turns February 30 into
 * March 2, so the date and time as written must come back unchanged.
 */
export function isoTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !ISO_8601_RE.test(raw)) return undefined;
  const ms = Date.parse(raw), written = raw.slice(0, 19), local = Date.parse(`${written}Z`);
  return Number.isFinite(ms) && Number.isFinite(local) &&
      new Date(local).toISOString().slice(0, 19) === written
    ? ms
    : undefined;
}

function parseIsoTimestampMs(raw: unknown, label: string): { timestamp: string; ms: number } {
  if (typeof raw !== "string" || !ISO_8601_RE.test(raw)) {
    throw new Error(`Invalid or missing ${label} ISO-8601 timestamp: ${JSON.stringify(raw)}`);
  }
  const ms = isoTimestampMs(raw);
  if (ms === undefined) {
    throw new Error(`Unparseable ${label} ISO-8601 timestamp: ${JSON.stringify(raw)}`);
  }
  return { timestamp: raw, ms };
}

function isAutomatedReviewBody(body: string): boolean {
  return SUMMARY_HEADING_RE.test(stripFencedCodeBlocks(body));
}

/** A complete automated review signature outside quoted code. */
export function isSignedReviewBody(body: string): boolean {
  const stripped = stripFencedCodeBlocks(body);
  return SUMMARY_HEADING_RE.test(stripped) && REVIEWER_SIGNATURE_RE.test(stripped);
}

function isAutomatedReviewCommentBody(body: string): boolean {
  const stripped = stripFencedCodeBlocks(body);
  return SUMMARY_HEADING_RE.test(stripped) && REVIEWER_SIGNATURE_RE.test(stripped);
}

/** Every automated review with its exact time. */
function automatedReviews(
  entries: readonly unknown[],
): Array<{ ms: number; timestamp: string; body: string }> {
  return entries.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const { body, submittedAt } = entry as RawReviewEntry;
    if (typeof body !== "string" || !isAutomatedReviewBody(body)) return [];
    return [{ ...parseIsoTimestampMs(submittedAt, "review submittedAt"), body }];
  });
}

/**
 * Whether the newest automated reviews have the same time and different text. Only the order of the
 * list picks one then, and GitHub does not promise that order.
 */
export function newestReviewIsAmbiguous(reviews: readonly unknown[]): boolean {
  const found = automatedReviews(reviews);
  const newest = found.reduce((latest, { ms }) => Math.max(latest, ms), -Infinity);
  return new Set(found.filter(({ ms }) => ms === newest).map(({ body }) => body)).size > 1;
}

/**
 * Select the newest automated review and all automated review follow-up comments with
 * `createdAt >= newestReview.submittedAt` (or all matching comments if no review exists yet).
 */
export function selectCurrentReviewFindings(payload: unknown): SelectedReviewFinding[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Malformed gh pr view payload: expected a JSON object");
  }
  const obj = payload as Record<string, unknown>;
  if (!Array.isArray(obj.reviews) || !Array.isArray(obj.comments)) {
    throw new Error("Malformed gh pr view payload: expected reviews and comments arrays");
  }

  let newestReview: { ms: number; timestamp: string; body: string } | null = null;
  for (const review of automatedReviews(obj.reviews)) {
    if (!newestReview || review.ms >= newestReview.ms) newestReview = review;
  }

  const matchedComments: Array<{ ms: number; index: number; timestamp: string; body: string }> = [];
  for (let i = 0; i < obj.comments.length; i++) {
    const entry = obj.comments[i];
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as RawCommentEntry;
    const body = typeof raw.body === "string" ? raw.body : "";
    if (!isAutomatedReviewCommentBody(body)) continue;
    const { timestamp, ms } = parseIsoTimestampMs(raw.createdAt, "comment createdAt");
    matchedComments.push({ ms, index: i, timestamp, body });
  }

  const filteredComments = newestReview
    ? matchedComments.filter((c) => c.ms >= newestReview.ms)
    : matchedComments;

  filteredComments.sort((a, b) => (a.ms !== b.ms ? a.ms - b.ms : a.index - b.index));

  const selected: SelectedReviewFinding[] = [];
  if (newestReview) {
    selected.push({
      source: "review",
      timestamp: newestReview.timestamp,
      body: newestReview.body,
    });
  }
  for (const comment of filteredComments) {
    selected.push({
      source: "comment",
      timestamp: comment.timestamp,
      body: comment.body,
    });
  }
  return selected;
}

/** Format selected automated review findings for Step 2 consumption. */
export function formatReviewFindings(findings: readonly SelectedReviewFinding[]): string {
  if (findings.length === 0) {
    return "No automated review findings found.";
  }
  return findings
    .map((item) => {
      const label = item.source === "review" ? "submittedAt" : "createdAt";
      return `--- [${item.source}] ${label}: ${item.timestamp} ---\n${item.body.trimEnd()}`;
    })
    .join("\n\n");
}

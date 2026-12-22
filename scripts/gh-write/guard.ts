/**
 * scripts/gh-write/guard.ts — web-jam-tools#685
 *
 * The form guards shared by all four `deno task` GitHub-write CLIs
 * (post-pr-review, post-pr-comment, post-issue-comment, edit-issue). Per the
 * design's boundary (§4 of
 * ~/Dropbox/web-jam-llms/Token_Savings/pr-review-self-posting-design-2026-08-22.md):
 * these guards check that a body is well-formed and safe to publish. They
 * never check whether its findings are correct — that stays the reviewing
 * model's job, never the transport's.
 */
import { probeRoster } from "../../hooks/lib/authored_by_footer.ts";
import { findBareWriteRefs } from "../../hooks/lib/detect_bare_issue_refs.ts";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";
import {
  isAgySession,
  isCodexSession,
  resolveSigningAuthor,
  type RunningModelOptions,
} from "../../src/shared/codex_running_model.ts";

export const REVIEW_SUMMARY_HEADER = "## PR Review Summary";

export interface GuardResult {
  ok: boolean;
  error?: string;
}

/** Checks the loaded body, including URL citations, before publishing. */
export function checkIssueCitations(body: string): GuardResult {
  const offenders = findBareWriteRefs(body);
  return offenders.length
    ? {
      ok: false,
      error: `refusing to post: bare issue/PR citation(s): ${
        offenders.join(", ")
      }. Use repo#number "title".`,
    }
    : { ok: true };
}

/** Refuses an empty body — an empty write is never intentional. */
export function checkNotEmpty(body: string): GuardResult {
  if (body.trim().length === 0) {
    return { ok: false, error: "refusing to post: body is empty" };
  }
  return { ok: true };
}

/**
 * Refuses a body carrying a credential-shaped literal — the guard is the
 * last checkpoint before the text is made public.
 */
export function checkNoCredentialLiteral(body: string): GuardResult {
  const match = findCredentialLiteral(body);
  if (match) {
    return {
      ok: false,
      error: `refusing to post: body contains a credential-shaped literal (${match}) — ` +
        "the guard is the last checkpoint before this text is public",
    };
  }
  return { ok: true };
}

/**
 * Refuses a review body with no "## PR Review Summary" header — a malformed
 * review is a failed run, not a post. Binds the review verb only (§4).
 */
export function checkReviewSummaryHeader(body: string): GuardResult {
  if (!body.includes(REVIEW_SUMMARY_HEADER)) {
    return {
      ok: false,
      error: `refusing to post: review body is missing the "${REVIEW_SUMMARY_HEADER}" ` +
        "header — a malformed review is a failed run, not a post",
    };
  }
  return { ok: true };
}

/**
 * A reviewer line stands alone on its own line: "🤖 Reviewed by <tool> — <model>",
 * with an em dash and one space on each side, and a non-empty tool and model.
 * web-jam-tools#1193.
 */
const REVIEWER_LINE = /^🤖 Reviewed by (\S.*?) — (\S.*?)\s*$/u;

/**
 * Checks whether a tool or model string is invalid: empty, an angle-bracket
 * placeholder (e.g. "<tool>" or "<model>"), or consisting solely of dash punctuation.
 */
function isInvalidToolOrModel(val: string): boolean {
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (/^<.*>$/.test(trimmed)) return true;
  if (/^[\s\p{Pd}]+$/u.test(trimmed)) return true;
  return false;
}

/**
 * Refuses a review body with no well-formed "🤖 Reviewed by <tool> — <model>"
 * line, so a posted review always says which agent and model wrote it. A
 * pure function of the body text: it has no way to fail on its own, so there
 * is no "cannot be determined" outcome. It checks the line is present and
 * well-formed on the last non-empty line — never that the named model is the
 * one really running.
 */
export function checkReviewerLine(body: string): GuardResult {
  const lines = body.trimEnd().split(/\r?\n/);
  const lastLine = lines[lines.length - 1] ?? "";
  const match = lastLine.match(REVIEWER_LINE);
  if (!match) {
    return {
      ok: false,
      error:
        'refusing to post: review body is missing the "🤖 Reviewed by <tool> — <model>" line — ' +
        "the reviewing model must name itself (the agent tool and the model actually running the review) on the last line.",
    };
  }
  const [, tool, model] = match;
  if (isInvalidToolOrModel(tool) || isInvalidToolOrModel(model)) {
    return {
      ok: false,
      error:
        'refusing to post: review body is missing the "🤖 Reviewed by <tool> — <model>" line — ' +
        "the reviewing model must name itself (the agent tool and the model actually running the review) on the last line.",
    };
  }
  return { ok: true };
}

/** The closing reviewer line and its author, once checkReviewerLine has accepted the body. */
export function closingReviewer(body: string): FooterAuthorEntry {
  const line = body.trimEnd().split(/\r?\n/).at(-1) ?? "";
  return { line, author: line.match(REVIEWED_BY_LINE)?.[1]?.trim() ?? "" };
}

/** Refuse signatures naming a model the author roster does not hold (web-jam-tools#1200). */
export async function checkSignersOnRoster(
  entries: FooterAuthorEntry[],
  runCmd: RunCmd,
  scriptPath?: string,
): Promise<GuardResult> {
  for (const { line, author } of entries) {
    // The probe call and its three-outcome classification live in one place.
    const probe = await probeRoster(author, runCmd, scriptPath);
    if (probe.outcome === "not-on-roster") {
      const reason = `footer line '${line}' names a model not on the author roster.`;
      return { ok: false, error: `refusing to post: ${reason}\n${probe.rosterMessage}` };
    }
    if (probe.outcome === "could-not-run") {
      return { ok: false, error: `refusing to post: ${probe.message}` };
    }
  }
  return { ok: true };
}

export interface FooterAuthorEntry {
  line: string;
  author: string;
}

const WORK_BY_LINE = /^\s*🤖 Work by(?:\s+(.*))?$/u;
const REVIEWED_BY_LINE = /^\s*🤖 Reviewed by(?:\s+(.*))?$/u;
const FIXED_BY_LINE = /^\s*🤖 Fixed by(?:\s+(.*))?$/u;

/** Rewrite signing lines without changing any other text or line endings. */
export async function rewriteSigningLines(
  body: string,
  options: RunningModelOptions = {},
  closingReviewerOnly = false,
): Promise<string> {
  const lines = body.split(/(\r?\n)/);
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last--;
  const indices = lines.flatMap((line, index) => {
    const matched = closingReviewerOnly
      ? index === last && REVIEWED_BY_LINE.test(line)
      : WORK_BY_LINE.test(line) || REVIEWED_BY_LINE.test(line) || FIXED_BY_LINE.test(line);
    return matched ? [index] : [];
  });
  if (indices.length === 0) return body;
  const resolveLine = async (line: string) => {
    const typed = (line.match(WORK_BY_LINE) ?? line.match(REVIEWED_BY_LINE) ??
      line.match(FIXED_BY_LINE))?.[1]?.trim();
    const work = { ...options.work, fix: FIXED_BY_LINE.test(line) };
    return { typed, author: await resolveSigningAuthor(typed, { ...options, work }) };
  };
  const { typed, author } = await resolveLine(lines[indices[0]]);
  const codex = isCodexSession(options);
  if (!codex && !isAgySession(options) && author === typed) {
    // Typed names stay as written, so every one of them must pass on its own.
    for (const index of indices.slice(1)) {
      const other = await resolveLine(lines[index]);
      if (other.author !== other.typed) {
        throw new Error(`Refusing to sign: '${typed}' and '${other.typed}' name different tools`);
      }
    }
    return body;
  }
  for (const index of indices) {
    // The push path already verified a Codex fix's parent/helper ancestry.
    // Reposting must not replace its permitted helper with the parent.
    if (codex && FIXED_BY_LINE.test(lines[index])) continue;
    const prefix = lines[index].match(/^\s*/u)?.[0] ?? "";
    const kind = WORK_BY_LINE.test(lines[index])
      ? "Work"
      : FIXED_BY_LINE.test(lines[index])
      ? "Fixed"
      : "Reviewed";
    lines[index] = `${prefix}🤖 ${kind} by ${author}`;
  }
  return lines.join("");
}

/**
 * Every check a pull request comment must pass, with its signing lines written out. The push
 * command runs this too, so nothing it accepts is refused only after the push has landed.
 */
export async function checkedComment(
  original: string,
  signing: RunningModelOptions,
  runCmd: RunCmd,
  scriptPath?: string,
): Promise<string> {
  const body = await rewriteSigningLines(original, signing);
  // A body carrying the review header is a Step 4 follow-up review; any other
  // comment (e.g. a "Fixed by" note) is posted exactly as before.
  const isReview = body.includes(REVIEW_SUMMARY_HEADER);
  const form = runFormGuards(body, { requireReviewerLine: isReview });
  if (!form.ok) throw new Error(form.error);
  // --- Author roster check for Work-by footers and a follow-up review's reviewer line ---
  const signers = extractFooterEntries(body);
  if (isReview) signers.push(closingReviewer(body));
  const roster = await checkSignersOnRoster(signers, runCmd, scriptPath);
  if (!roster.ok) throw new Error(roster.error);
  return body;
}

/**
 * Extracts all "🤖 Work by" footer lines and their author strings from a comment body.
 *
 * Matching is by line start only, after any leading whitespace:
 * - A line whose first non-space characters are `🤖 Work by` is matched.
 * - Footers quoted in inline backticks or blockquotes do not start the line with `🤖`,
 *   so they are not extracted.
 * - Footers inside a fenced code block start the line with `🤖`, so they are extracted.
 * - A line that is solely `🤖 Work by` (or followed only by whitespace) has an empty author string `""`.
 * - The author string is not required to contain an em dash.
 *
 * web-jam-tools#1200
 */
export function extractFooterEntries(body: string): FooterAuthorEntry[] {
  const entries: FooterAuthorEntry[] = [];
  const lines = body.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(WORK_BY_LINE);
    if (match) {
      entries.push({
        line,
        author: (match[1] ?? "").trim(),
      });
    }
  }
  return entries;
}

/**
 * Extracts the author strings from all "🤖 Work by" footer lines in a comment body.
 *
 * web-jam-tools#1200
 */
export function extractFooterAuthors(body: string): string[] {
  return extractFooterEntries(body).map((entry) => entry.author);
}

export interface FormGuardOptions {
  /** Only true for the review verb — the header check binds it alone. */
  requireReviewHeader?: boolean;
  /** True for the review verb and for a comment carrying the review header. */
  requireReviewerLine?: boolean;
}

/** Runs the guards that bind every verb, then any verb-specific ones. */
export function runFormGuards(body: string, opts: FormGuardOptions = {}): GuardResult {
  const notEmpty = checkNotEmpty(body);
  if (!notEmpty.ok) return notEmpty;

  const noCredential = checkNoCredentialLiteral(body);
  if (!noCredential.ok) return noCredential;

  const citations = checkIssueCitations(body);
  if (!citations.ok) return citations;

  if (opts.requireReviewHeader) {
    const hasHeader = checkReviewSummaryHeader(body);
    if (!hasHeader.ok) return hasHeader;
  }

  if (opts.requireReviewerLine) {
    const hasReviewer = checkReviewerLine(body);
    if (!hasReviewer.ok) return hasReviewer;
  }

  return { ok: true };
}

export interface RunCmd {
  (cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

export interface AlreadyReviewedResult {
  skip: boolean;
  reason?: string;
  /**
   * True when a caller-supplied `--head-sha` was checked against the PR's
   * live head and the two disagree — the review was composed against a
   * commit the branch has since moved past (e.g. a force-push mid-review).
   * `skip` is always false alongside `stale: true`: this is a refusal, not
   * a silent no-op — the caller must exit non-zero and post nothing.
   */
  stale?: boolean;
}

/**
 * A PR that already carries an automated review at the current head SHA is
 * SKIPPED, not double-posted — re-running a dispatch must not double-post
 * (§4). Mirrors the "Already-Reviewed Check" in skills/pr-review/SKILL.md
 * Step 1, so the guard and the skill agree on what counts as "already
 * reviewed".
 *
 * When `callerHeadSha` is supplied (the head SHA the caller's findings were
 * actually derived from — web-jam-tools#825), it is checked against the
 * PR's live head SHA first, ahead of the already-reviewed comparison. GitHub
 * stamps a posted review with whatever head is current *at post time*, not
 * the head the findings were composed against — so a force-push landing
 * between composing the review and posting it can make a stale review look
 * current, silently occupying the already-reviewed slot and blocking the
 * corrected re-review. A SHA mismatch here is refused outright rather than
 * posted: refusing is recoverable (re-run the review against the new head),
 * posting a review stamped onto the wrong commit is not. Omitting
 * `callerHeadSha` leaves this check out entirely — behaviour is then
 * byte-identical to before web-jam-tools#825.
 *
 * Fails OPEN (never skips, never refuses) when the check itself is
 * inconclusive — an ambiguous state must never silently swallow a real
 * review post.
 */
export async function isAlreadyReviewedAtHeadSha(
  repo: string,
  prNumber: number,
  runCmd: RunCmd,
  callerHeadSha?: string,
): Promise<AlreadyReviewedResult> {
  const { code, stdout } = await runCmd([
    "gh",
    "pr",
    "view",
    String(prNumber),
    "--repo",
    repo,
    "--json",
    "reviews,commits",
    "--jq",
    '{last_review_sha: (.reviews | map(select((.body // "") | test("(?i)## PR Review Summary"))) | last | .commit.oid), head_sha: (.commits | last | .oid)}',
  ]);

  if (code !== 0) {
    return { skip: false };
  }

  try {
    const parsed = JSON.parse(stdout);
    const headSha = typeof parsed.head_sha === "string" ? parsed.head_sha : undefined;

    if (callerHeadSha && headSha && callerHeadSha !== headSha) {
      return {
        skip: false,
        stale: true,
        reason: `refusing to post: review was composed against head SHA ${callerHeadSha}, ` +
          `but the PR's current head is ${headSha} — the branch moved (e.g. a force-push) ` +
          "since the review was written. Re-run the review against the new head and post again.",
      };
    }

    if (
      typeof parsed.last_review_sha === "string" &&
      headSha !== undefined &&
      parsed.last_review_sha === headSha
    ) {
      return { skip: true, reason: `already reviewed at head SHA ${headSha}` };
    }
  } catch {
    // Unparseable — inconclusive, do not block the post.
  }

  return { skip: false };
}

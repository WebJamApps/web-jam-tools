/**
 * scripts/gh-write/guard.ts — web-jam-tools#685
 *
 * The form guards shared by all four `deno task` GitHub-write CLIs
 * (post-pr-review, post-pr-comment, post-issue-comment, edit-issue). Per the
 * design's boundary (§4 of
 * publications/pr-review-2.14.0.md):
 * these guards check that a body is well-formed and safe to publish. They
 * never check whether its findings are correct — that stays the reviewing
 * model's job, never the transport's.
 */
import { probeRoster } from "../../hooks/lib/authored_by_footer.ts";
import { findBareWriteRefs } from "../../hooks/lib/detect_bare_issue_refs.ts";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";
import { markdownContentLines } from "../../src/shared/markdown_lines.ts";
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

/** A non-blank line a reader sees outside fenced code blocks and HTML comments. */
interface VisibleLine {
  lineNum: number;
  /** The line as written, without comments or trailing spaces. */
  text: string;
  /** False inside a quotation, and when indented far enough to be code. */
  canBeForm: boolean;
  /** Whether an earlier list item holds the line, as it holds a nested bullet. */
  nested: boolean;
}

function visibleLines(body: string): VisibleLine[] {
  const visible: VisibleLine[] = [];
  for (const line of markdownContentLines(body.split(/\r?\n/))) {
    const text = line.line.replace(/<!--.*?-->/g, "").trimEnd();
    if (line.fenced || line.commented || !text) continue;
    const canBeForm = line.quoteDepth === 0 && line.indent < 4;
    visible.push({ lineNum: line.lineNum, text, canBeForm, nested: line.inListItem });
  }
  return visible;
}

/** The heading a line shows, spaced as the form writes it, or undefined for any other line. */
function headingOf(line: VisibleLine | undefined): string | undefined {
  const text = line?.canBeForm ? line.text.trimStart() : "";
  if (!/^#{1,6}(?:\s|$)/.test(text)) return undefined;
  return text.replace(/\s+#+$/, "").replace(/\s+/g, " ");
}

/**
 * Whether a body is a review: it shows the "## PR Review Summary" heading,
 * however spaced or capitalized. A body that only quotes the heading, in a code
 * example, a quotation or a sentence, is not one.
 */
export function carriesReviewHeading(body: string): boolean {
  const wanted = REVIEW_SUMMARY_HEADER.toLowerCase();
  return visibleLines(body).some((line) => headingOf(line)?.toLowerCase() === wanted);
}

/**
 * Refuses a review body with no "## PR Review Summary" header — a malformed
 * review is a failed run, not a post. Binds the review verb only (§4).
 */
export function checkReviewSummaryHeader(body: string): GuardResult {
  if (!carriesReviewHeading(body)) {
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
 * is no "cannot be determined" outcome. It checks the raw final non-empty line
 * against the same signature grammar the signer uses while verifying it is
 * visible (outside code blocks and HTML comments) — never that the named model
 * is the one really running.
 */
export function checkReviewerLine(body: string): GuardResult {
  const lines = body.trimEnd().split(/\r?\n/);
  const rawLast = lines[lines.length - 1] ?? "";
  const last = visibleLines(body).at(-1);
  const match = last?.lineNum === lines.length && rawLast.trimEnd() === last.text
    ? rawLast.match(REVIEWER_LINE)
    : null;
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
    return { typed, author: await resolveSigningAuthor(typed, options) };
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
  // A body carrying the review heading is a Step 4 follow-up review; any other
  // comment (e.g. a "Fixed by" note, or one quoting the heading in an example)
  // is posted exactly as before.
  const isReview = carriesReviewHeading(body);
  const form = runFormGuards(body, {
    requireReviewerLine: isReview,
    ...(isReview ? { reviewForm: "follow-up" as const } : {}),
  });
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

/**
 * The colored-icon review form ("Review post form" in the design above,
 * web-jam-tools#2153). It checks structure only — headings, the verdict line,
 * icons and section order — never whether a finding is right.
 */
export type ReviewFormMode = "review" | "follow-up";

const APPROVED = "**✅ Approved**";
const CHANGES_REQUESTED = "**🛑 Changes Requested**";
const MUST_FIX_RED = "### 🛑 Must Fix Items";
const MUST_FIX_NONE = "### Must Fix Items";
const CHANGES_SINCE = "### Changes Since Last Review";
const CHECKLIST = "### Checklist Verification";
const SUGGESTIONS_ICON = "### 🟡 Suggestions";
const SUGGESTIONS_NONE = "### Suggestions";
const NITS_ICON = "### 🔵 Nits";
const NITS_NONE = "### Nits";
const CHECKLIST_ROW = /^- \*\*[^*]+\*\*: (?:✅|🛑|🟡)(?:\s|$)/u;
/** A list bullet with any of Markdown's three markers. */
const ANY_BULLET = /^[-*+]\s/;
/** A bullet written as a check: a bold label and a colon. */
const LABELED_BULLET = /^[-*+]\s+\*\*[^*]+\*\*:/;
/** The headings of each part of the form. A review shows one from a part, once. */
const FORM_PARTS = [
  [REVIEW_SUMMARY_HEADER],
  [MUST_FIX_RED, MUST_FIX_NONE],
  [CHANGES_SINCE],
  [CHECKLIST],
  [SUGGESTIONS_ICON, SUGGESTIONS_NONE],
  [NITS_ICON, NITS_NONE],
];

interface FormSection {
  heading: string;
  /** The lines under the heading that can be form, without leading spaces. */
  lines: { text: string; nested: boolean }[];
}

interface ParsedForm {
  verdict: string;
  firstAfterVerdict: string | undefined;
  sections: FormSection[];
}

/** The first heading that repeats a part of the form, or adds its other version. */
function repeatedPart(headings: string[]): string | undefined {
  for (const part of FORM_PARTS) {
    const [first, second] = headings.filter((heading) => part.includes(heading));
    if (second === undefined) continue;
    return second === first
      ? `"${first}" must appear only once`
      : `"${second}" cannot appear with "${first}"`;
  }
  return undefined;
}

/** Exact summary heading accepted by review readers and the duplicate check. */
const CANONICAL_REVIEW_HEADING = /^## PR Review Summary[ \t]*$/;

function parseReviewForm(body: string): ParsedForm | string {
  // The closing reviewer line is checked on its own.
  const rawLines = body.trimEnd().split(/\r?\n/);
  const lines = visibleLines(body).slice(0, -1);
  const start = lines.findIndex((line) => headingOf(line) === REVIEW_SUMMARY_HEADER);
  if (start < 0) return `missing a standalone "${REVIEW_SUMMARY_HEADER}" heading`;
  const rawHeading = rawLines[lines[start].lineNum - 1] ?? "";
  if (!CANONICAL_REVIEW_HEADING.test(rawHeading)) {
    return `the "${REVIEW_SUMMARY_HEADER}" heading must be written exactly as ` +
      `"${REVIEW_SUMMARY_HEADER}" (found "${rawHeading}")`;
  }
  const early = lines.slice(0, start).map(headingOf).find((heading) =>
    heading !== undefined && FORM_PARTS.some((part) => part.includes(heading))
  );
  if (early) return `"${early}" must come after "${REVIEW_SUMMARY_HEADER}"`;
  const rest = lines.slice(start + 1);
  const verdict = rest[0]?.text ?? "";
  if (verdict !== APPROVED && verdict !== CHANGES_REQUESTED) {
    return `the line after "${REVIEW_SUMMARY_HEADER}" must be exactly "${APPROVED}" or ` +
      `"${CHANGES_REQUESTED}" (found "${verdict}")`;
  }
  const sections: FormSection[] = [];
  for (const line of rest.slice(1)) {
    const heading = headingOf(line);
    if (heading && /^#{1,3} /.test(heading)) sections.push({ heading, lines: [] });
    else if (line.canBeForm) {
      sections.at(-1)?.lines.push({ text: line.text.trimStart(), nested: line.nested });
    }
  }
  return { verdict, firstAfterVerdict: headingOf(rest[1]), sections };
}

const findSection = (form: ParsedForm, heading: string) =>
  form.sections.findIndex((section) => section.heading === heading);

/** The lines of one section that can be form, without quotations, code or comments. */
export function reviewSection(body: string, heading: string): string[] {
  const form = parseReviewForm(body);
  if (typeof form === "string") return [];
  return form.sections[findSection(form, heading)]?.lines.map((line) => line.text) ?? [];
}

/** A finding section must exist and carry at least one top-level icon bullet. */
function needBullet(form: ParsedForm, heading: string, bullet: string): string | undefined {
  const index = findSection(form, heading);
  if (index < 0) return `missing "${heading}"`;
  return form.sections[index].lines.some((line) => !line.nested && line.text.startsWith(bullet))
    ? undefined
    : `"${heading}" needs at least one "${bullet}" bullet line`;
}

/** A plain section with nothing to report must say "✅ None". */
function needNone(form: ParsedForm, heading: string): string | undefined {
  const index = findSection(form, heading);
  if (index < 0) return `missing "${heading}" with "✅ None"`;
  // A comment inside a paragraph can run over several of its lines.
  const text = form.sections[index].lines.map((line) => line.text).join("\n");
  return text.replace(/<!--[\s\S]*?-->/g, "").includes("✅ None")
    ? undefined
    : `"${heading}" must contain "✅ None"`;
}

/** The icon heading needs a bullet; the plain heading says "✅ None". */
function needBulletOrNone(
  form: ParsedForm,
  iconHeading: string,
  bullet: string,
  noneHeading: string,
): string | undefined {
  if (findSection(form, iconHeading) >= 0) return needBullet(form, iconHeading, bullet);
  return findSection(form, noneHeading) >= 0
    ? needNone(form, noneHeading)
    : `missing "${iconHeading}" or "${noneHeading}"`;
}

function checkMustFix(form: ParsedForm): string | undefined {
  if (form.verdict === CHANGES_REQUESTED) {
    if (form.firstAfterVerdict !== MUST_FIX_RED) {
      return `"${MUST_FIX_RED}" must come right after "${CHANGES_REQUESTED}" with nothing between`;
    }
    return needBullet(form, MUST_FIX_RED, "- 🛑 ");
  }
  if (findSection(form, MUST_FIX_RED) >= 0) {
    return `"${MUST_FIX_RED}" is not allowed with "${APPROVED}"`;
  }
  return needNone(form, MUST_FIX_NONE);
}

function checkSectionOrder(form: ParsedForm): string | undefined {
  const changes = findSection(form, CHANGES_SINCE);
  const mustFix = Math.max(findSection(form, MUST_FIX_RED), findSection(form, MUST_FIX_NONE));
  return changes >= 0 && changes < mustFix
    ? `"${CHANGES_SINCE}" must come after the Must Fix section`
    : undefined;
}

/**
 * Every top-level bullet of the checklist is a row. A nested bullet may be plain
 * detail about its row, unless it is written as a check of its own.
 */
function checkChecklist(form: ParsedForm): string | undefined {
  const index = findSection(form, CHECKLIST);
  if (index < 0) return `missing "${CHECKLIST}"`;
  const bad = form.sections[index].lines.find(({ text, nested }) =>
    (nested ? LABELED_BULLET : ANY_BULLET).test(text) && !CHECKLIST_ROW.test(text)
  );
  return bad === undefined
    ? undefined
    : `checklist row "${bad.text}" needs ✅, 🛑 or 🟡 right after its bold label and colon, ` +
      'as in "- **Scope**: ✅ "';
}

function checkNitsLast(form: ParsedForm): string | undefined {
  const missing = needBulletOrNone(form, NITS_ICON, "- 🔵 ", NITS_NONE);
  if (missing) return missing;
  const last = form.sections.at(-1)?.heading;
  return last === NITS_ICON || last === NITS_NONE
    ? undefined
    : "the Nits section must be the last section before the reviewer line";
}

function reviewFormProblem(form: ParsedForm): string | undefined {
  const checks = [
    checkMustFix,
    checkSectionOrder,
    checkChecklist,
    (f: ParsedForm) => needBulletOrNone(f, SUGGESTIONS_ICON, "- 🟡 ", SUGGESTIONS_NONE),
    checkNitsLast,
  ];
  for (const check of checks) {
    const problem = check(form);
    if (problem) return problem;
  }
  return undefined;
}

function followUpFormProblem(form: ParsedForm): string | undefined {
  const forbidden = [CHECKLIST, NITS_ICON, NITS_NONE].find((h) => findSection(form, h) >= 0);
  if (forbidden) return `a CircleCI follow-up must not carry "${forbidden}"`;
  if (form.verdict === CHANGES_REQUESTED) return needBullet(form, MUST_FIX_RED, "- 🛑 ");
  if (findSection(form, MUST_FIX_RED) >= 0) {
    return `"${MUST_FIX_RED}" is not allowed with "${APPROVED}"`;
  }
  return needBullet(form, SUGGESTIONS_ICON, "- 🟡 ");
}

/**
 * Refuses a review body that breaks the colored-icon form: "review" for
 * post-pr-review, "follow-up" for a post-pr-comment body carrying the header.
 */
export function checkReviewForm(body: string, mode: ReviewFormMode): GuardResult {
  const reviewer = checkReviewerLine(body);
  if (!reviewer.ok) return reviewer;
  const form = parseReviewForm(body);
  const problem = typeof form === "string"
    ? form
    : (mode === "review" ? reviewFormProblem(form) : followUpFormProblem(form)) ??
      repeatedPart([REVIEW_SUMMARY_HEADER, ...form.sections.map((section) => section.heading)]);
  return problem ? { ok: false, error: `refusing to post: review form: ${problem}` } : { ok: true };
}

export interface FormGuardOptions {
  /** Only true for the review verb — the header check binds it alone. */
  requireReviewHeader?: boolean;
  /** True for the review verb and for a comment carrying the review header. */
  requireReviewerLine?: boolean;
  /** The colored-icon form to enforce: "review" or a Step 4 "follow-up". */
  reviewForm?: ReviewFormMode;
}

/**
 * Reads a body file for a posting command. An unreadable file is a refusal
 * with a clear message, raised before anything reaches `gh`.
 */
export async function readBodyFile(
  deps: { readFileText: (path: string) => Promise<string> },
  path: string,
): Promise<string> {
  try {
    return await deps.readFileText(path);
  } catch (error) {
    throw new Error(
      `refusing to post: cannot read body file ${path}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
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

  if (opts.reviewForm) {
    const form = checkReviewForm(body, opts.reviewForm);
    if (!form.ok) return form;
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

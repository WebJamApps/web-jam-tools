// src/design-issue/lint_doc.ts
// Linter for design documents checking against skill body rules (web-jam-tools#742).

import { parseArgs } from "@std/cli/parse-args";
import * as path from "@std/path";
import { blankCapturedRuleBlocks, checkCopiedTextAcrossDesignDocs } from "./check_copies.ts";
import { expandHome } from "./gate1.ts";
import { loadGate1Record, type PremiseRow } from "./gate1_record.ts";
import { checkImplementedInOverlaps } from "./implemented_in.ts";

export interface LintViolation {
  rule: string;
  message: string;
  line?: number;
  lineContent?: string;
}

export interface LintDocResult {
  docPath: string;
  valid: boolean;
  violations: LintViolation[];
}

export interface LintDocOptions {
  docPath: string;
  json?: boolean;
}

/**
 * Options threaded through `lintDesignDoc` for injecting "today" in tests (web-jam-tools#1025).
 * Follows this repo's existing `xImpl` dependency-injection convention (see `screenshotImpl` /
 * `openBrowserImpl` in gate1.ts, `readTextFileImpl` in `resolveCanonicalDesignDoc`): a default
 * production implementation, overridable only by callers (i.e. tests) that pass one explicitly.
 * Production uses the real clock; Gate 1 samples it once for validation and presentation counts.
 */
export interface LintDesignDocOptions {
  nowImpl?: () => Date;
  premiseRows?: PremiseRow[];
  decisionRowCount?: number;
  stateDir?: string;
  dropboxDir?: string;
  designDocsRoot?: string;
  docDir?: string;
  realPathImpl?: (targetPath: string) => string;
  statImpl?: (targetPath: string) => Deno.FileInfo;
  checkReadableImpl?: (targetPath: string) => void;
}

/**
 * Converts a text heading into a URL-friendly slug.
 * Shared with `scripts/render_design_doc.ts` so link-anchor validation and HTML rendering
 * produce identical slugs.
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** A half-open character range `[start, end)` on a single line that is a mention (inline code
 * span or quoted text) rather than a use, and is therefore exempt from banned-phrase matching. */
interface ExemptRange {
  start: number;
  end: number;
  openLen?: number;
  closeLen?: number;
}

/**
 * True when the character at `idx` in `line` is preceded by an odd number of backslashes, i.e.
 * it is escaped (`\`` or `\"` or `\'`) and must not be treated as a delimiter.
 */
function isEscapedAt(line: string, idx: number): boolean {
  let backslashes = 0;
  let j = idx - 1;
  while (j >= 0 && line[j] === "\\") {
    backslashes++;
    j--;
  }
  return backslashes % 2 === 1;
}

const CURLY_DOUBLE_OPEN = String.fromCharCode(8220); // “
const CURLY_DOUBLE_CLOSE = String.fromCharCode(8221); // ”
const CURLY_SINGLE_OPEN = String.fromCharCode(8216); // ‘
const CURLY_SINGLE_CLOSE = String.fromCharCode(8217); // ’
const WORD_CHAR = /[A-Za-z0-9]/;

/**
 * Computes every mention-not-a-use range on a single (non-fenced-code-block) line in a single
 * left-to-right pass: inline code spans (backticks), straight double quotes, straight single
 * quotes, and typographic (curly) quotes.
 *
 * Scanning left-to-right in a single pass ensures that delimiters of different types nested inside
 * an established span (e.g. a double quote inside a single-quote span, or quotes inside a backtick
 * span) are consumed as literal span content rather than leaking into separate delimiter pairing
 * with unrelated trailing quotes on the line.
 *
 * Backtick code spans honor CommonMark's run-length delimiter rule: an opening run of N backticks
 * closes only at the next run of exactly N unescaped backticks.
 *
 * Straight single quotes (apostrophes) must be preceded by a non-word character (or line start) to
 * open and followed by a non-word character (or line end) to close, preventing mid-word apostrophes
 * (e.g. "it's", "skill's") from opening or closing spurious spans.
 *
 * Any unclosed delimiter fails closed, never exempting the rest of the line.
 */
function computeExemptRanges(line: string): ExemptRange[] {
  const ranges: ExemptRange[] = [];
  let i = 0;

  while (i < line.length) {
    if (isEscapedAt(line, i)) {
      i++;
      continue;
    }

    const ch = line[i];

    // 1. Backtick inline code span (CommonMark run-length rule)
    if (ch === "`") {
      let j = i;
      while (j < line.length && line[j] === "`") j++;
      const runLen = j - i;

      let closeStart: number | null = null;
      let k = j;
      while (k < line.length) {
        if (line[k] === "`" && !isEscapedAt(line, k)) {
          const crStart = k;
          while (k < line.length && line[k] === "`") k++;
          const crLen = k - crStart;
          if (crLen === runLen) {
            closeStart = crStart;
            break;
          }
        } else {
          k++;
        }
      }

      if (closeStart !== null) {
        ranges.push({
          start: i,
          end: closeStart + runLen,
          openLen: runLen,
          closeLen: runLen,
        });
        i = closeStart + runLen;
      } else {
        // Unclosed backtick run fails closed; advance past this run
        i = j;
      }
      continue;
    }

    // 2. Straight double quote
    if (ch === '"') {
      let closeIdx: number | null = null;
      for (let k = i + 1; k < line.length; k++) {
        if (line[k] === '"' && !isEscapedAt(line, k)) {
          closeIdx = k;
          break;
        }
      }

      if (closeIdx !== null) {
        ranges.push({
          start: i,
          end: closeIdx + 1,
          openLen: 1,
          closeLen: 1,
        });
        i = closeIdx + 1;
      } else {
        // Unclosed double quote fails closed
        i++;
      }
      continue;
    }

    // 3. Straight single quote
    if (ch === "'") {
      const prev = i > 0 ? line[i - 1] : undefined;
      const isOpenCandidate = prev === undefined || !WORD_CHAR.test(prev);

      if (isOpenCandidate) {
        let closeIdx: number | null = null;
        for (let k = i + 1; k < line.length; k++) {
          if (line[k] === "'" && !isEscapedAt(line, k)) {
            const next = k + 1 < line.length ? line[k + 1] : undefined;
            const isCloseCandidate = next === undefined || !WORD_CHAR.test(next);
            if (isCloseCandidate) {
              closeIdx = k;
              break;
            }
          }
        }

        if (closeIdx !== null) {
          ranges.push({
            start: i,
            end: closeIdx + 1,
            openLen: 1,
            closeLen: 1,
          });
          i = closeIdx + 1;
        } else {
          // Unclosed single quote fails closed
          i++;
        }
      } else {
        // Mid-word apostrophe (e.g. "it's") — not an open delimiter
        i++;
      }
      continue;
    }

    // 4. Typographic double quotes (“...”)
    if (ch === CURLY_DOUBLE_OPEN) {
      let closeIdx: number | null = null;
      for (let k = i + 1; k < line.length; k++) {
        if (line[k] === CURLY_DOUBLE_CLOSE && !isEscapedAt(line, k)) {
          closeIdx = k;
          break;
        }
      }

      if (closeIdx !== null) {
        ranges.push({
          start: i,
          end: closeIdx + 1,
          openLen: 1,
          closeLen: 1,
        });
        i = closeIdx + 1;
      } else {
        i++;
      }
      continue;
    }

    // 5. Typographic single quotes (‘...’)
    if (ch === CURLY_SINGLE_OPEN) {
      let closeIdx: number | null = null;
      for (let k = i + 1; k < line.length; k++) {
        if (line[k] === CURLY_SINGLE_CLOSE && !isEscapedAt(line, k)) {
          closeIdx = k;
          break;
        }
      }

      if (closeIdx !== null) {
        ranges.push({
          start: i,
          end: closeIdx + 1,
          openLen: 1,
          closeLen: 1,
        });
        i = closeIdx + 1;
      } else {
        i++;
      }
      continue;
    }

    // Normal character or unmatched close delimiter
    i++;
  }

  return ranges;
}

/** True when `[start, end)` is entirely contained in at least one exempt range — i.e. the whole
 * match is a mention. A match only partially covered by a range (e.g. a backtick span covering
 * only part of a banned phrase) is NOT exempt. */
function isFullyExempt(start: number, end: number, ranges: ExemptRange[]): boolean {
  return ranges.some((r) => start >= r.start && end <= r.end);
}

/**
 * A line with every *confirmed* delimiter character (the paired backtick/quote marks behind
 * `ranges`) removed, plus a map from each remaining character's index back to its index on the
 * original line. The banned-phrase regexes require literal adjacency (`\s+` between words, no
 * gap inside a token), so a delimiter sitting inside a phrase — e.g. a backtick covering only
 * "design" of "design complete" — would otherwise stop the regex from matching at all rather
 * than being weighed for exemption. Matching against the delimiter-stripped text and mapping the
 * result back is what lets a *partially* quoted/backticked phrase still be recognized (and, once
 * recognized, correctly judged not-fully-exempt). An unpaired or escaped delimiter is never in
 * `ranges`, so it is left in place here too — it keeps interrupting the regex exactly as before,
 * which is how the fail-closed behavior for unclosed/escaped delimiters is preserved.
 */
function buildStrippedLine(
  line: string,
  ranges: ExemptRange[],
): { text: string; toOriginal: number[] } {
  const stripIndices = new Set<number>();
  for (const r of ranges) {
    const openLen = r.openLen ?? 1;
    const closeLen = r.closeLen ?? 1;
    for (let k = 0; k < openLen; k++) {
      stripIndices.add(r.start + k);
    }
    for (let k = 0; k < closeLen; k++) {
      stripIndices.add(r.end - 1 - k);
    }
  }

  // Boundary-marker insertion points: the original-line index at which a non-word,
  // non-whitespace sentinel ("\0") is injected so a banned-phrase regex cannot span from the
  // content of one exempt range, across a purely-whitespace (or empty) gap, into the content of
  // the very next exempt range (web-jam-tools#800 follow-up). Without this, two adjacent-but-
  // distinct mentions — e.g. `` `design` `complete` `` or `` "Gate 1" "Approved" `` — get
  // concatenated by the gap between them into a phrase that neither span individually contains,
  // producing a false violation. The marker is inserted ONLY when the gap between two
  // consecutive ranges is whitespace-only (or empty); a gap containing any other bare prose is
  // left untouched, since acceptance criterion 7 (a partial exempt span still violates) depends
  // on the regex being able to span from bare prose into, or out of, a single exempt range. Since
  // ranges are produced by a single left-to-right scan in computeExemptRanges, they are already
  // sorted ascending and non-overlapping, so only consecutive pairs need checking.
  const boundaryMarkerAt = new Set<number>();
  for (let idx = 0; idx + 1 < ranges.length; idx++) {
    const gap = line.slice(ranges[idx].end, ranges[idx + 1].start);
    if (/^\s*$/.test(gap)) {
      boundaryMarkerAt.add(ranges[idx + 1].start);
    }
  }

  let text = "";
  const toOriginal: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (boundaryMarkerAt.has(i)) {
      // Sentinel has no original-line position of its own (-1): no valid match can ever
      // include it, since it matches neither \s nor \w nor any literal delimiter used by the
      // rule regexes below, so it never needs to be mapped back to a real coordinate.
      text += "\0";
      toOriginal.push(-1);
    }
    if (stripIndices.has(i)) continue;
    text += line[i];
    toOriginal.push(i);
  }
  return { text, toOriginal };
}

/**
 * Scans `regexes` in order and returns the first match, across all occurrences on the line, that
 * is not fully covered by an exempt range. Matching runs against the delimiter-stripped text (see
 * `buildStrippedLine`) so a partially-quoted phrase is still found; the match is then mapped back
 * to original-line coordinates to decide exemption. Occurrences inside an exempt range are
 * skipped rather than stopping the scan, so a bare occurrence later in the same line (or matched
 * by a later regex) is still found — this is what makes "one quoted mention + one bare use on the
 * same line" report exactly one violation, for the bare one.
 */
function firstNonExemptMatch(
  line: string,
  regexes: RegExp[],
  ranges: ExemptRange[],
): { text: string } | null {
  const { text: strippedText, toOriginal } = buildStrippedLine(line, ranges);

  for (const regex of regexes) {
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(strippedText)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex++;
        continue;
      }

      const strippedStart = match.index;
      const strippedEnd = strippedStart + match[0].length;
      const origStart = toOriginal[strippedStart];
      const origEnd = toOriginal[strippedEnd - 1] + 1;

      if (!isFullyExempt(origStart, origEnd, ranges)) {
        regex.lastIndex = 0;
        return { text: match[0] };
      }

      if (!regex.global) {
        break;
      }
    }
    regex.lastIndex = 0;
  }
  return null;
}

/** Heading for the section every design document must carry proving its own premises
 * (web-jam-tools#814, enforced here per web-jam-tools#815). Same detection shape as
 * `bothSurfacesHeadingRegex` below. */
const loadBearingPremisesHeadingRegex = /^\s*#{1,6}\s+Load-bearing premises\b/i;

/** A line self-identifying a cited issue as the one this design run was invoked on — the one
 * concrete convention observed in practice (design-issue-file-issue-design-2026-08-23.md:
 * "The directive carried at the top of the target issue this run was invoked on:"). This is a
 * deliberately narrow, mechanical proxy for "the document names a target issue": it requires the
 * document's own prose to say so in those terms, rather than guessing from any bare issue citation
 * (a design document routinely cites dozens of ordinary issues, and treating every one as "the
 * target issue" would make this rule fire on nearly every document). */
const targetIssueInvokedMarkerRegex = /\btarget\s+issue\b/i;
const invokedMarkerRegex = /\binvoked\b/i;

/** A markdown blockquote line (one or more `>` after leading whitespace). */
const blockquoteLineRegex = /^\s*>/;

// --- Issue/PR citation location (web-jam-tools#1025 follow-up, Josh's ruling 2026-09-16) ---
//
// "please do not keep records of github issues in the design documents ... we have github itself
// and git itself to track issues, we do not need a third record to track issues that then becomes
// out of date, stale, and additional beauracracty and token waster." A design document records how
// the system works and what was decided, never GitHub issue/PR history. The only places a citation
// may live are the `## Revision History` table (a version-to-issue map, not a status narrative) and
// a verbatim quote of Josh's own words (his sentence is not rewritten to remove what he typed). Both
// exemptions are resolved on the SAME single pass the other rules already make over `lines`, using
// state (`inRevisionHistorySection`) this file already tracks for the revision-history-table rule.

/** `repo#number` or `owner/repo#number`, e.g. `web-jam-tools#1018` or
 * `WebJamApps/web-jam-tools#1018`. Mirrors `verify_citations.ts`'s own citation regex — duplicated
 * rather than imported, matching this file's existing pattern of not depending on the
 * network-capable module (see that file's header comment on why the split exists). */
const CITATION_REPO_NUMBER_REGEX =
  /\b([A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)?)#(\d+)/g;

/** A bare `#123` citation with no repo prefix — GitHub's own same-repo shorthand, and still a
 * citation when a human reads it (HARD RULE: every issue/PR mention carries repo + number + title).
 * The lookbehind excludes a `#` whose preceding character is alphanumeric/`.`/`-`/`/` — that's
 * always the tail of a `repo#N` match `CITATION_REPO_NUMBER_REGEX` already reports, never a second,
 * separate bare citation. Requiring `[1-9]\d{0,4}` immediately after `#` (with no space) matches
 * 1-to-5 digit GitHub issue numbers while keeping headings (`# Title`), letter-bearing hex colors
 * (`#fff`, `#1e1e24`, `#FEF2C0`), and 6-digit hex color codes (`#475569`, `#334155`, `#166534`,
 * `#000000`) commonly found in SVG diagrams or styles from matching as issue citations
 * (web-jam-tools#1097). */
const CITATION_BARE_NUMBER_REGEX = /(?<![A-Za-z0-9_.\/-])#([1-9]\d{0,4})\b/g;

/** `https://github.com/<owner>/<repo>/issues/<n>` or `.../pull/<n>`. */
const CITATION_URL_REGEX =
  /https?:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(?:issues|pull)\/\d+/g;

/** Every issue/PR citation match on one line, from all three forms above, sorted left to right and
 * de-duplicated by position — the three regexes target disjoint syntax (a URL has no `#`; a bare
 * `#N` match's lookbehind excludes a `repo#N` match's tail) so overlap is not expected in practice,
 * but a scan is still de-duplicated defensively rather than trusting that. */
function findCitationsOnLine(line: string): Array<{ index: number; text: string }> {
  const matches: Array<{ index: number; text: string }> = [];
  for (const m of line.matchAll(CITATION_URL_REGEX)) {
    if (m.index !== undefined) matches.push({ index: m.index, text: m[0] });
  }
  for (const m of line.matchAll(CITATION_REPO_NUMBER_REGEX)) {
    if (m.index !== undefined) matches.push({ index: m.index, text: m[0] });
  }
  for (const m of line.matchAll(CITATION_BARE_NUMBER_REGEX)) {
    if (m.index !== undefined) matches.push({ index: m.index, text: m[0] });
  }
  matches.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  return matches.filter((m) => {
    const key = `${m.index}:${m.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Phrases that mark a `## Load-bearing premises` row's Proof cell as hedged rather than proven
 * (web-jam-tools#815 acceptance criterion 2's own examples — "probably", "should be", "I believe"
 * — plus the same vocabulary the skill body itself uses for an unproven premise: "unverified",
 * "unconfirmed"). Deliberately a closed, enumerated list (not a general NLP hedge detector) per
 * this issue's Sonnet-sizing rationale. Matched through `firstNonExemptMatch` so a proof cell that
 * *quotes* one of these words (e.g. discussing what NOT to write) is not itself flagged — the same
 * mention-vs-use distinction web-jam-tools#797 established for the other banned-phrase rules,
 * carried over here so this rule cannot re-open that bug class (decision 24 of the design
 * reference explicitly rejects a hedge check that does not preserve it). */
const hedgedProofRegexes = [
  /\bprobably\b/gi,
  /\bshould\s+be\b/gi,
  /\bshould\s+work\b/gi,
  /\bi\s+believe\b/gi,
  /\bi\s+think\b/gi,
  /\bwe\s+believe\b/gi,
  /\bwe\s+think\b/gi,
  /\bmight\s+be\b/gi,
  /\bmay\s+be\b/gi,
  /\bpresumably\b/gi,
  /\blikely\b/gi,
  /\bpossibly\b/gi,
  /\bassum(?:e|ed|ing)\b/gi,
  /\bunconfirmed\b/gi,
  /\bunverified\b/gi,
  /\bnot\s+(?:yet\s+)?verified\b/gi,
  /\bunclear\b/gi,
  /\bseems?\s+to\b/gi,
  /\bappears?\s+to\b/gi,
  /\bhopefully\b/gi,
];

/** Strips markdown-only decoration (backticks, quotes, bold/italic markers) and surrounding
 * whitespace from a table cell, for the empty/"N/A" checks — these check the cell's literal
 * content, not whether it happens to be wrapped in emphasis. */
export function stripCellDecoration(cell: string): string {
  return cell.replace(/[`*_"'“”‘’]/g, "").trim();
}

/** The backtick-delimited code span ranges on a single table row line, using the same
 * CommonMark run-length delimiter rule as `computeExemptRanges` above (an opening run of N
 * backticks closes only at the next run of exactly N unescaped backticks). Used by
 * `splitTableRow` so a literal `|` inside a code span — e.g. `` `Bash|mcp__.*` `` — is not
 * treated as a cell delimiter: GitHub Flavored Markdown table parsing treats a code span as
 * opaque before splitting a row into cells, so a pipe inside one needs no escaping. */
function computeBacktickSpanRanges(line: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (line[i] === "`") {
      let j = i;
      while (j < line.length && line[j] === "`") j++;
      const runLen = j - i;
      let closeStart: number | null = null;
      let k = j;
      while (k < line.length) {
        if (line[k] === "`") {
          const crStart = k;
          while (k < line.length && line[k] === "`") k++;
          if (k - crStart === runLen) {
            closeStart = crStart;
            break;
          }
        } else {
          k++;
        }
      }
      if (closeStart !== null) {
        ranges.push({ start: i, end: closeStart + runLen });
        i = closeStart + runLen;
      } else {
        i = j;
      }
      continue;
    }
    i++;
  }
  return ranges;
}

/** A single row of a markdown table, split on unescaped `|` that is not inside a backtick code
 * span and not escaped as `\|`, trimmed, with the leading/trailing empty cells produced by a
 * `| a | b |`-style line dropped. */
export function splitTableRow(line: string): string[] {
  const trimmed = line.trim();
  const codeSpans = computeBacktickSpanRanges(trimmed);
  const isInCodeSpan = (idx: number) => codeSpans.some((r) => idx >= r.start && idx < r.end);

  const cells: string[] = [];
  let current = "";
  let i = 0;
  while (i < trimmed.length) {
    if (!isInCodeSpan(i) && trimmed[i] === "\\" && i + 1 < trimmed.length) {
      if (trimmed[i + 1] === "|") {
        current += "|";
        i += 2;
        continue;
      }
      if (trimmed[i + 1] === "\\") {
        current += "\\\\";
        i += 2;
        continue;
      }
    }
    if (trimmed[i] === "|" && !isInCodeSpan(i)) {
      cells.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += trimmed[i];
    i++;
  }
  cells.push(current.trim());

  if (cells.length > 0 && cells[0] === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
  return cells;
}

/** True when every cell in a table row is a separator cell (`---`, `:--`, `--:`, `:-:`) — the
 * row GitHub-Flavored Markdown uses to mark a table's second row and that carries no data. */
export function isTableSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c));
}

/** One table row of a document section: its source line, 1-based line number and split cells. */
export interface TableRow {
  line: string;
  lineNum: number;
  cells: string[];
}

/** The `## Load-bearing premises` table as read from a document. */
export interface LoadBearingPremisesTable {
  headingFound: boolean;
  rows: TableRow[]; // every table row of the section, header and separator rows included
  headerRow?: TableRow; // the first row that is not a separator row
}

/**
 * Reads the `## Load-bearing premises` table: the section runs from its heading to the next
 * heading of any level (or end of document), fenced code blocks are skipped, and every line in
 * it that starts with `|` is a table row. This is the only reader of that table — `lintDesignDoc`
 * validates what it returns and the Gate 1 record stores what it returns (web-jam-tools#1229), so
 * the stored rows are always the rows the checker judged.
 */
export function readLoadBearingPremisesTable(lines: string[]): LoadBearingPremisesTable {
  let inCodeBlock = false;
  let headingFound = false;
  let inSection = false;
  const rows: TableRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line) || /^\s*~~~/.test(line)) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    if (loadBearingPremisesHeadingRegex.test(line)) {
      headingFound = true;
      inSection = true;
    } else if (inSection && /^\s*#{1,6}\s+/.test(line)) {
      inSection = false;
    } else if (inSection && line.trim().startsWith("|")) {
      const cells = splitTableRow(line);
      if (cells.length > 0) rows.push({ line, lineNum: i + 1, cells });
    }
  }
  return { headingFound, rows, headerRow: rows.find((r) => !isTableSeparatorRow(r.cells)) };
}

/**
 * Validates the structure of the `## Load-bearing premises` table itself, independent of any
 * column's content: the separator row must sit immediately after the header row and nowhere
 * else, there must be at least one data row, no two data rows may be duplicates of each other,
 * and every data row must carry the same cell count as the header. `rows` and `headerRow` are
 * the ones `readLoadBearingPremisesTable` returns. Returns violations only — callers decide whether to keep
 * validating the Proof column after structural violations are found.
 */
export function validateLoadBearingPremisesTableStructure(
  rows: TableRow[],
  headerRow: TableRow,
): LintViolation[] {
  const violations: LintViolation[] = [];

  const headerIdx = rows.indexOf(headerRow);
  const afterHeader = rows.slice(headerIdx + 1);

  const separatorImmediatelyAfterHeader = afterHeader.length > 0 &&
    isTableSeparatorRow(afterHeader[0].cells);

  if (!separatorImmediatelyAfterHeader) {
    violations.push({
      rule: "load-bearing-premises-malformed-table",
      message:
        `Load-bearing premises table is missing its separator row immediately after the header row (line ${headerRow.lineNum}) — markdown will not render the header as a header.`,
      line: headerRow.lineNum,
      lineContent: headerRow.line,
    });
  }

  // A separator row anywhere other than immediately after the header — most importantly, one
  // sitting below one or more data rows, which markdown then renders as part of the header.
  const remainingAfterSeparator = separatorImmediatelyAfterHeader
    ? afterHeader.slice(1)
    : afterHeader;
  for (const row of remainingAfterSeparator) {
    if (isTableSeparatorRow(row.cells)) {
      violations.push({
        rule: "load-bearing-premises-malformed-table",
        message:
          `Load-bearing premises table has a separator row at line ${row.lineNum} that is not immediately after the header — markdown renders the row(s) above it as part of the header.`,
        line: row.lineNum,
        lineContent: row.line,
      });
    }
  }

  const dataRows = afterHeader.filter((row) => !isTableSeparatorRow(row.cells));

  if (dataRows.length === 0) {
    violations.push({
      rule: "load-bearing-premises-malformed-table",
      message:
        `Load-bearing premises table has a header and separator but no data rows (section starting at line ${headerRow.lineNum}).`,
      line: headerRow.lineNum,
      lineContent: headerRow.line,
    });
  }

  const expectedCellCount = headerRow.cells.length;
  for (const row of dataRows) {
    if (row.cells.length !== expectedCellCount) {
      violations.push({
        rule: "load-bearing-premises-malformed-table",
        message:
          `Load-bearing premises row at line ${row.lineNum} has ${row.cells.length} cell(s), expected ${expectedCellCount} to match the header row.`,
        line: row.lineNum,
        lineContent: row.line,
      });
    }
  }

  const seenAt = new Map<string, number>();
  for (const row of dataRows) {
    const normalized = row.cells.map((c) => c.trim()).join("");
    const firstLineNum = seenAt.get(normalized);
    if (firstLineNum !== undefined) {
      violations.push({
        rule: "load-bearing-premises-malformed-table",
        message:
          `Load-bearing premises table has duplicate rows at line ${firstLineNum} and line ${row.lineNum}: "${row.line.trim()}"`,
        line: row.lineNum,
        lineContent: row.line,
      });
    } else {
      seenAt.set(normalized, row.lineNum);
    }
  }

  return violations;
}

/** True when `s` is a syntactically valid `YYYY-MM-DD` date that also parses to a real calendar
 * date (rejects e.g. "2026-02-30"). */
export function isValidIsoDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map((part) => parseInt(part, 10));
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return (
    parsed.getUTCFullYear() === y &&
    parsed.getUTCMonth() === m - 1 &&
    parsed.getUTCDate() === d
  );
}

/**
 * Validates the `## Load-bearing premises` table's `Proved` column (web-jam-tools#1025): every
 * row must carry a `Proved` date, matched by header name (never by position, so a document that
 * reorders or adds columns around it is unaffected). A row whose `Proved` cell is missing, empty,
 * not a valid `YYYY-MM-DD` date, or earlier than `todayIso` fails — the checker cannot let a
 * document assert in the present tense that a premise proved on an earlier day is proven today.
 * Same-day is the pass condition. Runs independently of the "Proof" column checks below: a table
 * missing "Proved" gets exactly one violation naming the missing column, not one per row.
 */
function validateLoadBearingPremisesProvedDates(
  rows: Array<{ line: string; lineNum: number; cells: string[] }>,
  headerRow: { line: string; lineNum: number; cells: string[] },
  todayIso: string,
  storedRows: PremiseRow[],
): LintViolation[] {
  const violations: LintViolation[] = [];

  const provedColIdx = headerRow.cells.findIndex((c) => /^proved$/i.test(stripCellDecoration(c)));
  if (provedColIdx === -1) {
    violations.push({
      rule: "load-bearing-premises-missing-proved-column",
      message:
        "Design document's '## Load-bearing premises' table has no 'Proved' column — cannot verify any premise's proof is current.",
      line: headerRow.lineNum,
      lineContent: headerRow.line,
    });
    return violations;
  }

  const premiseColIdx = headerRow.cells.findIndex((c) => /^premise$/i.test(stripCellDecoration(c)));
  const proofColIdx = headerRow.cells.findIndex((c) => /^proof$/i.test(stripCellDecoration(c)));

  for (const row of rows) {
    if (row === headerRow || isTableSeparatorRow(row.cells)) continue;
    const rawCell = row.cells[provedColIdx] ?? "";
    const stripped = stripCellDecoration(rawCell);
    const premiseText = premiseColIdx !== -1
      ? stripCellDecoration(row.cells[premiseColIdx] ?? "")
      : row.line.trim();

    if (stripped === "" || !isValidIsoDate(stripped)) {
      violations.push({
        rule: "load-bearing-premises-stale-proof",
        message:
          `Load-bearing premises row at line ${row.lineNum} ("${premiseText}") has a missing or malformed Proved date: "${
            stripped || "(empty)"
          }" (expected ISO date YYYY-MM-DD).`,
        line: row.lineNum,
        lineContent: row.line,
      });
      continue;
    }

    if (stripped < todayIso) {
      // A row is carried only on an exact match of premise, proof and date. A table with no
      // Premise (or Proof) column has no such cell to compare, and a row stored from that table
      // holds an empty string there, so without this guard the missing cell would compare equal
      // and a changed premise would pass on its proof and date alone.
      const missingColumn = premiseColIdx === -1
        ? "Premise"
        : proofColIdx === -1
        ? "Proof"
        : undefined;
      const matchesStoredRow = missingColumn === undefined &&
        storedRows.some((stored) =>
          stored.premise.trim() === (row.cells[premiseColIdx] ?? "").trim() &&
          stored.proof.trim() === (row.cells[proofColIdx] ?? "").trim() &&
          stored.proved.trim() === rawCell.trim()
        );
      if (matchesStoredRow) continue;
      const reason = missingColumn !== undefined
        ? `the table has no '${missingColumn}' column, so the row cannot be matched to a stored row`
        : storedRows.length === 0
        ? "no premise rows are stored in the Gate 1 record"
        : "the premise, proof or Proved date differs from the stored rows";
      violations.push({
        rule: "load-bearing-premises-stale-proof",
        message:
          `Load-bearing premises row at line ${row.lineNum} ("${premiseText}") was proved on ${stripped}, earlier than today (${todayIso}) — ${reason}; re-run its proof and date it today.`,
        line: row.lineNum,
        lineContent: row.line,
      });
    }
  }

  return violations;
}

/**
 * Validates the `## Load-bearing premises` table read by `readLoadBearingPremisesTable`: checks the
 * table's own structure (separator placement, at least one data row, no duplicate rows, no ragged
 * rows — see `validateLoadBearingPremisesTableStructure`), finds the "Proof" column by its header
 * name (case-insensitive) and fails any data row whose Proof cell is empty, "N/A", or hedged, and
 * finds the "Proved" column by header name and fails any row whose date is missing, malformed, or
 * earlier than `todayIso` without an exact match in the stored premise rows.
 */
function validateLoadBearingPremisesTable(
  table: LoadBearingPremisesTable,
  todayIso: string,
  storedRows: PremiseRow[],
): LintViolation[] {
  const violations: LintViolation[] = [];
  const { rows, headerRow } = table;
  if (!headerRow) {
    violations.push({
      rule: "load-bearing-premises-unproven-row",
      message:
        "Design document's '## Load-bearing premises' section has no table — a section with no premise rows proves nothing.",
    });
    return violations;
  }

  violations.push(...validateLoadBearingPremisesTableStructure(rows, headerRow));

  const proofColIdx = headerRow.cells.findIndex((c) => /^proof$/i.test(stripCellDecoration(c)));
  if (proofColIdx === -1) {
    violations.push({
      rule: "load-bearing-premises-unproven-row",
      message:
        "Design document's '## Load-bearing premises' table has no 'Proof' column — cannot verify any premise is proven.",
      line: headerRow.lineNum,
      lineContent: headerRow.line,
    });
  } else {
    for (const row of rows) {
      if (row === headerRow || isTableSeparatorRow(row.cells)) continue;
      const rawCell = row.cells[proofColIdx] ?? "";
      const stripped = stripCellDecoration(rawCell);

      if (stripped === "") {
        violations.push({
          rule: "load-bearing-premises-unproven-row",
          message: `Load-bearing premises row has an empty Proof cell: "${row.line.trim()}"`,
          line: row.lineNum,
          lineContent: row.line,
        });
        continue;
      }

      if (/^n\/a$/i.test(stripped)) {
        violations.push({
          rule: "load-bearing-premises-unproven-row",
          message: `Load-bearing premises row has an "N/A" Proof cell: "${row.line.trim()}"`,
          line: row.lineNum,
          lineContent: row.line,
        });
        continue;
      }

      const hedgeMatch = firstNonExemptMatch(
        rawCell,
        hedgedProofRegexes,
        computeExemptRanges(rawCell),
      );
      if (hedgeMatch) {
        violations.push({
          rule: "load-bearing-premises-unproven-row",
          message:
            `Load-bearing premises row has a hedged Proof cell ("${hedgeMatch.text}"): "${row.line.trim()}"`,
          line: row.lineNum,
          lineContent: row.line,
        });
      }
    }
  }

  violations.push(...validateLoadBearingPremisesProvedDates(rows, headerRow, todayIso, storedRows));

  return violations;
}

/**
 * Extracts `##`, `###`, and `####` headings outside fenced code blocks and tracks the valid
 * `#slug` anchors each heading produces (matching `scripts/render_design_doc.ts`).
 */
export function collectDocumentHeadings(lines: string[]): Map<string, Set<string>> {
  const headings = new Map<string, Set<string>>();
  const usedSlugs = new Set<string>();
  let inCodeBlock = false;

  for (const line of lines) {
    if (/^\s*```/.test(line) || /^\s*~~~/.test(line)) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    const match = line.match(/^\s*(#{2,4})\s+(.+?)\s*$/);
    if (!match) continue;

    const headingText = match[2].replace(/\s+#+\s*$/, "").trim();
    if (!headingText) continue;

    const baseSlug = slugify(headingText) || "section";
    let slug = baseSlug;
    let counter = 2;
    while (usedSlugs.has(slug)) {
      slug = `${baseSlug}-${counter++}`;
    }
    usedSlugs.add(slug);

    let key = headings.get(headingText.toLowerCase());
    if (!key) {
      key = new Set<string>();
      headings.set(headingText.toLowerCase(), key);
    }
    key.add(slug);
  }

  return headings;
}

const DECISION_RECORD_HEADING_REGEX = /\b(?:decisions?\s+record|decision\s+log)\b|^decisions$/i;

export interface DecisionRecordDataRow {
  rowIndex: number; // 1-based data row index across decision-record tables
  line: string;
  lineNum: number;
  outcomeCell: string;
}

/**
 * Reads data rows from every decision-record table in the document (under headings matching
 * `Decision record`, `Decisions record`, `Decision log`, or `Decisions` as a whole, matching
 * `scripts/render_design_doc.ts`).
 */
export function readDecisionRecordDataRows(lines: string[]): DecisionRecordDataRow[] {
  const results: DecisionRecordDataRow[] = [];
  let inCodeBlock = false;
  let inDecisionSection = false;
  let currentHeader: TableRow | null = null;
  let outcomeColIdx = -1;
  let rowIndex = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line) || /^\s*~~~/.test(line)) {
      inCodeBlock = !inCodeBlock;
      currentHeader = null;
      outcomeColIdx = -1;
      continue;
    }
    if (inCodeBlock) continue;

    const headingMatch = line.match(/^\s*#{1,6}\s+(.+?)\s*$/);
    if (headingMatch) {
      const headingText = headingMatch[1]
        .replace(/\s+#+\s*$/, "")
        .replace(/[*_`]/g, "")
        .trim();
      inDecisionSection = DECISION_RECORD_HEADING_REGEX.test(headingText);
      currentHeader = null;
      outcomeColIdx = -1;
      continue;
    }

    if (!inDecisionSection) continue;

    if (!line.trim().startsWith("|")) {
      currentHeader = null;
      outcomeColIdx = -1;
      continue;
    }

    const cells = splitTableRow(line);
    if (cells.length === 0 || isTableSeparatorRow(cells)) continue;

    if (!currentHeader) {
      currentHeader = { line, lineNum: i + 1, cells };
      outcomeColIdx = currentHeader.cells.findIndex((c) =>
        /\boutcome\b/i.test(stripCellDecoration(c))
      );
      continue;
    }

    rowIndex++;
    const outcomeCell = outcomeColIdx !== -1
      ? (cells[outcomeColIdx] ?? "")
      : (cells[cells.length - 1] ?? "");
    results.push({ rowIndex, line, lineNum: i + 1, outcomeCell });
  }

  return results;
}

function extractDoubleQuotedSpans(text: string): string[] {
  const spans: string[] = [];
  const regex = new RegExp(
    `"([^"]+)"|${CURLY_DOUBLE_OPEN}([^${CURLY_DOUBLE_CLOSE}]+)${CURLY_DOUBLE_CLOSE}`,
    "g",
  );
  for (const match of text.matchAll(regex)) {
    const value = (match[1] ?? match[2] ?? "").trim();
    if (value) spans.push(value);
  }
  return spans;
}

function validateDecisionRecordRows(
  lines: string[],
  docHeadings: Map<string, Set<string>>,
  decisionRowCount: number | undefined,
): LintViolation[] {
  if (decisionRowCount === undefined) return [];
  const rows = readDecisionRecordDataRows(lines);
  const violations: LintViolation[] = [];

  for (const row of rows) {
    if (row.rowIndex <= decisionRowCount) continue;
    const quotedSpans = extractDoubleQuotedSpans(row.outcomeCell);
    if (quotedSpans.length === 0) {
      violations.push({
        rule: "history-table-must-point-at-body",
        message:
          `Decision record row ${row.rowIndex} outcome has no double-quoted heading name — cite at least one existing heading in double quotation marks.`,
        line: row.lineNum,
        lineContent: row.line,
      });
      continue;
    }

    const hasValidHeading = quotedSpans.some((q) => docHeadings.has(q.toLowerCase()));
    if (!hasValidHeading) {
      violations.push({
        rule: "history-table-must-point-at-body",
        message: `Decision record row ${row.rowIndex} outcome quotes unknown heading(s) (${
          quotedSpans.map((q) => `"${q}"`).join(", ")
        }) — cite an existing heading in the document.`,
        line: row.lineNum,
        lineContent: row.line,
      });
    }
  }

  return violations;
}

const REPO_PATH_TOKEN_REGEX =
  /(?:^|[\s(\["'“‘])((?:scripts|src|skills|hooks|test|docs|git-hooks|\.github)\/[^\s)\]"'”’>,;]*)/g;
const CLI_LONG_FLAG_REGEX = /(?:^|[\s(\["'“‘])(--[a-z][a-z0-9-]*)(?=$|[\s.,;:!?)\]"'”’>=])/g;

function validateMarkdownSectionLink(
  linkText: string,
  href: string,
  rawVersion: string,
  lineNum: number,
  line: string,
  docHeadings: Map<string, Set<string>>,
): LintViolation | null {
  if (!href.startsWith("#")) {
    return {
      rule: "history-table-must-point-at-body",
      message:
        `Revision History row ${rawVersion} uses non-anchor link "${href}" for "${linkText}" — use a clickable section link (#slug).`,
      line: lineNum,
      lineContent: line,
    };
  }
  const slug = href.slice(1);
  const validSlugs = docHeadings.get(linkText.trim().toLowerCase());
  if (!validSlugs) {
    return {
      rule: "history-table-must-point-at-body",
      message:
        `Revision History row ${rawVersion} links unknown section heading "${linkText}" (${href}) — link an existing ##, ###, or #### heading in the document.`,
      line: lineNum,
      lineContent: line,
    };
  }
  if (!validSlugs.has(slug)) {
    return {
      rule: "history-table-must-point-at-body",
      message:
        `Revision History row ${rawVersion} link for "${linkText}" uses broken anchor #${slug} (expected #${
          slugify(linkText)
        }).`,
      line: lineNum,
      lineContent: line,
    };
  }
  return null;
}

function stripHeadingMentionsForCodeReviewScan(
  cellText: string,
  docHeadings: Map<string, Set<string>>,
): string {
  let remaining = cellText.replace(
    /\[([^\]]+)\]\((#[^)\s]+)\)/g,
    (full, linkText) => (docHeadings.has(String(linkText).trim().toLowerCase()) ? " " : full),
  );
  const quoteRegex = new RegExp(
    `"([^"]+)"|${CURLY_DOUBLE_OPEN}([^${CURLY_DOUBLE_CLOSE}]+)${CURLY_DOUBLE_CLOSE}`,
    "g",
  );
  remaining = remaining.replace(quoteRegex, (full, straight, curly) => {
    const inner = String(straight ?? curly ?? "").trim().toLowerCase();
    return docHeadings.has(inner) ? " " : full;
  });
  return remaining;
}

function findCodeReviewArtifacts(
  cellText: string,
  docHeadings: Map<string, Set<string>>,
): string[] {
  const remaining = stripHeadingMentionsForCodeReviewScan(cellText, docHeadings);
  const offending: string[] = [];

  const backtickRanges = computeBacktickSpanRanges(remaining);
  for (const r of backtickRanges) {
    offending.push(remaining.slice(r.start, r.end));
  }

  let withoutBackticks = "";
  let cursor = 0;
  for (const r of backtickRanges) {
    withoutBackticks += remaining.slice(cursor, r.start) + " ";
    cursor = r.end;
  }
  withoutBackticks += remaining.slice(cursor);

  REPO_PATH_TOKEN_REGEX.lastIndex = 0;
  let pathMatch: RegExpExecArray | null;
  while ((pathMatch = REPO_PATH_TOKEN_REGEX.exec(withoutBackticks)) !== null) {
    const cleaned = pathMatch[1].replace(/[.,;:!?]+$/, "");
    if (cleaned) offending.push(cleaned);
  }

  CLI_LONG_FLAG_REGEX.lastIndex = 0;
  let flagMatch: RegExpExecArray | null;
  while ((flagMatch = CLI_LONG_FLAG_REGEX.exec(withoutBackticks)) !== null) {
    offending.push(flagMatch[1]);
  }

  return offending;
}

function validateNewestRevisionHistoryRow(
  newestRow: TableRow,
  rawVersion: string,
  headerRow: TableRow,
  docHeadings: Map<string, Set<string>>,
): LintViolation[] {
  const violations: LintViolation[] = [];
  const reqColIdx = headerRow.cells.findIndex((c) =>
    /^added\s*\/\s*modified\s+requirements$/i.test(stripCellDecoration(c))
  );
  const whyColIdx = headerRow.cells.findIndex((c) => /^why$/i.test(stripCellDecoration(c)));
  const summaryColIdx = headerRow.cells.findIndex((c) => /^summary$/i.test(stripCellDecoration(c)));

  if (reqColIdx !== -1) {
    const reqCell = newestRow.cells[reqColIdx] ?? "";
    const links = Array.from(reqCell.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g));
    if (links.length === 0) {
      violations.push({
        rule: "history-table-must-point-at-body",
        message:
          `Revision History row ${rawVersion} 'Added / Modified Requirements' must carry at least one clickable section link labeled 'Added:' or 'Modified:'${
            reqCell.trim() ? ` (found "${reqCell.trim()}")` : ""
          }.`,
        line: newestRow.lineNum,
        lineContent: newestRow.line,
      });
    } else {
      const clauses = reqCell.split(";").map((c) => c.trim()).filter(Boolean);
      for (const clause of clauses) {
        if (!/^(?:added|modified)\s*:/i.test(clause)) {
          violations.push({
            rule: "history-table-must-point-at-body",
            message:
              `Revision History row ${rawVersion} 'Added / Modified Requirements' clause "${clause}" must be preceded by 'Added:' or 'Modified:'.`,
            line: newestRow.lineNum,
            lineContent: newestRow.line,
          });
        }
      }

      for (const m of links) {
        const err = validateMarkdownSectionLink(
          m[1],
          m[2],
          rawVersion,
          newestRow.lineNum,
          newestRow.line,
          docHeadings,
        );
        if (err) violations.push(err);
      }

      const leftover = reqCell
        .replace(/\[([^\]]+)\]\(([^)]+)\)/g, " ")
        .replace(/\b(?:added|modified)\s*:/gi, " ")
        .replace(/\b(?:and)\b/gi, " ")
        .replace(/[,;&\s]+/g, "")
        .trim();
      if (leftover.length > 0) {
        violations.push({
          rule: "history-table-must-point-at-body",
          message:
            `Revision History row ${rawVersion} 'Added / Modified Requirements' contains unlinked text ("${leftover}") — use clickable [Heading Text](#slug) links.`,
          line: newestRow.lineNum,
          lineContent: newestRow.line,
        });
      }
    }
  } else if (summaryColIdx !== -1) {
    const summaryCell = newestRow.cells[summaryColIdx] ?? "";
    const links = Array.from(summaryCell.matchAll(/\[([^\]]+)\]\(([^)]+)\)/g));
    let hasValidLink = false;
    let hasBrokenLink = false;
    for (const m of links) {
      const err = validateMarkdownSectionLink(
        m[1],
        m[2],
        rawVersion,
        newestRow.lineNum,
        newestRow.line,
        docHeadings,
      );
      if (err) {
        hasBrokenLink = true;
        violations.push(err);
      } else {
        hasValidLink = true;
      }
    }
    const quotedSpans = extractDoubleQuotedSpans(summaryCell);
    const hasValidQuotedHeading = quotedSpans.some((q) => docHeadings.has(q.toLowerCase()));
    if (!hasValidLink && !hasValidQuotedHeading && !hasBrokenLink) {
      const unknownDetail = quotedSpans.length > 0
        ? ` (quoted text ${
          quotedSpans.map((q) => `"${q}"`).join(", ")
        } matches no heading in the document)`
        : "";
      violations.push({
        rule: "history-table-must-point-at-body",
        message:
          `Revision History row ${rawVersion} Summary must name at least one existing heading in double quotation marks or via a clickable section link${unknownDetail}.`,
        line: newestRow.lineNum,
        lineContent: newestRow.line,
      });
    }
  }

  const proseCell = whyColIdx !== -1
    ? (newestRow.cells[whyColIdx] ?? "")
    : (reqColIdx === -1 && summaryColIdx !== -1 ? (newestRow.cells[summaryColIdx] ?? "") : null);
  if (proseCell !== null) {
    const offending = findCodeReviewArtifacts(proseCell, docHeadings);
    if (offending.length > 0) {
      violations.push({
        rule: "revision-history-code-review-detail",
        message: `Revision History row ${rawVersion} contains code-review detail (${
          offending.join(", ")
        }) — the revision table is for human readers (state why the design changed and link added/modified requirement headings, not code-review detail).`,
        line: newestRow.lineNum,
        lineContent: newestRow.line,
      });
    }
  }

  return violations;
}

/**
 * Validates the `## Revision History` table:
 * - Table must have at least one data row
 * - Table must have a 'Version' column and a 'Date' column
 * - Every version must parse as a semantic version (MAJOR.MINOR.PATCH)
 * - Every date must parse as an ISO date (YYYY-MM-DD)
 * - Rows must be ordered oldest to newest (not newest-first)
 * - Newest row must satisfy "History tables point at the body" (links/quotes and no code-review tokens)
 */
function validateRevisionHistoryTable(
  tableLines: Array<{ line: string; lineNum: number }>,
  headingLineNum: number,
  docHeadings: Map<string, Set<string>>,
): LintViolation[] {
  const violations: LintViolation[] = [];
  const rows = tableLines
    .map((entry) => ({ ...entry, cells: splitTableRow(entry.line) }))
    .filter((entry) => entry.cells.length > 0);

  const headerRow = rows.find((r) => !isTableSeparatorRow(r.cells));
  if (!headerRow) {
    violations.push({
      rule: "invalid-revision-history-table",
      message: "Design document's '## Revision History' section has no table or data rows.",
      line: headingLineNum,
      lineContent: "",
    });
    return violations;
  }

  const versionColIdx = headerRow.cells.findIndex((c) => /^version$/i.test(stripCellDecoration(c)));
  if (versionColIdx === -1) {
    violations.push({
      rule: "invalid-revision-history-table",
      message: "Revision History table lacks a 'Version' column.",
      line: headerRow.lineNum,
      lineContent: headerRow.line,
    });
  }

  const dateColIdx = headerRow.cells.findIndex((c) => /^date$/i.test(stripCellDecoration(c)));
  if (dateColIdx === -1) {
    violations.push({
      rule: "invalid-revision-history-table",
      message: "Revision History table lacks a 'Date' column.",
      line: headerRow.lineNum,
      lineContent: headerRow.line,
    });
  }

  const dataRows = rows.filter((r) => r !== headerRow && !isTableSeparatorRow(r.cells));
  if (dataRows.length === 0) {
    violations.push({
      rule: "invalid-revision-history-table",
      message: "Revision History table has no data rows.",
      line: headerRow.lineNum,
      lineContent: headerRow.line,
    });
    return violations;
  }

  if (versionColIdx === -1 || dateColIdx === -1) {
    return violations;
  }

  const SEMVER_REGEX =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
  const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

  function parseSemver(v: string): [number, number, number] | null {
    const m = v.match(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)/);
    if (!m) return null;
    return [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10)];
  }

  function compareSemver(
    a: [number, number, number],
    b: [number, number, number],
  ): number {
    if (a[0] !== b[0]) return a[0] - b[0];
    if (a[1] !== b[1]) return a[1] - b[1];
    return a[2] - b[2];
  }

  const parsedRows: Array<{
    semver: [number, number, number] | null;
    rawVersion: string;
    rawDate: string;
    validDate: boolean;
    row: (typeof dataRows)[0];
  }> = [];

  for (const row of dataRows) {
    const rawVersion = stripCellDecoration(row.cells[versionColIdx] ?? "");
    const rawDate = stripCellDecoration(row.cells[dateColIdx] ?? "");

    if (!SEMVER_REGEX.test(rawVersion)) {
      violations.push({
        rule: "invalid-revision-history-table",
        message:
          `Revision History table carries an unparseable version: "${rawVersion}" (expected semantic version MAJOR.MINOR.PATCH).`,
        line: row.lineNum,
        lineContent: row.line,
      });
    }

    const isValidDate = ISO_DATE_REGEX.test(rawDate) && !isNaN(Date.parse(rawDate));
    if (!isValidDate) {
      violations.push({
        rule: "invalid-revision-history-table",
        message:
          `Revision History table carries an unparseable date: "${rawDate}" (expected ISO date YYYY-MM-DD).`,
        line: row.lineNum,
        lineContent: row.line,
      });
    }

    parsedRows.push({
      semver: parseSemver(rawVersion),
      rawVersion,
      rawDate,
      validDate: isValidDate,
      row,
    });
  }

  // Check ordering: rows must run oldest to newest (not newest-first)
  let orderViolationReported = false;
  for (let k = 0; k < parsedRows.length - 1; k++) {
    const current = parsedRows[k];
    const next = parsedRows[k + 1];

    if (current.semver && next.semver) {
      const cmp = compareSemver(current.semver, next.semver);
      if (cmp > 0) {
        violations.push({
          rule: "invalid-revision-history-table",
          message: `Revision History table lists rows newest-first: row ${
            k + 1
          } (${current.rawVersion}) is newer than row ${
            k + 2
          } (${next.rawVersion}); rows must run oldest to newest.`,
          line: next.row.lineNum,
          lineContent: next.row.line,
        });
        orderViolationReported = true;
        break;
      }
    }

    if (!orderViolationReported && current.validDate && next.validDate) {
      if (current.rawDate > next.rawDate) {
        violations.push({
          rule: "invalid-revision-history-table",
          message: `Revision History table lists rows newest-first: date in row ${
            k + 1
          } (${current.rawDate}) is newer than row ${
            k + 2
          } (${next.rawDate}); rows must run oldest to newest.`,
          line: next.row.lineNum,
          lineContent: next.row.line,
        });
        break;
      }
    }
  }

  const newestParsed = parsedRows[parsedRows.length - 1];
  if (newestParsed) {
    violations.push(
      ...validateNewestRevisionHistoryRow(
        newestParsed.row,
        newestParsed.rawVersion || "(unknown)",
        headerRow,
        docHeadings,
      ),
    );
  }

  return violations;
}

/**
 * Validates the `## Both surfaces` section (web-jam-tools#1146):
 * - If the section contains a table: requires a 'Codex' column in the header row, and requires every
 *   data row to carry a non-empty Codex entry. If the column is missing or any row has an empty
 *   Codex entry, reports `require-both-surfaces-codex`.
 * - If the section contains prose without a table: requires the prose to mention Codex (`/\bcodex\b/i`).
 *   If missing, reports `require-both-surfaces-codex`.
 */
function validateBothSurfacesSection(
  bothSurfacesLines: Array<{ line: string; lineNum: number }>,
  headingLineNum: number,
): LintViolation[] {
  const violations: LintViolation[] = [];
  // Each run of consecutive table lines is its own table, checked against its own header row.
  const tables: Array<Array<{ line: string; lineNum: number }>> = [];
  let current: Array<{ line: string; lineNum: number }> = [];
  for (const entry of bothSurfacesLines) {
    if (entry.line.trim().startsWith("|")) {
      current.push(entry);
    } else if (current.length > 0) {
      tables.push(current);
      current = [];
    }
  }
  if (current.length > 0) tables.push(current);

  let sawHeader = false;
  for (const tableLines of tables) {
    const rows = tableLines
      .map((entry) => ({ ...entry, cells: splitTableRow(entry.line) }))
      .filter((entry) => entry.cells.length > 0);
    const headerRow = rows.find((r) => !isTableSeparatorRow(r.cells));
    if (!headerRow) continue;
    sawHeader = true;

    const codexColIdx = headerRow.cells.findIndex((c) => /\bcodex\b/i.test(stripCellDecoration(c)));
    if (codexColIdx === -1) {
      violations.push({
        rule: "require-both-surfaces-codex",
        message: "Design document's '## Both surfaces' table lacks a 'Codex' column",
        line: headerRow.lineNum,
        lineContent: headerRow.line,
      });
      continue;
    }
    for (const row of rows) {
      if (row === headerRow || isTableSeparatorRow(row.cells)) continue;
      const codexCell = stripCellDecoration(row.cells[codexColIdx] ?? "");
      if (codexCell === "") {
        violations.push({
          rule: "require-both-surfaces-codex",
          message:
            `Design document's '## Both surfaces' table row at line ${row.lineNum} has an empty Codex entry: "${row.line.trim()}"`,
          line: row.lineNum,
          lineContent: row.line,
        });
      }
    }
  }
  if (sawHeader) return violations;

  // Prose check (when no table with a header row is present)
  const hasCodexProse = bothSurfacesLines.some((entry) => /\bcodex\b/i.test(entry.line));
  if (!hasCodexProse) {
    violations.push({
      rule: "require-both-surfaces-codex",
      message: "Design document's '## Both surfaces' section lacks a Codex entry in prose",
      line: headingLineNum,
    });
  }

  return violations;
}

/**
 * Checks a design document markdown string against the skill body rules:
 * 1. Fails if the document contains a status line (e.g., Status: / status: ...).
 * 2. Fails if the document contains a gate or approval state (e.g., Gate 1, Gate 2 approval state).
 * 3. Fails if the document contains the phrase "design complete" (case-insensitive).
 * 4. Fails if the document contains revision narration ("what changed", "an earlier version said", before/after framing).
 * 5. Fails if the document contains bare decision labels (e.g., "per D-7", "R-39").
 * 6. Fails if the document lacks a "## Both surfaces" section, or that section names no Codex
 *    column (in a table) or no Codex entry (in prose) for any mechanism (web-jam-tools#1146).
 * 7. Fails if the document lacks a "## Load-bearing premises" section, or that section's table has
 *    a Proof cell that is empty, "N/A", or hedged (web-jam-tools#815); or the table itself is
 *    malformed — its separator row missing immediately after the header or present anywhere else,
 *    no data rows, a duplicate data row, or a data row with a different cell count than the header.
 * 8. Fails if the document names a target issue it was invoked on but carries no verbatim
 *    blockquote of that issue's directive anywhere after naming it (web-jam-tools#815).
 * 9. Fails if a '## Revision History' table is present and lacks a 'Version' or 'Date' column, has
 *    no data rows, carries an unparseable version or date, or lists rows newest-first (web-jam-tools#892);
 *    or if '## Revision History' is present and is not the document's first section.
 * 10. Fails if the '## Load-bearing premises' table has no 'Proved' column, or a row's 'Proved'
 *     date is missing, malformed, or earlier than today without an exact stored-row match —
 *     matched by header name, never by position.
 * 11. Fails if a Markdown image target naming a `.png`, `.jpg`, `.webp`, or `.svg` file in the
 *     document's folder does not exist or cannot be read (failing closed, naming the path).
 */
const ALLOWED_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".webp", ".svg"]);
const MARKDOWN_IMAGE_REGEX = /!\[([^\]]*)\]\(([^)\r\n]+)\)/g;

/**
 * Returns true when character index `idx` falls inside a backtick inline code span on `line`.
 */
function isInsideBacktickCodeSpan(
  idx: number,
  exemptRanges: ExemptRange[],
  line: string,
): boolean {
  return exemptRanges.some((r) => line[r.start] === "`" && idx >= r.start && idx < r.end);
}

/**
 * Returns true when `rel` escapes a root folder (empty, ".", starts with "..", or absolute).
 */
function escapesFolder(rel: string): boolean {
  return !rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel);
}

/**
 * Validates Markdown image targets (`![alt](target)`) on a single non-fenced line against the
 * rendered-page image rules: remote URIs, absolute paths, backslash paths, outside-folder paths,
 * and non-image extensions are rendered as literal text and ignored; local `.png`/`.jpg`/`.webp`/
 * `.svg` targets inside the document's folder must exist as readable regular files, failing
 * closed when missing, non-file, or unreadable.
 */
function validateMarkdownImagesOnLine(
  line: string,
  lineNum: number,
  exemptRanges: ExemptRange[],
  docPath: string,
  options: LintDesignDocOptions,
): LintViolation[] {
  const violations: LintViolation[] = [];
  const regex = new RegExp(MARKDOWN_IMAGE_REGEX.source, "g");
  let match: RegExpExecArray | null;

  const realPath = options.realPathImpl ?? Deno.realPathSync;
  const statSync = options.statImpl ?? Deno.statSync;
  const checkReadable = options.checkReadableImpl ?? ((filePath: string) => {
    const file = Deno.openSync(filePath, { read: true });
    file.close();
  });

  while ((match = regex.exec(line)) !== null) {
    if (
      isEscapedAt(line, match.index) || isInsideBacktickCodeSpan(match.index, exemptRanges, line)
    ) {
      continue;
    }

    const target = match[2].trim();
    if (
      !target ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target) ||
      target.startsWith("/") ||
      target.includes("\\")
    ) {
      continue;
    }

    const ext = path.extname(target).toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      continue;
    }

    const virtualBase = "/doc-root";
    const virtualRel = path.relative(virtualBase, path.resolve(virtualBase, target));
    if (escapesFolder(virtualRel)) {
      continue;
    }

    const baseDir = options.docDir?.trim() ||
      (docPath.trim() ? path.dirname(path.resolve(expandHome(docPath.trim()))) : "");
    if (!baseDir) {
      violations.push({
        rule: "unreadable-image-file",
        message: `Cannot verify image file "${target}" because the document directory is unknown.`,
        line: lineNum,
        lineContent: line,
      });
      continue;
    }

    const resolvedDocDir = path.resolve(baseDir);
    const resolvedFile = path.resolve(resolvedDocDir, target);
    const rel = path.relative(resolvedDocDir, resolvedFile);
    if (escapesFolder(rel)) {
      continue;
    }

    let realDocDir: string;
    try {
      realDocDir = realPath(resolvedDocDir);
    } catch (err) {
      violations.push({
        rule: "unreadable-image-file",
        message: `Cannot verify image file "${target}": unable to inspect document folder (${
          err instanceof Error ? err.message : String(err)
        }).`,
        line: lineNum,
        lineContent: line,
      });
      continue;
    }

    let realFile: string;
    let stat: Deno.FileInfo;
    try {
      realFile = realPath(resolvedFile);
      const realRel = path.relative(realDocDir, realFile);
      if (escapesFolder(realRel)) {
        continue;
      }
      stat = statSync(realFile);
      if (!stat.isFile) {
        violations.push({
          rule: "missing-image-file",
          message: `Design document image target "${target}" is not a file.`,
          line: lineNum,
          lineContent: line,
        });
        continue;
      }
      checkReadable(realFile);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        violations.push({
          rule: "missing-image-file",
          message: `Design document references missing image file "${target}".`,
          line: lineNum,
          lineContent: line,
        });
      } else {
        violations.push({
          rule: "unreadable-image-file",
          message: `Cannot verify image file "${target}": ${
            err instanceof Error ? err.message : String(err)
          }.`,
          line: lineNum,
          lineContent: line,
        });
      }
    }
  }

  return violations;
}

export function toLocalIsoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** The earlier local/UTC calendar day preserves the existing evening-work date rule. */
export function presentingDay(now: Date): string {
  const utc = now.toISOString().slice(0, 10);
  const local = toLocalIsoDate(now);
  return local < utc ? local : utc;
}

export function lintDesignDoc(
  content: string,
  docPath: string = "",
  options: LintDesignDocOptions = {},
): LintDocResult {
  const violations: LintViolation[] = [];
  const blanked = blankCapturedRuleBlocks(content.split(/\r?\n/));
  const lines = blanked.lines;
  violations.push(...blanked.violations);
  const nowImpl = options.nowImpl ?? (() => new Date());
  const now = nowImpl();
  // Earliest calendar day of today across local and UTC time, so evening local work
  // (where UTC has already rolled over to tomorrow) does not flag today's local date as stale.
  const todayIso = presentingDay(now);

  let inCodeBlock = false;
  let hasBothSurfacesSection = false;
  let inBothSurfacesSection = false;
  let bothSurfacesHeadingLineNum = 0;
  const bothSurfacesLines: Array<{ line: string; lineNum: number }> = [];
  let sawTargetIssueMarker = false;
  let sawBlockquoteAfterMarker = false;
  let inRevisionHistorySection = false;
  let revisionHistoryHeadingFound = false;
  let revisionHistoryHeadingLineNum = 0;
  const revisionHistoryTableLines: Array<{ line: string; lineNum: number }> = [];
  let sawDocumentTitle = false;
  let firstPriorSection: { heading: string; line: number } | null = null;
  let revisionHistoryNotFirstEmitted = false;

  // Patterns for rules
  const statusLineRegex =
    /^\s*(?:[-*+]|\d+\.)?\s*(?:\*{1,2}|_{1,2})?status(?:\*{1,2}|_{1,2})?\s*[:=-]\s*\S+/i;
  const statusHeadingRegex = /^\s*#{1,6}\s+status\s*[:=-]?\s*$/i;

  const gateStateRegexes = [
    /\bgate\s+[12]\s*(?:[:=-]|—)\s*(?:approved|passed|pending|in\s*progress|open|completed|done|rejected|active)\b/gi,
    /\bgate\s+[12]\s+(?:approval\s+state|approval\s+status|state|status)\b/gi,
    /\b(?:approved|passed|pending)\s+at\s+gate\s+[12]\b/gi,
    /\b(?:pending|awaiting)\s+gate\s+[12]\s+approval\b/gi,
    /\bgate\s+[12]\s+(?:approved|passed|pending)\b/gi,
    /\bapproval\s+state\s*[:=-]\s*\S+/gi,
    /\bapproval\s+status\s*[:=-]\s*\S+/gi,
    /\bapproval\s+state\b/gi,
    /\bnothing\s+filed\b/gi,
  ];

  const designCompleteRegexes = [
    /\bdesign\s+complete\b/gi,
    /\bdesign\s+is\s+complete\b/gi,
    /\bdesign\s+completed\b/gi,
  ];

  const revisionNarrationRegexes = [
    /\bwhat\s+changed\b/i,
    /\ban\s+earlier\s+version\s+said\b/i,
    /\ba\s+previous\s+version\s+said\b/i,
    /\ban\s+earlier\s+draft\s+said\b/i,
    /\ba\s+previous\s+draft\s+said\b/i,
    /\bwhy\s+this\s+was\s+withdrawn\b/i,
    /\bwhy\s+this\s+was\s+abandoned\b/i,
    /\bchangelog\b/i,
    /\brevision\s+history\b/i,
    /\bbefore\/after\s+(?:framing|comparison)\b/i,
    /\bbefore\s+and\s+after\s+(?:framing|comparison)\b/i,
    /\bbefore\/after\b/i,
    /\bin\s+(?:an|a)\s+(?:earlier|previous)\s+(?:version|draft|iteration)\b/i,
    /\bthis\s+turned\s+out\s+to\s+be\s+false\b/i,
  ];

  const bareDecisionLabelRegexes = [
    /\bper\s+[DR]-\d+\b/gi,
    /\bper\s+[A-Z]-\d+\b/gi,
    /\b(?:as\s+decided\s+in|under|following|see|from)\s+[DR]-\d+\b/gi,
  ];

  const standaloneDecisionLabelRegexes = [/\b[DR]-\d+\b/g];

  const bothSurfacesHeadingRegex = /^\s*#{1,6}\s+Both surfaces\b/i;
  const revisionHistoryHeadingRegex = /^\s*#{1,6}\s+Revision\s+History\s*$/i;
  const anyHeadingRegex = /^\s*#{1,6}\s+/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    // Toggle fenced code block
    if (/^\s*```/.test(line) || /^\s*~~~/.test(line)) {
      inCodeBlock = !inCodeBlock;
      continue;
    }

    if (inCodeBlock) {
      continue;
    }

    // Check for ## Both surfaces section heading
    if (bothSurfacesHeadingRegex.test(line)) {
      hasBothSurfacesSection = true;
      inBothSurfacesSection = true;
      bothSurfacesHeadingLineNum = lineNum;
    } else if (inBothSurfacesSection && anyHeadingRegex.test(line)) {
      inBothSurfacesSection = false;
    } else if (inBothSurfacesSection) {
      bothSurfacesLines.push({ line, lineNum });
    }

    // Track the '## Revision History' section (web-jam-tools#892): on, from its heading, until the
    // next heading of any level (or end of document). Table rows collected while inside it are
    // validated after this loop by validateRevisionHistoryTable. Also record whether any non-title
    // section heading appears before '## Revision History' (web-jam-tools#1562).
    if (revisionHistoryHeadingRegex.test(line)) {
      revisionHistoryHeadingFound = true;
      revisionHistoryHeadingLineNum = lineNum;
      inRevisionHistorySection = true;
      if (firstPriorSection !== null && !revisionHistoryNotFirstEmitted) {
        violations.push({
          rule: "revision-history-not-first-section",
          message:
            `Design document's '## Revision History' section must be its first section (directly under the title), not after '${firstPriorSection.heading}' (line ${firstPriorSection.line}).`,
          line: lineNum,
          lineContent: line,
        });
        revisionHistoryNotFirstEmitted = true;
      }
    } else if (anyHeadingRegex.test(line)) {
      if (inRevisionHistorySection) {
        inRevisionHistorySection = false;
      }
      const headingLevelMatch = line.match(/^\s*(#{1,6})\s+/);
      if (!sawDocumentTitle && headingLevelMatch?.[1].length === 1) {
        sawDocumentTitle = true;
      } else if (!revisionHistoryHeadingFound && firstPriorSection === null) {
        firstPriorSection = { heading: line.trim(), line: lineNum };
      }
    } else if (inRevisionHistorySection && line.trim().startsWith("|")) {
      revisionHistoryTableLines.push({ line, lineNum });
    }

    // A line self-identifying a cited issue as the target this run was invoked on (see
    // targetIssueInvokedMarkerRegex above) marks that "names a target issue" is true from here
    // on; any blockquote line from this point forward satisfies the verbatim-appendix rule.
    if (
      !sawTargetIssueMarker && targetIssueInvokedMarkerRegex.test(line) &&
      invokedMarkerRegex.test(line)
    ) {
      sawTargetIssueMarker = true;
    }
    if (sawTargetIssueMarker && blockquoteLineRegex.test(line)) {
      sawBlockquoteAfterMarker = true;
    }

    // 1. Status line check
    if (statusLineRegex.test(line) || statusHeadingRegex.test(line)) {
      violations.push({
        rule: "no-status-line",
        message: `Design document contains a status line: "${line.trim()}"`,
        line: lineNum,
        lineContent: line,
      });
    }

    // Ranges on this line that are a mention (inline code span or quoted text) rather than a
    // use — exempt from the banned-phrase rules below (web-jam-tools#797). Unclosed backticks
    // or quotes fail closed: see computeExemptRanges and its helpers.
    const exemptRanges = computeExemptRanges(line);

    // 2. Gate or approval state check
    const gateMatch = firstNonExemptMatch(line, gateStateRegexes, exemptRanges);
    if (gateMatch) {
      violations.push({
        rule: "no-gate-or-approval-state",
        message: `Design document contains gate or approval state: "${gateMatch.text}"`,
        line: lineNum,
        lineContent: line,
      });
    }

    // 3. Phrase "design complete" check
    const designCompleteMatch = firstNonExemptMatch(line, designCompleteRegexes, exemptRanges);
    if (designCompleteMatch) {
      violations.push({
        rule: "no-design-complete",
        message:
          `Design document contains banned phrase "design complete": "${designCompleteMatch.text}"`,
        line: lineNum,
        lineContent: line,
      });
    }

    // 4. Revision narration check
    const isRevHistoryHeading = revisionHistoryHeadingRegex.test(line);
    const isRevHistoryTableLine = inRevisionHistorySection && line.trim().startsWith("|");
    for (const regex of revisionNarrationRegexes) {
      if (regex.source.includes("revision\\s+history")) {
        // The heading/table and explicitly marked verbatim quote lines may name this phrase.
        // A quote marker accepts at most three leading spaces; escaped/indented markers and
        // unmarked continuation lines remain prose, so a malformed quote exempts nothing.
        if (isRevHistoryHeading || isRevHistoryTableLine || /^ {0,3}>/.test(line)) {
          continue;
        }
      }
      const match = line.match(regex);
      if (match) {
        violations.push({
          rule: "no-revision-narration",
          message: `Design document contains revision narration: "${match[0]}"`,
          line: lineNum,
          lineContent: line,
        });
        break;
      }
    }

    // 5. Bare decision labels check
    let bareLabelFound = false;
    const bareLabelMatch = firstNonExemptMatch(line, bareDecisionLabelRegexes, exemptRanges);
    if (bareLabelMatch) {
      violations.push({
        rule: "no-bare-decision-labels",
        message: `Design document contains bare decision label: "${bareLabelMatch.text}"`,
        line: lineNum,
        lineContent: line,
      });
      bareLabelFound = true;
    }

    if (!bareLabelFound) {
      // Check for standalone [DR]-\d+ in prose (not as a decision table definition row `| D-1 |` or `| R-1 |`)
      const isTableDefinitionCell = /^\s*\|\s*[DR]-\d+\s*\|/i.test(line);
      if (!isTableDefinitionCell) {
        const standaloneMatch = firstNonExemptMatch(
          line,
          standaloneDecisionLabelRegexes,
          exemptRanges,
        );
        if (standaloneMatch) {
          violations.push({
            rule: "no-bare-decision-labels",
            message: `Design document contains bare decision label: "${standaloneMatch.text}"`,
            line: lineNum,
            lineContent: line,
          });
        }
      }
    }

    // 6. Issue/PR citation location check (web-jam-tools#1025 follow-up, Josh's ruling
    // 2026-09-16): a design document carries no issue/PR citation outside the Revision History
    // table or a verbatim quote block. `inRevisionHistorySection` is already current for this
    // line — the tracking block above runs before this check on every iteration.
    const isExemptCitationLocation = inRevisionHistorySection || blockquoteLineRegex.test(line);
    if (!isExemptCitationLocation) {
      for (const citation of findCitationsOnLine(line)) {
        violations.push({
          rule: "no-issue-citation-outside-exempt-locations",
          message:
            `Design document contains issue/PR citation "${citation.text}" outside the '## Revision History' table and a verbatim quote block`,
          line: lineNum,
          lineContent: line,
        });
      }
    }

    // 6b. Local Markdown image existence & readability check ("The Rendered Page")
    violations.push(
      ...validateMarkdownImagesOnLine(line, lineNum, exemptRanges, docPath, options),
    );
  }

  // 7. Check for Both surfaces section (web-jam-tools#1146)
  if (!hasBothSurfacesSection) {
    violations.push({
      rule: "require-both-surfaces-section",
      message: "Design document lacks required '## Both surfaces' section",
    });
  } else {
    violations.push(...validateBothSurfacesSection(bothSurfacesLines, bothSurfacesHeadingLineNum));
  }

  // 8. Check for Load-bearing premises section and validate its Proof column
  const premisesTable = readLoadBearingPremisesTable(lines);
  if (!premisesTable.headingFound) {
    violations.push({
      rule: "require-load-bearing-premises-section",
      message: "Design document lacks required '## Load-bearing premises' section",
    });
  } else {
    violations.push(
      ...validateLoadBearingPremisesTable(premisesTable, todayIso, options.premiseRows ?? []),
    );
  }

  // 9. Check for a verbatim appendix when the document names a target issue it was invoked on
  if (sawTargetIssueMarker && !sawBlockquoteAfterMarker) {
    violations.push({
      rule: "require-target-issue-verbatim-appendix",
      message:
        "Design document names a target issue it was invoked on but carries no verbatim blockquote of that issue's directive lines",
    });
  }

  // 10. Check Revision History table and new decision-record rows ("History tables point at the body")
  const docHeadings = collectDocumentHeadings(lines);
  if (revisionHistoryHeadingFound) {
    violations.push(
      ...validateRevisionHistoryTable(
        revisionHistoryTableLines,
        revisionHistoryHeadingLineNum,
        docHeadings,
      ),
    );
  }
  violations.push(...validateDecisionRecordRows(lines, docHeadings, options.decisionRowCount));

  // 10. Body-path check ("Paths the design names"): every path named in the body outside
  // fenced code blocks, the revision table, Load-bearing Premises, Appendix* sections, and
  // "Where Things Live" itself must be covered by "Where Things Live".
  violations.push(...validateBodyPathsListedInWhereThingsLive(lines));

  // 11. Check for copied text of 12 or more consecutive words from another design document's body
  // ("One document owns each rule", web-jam-tools#1636) when the design-documents root option is
  // supplied.
  const rootDir = options.dropboxDir || options.designDocsRoot;
  if (rootDir) {
    violations.push(...checkCopiedTextAcrossDesignDocs(content, docPath, rootDir));
    // 12. Check that no other design claims a file this one implements ("Building waits for
    // Gate 1", web-jam-tools#1815).
    violations.push(...checkImplementedInOverlaps(content, docPath, rootDir));
  }

  return {
    docPath,
    valid: violations.length === 0,
    violations,
  };
}

function hasSpaceOutsideAnglePlaceholders(token: string): boolean {
  let i = 0;
  while (i < token.length) {
    if (token[i] === "<") {
      const closeIdx = token.indexOf(">", i + 1);
      if (closeIdx !== -1) {
        i = closeIdx + 1;
        continue;
      }
    }
    if (/\s/.test(token[i])) {
      return true;
    }
    i++;
  }
  return false;
}

function isWhereThingsLivePathToken(token: string): boolean {
  if (hasSpaceOutsideAnglePlaceholders(token)) {
    return false;
  }
  if (token.startsWith("~/")) {
    return token.length > 2;
  }
  if (token.startsWith("/")) {
    return token.length > 1 && token[1] !== "/";
  }
  return false;
}

function isDesignBodyPathToken(token: string): boolean {
  if (!isWhereThingsLivePathToken(token)) {
    return false;
  }
  if (token.startsWith("~/")) {
    return true;
  }
  return token.indexOf("/", 1) > 1;
}

function extractBacktickCodeTokens(line: string): string[] {
  const ranges = computeBacktickSpanRanges(line);
  const tokens: string[] = [];
  for (const { start, end } of ranges) {
    const rawSpan = line.slice(start, end);
    let runLen = 0;
    while (runLen < rawSpan.length && rawSpan[runLen] === "`") {
      runLen++;
    }
    if (runLen > 0 && rawSpan.length >= runLen * 2) {
      tokens.push(rawSpan.slice(runLen, rawSpan.length - runLen));
    }
  }
  return tokens;
}

function stripOneTrailingSlash(pathStr: string): string {
  return pathStr.length > 1 && pathStr.endsWith("/") ? pathStr.slice(0, -1) : pathStr;
}

function coversPath(coveredRoot: string, normBodyPath: string): boolean {
  if (coveredRoot === "/") {
    return normBodyPath === "/" || normBodyPath.startsWith("/");
  }
  return normBodyPath === coveredRoot || normBodyPath.startsWith(`${coveredRoot}/`);
}

function isBodyPathCovered(bodyPath: string, whereThingsLiveTokens: string[]): boolean {
  const normBody = stripOneTrailingSlash(bodyPath);
  for (const entry of whereThingsLiveTokens) {
    if (coversPath(stripOneTrailingSlash(entry), normBody)) {
      return true;
    }
    const angleIdx = entry.indexOf("<");
    if (angleIdx !== -1) {
      const coveredRoot = stripOneTrailingSlash(entry.slice(0, angleIdx));
      if (coveredRoot.length > 0 && coversPath(coveredRoot, normBody)) {
        return true;
      }
    }
  }
  return false;
}

interface OpenFenceState {
  char: "`" | "~";
  length: number;
  quoteDepth: number;
  listIndent: number;
}

function peelBlockQuotes(
  line: string,
  maxQuotes?: number,
): { quoteDepth: number; content: string } {
  let rest = line;
  let quoteDepth = 0;
  while (maxQuotes === undefined || quoteDepth < maxQuotes) {
    const match = rest.match(/^\s{0,3}>(?: ?)(.*)$/);
    if (!match) break;
    quoteDepth++;
    rest = match[1];
  }
  return { quoteDepth, content: rest };
}

function columnWidth(text: string): number {
  let cols = 0;
  for (const ch of text) {
    if (ch === "\t") {
      cols += 4 - (cols % 4);
    } else {
      cols++;
    }
  }
  return cols;
}

function leadingIndentWidth(text: string): number {
  let indent = 0;
  for (const ch of text) {
    if (ch === " ") {
      indent++;
    } else if (ch === "\t") {
      indent += 4 - (indent % 4);
    } else {
      break;
    }
  }
  return indent;
}

function stripIndentColumns(text: string, maxCols: number): string {
  if (maxCols <= 0) return text;
  let cols = 0;
  let idx = 0;
  while (idx < text.length && cols < maxCols) {
    const ch = text[idx];
    if (ch === " ") {
      cols++;
      idx++;
    } else if (ch === "\t") {
      const step = 4 - (cols % 4);
      if (cols + step <= maxCols) {
        cols += step;
        idx++;
      } else {
        const remainSpaces = " ".repeat(cols + step - maxCols);
        return remainSpaces + text.slice(idx + 1);
      }
    } else {
      break;
    }
  }
  return text.slice(idx);
}

function parseOpeningFence(text: string): { char: "`" | "~"; length: number } | null {
  const match = text.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const fenceRun = match[1];
  const infoString = match[2];
  const fenceChar = fenceRun[0] as "`" | "~";
  if (fenceChar === "`" && infoString.includes("`")) {
    return null;
  }
  return { char: fenceChar, length: fenceRun.length };
}

/**
 * Validates that every backtick-quoted path named in the document body is covered by an entry
 * in the "Where Things Live" section. Excludes fenced code blocks (including inside Markdown
 * block quotes and list containers), the revision table, Load-bearing Premises, any Appendix
 * section, and "Where Things Live" itself.
 */
export function validateBodyPathsListedInWhereThingsLive(lines: string[]): LintViolation[] {
  const whereThingsLiveTokens: string[] = [];
  const bodyPathOccurrences: Array<{ line: number; lineContent: string; token: string }> = [];

  let openFence: OpenFenceState | null = null;
  const listIndentByDepth = new Map<number, number>();
  let loadBearingLevel: number | null = null;
  let appendixLevel: number | null = null;
  let whereThingsLiveLevel: number | null = null;
  let revisionLevel: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (openFence !== null) {
      const peeled = peelBlockQuotes(line, openFence.quoteDepth);
      if (peeled.quoteDepth < openFence.quoteDepth) {
        openFence = null;
      } else {
        const isBlank = !/\S/.test(peeled.content);
        if (
          !isBlank &&
          openFence.listIndent > 0 &&
          leadingIndentWidth(peeled.content) < openFence.listIndent
        ) {
          openFence = null;
        } else {
          const inner = stripIndentColumns(peeled.content, openFence.listIndent);
          const closeMatch = inner.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
          if (
            closeMatch &&
            closeMatch[1][0] === openFence.char &&
            closeMatch[1].length >= openFence.length
          ) {
            openFence = null;
          }
          continue;
        }
      }
    }

    const { quoteDepth, content } = peelBlockQuotes(line);
    const isBlank = !/\S/.test(content);
    const indent = leadingIndentWidth(content);
    const activeListIndent = listIndentByDepth.get(quoteDepth) ?? 0;

    if (!isBlank && indent < activeListIndent) {
      listIndentByDepth.delete(quoteDepth);
    }

    const listMarkerMatch = content.match(/^(\s{0,3}(?:[-+*]|\d{1,9}[.)])\s+)(.*)$/);
    if (listMarkerMatch) {
      const markerIndent = columnWidth(listMarkerMatch[1]);
      listIndentByDepth.set(quoteDepth, markerIndent);
      const markerFence = parseOpeningFence(listMarkerMatch[2]);
      if (markerFence) {
        openFence = { ...markerFence, quoteDepth, listIndent: markerIndent };
        continue;
      }
    } else {
      const containerIndent = listIndentByDepth.get(quoteDepth) ?? 0;
      const fenceCandidate = containerIndent > 0 && indent >= containerIndent
        ? stripIndentColumns(content, containerIndent)
        : content;
      const fence = parseOpeningFence(fenceCandidate);
      if (fence) {
        openFence = {
          ...fence,
          quoteDepth,
          listIndent: indent >= containerIndent ? containerIndent : 0,
        };
        continue;
      }
    }

    if (quoteDepth === 0) {
      const headingMatch = content.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*$/);
      if (headingMatch) {
        const level = headingMatch[1].length;
        const headingText = headingMatch[2].replace(/\s+#+\s*$/, "").trim();

        if (loadBearingLevel !== null && level <= loadBearingLevel) loadBearingLevel = null;
        if (appendixLevel !== null && level <= appendixLevel) appendixLevel = null;
        if (whereThingsLiveLevel !== null && level <= whereThingsLiveLevel) {
          whereThingsLiveLevel = null;
        }
        if (revisionLevel !== null && level <= revisionLevel) revisionLevel = null;

        if (loadBearingLevel === null && appendixLevel === null) {
          if (/^load-bearing\s+premises\b/i.test(headingText)) {
            loadBearingLevel = level;
          } else if (/^appendix\b/i.test(headingText)) {
            appendixLevel = level;
          } else if (
            whereThingsLiveLevel === null &&
            /^["']?where\s+things\s+live["']?\b/i.test(headingText)
          ) {
            whereThingsLiveLevel = level;
          } else if (
            whereThingsLiveLevel === null &&
            revisionLevel === null &&
            /^revision\s+history\b/i.test(headingText)
          ) {
            revisionLevel = level;
          }
        }
      }
    }

    if (loadBearingLevel !== null || appendixLevel !== null) {
      continue;
    }

    if (whereThingsLiveLevel !== null) {
      for (const token of extractBacktickCodeTokens(content)) {
        if (isWhereThingsLivePathToken(token)) {
          whereThingsLiveTokens.push(token);
        }
      }
      continue;
    }

    if (quoteDepth === 0 && revisionLevel !== null && content.trim().startsWith("|")) {
      continue;
    }

    for (const token of extractBacktickCodeTokens(content)) {
      if (isDesignBodyPathToken(token)) {
        bodyPathOccurrences.push({ line: lineNum, lineContent: line, token });
      }
    }
  }

  const violations: LintViolation[] = [];
  for (const occ of bodyPathOccurrences) {
    if (!isBodyPathCovered(occ.token, whereThingsLiveTokens)) {
      violations.push({
        rule: "body-path-missing-from-where-things-live",
        line: occ.line,
        lineContent: occ.lineContent,
        message:
          `Line ${occ.line}: path "${occ.token}" named in the design body is not covered by "Where Things Live"`,
      });
    }
  }
  return violations;
}

/**
 * Reads and lints a design document file from disk.
 */
export async function lintDesignDocFile(
  filePath: string,
  options: LintDesignDocOptions = {},
): Promise<LintDocResult> {
  if (!filePath || filePath.trim() === "") {
    throw new Error("Design document path is required");
  }

  const absPath = path.resolve(expandHome(filePath.trim()));

  let content: string;
  try {
    content = await Deno.readTextFile(absPath);
  } catch (err) {
    throw new Error(
      `Design document not found or cannot be read at ${absPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (content.trim() === "") {
    throw new Error(`Design document at ${absPath} is empty`);
  }

  const record = await loadGate1Record(absPath, { stateDir: options.stateDir });
  return lintDesignDoc(content, absPath, {
    ...options,
    premiseRows: record?.premiseRows ?? [],
    decisionRowCount: options.decisionRowCount ?? record?.decisionRowCount,
  });
}

/**
 * CLI runner for deno task design:lint-doc <doc.md>.
 */
export async function runLintDocCli(
  args: string[],
  options: Pick<
    LintDesignDocOptions,
    | "nowImpl"
    | "stateDir"
    | "dropboxDir"
    | "designDocsRoot"
    | "docDir"
    | "realPathImpl"
    | "statImpl"
    | "checkReadableImpl"
  > = {},
): Promise<number> {
  const flags = parseArgs(args, {
    boolean: ["help", "json"],
    string: ["doc", "state-dir", "dropbox-dir"],
    alias: {
      h: "help",
      j: "json",
    },
    default: {
      help: false,
      json: false,
    },
  });

  if (flags.help) {
    console.log(`Usage: deno task design:lint-doc <doc.md> [options]

Checks a design document against the skill's body rules:
  - Fails if the document contains a status line (e.g. Status: Approved).
  - Fails if the document contains a gate or approval state (e.g. Gate 1 approval state).
  - Fails if the document contains the phrase "design complete" (case-insensitive).
  - Fails if the document contains revision narration ("what changed", "an earlier version said").
  - Fails if the document contains bare decision labels ("per D-7", "R-39").
  - Fails if the document lacks a "## Both surfaces" section.
  - Fails if the document lacks a "## Load-bearing premises" section, or that section's Proof
    column has a cell that is empty, "N/A", or hedged, or its table is structurally malformed
    (separator row missing/misplaced, no data rows, a duplicate row, or a ragged row).
  - Fails if the "## Load-bearing premises" table has no "Proved" column, or a row's Proved date
    is missing or malformed; an earlier date passes only when the premise, proof and date
    exactly match a stored Gate 1 row. An unreadable record refuses the check.
  - Fails if "## Revision History" is present and is not the document's first section.
  - Fails if the document names a target issue it was invoked on but carries no verbatim
    blockquote of that issue's directive lines.
  - Fails if the newest Revision History row lacks valid section links/headings or carries code-review
    tokens (backtick spans, repo paths, CLI long flags), or if new decision-record rows after the
    stored Gate 1 count fail to name an existing heading in double quotation marks.
  - Fails if the document's body names a path not covered by "Where Things Live".
  - Fails if a local Markdown image file (.png, .jpg, .webp, .svg) does not exist or cannot be
    read (failing closed, naming the path).
  - Fails if the document's body shares a run of 12 or more consecutive words with another design
    document's body. When another design document cannot be read, refuses naming it.
  - Fails if a file or folder on the "- Implemented in" line in "Where Things Live" is also
    claimed by another design document, or such a line cannot be read.

Arguments:
  <doc.md>        Path to design document markdown file

Options:
  --doc <path>          Explicit design document path
  --state-dir <path>    Override Gate 1 state directory
  --dropbox-dir <path>  Override design-documents root directory
  -j, --json            Output result as JSON
  -h, --help            Show this help message
`);
    return 0;
  }

  const docPath = flags.doc || (flags._.length > 0 ? String(flags._[0]) : "");
  if (!docPath) {
    console.error("Error: Missing required design document path.");
    console.error("Usage: deno task design:lint-doc <doc.md>");
    return 1;
  }

  try {
    const result = await lintDesignDocFile(docPath, {
      ...options,
      stateDir: flags["state-dir"] || options.stateDir,
      dropboxDir: flags["dropbox-dir"] || options.dropboxDir || options.designDocsRoot,
    });

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.valid) {
      console.log(`[design:lint-doc] PASS: ${result.docPath} satisfies all design document rules.`);
    } else {
      console.error(
        `[design:lint-doc] FAIL: ${result.docPath} has ${result.violations.length} violation(s):`,
      );
      for (const v of result.violations) {
        const location = v.line ? ` (line ${v.line})` : "";
        console.error(`  - [${v.rule}]${location} ${v.message}`);
      }
    }

    return result.valid ? 0 : 1;
  } catch (err) {
    console.error(`[design:lint-doc] Error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

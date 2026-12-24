// src/design-issue/check_copies.ts
// Shared copied-word detection ("One document owns each rule") and push-time copy check
// (`deno task design:check-copies`, web-jam-tools#1813).

import { parseArgs } from "@std/cli/parse-args";
import * as path from "@std/path";
import {
  capturedRuleEndMarker,
  isValidSlug,
  parseCapturedRuleMarker,
} from "../../scripts/consume_memory_rules.ts";
import { expandHome, isDesignDocFilename, resolveDesignDocsRoot } from "./gate1.ts";
import type { LintViolation } from "./lint_doc.ts";
import {
  checkedSkillDraft,
  checkMoveHistory,
  livePath,
  masterPath,
  physicalRoot,
  readRegular,
  type SkillMove,
  skillMoves,
  toolsClone,
} from "./skill_design.ts";

export const EXCLUDED_COPIED_TEXT_FOLDERS = new Set([
  "resume-records",
  "claude-backup",
  "backups",
]);
export const MIN_COPIED_WORD_RUN = 12;

const BLOCKQUOTE_LINE_RE = /^\s*>/;
const LIST_MARKER_RE = /^(?:([-+*])|(\d{1,9})([.)]))(?=[ \t]|$)([ \t]*)/;
const THEMATIC_BREAK_RE = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

export interface BodyWord {
  norm: string;
  raw: string;
  line: number;
}

export interface CopiedWordRun {
  wordCount: number;
  sharedWords: string;
  line: number;
}

export interface DesignDocIndexEntry {
  docPath: string;
  words: BodyWord[];
  grams: Map<string, number[]>;
}

export interface DiffFileHunks {
  filePath: string;
  addedRanges: Array<{ start: number; end: number }>;
}

export interface CheckCopyViolation {
  file: string;
  designDoc: string;
  wordCount: number;
  sharedWords: string;
  line: number;
  message: string;
}

export interface CheckCopiesOptions {
  repoDir?: string;
  range?: string;
  wholeFiles?: string[];
  dropboxDir?: string;
  designDocsRoot?: string;
}

export interface CheckCopiesResult {
  ok: boolean;
  violations: CheckCopyViolation[];
}

function isExcludedCopiedTextSectionHeading(headingText: string): boolean {
  const h = headingText.trim();
  if (/^Revision\s+History\b/i.test(h)) return true;
  if (/\bdecisions?\b/i.test(h) && /\b(?:record|log|table|appendix)\b/i.test(h)) return true;
  if (/^Decisions?\b/i.test(h)) return true;
  if (/^Load-bearing\s+premises\b/i.test(h)) return true;
  if (/^Both\s+surfaces\b/i.test(h)) return true;
  if (/^Where\s+things\s+live\b/i.test(h)) return true;
  if (/^Appendix\b/i.test(h)) return true;
  return false;
}

function preserveNewlinesAsSpaces(match: string): string {
  return match.replace(/[^\n]/g, " ");
}

function blankInlineCode(paragraph: string): string {
  const runs = [...paragraph.matchAll(/`+/g)];
  const nextByLength = new Map<number, number>();
  const closingRuns = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const length = runs[i][0].length;
    const next = nextByLength.get(length);
    if (next !== undefined) closingRuns.set(i, next);
    nextByLength.set(length, i);
  }

  let result = "";
  let offset = 0;
  for (let i = 0; i < runs.length; i++) {
    const closing = closingRuns.get(i);
    if (closing === undefined) continue;
    const start = runs[i].index;
    const end = runs[closing].index + runs[closing][0].length;
    result += paragraph.slice(offset, start) +
      preserveNewlinesAsSpaces(paragraph.slice(start, end));
    offset = end;
    i = closing;
  }
  return result + paragraph.slice(offset);
}

function indentColumn(whitespace: string, start = 0): number {
  let column = start;
  for (const char of whitespace) column += char === "\t" ? 4 - column % 4 : 1;
  return column;
}

interface ListItem {
  contentIndent: number;
  delimiter: string;
}

interface ListItemMarker extends ListItem {
  startNumber: number | null;
  content: string;
  startsIndentedCode: boolean;
}

function readListItem(text: string, indent: number): ListItemMarker | null {
  if (THEMATIC_BREAK_RE.test(text)) return null;
  const marker = text.match(LIST_MARKER_RE);
  if (!marker) return null;
  const markerEnd = indent + marker[0].length - marker[4].length;
  const padding = indentColumn(marker[4], markerEnd) - markerEnd;
  return {
    contentIndent: markerEnd + (padding > 4 ? 1 : Math.max(1, padding)),
    delimiter: marker[1] ?? marker[3],
    startNumber: marker[2] === undefined ? null : Number(marker[2]),
    content: text.slice(marker[0].length),
    startsIndentedCode: padding > 4,
  };
}

function blankCodeByParagraph(originalLines: string[], bodyWithoutHtml: string): string {
  const maskedLines = bodyWithoutHtml.split("\n");
  const parts: string[] = [];
  const items: ListItem[] = [];
  let start = 0;
  let inParagraph = false;

  for (const [index, line] of originalLines.entries()) {
    const whitespace = line.match(/^[ \t]*/)?.[0] ?? "";
    const indent = indentColumn(whitespace);
    const text = line.slice(whitespace.length);
    const depth = items.findLastIndex((item) => indent >= item.contentIndent) + 1;
    const blockIndent = items[depth - 1]?.contentIndent ?? 0;
    const canStartBlock = indent - blockIndent <= 3;
    const divider = canStartBlock && THEMATIC_BREAK_RE.test(text);
    const item = canStartBlock ? readListItem(text, indent) : null;
    // A new ordered list may interrupt prose only at 1. Siblings use the same delimiter
    // and may appear with any number, including after a lazy continuation of the item.
    const startsItem: boolean = item !== null && (items[depth]?.delimiter === item.delimiter ||
      !inParagraph ||
      (item.content !== "" && (item.startNumber === null || item.startNumber === 1)));

    if ((!inParagraph || text === "" || divider || startsItem) && index > start) {
      parts.push(blankInlineCode(maskedLines.slice(start, index).join("\n")));
      start = index;
    }
    let paragraphText = text;
    if (startsItem && item) {
      items.length = depth;
      // A new item's first block can itself be a list, as in `- 1. First nested item`.
      let nested: ListItemMarker | null = item;
      while (nested) {
        items.push({ contentIndent: nested.contentIndent, delimiter: nested.delimiter });
        paragraphText = nested.content;
        nested = nested.startsIndentedCode
          ? null
          : readListItem(nested.content, nested.contentIndent);
      }
    } else if (divider || (!inParagraph && text !== "")) {
      items.length = depth;
    }
    inParagraph = paragraphText !== "" && !divider &&
      (!startsItem || !THEMATIC_BREAK_RE.test(paragraphText));
  }
  parts.push(blankInlineCode(maskedLines.slice(start).join("\n")));
  return parts.join("\n");
}

const HTML_BLOCK_TAGS =
  "address|article|aside|blockquote|body|center|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|header|html|iframe|li|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul";
const HTML_BLOCK_OPEN = new RegExp(`^ {0,3}<(${HTML_BLOCK_TAGS})(?=[\\s/>]|$)`, "i");

const HTML_OPEN_TAG = /<([a-z0-9]+)(?=[\s/>])[^>]*?(\/?)>/gi;
const HTML_CLOSE_TAG = /<\/([a-z0-9]+)\s*>/gi;

/** The line a block-level HTML element closes on, or null when its tag is never closed. */
function htmlBlockEnd(lines: string[], start: number, tag: string): number | null {
  const targetTag = tag.toLowerCase();
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    for (const open of lines[i].matchAll(HTML_OPEN_TAG)) {
      if (open[1].toLowerCase() === targetTag && open[2] !== "/") depth++;
    }
    for (const close of lines[i].matchAll(HTML_CLOSE_TAG)) {
      if (close[1].toLowerCase() === targetTag) depth--;
    }
    if (depth <= 0) return i;
  }
  return null;
}

/**
 * Blanks every complete block-level HTML element, from its opening line to its closing line, so
 * the text inside it is not compared. An element that is never closed ends at the next blank line.
 * Line positions are kept.
 */
function blankHtmlBlocks(lines: string[]): string[] {
  const kept = [...lines];
  for (let i = 0; i < kept.length; i++) {
    const open = kept[i].match(HTML_BLOCK_OPEN);
    if (!open) continue;
    let end = htmlBlockEnd(kept, i, open[1]);
    if (end === null) {
      end = i;
      while (end + 1 < kept.length && kept[end + 1].trim() !== "") end++;
    }
    for (let j = i; j <= end; j++) kept[j] = "";
    i = end;
  }
  return kept;
}

/**
 * Finds captured memory rule blocks (web-jam-tools#1317). Returns the document lines with every
 * line of a well-formed block blanked (line numbers unchanged) plus one violation per malformed
 * marker. Malformed markers exempt nothing (fail closed): a block holding a malformed marker is
 * not blanked. The first whole-line END marker with the block's slug closes it, as in
 * captureAndVerifyRulesInDesignDoc; markers inside a fenced code block are not markers.
 */
export function blankCapturedRuleBlocks(
  rawLines: string[],
): { lines: string[]; violations: LintViolation[] } {
  const lines = [...rawLines];
  const violations: LintViolation[] = [];
  const isFence = (line: string) => /^\s*```/.test(line) || /^\s*~~~/.test(line);
  const malformed = (i: number, why: string) =>
    violations.push({
      rule: "captured-rule-block-malformed",
      message: `Captured rule marker is malformed (${why}): "${rawLines[i].trim()}"`,
      line: i + 1,
      lineContent: rawLines[i],
    });
  let inFence = false;
  // An unmatched START stays open to the end of the document, so nothing after it is exempted.
  let unclosedStartOpen = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (isFence(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const marker = parseCapturedRuleMarker(line);
    if (!marker) continue;
    if (!isValidSlug(marker.slug)) {
      malformed(i, "invalid slug");
      continue;
    }
    if (marker.kind === "END") {
      malformed(i, "END marker with no open block");
      continue;
    }
    if (unclosedStartOpen) {
      malformed(i, "START marker while another block is open");
      continue;
    }
    const endMarker = capturedRuleEndMarker(marker.slug);
    const end = rawLines.findIndex((l, j) => j > i && l.trimEnd() === endMarker);
    if (end === -1) {
      malformed(i, "START marker with no later END marker of the same slug");
      unclosedStartOpen = true;
      continue;
    }
    // Inspect every marker inside the block; any malformed one leaves the whole block linted.
    let innerFence = false;
    let clean = true;
    const nestedOpen = new Map<string, number>();
    for (let j = i + 1; j < end; j++) {
      if (isFence(rawLines[j])) {
        innerFence = !innerFence;
        continue;
      }
      if (innerFence) continue;
      const inner = parseCapturedRuleMarker(rawLines[j]);
      if (!inner) continue;
      if (!isValidSlug(inner.slug)) {
        malformed(j, "invalid slug");
        clean = false;
      } else if (inner.kind === "START") {
        malformed(j, "START marker while another block is open");
        nestedOpen.set(inner.slug, (nestedOpen.get(inner.slug) ?? 0) + 1);
        clean = false;
      } else if (inner.kind === "END") {
        const open = nestedOpen.get(inner.slug) ?? 0;
        if (open > 0) {
          nestedOpen.set(inner.slug, open - 1);
        } else {
          malformed(j, "END marker with no open block");
          clean = false;
        }
      }
    }
    if (clean) {
      for (let j = i; j <= end; j++) lines[j] = "";
    }
    i = end;
  }
  return { lines, violations };
}

/**
 * Extracts normalized consecutive words from a markdown document's body for "One document owns each
 * rule". Leaves out captured rule blocks, fenced code blocks, anything in backticks or double
 * quotes, raw HTML, verbatim quotes (`>`), the revision table, the decision record, the
 * `Load-bearing Premises`, `Both Surfaces` and `Where Things Live` sections, and every section
 * whose heading begins `Appendix`.
 */
export function extractDesignBodyWords(content: string): BodyWord[] {
  const { lines } = blankCapturedRuleBlocks(content.split(/\r?\n/));
  const keptLines: string[] = [];
  // The opening fence's character and length: only a fence of the same character, at least as
  // long and with nothing after it closes the block, so a shorter fence inside it is plain text.
  let openFence: { char: string; length: number } | null = null;
  let excludedSectionLevel: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (openFence) {
      if (
        fence && fence[1][0] === openFence.char && fence[1].length >= openFence.length &&
        fence[2].trim() === ""
      ) openFence = null;
      keptLines.push("");
      continue;
    }
    // A backtick fence's info string holds no backtick, so a line like ```code``` is inline code.
    if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      openFence = { char: fence[1][0], length: fence[1].length };
      keptLines.push("");
      continue;
    }

    const headingMatch = line.match(/^\s*(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      if (excludedSectionLevel !== null && level <= excludedSectionLevel) {
        excludedSectionLevel = null;
      }
      if (excludedSectionLevel === null && isExcludedCopiedTextSectionHeading(headingText)) {
        excludedSectionLevel = level;
      }
      keptLines.push("");
      continue;
    }

    if (excludedSectionLevel !== null || BLOCKQUOTE_LINE_RE.test(line)) {
      keptLines.push("");
      continue;
    }

    keptLines.push(line);
  }

  const originalLines = blankHtmlBlocks(keptLines);
  const bodyWithoutHtml = originalLines.join("\n")
    .replace(/<!--[\s\S]*?-->/g, preserveNewlinesAsSpaces)
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, preserveNewlinesAsSpaces)
    .replace(/<style\b[\s\S]*?<\/style>/gi, preserveNewlinesAsSpaces)
    .replace(/<\/?[A-Za-z!][^>\n]*>/g, preserveNewlinesAsSpaces);

  // Use the original paragraph boundaries. A tag-only line can become blank when masked,
  // but backticks inside HTML still must not supply delimiters. Masking preserves line numbers.
  let bodyText = blankCodeByParagraph(originalLines, bodyWithoutHtml);

  // Strip double-quoted spans (straight and curly).
  bodyText = bodyText.replace(/"(?:\\.|[^"\\\n]|\n(?!\s*\n))*"/g, preserveNewlinesAsSpaces);
  bodyText = bodyText.replace(
    /\u201c(?:[^\u201d\n]|\n(?!\s*\n))*\u201d/g,
    preserveNewlinesAsSpaces,
  );

  const cleanedLines = bodyText.split("\n");
  const words: BodyWord[] = [];
  for (let i = 0; i < cleanedLines.length; i++) {
    const line = cleanedLines[i];
    for (const match of line.matchAll(/[A-Za-z0-9]+(?:['\u2019-][A-Za-z0-9]+)*/g)) {
      const raw = match[0];
      const norm = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (norm) {
        words.push({ norm, raw, line: i + 1 });
      }
    }
  }
  return words;
}

/** Lists design document files under the given design-documents root. */
export function listDesignDocsUnderRoot(
  rootDir: string,
  label = "design:lint-doc",
  stateDir?: string,
  inventory?: Map<string, string>,
): string[] {
  const absRoot = physicalRoot(path.resolve(expandHome(rootDir.trim())));
  let rootEntries: Deno.DirEntry[];
  try {
    rootEntries = [...Deno.readDirSync(absRoot)];
  } catch (err) {
    if (err instanceof Deno.errors.NotFound && label === "design:lint-doc") {
      return [];
    }
    throw new Error(
      `Refusing ${label}: design-documents root cannot be read at ${absRoot}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  const found: string[] = [];
  for (const entry of rootEntries) {
    if (entry.name.startsWith(".") || EXCLUDED_COPIED_TEXT_FOLDERS.has(entry.name)) {
      continue;
    }
    const entryPath = path.join(absRoot, entry.name);
    if (entry.isDirectory) {
      let themeEntries: Deno.DirEntry[];
      try {
        themeEntries = [...Deno.readDirSync(entryPath)];
      } catch (err) {
        throw new Error(
          `Refusing ${label}: theme folder cannot be read at ${entryPath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      for (const child of themeEntries) {
        if (child.isFile && isDesignDocFilename(child.name)) {
          found.push(path.join(entryPath, child.name));
        }
      }
    } else if (entry.isFile && isDesignDocFilename(entry.name)) {
      found.push(entryPath);
    }
  }

  const masters = new Set(found);
  for (const move of skillMoves(absRoot, stateDir)) {
    masters.delete(move.source);
    masters.add(masterPath([move], move.source, inventory));
  }
  return [...masters].sort();
}

function buildWordGramIndex(words: BodyWord[]): Map<string, number[]> {
  const grams = new Map<string, number[]>();
  for (let j = 0; j + MIN_COPIED_WORD_RUN <= words.length; j++) {
    const gram = words
      .slice(j, j + MIN_COPIED_WORD_RUN)
      .map((w) => w.norm)
      .join(" ");
    const list = grams.get(gram);
    if (list) {
      list.push(j);
    } else {
      grams.set(gram, [j]);
    }
  }
  return grams;
}

/** Finds all maximal runs of >= MIN_COPIED_WORD_RUN consecutive normalized words. */
export function findCopiedRuns(
  docWords: BodyWord[],
  otherWords: BodyWord[],
  otherGrams: Map<string, number[]>,
): CopiedWordRun[] {
  if (docWords.length < MIN_COPIED_WORD_RUN || otherWords.length < MIN_COPIED_WORD_RUN) {
    return [];
  }
  const runs: CopiedWordRun[] = [];
  for (let i = 0; i + MIN_COPIED_WORD_RUN <= docWords.length; i++) {
    const gram = docWords
      .slice(i, i + MIN_COPIED_WORD_RUN)
      .map((w) => w.norm)
      .join(" ");
    const matchStarts = otherGrams.get(gram);
    if (!matchStarts) continue;

    let bestLen = MIN_COPIED_WORD_RUN;
    for (const j of matchStarts) {
      let len = MIN_COPIED_WORD_RUN;
      while (
        i + len < docWords.length &&
        j + len < otherWords.length &&
        docWords[i + len].norm === otherWords[j + len].norm
      ) {
        len++;
      }
      if (len > bestLen) {
        bestLen = len;
      }
    }

    const sharedWords = docWords
      .slice(i, i + bestLen)
      .map((w) => w.raw)
      .join(" ");
    runs.push({
      wordCount: bestLen,
      sharedWords,
      line: docWords[i].line,
    });
    i += bestLen - 1;
  }
  return runs;
}

function resolveRealPathOrSelf(absPath: string): string {
  try {
    return Deno.realPathSync(absPath);
  } catch {
    return absPath;
  }
}

/** Loads and indexes every design document under `rootDir` (refusing if any cannot be read). */
export function loadDesignDocsIndex(
  rootDir: string,
  options: { excludeDocPath?: string; label?: string; stateDir?: string } = {},
): DesignDocIndexEntry[] {
  const label = options.label ?? "design:lint-doc";
  const inventory = new Map<string, string>();
  const otherPaths = listDesignDocsUnderRoot(rootDir, label, options.stateDir, inventory);
  if (otherPaths.length === 0) return [];

  const absDocPath = options.excludeDocPath
    ? path.resolve(expandHome(options.excludeDocPath.trim()))
    : "";
  const realDocPath = absDocPath ? resolveRealPathOrSelf(absDocPath) : null;

  const entries: DesignDocIndexEntry[] = [];
  for (const otherPath of otherPaths) {
    const resolvedOther = path.resolve(otherPath);
    if (absDocPath && resolvedOther === absDocPath) {
      continue;
    }
    if (realDocPath !== null && !inventory.has(resolvedOther)) {
      let realOther: string | null = null;
      try {
        realOther = Deno.realPathSync(resolvedOther);
      } catch {
        realOther = null;
      }
      if (realOther !== null && realOther === realDocPath) {
        continue;
      }
    }

    let otherContent: string;
    try {
      otherContent = inventory.get(resolvedOther) ?? Deno.readTextFileSync(resolvedOther);
    } catch (err) {
      const noun = label === "design:lint-doc" ? "another design document" : "design document";
      throw new Error(
        `Refusing ${label}: ${noun} cannot be read at ${resolvedOther}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    const words = extractDesignBodyWords(otherContent);
    if (words.length < MIN_COPIED_WORD_RUN) {
      continue;
    }
    entries.push({
      docPath: resolvedOther,
      words,
      grams: buildWordGramIndex(words),
    });
  }

  return entries;
}

/** Checks a design document's body against every other design document under `rootDir`. */
export function checkCopiedTextAcrossDesignDocs(
  content: string,
  docPath: string,
  rootDir: string,
  stateDir?: string,
): LintViolation[] {
  const index = loadDesignDocsIndex(rootDir, {
    stateDir,
    excludeDocPath: docPath,
    label: "design:lint-doc",
  });
  if (index.length === 0) return [];

  const docWords = extractDesignBodyWords(content);
  if (docWords.length < MIN_COPIED_WORD_RUN) return [];

  const violations: LintViolation[] = [];
  for (const other of index) {
    for (const run of findCopiedRuns(docWords, other.words, other.grams)) {
      violations.push({
        rule: "no-copied-text",
        message: `Design document ${
          docPath || "<document>"
        } shares a run of ${run.wordCount} consecutive words with ${other.docPath}: "${run.sharedWords}"`,
        line: run.line,
      });
    }
  }
  return violations;
}

/** Returns true when `relPath` is an instruction file subject to push-time copy checks. */
export function isTargetCopyCheckFile(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normalized.startsWith("skills/") || normalized.startsWith("docs/")) {
    return true;
  }
  const base = path.basename(normalized);
  return base === "AGENTS.md" || base === "CLAUDE.md";
}

/** Parses `git diff -U0` output into per-file 1-based inclusive added line ranges. */
export function parseUnifiedDiffAddedRanges(diffText: string): DiffFileHunks[] {
  const files: DiffFileHunks[] = [];
  let current: DiffFileHunks | null = null;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      current = null;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).replace(/\t$/, "");
      if (target === "/dev/null") {
        current = null;
        continue;
      }
      const filePath = target.startsWith("b/") ? target.slice(2) : target;
      current = { filePath, addedRanges: [] };
      files.push(current);
      continue;
    }
    if (current && line.startsWith("@@ ")) {
      const match = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (!match) continue;
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      if (count > 0) {
        current.addedRanges.push({ start, end: start + count - 1 });
      }
    }
  }
  return files;
}

function runGit(
  repoDir: string,
  args: string[],
): { code: number; stdout: string; stderr: string } {
  const res = new Deno.Command("git", {
    args: ["-C", repoDir, ...args],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).outputSync();
  return {
    code: res.code,
    stdout: new TextDecoder().decode(res.stdout),
    stderr: new TextDecoder().decode(res.stderr),
  };
}

interface CheckedFileSlice {
  displayPath: string;
  content: string;
  addedRanges?: Array<{ start: number; end: number }>;
}

function collectDiffSlicesForCommitPair(
  repoDir: string,
  baseRev: string,
  targetRev: string | null,
): CheckedFileSlice[] {
  const diffArgs = ["-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff"];
  diffArgs.push(baseRev);
  if (targetRev !== null) diffArgs.push(targetRev);

  const diffRes = runGit(repoDir, diffArgs);
  if (diffRes.code !== 0) {
    throw new Error(
      `Refusing design:check-copies: git diff failed in ${repoDir}: ${diffRes.stderr.trim()}`,
    );
  }

  const slices: CheckedFileSlice[] = [];
  for (const entry of parseUnifiedDiffAddedRanges(diffRes.stdout)) {
    if (!isTargetCopyCheckFile(entry.filePath) || entry.addedRanges.length === 0) {
      continue;
    }
    let content: string;
    if (targetRev !== null) {
      const showRes = runGit(repoDir, ["show", `${targetRev}:${entry.filePath}`]);
      if (showRes.code !== 0) {
        throw new Error(
          `Refusing design:check-copies: could not read ${entry.filePath} at ${targetRev}: ${showRes.stderr.trim()}`,
        );
      }
      content = showRes.stdout;
    } else {
      const absFile = path.resolve(repoDir, entry.filePath);
      try {
        content = Deno.readTextFileSync(absFile);
      } catch (err) {
        throw new Error(
          `Refusing design:check-copies: could not read ${entry.filePath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    slices.push({
      displayPath: entry.filePath,
      content,
      addedRanges: entry.addedRanges,
    });
  }
  return slices;
}

function listUpstreamExclusions(repoDir: string, tipSha: string): string[] {
  const remotes = runGit(repoDir, [
    "for-each-ref",
    "--format=%(objectname) %(refname)",
    "refs/remotes",
  ]);
  const exclusions: string[] = [];
  if (remotes.code === 0 && remotes.stdout.trim() !== "") {
    for (const line of remotes.stdout.trim().split(/\r?\n/)) {
      const [sha, refName] = line.split(/\s+/, 2);
      if (!sha || !refName || sha === tipSha) continue;
      const isDescendant = runGit(repoDir, ["merge-base", "--is-ancestor", tipSha, sha]);
      if (isDescendant.code === 1) {
        exclusions.push(refName);
      }
    }
    return exclusions;
  }

  for (const branch of ["refs/heads/dev", "refs/heads/main"]) {
    const rev = runGit(repoDir, ["rev-parse", "--verify", "--quiet", branch]);
    if (rev.code !== 0) continue;
    const sha = rev.stdout.trim();
    if (sha === tipSha) continue;
    const isDescendant = runGit(repoDir, ["merge-base", "--is-ancestor", tipSha, sha]);
    if (isDescendant.code === 1) {
      exclusions.push(branch);
    }
  }
  return exclusions;
}

function blameLinesFromCommits(
  repoDir: string,
  tipSha: string,
  filePath: string,
  targetCommits: Set<string>,
): Array<{ start: number; end: number }> {
  const blameRes = runGit(repoDir, ["blame", "--line-porcelain", tipSha, "--", filePath]);
  if (blameRes.code !== 0) {
    throw new Error(
      `Refusing design:check-copies: git blame failed for ${filePath} at ${tipSha}: ${blameRes.stderr.trim()}`,
    );
  }
  const addedLines: number[] = [];
  let expectingHeader = true;
  for (const line of blameRes.stdout.split("\n")) {
    if (expectingHeader) {
      const match = line.match(/^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/);
      if (match) {
        if (targetCommits.has(match[1])) {
          addedLines.push(Number(match[2]));
        }
        expectingHeader = false;
      }
    } else if (line.startsWith("\t")) {
      expectingHeader = true;
    }
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const lineNum of addedLines) {
    const last = ranges[ranges.length - 1];
    if (last && lineNum === last.end + 1) {
      last.end = lineNum;
    } else {
      ranges.push({ start: lineNum, end: lineNum });
    }
  }
  return ranges;
}

function collectEffectiveTipSlices(
  repoDir: string,
  targetCommits: Set<string>,
  tipSha: string,
  moves: SkillMove[],
): CheckedFileSlice[] {
  if (targetCommits.size === 0) return [];

  const allCommits = Array.from(targetCommits);
  const candidateSet = new Set<string>();
  const CHUNK_SIZE = 100;
  for (let i = 0; i < allCommits.length; i += CHUNK_SIZE) {
    const chunk = allCommits.slice(i, i + CHUNK_SIZE);
    const changedRes = runGit(
      repoDir,
      [
        "-c",
        "core.quotePath=false",
        "log",
        "--no-walk",
        "--name-only",
        "-m",
        "--format=",
        ...chunk,
      ],
    );
    if (changedRes.code !== 0) {
      throw new Error(
        `Refusing design:check-copies: failed to inspect commits at ${tipSha}: ${changedRes.stderr.trim()}`,
      );
    }
    const changed = changedRes.stdout.split(/\r?\n/);
    checkMoveHistory(
      repoDir,
      moves.filter((m) => changed.includes(path.relative(toolsClone(), m.destination))),
      chunk,
    );
    for (const line of changed) {
      const filePath = line.trim();
      if (filePath !== "" && isTargetCopyCheckFile(filePath)) {
        candidateSet.add(filePath);
      }
    }
  }

  const candidateFiles = Array.from(candidateSet);
  if (candidateFiles.length === 0) return [];

  const existingRes = runGit(
    repoDir,
    ["-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", tipSha, "--", ...candidateFiles],
  );
  if (existingRes.code !== 0) {
    throw new Error(
      `Refusing design:check-copies: git ls-tree failed at ${tipSha}: ${existingRes.stderr.trim()}`,
    );
  }
  const existingFiles = existingRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const slices: CheckedFileSlice[] = [];
  for (const filePath of existingFiles) {
    const showRes = runGit(repoDir, ["show", `${tipSha}:${filePath}`]);
    if (showRes.code !== 0) {
      throw new Error(
        `Refusing design:check-copies: could not read ${filePath} at ${tipSha}: ${showRes.stderr.trim()}`,
      );
    }
    const addedRanges = blameLinesFromCommits(repoDir, tipSha, filePath, targetCommits);
    if (addedRanges.length === 0) continue;
    slices.push({
      displayPath: filePath,
      content: showRes.stdout,
      addedRanges,
    });
  }
  return slices;
}

function collectAddedSlicesForRange(
  repoDir: string,
  range: string,
  moves: SkillMove[],
): CheckedFileSlice[] {
  const tokens = range.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    throw new Error("Refusing design:check-copies: --range must not be empty.");
  }

  // Two-dot range <old>..<new>
  if (tokens.length === 1 && tokens[0].includes("..") && !tokens[0].includes("...")) {
    const [oldRev, newRev] = tokens[0].split("..");
    if (!oldRev || !newRev) {
      throw new Error(`Refusing design:check-copies: invalid range "${range}".`);
    }
    const verifyNew = runGit(repoDir, ["rev-parse", "--verify", `${newRev}^{commit}`]);
    if (verifyNew.code !== 0) {
      throw new Error(
        `Refusing design:check-copies: invalid commit "${newRev}" in range "${range}": ${verifyNew.stderr.trim()}`,
      );
    }
    const verifyOld = runGit(repoDir, ["rev-parse", "--verify", `${oldRev}^{commit}`]);
    if (verifyOld.code !== 0) {
      throw new Error(
        `Refusing design:check-copies: invalid commit "${oldRev}" in range "${range}": ${verifyOld.stderr.trim()}`,
      );
    }
    const tipSha = verifyNew.stdout.trim();
    const oldSha = verifyOld.stdout.trim();
    const exclusions = listUpstreamExclusions(repoDir, tipSha);
    const revList = runGit(repoDir, ["rev-list", tipSha, "--not", oldSha, ...exclusions]);
    if (revList.code !== 0) {
      throw new Error(
        `Refusing design:check-copies: git rev-list failed for "${range}": ${revList.stderr.trim()}`,
      );
    }
    const targetCommits = new Set(revList.stdout.trim().split(/\r?\n/).filter(Boolean));
    return collectEffectiveTipSlices(repoDir, targetCommits, tipSha, moves);
  }

  // `<sha> --not --remotes` or general rev-list range expression
  const targetRev = tokens.find((t) => !t.startsWith("-"));
  if (!targetRev) {
    throw new Error(`Refusing design:check-copies: invalid range "${range}".`);
  }
  const verifyTarget = runGit(repoDir, ["rev-parse", "--verify", `${targetRev}^{commit}`]);
  if (verifyTarget.code !== 0) {
    throw new Error(
      `Refusing design:check-copies: invalid commit "${targetRev}" in range "${range}": ${verifyTarget.stderr.trim()}`,
    );
  }
  const tipSha = verifyTarget.stdout.trim();

  const revListArgs = [...tokens];
  const remotes = runGit(repoDir, ["for-each-ref", "--format=%(refname)", "refs/remotes"]);
  if (remotes.code === 0 && remotes.stdout.trim() === "") {
    const localExclusions = listUpstreamExclusions(repoDir, tipSha);
    if (localExclusions.length > 0) {
      if (!revListArgs.includes("--not")) revListArgs.push("--not");
      revListArgs.push(...localExclusions);
    }
  }

  const revList = runGit(repoDir, ["rev-list", ...revListArgs]);
  if (revList.code !== 0) {
    throw new Error(
      `Refusing design:check-copies: git rev-list failed for "${range}": ${revList.stderr.trim()}`,
    );
  }
  const targetCommits = new Set(revList.stdout.trim().split(/\r?\n/).filter(Boolean));
  return collectEffectiveTipSlices(repoDir, targetCommits, tipSha, moves);
}

function collectDefaultBranchSlices(repoDir: string, moves: SkillMove[]): CheckedFileSlice[] {
  const head = runGit(repoDir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (head.code !== 0) {
    return [];
  }

  let baseRef: string | null = null;
  for (const candidate of ["origin/dev", "dev", "origin/main", "main"]) {
    const check = runGit(repoDir, ["rev-parse", "--verify", "--quiet", candidate]);
    if (check.code === 0) {
      baseRef = candidate;
      break;
    }
  }
  if (!baseRef) {
    throw new Error(
      `Refusing design:check-copies: could not find base branch (origin/dev, dev, origin/main, or main) in ${repoDir}; pass --range or --whole-file.`,
    );
  }

  const mergeBase = runGit(repoDir, ["merge-base", baseRef, "HEAD"]);
  if (mergeBase.code !== 0) {
    throw new Error(
      `Refusing design:check-copies: could not find merge-base between ${baseRef} and HEAD in ${repoDir}: ${mergeBase.stderr.trim()}`,
    );
  }

  const base = mergeBase.stdout.trim();
  if (moves.some((move) => !move.mergeCommit)) {
    const history = runGit(repoDir, ["rev-list", base + ".." + head.stdout.trim()]);
    if (history.code !== 0) throw new Error("Cannot check pending skill publication history");
    const commits = history.stdout.trim().split(/\r?\n/).filter(Boolean);
    for (let i = 0; i < commits.length; i += 100) {
      checkMoveHistory(repoDir, moves, commits.slice(i, i + 100));
    }
  }
  return collectDiffSlicesForCommitPair(repoDir, base, null);
}

function collectWholeFileSlices(repoDir: string, wholeFiles: string[]): CheckedFileSlice[] {
  const slices: CheckedFileSlice[] = [];
  for (const rawPath of wholeFiles) {
    const absPath = path.isAbsolute(rawPath) ? rawPath : path.resolve(repoDir, rawPath);
    let content: string;
    try {
      content = Deno.readTextFileSync(absPath);
    } catch (err) {
      throw new Error(
        `Refusing design:check-copies: file cannot be read at ${rawPath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    slices.push({
      displayPath: rawPath,
      content,
    });
  }
  return slices;
}

function checkSliceAgainstIndex(
  slice: CheckedFileSlice,
  index: DesignDocIndexEntry[],
): CheckCopyViolation[] {
  const bodyWords = extractDesignBodyWords(slice.content);
  if (bodyWords.length < MIN_COPIED_WORD_RUN) return [];

  const wordGroups: BodyWord[][] = slice.addedRanges
    ? slice.addedRanges
      .map((range) => bodyWords.filter((w) => w.line >= range.start && w.line <= range.end))
      .filter((group) => group.length >= MIN_COPIED_WORD_RUN)
    : [bodyWords];

  if (wordGroups.length === 0) return [];

  const violations: CheckCopyViolation[] = [];
  for (const words of wordGroups) {
    for (const designDoc of index) {
      for (const run of findCopiedRuns(words, designDoc.words, designDoc.grams)) {
        violations.push({
          file: slice.displayPath,
          designDoc: designDoc.docPath,
          wordCount: run.wordCount,
          sharedWords: run.sharedWords,
          line: run.line,
          message:
            `Copy violation in ${slice.displayPath} (line ${run.line}): shares ${run.wordCount} consecutive words with ${designDoc.docPath}: "${run.sharedWords}"`,
        });
      }
    }
  }
  return violations;
}

/**
 * Checks added lines (or explicit `--whole-file` targets) for 12+ consecutive words copied from
 * any design document's body under the design-documents root.
 */
export function checkCopies(options: CheckCopiesOptions = {}): CheckCopiesResult {
  const repoDir = path.resolve(expandHome(options.repoDir ?? Deno.cwd()));
  const wholeFiles = options.wholeFiles ?? [];

  if (wholeFiles.length > 0 && options.range !== undefined) {
    throw new Error("Refusing design:check-copies: --whole-file and --range cannot be combined.");
  }

  const rootDir = resolveDesignDocsRoot(options.dropboxDir ?? options.designDocsRoot);
  const moves = skillMoves(rootDir);
  const slices = wholeFiles.length > 0
    ? collectWholeFileSlices(repoDir, wholeFiles)
    : options.range !== undefined
    ? collectAddedSlicesForRange(repoDir, options.range, moves)
    : collectDefaultBranchSlices(repoDir, moves);

  if (slices.length === 0) {
    return { ok: true, violations: [] };
  }

  const index = loadDesignDocsIndex(rootDir, { label: "design:check-copies" });
  const violations: CheckCopyViolation[] = [];
  for (const slice of slices) {
    const file = path.resolve(repoDir, slice.displayPath);
    const move = checkedSkillDraft(moves, repoDir, file, slice.content);
    if (
      move && !options.range &&
      readRegular(path.join(Deno.realPathSync(repoDir), path.relative(repoDir, file))) !==
        slice.content
    ) {
      throw new Error("Skill design changed during check: " + file);
    }
    const others = move ? index.filter((doc) => doc.docPath !== livePath(move)) : index;
    violations.push(...checkSliceAgainstIndex(slice, others));
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

/**
 * CLI runner for `deno task design:check-copies`.
 */
export function runCheckCopiesCli(
  args: string[],
  options: {
    dropboxDir?: string;
    log?: (msg: string) => void;
    errorLog?: (msg: string) => void;
  } = {},
): number {
  const log = options.log ?? console.log;
  const errorLog = options.errorLog ?? console.error;

  const flags = parseArgs(args, {
    boolean: ["help", "json"],
    string: ["repo", "range", "dropbox-dir", "whole-file"],
    collect: ["whole-file"],
    alias: { h: "help", j: "json" },
    default: { help: false, json: false },
  });

  if (flags.help) {
    log(`Usage: deno task design:check-copies [options]

Checks instruction files (skills/, docs/, AGENTS.md, CLAUDE.md) for runs of 12 or more
consecutive words copied from a design document's body.

Options:
  --repo <path>         Repository root to inspect (default: current directory)
  --range <git-range>   Git revision range (e.g. "<old>..<new>" or "<sha> --not --remotes")
  --whole-file <path>   Check every line of a file instead of added lines (repeatable)
  --dropbox-dir <path>  Override the design-documents root (also DESIGN_DOCS_ROOT)
  -j, --json            Output results as JSON
  -h, --help            Show this help message
`);
    return 0;
  }

  const rawWholeFiles = (flags["whole-file"] as string[] | undefined) ?? [];
  for (const wf of rawWholeFiles) {
    if (!wf || wf.trim() === "") {
      errorLog("[design:check-copies] Error: --whole-file requires a file path.");
      return 1;
    }
  }

  try {
    const result = checkCopies({
      repoDir: flags.repo ? String(flags.repo) : undefined,
      range: flags.range !== undefined ? String(flags.range) : undefined,
      wholeFiles: rawWholeFiles,
      dropboxDir: flags["dropbox-dir"] ? String(flags["dropbox-dir"]) : options.dropboxDir,
    });

    if (flags.json) {
      log(JSON.stringify(result, null, 2));
      return result.ok ? 0 : 1;
    }

    if (result.ok) {
      return 0;
    }

    errorLog(
      `[design:check-copies] Refusing: found ${result.violations.length} copied design-document wording violation(s):`,
    );
    for (const v of result.violations) {
      errorLog(`- ${v.message}`);
    }
    return 1;
  } catch (err) {
    errorLog(
      `[design:check-copies] Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

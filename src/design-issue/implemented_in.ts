// src/design-issue/implemented_in.ts — web-jam-tools#1815
//
// Reads each design document's `- Implemented in` line in "Where Things Live" and finds files two
// designs both claim ("Building waits for Gate 1"). Kept in its own module so the Gate 1 push
// check can import the parser.

import * as path from "@std/path";
import { normalize as normalizePosix } from "@std/path/posix";
import { blankCapturedRuleBlocks, listDesignDocsUnderRoot } from "./check_copies.ts";
import { expandHome } from "./gate1.ts";
import type { LintViolation } from "./lint_doc.ts";

export interface ImplementedPath {
  /** Repository name, lower-cased and without the `WebJamApps/` owner. */
  repo: string;
  /** File or folder in normal form: no `.` or `..` components, no leading `./` or trailing `/`. */
  path: string;
  /** The path as the design wrote it. */
  token: string;
  /** 1-based line the `- Implemented in` item starts on. */
  line: number;
}

export interface ImplementedIn {
  entries: ImplementedPath[];
  /** `- Implemented in` items that do not name a repository, a colon and at least one path. */
  unreadable: Array<{ line: number; text: string }>;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.+?)\s*$/;
const ITEM_RE = /^\s{0,3}-\s+Implemented in\b/;
// A line that starts a new block and so cannot continue a wrapped list item.
const NEW_BLOCK_RE = /^\s*(?:[-+*]\s|\d{1,9}[.)]\s|#{1,6}\s|[|>]|`{3,}|~{3,})/;

/** Index of the first colon outside backticks and parentheses, or -1. */
function listColonIndex(text: string): number {
  let inCode = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "`") inCode = !inCode;
    else if (inCode) continue;
    else if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === ":" && depth === 0) return i;
  }
  return -1;
}

/**
 * A repository-relative path in normal form (`a/./b`, `a//b` and `a/../a/b` all become `a/b`), or
 * null when the path is empty, absolute, names the repository root, or climbs out of it. Two
 * designs that spell one file differently must still compare equal.
 */
function normalizeRepoPath(token: string): string | null {
  if (token.includes("\\")) return null;
  const normalized = normalizePosix(token).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized.startsWith("/")) return null;
  if (normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

function parseItem(item: string, line: number): ImplementedPath[] {
  const rest = item.replace(ITEM_RE, "");
  const repoMatch = rest.match(/^\s+`([^`]+)`/);
  if (!repoMatch) return [];
  const afterRepo = rest.slice(repoMatch[0].length);
  const colon = listColonIndex(afterRepo);
  if (colon < 0) return [];
  const repo = repoMatch[1].trim().replace(/^WebJamApps\//i, "").toLowerCase();
  const list = afterRepo.slice(colon + 1);
  // Every path must sit in backticks. Anything left once the spans are removed, other than
  // separators, is a path or a note the parser could not read, so the whole item is unreadable.
  const separators = list.replace(/`[^`]+`/g, " ").replace(/\band\b/gi, " ");
  if (!/^[\s,;.]*$/.test(separators)) return [];
  const spans = [...list.matchAll(/`([^`]+)`/g)].map((match) => match[1].trim());
  if (spans.some((token) => !token)) return [];
  const entries: ImplementedPath[] = [];
  for (const token of spans) {
    // A path that cannot be put in normal form makes the whole item unreadable, so it can never
    // slip past the overlap check.
    const normalized = normalizeRepoPath(token);
    if (normalized === null) return [];
    entries.push({ repo, token, line, path: normalized });
  }
  return entries;
}

/** Parses every `- Implemented in` item under a "Where Things Live" heading. */
export function parseImplementedIn(content: string): ImplementedIn {
  const { lines } = blankCapturedRuleBlocks(content.split(/\r?\n/));
  const result: ImplementedIn = { entries: [], unreadable: [] };
  let fence = "";
  let liveLevel: number | null = null;
  let appendixLevel: number | null = null;

  for (let i = 0; i < lines.length; i++) {
    const fenceMatch = lines[i].match(FENCE_RE);
    if (fence) {
      if (fenceMatch && fenceMatch[1].startsWith(fence)) fence = "";
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }

    const heading = lines[i].match(HEADING_RE);
    if (heading) {
      const level = heading[1].length;
      if (liveLevel !== null && level <= liveLevel) liveLevel = null;
      if (appendixLevel !== null && level <= appendixLevel) appendixLevel = null;
      if (appendixLevel === null && /^appendix\b/i.test(heading[2])) appendixLevel = level;
      else if (
        appendixLevel === null && liveLevel === null &&
        /^["']?where\s+things\s+live["']?\b/i.test(heading[2])
      ) liveLevel = level;
      continue;
    }

    if (liveLevel === null || !ITEM_RE.test(lines[i])) continue;

    const start = i;
    let item = lines[i];
    while (i + 1 < lines.length && lines[i + 1].trim() && !NEW_BLOCK_RE.test(lines[i + 1])) {
      item += ` ${lines[++i].trim()}`;
    }
    const entries = parseItem(item, start + 1);
    if (entries.length === 0) result.unreadable.push({ line: start + 1, text: item.trim() });
    else result.entries.push(...entries);
  }

  return result;
}

/** The path both claims cover (the same file, or the one inside the other's folder), or null. */
export function overlappingPath(a: ImplementedPath, b: ImplementedPath): string | null {
  if (a.repo !== b.repo) return null;
  if (a.path === b.path || a.path.startsWith(`${b.path}/`)) return a.token;
  if (b.path.startsWith(`${a.path}/`)) return b.token;
  return null;
}

function realPathOrSelf(target: string): string {
  const resolved = path.resolve(expandHome(target.trim()));
  try {
    return Deno.realPathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Fails a design whose implemented files overlap another design's under `rootDir`. An
 * `- Implemented in` line that cannot be read, here or in another design, also fails, because the
 * overlap cannot be ruled out.
 */
export function checkImplementedInOverlaps(
  content: string,
  docPath: string,
  rootDir: string,
  stateDir?: string,
): LintViolation[] {
  const own = parseImplementedIn(content);
  const violations: LintViolation[] = own.unreadable.map(({ line, text }) => ({
    rule: "implemented-in-unreadable",
    message:
      `An "- Implemented in" line must name the repository in backticks, then a colon and each file or folder in backticks: "${text}"`,
    line,
  }));
  if (own.entries.length === 0) return violations;

  const self = docPath ? realPathOrSelf(docPath) : "";
  const inventory = new Map<string, string>();
  for (const otherPath of listDesignDocsUnderRoot(rootDir, undefined, stateDir, inventory)) {
    if ((inventory.has(otherPath) ? otherPath : realPathOrSelf(otherPath)) === self) continue;
    let otherContent: string;
    try {
      otherContent = inventory.get(otherPath) ?? Deno.readTextFileSync(otherPath);
    } catch (err) {
      throw new Error(
        `Refusing design:lint-doc: another design document cannot be read at ${otherPath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    const other = parseImplementedIn(otherContent);
    for (const { line } of other.unreadable) {
      violations.push({
        rule: "implemented-in-unreadable",
        message:
          `Cannot rule out a shared file: the "- Implemented in" line at ${otherPath}:${line} cannot be read`,
      });
    }
    const reported = new Set<string>();
    for (const mine of own.entries) {
      for (const theirs of other.entries) {
        const shared = overlappingPath(mine, theirs);
        if (shared === null || reported.has(shared)) continue;
        reported.add(shared);
        violations.push({
          rule: "implemented-in-overlap",
          message:
            `\`${shared}\` in \`${mine.repo}\` is claimed by two designs: ${docPath} (\`${mine.token}\`) and ${otherPath} (\`${theirs.token}\`). Each file has one owning design.`,
          line: mine.line,
        });
      }
    }
  }

  return violations;
}

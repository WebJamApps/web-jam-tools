import * as path from "@std/path";
import { findDateInRunbookFilename } from "../design-issue/lint_runbook.ts";
import { isDesignDocFilename } from "./design_body.ts";
import { markdownContentLines } from "./markdown_lines.ts";
import { shellWords } from "./test_commands.ts";

type Scope = "design" | "issue" | "plan-cell";

export interface DatedRunbookName {
  filename: string;
  date: string;
  line: number;
}

const RUNBOOK_WORD = /manual-steps|runbook/i;
const RENAME_VERB =
  /\b(?:rename|renaming|renamed|move|moving|moved|mv|replace|replacing|replaced|formerly)\b/i;
const DIRECTION = /\bto\b|→/i;
const TOPIC_RUNBOOK = /.+-runbook\.(?:md|html)$/i;
const PLAN_OR_CHECKPOINT = /-issue-plan-\d{4}-\d{2}-\d{2}\.md$|^session-checkpoint-/i;

function filenameReferences(text: string) {
  return [...text.matchAll(/[^\s`"'()[\]<>|,;!?→#]+/g)].flatMap((match) => {
    const token = match[0].replace(/[.:}*_]+$/, "");
    if (!/\.(?:md|html)$/i.test(token)) return [];
    const emphasis = match[0].slice(token.length);
    // A leading underscore can be part of a filename. Strip it when it closes as emphasis.
    const pathToken = emphasis.includes("_")
      ? token.replace(/^[*_]+/, "")
      : token.replace(/^\*+/, "");
    return [{
      filename: path.basename(pathToken),
      start: match.index!,
      end: match.index! + token.length,
    }];
  });
}

/** The path argument of each `design:lint-runbook` command in `text`, as written: leading flags are
 * skipped, `--runbook`, `--doc` and `--` take the next word, and trailing punctuation is dropped. */
export function lintRunbookCommandPaths(text: string): string[] {
  const paths: string[] = [];
  for (const match of text.matchAll(/(?:^|[\s`"'(])design:lint-runbook(?=[ \t])/g)) {
    const rest = text.slice(match.index! + match[0].length).split("`", 1)[0];
    const words = shellWords(rest);
    for (let index = 0; index < words.length; index++) {
      const word = words[index];
      if (word === "--runbook" || word === "--doc" || word === "--") {
        if (words[index + 1]) paths.push(words[index + 1]);
      } else if (word.startsWith("--runbook=") || word.startsWith("--doc=")) {
        paths.push(word.slice(word.indexOf("=") + 1));
      } else if (word.startsWith("-")) {
        continue;
      } else {
        paths.push(word);
      }
      break;
    }
  }
  return paths.map((argument) => argument.replace(/[.,;:!?)}\]]+$/, ""));
}

function commandArguments(text: string): string[] {
  return lintRunbookCommandPaths(text).map((argument) => path.basename(argument));
}

function datedNamesOnLine(text: string, line: number, fenced: boolean): DatedRunbookName[] {
  // Normalize the arrow before tokenizing so source->target also has two path tokens.
  const prose = text.replaceAll("->", " → ");
  const found = new Map<string, DatedRunbookName>();
  const addDatedName = (filename: string) => {
    const date = findDateInRunbookFilename(filename);
    if (date !== null) found.set(filename, { filename, date, line });
  };

  if (!fenced) {
    const references = filenameReferences(prose);
    for (const [index, source] of references.entries()) {
      if (
        !RUNBOOK_WORD.test(source.filename) || isDesignDocFilename(source.filename) ||
        PLAN_OR_CHECKPOINT.test(source.filename)
      ) continue;
      const target = references[index + 1];
      if (
        target && TOPIC_RUNBOOK.test(target.filename) && RENAME_VERB.test(prose) &&
        DIRECTION.test(prose.slice(source.end, target.start)) &&
        findDateInRunbookFilename(target.filename) === null
      ) {
        continue;
      }
      addDatedName(source.filename);
    }
  }

  // Command arguments are checked inside fences as well, even on a rename line.
  for (const filename of commandArguments(text)) addDatedName(filename);
  return [...found.values()];
}

/** Checks the applicable Markdown sections or the contents of a single Gate 2 table cell. */
export function findDatedRunbookNames(text: string, scope: Scope): DatedRunbookName[] {
  if (scope === "plan-cell") {
    return text.split(/\r?\n/).flatMap((line, index) => datedNamesOnLine(line, index + 1, false));
  }
  const findings: DatedRunbookName[] = [];
  let skippedLevel: number | undefined;
  let revisionLevel: number | undefined;
  for (
    const { lineNum, content, quoteDepth, fenced } of markdownContentLines(text.split(/\r?\n/))
  ) {
    const heading = !fenced && quoteDepth === 0
      ? content.match(/^[ \t]{0,3}(#{1,6})[ \t]+(.+?)\s*$/)
      : null;
    if (heading) {
      const level = heading[1].length;
      const name = heading[2].replace(/\s+#+$/, "").trim();
      if (skippedLevel !== undefined && level <= skippedLevel) skippedLevel = undefined;
      if (revisionLevel !== undefined && level <= revisionLevel) revisionLevel = undefined;
      if (skippedLevel === undefined) {
        if (
          scope === "design" && /^(?:load-bearing\s+premises\b|appendix)/i.test(name) ||
          scope === "issue" && level === 2 && /^(?:non-goals|repo audit)$/i.test(name)
        ) {
          skippedLevel = level;
        } else if (scope === "design" && /^revision\s+history\b/i.test(name)) {
          revisionLevel = level;
        }
      }
    }
    if (skippedLevel !== undefined) continue;
    if (
      revisionLevel !== undefined && !fenced && quoteDepth === 0 && content.trim().startsWith("|")
    ) {
      continue;
    }
    findings.push(...datedNamesOnLine(content, lineNum, fenced));
  }
  return findings;
}

/** A replacement body is allowed to retain filenames already present anywhere in the old body. */
export function newDatedRunbookNames(
  replacement: string,
  current: string,
): DatedRunbookName[] {
  const existing = new Set<string>();
  for (const line of current.split(/\r?\n/)) {
    for (const { filename } of filenameReferences(line)) existing.add(filename);
    for (const filename of commandArguments(line)) existing.add(filename);
  }
  return findDatedRunbookNames(replacement, "issue").filter(({ filename }) =>
    !existing.has(filename)
  );
}

export function datedRunbookMessage(
  location: string,
  findings: readonly DatedRunbookName[],
): string {
  const names = new Set(findings.map(({ filename, date }) => `"${filename}" (date ${date})`));
  return `${location} uses dated runbook filenames ${
    [...names].join(", ")
  }. Use <topic>-runbook.md.`;
}

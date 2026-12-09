import * as path from "@std/path";
import { isDesignDocFilename } from "./design_body.ts";
import { runbookCliAction } from "../design-issue/lint_runbook.ts";
import { isFullLocalPath, normalizeLocalPath } from "./local_path.ts";
import { bodyCommandParts, shellWords } from "./test_commands.ts";

export interface RunbookMarkdownRef {
  raw: string;
  resolved: string;
}

export interface RunbookBodyExtraction {
  resolved: RunbookMarkdownRef[];
  unresolved: string[];
}

export interface RunbookStatResult {
  isFile: boolean;
}

/** An issue the `Josh` issue waits on (`blocked_by`), named by `label` in refusals. */
export interface RunbookBlocker {
  label: string;
  state: string;
  body: string;
}

export interface CheckJoshRunbookHtmlOptions {
  commandPrefix?: string;
  issueTitle?: string;
  env?: (name: string) => string | undefined;
  statPath?: (filePath: string) => Promise<RunbookStatResult>;
  /** Reads the issue's `blocked_by` blockers. Called only when a runbook's `.html` page is
   * `NotFound`; it rejects, naming the blocker, when any blocker cannot be read. */
  loadBlockers?: () => Promise<RunbookBlocker[]>;
}

/** Reads one blocker from `gh issue view <n> --repo <repo> --json state,body` output, throwing an
 * error naming `label` when the command failed or its output lacks a string `state` or `body`. */
export function parseRunbookBlockerView(
  label: string,
  result: { code: number; stdout: string; stderr: string },
): RunbookBlocker {
  if (result.code !== 0) {
    throw new Error(
      `blocker ${label} cannot be read: gh issue view exited ${result.code}${
        result.stderr.trim() ? ` (${result.stderr.trim()})` : ""
      }`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error(`blocker ${label} cannot be read: gh issue view printed invalid JSON`);
  }
  const record = parsed as { state?: unknown; body?: unknown } | null;
  if (typeof record?.state !== "string" || typeof record?.body !== "string") {
    throw new Error(`blocker ${label} cannot be read: gh issue view output lacks state or body`);
  }
  return { label, state: record.state, body: record.body };
}

/** `deno task` options before the task name that still run that task, taking the next word as their value. */
const DENO_TASK_VALUE_FLAGS = new Set(["--config", "-c", "--cwd"]);
/** `deno task` options before the task name that still run that task and take no value. */
const DENO_TASK_PLAIN_FLAGS = new Set(["--quiet", "-q"]);

/** How many words the `deno task` option at `word` spans, or 0 when it is not one known to still
 * run the named task (`--help` and every unrecognized option are refused, so they never count). */
function denoTaskOptionWidth(word: string): number {
  if (DENO_TASK_VALUE_FLAGS.has(word)) return 2;
  if (DENO_TASK_PLAIN_FLAGS.has(word)) return 1;
  const eq = word.indexOf("=");
  return eq > 0 && DENO_TASK_VALUE_FLAGS.has(word.slice(0, eq)) ? 1 : 0;
}

/**
 * The runbook path a `deno task design:lint-runbook` invocation renders, read with the task's own
 * argument handling (`--runbook`, then `--doc`, then the first positional argument), or undefined
 * when `commandPart` is not that invocation or only prints usage (`--help`/`-h` after the task
 * name, or any option before it other than `--config`/`-c`/`--cwd`/`--quiet`/`-q`).
 */
export function lintRunbookInvocationPath(commandPart: string): string | undefined {
  const words = shellWords(commandPart);
  if (words[0] !== "deno" || words[1] !== "task") return undefined;
  let i = 2;
  while (words[i]?.startsWith("-")) {
    const width = denoTaskOptionWidth(words[i]);
    if (width === 0) return undefined;
    i += width;
  }
  if (words[i] !== "design:lint-runbook") return undefined;
  const action = runbookCliAction(words.slice(i + 1));
  return action.help ? undefined : action.runbookPath || undefined;
}

/** True when `blockerBody` invokes `deno task design:lint-runbook` on exactly `resolvedMdPath`,
 * inline in a backtick span or on a fenced code line; a mention in prose or a comment never counts. */
export function blockerRendersRunbook(
  blockerBody: string,
  resolvedMdPath: string,
  env?: (name: string) => string | undefined,
): boolean {
  return bodyCommandParts(blockerBody).some((part) => {
    const argument = lintRunbookInvocationPath(part);
    if (argument === undefined || !isFullLocalPath(argument)) return false;
    try {
      return normalizeLocalPath(argument, env) === resolvedMdPath;
    } catch {
      return false;
    }
  });
}

/** Strips CommonMark fenced code blocks (``` or ~~~) so example paths in fences are ignored. */
export function stripFencedCodeBlocks(body: string): string {
  const out: string[] = [];
  let openFence: { char: "`" | "~"; length: number } | null = null;

  for (const line of body.split(/\r?\n/)) {
    if (openFence !== null) {
      const closeMatch = line.match(/^\s*(?:>\s*)*(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === openFence.char &&
        closeMatch[1].length >= openFence.length
      ) {
        openFence = null;
      }
      continue;
    }

    const openMatch = line.match(/^\s*(?:>\s*)*(?:[-+*]|\d{1,9}[.)])?\s*(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const fenceRun = openMatch[1];
      const infoString = openMatch[2];
      const fenceChar = fenceRun[0] as "`" | "~";
      if (fenceChar !== "`" || !infoString.includes("`")) {
        openFence = { char: fenceChar, length: fenceRun.length };
        continue;
      }
    }

    out.push(line);
  }

  return out.join("\n");
}

/** Returns true when `filename` is a runbook Markdown filename (excluding design documents). */
export function isRunbookMarkdownFilename(filename: string): boolean {
  const base = path.basename(filename.trim()).toLowerCase();
  if (!base.endsWith(".md")) return false;
  if (isDesignDocFilename(base)) return false;
  return /(?:^|[-_])(?:runbook|manual-steps)(?:[-_.]|$)/i.test(base.slice(0, -3));
}

function stripFragmentAndQueryAfterMd(rawPath: string): string {
  return rawPath.trim().replace(/(\.md)[?#].*$/i, "$1");
}

/**
 * Scans `body` outside fenced code blocks for runbook `.md` paths, separating resolved full local
 * paths from unresolved bare or relative runbook names (ignoring bare names whose basename matches
 * an already-resolved full path in the same body).
 */
export function extractRunbookMarkdownRefs(
  body: string,
  env?: (name: string) => string | undefined,
): RunbookBodyExtraction {
  const outsideFences = stripFencedCodeBlocks(body);
  const candidates: string[] = [];

  const remainder = outsideFences.replace(
    /[`"'<]([^`"'<>\r\n]+\.md(?:[?#][^`"'<>\r\n]*)?)[`"'>]/gi,
    (full, value: string) => {
      if (/\s(?:https?:\/\/|file:\/\/|~\/|\$HOME\/|\$\{HOME\}\/|\/)/i.test(value)) {
        return full;
      }
      if (/^[a-z0-9._-]+$/i.test(value.trim()) === false && !isFullLocalPath(value.trim())) {
        // Skip multi-word shell commands inside backticks (e.g. `cat foo-runbook.md`);
        // tokenRegex below extracts the path token itself.
        if (
          /\s/.test(value.trim()) &&
          !/^(?:file:\/\/|\/|~\/|\$HOME\/|\$\{HOME\}\/)/i.test(value.trim())
        ) {
          return full;
        }
      }
      candidates.push(value.trim());
      return " ";
    },
  );

  const tokenRegex = /(?:^|[\s`"'(<[\]|])([^\s`<>"'|)\](\[]+)/g;
  for (const match of remainder.matchAll(tokenRegex)) {
    const cleaned = match[1].replace(/[.,;:!?]+$/, "");
    if (/\.md(?:[?#].*)?$/i.test(cleaned)) {
      candidates.push(cleaned);
    }
  }

  const byResolved = new Map<string, RunbookMarkdownRef>();
  const rawUnresolved: string[] = [];

  for (const candidate of candidates) {
    if (/^https?:\/\//i.test(candidate)) continue;
    const raw = stripFragmentAndQueryAfterMd(candidate);
    if (!raw.toLowerCase().endsWith(".md")) continue;

    if (isFullLocalPath(raw)) {
      let resolved: string;
      try {
        resolved = normalizeLocalPath(raw, env);
      } catch (err) {
        if (isRunbookMarkdownFilename(path.basename(raw))) {
          throw err;
        }
        continue;
      }
      if (!isRunbookMarkdownFilename(path.basename(resolved))) continue;
      if (!byResolved.has(resolved)) {
        byResolved.set(resolved, { raw, resolved });
      }
    } else if (isRunbookMarkdownFilename(path.basename(raw))) {
      rawUnresolved.push(raw);
    }
  }

  const resolved = [...byResolved.values()];
  const resolvedBasenames = new Set(
    resolved.map((r) => path.basename(r.resolved).toLowerCase()),
  );
  const unresolvedSet = new Set<string>();
  for (const item of rawUnresolved) {
    const isBare = !item.includes("/") && !item.includes("\\");
    if (isBare && resolvedBasenames.has(path.basename(item).toLowerCase())) {
      continue;
    }
    unresolvedSet.add(item);
  }

  return { resolved, unresolved: [...unresolvedSet] };
}

/**
 * Extracts unique local runbook `.md` paths named outside fenced code blocks.
 * Matches paths rooted at `~/`, `$HOME/`, `${HOME}/`, `/`, or `file:///...`.
 */
export function runbookMarkdownPathsInBody(
  body: string,
  env?: (name: string) => string | undefined,
): RunbookMarkdownRef[] {
  return extractRunbookMarkdownRefs(body, env).resolved;
}

/** Returns the sibling `.html` path expected beside a runbook `.md` file. */
export function resolveSiblingHtmlPath(resolvedMdPath: string): string {
  return resolvedMdPath.slice(0, -3) + ".html";
}

/**
 * Refuses a `Josh`-labeled issue body that names a runbook `.md` with no readable `.html` page
 * beside it, unless the page is absent (`NotFound`) and an open `blocked_by` blocker runs
 * `design:lint-runbook` on that exact runbook path. Fails closed when the `.html` path cannot be
 * inspected or read, when a blocker cannot be read, or when the runbook is named only as an
 * unresolvable bare or relative path.
 */
export async function checkJoshBodyRunbookHtmlPages(
  body: string,
  options: CheckJoshRunbookHtmlOptions = {},
): Promise<void> {
  const prefix = options.commandPrefix ?? "Refused to file issue";
  const subject = options.issueTitle
    ? `Josh-labeled issue "${options.issueTitle}"`
    : "Josh-labeled issue";

  let extracted: RunbookBodyExtraction;
  try {
    extracted = extractRunbookMarkdownRefs(body, options.env);
  } catch (err) {
    throw new Error(
      `${prefix} — ${subject} has an unreadable runbook path: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  let blockers: Promise<RunbookBlocker[]> | undefined;

  for (const ref of extracted.resolved) {
    const htmlPath = resolveSiblingHtmlPath(ref.resolved);
    let info: RunbookStatResult;

    try {
      if (options.statPath) {
        info = await options.statPath(htmlPath);
      } else {
        info = await Deno.stat(htmlPath);
        if (info.isFile) {
          const handle = await Deno.open(htmlPath, { read: true });
          handle.close();
        }
      }
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        let loaded: RunbookBlocker[];
        try {
          blockers ??= options.loadBlockers?.() ?? Promise.resolve([]);
          loaded = await blockers;
        } catch (blockerErr) {
          throw new Error(
            `${prefix} — ${subject} names runbook "${ref.raw}", which has no HTML page beside it at ${htmlPath}, and its blocked_by ${
              blockerErr instanceof Error ? blockerErr.message : String(blockerErr)
            }`,
          );
        }
        const renderedByBlocker = loaded.some((blocker) =>
          blocker.state.toUpperCase() === "OPEN" &&
          blockerRendersRunbook(blocker.body, ref.resolved, options.env)
        );
        if (renderedByBlocker) continue;
        throw new Error(
          `${prefix} — ${subject} names runbook "${ref.raw}", which has no HTML page beside it at ${htmlPath}, and no open blocked_by blocker runs \`deno task design:lint-runbook\` on that exact path. Run \`deno task design:lint-runbook ${ref.raw}\` first.`,
        );
      }
      throw new Error(
        `${prefix} — cannot verify HTML page at ${htmlPath} for runbook "${ref.raw}" in ${subject}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    if (!info.isFile) {
      throw new Error(
        `${prefix} — HTML page path ${htmlPath} beside runbook "${ref.raw}" in ${subject} is not a regular file.`,
      );
    }
  }

  for (const unresolved of extracted.unresolved) {
    throw new Error(
      `${prefix} — ${subject} names runbook "${unresolved}", which is not a full path, so its sibling HTML page cannot be checked. Name the full path (e.g. \`~/Dropbox/web-jam-llms/<Theme>/<topic>-runbook.md\`).`,
    );
  }
}

import * as path from "@std/path";
import { isDesignDocFilename } from "./design_body.ts";

export interface RunbookMarkdownRef {
  raw: string;
  resolved: string;
}

export interface RunbookStatResult {
  isFile: boolean;
}

export interface CheckJoshRunbookHtmlOptions {
  commandPrefix?: string;
  issueTitle?: string;
  env?: (name: string) => string | undefined;
  statPath?: (filePath: string) => Promise<RunbookStatResult>;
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

function normalizeLocalPath(
  rawPath: string,
  env?: (name: string) => string | undefined,
): string {
  const home = (env?.("HOME") ?? Deno.env.get("HOME") ?? "/home/joshua").replace(/\/+$/, "");
  let cleaned = rawPath.trim();
  if (/^file:\/\//i.test(cleaned)) {
    cleaned = cleaned.replace(/^file:\/\//i, "");
    if (/^localhost\//i.test(cleaned)) {
      cleaned = cleaned.slice("localhost".length);
    }
  }
  if (cleaned.startsWith("~/")) {
    cleaned = `${home}/${cleaned.slice(2)}`;
  } else if (cleaned === "~") {
    cleaned = home;
  } else if (cleaned.startsWith("$HOME/")) {
    cleaned = `${home}/${cleaned.slice("$HOME/".length)}`;
  } else if (cleaned.startsWith("${HOME}/")) {
    cleaned = `${home}/${cleaned.slice("${HOME}/".length)}`;
  }
  return path.resolve(cleaned);
}

/**
 * Extracts unique local runbook `.md` paths named outside fenced code blocks.
 * Matches paths rooted at `~/`, `$HOME/`, `${HOME}/`, `/`, or `file:///...`.
 */
export function runbookMarkdownPathsInBody(
  body: string,
  env?: (name: string) => string | undefined,
): RunbookMarkdownRef[] {
  const outsideFences = stripFencedCodeBlocks(body);
  const candidates: string[] = [];

  const remainder = outsideFences.replace(
    /[`"'<]((?:file:\/\/(?:localhost)?)?(?:~\/|\$HOME\/|\$\{HOME\}\/|\/)[^`"'<>\r\n]+\.md)[`"'>]/gi,
    (full, value: string) => {
      if (/\s(?:file:\/\/|~\/|\$HOME\/|\$\{HOME\}\/|\/)/i.test(value)) {
        return full;
      }
      candidates.push(value);
      return " ";
    },
  );

  const tokenRegex =
    /(?:^|[\s`"'(<[\]|])((?:file:\/\/(?:localhost)?)?(?:~\/|\$HOME\/|\$\{HOME\}\/|\/)[^\s`<>"'|)\]]+)/gi;
  for (const match of remainder.matchAll(tokenRegex)) {
    const cleaned = match[1].replace(/[.,;:!?]+$/, "");
    if (/\.md$/i.test(cleaned)) {
      candidates.push(cleaned);
    }
  }

  const byResolved = new Map<string, RunbookMarkdownRef>();
  for (const raw of candidates) {
    const resolved = normalizeLocalPath(raw, env);
    if (!isRunbookMarkdownFilename(path.basename(resolved))) continue;
    if (!byResolved.has(resolved)) {
      byResolved.set(resolved, { raw, resolved });
    }
  }

  return [...byResolved.values()];
}

/** Returns the sibling `.html` path expected beside a runbook `.md` file. */
export function resolveSiblingHtmlPath(resolvedMdPath: string): string {
  return resolvedMdPath.slice(0, -3) + ".html";
}

/**
 * Refuses a `Josh`-labeled issue body that names a runbook `.md` with no readable `.html` page
 * beside it, failing closed when the `.html` path cannot be inspected or read.
 */
export async function checkJoshBodyRunbookHtmlPages(
  body: string,
  options: CheckJoshRunbookHtmlOptions = {},
): Promise<void> {
  const refs = runbookMarkdownPathsInBody(body, options.env);
  if (refs.length === 0) return;

  const prefix = options.commandPrefix ?? "Refused to file issue";
  const subject = options.issueTitle
    ? `Josh-labeled issue "${options.issueTitle}"`
    : "Josh-labeled issue";

  for (const ref of refs) {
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
        throw new Error(
          `${prefix} — ${subject} names runbook "${ref.raw}", which has no HTML page beside it at ${htmlPath}. Run \`deno task design:lint-runbook ${ref.raw}\` first.`,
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
}

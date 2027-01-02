// src/design-issue/gate1.ts
// Gate 1 helper: renders markdown to HTML, takes a headless screenshot to confirm layout,
// and opens the HTML in Chrome on the active display (web-jam-tools#741).

import * as path from "@std/path";
import {
  findMove,
  livePath,
  masterPath,
  publicationOwner,
  sharedPublicationOwner,
  type SkillMove,
  skillMoves,
  sourcePath,
  toolsClone,
} from "./skill_design.ts";
import { designPathsInBody, isDesignDocFilename } from "../shared/design_body.ts";
export { isDesignDocFilename } from "../shared/design_body.ts";
import type { CommandRunner } from "../shared/repos.ts";
import {
  formatApprovalDateLabel,
  renderDesignDocWithMeta,
} from "../../scripts/render_design_doc.ts";
import {
  lintDesignSnapshot,
  presentingDay,
  stripCellDecoration,
  toLocalIsoDate,
} from "./lint_doc.ts";
import { verifyCitations, type VerifyCitationsResult } from "./verify_citations.ts";
import {
  getGate1ApprovedCopyPath,
  getGate1RecordPath,
  openGate1Record,
  type OtherDesignSweepResult,
  parsePremisesTable,
  requireWritableRecord,
  withGate1RecordLock,
} from "./gate1_record.ts";
import { hasDecisionRowDated, scanOtherDesignDocs } from "./sweep_other_designs.ts";

export interface Gate1Options {
  docPath: string;
  screenshotPath?: string;
  noOpen?: boolean;
  screenshotImpl?: (htmlPath: string, screenshotPath: string) => Promise<{ sizeBytes: number }>;
  openBrowserImpl?: (htmlPath: string, display?: string) => Promise<void>;
  /** Optional dependency overrides passed to `defaultOpenBrowserImpl` when `openBrowserImpl` is omitted. */
  openBrowserDeps?: OpenBrowserDeps;
  /** Optional design-doc renderer override for tests. */
  renderDesignDocImpl?: typeof renderDesignDocWithMeta;
  display?: string;
  theme?: string;
  dropboxDir?: string;
  findExistingDesignDocsImpl?: typeof findExistingDesignDocs;
  /** Overrides the citation-liveness check (web-jam-tools#1025) for tests. The default
   * (`verifyCitations`) never reaches the network for a document with no citations at all — most
   * gate1 test fixtures — but a test exercising this rule's wiring without a real `gh` call
   * injects a stub here instead. Production (CLI) always uses the default. */
  verifyCitationsImpl?: (content: string, docPath: string) => Promise<VerifyCitationsResult>;
  stateDir?: string;
  openGate1RecordImpl?: typeof openGate1Record;
  nowImpl?: () => Date;
  /** Terms changed by rulings in this run (`--changed "<term>"`). */
  changedTerms?: string[];
  /** Optional reader override for cross-design sweep tests. */
  readOtherDesignDocImpl?: (filePath: string) => Promise<string>;
}

export interface Gate1Result {
  docPath: string;
  htmlPath: string;
  screenshotPath: string;
  screenshotSizeBytes: number;
  opened: boolean;
  recordPath?: string;
  premiseRows: { fresh: number; carried: number; sourceDate?: string; source?: string };
  otherDesignSweep?: OtherDesignSweepResult;
  revisionBaseline?: {
    status: "compared" | "missing" | "none";
    changeCount?: number;
    approvedDate?: string;
  };
}

/**
 * Expands leading `~` to $HOME or /home/joshua.
 */
export function expandHome(filePath: string): string {
  if (filePath.startsWith("~/") || filePath === "~") {
    const home = Deno.env.get("HOME") || "/home/joshua";
    if (filePath === "~") return home;
    return `${home}/${filePath.slice(2)}`;
  }
  return filePath;
}

/**
 * Resolves the destination HTML path for a given markdown path.
 * Replaces .md extension with .html, or appends .html.
 */
export function resolveHtmlPath(markdownPath: string): string {
  const expanded = expandHome(markdownPath);
  const resolved = path.resolve(expanded);
  if (resolved.toLowerCase().endsWith(".md")) {
    return resolved.slice(0, -3) + ".html";
  }
  return resolved + ".html";
}

/**
 * Takes a headless screenshot of the rendered HTML using google-chrome / chromium or playwright.
 * Fails loudly if screenshot generation fails or produces an empty file.
 */
export async function defaultScreenshotImpl(
  htmlPath: string,
  screenshotPath: string,
  execCommand?: (
    bin: string,
    args: string[],
  ) => Promise<{ success: boolean; code?: number }>,
): Promise<{ sizeBytes: number }> {
  const fileUrl = `file://${path.resolve(htmlPath)}`;
  const tempUserDataDir = await Deno.makeTempDir({ prefix: "gate1-chrome-profile-" });

  try {
    // Try CLI browser binaries first
    for (const bin of ["google-chrome", "chromium", "chromium-browser"]) {
      let outputSuccess = false;
      const args = [
        "--headless=new",
        `--user-data-dir=${tempUserDataDir}`,
        `--screenshot=${screenshotPath}`,
        "--window-size=1400,900",
        fileUrl,
      ];

      if (execCommand) {
        try {
          const res = await execCommand(bin, args);
          outputSuccess = res.success;
        } catch {
          continue;
        }
      } else {
        try {
          const cmd = new Deno.Command(bin, {
            args,
            stdout: "piped",
            stderr: "piped",
          });
          const output = await cmd.output();
          outputSuccess = output.success;
        } catch {
          continue;
        }
      }

      if (outputSuccess) {
        try {
          const fileInfo = await Deno.stat(screenshotPath);
          if (fileInfo.size > 0) {
            return { sizeBytes: fileInfo.size };
          }
        } catch {
          // continue
        }
      }
    }

    // Fallback to Playwright
    try {
      const { chromium } = await import("playwright");
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
        await page.goto(fileUrl, { waitUntil: "load" });
        await page.screenshot({ path: screenshotPath, fullPage: true });
        const fileInfo = await Deno.stat(screenshotPath);
        if (fileInfo.size > 0) {
          return { sizeBytes: fileInfo.size };
        }
      } finally {
        await browser.close();
      }
    } catch (err) {
      throw new Error(
        `Headless screenshot failed: no working browser executable found (checked google-chrome, chromium, chromium-browser, and playwright): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }

    throw new Error(`Screenshot output file at ${screenshotPath} is empty (0 bytes)`);
  } finally {
    try {
      await Deno.remove(tempUserDataDir, { recursive: true });
    } catch {
      // ignore if already removed
    }
  }
}

const WARM_HANDOFF_TIMEOUT_MS = 10_000;
const WARM_HANDOFF_MARKER = "Opening in existing browser session.";
const COLD_START_POLL_ATTEMPTS = 6;
const COLD_START_POLL_INTERVAL_MS = 200;

export type LaunchBrowserFn = (
  bin: string,
  args: string[],
  env: Record<string, string>,
) => void | Promise<void>;

export interface SyncCommandResult {
  success: boolean;
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface OpenBrowserDeps {
  /** Override for resolving an executable on PATH (defaults to scanning `env.PATH`). */
  findExecutable?: (binName: string, pathEnv: string) => Promise<string | null>;
  /** Override for checking whether a live `chrome` process is running (defaults to `pgrep -x chrome`). */
  isChromeRunning?: () => Promise<boolean>;
  /** Override for synchronous warm-handoff execution with timeout. */
  runSync?: (
    bin: string,
    args: string[],
    env: Record<string, string>,
    timeoutMs: number,
  ) => Promise<SyncCommandResult>;
  /** Override for cold-start detached launch. */
  launch?: LaunchBrowserFn;
  /** Override for startup polling delay during cold start. */
  waitMs?: (ms: number) => Promise<void>;
  /** Override for warm-handoff timeout in ms (defaults to 10_000). */
  warmHandoffTimeoutMs?: number;
  /** Override process environment (defaults to `Deno.env.toObject()`). */
  env?: Record<string, string>;
}

/**
 * Verifies the rendered HTML file exists, is non-empty, and carries `data-theme="dark"`
 * on its opening `<html>` tag. Fails closed before any Chrome process is launched.
 */
async function verifyDarkModeHtml(absHtmlPath: string): Promise<void> {
  let html: string;
  try {
    html = await Deno.readTextFile(absHtmlPath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `dark-mode HTML verification failed: could not read ${absHtmlPath}: ${msg}`,
    );
  }
  if (html.trim() === "") {
    throw new Error(
      `dark-mode HTML verification failed: rendered HTML file at ${absHtmlPath} is empty`,
    );
  }
  const stripped = html.replace(/<!--[\s\S]*?-->/g, "");
  const htmlTagMatch = stripped.match(/<html(?:\s([^>]*))?>/i);
  const attrs = htmlTagMatch?.[1] ?? "";
  const hasDarkTheme = /(?:^|\s)data-theme\s*=\s*(?:"dark"|'dark')(?=\s|$)/i.test(attrs);
  if (!hasDarkTheme) {
    throw new Error(
      `dark-mode HTML verification failed: opening <html> tag in ${absHtmlPath} must carry data-theme="dark"`,
    );
  }
}

/**
 * Resolves `binName` on `pathEnv`, returning the full path only if it is an executable file.
 */
async function defaultFindExecutable(binName: string, pathEnv: string): Promise<string | null> {
  if (!pathEnv) return null;
  for (const dir of pathEnv.split(path.DELIMITER)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      const info = await Deno.stat(candidate);
      if (info.isFile && (info.mode === null || (info.mode & 0o111) !== 0)) {
        return candidate;
      }
    } catch {
      // keep searching remaining PATH entries
    }
  }
  return null;
}

/** Returns true when a live `chrome` process is running. */
async function defaultIsChromeRunning(): Promise<boolean> {
  try {
    const out = await new Deno.Command("pgrep", {
      args: ["-x", "chrome"],
      stdout: "null",
      stderr: "null",
    }).output();
    return out.success;
  } catch {
    return false;
  }
}

/** Runs `bin` synchronously with piped stdout/stderr and a hard timeout, reaping on timeout. */
async function defaultRunSync(
  bin: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<SyncCommandResult> {
  const child = new Deno.Command(bin, {
    args,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  let timedOut = false;
  let timerId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timerId = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
      reject(new Error(`timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const output = await Promise.race([child.output(), timeoutPromise]);
    return {
      success: output.success,
      code: output.code,
      stdout: new TextDecoder().decode(output.stdout),
      stderr: new TextDecoder().decode(output.stderr),
      timedOut: false,
    };
  } catch (err) {
    if (timedOut) {
      await child.output().catch(() => {});
      return {
        success: false,
        code: -1,
        stdout: "",
        stderr: "",
        timedOut: true,
      };
    }
    throw err;
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

/** Starts `bin` detached from this process. Throws when the program cannot be started. */
function spawnDetached(bin: string, args: string[], env: Record<string, string>): void {
  const child = new Deno.Command(bin, {
    args,
    env,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  child.unref();
}

function formatChromeLaunchError(err: unknown): Error {
  if (err instanceof Deno.errors.NotFound) {
    return new Error("google-chrome was not found on PATH");
  }
  return new Error(
    `Failed to launch Google Chrome: ${err instanceof Error ? err.message : String(err)}`,
  );
}

/**
 * Opens the rendered dark-mode HTML in Google Chrome on the active display and verifies Chrome
 * accepted it before returning:
 * 1. Verifies the HTML file exists, is non-empty, and has `data-theme="dark"` on `<html>`.
 * 2. Verifies an executable `google-chrome` exists on `env.PATH`.
 * 3. Warm start (Chrome already running): runs synchronous handoff with a 10s timeout and
 *    requires exit 0 plus `"Opening in existing browser session."` in stdout.
 * 4. Cold start (no Chrome running): launches `setsid --fork <chrome> file://...` (with direct
 *    detached fallback when `setsid` is absent) and confirms a live `chrome` process exists.
 */
export async function defaultOpenBrowserImpl(
  htmlPath: string,
  display?: string,
  deps: OpenBrowserDeps = {},
): Promise<void> {
  const absHtmlPath = path.resolve(htmlPath);
  await verifyDarkModeHtml(absHtmlPath);

  const baseEnv = deps.env ?? Deno.env.toObject();
  const activeDisplay = display || baseEnv["DISPLAY"] || ":0";
  const launchEnv = { ...baseEnv, DISPLAY: activeDisplay };
  const pathEnv = baseEnv["PATH"] ?? "";
  const findExecutable = deps.findExecutable ?? defaultFindExecutable;

  const chromeBin = await findExecutable("google-chrome", pathEnv);
  if (!chromeBin) {
    throw new Error("google-chrome was not found on PATH");
  }

  const fileUrl = `file://${absHtmlPath}`;
  const isChromeRunning = deps.isChromeRunning ?? defaultIsChromeRunning;

  if (await isChromeRunning()) {
    const runSync = deps.runSync ?? defaultRunSync;
    const timeoutMs = deps.warmHandoffTimeoutMs ?? WARM_HANDOFF_TIMEOUT_MS;
    let res: SyncCommandResult;
    try {
      res = await runSync(chromeBin, [fileUrl], launchEnv, timeoutMs);
    } catch (err) {
      throw formatChromeLaunchError(err);
    }
    if (res.timedOut) {
      throw new Error(
        `Failed to launch Google Chrome: warm handoff timed out after ${timeoutMs}ms`,
      );
    }
    if (!res.success) {
      const detail = res.stderr.trim() || `exit code ${res.code}`;
      throw new Error(`Failed to launch Google Chrome: ${detail}`);
    }
    if (!res.stdout.includes(WARM_HANDOFF_MARKER)) {
      throw new Error(
        `Chrome handoff could not be verified: expected "${WARM_HANDOFF_MARKER}" in stdout`,
      );
    }
    return;
  }

  const setsidBin = await findExecutable("setsid", pathEnv);
  const launch = deps.launch ?? spawnDetached;
  const waitMs = deps.waitMs ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const launchBin = setsidBin ?? chromeBin;
  const launchArgs = setsidBin ? ["--fork", chromeBin, fileUrl] : [fileUrl];

  try {
    await launch(launchBin, launchArgs, launchEnv);
  } catch (err) {
    throw formatChromeLaunchError(err);
  }

  for (let attempt = 0; attempt < COLD_START_POLL_ATTEMPTS; attempt++) {
    await waitMs(COLD_START_POLL_INTERVAL_MS);
    if (await isChromeRunning()) {
      return;
    }
  }
  throw new Error(
    "Failed to launch Google Chrome: Chrome did not stay running after launch",
  );
}

/**
 * Runs Gate 1 end-to-end:
 * 1. Validates and reads the markdown design doc.
 * 2. Renders it to HTML with design rules.
 * 3. Takes a headless screenshot to verify layout.
 * 4. Opens the HTML in Chrome on the active display.
 */
export async function runGate1(options: Gate1Options): Promise<Gate1Result> {
  if (!options.docPath || options.docPath.trim() === "") {
    throw new Error("Design document path is required");
  }

  const absDocPath = path.resolve(expandHome(options.docPath.trim()));
  requireWritableRecord(absDocPath, options.stateDir);

  let markdownContent: string;
  try {
    markdownContent = await Deno.readTextFile(absDocPath);
  } catch (err) {
    throw new Error(
      `Design document not found or cannot be read at ${absDocPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }

  if (markdownContent.trim() === "") {
    throw new Error(`Design document at ${absDocPath} is empty`);
  }

  // Refuse to render or open a document whose design:lint-doc run does not pass, so the checker
  // cannot be bypassed by invoking Gate 1 directly instead of running the linter first
  // (web-jam-tools#815). There is no flag to skip this — the whole point is that it can't be
  // walked around.
  const now = options.nowImpl?.() ?? new Date();
  const { lintResult, record } = await lintDesignSnapshot(markdownContent, absDocPath, {
    nowImpl: () => now,
    stateDir: options.stateDir,
    dropboxDir: options.dropboxDir,
  });
  if (!lintResult.valid) {
    const violationLines = lintResult.violations
      .map((v) => `  - [${v.rule}]${v.line ? ` (line ${v.line})` : ""} ${v.message}`)
      .join("\n");
    throw new Error(
      `Design document at ${absDocPath} failed design:lint-doc with ${lintResult.violations.length} violation(s) — refusing to render or open Gate 1:\n${violationLines}`,
    );
  }

  // Refuse to render or open a document whose citations don't check out — a drifted title, a
  // closed issue cited as though it were open, or a citation whose lookup could not even be
  // completed (fail closed, same as design:lint-doc above; web-jam-tools#1025). There is no flag
  // to skip this either.
  const verifyCitationsRunner = options.verifyCitationsImpl ?? verifyCitations;
  const citationsResult = await verifyCitationsRunner(markdownContent, absDocPath);
  if (!citationsResult.valid) {
    const violationLines = citationsResult.violations
      .map((v) => `  - [${v.rule}]${v.line ? ` (line ${v.line})` : ""} ${v.message}`)
      .join("\n");
    throw new Error(
      `Design document at ${absDocPath} failed design:verify-citations with ${citationsResult.violations.length} violation(s) — refusing to render or open Gate 1:\n${violationLines}`,
    );
  }

  // Refuse to render or open a redundant parallel design document when a pre-existing
  // canonical design document already exists for the same topic (web-jam-tools#886).
  const docFilename = path.basename(absDocPath);
  const docTopic = extractTopicFromText(docFilename);
  if (docTopic) {
    const finder = options.findExistingDesignDocsImpl || findExistingDesignDocs;
    const existing = await finder({
      topic: docTopic,
      theme: options.theme,
      dropboxDir: options.dropboxDir,
    });
    const olderCanonical = existing.find(
      (doc) => path.resolve(doc.path) !== absDocPath && doc.isMatch,
    );
    if (olderCanonical) {
      throw new Error(
        `Refusing to process redundant parallel design document for "${docTopic}": pre-existing canonical design document already exists at ${olderCanonical.path}. Perform a Major Revision to the existing document in-place instead.`,
      );
    }
  }

  // Checking the other designs ("Checking the other designs" in design-issue-file-issue-design):
  // when the decision record holds a row dated the presenting day, at least one --changed term is
  // required; when --changed terms are supplied, every other *-design*.md under the root must
  // pass (revised today or noted via design:sweep-note), and unreadable designs block until noted.
  const rawChangedTerms = options.changedTerms ?? [];
  for (const term of rawChangedTerms) {
    if (!term || term.trim() === "") {
      throw new Error("Refusing design:gate1: --changed requires a non-empty search term.");
    }
  }
  const changedTerms = Array.from(new Set(rawChangedTerms.map((t) => t.trim())));
  const today = presentingDay(now);
  if (changedTerms.length === 0 && hasDecisionRowDated(markdownContent, today)) {
    throw new Error(
      `Design document at ${absDocPath} has a decision record row dated ${today} — refusing Gate 1 without at least one --changed "<term>" argument.`,
    );
  }

  let otherDesignSweep: OtherDesignSweepResult | undefined;
  if (changedTerms.length > 0) {
    const rootDir = resolveDesignDocsRoot(options.dropboxDir);
    const scan = await scanOtherDesignDocs({
      docPath: absDocPath,
      changedTerms,
      rootDir,
      todayIso: today,
      sweepNotes: record?.sweepNotes ?? [],
      readTextFileImpl: options.readOtherDesignDocImpl,
    });

    if (scan.unsettled.length > 0 || scan.unchecked.length > 0) {
      const details: string[] = [];
      for (const hit of scan.unsettled) {
        details.push(
          `  - ${hit.otherPath} (lines ${hit.lines.join(", ")}; terms: ${
            hit.terms.map((t) => `"${t}"`).join(", ")
          })`,
        );
      }
      for (const item of scan.unchecked) {
        details.push(
          `  - ${item.otherPath} (unchecked — cannot be read: ${item.error})`,
        );
      }
      throw new Error(
        `Refusing Gate 1: ${
          scan.unsettled.length + scan.unchecked.length
        } other design document(s) remain unsettled for changed term(s) ${
          changedTerms.map((t) => `"${t}"`).join(", ")
        }. Revise each affected design with a revision row dated ${today}, or record a note with deno task design:sweep-note ${absDocPath} <other.md> --reason "<why>":\n${
          details.join("\n")
        }`,
      );
    }

    otherDesignSweep = {
      terms: scan.terms,
      checkedAt: now.toISOString(),
      presentingDay: today,
      entries: scan.entries,
    };
  }

  const copyPath = getGate1ApprovedCopyPath(absDocPath, options.stateDir);
  let approvedMarkdown: string | undefined;
  try {
    approvedMarkdown = await Deno.readTextFile(copyPath);
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) {
      throw new Error(
        `Cannot read approved baseline copy at ${copyPath}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  const approvedAt = record?.approvedAt ??
    (record?.premiseRowsSource === "approval" ? record.premiseRowsStoredAt : undefined);
  const wasPreviouslyApproved = Boolean(
    record?.approvedAt || record?.premiseRowsSource === "approval",
  );
  const approvedDate = formatApprovalDateLabel(approvedAt) || undefined;
  const missingApprovedBaseline = wasPreviouslyApproved && approvedMarkdown === undefined;

  const htmlPath = resolveHtmlPath(absDocPath);
  const fallbackTitle = path.basename(absDocPath, path.extname(absDocPath));
  const renderDesignDoc = options.renderDesignDocImpl ?? renderDesignDocWithMeta;
  const { html: renderedHtml, changeCount } = renderDesignDoc(
    markdownContent,
    fallbackTitle,
    {
      otherDesignSweep,
      docDir: path.dirname(absDocPath),
      approvedMarkdown,
      approvedAt,
      missingApprovedBaseline,
    },
  );

  if (!renderedHtml || renderedHtml.trim() === "") {
    throw new Error(`Rendered HTML for ${absDocPath} is empty`);
  }

  // Publication can finish during lint or citation checks. Share the handover's
  // source lock even when the caller used a symlink for the Dropbox root.
  const sourceRecord = getGate1RecordPath(sourcePath(absDocPath), options.stateDir);
  await withGate1RecordLock(sourceRecord, async () => {
    requireWritableRecord(absDocPath, options.stateDir);
    await Deno.writeTextFile(htmlPath, renderedHtml);
  });

  // Determine screenshot path
  const screenshotPath = options.screenshotPath
    ? path.resolve(expandHome(options.screenshotPath))
    : path.join(
      await Deno.makeTempDir({ prefix: "gate1-screenshot-" }),
      "rendered-design-doc.png",
    );

  const screenshotRunner = options.screenshotImpl || defaultScreenshotImpl;
  const { sizeBytes: screenshotSizeBytes } = await screenshotRunner(htmlPath, screenshotPath);

  let opened = false;
  if (!options.noOpen) {
    const openRunner = options.openBrowserImpl ||
      ((targetHtmlPath: string, targetDisplay?: string) =>
        defaultOpenBrowserImpl(targetHtmlPath, targetDisplay, options.openBrowserDeps));
    await openRunner(htmlPath, options.display);
    opened = true;
  }

  const recordOpener = options.openGate1RecordImpl || openGate1Record;
  const { recordPath } = await recordOpener(absDocPath, markdownContent, {
    stateDir: options.stateDir,
    otherDesignSweep,
  });

  const rows = parsePremisesTable(markdownContent).rows;
  const fresh = rows.filter((row) => stripCellDecoration(row.proved) === today).length;
  const carried = rows.filter((row) => stripCellDecoration(row.proved) < today).length;
  const storedAt = new Date(record?.premiseRowsStoredAt ?? record?.approvedAt ?? "");
  const sourceDate = Number.isNaN(storedAt.getTime()) ? undefined : toLocalIsoDate(storedAt);

  return {
    docPath: absDocPath,
    htmlPath,
    screenshotPath,
    screenshotSizeBytes,
    opened,
    recordPath,
    premiseRows: { fresh, carried, sourceDate, source: record?.premiseRowsSource },
    revisionBaseline: {
      status: approvedMarkdown !== undefined
        ? "compared"
        : (missingApprovedBaseline ? "missing" : "none"),
      ...(approvedMarkdown !== undefined ? { changeCount } : {}),
      ...(approvedDate ? { approvedDate } : {}),
    },
    ...(otherDesignSweep ? { otherDesignSweep } : {}),
  };
}

export type TopicMatchSource =
  | "direct-prefix" // 1. Direct prefix <topic>-
  | "underscore-variant" // 2. Underscore variant <topic_with_underscores>-
  | "exact-prefix-before-design" // 3. Exact prefix before the final -design
  | "prefix-starts-with-topic" // 4. Prefix-before-`-design` starting with `<topic>-`
  | "all-tokens-contained" // 5. All topic tokens contained in the prefix-before-`-design`
  | "theme-fallback"; // 6. Theme-level fallback

export const TOPIC_MATCH_SOURCE_PRECEDENCE: Record<TopicMatchSource, number> = {
  "direct-prefix": 1,
  "underscore-variant": 2,
  "exact-prefix-before-design": 3,
  "prefix-starts-with-topic": 4,
  "all-tokens-contained": 5,
  "theme-fallback": 6,
};

export interface ExistingDesignDocMatch {
  path: string;
  theme: string;
  filename: string;
  topic: string;
  date?: string;
  isMatch: boolean;
  suggestion: string;
  source?: TopicMatchSource;
}

export interface FindDesignDocOptions {
  theme?: string;
  topic?: string;
  title?: string;
  dropboxDir?: string;
}

/**
 * Resolves the root directory that holds `<Theme>/<topic>-design-*.md` documents.
 *
 * Precedence: an explicit `dropboxDir` argument, then `DESIGN_DOCS_ROOT`, then `DROPBOX_BASE_DIR`,
 * then the default `~/Dropbox/web-jam-llms`. `DESIGN_DOCS_ROOT` names this resolver's own subject
 * (design documents) rather than Dropbox as a whole, so pointing a run at a scratch or nonexistent
 * root does not require repointing every other Dropbox-backed task.
 */
export function resolveDesignDocsRoot(dropboxDir?: string): string {
  if (dropboxDir) return path.resolve(expandHome(dropboxDir));

  const designDocsRoot = Deno.env.get("DESIGN_DOCS_ROOT");
  if (designDocsRoot) return path.resolve(expandHome(designDocsRoot));

  const dropboxBaseDir = Deno.env.get("DROPBOX_BASE_DIR");
  if (dropboxBaseDir) return path.resolve(expandHome(dropboxBaseDir));

  return path.resolve(expandHome("~/Dropbox/web-jam-llms"));
}

/**
 * Normalizes a topic string into a clean lowercase slug (e.g. "design-issue").
 */
export function normalizeTopicSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/_/g, "-")
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Extracts a topic slug from free-form text such as an issue title, epic title, or scope prefix.
 * e.g. "skills/design-issue: automatically match..." -> "design-issue"
 *      "[Epic] book-gig skill enhancements" -> "book-gig"
 */
export function extractTopicFromText(text: string): string {
  if (!text || typeof text !== "string") return "";

  let cleaned = text.trim();

  // Strip wrapping quotes or parens e.g. ("...")
  cleaned = cleaned.replace(/^\(+/, "").replace(/\)+$/, "").trim();
  cleaned = cleaned.replace(/^["']+|["']+$/g, "").trim();

  // Strip repo#issue citations e.g. web-jam-tools#737 or #737
  cleaned = cleaned.replace(/^[a-zA-Z0-9_-]+#\d+\s*/, "");
  cleaned = cleaned.replace(/^#\d+\s*/, "");

  // Strip [Epic] or Epic: prefixes
  cleaned = cleaned.replace(/^\[epic\]\s*/i, "");
  cleaned = cleaned.replace(/^epic:\s*/i, "");

  // Check prefix before colon if present
  const colonIndex = cleaned.indexOf(":");
  if (colonIndex !== -1) {
    const prefix = cleaned.slice(0, colonIndex).trim();
    let candidate = prefix
      .replace(/^(skills|src|tools|scripts)\//i, "")
      .replace(/\[.*?\]/g, "")
      .trim();
    if (candidate.includes("/")) {
      candidate = candidate.split("/")[0].trim();
    }
    if (candidate && !/^(feat|fix|test|chore|docs|refactor)$/i.test(candidate)) {
      return normalizeTopicSlug(candidate);
    }
    cleaned = cleaned.slice(colonIndex + 1).trim();
  }

  // Strip path prefixes
  cleaned = cleaned.replace(/^(skills|src|tools|scripts)\//i, "");

  // Check for "<word>-skill"
  const skillMatch = cleaned.match(/\b([a-z0-9]+(?:-[a-z0-9]+)*)-skill\b/i);
  if (skillMatch) {
    return normalizeTopicSlug(skillMatch[1]);
  }

  // Check for "<word> skill"
  const skillWordMatch = cleaned.match(/\b([a-z0-9]+(?:-[a-z0-9]+)*)\s+skill\b/i);
  if (skillWordMatch) {
    return normalizeTopicSlug(skillWordMatch[1]);
  }

  // Check for hyphenated words like "design-issue" or "book-gig"
  const hyphenatedMatch = cleaned.match(/\b([a-z0-9]+-[a-z0-9]+(?:-[a-z0-9]+)*)\b/i);
  if (hyphenatedMatch) {
    return normalizeTopicSlug(hyphenatedMatch[1]);
  }

  // Fallback to first non-trivial token
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length > 0) {
    return normalizeTopicSlug(words[0]);
  }

  return "";
}

/**
 * Extracts date (YYYY-MM-DD) from filename if present.
 */
export function extractDateFromFilename(filename: string): string | undefined {
  const match = filename.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  return match ? match[1] : undefined;
}

/**
 * Checks whether a design document filename is a theme-level document for the given theme.
 * A theme-level document is typically named `<theme>-design-<date>.md` or `<theme>-design.md`,
 * or its underscore equivalent `<theme_with_underscores>-design-...`.
 */
export function isThemeLevelDesignDoc(filename: string, normTheme: string): boolean {
  if (!filename || !normTheme) return false;
  if (!isDesignDocFilename(filename)) return false;

  const base = path.basename(filename).toLowerCase();
  const themeUnderscore = normTheme.replace(/-/g, "_");

  if (
    base.startsWith(`${normTheme}-design-`) ||
    base.startsWith(`${normTheme}-design.`) ||
    base === `${normTheme}-design.md`
  ) {
    return true;
  }
  if (
    base.startsWith(`${themeUnderscore}-design-`) ||
    base.startsWith(`${themeUnderscore}-design.`) ||
    base === `${themeUnderscore}-design.md`
  ) {
    return true;
  }

  const designIndex = base.lastIndexOf("-design");
  if (designIndex !== -1) {
    const prefix = base.slice(0, designIndex);
    if (prefix === normTheme || prefix === themeUnderscore) {
      return true;
    }
  }

  return false;
}

/**
 * Classifies the match source of a design document filename against a topic (and optional theme).
 * Avoids dynamic RegExp construction for ReDoS safety.
 *
 * The six admitted sources (web-jam-tools#1098) are:
 *   1. "direct-prefix": Direct prefix `<topic>-` or `<topic>.`.
 *   2. "underscore-variant": Underscore variant `<topic_with_underscores>-` or `.` or exact prefix.
 *   3. "exact-prefix-before-design": Exact prefix before the final `-design` (`prefix === normTopic`).
 *   4. "prefix-starts-with-topic": Prefix-before-`-design` starting with `<topic>-`.
 *   5. "all-tokens-contained": All topic tokens contained in the prefix-before-`-design`.
 *   6. "theme-fallback": Theme-level fallback (`<theme>-design-<date>.md`), tried only when theme is provided.
 */
export function classifyTopicMatch(
  filename: string,
  topic: string,
  theme?: string,
): TopicMatchSource | null {
  if (!filename || !topic) return null;
  if (!isDesignDocFilename(filename)) return null;

  const base = path.basename(filename).toLowerCase();
  const normTopic = normalizeTopicSlug(topic);
  if (!normTopic) return null;

  const topicUnderscore = normTopic.replace(/-/g, "_");
  const designIndex = base.lastIndexOf("-design");

  let prefix: string | undefined;
  if (designIndex !== -1) {
    prefix = base.slice(0, designIndex);
  }

  // 3. Exact prefix before the final "-design" (e.g. <topic>-design-<date>.md)
  if (prefix === normTopic) {
    return "exact-prefix-before-design";
  }

  // 1. Direct prefix match: <topic>-* or <topic>.*
  if (base.startsWith(`${normTopic}-`) || base.startsWith(`${normTopic}.`)) {
    if (prefix && prefix.startsWith(`${normTopic}-`)) {
      return "prefix-starts-with-topic";
    }
    return "direct-prefix";
  }

  // 2. Topic with underscores: <topic_with_underscores>-* or <topic_with_underscores>.*
  if (
    base.startsWith(`${topicUnderscore}-`) ||
    base.startsWith(`${topicUnderscore}.`) ||
    prefix === topicUnderscore
  ) {
    return "underscore-variant";
  }

  // 4. Prefix-before-`-design` starting with `<topic>-`
  if (prefix && prefix.startsWith(`${normTopic}-`)) {
    return "prefix-starts-with-topic";
  }

  // 5. All topic tokens contained in the prefix-before-`-design`
  if (prefix) {
    const tokens = normTopic.split("-").filter(Boolean);
    if (tokens.length > 1 && tokens.every((tok) => prefix.includes(tok))) {
      return "all-tokens-contained";
    }
  }

  // 6. Theme-level fallback (tried only when theme is provided)
  if (theme) {
    const normTheme = normalizeTopicSlug(theme);
    if (normTheme && isThemeLevelDesignDoc(base, normTheme)) {
      return "theme-fallback";
    }
  }

  return null;
}

/**
 * Checks whether a design document filename matches a given topic slug (and optional theme).
 * Avoids dynamic RegExp construction for ReDoS safety.
 */
export function matchesTopic(filename: string, topic: string, theme?: string): boolean {
  return classifyTopicMatch(filename, topic, theme) !== null;
}

/**
 * Comparator for design document matches implementing the pairwise collision resolution rules (web-jam-tools#1098).
 *
 * Collision Resolution Specification for all 21 unordered pairs:
 *
 * Tiered Rule:
 *   Topic-level matches (Sources 1–5: direct-prefix, underscore-variant, exact-prefix-before-design,
 *   prefix-starts-with-topic, all-tokens-contained) ALWAYS beat Theme-level fallback (Source 6),
 *   unconditionally, regardless of file dates or filenames.
 *
 * 15 Unordered Pairs of Distinct Sources:
 *   - {S1, S6}: S1 ALWAYS beats S6 (topic-level beats theme fallback unconditionally)
 *   - {S2, S6}: S2 ALWAYS beats S6 (topic-level beats theme fallback unconditionally)
 *   - {S3, S6}: S3 ALWAYS beats S6 (topic-level beats theme fallback unconditionally)
 *   - {S4, S6}: S4 ALWAYS beats S6 (topic-level beats theme fallback unconditionally)
 *   - {S5, S6}: S5 ALWAYS beats S6 (topic-level beats theme fallback unconditionally)
 *   - {S1, S2}: Newest date wins; on date tie/undated, S1 beats S2 by source rank (1 < 2); on tie, filename descending.
 *   - {S1, S3}: Newest date wins; on date tie/undated, S1 beats S3 by source rank (1 < 3); on tie, filename descending.
 *   - {S1, S4}: Newest date wins; on date tie/undated, S1 beats S4 by source rank (1 < 4); on tie, filename descending.
 *   - {S1, S5}: Newest date wins; on date tie/undated, S1 beats S5 by source rank (1 < 5); on tie, filename descending.
 *   - {S2, S3}: Newest date wins; on date tie/undated, S2 beats S3 by source rank (2 < 3); on tie, filename descending.
 *   - {S2, S4}: Newest date wins; on date tie/undated, S2 beats S4 by source rank (2 < 4); on tie, filename descending.
 *   - {S2, S5}: Newest date wins; on date tie/undated, S2 beats S5 by source rank (2 < 5); on tie, filename descending.
 *   - {S3, S4}: Newest date wins; on date tie/undated, S3 beats S4 by source rank (3 < 4); on tie, filename descending.
 *   - {S3, S5}: Newest date wins; on date tie/undated, S3 beats S5 by source rank (3 < 5); on tie, filename descending.
 *   - {S4, S5}: Newest date wins; on date tie/undated, S4 beats S5 by source rank (4 < 5); on tie, filename descending.
 *
 * 6 Self-Collision Pairs (each source against itself):
 *   - {S1, S1}: Newest date wins; on date tie/undated, filename descending.
 *   - {S2, S2}: Newest date wins; on date tie/undated, filename descending.
 *   - {S3, S3}: Newest date wins; on date tie/undated, filename descending.
 *   - {S4, S4}: Newest date wins; on date tie/undated, filename descending.
 *   - {S5, S5}: Newest date wins; on date tie/undated, filename descending.
 *   - {S6, S6}: Newest date wins; on date tie/undated, filename descending.
 */
export function compareDesignDocMatches(
  a: ExistingDesignDocMatch,
  b: ExistingDesignDocMatch,
): number {
  const aIsTopic = a.source ? a.source !== "theme-fallback" : true;
  const bIsTopic = b.source ? b.source !== "theme-fallback" : true;

  // Topic-level match ALWAYS beats theme-level fallback
  if (aIsTopic && !bIsTopic) return -1;
  if (!aIsTopic && bIsTopic) return 1;

  // Within the same tier (both topic-level or both theme-fallback):
  // 1. Newest revision date first
  if (a.date && b.date) {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
  } else if (a.date) {
    return -1;
  } else if (b.date) {
    return 1;
  }

  // 2. Source precedence (lower number = higher precedence)
  const aRank = a.source ? TOPIC_MATCH_SOURCE_PRECEDENCE[a.source] : 5;
  const bRank = b.source ? TOPIC_MATCH_SOURCE_PRECEDENCE[b.source] : 5;
  if (aRank !== bRank) {
    return aRank - bRank;
  }

  // 3. Filename descending tie-breaker
  return b.filename.localeCompare(a.filename);
}

/**
 * Formats a clear, actionable prompt proposing a Major Revision to an existing design document.
 */
export function formatMajorRevisionPrompt(docPath: string, topic: string): string {
  return (
    `Found existing canonical design document for "${topic}":\n` +
    `  ${docPath}\n` +
    `Proposing a Major Revision to the existing document rather than spawning a new standalone file.\n` +
    `Protocol:\n` +
    `  1. Record a new entry in ## Revision History (increment version, record date, Epic / Issue link, summary).\n` +
    `  2. Update architecture, ERD, decisions, and both-surfaces sections in-place.\n` +
    `  3. Preserve the document as the single source of truth for the feature.\n` +
    `  4. Strictly refuse creating redundant parallel design documents (e.g. *-phase-2-design-*.md).`
  );
}

/**
 * Scans ~/Dropbox/web-jam-llms/<Theme>/ for existing topic design documents.
 * Returns matches sorted newest-first by revision date and source specificity.
 */
export async function findExistingDesignDocs(
  options: FindDesignDocOptions,
): Promise<ExistingDesignDocMatch[]> {
  const topic = options.topic || (options.title ? extractTopicFromText(options.title) : "");
  if (!topic) return [];

  const baseDir = resolveDesignDocsRoot(options.dropboxDir);

  const themesToScan: string[] = [];

  if (options.theme) {
    themesToScan.push(options.theme);
  } else {
    try {
      for await (const entry of Deno.readDir(baseDir)) {
        if (
          entry.isDirectory && !entry.name.startsWith(".") &&
          !EXCLUDED_DESIGN_FOLDERS.has(entry.name)
        ) {
          themesToScan.push(entry.name);
        }
      }
    } catch {
      return [];
    }
  }

  const topicMatches: ExistingDesignDocMatch[] = [];
  const themeFallbackMatches: ExistingDesignDocMatch[] = [];

  for (const theme of themesToScan) {
    if (EXCLUDED_DESIGN_FOLDERS.has(theme)) continue;
    const themeDir = path.join(baseDir, theme);
    // Theme-level fallback is permitted when options.theme is explicitly provided,
    // or if options.title mentions/contains the theme name.
    const allowThemeFallback = Boolean(
      options.theme ||
        (options.title && normalizeTopicSlug(options.title).includes(normalizeTopicSlug(theme))),
    );

    try {
      for await (const entry of Deno.readDir(themeDir)) {
        if (!entry.isFile) continue;

        const matchSource = classifyTopicMatch(
          entry.name,
          topic,
          allowThemeFallback ? theme : undefined,
        );
        if (!matchSource) continue;

        const fullPath = path.join(themeDir, entry.name);
        const docDate = extractDateFromFilename(entry.name);
        const matchObj: ExistingDesignDocMatch = {
          path: fullPath,
          theme,
          filename: entry.name,
          topic: matchSource === "theme-fallback" ? theme : topic,
          date: docDate,
          isMatch: true,
          source: matchSource,
          suggestion: formatMajorRevisionPrompt(
            fullPath,
            matchSource === "theme-fallback" ? theme : topic,
          ),
        };

        if (matchSource === "theme-fallback") {
          themeFallbackMatches.push(matchObj);
        } else {
          topicMatches.push(matchObj);
        }
      }
    } catch {
      // directory unreadable or doesn't exist, continue
    }
  }

  // Topic-level match ALWAYS beats theme-level fallback.
  // Add a theme-level fallback, tried only after every topic-level match fails.
  if (topicMatches.length > 0) {
    topicMatches.sort(compareDesignDocMatches);
    return topicMatches;
  }

  themeFallbackMatches.sort(compareDesignDocMatches);
  return themeFallbackMatches;
}

/**
 * Finds the canonical existing design document for a feature/topic, returning the newest match or null.
 */
export async function findExistingDesignDoc(
  options: FindDesignDocOptions,
): Promise<ExistingDesignDocMatch | null> {
  const docs = await findExistingDesignDocs(options);
  return docs.length > 0 ? docs[0] : null;
}

/** One row of a design document's decisions-record appendix: its ID and its recorded outcome. */
export interface DecisionRecordEntry {
  id: string;
  outcome: string;
}

/** A lookup resolves one document or asks Josh; filesystem failures also refuse. */
export type CanonicalDesignDocOutcome = "existing-document" | "could-not-tell";

export interface CanonicalDesignDocResolution {
  outcome: CanonicalDesignDocOutcome;
  topic: string;
  root: string;
  match: ExistingDesignDocMatch | null;
  decisions: DecisionRecordEntry[];
  reason?: string;
  candidates?: ExistingDesignDocMatch[];
}

/**
 * Thrown when the canonical-document precondition cannot determine whether a design document
 * exists — a missing design-documents root, an unmounted Dropbox, an unreadable theme directory,
 * an unresolvable topic, or a canonical document that cannot be read.
 *
 * This is the fail-closed outcome. A silent "no document found" and a silent "could not look" are
 * indistinguishable to an agent, and both let a design run proceed against an already-designed
 * feature, so the indeterminate case refuses rather than returning an empty result
 * (web-jam-tools#942).
 */
export class DesignDocResolutionRefusal extends Error {
  readonly resolutionPath: string;
  readonly reason: string;

  constructor(resolutionPath: string, reason: string) {
    super(
      `Refusing to proceed with the design run: could not tell — ${reason} at ${resolutionPath}.`,
    );
    this.name = "DesignDocResolutionRefusal";
    this.resolutionPath = resolutionPath;
    this.reason = reason;
  }
}

const DECISIONS_RECORD_HEADING = /^#{2,4}\s+.*\bdecisions?\b[\s\S]{0,40}?\brecord\b/i;
const ANY_HEADING = /^#{1,6}\s+/;
const TABLE_SEPARATOR_ROW = /^\|[\s:|-]+\|?\s*$/;
const NON_ID_HEADER_CELLS = new Set(["", "#", "id", "no", "no.", "num", "decision", "topic"]);

/** Collapses a markdown table cell to a single readable line. */
function flattenDecisionCell(cell: string): string {
  return cell
    .replace(/<br\s*\/?>/gi, "; ")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts the ID and outcome of every row in a design document's decisions-record appendix.
 *
 * Tolerates the heading and column shapes actually in use across the design documents
 * (`## Appendix — Decisions Record` with an `| ID | Topic | Options | Decision / Outcome |` table,
 * and `## Appendix B — decision record` with a `| # | Decision | Outcome |` table): the first cell
 * is the ID and the last cell is the outcome in both.
 */
export function parseDecisionsRecord(
  markdown: string,
  maxOutcomeLength = 240,
): DecisionRecordEntry[] {
  if (!markdown) return [];

  const lines = markdown.split(/\r?\n/);
  const entries: DecisionRecordEntry[] = [];
  let inSection = false;

  for (const line of lines) {
    if (ANY_HEADING.test(line)) {
      inSection = DECISIONS_RECORD_HEADING.test(line);
      continue;
    }
    if (!inSection) continue;

    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) continue;
    if (TABLE_SEPARATOR_ROW.test(trimmed)) continue;

    const cells = trimmed.replace(/^\|/, "").replace(/\|$/, "").split("|");
    if (cells.length < 2) continue;

    const id = flattenDecisionCell(cells[0]);
    if (NON_ID_HEADER_CELLS.has(id.toLowerCase())) continue;

    let outcome = flattenDecisionCell(cells[cells.length - 1]);
    if (outcome.length > maxOutcomeLength) {
      outcome = `${outcome.slice(0, maxOutcomeLength).trimEnd()}…`;
    }

    entries.push({ id, outcome });
  }

  return entries;
}

export interface ResolveCanonicalDesignDocOptions extends FindDesignDocOptions {
  stateDir?: string;
  runner?: CommandRunner;
  readTextFileImpl?: (filePath: string) => Promise<string>;
}

/** Reads a directory purely to prove it is readable, refusing (never returning empty) if it is not. */
async function assertDirectoryReadable(dirPath: string, describe: string): Promise<void> {
  try {
    const info = await Deno.stat(dirPath);
    if (!info.isDirectory) {
      throw new DesignDocResolutionRefusal(dirPath, `${describe} is not a directory`);
    }
  } catch (err) {
    if (err instanceof DesignDocResolutionRefusal) throw err;
    throw new DesignDocResolutionRefusal(
      dirPath,
      `${describe} is missing or unreadable (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  try {
    for await (const _entry of Deno.readDir(dirPath)) {
      // Enumerating is the probe; the entries themselves are matched by findExistingDesignDocs.
    }
  } catch (err) {
    throw new DesignDocResolutionRefusal(
      dirPath,
      `${describe} could not be listed (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}

export type ThemeFolderMatchResult =
  | { outcome: "match"; folder: string }
  | { outcome: "ambiguous"; matches: string[] }
  | { outcome: "none" };

/**
 * Normalizes a theme name or folder name for fuzzy matching:
 * lowercases and treats spaces, hyphens, and underscores as the same character.
 */
export function normalizeThemeName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s\-_]+/g, "_");
}

/**
 * Matches a theme name to a folder under the design-documents root.
 * Compares the two with letter case ignored and with space, hyphen, and underscore
 * treated as the same character. An exact match is preferred.
 *
 * - Condition holds (exactly one folder matches, or one matches exactly) → { outcome: "match", folder }
 * - Ambiguous (two or more folders match and neither is exact) → { outcome: "ambiguous", matches }
 * - Does not hold (zero folders match) → { outcome: "none" }
 */
export function matchThemeFolder(
  themeName: string,
  availableFolders: string[],
): ThemeFolderMatchResult {
  const normalizedTarget = normalizeThemeName(themeName);
  const normalizedMatches = availableFolders.filter(
    (folder) => normalizeThemeName(folder) === normalizedTarget,
  );

  if (normalizedMatches.length === 0) {
    return { outcome: "none" };
  }

  if (normalizedMatches.length === 1) {
    return { outcome: "match", folder: normalizedMatches[0] };
  }

  const exactMatches = normalizedMatches.filter((folder) => folder === themeName);
  if (exactMatches.length === 1) {
    return { outcome: "match", folder: exactMatches[0] };
  }

  return { outcome: "ambiguous", matches: [...normalizedMatches].sort() };
}

/** The read-only step-zero lookup. Only a unique path or whole topic can resolve. */
export async function resolveCanonicalDesignDoc(
  options: ResolveCanonicalDesignDocOptions,
): Promise<CanonicalDesignDocResolution> {
  const input = (options.topic || options.title || "").trim();
  const root = resolveDesignDocsRoot(options.dropboxDir);
  if (!input) throw new DesignDocResolutionRefusal(root, "no topic slug could be resolved");
  await assertDirectoryReadable(root, "the design-documents root");
  const physicalRoot = await Deno.realPath(root);
  const moves = skillMoves(physicalRoot, options.stateDir);
  const explicit = (value: string) => {
    const rel = value.replace(/^https:\/\/github\.com\/WebJamApps\/web-jam-tools\/blob\/dev\//, "");
    return publicationOwner(rel) ? path.join(toolsClone(), rel) : path.resolve(expandHome(value));
  };
  let topic = normalizeTopicSlug(input);
  let milestone = "";
  const unsure = (
    reason: string,
    candidates: ExistingDesignDocMatch[] = [],
  ): CanonicalDesignDocResolution => ({
    outcome: "could-not-tell",
    topic,
    root,
    match: null,
    decisions: [],
    reason,
    candidates,
  });
  const resolved = async (file: string): Promise<CanonicalDesignDocResolution> => {
    const canonical = await readableDesignPath(file, physicalRoot, moves);
    let content: string;
    try {
      content = await (options.readTextFileImpl ?? Deno.readTextFile)(canonical);
    } catch (error) {
      throw new DesignDocResolutionRefusal(canonical, `found but could not be read (${error})`);
    }
    const match = designMatch(canonical, topic);
    return {
      outcome: "existing-document",
      topic,
      root,
      match,
      decisions: parseDecisionsRecord(content),
    };
  };

  if (/^(?:\/|~\/|\.{1,2}\/)/.test(input) || input.endsWith(".md")) {
    return await resolved(explicit(input));
  }

  const citation = parseDesignIssueCitation(input);
  if (citation) {
    let issue: { title: string; body: string; milestone?: { title?: string } | null };
    try {
      const result = await (options.runner ?? defaultDesignIssueRunner)([
        "issue",
        "view",
        citation.number,
        "--repo",
        citation.repo,
        "--json",
        "title,body,milestone",
      ]);
      if (result.code !== 0) throw new Error("issue body could not be read");
      const parsed = JSON.parse(result.stdout);
      if (typeof parsed.title !== "string" || typeof parsed.body !== "string") {
        throw new Error("issue body could not be read");
      }
      if (parsed.milestone != null && typeof parsed.milestone.title !== "string") {
        throw new Error("issue milestone could not be read");
      }
      issue = parsed;
    } catch {
      return unsure(`issue body could not be read: ${input}`);
    }
    topic = normalizeTopicSlug(issue.title);
    milestone = normalizeTopicSlug(issue.milestone?.title ?? "");
    const files = new Set<string>();
    const unreadable: string[] = [];
    const named = designPathsInBody(issue.body);
    const unwrapEmphasis = (token: string) => {
      let raw = token.replace(/[.,;:!?]+$/, "");
      while (true) {
        const wrapped = /^(\*{1,3}|_{1,3})(.+?)\1$/.exec(raw);
        if (!wrapped) return raw;
        raw = wrapped[2].replace(/[.,;:!?]+$/, "");
      }
    };
    const publicationPrefix =
      /^(?:https:\/\/github\.com\/WebJamApps\/web-jam-tools\/blob\/dev\/|~\/|\/|skills\/|publications\/)/;
    for (
      const match of issue.body.matchAll(
        /(?:^|[\s`"'(<[{|“‘])([^\s`<>"')\]}|”’]+)/gm,
      )
    ) {
      const raw = unwrapEmphasis(match[1]).replace(/[?#].*$/, "");
      if (!publicationPrefix.test(raw)) continue;
      const file = explicit(raw);
      const rel = path.relative(toolsClone(), file);
      if (!publicationOwner(rel)) continue;
      if (sharedPublicationOwner(rel) && !findMove(moves, file)) continue;
      if (file.startsWith(toolsClone() + "/")) named.push(file);
    }
    for (const expanded of named) {
      try {
        files.add(await readableDesignPath(expanded, physicalRoot, moves));
      } catch (error) {
        files.add(expanded);
        unreadable.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (unreadable.length) {
      return unsure(
        unreadable.join("; "),
        [...files].sort().map((file) => designMatch(file, topic)),
      );
    }
    if (files.size === 1) return await resolved([...files][0]);
    if (files.size > 1) {
      return unsure(
        "the issue names several design documents; ask Josh which one this run revises",
        [...files].sort().map((file) => designMatch(file, topic)),
      );
    }
  }

  const folders: string[] = [];
  for await (const entry of Deno.readDir(root)) {
    if (
      entry.isDirectory && !entry.name.startsWith(".") && !EXCLUDED_DESIGN_FOLDERS.has(entry.name)
    ) {
      folders.push(entry.name);
    }
  }
  const present = new Set(folders);
  for (const move of moves) {
    const theme = path.basename(path.dirname(move.source));
    if (!folders.includes(theme)) folders.push(theme);
  }
  let themes = folders.sort();
  if (options.theme) {
    const match = matchThemeFolder(options.theme, themes);
    if (match.outcome === "ambiguous") {
      throw new DesignDocResolutionRefusal(
        root,
        `multiple theme folders match "${options.theme}" (${
          match.matches.map((name) => `"${name}"`).join(", ")
        })`,
      );
    }
    if (match.outcome === "none") {
      throw new DesignDocResolutionRefusal(
        path.join(root, options.theme),
        `the theme folder "${options.theme}" is missing or unreadable`,
      );
    }
    themes = [match.folder];
  }

  const docs: ExistingDesignDocMatch[] = [];
  for (const theme of themes) {
    const folder = path.join(root, theme);
    for (
      const move of moves.filter((m) => path.dirname(m.source) === path.join(physicalRoot, theme))
    ) {
      docs.push({ ...designMatch(move.source, topic), path: livePath(move) });
    }
    if (!present.has(theme)) continue;
    await assertDirectoryReadable(folder, `the theme folder "${theme}"`);
    for await (const entry of Deno.readDir(folder)) {
      if (entry.isFile && isDesignDocFilename(entry.name)) {
        if (!moves.some((m) => m.source === path.join(physicalRoot, theme, entry.name))) {
          docs.push(designMatch(path.join(folder, entry.name), topic));
        }
      }
    }
  }
  docs.sort((a, b) => a.path.localeCompare(b.path));
  const owners = new Map(
    moves.map((m) => [livePath(m), publicationOwner(path.relative(toolsClone(), m.destination))]),
  );
  const names = (doc: ExistingDesignDocMatch) => {
    const former = designName(doc.filename);
    const owner = owners.get(doc.path);
    return owner ? [former, owner] : [former];
  };
  if (!citation) {
    const exact = docs.filter((doc) => names(doc).includes(topic));
    const contiguous = topic.split("-").length >= 2
      ? docs.filter((doc) => names(doc).some((name) => (`-${name}-`).includes(`-${topic}-`)))
      : [];
    const matches = exact.length ? exact : contiguous;
    if (matches.length === 1) return await resolved(matches[0].path);
    if (matches.length > 1) {
      return unsure("several design documents match the whole topic", matches);
    }
  }
  const significant = topic.split("-").filter((word) =>
    word.length >= 2 && !LOOKUP_STOP_WORDS.has(word)
  );
  const candidates = docs.filter((doc) =>
    names(doc).some((name) =>
      (milestone && name === milestone) ||
      name.split("-").some((word) => significant.includes(word))
    )
  );
  return unsure(
    "no unique whole-topic match; ask Josh which design this is or whether it is new",
    candidates,
  );
}

const EXCLUDED_DESIGN_FOLDERS = new Set(["resume-records", "claude-backup", "backups"]);
const LOOKUP_STOP_WORDS = new Set([
  "an",
  "as",
  "at",
  "be",
  "by",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "to",
  "we",
  "the",
  "and",
  "for",
  "with",
  "from",
  "this",
  "that",
  "into",
  "are",
  "was",
  "not",
  "its",
  "has",
  "have",
  "does",
  "when",
  "what",
  "how",
  "but",
  "can",
  "should",
]);

function designName(filename: string): string {
  return normalizeTopicSlug(filename.replace(/-design(?:-\d{4}-\d{2}-\d{2})?\.md$/i, ""));
}

function designMatch(file: string, topic: string): ExistingDesignDocMatch {
  return {
    path: file,
    filename: path.basename(file),
    theme: path.basename(path.dirname(file)),
    topic,
    isMatch: true,
    date: extractDateFromFilename(file),
    suggestion: formatMajorRevisionPrompt(file, topic),
  };
}

/**
 * The step-zero path rule: a design file sits directly inside a theme folder of the root, and
 * that folder is neither hidden nor excluded. Design runs apply the same rule to their inventory
 * and to every revision they record.
 */
export function isCanonicalDesignPath(root: string, candidate: string): boolean {
  const parts = path.relative(root, candidate).split(path.SEPARATOR);
  return parts.length === 2 && !EXCLUDED_DESIGN_FOLDERS.has(parts[0]) &&
    !parts[0].startsWith(".") && isDesignDocFilename(parts[1]);
}

async function readableDesignPath(file: string, root: string, moves: SkillMove[]): Promise<string> {
  try {
    const canonical = await Deno.realPath(masterPath(moves, file));
    if (!isCanonicalDesignPath(root, canonical) && !moves.some((m) => livePath(m) === canonical)) {
      throw new Error("not a design document under the root");
    }
    const info = await Deno.stat(canonical);
    if (!info.isFile || (info.mode !== null && (info.mode & 0o444) === 0)) {
      throw new Error("not a readable design document");
    }
    return canonical;
  } catch (error) {
    throw new DesignDocResolutionRefusal(
      file,
      `the design document is missing or unreadable (${error})`,
    );
  }
}

function parseDesignIssueCitation(input: string): { repo: string; number: string } | null {
  const github = input.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)(?:\s|$)/);
  if (github) return { repo: github[1], number: github[2] };
  const citation = input.match(/^(?:([\w-]+(?:\/[\w-]+)?)\s*)?#(\d+)(?:\s|$)/);
  if (!citation) return null;
  const repo = citation[1] || "web-jam-tools";
  return { repo: repo.includes("/") ? repo : `WebJamApps/${repo}`, number: citation[2] };
}

async function defaultDesignIssueRunner(args: string[]) {
  const output = await new Deno.Command("gh", {
    args,
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(30_000),
  }).output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout),
    stderr: new TextDecoder().decode(output.stderr),
  };
}

/**
 * Formats the resolution for a CLI, as the lines a design run must see before it puts any
 * decision to Josh.
 */
export function formatCanonicalDesignDocResolution(
  resolution: CanonicalDesignDocResolution,
  prefix: string,
): string[] {
  if (resolution.outcome === "could-not-tell" || !resolution.match) {
    return [
      `${prefix} could not tell: ${resolution.reason}`,
      ...(resolution.candidates ?? []).map((doc) => `  ${doc.path}`),
    ];
  }

  const lines = [
    `${prefix} Resolved existing canonical design document for "${resolution.match.topic}":`,
    `  ${resolution.match.path}`,
  ];

  if (resolution.decisions.length === 0) {
    lines.push(
      `${prefix} Decisions record: no decisions-record appendix found in that document — read it end to end before putting any decision to Josh.`,
    );
  } else {
    lines.push(
      `${prefix} Decisions record — ${resolution.decisions.length} entr${
        resolution.decisions.length === 1 ? "y" : "ies"
      } already settled. Read the document end to end before putting any decision to Josh:`,
    );
    for (const entry of resolution.decisions) {
      lines.push(`  ${entry.id}: ${entry.outcome}`);
    }
  }

  return lines;
}

/**
 * Refuses creation of redundant parallel design documents when a canonical design document
 * already exists for the given feature/topic. Throws an Error on collision.
 */
export async function refuseRedundantDesignDoc(
  topicOrOptions: string | FindDesignDocOptions,
  options?: FindDesignDocOptions,
): Promise<ExistingDesignDocMatch | null> {
  const opts: FindDesignDocOptions = typeof topicOrOptions === "string"
    ? { topic: topicOrOptions, ...options }
    : topicOrOptions;

  const match = await findExistingDesignDoc(opts);
  if (match) {
    throw new Error(
      `Refusing to create redundant parallel design document for "${match.topic}": pre-existing canonical design document already exists at ${match.path}. Perform a Major Revision to the existing document in-place instead.`,
    );
  }
  return null;
}

/**
 * src/design-issue/design_run.ts — "Finding every design revised in one run"
 * (`~/Dropbox/web-jam-llms/Token_Savings/design-issue-file-issue-design-2026-08-23.md`).
 *
 * The step-zero command starts a run: a new identifier and a snapshot of the paths and
 * fingerprints of the active designs. Each revision is associated with its run, path, version and
 * resulting fingerprint when written. Before a design or plan is presented, the current documents
 * are compared with the starting snapshot; a change this run or another run did not record, an
 * unreadable file or a missing baseline stops the check, naming the path. The record lives in
 * `<state>/runs/<run-id>/run.json`, written atomically under a file lock, so a resumed run in
 * another session reads the same snapshot.
 */
import * as path from "@std/path";
import { parseArgs } from "@std/cli/parse-args";
import { listDesignDocsUnderRoot } from "./check_copies.ts";
import { expandHome, isCanonicalDesignPath, resolveDesignDocsRoot } from "./gate1.ts";
import { computeFingerprint, getGate1StateDir, withGate1RecordLock } from "./gate1_record.ts";
import { isTableSeparatorRow, splitTableRow, stripCellDecoration } from "./lint_doc.ts";

export interface DesignRunRevision {
  path: string;
  version: string;
  fingerprint: string;
  recordedAt: string;
}

export interface DesignRunRecord {
  schema: 1;
  runId: string;
  createdAt: string;
  /** The design-documents root the snapshot was taken under. */
  root: string;
  /** Absolute path → fingerprint of every active design when the run started. */
  snapshot: Record<string, string>;
  revisions: DesignRunRevision[];
  /** Fields owned by later steps (the pending presentation) are kept untouched on rewrite. */
  [key: string]: unknown;
}

export class DesignRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesignRunError";
  }
}

export interface DesignRunOptions {
  stateDir?: string;
  now?: () => Date;
}

const RUN_ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

export function getDesignRunsDir(stateDir?: string): string {
  return path.join(getGate1StateDir(stateDir), "runs");
}

export function getDesignRunRecordPath(runId: string, stateDir?: string): string {
  if (!RUN_ID_RE.test(runId)) {
    throw new DesignRunError(`"${runId}" is not a design run identifier.`);
  }
  return path.join(getDesignRunsDir(stateDir), runId, "run.json");
}

/** Date and time to the second plus a random part, so two runs in one conversation or day differ. */
export function newDesignRunId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return `${stamp}-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

/** The newest version in the document's `## Revision History` table, or null when it has none. */
export function newestRevisionVersion(markdown: string): string | null {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Revision History\s*$/i.test(l.trim()));
  if (start === -1) return null;
  let versionCol = -1;
  let best: { parts: number[]; raw: string } | null = null;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    if (!line.trim().startsWith("|")) continue;
    const cells = splitTableRow(line);
    if (cells.length === 0 || isTableSeparatorRow(cells)) continue;
    if (versionCol === -1) {
      versionCol = cells.findIndex((c) => /^version$/i.test(stripCellDecoration(c)));
      if (versionCol === -1) return null;
      continue;
    }
    const raw = stripCellDecoration(cells[versionCol] ?? "");
    const m = raw.match(/^(\d+)\.(\d+)\.(\d+)/);
    if (!m) continue;
    const parts = [Number(m[1]), Number(m[2]), Number(m[3])];
    const cmp = best
      ? parts[0] - best.parts[0] || parts[1] - best.parts[1] ||
        parts[2] - best.parts[2]
      : 1;
    if (cmp > 0) best = { parts, raw };
  }
  return best?.raw ?? null;
}

/** The run's inventory: every design under the root that passes the step-zero path rule. */
function listRunDesigns(root: string): string[] {
  return listDesignDocsUnderRoot(root, "design:run").filter((p) => isCanonicalDesignPath(root, p));
}

async function readDoc(absPath: string): Promise<string> {
  try {
    return await Deno.readTextFile(absPath);
  } catch (err) {
    throw new DesignRunError(
      `${absPath} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

async function writeRunAtomic(recordPath: string, record: DesignRunRecord): Promise<void> {
  const dir = path.dirname(recordPath);
  const tempPath = path.join(dir, `.run-tmp-${crypto.randomUUID()}.json`);
  try {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(tempPath, JSON.stringify(record, null, 2) + "\n");
    await Deno.rename(tempPath, recordPath);
  } catch (err) {
    await Deno.remove(tempPath).catch(() => {});
    throw new DesignRunError(
      `Cannot write the design run record at ${recordPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

function isRunRecord(value: unknown, runId: string): value is DesignRunRecord {
  if (!value || typeof value !== "object") return false;
  const r = value as Record<string, unknown>;
  return r.schema === 1 && r.runId === runId && typeof r.root === "string" &&
    typeof r.createdAt === "string" && Array.isArray(r.revisions) &&
    r.revisions.every((v) =>
      v && typeof v === "object" && typeof (v as DesignRunRevision).path === "string" &&
      typeof (v as DesignRunRevision).fingerprint === "string" &&
      typeof (v as DesignRunRevision).version === "string"
    );
}

/** Reads a run's record, refusing a missing, unreadable or baseline-less one by path. */
export async function loadDesignRun(runId: string, stateDir?: string): Promise<DesignRunRecord> {
  const recordPath = getDesignRunRecordPath(runId, stateDir);
  let text: string;
  try {
    text = await Deno.readTextFile(recordPath);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw new DesignRunError(`No design run ${runId}: ${recordPath} does not exist.`);
    }
    throw new DesignRunError(
      `The design run record at ${recordPath} cannot be read: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new DesignRunError(
      `The design run record at ${recordPath} cannot be read: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  if (!isRunRecord(parsed, runId)) {
    throw new DesignRunError(
      `The design run record at ${recordPath} cannot be read: it is not a design run ${runId} record.`,
    );
  }
  const snapshot = parsed.snapshot as unknown;
  if (
    !snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) ||
    !Object.values(snapshot).every((v) => typeof v === "string")
  ) {
    throw new DesignRunError(
      `Design run ${runId} has no starting snapshot in ${recordPath}; the check has no baseline.`,
    );
  }
  return parsed;
}

/** The step-zero snapshot: a new run identifier and the fingerprint of every active design. */
export async function startDesignRun(
  options: DesignRunOptions & { root?: string } = {},
): Promise<DesignRunRecord> {
  const root = resolveDesignDocsRoot(options.root);
  let docs: string[];
  try {
    docs = listRunDesigns(root);
  } catch (err) {
    throw new DesignRunError(err instanceof Error ? err.message : String(err));
  }
  const snapshot: Record<string, string> = {};
  for (const doc of docs) snapshot[doc] = computeFingerprint(await readDoc(doc));
  const now = (options.now ?? (() => new Date()))();
  const record: DesignRunRecord = {
    schema: 1,
    runId: newDesignRunId(now),
    createdAt: now.toISOString(),
    root,
    snapshot,
    revisions: [],
  };
  await writeRunAtomic(getDesignRunRecordPath(record.runId, options.stateDir), record);
  return record;
}

function resolveDocPath(docPath: string): string {
  return path.resolve(expandHome(docPath.trim()));
}

/**
 * Associates the document's current contents with the run, under the run's lock. Recording the
 * same contents again is a no-op, so a retried command leaves one association.
 */
export async function recordDesignRevision(
  runId: string,
  docPath: string,
  options: DesignRunOptions = {},
): Promise<{ record: DesignRunRecord; revision: DesignRunRevision; added: boolean }> {
  const recordPath = getDesignRunRecordPath(runId, options.stateDir);
  const absPath = resolveDocPath(docPath);
  return await withRunLock(recordPath, async () => {
    const record = await loadDesignRun(runId, options.stateDir);
    if (!isCanonicalDesignPath(record.root, absPath)) {
      throw new DesignRunError(
        `${absPath} is not a design document directly inside an eligible theme folder of ${record.root}, the root design run ${runId} started in.`,
      );
    }
    const content = await readDoc(absPath);
    const version = newestRevisionVersion(content);
    if (!version) {
      throw new DesignRunError(`${absPath} has no version in its "## Revision History" table.`);
    }
    const fingerprint = computeFingerprint(content);
    if (record.snapshot[absPath] === fingerprint) {
      throw new DesignRunError(
        `${absPath} has not changed since design run ${runId} started; there is no revision to record.`,
      );
    }
    const latest = record.revisions.findLast((r) => r.path === absPath);
    if (latest?.fingerprint === fingerprint) return { record, revision: latest, added: false };
    const revision: DesignRunRevision = {
      path: absPath,
      version,
      fingerprint,
      recordedAt: (options.now ?? (() => new Date()))().toISOString(),
    };
    record.revisions.push(revision);
    await writeRunAtomic(recordPath, record);
    return { record, revision, added: true };
  });
}

/** The Gate 1 record lock, reported as a run-record failure. */
async function withRunLock<T>(recordPath: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await withGate1RecordLock(recordPath, fn);
  } catch (err) {
    if (err instanceof DesignRunError) throw err;
    throw new DesignRunError(
      `Cannot lock the design run record at ${recordPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

export interface RevisedDesign {
  path: string;
  /** The version this run last recorded. */
  version: string;
  /** Another run whose recorded revision now accounts for the contents, when this run's is stale. */
  supersededBy?: string;
}

export interface DesignRunCheck {
  runId: string;
  /** Every design this run revised, once per canonical path. */
  revised: RevisedDesign[];
  /** Designs changed since the snapshot whose contents another run recorded. */
  otherRuns: Array<{ path: string; runId: string; version: string }>;
  /** Each reason the check stopped, naming the path. Empty when it passes. */
  problems: string[];
}

async function otherRunRevisions(
  runId: string,
  stateDir?: string,
): Promise<{ revisions: Array<DesignRunRevision & { runId: string }>; unreadable: string[] }> {
  const revisions: Array<DesignRunRevision & { runId: string }> = [];
  const unreadable: string[] = [];
  const dir = getDesignRunsDir(stateDir);
  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(dir)];
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return { revisions, unreadable };
    return { revisions, unreadable: [dir] };
  }
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name === runId || !RUN_ID_RE.test(entry.name)) continue;
    try {
      const other = await loadDesignRun(entry.name, stateDir);
      // Only each path's latest association counts: a revision the run itself superseded is no
      // longer its record of that design, exactly as in the run's own check.
      const latest = new Map<string, DesignRunRevision>();
      for (const r of other.revisions) latest.set(r.path, r);
      for (const r of latest.values()) revisions.push({ ...r, runId: other.runId });
    } catch {
      unreadable.push(path.join(dir, entry.name, "run.json"));
    }
  }
  return { revisions, unreadable };
}

/**
 * Compares the current designs with the run's starting snapshot. A changed or new design must be
 * accounted for by this run's latest association or by another run's latest association matching
 * its current contents; otherwise, or when a file is unreadable or gone, the check names it.
 */
export async function checkDesignRun(
  runId: string,
  options: DesignRunOptions = {},
): Promise<DesignRunCheck> {
  const record = await loadDesignRun(runId, options.stateDir);
  const result: DesignRunCheck = { runId, revised: [], otherRuns: [], problems: [] };
  let current: string[];
  try {
    current = listRunDesigns(record.root);
  } catch (err) {
    result.problems.push(err instanceof Error ? err.message : String(err));
    return result;
  }
  const mine = new Map<string, DesignRunRevision>();
  for (const r of record.revisions) mine.set(r.path, r);
  const paths = [...new Set([...current, ...Object.keys(record.snapshot), ...mine.keys()])].sort();
  let others: Awaited<ReturnType<typeof otherRunRevisions>> | null = null;

  for (const p of paths) {
    const ours = mine.get(p);
    let fingerprint: string;
    try {
      fingerprint = computeFingerprint(await Deno.readTextFile(p));
    } catch (err) {
      result.problems.push(
        err instanceof Deno.errors.NotFound
          ? `${p} no longer exists; design run ${runId} ${
            ours ? `recorded version ${ours.version} of it` : "started with it"
          }.`
          : `${p} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (ours?.fingerprint === fingerprint) {
      result.revised.push({ path: p, version: ours.version });
      continue;
    }
    if (record.snapshot[p] === fingerprint) {
      if (ours) result.revised.push({ path: p, version: ours.version });
      continue;
    }
    others ??= await otherRunRevisions(runId, options.stateDir);
    const match = others.revisions.findLast((r) => r.path === p && r.fingerprint === fingerprint);
    if (match) {
      if (ours) result.revised.push({ path: p, version: ours.version, supersededBy: match.runId });
      else result.otherRuns.push({ path: p, runId: match.runId, version: match.version });
      continue;
    }
    const why = ours
      ? `changed since design run ${runId} recorded version ${ours.version}`
      : record.snapshot[p]
      ? `changed since design run ${runId} started`
      : `was created after design run ${runId} started`;
    const unreadable = others.unreadable.length
      ? ` These run records could not be read: ${others.unreadable.join(", ")}.`
      : "";
    result.problems.push(
      `${p} ${why}, and no run recorded its current contents. Record it with \`deno task design:run record --run ${runId} ${p}\` if this run made the edit.${unreadable}`,
    );
  }
  return result;
}

export interface DesignRunCliOptions extends DesignRunOptions {
  log?: (msg: string) => void;
  errorLog?: (msg: string) => void;
}

const RUN_USAGE = `Usage:
  deno task design:run start [--dropbox-dir <root>] [--state-dir <dir>]
  deno task design:run record --run <run-id> <doc.md> [--state-dir <dir>]
  deno task design:run check --run <run-id> [--state-dir <dir>]

start   Assigns a new run identifier and snapshots every active design's fingerprint.
        design:match-design does this when it resolves a design; use start when Josh says a
        topic is new.
record  Associates the design's current contents with the run: path, version and fingerprint.
check   Compares the current designs with the run's starting snapshot and lists the designs the
        run revised. Refuses, naming the path, on a change no run recorded, an unreadable or
        missing file, or an unreadable record.

Exit codes: 0 done or check passed; 1 refused or bad arguments.`;

export async function runDesignRunCli(
  args: string[],
  options: DesignRunCliOptions = {},
): Promise<number> {
  const log = options.log ?? console.log;
  const errorLog = options.errorLog ?? console.error;
  const flags = parseArgs(args, {
    boolean: ["help"],
    string: ["run", "state-dir", "dropbox-dir"],
    alias: { h: "help" },
  });
  const [command, ...rest] = flags._.map(String);
  if (flags.help) {
    log(RUN_USAGE);
    return 0;
  }
  const stateDir = flags["state-dir"] || options.stateDir;
  const opts = { stateDir, now: options.now };
  try {
    if (command === "start" && rest.length === 0) {
      const record = await startDesignRun({ ...opts, root: flags["dropbox-dir"] });
      log(formatDesignRunStarted(record, "[design:run]"));
      return 0;
    }
    if (command === "record" && flags.run && rest.length === 1) {
      const { revision, added } = await recordDesignRevision(flags.run, rest[0], opts);
      log(
        `[design:run] ${
          added ? "Recorded" : "Already recorded"
        } ${revision.path} version ${revision.version} for design run ${flags.run}.`,
      );
      return 0;
    }
    if (command === "check" && flags.run && rest.length === 0) {
      const check = await checkDesignRun(flags.run, opts);
      for (const line of formatDesignRunCheck(check)) log(line);
      if (check.problems.length) {
        for (const p of check.problems) errorLog(`[design:run] Refused: ${p}`);
        return 1;
      }
      return 0;
    }
  } catch (err) {
    errorLog(`[design:run] Refused: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  errorLog(RUN_USAGE);
  return 1;
}

export function formatDesignRunStarted(record: DesignRunRecord, prefix: string): string {
  const n = Object.keys(record.snapshot).length;
  return `${prefix} Design run ${record.runId} started: ${n} design${
    n === 1 ? "" : "s"
  } in its starting snapshot. Pass --run ${record.runId} to resume it in any session.`;
}

export function formatDesignRunCheck(check: DesignRunCheck): string[] {
  const lines = [`[design:run] Design run ${check.runId} revised ${check.revised.length}:`];
  for (const r of check.revised) {
    lines.push(
      `  - ${r.path} (version ${r.version}${
        r.supersededBy ? `; its current contents were recorded by run ${r.supersededBy}` : ""
      })`,
    );
  }
  for (const o of check.otherRuns) {
    lines.push(
      `[design:run] Changed by run ${o.runId}, not this one: ${o.path} (version ${o.version})`,
    );
  }
  return lines;
}

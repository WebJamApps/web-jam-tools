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

/**
 * The run's inventory, keyed exactly as step zero resolves a design: the file's real path, which
 * must pass the step-zero path rule against the root's real path. A link and its target are one
 * design. An entry whose real path cannot be read keeps its listed path, so the read names it.
 */
async function listRunDesigns(root: string): Promise<string[]> {
  const listed = listDesignDocsUnderRoot(root, "design:run");
  const physicalRoot = await realRoot(root);
  const found = new Set<string>();
  for (const p of listed) {
    let real: string;
    try {
      real = await Deno.realPath(p);
    } catch {
      found.add(p);
      continue;
    }
    if (isCanonicalDesignPath(physicalRoot, real)) found.add(real);
  }
  return [...found].sort();
}

function resolveDocPath(docPath: string): string {
  return path.resolve(expandHome(docPath.trim()));
}

async function realRoot(root: string): Promise<string> {
  try {
    return await Deno.realPath(root);
  } catch (err) {
    throw new DesignRunError(
      `The design-documents root ${root} cannot be read: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** The real path step zero would resolve for a design the run records, or a refusal. */
async function canonicalRunDesignPath(root: string, docPath: string, runId: string) {
  const absPath = resolveDocPath(docPath);
  const physicalRoot = await realRoot(root);
  let real: string;
  try {
    real = await Deno.realPath(absPath);
  } catch (err) {
    throw new DesignRunError(
      `${absPath} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isCanonicalDesignPath(physicalRoot, real)) {
    throw new DesignRunError(
      `${absPath} is not a design document directly inside an eligible theme folder of ${root}, the root design run ${runId} started in.`,
    );
  }
  return real;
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
    docs = await listRunDesigns(root);
  } catch (err) {
    if (err instanceof DesignRunError) throw err;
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

/**
 * Associates the document's current contents with the run. Every run records under one shared
 * lock, and each association is stamped later than every association already recorded, so the
 * newest association of a path is well defined across runs. Recording contents that are already
 * the newest association of this run is a no-op, so a retried command leaves one association; any
 * other recording, a restore of earlier contents included, is a fresh association.
 */
export async function recordDesignRevision(
  runId: string,
  docPath: string,
  options: DesignRunOptions = {},
): Promise<{ record: DesignRunRecord; revision: DesignRunRevision; added: boolean }> {
  const recordPath = getDesignRunRecordPath(runId, options.stateDir);
  return await withRunLock(getRunsLockPath(options.stateDir), async () => {
    const record = await loadDesignRun(runId, options.stateDir);
    const canonical = await canonicalRunDesignPath(record.root, docPath, runId);
    const content = await readDoc(canonical);
    const version = newestRevisionVersion(content);
    if (!version) {
      throw new DesignRunError(`${canonical} has no version in its "## Revision History" table.`);
    }
    const fingerprint = computeFingerprint(content);
    const all = allRevisions(record, (await otherRunRevisions(runId, options.stateDir)).revisions);
    const newest = newestAssociation(all, canonical);
    const touched = newest !== undefined && newest.recordedAt >= record.createdAt;
    if (!touched && record.snapshot[canonical] === fingerprint) {
      throw new DesignRunError(
        `${canonical} has not changed since design run ${runId} started; there is no revision to record.`,
      );
    }
    if (newest?.runId === runId && newest.fingerprint === fingerprint) {
      const { runId: _runId, ...revision } = newest;
      return { record, revision, added: false };
    }
    const revision: DesignRunRevision = {
      path: canonical,
      version,
      fingerprint,
      recordedAt: laterThanAll(all, (options.now ?? (() => new Date()))(), record.createdAt),
    };
    record.revisions.push(revision);
    await writeRunAtomic(recordPath, record);
    return { record, revision, added: true };
  });
}

type RunRevision = DesignRunRevision & { runId: string };

/** The lock every run's record command shares, so associations are ordered across runs. */
function getRunsLockPath(stateDir?: string): string {
  return path.join(getDesignRunsDir(stateDir), "records");
}

function allRevisions(record: DesignRunRecord, others: RunRevision[]): RunRevision[] {
  return [...others, ...record.revisions.map((r) => ({ ...r, runId: record.runId }))];
}

/** The most recently recorded association of a path in any run. */
function newestAssociation(all: RunRevision[], p: string): RunRevision | undefined {
  let newest: RunRevision | undefined;
  for (const r of all) {
    if (r.path === p && (!newest || r.recordedAt >= newest.recordedAt)) newest = r;
  }
  return newest;
}

/**
 * A timestamp strictly later than every recorded association and no earlier than the recording
 * run's start, so a slow or skewed clock can never place a fresh association before either.
 */
function laterThanAll(all: RunRevision[], now: Date, runCreatedAt: string): string {
  let latest = Math.max(now.getTime(), Date.parse(runCreatedAt) || 0);
  for (const r of all) {
    const t = Date.parse(r.recordedAt);
    if (Number.isFinite(t) && t >= latest) latest = t + 1;
  }
  return new Date(latest).toISOString();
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
): Promise<{ revisions: RunRevision[]; unreadable: string[] }> {
  const revisions: RunRevision[] = [];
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
      for (const r of other.revisions) revisions.push({ ...r, runId: other.runId });
    } catch {
      unreadable.push(path.join(dir, entry.name, "run.json"));
    }
  }
  return { revisions, unreadable };
}

/**
 * Compares the current designs with the run's starting snapshot. A path some run recorded since
 * this run started must hold the contents of its newest association in any run: an earlier
 * association, this run's or another's, no longer accounts for it. An untouched path must still
 * hold its snapshot contents. Otherwise, or when a file or another run's record cannot be read,
 * the check names it.
 */
export async function checkDesignRun(
  runId: string,
  options: DesignRunOptions = {},
): Promise<DesignRunCheck> {
  const record = await loadDesignRun(runId, options.stateDir);
  const result: DesignRunCheck = { runId, revised: [], otherRuns: [], problems: [] };
  let current: string[];
  try {
    current = await listRunDesigns(record.root);
  } catch (err) {
    result.problems.push(err instanceof Error ? err.message : String(err));
    return result;
  }
  const others = await otherRunRevisions(runId, options.stateDir);
  if (others.unreadable.length) {
    result.problems.push(
      `These design run records could not be read, so the check cannot tell which revision of a design is newest: ${
        others.unreadable.join(", ")
      }.`,
    );
  }
  const all = allRevisions(record, others.revisions);
  const mine = new Map<string, DesignRunRevision>();
  for (const r of record.revisions) mine.set(r.path, r);
  const paths = [...new Set([...current, ...Object.keys(record.snapshot), ...mine.keys()])].sort();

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
    const newest = newestAssociation(all, p);
    if (newest && newest.recordedAt >= record.createdAt) {
      if (newest.fingerprint === fingerprint) {
        if (newest.runId === runId) result.revised.push({ path: p, version: newest.version });
        else if (ours) {
          result.revised.push({ path: p, version: ours.version, supersededBy: newest.runId });
        } else result.otherRuns.push({ path: p, runId: newest.runId, version: newest.version });
        continue;
      }
    } else if (record.snapshot[p] === fingerprint) {
      continue;
    }
    const why = ours
      ? `changed since design run ${runId} recorded version ${ours.version}`
      : record.snapshot[p]
      ? `changed since design run ${runId} started`
      : `was created after design run ${runId} started`;
    const how = all.some((r) => r.path === p && r.fingerprint === fingerprint)
      ? "and its current contents match only a superseded revision"
      : "and no run recorded its current contents";
    const latest = newest && newest.recordedAt >= record.createdAt
      ? ` The newest recorded revision is version ${newest.version}, recorded by run ${newest.runId}.`
      : "";
    result.problems.push(
      `${p} ${why}, ${how}.${latest} Record it with \`deno task design:run record --run ${runId} ${p}\` if this run made the edit.`,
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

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
import {
  livePath,
  masterPath,
  physicalRoot as canonicalRoot,
  sharedOwnerOfPath,
  type SkillMove,
  skillMoves,
} from "./skill_design.ts";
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
  /**
   * The association's place in the one order shared by every run: one more than the highest
   * sequence any run held when it was written, under the shared lock.
   */
  seq: number;
}

export interface DesignRunRecord {
  schema: 1;
  runId: string;
  createdAt: string;
  /**
   * The highest sequence any run held when the snapshot was taken, under the same lock. An
   * association with a higher sequence was written after this run started.
   */
  startSeq: number;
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
async function listRunDesigns(
  root: string,
  inventory: Map<string, string>,
  stateDir?: string,
): Promise<string[]> {
  const listed = listDesignDocsUnderRoot(root, "design:run", stateDir, inventory);
  const moves = skillMoves(root, stateDir);
  const physicalRoot = await realRoot(root);
  const found = new Set<string>();
  for (const p of listed) {
    if (inventory.has(p)) {
      found.add(p);
      continue;
    }
    let real: string;
    try {
      real = await Deno.realPath(p);
    } catch {
      found.add(p);
      continue;
    }
    if (isCanonicalDesignPath(physicalRoot, real) || moves.some((m) => livePath(m) === real)) {
      found.add(real);
    }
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
async function canonicalRunDesignPath(
  root: string,
  docPath: string,
  runId: string,
  stateDir?: string,
) {
  const moves = skillMoves(root, stateDir);
  const absPath = masterPath(moves, resolveDocPath(docPath));
  const physicalRoot = await realRoot(root);
  let real: string;
  try {
    real = await Deno.realPath(absPath);
  } catch (err) {
    throw new DesignRunError(
      `${absPath} cannot be read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isCanonicalDesignPath(physicalRoot, real) && !moves.some((m) => livePath(m) === real)) {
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
  const startSeq = r.startSeq;
  // Every field the revision order depends on is required: a record missing one cannot place its
  // revisions, so it is refused as unreadable rather than read as having none.
  return r.schema === 1 && r.runId === runId && typeof r.root === "string" &&
    typeof r.createdAt === "string" && isSequence(startSeq) && Array.isArray(r.revisions) &&
    r.revisions.every((v) => {
      if (!v || typeof v !== "object") return false;
      const rev = v as DesignRunRevision;
      return typeof rev.path === "string" && typeof rev.fingerprint === "string" &&
        typeof rev.version === "string" && typeof rev.recordedAt === "string" &&
        isSequence(rev.seq) && rev.seq > (startSeq as number);
    });
}

function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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

/**
 * The step-zero snapshot: a new run identifier and the fingerprint of every active design. It is
 * taken under the lock every run's writes share, together with the highest sequence any run holds
 * at that moment, so each association is unambiguously before or after the snapshot.
 */
export async function startDesignRun(
  options: DesignRunOptions & { root?: string } = {},
): Promise<DesignRunRecord> {
  const root = canonicalRoot(resolveDesignDocsRoot(options.root));
  const now = (options.now ?? (() => new Date()))();
  const runId = newDesignRunId(now);
  return await withRunLock(getRunsLockPath(options.stateDir), async () => {
    const history = await readRunHistory(runId, options.stateDir);
    refuseUnreadableHistory(history, "start a design run");
    let docs: string[];
    const inventory = new Map<string, string>();
    try {
      docs = await listRunDesigns(root, inventory, options.stateDir);
    } catch (err) {
      if (err instanceof DesignRunError) throw err;
      throw new DesignRunError(err instanceof Error ? err.message : String(err));
    }
    const snapshot: Record<string, string> = {};
    for (const doc of docs) {
      snapshot[doc] = computeFingerprint(inventory.get(doc) ?? await readDoc(doc));
    }
    const record: DesignRunRecord = {
      schema: 1,
      runId,
      createdAt: now.toISOString(),
      startSeq: history.highestSeq,
      root,
      snapshot,
      revisions: [],
    };
    await writeRunAtomic(getDesignRunRecordPath(runId, options.stateDir), record);
    return record;
  });
}

/**
 * Associates the document's current contents with the run, under the lock every run shares. The
 * association takes the next sequence after every one any run holds, so the newest association
 * of a path is well defined across runs. Recording contents that are already the newest
 * association of this run is a no-op, so a retried command leaves one association; any other
 * recording, a restore of earlier contents included, is a fresh association. When any run's
 * record cannot be read, the order cannot be established and the record is refused.
 */
export async function recordDesignRevision(
  runId: string,
  docPath: string,
  options: DesignRunOptions = {},
): Promise<{ record: DesignRunRecord; revision: DesignRunRevision; added: boolean }> {
  const recordPath = getDesignRunRecordPath(runId, options.stateDir);
  return await withRunLock(getRunsLockPath(options.stateDir), async () => {
    const original = await loadDesignRun(runId, options.stateDir);
    const record = structuredClone(original);
    const history = await readRunHistory(runId, options.stateDir, record);
    refuseUnreadableHistory(history, "record a revision");
    const canonical = await canonicalRunDesignPath(record.root, docPath, runId, options.stateDir);
    mapPublishedRevisions(record, history, skillMoves(record.root, options.stateDir));
    const content = await readDoc(canonical);
    const version = newestRevisionVersion(content);
    if (!version) {
      throw new DesignRunError(`${canonical} has no version in its "## Revision History" table.`);
    }
    const fingerprint = computeFingerprint(content);
    const newest = newestAssociation(history.revisions, canonical);
    const touched = newest !== undefined && newest.seq > record.startSeq;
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
      recordedAt: (options.now ?? (() => new Date()))().toISOString(),
      seq: history.highestSeq + 1,
    };
    // Persist only the new association. Earlier approvals and snapshots keep their original bytes.
    original.revisions.push(revision);
    await writeRunAtomic(recordPath, original);
    record.revisions.push(revision);
    return { record, revision, added: true };
  });
}

type RunRevision = DesignRunRevision & { runId: string };

interface RunHistory {
  /** Every association in every readable run, the given run's included. */
  revisions: RunRevision[];
  /** The highest sequence any readable run holds, as a revision or as its starting point. */
  highestSeq: number;
  /** Run records that could not be read; the order is unknown while any remain. */
  unreadable: string[];
}

/** The lock every run's start, record and check share, so all of them see one order. */
function getRunsLockPath(stateDir?: string): string {
  return path.join(getDesignRunsDir(stateDir), "records");
}

/** The most recent association of a path in any run. */
function newestAssociation(all: RunRevision[], p: string): RunRevision | undefined {
  let newest: RunRevision | undefined;
  for (const r of all) {
    if (r.path === p && (!newest || r.seq > newest.seq)) newest = r;
  }
  return newest;
}

function refuseUnreadableHistory(history: RunHistory, action: string): void {
  if (history.unreadable.length) {
    throw new DesignRunError(
      `Cannot ${action}: these design run records could not be read, so the order of revisions is unknown: ${
        history.unreadable.join(", ")
      }.`,
    );
  }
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

/**
 * Reads every run's associations. `self` is the given run's record when it is already loaded;
 * otherwise only the other runs are read (a run being started has no record yet).
 */
async function readRunHistory(
  runId: string,
  stateDir?: string,
  self?: DesignRunRecord,
): Promise<RunHistory> {
  const history: RunHistory = { revisions: [], highestSeq: 0, unreadable: [] };
  const add = (run: DesignRunRecord) => {
    history.highestSeq = Math.max(history.highestSeq, run.startSeq);
    for (const r of run.revisions) {
      history.revisions.push({ ...r, runId: run.runId });
      history.highestSeq = Math.max(history.highestSeq, r.seq);
    }
  };
  if (self) add(self);
  const dir = getDesignRunsDir(stateDir);
  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(dir)];
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) history.unreadable.push(dir);
    return history;
  }
  for (const entry of entries) {
    if (!entry.isDirectory || entry.name === runId || !RUN_ID_RE.test(entry.name)) continue;
    try {
      add(await loadDesignRun(entry.name, stateDir));
    } catch {
      history.unreadable.push(path.join(dir, entry.name, "run.json"));
    }
  }
  return history;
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
  // Under the shared lock, so no start or record lands between reading the order and the files.
  return await withRunLock(
    getRunsLockPath(options.stateDir),
    () => checkDesignRunLocked(runId, options),
  );
}

// Compare a historical association to the published copy only for the exact approved pair,
// and map earlier public paths for the same verified shared owner to its current destination.
function mapPublishedRevisions(record: DesignRunRecord, history: RunHistory, moves: SkillMove[]) {
  for (const move of moves) {
    if (!move.mergeCommit) continue;
    const owner = sharedOwnerOfPath(move.destination);
    const isPriorPublicPath = (file: string) =>
      file !== move.destination && owner !== undefined && sharedOwnerOfPath(file) === owner;
    const mapped = (hash: string) =>
      move.publicCopyBound && hash === move.sourceFingerprint ? move.publicFingerprint : hash;
    for (const key of Object.keys(record.snapshot)) {
      if (!isPriorPublicPath(key)) continue;
      if (!Object.hasOwn(record.snapshot, move.destination)) {
        record.snapshot[move.destination] = record.snapshot[key];
      }
      delete record.snapshot[key];
    }
    if (Object.hasOwn(record.snapshot, move.source)) {
      if (!Object.hasOwn(record.snapshot, move.destination)) {
        record.snapshot[move.destination] = mapped(record.snapshot[move.source]);
      }
      delete record.snapshot[move.source];
    }
    for (const revision of [...history.revisions, ...record.revisions]) {
      if (revision.path === move.source) {
        revision.path = move.destination;
        revision.fingerprint = mapped(revision.fingerprint);
      } else if (isPriorPublicPath(revision.path)) {
        revision.path = move.destination;
      }
    }
  }
}

async function checkDesignRunLocked(
  runId: string,
  options: DesignRunOptions,
): Promise<DesignRunCheck> {
  const record = await loadDesignRun(runId, options.stateDir);
  const result: DesignRunCheck = { runId, revised: [], otherRuns: [], problems: [] };
  let current: string[];
  const inventory = new Map<string, string>();
  try {
    current = await listRunDesigns(record.root, inventory, options.stateDir);
  } catch (err) {
    result.problems.push(err instanceof Error ? err.message : String(err));
    return result;
  }
  const history = await readRunHistory(runId, options.stateDir, record);
  if (history.unreadable.length) {
    result.problems.push(
      `These design run records could not be read, so the check cannot tell which revision of a design is newest: ${
        history.unreadable.join(", ")
      }.`,
    );
  }
  mapPublishedRevisions(record, history, skillMoves(record.root, options.stateDir));
  const all = history.revisions;
  const mine = new Map<string, DesignRunRevision>();
  for (const r of record.revisions) mine.set(r.path, r);
  const paths = [...new Set([...current, ...Object.keys(record.snapshot), ...mine.keys()])].sort();

  for (const p of paths) {
    const ours = mine.get(p);
    let fingerprint: string;
    try {
      fingerprint = computeFingerprint(inventory.get(p) ?? await Deno.readTextFile(p));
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
    const touched = newest !== undefined && newest.seq > record.startSeq;
    if (newest && touched) {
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
    const latest = newest && touched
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

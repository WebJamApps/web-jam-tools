/**
 * src/director/store.ts — where the private run record lives and how it is saved ("Where things
 * live" and "Recovery after interruptions" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * `~/.local/state/web-jam-tools/director/runs/<run-id>/state.json` is replaced only by renaming a
 * complete `state.tmp` over it while `run.lock` is held, so an interrupted save leaves the last
 * complete record intact. Folders are mode 700 and files mode 600. A record that carries a
 * credential-shaped value is refused, never written.
 */
import { dirname, join } from "@std/path";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";
import { parseRunRecord, RecordRuleError, type RunRecord } from "./record.ts";

const RUN_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/;
const LOCK_WAIT_MS = 10_000;
const LOCK_RETRY_MS = 25;

export interface StoreOptions {
  /** The Director state folder; defaults to `~/.local/state/web-jam-tools/director`. */
  stateDir?: string;
  env?: (name: string) => string | undefined;
  /** How long to wait for a lock another process holds. */
  lockWaitMs?: number;
  /** Test synchronization point after the temporary file is flushed, before publication. */
  beforeRename?: () => Promise<void>;
}

/** A record that cannot be read or written. Whatever depends on it is refused. */
export class RunStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunStoreError";
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function directorStateDir(options: StoreOptions = {}): string {
  if (options.stateDir) return options.stateDir;
  const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME");
  if (!home) throw new RunStoreError("HOME is unset, so the Director state folder is unknown");
  return join(home, ".local", "state", "web-jam-tools", "director");
}

export function runsDir(options: StoreOptions = {}): string {
  return join(directorStateDir(options), "runs");
}

export function isRunId(value: string): boolean {
  return RUN_ID_RE.test(value);
}

/** A new run id: the UTC start time to the second and eight random hex digits. */
export function newRunId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.[0-9]{3}Z$/, "Z");
  const random = crypto.getRandomValues(new Uint8Array(4));
  return `${stamp}-${Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

export interface RunPaths {
  dir: string;
  state: string;
  temp: string;
  lock: string;
}

export function runPaths(runId: string, options: StoreOptions = {}): RunPaths {
  if (!isRunId(runId)) throw new RunStoreError(`Not a Director run id: ${runId}`);
  const dir = join(runsDir(options), runId);
  return {
    dir,
    state: join(dir, "state.json"),
    temp: join(dir, "state.tmp"),
    lock: join(dir, "run.lock"),
  };
}

/** The lock every change to assignment ownership or run creation takes, across all runs. */
export function ownershipLockPath(options: StoreOptions = {}): string {
  return join(directorStateDir(options), "ownership.lock");
}

/** Create `dir` and any missing parents as mode 700; an existing folder keeps its mode. */
async function makePrivateDir(dir: string): Promise<void> {
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
}

/**
 * Run `fn` while holding an exclusive OS lock (flock) on `lockPath`. The kernel releases the lock
 * when its holder exits, so a crashed holder never needs evicting, and the lock file is never
 * removed, so two processes can never lock different files of the same name.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: StoreOptions = {},
): Promise<T> {
  let file: Deno.FsFile;
  try {
    if (lockPath === ownershipLockPath(options)) await makePrivateDir(dirname(lockPath));
    file = await Deno.open(lockPath, { create: true, write: true, mode: 0o600 });
  } catch (error) {
    throw new RunStoreError(`Cannot open the lock ${lockPath}: ${describe(error)}`);
  }
  try {
    const deadline = Date.now() + (options.lockWaitMs ?? LOCK_WAIT_MS);
    for (;;) {
      let locked: boolean;
      try {
        locked = await file.tryLock(true);
      } catch (error) {
        throw new RunStoreError(`Cannot take the lock ${lockPath}: ${describe(error)}`);
      }
      if (locked) break;
      if (Date.now() >= deadline) {
        throw new RunStoreError(`${lockPath} is held by another Director process; try again`);
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
    try {
      return await fn();
    } finally {
      await file.unlock();
    }
  } finally {
    file.close();
  }
}

/** Run `fn` as the only holder of `lockPath`, or do nothing when another process already holds it. */
export async function withSoleLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
): Promise<{ value: T } | "held"> {
  const file = await Deno.open(lockPath, { create: true, write: true, mode: 0o600 });
  try {
    if (!await file.tryLock(true)) return "held";
    return { value: await fn() };
  } finally {
    // Closing the file also releases the lock.
    file.close();
  }
}

/** Serialize `record`, refusing any credential-shaped value: the record keeps references only. */
export function serializeRecord(record: RunRecord): string {
  const pending: unknown[] = [record];
  const seen = new WeakSet<object>();
  let found: string | null = null;
  while (pending.length > 0 && !found) {
    const value = pending.pop();
    if (typeof value === "string") {
      found = findCredentialLiteral(value, { strict: true });
    } else if (value && typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      for (const [key, item] of Object.entries(value)) pending.push(key, item);
    }
  }
  const body = JSON.stringify(record, null, 2) + "\n";
  found ??= findCredentialLiteral(body, { strict: true });
  if (found) {
    throw new RecordRuleError(
      `Refusing to save run ${record.runId}: it holds a credential-shaped value (${found}); keep references, not secrets`,
    );
  }
  return body;
}

async function writeAll(file: Deno.FsFile, bytes: Uint8Array): Promise<void> {
  let written = 0;
  while (written < bytes.length) written += await file.write(bytes.subarray(written));
}

/**
 * Save `record` as the run's complete record: write all of `state.tmp`, flush it, then rename it
 * over `state.json`. Call while holding the run's lock. Until the rename, `state.json` is the
 * previous complete record, so an interruption at any point leaves it intact.
 */
async function saveRecordToDir(
  record: RunRecord,
  dir: string,
  options: StoreOptions,
): Promise<void> {
  const paths = { dir, temp: join(dir, "state.tmp"), state: join(dir, "state.json") };
  let body: string;
  try {
    body = serializeRecord(parseRunRecord(structuredClone(record), record.runId));
  } catch (error) {
    if (error instanceof RecordRuleError) throw error;
    throw new RunStoreError(
      `Refusing to save an invalid record for ${record.runId}: ${describe(error)}`,
    );
  }
  try {
    await makePrivateDir(paths.dir);
    const file = await Deno.open(paths.temp, {
      write: true,
      create: true,
      truncate: true,
      mode: 0o600,
    });
    try {
      // `mode` applies only when the file is created; an earlier interrupted save's copy is
      // narrowed here too.
      await Deno.chmod(paths.temp, 0o600);
      await writeAll(file, new TextEncoder().encode(body));
      await file.sync();
    } finally {
      file.close();
    }
    await options.beforeRename?.();
    await Deno.rename(paths.temp, paths.state);
    const dir = await Deno.open(paths.dir, { read: true });
    try {
      await dir.sync();
    } finally {
      dir.close();
    }
  } catch (error) {
    throw new RunStoreError(`Cannot save run ${record.runId}: ${describe(error)}`);
  }
}

export async function saveRecord(record: RunRecord, options: StoreOptions = {}): Promise<void> {
  await saveRecordToDir(record, runPaths(record.runId, options).dir, options);
}

/** Publish only a complete, durable first record; staging directories are not visible as runs. */
export async function publishRecord(record: RunRecord, options: StoreOptions = {}): Promise<void> {
  const parent = runsDir(options);
  try {
    await makePrivateDir(parent);
    const staging = await Deno.makeTempDir({ dir: parent, prefix: ".staging-" });
    const lock = await Deno.open(join(staging, "run.lock"), {
      createNew: true,
      write: true,
      mode: 0o600,
    });
    lock.close();
    await saveRecordToDir(record, staging, options);
    await Deno.rename(staging, runPaths(record.runId, options).dir);
    const dir = await Deno.open(parent, { read: true });
    try {
      await dir.sync();
    } finally {
      dir.close();
    }
  } catch (error) {
    throw new RunStoreError(`Cannot create the folder for run ${record.runId}: ${describe(error)}`);
  }
}

/** The outcome of reading one run: its record, no record yet, or why it cannot be read. */
export type RunRead =
  | { runId: string; record: RunRecord }
  | { runId: string; missing: true }
  | { runId: string; unreadable: string };

/**
 * Read a run's complete record. `state.tmp` is never read: it is either a save in progress or
 * the remains of an interrupted one. A run whose first save never finished has no record.
 */
export async function readRun(runId: string, options: StoreOptions = {}): Promise<RunRead> {
  const paths = runPaths(runId, options);
  let body: string;
  try {
    body = await Deno.readTextFile(paths.state);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return { runId, missing: true };
    return { runId, unreadable: `Cannot read ${paths.state}: ${describe(error)}` };
  }
  try {
    return { runId, record: parseRunRecord(JSON.parse(body), runId) };
  } catch (error) {
    return { runId, unreadable: `${paths.state} is not a complete run record: ${describe(error)}` };
  }
}

/** Read every run. A missing runs folder means no runs; an unreadable one refuses. */
export async function listRuns(options: StoreOptions = {}): Promise<RunRead[]> {
  const dir = runsDir(options);
  const ids: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isDirectory && isRunId(entry.name)) ids.push(entry.name);
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw new RunStoreError(`Cannot list Director runs in ${dir}: ${describe(error)}`);
  }
  ids.sort();
  return await Promise.all(ids.map(async (id) => {
    const read = await readRun(id, options);
    return "missing" in read
      ? { runId: id, unreadable: `Published run ${id} has no state.json` }
      : read;
  }));
}

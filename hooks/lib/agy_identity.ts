/**
 * Shared private identity record writer and verifier for Antigravity (`agy`) conversations
 * (web-jam-tools#2325; hooks-design-2026-09-15.md, "The agy conversation record").
 *
 * Kept in `hooks/lib/` with no imports outside Node built-ins and sibling `hooks/lib/`
 * modules so `hooks/agy-hook-shim.sh` (`deno run --no-config`) and `src/` callers can share
 * the exact same module without a `deno.json` import map.
 *
 * Security model:
 * - One private file per conversation (`<identityDir>/<conversationId>.json`, mode `0600`)
 *   inside a private user-owned directory (`<identityDir>`, mode `0700`).
 * - Default live directory: `$HOME/.claude/state/agy-identities`.
 * - Scratch isolation: for an explicit absolute `recordPath` or `AGY_HOOK_RECORD_PATH`,
 *   `<recordPath>.identities`. Disabled values (`off`, `false`, `0`, `none`, `""`,
 *   trimmed/case-folded) and invalid non-absolute values never redirect to live state.
 * - Writer (`publishAgyIdentity`) verifies directory ownership using `--allow-sys=uid` (or
 *   test-supplied `expectedUid`), takes an exclusive `flock` on the identity directory,
 *   writes a private `.write-<random>` temp file (mode `0600`), renames atomically, and
 *   removes expired peer identity files while still holding that lock.
 * - Reader (`verifyAgyIdentity`) requires no `--allow-sys=uid`: it opens only the exact
 *   file for the supplied conversation ID, verifies directory and regular-file ownership
 *   and permissions from file metadata (rejecting symlinks, non-regular files, unexpected
 *   owners, and non-private modes), validates the exact 4-field schema and `[0, 86_400_000)ms`
 *   UTC freshness window, rejects conflicting tool env vars, and never prints file contents.
 */

import { dirname, isAbsolute, join } from "node:path";
import { isSafeAgyConversationId } from "./agy_session_reader.ts";

export const IDENTITY_TTL_MS = 86_400_000;
export const DEFAULT_IDENTITY_SUBDIR = ".claude/state/agy-identities";
export const MAX_IDENTITY_FILE_BYTES = 64 * 1024;

const DEFAULT_LOCK_WAIT_MS = 5_000;
const LOCK_RETRY_MS = 15;
const IDENTITY_KEYS = ["conversationId", "modelName", "transcriptPath", "timestamp"] as const;
const UTC_ISO_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/;

export interface AgyIdentityRecord {
  conversationId: string;
  modelName: string;
  transcriptPath: string;
  timestamp: string;
}

export interface AgyIdentityLocationOptions {
  /** Explicit diagnostic log path (e.g. scratch test path); overrides `AGY_HOOK_RECORD_PATH`. */
  recordPath?: string;
  /** Explicit identity directory path; overrides both `recordPath` and `AGY_HOOK_RECORD_PATH`. */
  identityDir?: string;
  /** Optional environment lookup; defaults to `Deno.env.get`. */
  env?: (name: string) => string | undefined;
}

export type ResolveIdentityDirResult =
  | { ok: true; dir: string; isCustom: boolean }
  | { ok: false; disabled: boolean; reason: string };

export interface PublishAgyIdentityInput {
  conversationId: unknown;
  modelName: unknown;
  transcriptPath: unknown;
}

export interface PublishAgyIdentityOptions extends AgyIdentityLocationOptions {
  /** Clock source for `timestamp` and expiry sweep; defaults to `() => new Date()`. */
  now?: () => Date;
  /** Expected POSIX UID owning the directory/files; defaults to `Deno.uid()`. */
  expectedUid?: number | null;
  /** Bounded wait for the directory flock in milliseconds (default 5000). */
  lockWaitMs?: number;
  /** Test hook invoked after flushing temp file and before atomic rename. */
  beforeRename?: (tempPath: string, destPath: string) => Promise<void>;
  /** Test hook invoked while holding the directory lock, right before publishing. */
  onLockAcquired?: (dir: string) => Promise<void>;
}

export type PublishAgyIdentityResult =
  | { ok: true; path: string; record: AgyIdentityRecord; cleaned: string[] }
  | { ok: false; disabled: boolean; reason: string; path?: string };

export interface VerifyAgyIdentityOptions extends AgyIdentityLocationOptions {
  /** Calling conversation ID; falls back to `env("AGY_CONVERSATION_ID")`. */
  conversationId?: unknown;
  /** Calling model name; falls back to `env("AGY_MODEL_NAME")`. */
  modelName?: unknown;
  /** Calling transcript path; falls back to `env("AGY_TRANSCRIPT_PATH")`. */
  transcriptPath?: unknown;
  /** Clock source for freshness verification; defaults to `() => new Date()`. */
  now?: () => Date;
  /** Optional expected POSIX UID for scratch-directory tests (reader never calls `Deno.uid()`). */
  expectedUid?: number;
}

export type VerifyAgyIdentityResult =
  | { ok: true; record: AgyIdentityRecord; path: string }
  | { ok: false; reason: string; conversationId?: string; path?: string };

// Only an unset variable permits a default. Null means the lookup failed.
function readEnv(options: AgyIdentityLocationOptions, name: string): string | undefined | null {
  try {
    return options.env ? options.env(name) : Deno.env.get(name);
  } catch {
    return null;
  }
}

export function isDisabledRecordPath(value: string): boolean {
  const lower = value.trim().toLowerCase();
  return lower === "" || lower === "off" || lower === "false" || lower === "0" || lower === "none";
}

function isValidAbsoluteFilePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    isAbsolute(value) &&
    !value.includes("\0")
  );
}

/**
 * Derive the isolated identity directory sitting beside an explicit scratch diagnostic log path.
 */
export function identityDirForRecordPath(recordPath: string): string {
  return `${recordPath}.identities`;
}

/**
 * Resolve the private identity directory for the current environment or test overrides.
 * Disabled values (`off`, `false`, `0`, `none`, `""`) and invalid non-absolute paths fail
 * closed and never redirect to live state (`~/.claude/state/agy-identities`).
 */
export function resolveAgyIdentityDir(
  options: AgyIdentityLocationOptions = {},
): ResolveIdentityDirResult {
  if (options.identityDir !== undefined) {
    if (isDisabledRecordPath(options.identityDir)) {
      return {
        ok: false,
        disabled: true,
        reason: "Antigravity identity recording is disabled",
      };
    }
    if (!isValidAbsoluteFilePath(options.identityDir)) {
      return {
        ok: false,
        disabled: false,
        reason: "Invalid Antigravity identity directory: expected an absolute path",
      };
    }
    return { ok: true, dir: options.identityDir, isCustom: true };
  }

  const rawRecord = options.recordPath !== undefined
    ? options.recordPath
    : readEnv(options, "AGY_HOOK_RECORD_PATH");
  if (rawRecord === null) {
    return { ok: false, disabled: false, reason: "Cannot read AGY_HOOK_RECORD_PATH" };
  }

  if (rawRecord !== undefined) {
    if (isDisabledRecordPath(rawRecord)) {
      return {
        ok: false,
        disabled: true,
        reason: "Antigravity identity recording is disabled by AGY_HOOK_RECORD_PATH",
      };
    }
    if (!isValidAbsoluteFilePath(rawRecord)) {
      return {
        ok: false,
        disabled: false,
        reason: "Invalid AGY_HOOK_RECORD_PATH: expected an absolute path",
      };
    }
    return { ok: true, dir: identityDirForRecordPath(rawRecord), isCustom: true };
  }

  const home = readEnv(options, "HOME");
  if (!isValidAbsoluteFilePath(home)) {
    return {
      ok: false,
      disabled: false,
      reason: "HOME is unavailable or not an absolute path",
    };
  }
  return { ok: true, dir: join(home, DEFAULT_IDENTITY_SUBDIR), isCustom: false };
}

/**
 * Parse a strict UTC ISO-8601 timestamp string and return epoch milliseconds, or `null` if invalid.
 * Rejects non-UTC offsets, non-ISO text ("yesterday"), and calendar overflow ("2026-02-30").
 */
export function parseUtcIsoTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = UTC_ISO_RE.exec(value);
  if (!match) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  const roundTrip = new Date(ms).toISOString();
  if (roundTrip.slice(0, 19) !== match[1]) return null;
  return ms;
}

/**
 * Check whether an identity record timestamp is fresh relative to `nowMs`:
 * strictly `[0, IDENTITY_TTL_MS)` (`0 <= nowMs - timestampMs < 86_400_000`).
 */
export function checkTimestampFreshness(
  timestampMs: number,
  nowMs: number,
): "fresh" | "future" | "expired" {
  const ageMs = nowMs - timestampMs;
  if (ageMs < 0) return "future";
  if (ageMs >= IDENTITY_TTL_MS) return "expired";
  return "fresh";
}

/**
 * Parse and validate one JSON identity record object with exact keys
 * (`conversationId`, `modelName`, `transcriptPath`, `timestamp`).
 */
export function parseIdentityRecord(
  rawText: string,
): { ok: true; record: AgyIdentityRecord; timestampMs: number } | { ok: false; reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: "malformed JSON in identity record" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "identity record must be a single JSON object" };
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== IDENTITY_KEYS.length) {
    return { ok: false, reason: "identity record has missing or unexpected fields" };
  }
  for (const key of IDENTITY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return { ok: false, reason: `identity record is missing required field "${key}"` };
    }
  }
  if (!isSafeAgyConversationId(obj.conversationId)) {
    return { ok: false, reason: "identity record has missing or unsafe conversationId" };
  }
  if (
    typeof obj.modelName !== "string" || obj.modelName.trim().length === 0 ||
    obj.modelName.includes("\0")
  ) {
    return { ok: false, reason: "identity record has missing or blank modelName" };
  }
  if (!isValidAbsoluteFilePath(obj.transcriptPath)) {
    return { ok: false, reason: "identity record has missing or non-absolute transcriptPath" };
  }
  const timestampMs = parseUtcIsoTimestamp(obj.timestamp);
  if (timestampMs === null) {
    return { ok: false, reason: "identity record has invalid UTC ISO timestamp" };
  }
  return {
    ok: true,
    record: {
      conversationId: obj.conversationId,
      modelName: obj.modelName,
      transcriptPath: obj.transcriptPath,
      timestamp: obj.timestamp as string,
    },
    timestampMs,
  };
}

function getCurrentUid(): number | null {
  try {
    return Deno.uid();
  } catch {
    return null;
  }
}

function hasExactMode(mode: number | null, expected: number): boolean {
  return mode !== null && (mode & 0o777) === expected;
}

function sameFileIdentity(a: Deno.FileInfo, b: Deno.FileInfo): boolean {
  if (a.dev !== null && b.dev !== null && a.dev !== b.dev) return false;
  if (a.ino !== null && b.ino !== null && a.ino !== b.ino) return false;
  return true;
}

async function ensurePrivateIdentityDir(
  dir: string,
  expectedUid: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const existing = await Deno.lstat(dir);
    if (existing.isSymlink) {
      return { ok: false, reason: `identity directory is a symlink: ${dir}` };
    }
    if (!existing.isDirectory) {
      return { ok: false, reason: `identity directory path is not a directory: ${dir}` };
    }
    if (existing.uid === null || existing.uid !== expectedUid) {
      return { ok: false, reason: `identity directory has unexpected owner: ${dir}` };
    }
    if (!hasExactMode(existing.mode, 0o700)) {
      return { ok: false, reason: `identity directory does not have mode 0700: ${dir}` };
    }
    return { ok: true };
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) {
      return { ok: false, reason: `cannot inspect identity directory ${dir}` };
    }
  }

  try {
    const parent = dirname(dir);
    if (parent && parent !== dir) {
      await Deno.mkdir(parent, { recursive: true, mode: 0o700 });
    }
    try {
      await Deno.mkdir(dir, { mode: 0o700 });
      await Deno.chmod(dir, 0o700);
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
    const created = await Deno.lstat(dir);
    if (
      created.isSymlink || !created.isDirectory ||
      created.uid === null || created.uid !== expectedUid ||
      !hasExactMode(created.mode, 0o700)
    ) {
      return {
        ok: false,
        reason: `identity directory failed ownership or 0700 mode verification: ${dir}`,
      };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: `cannot create private identity directory ${dir}` };
  }
}

async function acquireExclusiveDirLock(
  dir: string,
  expectedUid: number,
  lockWaitMs: number,
): Promise<{ ok: true; file: Deno.FsFile } | { ok: false; reason: string }> {
  let file: Deno.FsFile | undefined;
  try {
    const lstatBefore = await Deno.lstat(dir);
    if (
      lstatBefore.isSymlink || !lstatBefore.isDirectory ||
      lstatBefore.uid === null || lstatBefore.uid !== expectedUid ||
      !hasExactMode(lstatBefore.mode, 0o700)
    ) {
      return { ok: false, reason: `identity directory failed verification before lock: ${dir}` };
    }
    file = await Deno.open(dir, { read: true });
    const fstat = await file.stat();
    if (
      !fstat.isDirectory || fstat.uid === null || fstat.uid !== expectedUid ||
      !hasExactMode(fstat.mode, 0o700) || !sameFileIdentity(lstatBefore, fstat)
    ) {
      file.close();
      return { ok: false, reason: `identity directory changed while opening lock: ${dir}` };
    }
    const deadline = Date.now() + Math.max(0, lockWaitMs);
    for (;;) {
      const locked = await file.tryLock(true);
      if (locked) break;
      if (Date.now() >= deadline) {
        file.close();
        return { ok: false, reason: `timed out waiting for identity directory lock: ${dir}` };
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
    // Re-check after acquiring lock that path still refers to the same verified directory.
    const lstatAfter = await Deno.lstat(dir);
    if (
      lstatAfter.isSymlink || !lstatAfter.isDirectory ||
      lstatAfter.uid === null || lstatAfter.uid !== expectedUid ||
      !hasExactMode(lstatAfter.mode, 0o700) || !sameFileIdentity(fstat, lstatAfter)
    ) {
      file.close();
      return { ok: false, reason: `identity directory changed while awaiting lock: ${dir}` };
    }
    return { ok: true, file };
  } catch {
    try {
      file?.close();
    } catch {
      // ignore
    }
    return { ok: false, reason: `failed to lock identity directory: ${dir}` };
  }
}

async function readBoundedRegularFile(
  filePath: string,
  expectedUid: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  let lstat: Deno.FileInfo;
  try {
    lstat = await Deno.lstat(filePath);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) {
      return { ok: false, reason: "identity file not found" };
    }
    return { ok: false, reason: "identity file could not be inspected" };
  }
  if (lstat.isSymlink) {
    return { ok: false, reason: "identity file is a symlink" };
  }
  if (!lstat.isFile) {
    return { ok: false, reason: "identity path is not a regular file" };
  }
  if (lstat.uid === null || lstat.uid !== expectedUid) {
    return { ok: false, reason: "identity file has unexpected owner" };
  }
  if (!hasExactMode(lstat.mode, 0o600)) {
    return { ok: false, reason: "identity file does not have mode 0600" };
  }

  let file: Deno.FsFile | undefined;
  try {
    file = await Deno.open(filePath, { read: true });
    const fstat = await file.stat();
    if (
      !fstat.isFile || fstat.uid === null || fstat.uid !== expectedUid ||
      !hasExactMode(fstat.mode, 0o600) || !sameFileIdentity(lstat, fstat)
    ) {
      return { ok: false, reason: "identity file changed or failed metadata verification" };
    }
    if (fstat.size > MAX_IDENTITY_FILE_BYTES) {
      return { ok: false, reason: "identity file exceeds size limit" };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const buf = new Uint8Array(8192);
    while (true) {
      const n = await file.read(buf);
      if (n === null) break;
      total += n;
      if (total > MAX_IDENTITY_FILE_BYTES) {
        return { ok: false, reason: "identity file exceeds size limit" };
      }
      chunks.push(buf.slice(0, n));
    }
    const combined = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.length;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
    return { ok: true, text };
  } catch {
    return { ok: false, reason: "identity file could not be read as UTF-8" };
  } finally {
    try {
      file?.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Remove expired peer identity records in `dir` while the caller holds the exclusive directory lock.
 * Skips the caller's own file, symlinks, non-regular files, files with unexpected owners or
 * non-0600 permissions, unrelated names, malformed data, and mismatched conversation IDs.
 * Failures never undo the caller's successful publication.
 */
async function sweepExpiredIdentitiesLocked(
  dir: string,
  callerConversationId: string,
  expectedUid: number,
  nowMs: number,
): Promise<string[]> {
  const removed: string[] = [];
  const callerFileName = `${callerConversationId}.json`;
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(dir)) entries.push(entry);
  } catch {
    return removed;
  }

  for (const entry of entries) {
    if (entry.name === callerFileName) continue;
    if (!entry.name.endsWith(".json")) continue;
    const candidateId = entry.name.slice(0, -".json".length);
    if (!isSafeAgyConversationId(candidateId)) continue;

    const candidatePath = join(dir, entry.name);
    try {
      const read = await readBoundedRegularFile(candidatePath, expectedUid);
      if (!read.ok) continue;
      const parsed = parseIdentityRecord(read.text);
      if (!parsed.ok) continue;
      if (parsed.record.conversationId !== candidateId) continue;
      if (checkTimestampFreshness(parsed.timestampMs, nowMs) !== "expired") continue;
      await Deno.remove(candidatePath);
      removed.push(candidateId);
    } catch {
      // Best-effort cleanup: leave uncertain/failing files alone and continue.
    }
  }
  return removed;
}

/**
 * Publish one private identity record for an Antigravity conversation under an exclusive
 * directory lock, then sweep expired peer records while holding that same lock.
 */
export async function publishAgyIdentity(
  input: PublishAgyIdentityInput,
  options: PublishAgyIdentityOptions = {},
): Promise<PublishAgyIdentityResult> {
  if (!isSafeAgyConversationId(input.conversationId)) {
    return {
      ok: false,
      disabled: false,
      reason: "Cannot publish identity: missing or unsafe conversationId",
    };
  }
  if (
    typeof input.modelName !== "string" || input.modelName.trim().length === 0 ||
    input.modelName.includes("\0")
  ) {
    return {
      ok: false,
      disabled: false,
      reason: `Cannot publish identity for ${input.conversationId}: missing or blank modelName`,
    };
  }
  if (!isValidAbsoluteFilePath(input.transcriptPath)) {
    return {
      ok: false,
      disabled: false,
      reason:
        `Cannot publish identity for ${input.conversationId}: missing or non-absolute transcriptPath`,
    };
  }

  const resolved = resolveAgyIdentityDir(options);
  if (!resolved.ok) {
    return { ok: false, disabled: resolved.disabled, reason: resolved.reason };
  }

  const expectedUid = options.expectedUid !== undefined ? options.expectedUid : getCurrentUid();
  if (expectedUid === null || !Number.isInteger(expectedUid) || expectedUid < 0) {
    return {
      ok: false,
      disabled: false,
      reason:
        `Cannot publish identity for ${input.conversationId}: unable to determine current user UID`,
    };
  }

  const dirCheck = await ensurePrivateIdentityDir(resolved.dir, expectedUid);
  if (!dirCheck.ok) {
    return { ok: false, disabled: false, reason: dirCheck.reason };
  }

  const lockResult = await acquireExclusiveDirLock(
    resolved.dir,
    expectedUid,
    options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS,
  );
  if (!lockResult.ok) {
    return { ok: false, disabled: false, reason: lockResult.reason };
  }

  const destPath = join(resolved.dir, `${input.conversationId}.json`);
  const tempPath = join(resolved.dir, `.write-${crypto.randomUUID()}`);
  let tempCreated = false;
  let tempFile: Deno.FsFile | undefined;

  try {
    if (options.onLockAcquired) {
      await options.onLockAcquired(resolved.dir);
    }

    // Replace only a private regular file owned by this user.
    try {
      const destStat = await Deno.lstat(destPath);
      if (
        destStat.isSymlink || !destStat.isFile ||
        destStat.uid === null || destStat.uid !== expectedUid || !hasExactMode(destStat.mode, 0o600)
      ) {
        return {
          ok: false,
          disabled: false,
          reason:
            `Refused to replace identity file: expected a user-owned regular file with mode 0600 at ${destPath}`,
          path: destPath,
        };
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        return {
          ok: false,
          disabled: false,
          reason:
            `Cannot inspect destination identity path for ${input.conversationId}: ${destPath}`,
          path: destPath,
        };
      }
    }

    const nowDate = options.now ? options.now() : new Date();
    const nowMs = nowDate.getTime();
    if (!Number.isFinite(nowMs)) {
      return {
        ok: false,
        disabled: false,
        reason: `Cannot publish identity for ${input.conversationId}: invalid clock time`,
        path: destPath,
      };
    }

    const record: AgyIdentityRecord = {
      conversationId: input.conversationId,
      modelName: input.modelName,
      transcriptPath: input.transcriptPath,
      timestamp: nowDate.toISOString(),
    };
    const bytes = new TextEncoder().encode(JSON.stringify(record) + "\n");
    if (bytes.length > MAX_IDENTITY_FILE_BYTES) {
      return {
        ok: false,
        disabled: false,
        reason: "identity file exceeds size limit",
        path: destPath,
      };
    }

    tempFile = await Deno.open(tempPath, {
      write: true,
      createNew: true,
      mode: 0o600,
    });
    tempCreated = true;
    await Deno.chmod(tempPath, 0o600);

    let written = 0;
    while (written < bytes.length) {
      written += await tempFile.write(bytes.subarray(written));
    }
    await tempFile.syncData();
    tempFile.close();
    tempFile = undefined;

    if (options.beforeRename) {
      await options.beforeRename(tempPath, destPath);
    }

    await Deno.rename(tempPath, destPath);
    tempCreated = false;

    // Best-effort cleanup of expired peer records under the same exclusive directory lock.
    let cleaned: string[] = [];
    try {
      const cleanupNowMs = options.now ? options.now().getTime() : Date.now();
      if (Number.isFinite(cleanupNowMs)) {
        cleaned = await sweepExpiredIdentitiesLocked(
          resolved.dir,
          input.conversationId,
          expectedUid,
          cleanupNowMs,
        );
      }
    } catch {
      cleaned = [];
    }

    return { ok: true, path: destPath, record, cleaned };
  } catch (error) {
    return {
      ok: false,
      disabled: false,
      reason: `Failed to publish identity for ${input.conversationId} at ${destPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      path: destPath,
    };
  } finally {
    try {
      tempFile?.close();
    } catch {
      // ignore
    }
    if (tempCreated) {
      await Deno.remove(tempPath).catch(() => {});
    }
    try {
      lockResult.file.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Verify the calling Antigravity invocation against its own private identity record.
 * Does not require `--allow-sys=uid`: verifies file ownership against the private directory's
 * metadata owner (and optional `expectedUid` for scratch tests). Never falls back to other
 * sessions or the diagnostic log, and never includes file contents in error messages.
 */
export async function verifyAgyIdentity(
  options: VerifyAgyIdentityOptions = {},
): Promise<VerifyAgyIdentityResult> {
  const otherTools: string[] = [];
  for (const name of ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]) {
    const marker = readEnv(options, name);
    if (marker === null) return { ok: false, reason: `Cannot read ${name}` };
    if (marker?.trim()) otherTools.push(name);
  }
  if (otherTools.length > 0) {
    return {
      ok: false,
      reason: `Ambiguous session origin: ${
        otherTools.join(", ")
      } set alongside Antigravity invocation context`,
    };
  }

  const rawConversationId = options.conversationId !== undefined
    ? options.conversationId
    : readEnv(options, "AGY_CONVERSATION_ID");
  const rawModelName = options.modelName !== undefined
    ? options.modelName
    : readEnv(options, "AGY_MODEL_NAME");
  const rawTranscriptPath = options.transcriptPath !== undefined
    ? options.transcriptPath
    : readEnv(options, "AGY_TRANSCRIPT_PATH");

  if (typeof rawConversationId !== "string" || rawConversationId.length === 0) {
    return {
      ok: false,
      reason: "Missing calling conversation identity (AGY_CONVERSATION_ID)",
    };
  }
  if (!isSafeAgyConversationId(rawConversationId)) {
    return {
      ok: false,
      reason: `Unsafe Antigravity conversationId: ${JSON.stringify(rawConversationId)}`,
      conversationId: rawConversationId,
    };
  }
  const conversationId = rawConversationId;

  if (
    typeof rawModelName !== "string" || rawModelName.trim().length === 0 ||
    rawModelName.includes("\0")
  ) {
    return {
      ok: false,
      reason: `Missing or blank Antigravity modelName for conversation ${conversationId}`,
      conversationId,
    };
  }
  if (!isValidAbsoluteFilePath(rawTranscriptPath)) {
    return {
      ok: false,
      reason:
        `Missing or non-absolute Antigravity transcriptPath for conversation ${conversationId}`,
      conversationId,
    };
  }

  const resolved = resolveAgyIdentityDir(options);
  if (!resolved.ok) {
    return {
      ok: false,
      reason: `${resolved.reason} (conversation ${conversationId})`,
      conversationId,
    };
  }

  let dirStat: Deno.FileInfo;
  try {
    dirStat = await Deno.lstat(resolved.dir);
  } catch {
    return {
      ok: false,
      reason:
        `Antigravity identity directory is unavailable for conversation ${conversationId}: ${resolved.dir}`,
      conversationId,
      path: resolved.dir,
    };
  }

  if (dirStat.isSymlink) {
    return {
      ok: false,
      reason:
        `Antigravity identity directory is a symlink (conversation ${conversationId}): ${resolved.dir}`,
      conversationId,
      path: resolved.dir,
    };
  }
  if (!dirStat.isDirectory) {
    return {
      ok: false,
      reason:
        `Antigravity identity path is not a directory (conversation ${conversationId}): ${resolved.dir}`,
      conversationId,
      path: resolved.dir,
    };
  }
  if (dirStat.uid === null) {
    return {
      ok: false,
      reason:
        `Antigravity identity directory owner is unreadable (conversation ${conversationId}): ${resolved.dir}`,
      conversationId,
      path: resolved.dir,
    };
  }
  if (options.expectedUid !== undefined && dirStat.uid !== options.expectedUid) {
    return {
      ok: false,
      reason:
        `Antigravity identity directory has unexpected owner (conversation ${conversationId}): ${resolved.dir}`,
      conversationId,
      path: resolved.dir,
    };
  }
  if (!hasExactMode(dirStat.mode, 0o700)) {
    return {
      ok: false,
      reason:
        `Antigravity identity directory does not have mode 0700 (conversation ${conversationId}): ${resolved.dir}`,
      conversationId,
      path: resolved.dir,
    };
  }

  const filePath = join(resolved.dir, `${conversationId}.json`);
  const read = await readBoundedRegularFile(filePath, dirStat.uid);
  if (!read.ok) {
    return {
      ok: false,
      reason:
        `Antigravity identity verification failed for conversation ${conversationId} at ${filePath}: ${read.reason}`,
      conversationId,
      path: filePath,
    };
  }

  const parsed = parseIdentityRecord(read.text);
  if (!parsed.ok) {
    return {
      ok: false,
      reason:
        `Antigravity identity verification failed for conversation ${conversationId} at ${filePath}: ${parsed.reason}`,
      conversationId,
      path: filePath,
    };
  }

  const nowMs = options.now ? options.now().getTime() : Date.now();
  if (!Number.isFinite(nowMs)) {
    return {
      ok: false,
      reason:
        `Antigravity identity verification failed for conversation ${conversationId} at ${filePath}: invalid clock time`,
      conversationId,
      path: filePath,
    };
  }

  const freshness = checkTimestampFreshness(parsed.timestampMs, nowMs);
  if (freshness === "future") {
    return {
      ok: false,
      reason:
        `Antigravity identity record for conversation ${conversationId} at ${filePath} has a future timestamp`,
      conversationId,
      path: filePath,
    };
  }
  if (freshness === "expired") {
    return {
      ok: false,
      reason:
        `Antigravity identity record for conversation ${conversationId} at ${filePath} is expired`,
      conversationId,
      path: filePath,
    };
  }

  const { record } = parsed;
  if (record.conversationId !== conversationId) {
    return {
      ok: false,
      reason:
        `Antigravity identity conversationId mismatch for conversation ${conversationId} at ${filePath}`,
      conversationId,
      path: filePath,
    };
  }
  if (record.modelName !== rawModelName) {
    return {
      ok: false,
      reason:
        `Antigravity identity modelName mismatch for conversation ${conversationId} at ${filePath}`,
      conversationId,
      path: filePath,
    };
  }
  if (record.transcriptPath !== rawTranscriptPath) {
    return {
      ok: false,
      reason:
        `Antigravity identity transcriptPath mismatch for conversation ${conversationId} at ${filePath}`,
      conversationId,
      path: filePath,
    };
  }

  return { ok: true, record, path: filePath };
}

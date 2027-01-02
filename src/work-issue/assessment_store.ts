/** Private, single-use assessments. The caller must first verify the session identity. */
import { join } from "@std/path";
import { withFileLock } from "../director/store.ts";
import { issueKey } from "../director/discovery.ts";
import { findCredentialLiteral } from "../../hooks/lib/detect_credential_literal.ts";
import { type PrerequisiteEvidence, prerequisiteFingerprint } from "./prerequisite.ts";
import { type PrerequisiteJudgment, validateJudgment } from "./assessment.ts";

interface RecordData {
  version: 1;
  session: string;
  target: string;
  evidence: PrerequisiteEvidence;
  judgment: PrerequisiteJudgment;
  consumed: boolean;
}

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((n) => n.toString(16).padStart(2, "0")).join("");
}

async function privateDir(path: string): Promise<void> {
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  const info = await Deno.lstat(path);
  const uid = Deno.uid();
  if (
    !info.isDirectory || info.isSymlink || uid === null || info.uid !== uid ||
    info.mode === null || (info.mode & 0o077) !== 0 || await Deno.realPath(path) !== path
  ) {
    throw new Error("Assessment directory is not private and owned by this user");
  }
}

function parse(value: unknown): RecordData {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Malformed assessment record");
  }
  const row = value as Partial<RecordData>;
  if (
    row.version !== 1 || typeof row.session !== "string" || typeof row.target !== "string" ||
    !row.evidence || !row.judgment || typeof row.consumed !== "boolean"
  ) {
    throw new Error("Malformed assessment record");
  }
  return row as RecordData;
}

function contents(record: RecordData): string {
  const body = JSON.stringify(record);
  if (findCredentialLiteral(body, { strict: true })) {
    throw new Error("Assessment contains credential-shaped evidence");
  }
  return body + "\n";
}

function validSession(session: string): void {
  if (
    typeof session !== "string" || !session.trim() || session.length > 256 ||
    [...session].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  ) {
    throw new Error("Verified session identity is required");
  }
}

async function writeNew(path: string, data: string): Promise<void> {
  const file = await Deno.open(path, { write: true, createNew: true, mode: 0o600 });
  try {
    const bytes = new TextEncoder().encode(data);
    let offset = 0;
    while (offset < bytes.length) offset += await file.write(bytes.subarray(offset));
    await file.sync();
  } finally {
    file.close();
  }
}

function rootDir(home: string): string {
  if (!home.startsWith("/")) throw new Error("Home directory is unavailable");
  return join(home, ".local", "state", "web-jam-tools", "work-issue", "assessments");
}

/** Persist only after the reader and behavioral assessment both succeed. */
export async function saveAssessment(
  home: string,
  session: string,
  evidence: PrerequisiteEvidence,
  judgment: PrerequisiteJudgment,
  verifySource: (commit: string, path: string) => Promise<boolean>,
): Promise<string> {
  validSession(session);
  await validateJudgment(evidence, judgment, verifySource);
  const root = rootDir(home);
  await privateDir(root);
  const dir = join(root, await hash(session));
  await privateDir(dir);
  const id = crypto.randomUUID().replaceAll("-", "");
  const record: RecordData = {
    version: 1,
    session,
    target: issueKey(evidence.target.ref),
    evidence,
    judgment,
    consumed: false,
  };
  await writeNew(join(dir, id + ".json"), contents(record));
  return id;
}

/** Read a consumed record only from the verified session's private directory. */
export async function readConsumedAssessment(
  home: string,
  session: string,
  attempt: string,
): Promise<{ evidence: PrerequisiteEvidence; judgment: PrerequisiteJudgment }> {
  validSession(session);
  if (!/^[0-9a-f]{32}$/.test(attempt)) throw new Error("Invalid assessment attempt");
  const root = rootDir(home);
  const dir = join(root, await hash(session));
  const info = await Deno.lstat(dir);
  if (
    !info.isDirectory || info.isSymlink || info.uid !== Deno.uid() || info.mode === null ||
    (info.mode & 0o077) || await Deno.realPath(dir) !== dir
  ) {
    throw new Error("Assessment directory is not private");
  }
  const path = join(dir, attempt + ".json");
  const file = await Deno.lstat(path);
  if (
    !file.isFile || file.isSymlink || file.uid !== Deno.uid() || file.mode === null ||
    (file.mode & 0o077)
  ) {
    throw new Error("Assessment record is not private");
  }
  const saved = parse(JSON.parse(await Deno.readTextFile(path)));
  if (
    !saved.consumed || saved.session !== session ||
    saved.target !== issueKey(saved.evidence.target.ref)
  ) {
    throw new Error("Consumed assessment does not match its owner");
  }
  return { evidence: saved.evidence, judgment: saved.judgment };
}

/** Re-read and consume under both the issue lock and the attempt lock before invoking setup. */
export async function consumeAssessment<T>(
  home: string,
  session: string,
  attempt: string,
  expectedTarget: string,
  fresh: () => Promise<PrerequisiteEvidence>,
  verifySource: (commit: string, path: string) => Promise<boolean>,
  setup: (evidence: PrerequisiteEvidence) => Promise<T>,
): Promise<T> {
  validSession(session);
  if (!/^[0-9a-f]{32}$/.test(attempt)) throw new Error("Invalid assessment attempt");
  const root = rootDir(home);
  await privateDir(root);
  const dir = join(root, await hash(session));
  await privateDir(dir);
  const path = join(dir, attempt + ".json");
  const issueLock = join(root, (await hash(expectedTarget.toLowerCase())) + ".lock");
  return await withFileLock(
    issueLock,
    () =>
      withFileLock(join(dir, attempt + ".lock"), async () => {
        const stat = await Deno.lstat(path);
        if (
          !stat.isFile || stat.isSymlink || stat.uid !== Deno.uid() || stat.mode === null ||
          (stat.mode & 0o077) !== 0
        ) throw new Error("Assessment record is not private");
        const saved = parse(JSON.parse(await Deno.readTextFile(path)));
        if (
          saved.session !== session || saved.target !== expectedTarget.toLowerCase() ||
          saved.consumed ||
          issueKey(saved.evidence.target.ref) !== saved.target
        ) {
          throw new Error("Assessment is mismatched or already consumed");
        }
        const current = await fresh();
        if (
          issueKey(current.target.ref) !== saved.target ||
          await prerequisiteFingerprint(current) !== await prerequisiteFingerprint(saved.evidence)
        ) {
          throw new Error("Assessment evidence changed");
        }
        await validateJudgment(current, saved.judgment, verifySource);
        const pending = join(dir, attempt + ".consuming-" + crypto.randomUUID());
        await writeNew(pending, contents({ ...saved, consumed: true }));
        await Deno.rename(pending, path);
        return await setup(current);
      }),
  );
}

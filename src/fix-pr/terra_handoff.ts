/** Private, inactive-by-default storage for a verified delegated repair handoff.
 * Callers must independently verify the session, target, Git history and checks before using it.
 */
import { join } from "@std/path";
import { pendingCodexInvocation, readCodexSession } from "../../hooks/lib/codex_session_reader.ts";
import { findTerraRepairWorker, readCodexActiveTurn } from "../shared/codex_running_model.ts";

export interface RepairBinding {
  parent: string;
  requestRef: string;
  requestTime: string;
  helper: string;
  taskPath: string;
  repo: string;
  pr: number;
  branch: string;
  worktree: string;
  testedCommit: string;
  remoteCommit: string;
  baseBranch: string;
  testedBase: string;
  requiresPane: boolean;
  checks: string[];
  commentPath: string;
  preparedComment: string;
}

export type RepairOperation = "push" | "comment-recovery";
interface Claim {
  id: string;
  operation: RepairOperation;
  thread: string;
  turn: string;
  call: string;
  expires: number;
  state: "reserved" | "consumed" | "interrupted";
  consumerPid?: number;
  launcherStart?: string;
  consumerStart?: string;
}
interface RecordData {
  version: 1;
  binding: RepairBinding;
  claims: Claim[];
}

const validId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const sha = /^[a-f0-9]{40,64}$/;
function validate(binding: RepairBinding): void {
  if (
    !validId.test(binding.parent) || !validId.test(binding.helper) ||
    !/^\/root\/[a-z0-9_]+$/.test(binding.taskPath) ||
    !binding.requestRef || !Number.isFinite(Date.parse(binding.requestTime)) ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(binding.repo) ||
    !Number.isSafeInteger(binding.pr) || binding.pr < 1 || !binding.branch ||
    !binding.worktree.startsWith("/") || !binding.baseBranch ||
    !sha.test(binding.testedCommit) || !sha.test(binding.remoteCommit) ||
    !sha.test(binding.testedBase) || typeof binding.requiresPane !== "boolean" ||
    !binding.checks.length ||
    binding.checks.some((s) => typeof s !== "string" || !s.trim()) ||
    typeof binding.commentPath !== "string" || !binding.commentPath.startsWith("/") ||
    typeof binding.preparedComment !== "string" || !binding.preparedComment
  ) throw new Error("Invalid handoff evidence");
}

let uidPromise: Promise<number | null> | undefined;
function currentUid(): Promise<number | null> {
  uidPromise ??= (async () => {
    const probe = await Deno.makeTempFile({ prefix: "handoff-owner-" });
    try {
      return (await Deno.stat(probe)).uid;
    } finally {
      await Deno.remove(probe);
    }
  })();
  return uidPromise;
}

async function privateDir(path: string): Promise<void> {
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await Deno.lstat(path);
  if (
    !stat.isDirectory || stat.isSymlink || (stat.mode !== null && (stat.mode & 0o077) !== 0) ||
    (await currentUid() === null || stat.uid !== await currentUid())
  ) {
    throw new Error("Handoff directory is not private and owned by this user");
  }
}

async function paths(
  root: string,
  binding: RepairBinding,
): Promise<{ record: string; lock: string }> {
  validate(binding);
  await privateDir(root);
  const dir = join(root, binding.parent);
  await privateDir(dir);
  const key = new TextEncoder().encode(JSON.stringify([binding.requestRef, binding.requestTime]));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", key));
  const digest = Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return { record: join(dir, `${digest}.json`), lock: join(dir, `${digest}.lock`) };
}

async function locked<T>(path: string, action: () => Promise<T>): Promise<T> {
  const file = await Deno.open(path, { create: true, read: true, write: true, mode: 0o600 });
  try {
    const info = await file.stat();
    const link = await Deno.lstat(path);
    if (
      !info.isFile || link.isSymlink || (info.mode !== null && (info.mode & 0o077) !== 0) ||
      (await currentUid() === null || info.uid !== await currentUid())
    ) throw new Error("Invalid handoff lock");
    await file.lock(true);
    try {
      return await action();
    } finally {
      await file.unlock();
    }
  } finally {
    file.close();
  }
}

async function save(path: string, data: RecordData, create: boolean): Promise<void> {
  const text = JSON.stringify(data);
  if (create) {
    await Deno.writeTextFile(path, text, { createNew: true, mode: 0o600 });
    return;
  }
  const tmp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Deno.writeTextFile(tmp, text, { createNew: true, mode: 0o600 });
    await Deno.rename(tmp, path);
  } catch (error) {
    try {
      await Deno.remove(tmp);
    } catch (cleanupError) {
      if (!(cleanupError instanceof Deno.errors.NotFound)) throw cleanupError;
    }
    throw error;
  }
}

async function load(path: string): Promise<RecordData> {
  const info = await Deno.lstat(path);
  if (
    !info.isFile || info.isSymlink || (info.mode !== null && (info.mode & 0o077) !== 0) ||
    (await currentUid() === null || info.uid !== await currentUid())
  ) throw new Error("Invalid handoff record");
  const data: unknown = JSON.parse(await Deno.readTextFile(path));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid handoff");
  const record = data as RecordData;
  if (record.version !== 1 || !record.binding || !Array.isArray(record.claims)) {
    throw new Error("Invalid handoff");
  }
  validate(record.binding);
  for (const claim of record.claims) {
    if (
      !claim || !validId.test(claim.id) || !claim.call || !claim.turn || !claim.thread ||
      !["push", "comment-recovery"].includes(claim.operation) ||
      !["reserved", "consumed", "interrupted"].includes(claim.state) ||
      !Number.isFinite(claim.expires)
    ) throw new Error("Invalid claim");
  }
  return record;
}

/** Only a verified parent should call this; exclusive creation refuses a reused human request. */
export async function createHandoff(root: string, binding: RepairBinding): Promise<void> {
  const location = await paths(root, binding);
  await locked(
    location.lock,
    () => save(location.record, { version: 1, binding, claims: [] }, true),
  );
}

/** Render the only accepted Codex exec input, with no evaluated or additional statements. */
export function canonicalCodexInvocation(binding: RepairBinding, home: string): string {
  validate(binding);
  if (!home.startsWith("/") || /[\0\r\n]/.test(home)) throw new Error("Invalid home path");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const config = join(home, "WebJamApps/web-jam-tools/deno.json");
  const cmd = `deno task --config ${quote(config)} push --repo-dir ${
    quote(binding.worktree)
  } --fix-comment ${quote(binding.commentPath)}`;
  return `await tools.exec_command(${JSON.stringify({ cmd, workdir: binding.worktree })});\n`;
}

export interface ClaimContext {
  operation: RepairOperation;
  thread: string;
  /** Selects the native Codex session store (a disposable store in tests). */
  env?: (name: string) => string | undefined;
  expires: number;
  now: () => number;
  /** Disposable process evidence root for tests; production uses /proc. */
  processRoot?: string;
  /** Independently re-read the live request, target, heads, checks and worker identity. */
  verify: () => Promise<RepairBinding>;
  /** Trusted launcher integration must independently prove both processes and their operation. */
  verifyLauncherAndConsumer?: (launcherPid: number, consumerPid: number) => Promise<boolean>;
}

function sameBinding(a: RepairBinding, b: RepairBinding): boolean {
  // A base advance is informational; every other original input stays bound.
  return JSON.stringify({ ...a, testedBase: "" }) === JSON.stringify({ ...b, testedBase: "" });
}

interface ProcessIdentity {
  parent: number;
  start: string;
}
async function processIdentity(pid: number, root: string): Promise<ProcessIdentity> {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid consumer PID");
  const stat = await Deno.readTextFile(join(root, String(pid), "stat"));
  const end = stat.lastIndexOf(")");
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  if (
    end < 0 || fields.length < 20 || !/^\d+$/.test(fields[1]) ||
    !/^\d+$/.test(fields[19])
  ) throw new Error("Unreadable process identity");
  return { parent: Number(fields[1]), start: fields[19] };
}

/** Holds the original launcher lock until its child exits. The callback must not write until consume. */
export async function withTerraClaim<T>(
  root: string,
  expected: RepairBinding,
  context: ClaimContext,
  run: (claim: { id: string; consume: (consumerPid: number) => Promise<void> }) => Promise<T>,
): Promise<T> {
  const location = await paths(root, expected);
  return await locked(location.lock, async () => {
    const record = await load(location.record);
    const live = await context.verify();
    validate(live);
    if (
      !sameBinding(record.binding, expected) || !sameBinding(record.binding, live) ||
      context.thread !== record.binding.helper || context.expires <= context.now()
    ) {
      throw new Error("Handoff or live evidence changed");
    }
    const worker = await findTerraRepairWorker({
      parent: record.binding.parent,
      taskPath: record.binding.taskPath,
      after: record.binding.requestTime,
    }, { env: context.env });
    const session = await readCodexSession({ env: context.env });
    if (
      worker.threadId !== context.thread || session.threadId !== worker.threadId ||
      session.path !== worker.path
    ) throw new Error("Native worker identity changed");
    const active = readCodexActiveTurn(session.text, session.path);
    if (active.model !== "gpt-6.1-terra" || active.effort !== "xhigh") {
      throw new Error("Active turn is not Terra xhigh");
    }
    if (record.binding.requiresPane || context.operation !== "push") {
      throw new Error("Attached pane or recovery binding is not available");
    }
    const home = context.env ? context.env("HOME") : Deno.env.get("HOME");
    if (!home) throw new Error("Cannot locate launcher home");
    const launcher = await processIdentity(Deno.pid, context.processRoot ?? "/proc");
    const call = pendingCodexInvocation(
      session.text,
      session.path,
      active.turnId,
      "exec",
      canonicalCodexInvocation(record.binding, home),
    );
    if (record.claims.some((claim) => claim.thread === context.thread && claim.call === call)) {
      throw new Error("Invocation already reserved");
    }
    const claim: Claim = {
      id: crypto.randomUUID(),
      operation: context.operation,
      thread: context.thread,
      turn: active.turnId,
      call,
      expires: context.expires,
      state: "reserved",
    };
    record.claims.push(claim);
    await save(location.record, record, false);
    let accepting = true;
    let consumption: Promise<void> | undefined;
    const consume = (consumerPid: number): Promise<void> => {
      if (!accepting || consumption || claim.state !== "reserved") {
        return Promise.reject(new Error("Claim is already being consumed or has ended"));
      }
      consumption = (async () => {
        const currentLauncher = await processIdentity(Deno.pid, context.processRoot ?? "/proc");
        const consumer = await processIdentity(consumerPid, context.processRoot ?? "/proc");
        const persisted = await load(location.record);
        const activeWorker = await findTerraRepairWorker({
          parent: record.binding.parent,
          taskPath: record.binding.taskPath,
          after: record.binding.requestTime,
        }, { env: context.env });
        const liveBinding = await context.verify();
        const proven = context.verifyLauncherAndConsumer &&
          await context.verifyLauncherAndConsumer(Deno.pid, consumerPid);
        // No await may intervene between this final check and reserving the transition.
        if (
          !accepting || claim.state !== "reserved" || context.now() >= claim.expires ||
          !sameBinding(record.binding, liveBinding) ||
          JSON.stringify(record) !== JSON.stringify(persisted) ||
          activeWorker.threadId !== claim.thread || activeWorker.turnId !== claim.turn ||
          !proven || currentLauncher.start !== launcher.start || consumer.parent !== Deno.pid ||
          consumerPid === Deno.pid
        ) throw new Error("Claim or live launcher/consumer changed");
        claim.consumerPid = consumerPid;
        claim.launcherStart = launcher.start;
        claim.consumerStart = consumer.start;
        claim.state = "consumed";
        await save(location.record, record, false);
      })();
      // Attach a rejection handler immediately, even when the caller abandons the promise.
      void consumption.catch(() => {});
      return consumption;
    };
    try {
      return await run({
        id: claim.id,
        consume,
      });
    } finally {
      accepting = false;
      if (consumption) await consumption.catch(() => {});
      if (claim.state === "reserved") {
        claim.state = "interrupted";
        await save(location.record, record, false);
      }
    }
  });
}

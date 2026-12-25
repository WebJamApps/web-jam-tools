/**
 * src/director/codex_exec.ts — a Codex worker outside a Codex parent ("Starting Director with Astra
 * or Opus" in `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Claude Code has no native Codex children, so its Codex workers run through the Codex CLI. What the
 * command prints only names the session. The session that Codex saved is the evidence: which turn is
 * new, where it ran, on which model and effort, with which instruction, and how it ended.
 */
import type { Assignment, HandoffEvidence } from "./record.ts";
import { DirectorRefusal } from "./identity.ts";
import { supportedNewLaunch } from "./launch_models.ts";
import { readCodexSessionWithMeta } from "../shared/codex_running_model.ts";

type Env = (name: string) => string | undefined;

export interface CodexExecTurn {
  cwd: string;
  prompt: string;
  model: string;
  effort: string;
  /** Continue this saved session. Without it the command starts a new one. */
  sessionRef?: string;
  /** The saved session as it was when it was checked. Any change to it has to stop this turn. */
  prior?: CodexExecSession;
  /**
   * Judge this turn one last time and call `start` at once, while nothing can change the answer. The
   * turn is not started when this throws before `start` was called.
   */
  authorize?: (start: () => void) => Promise<unknown>;
  /** Called once the session shows the new turn with exactly this instruction, model and folder. */
  onStart?: (event: { sessionRef: string; model: string }) => Promise<void>;
}

export interface CodexExecOutcome {
  evidence: HandoffEvidence;
  /** The provider's turn, not the skill or issue, has finished. */
  turn: "finished" | "failed" | "unknown";
  /** Codex's own name for the error that ended the turn, such as "usage_limit_exceeded". */
  error?: string;
  followUp?: "ask-obstacle";
  progressUnavailable?: boolean;
}

/** One turn as the session recorded it. A field is missing until the record shows it. */
export interface RecordedTurn {
  id: string;
  status: "running" | "finished" | "failed";
  model?: string;
  effort?: string;
  cwd?: string;
  /** The one instruction that began the turn, or null when the record shows several or none in text. */
  prompt?: string | null;
  error?: string;
}

export interface CodexExecSession {
  id: string;
  path: string;
  text: string;
  turns: RecordedTurn[];
}

type Row = { type?: unknown; payload?: Record<string, unknown> };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The text of a user message that is a single piece of text. */
function messageText(item: Record<string, unknown>): string | null {
  const [part, ...more] = Array.isArray(item.content) ? item.content : [];
  return !more.length && isObject(part) && part.type === "text" && typeof part.text === "string"
    ? part.text
    : null;
}

/** Every turn of a session, oldest first. Turns that overlap, repeat or disagree throw. */
export function recordedTurns(text: string): RecordedTurn[] {
  const turns: RecordedTurn[] = [];
  let open: RecordedTurn | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const { type, payload }: Row = JSON.parse(line);
    if (!isObject(payload)) continue;
    if (type === "turn_context" && open) {
      const { turn_id, model, effort, cwd } = payload;
      if (
        turn_id !== open.id || typeof model !== "string" || !model || typeof effort !== "string" ||
        !effort || typeof cwd !== "string" || !cwd ||
        [[open.model, model], [open.effort, effort], [open.cwd, cwd]].some(([was, is]) =>
          was !== undefined && was !== is
        )
      ) throw new Error("A Codex turn has no single model, effort and folder");
      open.model = model;
      open.effort = effort;
      open.cwd = cwd;
    }
    if (type !== "event_msg") continue;
    const id = payload.turn_id;
    if (payload.type === "task_started") {
      if (open || typeof id !== "string" || !id || turns.some((turn) => turn.id === id)) {
        throw new Error("The Codex session's turns overlap or repeat");
      }
      open = { id, status: "running" };
      turns.push(open);
    } else if (payload.type === "task_complete" || payload.type === "turn_aborted") {
      if (!open || id !== open.id) throw new Error("A Codex turn ended that was not running");
      const failure = isObject(payload.error) ? payload.error.codex_error_info : undefined;
      open.status = payload.type === "task_complete" && !payload.error ? "finished" : "failed";
      if (typeof failure === "string" && /^[a-z_]{1,64}$/.test(failure)) open.error = failure;
      open = undefined;
    } else if (
      payload.type === "item_completed" && isObject(payload.item) &&
      payload.item.type === "UserMessage"
    ) {
      if (!open || id !== open.id) throw new Error("A Codex instruction belongs to no turn");
      open.prompt = open.prompt === undefined ? messageText(payload.item) : null;
    }
  }
  return turns;
}

/** Read one saved session that `codex exec` started. A native child or an interactive one throws. */
export async function readCodexExecSession(
  id: string,
  env: Env = (name) => Deno.env.get(name),
): Promise<CodexExecSession> {
  return execSession(
    id,
    await readCodexSessionWithMeta({
      env: (name) => name === "CODEX_THREAD_ID" ? id : env(name),
    }),
  );
}

function execSession(
  id: string,
  { path, text, sessionMeta: meta }: Awaited<ReturnType<typeof readCodexSessionWithMeta>>,
): CodexExecSession {
  if (
    meta.source !== "exec" || meta.originator !== "codex_exec" ||
    (meta.thread_source ?? "user") !== "user" || (meta.session_id ?? id) !== id ||
    meta.parent_thread_id != null || meta.forked_from_id != null
  ) throw new Error("The session is not a Codex worker that the CLI started");
  return { id, path, text, turns: recordedTurns(text) };
}

/** The last turn of a saved worker session when nothing in it is running, whatever ran before. */
export function lastEndedTurn(session: Pick<CodexExecSession, "turns">): RecordedTurn {
  const last = session.turns.at(-1);
  if (!last || last.status === "running") {
    throw new Error("The Codex worker's last turn has not ended");
  }
  return last;
}

/** Whether a saved session is still exactly what it was: its file, turns, models and efforts. */
export const sameSession = (one: CodexExecSession, other: CodexExecSession): boolean =>
  one.path === other.path && one.text === other.text;

/** A saved worker session whose last turn ended on the expected model and effort. */
export async function verifyCodexExecSession(
  id: string,
  model: string,
  effort: string | undefined,
  env: Env = (name) => Deno.env.get(name),
): Promise<CodexExecSession> {
  return requireWorkerSettings(await readCodexExecSession(id, env), model, effort);
}

/** Require that the last turn of a session ended on the expected model and effort. */
export function requireWorkerSettings(
  session: CodexExecSession,
  model: string,
  effort: string | undefined,
): CodexExecSession {
  const last = lastEndedTurn(session);
  if (last.model !== model || !effort || last.effort !== effort) {
    throw new Error("The Codex worker's model or effort changed");
  }
  return session;
}

/**
 * Require that the last turn of a saved session is one that Director verified. A turn that somebody
 * else ran there stays in the way until the worker is reconciled, however often it is tried again.
 */
export function requireVerifiedTurn(
  session: CodexExecSession,
  { handoffs, continuation }: Pick<Assignment, "handoffs" | "continuation">,
): void {
  const verified = handoffs.at(-1)?.verifiedTurn, { turns } = session;
  // An older record names no turn. Before any continuation there can only be the launched one.
  if (
    verified
      ? turns.at(-1)?.id !== verified
      : turns.length !== 1 || continuation?.outcome?.attempted
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The Codex session holds a turn that Director did not verify; reconcile the worker first",
    );
  }
}

/** Read a saved session once: with its turns when `codex exec` started it, or as undefined. */
export async function codexExecSnapshot(
  id: string,
  env: Env = (name) => Deno.env.get(name),
): Promise<CodexExecSession | undefined> {
  const found = await readCodexSessionWithMeta({
    env: (name) => name === "CODEX_THREAD_ID" ? id : env(name),
  });
  return found.sessionMeta.source === "exec" ? execSession(id, found) : undefined;
}

/** Whether `codex exec` started this saved session. A session that cannot be read throws. */
export async function startedByCodexExec(
  id: string,
  env: Env = (name) => Deno.env.get(name),
): Promise<boolean> {
  const { sessionMeta } = await readCodexSessionWithMeta({
    env: (name) => name === "CODEX_THREAD_ID" ? id : env(name),
  });
  return sessionMeta.source === "exec";
}

/** Whether no Codex process on this machine names one of these sessions or handoffs. */
export async function codexExecIdle(...ids: (string | undefined)[]): Promise<boolean> {
  const known = ids.filter((id) => id !== undefined);
  if (!known.length || known.some((id) => !/^[0-9a-f-]{36}$/.test(id))) {
    throw new Error("The Codex worker's identifiers are invalid");
  }
  const { code } = await new Deno.Command("pgrep", {
    args: ["-f", "--", `(^|/)codex .*(${known.join("|")})`],
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).output();
  if (code > 1) throw new Error("Codex process state is unavailable");
  return code === 1;
}

/** Whether a recorded CLI worker has ended its turn and left no process behind. */
export async function codexExecStopped(
  { worker, handoffs }: Pick<Assignment, "worker" | "handoffs">,
  env: Env = (name) => Deno.env.get(name),
): Promise<boolean> {
  if (!worker.sessionRef) return false;
  await verifyCodexExecSession(worker.sessionRef, worker.model, worker.effort, env);
  return await codexExecIdle(worker.sessionRef, handoffs.at(-1)?.id);
}

/** The one turn that a session gained since it held the turns `prior`. */
export function onlyNewTurn(
  session: Pick<CodexExecSession, "turns">,
  prior: readonly string[],
): RecordedTurn | undefined {
  const { turns } = session;
  return turns.length === prior.length + 1 && prior.every((id, index) => turns[index].id === id)
    ? turns.at(-1)
    : undefined;
}

export async function sameFolder(left: string | undefined, right: string): Promise<boolean> {
  return left !== undefined && await Deno.realPath(left) === await Deno.realPath(right);
}

export function codexExecArguments(turn: CodexExecTurn): string[] {
  if (![turn.cwd, turn.prompt, turn.model, turn.effort].every((value) => value.trim())) {
    throw new Error("A Codex turn requires a working directory, prompt, model and effort");
  }
  if (turn.sessionRef !== undefined && !/^[0-9a-f-]{36}$/.test(turn.sessionRef)) {
    throw new Error("The Codex session identifier is invalid");
  }
  return [
    "exec",
    ...(turn.sessionRef ? ["resume"] : []),
    "--json",
    // An unattended launch always runs the installed hooks (`skills/draft-pr/SKILL.md`).
    "--dangerously-bypass-hook-trust",
    "--model",
    turn.model,
    "--effort",
    turn.effort,
    "--",
    ...(turn.sessionRef ? [turn.sessionRef] : []),
    turn.prompt,
  ];
}

const LINE_LIMIT = 1024 * 1024;

/** Read the command's whole output for the one session that it names. The rest is dropped. */
async function namedSession(
  output: ReadableStream<Uint8Array>,
  expected: string | undefined,
  found: (session: string) => Promise<void>,
): Promise<void> {
  let session: string | undefined, pending = "";
  const accept = async (line: string) => {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    if (!isObject(event) || event.type !== "thread.started") return;
    const id = event.thread_id;
    if (typeof id !== "string" || !id || (session ?? expected ?? id) !== id) {
      throw new Error("The Codex command named another session");
    }
    if (session) return;
    session = id;
    await found(id);
  };
  const decoder = new TextDecoder();
  for await (const chunk of output) {
    pending += decoder.decode(chunk, { stream: true });
    for (let end; (end = pending.indexOf("\n")) !== -1; pending = pending.slice(end + 1)) {
      await accept(pending.slice(0, end));
    }
    if (pending.length > LINE_LIMIT) throw new Error("A Codex output line is too long");
  }
  await accept(pending + decoder.decode());
}

/** How long to wait for a started turn to appear in the saved session. */
const START_READS = 100;
const START_READ_MS = 100;

/**
 * Run one Codex turn and report what its saved session proves. A turn whose evidence is missing or
 * contradictory stays "unknown", so its worker keeps its place until it is reconciled.
 */
export async function runCodexExecTurn(
  turn: CodexExecTurn,
  env: Env = (name) => Deno.env.get(name),
): Promise<CodexExecOutcome> {
  const refused: CodexExecOutcome = { evidence: { notStarted: true }, turn: "failed" };
  if (!supportedNewLaunch("codex", turn.model)) return refused;
  const args = codexExecArguments(turn);
  const home = env("CODEX_HOME"), path = env("PATH");
  const command = new Deno.Command("codex", {
    args,
    cwd: turn.cwd,
    // Codex names the worker's session itself, and a delegated prompt is never Josh's own request.
    env: {
      ...(home ? { CODEX_HOME: home } : {}),
      ...(path ? { PATH: path } : {}),
      CODEX_THREAD_ID: "",
      CLAUDE_CODE_SESSION_ID: "",
      CLAUDECODE: "",
      WJT_UNATTENDED: "1",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  });
  let prior: string[] = [], started: Deno.ChildProcess | undefined;
  const start = () => {
    started ??= command.spawn();
  };
  try {
    if (turn.sessionRef) {
      const session = turn.prior ?? await readCodexExecSession(turn.sessionRef, env);
      lastEndedTurn(session);
      prior = session.turns.map(({ id }) => id);
    }
    if (turn.authorize) await turn.authorize(start);
    else start();
  } catch {
    // Once it runs, only its own session can tell how it went.
  }
  if (!started) return refused;
  const child: Deno.ChildProcess = started;

  let session: string | undefined, seen: RecordedTurn | undefined;
  /** The new turn once it shows its settings, or nothing while the record cannot prove it. */
  const read = async (): Promise<RecordedTurn | undefined> => {
    try {
      const found = onlyNewTurn(await readCodexExecSession(session!, env), prior);
      return found?.model && await sameFolder(found.cwd, turn.cwd) ? found : undefined;
    } catch {
      return undefined;
    }
  };
  const asked = (found: RecordedTurn) => found.model === turn.model && found.effort === turn.effort;
  let stopped = false, over = false;
  const status = child.status.finally(() => over = true);
  try {
    await namedSession(child.stdout, turn.sessionRef, async (id) => {
      session = id;
      for (let tries = 0; !seen && tries < START_READS; tries++) {
        // Nothing is added to the session once the command has ended.
        const last = over;
        const found = await read();
        // The instruction follows the settings, so wait for it unless the settings are wrong.
        if (found && (!asked(found) || found.prompt !== undefined)) seen = found;
        if (last) break;
        if (!seen) await new Promise((done) => setTimeout(done, START_READ_MS));
      }
      if (seen && !asked(seen)) throw new Error("Codex started another model or effort");
      if (seen && seen.prompt !== turn.prompt) {
        throw new Error("Codex started another instruction");
      }
      if (seen) await turn.onStart?.({ sessionRef: id, model: turn.model });
    });
  } catch {
    stopped = true;
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
  }
  const { code: exitCode } = await status;
  const ended = session && !stopped ? await read() : undefined;
  const known = ended ?? seen;
  // A session on other work is kept for reconciliation, and never as this worker's own.
  const given = seen?.prompt === turn.prompt || known?.prompt === turn.prompt;
  const evidence: HandoffEvidence = {
    exitCode,
    ...(session ? { sessionRef: session } : {}),
    ...(known && (given || !asked(known)) ? { reportedModel: known.model } : {}),
    observedEffort: known?.effort ?? "unknown",
    observedUltracode: "unknown",
  };
  if (!ended || ended.status === "running" || !asked(ended) || ended.prompt !== turn.prompt) {
    return { evidence, turn: "unknown" };
  }
  return {
    evidence: { ...evidence, turnId: ended.id },
    turn: exitCode === 0 ? ended.status : "failed",
    ...(ended.error ? { error: ended.error } : {}),
  };
}

/**
 * Run a new worker's first turn, whose one launch `consume` uses up. It calls `start` while it still
 * holds what its answer relies on. A refusal is thrown, and then nothing was started or used up.
 */
export async function runConsumedTurn(
  turn: Omit<CodexExecTurn, "authorize">,
  launch: (turn: CodexExecTurn) => Promise<CodexExecOutcome>,
  consume: (start: () => void) => Promise<unknown>,
): Promise<CodexExecOutcome> {
  let used = false, refusal: { error: unknown } | undefined;
  const authorize = (start: () => void) =>
    consume(() => {
      used = true;
      try {
        start();
      } catch {
        // The outcome says that the command never started, and is saved as such.
      }
    }).catch((error) => {
      refusal = { error };
      throw error;
    });
  let outcome: CodexExecOutcome;
  try {
    outcome = await launch({ ...turn, authorize });
  } catch {
    // It may have started before the failure: retain ownership until checked.
    outcome = { evidence: {}, turn: "unknown" };
  }
  if (used) return outcome;
  throw refusal?.error ?? new Error("The prepared Codex launch was not used");
}

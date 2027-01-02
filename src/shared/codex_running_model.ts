import { basename, isAbsolute, join, relative } from "@std/path";
import {
  CODEX_UUID_RE,
  findSessionFiles as findCodexFiles,
  readCodexSession as readCodexSessionFromHookLib,
} from "../../hooks/lib/codex_session_reader.ts";

export interface InvocationContext {
  conversationId?: string;
  modelName?: string;
  transcriptPath?: string;
}

export interface RunningModelOptions {
  /** How long after this process starts a Claude Code record is read; changed only by tests. */
  recordWaitMs?: number;
  env?: (name: string) => string | undefined;
  readRoster?: () => Promise<string[]>;
  invocationContext?: InvocationContext | null;
  /** Clock source for Antigravity identity freshness verification; defaults to current UTC time. */
  now?: () => Date;
}

/** Whether the supplied environment identifies a Codex session. */
export function isCodexSession(options: RunningModelOptions = {}): boolean {
  return Boolean((options.env ?? ((name: string) => Deno.env.get(name)))("CODEX_THREAD_ID"));
}

/** Identity hints select the agy resolver; none of them grants permission to act. */
export function isAgySession(options: RunningModelOptions = {}): boolean {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  return options.invocationContext !== undefined || env("WJT_SURFACE") === "agy" ||
    Boolean(
      env("AGY_CONVERSATION_ID") || env("AGY_MODEL_NAME") || env("AGY_TRANSCRIPT_PATH") ||
        env("FORCED_PR_AUTHOR"),
    );
}

/**
 * Resolve recorded Codex/agy signatures. Claude Code keeps its typed author, whose Sonnet version
 * must be the only one its session ran.
 */
export async function resolveSigningAuthor(
  typedAuthor: string | undefined,
  options: RunningModelOptions = {},
): Promise<string | undefined> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const codex = isCodexSession({ env });
  const claudeId = env("CLAUDE_CODE_SESSION_ID");
  const claude = Boolean(claudeId);
  const agy = isAgySession({ ...options, env });
  if (codex && env("FORCED_PR_AUTHOR")) {
    throw new Error("Refusing to sign: CODEX_THREAD_ID and FORCED_PR_AUTHOR are both set");
  }
  if ([codex, claude, agy].filter(Boolean).length > 1) {
    throw new Error("Refusing to sign: two tools claim the session");
  }
  if (codex) return await codexRunningModel({ ...options, env });
  if (
    agy || (!claude && /^agy\s*—/u.test(typedAuthor ?? ""))
  ) {
    // Reuse the conversation-bound resolver and its sole-roster mapping.
    const { resolveRunningModel } = await import("../../scripts/running-model.ts");
    return `agy — ${await resolveRunningModel({ ...options, env })}`;
  }
  if (typedAuthor && (claude || /^Claude\b/u.test(typedAuthor))) {
    const { verifyClaudeSonnetAuthor } = await import("./claude_sonnet_author.ts");
    await verifyClaudeSonnetAuthor(typedAuthor, claudeId, { ...options, env });
  }
  return typedAuthor;
}

/** Setup accepts a typed Claude Code author; other tools must supply recorded identity. */
export async function resolveSetupAuthor(
  typedAuthor: string | undefined,
  options: RunningModelOptions = {},
): Promise<string | undefined> {
  const author = await resolveSigningAuthor(typedAuthor, options);
  if (
    !isCodexSession(options) && !isAgySession(options) &&
    !/^Claude Code\s*—\s*\S/u.test(author ?? "")
  ) {
    throw new Error("Setup requires recorded Codex/agy identity or a Claude Code --author");
  }
  return author;
}

/** Read the sole author roster through its side-effect-free shell probe. */
export async function readAuthorRoster(): Promise<string[]> {
  const script = new URL("../../scripts/create-draft-pr.sh", import.meta.url).pathname;
  const result = await new Deno.Command("bash", {
    args: [script, "--list-roster"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (result.code !== 0) {
    throw new Error(new TextDecoder().decode(result.stderr) || `exit ${result.code}`);
  }
  return new TextDecoder().decode(result.stdout).split(/\r?\n/).filter((line) => line.length > 0);
}

export async function findSessionFiles(directory: string, suffix: string): Promise<string[]> {
  const matches: string[] = [];
  for await (const entry of Deno.readDir(directory)) {
    const path = join(directory, entry.name);
    if (entry.isDirectory) {
      matches.push(...await findSessionFiles(path, suffix));
    } else if (entry.isFile && entry.name.endsWith(suffix)) {
      matches.push(path);
    }
  }
  return matches;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lastTurnModel(text: string, path: string): string {
  let lastTurn: Record<string, unknown> | undefined;
  for (const line of text.split("\n")) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // The running session may have appended only part of its last line.
      continue;
    }
    if (isRecord(record) && record.type === "turn_context") lastTurn = record;
  }
  if (!lastTurn) throw new Error(`No turn_context could be read from ${path}`);
  const model = isRecord(lastTurn.payload) ? lastTurn.payload.model : undefined;
  if (typeof model !== "string" || model.length === 0) {
    throw new Error(`The newest turn_context has no model in ${path}`);
  }
  return model;
}

/** Locate and read this session, refusing any ambiguous or unreadable input. */
export function readCodexSession(
  options: Pick<RunningModelOptions, "env"> = {},
): Promise<{ threadId: string; path: string; text: string }> {
  return readCodexSessionFromHookLib(options);
}

/** The single roster entry standing for `model`; none, two or an unreadable roster refuse. */
async function soleRosterEntry(model: string, options: RunningModelOptions): Promise<string> {
  let roster: string[];
  try {
    roster = await (options.readRoster ?? readAuthorRoster)();
  } catch (error) {
    throw new Error(`The author roster could not be read: ${error}`);
  }
  const entries = roster.filter((entry) => entry.toLowerCase().replaceAll(" ", "-") === model);
  if (entries.length === 0) throw new Error(`Model ${model} has no author roster entry`);
  if (entries.length > 1) throw new Error(`Two author roster entries stand for ${model}`);
  return entries[0];
}

/** Resolve this session's signature using the same session lookup as authorization readers. */
export async function codexRunningModel(options: RunningModelOptions = {}): Promise<string> {
  const { path, text } = await readCodexSession(options);
  return `Codex — ${await soleRosterEntry(lastTurnModel(text, path), options)}`;
}

/** What one Codex session records about itself: its id, newest model and how it started. */
export interface CodexIdentity {
  threadId: string;
  sessionPath: string;
  /** The model the newest `turn_context` records. */
  model: string;
  /** The sole author roster entry standing for `model`. */
  rosterName: string;
  /** `Codex — <rosterName>`. */
  author: string;
  /** The complete session record that the other fields come from. */
  sessionText: string;
  /** The payload of the session's single `session_meta` record. */
  sessionMeta: Record<string, unknown>;
}

/** An active (non-terminal) Codex turn resolved from complete session records. */
export interface CodexActiveTurn {
  turnId: string;
  model: string;
  effort: string;
  completedTurns: string[];
}

/** A Codex session's identity plus its currently active turn evidence. */
export interface CodexWorkerTurnIdentity extends CodexIdentity {
  effort: string;
  turnId: string;
  completedTurns: string[];
}

function parseCompleteSessionRecords(text: string, path: string): Record<string, unknown>[] {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const records: Record<string, unknown>[] = [];
  for (const line of lines) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`Cannot read complete session records from ${path}`);
    }
    if (!isRecord(record)) {
      throw new Error(`Cannot read complete session records from ${path}`);
    }
    records.push(record);
  }
  return records;
}

/**
 * The single `session_meta` payload. An incomplete line may be a newer turn, so it also refuses.
 */
function soleSessionMeta(text: string, path: string): Record<string, unknown> {
  const records = parseCompleteSessionRecords(text, path);
  const metadata: Record<string, unknown>[] = [];
  for (const record of records) {
    if (record.type === "session_meta") {
      if (!isRecord(record.payload)) throw new Error(`Invalid session_meta in ${path}`);
      metadata.push(record.payload);
    }
  }
  if (metadata.length !== 1) throw new Error(`Expected one session_meta in ${path}`);
  return metadata[0];
}

/** Resolve the single currently active turn and its model and effort from complete records. */
export function readCodexActiveTurn(text: string, path: string): CodexActiveTurn {
  const records = parseCompleteSessionRecords(text, path);
  let activeTurnId: string | undefined;
  let activeContext: { model: string; effort: string } | undefined;
  const seenTurns = new Set<string>();
  const completedTurns: string[] = [];
  for (const record of records) {
    if (record.type === "event_msg" && isRecord(record.payload)) {
      const event = record.payload;
      if (event.type === "task_started") {
        if (typeof event.turn_id !== "string" || !event.turn_id.trim()) {
          throw new Error(`Invalid task_started turn_id in ${path}`);
        }
        if (activeTurnId !== undefined) {
          throw new Error(`Multiple active turns in ${path}`);
        }
        if (seenTurns.has(event.turn_id)) {
          throw new Error(`Duplicate turn_id ${event.turn_id} in ${path}`);
        }
        seenTurns.add(event.turn_id);
        activeTurnId = event.turn_id;
        activeContext = undefined;
      } else if (event.type === "task_complete" || event.type === "turn_aborted") {
        if (activeTurnId === undefined || event.turn_id !== activeTurnId) {
          throw new Error(`Malformed turn completion in ${path}`);
        }
        completedTurns.push(activeTurnId);
        activeTurnId = undefined;
        activeContext = undefined;
      }
    } else if (record.type === "turn_context") {
      if (!isRecord(record.payload)) throw new Error(`Invalid turn_context in ${path}`);
      if (activeTurnId !== undefined) {
        const { model, effort, turn_id: turnId } = record.payload;
        if (turnId !== activeTurnId) {
          throw new Error(`Turn context does not match active turn in ${path}`);
        }
        if (typeof model !== "string" || !model.trim()) {
          throw new Error(`Active turn_context has no model in ${path}`);
        }
        if (typeof effort !== "string" || !effort.trim()) {
          throw new Error(`Active turn_context has no effort in ${path}`);
        }
        if (activeContext && (activeContext.model !== model || activeContext.effort !== effort)) {
          throw new Error(`Conflicting turn_context in active turn in ${path}`);
        }
        activeContext = { model, effort };
      }
    }
  }
  if (!activeTurnId) throw new Error(`No active Codex turn in ${path}`);
  if (!activeContext) throw new Error(`No matching turn_context for active turn in ${path}`);
  return {
    turnId: activeTurnId,
    model: activeContext.model,
    effort: activeContext.effort,
    completedTurns,
  };
}

/** Establish identity before dismissing a session. A later matching metadata record is a copy. */
function sessionMayBeTerraWorker(
  text: string,
  path: string,
  expected: { parent: string; taskPath: string },
): boolean {
  const lines = text.split("\n");
  if (lines.length < 2 || !lines[0]) {
    throw new Error(`Cannot establish session identity in ${path}`);
  }
  const related = (row: unknown, first: boolean): boolean => {
    if (!isRecord(row) || row.type !== "session_meta" || !isRecord(row.payload)) {
      throw new Error(`Cannot establish session identity in ${path}`);
    }
    const meta = row.payload;
    if (
      typeof meta.id !== "string" || !CODEX_UUID_RE.test(meta.id) ||
      (first && !basename(path).endsWith(`-${meta.id}.jsonl`))
    ) {
      throw new Error(`Cannot establish session identity in ${path}`);
    }
    if (typeof meta.source === "string" && meta.source) {
      if (
        (meta.thread_source !== undefined && meta.thread_source !== "user") ||
        (meta.parent_thread_id !== undefined && meta.parent_thread_id !== null) ||
        (["cli", "vscode"].includes(meta.source) && meta.originator !== undefined &&
          meta.originator !== "codex-tui")
      ) {
        throw new Error(`Conflicting session identity in ${path}`);
      }
      return false;
    }
    const source = isRecord(meta.source) ? meta.source : {};
    const subagent = isRecord(source.subagent) ? source.subagent : {};
    const spawn = isRecord(subagent.thread_spawn) ? subagent.thread_spawn : {};
    // A guardian review of a different parent is a distinct native session kind, not a worker.
    // Still scan later records for copied worker metadata before dismissing the file.
    if (
      meta.thread_source === "guardian_review" &&
      typeof meta.parent_thread_id === "string" && CODEX_UUID_RE.test(meta.parent_thread_id) &&
      meta.parent_thread_id !== expected.parent &&
      Object.keys(source).length === 1 && Object.keys(subagent).length === 1 &&
      typeof subagent.other === "string" && subagent.other.length > 0
    ) return false;
    if (
      typeof spawn.parent_thread_id !== "string" || !CODEX_UUID_RE.test(spawn.parent_thread_id) ||
      typeof spawn.agent_path !== "string" || !spawn.agent_path ||
      (meta.thread_source !== undefined && meta.thread_source !== "subagent") ||
      (meta.parent_thread_id !== undefined && meta.parent_thread_id !== null &&
        meta.parent_thread_id !== spawn.parent_thread_id)
    ) {
      throw new Error(`Cannot establish session identity in ${path}`);
    }
    return spawn.parent_thread_id === expected.parent && spawn.agent_path === expected.taskPath;
  };
  let first: unknown;
  try {
    first = JSON.parse(lines[0]);
  } catch {
    throw new Error(`Cannot establish session identity in ${path}`);
  }
  if (related(first, true)) return true;
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      // An incomplete, clearly non-metadata native row cannot be a copied worker identity. A
      // missing/ambiguous type or any possible metadata fragment must still fail closed.
      const nonMeta =
        /^\s*\{\s*(?:"timestamp"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?"type"\s*:\s*"(?:response_item|event_msg|turn_context)"\s*[,}]/
          .test(line);
      const incompleteType = /"type"\s*:\s*(?:"([^"]*)?)?$/.exec(line);
      const couldBeMeta = incompleteType &&
        (incompleteType[1] === undefined || "session_meta".startsWith(incompleteType[1]));
      // Plain text with no object opener or quote cannot contain a JSON metadata row.
      const plainText = !line.includes("{") && !line.includes('"');
      if ((!nonMeta && !plainText) || couldBeMeta || /"type"\s*:\s*"session_meta"/.test(line)) {
        throw new Error(`Cannot rule out copied worker metadata in ${path}`);
      }
      continue;
    }
    if (isRecord(row) && row.type === "session_meta" && related(row, false)) {
      throw new Error(`Copied worker metadata in ${path}`);
    }
  }
  return false;
}

function matchingTerraRepairWorkers(
  sessions: { path: string; text: string }[],
  expected: { parent: string; taskPath: string; after: string },
): { threadId: string; path: string; turnId: string }[] {
  const after = Date.parse(expected.after);
  if (
    !Number.isFinite(after) || !CODEX_UUID_RE.test(expected.parent) ||
    !/^\/root\/[a-z0-9_]+$/.test(expected.taskPath)
  ) {
    throw new Error("Invalid Terra assignment evidence");
  }
  const candidates: { threadId: string; path: string; turnId: string }[] = [];
  for (const session of sessions) {
    if (!sessionMayBeTerraWorker(session.text, session.path, expected)) continue;
    if (session.text && !session.text.endsWith("\n")) {
      throw new Error(`Incomplete session record in ${session.path}`);
    }
    const records = parseCompleteSessionRecords(session.text, session.path);
    const metas = records.filter((r) => r.type === "session_meta");
    const meta = soleSessionMeta(session.text, session.path);
    const source = isRecord(meta.source) ? meta.source : {};
    const subagent = isRecord(source.subagent) ? source.subagent : {};
    const spawn = isRecord(subagent.thread_spawn) ? subagent.thread_spawn : {};
    const started = Date.parse(String(metas[0].timestamp ?? ""));
    if (
      typeof meta.id !== "string" || !CODEX_UUID_RE.test(meta.id) || meta.id === expected.parent ||
      !basename(session.path).endsWith(`-${meta.id}.jsonl`) ||
      records[0] !== metas[0] ||
      spawn.depth !== 1 || spawn.parent_thread_id !== expected.parent ||
      spawn.agent_path !== expected.taskPath || !Number.isFinite(started) || started <= after ||
      (meta.parent_thread_id != null && meta.parent_thread_id !== expected.parent) ||
      (meta.thread_source !== undefined && meta.thread_source !== "subagent") ||
      (meta.originator !== undefined && meta.originator !== "codex-tui")
    ) {
      throw new Error(`Invalid Terra worker metadata in ${session.path}`);
    }
    const active = readCodexActiveTurn(session.text, session.path);
    for (const row of records.filter((r) => r.type === "turn_context")) {
      if (
        !isRecord(row.payload) || row.payload.model !== "gpt-6.1-terra" ||
        row.payload.effort !== "xhigh"
      ) {
        throw new Error(`Terra worker model or effort changed in ${session.path}`);
      }
    }
    if (active.model !== "gpt-6.1-terra" || active.effort !== "xhigh") {
      throw new Error(`Terra worker model or effort does not match in ${session.path}`);
    }
    candidates.push({ threadId: meta.id, path: session.path, turnId: active.turnId });
  }
  return candidates;
}

/** Read-only selection from a complete, independently discovered set of session snapshots. */
export function selectTerraRepairWorker(
  sessions: { path: string; text: string }[],
  expected: { parent: string; taskPath: string; after: string },
): { threadId: string; path: string; turnId: string } {
  const candidates = matchingTerraRepairWorkers(sessions, expected);
  if (candidates.length !== 1) throw new Error("Expected exactly one direct Terra repair worker");
  return candidates[0];
}

/** Discover the full session set from the configured native store; never accept a supplied list. */
export async function findTerraRepairWorker(
  expected: { parent: string; taskPath: string; after: string },
  options: Pick<RunningModelOptions, "env"> & {
    readSession?: (path: string) => Promise<string>;
  } = {},
): Promise<{ threadId: string; path: string; turnId: string }> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const home = env("CODEX_HOME") || (env("HOME") ? join(env("HOME")!, ".codex") : undefined);
  if (!home) throw new Error("Cannot locate Codex sessions");
  const directory = await Deno.realPath(join(home, "sessions"));
  const paths = await findCodexFiles(directory, ".jsonl");
  const realPaths = new Map<string, string>();
  const readSession = options.readSession ?? ((path: string) => Deno.readTextFile(path));
  const candidates: { threadId: string; path: string; turnId: string }[] = [];
  for (const path of paths) {
    const real = await Deno.realPath(path);
    const rel = relative(directory, real);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("Codex session is outside the session store");
    }
    realPaths.set(path, real);
    candidates.push(
      ...matchingTerraRepairWorkers([{ path, text: await readSession(real) }], expected),
    );
    if (candidates.length > 1) throw new Error("Expected exactly one direct Terra repair worker");
  }
  if (candidates.length !== 1) throw new Error("Expected exactly one direct Terra repair worker");
  const afterPaths = await findCodexFiles(directory, ".jsonl");
  const beforeSet = new Set(paths);
  const afterSet = new Set(afterPaths);
  if (paths.some((path) => !afterSet.has(path))) {
    throw new Error("Codex session set changed during worker selection");
  }
  for (const path of afterPaths.filter((entry) => !beforeSet.has(entry))) {
    const real = await Deno.realPath(path);
    const rel = relative(directory, real);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("Codex session is outside the session store");
    }
    if (matchingTerraRepairWorkers([{ path, text: await readSession(real) }], expected).length) {
      throw new Error("Expected exactly one direct Terra repair worker");
    }
  }
  const selected = candidates[0];
  const real = await Deno.realPath(selected.path);
  if (real !== realPaths.get(selected.path)) throw new Error("Terra worker session path changed");
  const current = matchingTerraRepairWorkers([{
    path: selected.path,
    text: await readSession(real),
  }], expected);
  if (
    current.length !== 1 || current[0].threadId !== selected.threadId ||
    current[0].turnId !== selected.turnId
  ) {
    throw new Error("Terra worker changed during selection");
  }
  const finalPaths = await findCodexFiles(directory, ".jsonl");
  const finalSet = new Set(finalPaths);
  if (afterPaths.length !== finalPaths.length || afterPaths.some((path) => !finalSet.has(path))) {
    throw new Error("Codex session set changed during worker selection");
  }
  return current[0];
}

/** Read this Codex session's record and sole `session_meta`, without judging any turn's model. */
export async function readCodexSessionWithMeta(
  options: Pick<RunningModelOptions, "env"> = {},
): Promise<
  { threadId: string; path: string; text: string; sessionMeta: Record<string, unknown> }
> {
  const { threadId, path, text } = await readCodexSession(options);
  const sessionMeta = soleSessionMeta(text, path);
  if (sessionMeta.id !== threadId) {
    throw new Error(`Session metadata id does not match the current thread in ${path}`);
  }
  return { threadId, path, text, sessionMeta };
}

/** The signature for a model recorded on one particular turn. */
export async function codexAuthor(
  model: string,
  options: RunningModelOptions = {},
): Promise<string> {
  return `Codex — ${await soleRosterEntry(model, options)}`;
}

/** Read this Codex session's identity from its own rollout and the author roster. */
export async function readCodexIdentity(options: RunningModelOptions = {}): Promise<CodexIdentity> {
  const { threadId, path, text, sessionMeta } = await readCodexSessionWithMeta(options);
  const model = lastTurnModel(text, path);
  const rosterName = await soleRosterEntry(model, options);
  return {
    threadId,
    sessionPath: path,
    model,
    rosterName,
    author: `Codex — ${rosterName}`,
    sessionMeta,
    sessionText: text,
  };
}

/** Read this Codex worker session's identity, active turn, model and effort from one snapshot. */
export async function readCodexWorkerTurnIdentity(
  options: RunningModelOptions = {},
): Promise<CodexWorkerTurnIdentity> {
  const { threadId, path, text } = await readCodexSession(options);
  const sessionMeta = soleSessionMeta(text, path);
  if (sessionMeta.id !== threadId) {
    throw new Error(`Session metadata id does not match the current thread in ${path}`);
  }
  const active = readCodexActiveTurn(text, path);
  if (lastTurnModel(text, path) !== active.model) {
    throw new Error(`Newest turn_context model disagrees with active turn in ${path}`);
  }
  const rosterName = await soleRosterEntry(active.model, options);
  return {
    threadId,
    sessionPath: path,
    sessionText: text,
    model: active.model,
    effort: active.effort,
    turnId: active.turnId,
    completedTurns: active.completedTurns,
    rosterName,
    author: `Codex — ${rosterName}`,
    sessionMeta,
  };
}

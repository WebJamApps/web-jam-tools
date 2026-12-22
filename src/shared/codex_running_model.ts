import { join } from "@std/path";
import { readCodexSession as readCodexSessionFromHookLib } from "../../hooks/lib/codex_session_reader.ts";

export interface InvocationContext {
  conversationId?: string;
  modelName?: string;
  transcriptPath?: string;
}

/** What a signature covers, so its author can be matched to the turn that did that work. */
export interface SignedWork {
  /** Files holding the signed text. */
  files?: string[];
  /** The checkout holding the signed commits. */
  dir?: string;
  /** A fix comment, which the publishing session may sign as well as the worker. */
  fix?: boolean;
}

export interface RunningModelOptions {
  work?: SignedWork;
  /** How long to wait for a running call to reach the transcript; shortened only by tests. */
  callWaitMs?: number;
  env?: (name: string) => string | undefined;
  readRoster?: () => Promise<string[]>;
  invocationContext?: InvocationContext | null;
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
 * must be the one recorded by the turn responsible for the work.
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
  /** The payload of the session's single `session_meta` record. */
  sessionMeta: Record<string, unknown>;
}

/**
 * The single `session_meta` payload. An incomplete line may be a newer turn, so it also refuses.
 */
function soleSessionMeta(text: string, path: string): Record<string, unknown> {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const metadata: Record<string, unknown>[] = [];
  for (const line of lines) {
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      throw new Error(`Cannot read complete session records from ${path}`);
    }
    if (isRecord(record) && record.type === "session_meta") {
      if (!isRecord(record.payload)) throw new Error(`Invalid session_meta in ${path}`);
      metadata.push(record.payload);
    }
  }
  if (metadata.length !== 1) throw new Error(`Expected one session_meta in ${path}`);
  return metadata[0];
}

/** Read this Codex session's identity from its own rollout and the author roster. */
export async function readCodexIdentity(options: RunningModelOptions = {}): Promise<CodexIdentity> {
  const { threadId, path, text } = await readCodexSession(options);
  const model = lastTurnModel(text, path);
  const sessionMeta = soleSessionMeta(text, path);
  if (sessionMeta.id !== threadId) {
    throw new Error(`Session metadata id does not match the current thread in ${path}`);
  }
  const rosterName = await soleRosterEntry(model, options);
  return {
    threadId,
    sessionPath: path,
    model,
    rosterName,
    author: `Codex — ${rosterName}`,
    sessionMeta,
  };
}

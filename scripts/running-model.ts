import { join } from "@std/path";
import {
  codexRunningModel,
  readAuthorRoster,
  type RunningModelOptions,
} from "../src/shared/codex_running_model.ts";
import {
  extractEntryModel,
  parseTranscriptJsonl,
  selectSessionModel,
  type TranscriptEntry,
} from "../hooks/lib/select_transcript_entry.ts";
import { agyModelLabel } from "../hooks/lib/check_agy_model.ts";
import { verifyAgyIdentity } from "../hooks/lib/agy_identity.ts";
import { SessionGoneError } from "../hooks/lib/codex_session_reader.ts";

function uniqueRosterModel(model: string, matches: string[]): string {
  if (matches.length === 0) throw new Error(`Model ${model} has no author roster entry`);
  if (matches.length !== 1) throw new Error(`Two author roster entries stand for ${model}`);
  return matches[0];
}

export function matchesClaudeModel(model: string, entry: string): boolean {
  if (!entry.startsWith("Claude ")) return false;
  const slug = entry.toLowerCase().replaceAll(" ", "-").replaceAll(".", "-");
  if (model === slug) return true;
  if (!model.startsWith(`${slug}-`)) return false;
  const suffix = model.slice(slug.length + 1);
  // Opus is deliberately unversioned in the roster; versioned entries may carry a date.
  return /\d/.test(entry) ? /^\d{8}$/.test(suffix) : /^\d+(?:-\d+)*$/.test(suffix);
}

export async function claudeSessionRecord(
  sessionId: string,
  userHome: string | undefined,
): Promise<string> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(sessionId)) {
    throw new Error("CLAUDE_CODE_SESSION_ID is not a safe session id");
  }
  if (!userHome) throw new Error("Cannot locate Claude Code sessions: HOME is unset");
  const projects = join(userHome, ".claude", "projects");
  const files: string[] = [];
  for await (const entry of Deno.readDir(projects)) {
    if (!entry.isDirectory) continue;
    const candidate = join(projects, entry.name, `${sessionId}.jsonl`);
    try {
      if ((await Deno.stat(candidate)).isFile) files.push(candidate);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  if (files.length !== 1) {
    throw new (files.length ? Error : SessionGoneError)(
      `Expected one Claude Code record for ${sessionId} under ${projects}; found ${files.length}`,
    );
  }
  return files[0];
}

/** Whether an entry came from the assistant. A synthetic API error does too, though no turn ran. */
export const isClaudeReply = (entry: TranscriptEntry): boolean =>
  entry.type === "assistant" || entry.message?.role === "assistant";

/** The model of a turn that really ran, or "" for any other entry, such as a synthetic API error. */
const claudeTurnModel = (entry: TranscriptEntry): string =>
  isClaudeReply(entry) && entry.isApiErrorMessage !== true ? extractEntryModel(entry) : "";

/** Resolve a main or helper Claude record through the same sole author roster. */
export async function claudeRecordedAuthor(
  path: string,
  options: RunningModelOptions = {},
  helper = false,
): Promise<string> {
  const entries = parseTranscriptJsonl(await Deno.readTextFile(path));
  const latest = entries.findLast((entry) =>
    (helper || entry.isSidechain !== true) && claudeTurnModel(entry) !== ""
  );
  const model = selectSessionModel(latest ? [{ ...latest, isSidechain: false }] : []);
  if (!model) {
    throw new Error(`The newest Claude Code assistant entry has no recorded model: ${path}`);
  }
  const roster = await (options.readRoster ?? readAuthorRoster)();
  return uniqueRosterModel(model, roster.filter((entry) => matchesClaudeModel(model, entry)));
}

const AGY_ROSTER_ALIASES: Record<string, readonly string[]> = {
  "Gemini Helium": ["Gemini Helium", "gemini-helium-high", "Gemini Helium (High)"],
  "Gemini Hydrogen": ["Gemini Hydrogen", "gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"],
  "Gemini Neon": ["Gemini Neon", "gemini-4-neon-high", "Gemini 4 Neon (High)"],
  "Gemini Carbon": ["Gemini Carbon", "gemini-4-carbon-high", "Gemini 4 Carbon (High)"],
  "Claude Sonnet 5.5": ["Claude Sonnet 5.5", "claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"],
  "Claude Opus": ["Claude Opus", "claude-opus-5-5-high", "Claude Opus 5.5 (High)"],
};

/** An exact alias, or any effort of the approved model whose label keys the same roster entry. */
function matchesAgyModel(model: string, entry: string): boolean {
  // Own keys only: a roster entry like "toString" must not resolve to an inherited function.
  const aliases = Object.hasOwn(AGY_ROSTER_ALIASES, entry) ? AGY_ROSTER_ALIASES[entry] : undefined;
  if (!aliases) return false;
  if (aliases.includes(model)) return true;
  const label = agyModelLabel(model);
  return label !== undefined && aliases.some((alias) => agyModelLabel(alias) === label);
}

/**
 * The author an agy launch signs with, for the exact model the launcher is about to start. It uses
 * the same mapping as the recorded-model reader, so any effort of one model gives one author. It
 * takes only an exact slug or display name, never a bare roster name, and it is not evidence of what
 * ran: signing still reads the recorded conversation.
 */
export function agyLaunchAuthor(model: string, roster: string[]): string {
  if (agyModelLabel(model) === undefined) {
    throw new Error(`${JSON.stringify(model)} is not an approved agy model`);
  }
  const matches = roster.filter((entry) => matchesAgyModel(model, entry));
  return `agy — ${uniqueRosterModel(model, matches)}`;
}

function safeEnv(env: (name: string) => string | undefined, name: string): string | undefined {
  try {
    return env(name);
  } catch {
    return undefined;
  }
}

/** Resolve the current surface's recorded model, never falling back from an identified session. */
export async function resolveRunningModel(options: RunningModelOptions = {}): Promise<string> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const codexId = safeEnv(env, "CODEX_THREAD_ID");
  const claudeId = safeEnv(env, "CLAUDE_CODE_SESSION_ID");
  const agyId = safeEnv(env, "AGY_CONVERSATION_ID") || options.invocationContext?.conversationId;

  if (codexId && claudeId) throw new Error("Two tools claim the session: Codex and Claude Code");
  if (codexId && agyId) throw new Error("Two tools claim the session: Codex and agy");
  if (claudeId && agyId) throw new Error("Two tools claim the session: Claude Code and agy");

  if (codexId) {
    const signature = await codexRunningModel({ ...options, env });
    return signature.slice("Codex — ".length);
  }
  const roster = await (options.readRoster ?? readAuthorRoster)();
  if (claudeId) {
    const path = await claudeSessionRecord(claudeId, env("HOME"));
    return await claudeRecordedAuthor(path, {
      ...options,
      readRoster: () => Promise.resolve(roster),
    });
  }

  if (options.invocationContext === null) {
    throw new Error("Missing trusted invocation context");
  }

  const hasExplicitContext = options.invocationContext !== undefined;
  const contextConversationId = hasExplicitContext
    ? options.invocationContext!.conversationId
    : safeEnv(env, "AGY_CONVERSATION_ID");
  const contextModelName = hasExplicitContext
    ? options.invocationContext!.modelName
    : safeEnv(env, "AGY_MODEL_NAME");
  const contextTranscriptPath = hasExplicitContext
    ? options.invocationContext!.transcriptPath
    : safeEnv(env, "AGY_TRANSCRIPT_PATH");

  if (contextConversationId === undefined) {
    throw new Error("Missing trusted invocation context");
  }

  // Never let an explicit invocationContext silently fall back to ambient AGY_* env vars.
  const verifyEnv = hasExplicitContext
    ? (name: string) =>
      name === "AGY_CONVERSATION_ID" || name === "AGY_MODEL_NAME" ||
        name === "AGY_TRANSCRIPT_PATH"
        ? undefined
        : env(name)
    : env;

  const verified = await verifyAgyIdentity({
    env: verifyEnv,
    conversationId: contextConversationId,
    modelName: hasExplicitContext ? (contextModelName ?? "") : contextModelName,
    transcriptPath: hasExplicitContext ? (contextTranscriptPath ?? "") : contextTranscriptPath,
    ...(options.now ? { now: options.now } : {}),
  });
  if (!verified.ok) {
    throw new Error(verified.reason);
  }

  const modelName = verified.record.modelName;
  return uniqueRosterModel(modelName, roster.filter((entry) => matchesAgyModel(modelName, entry)));
}

export async function runRunningModel(
  options: RunningModelOptions = {},
  stdout: (text: string) => void = console.log,
  stderr: (text: string) => void = console.error,
): Promise<number> {
  try {
    stdout(await resolveRunningModel(options));
    return 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    stderr(`Cannot tell the running model: ${reason}`);
    return 1;
  }
}

/** `--agy-launch-author <model>`, for scripts/handle-agy-tasks.sh. */
export async function runAgyLaunchAuthor(
  args: string[],
  readRoster: () => Promise<string[]> = readAuthorRoster,
  stdout: (text: string) => void = console.log,
  stderr: (text: string) => void = console.error,
): Promise<number> {
  try {
    if (args.length !== 1) throw new Error("Name exactly one agy model");
    stdout(agyLaunchAuthor(args[0], await readRoster()));
    return 0;
  } catch (error) {
    stderr(`Cannot name the launch author: ${error instanceof Error ? error.message : error}`);
    return 1;
  }
}

if (import.meta.main) {
  Deno.exit(
    Deno.args[0] === "--agy-launch-author"
      ? await runAgyLaunchAuthor(Deno.args.slice(1))
      : await runRunningModel(),
  );
}

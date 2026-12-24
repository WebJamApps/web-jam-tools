/** Provenance-checked direct human messages from the coordinator's own session. */
import {
  type CodexSkillCall,
  codexSkillCall,
  isHumanStartedCodexMeta,
} from "../../hooks/lib/codex_session_reader.ts";
import {
  isUserTurnBoundary,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import { readCodexSession } from "../shared/codex_running_model.ts";
import {
  callingReply,
  type ClaudeRecord,
  currentBranch,
  type ListedCall,
  readClaudeRecord,
} from "./claude_session.ts";
import { type CodexTurn, CodexTurns } from "./codex_turns.ts";
import {
  type CoordinatorTool,
  PERMITTED_CLAUDE_MODELS,
  PERMITTED_COORDINATORS,
} from "./identity.ts";

export interface HumanMessage {
  text: string;
  messageId: string;
  timestamp: string;
  /** Claude Code only: whether the tool itself recorded this as a skill command that Josh ran. */
  command?: boolean;
  /** Claude Code only: whether Josh sent this before the current command was called. */
  beforeCall?: boolean;
}

/** One message of a coordinator's conversation: what Josh sent, or what he was shown. */
export type ConversationMessage = { josh: HumanMessage } | ShownText;

export interface ShownText {
  shown: string;
  sentAt: number;
  /** Whether a model that may coordinate wrote it in this very session. */
  coordinator: boolean;
}

const isCoordinatorModel = (model: unknown) =>
  PERMITTED_COORDINATORS.some((entry) => entry.toLowerCase().replaceAll(" ", "-") === model);

const sentByJosh = (messages: ConversationMessage[]): HumanMessage[] =>
  messages.flatMap((message) => "josh" in message ? [message.josh] : []);

/** The text of a reply, without its tool calls or reasoning. */
const shownText = (content: unknown, type: "text" | "output_text"): string =>
  Array.isArray(content)
    ? content.filter((part) => part?.type === type && typeof part.text === "string")
      .map((part) => part.text).join("\n")
    : "";

export interface HumanSkillCall extends CodexSkillCall {
  messageId: string;
  timestamp: string;
  beforeCall?: boolean;
  cancelled: boolean;
}

/** Read only user.text provenance; injected instructions and other turns carry no authority. */
export function humanMessages(rollout: string): HumanMessage[] {
  return sentByJosh(codexConversation(rollout));
}

function codexConversation(rollout: string, acting = false): ConversationMessage[] {
  const messages: ({ josh: HumanMessage } | (ShownText & { turn?: CodexTurn }))[] = [];
  const turns = new CodexTurns();
  for (const line of rollout.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error("The initiating session record is unreadable");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid session record");
    }
    const entry = value as Record<string, unknown>;
    const p = entry.payload;
    const reply = p as Record<string, unknown> | undefined;
    turns.observe(entry);
    if (
      entry.type === "response_item" && reply?.type === "message" && reply.role === "assistant"
    ) {
      const own = reply.internal_chat_message_metadata_passthrough as
        | { turn_id?: unknown }
        | undefined;
      messages.push({
        shown: shownText(reply.content, "output_text"),
        sentAt: Date.parse(String(entry.timestamp)),
        coordinator: own?.turn_id === undefined || own.turn_id === turns.open?.id,
        turn: turns.open,
      });
    }
    if (
      entry.type === "response_item" && p && typeof p === "object" && !Array.isArray(p) &&
      (p as Record<string, unknown>).type === "message" &&
      (p as Record<string, unknown>).role === "user"
    ) {
      const meta = (p as Record<string, unknown>).internal_chat_message_metadata_passthrough;
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
        throw new Error("The user message provenance is missing");
      }
      const kinds = (meta as Record<string, unknown>).content_item_kinds;
      if (
        !Array.isArray(kinds) || !kinds.length || kinds.some((kind) => typeof kind !== "string")
      ) {
        throw new Error("The user message provenance is ambiguous");
      }
      if (kinds.length === 1 && kinds[0] === "user.text") {
        const payload = p as Record<string, unknown>;
        const content = payload.content;
        if (
          !Array.isArray(content) || !content.length || content.some((part) =>
            !part || typeof part !== "object" || part.type !== "input_text" ||
            typeof part.text !== "string"
          ) || typeof payload.id !== "string" || !payload.id.trim() ||
          typeof entry.timestamp !== "string" ||
          !Number.isFinite(Date.parse(entry.timestamp))
        ) {
          throw new Error("The human request cannot be read");
        }
        messages.push({
          josh: {
            text: content.map((part) =>
              part.text
            ).join("\n"),
            messageId: payload.id,
            timestamp: entry.timestamp,
          },
        });
      } else if (
        !kinds.every((kind) =>
          [
            "agents_md.instructions",
            "environments.environment_context",
            "skills.selected_skill_instructions",
          ].includes(kind)
        )
      ) {
        throw new Error("The user message provenance is ambiguous");
      }
    }
  }
  if (acting && !isCoordinatorModel(turns.modelOf(turns.open))) {
    throw new Error("The current Codex turn does not name one coordinator model");
  }
  return messages.map((message) => {
    if ("josh" in message) return message;
    const { turn, ...shown } = message;
    const coordinator = shown.coordinator && isCoordinatorModel(turns.modelOf(turn));
    return { ...shown, coordinator };
  });
}

/** How Claude Code stores a typed skill command. The skill's own text is a separate row. */
const CLAUDE_COMMAND =
  /^<command-message>([^<]*)<\/command-message>\s*<command-name>\/([^<\s]+)<\/command-name>(?:\s*<command-args>([\s\S]*)<\/command-args>)?\s*$/;

function claudeText(content: unknown): string {
  if (typeof content === "string") return content;
  if (
    !Array.isArray(content) || !content.length ||
    content.some((part) =>
      !part || typeof part !== "object" ||
      !(part.type === "image" || (part.type === "text" && typeof part.text === "string"))
    )
  ) throw new Error("The human request cannot be read");
  return content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
}

/** What Josh sent in one row, or null for a row that carries no human authority. */
function claudeHumanText(
  row: TranscriptEntry,
  sessionId: string,
): { text: string; command: boolean } | null {
  const attachment = row.attachment as Record<string, unknown> | undefined;
  // A message sent while Claude is working is stored as an attachment.
  const queued = row.type === "attachment" && attachment?.type === "queued_command" &&
      attachment.commandMode === "prompt"
    ? attachment
    : undefined;
  if (!queued && (row.type !== "user" || !isUserTurnBoundary(row))) return null;
  const origin = (queued ?? row).origin as { kind?: unknown } | null | undefined;
  if (
    origin?.kind !== "human" || row.isMeta === true || row.isSidechain === true ||
    row.entrypoint !== "cli" ||
    // Branching or replaying a session copies messages that were sent to a different one.
    row.sessionId !== sessionId || row.forkedFrom !== undefined
  ) return null;
  const text = claudeText(queued ? queued.prompt : row.message?.content);
  // Only Claude Code's own rows leave out how the text was entered. Typed or pasted text that
  // looks like a command, stored or not, stays ordinary text.
  if (queued || row.promptSource !== undefined || !text.startsWith("<command-")) {
    return { text, command: false };
  }
  const command = CLAUDE_COMMAND.exec(text);
  if (!command || command[1] !== command[2]) throw new Error("The human request cannot be read");
  return { text: `/${command[2]} ${command[3] ?? ""}`.trim(), command: true };
}

/** Read what Josh sent to the main conversation. A withdrawn message carries no authority. */
export function claudeHumanMessages(record: ClaudeRecord): HumanMessage[] {
  return sentByJosh(claudeConversation(record));
}

function claudeConversation(record: ClaudeRecord, call?: ListedCall): ConversationMessage[] {
  const branch = currentBranch(record.rows);
  // Claude Code lists a call before it runs, but can save the reply that made it later.
  const listed = record.rows.findIndex((row) =>
    row.type === "call-started" && row.toolUseId === call?.id
  );
  const caller = call && callingReply(record, branch, call)?.row;
  const called = branch.findIndex((row) => row.uuid === caller);
  return branch.flatMap((row, index): ConversationMessage[] => {
    if (row.type === "assistant") {
      return [{
        shown: shownText(row.message?.content, "text"),
        sentAt: Date.parse(String(row.timestamp)),
        coordinator: row.entrypoint === "cli" && row.sessionId === record.sessionId &&
          row.forkedFrom === undefined && row.isApiErrorMessage !== true &&
          PERMITTED_CLAUDE_MODELS.includes(String(row.message?.model)),
      }];
    }
    const sent = claudeHumanText(row, record.sessionId);
    if (sent === null) return [];
    if (typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp))) {
      throw new Error("The human request cannot be read");
    }
    return [{
      josh: {
        ...sent,
        messageId: row.uuid as string,
        timestamp: row.timestamp,
        beforeCall: index < called && record.rows.indexOf(row) < listed,
      },
    }];
  });
}

/** Whether a Codex record holds exactly this session, started by Josh. */
export function hasValidHumanSessionMeta(text: string, sessionId: string): boolean {
  const metas: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const row = parsed as Record<string, unknown>;
    if (row.type === "session_meta") {
      if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) {
        return false;
      }
      metas.push(row.payload as Record<string, unknown>);
    }
  }
  return metas.length === 1 && metas[0].id === sessionId && isHumanStartedCodexMeta(metas[0]);
}

/**
 * Read one coordinator session's conversation from the tool that held it. With `acting`, the
 * Codex turn in progress must also name one coordinator model.
 */
export async function readConversation(
  session: { tool: CoordinatorTool; sessionId: string; call?: ListedCall },
  options: { env?: (name: string) => string | undefined; acting?: boolean } = {},
): Promise<ConversationMessage[]> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (session.tool === "claude-code") {
    return claudeConversation(await readClaudeRecord(session.sessionId, env), session.call);
  }
  const { text } = await readCodexSession({
    env: (name) => name === "CODEX_THREAD_ID" ? session.sessionId : env(name),
  });
  if (!hasValidHumanSessionMeta(text, session.sessionId)) {
    throw new Error("The Codex session's own record cannot be verified");
  }
  return codexConversation(text, options.acting);
}

/** Read only what Josh sent to one coordinator session. */
export async function readHumanMessages(
  session: { tool: CoordinatorTool; sessionId: string; call?: ListedCall },
  options: { env?: (name: string) => string | undefined } = {},
): Promise<HumanMessage[]> {
  return sentByJosh(await readConversation(session, options));
}

/** The skill call that one message makes, or null for ordinary text. */
export function skillCallIn(message: HumanMessage): CodexSkillCall | null {
  return message.command === false ? null : codexSkillCall(message.text);
}

const BEFORE_STOP =
  "^(?:(?:yes|no|ok(?:ay)?|actually|sorry|so|and|but|then|just|please|(?:can|could|would|will) you)\\b[\\s,:]*)*";
const STOPS = new RegExp(
  `${BEFORE_STOP}(?:cancel|stop|pause|abort|halt|do not continue|don['’]t continue)\\b`,
  "i",
);
/** A later clause that is only a stop. "Stop using mocks" there is about something else. */
const ONLY_STOPS = new RegExp(
  `${BEFORE_STOP}(?:(?:let['’]?s|(?:i|we) (?:want|need)(?: you)? to|(?:i|we)(?:['’]d| would) like(?: you)? to|` +
    `you (?:can|should|must|need to|have to)|(?:we|i) (?:should|must|have to)|go ahead and|time to) )?` +
    `(?:(?:cancel|stop|pause|abort|halt|scrap|abandon|end|kill|shut down)` +
    "(?: (?:it|this|that|everything|all(?: of (?:it|them|this))?|work(?:ing)?|director|" +
    "(?:the|this|that|my|all) (?:[\\w-]+ ){0,3}(?:run|work|queue|list|request|job|prs|pull requests)))?|" +
    "call (?:it|this|that|the run|everything) off|call off (?:the|this) (?:run|work)|never ?mind|" +
    "forget (?:it|that)|scratch that|(?:do not|don['’]t) (?:continue|go on|carry on))" +
    "(?: (?:please|now|right now|right away|immediately|at once|asap|already|entirely|completely|" +
    "altogether|for now|for good|here|today|tonight))*$",
  "i",
);
/** "If it fails, stop" does not stop anything yet. */
const CONDITION = /^(?:if|when|whenever|once|after|unless|until|before|while|as soon as)\b/i;

/** Whether one clause is nothing but a stop for all of the work. */
export const stopsEverything = (clause: string): boolean => ONLY_STOPS.test(clause);

/** Whether Josh's words call off the work under way, in any clause. */
export function callsOff(text: string): boolean {
  if (STOPS.test(text.trim())) return true;
  return text.split(/[.!?\n]+/).some((sentence) => {
    const clauses = sentence.replace(/\s+/g, " ").trim()
      .split(/\s*[,;:()–—]\s*|\s-\s|\s+(?=(?:and|but|so)\s)/i);
    const until = clauses.findIndex((clause) => CONDITION.test(clause));
    return clauses.slice(0, until < 0 ? undefined : until)
      .some(stopsEverything);
  });
}

/** Latest typed human skill call; later ordinary human messages do not replace it. */
export function latestHumanSkillCall(messages: string | HumanMessage[]): HumanSkillCall | null {
  let latest: HumanSkillCall | null = null;
  for (const message of typeof messages === "string" ? humanMessages(messages) : messages) {
    const call = skillCallIn(message);
    if (call) {
      latest = {
        ...call,
        messageId: message.messageId,
        timestamp: message.timestamp,
        beforeCall: message.beforeCall,
        cancelled: false,
      };
    } else if (latest && callsOff(message.text)) {
      latest.cancelled = true;
    }
  }
  return latest;
}

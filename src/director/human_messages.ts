/** Provenance-checked direct human messages from the coordinator's own session. */
import { humanTurns, readAgentMessages } from "../../hooks/lib/agent_messages.ts";
import {
  type CodexSkillCall,
  codexSkillCall,
  readCodexSession,
} from "../../hooks/lib/codex_session_reader.ts";
import {
  claudeHumanText,
  codexInput,
  hasValidHumanSessionMeta,
  type HumanMessage,
} from "../agent-message/prompts.ts";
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

export type { HumanMessage } from "../agent-message/prompts.ts";
export { hasValidHumanSessionMeta } from "../agent-message/prompts.ts";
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
    const user = codexInput(entry);
    if (user) messages.push({ josh: user });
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

/**
 * Read one coordinator session's conversation from the tool that held it. With `acting`, the
 * Codex turn in progress must also name one coordinator model.
 */
export async function readConversation(
  session: { tool: CoordinatorTool; sessionId: string; call?: ListedCall },
  options: {
    env?: (name: string) => string | undefined;
    acting?: boolean;
    readCodex?: typeof readCodexSession;
    recordingRefusal?: boolean;
  } = {},
): Promise<ConversationMessage[]> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const { sessionId } = session;
  const tool = session.tool === "claude-code" ? "claude" : "codex";
  let raw: string;
  let messages: ConversationMessage[];
  if (tool === "claude") {
    const record = await readClaudeRecord(sessionId, env);
    raw = record.raw;
    messages = claudeConversation(record, session.call);
  } else {
    const { text, threadId } = await (options.readCodex ?? readCodexSession)({
      env: (name) => name === "CODEX_THREAD_ID" ? sessionId : env(name),
    });
    if (threadId !== sessionId || !hasValidHumanSessionMeta(text, sessionId)) {
      throw new Error("The Codex session's own record cannot be verified");
    }
    raw = text;
    messages = codexConversation(text, options.acting);
  }
  const byId = new Map(sentByJosh(messages).map((m) => [m.messageId, m]));
  const history = readAgentMessages({ tool, session: sessionId }, raw, env("HOME") ?? "");
  const verified = humanTurns(history, (turn, later) => {
    // Recording that no worker started grants nothing. A bare number cannot be an
    // invocation or stop. All other uncertainties still prevent even this write.
    if (options.recordingRefusal && turn.text.trim() === "1") return true;
    // Only an independent invocation can replace a possible command or stop. A second
    // answer may resolve a bare numbered reply, never an uncertain invocation.
    return later.some(({ ref }) => {
      const message = byId.get(ref);
      if (!message) return false;
      const call = skillCallIn(message);
      return call?.name.split(":").at(-1) === "director" ||
        (turn.text.trim() === "1" &&
          (message.text.trim() === "1" || callsOff(message.text)));
    });
  });
  const ids = new Set(verified.map((turn) => turn.ref));
  return messages.filter((m) => !("josh" in m) || ids.has(m.josh.messageId));
}

/** Read only what Josh sent to one coordinator session. */
export async function readHumanMessages(
  session: { tool: CoordinatorTool; sessionId: string; call?: ListedCall },
  options: {
    env?: (name: string) => string | undefined;
    recordingRefusal?: boolean;
    readCodex?: typeof readCodexSession;
  } = {},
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
  `${BEFORE_STOP}(?:cancel|stop|pause|abort|halt|(?:do not|don['’]t) (?:continue|start this worker))\\b`,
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

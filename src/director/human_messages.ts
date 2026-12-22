/** Provenance-checked direct human messages from the coordinator's own session. */
import { type CodexSkillCall, codexSkillCall } from "../../hooks/lib/codex_session_reader.ts";
import {
  isUserTurnBoundary,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import { readCodexSession } from "../shared/codex_running_model.ts";
import { type ClaudeRecord, currentBranch, readClaudeRecord } from "./claude_session.ts";
import type { CoordinatorTool } from "./identity.ts";

export interface HumanMessage {
  text: string;
  messageId: string;
  timestamp: string;
  /** Claude Code only: whether the tool itself recorded this as a skill command that Josh ran. */
  command?: boolean;
  /** Claude Code only: whether Josh sent this before the reply that ran the current command. */
  beforeCall?: boolean;
}

/** One message of a coordinator's conversation: what Josh sent, or what he was shown. */
export type ConversationMessage = { josh: HumanMessage } | { shown: string };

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

function codexConversation(rollout: string): ConversationMessage[] {
  const messages: ConversationMessage[] = [];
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
    if (
      entry.type === "response_item" && reply?.type === "message" && reply.role === "assistant"
    ) {
      messages.push({ shown: shownText(reply.content, "output_text") });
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
  return messages;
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

function claudeConversation(record: ClaudeRecord, calledFrom?: string): ConversationMessage[] {
  const branch = currentBranch(record.rows);
  const call = branch.findIndex((row) => row.uuid === calledFrom);
  return branch.flatMap((row, index): ConversationMessage[] => {
    if (row.type === "assistant") return [{ shown: shownText(row.message?.content, "text") }];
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
        beforeCall: index < call,
      },
    }];
  });
}

/** Read one coordinator session's conversation from the tool that held it. */
export async function readConversation(
  session: { tool: CoordinatorTool; sessionId: string; calledFrom?: string },
  options: { env?: (name: string) => string | undefined } = {},
): Promise<ConversationMessage[]> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (session.tool === "claude-code") {
    return claudeConversation(await readClaudeRecord(session.sessionId, env), session.calledFrom);
  }
  const { text } = await readCodexSession({
    env: (name) => name === "CODEX_THREAD_ID" ? session.sessionId : env(name),
  });
  return codexConversation(text);
}

/** Read only what Josh sent to one coordinator session. */
export async function readHumanMessages(
  session: { tool: CoordinatorTool; sessionId: string; calledFrom?: string },
  options: { env?: (name: string) => string | undefined } = {},
): Promise<HumanMessage[]> {
  return sentByJosh(await readConversation(session, options));
}

/** Latest typed human skill call; later ordinary human messages do not replace it. */
export function latestHumanSkillCall(messages: string | HumanMessage[]): HumanSkillCall | null {
  let latest: HumanSkillCall | null = null;
  for (const message of typeof messages === "string" ? humanMessages(messages) : messages) {
    const call = message.command === false ? null : codexSkillCall(message.text);
    if (call) {
      latest = {
        ...call,
        messageId: message.messageId,
        timestamp: message.timestamp,
        beforeCall: message.beforeCall,
        cancelled: false,
      };
    } else if (
      latest &&
      /^(?:(?:yes|please|can you|could you)\b[\s,:]*)*(?:cancel|stop|pause|do not continue|don't continue)\b/i
        .test(message.text.trim())
    ) {
      latest.cancelled = true;
    }
  }
  return latest;
}

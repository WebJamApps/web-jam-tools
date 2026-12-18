/** Provenance-checked direct human messages from the coordinator rollout. */
import { type CodexSkillCall, codexSkillCall } from "../../hooks/lib/codex_session_reader.ts";
export interface HumanMessage {
  text: string;
  messageId: string;
  timestamp: string;
}

export interface HumanSkillCall extends CodexSkillCall {
  messageId: string;
  timestamp: string;
  cancelled: boolean;
}

/** Read only user.text provenance; injected instructions and other turns carry no authority. */
export function humanMessages(rollout: string): HumanMessage[] {
  const messages: HumanMessage[] = [];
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
          text: content.map((part) =>
            part.text
          ).join("\n"),
          messageId: payload.id,
          timestamp: entry.timestamp,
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

/** Latest typed human skill call; later ordinary human messages do not replace it. */
export function latestHumanSkillCall(rollout: string): HumanSkillCall | null {
  let latest: HumanSkillCall | null = null;
  for (const message of humanMessages(rollout)) {
    const call = codexSkillCall(message.text);
    if (call) {
      latest = {
        ...call,
        messageId: message.messageId,
        timestamp: message.timestamp,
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

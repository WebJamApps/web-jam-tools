/** Tool-native prompt identity and branch selection. This module also runs in standalone hooks. */
import {
  isUserTurnBoundary,
  queuedClaudePrompt,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";

const supportedSources = ["cli", "vscode"];
/** Returns true if `meta` describes a direct human-started Codex CLI or VS Code TUI session. */
export function isHumanStartedCodexMeta(meta: Record<string, unknown>): boolean {
  return typeof meta.source === "string" &&
    supportedSources.includes(meta.source) &&
    meta.originator === "codex-tui" &&
    (meta.thread_source === undefined || meta.thread_source === "user") &&
    (meta.parent_thread_id === undefined || meta.parent_thread_id === null);
}

export interface HumanMessage {
  text: string;
  messageId: string;
  timestamp: string;
  /** Verified ms timestamp when the operator typed this message (Antigravity `history.jsonl`). */
  typedAt?: number;
  /** Claude Code only: whether the tool itself recorded this as a skill command that Josh ran. */
  command?: boolean;
  /** Claude Code only: whether Josh sent this before the current command was called. */
  beforeCall?: boolean;
}

/**
 * The main conversation's rows on its current branch, oldest first. Rewinding leaves the withdrawn
 * messages in the file. Compaction starts a new chain and names the row that it continues from. That
 * row is not always saved. The last preserved message, which was on the branch too, then stands in.
 */
export function currentBranch(rows: readonly TranscriptEntry[]): TranscriptEntry[] {
  const position = new Map<string, number>();
  rows.forEach((row, index) => {
    if (typeof row.uuid !== "string") return;
    if (position.has(row.uuid)) throw new Error("The session record repeats a row");
    position.set(row.uuid, index);
  });
  const continuedFrom = (boundary: TranscriptEntry): number | undefined => {
    const metadata = boundary.compactMetadata as
      | { preservedSegment?: { tailUuid?: unknown } }
      | undefined;
    const known = [boundary.logicalParentUuid, metadata?.preservedSegment?.tailUuid]
      .flatMap((uuid) => typeof uuid === "string" ? position.get(uuid) ?? [] : []);
    return known.every((index) => index === known[0]) ? known[0] : undefined;
  };
  const branch: TranscriptEntry[] = [];
  let index = rows.findLastIndex((row) => typeof row.uuid === "string" && row.isSidechain !== true);
  while (index >= 0) {
    const row = rows[index];
    branch.push(row);
    if (typeof row.parentUuid !== "string" && row.subtype !== "compact_boundary") break;
    const parent = typeof row.parentUuid === "string"
      ? position.get(row.parentUuid)
      : continuedFrom(row);
    if (parent === undefined || parent >= index || rows[parent].isSidechain === true) {
      throw new Error("The session record's message order cannot be read");
    }
    index = parent;
  }
  return branch.reverse();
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
export function claudeHumanText(
  row: TranscriptEntry,
  sessionId: string,
): { text: string; command: boolean } | null {
  const queued = queuedClaudePrompt(row);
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
  if (!command) {
    // Older filing and delegation transcripts stored a single wrapper. Attribute
    // their typed text without treating them as Claude Code Director commands.
    const legacy =
      /^<command-(name|message)>\/?([\w:-]+)<\/command-\1>(?:\s*<command-args>([\s\S]*)<\/command-args>)?\s*$/
        .exec(text);
    if (legacy) return { text: `/${legacy[2]} ${legacy[3] ?? ""}`.trim(), command: false };
    throw new Error("The human request cannot be read");
  }
  if (command[1] !== command[2]) throw new Error("The human request cannot be read");
  return { text: `/${command[2]} ${command[3] ?? ""}`.trim(), command: true };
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

type Row = Record<string, unknown>;

function record(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : undefined;
}

function single(value: unknown): Row | undefined {
  return Array.isArray(value) && value.length === 1 ? record(value[0]) : undefined;
}

/** Codex also records harness feedback as a user-role message of kind "unknown".
 * Require both native records before treating it as non-human. Never trust markup alone. */
function verifiedHookPrompt(payload: Row, meta: Row, next?: Row, session?: string): boolean {
  const event = record(next?.payload);
  const item = record(event?.item);
  const fragment = single(item?.fragments);
  const part = single(payload.content);
  const provenance = record(single(meta.content_item_metadata)?.provenance);
  return provenance?.type === "harness" && provenance.hook === true &&
    !!session?.trim() && next?.type === "event_msg" && event?.type === "item_completed" &&
    event.thread_id === session && typeof meta.turn_id === "string" && !!meta.turn_id.trim() &&
    event.turn_id === meta.turn_id && item?.type === "HookPrompt" &&
    typeof payload.id === "string" && !!payload.id.trim() && item.id === payload.id &&
    typeof fragment?.hookRunId === "string" && !!fragment.hookRunId.trim() &&
    typeof fragment.text === "string" && part?.type === "input_text" &&
    part.text === `<hook_prompt hook_run_id="${fragment.hookRunId}">${fragment.text}</hook_prompt>`;
}

export function codexInput(
  entry: Row,
  { images = false, next, session }: { images?: boolean; next?: Row; session?: string } = {},
): HumanMessage | null {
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
    if (
      kinds.length === 1 && kinds[0] === "unknown" &&
      verifiedHookPrompt(p as Row, meta as Row, next, session)
    ) return null;
    const parts = (meta as Row).content_item_metadata;
    if (
      Array.isArray(parts) && parts.some((part) => record(record(part)?.provenance)?.hook === true)
    ) {
      throw new Error("The user message provenance is ambiguous");
    }
    if (kinds.length === 1 && kinds[0] === "user.text") {
      const payload = p as Record<string, unknown>;
      const content = payload.content;
      if (
        !Array.isArray(content) || !content.length || content.some((part) =>
          !part || typeof part !== "object" ||
          ((!images || part.type !== "input_image") &&
            (part.type !== "input_text" || typeof part.text !== "string"))
        ) || typeof payload.id !== "string" || !payload.id.trim() ||
        typeof entry.timestamp !== "string" ||
        !Number.isFinite(Date.parse(entry.timestamp))
      ) {
        throw new Error("The human request cannot be read");
      }
      return {
        text: content.filter((part) =>
          part.type === "input_text"
        ).map((part) => part.text).join("\n"),
        messageId: payload.id,
        timestamp: entry.timestamp,
      };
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
  return null;
}

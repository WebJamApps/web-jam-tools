/** Provenance-checked direct human messages from the coordinator's own session. */
import {
  humanTurns,
  readAgentMessages,
  UncertainAuthorship,
} from "../../hooks/lib/agent_messages.ts";
import { parseAntigravityBrainRoot } from "../../hooks/lib/agy_session_reader.ts";
import { agyModelLabel } from "../../hooks/lib/check_agy_model.ts";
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
  agyHistoryCheck3Error,
  type AgyHistoryEntry,
  type AgyListedCall,
  agyUnreadableCheck,
  isAgyUserRow,
  matchAgyTurns,
  matchAgyTurnsSync,
  parseAgyHistory,
  parseAgyTranscript,
  readAgyHistory,
  readAgyRecord,
} from "./agy_session.ts";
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

/** Neon's Check 4. The error keeps its type, which launch and recovery decisions depend on. */
const agyHumanTurns: typeof humanTurns = (history, superseded) => {
  try {
    return humanTurns(history, superseded);
  } catch (error) {
    if (error instanceof UncertainAuthorship) {
      const check = "4 (messages from other agents)";
      // One doubtful message needs a fresh request. An unreadable record needs repair first.
      error.message = history.kind === "uncertain"
        ? agyUnreadableCheck(check, error.message)
        : `Check ${check} failed: ${error.message}; type the request again as its own message`;
    }
    throw error;
  }
};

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
  const rows = rollout.split("\n").filter((line) => line.trim()).map((line) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error("The initiating session record is unreadable");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid session record");
    }
    return value as Record<string, unknown>;
  });
  const first = rows[0];
  const session = first?.type === "session_meta"
    ? (first.payload as { id?: unknown })?.id
    : undefined;
  for (const [index, entry] of rows.entries()) {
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
    const user = codexInput(entry, {
      next: rows[index + 1],
      session: typeof session === "string" ? session : undefined,
    });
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
  session: {
    tool: CoordinatorTool;
    sessionId: string;
    call?: ListedCall;
    agyCall?: AgyListedCall;
    transcriptPath?: string;
  },
  options: {
    env?: (name: string) => string | undefined;
    acting?: boolean;
    readCodex?: typeof readCodexSession;
    recordingRefusal?: boolean;
    onUnmatchedAgyDirector?: (step: number, reason: string) => void;
  } = {},
): Promise<ConversationMessage[]> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const { sessionId } = session;
  const home = env("HOME") ?? "";
  const tool = session.tool === "claude-code" ? "claude" : session.tool === "agy" ? "agy" : "codex";
  let raw: string;
  let messages: ConversationMessage[];
  let agyBuilt: AgyBuiltConversation | undefined;
  let history: ReturnType<typeof readAgentMessages>;
  if (tool === "agy") {
    const record = await readAgyRecord(sessionId, env, session.transcriptPath);
    const historyEntries = await readAgyHistory(home);
    const brainRoot = parseAntigravityBrainRoot(record.path, sessionId);
    raw = record.raw;
    history = readAgentMessages({ tool, session: sessionId }, raw, home);
    const agentIds = new Set(
      history.kind === "read"
        ? history.turns.filter((turn) => turn.kind === "agent").map((turn) => turn.ref)
        : [],
    );
    agyBuilt = await collectAgyMessagesAsync(record.rows, sessionId, historyEntries, {
      call: session.agyCall,
      brainRoot,
      agentIds,
      onUnmatchedAgyDirector: options.onUnmatchedAgyDirector,
    });
    messages = agyBuilt.entries.map((entry) => entry.message);
  } else if (tool === "claude") {
    const record = await readClaudeRecord(sessionId, env);
    raw = record.raw;
    messages = claudeConversation(record, session.call);
    history = readAgentMessages({ tool, session: sessionId }, raw, home);
  } else {
    const { text, threadId } = await (options.readCodex ?? readCodexSession)({
      env: (name) => name === "CODEX_THREAD_ID" ? sessionId : env(name),
    });
    if (threadId !== sessionId || !hasValidHumanSessionMeta(text, sessionId)) {
      throw new Error("The Codex session's own record cannot be verified");
    }
    raw = text;
    messages = codexConversation(text, options.acting);
    history = readAgentMessages({ tool, session: sessionId }, raw, home);
  }
  const byId = new Map(sentByJosh(messages).map((m) => [m.messageId, m]));
  const verified = (tool === "agy" ? agyHumanTurns : humanTurns)(history, (turn, later) => {
    // Recording that no worker started grants nothing. A bare number cannot be an
    // invocation or stop. All other uncertainties still prevent even this write.
    if (options.recordingRefusal && turn.text.trim() === "1") return true;
    // Only an independent invocation can replace a possible command or stop. A second
    // answer may resolve a bare numbered reply, never an uncertain invocation.
    return later.some(({ ref }) => {
      const message = byId.get(ref);
      if (!message) return false;
      const call = skillCallIn(message);
      const isDirectorInvocation = tool === "agy"
        ? isAgyDirectorPrompt(message.text)
        : call?.name.split(":").at(-1) === "director";
      return isDirectorInvocation ||
        (turn.text.trim() === "1" &&
          (message.text.trim() === "1" || callsOff(message.text)));
    });
  });
  const ids = new Set(verified.map((turn) => turn.ref));
  if (agyBuilt) {
    return resolveAgyAmbiguity(agyBuilt, ids, session.agyCall);
  }
  return messages.filter((m) => !("josh" in m) || ids.has(m.josh.messageId));
}

/** Read only what Josh sent to one coordinator session. */
export async function readHumanMessages(
  session: {
    tool: CoordinatorTool;
    sessionId: string;
    call?: ListedCall;
    agyCall?: AgyListedCall;
    transcriptPath?: string;
  },
  options: {
    env?: (name: string) => string | undefined;
    recordingRefusal?: boolean;
    readCodex?: typeof readCodexSession;
    readConversation?: typeof readConversation;
    onUnmatchedAgyDirector?: (step: number, reason: string) => void;
  } = {},
): Promise<HumanMessage[]> {
  return sentByJosh(await (options.readConversation ?? readConversation)(session, options));
}

/** Read one message of Neon's conversation. A damaged one fails Check 3 and names what to repair. */
function parseAgyUserRow(row: ReturnType<typeof parseAgyTranscript>[number], rowIndex: number): {
  text: string;
  messageId: string;
  timestamp: string;
  sentAt: number;
} {
  const match = typeof row.content === "string" &&
    /^<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>(?:\n|$)/.exec(row.content);
  const step = row.step_index;
  const timestamp = typeof row.created_at === "string" ? row.created_at : "";
  const sentAt = Date.parse(timestamp);
  const validStep = Number.isSafeInteger(step) && Number(step) >= 0;
  const damaged = [
    ...(row.type === "USER_INPUT" ? [] : ["type"]),
    ...(row.source === "USER_EXPLICIT" ? [] : ["source"]),
    ...(match ? [] : ["content"]),
    ...(validStep ? [] : ["step_index"]),
    ...(Number.isFinite(sentAt) ? [] : ["created_at"]),
  ];
  if (!match || damaged.length) {
    throw new Error(agyUnreadableCheck(
      "3 (typed history)",
      `the user message in entry ${rowIndex + 1} of the Antigravity conversation record has a ` +
        `missing or invalid ${damaged.join(" and ")}`,
    ));
  }
  return { text: match[1], messageId: String(step), timestamp, sentAt };
}

function isAgyDirectorPrompt(text: string): boolean {
  if (!text.trimStart().startsWith("/")) return false;
  const call = codexSkillCall(text);
  return !!call && (call.name === "director" || call.name === "webjam-tasks:director");
}

interface AgyProblemTurn {
  rowIndex: number;
  messageId: string;
  text: string;
  timestamp: string;
  beforeCall?: boolean;
  reason: string;
}

interface AgyBuiltConversation {
  entries: Array<{ rowIndex: number; message: ConversationMessage }>;
  ambiguous: AgyProblemTurn[];
  unmatched: AgyProblemTurn[];
}

function buildAgyConversation(
  rows: ReturnType<typeof parseAgyTranscript>,
  outcomes: readonly Awaited<ReturnType<typeof matchAgyTurns>>[number][] | undefined,
  options: {
    call?: AgyListedCall;
    agentIds?: ReadonlySet<string>;
    onUnmatchedAgyDirector?: (step: number, reason: string) => void;
  },
): AgyBuiltConversation {
  const entries: Array<{ rowIndex: number; message: ConversationMessage }> = [];
  const ambiguous: AgyProblemTurn[] = [];
  const unmatched: AgyProblemTurn[] = [];
  let userIndex = 0;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
    const row = rows[rowIndex];
    if (row.type === "PLANNER_RESPONSE" && row.source === "MODEL") {
      const content = typeof row.content === "string" ? row.content : "";
      const sentAt = Date.parse(String(row.created_at ?? row.timestamp));
      const coordinator = row.status === "DONE" &&
        typeof row.model === "string" && agyModelLabel(row.model) === "Neon";
      entries.push({ rowIndex, message: { shown: content, sentAt, coordinator } });
    } else if (isAgyUserRow(row)) {
      const { text, messageId, timestamp } = parseAgyUserRow(row, rowIndex);
      if (options.agentIds?.has(messageId)) continue;
      const beforeCall = options.call !== undefined ? rowIndex < options.call.rowIndex : undefined;
      const outcome = outcomes?.[userIndex++];
      if (outcome) {
        if (outcome.kind === "ambiguous") {
          ambiguous.push({
            rowIndex,
            messageId,
            text,
            timestamp,
            ...(beforeCall !== undefined ? { beforeCall } : {}),
            reason: outcome.reason,
          });
          continue;
        }
        if (outcome.kind === "unmatched") {
          const isBefore = beforeCall ?? true;
          if (isBefore && isAgyDirectorPrompt(text)) {
            options.onUnmatchedAgyDirector?.(
              Number(messageId),
              agyHistoryCheck3Error(
                "the Director request was not found in Antigravity's typed history",
              ).message,
            );
          }
          unmatched.push({
            rowIndex,
            messageId,
            text,
            timestamp,
            ...(beforeCall !== undefined ? { beforeCall } : {}),
            reason:
              "a message after the Director request was not found in Antigravity's typed history",
          });
          continue;
        }
      }
      entries.push({
        rowIndex,
        message: {
          josh: {
            text,
            messageId,
            timestamp,
            ...(outcome?.kind === "matched" ? { typedAt: outcome.entry.timestampMs } : {}),
            ...(beforeCall !== undefined ? { beforeCall } : {}),
          },
        },
      });
    }
  }
  return { entries, ambiguous, unmatched };
}

/**
 * Resolve Check 3 ambiguity and unmatched post-request messages after Check 4 confirms which turns
 * are genuine human input vs. recorded agent deliveries.
 *
 * - Any unmatched non-agent message that arrives after a verified Director request refuses with
 *   Check 3 unless superseded by a later independently verified Director request.
 * - On recovery via a later verified Director request, keep earlier uniquely matched messages so
 *   saved requests (`verifyListRequest`) and answers remain verifiable, discard only the
 *   ambiguous/unmatched non-stop turns, and preserve any ambiguous or unmatched stop (`callsOff`)
 *   as a non-command stop so it still cancels earlier requests.
 */
function resolveAgyAmbiguity(
  built: AgyBuiltConversation,
  verifiedIds: ReadonlySet<string>,
  call?: AgyListedCall,
): ConversationMessage[] {
  const filtered = built.entries.filter((entry) =>
    !("josh" in entry.message) || verifiedIds.has(entry.message.josh.messageId)
  );
  const firstDirectorRow = filtered.find((entry) =>
    "josh" in entry.message &&
    (call === undefined || entry.message.josh.beforeCall === true) &&
    isAgyDirectorPrompt(entry.message.josh.text)
  )?.rowIndex;

  const problems: AgyProblemTurn[] = [
    ...built.ambiguous.filter((item) => call === undefined || item.beforeCall === true),
    ...(firstDirectorRow === undefined
      ? []
      : built.unmatched.filter((item) =>
        item.rowIndex > firstDirectorRow &&
        (call === undefined || item.beforeCall === true)
      )),
  ].sort((a, b) => a.rowIndex - b.rowIndex);

  if (problems.length === 0) {
    return filtered.map((entry) => entry.message);
  }
  const lastProblem = problems.at(-1)!;
  const recovery = filtered.find((entry) =>
    entry.rowIndex > lastProblem.rowIndex &&
    "josh" in entry.message &&
    (call === undefined || entry.message.josh.beforeCall === true) &&
    isAgyDirectorPrompt(entry.message.josh.text)
  );
  if (!recovery) {
    throw agyHistoryCheck3Error(lastProblem.reason);
  }
  const preservedStops = problems
    .filter((item) => callsOff(item.text))
    .map((item) => ({
      rowIndex: item.rowIndex,
      message: {
        josh: {
          text: item.text,
          messageId: item.messageId,
          timestamp: item.timestamp,
          command: false,
          ...(item.beforeCall !== undefined ? { beforeCall: item.beforeCall } : {}),
        },
      } as ConversationMessage,
    }));
  return [...filtered, ...preservedStops]
    .sort((a, b) => a.rowIndex - b.rowIndex)
    .map((entry) => entry.message);
}

function collectAgyUserTurns(
  rows: ReturnType<typeof parseAgyTranscript>,
  agentIds?: ReadonlySet<string>,
) {
  const turns: Array<{ text: string; sentAtMs: number; isFirstMessage: boolean }> = [];
  let rawUserIndex = 0;
  for (const [rowIndex, row] of rows.entries()) {
    if (isAgyUserRow(row)) {
      const { text, messageId, sentAt } = parseAgyUserRow(row, rowIndex);
      const isFirstMessage = rawUserIndex++ === 0;
      if (agentIds?.has(messageId)) continue;
      turns.push({ text, sentAtMs: sentAt, isFirstMessage });
    }
  }
  return turns;
}

async function collectAgyMessagesAsync(
  rows: ReturnType<typeof parseAgyTranscript>,
  sessionId: string,
  historyEntries: readonly AgyHistoryEntry[],
  options: {
    call?: AgyListedCall;
    brainRoot?: string;
    agentIds?: ReadonlySet<string>;
    onUnmatchedAgyDirector?: (step: number, reason: string) => void;
  },
): Promise<AgyBuiltConversation> {
  const turns = collectAgyUserTurns(rows, options.agentIds);
  const outcomes = await matchAgyTurns(historyEntries, sessionId, turns, options.brainRoot);
  return buildAgyConversation(rows, outcomes, options);
}

/**
 * Read one Antigravity coordinator conversation from its transcript, typed history and shared
 * agent-message ledger. Used by disposable Antigravity host fixtures while host installation
 * remains in web-jam-tools#2584.
 */
export function readAgyConversation(
  sessionId: string,
  raw: string,
  home: string,
  options: {
    historyRaw?: string;
    call?: AgyListedCall;
    onUnmatchedAgyDirector?: (step: number, reason: string) => void;
  } = {},
): ConversationMessage[] {
  const rows = parseAgyTranscript(raw, sessionId);
  const history = readAgentMessages({ tool: "agy", session: sessionId }, raw, home);
  const agentIds = new Set(
    history.kind === "read"
      ? history.turns.filter((turn) => turn.kind === "agent").map((turn) => turn.ref)
      : [],
  );
  const historyRows = options.historyRaw !== undefined
    ? parseAgyHistory(options.historyRaw)
    : undefined;
  const outcomes = historyRows !== undefined
    ? matchAgyTurnsSync(historyRows, sessionId, collectAgyUserTurns(rows, agentIds))
    : undefined;
  const built = buildAgyConversation(rows, outcomes, { ...options, agentIds });
  const verified = agyHumanTurns(history);
  const ids = new Set(verified.map((turn) => turn.ref));
  return resolveAgyAmbiguity(built, ids, options.call);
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

/** Bind an external continuation to an append-only verified conversation transcript. */
import { savedLimit } from "./claude_limit.ts";
import { claudeSessionRecord } from "../../scripts/running-model.ts";
import { invocationDigest } from "./invocation.ts";
import { lastEndedTurn, onlyNewTurn, readCodexExecSession, recordedTurns } from "./codex_exec.ts";
import {
  isUserTurnBoundary,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";

export interface ExternalReceipt {
  sessionId: string;
  transcriptPath: string;
  prefixLength: number;
  prefixDigest: string;
  priorTurn: string;
  promptDigest: string;
  /** Identity of an issue checkout at delivery, independent of its changing files. */
  checkoutIdentityDigest?: string;
}
type Row = Record<string, unknown>;
function entries(text: string): Row[] {
  if (!text.endsWith("\n") || text.length > 50_000_000) throw new Error("Transcript is incomplete");
  return text.split("\n").filter(Boolean).map((line) => {
    const row: unknown = JSON.parse(line);
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("Transcript is unreadable");
    }
    return row as Row;
  });
}
function mainClaude(row: Row, session: string): boolean {
  return row.type === "assistant" && row.isSidechain !== true && row.isApiErrorMessage !== true &&
    row.sessionId === session;
}
function agyModel(row: Row): boolean {
  return row.source === "MODEL" && row.type === "PLANNER_RESPONSE" && row.status === "DONE" &&
    typeof row.step_index === "number";
}
function relevantClaude(row: Row): boolean {
  return isUserTurnBoundary(row as TranscriptEntry) ||
    row.type === "assistant" && row.isSidechain !== true && row.isApiErrorMessage !== true;
}
function terminalClaude(row: Row | undefined, session: string): boolean {
  const message = row?.message as { stop_reason?: unknown } | undefined;
  return !!row && mainClaude(row, session) && message?.stop_reason === "end_turn";
}
function relevantAgy(row: Row): boolean {
  return row.type === "USER_INPUT" || row.source === "MODEL" && row.type === "PLANNER_RESPONSE";
}
function terminalAgy(row: Row | undefined): boolean {
  return !!row && agyModel(row) && typeof row.content === "string" &&
    row.content.trim().length > 0 && !row.tool_calls;
}

/** The one ended turn that a Codex worker's session gained since its receipt was prepared. */
export async function codexContinuationTurn(receipt: ExternalReceipt, prompt?: string) {
  const text = await Deno.readTextFile(receipt.transcriptPath);
  const prefix = text.slice(0, receipt.prefixLength);
  if (
    (prompt !== undefined && await invocationDigest(prompt) !== receipt.promptDigest) ||
    !text.endsWith("\n") || await invocationDigest(prefix) !== receipt.prefixDigest
  ) throw new Error("The Codex session changed before this continuation");
  const prior = recordedTurns(prefix).map(({ id }) => id);
  const turn = onlyNewTurn({ turns: recordedTurns(text) }, prior);
  if (
    prior.at(-1) !== receipt.priorTurn || !turn || turn.status === "running" ||
    typeof turn.prompt !== "string" || await invocationDigest(turn.prompt) !== receipt.promptDigest
  ) throw new Error("The Codex session does not show this continuation's ended turn");
  return { ...turn, status: turn.status };
}

export async function prepareExternalReceipt(
  tool: "claude-code" | "agy" | "codex",
  sessionId: string,
  prompt: string,
  env: (name: string) => string | undefined,
  interruption?: { event: string; digest: string; session: string },
): Promise<ExternalReceipt> {
  if (tool === "codex") {
    const { path, text, ...session } = await readCodexExecSession(sessionId, env);
    if (!text.endsWith("\n")) throw new Error("Transcript is incomplete");
    return {
      sessionId,
      transcriptPath: path,
      prefixLength: text.length,
      prefixDigest: await invocationDigest(text),
      priorTurn: lastEndedTurn(session).id,
      promptDigest: await invocationDigest(prompt),
    };
  }
  let transcriptPath: string;
  if (tool === "claude-code") {
    transcriptPath = await claudeSessionRecord(sessionId, env("HOME"));
  } else {
    const log = await Deno.readTextFile(
      env("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl",
    );
    const paths = new Set(
      entries(log).filter((row) => row.conversationId === sessionId).map((row) =>
        row.transcriptPath
      ),
    );
    if (paths.size !== 1 || typeof [...paths][0] !== "string") {
      throw new Error("The conversation transcript is unverified");
    }
    transcriptPath = [...paths][0] as string;
  }
  const text = await Deno.readTextFile(transcriptPath), rows = entries(text);
  const prior = tool === "claude-code"
    ? rows.findLast((row) =>
      relevantClaude(row) ||
      (row.type === "assistant" && row.isSidechain !== true)
    )
    : rows.findLast(relevantAgy);
  const interrupted = tool === "claude-code" && interruption?.session === sessionId &&
    prior?.uuid === interruption.event && savedLimit(prior, sessionId) &&
    await invocationDigest(text) === interruption.digest;
  if (
    !interrupted && (interruption !== undefined ||
      !(tool === "claude-code" ? terminalClaude(prior, sessionId) : terminalAgy(prior)))
  ) {
    throw new Error("The previous worker turn is not terminal");
  }
  const priorTurn = tool === "claude-code" ? prior?.uuid : prior?.step_index;
  if (
    (typeof priorTurn !== "string" || !priorTurn) &&
    (typeof priorTurn !== "number" || !Number.isSafeInteger(priorTurn))
  ) {
    throw new Error("The prior terminal turn is unreadable");
  }
  return {
    sessionId,
    transcriptPath,
    prefixLength: text.length,
    prefixDigest: await invocationDigest(text),
    priorTurn: String(priorTurn),
    promptDigest: await invocationDigest(prompt),
  };
}

export async function verifyExternalReceipt(
  tool: "claude-code" | "agy" | "codex",
  receipt: ExternalReceipt,
  prompt?: string,
): Promise<boolean> {
  if (tool === "codex") {
    return await codexContinuationTurn(receipt, prompt).then(
      ({ status }) => status === "finished" || status === "failed",
      () => false,
    );
  }
  const text = await Deno.readTextFile(receipt.transcriptPath);
  if (
    (prompt !== undefined && await invocationDigest(prompt) !== receipt.promptDigest) ||
    text.length <= receipt.prefixLength ||
    await invocationDigest(text.slice(0, receipt.prefixLength)) !== receipt.prefixDigest
  ) return false;
  const rows = entries(text.slice(receipt.prefixLength));
  if (tool === "claude-code") {
    const users = rows.filter((row) => isUserTurnBoundary(row as TranscriptEntry));
    if (users.length !== 1 || users[0].sessionId !== receipt.sessionId) return false;
    const message = users[0].message as { content?: unknown } | undefined;
    const content = message?.content;
    const actual = typeof content === "string"
      ? content
      : Array.isArray(content) && content.length === 1 &&
          content[0]?.type === "text"
      ? content[0].text
      : undefined;
    const last = rows.findLast(relevantClaude);
    return typeof actual === "string" && await invocationDigest(actual) === receipt.promptDigest &&
      rows.indexOf(users[0]) < rows.indexOf(last!) && terminalClaude(last, receipt.sessionId) &&
      typeof last?.uuid === "string" && last.uuid !== receipt.priorTurn;
  }
  const users = rows.filter((row) => row.type === "USER_INPUT" && row.source === "USER_EXPLICIT");
  const last = rows.findLast(relevantAgy);
  const actual = agyPrompt(users[0]?.content);
  return users.length === 1 && typeof actual === "string" &&
    await invocationDigest(actual) === receipt.promptDigest &&
    typeof users[0].step_index === "number" && users[0].step_index > Number(receipt.priorTurn) &&
    terminalAgy(last) && typeof last?.step_index === "number" &&
    last.step_index > users[0].step_index &&
    rows.indexOf(last) > rows.indexOf(users[0]);
}

export function agyPrompt(content: unknown) {
  if (typeof content !== "string") return;
  const wrapped = content.match(
    /^<USER_REQUEST>\n([\s\S]*)\n<\/USER_REQUEST>(?:\n<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>)?(?:\n<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>)?$/,
  );
  return wrapped ? wrapped[1] : content;
}

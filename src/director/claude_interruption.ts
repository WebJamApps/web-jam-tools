/** Read-only evidence for one Claude interruption. Never execute a recorded command. */
import {
  isUserTurnBoundary,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import { claudeHelpers, currentBranch, readClaudeRecord } from "./claude_session.ts";
import { type ClaudeLimit, savedLimit } from "./claude_limit.ts";
import { invocationDigest } from "./invocation.ts";
import type { Assignment } from "./record.ts";

/** Only these fixed messages may be shown to an operator. Never surface transcript or command data. */
export class InterruptionHold extends Error {}

export function currentInterruption(a: Assignment) {
  const latest = a.handoffs.at(-1)?.interruptions?.at(-1);
  return latest && latest.turn === a.worktreeObservedTurn ? latest : undefined;
}

export async function unchangedInterruption(
  a: Assignment,
  env: (key: string) => string | undefined,
) {
  const saved = currentInterruption(a);
  if (!saved) return true;
  if (saved.session !== a.worker.sessionRef || saved.checkout !== a.worktreeDigest) return false;
  const { raw, path } = await readClaudeRecord(saved.session, env);
  return await Deno.realPath(path) === path && await invocationDigest(raw) === saved.digest;
}

export async function claudeSessionIdle(session: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) throw new Error("Unrecognized Claude session id");
  const result = await new Deno.Command("pgrep", {
    args: ["-f", `claude.*${session}`],
    stdout: "null",
    stderr: "null",
  }).output();
  if (result.code === 0) return false;
  if (result.code === 1) return true;
  throw new Error("Cannot check the worker process");
}

export interface InterruptedTurn {
  session: string;
  event: string;
  digest: string;
  quota: ClaudeLimit;
  refusals: string[];
  noReply: boolean;
}

function ordinaryToolFailure(
  name: string | undefined,
  text: string,
  toolUseResult: unknown,
): boolean {
  if (name === "Bash" && /^Exit code [1-9]\d*(?:\r?\n|$)/.test(text)) {
    return toolUseResult === "Error: " + text;
  }
  const toolError = /^<tool_use_error>([\s\S]+)<\/tool_use_error>$/.exec(text);
  if (toolError && !toolError[1].includes("</tool_use_error>") && toolError[1].trim()) {
    // Claude also wraps permission refusals in tool_use_error. The wrapper alone
    // cannot establish who refused the action or whether it is safe to continue.
    if (
      /\b(?:denied|permissions?|not allowed|not authorized|forbidden|refused|rejected)\b/i.test(
        toolError[1],
      )
    ) return false;
    return toolUseResult === "Error: " + toolError[1] || toolUseResult === "Error: " + text;
  }
  return false;
}

function toolResults(rows: TranscriptEntry[]) {
  const pending = new Map<string, string>(), seen = new Set<string>();
  const refusals: string[] = [];
  for (const row of rows) {
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "tool_use") {
        if (
          row.type !== "assistant" || typeof block.id !== "string" || seen.has(block.id) ||
          typeof block.name !== "string" || block.name === "AskUserQuestion" ||
          (block.input as { run_in_background?: unknown })?.run_in_background === true
        ) throw new InterruptionHold("a tool might still be active");
        pending.set(block.id, block.name);
        seen.add(block.id);
      }
      if (block.type !== "tool_result") continue;
      const id = block.tool_use_id;
      if (row.type !== "user" || typeof id !== "string" || !pending.has(id)) {
        throw new InterruptionHold("unmatched tool result");
      }
      const name = pending.get(id);
      pending.delete(id);
      if (block.is_error === true) {
        const text = block.content;
        if (typeof text !== "string") {
          throw new InterruptionHold("unverified source of a refusal");
        }
        // Only a matching tool result and the CLI's own guard error identify an automated refusal.
        if (
          text.startsWith("PreToolUse:" + name + " hook error: [") &&
          row.toolUseResult === "Error: " + text
        ) {
          refusals.push(id);
        } else if (!ordinaryToolFailure(name, text, row.toolUseResult)) {
          throw new InterruptionHold("unverified source of a refusal");
        }
      }
    }
  }
  if (!pending.size) return refusals;
}

function requestText(row: TranscriptEntry) {
  const content = row.message?.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content) && content.length === 1 && content[0]?.type === "text"
    ? content[0].text
    : undefined;
  if (!text) throw new InterruptionHold("unreadable request");
  const command =
    /^<command-message>([\w-]+)<\/command-message>\n<command-name>\/\1<\/command-name>\n<command-args>([\s\S]*)<\/command-args>$/
      .exec(text);
  return command ? "/" + command[1] + " " + command[2] : text;
}

export async function inspectInterruptedTurn(
  a: Assignment,
  env: (key: string) => string | undefined,
) {
  const h = a.handoffs.at(-1)!, c = a.continuation;
  const session = h.outcome?.sessionRef;
  const stop = c?.outcome ?? h.outcome;
  if (
    !session || !stop || stop.observedPermissionMode !== "auto" ||
    (a.worker.sessionRef && a.worker.sessionRef !== session) ||
    (h.started &&
      (h.started.sessionRef !== session || h.started.reportedModel !== a.worker.model)) ||
    (h.outcome?.reportedModel && h.outcome.reportedModel !== a.worker.model) ||
    stop.exitCode !== 1 ||
    (c &&
      (c.launch?.state !== "delivering" || !c.external ||
        c.launch.promptDigest !== c.external.promptDigest || c.launch.worktree !== a.worktree ||
        c.launch.worktreeDigest !== c.external.worktreeDigest || c.external.sessionId !== session ||
        !c.outcome?.attempted))
  ) throw new InterruptionHold("incomplete saved start or exit");
  const { rows, raw, path } = await readClaudeRecord(session, env);
  if (Object.keys(claudeHelpers({ rows })).some((id) => id !== "/root")) {
    throw new InterruptionHold("A Claude helper may still be running");
  }
  if (
    !raw.endsWith("\n") ||
    await Deno.realPath(path) !== path ||
    (c &&
      (c.external!.transcriptPath !== path ||
        await invocationDigest(raw.slice(0, c.external!.prefixLength)) !==
          c.external!.prefixDigest))
  ) throw new InterruptionHold("changed conversation prefix");
  const branch = new Set(currentBranch(rows));
  if (
    rows.some((row) =>
      row.isSidechain === true || (row.sessionId !== undefined && row.sessionId !== session) ||
      ["permission_request", "permission_result"].includes(String(row.type)) ||
      ((row.type === "assistant" || (row.type === "user" && isUserTurnBoundary(row))) &&
        !branch.has(row) &&
        !(row.type === "assistant" && Array.isArray(row.message?.content) &&
          row.message.content.length === 1 &&
          row.message.content[0].type === "tool_use" && rows.some((result) =>
            result.type === "user" && result.parentUuid === row.uuid &&
            Array.isArray(result.message?.content) &&
            result.message.content[0]?.tool_use_id ===
              (row.message?.content as { id: string }[])[0].id
          )))
    )
  ) throw new InterruptionHold("conflicting or incomplete conversation");
  const turn = c ? rows.slice(raw.slice(0, c.external!.prefixLength).split("\n").length - 1) : rows;
  const messages = turn.filter((row) => row.type === "assistant" || row.type === "user");
  const users = messages.filter((row) => isUserTurnBoundary(row) && row.isMeta !== true);
  if (users.length !== 1 || users[0] !== messages[0]) {
    throw new InterruptionHold("unexpected later request");
  }
  const prompt = requestText(users[0]);
  if (!prompt) throw new InterruptionHold("missing instructions");
  if (c || a.prAction) {
    if (
      await invocationDigest(prompt) !== (c?.external?.promptDigest ?? a.prAction?.promptDigest)
    ) throw new InterruptionHold("delivery digest changed");
  } else if (
    !prompt.startsWith(
      "/work-issue " + a.repository.split("/")[1] + "#" + a.number + "\n\nDirector handoff: " +
        h.id + "\n\n",
    ) ||
    users[0].cwd !== env("HOME") + "/WebJamApps/" + a.repository.split("/")[1]
  ) throw new InterruptionHold("different handoff or repository");
  let time = Date.parse((c ?? h).intendedAt);
  const end = Date.parse(stop.recordedAt);
  for (const row of messages) {
    const at = Date.parse(String(row.timestamp));
    if (row.sessionId !== session || !(time <= at && at <= end) || typeof row.uuid !== "string") {
      throw new InterruptionHold("turn times or session conflict");
    }
    time = at;
  }
  const last = messages.at(-1);
  const quota = savedLimit(last, session);
  if (
    !last || !quota || typeof last.uuid !== "string" || !last.uuid ||
    rows.filter((r) => r.uuid === last.uuid).length !== 1
  ) {
    throw new InterruptionHold("no terminal rejected allowance");
  }
  const replies = messages.slice(0, -1).filter((row) => row.type === "assistant");
  if (
    (!replies.length && !c) || replies.some((row) =>
      row.isApiErrorMessage === true ||
      row.message?.model !== a.worker.model || row.effort !== a.worker.effort ||
      row.perTurnEffort !== a.worker.effort
    )
  ) throw new InterruptionHold("unverified worker identity or effort");
  const ultra = turn.some((row) =>
    row.type === "attachment" &&
    (row.attachment as { type?: string })?.type === "ultra_effort_enter"
  );
  if (
    ultra !== a.worker.ultracode || (stop.observedUltracode === "on" && !ultra) ||
    (stop.observedEffort !== "unknown" && stop.observedEffort !== undefined &&
      stop.observedEffort !== a.worker.effort)
  ) throw new InterruptionHold("worker settings conflict");
  const refusals = toolResults(messages);
  const notices =
    h.notices?.filter((n) => n.turn === (c ? "continuation:" + c.id : "handoff:" + h.id)) ?? [];
  if (
    !refusals || notices.some((n) => n.reason !== "permission" || !!n.original) ||
    Boolean(notices.length) !== Boolean(refusals.length) ||
    (!replies.length && messages.length !== 2)
  ) throw new InterruptionHold("open call or unmatched notice");
  const evidence: InterruptedTurn = {
    session,
    event: last.uuid,
    digest: await invocationDigest(raw),
    quota,
    refusals,
    noReply: !replies.length,
  };
  return { evidence, messages };
}

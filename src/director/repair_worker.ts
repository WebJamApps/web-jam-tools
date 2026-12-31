/** Independently read the recorded worker session before accepting a Director repair. */
import type { WorkerRef } from "./record.ts";
import {
  readAuthorRoster,
  readCodexIdentity,
  readCodexSession,
  type RunningModelOptions,
} from "../shared/codex_running_model.ts";
import {
  agyLaunchAuthor,
  claudeRecordedAuthor,
  claudeSessionRecord,
} from "../../scripts/running-model.ts";
import {
  extractEntryModel,
  parseTranscriptJsonl,
  selectSessionModel,
} from "../../hooks/lib/select_transcript_entry.ts";
import { ALLOWED_AGY_MODELS } from "../../hooks/lib/check_agy_model.ts";
import { observeClaudeSettings } from "./claude.ts";

export async function verifiedWorkerAuthor(
  worker: WorkerRef,
  options: RunningModelOptions = {},
): Promise<string> {
  const session = worker.sessionRef;
  if (!session?.trim()) throw new Error("The repair worker session is missing");
  const source = options.env ?? ((name: string) => Deno.env.get(name));
  const isolated = (name: string) => {
    if (name === "CODEX_THREAD_ID") return worker.tool === "codex" ? session : undefined;
    if (name === "CLAUDE_CODE_SESSION_ID") {
      return worker.tool === "claude-code" ? session : undefined;
    }
    if (
      [
        "CLAUDECODE",
        "AGY_CONVERSATION_ID",
        "AGY_MODEL_NAME",
        "AGY_TRANSCRIPT_PATH",
        "FORCED_PR_AUTHOR",
        "WJT_SURFACE",
      ].includes(name)
    ) return undefined;
    return source(name);
  };
  if (worker.tool === "codex") {
    const identity = await readCodexIdentity({ ...options, env: isolated });
    if (identity.threadId !== session || identity.model !== worker.model) {
      throw new Error("The Codex worker identity or model changed");
    }
    if (worker.effort) {
      const rollout = await readCodexSession({ ...options, env: isolated });
      if (rollout.threadId !== session) throw new Error("The Codex worker session mismatched");
      const turns = rollout.text.split("\n").filter((line) => line.trim()).map((line) =>
        JSON.parse(line)
      ).filter((entry) => entry.type === "turn_context");
      const effort = turns.at(-1)?.payload?.effort;
      if (typeof effort !== "string" || effort !== worker.effort) {
        throw new Error("The Codex worker effort cannot be verified");
      }
    }
    return identity.author;
  }
  if (worker.tool === "claude-code") {
    const path = await claudeSessionRecord(session, isolated("HOME"));
    const entries = parseTranscriptJsonl(await Deno.readTextFile(path), true);
    if (
      entries.some((entry) =>
        entry.isSidechain !== true && entry.sessionId !== undefined && entry.sessionId !== session
      )
    ) {
      throw new Error("The Claude Code worker session record is inconsistent");
    }
    const latest = entries.findLast((entry) =>
      (entry.type === "assistant" || entry.message?.role === "assistant") &&
      entry.isSidechain !== true &&
      entry.isApiErrorMessage !== true && extractEntryModel(entry).length > 0
    );
    const model = selectSessionModel(latest ? [{ ...latest, isSidechain: false }] : []);
    if (model !== worker.model) throw new Error("The Claude Code worker model changed");
    if (worker.effort) {
      const observed = await observeClaudeSettings(session, worker.model, isolated("HOME"));
      if (
        observed.effort !== worker.effort ||
        (worker.ultracode === false && observed.ultracode === "on")
      ) {
        throw new Error("The Claude Code worker settings cannot be verified");
      }
    }
    return `Claude Code — ${await claudeRecordedAuthor(
      path,
      { ...options, env: isolated },
      false,
    )}`;
  }
  if (worker.effort && worker.effort !== "high") {
    throw new Error("The Antigravity worker effort is unsupported");
  }
  const recordPath = isolated("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl";
  if (recordPath === "off") throw new Error("The Antigravity worker identity cannot be read");
  const lines = (await Deno.readTextFile(recordPath)).split("\n").filter((line) => line.trim());
  const rows: Record<string, unknown>[] = [];
  for (const line of lines) {
    const row: unknown = JSON.parse(line);
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("Invalid agy session record");
    }
    if ((row as Record<string, unknown>).conversationId === session) {
      rows.push(row as Record<string, unknown>);
    }
  }
  if (
    !rows.length ||
    rows.some((row) =>
      typeof row.modelName !== "string" || !row.modelName.trim() ||
      typeof row.transcriptPath !== "string" ||
      !row.transcriptPath.trim()
    )
  ) {
    throw new Error("The Antigravity worker identity cannot be read");
  }
  const spec = ALLOWED_AGY_MODELS.find((entry) => entry.slug === worker.model);
  const matchesModel = (value: unknown): boolean =>
    value === worker.model || (spec !== undefined && value === spec.displayName);
  const paths = new Set(rows.map((row) => row.transcriptPath));
  const latest = rows.at(-1)!;
  if (paths.size !== 1 || rows.some((row) => !matchesModel(row.modelName))) {
    throw new Error("The Antigravity worker identity changed or is ambiguous");
  }
  // This is the stopped worker's verified history. The coordinator's live
  // signing context cannot supply a model for that earlier session.
  const roster = await (options.readRoster ?? readAuthorRoster)();
  return agyLaunchAuthor(latest.modelName as string, roster);
}

/** Independently read the recorded worker session before accepting a Director repair. */
import type { WorkerRef } from "./record.ts";
import { readCodexIdentity, type RunningModelOptions } from "../shared/codex_running_model.ts";
import {
  claudeRecordedAuthor,
  claudeSessionRecord,
  resolveRunningModel,
} from "../../scripts/running-model.ts";
import {
  extractEntryModel,
  parseTranscriptJsonl,
  selectSessionModel,
} from "../../hooks/lib/select_transcript_entry.ts";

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
    if (identity.model !== worker.model) throw new Error("The Codex worker model changed");
    return identity.author;
  }
  if (worker.tool === "claude-code") {
    const path = await claudeSessionRecord(session, isolated("HOME"));
    const entries = parseTranscriptJsonl(await Deno.readTextFile(path));
    const latest = entries.findLast((entry) =>
      (entry.type === "assistant" || entry.message?.role === "assistant") &&
      entry.isApiErrorMessage !== true && extractEntryModel(entry).length > 0
    );
    const model = selectSessionModel(latest ? [{ ...latest, isSidechain: false }] : []);
    if (model !== worker.model) throw new Error("The Claude Code worker model changed");
    return `Claude Code — ${await claudeRecordedAuthor(path, { ...options, env: isolated }, true)}`;
  }
  const recordPath = isolated("AGY_HOOK_RECORD_PATH") || "/tmp/agy-hook-invocations.jsonl";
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
      typeof row.modelName !== "string" || typeof row.transcriptPath !== "string" ||
      !row.transcriptPath.trim()
    )
  ) {
    throw new Error("The Antigravity worker identity cannot be read");
  }
  const paths = new Set(rows.map((row) => row.transcriptPath));
  const latest = rows.at(-1)!;
  if (paths.size !== 1 || latest.modelName !== worker.model) {
    throw new Error("The Antigravity worker identity changed or is ambiguous");
  }
  const name = await resolveRunningModel({
    ...options,
    env: isolated,
    invocationContext: {
      conversationId: session,
      modelName: latest.modelName as string,
      transcriptPath: latest.transcriptPath as string,
    },
  });
  return `agy — ${name}`;
}

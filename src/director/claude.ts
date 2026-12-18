/** Claude Code's stream is evidence of the main session, not proof that its task is complete. */
import type { HandoffEvidence } from "./record.ts";
import { claudeSessionRecord } from "../../scripts/running-model.ts";
import {
  parseTranscriptJsonl,
  selectSessionModel,
} from "../../hooks/lib/select_transcript_entry.ts";

export interface ClaudeTurn {
  cwd: string;
  prompt: string;
  model: string;
  effort: string;
  ultracode: boolean;
  sessionRef?: string;
}

export interface ClaudeOutcome {
  evidence: HandoffEvidence;
  /** The provider turn, not the skill or issue, has finished. */
  turn: "finished" | "blocked" | "failed" | "unknown";
  followUp?: "ask-obstacle";
  progressUnavailable?: boolean;
  quota?: { resetAt?: string };
  permissionBlocked?: boolean;
}

/** Verify the worker's own transcript, including the provider's applied effort. */
export async function verifyClaudeSettings(
  session: string,
  model: string,
  effort: string,
  home: string | undefined,
): Promise<boolean> {
  const path = await claudeSessionRecord(session, home);
  const entries = parseTranscriptJsonl(await Deno.readTextFile(path), true);
  const main = entries.filter((entry) =>
    entry.type === "assistant" && entry.isSidechain !== true && entry.isApiErrorMessage !== true
  );
  const latest = main.at(-1);
  return !!latest && latest.sessionId === session &&
    main.every((entry) => entry.sessionId === undefined || entry.sessionId === session) &&
    selectSessionModel(entries) === model && latest.effort === effort &&
    latest.perTurnEffort === effort;
}

export function claudeArguments(turn: ClaudeTurn): string[] {
  if (!turn.cwd.trim() || !turn.prompt.trim() || !turn.model.trim() || !turn.effort.trim()) {
    throw new Error("Claude turn requires a working directory, prompt, model and effort");
  }
  if (turn.sessionRef !== undefined && !turn.sessionRef.trim()) {
    throw new Error("Claude session must not be blank");
  }
  const args = [
    "-p",
    turn.prompt,
    "--model",
    turn.model,
    "--effort",
    turn.effort,
    "--settings",
    JSON.stringify({ ultracode: turn.ultracode }),
    "--output-format",
    "stream-json",
    "--verbose",
  ];
  if (turn.sessionRef) args.push("--resume", turn.sessionRef);
  return args;
}

/** Accumulate only identity fields; modelUsage includes helpers and is not main-model evidence. */
export class ClaudeEvidence {
  private session?: string;
  private model?: string;
  private mainModel?: string;
  private invalid = false;
  private turn: ClaudeOutcome["turn"] = "unknown";
  private resultSeen = false;
  private quota?: { resetAt?: string };

  accept(line: string): void {
    let value: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      value = parsed as Record<string, unknown>;
    } catch {
      this.invalid = true;
      return;
    }
    if (value.type === "system" && value.subtype === "init") {
      if (
        typeof value.session_id !== "string" || !value.session_id.trim() ||
        typeof value.model !== "string" || !value.model.trim() || this.session || this.model
      ) {
        this.invalid = true;
        return;
      }
      this.session = value.session_id;
      this.model = value.model;
    }
    if (value.type === "assistant") {
      if (!this.session || this.resultSeen) this.invalid = true;
      if (value.parent_tool_use_id != null) return;
      if (value.session_id !== undefined && value.session_id !== this.session) {
        this.invalid = true;
      }
      const message = value.message as Record<string, unknown> | undefined;
      if (!message || typeof message.model !== "string" || !message.model.trim()) {
        this.invalid = true;
      } else if (this.mainModel && this.mainModel !== message.model) {
        this.invalid = true;
      } else {
        this.mainModel = message.model;
      }
    }
    if (value.type === "rate_limit_event") {
      const info = value.rate_limit_info as Record<string, unknown> | undefined;
      if (
        !this.session || value.session_id !== this.session || !info ||
        !["allowed", "allowed_warning", "rejected"].includes(String(info.status))
      ) {
        this.invalid = true;
      } else if (info.status === "rejected") {
        this.quota = {};
        if (
          typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt) &&
          info.resetsAt > 0 && info.resetsAt <= 8640000000000
        ) {
          this.quota.resetAt = new Date(info.resetsAt * 1000).toISOString();
        }
      }
    }
    if (value.type === "result") {
      if (!this.session || value.session_id !== this.session || this.resultSeen) {
        this.invalid = true;
      }
      this.resultSeen = true;
      if (value.permission_denials !== undefined && !Array.isArray(value.permission_denials)) {
        this.invalid = true;
      }
      const denied = Array.isArray(value.permission_denials) && value.permission_denials.length > 0;
      if (
        denied || value.stop_reason === "tool_deferred" ||
        value.stop_reason === "tool_deferred_unavailable"
      ) {
        this.turn = "blocked";
      } else if (value.subtype === "success" && value.is_error === false) {
        this.turn = "finished";
      } else {
        this.turn = "failed";
      }
    }
  }

  evidence(exitCode: number, expectedSession?: string): HandoffEvidence {
    if (
      this.invalid || !this.session || !this.model || !this.mainModel ||
      this.model !== this.mainModel || (expectedSession && expectedSession !== this.session)
    ) {
      return { exitCode, ...(this.session ? { sessionRef: this.session } : {}) };
    }
    return { exitCode, sessionRef: this.session, reportedModel: this.mainModel };
  }

  outcome(exitCode: number, expectedSession?: string): ClaudeOutcome {
    const evidence = this.evidence(exitCode, expectedSession);
    return {
      evidence,
      ...(this.quota && !this.invalid ? { quota: this.quota } : {}),
      ...(this.turn === "blocked" ? { permissionBlocked: true } : {}),
      turn: this.quota && !this.invalid
        ? "blocked"
        : this.turn === "blocked"
        ? "blocked"
        : this.invalid || !evidence.sessionRef || !evidence.reportedModel
        ? "unknown"
        : exitCode !== 0 && this.turn === "finished"
        ? "failed"
        : this.turn,
    };
  }

  partialEvidence(exitCode: number): HandoffEvidence {
    return { exitCode, ...(this.session ? { sessionRef: this.session } : {}) };
  }
}

/** Launch without bypassing permissions or persisting the provider's raw stream. */
export async function runClaudeTurn(turn: ClaudeTurn): Promise<ClaudeOutcome> {
  const args = claudeArguments(turn);
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("claude", {
      args,
      cwd: turn.cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
  } catch {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  const result = await collectClaudeTurn(child, turn.sessionRef);
  if (result.quota && !result.evidence.reportedModel) {
    return { evidence: result.evidence, turn: "blocked" };
  }
  if (result.evidence.sessionRef && result.evidence.reportedModel) {
    try {
      if (
        await verifyClaudeSettings(
          result.evidence.sessionRef,
          turn.model,
          turn.effort,
          Deno.env.get("HOME"),
        )
      ) return result;
    } catch {
      // Missing or malformed worker evidence is indeterminate.
    }
    return {
      evidence: { exitCode: result.evidence.exitCode, sessionRef: result.evidence.sessionRef },
      turn: result.turn === "blocked" ? "blocked" : "unknown",
    };
  }
  return result;
}

/** Consume a stream without storing its raw contents; an interrupted stream remains uncertain. */
export async function collectClaudeTurn(
  child: {
    stdout: ReadableStream<Uint8Array>;
    status: Promise<{ code: number }>;
    kill(signal?: number | Deno.Signal): void;
  },
  expectedSession?: string,
): Promise<ClaudeOutcome> {
  const observed = new ClaudeEvidence();
  try {
    let pending = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        if (end > 1024 * 1024) throw new Error("Claude stream line too large");
        observed.accept(pending.slice(0, end));
        pending = pending.slice(end + 1);
      }
      if (pending.length > 1024 * 1024) throw new Error("Claude stream line too large");
    }
    pending += decoder.decode();
    if (pending.trim()) observed.accept(pending);
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
    const status = await child.status;
    return { evidence: observed.partialEvidence(status.code), turn: "unknown" };
  }
  const status = await child.status;
  return observed.outcome(status.code, expectedSession);
}

/** Claude Code's stream is evidence of the main session, not proof that its task is complete. */
import {
  type ClaudeLimit,
  matchingLimit,
  providerError,
  rejectedWindow,
  savedLimit,
} from "./claude_limit.ts";
import { CLAUDE_WORKER_MODE, type HandoffEvidence } from "./record.ts";
import { supportedNewLaunch } from "./launch_models.ts";
import { claudeSessionRecord } from "../../scripts/running-model.ts";
import {
  isUserTurnBoundary,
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
  onStart?: (event: { sessionRef: string; model: string }) => Promise<void>;
}

export interface ClaudeOutcome {
  evidence: HandoffEvidence;
  /** The provider turn, not the skill or issue, has finished. */
  turn: "finished" | "blocked" | "failed" | "unknown";
  followUp?: "ask-obstacle";
  progressUnavailable?: boolean;
  quota?: ClaudeLimit;
  permissionBlocked?: boolean;
}

/** Verify the worker's own transcript, including the provider's applied effort. */
export async function verifyClaudeSettings(
  session: string,
  model: string,
  effort: string,
  home: string | undefined,
): Promise<boolean> {
  return (await observeClaudeSettings(session, model, home)).effort === effort;
}

/** Report only transcript-observed settings; no marker proves Ultracode is off. */
export async function observeClaudeSettings(
  session: string,
  model: string,
  home: string | undefined,
): Promise<{ effort: string | "unknown"; ultracode: "on" | "unknown" }> {
  const path = await claudeSessionRecord(session, home);
  const entries = parseTranscriptJsonl(await Deno.readTextFile(path), true);
  const lastUser = entries.findLastIndex((e) => e.type === "user" && isUserTurnBoundary(e));
  const tail = entries.slice(lastUser + 1).filter((e) =>
    e.type === "assistant" && e.isSidechain !== true
  );
  if (lastUser > 0 && tail.length === 1 && savedLimit(tail[0], session)) {
    // A rejected continuation contributes no settings. The delivery check separately
    // verifies its receipt and unchanged checkout before the previous author can resume.
    return await priorSettings(entries.slice(0, lastUser), session, model);
  }
  return await priorSettings(entries, session, model);
}
function priorSettings(
  entries: ReturnType<typeof parseTranscriptJsonl>,
  session: string,
  model: string,
): { effort: string; ultracode: "on" | "unknown" } {
  const lastUser = entries.findLastIndex((e) => e.type === "user" && isUserTurnBoundary(e));
  const main = (lastUser < 0 ? [] : entries.slice(lastUser + 1)).filter((entry) =>
    entry.type === "assistant" && entry.isSidechain !== true && entry.isApiErrorMessage !== true
  );
  const latest = main.at(-1);
  const valid = !!latest && latest.sessionId === session &&
    main.every((entry) => entry.sessionId === undefined || entry.sessionId === session) &&
    main.every((entry) =>
      entry.message?.model === model &&
      (entry.effort === undefined || entry.effort === latest.effort) &&
      (entry.perTurnEffort === undefined || entry.perTurnEffort === latest.perTurnEffort)
    ) &&
    selectSessionModel(main) === model;
  const effort =
    valid && typeof latest.effort === "string" && latest.effort === latest.perTurnEffort
      ? latest.effort
      : "unknown";
  const ultracode = valid && lastUser >= 0 &&
      entries.slice(lastUser + 1).some((entry) =>
        entry.type === "attachment" && entry.isSidechain !== true &&
        (entry.attachment as { type?: unknown } | undefined)?.type === "ultra_effort_enter" &&
        (entry.sessionId === undefined || entry.sessionId === session)
      )
    ? "on"
    : "unknown";
  return { effort, ultracode };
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
    // Never rely on the laptop's default or on the mode of an earlier turn.
    "--permission-mode",
    CLAUDE_WORKER_MODE,
    "--settings",
    JSON.stringify({ ultracode: turn.ultracode }),
    "--output-format",
    "stream-json",
    "--verbose",
  ];
  if (turn.sessionRef) args.push("--resume", turn.sessionRef);
  return args;
}

/**
 * The only events Claude Code sends before its opening event, as listed under
 * https://code.claude.com/docs/en/headless
 */
function startupEvent({ type, subtype, hook_event }: Record<string, unknown>): boolean {
  if (type !== "system") return false;
  const hook = subtype === "hook_started" || subtype === "hook_progress" ||
    subtype === "hook_response";
  return subtype === "plugin_install" ||
    hook && (hook_event === "SessionStart" || hook_event === "Setup");
}

/** Accumulate only identity fields; modelUsage includes helpers and is not main-model evidence. */
export class ClaudeEvidence {
  private session?: string;
  private model?: string;
  private mainModel?: string;
  private mode?: string;
  private invalid = false;
  private turn: ClaudeOutcome["turn"] = "unknown";
  private resultSeen = false;
  private quota?: ClaudeLimit;
  private conflicting = false;
  private synthetic?: { uuid?: string; marked: boolean; replies: number };
  private replies = 0;

  private reject(limit: ClaudeLimit | undefined) {
    if (!limit || (this.quota && !matchingLimit(this.quota, limit))) {
      this.conflicting = true;
      return;
    }
    this.quota = { ...this.quota, ...limit };
  }

  /** Some streams omit the API-error flag. Only the same final event in the current
   * saved turn can supply it. Never accept the placeholder model as identity. */
  async corroborate(home: string | undefined) {
    const event = this.synthetic, session = this.session;
    if (!event || !session || !event.uuid || this.invalid) return;
    try {
      const path = await claudeSessionRecord(session, home);
      const entries = parseTranscriptJsonl(await Deno.readTextFile(path), true);
      const start = entries.findLastIndex((e) => e.type === "user" && isUserTurnBoundary(e));
      const replies = entries.slice(start + 1).filter((e) =>
        e.type === "assistant" && e.isSidechain !== true
      );
      const last = replies.at(-1);
      if (
        start < 0 || entries[start].sessionId !== session || last?.uuid !== event.uuid ||
        entries.filter((e) => e.uuid === event.uuid).length !== 1 ||
        !providerError(last, session) ||
        replies.length !== event.replies + 1 ||
        replies.slice(0, -1).some((e) =>
          e.sessionId !== session || e.message?.model !== this.model || e.isApiErrorMessage === true
        )
      ) return;
      event.marked = true;
      const limit = savedLimit(last, session);
      if (limit) this.reject(limit);
    } catch { /* An uncorroborated placeholder remains uncertain. */ }
  }

  started(): { sessionRef: string; model: string } | undefined {
    return !this.invalid && this.session && this.model && this.mainModel === this.model
      ? { sessionRef: this.session, model: this.model }
      : undefined;
  }

  /** The turn began in another permission mode, or in one that cannot be read. */
  wrongMode(): boolean {
    return this.mode !== undefined && this.mode !== CLAUDE_WORKER_MODE;
  }

  /** Nothing later can show which mode this turn began in. */
  missedOpening(): void {
    this.mode ??= "unknown";
  }

  accept(line: string): void {
    let value: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
      value = parsed as Record<string, unknown>;
    } catch {
      this.missedOpening();
      this.invalid = true;
      return;
    }
    const opening = value.type === "system" && value.subtype === "init";
    if (!opening && !startupEvent(value)) this.missedOpening();
    if (opening) {
      this.mode ??= typeof value.permissionMode === "string" &&
          /^[A-Za-z]{1,40}$/.test(value.permissionMode)
        ? value.permissionMode
        : "unknown";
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
      if (value.parent_tool_use_id != null || value.isSidechain === true) return;
      if (value.session_id !== undefined && value.session_id !== this.session) {
        this.invalid = true;
      }
      const message = value.message as Record<string, unknown> | undefined;
      if (message?.model === "<synthetic>") {
        if (
          this.synthetic || value.session_id !== this.session || !this.session ||
          value.isApiErrorMessage === false
        ) {
          this.invalid = true;
          return;
        }
        const marked = value.isApiErrorMessage === true;
        this.synthetic = {
          marked,
          replies: this.replies,
          uuid: typeof value.uuid === "string" ? value.uuid : undefined,
        };
        if (marked && value.error === "rate_limit" && value.quotaLimits !== undefined) {
          this.reject(rejectedWindow(value.quotaLimits));
        }
        return;
      }
      // A subsequent genuine reply supersedes the earlier rejection.
      if (this.synthetic && !this.synthetic.marked) this.invalid = true;
      this.synthetic = undefined;
      this.quota = undefined;
      this.conflicting = false;
      this.replies++;
      if (value.isApiErrorMessage === true) this.invalid = true;
      if (!message || typeof message.model !== "string" || !message.model.trim()) {
        this.invalid = true;
      } else if (this.mainModel && this.mainModel !== message.model) {
        this.invalid = true;
      } else {
        this.mainModel = message.model;
      }
    }
    if (value.type === "rate_limit_event") {
      if (value.parent_tool_use_id != null || value.isSidechain === true) return;
      if (this.resultSeen) this.invalid = true;
      const info = value.rate_limit_info as Record<string, unknown> | undefined;
      if (
        !this.session || value.session_id !== this.session || !info ||
        !["allowed", "allowed_warning", "rejected"].includes(String(info.status))
      ) {
        this.invalid = true;
      } else if (info.status === "rejected") {
        this.reject(rejectedWindow(info));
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
      this.invalid || (this.synthetic && !this.synthetic.marked) || !this.session || !this.model ||
      !this.mainModel ||
      this.model !== this.mainModel || (expectedSession && expectedSession !== this.session)
    ) {
      return this.partialEvidence(exitCode);
    }
    return { ...this.partialEvidence(exitCode), reportedModel: this.mainModel };
  }

  outcome(exitCode: number, expectedSession?: string): ClaudeOutcome {
    const evidence = this.evidence(exitCode, expectedSession);
    const quota = this.resultSeen && !this.invalid && !this.conflicting &&
        (evidence.reportedModel || (expectedSession && !this.mainModel)) &&
        (!this.synthetic || this.synthetic.marked) &&
        (!expectedSession || expectedSession === this.session)
      ? this.quota
      : undefined;
    return {
      evidence,
      ...(quota ? { quota } : {}),
      ...(this.turn === "blocked" ? { permissionBlocked: true } : {}),
      turn: this.conflicting
        ? "unknown"
        : quota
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
    return {
      exitCode,
      ...(this.session ? { sessionRef: this.session } : {}),
      ...(this.mode ? { observedPermissionMode: this.mode } : {}),
    };
  }
}

/** Launch without bypassing permissions or persisting the provider's raw stream. */
export async function runClaudeTurn(turn: ClaudeTurn): Promise<ClaudeOutcome> {
  if (!supportedNewLaunch("claude-code", turn.model)) {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  const args = claudeArguments(turn);
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("claude", {
      args,
      cwd: turn.cwd,
      // Only Claude can supply the worker's session. A resume selects it via --resume.
      // A delegated prompt cannot authorize a fresh human request.
      env: { CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "", WJT_UNATTENDED: "1" },
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
  } catch {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  const result = await collectClaudeTurn(child, turn.sessionRef, turn.onStart);
  result.evidence.observedEffort = "unknown";
  result.evidence.observedUltracode = "unknown";
  if (result.quota && !result.evidence.reportedModel) {
    return { ...result, turn: "blocked" };
  }
  if (result.evidence.sessionRef && result.evidence.reportedModel) {
    try {
      const observed = await observeClaudeSettings(
        result.evidence.sessionRef,
        turn.model,
        Deno.env.get("HOME"),
      );
      result.evidence.observedEffort = observed.effort;
      result.evidence.observedUltracode = observed.ultracode;
      if (result.quota && turn.ultracode && observed.ultracode !== "on") {
        result.evidence.observedEffort = "unknown";
      }
      if (
        result.evidence.observedEffort === turn.effort &&
        !(observed.ultracode === "on" && !turn.ultracode)
      ) {
        return result;
      }
      return { ...result, turn: "unknown" };
    } catch {
      // Missing or malformed worker evidence is indeterminate.
    }
    return {
      ...result,
      evidence: {
        exitCode: result.evidence.exitCode,
        sessionRef: result.evidence.sessionRef,
        observedPermissionMode: result.evidence.observedPermissionMode,
        observedEffort: "unknown",
        observedUltracode: "unknown",
      },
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
  onStart?: (event: { sessionRef: string; model: string }) => Promise<void>,
): Promise<ClaudeOutcome> {
  const observed = new ClaudeEvidence();
  let notified = false;
  const checkMode = () => {
    if (observed.wrongMode()) throw new Error("Claude did not start in the assigned mode");
  };
  const read = (line: string) => {
    observed.accept(line);
    checkMode();
  };
  try {
    let pending = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      pending += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        if (end > 1024 * 1024) throw new Error("Claude stream line too large");
        read(pending.slice(0, end));
        const started = observed.started();
        if (!notified && started && onStart) {
          await onStart(started);
          notified = true;
        }
        pending = pending.slice(end + 1);
      }
      if (pending.length > 1024 * 1024) throw new Error("Claude stream line too large");
    }
    pending += decoder.decode();
    if (pending.trim()) read(pending);
    observed.missedOpening();
    checkMode();
  } catch {
    observed.missedOpening();
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
    const status = await child.status;
    return { evidence: observed.partialEvidence(status.code), turn: "unknown" };
  }
  const status = await child.status;
  await observed.corroborate(Deno.env.get("HOME"));
  return observed.outcome(status.code, expectedSession);
}

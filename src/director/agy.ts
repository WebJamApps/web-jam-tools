/** Structured Antigravity turns run only through the credential-scrubbing task wrapper. */
import { REPORT_WORK } from "./inventory_record.ts";
import type { HandoffEvidence } from "./record.ts";
import { ALLOWED_AGY_MODELS } from "../../hooks/lib/check_agy_model.ts";
import { REFUSAL_REASONS } from "./identity.ts";
import { supportedNewLaunch } from "./launch_models.ts";

/** The line that the wrapper prints when its guard refused to start a transfer. */
const GUARD_REFUSAL = new RegExp(
  `^ERROR: Director transfer evidence could not be verified \\((${
    [...REFUSAL_REASONS, "not-verified"].join("|")
  })\\)\\.$`,
  "m",
);
/** A diagnostic only. A provider can also exit with this status. */
export const PR_CALLER_REFUSED = 77;

export interface AgyOutcome {
  evidence: HandoffEvidence;
  turn: "finished" | "blocked" | "failed" | "unknown";
  worktree?: string;
  followUp?: "ask-obstacle";
  progressUnavailable?: boolean;
  launchRefusal?: string;
  /** Why the wrapper refused to start anything, as one short word. */
  refusal?: string;
}

const DIAGNOSTIC_LIMIT = 2048;
/** More than the longest text that shows a denial. */
const DIAGNOSTIC_OVERLAP = 256;

/**
 * Note each complete line of a command's diagnostics, and its last one once the stream ends. A long
 * line is noted in overlapping pieces, so that a denial anywhere in it counts.
 */
export async function noteDiagnostics(
  stream: ReadableStream<Uint8Array>,
  observed: Pick<AgyEvidence, "noteDiagnostic">,
): Promise<void> {
  let line = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    const lines = (line + decoder.decode(chunk, { stream: true })).split("\n");
    line = lines.pop()!;
    for (const text of lines) observed.noteDiagnostic(text);
    if (line.length > DIAGNOSTIC_LIMIT) {
      // The marks join a word that is cut at either end, so half a word is not taken for a whole one.
      observed.noteDiagnostic(`${line}_`);
      line = `_${line.slice(-DIAGNOSTIC_OVERLAP)}`;
    }
  }
  observed.noteDiagnostic(line + decoder.decode());
}

export class AgyEvidence {
  private session?: string;
  private model?: string;
  private cwd?: string;
  private invalid = false;
  private result?: string;
  private denied = false;
  private refusal?: string;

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
    if (value.event === "init") {
      const init = value.init as Record<string, unknown> | undefined;
      if (
        this.session || this.result || typeof value.conversation_id !== "string" ||
        !value.conversation_id.trim() ||
        !init || typeof init.model !== "string" || !init.model.trim() ||
        typeof init.cwd !== "string" ||
        !init.cwd.startsWith("/") || init.permission_mode !== "request-review"
      ) {
        this.invalid = true;
        return;
      }
      this.session = value.conversation_id;
      this.model = init.model;
      this.cwd = init.cwd;
    } else if (value.event === "step_update") {
      const step = value.step_update as Record<string, unknown> | undefined;
      if (!this.session || this.result || !step || step.conversation_id !== this.session) {
        this.invalid = true;
      }
    } else if (value.event === "result") {
      const result = value.result as Record<string, unknown> | undefined;
      if (
        !this.session || this.result || !result || result.conversation_id !== this.session ||
        typeof result.status !== "string"
      ) {
        this.invalid = true;
        return;
      }
      this.result = result.status;
    }
  }

  noteDiagnostic(text: string): void {
    if (
      /\bdenied\b|permission.{0,80}(?:review|approval)|(?:review|approval).{0,80}permission/i.test(
        text,
      )
    ) this.denied = true;
    // Only the wrapper's own line counts, and only a reason that Director knows.
    this.refusal ??= GUARD_REFUSAL.exec(text)?.[1];
  }

  started(): { sessionRef: string; model: string; cwd: string } | undefined {
    return !this.invalid && this.session && this.model && this.cwd
      ? { sessionRef: this.session, model: this.model, cwd: this.cwd }
      : undefined;
  }

  outcome(exitCode: number, expectedSession?: string): AgyOutcome {
    const partial: HandoffEvidence = {
      exitCode,
      ...(this.session ? { sessionRef: this.session } : {}),
    };
    if (
      this.invalid || !this.session || !this.model || !this.result ||
      (expectedSession && expectedSession !== this.session)
    ) {
      return {
        evidence: partial,
        turn: this.denied ? "blocked" : "unknown",
        ...(this.refusal && !this.session ? { refusal: this.refusal } : {}),
      };
    }
    return {
      evidence: {
        ...partial,
        reportedModel: this.model,
        observedEffort:
          ALLOWED_AGY_MODELS.some((item) =>
              item.slug === this.model || item.displayName === this.model
            )
            ? "high"
            : "unknown",
        observedUltracode: "unknown",
      },
      worktree: this.cwd,
      turn: this.denied
        ? "blocked"
        : exitCode === 0 && this.result === "SUCCESS"
        ? "finished"
        : "failed",
    };
  }
}

/** The wrapper handles setup and runs exactly one model with normal permission controls. */
export async function runAgyTurn(
  repo: string,
  number: number,
  model: string,
  home: string,
  onStart?: (event: { sessionRef: string; model: string; cwd: string }) => Promise<void>,
): Promise<AgyOutcome> {
  if (!supportedNewLaunch("agy", model)) return { evidence: { notStarted: true }, turn: "failed" };
  const wrapper = `${home}/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh`;
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("bash", {
      args: [wrapper, "--director-turn", "--no-land", `${repo}#${number}`],
      env: { AGY_MODELS: model, DIRECTOR_WORK_REPORT: REPORT_WORK },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  return await collectAgyTurn(child, undefined, onStart);
}

/** Launch only the reserved PR handoff through the one-use, credential-scrubbed wrapper. */
export async function runAgyPrAction(input: {
  home: string;
  runId: string;
  key: string;
  handoffId: string;
  challenge?: string;
  model: string;
  cwd: string;
  prompt: string;
  onStart?: (event: { sessionRef: string; model: string; cwd: string }) => Promise<void>;
}): Promise<AgyOutcome> {
  if (!supportedNewLaunch("agy", input.model)) {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  const wrapper = `${input.home}/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh`;
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("/bin/bash", {
      args: [
        wrapper,
        "--director-pr-action",
        input.runId,
        input.key,
        input.handoffId,
        input.model,
        input.prompt,
      ],
      cwd: input.cwd,
      stdin: input.challenge ? "piped" : "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  if (input.challenge) {
    const writer = child.stdin.getWriter();
    // Preflight can close the pipe early. Always reap the wrapper and check the saved record.
    try {
      await writer.write(new TextEncoder().encode(input.challenge));
    } catch { /* The guard cannot use an incomplete challenge. */ }
    await writer.close().catch(() => {});
  }
  return await collectAgyTurn(child, undefined, input.onStart);
}

async function collectAgyTurn(
  child: Deno.ChildProcess,
  expectedSession?: string,
  onStart?: (event: { sessionRef: string; model: string; cwd: string }) => Promise<void>,
): Promise<AgyOutcome> {
  const observed = new AgyEvidence();
  let notified = false;
  try {
    await Promise.all([
      (async () => {
        let pending = "";
        for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
          pending += chunk;
          let end: number;
          while ((end = pending.indexOf("\n")) !== -1) {
            if (end > 1024 * 1024) throw new Error("oversized provider event");
            observed.accept(pending.slice(0, end));
            const started = observed.started();
            if (!notified && started && onStart) {
              await onStart(started);
              notified = true;
            }
            pending = pending.slice(end + 1);
          }
          if (pending.length > 1024 * 1024) throw new Error("oversized provider event");
        }
        if (pending.trim()) observed.accept(pending);
      })(),
      noteDiagnostics(child.stderr, observed),
    ]);
  } catch {
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
    const status = await child.status;
    const outcome = observed.outcome(status.code, expectedSession);
    return {
      evidence: {
        exitCode: status.code,
        ...(outcome.evidence.sessionRef ? { sessionRef: outcome.evidence.sessionRef } : {}),
      },
      turn: "unknown",
    };
  }
  const status = await child.status;
  return observed.outcome(status.code, expectedSession);
}

/** Run a reserved continuation through the same wrapper, in the saved worktree. */
export async function runAgyContinuation(input: {
  home: string;
  runId: string;
  key: string;
  continuationId: string;
  session: string;
  model: string;
  cwd: string;
  prompt: string;
  launchToken?: string;
}): Promise<AgyOutcome> {
  if (!supportedNewLaunch("agy", input.model)) {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  const wrapper = `${input.home}/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh`;
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("bash", {
      args: [
        wrapper,
        "--director-resume",
        input.runId,
        input.key,
        input.continuationId,
        input.session,
        input.model,
        input.prompt,
      ],
      cwd: input.cwd,
      ...(input.launchToken ? { env: { DIRECTOR_RESUME_TOKEN: input.launchToken } } : {}),
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  return await collectAgyTurn(child, input.session);
}

/** Launch a reserved transfer in the preserved checkout through the guarded wrapper. */
export async function runAgyTransfer(input: {
  home: string;
  runId: string;
  key: string;
  transferId: string;
  launchId: string;
  model: string;
  cwd: string;
  prompt: string;
  onStart?: (event: { sessionRef: string; model: string; cwd: string }) => Promise<void>;
}): Promise<AgyOutcome> {
  if (!supportedNewLaunch("agy", input.model)) {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  const wrapper = `${input.home}/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh`;
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command("bash", {
      args: [
        wrapper,
        "--director-transfer",
        input.runId,
        input.key,
        input.transferId,
        input.launchId,
        input.model,
        input.prompt,
      ],
      cwd: input.cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch {
    return { evidence: { notStarted: true }, turn: "failed" };
  }
  return await collectAgyTurn(child, undefined, input.onStart);
}

/** Corroborate a saved conversation with its per-conversation hook evidence. */
export async function verifyAgySession(
  session: string,
  model: string,
  recordPath: string,
  expectedWorktree?: string,
): Promise<boolean> {
  const allowed = ALLOWED_AGY_MODELS.find((entry) => entry.slug === model);
  if (!allowed || !session.trim()) return false;
  const lines = (await Deno.readTextFile(recordPath)).split("\n").filter((line) => line.trim());
  if (!lines.length) return false;
  const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  if (records.some((entry) => !entry || typeof entry !== "object" || Array.isArray(entry))) {
    return false;
  }
  const matched = records.filter((entry) =>
    typeof entry.conversationId === "string" && entry.conversationId === session
  );
  if (
    !matched.length ||
    matched.some((entry) =>
      typeof entry.modelName !== "string" || typeof entry.transcriptPath !== "string" ||
      !entry.transcriptPath.trim()
    )
  ) return false;
  const paths = new Set(matched.map((entry) => entry.transcriptPath as string));
  if (paths.size !== 1) return false;
  if (
    matched.some((entry) =>
      entry.modelName !== allowed.slug && entry.modelName !== allowed.displayName
    )
  ) return false;
  if (expectedWorktree) {
    const expectedReal = await Deno.realPath(expectedWorktree).catch(() => expectedWorktree);
    for (const entry of matched) {
      if (typeof entry.cwd === "string" && entry.cwd.trim()) {
        const entryReal = await Deno.realPath(entry.cwd).catch(() => entry.cwd as string);
        if (entryReal !== expectedReal) return false;
      }
    }
  }
  return (await Deno.stat([...paths][0])).isFile;
}

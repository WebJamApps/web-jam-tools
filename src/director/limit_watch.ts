/** Model-independent local observer for a saved coordinator's session usage events. */
import { fromFileUrl, join } from "@std/path";
import {
  parseTranscriptJsonl,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import { readCodexSession } from "../shared/codex_running_model.ts";
import { readClaudeCapacity } from "./claude_capacity.ts";
import { readClaudeRecord } from "./claude_session.ts";
import { parseCodexCapacity } from "./codex_capacity.ts";
import {
  type AlertChannels,
  alertUnfinished,
  captureCoordinatorLimit,
  type CoordinatorLimitEvent,
} from "./coordinator_limit.ts";
import { invocationDigest } from "./invocation.ts";
import type { CoordinatorTool, RunRecord } from "./record.ts";
import { resolveResetTime } from "./reset_time.ts";
import { readRun, runPaths, type StoreOptions, withSoleLock } from "./store.ts";

async function notificationCommand(
  command: string,
  args: string[],
  timeoutMs = 3000,
  env: Record<string, string> = {},
): Promise<boolean> {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(command, {
      args,
      env,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).spawn();
  } catch {
    return false;
  }
  const timer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch { /* stopped */ }
  }, timeoutMs);
  try {
    return (await child.status).success;
  } finally {
    clearTimeout(timer);
  }
}

/** Probe the local channel without displaying a notification. */
export async function verifyAlertChannel(): Promise<void> {
  try {
    const tty = await Deno.open("/dev/tty", { write: true });
    tty.close();
    return;
  } catch { /* Codex tool calls need not have a controlling terminal. */ }
  if (
    await notificationCommand("gdbus", [
      "call",
      "--session",
      "--dest",
      "org.freedesktop.Notifications",
      "--object-path",
      "/org/freedesktop/Notifications",
      "--method",
      "org.freedesktop.Notifications.GetCapabilities",
    ]) &&
    await notificationCommand("notify-send", ["--version"])
  ) return;
  throw new Error("No local alert channel is available");
}

export async function showLocalAlert(message: string): Promise<void> {
  let tty: Deno.FsFile;
  try {
    tty = await Deno.open("/dev/tty", { write: true });
  } catch {
    if (await notificationCommand("notify-send", ["--urgency=critical", "Director", message])) {
      return;
    }
    throw new Error("The local alert could not be displayed");
  }
  try {
    const bytes = new TextEncoder().encode(`\n${message}\n`);
    let offset = 0;
    while (offset < bytes.length) {
      const count = await tty.write(bytes.subarray(offset));
      if (count <= 0) throw new Error("The terminal alert could not be written");
      offset += count;
    }
  } finally {
    tty.close();
  }
}

/**
 * Ask the shared alert command to notify the phone. It names only the waiting tool. With an alert ID
 * the command reports a skipped or failed notification instead of always succeeding.
 */
export async function showPhoneAlert(
  tool: CoordinatorTool,
  id: string,
  script = fromFileUrl(new URL("../../scripts/agent-alert.sh", import.meta.url)),
  shell = "/bin/bash",
): Promise<void> {
  const agent = tool === "claude-code" ? "claude" : "codex";
  const env = { AGENT_ALERT_ID: id };
  if (!await notificationCommand(shell, [script, agent, "prompt"], 6000, env)) {
    throw new Error("The phone alert could not be sent");
  }
}

/** The two independent channels that announce an interruption: the laptop display and the phone. */
export function coordinatorAlert(
  runId: string,
  tool: CoordinatorTool,
  send = { local: showLocalAlert, phone: showPhoneAlert },
): Required<AlertChannels> {
  const name = tool === "claude-code" ? "Claude Code" : "Codex";
  return {
    display: (phoneFailed) =>
      send.local(
        `Director ${runId} paused: the ${name} coordinator reached a usage limit. Resume the saved run when capacity returns.${
          phoneFailed ? " The phone could not be notified." : ""
        }`,
      ),
    phone: (id) => send.phone(tool, id),
  };
}

async function savedEvent(
  sessionId: string,
  timestamp: string,
  resetAt: string | undefined,
): Promise<CoordinatorLimitEvent> {
  const observedAt = new Date(timestamp).toISOString();
  const id = await invocationDigest(JSON.stringify({ sessionId, observedAt, resetAt }));
  return { id, sessionId, observedAt, ...(resetAt ? { resetAt } : {}) };
}

/** The reset time that Claude Code names, such as "resets 3pm (America/New_York)". */
function claudeReset(text: string, observedAt: string): string | undefined {
  const named = /\bresets (?:at )?([^()]+?) ?\(([A-Za-z_/+-]+)\)/i.exec(text);
  if (!named) return undefined;
  try {
    return resolveResetTime(named[1].replaceAll(",", ""), observedAt, named[2]).resetAt;
  } catch {
    return undefined;
  }
}

/**
 * The limit that ended the newest reply of a Claude Code session. Claude Code saves it as an error
 * reply. A model's reply after it means the session works again. An error with unfamiliar wording
 * counts only when `exhausted` confirms that a usage window is empty.
 */
export async function claudeLimitEvent(
  rows: readonly TranscriptEntry[],
  sessionId: string,
  exhausted: () => Promise<boolean>,
): Promise<CoordinatorLimitEvent | undefined> {
  const latest = rows.findLast((row) => row.type === "assistant" && row.isSidechain !== true);
  if (
    latest?.isApiErrorMessage !== true || latest.sessionId !== sessionId ||
    typeof latest.timestamp !== "string" || !Number.isFinite(Date.parse(latest.timestamp))
  ) return undefined;
  const content = latest.message?.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content)
    ? content.map((block) => typeof block.text === "string" ? block.text : "").join(" ")
    : "";
  const named = /\byou['’]ve hit your\b.*\blimit\b|\bout of (?:extra )?usage\b/i.test(text);
  if (!named && !(latest.error === "rate_limit" && await exhausted())) return undefined;
  return await savedEvent(sessionId, latest.timestamp, claudeReset(text, latest.timestamp));
}

export async function limitEvent(
  text: string,
  sessionId: string,
  now: Date,
): Promise<CoordinatorLimitEvent | undefined> {
  const capacity = parseCodexCapacity(text, now);
  if (capacity.status !== "exhausted") return undefined;
  let observedAt: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const event: unknown = JSON.parse(line);
    if (!event || typeof event !== "object" || Array.isArray(event)) continue;
    const row = event as { type?: unknown; timestamp?: unknown; payload?: { type?: unknown } };
    if (row.type === "event_msg" && row.payload?.type === "token_count") {
      observedAt = typeof row.timestamp === "string" ? row.timestamp : undefined;
    }
  }
  if (!observedAt || !Number.isFinite(Date.parse(observedAt))) return undefined;
  return await savedEvent(sessionId, observedAt, capacity.resetAt);
}

/** A given `display` replaces both real channels, so `phone` is used only when it is given too. */
type WatchOptions = StoreOptions & AlertChannels & {
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  readSession?: (sessionId: string) => Promise<string>;
  ready?: () => Promise<void>;
  intervalMs?: number;
};

/**
 * Poll only the current saved coordinator; never create work or infer a limit from a failure. Each
 * ownership of the run has one watcher: a second one stops, and a newer ownership ends the first.
 */
export async function watchCoordinatorLimit(
  runId: string,
  options: WatchOptions = {},
): Promise<"recorded" | "stopped"> {
  const initial = await readRun(runId, options);
  if (!("record" in initial) || initial.record.status === "complete") {
    throw new Error("The run cannot be read");
  }
  const watched = await withSoleLock(
    join(runPaths(runId, options).dir, `watch-${initial.record.coordinator.generation}.lock`),
    () => watchOwnership(runId, initial.record, options),
  );
  if (watched !== "held") return watched.value;
  await options.ready?.();
  return "stopped";
}

async function watchOwnership(
  runId: string,
  initial: RunRecord,
  options: WatchOptions,
): Promise<"recorded" | "stopped"> {
  const { sessionId, generation } = initial.coordinator;
  const tool = initial.coordinator.tool ?? "codex";
  const source = options.env ?? ((name: string) => Deno.env.get(name));
  const read = options.readSession ?? (async (id: string) => {
    const session = await readCodexSession({
      env: (name) => name === "CODEX_THREAD_ID" ? id : source(name),
    });
    if (session.threadId !== id) throw new Error("The coordinator session changed");
    return session.text;
  });
  // Reading the usage windows opens Claude Code briefly, so an unclear error asks rarely.
  let probedAt = 0;
  const observe = async () => {
    if (tool === "codex") {
      return await limitEvent(await read(sessionId), sessionId, options.now?.() ?? new Date());
    }
    const rows = options.readSession
      ? parseTranscriptJsonl(await options.readSession(sessionId), true)
      : (await readClaudeRecord(sessionId, source)).rows;
    return await claudeLimitEvent(
      rows,
      sessionId,
      async () => {
        if (Date.now() - probedAt < 300_000) return false;
        probedAt = Date.now();
        return (await readClaudeCapacity({ env: source })).status === "exhausted";
      },
    );
  };
  if (options.phone && !options.display) {
    throw new Error("A replacement phone channel needs a replacement display");
  }
  const alert = options.display ? options : { ...options, ...coordinatorAlert(runId, tool) };
  // An alert from before the current ownership is over: the run was resumed.
  const unfinished = (record: RunRecord) =>
    (record.coordinatorAlerts ?? []).filter((item) =>
      item.sessionId === sessionId &&
      Date.parse(item.observedAt) >= Date.parse(record.coordinator.since) &&
      alertUnfinished(item, alert.phone !== undefined)
    );
  const sleep = options.sleep ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const interval = options.intervalMs ?? 15_000;
  if (!Number.isSafeInteger(interval) || interval < 1_000 || interval > 60_000) {
    throw new Error("Invalid watcher interval");
  }
  let first = unfinished(initial).length > 0 ? undefined : { event: await observe() };
  await options.ready?.();
  for (;;) {
    const current = await readRun(runId, options);
    if (!("record" in current)) throw new Error("The watched run is unreadable");
    if (current.record.coordinator.generation !== generation) return "stopped";
    const pending = unfinished(current.record);
    if (pending.length > 1) throw new Error("The pending coordinator alerts are ambiguous");
    if (pending.length === 1) {
      try {
        const result = await captureCoordinatorLimit(
          runId,
          () => Promise.resolve(pending[0]),
          alert,
        );
        if (result !== "pending") return "recorded";
      } catch { /* tried again below */ }
      await sleep(interval);
      continue;
    }
    if (current.record.status !== "active") return "stopped";
    const { event } = first ?? { event: await observe() };
    first = undefined;
    if (event && Date.parse(event.observedAt) >= Date.parse(current.record.coordinator.since)) {
      try {
        const result = await captureCoordinatorLimit(runId, () => Promise.resolve(event), alert);
        if (result !== "pending") return "recorded";
      } catch (error) {
        const saved = await readRun(runId, options);
        if (
          !("record" in saved) ||
          !unfinished(saved.record).some((item) => item.id === event.id)
        ) throw error;
      }
    }
    await sleep(interval);
  }
}

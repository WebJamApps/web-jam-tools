/** Model-independent local observer for a saved coordinator's session usage events. */
import { readCodexSession } from "../shared/codex_running_model.ts";
import { parseCodexCapacity } from "./codex_capacity.ts";
import { captureCoordinatorLimit, type CoordinatorLimitEvent } from "./coordinator_limit.ts";
import { invocationDigest } from "./invocation.ts";
import { readRun, type StoreOptions } from "./store.ts";

async function displayOnTerminal(runId: string): Promise<void> {
  const tty = await Deno.open("/dev/tty", { write: true });
  try {
    const bytes = new TextEncoder().encode(
      `\nDirector ${runId} paused: the coordinator reached a usage limit. Resume the saved run when capacity returns.\n`,
    );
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
  const normalized = new Date(observedAt).toISOString();
  const id = await invocationDigest(
    JSON.stringify({ sessionId, observedAt: normalized, resetAt: capacity.resetAt }),
  );
  return {
    id,
    sessionId,
    observedAt: normalized,
    ...(capacity.resetAt ? { resetAt: capacity.resetAt } : {}),
  };
}

/** Poll only the current saved coordinator; never create work or infer a limit from a failure. */
export async function watchCoordinatorLimit(
  runId: string,
  options: StoreOptions & {
    now?: () => Date;
    sleep?: (ms: number) => Promise<void>;
    readSession?: (sessionId: string) => Promise<string>;
    display?: () => Promise<void>;
    ready?: () => Promise<void>;
    intervalMs?: number;
  } = {},
): Promise<"recorded" | "stopped"> {
  const initial = await readRun(runId, options);
  if (!("record" in initial) || initial.record.status === "complete") {
    throw new Error("The run cannot be read");
  }
  const sessionId = initial.record.coordinator.sessionId;
  const source = options.env ?? ((name: string) => Deno.env.get(name));
  const read = options.readSession ?? (async (id: string) => {
    const session = await readCodexSession({
      env: (name) => name === "CODEX_THREAD_ID" ? id : source(name),
    });
    if (session.threadId !== id) throw new Error("The coordinator session changed");
    return session.text;
  });
  const sleep = options.sleep ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const interval = options.intervalMs ?? 15_000;
  if (!Number.isSafeInteger(interval) || interval < 1_000 || interval > 60_000) {
    throw new Error("Invalid watcher interval");
  }
  const hasPending = initial.record.coordinatorAlerts?.some((item) =>
    item.sessionId === sessionId && !item.displayedAt
  );
  let first: string | undefined = hasPending ? undefined : await read(sessionId);
  await options.ready?.();
  for (;;) {
    const current = await readRun(runId, options);
    if (!("record" in current)) throw new Error("The watched run is unreadable");
    if (current.record.coordinator.sessionId !== sessionId) return "stopped";
    const pending = (current.record.coordinatorAlerts ?? []).filter((item) =>
      item.sessionId === sessionId && !item.displayedAt
    );
    if (pending.length > 1) throw new Error("The pending coordinator alerts are ambiguous");
    if (pending.length === 1) {
      try {
        await captureCoordinatorLimit(runId, () => Promise.resolve(pending[0]), {
          ...options,
          display: options.display ?? (() => displayOnTerminal(runId)),
        });
        return "recorded";
      } catch {
        await sleep(interval);
        continue;
      }
    }
    if (current.record.status !== "active") return "stopped";
    const text = first ?? await read(sessionId);
    first = undefined;
    const event = await limitEvent(text, sessionId, options.now?.() ?? new Date());
    if (event && Date.parse(event.observedAt) >= Date.parse(current.record.coordinator.since)) {
      try {
        await captureCoordinatorLimit(runId, () => Promise.resolve(event), {
          ...options,
          display: options.display ?? (() => displayOnTerminal(runId)),
        });
        return "recorded";
      } catch (error) {
        const saved = await readRun(runId, options);
        if (
          !("record" in saved) ||
          !saved.record.coordinatorAlerts?.some((item) =>
            item.id === event.id && item.sessionId === sessionId && !item.displayedAt
          )
        ) throw error;
        await sleep(interval);
        continue;
      }
    }
    await sleep(interval);
  }
}

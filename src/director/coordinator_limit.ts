/** Preserve a coordinator quota interruption without invoking a model. */
import { readRun, runPaths, saveRecord, type StoreOptions, withFileLock } from "./store.ts";
import type { RunRecord } from "./record.ts";

export interface CoordinatorLimitEvent {
  sessionId: string;
  /** Stable, non-secret identifier from the local event source. */
  id: string;
  observedAt: string;
  resetAt?: string;
}

async function displayDefaultAlert(): Promise<void> {
  const bytes = new TextEncoder().encode(
    "Director paused: the coordinator reached a usage limit. Open the saved run for remaining work and reset details.\n",
  );
  let offset = 0;
  while (offset < bytes.length) {
    const count = await Deno.stdout.write(bytes.subarray(offset));
    if (count <= 0) throw new Error("Cannot display the coordinator alert");
    offset += count;
  }
}

/**
 * The supervisor provides verified local event evidence. The event is bound to the current
 * coordinator under the run lock; an absent, malformed or stale observation changes nothing.
 * A durable visible alert is saved with the run before it is reported to the caller.
 *
 * The phone is notified first, so a laptop that cannot show the alert never holds it back. Each
 * channel's success is saved on its own: a laptop retry or a restart does not notify the phone again.
 */
export async function captureCoordinatorLimit(
  runId: string,
  read: (() => Promise<CoordinatorLimitEvent | undefined>) | undefined,
  options: StoreOptions & { display?: () => Promise<void>; phone?: () => Promise<void> } = {},
): Promise<"recorded" | "already-recorded" | "none"> {
  if (!read) throw new Error("Coordinator limit evidence is unavailable");
  const event = await read();
  if (event === undefined) return "none";
  const timestamp = (value: unknown): value is string =>
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  if (
    !event || typeof event.sessionId !== "string" || !event.sessionId.trim() ||
    typeof event.id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(event.id) ||
    !timestamp(event.observedAt) || (event.resetAt !== undefined &&
      (!timestamp(event.resetAt) || Date.parse(event.resetAt) <= Date.parse(event.observedAt)))
  ) {
    throw new Error("Coordinator limit evidence is invalid");
  }
  return await withFileLock(runPaths(runId, options).lock, async () => {
    const saved = await readRun(runId, options);
    if (
      !("record" in saved) || saved.record.status === "complete" ||
      saved.record.coordinator.sessionId !== event.sessionId ||
      Date.parse(event.observedAt) < Date.parse(saved.record.coordinator.since)
    ) {
      throw new Error("Coordinator limit evidence does not match this run");
    }
    const alerts = saved.record.coordinatorAlerts;
    if (
      alerts !== undefined &&
      (!Array.isArray(alerts) ||
        alerts.some((item) =>
          !item || typeof item !== "object" || typeof item.id !== "string" ||
          typeof item.sessionId !== "string"
        ))
    ) throw new Error("Saved coordinator alerts are unreadable");
    const existing = alerts?.find((item) =>
      item.id === event.id && item.sessionId === event.sessionId
    );
    if (
      existing && (existing.observedAt !== event.observedAt || existing.resetAt !== event.resetAt)
    ) {
      throw new Error("Coordinator limit event conflicts with its saved alert");
    }
    if (existing?.displayedAt) return "already-recorded";
    let next: RunRecord = saved.record;
    if (!existing) {
      next = {
        ...saved.record,
        status: "paused" as const,
        coordinatorAlerts: [...(alerts ?? []), {
          id: event.id,
          sessionId: event.sessionId,
          observedAt: event.observedAt,
          ...(event.resetAt ? { resetAt: event.resetAt } : {}),
        }],
        updatedAt: event.observedAt,
      };
      delete next.monitorWait;
      await saveRecord(next, options);
    }
    const mark = async (channel: "phonedAt" | "displayedAt") => {
      next.coordinatorAlerts = next.coordinatorAlerts!.map((item) =>
        item.id === event.id && item.sessionId === event.sessionId
          ? { ...item, [channel]: new Date().toISOString() }
          : item
      );
      await saveRecord(next, options);
    };
    if (options.phone && !existing?.phonedAt) {
      if (await options.phone().then(() => true, () => false)) await mark("phonedAt");
    }
    await (options.display ?? displayDefaultAlert)();
    await mark("displayedAt");
    return "recorded";
  }, options);
}

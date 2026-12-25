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

type SavedAlert = NonNullable<RunRecord["coordinatorAlerts"]>[number];

/** A phone that cannot be reached is tried this many times, then the laptop says so. */
export const PHONE_ATTEMPTS = 5;

/** A record from before phone results were saved is finished once the laptop has shown it. */
function phoneUnfinished(alert: SavedAlert): boolean {
  return !alert.phonedAt && !alert.phoneFailedAt &&
    (alert.phoneAttempts !== undefined || !alert.displayedAt);
}

/** Whether a saved alert still has to reach the laptop or, when it is used, the phone. */
export function alertUnfinished(alert: SavedAlert, usesPhone: boolean): boolean {
  return !alert.displayedAt || (usesPhone && phoneUnfinished(alert));
}

/** How an interruption is announced. Each channel rejects when its alert was not delivered. */
export interface AlertChannels {
  /** `phoneFailed` is true once the phone has been given up. */
  display?: (phoneFailed: boolean) => Promise<void>;
  /** A repeated `id` replaces the notification that an earlier attempt may have delivered. */
  phone?: (id: string) => Promise<void>;
}

/**
 * The supervisor provides verified local event evidence. The event is bound to the current
 * coordinator under the run lock; an absent, malformed or stale observation changes nothing.
 * A durable visible alert is saved with the run before it is reported to the caller.
 *
 * The laptop and the phone are separate: each saves its own result, neither waits for the other to
 * succeed, and a replay tries only what is unfinished. A phone attempt is counted before it is sent,
 * so that an interrupted one is never forgotten. "pending" means that the phone needs another try.
 */
export async function captureCoordinatorLimit(
  runId: string,
  read: (() => Promise<CoordinatorLimitEvent | undefined>) | undefined,
  options: StoreOptions & AlertChannels = {},
): Promise<"recorded" | "already-recorded" | "pending" | "none"> {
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
    const { phone } = options;
    if (existing && !alertUnfinished(existing, phone !== undefined)) return "already-recorded";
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
          ...(phone ? { phoneAttempts: 0 } : {}),
        }],
        updatedAt: event.observedAt,
      };
      delete next.monitorWait;
      await saveRecord(next, options);
    }
    const current = () =>
      next.coordinatorAlerts!.find((item) =>
        item.id === event.id && item.sessionId === event.sessionId
      )!;
    const set = (values: Partial<SavedAlert>) => {
      const changed = { ...current(), ...values };
      next.coordinatorAlerts = next.coordinatorAlerts!.map((item) =>
        item.id === event.id && item.sessionId === event.sessionId ? changed : item
      );
    };
    // The change is kept in memory even when saving it fails, so the next save carries it too.
    const change = async (values: Partial<SavedAlert>) => {
      set(values);
      await saveRecord(next, options);
    };
    let unsaved = false;
    if (phone && phoneUnfinished(current())) {
      try {
        const attempts = current().phoneAttempts ?? 0;
        let delivered = false;
        if (attempts < PHONE_ATTEMPTS) {
          try {
            await change({ phoneAttempts: attempts + 1 });
          } catch (error) {
            // Nothing was sent, so the attempt does not count.
            set({ phoneAttempts: attempts });
            throw error;
          }
          delivered = await phone(event.id).then(() => true, () => false);
        }
        if (delivered) await change({ phonedAt: new Date().toISOString() });
        else if (attempts + 1 >= PHONE_ATTEMPTS) {
          // Show the laptop alert again, now saying that the phone was not reached.
          await change({ phoneFailedAt: new Date().toISOString(), displayedAt: undefined });
        }
      } catch {
        unsaved = true;
      }
    }
    if (!current().displayedAt) {
      await (options.display ?? displayDefaultAlert)(current().phoneFailedAt !== undefined);
      await change({ displayedAt: new Date().toISOString() });
    } else if (unsaved) await saveRecord(next, options);
    return alertUnfinished(current(), phone !== undefined) ? "pending" : "recorded";
  }, options);
}

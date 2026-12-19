/** A local observer can pause a timed-out run but cannot dispatch, approve or complete work. */
import { type MonitorClock, monitorWait } from "./monitor.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { readRun, runPaths, saveRecord, type StoreOptions, withFileLock } from "./store.ts";

export async function runLocalMonitor(
  runId: string,
  source: PullRequestSource,
  options: StoreOptions & { clock?: MonitorClock } = {},
): Promise<"changed" | "timeout" | "superseded"> {
  const saved = await readRun(runId, options);
  if (!("record" in saved) || saved.record.status !== "active") {
    throw new Error("The active run cannot be read");
  }
  const wait = saved.record.monitorWait as { id?: unknown; startedAt?: unknown } | undefined;
  if (
    !wait || typeof wait.id !== "string" || !/^[0-9a-f-]{36}$/i.test(wait.id) ||
    typeof wait.startedAt !== "string" || !Number.isFinite(Date.parse(wait.startedAt)) ||
    new Date(wait.startedAt).toISOString() !== wait.startedAt
  ) {
    throw new Error("The prepared monitor wait is missing or unreadable");
  }
  const fingerprint = JSON.stringify(saved.record);
  const unchanged = async () => {
    const current = await readRun(runId, options);
    if (!("record" in current)) throw new Error("The monitored run cannot be read");
    return JSON.stringify(current.record) === fingerprint;
  };
  let result: "changed" | "timeout";
  try {
    result = await monitorWait(saved.record, source, options.clock, {
      startedAt: Date.parse(wait.startedAt),
      unchanged,
    });
  } catch (error) {
    await withFileLock(runPaths(runId, options).lock, async () => {
      const current = await readRun(runId, options);
      if (!("record" in current)) throw new Error("The monitored run cannot be read");
      const currentWait = current.record.monitorWait as { id?: unknown } | undefined;
      if (currentWait?.id === wait.id) {
        const next = { ...current.record };
        delete next.monitorWait;
        next.updatedAt = new Date(options.clock?.now() ?? Date.now()).toISOString();
        await saveRecord(next, options);
      }
    }, options);
    throw error;
  }
  return await withFileLock(runPaths(runId, options).lock, async () => {
    const current = await readRun(runId, options);
    if (!("record" in current)) throw new Error("The monitored run cannot be read");
    if (JSON.stringify(current.record) !== fingerprint) {
      const currentWait = current.record.monitorWait as { id?: unknown } | undefined;
      if (currentWait?.id === wait.id) {
        const next = { ...current.record };
        delete next.monitorWait;
        next.updatedAt = new Date(options.clock?.now() ?? Date.now()).toISOString();
        await saveRecord(next, options);
      }
      return "superseded";
    }
    const next = { ...current.record };
    delete next.monitorWait;
    next.status = result === "timeout" ? "paused" : "active";
    next.monitorResult = {
      kind: result,
      at: new Date(options.clock?.now() ?? Date.now()).toISOString(),
    };
    next.updatedAt = new Date(options.clock?.now() ?? Date.now()).toISOString();
    await saveRecord(next, options);
    return result;
  }, options);
}

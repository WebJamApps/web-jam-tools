/** Read only the current coordinator session's locally recorded Codex allowance. */
import { readCodexSession } from "../shared/codex_running_model.ts";
import { verifyCoordinator } from "./identity.ts";
import type { DirectorOptions } from "./run.ts";
import type { Capacity } from "./quota.ts";

export function parseCodexCapacity(
  transcript: string,
  now: Date,
): { status: Capacity; resetAt?: string } {
  if (!Number.isFinite(now.getTime())) return { status: "unknown" };
  let latest: { timestamp?: unknown; payload?: { rate_limits?: unknown } } | undefined;
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return { status: "unknown" };
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const event = value as Record<string, unknown>;
    if (
      event.type !== "event_msg" || !event.payload || typeof event.payload !== "object" ||
      Array.isArray(event.payload)
    ) continue;
    const payload = event.payload as Record<string, unknown>;
    if (payload.type === "token_count") latest = { timestamp: event.timestamp, payload };
  }
  const time = typeof latest?.timestamp === "string" ? Date.parse(latest.timestamp) : NaN;
  if (!Number.isFinite(time) || time > now.getTime() || now.getTime() - time > 5 * 60_000) {
    return { status: "unknown" };
  }
  const raw = latest?.payload?.rate_limits;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "unknown" };
  const limits = raw as Record<string, unknown>;
  if (
    limits.limit_id !== "codex" || !Object.hasOwn(limits, "primary") ||
    !Object.hasOwn(limits, "secondary")
  ) return { status: "unknown" };
  const windows = [limits.primary, limits.secondary].filter((item) => item !== null);
  if (!windows.length) return { status: "unknown" };
  const parsed: Array<{ used: number; reset: number }> = [];
  for (const window of windows) {
    if (!window || typeof window !== "object" || Array.isArray(window)) {
      return { status: "unknown" };
    }
    const item = window as Record<string, unknown>;
    if (
      typeof item.used_percent !== "number" || !Number.isFinite(item.used_percent) ||
      item.used_percent < 0 || item.used_percent > 100 ||
      typeof item.resets_at !== "number" || !Number.isFinite(item.resets_at) ||
      item.resets_at * 1000 <= now.getTime()
    ) return { status: "unknown" };
    parsed.push({ used: item.used_percent, reset: item.resets_at * 1000 });
  }
  const exhausted = parsed.filter((item) => item.used >= 100);
  return exhausted.length
    ? {
      status: "exhausted",
      resetAt: new Date(Math.max(...exhausted.map((item) => item.reset))).toISOString(),
    }
    : { status: "available" };
}

export async function readCodexCapacity(
  options: DirectorOptions = {},
): Promise<{ status: Capacity; resetAt?: string }> {
  const identity = await verifyCoordinator(options);
  const session = await readCodexSession(options);
  if (session.threadId !== identity.sessionId) return { status: "unknown" };
  return parseCodexCapacity(session.text, options.now?.() ?? new Date());
}

/** Validated window balances for a coordinator's work-size judgment. */
export function parseCodexBalances(
  transcript: string,
  now: Date,
): { status: Capacity; remaining: number[] } {
  const current = parseCodexCapacity(transcript, now);
  if (current.status === "unknown") return { status: "unknown", remaining: [] };
  let latest: Record<string, unknown> | undefined;
  for (const line of transcript.split("\n")) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { type?: unknown; payload?: Record<string, unknown> };
    if (row.type === "event_msg" && row.payload?.type === "token_count") latest = row.payload;
  }
  const limits = latest?.rate_limits as Record<string, unknown>;
  const remaining = [limits.primary, limits.secondary].filter((window) => window !== null).map((
    window,
  ) => 1 - (window as { used_percent: number }).used_percent / 100);
  if (current.status === "available" && remaining.length !== 2) {
    return { status: "unknown", remaining: [] };
  }
  return { status: current.status, remaining };
}

export async function readCodexBalances(
  options: DirectorOptions = {},
): Promise<{ status: Capacity; remaining: number[] }> {
  const identity = await verifyCoordinator(options);
  const session = await readCodexSession(options);
  return session.threadId === identity.sessionId
    ? parseCodexBalances(session.text, options.now?.() ?? new Date())
    : { status: "unknown", remaining: [] };
}

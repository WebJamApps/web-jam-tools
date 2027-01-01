/** Only retain the allowance window and deadline, never provider billing data. */
import type { TranscriptEntry } from "../../hooks/lib/select_transcript_entry.ts";

export interface ClaudeLimit {
  window?: string;
  resetAt?: string;
}

export function rejectedWindow(raw: unknown): ClaudeLimit | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { status, rateLimitType, resetsAt } = raw as Record<string, unknown>;
  if (status !== "rejected") return;
  if (
    rateLimitType !== undefined && (typeof rateLimitType !== "string" ||
      !/^(five_hour|seven_day(?:_[a-z]+)?|weekly|monthly)$/.test(rateLimitType))
  ) return;
  if (
    resetsAt !== undefined && (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) ||
      resetsAt <= 0 || resetsAt > 8640000000000)
  ) return;
  return {
    ...(typeof rateLimitType === "string" ? { window: rateLimitType } : {}),
    ...(typeof resetsAt === "number" ? { resetAt: new Date(resetsAt * 1000).toISOString() } : {}),
  };
}

export function providerError(row: TranscriptEntry | undefined, session: string) {
  return row?.type === "assistant" && row.isSidechain !== true &&
    row.isApiErrorMessage === true && row.sessionId === session &&
    row.message?.model === "<synthetic>";
}

export function savedLimit(row: TranscriptEntry | undefined, session: string) {
  if (!providerError(row, session) || row?.error !== "rate_limit") return;
  const quota = rejectedWindow(row.quotaLimits);
  return quota?.window ? quota : undefined;
}

export function matchingLimit(a: ClaudeLimit, b: ClaudeLimit) {
  return (!a.window || !b.window || a.window === b.window) &&
    (!a.resetAt || !b.resetAt || a.resetAt === b.resetAt);
}

/** Record a current human report without saving the human message itself. */
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";
import { readCodexSession } from "../shared/codex_running_model.ts";
import { requireOwnedRun } from "./authority.ts";
import { readCodexCapacity } from "./codex_capacity.ts";
import { humanMessages } from "./human_messages.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { type Capacity, readAgyClaudeUsage, readAgyGeminiCapacity } from "./quota.ts";
import type { WorkerTool } from "./record.ts";
import {
  formatResolvedReset,
  parseStrictResetInstant,
  type ResolvedResetTime,
  resolveResetTime,
  validateTimeZone,
} from "./reset_time.ts";
import { type DirectorOptions, updateRun } from "./run.ts";
import { readRun } from "./store.ts";

export { formatResolvedReset, type ResolvedResetTime, resolveResetTime, validateTimeZone };

export type Allowance = "codex" | "claude-code" | "agy-gemini" | "agy-claude-gpt";
const allowances: readonly Allowance[] = [
  "codex",
  "claude-code",
  "agy-gemini",
  "agy-claude-gpt",
];
const FIVE_MINUTES_MS = 5 * 60_000;
const REPORT_KEYS = new Set([
  "allowance",
  "tool",
  "sessionId",
  "messageId",
  "digest",
  "observedAt",
  "status",
  "timeZone",
  "resetAt",
  "resetUntil",
]);

export function allowanceTool(allowance: Allowance): WorkerTool {
  if (allowance === "codex") return "codex";
  if (allowance === "claude-code") return "claude-code";
  return "agy";
}

export interface ResetInput {
  resetUntil?: string;
  resetAt?: string;
  timeZone?: string;
}

export interface RecordedLimitResult {
  tool: WorkerTool;
  allowance: Allowance;
  observedAt: string;
  timeZone?: string;
  resetAt?: string;
  displayReset?: string;
}

export interface OperatorLimitCorrection {
  corrected: boolean;
  available?: boolean;
}

export interface OperatorCapacityState {
  status: Capacity | "none";
  kind?: "exhausted" | "available";
  expired?: boolean;
  invalid?: boolean;
  tool?: WorkerTool;
  observedAt?: string;
  timeZone?: string;
  resetAt?: string;
  sessionId?: string;
  messageId?: string;
}

export interface RevalidatedOperatorLimit {
  allowance: Allowance;
  tool: WorkerTool;
  kind: "exhausted" | "available";
  status: "exhausted" | "available" | "expired" | "unverified";
  observedAt: string;
  timeZone?: string;
  resetAt?: string;
}

interface Report {
  allowance: Allowance;
  tool?: WorkerTool;
  sessionId: string;
  messageId: string;
  digest: string;
  observedAt: string;
  status?: "exhausted" | "available";
  timeZone?: string;
  resetAt?: string;
  resetUntil?: string;
}

function validReports(value: unknown): value is Report[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const record = item as Record<string, unknown>;
    if (Object.keys(record).some((key) => !REPORT_KEYS.has(key))) return false;
    if (
      typeof record.allowance !== "string" ||
      !allowances.includes(record.allowance as Allowance) ||
      typeof record.sessionId !== "string" || !record.sessionId ||
      typeof record.messageId !== "string" || !record.messageId ||
      typeof record.digest !== "string" || !/^[a-f0-9]{64}$/.test(record.digest) ||
      typeof record.observedAt !== "string" || !Number.isFinite(Date.parse(record.observedAt)) ||
      (record.status !== undefined && record.status !== "exhausted" &&
        record.status !== "available") ||
      seen.has(record.allowance)
    ) return false;
    const allowance = record.allowance as Allowance;
    if (record.tool !== undefined && record.tool !== allowanceTool(allowance)) return false;
    const hasReset = record.resetAt !== undefined;
    const hasZone = record.timeZone !== undefined;
    const hasUntil = record.resetUntil !== undefined;
    if (record.status === "available") {
      if (hasReset || hasZone || hasUntil) return false;
    } else {
      if (hasReset !== hasZone) return false;
      if (!hasReset && hasUntil) return false;
      if (hasReset) {
        if (typeof record.resetAt !== "string" || typeof record.timeZone !== "string") return false;
        try {
          const parsed = parseStrictResetInstant(
            record.resetAt,
            record.observedAt,
            record.timeZone,
          );
          if (parsed.resetAt !== record.resetAt || parsed.timeZone !== record.timeZone) {
            return false;
          }
        } catch {
          return false;
        }
        if (hasUntil && (typeof record.resetUntil !== "string" || !record.resetUntil.trim())) {
          return false;
        }
      }
    }
    seen.add(allowance);
  }
  return true;
}

function hasValidHumanSessionMeta(text: string, sessionId: string): boolean {
  const metas: Record<string, unknown>[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const row = parsed as Record<string, unknown>;
    if (row.type === "session_meta") {
      if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) {
        return false;
      }
      metas.push(row.payload as Record<string, unknown>);
    }
  }
  return metas.length === 1 && metas[0].id === sessionId && isHumanStartedCodexMeta(metas[0]);
}

async function readReportMessage(
  sessionId: string,
  messageId: string,
  observedAt: string,
  options: DirectorOptions,
) {
  const parent = options.env ?? ((name: string) => Deno.env.get(name));
  const session = await readCodexSession({
    env: (name) => name === "CODEX_THREAD_ID" ? sessionId : parent(name),
  });
  if (session.threadId !== sessionId || !hasValidHumanSessionMeta(session.text, sessionId)) {
    throw new Error("The reporting session cannot be verified");
  }
  const messages = humanMessages(session.text).filter((message) => message.messageId === messageId);
  if (messages.length !== 1 || messages[0].timestamp !== observedAt) {
    throw new Error("The original human report message cannot be verified");
  }
  return messages[0];
}

async function challenge(runId: string, allowance: Allowance, options: DirectorOptions) {
  if (!allowances.includes(allowance)) throw new DirectorRefusal("conflict", "Unknown allowance");
  const { identity } = await requireOwnedRun(runId, options);
  const session = await readCodexSession(options);
  const latest = humanMessages(session.text).at(-1);
  const now = (options.now?.() ?? new Date()).getTime();
  const at = latest && Date.parse(latest.timestamp);
  if (
    session.threadId !== identity.sessionId || !latest || !Number.isFinite(at) ||
    at! > now || now - at! > FIVE_MINUTES_MS
  ) {
    throw new DirectorRefusal("unreadable", "A recent human message is required");
  }
  return {
    tool: allowanceTool(allowance),
    allowance,
    sessionId: identity.sessionId,
    messageId: latest.messageId,
    observedAt: latest.timestamp,
    digest: await invocationDigest(
      JSON.stringify({ runId, allowance, sessionId: identity.sessionId, message: latest }),
    ),
  };
}

function resolveAttestedReset(
  observedAt: string,
  reset: ResetInput | undefined,
): { resolved: ResolvedResetTime; resetUntil?: string } | undefined {
  if (reset === undefined) return undefined;
  const hasUntil = reset.resetUntil !== undefined;
  const hasAt = reset.resetAt !== undefined;
  const hasZone = reset.timeZone !== undefined;
  if (!hasUntil && !hasAt && !hasZone) return undefined;
  try {
    if (hasUntil) {
      const resolved = resolveResetTime(reset.resetUntil!, observedAt, reset.timeZone);
      if (hasAt) {
        const checked = parseStrictResetInstant(reset.resetAt!, observedAt, resolved.timeZone);
        if (checked.resetAt !== resolved.resetAt) {
          throw new Error("Reset instant does not match the resolved reset expression");
        }
      }
      return { resolved, resetUntil: reset.resetUntil!.trim() };
    }
    if (hasAt) {
      if (!hasZone || typeof reset.timeZone !== "string" || !reset.timeZone.trim()) {
        throw new Error("A time zone is required with a reset instant");
      }
      const resolved = parseStrictResetInstant(reset.resetAt!, observedAt, reset.timeZone);
      return { resolved };
    }
    throw new Error("A reset time is required when a time zone is supplied");
  } catch (error) {
    throw new DirectorRefusal(
      "conflict",
      error instanceof Error ? error.message : "Reset time is ambiguous",
    );
  }
}

/** A current provider reading, not an elapsed timer, clears a saved operator limit. */
export async function reconcileOperatorLimit(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
  read?: () => Promise<{ status: Capacity }>,
): Promise<void> {
  if (allowance !== "codex" && allowance !== "agy-claude-gpt" && allowance !== "agy-gemini") {
    throw new DirectorRefusal(
      "unreadable",
      "No verified availability reader exists for this allowance",
    );
  }
  const { record } = await requireOwnedRun(runId, options);
  if (!validReports(record.operatorLimits)) {
    throw new DirectorRefusal("unreadable", "No operator limit can be reconciled");
  }
  const matches = record.operatorLimits.filter((item: Report) => item?.allowance === allowance);
  if (matches.length !== 1 || (matches[0].status ?? "exhausted") !== "exhausted") {
    throw new DirectorRefusal("unreadable", "The operator limit is missing or ambiguous");
  }
  const state = await inspectOperatorCapacity(runId, allowance, options);
  if (state.invalid) {
    throw new DirectorRefusal("unreadable", "The operator limit cannot be verified");
  }
  if (!state.expired) {
    throw new DirectorRefusal("conflict", "The operator report is still current or unreadable");
  }
  const fingerprint = JSON.stringify(matches[0]);
  const capacity = await (read ??
    (allowance === "codex"
      ? () => readCodexCapacity(options)
      : allowance === "agy-claude-gpt"
      ? () => readAgyClaudeUsage(options.now?.(), options.env)
      : () => readAgyGeminiCapacity(options.now?.(), options.env)))();
  if (capacity.status !== "available") {
    throw new DirectorRefusal("conflict", "Fresh provider capacity is unavailable or unknown");
  }
  await updateRun(runId, (current) => {
    if (!validReports(current.operatorLimits)) {
      throw new DirectorRefusal("conflict", "The operator limit changed");
    }
    const currentMatches = current.operatorLimits.filter((item: Report) =>
      item?.allowance === allowance
    );
    if (currentMatches.length !== 1 || JSON.stringify(currentMatches[0]) !== fingerprint) {
      throw new DirectorRefusal("conflict", "The operator limit changed");
    }
    return {
      ...current,
      operatorLimits: current.operatorLimits.filter((item: Report) =>
        item?.allowance !== allowance
      ),
    };
  }, options);
}

export const challengeOperatorLimit = challenge;

export async function attestOperatorLimit(
  runId: string,
  allowance: Allowance,
  digest: string,
  exhausted: boolean,
  options: DirectorOptions = {},
  reset?: ResetInput,
): Promise<RecordedLimitResult> {
  if (!exhausted || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new DirectorRefusal("conflict", "An exhausted judgment is required");
  }
  const report = await challenge(runId, allowance, options);
  if (report.digest !== digest) {
    throw new DirectorRefusal("conflict", "The operator report changed");
  }
  const resolved = resolveAttestedReset(report.observedAt, reset);
  const entry: Report = {
    tool: report.tool,
    allowance: report.allowance,
    sessionId: report.sessionId,
    messageId: report.messageId,
    observedAt: report.observedAt,
    digest: report.digest,
    status: "exhausted",
    ...(resolved
      ? {
        timeZone: resolved.resolved.timeZone,
        resetAt: resolved.resolved.resetAt,
        ...(resolved.resetUntil ? { resetUntil: resolved.resetUntil } : {}),
      }
      : {}),
  };
  await updateRun(runId, (record) => {
    const reports = record.operatorLimits ?? [];
    if (!validReports(reports)) {
      throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
    }
    const existing = reports.find((item: Report) => item.allowance === allowance);
    if (existing && Date.parse(existing.observedAt) > Date.parse(report.observedAt)) {
      throw new DirectorRefusal("conflict", "A newer operator report already exists");
    }
    return {
      ...record,
      operatorLimits: [...reports.filter((item: Report) => item.allowance !== allowance), entry],
    };
  }, options);
  return {
    tool: report.tool,
    allowance: report.allowance,
    observedAt: report.observedAt,
    ...(resolved
      ? {
        timeZone: resolved.resolved.timeZone,
        resetAt: resolved.resolved.resetAt,
        displayReset: resolved.resolved.displayReset,
      }
      : {}),
  };
}

/** A fresh direct human message may also report usable capacity for one named allowance. */
export async function attestOperatorAvailability(
  runId: string,
  allowance: Allowance,
  digest: string,
  available: boolean,
  options: DirectorOptions = {},
): Promise<void> {
  if (!available || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new DirectorRefusal("conflict", "A usable-capacity judgment is required");
  }
  const report = await challenge(runId, allowance, options);
  if (report.digest !== digest) {
    throw new DirectorRefusal("conflict", "The operator report changed");
  }
  if (await operatorCapacity(runId, allowance, options) === "exhausted") {
    throw new DirectorRefusal("conflict", "A current exhaustion report must be reconciled first");
  }
  const { record } = await requireOwnedRun(runId, options);
  const before = JSON.stringify(record.operatorLimits);
  await updateRun(runId, (current) => {
    if (JSON.stringify(current.operatorLimits) !== before) {
      throw new DirectorRefusal("conflict", "The operator reports changed");
    }
    const reports = current.operatorLimits ?? [];
    if (!validReports(reports)) {
      throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
    }
    return {
      ...current,
      operatorLimits: [...reports.filter((item: Report) => item.allowance !== allowance), {
        tool: report.tool,
        allowance: report.allowance,
        sessionId: report.sessionId,
        messageId: report.messageId,
        observedAt: report.observedAt,
        digest: report.digest,
        status: "available",
      }],
    };
  }, options);
}

/** A verified newer message from Josh may explicitly correct an active exhaustion report. */
export async function correctOperatorLimit(
  runId: string,
  allowance: Allowance,
  digest: string,
  correction: OperatorLimitCorrection,
  options: DirectorOptions = {},
): Promise<{
  corrected: true;
  allowance: Allowance;
  tool: WorkerTool;
  status: "cleared" | "available";
}> {
  if (
    !correction || correction.corrected !== true ||
    (correction.available !== undefined && typeof correction.available !== "boolean") ||
    !/^[a-f0-9]{64}$/.test(digest)
  ) {
    throw new DirectorRefusal("conflict", "A verified operator correction is required");
  }
  const report = await challenge(runId, allowance, options);
  if (report.digest !== digest) {
    throw new DirectorRefusal("conflict", "The operator report changed");
  }
  const { record } = await requireOwnedRun(runId, options);
  if (!validReports(record.operatorLimits)) {
    throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
  }
  const matches = record.operatorLimits.filter((item: Report) => item.allowance === allowance);
  if (matches.length !== 1 || (matches[0].status ?? "exhausted") !== "exhausted") {
    throw new DirectorRefusal("conflict", "No exhaustion report exists to correct");
  }
  const existing = matches[0];
  if (
    (existing.sessionId === report.sessionId && existing.messageId === report.messageId) ||
    Date.parse(report.observedAt) < Date.parse(existing.observedAt)
  ) {
    throw new DirectorRefusal("conflict", "A correction requires a newer human message");
  }
  const before = JSON.stringify(record.operatorLimits);
  await updateRun(runId, (current) => {
    if (JSON.stringify(current.operatorLimits) !== before) {
      throw new DirectorRefusal("conflict", "The operator reports changed");
    }
    const reports = current.operatorLimits ?? [];
    if (!validReports(reports)) {
      throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
    }
    const remaining = reports.filter((item: Report) => item.allowance !== allowance);
    return {
      ...current,
      operatorLimits: correction.available === true
        ? [
          ...remaining,
          {
            tool: report.tool,
            allowance: report.allowance,
            sessionId: report.sessionId,
            messageId: report.messageId,
            observedAt: report.observedAt,
            digest: report.digest,
            status: "available",
          },
        ]
        : remaining,
    };
  }, options);
  return {
    corrected: true,
    allowance,
    tool: report.tool,
    status: correction.available === true ? "available" : "cleared",
  };
}

/**
 * Inspect and revalidate one allowance's saved operator report from its original session evidence.
 * Distinguishes active reports, cleanly expired reports, and invalid/unreadable records.
 */
export async function inspectOperatorCapacity(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
): Promise<OperatorCapacityState> {
  if (!allowances.includes(allowance)) return { status: "unknown", invalid: true };
  const identity = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || saved.record.coordinator.sessionId !== identity.sessionId) {
    return { status: "unknown", invalid: true };
  }
  if (saved.record.operatorLimits === undefined) return { status: "none" };
  if (!validReports(saved.record.operatorLimits)) return { status: "unknown", invalid: true };
  const reports = saved.record.operatorLimits.filter((item: Report) =>
    item?.allowance === allowance
  ) as Report[];
  if (reports.length === 0) return { status: "none" };
  if (reports.length !== 1) return { status: "unknown", invalid: true };
  const report = reports[0];
  const kind = report.status ?? "exhausted";
  const tool = allowanceTool(allowance);
  const allowedSessions = new Set([
    saved.record.coordinator.sessionId,
    ...saved.record.previousCoordinators.map((coordinator) => coordinator.sessionId),
  ]);
  if (!allowedSessions.has(report.sessionId)) return { status: "unknown", invalid: true };
  try {
    const call = await (options.readInvocation ?? readDirectorInvocation)(identity, options);
    if (
      saved.record.coordinator.invocation?.messageId !== call.messageId ||
      saved.record.coordinator.invocation.timestamp !== call.timestamp ||
      saved.record.coordinator.invocation.digest !== call.digest
    ) return { status: "unknown", invalid: true };
    const message = await readReportMessage(
      report.sessionId,
      report.messageId,
      report.observedAt,
      options,
    );
    const digest = await invocationDigest(
      JSON.stringify({ runId, allowance, sessionId: report.sessionId, message }),
    );
    if (digest !== report.digest) return { status: "unknown", invalid: true };
    const at = Date.parse(message.timestamp);
    const now = (options.now?.() ?? new Date()).getTime();
    if (!Number.isFinite(at) || !Number.isFinite(now) || at > now) {
      return { status: "unknown", invalid: true };
    }
    if (kind === "available") {
      const current = report.sessionId === identity.sessionId && now - at <= FIVE_MINUTES_MS;
      return {
        status: current ? "available" : "unknown",
        kind: "available",
        expired: !current,
        tool,
        observedAt: report.observedAt,
        sessionId: report.sessionId,
        messageId: report.messageId,
      };
    }
    if (report.resetAt !== undefined && report.timeZone !== undefined) {
      if (report.resetUntil !== undefined) {
        const rechecked = resolveResetTime(report.resetUntil, report.observedAt, report.timeZone);
        if (rechecked.resetAt !== report.resetAt || rechecked.timeZone !== report.timeZone) {
          return { status: "unknown", invalid: true };
        }
      }
      const resetMs = Date.parse(report.resetAt);
      if (!Number.isFinite(resetMs) || resetMs <= at) return { status: "unknown", invalid: true };
      const active = now < resetMs;
      return {
        status: active ? "exhausted" : "unknown",
        kind: "exhausted",
        expired: !active,
        tool,
        observedAt: report.observedAt,
        timeZone: report.timeZone,
        resetAt: report.resetAt,
        sessionId: report.sessionId,
        messageId: report.messageId,
      };
    }
    // Older or undated exhaustion report: never acquires a reset time; stays current for 5 minutes.
    const active = now - at <= FIVE_MINUTES_MS;
    return {
      status: active ? "exhausted" : "unknown",
      kind: "exhausted",
      expired: !active,
      tool,
      observedAt: report.observedAt,
      sessionId: report.sessionId,
      messageId: report.messageId,
    };
  } catch {
    return { status: "unknown", invalid: true };
  }
}

/** A report establishes exhaustion until reset (or 5 min); missing/expired leaves capacity unknown. */
export async function operatorCapacity(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
): Promise<Capacity | "none"> {
  return (await inspectOperatorCapacity(runId, allowance, options)).status;
}

/** Revalidate every saved operator report from original evidence without resetting any clock. */
export async function revalidateOperatorLimits(
  runId: string,
  options: DirectorOptions = {},
): Promise<{ valid: boolean; reports: RevalidatedOperatorLimit[] }> {
  const { record } = await requireOwnedRun(runId, options);
  if (record.operatorLimits === undefined) return { valid: true, reports: [] };
  if (!validReports(record.operatorLimits)) return { valid: false, reports: [] };
  const reports: RevalidatedOperatorLimit[] = [];
  for (const item of record.operatorLimits) {
    const state = await inspectOperatorCapacity(runId, item.allowance, options);
    reports.push({
      allowance: item.allowance,
      tool: allowanceTool(item.allowance),
      kind: item.status ?? "exhausted",
      status: state.invalid
        ? "unverified"
        : state.expired
        ? "expired"
        : state.status === "exhausted"
        ? "exhausted"
        : "available",
      observedAt: item.observedAt,
      ...(item.timeZone ? { timeZone: item.timeZone } : {}),
      ...(item.resetAt ? { resetAt: item.resetAt } : {}),
    });
  }
  return { valid: true, reports };
}

/** Record a current human report without saving the human message itself. */

import { UncertainAuthorship } from "../../hooks/lib/agent_messages.ts";
import { requireOwnedRun } from "./authority.ts";
import { readClaudeCapacity } from "./claude_capacity.ts";
import { readCodexCapacity } from "./codex_capacity.ts";
import { type HumanMessage, readHumanMessages } from "./human_messages.ts";
import { type CoordinatorTool, DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { type Capacity, readAgyClaudeUsage, readAgyGeminiCapacity } from "./quota.ts";
import { type PendingQuestion, sameCoordinator, type WorkerTool } from "./record.ts";
import {
  formatResolvedReset,
  parseStrictResetInstant,
  type ResolvedResetTime,
  resolveResetTime,
  validateTimeZone,
} from "./reset_time.ts";
import {
  type DirectorOptions,
  recordAllowanceQuestion,
  retireAllowanceQuestions,
  updateRun,
} from "./run.ts";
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
  "reporter",
  "sessionId",
  "messageId",
  "digest",
  "observedAt",
  "status",
  "timeZone",
  "resetAt",
  "resetUntil",
]);
const WATERMARK_KEYS = new Set(["sessionId", "messageId", "observedAt", "cleared"]);

export function allowanceTool(allowance: Allowance): WorkerTool {
  if (allowance === "codex") return "codex";
  if (allowance === "claude-code") return "claude-code";
  return "agy";
}

export interface ResetInput {
  resetUntil?: string;
  resetAt?: string;
  timeZone?: string;
  /** Exact original human message reference when intervening messages arrived in the session. */
  messageId?: string;
  /** Digest binding the exact intervening messages inspected by the coordinator. */
  interveningDigest?: string;
  /** Coordinator attestation that intervening messages contain no superseding correction. */
  noSupersedingCorrection?: boolean;
}

export interface OperatorLimitChallenge {
  tool: WorkerTool;
  allowance: Allowance;
  /** The tool that received the report, when it is not Codex. */
  reporter?: "claude-code";
  sessionId: string;
  messageId: string;
  observedAt: string;
  digest: string;
  interveningCount?: number;
  interveningDigest?: string;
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

/** A provider's reading, and when the first of its windows resets if it says so. */
export interface ProviderReading {
  status: Capacity;
  resetAt?: string;
  /** One of its windows may reset at any other time. */
  resetUnknown?: boolean;
}

/** An allowance now. An exhaustion without an end here may be over at any time. */
export interface CapacityReading {
  status: Capacity;
  exhaustedUntil?: string;
}

/** The earliest of several times. */
export const earliest = (times: readonly string[]): string | undefined =>
  times.length
    ? times.reduce((first, time) => Date.parse(time) < Date.parse(first) ? time : first)
    : undefined;

/** Until when an allowance stays exhausted at least, by the provider and the operator's report. */
export function exhaustionEnd(
  provider: ProviderReading,
  operator: OperatorCapacityState,
): { exhaustedUntil?: string } {
  const exhaustedUntil = earliest([
    provider.status === "exhausted" && !provider.resetUnknown ? provider.resetAt : undefined,
    operator.status === "exhausted" ? operator.resetAt ?? operator.validUntil : undefined,
  ].filter((time) => time !== undefined));
  return exhaustedUntil === undefined ? {} : { exhaustedUntil };
}

export interface OperatorCapacityState {
  status: Capacity | "none";
  kind?: "exhausted" | "available";
  expired?: boolean;
  invalid?: boolean;
  tool?: WorkerTool;
  observedAt?: string;
  /** When a report without a reset time stops counting. */
  validUntil?: string;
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
  /** The tool that received the report. Codex reports leave it out, as they always have. */
  reporter?: "claude-code";
  sessionId: string;
  messageId: string;
  digest: string;
  observedAt: string;
  status?: "exhausted" | "available";
  timeZone?: string;
  resetAt?: string;
  resetUntil?: string;
}

interface Watermark {
  sessionId: string;
  messageId: string;
  observedAt: string;
  cleared?: boolean;
}

type Watermarks = Partial<Record<Allowance, Watermark>>;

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
      (record.reporter !== undefined && record.reporter !== "claude-code") ||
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

function validWatermarks(value: unknown): value is Watermarks | undefined {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!allowances.includes(key as Allowance)) return false;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const item = raw as Record<string, unknown>;
    if (Object.keys(item).some((field) => !WATERMARK_KEYS.has(field))) return false;
    if (
      typeof item.sessionId !== "string" || !item.sessionId ||
      typeof item.messageId !== "string" || !item.messageId ||
      typeof item.observedAt !== "string" || !Number.isFinite(Date.parse(item.observedAt)) ||
      (item.cleared !== undefined && typeof item.cleared !== "boolean")
    ) return false;
  }
  return true;
}

/** Read a coordinator session's human messages. Each one must come from Josh's own terminal. */
async function sessionMessages(
  tool: CoordinatorTool,
  sessionId: string,
  options: DirectorOptions,
): Promise<HumanMessage[] | null> {
  return await readHumanMessages({ tool, sessionId }, options);
}

async function readReportMessage(
  tool: CoordinatorTool,
  sessionId: string,
  messageId: string,
  observedAt: string,
  options: DirectorOptions,
) {
  const all = await sessionMessages(tool, sessionId, options);
  if (!all) throw new Error("The reporting session cannot be verified");
  const messages = all.filter((message) => message.messageId === messageId);
  if (messages.length !== 1 || messages[0].timestamp !== observedAt) {
    throw new Error("The original human report message cannot be verified");
  }
  return messages[0];
}

function reporterOf(tool: CoordinatorTool): { reporter?: "claude-code" } {
  return tool === "claude-code" ? { reporter: tool } : {};
}

async function messageDigest(
  runId: string,
  allowance: Allowance,
  sessionId: string,
  message: HumanMessage,
): Promise<string> {
  return await invocationDigest(
    JSON.stringify({ runId, allowance, sessionId, message }),
  );
}

async function interveningMessagesDigest(
  runId: string,
  allowance: Allowance,
  sessionId: string,
  messageId: string,
  after: HumanMessage[],
): Promise<string> {
  return await invocationDigest(
    JSON.stringify({ runId, allowance, sessionId, messageId, after }),
  );
}

function isMessageBeforeInSession(
  messages: HumanMessage[],
  candidateId: string,
  referenceId: string,
): boolean {
  const candidateIdx = messages.findIndex((item) => item.messageId === candidateId);
  const referenceIdx = messages.findIndex((item) => item.messageId === referenceId);
  return candidateIdx >= 0 && referenceIdx >= 0 && candidateIdx < referenceIdx;
}

function isSuperseded(
  allowance: Allowance,
  sessionId: string,
  messageId: string,
  observedAt: string,
  messages: HumanMessage[],
  reports: Report[],
  watermarks: Watermarks | undefined,
): boolean {
  const candidateMs = Date.parse(observedAt);
  const watermark = watermarks?.[allowance];
  if (watermark) {
    const sameAsWatermark = watermark.sessionId === sessionId && watermark.messageId === messageId;
    if (sameAsWatermark) {
      if (watermark.cleared === true) return true;
    } else {
      if (candidateMs < Date.parse(watermark.observedAt)) return true;
      if (
        watermark.sessionId === sessionId &&
        isMessageBeforeInSession(messages, messageId, watermark.messageId)
      ) return true;
    }
  }
  const existing = reports.find((item) => item.allowance === allowance);
  if (existing && !(existing.sessionId === sessionId && existing.messageId === messageId)) {
    if (candidateMs < Date.parse(existing.observedAt)) return true;
    if (
      existing.sessionId === sessionId &&
      isMessageBeforeInSession(messages, messageId, existing.messageId)
    ) return true;
  }
  return false;
}

export async function readCoordinatorMessages(
  sessionId: string,
  options: DirectorOptions,
): Promise<HumanMessage[]> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const claude = env("CLAUDE_CODE_SESSION_ID");
  const messages = (claude || env("CODEX_THREAD_ID")) === sessionId
    ? await sessionMessages(claude ? "claude-code" : "codex", sessionId, options)
    : null;
  if (!messages) {
    throw new DirectorRefusal("unreadable", "The coordinator session cannot be verified");
  }
  return messages;
}

async function challenge(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
  messageId?: string,
): Promise<OperatorLimitChallenge> {
  if (!allowances.includes(allowance)) throw new DirectorRefusal("conflict", "Unknown allowance");
  const { identity, record } = await requireOwnedRun(runId, options);
  const messages = await readCoordinatorMessages(identity.sessionId, options);
  const now = (options.now?.() ?? new Date()).getTime();
  if (!Number.isFinite(now)) {
    throw new DirectorRefusal("unreadable", "Current clock is invalid");
  }
  if (messageId === undefined) {
    const latest = messages.at(-1);
    const at = latest && Date.parse(latest.timestamp);
    if (!latest || !Number.isFinite(at) || at! > now || now - at! > FIVE_MINUTES_MS) {
      throw new DirectorRefusal("unreadable", "A recent human message is required");
    }
    return {
      tool: allowanceTool(allowance),
      allowance,
      ...reporterOf(identity.tool),
      sessionId: identity.sessionId,
      messageId: latest.messageId,
      observedAt: latest.timestamp,
      digest: await messageDigest(runId, allowance, identity.sessionId, latest),
    };
  }
  if (typeof messageId !== "string" || !messageId.trim()) {
    throw new DirectorRefusal("conflict", "An exact message identifier is required");
  }
  const matches = messages.map((message, index) => ({ message, index })).filter(({ message }) =>
    message.messageId === messageId
  );
  if (matches.length !== 1) {
    throw new DirectorRefusal("unreadable", "The referenced human message cannot be verified");
  }
  const { message: target, index } = matches[0];
  const at = Date.parse(target.timestamp);
  if (!Number.isFinite(at) || at > now) {
    throw new DirectorRefusal("unreadable", "The referenced human message timestamp is invalid");
  }
  const reports = record.operatorLimits ?? [];
  if (!validReports(reports) || !validWatermarks(record.operatorLimitWatermarks)) {
    throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
  }
  if (
    isSuperseded(
      allowance,
      identity.sessionId,
      target.messageId,
      target.timestamp,
      messages,
      reports,
      record.operatorLimitWatermarks as Watermarks | undefined,
    )
  ) {
    throw new DirectorRefusal("conflict", "The referenced operator report has been superseded");
  }
  const after = messages.slice(index + 1);
  const digest = await messageDigest(runId, allowance, identity.sessionId, target);
  if (after.length > 0) {
    return {
      tool: allowanceTool(allowance),
      allowance,
      ...reporterOf(identity.tool),
      sessionId: identity.sessionId,
      messageId: target.messageId,
      observedAt: target.timestamp,
      digest,
      interveningCount: after.length,
      interveningDigest: await interveningMessagesDigest(
        runId,
        allowance,
        identity.sessionId,
        target.messageId,
        after,
      ),
    };
  }
  return {
    tool: allowanceTool(allowance),
    allowance,
    ...reporterOf(identity.tool),
    sessionId: identity.sessionId,
    messageId: target.messageId,
    observedAt: target.timestamp,
    digest,
    interveningCount: 0,
  };
}

function hasResetSpec(reset: ResetInput | undefined): boolean {
  return reset !== undefined &&
    (reset.resetUntil !== undefined || reset.resetAt !== undefined || reset.timeZone !== undefined);
}

function resolveAttestedReset(
  observedAt: string,
  reset: ResetInput | undefined,
): { resolved: ResolvedResetTime; resetUntil?: string } | undefined {
  if (!hasResetSpec(reset)) return undefined;
  const hasUntil = reset!.resetUntil !== undefined;
  const hasAt = reset!.resetAt !== undefined;
  const hasZone = reset!.timeZone !== undefined;
  try {
    if (hasUntil) {
      const resolved = resolveResetTime(reset!.resetUntil!, observedAt, reset!.timeZone);
      if (hasAt) {
        const checked = parseStrictResetInstant(reset!.resetAt!, observedAt, resolved.timeZone);
        if (checked.resetAt !== resolved.resetAt) {
          throw new Error("Reset instant does not match the resolved reset expression");
        }
      }
      return { resolved, resetUntil: reset!.resetUntil!.trim() };
    }
    if (hasAt) {
      if (!hasZone || typeof reset!.timeZone !== "string" || !reset!.timeZone.trim()) {
        throw new Error("A time zone is required with a reset instant");
      }
      const resolved = parseStrictResetInstant(reset!.resetAt!, observedAt, reset!.timeZone);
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

function resultForReport(report: Report): RecordedLimitResult {
  const tool = allowanceTool(report.allowance);
  if (report.resetAt !== undefined && report.timeZone !== undefined) {
    return {
      tool,
      allowance: report.allowance,
      observedAt: report.observedAt,
      timeZone: report.timeZone,
      resetAt: report.resetAt,
      displayReset: formatResolvedReset(report.resetAt, report.timeZone),
    };
  }
  return {
    tool,
    allowance: report.allowance,
    observedAt: report.observedAt,
  };
}

/** Record at most one shared unanswered capacity question per allowance in a run. */
export async function recordCapacityQuestion(
  runId: string,
  allowance: Allowance,
  text: string,
  options: DirectorOptions = {},
): Promise<{ question: PendingQuestion; created: boolean }> {
  if (!allowances.includes(allowance)) throw new DirectorRefusal("conflict", "Unknown allowance");
  const now = options.now?.() ?? new Date();
  if (!Number.isFinite(now.getTime())) {
    throw new DirectorRefusal("unreadable", "Current clock is invalid");
  }
  return await recordAllowanceQuestion(runId, allowance, text, options);
}

/** Retire unanswered capacity questions once a verified reading resolves those allowances. */
export async function retireCapacityQuestions(
  runId: string,
  resolved: readonly Allowance[],
  reason: (allowance: Allowance) => string = (allowance) =>
    `Resolved by verified ${allowance} capacity reading.`,
  options: DirectorOptions = {},
): Promise<number> {
  if (!resolved.length) return 0;
  const now = options.now?.() ?? new Date();
  if (!Number.isFinite(now.getTime())) return 0;
  return await retireAllowanceQuestions(runId, resolved, reason, options);
}

/** Share the same provider selection across planning, launch, and operator checks. */
export async function readProviderCapacity(
  allowance: Allowance,
  options: DirectorOptions,
): Promise<ProviderReading> {
  switch (allowance) {
    case "claude-code":
      return await readClaudeCapacity(options);
    case "codex":
      return await readCodexCapacity(options);
    case "agy-claude-gpt":
      return await readAgyClaudeUsage(options.now?.(), options.env);
    case "agy-gemini":
      return await readAgyGeminiCapacity(options.now?.(), options.env);
    default:
      return { status: "unknown" };
  }
}

/** A current provider reading, not an elapsed timer, clears a saved operator limit. */
export async function reconcileOperatorLimit(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
  read?: () => Promise<{ status: Capacity }>,
): Promise<void> {
  if (!allowances.includes(allowance)) {
    throw new DirectorRefusal(
      "unreadable",
      "No verified availability reader exists for this allowance",
    );
  }
  const { record } = await requireOwnedRun(runId, options);
  if (!validReports(record.operatorLimits) || !validWatermarks(record.operatorLimitWatermarks)) {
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
  const capacity = await (read ? read() : readProviderCapacity(allowance, options));
  if (capacity.status !== "available") {
    throw new DirectorRefusal("conflict", "Fresh provider capacity is unavailable or unknown");
  }
  await updateRun(
    runId,
    (current) => {
      if (
        !validReports(current.operatorLimits) || !validWatermarks(current.operatorLimitWatermarks)
      ) {
        throw new DirectorRefusal("conflict", "The operator limit changed");
      }
      const currentMatches = current.operatorLimits.filter((item: Report) =>
        item?.allowance === allowance
      );
      if (currentMatches.length !== 1 || JSON.stringify(currentMatches[0]) !== fingerprint) {
        throw new DirectorRefusal("conflict", "The operator limit changed");
      }
      const watermarks: Watermarks = {
        ...(current.operatorLimitWatermarks as Watermarks | undefined),
        [allowance]: {
          sessionId: currentMatches[0].sessionId,
          messageId: currentMatches[0].messageId,
          observedAt: currentMatches[0].observedAt,
          cleared: true,
        },
      };
      return {
        ...current,
        operatorLimits: current.operatorLimits.filter((item: Report) =>
          item?.allowance !== allowance
        ),
        operatorLimitWatermarks: watermarks,
      };
    },
    options,
    record.coordinator,
  );
  await retireCapacityQuestions(
    runId,
    [allowance],
    (name) => `Resolved by verified ${name} provider capacity reading.`,
    { readUnder: record.coordinator, ...options },
  );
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
  if (!allowances.includes(allowance)) throw new DirectorRefusal("conflict", "Unknown allowance");
  if (!exhausted || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new DirectorRefusal("conflict", "An exhausted judgment is required");
  }
  if (
    reset?.noSupersedingCorrection === false ||
    (reset?.messageId !== undefined && (typeof reset.messageId !== "string" || !reset.messageId)) ||
    (reset?.interveningDigest !== undefined &&
      (typeof reset.interveningDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(reset.interveningDigest)))
  ) {
    throw new DirectorRefusal("conflict", "Invalid operator limit reference or verification");
  }
  const { identity, record: began } = await requireOwnedRun(runId, options);
  const messages = await readCoordinatorMessages(identity.sessionId, options);
  const now = (options.now?.() ?? new Date()).getTime();
  if (!Number.isFinite(now)) {
    throw new DirectorRefusal("unreadable", "Current clock is invalid");
  }
  const datedRequest = hasResetSpec(reset);
  let target: HumanMessage | undefined;
  let targetIndex = -1;
  if (reset?.messageId !== undefined) {
    const found = messages.map((message, index) => ({ message, index })).filter(({ message }) =>
      message.messageId === reset.messageId
    );
    if (found.length !== 1) {
      throw new DirectorRefusal("unreadable", "The referenced human message cannot be verified");
    }
    target = found[0].message;
    targetIndex = found[0].index;
    const actualDigest = await messageDigest(runId, allowance, identity.sessionId, target);
    if (actualDigest !== digest) {
      throw new DirectorRefusal("conflict", "The operator report changed");
    }
  } else {
    const latest = messages.at(-1);
    if (!latest) throw new DirectorRefusal("unreadable", "A recent human message is required");
    const latestDigest = await messageDigest(runId, allowance, identity.sessionId, latest);
    if (latestDigest !== digest) {
      throw new DirectorRefusal("conflict", "The operator report changed");
    }
    target = latest;
    targetIndex = messages.length - 1;
  }

  const at = Date.parse(target.timestamp);
  if (!Number.isFinite(at) || at > now) {
    throw new DirectorRefusal("unreadable", "A recent human message is required");
  }
  const after = messages.slice(targetIndex + 1);
  if (after.length > 0) {
    if (!datedRequest) {
      throw new DirectorRefusal(
        "conflict",
        "Intervening messages require a dated reset report with verified non-superseding check",
      );
    }
    if (reset?.noSupersedingCorrection !== true || !reset.interveningDigest) {
      throw new DirectorRefusal(
        "conflict",
        "Intervening human messages require verified no-superseding-correction attestation",
      );
    }
    const expectedIntervening = await interveningMessagesDigest(
      runId,
      allowance,
      identity.sessionId,
      target.messageId,
      after,
    );
    if (reset.interveningDigest !== expectedIntervening) {
      throw new DirectorRefusal("conflict", "Intervening human messages changed");
    }
  } else if (reset?.interveningDigest !== undefined) {
    throw new DirectorRefusal("conflict", "Intervening human messages changed");
  }

  if (!datedRequest && now - at > FIVE_MINUTES_MS) {
    throw new DirectorRefusal("unreadable", "A recent human message is required");
  }

  const resolved = resolveAttestedReset(target.timestamp, reset);
  if (resolved && Date.parse(resolved.resolved.resetAt) <= now) {
    throw new DirectorRefusal("conflict", "The stated reset time has already passed");
  }

  const report = {
    tool: allowanceTool(allowance),
    allowance,
    ...reporterOf(identity.tool),
    sessionId: identity.sessionId,
    messageId: target.messageId,
    observedAt: target.timestamp,
    digest,
  };
  let savedEntry: Report | undefined;
  await updateRun(
    runId,
    (record) => {
      const reports = record.operatorLimits ?? [];
      if (!validReports(reports) || !validWatermarks(record.operatorLimitWatermarks)) {
        throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
      }
      const watermarks = record.operatorLimitWatermarks as Watermarks | undefined;
      if (
        isSuperseded(
          allowance,
          report.sessionId,
          report.messageId,
          report.observedAt,
          messages,
          reports,
          watermarks,
        )
      ) {
        throw new DirectorRefusal("conflict", "The operator report has been superseded");
      }
      const existing = reports.find((item: Report) => item.allowance === allowance);
      const existingExhausted = existing !== undefined &&
        (existing.status ?? "exhausted") === "exhausted";
      const sameMessage = existing !== undefined &&
        existing.sessionId === report.sessionId &&
        existing.messageId === report.messageId;
      const existingHasDeadline = existingExhausted &&
        existing.resetAt !== undefined && existing.timeZone !== undefined;
      const existingLiveDeadline = existingHasDeadline && now < Date.parse(existing.resetAt!);

      if (sameMessage && existingExhausted) {
        if (existingHasDeadline && !resolved) {
          // Retry without reset fields preserves the saved deadline intact.
          savedEntry = existing;
          return record;
        }
        if (existingHasDeadline && resolved) {
          if (
            resolved.resolved.resetAt === existing.resetAt &&
            resolved.resolved.timeZone === existing.timeZone
          ) {
            savedEntry = existing;
            return record;
          }
          throw new DirectorRefusal(
            "conflict",
            "A conflicting reset time cannot reinterpret the same operator report",
          );
        }
        if (!existingHasDeadline && resolved) {
          throw new DirectorRefusal(
            "conflict",
            "An existing undated operator report cannot be reinterpreted with a reset time",
          );
        }
        savedEntry = existing;
        return record;
      }

      if (!sameMessage && existingLiveDeadline) {
        if (!resolved) {
          // An undated reminder while a live dated outage is active preserves the saved deadline.
          savedEntry = existing;
          return record;
        }
        if (Date.parse(resolved.resolved.resetAt) < Date.parse(existing.resetAt!)) {
          throw new DirectorRefusal(
            "conflict",
            "A verified correction is required to shorten an active outage deadline",
          );
        }
      }

      const entry: Report = {
        tool: report.tool,
        allowance: report.allowance,
        ...(report.reporter ? { reporter: report.reporter } : {}),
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
      savedEntry = entry;
      const nextWatermarks: Watermarks = {
        ...watermarks,
        [allowance]: {
          sessionId: report.sessionId,
          messageId: report.messageId,
          observedAt: report.observedAt,
          cleared: false,
        },
      };
      return {
        ...record,
        operatorLimits: [...reports.filter((item: Report) => item.allowance !== allowance), entry],
        operatorLimitWatermarks: nextWatermarks,
      };
    },
    options,
    began.coordinator,
  );
  await retireCapacityQuestions(
    runId,
    [allowance],
    (name) => `Resolved by operator exhaustion report for ${name}.`,
    { readUnder: began.coordinator, ...options },
  );
  return resultForReport(savedEntry!);
}

/** A fresh direct human message may also report usable capacity for one named allowance. */
export async function attestOperatorAvailability(
  runId: string,
  allowance: Allowance,
  digest: string,
  available: boolean,
  options: DirectorOptions = {},
  readProvider?: () => Promise<{ status: Capacity }>,
): Promise<void> {
  if (!available || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new DirectorRefusal("conflict", "A usable-capacity judgment is required");
  }
  const { record, identity } = await requireOwnedRun(runId, options);
  // Strictly latest direct human message within 5 minutes in the current session.
  const report = await challenge(runId, allowance, options);
  if (report.digest !== digest) {
    throw new DirectorRefusal("conflict", "The operator report changed");
  }
  if (await operatorCapacity(runId, allowance, options) === "exhausted") {
    throw new DirectorRefusal("conflict", "A current exhaustion report must be reconciled first");
  }
  const provider = await (readProvider ? readProvider() : readProviderCapacity(allowance, options));
  if (provider.status === "exhausted") {
    throw new DirectorRefusal(
      "conflict",
      "A positive report cannot clear a current provider denial or exhausted window",
    );
  }
  const messages = await readCoordinatorMessages(identity.sessionId, options);
  const before = JSON.stringify(record.operatorLimits);
  await updateRun(
    runId,
    (current) => {
      if (JSON.stringify(current.operatorLimits) !== before) {
        throw new DirectorRefusal("conflict", "The operator reports changed");
      }
      const reports = current.operatorLimits ?? [];
      if (!validReports(reports) || !validWatermarks(current.operatorLimitWatermarks)) {
        throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
      }
      const watermarks = current.operatorLimitWatermarks as Watermarks | undefined;
      if (
        isSuperseded(
          allowance,
          report.sessionId,
          report.messageId,
          report.observedAt,
          messages,
          reports,
          watermarks,
        )
      ) {
        throw new DirectorRefusal("conflict", "The operator report has been superseded");
      }
      const existing = reports.find((item: Report) => item.allowance === allowance);
      if (
        existing &&
        existing.sessionId === report.sessionId &&
        existing.messageId === report.messageId
      ) {
        throw new DirectorRefusal(
          "conflict",
          "A capacity report cannot be renewed by replaying the same message",
        );
      }
      const nextWatermarks: Watermarks = {
        ...watermarks,
        [allowance]: {
          sessionId: report.sessionId,
          messageId: report.messageId,
          observedAt: report.observedAt,
          cleared: false,
        },
      };
      return {
        ...current,
        operatorLimits: [...reports.filter((item: Report) => item.allowance !== allowance), {
          tool: report.tool,
          allowance: report.allowance,
          ...(report.reporter ? { reporter: report.reporter } : {}),
          sessionId: report.sessionId,
          messageId: report.messageId,
          observedAt: report.observedAt,
          digest: report.digest,
          status: "available",
        }],
        operatorLimitWatermarks: nextWatermarks,
      };
    },
    options,
    record.coordinator,
  );
  await retireCapacityQuestions(
    runId,
    [allowance],
    (name) => `Resolved by operator availability report for ${name}.`,
    { readUnder: record.coordinator, ...options },
  );
}

/** A verified newer message from Josh may explicitly clear, mark available, or shorten an outage. */
export async function correctOperatorLimit(
  runId: string,
  allowance: Allowance,
  digest: string,
  correction: OperatorLimitCorrection,
  options: DirectorOptions = {},
  reset?: ResetInput,
): Promise<{
  corrected: true;
  allowance: Allowance;
  tool: WorkerTool;
  status: "cleared" | "available" | "exhausted";
  timeZone?: string;
  resetAt?: string;
  displayReset?: string;
}> {
  const hasReset = hasResetSpec(reset);
  if (
    !correction || correction.corrected !== true ||
    (correction.available !== undefined && typeof correction.available !== "boolean") ||
    (correction.available === true && hasReset) ||
    reset?.messageId !== undefined || reset?.interveningDigest !== undefined ||
    reset?.noSupersedingCorrection !== undefined ||
    !/^[a-f0-9]{64}$/.test(digest)
  ) {
    throw new DirectorRefusal("conflict", "A verified operator correction is required");
  }
  const report = await challenge(runId, allowance, options);
  if (report.digest !== digest) {
    throw new DirectorRefusal("conflict", "The operator report changed");
  }
  const now = (options.now?.() ?? new Date()).getTime();
  const resolved = resolveAttestedReset(report.observedAt, reset);
  if (resolved && Date.parse(resolved.resolved.resetAt) <= now) {
    throw new DirectorRefusal("conflict", "The corrected reset time has already passed");
  }
  const { record, identity } = await requireOwnedRun(runId, options);
  const messages = await readCoordinatorMessages(identity.sessionId, options);
  if (!validReports(record.operatorLimits) || !validWatermarks(record.operatorLimitWatermarks)) {
    throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
  }
  const matches = record.operatorLimits.filter((item: Report) => item.allowance === allowance);
  if (matches.length !== 1 || (matches[0].status ?? "exhausted") !== "exhausted") {
    throw new DirectorRefusal("conflict", "No exhaustion report exists to correct");
  }
  const existing = matches[0];
  if (
    (existing.sessionId === report.sessionId && existing.messageId === report.messageId) ||
    Date.parse(report.observedAt) < Date.parse(existing.observedAt) ||
    (existing.sessionId === report.sessionId &&
      isMessageBeforeInSession(messages, report.messageId, existing.messageId))
  ) {
    throw new DirectorRefusal("conflict", "A correction requires a newer human message");
  }
  const before = JSON.stringify(record.operatorLimits);
  await updateRun(
    runId,
    (current) => {
      if (JSON.stringify(current.operatorLimits) !== before) {
        throw new DirectorRefusal("conflict", "The operator reports changed");
      }
      const reports = current.operatorLimits ?? [];
      if (!validReports(reports) || !validWatermarks(current.operatorLimitWatermarks)) {
        throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
      }
      const remaining = reports.filter((item: Report) => item.allowance !== allowance);
      const nextWatermarks: Watermarks = {
        ...(current.operatorLimitWatermarks as Watermarks | undefined),
        [allowance]: {
          sessionId: report.sessionId,
          messageId: report.messageId,
          observedAt: report.observedAt,
          cleared: correction.available !== true && !resolved,
        },
      };
      const nextLimits = correction.available === true
        ? [
          ...remaining,
          {
            tool: report.tool,
            allowance: report.allowance,
            ...(report.reporter ? { reporter: report.reporter } : {}),
            sessionId: report.sessionId,
            messageId: report.messageId,
            observedAt: report.observedAt,
            digest: report.digest,
            status: "available" as const,
          },
        ]
        : resolved
        ? [
          ...remaining,
          {
            tool: report.tool,
            allowance: report.allowance,
            ...(report.reporter ? { reporter: report.reporter } : {}),
            sessionId: report.sessionId,
            messageId: report.messageId,
            observedAt: report.observedAt,
            digest: report.digest,
            status: "exhausted" as const,
            timeZone: resolved.resolved.timeZone,
            resetAt: resolved.resolved.resetAt,
            ...(resolved.resetUntil ? { resetUntil: resolved.resetUntil } : {}),
          },
        ]
        : remaining;
      return {
        ...current,
        operatorLimits: nextLimits,
        operatorLimitWatermarks: nextWatermarks,
      };
    },
    options,
    record.coordinator,
  );
  await retireCapacityQuestions(
    runId,
    [allowance],
    (name) => `Resolved by operator correction for ${name}.`,
    { readUnder: record.coordinator, ...options },
  );
  return {
    corrected: true,
    allowance,
    tool: report.tool,
    status: correction.available === true ? "available" : resolved ? "exhausted" : "cleared",
    ...(resolved
      ? {
        timeZone: resolved.resolved.timeZone,
        resetAt: resolved.resolved.resetAt,
        displayReset: resolved.resolved.displayReset,
      }
      : {}),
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
  if (!("record" in saved) || !sameCoordinator(saved.record.coordinator, identity)) {
    return { status: "unknown", invalid: true };
  }
  if (!validWatermarks(saved.record.operatorLimitWatermarks)) {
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
  const reporter = { tool: report.reporter ?? "codex" as const, sessionId: report.sessionId };
  if (
    ![saved.record.coordinator, ...saved.record.previousCoordinators].some((item) =>
      sameCoordinator(item, reporter)
    )
  ) return { status: "unknown", invalid: true };
  try {
    const call = await (options.readInvocation ?? readDirectorInvocation)(identity, options);
    if (
      saved.record.coordinator.invocation?.messageId !== call.messageId ||
      saved.record.coordinator.invocation.timestamp !== call.timestamp ||
      saved.record.coordinator.invocation.digest !== call.digest
    ) return { status: "unknown", invalid: true };
    const beforeRead = (options.now?.() ?? new Date()).getTime();
    const observedAt = Date.parse(report.observedAt);
    if (!Number.isFinite(beforeRead) || observedAt > beforeRead) {
      return { status: "unknown", invalid: true };
    }
    // A positive report outside its session or lifetime can grant nothing. Do not read its
    // historical conversation: delivery coverage may have advanced since it was recorded.
    if (
      kind === "available" &&
      (reporter.tool !== identity.tool || report.sessionId !== identity.sessionId ||
        beforeRead - observedAt > FIVE_MINUTES_MS)
    ) {
      return {
        status: "unknown",
        kind: "available",
        expired: true,
        tool,
        observedAt: report.observedAt,
        sessionId: report.sessionId,
        messageId: report.messageId,
      };
    }
    const message = await readReportMessage(
      reporter.tool,
      report.sessionId,
      report.messageId,
      report.observedAt,
      options,
    );
    const digest = await messageDigest(runId, allowance, report.sessionId, message);
    if (digest !== report.digest) return { status: "unknown", invalid: true };
    const at = Date.parse(message.timestamp);
    const now = (options.now?.() ?? new Date()).getTime();
    if (!Number.isFinite(at) || !Number.isFinite(now) || at > now) {
      return { status: "unknown", invalid: true };
    }
    if (kind === "available") {
      const current = reporter.tool === identity.tool && report.sessionId === identity.sessionId &&
        now - at <= FIVE_MINUTES_MS;
      return {
        status: current ? "available" : "unknown",
        kind: "available",
        expired: !current,
        tool,
        observedAt: report.observedAt,
        validUntil: new Date(at + FIVE_MINUTES_MS).toISOString(),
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
      ...(active ? { validUntil: new Date(at + FIVE_MINUTES_MS).toISOString() } : {}),
      sessionId: report.sessionId,
      messageId: report.messageId,
    };
  } catch (error) {
    if (error instanceof UncertainAuthorship) throw error;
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
  if (!validWatermarks(record.operatorLimitWatermarks)) return { valid: false, reports: [] };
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

/** Record a current human report without saving the human message itself. */
import { readCodexSession } from "../shared/codex_running_model.ts";
import { humanMessages } from "./human_messages.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { type Capacity, readAgyClaudeUsage } from "./quota.ts";
import { readCodexCapacity } from "./codex_capacity.ts";
import { type DirectorOptions, updateRun } from "./run.ts";
import { readRun } from "./store.ts";
import { requireOwnedRun } from "./authority.ts";

export type Allowance = "codex" | "claude-code" | "agy-gemini" | "agy-claude-gpt";
const allowances: readonly string[] = ["codex", "claude-code", "agy-gemini", "agy-claude-gpt"];
interface Report {
  allowance: Allowance;
  sessionId: string;
  messageId: string;
  digest: string;
  observedAt: string;
  status?: "exhausted" | "available";
}

function validReports(value: unknown): value is Report[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (
      !item || typeof item !== "object" || Array.isArray(item) ||
      !allowances.includes(item.allowance) || typeof item.sessionId !== "string" ||
      !item.sessionId ||
      typeof item.messageId !== "string" || !item.messageId ||
      typeof item.digest !== "string" || !/^[a-f0-9]{64}$/.test(item.digest) ||
      typeof item.observedAt !== "string" || !Number.isFinite(Date.parse(item.observedAt)) ||
      (item.status !== undefined && !["exhausted", "available"].includes(item.status)) ||
      seen.has(item.allowance)
    ) return false;
    seen.add(item.allowance);
  }
  return true;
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
    at! > now || now - at! > 5 * 60_000
  ) {
    throw new DirectorRefusal("unreadable", "A recent human message is required");
  }
  return {
    allowance,
    sessionId: identity.sessionId,
    messageId: latest.messageId,
    observedAt: latest.timestamp,
    digest: await invocationDigest(
      JSON.stringify({ runId, allowance, sessionId: identity.sessionId, message: latest }),
    ),
  };
}

/** A current provider reading, not an elapsed timer, clears a saved operator limit. */
export async function reconcileOperatorLimit(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
  read?: () => Promise<{ status: Capacity }>,
): Promise<void> {
  if (allowance !== "codex" && allowance !== "agy-claude-gpt") {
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
  if (matches.length !== 1) {
    throw new DirectorRefusal("unreadable", "The operator limit is missing or ambiguous");
  }
  const reportedAt = Date.parse(matches[0].observedAt);
  const now = (options.now?.() ?? new Date()).getTime();
  if (!Number.isFinite(reportedAt) || !Number.isFinite(now) || now - reportedAt < 5 * 60_000) {
    throw new DirectorRefusal("conflict", "The operator report is still current or unreadable");
  }
  const fingerprint = JSON.stringify(matches[0]);
  const capacity = await (read ??
    (allowance === "codex"
      ? () => readCodexCapacity(options)
      : () => readAgyClaudeUsage(options.now?.(), options.env)))();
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
): Promise<void> {
  if (!exhausted || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new DirectorRefusal("conflict", "An exhausted judgment is required");
  }
  const report = await challenge(runId, allowance, options);
  if (report.digest !== digest) {
    throw new DirectorRefusal("conflict", "The operator report changed");
  }
  await updateRun(runId, (record) => {
    const reports = record.operatorLimits ?? [];
    if (!validReports(reports)) {
      throw new DirectorRefusal("unreadable", "The saved operator reports are unreadable");
    }
    return {
      ...record,
      operatorLimits: [...reports.filter((item: Report) => item.allowance !== allowance), report],
    };
  }, options);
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
        ...report,
        status: "available",
      }],
    };
  }, options);
}

/** A report establishes exhaustion only; missing or expired reports establish no availability. */
export async function operatorCapacity(
  runId: string,
  allowance: Allowance,
  options: DirectorOptions = {},
): Promise<Capacity | "none"> {
  const identity = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (!("record" in saved) || saved.record.coordinator.sessionId !== identity.sessionId) {
    return "unknown";
  }
  if (saved.record.operatorLimits === undefined) return "none";
  if (!validReports(saved.record.operatorLimits)) return "unknown";
  const reports = saved.record.operatorLimits.filter((item: Report) =>
    item?.allowance === allowance
  ) as Report[];
  if (reports.length === 0) return "none";
  if (reports.length !== 1) return "unknown";
  if (reports[0].sessionId !== identity.sessionId) return "unknown";
  try {
    const call = await (options.readInvocation ?? readDirectorInvocation)(identity, options);
    if (
      saved.record.coordinator.invocation?.messageId !== call.messageId ||
      saved.record.coordinator.invocation.timestamp !== call.timestamp ||
      saved.record.coordinator.invocation.digest !== call.digest
    ) return "unknown";
    const session = await readCodexSession(options);
    if (session.threadId !== identity.sessionId) return "unknown";
    const messages = humanMessages(session.text).filter((message) =>
      message.messageId === reports[0].messageId
    );
    if (messages.length !== 1 || messages[0].timestamp !== reports[0].observedAt) return "unknown";
    const at = Date.parse(messages[0].timestamp), now = (options.now?.() ?? new Date()).getTime();
    if (!Number.isFinite(at) || at > now || now - at > 5 * 60_000) return "unknown";
    const digest = await invocationDigest(
      JSON.stringify({ runId, allowance, sessionId: identity.sessionId, message: messages[0] }),
    );
    return digest === reports[0].digest ? reports[0].status ?? "exhausted" : "unknown";
  } catch {
    return "unknown";
  }
}

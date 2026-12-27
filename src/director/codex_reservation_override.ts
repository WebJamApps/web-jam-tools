/** A human can accept overlap with earlier Codex estimates for one Director invocation. */
import { requireOwnedRun } from "./authority.ts";
import { latestHumanSkillCall } from "./human_messages.ts";
import { invocationDigest } from "./invocation.ts";
import { readCoordinatorMessages } from "./operator_capacity.ts";
import type { RunRecord } from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import {
  activeAllowanceReservations,
  readReservedAllowances,
  type ReservationReading,
} from "./terminal_capacity.ts";

const HOUR = 60 * 60_000;
const APPROVAL_WINDOW = 5 * 60_000;

/** A genuine but superseded order falls back to ordinary balances. An unreadable
 * record is a hold and must retain its original error. */
class InactiveOverride extends Error {}

async function evidence(record: RunRecord, options: DirectorOptions, maxAge: number) {
  const { sessionId, generation, invocation } = record.coordinator;
  const messages = await readCoordinatorMessages(sessionId, options);
  const message = messages.at(-1);
  const original = latestHumanSkillCall(messages);
  if (
    !original || original.cancelled || original.messageId !== invocation?.messageId ||
    original.timestamp !== invocation.timestamp ||
    await invocationDigest(original.text) !== invocation.digest
  ) {
    throw new InactiveOverride("The original Director invocation cannot be verified");
  }
  const now = (options.now?.() ?? new Date()).getTime();
  const at = Date.parse(message?.timestamp ?? "");
  if (
    !invocation || !message?.text.trim() || !Number.isFinite(now) || !Number.isFinite(at) ||
    at > now || now - at >= maxAge || !(at >= Date.parse(invocation.timestamp)) ||
    messages.filter((m) => m.messageId === message.messageId).length !== 1 ||
    !messages.slice(0, -1).some((m) => m.messageId === invocation.messageId)
  ) {
    throw new InactiveOverride(
      "A recent direct instruction after the current Director invocation is required",
    );
  }
  const digest = await invocationDigest(JSON.stringify({
    purpose: "accept-existing-codex-reservations",
    runId: record.runId,
    sessionId,
    generation,
    invocation: invocation.digest,
    message,
  }));
  return {
    digest,
    messageId: message.messageId,
    observedAt: message.timestamp,
    expiresAt: new Date(at + HOUR).toISOString(),
  };
}

export async function challengeCodexOverride(runId: string, options: DirectorOptions = {}) {
  const { record } = await requireOwnedRun(runId, options);
  return await evidence(record, options, APPROVAL_WINDOW);
}

/** Re-read the message after acquiring the run lock, before saving the approval. */
export async function verifyCodexOverride(
  record: RunRecord,
  options: DirectorOptions,
  digest: string,
) {
  const approval = await evidence(record, options, APPROVAL_WINDOW);
  if (digest !== approval.digest) throw new Error("The Codex override instruction changed");
  return approval;
}

/** Recheck the latest direct message at use, including inside the ownership lock. */
export async function codexOverride(record: RunRecord, options: DirectorOptions) {
  const saved = record.codexReservationOverride;
  if (!saved) return;
  try {
    const current = await evidence(record, options, HOUR);
    if (current.digest === saved.digest && current.messageId === saved.messageId) return current;
  } catch (error) {
    if (!(error instanceof InactiveOverride)) throw error;
  }
}

/**
 * Keep the actual reservation totals, counts and unknown costs intact. Only the Codex
 * amount compared with provider windows changes. A new attempt counts at full cost,
 * even if the original assignment predates the operator's instruction.
 */
export async function launchReservations(
  record: RunRecord,
  options: DirectorOptions,
  ...args: Parameters<typeof activeAllowanceReservations>
) {
  const total = activeAllowanceReservations(...args);
  const approval = await codexOverride(record, options);
  if (!approval || !total.minimums.codex || total.unsized.codex) return total;
  const cutoff = Date.parse(approval.observedAt);
  const [runs, exclude, observed] = args;
  const later = runs.map((run) => ({
    ...run,
    assignments: run.assignments.filter((assignment) => {
      const latest = assignment.continuation ?? assignment.handoffs.at(-1);
      const reserved = latest?.allowanceReservation;
      return !reserved || !(Date.parse(latest.intendedAt) < cutoff &&
        Date.parse(reserved.reservedAt) < cutoff);
    }),
  }));
  total.minimums.codex = activeAllowanceReservations(later, exclude, observed).minimums.codex;
  return total;
}

/** The shared launch reservation reading with the operator's Codex overlap consent applied. */
export function readLaunchReservations(
  record: RunRecord,
  options: DirectorOptions,
  reading: ReservationReading,
) {
  return readReservedAllowances(reading, (...args) => launchReservations(record, options, ...args));
}

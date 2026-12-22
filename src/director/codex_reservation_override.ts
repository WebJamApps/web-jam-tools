/** A human can accept overlap with earlier Codex estimates for one Director invocation. */
import { requireOwnedRun } from "./authority.ts";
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

async function evidence(record: RunRecord, options: DirectorOptions, maxAge: number) {
  const { sessionId, generation, invocation } = record.coordinator;
  const messages = await readCoordinatorMessages(sessionId, options);
  const message = messages.at(-1);
  const now = (options.now?.() ?? new Date()).getTime();
  const at = Date.parse(message?.timestamp ?? "");
  if (
    !invocation || !message?.text.trim() || !Number.isFinite(now) || !Number.isFinite(at) ||
    at > now || now - at >= maxAge || !(at >= Date.parse(invocation.timestamp)) ||
    messages.filter((m) => m.messageId === message.messageId).length !== 1 ||
    !messages.slice(0, -1).some((m) => m.messageId === invocation.messageId)
  ) {
    throw new Error(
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
  } catch {
    // An unreadable or superseded instruction grants no exception.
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
  if (!total.minimums.codex || total.unsized.codex) return total;
  const approval = await codexOverride(record, options);
  if (!approval) return total;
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

/** The shared reservation reading, with this run's operator consent applied, for launch checks. */
export function readLaunchReservations(
  record: RunRecord,
  options: DirectorOptions,
  reading: ReservationReading,
) {
  return readReservedAllowances(
    reading,
    (...args) => launchReservations(record, options, ...args),
  );
}

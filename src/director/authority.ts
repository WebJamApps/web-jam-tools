/** Resolve the active coordinator and the exact human invocation owning one run. */
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { readDirectorInvocation } from "./invocation.ts";
import type { DirectorOptions } from "./run.ts";
import { readRun } from "./store.ts";
import { type CoordinatorRecord, type RunRecord, sameCoordinator } from "./record.ts";

export interface AssessmentProvenance {
  sessionId: string;
  invocation: NonNullable<CoordinatorRecord["invocation"]>;
}

export function assessmentProvenance(record: RunRecord): AssessmentProvenance {
  if (!record.coordinator.invocation) {
    throw new DirectorRefusal("unreadable", "Coordinator invocation is missing");
  }
  return { sessionId: record.coordinator.sessionId, invocation: record.coordinator.invocation };
}

export function knownAssessment(record: RunRecord, provenance: AssessmentProvenance): boolean {
  if (
    !provenance || typeof provenance.sessionId !== "string" || !provenance.invocation ||
    typeof provenance.invocation.messageId !== "string" ||
    typeof provenance.invocation.timestamp !== "string" ||
    typeof provenance.invocation.digest !== "string"
  ) return false;
  return [record.coordinator, ...record.previousCoordinators].some((coordinator) =>
    coordinator.sessionId === provenance.sessionId &&
    JSON.stringify(coordinator.invocation) === JSON.stringify(provenance.invocation)
  );
}

export async function requireOwnedRun(runId: string, options: DirectorOptions = {}) {
  const identity = await verifyCoordinator(options);
  const call = await (options.readInvocation ?? readDirectorInvocation)(identity, options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    !sameCoordinator(saved.record.coordinator, identity) ||
    saved.record.coordinator.invocation?.messageId !== call.messageId ||
    saved.record.coordinator.invocation.timestamp !== call.timestamp ||
    saved.record.coordinator.invocation.digest !== call.digest
  ) {
    throw new DirectorRefusal("conflict", "The current invocation does not own the active run");
  }
  return { identity, record: saved.record };
}

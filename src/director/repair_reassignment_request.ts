/** Interpret a direct operator instruction without accepting an agent-supplied target. */
import type { HumanMessage } from "./human_messages.ts";

export interface RepairReassignmentCandidate {
  repository: string;
  number: number;
  key: string;
}

/**
 * Select only from independently established eligible candidates. The caller must hold the run
 * ownership and must fail if any potentially matching candidate could not be assessed.
 */
export function reassignmentRequest(message: HumanMessage): { reference?: string } | undefined {
  const text = message.text.trim().replace(/[.!]+$/, "").trim();
  const named =
    /^(?:please\s+)?(?:transfer|reassign)\s+([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?#[1-9][0-9]*)\s+to\s+terra\s+xhigh\s+(?:with\s+astra\s+(?:to\s+review|reviewing)|and\s+astra\s+to\s+review(?:\s+it)?)$/i
      .exec(text);
  const generic =
    /^(?:please\s+)?use\s+terra\s+xhigh\s+for\s+work\s+and\s+astra\s+to\s+review\s+it$/i
      .test(text);
  return named ? { reference: named[1].toLowerCase() } : generic ? {} : undefined;
}

export function matchesReassignmentReference(
  candidate: RepairReassignmentCandidate,
  reference?: string,
): boolean {
  if (!reference) return true;
  const { repository, number } = candidate;
  return reference === `${repository.toLowerCase()}#${number}` ||
    reference === `${repository.split("/")[1]?.toLowerCase()}#${number}`;
}

export function requestedRepairReassignment(
  message: HumanMessage,
  eligible: RepairReassignmentCandidate[],
): RepairReassignmentCandidate | undefined {
  const request = reassignmentRequest(message);
  if (!request) return undefined;
  const candidates = eligible.filter((item) =>
    matchesReassignmentReference(item, request.reference)
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

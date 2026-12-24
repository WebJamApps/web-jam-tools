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
export function requestedRepairReassignment(
  message: HumanMessage,
  eligible: RepairReassignmentCandidate[],
): RepairReassignmentCandidate | undefined {
  const text = message.text.trim().replace(/[.!]+$/, "").trim();
  const named =
    /^(?:please\s+)?(?:transfer|reassign)\s+([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?#[1-9][0-9]*)\s+to\s+terra\s+xhigh\s+(?:with\s+astra\s+(?:to\s+review|reviewing)|and\s+astra\s+to\s+review(?:\s+it)?)$/i
      .exec(text);
  const generic =
    /^(?:please\s+)?use\s+terra\s+xhigh\s+for\s+work\s+and\s+astra\s+to\s+review\s+it$/i
      .test(text);
  if (!named && !generic) return undefined;
  const candidates = named
    ? eligible.filter(({ repository, number }) => {
      const ref = named[1].toLowerCase();
      return ref === `${repository.toLowerCase()}#${number}` ||
        ref === `${repository.split("/")[1]?.toLowerCase()}#${number}`;
    })
    : eligible;
  return candidates.length === 1 ? candidates[0] : undefined;
}

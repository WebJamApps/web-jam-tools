/** The one rule for which consumed checkouts a repair was started from. */
import type { Assignment, RunRecord } from "./record.ts";

export type RepairCheckoutClaim = NonNullable<RunRecord["repairCheckouts"]>[number];

/** The pull request that an assignment works on, also when an issue is its target. */
export const pullRequestNumber = (item: Assignment): number =>
  item.pullRequest?.number ?? item.number;

/**
 * The consumed checkouts of a repair. A claim belongs to it only when the pull request, the path,
 * the head and both the name and the tip of the base are the same: two bases can be at one commit.
 *
 * `files` says which contents the checkout may have. "original" is what the repair started with.
 * "transferred" also allows the changes that a transfer to this worker recorded. "any" leaves the
 * contents to the caller.
 */
export function consumedCheckouts(
  record: Pick<RunRecord, "repairCheckouts" | "transferIntents">,
  item: Assignment,
  files: "original" | "transferred" | "any" = "original",
): RepairCheckoutClaim[] {
  const action = item.prAction;
  if (!action) return [];
  const transferred = files === "transferred" &&
    record.transferIntents?.some((transfer) =>
      transfer.nextHandoffId === item.handoffs.at(-1)?.id &&
      transfer.assignment.toLowerCase() === item.key.toLowerCase() &&
      transfer.worktree === action.worktree &&
      transfer.worktreeDigest === action.worktreeDigest &&
      ["verified", "launching", "completed"].includes(transfer.status)
    );
  return (record.repairCheckouts ?? []).filter((claim) =>
    claim.status === "consumed" &&
    claim.repository.toLowerCase() === item.repository.toLowerCase() &&
    claim.number === pullRequestNumber(item) &&
    claim.path === action.worktree && claim.head === action.head &&
    claim.baseBranch === action.baseBranch && claim.baseTip === action.baseTip &&
    (files === "any" || transferred || claim.digest === action.worktreeDigest)
  );
}

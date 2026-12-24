/** The only transferred repair allowed to start from a locally rebased commit. */
import { consumedCheckouts } from "./consumed_checkout.ts";
import { type Assignment, type RunRecord, transferBase } from "./record.ts";

export function reassignedRepairHead(
  record: RunRecord,
  current: Assignment,
): string | undefined {
  const action = current.prAction;
  if (
    record.scope.kind !== "prs" || current.skill !== "fix-pr" || current.targetKind !== "pr" ||
    current.worker.tool !== "codex" || current.worker.model !== "gpt-6.1-terra" ||
    current.worker.effort !== "xhigh" || action?.action !== "repair-base" ||
    action.reviewer.toLowerCase() !== "astra" || action.reviewerTool !== "codex" ||
    action.linkedIssues !== undefined ||
    !current.pullRequest
  ) return undefined;
  const handoff = current.handoffs.at(-1)?.id, number = current.pullRequest.number;
  const matches = (record.transferIntents ?? []).filter((transfer) =>
    transfer.status === "completed" && transfer.repairReassignment &&
    transfer.assignment.toLowerCase() === current.key.toLowerCase() &&
    transfer.previousLabel === "Luna" && transfer.originalModel === "gpt-6-luna" &&
    transfer.workerLabel === "Terra" && transfer.nextHandoffId === handoff &&
    transfer.pullRequest === current.pullRequest?.number &&
    transfer.worktree === current.worktree && transfer.worktree === action.worktree &&
    transfer.localBranch === `fix-pr/${number}` &&
    transferBase(transfer) === action.baseTip &&
    transfer.worktreeDigest === action.worktreeDigest &&
    transfer.reviewer.toLowerCase() === "astra" && /^[0-9a-f]{40}$/i.test(transfer.branchHead)
  );
  if (matches.length !== 1 || consumedCheckouts(record, current, "transferred").length !== 1) {
    return undefined;
  }
  const transfer = matches[0];
  const old = record.assignments.filter((item) =>
    item.status === "released" && item.key.toLowerCase() === current.key.toLowerCase() &&
    item.worker.tool === "codex" && item.worker.model === "gpt-6-luna" &&
    item.worker.sessionRef === transfer.previousSession &&
    item.handoffs.at(-1)?.id === transfer.previousHandoffId &&
    item.worktree === transfer.worktree && item.worktreeDigest === transfer.worktreeDigest &&
    item.pullRequest?.number === transfer.pullRequest &&
    item.prAction?.head === action.head && item.prAction?.linkedIssues === undefined &&
    item.prAction?.baseBranch === action.baseBranch && item.prAction?.action === "repair-base"
  );
  return old.length === 1 ? transfer.branchHead : undefined;
}

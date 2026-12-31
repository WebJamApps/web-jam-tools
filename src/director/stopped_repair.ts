/** Revalidate a stopped repair without changing the original pre-edit target check. */
import { gitLine, gitText } from "./git_output.ts";
import { join } from "@std/path";
import { requireOwnedRun } from "./authority.ts";
import { compareBaseToTip, compareTipToHead } from "./branch_target.ts";
import { ConfirmedSource, listedSourceFor } from "./confirmed_source.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { reassignedRepairHead } from "./reassigned_repair_target.ts";
import { verifyRepairWorktree } from "./dispatch.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubQueueSource } from "./queue_source.ts";
import { matchesLink, savedLink, stillSelected, verifyIssueLink } from "./issue_pr_links.ts";
import { openPrHistory } from "./pr_history.ts";
import type { QueueSource } from "./queue_run.ts";
import { localRecoverySource } from "./recovery_source.ts";
import {
  ACTIVE_STATUSES,
  activeAssignment,
  assignmentAllowances,
  blocksRunningWork,
  hasBlockingQuestion,
  nativeDeliveryOwner,
  type VerifiedRepairTarget,
  verifiedWorktreeTurn,
} from "./record.ts";
import { reviewQueue } from "./review_queue.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import { type DirectorOptions, requireRecovered } from "./run.ts";
import { listRuns } from "./store.ts";

type Checkout = { head: string; digest: string };

async function checkoutEvidence(
  path: string,
  repository: string,
  number: number,
  options: DirectorOptions,
): Promise<Checkout> {
  if (path !== `/tmp/fix-pr-${number}` || !await verifyRepairWorktree(path, repository, path)) {
    throw new Error("The repair checkout cannot be verified");
  }
  const home = options.env?.("HOME") ?? Deno.env.get("HOME"), repo = repository.split("/")[1];
  if (!home || !repo) throw new Error("The repair repository is unavailable");
  const git = async (cwd: string, args: string[]) => {
    const result = await new Deno.Command("git", {
      args,
      cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!result.success) throw new Error("The repair checkout evidence is unreadable");
    return gitLine(gitText(result.stdout));
  };
  const [branch, head, common, expectedCommon, digest] = await Promise.all([
    git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
    git(path, ["rev-parse", "--verify", "HEAD^{commit}"]),
    git(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    git(join(home, "WebJamApps", repo), [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]),
    worktreeFingerprint(path),
  ]);
  if (
    branch !== `fix-pr/${number}` || !/^[0-9a-f]{40}$/i.test(head) ||
    await Deno.realPath(common) !== await Deno.realPath(expectedCommon)
  ) {
    throw new Error("The repair checkout identity changed");
  }
  return { head, digest };
}

export interface StoppedRepairDependencies {
  source?: QueueSource;
  inspectWorker?: ReturnType<typeof localRecoverySource>;
  checkout?: typeof checkoutEvidence;
  author?: typeof verifiedWorkerAuthor;
  pendingContinuationId?: string;
  afterDigest?: string;
  receiptOnly?: boolean;
  /** The initial delivery's already-bound target, verified against its durable receipt. */
  initialTarget?: VerifiedRepairTarget;
}

/** Read the same stopped session, saved fingerprint, ownership and fresh PR facts twice. */
export async function verifyStoppedRepair(
  runId: string,
  key: string,
  options: DirectorOptions = {},
  dependencies: StoppedRepairDependencies = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  requireRecovered(record, dependencies.receiptOnly ? undefined : key);
  const assignment = activeAssignment(record, key), action = assignment?.prAction;
  if (
    dependencies.receiptOnly && (!dependencies.pendingContinuationId ||
      assignment?.continuation?.id !== dependencies.pendingContinuationId ||
      (assignment.continuation.native
        ? !nativeDeliveryOwner(record, assignment)
        : assignment.continuation.coordinatorGeneration !== record.coordinator.generation ||
          assignment.continuation.external?.coordinatorSessionId !== record.coordinator.sessionId))
  ) {
    throw new Error("The continuation belongs to another coordinator generation");
  }
  if (
    !assignment || assignment.status !== "dispatched" || !assignment.pullRequest ||
    assignment.skill !== "fix-pr" || !assignment.worker.sessionRef || !assignment.worktree ||
    (!assignment.worktreeDigest &&
      !(dependencies.receiptOnly && dependencies.initialTarget && action?.worktreeDigest)) ||
    !action || assignment.worktree !== action.worktree ||
    assignment.handoffs.at(-1)?.outcome?.status !== "dispatched" ||
    (assignment.continuation && assignment.continuation.outcome?.status !== "observed" &&
      assignment.continuation.id !== dependencies.pendingContinuationId) ||
    (dependencies.pendingContinuationId ? blocksRunningWork : hasBlockingQuestion)(
      record,
      key,
      assignmentAllowances(assignment),
    ) ||
    (assignment.worktreeDigest !== action.worktreeDigest &&
      !(dependencies.pendingContinuationId &&
        assignment.continuation?.id === dependencies.pendingContinuationId) &&
      (!assignment.worktreeObservedTurn ||
        assignment.worktreeObservedTurn !== verifiedWorktreeTurn(assignment)))
  ) {
    throw new Error(
      "A current verified repair target is required: the repair and its checkout must be observed stopped",
    );
  }
  const number = assignment.pullRequest.number;
  const claim = consumedCheckouts(
    record,
    assignment,
    reassignedRepairHead(record, assignment) ? "transferred" : "original",
  );
  const initial = dependencies.receiptOnly && dependencies.initialTarget &&
    JSON.stringify(dependencies.initialTarget) ===
      JSON.stringify(assignment.handoffs.at(-1)?.verifiedTarget) &&
    dependencies.initialTarget.runId === runId &&
    dependencies.initialTarget.assignment.toLowerCase() === key.toLowerCase() &&
    dependencies.initialTarget.handoffId === assignment.handoffs.at(-1)?.id &&
    dependencies.initialTarget.coordinatorSessionId === record.coordinator.sessionId &&
    dependencies.initialTarget.coordinatorGeneration === record.coordinator.generation &&
    dependencies.initialTarget.workerSession === assignment.worker.sessionRef &&
    dependencies.initialTarget.workerModel === assignment.worker.model &&
    dependencies.initialTarget.workerTool === assignment.worker.tool &&
    dependencies.initialTarget.repository.toLowerCase() === assignment.repository.toLowerCase() &&
    dependencies.initialTarget.number === number &&
    dependencies.initialTarget.worktree === assignment.worktree &&
    dependencies.initialTarget.checkoutBranch === `fix-pr/${number}` &&
    (!action.headBranch || dependencies.initialTarget.branch === action.headBranch) &&
    dependencies.initialTarget.head === action.head &&
    dependencies.initialTarget.baseBranch === action.baseBranch &&
    dependencies.initialTarget.baseTip === action.baseTip;
  if (claim.length !== 1 && !(claim.length === 0 && initial)) {
    throw new Error("The consumed repair checkout is unverified");
  }
  const tracked = record.pullRequests?.find((item) =>
    item.pullRequest.repository.toLowerCase() === assignment.repository.toLowerCase() &&
    item.pullRequest.number === number
  );
  if (
    !claim.length &&
    (!tracked || (record.repairCheckouts ?? []).some((other) =>
      other.status !== "cancelled" &&
      (other.path === assignment.worktree ||
        other.repository.toLowerCase() === assignment.repository.toLowerCase() &&
          other.number === number)
    ))
  ) throw new Error("The initial repair checkout conflicts with a reservation or lacks tracking");
  const confirmed = claim.length
    ? new ConfirmedSource(
      claim[0].headBranch,
      assignment.handoffs.at(-1)?.verifiedTarget?.branch,
      action.headBranch,
      listedSourceFor(record, assignment.repository, number, claim[0], action),
    )
    : undefined;
  const originalBranch = confirmed?.branch ??
    (initial ? dependencies.initialTarget?.branch : undefined);
  if (
    !originalBranch || ["dev", "main"].includes(originalBranch) || /^[+-]/.test(originalBranch) ||
    (dependencies.receiptOnly && assignment.continuation?.native &&
      assignment.handoffs.at(-1)?.verifiedTarget?.branch !== originalBranch) ||
    (tracked && (tracked.obstacle ||
      (confirmed
        ? !confirmed.confirms(tracked.pullRequest.headBranch)
        : tracked.pullRequest.headBranch !== originalBranch) ||
      tracked.pullRequest.head !== action.head ||
      tracked.pullRequest.baseBranch !== action.baseBranch))
  ) {
    throw new Error("The saved pull request references cannot be verified");
  }
  for (const entry of await listRuns(options)) {
    if (!("record" in entry)) throw new Error("Repair ownership is unreadable");
    if (
      entry.record.assignments.some((other) =>
        ACTIVE_STATUSES.includes(other.status) &&
        !(entry.runId === runId && other.key.toLowerCase() === key.toLowerCase()) &&
        (other.repository.toLowerCase() === assignment.repository.toLowerCase() &&
            other.pullRequest?.number === number ||
          other.skill === "fix-pr" && other.worktree === assignment.worktree)
      ) ||
      entry.record.repairCheckouts?.some((other) =>
        (claim.length
          ? !["consumed", "cancelled"].includes(other.status)
          : other.status !== "cancelled") &&
        (other.path === assignment.worktree ||
          other.repository.toLowerCase() === assignment.repository.toLowerCase() &&
            other.number === number)
      )
    ) {
      throw new Error("Another run owns the repair");
    }
  }
  if (
    record.transferIntents?.some((item) =>
      item.assignment.toLowerCase() === key.toLowerCase() && item.status !== "completed"
    ) ||
    [...record.routingIntents ?? [], ...record.staleIntents ?? []].some((item) =>
      item.assignment.toLowerCase() === key.toLowerCase() && (item.status !== "launching" ||
        !record.assignments.some((a) =>
          a.key.toLowerCase() === key.toLowerCase() &&
          a.handoffs.some((h) =>
            h.id === item.handoffId && ["dispatched", "failed"].includes(h.outcome?.status ?? "")
          )
        ))
    )
  ) throw new Error("The repair has unresolved recovery evidence");
  const inspect = async () => {
    const workerAssignment = dependencies.afterDigest
      ? { ...assignment, worktreeDigest: dependencies.afterDigest }
      : assignment;
    const worker = await (dependencies.inspectWorker ?? localRecoverySource(options))(
      workerAssignment,
    );
    const checkout = await (dependencies.checkout ?? checkoutEvidence)(
      assignment.worktree!,
      assignment.repository,
      number,
      options,
    );
    const source = dependencies.source ?? githubQueueSource(
      runId,
      options,
      undefined,
      dependencies.inspectWorker ?? localRecoverySource(options),
      true,
      undefined,
      undefined,
      undefined,
      {
        path: assignment.worktree!,
        head: checkout.head,
        digest: checkout.digest,
        ...(dependencies.pendingContinuationId
          ? { continuationId: dependencies.pendingContinuationId }
          : {}),
      },
    );
    if (!source.pullRequests?.compare) throw new Error("Live repair comparisons are unavailable");
    const fresh = await requireOwnedRun(runId, options);
    const current = activeAssignment(fresh.record, key);
    const link = savedLink(fresh.record, assignment.repository, number);
    if (JSON.stringify(current) !== JSON.stringify(assignment)) {
      throw new Error("The repair assignment changed");
    }
    if (action.linkedIssues && !link) throw new Error("The original issue link is unavailable");
    if (link) {
      if (
        !matchesLink(fresh.record, assignment.repository, number, action) ||
        !stillSelected(fresh.record, link)
      ) {
        throw new Error("The original issue link is no longer current");
      }
      await verifyIssueLink(fresh.record, link, source.issueHistory?.() ?? openPrHistory());
    }
    const item = await source.inspect(assignment.repository, number, link?.issues);
    const pr = item.pullRequest, tip = item.currentBaseTip;
    const nextAction = reviewQueue([item]).items[0]?.action;
    if (
      worker.worker !== "stopped" || worker.worktree !== "unchanged" ||
      checkout.digest !== (dependencies.afterDigest ?? assignment.worktreeDigest) ||
      pr.repository.toLowerCase() !== assignment.repository.toLowerCase() || pr.number !== number ||
      pr.state !== "open" ||
      pr.headRepository?.toLowerCase() !== assignment.repository.toLowerCase() ||
      pr.head !== action.head || pr.headBranch !== originalBranch ||
      pr.baseBranch !== action.baseBranch ||
      !tip || item.activeAuthor !== false || item.repairInProgress !== false ||
      item.repairAccess !== "allowed" ||
      (nextAction !== action.action && !(link && tip !== action.baseTip &&
        nextAction === "repair-base" && ["fix-small", "fix-implementer"].includes(action.action)))
    ) {
      throw new Error("The stopped repair, target or checkout changed");
    }
    if (tip !== action.baseTip) {
      compareBaseToTip(
        await source.pullRequests!.compare!(assignment.repository, action.baseTip, tip),
        action.baseTip,
        tip,
      );
    }
    if (pr.base !== tip) {
      compareBaseToTip(
        await source.pullRequests!.compare!(assignment.repository, pr.base, tip),
        pr.base,
        tip,
      );
    }
    const ancestry = compareTipToHead(
      await source.pullRequests!.compare!(assignment.repository, tip, pr.head),
      tip,
      pr.head,
    );
    if (action.action === "repair-base" && ancestry.state !== "behind") {
      throw new Error("The repair is no longer needed");
    }
    if (await source.pullRequests!.baseTip(assignment.repository, action.baseBranch) !== tip) {
      throw new Error("The target moved during repair verification");
    }
    return { pr, tip, checkout };
  };
  const before = await inspect(), after = await inspect();
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error("The stopped repair evidence changed");
  }
  const final = await requireOwnedRun(runId, options);
  if (JSON.stringify(activeAssignment(final.record, key)) !== JSON.stringify(assignment)) {
    throw new Error("The repair assignment changed");
  }
  const finalLink = savedLink(final.record, assignment.repository, number);
  if (
    action.linkedIssues && !finalLink || finalLink &&
      (!matchesLink(final.record, assignment.repository, number, action) ||
        !stillSelected(final.record, finalLink))
  ) {
    throw new Error("The original issue link is no longer current");
  }
  const workerAuthor = await (dependencies.author ?? verifiedWorkerAuthor)(
    assignment.worker,
    options,
  );
  return { assignment, target: after, workerAuthor };
}

/** The one check of which source branch a pull request had when Director first confirmed it. */
import { ChangedEvidenceError, isBranchName } from "./branch_target.ts";
import { compareReadings, readPullRequest } from "./pr_reading.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import type { PullRequest } from "./pull_requests.ts";
import { ACTIVE_STATUSES, type Assignment, type RunRecord } from "./record.ts";

/**
 * The source branch of one pull request, from the first readable name onwards. Give it every name
 * that was saved, then ask it about each new answer. A saved name that is missing or that Git
 * refuses says nothing, and two saved names that differ leave the branch unknown for good.
 */
export class ConfirmedSource {
  #branch?: string;
  /** Whether the saved names contradict each other, so that no answer can confirm them. */
  readonly conflicts: boolean;

  constructor(...saved: unknown[]) {
    const names = new Set(saved.filter(isBranchName));
    this.conflicts = names.size > 1;
    if (!this.conflicts) [this.#branch] = names;
  }

  /** The confirmed name, or nothing while no saved name or answer has established one. */
  get branch(): string | undefined {
    return this.#branch;
  }

  /**
   * Whether an answer names the confirmed branch. Without one, the first readable name becomes it.
   * An answer that leaves the name out, or gives one that Git refuses, never confirms anything.
   */
  confirms(named: unknown): boolean {
    if (this.conflicts || !isBranchName(named)) return false;
    this.#branch ??= named;
    return this.#branch === named;
  }

  /**
   * Read the pull request, and once more when the answer has no readable source branch. The first
   * answer still counts: when the two disagree on anything but the title or the reported base, the
   * pull request moved between them.
   */
  async read(
    source: PullRequestSource,
    repository: string,
    number: number,
  ): Promise<PullRequest> {
    const first = await source.read(repository, number);
    if (isBranchName(first.headBranch)) return first;
    const second = await source.read(repository, number);
    if (
      first.number !== second.number ||
      first.repository.toLowerCase() !== second.repository.toLowerCase() ||
      compareReadings(
          readPullRequest({ ...first, title: second.title }),
          readPullRequest(second),
        ) === "changed"
    ) throw new ChangedEvidenceError("The pull request changed while its source branch was read");
    return second;
  }
}

/** What a repair claim or a prepared action saved about its source branch. */
type SavedSource = { headBranch?: string; sourceUnknown?: true };

const samePullRequest = (
  item: { repository: string; number: number },
  repository: string,
  number: number,
) => item.repository.toLowerCase() === repository.toLowerCase() && item.number === number;

/** The branch that the run's list names for a pull request. */
function listedSource(record: RunRecord, repository: string, number: number): string | undefined {
  return record.pullRequests?.find((item) => samePullRequest(item.pullRequest, repository, number))
    ?.pullRequest.headBranch;
}

/**
 * The branch in the run's list, as evidence for saved work. It says nothing about work that had no
 * known branch when the list was replaced, because the list may name a later branch since then.
 */
export function listedSourceFor(
  record: RunRecord,
  repository: string,
  number: number,
  ...work: SavedSource[]
): string | undefined {
  return work.some((item) => item.sourceUnknown)
    ? undefined
    : listedSource(record, repository, number);
}

/**
 * The claims and assignments of a run whose list is about to be replaced. Older ones saved no
 * readable source branch and rely on that list, so each open one now saves the name it has. One
 * without any known name is marked, so that no later list can give it one.
 */
export function keepSourceBranches(
  record: RunRecord,
): Pick<RunRecord, "assignments" | "repairCheckouts"> {
  const keep = <T extends SavedSource>(
    work: T,
    repository: string,
    number: number,
    names: unknown[],
  ): T => {
    if (work.sourceUnknown || isBranchName(work.headBranch)) return work;
    const saved = new ConfirmedSource(...names);
    if (saved.conflicts) return work;
    const branch = saved.branch ?? listedSource(record, repository, number);
    return isBranchName(branch)
      ? { ...work, headBranch: branch }
      : { ...work, sourceUnknown: true as const };
  };
  const claims = record.repairCheckouts ?? [];
  const open = record.assignments.filter((item) =>
    item.prAction && ACTIVE_STATUSES.includes(item.status)
  );
  const numberOf = (item: Assignment) => item.pullRequest?.number ?? item.number;
  const uses = (item: Assignment, claim: typeof claims[number]) =>
    item.skill === "fix-pr" && claim.status === "consumed" &&
    samePullRequest(claim, item.repository, numberOf(item)) &&
    claim.path === item.prAction!.worktree && claim.head === item.prAction!.head &&
    claim.baseTip === item.prAction!.baseTip && claim.digest === item.prAction!.worktreeDigest;
  const verified = (item: Assignment) => item.handoffs.at(-1)?.verifiedTarget?.branch;
  return {
    assignments: record.assignments.map((item) =>
      open.includes(item)
        ? {
          ...item,
          prAction: keep(item.prAction!, item.repository, numberOf(item), [
            verified(item),
            ...claims.filter((claim) => uses(item, claim)).map((claim) => claim.headBranch),
          ]),
        }
        : item
    ),
    ...(record.repairCheckouts
      ? {
        repairCheckouts: claims.map((claim) => {
          const users = open.filter((item) => uses(item, claim));
          return ["consumed", "cancelled"].includes(claim.status) && !users.length ? claim : keep(
            claim,
            claim.repository,
            claim.number,
            users.flatMap((item) => [item.prAction!.headBranch, verified(item)]),
          );
        }),
      }
      : {}),
  };
}

/** The one check of which source branch a pull request had when Director first confirmed it. */
import { ChangedEvidenceError, isBranchName } from "./branch_target.ts";
import { compareReadings, readPullRequest } from "./pr_reading.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import type { PullRequest } from "./pull_requests.ts";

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

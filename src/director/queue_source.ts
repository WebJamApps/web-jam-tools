/** Live queue reads; unavailable ownership or review facts remain unknown. */
import { isActive } from "./record.ts";
import type { QueueSource } from "./queue_run.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import type { DirectorOptions } from "./run.ts";
import { readRun } from "./store.ts";

export function githubQueueSource(
  runId: string,
  options: DirectorOptions = {},
  pullRequests: PullRequestSource = githubPullRequests(),
): QueueSource {
  return {
    pullRequests,
    async inspect(repository, number) {
      const [saved, pullRequest] = await Promise.all([
        readRun(runId, options),
        pullRequests.read(repository, number),
      ]);
      if (!("record" in saved)) throw new Error("The active run cannot be read");
      if (
        pullRequest.repository.toLowerCase() !== repository.toLowerCase() ||
        pullRequest.number !== number
      ) {
        throw new Error("Pull request evidence names another target");
      }
      const owned = saved.record.assignments.some((assignment) =>
        isActive(assignment) && assignment.repository.toLowerCase() === repository.toLowerCase() &&
        assignment.pullRequest?.number === number
      );
      return {
        pullRequest,
        ...(pullRequest.state === "open"
          ? { currentBaseTip: await pullRequests.baseTip(repository, pullRequest.baseBranch) }
          : {}),
        activeAuthor: owned ? true : null,
        repairInProgress: owned ? true : null,
        repairAccess: "unknown" as const,
      };
    },
  };
}

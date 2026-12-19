/** Fresh read-only evidence before starting a merge-only wait. */
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { issueKey } from "./discovery.ts";
import type { QueueSource } from "./queue_run.ts";
import { reviewQueue } from "./review_queue.ts";
import type { RunRecord } from "./record.ts";

export function liveIdleEvidence(source: QueueSource, discover?: DiscoveryProducer) {
  return async (record: RunRecord): Promise<"only-merges" | "other-work" | "unknown"> => {
    try {
      const queue = record.reviewQueue as {
        items?: Array<{ repository: string; number: number; action: string }>;
      } | undefined;
      if (!queue || !Array.isArray(queue.items)) return "unknown";
      const ready = queue.items.filter((item) => item.action === "ready");
      if (!ready.length || queue.items.some((item) => !["ready", "closed"].includes(item.action))) {
        return "other-work";
      }
      if (record.scope.kind === "prs") {
        if (!source.pullRequests) return "unknown";
        const live = await source.pullRequests.open(record.scope.repository);
        const expected = new Set(
          ready.map((item) => `${item.repository.toLowerCase()}#${item.number}`),
        );
        if (
          live.length !== expected.size ||
          live.some((pr) =>
            pr.state !== "open" || !expected.has(`${pr.repository.toLowerCase()}#${pr.number}`)
          )
        ) return "other-work";
      } else {
        if (!discover) return "unknown";
        const scope = record.scope.kind === "epic"
          ? {
            kind: "epic" as const,
            ref: { repo: record.scope.repository, number: record.scope.epic },
          }
          : { kind: "urgent" as const, repo: record.scope.repository };
        const snapshot = await discover(scope);
        if (snapshot.cycles.length || snapshot.unverified.length) return "other-work";
        const readyKeys = new Set(
          ready.map((item) => `${item.repository.toLowerCase()}#${item.number}`),
        );
        for (const issue of snapshot.issues.filter((item) => item.state === "open" && !item.epic)) {
          const assignment = record.assignments.findLast((item) =>
            item.skill === "work-issue" && item.key.toLowerCase() === issueKey(issue.ref) &&
            item.pullRequest
          );
          if (
            !assignment?.pullRequest ||
            !readyKeys.has(
              `${assignment.repository.toLowerCase()}#${assignment.pullRequest.number}`,
            )
          ) return "other-work";
        }
      }
      const fresh = await Promise.all(
        ready.map((item) => source.inspect(item.repository, item.number)),
      );
      for (const evidence of fresh) {
        const tracked = record.pullRequests?.find((item) =>
          item.pullRequest.repository.toLowerCase() ===
            evidence.pullRequest.repository.toLowerCase() &&
          item.pullRequest.number === evidence.pullRequest.number
        );
        if (
          tracked && (tracked.pullRequest.head !== evidence.pullRequest.head ||
            tracked.pullRequest.baseBranch !== evidence.pullRequest.baseBranch ||
            tracked.baseTip !== evidence.currentBaseTip)
        ) return "other-work";
      }
      const evaluated = reviewQueue(fresh);
      return evaluated.uncertain === 0 && evaluated.ready === ready.length &&
          evaluated.items.every((item) => item.action === "ready")
        ? "only-merges"
        : "other-work";
    } catch {
      return "unknown";
    }
  };
}

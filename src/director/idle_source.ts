/** Fresh read-only evidence before starting a merge-only wait. */
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { savedLinks } from "./issue_pr_links.ts";
import { issueKey } from "./discovery.ts";
import type { QueueSource } from "./queue_run.ts";
import { reviewQueue } from "./review_queue.ts";
import { isActive, type RunRecord } from "./record.ts";
import { discoveryScopeFor } from "./urgent_selection.ts";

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
      if (
        record.assignments.some(isActive) || record.pendingQuestions.some((item) => !item.answer)
      ) {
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
        const scope = discoveryScopeFor(record.scope, record.approvals);
        const snapshot = await discover(scope);
        if (snapshot.cycles.length || snapshot.unverified.length) return "other-work";
        const readyKeys = new Set(
          ready.map((item) => `${item.repository.toLowerCase()}#${item.number}`),
        );
        const issues = new Map(snapshot.issues.map((issue) => [issueKey(issue.ref), issue]));
        if (issues.size !== snapshot.issues.length) return "unknown";
        const waits = new Map<string, Set<string>>();
        for (const edge of snapshot.dependencies) {
          const from = issueKey(edge.issue), to = issueKey(edge.blockedBy);
          if (!issues.has(from) || issues.get(to)?.state !== "open") return "unknown";
          const blockers = waits.get(from) ?? new Set<string>();
          blockers.add(to);
          waits.set(from, blockers);
        }
        // A child also waits on its parent Epic's native blockers, including nested Epics.
        let changed = true;
        while (changed) {
          changed = false;
          for (const edge of snapshot.children) {
            const parent = issueKey(edge.parent), child = issueKey(edge.child);
            if (!issues.get(parent)?.epic || !issues.has(child)) return "unknown";
            const blockers = waits.get(child) ?? new Set<string>();
            for (const blocker of waits.get(parent) ?? []) {
              if (!blockers.has(blocker)) {
                blockers.add(blocker);
                changed = true;
              }
            }
            waits.set(child, blockers);
          }
        }
        const blockedByMerge = new Set<string>();
        for (const link of savedLinks(record)) {
          if (readyKeys.has(issueKey({ repo: link.repository, number: link.number }))) {
            for (const ref of link.issues) blockedByMerge.add(issueKey(ref));
          }
        }
        const open = snapshot.issues.filter((item) => item.state === "open" && !item.epic);
        for (const issue of open) {
          const key = issueKey(issue.ref);
          const assignment = record.assignments.findLast((item) =>
            item.skill === "work-issue" && item.key.toLowerCase() === key &&
            item.pullRequest
          );
          if (
            assignment?.pullRequest && readyKeys.has(
              `${assignment.repository.toLowerCase()}#${assignment.pullRequest.number}`,
            )
          ) blockedByMerge.add(key);
          else if (issue.labels.some((label) => label.toLowerCase() === "josh")) {
            return "other-work";
          }
        }
        changed = true;
        while (changed) {
          changed = false;
          for (const [issue, blockers] of waits) {
            if (
              !blockedByMerge.has(issue) &&
              [...blockers].some((blocker) => blockedByMerge.has(blocker))
            ) {
              blockedByMerge.add(issue);
              changed = true;
            }
          }
        }
        if (open.some((issue) => !blockedByMerge.has(issueKey(issue.ref)))) return "other-work";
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

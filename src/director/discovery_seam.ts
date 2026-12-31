/** Typed boundary for the independently owned Director discovery producer. */
import {
  validateOperationalSnapshot,
  type VerifiedOperationalLink,
  verifiedOperationalLinks,
  withOperationalBlockers,
} from "./discovery.ts";
import { type RunRecord, sameCoordinator } from "./record.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { type DirectorOptions, updateSelection } from "./run.ts";
import { hasPostMergeManualStep } from "./readiness.ts";
import { readRun } from "./store.ts";
import { discoveryScopeFor, matchesSelection } from "./urgent_selection.ts";

export interface DiscoveryRef {
  repo: string;
  number: number;
}
export interface DiscoveryIssue {
  ref: DiscoveryRef;
  title: string;
  body: string;
  state: "open" | "closed";
  epic: boolean;
  priority: string | null;
  labels: string[];
}
export interface DiscoverySnapshot {
  selected: DiscoveryIssue[];
  issues: DiscoveryIssue[];
  children: Array<{ parent: DiscoveryRef; child: DiscoveryRef }>;
  dependencies: Array<{ issue: DiscoveryRef; blockedBy: DiscoveryRef }>;
  operationalDependencies?: VerifiedOperationalLink[];
  dependencyClear: DiscoveryIssue[];
  cycles: DiscoveryRef[][];
  unverified: DiscoveryIssue[];
  selectedComplete: boolean;
  /** Matching Epics of a filtered queue whose other children wait for Josh's decision. */
  heldEpics?: DiscoveryIssue[];
}
export type DiscoveryScope =
  | { kind: "epic"; ref: DiscoveryRef; operationalBlockers?: VerifiedOperationalLink[] }
  | {
    kind: "urgent";
    repo: string;
    label?: string;
    expandedEpics?: string[];
    operationalBlockers?: VerifiedOperationalLink[];
  };
/** The integrator supplies discovery(source, scope, verifyEpic, verifyClosed), freshly invoked. */
export type DiscoveryProducer = (scope: DiscoveryScope) => Promise<DiscoverySnapshot>;

function key(ref: DiscoveryRef): string {
  if (
    !ref || typeof ref.repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(ref.repo) ||
    ref.repo.split("/").some((part) => part === "." || part === "..") ||
    !Number.isSafeInteger(ref.number) || ref.number <= 0
  ) throw new Error("invalid issue reference");
  return `${ref.repo.toLowerCase()}#${ref.number}`;
}

function sameIssue(a: DiscoveryIssue, b: DiscoveryIssue | undefined): boolean {
  if (
    !b || key(a.ref) !== key(b.ref) || a.title !== b.title || a.body !== b.body ||
    a.state !== b.state || a.epic !== b.epic || a.priority !== b.priority ||
    !Array.isArray(a.labels) || !Array.isArray(b.labels) || a.labels.length !== b.labels.length
  ) return false;
  const labels = [...b.labels].sort();
  return [...a.labels].sort().every((label, index) => label === labels[index]);
}

/** Validate fresh discovery without publishing selection during checkout recovery. */
export async function readDirectorSelection(scope: DiscoveryScope, producer: DiscoveryProducer) {
  try {
    const snapshot = await producer(scope);
    if (
      !snapshot || !Array.isArray(snapshot.selected) || !Array.isArray(snapshot.issues) ||
      !Array.isArray(snapshot.dependencyClear) || !Array.isArray(snapshot.children) ||
      !Array.isArray(snapshot.dependencies) || !Array.isArray(snapshot.cycles) ||
      !Array.isArray(snapshot.unverified) || typeof snapshot.selectedComplete !== "boolean"
    ) throw new Error("invalid snapshot");
    const issues = new Map<string, DiscoveryIssue>();
    for (const issue of snapshot.issues) {
      const id = key(issue.ref);
      if (
        issues.has(id) || !["open", "closed"].includes(issue.state) ||
        typeof issue.epic !== "boolean" ||
        typeof issue.title !== "string" || typeof issue.body !== "string" ||
        !Array.isArray(issue.labels) ||
        issue.labels.some((label) => typeof label !== "string") ||
        (issue.priority !== null && typeof issue.priority !== "string")
      ) throw new Error("invalid issue evidence");
      issues.set(id, issue);
    }
    const selected = new Set<string>();
    for (const issue of snapshot.selected) {
      const id = key(issue.ref);
      if (
        selected.has(id) || !sameIssue(issue, issues.get(id))
      ) throw new Error("ambiguous selected issue");
      selected.add(id);
    }
    if (
      scope.kind === "epic" && (!selected.has(key(scope.ref)) || !issues.get(key(scope.ref))?.epic)
    ) throw new Error("epic not selected");
    const reachable = new Set(selected);
    const dependencyKeys = new Set<string>();
    for (const edge of snapshot.dependencies) {
      const pair = `${key(edge.issue)}\0${key(edge.blockedBy)}`;
      if (dependencyKeys.has(pair)) throw new Error("duplicate dependency edge");
      dependencyKeys.add(pair);
    }
    const edges = [
      ...snapshot.children.map((edge) => ({ from: key(edge.parent), to: key(edge.child) })),
      ...snapshot.dependencies.map((edge) => ({ from: key(edge.issue), to: key(edge.blockedBy) })),
    ];
    if (edges.some((edge) => !issues.has(edge.from) || !issues.has(edge.to))) {
      throw new Error("unreadable graph edge");
    }
    const childParents = new Map<string, string>();
    for (const edge of snapshot.children) {
      const parent = key(edge.parent), child = key(edge.child);
      if (!issues.get(parent)?.epic) throw new Error("child parent is not an Epic");
      if (selected.has(parent) && selected.has(child)) {
        if (childParents.has(child)) throw new Error("ambiguous child parent");
        childParents.set(child, parent);
      }
    }
    if (scope.kind === "urgent") {
      const roots = [...selected].filter((id) => !childParents.has(id));
      if (selected.size && !roots.length) throw new Error("no urgent roots");
      for (const id of roots) {
        const root = issues.get(id)!;
        if (
          root.ref.repo.toLowerCase() !== scope.repo.toLowerCase() || root.state !== "open" ||
          !matchesSelection(root, scope)
        ) {
          throw new Error("issue outside urgent scope");
        }
      }
      if (scope.label !== undefined) {
        for (const edge of snapshot.children) {
          const parent = key(edge.parent);
          const issue = issues.get(parent);
          if (
            selected.has(parent) && issue && issue.state === "open" &&
            issue.ref.repo.toLowerCase() === scope.repo.toLowerCase() &&
            matchesSelection(issue, scope) && !scope.expandedEpics?.includes(parent)
          ) {
            throw new Error("unapproved Epic expansion");
          }
        }
      }
      const descendants = new Set(roots);
      let grew = true;
      while (grew) {
        grew = false;
        for (const edge of snapshot.children) {
          const parent = key(edge.parent), child = key(edge.child);
          if (descendants.has(parent) && selected.has(child) && !descendants.has(child)) {
            descendants.add(child);
            grew = true;
          }
        }
      }
      if ([...selected].some((id) => !descendants.has(id))) {
        throw new Error("orphan selected issue");
      }
    }
    for (const held of snapshot.heldEpics ?? []) {
      const id = key(held.ref);
      if (
        scope.kind !== "urgent" || scope.label === undefined || !held.epic ||
        !selected.has(id) || !sameIssue(held, issues.get(id)) ||
        snapshot.children.some((edge) => key(edge.parent) === id)
      ) throw new Error("invalid held Epic evidence");
    }
    if (scope.kind === "epic") {
      const descendants = new Set([key(scope.ref)]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const edge of snapshot.children) {
          const parent = key(edge.parent), child = key(edge.child);
          if (descendants.has(parent) && !descendants.has(child)) {
            descendants.add(child);
            grew = true;
          }
        }
      }
      if ([...selected].some((id) => !descendants.has(id))) {
        throw new Error("selected issue outside Epic");
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const edge of edges) {
        if (reachable.has(edge.from) && !reachable.has(edge.to)) {
          reachable.add(edge.to);
          changed = true;
        }
      }
    }
    const ready = new Set<string>();
    for (const issue of snapshot.dependencyClear) {
      const id = key(issue.ref);
      if (
        ready.has(id) || !reachable.has(id) || !sameIssue(issue, issues.get(id)) ||
        issue.state !== "open" ||
        issue.epic || snapshot.dependencies.some((edge) => key(edge.issue) === id) ||
        snapshot.cycles.some((cycle) =>
          Array.isArray(cycle) && cycle.some((ref) => key(ref) === id)
        )
      ) throw new Error("invalid ready candidate");
      ready.add(id);
    }
    for (const group of snapshot.cycles) {
      if (!Array.isArray(group) || group.some((ref) => !issues.has(key(ref)))) {
        throw new Error("invalid cycle evidence");
      }
    }
    validateOperationalSnapshot(scope, snapshot, issues, reachable);
    for (const issue of snapshot.unverified) {
      if (!issues.has(key(issue.ref))) throw new Error("invalid completion evidence");
    }
    const open = [...issues.values()].filter((issue) => issue.state === "open" && !issue.epic);
    const selectedIssueRefs = open.filter((issue) =>
      reachable.has(key(issue.ref)) &&
      (!issue.labels.some((label) => label.toLowerCase() === "josh") ||
        hasPostMergeManualStep(issue.body))
    ).map((issue) => issue.ref);
    return { snapshot, scope, issues, reachable, ready, open, selectedIssueRefs };
  } catch (error) {
    if (error instanceof DirectorRefusal) throw error;
    throw new DirectorRefusal("unreadable", "Discovery evidence is missing, stale or inconsistent");
  }
}

/** Read discovery under a run's current scope, without saving or taking a lock. */
export async function readDiscovery(record: RunRecord, producer: DiscoveryProducer) {
  if (record.scope.kind === "prs") {
    throw new DirectorRefusal("unreadable", "Pull request runs require pull request discovery");
  }
  return await readDirectorSelection(
    withOperationalBlockers(
      discoveryScopeFor(record.scope, record.approvals),
      record.operationalBlockers,
    ),
    producer,
  );
}

/** Refresh every outstanding issue, retaining the distinct dependency-clear subset for dispatch. */
export async function refreshDirectorDiscovery(
  runId: string,
  producer: DiscoveryProducer | undefined,
  options: DirectorOptions = {},
): Promise<DiscoverySnapshot> {
  if (!producer) throw new DirectorRefusal("unreadable", "A fresh discovery producer is required");
  const coordinator = await verifyCoordinator(options);
  const current = await readRun(runId, options);
  if (
    !("record" in current) || current.record.status !== "active" ||
    !sameCoordinator(current.record.coordinator, coordinator)
  ) {
    throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
  }
  const { snapshot, scope, issues, open, selectedIssueRefs, ready } = await readDiscovery(
    current.record,
    producer,
  );
  try {
    await updateSelection(
      runId,
      (record) => {
        if (
          JSON.stringify(verifiedOperationalLinks(record.operationalBlockers)) !==
            JSON.stringify(scope.operationalBlockers ?? [])
        ) {
          throw new DirectorRefusal(
            "conflict",
            "Verified operational blockers changed during discovery",
          );
        }
        const old = new Map(record.issues.map((issue) => [issue.key.toLowerCase(), issue]));
        if (scope.kind === "urgent" && scope.label !== undefined) {
          // Unstarted work that no longer matches leaves the run unless a prerequisite still
          // requires it; work already assigned stays tracked through review and completion.
          const started = new Set(record.assignments.map((item) => item.key.toLowerCase()));
          for (const id of [...old.keys()]) {
            if (!issues.has(id) && !started.has(id)) old.delete(id);
          }
        }
        for (const issue of open) {
          old.set(key(issue.ref), {
            key: `${issue.ref.repo}#${issue.ref.number}`,
            status: "outstanding",
          });
        }
        return {
          ...record,
          issues: [...old.values()],
          selectedIssueRefs,
          readyCandidates: [...ready],
          dependencies: snapshot.dependencies.map((edge) => ({
            issue: `${edge.issue.repo}#${edge.issue.number}`,
            blockedBy: `${edge.blockedBy.repo}#${edge.blockedBy.number}`,
          })),
        };
      },
      { readUnder: current.record.coordinator, ...options },
    );
    return snapshot;
  } catch (error) {
    if (error instanceof DirectorRefusal) throw error;
    throw new DirectorRefusal("unreadable", "Discovery evidence is missing, stale or inconsistent");
  }
}

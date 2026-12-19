/** Read-only discovery of a Director scope. All evidence must be freshly read on each call. */
import { matchesSelection } from "./urgent_selection.ts";

export interface IssueRef {
  /** Full Owner/Repo name. */
  repo: string;
  number: number;
}

export interface DirectorIssue {
  ref: IssueRef;
  title: string;
  body: string;
  state: "open" | "closed";
  epic: boolean;
  priority: string | null;
  labels: string[];
}

/** Implementations must reject unreadable, incomplete, or malformed evidence. */
export interface DiscoverySource {
  issue(ref: IssueRef): Promise<DirectorIssue>;
  children(ref: IssueRef): Promise<IssueRef[]>;
  blockers(ref: IssueRef): Promise<IssueRef[]>;
  openIssues(repo: string): Promise<DirectorIssue[]>;
  openEpics(): Promise<DirectorIssue[]>;
}

export function issueKey(ref: IssueRef): string {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(ref.repo) ||
    !Number.isSafeInteger(ref.number) || ref.number < 1
  ) {
    throw new Error("Invalid issue reference");
  }
  if (ref.repo.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("Invalid issue reference");
  }
  return `${ref.repo.toLowerCase()}#${ref.number}`;
}

/** The caller evaluates descriptions and linked designs; do not guess when several match. */
export async function resolveEpic(
  source: DiscoverySource,
  matches: (issue: DirectorIssue) => Promise<boolean>,
): Promise<
  { kind: "none" | "ambiguous"; candidates: DirectorIssue[] } | {
    kind: "one";
    issue: DirectorIssue;
  }
> {
  const candidates: DirectorIssue[] = [];
  for (const issue of await source.openEpics()) {
    if (issue.state !== "open" || !issue.epic) throw new Error("Invalid Epic search evidence");
    if (await matches(issue)) candidates.push(issue);
  }
  if (candidates.length === 1) return { kind: "one", issue: candidates[0] };
  return { kind: candidates.length ? "ambiguous" : "none", candidates };
}

export type DiscoveryScope = { kind: "epic"; ref: IssueRef } | {
  kind: "urgent";
  repo: string;
  /** An exact label that narrows the starting issues; prerequisites ignore it. */
  label?: string;
  /** Epic references explicitly approved for expansion in this run. */
  expandedEpics?: string[];
};

export interface DiscoverySnapshot {
  /** Issues selected by the scope, including nested Epic containers. */
  selected: DirectorIssue[];
  /** All selected issues and their open transitive prerequisites, deduplicated by repository and number. */
  issues: DirectorIssue[];
  children: Array<{ parent: IssueRef; child: IssueRef }>;
  dependencies: Array<{ issue: IssueRef; blockedBy: IssueRef }>;
  /** Dependency-clear candidates, which still require the individual work-issue checks. */
  dependencyClear: DirectorIssue[];
  cycles: IssueRef[][];
  /** Closed selected issues whose actual work has not been verified complete. */
  unverified: DirectorIssue[];
  /** True only about the selected issue list; callers must also check pending work and merges. */
  selectedComplete: boolean;
  /**
   * Matching Epics of a filtered Urgent queue whose other children stay out until Josh decides.
   * They are selected but not expanded, and they keep the queue from completing.
   */
  heldEpics?: DirectorIssue[];
}

/**
 * Refresh scope and blockers. Epic design checks and closed-work verification are explicit gates:
 * a caller cannot infer either from GitHub's issue state. No result is returned on failed reads.
 */
export async function discover(
  source: DiscoverySource,
  scope: DiscoveryScope,
  verifyEpic: (epic: DirectorIssue) => Promise<boolean>,
  verifyClosed: (issue: DirectorIssue) => Promise<boolean>,
): Promise<DiscoverySnapshot> {
  const issues = new Map<string, DirectorIssue>();
  const selected = new Map<string, DirectorIssue>();
  const explicitEdges: DiscoverySnapshot["dependencies"] = [];
  const expanded = new Set<string>();
  const expandedEpics = new Set<string>();
  const dependencies: DiscoverySnapshot["dependencies"] = [];
  const children: DiscoverySnapshot["children"] = [];
  const visited = new Set<string>();
  const stack: string[] = [];
  const cycles: IssueRef[][] = [];
  const unverified: DirectorIssue[] = [];
  const heldEpics: DirectorIssue[] = [];

  async function read(ref: IssueRef): Promise<DirectorIssue> {
    const key = issueKey(ref);
    let issue = issues.get(key);
    if (!issue) {
      issue = await source.issue(ref);
      if (issueKey(issue.ref) !== key) throw new Error("GitHub returned a different issue");
      issues.set(key, issue);
    }
    return issue;
  }

  const selectionStack = new Set<string>();
  async function select(ref: IssueRef): Promise<void> {
    const issue = await read(ref);
    const key = issueKey(ref);
    if (selectionStack.has(key)) throw new Error(`Cyclic Epic hierarchy: ${key}`);
    if (selected.has(key)) return;
    selectionStack.add(key);
    selected.set(key, issue);
    if (
      issue.epic && scope.kind === "urgent" && scope.label !== undefined &&
      issue.ref.repo.toLowerCase() === scope.repo.toLowerCase() && issue.state === "open" &&
      matchesSelection(issue, scope) && !scope.expandedEpics?.includes(key)
    ) {
      heldEpics.push(issue);
      selectionStack.delete(key);
      return;
    }
    if (issue.epic) {
      if (!await verifyEpic(issue)) throw new Error(`Epic requirements not verified: ${key}`);
      for (const child of await source.children(ref)) {
        children.push({ parent: issue.ref, child });
        await select(child);
      }
    }
    if (issue.state === "closed" && !await verifyClosed(issue)) unverified.push(issue);
    selectionStack.delete(key);
  }

  if (scope.kind === "epic") {
    const root = await read(scope.ref);
    if (!root.epic) throw new Error("Selected issue is not an Epic");
    await select(scope.ref);
  } else {
    const list = await source.openIssues(scope.repo);
    for (const issue of list) {
      if (issue.ref.repo.toLowerCase() !== scope.repo.toLowerCase() || issue.state !== "open") {
        throw new Error("Invalid open issue list");
      }
      if (matchesSelection(issue, scope)) {
        issues.set(issueKey(issue.ref), issue);
        await select(issue.ref);
      }
    }
  }

  async function follow(issue: DirectorIssue): Promise<void> {
    const key = issueKey(issue.ref);
    const activeIndex = stack.indexOf(key);
    if (activeIndex !== -1) {
      return;
    }
    if (visited.has(key)) return;
    stack.push(key);
    if (issue.epic && !selected.has(key) && !expandedEpics.has(key)) {
      expandedEpics.add(key);
      if (!await verifyEpic(issue)) throw new Error(`Epic requirements not verified: ${key}`);
      for (const childRef of await source.children(issue.ref)) {
        const child = await read(childRef);
        children.push({ parent: issue.ref, child: child.ref });
        if (child.state === "open") {
          dependencies.push({ issue: issue.ref, blockedBy: child.ref });
          await follow(child);
        } else {
          if (!await verifyClosed(child)) unverified.push(child);
          if (child.epic) await follow(child);
        }
      }
    }
    if (!expanded.has(key)) {
      expanded.add(key);
      for (const ref of await source.blockers(issue.ref)) {
        const blocker = await read(ref);
        if (blocker.state !== "open") continue;
        const edge = { issue: issue.ref, blockedBy: blocker.ref };
        explicitEdges.push(edge);
        dependencies.push(edge);
        await follow(blocker);
      }
    }
    stack.pop();
    visited.add(key);
  }
  for (const issue of selected.values()) await follow(issue);
  // Inherited native blockers gate descendants; child completion also gates its Epic.
  // Include both kinds of wait in cycle detection, while keeping native edges separate.
  const effective = new Map<string, Set<string>>();
  function addWait(from: string, to: string): boolean {
    let waits = effective.get(from);
    if (!waits) effective.set(from, waits = new Set());
    if (waits.has(to)) return false;
    waits.add(to);
    return true;
  }
  for (const edge of explicitEdges) addWait(issueKey(edge.issue), issueKey(edge.blockedBy));
  let changed = true;
  while (changed) {
    changed = false;
    for (const edge of children) {
      for (const blocker of effective.get(issueKey(edge.parent)) ?? []) {
        if (addWait(issueKey(edge.child), blocker)) changed = true;
      }
    }
  }
  const blocked = new Set(dependencies.map((edge) => issueKey(edge.issue)));
  for (const key of effective.keys()) blocked.add(key);
  for (const edge of children) {
    const child = issues.get(issueKey(edge.child));
    if (child?.state === "open") addWait(issueKey(edge.parent), issueKey(edge.child));
  }
  const cycleVisited = new Set<string>();
  const cycleStack: string[] = [];
  function findCycles(key: string): void {
    const index = cycleStack.indexOf(key);
    if (index !== -1) {
      cycles.push([...cycleStack.slice(index), key].map((item) => issues.get(item)!.ref));
      return;
    }
    if (cycleVisited.has(key)) return;
    cycleStack.push(key);
    for (const next of effective.get(key) ?? []) findCycles(next);
    cycleStack.pop();
    cycleVisited.add(key);
  }
  for (const key of effective.keys()) findCycles(key);
  const dependencyClear = [...issues.values()].filter((issue) =>
    issue.state === "open" && !issue.epic && !blocked.has(issueKey(issue.ref))
  );
  return {
    selected: [...selected.values()],
    issues: [...issues.values()],
    children,
    dependencies,
    dependencyClear,
    cycles,
    unverified,
    selectedComplete:
      [...selected.values()].every((issue) =>
        (scope.kind === "epic" && issueKey(issue.ref) === issueKey(scope.ref)) ||
        issue.state === "closed"
      ) && unverified.length === 0 && dependencies.length === 0 && heldEpics.length === 0,
    ...(heldEpics.length ? { heldEpics } : {}),
  };
}

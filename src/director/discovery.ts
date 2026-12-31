/** Read-only discovery of a Director scope. All evidence must be freshly read on each call. */
import type { OperationalBlocker } from "./record.ts";
import { matchesSelection } from "./urgent_selection.ts";

export interface IssueRef {
  /** Full Owner/Repo name. */
  repo: string;
  number: number;
}

export interface VerifiedOperationalLink {
  /** Saved operational blocker identifier when sourced from a run record. */
  id?: string;
  /** Affected issue in the run. */
  issue: IssueRef;
  /** Verified upstream tooling issue blocking `issue`. */
  blockedBy: IssueRef;
  /** Stopped Director operation that triggered this blocker. */
  operation?: string;
  /** Concise single-line rationale explaining why this upstream issue is needed. */
  reason: string;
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

export function parseIssueRef(value: string): IssueRef {
  if (typeof value !== "string") throw new Error("Invalid issue reference");
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)$/.exec(value.trim());
  if (!match) throw new Error("Invalid issue reference");
  const ref = { repo: match[1], number: Number(match[2]) };
  issueKey(ref);
  return ref;
}

function validOperationalLink(link: VerifiedOperationalLink): VerifiedOperationalLink {
  if (!link || typeof link !== "object" || Array.isArray(link)) {
    throw new Error("Invalid operational blocker link");
  }
  issueKey(link.issue);
  issueKey(link.blockedBy);
  if (
    typeof link.reason !== "string" || !link.reason.trim() ||
    link.reason !== link.reason.trim() || /[\r\n]/.test(link.reason)
  ) {
    throw new Error("Invalid operational blocker reason");
  }
  if (link.id !== undefined && (typeof link.id !== "string" || !link.id.trim())) {
    throw new Error("Invalid operational blocker identifier");
  }
  if (
    link.operation !== undefined &&
    (typeof link.operation !== "string" || !link.operation.trim())
  ) {
    throw new Error("Invalid operational blocker operation");
  }
  return {
    ...(link.id !== undefined ? { id: link.id } : {}),
    issue: { repo: link.issue.repo, number: link.issue.number },
    blockedBy: { repo: link.blockedBy.repo, number: link.blockedBy.number },
    ...(link.operation !== undefined ? { operation: link.operation } : {}),
    reason: link.reason,
  };
}

/** Validate and normalize active verified operational links for dependency traversal. */
export function normalizeOperationalLinks(
  links: readonly VerifiedOperationalLink[] | undefined,
): VerifiedOperationalLink[] {
  if (links === undefined) return [];
  if (!Array.isArray(links)) throw new Error("Invalid operational blocker list");
  const seenIds = new Set<string>();
  const normalized = links.map((link) => {
    const valid = validOperationalLink(link);
    if (valid.id !== undefined) {
      const idKey = valid.id.toLowerCase();
      if (seenIds.has(idKey)) throw new Error(`Duplicate operational blocker id: ${valid.id}`);
      seenIds.add(idKey);
    }
    return valid;
  });
  normalized.sort((a, b) =>
    issueKey(a.issue).localeCompare(issueKey(b.issue)) ||
    issueKey(a.blockedBy).localeCompare(issueKey(b.blockedBy)) ||
    (a.operation ?? "").localeCompare(b.operation ?? "") ||
    (a.id ?? "").localeCompare(b.id ?? "") ||
    a.reason.localeCompare(b.reason)
  );
  return normalized;
}

/** Extract active verified operational links from a run record (retired links stay out). */
export function verifiedOperationalLinks(
  blockers: readonly OperationalBlocker[] | undefined,
): VerifiedOperationalLink[] {
  if (!blockers?.length) return [];
  const active: VerifiedOperationalLink[] = [];
  for (const blocker of blockers) {
    if (!blocker || typeof blocker !== "object") {
      throw new Error("Invalid operational blocker record");
    }
    if (blocker.nextStep === "retired") continue;
    active.push({
      id: blocker.id,
      issue: parseIssueRef(blocker.issue),
      blockedBy: parseIssueRef(blocker.blockerIssue),
      operation: blocker.operation,
      reason: blocker.reason,
    });
  }
  return normalizeOperationalLinks(active);
}

/** Attach active verified operational links from a run record to its discovery scope. */
export function withOperationalBlockers(
  scope: DiscoveryScope,
  blockers: readonly OperationalBlocker[] | undefined,
): DiscoveryScope {
  const links = verifiedOperationalLinks(blockers);
  return links.length ? { ...scope, operationalBlockers: links } : scope;
}

export function operationalLinkSignature(link: VerifiedOperationalLink): string {
  return [
    issueKey(link.issue),
    issueKey(link.blockedBy),
    link.id ?? "",
    link.operation ?? "",
    link.reason,
  ].join("\0");
}

/** Verify that a discovery snapshot reflects every reachable operational blocker without forgery. */
export function validateOperationalSnapshot(
  scope: DiscoveryScope,
  snapshot: Pick<
    DiscoverySnapshot,
    "dependencies" | "dependencyClear" | "operationalDependencies"
  >,
  issues: ReadonlyMap<string, DirectorIssue>,
  reachable: ReadonlySet<string>,
): void {
  const declared = normalizeOperationalLinks(scope.operationalBlockers);
  const declaredSigs = new Set(declared.map(operationalLinkSignature));
  const dependencyEdges = new Set(
    snapshot.dependencies.map((edge) => `${issueKey(edge.issue)}\0${issueKey(edge.blockedBy)}`),
  );
  const readyIds = new Set(snapshot.dependencyClear.map((issue) => issueKey(issue.ref)));
  const reported = snapshot.operationalDependencies === undefined
    ? []
    : normalizeOperationalLinks(snapshot.operationalDependencies);
  const reportedSigs = new Set<string>();
  for (const link of reported) {
    const sig = operationalLinkSignature(link);
    const from = issueKey(link.issue);
    const to = issueKey(link.blockedBy);
    if (
      !declaredSigs.has(sig) || !reachable.has(from) || !issues.has(from) || !issues.has(to) ||
      !dependencyEdges.has(`${from}\0${to}`) || readyIds.has(from)
    ) {
      throw new Error("Invalid operational blocker discovery evidence");
    }
    reportedSigs.add(sig);
  }
  for (const link of declared) {
    const from = issueKey(link.issue);
    if (!reachable.has(from)) continue;
    const to = issueKey(link.blockedBy);
    const sig = operationalLinkSignature(link);
    if (
      !issues.has(to) || !dependencyEdges.has(`${from}\0${to}`) || !reportedSigs.has(sig) ||
      readyIds.has(from)
    ) {
      throw new Error("Missing verified operational blocker in discovery snapshot");
    }
  }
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

export type DiscoveryScope = {
  kind: "epic";
  ref: IssueRef;
  /** Active verified operational blocker links belonging to this run only. */
  operationalBlockers?: VerifiedOperationalLink[];
} | {
  kind: "urgent";
  repo: string;
  /** An exact label that narrows the starting issues; prerequisites ignore it. */
  label?: string;
  /** Epic references explicitly approved for expansion in this run. */
  expandedEpics?: string[];
  /** Active verified operational blocker links belonging to this run only. */
  operationalBlockers?: VerifiedOperationalLink[];
};

export interface DiscoverySnapshot {
  /** Issues selected by the scope, including nested Epic containers. */
  selected: DirectorIssue[];
  /** All selected issues and their open transitive prerequisites, deduplicated by repository and number. */
  issues: DirectorIssue[];
  children: Array<{ parent: IssueRef; child: IssueRef }>;
  dependencies: Array<{ issue: IssueRef; blockedBy: IssueRef }>;
  /** Verified operational blocker links included in this snapshot, retaining every reason. */
  operationalDependencies?: VerifiedOperationalLink[];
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
  const seenDependencies = new Set<string>();
  const operationalDependencies: VerifiedOperationalLink[] = [];
  const seenOperationalReasons = new Set<string>();
  const children: DiscoverySnapshot["children"] = [];
  const visited = new Set<string>();
  const stack: string[] = [];
  const cycles: IssueRef[][] = [];
  const unverified: DirectorIssue[] = [];
  const heldEpics: DirectorIssue[] = [];

  const operationalByIssue = new Map<string, VerifiedOperationalLink[]>();
  for (const link of normalizeOperationalLinks(scope.operationalBlockers)) {
    const key = issueKey(link.issue);
    const list = operationalByIssue.get(key) ?? [];
    list.push(link);
    operationalByIssue.set(key, list);
  }

  function recordDependency(edge: { issue: IssueRef; blockedBy: IssueRef }, explicit: boolean) {
    const edgeKey = `${issueKey(edge.issue)}\0${issueKey(edge.blockedBy)}`;
    if (explicit) explicitEdges.push(edge);
    if (seenDependencies.has(edgeKey)) return;
    seenDependencies.add(edgeKey);
    dependencies.push(edge);
  }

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
          recordDependency({ issue: issue.ref, blockedBy: child.ref }, false);
          await follow(child);
        } else {
          if (!await verifyClosed(child)) unverified.push(child);
          if (child.epic) await follow(child);
        }
      }
    }
    if (!expanded.has(key)) {
      expanded.add(key);
      // Native GitHub blockers are validated separately before combining verified tool failures.
      const seenNative = new Set<string>();
      for (const ref of await source.blockers(issue.ref)) {
        const blockerKey = issueKey(ref);
        if (seenNative.has(blockerKey)) {
          throw new Error(`Duplicate native dependency for ${key}`);
        }
        seenNative.add(blockerKey);
        const blocker = await read(ref);
        if (blocker.state !== "open") continue;
        recordDependency({ issue: issue.ref, blockedBy: blocker.ref }, true);
        await follow(blocker);
      }
      for (const link of operationalByIssue.get(key) ?? []) {
        const blocker = await read(link.blockedBy);
        const normalized: VerifiedOperationalLink = {
          ...(link.id !== undefined ? { id: link.id } : {}),
          issue: issue.ref,
          blockedBy: blocker.ref,
          ...(link.operation !== undefined ? { operation: link.operation } : {}),
          reason: link.reason,
        };
        const sig = operationalLinkSignature(normalized);
        if (!seenOperationalReasons.has(sig)) {
          seenOperationalReasons.add(sig);
          operationalDependencies.push(normalized);
        }
        recordDependency({ issue: issue.ref, blockedBy: blocker.ref }, true);
        if (blocker.state === "open") {
          await follow(blocker);
        }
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
    ...(operationalDependencies.length ? { operationalDependencies } : {}),
    dependencyClear,
    cycles,
    unverified,
    selectedComplete:
      [...selected.values()].every((issue) =>
        (scope.kind === "epic" && issueKey(issue.ref) === issueKey(scope.ref)) ||
        issue.state === "closed"
      ) && unverified.length === 0 && dependencies.length === 0 && heldEpics.length === 0 &&
      operationalDependencies.length === 0,
    ...(heldEpics.length ? { heldEpics } : {}),
  };
}

/** Native Priority facts and the proposed edits. IDs include the repository, e.g. owner/repo#42.
 * A caller can include planned rows with temporary IDs and replace links in the proposal. */
import {
  countsTowardEpicLimit,
  DEFAULT_URGENT_EPIC_LIMIT,
  PRIORITY_FIELD_ID,
  PRIORITY_MAP,
} from "./priority_settings.ts";

export interface PriorityIssue {
  id: string;
  open: boolean;
  priority: string | null;
  type: string | null;
  parent: string | null;
  labels: string[];
  blockers: string[];
}

export type PriorityChange =
  & Pick<PriorityIssue, "id">
  & Partial<Omit<PriorityIssue, "id" | "open">>;
type Graph = Map<string, PriorityIssue>;
const key = (id: string) => id.toLowerCase();
const repo = (id: string) => id.split("#")[0];
const levels = Object.values(PRIORITY_MAP).map((p) => p.name).reverse();
const rank = (level: string | null) => {
  if (level === null) return 0;
  const index = levels.indexOf(level);
  if (index < 0) throw new Error(`Unknown Priority ${level}`);
  return index + 1;
};
const labeled = (issue: PriorityIssue, label: string) => issue.labels.some((l) => key(l) === label);
const counted = (i: PriorityIssue) =>
  i.open && i.type === "Epic" && i.priority === "Urgent" && countsTowardEpicLimit(i.labels);

function get(graph: Graph, id: string) {
  const issue = graph.get(key(id));
  if (!issue) throw new Error(`Missing Priority facts for ${id}`);
  return issue;
}

function project(graph: Graph, changes: PriorityChange[]) {
  const result = new Map(graph);
  for (const change of changes) {
    const current = get(result, change.id);
    result.set(key(change.id), { ...current, ...change, id: current.id });
  }
  return result;
}

interface Limit {
  id: string;
  minimum: string | null;
  requiredBy?: string;
  maximum: string | null;
  limitedBy?: string;
}

/** Visit prerequisites first. Reverse order then passes the strongest demand through
 * even a low or unassigned intermediate issue, without revisiting shared branches. */
function inspect(graph: Graph, limitPerRepo: number) {
  const limits = new Map<string, Limit>();
  const order: PriorityIssue[] = [];
  const visiting = new Set<string>();
  const epics = new Map<string, PriorityIssue[]>();
  const capacityLimited = new Set<string>();
  for (const issue of graph.values()) {
    if (counted(issue)) {
      const name = key(repo(issue.id));
      const group = epics.get(name) ?? [];
      group.push(issue);
      epics.set(name, group);
    }
  }
  // A counted Epic already occupies one position. Only other Epics can block it.
  function fullRepository(issue: PriorityIssue) {
    const group = epics.get(key(repo(issue.id))) ?? [];
    if (group.length < limitPerRepo) return;
    return capacityConflict(repo(issue.id), group.filter((epic) => epic !== issue), limitPerRepo);
  }
  function visit(issue: PriorityIssue) {
    if (!issue.open || limits.has(issue.id)) return;
    if (visiting.has(issue.id)) throw new Error(`Dependency cycle at ${issue.id}`);
    visiting.add(issue.id);
    const limit: Limit = { id: issue.id, minimum: null, maximum: "Urgent" };
    const cap = (level: string | null, reason: string) => {
      if (rank(level) < rank(limit.maximum)) {
        limit.maximum = level;
        limit.limitedBy = reason;
      }
    };
    if (labeled(issue, "blocked")) cap("High", `Blocked label on ${issue.id}`);
    for (const id of issue.blockers) {
      const blocker = get(graph, id);
      if (blocker.open) {
        cap("High", `open prerequisite ${id}`);
        visit(blocker);
      }
    }
    const path = new Set([issue.id]);
    for (let id = issue.parent; id;) {
      const parent = get(graph, id);
      if (path.has(parent.id)) throw new Error(`Parent cycle at ${id}`);
      path.add(parent.id);
      if (parent.type === "Epic") {
        cap(parent.priority, `parent Epic ${id}`);
        const conflict = counted(parent) && fullRepository(parent);
        if (conflict) cap("High", `parent Epic ${id}: ${conflict}`);
      }
      id = parent.parent;
    }
    if (issue.type === "Epic" && countsTowardEpicLimit(issue.labels)) {
      const conflict = fullRepository(issue);
      if (conflict) {
        cap("High", conflict);
        if (limit.limitedBy === conflict && counted(issue)) capacityLimited.add(issue.id);
      }
    }
    limits.set(issue.id, limit);
    order.push(issue);
    visiting.delete(issue.id);
  }
  for (const issue of graph.values()) visit(issue);
  for (const issue of order.toReversed()) {
    const demand = limits.get(issue.id)!;
    const inherited = rank(demand.minimum) > rank(issue.priority);
    const raw = inherited ? demand.minimum : issue.priority;
    const level = rank(raw) > rank(demand.maximum) ? demand.maximum : raw;
    for (const id of issue.blockers) {
      const target = limits.get(get(graph, id).id);
      if (target && rank(level) > rank(target.minimum)) {
        target.minimum = level;
        target.requiredBy = inherited ? demand.requiredBy : issue.id;
      }
    }
  }
  return { limits, order, capacityLimited };
}

interface Conflict {
  message: string;
  minOverMax: number;
  aboveMax: number;
  belowMin: number;
  parentGaps: Map<string, number>;
}

function worsenedConflict(prev: Conflict | undefined, next: Conflict): string | undefined {
  if (
    !prev ||
    next.minOverMax > prev.minOverMax ||
    next.aboveMax > prev.aboveMax ||
    next.belowMin > prev.belowMin
  ) return next.message;
  // A pre-existing ceiling (e.g. Blocked) can hide a new violation of an
  // individual ancestor's priority. Rival names are not separate constraints.
  for (const [parent, gap] of next.parentGaps) {
    if (gap > (prev.parentGaps.get(parent) ?? 0)) {
      return `${next.message}. The priority gap with parent Epic ${parent} increases`;
    }
  }
}

function conflicts(graph: Graph, limits: Map<string, Limit>) {
  const errors = new Map<string, Conflict>();
  for (const { id, minimum, maximum, requiredBy, limitedBy } of limits.values()) {
    const { priority } = get(graph, id);
    const minOverMax = Math.max(0, rank(minimum) - rank(maximum));
    const aboveMax = Math.max(0, rank(priority) - rank(maximum));
    const belowMin = Math.max(0, rank(minimum) - rank(priority));
    const ceiling = `highest permitted is ${maximum ?? "unset"} because of ${limitedBy}`;
    let message: string | undefined;
    if (minOverMax > 0) {
      message = `${id} needs ${minimum} for ${requiredBy}, but ${ceiling}`;
    } else if (aboveMax > 0) {
      message = `${id} cannot be ${priority}, ${ceiling}`;
    } else if (belowMin > 0) {
      message = `${id} must be at least ${minimum} for waiting issue ${requiredBy}`;
    }
    if (!message) continue;
    const parentGaps = new Map<string, number>();
    for (let ancestor = get(graph, id).parent; ancestor;) {
      const parent = get(graph, ancestor);
      if (parent.type === "Epic") {
        const gap = rank(priority) - rank(parent.priority);
        if (gap > 0) parentGaps.set(parent.id, gap);
      }
      ancestor = parent.parent;
    }
    errors.set(id, { message, minOverMax, aboveMax, belowMin, parentGaps });
  }
  return errors;
}

/** Read incoming demand on exactly the chain eligible for automatic raises. */
function affectedChain(before: Graph, proposed: Graph, changes: PriorityChange[]) {
  const reachable = new Set<string>();
  for (const change of changes) {
    const previous = get(before, change.id);
    if (
      change.priority !== undefined ||
      change.blockers?.some((id) => !previous.blockers.map(key).includes(key(id)))
    ) {
      reachable.add(key(change.id));
    }
  }
  // Set iteration visits newly added prerequisites once, even on shared paths.
  for (const id of reachable) {
    const issue = get(proposed, id);
    if (!issue.open) continue;
    for (const blocker of issue.blockers) reachable.add(key(blocker));
  }
  return reachable;
}

/** Pure projection. Automatic raises are restricted to prerequisites of standalone
 * level or link changes. A plan caller supplies approved changes explicitly. */
export function checkPriorityChain(
  facts: PriorityIssue[],
  changes: PriorityChange[],
  autoRaise = false,
  limitPerRepo = DEFAULT_URGENT_EPIC_LIMIT,
) {
  const before = new Map(facts.map((i) => [key(i.id), i]));
  const proposed = project(before, changes);
  const { limits, order } = inspect(proposed, limitPerRepo);
  const selected = new Set(changes.map((c) => key(c.id)));
  const reachable = affectedChain(before, proposed, changes);
  const raises: Array<{ id: string; priority: string; requiredBy: string }> = [];
  for (const issue of order) {
    const limit = limits.get(issue.id)!;
    if (
      limit.minimum && rank(limit.minimum) > rank(issue.priority) && reachable.has(key(issue.id))
    ) {
      raises.push({ id: issue.id, priority: limit.minimum, requiredBy: limit.requiredBy! });
      if (autoRaise && !selected.has(key(issue.id))) {
        proposed.set(key(issue.id), { ...issue, priority: limit.minimum });
      }
    }
  }
  let previous = conflicts(before, inspect(before, limitPerRepo).limits);
  const final = inspect(proposed, limitPerRepo);
  // A promotion can put every incumbent over the same limit. Report that
  // conflict on the new entrant, whose message already lists the incumbents.
  // Keep every constraint in the graph for the write-order checks below.
  const promotions = new Set(
    [...final.capacityLimited]
      .filter((id) => selected.has(key(id)) && !counted(get(before, id)))
      .map((id) => key(repo(id))),
  );
  const errors: string[] = [];
  for (const [id, error] of conflicts(proposed, final.limits)) {
    if (
      final.capacityLimited.has(id) && promotions.has(key(repo(id))) && counted(get(before, id))
    ) {
      continue;
    }
    const worse = worsenedConflict(previous.get(id), error);
    if (worse) errors.push(worse);
    else if (selected.has(key(id)) || reachable.has(key(id))) errors.push(error.message);
  }
  const steps: PriorityChange[] = [];
  if (!errors.length) {
    // Each native operation is a separate write. Only take a step if every
    // interim discrepancy already existed and the step does not make it worse.
    const pending: PriorityChange[] = [];
    for (const issue of [...final.order, ...facts.filter((i) => !i.open)]) {
      const prior = get(before, issue.id);
      const next = get(proposed, issue.id);
      for (const field of ["priority", "type", "parent", "labels", "blockers"] as const) {
        if (JSON.stringify(prior[field]) !== JSON.stringify(next[field])) {
          pending.push({ id: issue.id, [field]: next[field] });
        }
      }
    }
    let current = before;
    while (pending.length) {
      const index = pending.findIndex((step) => {
        const interim = project(current, [step]);
        const interimErrors = conflicts(interim, inspect(interim, limitPerRepo).limits);
        if ([...interimErrors].some(([id, error]) => worsenedConflict(previous.get(id), error))) {
          return false;
        }
        current = interim;
        previous = interimErrors;
        return true;
      });
      if (index === -1) {
        errors.push(`No safe write order for ${pending.map((p) => p.id).join(", ")}`);
        break;
      }
      steps.push(...pending.splice(index, 1));
    }
  }
  return {
    limits: [...final.limits.values()],
    raises,
    conflicts: errors,
    steps: errors.length ? [] : steps,
  };
}

export interface ParentIssueInfo {
  repo: string;
  number: number;
  display: string;
}

const PARENT_ISSUE_URL_RE =
  /^https:\/\/(?:api\.github\.com\/repos|github\.com)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)\/?$/;

/** Parse a GitHub `parent_issue_url` into repo + issue number, or return null for `null`. */
export function parseParentIssueUrl(rawParentUrl: unknown): ParentIssueInfo | null {
  if (rawParentUrl === null) return null;
  if (typeof rawParentUrl !== "string") {
    throw new Error("malformed parent_issue_url");
  }
  const match = rawParentUrl.trim().match(PARENT_ISSUE_URL_RE);
  if (!match) {
    throw new Error("malformed parent_issue_url");
  }
  const repo = match[1];
  const number = Number.parseInt(match[2], 10);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error("malformed parent_issue_url");
  }
  return { repo, number, display: `${repo}#${number}` };
}

export function nativePriority(fields: unknown): string | null {
  if (!Array.isArray(fields)) throw new Error("missing issue_field_values");
  let priority: string | null = null;
  for (const field of fields) {
    if (
      !Number.isSafeInteger(field?.issue_field_id) && typeof field?.issue_field_name !== "string"
    ) {
      throw new Error("malformed issue field");
    }
    if (field.issue_field_id !== PRIORITY_FIELD_ID && field.issue_field_name !== "Priority") {
      continue;
    }
    if (priority !== null) throw new Error("duplicate Priority");
    const option = field.single_select_option;
    if (option === null) continue;
    if (!levels.includes(option?.name)) throw new Error("malformed Priority option");
    priority = option.name;
  }
  return priority;
}

type Read = (cmd: string[]) => Promise<{ code: number; stdout: string }>;

function capacityConflict(name: string, others: PriorityIssue[], limit: number) {
  if (others.length < limit) return;
  return `limit of ${limit} Urgent Epics in ${name} reached by ${
    others.map((i) => i.id).join(", ")
  }`;
}

/** A new Epic has no GitHub number yet. Include only its own repository in the count. */
export async function checkNewUrgentEpic(call: Read, name: string, limit: number) {
  const facts = await readPriorityFacts(call, [], [name]);
  const others = facts.filter((i) => key(repo(i.id)) === key(name) && counted(i));
  const reason = capacityConflict(name, others, limit);
  if (reason) throw new Error(`Refused Urgent Epic: ${reason}`);
}

// GitHub omits parent_issue_url on a root. Project it to JSON null, keeping
// unavailable fields (notably issue_field_values) distinct from empty lists.
const issueFields =
  "{number,repository_url,state,type,parent_issue_url,labels,issue_field_values,pull_request,issue_dependencies_summary,sub_issues_summary}";

function issueId(row: Record<string, unknown>): string {
  const match = typeof row.repository_url === "string" &&
    row.repository_url.match(/^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)$/);
  if (!match || !Number.isSafeInteger(row.number) || Number(row.number) <= 0) {
    throw new Error("invalid issue identity");
  }
  return `${match[1]}#${row.number}`;
}

function parseIssue(row: Record<string, unknown>): PriorityIssue {
  const type = row.type === null ? null : (row.type as { name?: string })?.name;
  if (
    row.pull_request || (row.state !== "open" && row.state !== "closed") ||
    (type !== null && (typeof type !== "string" || !type)) ||
    !Array.isArray(row.labels) || row.labels.some((l) => typeof l?.name !== "string" || !l.name)
  ) {
    throw new Error("invalid issue state, type or labels");
  }
  return {
    id: issueId(row),
    open: row.state === "open",
    priority: nativePriority(row.issue_field_values),
    type,
    labels: row.labels.map((l) => l.name),
    parent: parseParentIssueUrl(row.parent_issue_url)?.display ?? null,
    blockers: [],
  };
}

interface Expand {
  checkBlockers?: boolean;
  blockers?: boolean;
  waiters?: boolean;
  children?: boolean;
  urgentBlockerCheck?: boolean;
}

function shouldExpandChildren(issue: PriorityIssue, change: PriorityChange): boolean {
  const priorityLowered = change.priority !== undefined &&
    rank(change.priority) < rank(issue.priority);
  const typeChanged = change.type !== undefined && change.type !== issue.type;
  const parentChanged = change.parent !== undefined &&
    (change.parent === null
      ? issue.parent !== null
      : key(change.parent) !== key(issue.parent ?? ""));
  const needsDesignRemoved = change.labels !== undefined && labeled(issue, "needs design") &&
    !change.labels.some((l) => key(l) === "needs design");
  return priorityLowered || typeChanged || parentChanged ||
    (issue.type === "Epic" && issue.priority === "Urgent" && needsDesignRemoved);
}

/** Collect a fresh snapshot per check. Expand only the relations needed for the
 * requested edits so unrelated Epics and sibling chains are not crawled. */
export async function readPriorityFacts(
  call: Read,
  changes: PriorityChange[],
  scanRepos: string[] = [],
) {
  const graph: Graph = new Map();
  const checkedBlockers = new Set<string>();
  const expandedBlockers = new Set<string>();
  const expandedWaiters = new Set<string>();
  const expandedChildren = new Set<string>();
  const scans = new Set(scanRepos);
  // Reuse full issue records from paginated responses within this snapshot.
  // A list of 100 competing Epics should not need 100 more issue requests.
  const records = new Map<string, Record<string, unknown>>();
  async function read<T>(path: string, args: string[], parse: (json: unknown) => T): Promise<T> {
    try {
      const result = await call(["gh", "api", path, ...args]);
      if (result.code !== 0) throw new Error("GitHub read failed");
      return parse(JSON.parse(result.stdout));
    } catch (error) {
      throw new Error(`Cannot establish Priority facts at ${path}: ${error}`);
    }
  }
  function list(path: string) {
    const url = path + (path.includes("?") ? "&" : "?") + "per_page=100";
    return read(url, ["--paginate", "--slurp"], (pages) => {
      if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
        throw new Error("invalid GitHub pages");
      }
      const seen = new Set<string>();
      const open: string[] = [];
      for (const row of pages.flat()) {
        if (row?.pull_request) continue;
        if (row?.state !== "open" && row?.state !== "closed") {
          throw new Error("invalid issue state");
        }
        const id = issueId(row);
        if (seen.has(key(id))) throw new Error(`Duplicate issue ${id} in paginated results`);
        seen.add(key(id));
        if (row.state === "closed") continue;
        open.push(id);
        if (row.issue_field_values && row.labels && "type" in row && !records.has(key(id))) {
          records.set(key(id), { parent_issue_url: null, ...row });
        }
      }
      return { open, total: seen.size };
    });
  }
  async function load(id: string, expand: Expand): Promise<PriorityIssue> {
    if (!/^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(id)) throw new Error(`Invalid issue ${id}`);
    const path = `repos/${id.replace("#", "/issues/")}`;
    if (!graph.has(key(id))) {
      const row = records.get(key(id)) ??
        await read(path, ["--jq", issueFields], (data) => data as Record<string, unknown>);
      let issue: PriorityIssue;
      try {
        issue = parseIssue(row);
      } catch (error) {
        throw new Error(`Cannot establish Priority facts for ${id}: ${error}`);
      }
      if (key(issue.id) !== key(id)) throw new Error(`Wrong issue returned for ${id}`);
      records.set(key(id), row);
      graph.set(key(id), issue);
      if (issue.parent) await load(issue.parent, {});
    }
    const issue = get(graph, id);
    if (!issue.open) return issue;
    const row = records.get(key(id))!;
    const links = async (suffix: string, summary: unknown, field: string) => {
      const count = (summary as Record<string, unknown> | null)?.[field];
      if (count === 0) return [];
      const { open, total } = await list(path + "/" + suffix);
      if (count !== undefined && count !== (field === "total" ? total : open.length)) {
        throw new Error(`Inconsistent ${suffix} count for ${id}`);
      }
      return open;
    };
    const needBlockerList = expand.checkBlockers || expand.blockers ||
      (expand.urgentBlockerCheck && issue.priority === "Urgent" && !labeled(issue, "blocked"));
    if (needBlockerList && !checkedBlockers.has(key(id))) {
      checkedBlockers.add(key(id));
      issue.blockers = await links(
        "dependencies/blocked_by",
        row.issue_dependencies_summary,
        "blocked_by",
      );
    }
    if (expand.blockers && !expandedBlockers.has(key(id))) {
      expandedBlockers.add(key(id));
      for (const blocker of issue.blockers) await load(blocker, { blockers: true });
    } else if (needBlockerList) {
      for (const blocker of issue.blockers) await load(blocker, {});
    }
    if (expand.waiters && !expandedWaiters.has(key(id))) {
      expandedWaiters.add(key(id));
      for (
        const waiter of await links(
          "dependencies/blocking",
          row.issue_dependencies_summary,
          "blocking",
        )
      ) {
        const waiting = await load(waiter, { checkBlockers: true, waiters: true });
        if (!waiting.blockers.some((i) => key(i) === key(id))) {
          throw new Error(`Inconsistent dependency between ${id} and ${waiter}`);
        }
      }
    }
    if (expand.children && !expandedChildren.has(key(id))) {
      expandedChildren.add(key(id));
      for (const child of await links("sub_issues", row.sub_issues_summary, "total")) {
        const descendant = await load(child, { children: true, urgentBlockerCheck: true });
        if (key(descendant.parent ?? "") !== key(id)) {
          throw new Error(`Inconsistent parent between ${id} and ${child}`);
        }
      }
    }
    return issue;
  }
  for (const change of changes) {
    const issue = await load(change.id, {});
    await load(change.id, {
      blockers: true,
      waiters: true,
      children: shouldExpandChildren(issue, change),
    });
    if (change.parent) await load(change.parent, {});
    for (const blocker of change.blockers ?? []) await load(blocker, { blockers: true });
    const urgent = issue.priority === "Urgent" || change.priority === "Urgent";
    if (issue.open && (issue.type === "Epic" || change.type === "Epic") && urgent) {
      scans.add(repo(issue.id));
    }
    // An Urgent issue under a counted Urgent Epic can also be capped by a competing Urgent Epic
    // in that Epic's repository, so read those Epics too. Other edits add no reads.
    if (issue.open && urgent) {
      const seen = new Set<string>();
      for (let id = change.parent === undefined ? issue.parent : change.parent; id;) {
        if (seen.has(key(id))) break;
        seen.add(key(id));
        const parent = graph.get(key(id));
        if (!parent) break;
        if (counted(parent)) scans.add(repo(parent.id));
        id = parent.parent;
      }
    }
  }
  for (const id of affectedChain(graph, project(graph, changes), changes)) {
    await load(get(graph, id).id, { waiters: true });
  }
  for (const name of scans) {
    const { open } = await list(`repos/${name}/issues?state=open&type=Epic`);
    for (const epic of open) {
      await load(epic, {});
    }
  }
  return [...graph.values()];
}

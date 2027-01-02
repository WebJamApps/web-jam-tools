/** Evidence used to decide whether an open prerequisite can supply a starting point.
 * This module is read-only: it never creates a branch or grants a setup claim. */
import { issueKey, type IssueRef } from "../director/discovery.ts";
import { spelled } from "../director/pr_reading.ts";

export interface PrerequisiteIssue {
  ref: IssueRef;
  state: "open" | "closed";
  epic: boolean;
  title: string;
  body: string;
  labels: string[];
  comments: unknown[];
}

export interface PrerequisitePull {
  issue: IssueRef;
  repository: string;
  number: number;
  title: string;
  state: "open";
  draft: boolean;
  owner: string;
  body: string;
  headRepository: string;
  headBranch: string;
  head: string;
  baseBranch: string;
  base: string;
  /** Complete raw review and check evidence, including unsuccessful checks. */
  reviews: unknown[];
  checks: unknown[];
}

/** Each relationship and PR list must be complete and checked against its source's counts. */
export interface PrerequisiteSource {
  issue(ref: IssueRef): Promise<PrerequisiteIssue>;
  parent(ref: IssueRef): Promise<IssueRef | null>;
  children(ref: IssueRef): Promise<IssueRef[]>;
  blockers(ref: IssueRef): Promise<IssueRef[]>;
  pulls(ref: IssueRef, repository: string): Promise<PrerequisitePull[]>;
  remoteTip(repository: string, branch: string): Promise<string>;
  isAncestor(repository: string, ancestor: string, descendant: string): Promise<boolean>;
  mergeBase(repository: string, first: string, second: string): Promise<string>;
  hasDiff(repository: string, base: string, head: string): Promise<boolean>;
}

export interface PrerequisiteEvidence {
  repository: string;
  target: PrerequisiteIssue;
  parents: PrerequisiteIssue[];
  /** Ancestors of transitive prerequisites also contribute requirements and blockers. */
  prerequisiteParents: PrerequisiteIssue[];
  issues: PrerequisiteIssue[];
  edges: Array<{ issue: IssueRef; blockedBy: IssueRef; inheritedFrom?: IssueRef }>;
  pulls: PrerequisitePull[];
  /** Cross-repository inputs must be assessed as contracts usable from the target checkout. */
  crossRepository: Array<{ issue: PrerequisiteIssue; pulls: PrerequisitePull[] }>;
  comparisons: Array<{ number: number; base: string; mergeBase: string; head: string }>;
  dev: string;
  candidate: PrerequisitePull | null;
}

const sha = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
const branch = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !value.startsWith("-") &&
  !/[\s~^:?*\[\\]/.test(value) && !value.includes("..") && !value.includes("@{") &&
  !value.endsWith("/") && !value.endsWith(".") && !value.split("/").some((p) =>
    !p || p.startsWith(".") || p.endsWith(".lock")
  );

function same(a: IssueRef, b: IssueRef): boolean {
  return issueKey(a) === issueKey(b);
}

function validateIssue(issue: PrerequisiteIssue, expected: IssueRef): void {
  if (
    !issue || !same(issue.ref, expected) || !["open", "closed"].includes(issue.state) ||
    typeof issue.epic !== "boolean" || !issue.title?.trim() || typeof issue.body !== "string" ||
    !Array.isArray(issue.labels) || issue.labels.some((label) => typeof label !== "string") ||
    !Array.isArray(issue.comments)
  ) throw new Error(`Invalid issue evidence for ${issueKey(expected)}`);
}

function validatePull(pull: PrerequisitePull, issue: IssueRef, repo: string): void {
  if (
    !pull || !same(pull.issue, issue) || pull.repository.toLowerCase() !== repo.toLowerCase() ||
    pull.headRepository.toLowerCase() !== repo.toLowerCase() || pull.state !== "open" ||
    typeof pull.draft !== "boolean" || !Number.isSafeInteger(pull.number) || pull.number < 1 ||
    !pull.title?.trim() ||
    !pull.owner?.trim() || typeof pull.body !== "string" || !branch(pull.headBranch) ||
    !branch(pull.baseBranch) ||
    pull.headBranch === pull.baseBranch || pull.baseBranch === "main" || !sha(pull.head) ||
    !sha(pull.base) || !Array.isArray(pull.reviews) || !Array.isArray(pull.checks)
  ) throw new Error(`Invalid prerequisite pull request for ${issueKey(issue)}`);
}

/** Read direct and inherited dependencies and reject ambiguous or incomplete branch chains. */
export async function readPrerequisites(
  source: PrerequisiteSource,
  ref: IssueRef,
  repository = ref.repo,
): Promise<PrerequisiteEvidence> {
  issueKey({ repo: repository, number: 1 });
  const repo = repository;
  const read = async (id: IssueRef) => {
    const issue = await source.issue(id);
    validateIssue(issue, id);
    return issue;
  };
  const target = await read(ref);
  if (target.state !== "open" || target.epic) {
    throw new Error("Target must be an open ordinary issue");
  }
  const parentEvidence = new Map<string, PrerequisiteIssue>();
  async function ancestors(id: IssueRef): Promise<PrerequisiteIssue[]> {
    const result: PrerequisiteIssue[] = [];
    const parentKeys = new Set([issueKey(id)]);
    let child = id;
    while (true) {
      const parent = await source.parent(child);
      if (!parent) break;
      const key = issueKey(parent);
      if (parentKeys.has(key)) throw new Error("Cyclic issue parentage");
      parentKeys.add(key);
      const parentIssue = await read(parent);
      if (!parentIssue.epic) throw new Error("Parent is not an Epic");
      const prior = parentEvidence.get(key);
      if (prior && spelled(prior) !== spelled(parentIssue)) {
        throw new Error("Parent evidence changed during inspection");
      }
      parentEvidence.set(key, parentIssue);
      const children = await source.children(parent);
      if (children.filter((item) => same(item, child)).length !== 1) {
        throw new Error("Issue parentage is inconsistent");
      }
      result.push(parentIssue);
      child = parent;
    }
    return result;
  }
  const parents = await ancestors(ref);
  const issues = new Map<string, PrerequisiteIssue>();
  const edges: PrerequisiteEvidence["edges"] = [];
  const active = new Set<string>();
  const done = new Set<string>();
  async function walk(id: IssueRef): Promise<void> {
    const key = issueKey(id);
    if (active.has(key)) throw new Error("Cyclic prerequisites");
    if (done.has(key)) return;
    active.add(key);
    const issue = await read(id);
    issues.set(key, issue);
    if (issue.state === "open") {
      if (issue.epic) {
        const children = await source.children(id);
        const unique = new Set(children.map(issueKey));
        if (unique.size !== children.length) throw new Error("Duplicate Epic children");
        const open = [];
        for (const item of children) if ((await read(item)).state === "open") open.push(item);
        if (!open.length) throw new Error(`Open prerequisite Epic has no open children: ${key}`);
        for (const item of open) {
          edges.push({ issue: id, blockedBy: item });
          await walk(item);
        }
      }
      for (const origin of [issue, ...await ancestors(id)]) {
        const blockers = await source.blockers(origin.ref);
        if (new Set(blockers.map(issueKey)).size !== blockers.length) {
          throw new Error(`Duplicate prerequisites for ${issueKey(origin.ref)}`);
        }
        for (const blocker of blockers) {
          edges.push({
            issue: id,
            blockedBy: blocker,
            ...(same(origin.ref, id) ? {} : { inheritedFrom: origin.ref }),
          });
          await walk(blocker);
        }
      }
    }
    active.delete(key);
    done.add(key);
  }
  for (const origin of [target, ...parents]) {
    const blockers = await source.blockers(origin.ref);
    if (new Set(blockers.map(issueKey)).size !== blockers.length) {
      throw new Error(`Duplicate prerequisites for ${issueKey(origin.ref)}`);
    }
    for (const blocker of blockers) {
      edges.push({
        issue: ref,
        blockedBy: blocker,
        ...(same(origin.ref, ref) ? {} : { inheritedFrom: origin.ref }),
      });
      await walk(blocker);
    }
  }
  const dev = await source.remoteTip(repo, "dev");
  if (!sha(dev)) throw new Error("Unreadable dev tip");
  const required = [...issues.values()].filter((issue) => issue.state === "open" && !issue.epic);
  const pulls: PrerequisitePull[] = [];
  const crossRepository: PrerequisiteEvidence["crossRepository"] = [];
  for (const issue of required) {
    const found = await source.pulls(issue.ref, repo);
    if (!found.length && issue.ref.repo.toLowerCase() !== repo.toLowerCase()) {
      const otherPulls = await source.pulls(issue.ref, issue.ref.repo);
      for (const pull of otherPulls) {
        validatePull(pull, issue.ref, issue.ref.repo);
        if (await source.remoteTip(issue.ref.repo, pull.headBranch) !== pull.head) {
          throw new Error("Cross-repository prerequisite head changed");
        }
      }
      crossRepository.push({ issue, pulls: otherPulls });
      continue;
    }
    if (found.length !== 1) {
      throw new Error(`Missing or ambiguous prerequisite pull request: ${issueKey(issue.ref)}`);
    }
    const pull = found[0];
    validatePull(pull, issue.ref, repo);
    if (await source.remoteTip(repo, pull.headBranch) !== pull.head) {
      throw new Error("Prerequisite head changed");
    }
    pulls.push(pull);
  }
  const byBranch = new Map<string, PrerequisitePull>();
  for (const pull of pulls) {
    const prior = byBranch.get(pull.headBranch);
    if (prior) {
      const { issue: _firstIssue, ...first } = prior;
      const { issue: _nextIssue, ...next } = pull;
      if (spelled(first) !== spelled(next)) throw new Error("Ambiguous prerequisite head branch");
    } else byBranch.set(pull.headBranch, pull);
  }
  const comparisons: PrerequisiteEvidence["comparisons"] = [];
  for (const pull of byBranch.values()) {
    const seen = new Set<string>();
    let current = pull;
    while (true) {
      if (seen.has(current.headBranch)) throw new Error("Cyclic pull request chain");
      seen.add(current.headBranch);
      const base = current.baseBranch === "dev" ? dev : byBranch.get(current.baseBranch)?.head;
      if (!base || !await source.isAncestor(repo, current.base, base)) {
        throw new Error("Unverified prerequisite base");
      }
      const mergeBase = await source.mergeBase(repo, base, current.head);
      if (
        !sha(mergeBase) || !await source.isAncestor(repo, mergeBase, base) ||
        !await source.isAncestor(repo, mergeBase, current.head) ||
        !await source.hasDiff(repo, mergeBase, current.head)
      ) {
        throw new Error("Unverified prerequisite comparison");
      }
      comparisons.push({ number: current.number, base, mergeBase, head: current.head });
      if (current.baseBranch === "dev") break;
      current = byBranch.get(current.baseBranch)!;
    }
  }
  const candidates: PrerequisitePull[] = [];
  for (const pull of byBranch.values()) {
    let includesAll = true;
    for (const other of pulls) {
      if (!await source.isAncestor(repo, other.head, pull.head)) includesAll = false;
    }
    if (includesAll) candidates.push(pull);
  }
  if (pulls.length && candidates.length !== 1) {
    throw new Error("No unique prerequisite tip contains every input");
  }
  return {
    repository,
    target,
    parents,
    prerequisiteParents: [...parentEvidence.values()],
    issues: [...issues.values()],
    edges,
    pulls,
    crossRepository,
    comparisons,
    dev,
    candidate: candidates[0] ?? null,
  };
}

/** Fingerprint all input facts, not merely the selected commit. */
export async function prerequisiteFingerprint(evidence: PrerequisiteEvidence): Promise<string> {
  const bytes = new TextEncoder().encode(spelled(evidence));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

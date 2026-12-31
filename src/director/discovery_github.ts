import { object, runGh } from "../backlog-groom/github.ts";
import { isPriority } from "../backlog-groom/rank.ts";
import type { CommandRunner } from "../shared/repos.ts";
import { type DirectorIssue, type DiscoverySource, issueKey, type IssueRef } from "./discovery.ts";

type Obj = Record<string, unknown>;

function string(value: unknown): string {
  if (typeof value !== "string") throw new Error("Invalid GitHub string");
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Invalid GitHub list");
  return value;
}
function ref(value: Obj): IssueRef {
  const match = /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(
    string(value.repository_url),
  );
  if (!match || typeof value.number !== "number") throw new Error("Invalid GitHub issue reference");
  const result = { repo: match[1], number: value.number };
  issueKey(result);
  return result;
}
function priority(value: unknown): string | null {
  const fields = array(value).map(object).filter((field) =>
    string(field.issue_field_name) === "Priority"
  );
  if (fields.length > 1) throw new Error("Duplicate native Priority fields");
  if (!fields.length) return null;
  const field = fields[0];
  if (!Object.hasOwn(field, "single_select_option") || !Object.hasOwn(field, "value")) {
    throw new Error("Incomplete native Priority");
  }
  if (field.single_select_option === null && field.value === null) return null;
  const option = object(field.single_select_option);
  if (!Number.isSafeInteger(field.value) || field.value !== option.id) {
    throw new Error("Inconsistent native Priority");
  }
  const name = option.name;
  if (!isPriority(name)) throw new Error("Unreadable native Priority");
  return name;
}
function parseIssue(value: Obj): DirectorIssue {
  if (value.state !== "open" && value.state !== "closed") throw new Error("Invalid issue state");
  if (value.pull_request) throw new Error("Expected an issue, got a pull request");
  const type = value.type === null ? null : object(value.type);
  return {
    ref: ref(value),
    title: string(value.title),
    body: value.body === null ? "" : string(value.body),
    state: value.state,
    epic: type !== null && string(type.name) === "Epic",
    priority: priority(value.issue_field_values),
    labels: array(value.labels).map((label) => string(object(label).name)),
  };
}
function path(ref: IssueRef): string {
  issueKey(ref);
  return `repos/${ref.repo}/issues/${ref.number}`;
}

async function pages(path: string, runner: CommandRunner): Promise<Obj[]> {
  const result = await runner(["api", path, "--method", "GET", "--paginate", "--slurp"]);
  if (result.code !== 0) throw new Error(`GitHub read failed for ${path}`);
  try {
    const resultPages = array(JSON.parse(result.stdout));
    if (!resultPages.length) throw new Error("No pages");
    return resultPages.flatMap((page) => array(page).map(object));
  } catch {
    throw new Error(`Invalid GitHub paginated evidence for ${path}`);
  }
}

function summaryCount(issue: Obj, summary: string, key: string): number {
  if (issue[summary] == null) throw new Error(`Missing ${summary}`);
  const count = object(issue[summary])[key];
  if (!Number.isSafeInteger(count) || (count as number) < 0) {
    throw new Error(`Malformed ${summary}`);
  }
  return count as number;
}

/** GitHub CLI reads use the caller's existing authentication; errors never include response bodies. */
export function githubDiscovery(runner: CommandRunner = runGh): DiscoverySource {
  async function rawIssue(refValue: IssueRef): Promise<Obj> {
    const result = await runner(["api", path(refValue), "--method", "GET"]);
    if (result.code !== 0) throw new Error(`GitHub issue read failed: ${issueKey(refValue)}`);
    try {
      const raw = object(JSON.parse(result.stdout));
      const parsed = parseIssue(raw);
      if (issueKey(parsed.ref) !== issueKey(refValue)) throw new Error("Wrong issue");
      return raw;
    } catch {
      throw new Error(`Invalid GitHub issue evidence: ${issueKey(refValue)}`);
    }
  }
  async function issue(refValue: IssueRef): Promise<DirectorIssue> {
    return parseIssue(await rawIssue(refValue));
  }
  async function links(refValue: IssueRef, suffix: string): Promise<IssueRef[]> {
    const evidence = await rawIssue(refValue);
    const summary = suffix === "sub_issues" ? "sub_issues_summary" : "issue_dependencies_summary";
    const rows = await pages(`${path(refValue)}/${suffix}?per_page=100`, runner);
    if (rows.some((row) => row.pull_request)) {
      throw new Error("Expected an issue, got a pull request");
    }
    const links = rows.map(ref);
    const unique = new Set(links.map(issueKey));
    const total = summaryCount(
      evidence,
      summary,
      suffix === "sub_issues" ? "total" : "total_blocked_by",
    );
    let consistent = total === links.length;
    if (suffix !== "sub_issues") {
      if (rows.some((row) => row.state !== "open" && row.state !== "closed")) {
        throw new Error("Invalid GitHub dependency state");
      }
      consistent &&= summaryCount(evidence, summary, "blocked_by") ===
        rows.filter((row) => row.state === "open").length;
    }
    if (unique.size !== links.length || !consistent) {
      throw new Error(`Incomplete or inconsistent GitHub relationships for ${issueKey(refValue)}`);
    }
    return links;
  }
  async function openIssues(repo: string): Promise<DirectorIssue[]> {
    issueKey({ repo, number: 1 });
    const list = await pages(`repos/${repo}/issues?state=open&per_page=100`, runner);
    const result = list.filter((item) => !item.pull_request).map(parseIssue);
    if (
      result.some((item) =>
        item.ref.repo.toLowerCase() !== repo.toLowerCase() || item.state !== "open"
      )
    ) {
      throw new Error("Invalid GitHub open issue list");
    }
    const keys = new Set(result.map((item) => issueKey(item.ref)));
    if (keys.size !== result.length) throw new Error("Duplicate GitHub issues");
    return result;
  }
  return {
    issue,
    children: (value) => links(value, "sub_issues"),
    blockers: (value) => links(value, "dependencies/blocked_by"),
    openIssues,
    async openEpics() {
      const repos = await pages("orgs/WebJamApps/repos?type=all&per_page=100", runner);
      const epics: DirectorIssue[] = [];
      for (const repo of repos) {
        if (typeof repo.has_issues !== "boolean") {
          throw new Error("Missing repository issue capability");
        }
        if (!repo.has_issues) continue;
        const name = string(repo.full_name);
        if (!name.toLowerCase().startsWith("webjamapps/")) throw new Error("Unexpected repository");
        epics.push(...(await openIssues(name)).filter((item) => item.epic));
      }
      return epics;
    },
  };
}

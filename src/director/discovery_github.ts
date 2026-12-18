import { object, readArray, runGh } from "../backlog-groom/github.ts";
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
  const fields = array(value).map(object).filter((field) => field.issue_field_name === "Priority");
  if (fields.length > 1) throw new Error("Duplicate native Priority fields");
  if (!fields.length) return null;
  const field = fields[0];
  if (field.single_select_option == null && field.value == null) return null;
  const name = object(field.single_select_option).name;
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

/** GitHub CLI reads use the caller's existing authentication; errors never include response bodies. */
export function githubDiscovery(runner: CommandRunner = runGh): DiscoverySource {
  async function issue(refValue: IssueRef): Promise<DirectorIssue> {
    const result = await runner(["api", path(refValue), "--method", "GET"]);
    if (result.code !== 0) throw new Error(`GitHub issue read failed: ${issueKey(refValue)}`);
    try {
      const parsed = parseIssue(object(JSON.parse(result.stdout)));
      if (issueKey(parsed.ref) !== issueKey(refValue)) throw new Error("Wrong issue");
      return parsed;
    } catch {
      throw new Error(`Invalid GitHub issue evidence: ${issueKey(refValue)}`);
    }
  }
  async function links(refValue: IssueRef, suffix: string): Promise<IssueRef[]> {
    return (await readArray(`${path(refValue)}/${suffix}?per_page=100`, runner)).map(ref);
  }
  async function openIssues(repo: string): Promise<DirectorIssue[]> {
    issueKey({ repo, number: 1 });
    const list = await readArray(`repos/${repo}/issues?state=open&per_page=100`, runner);
    return list.filter((item) => !item.pull_request).map(parseIssue);
  }
  return {
    issue,
    children: (value) => links(value, "sub_issues"),
    blockers: (value) => links(value, "dependencies/blocked_by"),
    openIssues,
    async openEpics() {
      const repos = await readArray("orgs/WebJamApps/repos?type=all&per_page=100", runner);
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

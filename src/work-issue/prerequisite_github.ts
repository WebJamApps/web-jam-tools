/** Read GitHub evidence without authorizing or mutating an issue or branch. */
import { object, runGh } from "../backlog-groom/github.ts";
import type { CommandRunner } from "../shared/repos.ts";
import { issueKey, type IssueRef } from "../director/discovery.ts";
import { githubDiscovery } from "../director/discovery_github.ts";
import { openPrHistory, referencesIssue } from "../director/pr_history.ts";
import { githubPullRequests } from "../director/pull_requests.ts";
import type { PrerequisitePull, PrerequisiteSource } from "./prerequisite.ts";

type Obj = Record<string, unknown>;
const isSha = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{40}$/.test(value);

function ref(row: Obj): IssueRef {
  const url = row.repository_url;
  const match = typeof url === "string"
    ? /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)$/.exec(url)
    : null;
  if (!match || !Number.isSafeInteger(row.number)) throw new Error("Invalid parent evidence");
  const result = { repo: match[1], number: row.number as number };
  issueKey(result);
  return result;
}

function checkedPages(value: unknown): Obj[] {
  if (
    !Array.isArray(value) || !value.length ||
    value.some((page) => !Array.isArray(page) || page.length > 100) ||
    value.slice(0, -1).some((page) => page.length !== 100)
  ) throw new Error("Incomplete GitHub pages");
  const rows = value.flatMap((page) => page.map(object));
  const ids = rows.map((row) => row.id);
  if (
    ids.some((id) => !Number.isSafeInteger(id) || (id as number) < 1) ||
    new Set(ids).size !== ids.length
  ) throw new Error("Malformed or duplicate GitHub page entries");
  return rows;
}

/** Construct a fresh source for each inspection; never retain a planning cache for setup. */
export function githubPrerequisites(runner: CommandRunner = runGh): PrerequisiteSource {
  const discovery = githubDiscovery(runner);
  const pr = githubPullRequests(runner);
  const history = openPrHistory(async (_command, args) => {
    const result = await runner(args);
    return { success: result.code === 0, stdout: new TextEncoder().encode(result.stdout) };
  });
  async function query(path: string): Promise<Obj> {
    const result = await runner(["api", path, "--method", "GET"]);
    if (result.code !== 0) throw new Error(`GitHub evidence unavailable: ${path}`);
    return object(JSON.parse(result.stdout));
  }
  async function pages(path: string): Promise<Obj[]> {
    const result = await runner(["api", path, "--method", "GET", "--paginate", "--slurp"]);
    if (result.code !== 0) throw new Error(`GitHub pages unavailable: ${path}`);
    return checkedPages(JSON.parse(result.stdout));
  }
  async function checkRuns(repo: string, head: string): Promise<Obj[]> {
    const path = `repos/${repo}/commits/${head}/check-runs?per_page=100`;
    const result = await runner(["api", path, "--method", "GET", "--paginate", "--slurp"]);
    if (result.code !== 0) throw new Error("Check runs unavailable");
    const raw: unknown = JSON.parse(result.stdout);
    if (!Array.isArray(raw) || !raw.length) throw new Error("Check run pages unavailable");
    const objects = raw.map(object);
    const total = objects[0].total_count;
    if (!Number.isSafeInteger(total) || (total as number) < 0) {
      throw new Error("Invalid check count");
    }
    const rows: Obj[] = [];
    for (const page of objects) {
      if (
        page.total_count !== total || !Array.isArray(page.check_runs) ||
        page.check_runs.length > 100
      ) {
        throw new Error("Incomplete check run pages");
      }
      rows.push(...page.check_runs.map(object));
    }
    const ids = rows.map((row) => row.id);
    if (
      rows.length !== total || ids.some((id) => !Number.isSafeInteger(id)) ||
      new Set(ids).size !== rows.length
    ) {
      throw new Error("Incomplete check run evidence");
    }
    return rows;
  }
  async function comparison(repo: string, base: string, head: string): Promise<Obj> {
    if (!isSha(base) || !isSha(head)) throw new Error("Invalid comparison refs");
    const value = await pr.compare(repo, base, head);
    const result = object(value);
    const merge = object(result.merge_base_commit);
    if (
      !isSha(merge.sha) ||
      !["ahead", "behind", "diverged", "identical"].includes(String(result.status))
    ) {
      throw new Error("Invalid commit comparison");
    }
    return result;
  }
  return {
    async issue(id) {
      const issue = await discovery.issue(id);
      const comments = await pages(`repos/${id.repo}/issues/${id.number}/comments?per_page=100`);
      return { ...issue, comments };
    },
    async parent(id) {
      const path = `repos/${id.repo}/issues/${id.number}/parent`;
      const result = await runner(["api", path, "--method", "GET"]);
      if (result.code !== 0) {
        try {
          if (object(JSON.parse(result.stdout)).status === "404") return null;
        } catch { /* An arbitrary failure does not establish absence. */ }
        throw new Error("Issue parent unavailable");
      }
      return ref(object(JSON.parse(result.stdout)));
    },
    children: discovery.children,
    blockers: discovery.blockers,
    async pulls(id, repository) {
      const entries = (await history.read(repository)).filter((entry) =>
        referencesIssue(entry.body, entry.repository, id)
      );
      const result: PrerequisitePull[] = [];
      for (const entry of entries) {
        const [current, detail] = await Promise.all([
          pr.read(repository, entry.number),
          query(`repos/${repository}/pulls/${entry.number}`),
        ]);
        if (
          current.state !== "open" || current.head !== entry.headSha ||
          current.headBranch !== entry.headRefName || current.baseBranch !== entry.baseRefName ||
          current.headRepository !== entry.headRepository || !current.headRepository ||
          !current.headBranch || entry.body === null || detail.body !== entry.body ||
          detail.number !== entry.number || object(detail.head).sha !== current.head
        ) throw new Error("Pull request evidence changed");
        const root = `repos/${repository}`;
        const [reviews, reviewComments, comments, checks, statuses] = await Promise.all([
          pages(`${root}/pulls/${current.number}/reviews?per_page=100`),
          pages(`${root}/pulls/${current.number}/comments?per_page=100`),
          pages(`${root}/issues/${current.number}/comments?per_page=100`),
          checkRuns(repository, current.head),
          pages(`${root}/commits/${current.head}/statuses?per_page=100`),
        ]);
        result.push({
          issue: id,
          repository,
          number: current.number,
          title: current.title,
          state: "open",
          draft: current.draft,
          owner: current.owner,
          body: entry.body,
          headRepository: current.headRepository,
          headBranch: current.headBranch,
          head: current.head,
          baseBranch: current.baseBranch,
          base: current.base,
          reviews: [{ reviews, reviewComments, comments }],
          checks: [{ checks, statuses }],
        });
      }
      return result;
    },
    remoteTip: (repo, branch) => pr.baseTip(repo, branch),
    async isAncestor(repo, ancestor, descendant) {
      if (ancestor === descendant) return true;
      const result = await comparison(repo, ancestor, descendant);
      return result.status === "ahead" && object(result.merge_base_commit).sha === ancestor;
    },
    async mergeBase(repo, first, second) {
      const result = await comparison(repo, first, second);
      return object(result.merge_base_commit).sha as string;
    },
    async hasDiff(repo, base, head) {
      const result = await comparison(repo, base, head);
      if (!Array.isArray(result.files)) throw new Error("Comparison files unavailable");
      return result.files.length > 0;
    },
  };
}

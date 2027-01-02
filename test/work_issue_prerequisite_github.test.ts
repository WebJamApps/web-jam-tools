import { assertEquals, assertRejects } from "@std/assert";
import type { CommandRunner } from "../src/shared/repos.ts";
import { githubPrerequisites } from "../src/work-issue/prerequisite_github.ts";
import { readPrerequisites } from "../src/work-issue/prerequisite.ts";

const repo = "WebJamApps/example";
const a = "a".repeat(40);
const b = "b".repeat(40);

function fixture() {
  const routes = new Map<string, unknown>();
  const issue = (number: number) => ({
    number,
    repository_url: `https://api.github.com/repos/${repo}`,
    state: "open",
    title: `Issue ${number}`,
    body: `Requirement ${number}`,
    type: null,
    issue_field_values: [],
    labels: [],
    issue_dependencies_summary: {
      total_blocked_by: number === 1 ? 1 : 0,
      blocked_by: number === 1 ? 1 : 0,
    },
  });
  for (const n of [1, 2]) {
    const path = `repos/${repo}/issues/${n}`;
    routes.set(path, issue(n));
    routes.set(`${path}/comments?per_page=100`, [[]]);
    routes.set(`${path}/dependencies/blocked_by?per_page=100`, [n === 1 ? [issue(2)] : []]);
  }
  const pull = {
    number: 20,
    state: "open",
    draft: true,
    merged_at: null,
    body: "Closes #2",
    title: "Prerequisite",
    user: { login: "worker" },
    head: { sha: b, ref: "topic/2", repo: { full_name: repo } },
    base: { sha: a, ref: "dev", repo: { full_name: repo } },
  };
  const root = `repos/${repo}`;
  routes.set(`${root}/pulls?state=open&per_page=100`, [[pull]]);
  routes.set(`${root}/pulls/20`, pull);
  routes.set(`${root}/pulls/20/reviews?per_page=100`, [[]]);
  routes.set(`${root}/pulls/20/comments?per_page=100`, [[]]);
  routes.set(`${root}/issues/20/comments?per_page=100`, [[]]);
  routes.set(`${root}/commits/${b}/check-runs?per_page=100`, [{
    total_count: 1,
    check_runs: [{ id: 8, conclusion: "success" }],
  }]);
  routes.set(`${root}/commits/${b}/statuses?per_page=100`, [[]]);
  routes.set(`${root}/commits/dev`, { sha: a });
  routes.set(`${root}/commits/topic%2F2`, { sha: b });
  routes.set(`${root}/compare/${a}...${b}`, {
    status: "ahead",
    merge_base_commit: { sha: a },
    files: [{ filename: "x.ts" }],
  });
  const runner: CommandRunner = (args) => {
    const path = args.find((arg) => arg.startsWith("repos/"));
    if (path?.endsWith("/parent")) {
      return Promise.resolve({ code: 1, stdout: '{"status":"404"}', stderr: "" });
    }
    return Promise.resolve(
      routes.has(path ?? "")
        ? { code: 0, stdout: JSON.stringify(routes.get(path!)), stderr: "" }
        : { code: 1, stdout: "", stderr: "unavailable" },
    );
  };
  return { routes, runner };
}

Deno.test("live adapter gathers paginated graph, draft, review, checks and comparison", async () => {
  const f = fixture();
  const evidence = await readPrerequisites(githubPrerequisites(f.runner), { repo, number: 1 });
  assertEquals(evidence.candidate?.head, b);
  assertEquals(evidence.pulls[0].checks, [{
    checks: [{ id: 8, conclusion: "success" }],
    statuses: [],
  }]);
});

Deno.test("live adapter rejects inconsistent dependency counts and incomplete check pages", async () => {
  const f = fixture();
  f.routes.set(`repos/${repo}/issues/1/dependencies/blocked_by?per_page=100`, [[]]);
  await assertRejects(() => readPrerequisites(githubPrerequisites(f.runner), { repo, number: 1 }));
  const g = fixture();
  g.routes.set(`repos/${repo}/commits/${b}/check-runs?per_page=100`, [{
    total_count: 2,
    check_runs: [{ id: 8 }],
  }]);
  await assertRejects(
    () => readPrerequisites(githubPrerequisites(g.runner), { repo, number: 1 }),
    Error,
    "Incomplete check run",
  );
  const h = fixture();
  h.routes.set(`repos/${repo}/pulls/20/reviews?per_page=100`, [[{ id: 1 }, { id: 1 }]]);
  await assertRejects(
    () => readPrerequisites(githubPrerequisites(h.runner), { repo, number: 1 }),
    Error,
    "duplicate GitHub page",
  );
});

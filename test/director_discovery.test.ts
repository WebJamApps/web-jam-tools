import { assertEquals, assertRejects } from "@std/assert";
import {
  type DirectorIssue,
  discover,
  type DiscoverySource,
  issueKey,
  type IssueRef,
  resolveEpic,
} from "../src/director/discovery.ts";
import { githubDiscovery } from "../src/director/discovery_github.ts";
import type { CommandRunner } from "../src/shared/repos.ts";

const a = (number: number): IssueRef => ({ repo: "WebJamApps/a", number });
const b = (number: number): IssueRef => ({ repo: "WebJamApps/b", number });
function issue(ref: IssueRef, extra: Partial<DirectorIssue> = {}): DirectorIssue {
  return {
    ref,
    title: `Issue ${ref.number}`,
    body: "",
    state: "open",
    epic: false,
    priority: null,
    labels: [],
    ...extra,
  };
}
function fixture(
  items: DirectorIssue[],
  children: Record<string, IssueRef[]> = {},
  blockers: Record<string, IssueRef[]> = {},
): DiscoverySource {
  return {
    issue: (ref) => {
      const found = items.find((item) => issueKey(item.ref) === issueKey(ref));
      if (!found) return Promise.reject(new Error("inaccessible"));
      return Promise.resolve(found);
    },
    children: (ref) => Promise.resolve(children[issueKey(ref)] ?? []),
    blockers: (ref) => Promise.resolve(blockers[issueKey(ref)] ?? []),
    openIssues: (repo) =>
      Promise.resolve(items.filter((item) => item.ref.repo === repo && item.state === "open")),
    openEpics: () => Promise.resolve(items.filter((item) => item.epic && item.state === "open")),
  };
}
const yes = () => Promise.resolve(true);

Deno.test("scope resolution refuses zero and multiple matches", async () => {
  const source = fixture([issue(a(1), { epic: true }), issue(b(1), { epic: true })]);
  assertEquals((await resolveEpic(source, () => Promise.resolve(false))).kind, "none");
  assertEquals((await resolveEpic(source, yes)).kind, "ambiguous");
  const result = await resolveEpic(
    source,
    (value) => Promise.resolve(value.ref.repo.endsWith("/a")),
  );
  assertEquals(result.kind, "one");
  await assertRejects(() =>
    resolveEpic(source, () => Promise.reject(new Error("design unreadable")))
  );
});

Deno.test("nested Epics and shared cross-repository prerequisites are tracked once", async () => {
  const items = [
    issue(a(1), { epic: true }),
    issue(a(2), { epic: true }),
    issue(a(3)),
    issue(a(4)),
    issue(b(3)),
  ];
  const source = fixture(items, { [issueKey(a(1))]: [a(2), a(4)], [issueKey(a(2))]: [a(3)] }, {
    [issueKey(a(3))]: [b(3)],
    [issueKey(a(4))]: [b(3)],
  });
  const result = await discover(source, { kind: "epic", ref: a(1) }, yes, yes);
  assertEquals(result.issues.length, 5);
  assertEquals(result.dependencies.length, 2);
  assertEquals(result.dependencyClear.map((item) => item.ref), [b(3)]);
  assertEquals(result.selectedComplete, false);
  await assertRejects(
    () => discover(source, { kind: "epic", ref: a(1) }, () => Promise.resolve(false), yes),
    Error,
    "requirements",
  );
  await assertRejects(
    () => discover(source, { kind: "epic", ref: a(3) }, yes, yes),
    Error,
    "not an Epic",
  );
});

Deno.test("cycles, unreadable prerequisites and closed-work verification fail safely", async () => {
  const source = fixture([issue(a(1), { priority: "Urgent" }), issue(b(1))], {}, {
    [issueKey(a(1))]: [b(1)],
    [issueKey(b(1))]: [a(1)],
  });
  const result = await discover(source, { kind: "urgent", repo: "WebJamApps/a" }, yes, yes);
  assertEquals(result.cycles.length, 1);
  assertEquals(result.dependencyClear, []);
  await assertRejects(
    () =>
      discover(
        fixture([issue(a(1), { priority: "Urgent" })], {}, { [issueKey(a(1))]: [b(1)] }),
        { kind: "urgent", repo: "WebJamApps/a" },
        yes,
        yes,
      ),
    Error,
    "inaccessible",
  );
  const closed = fixture([issue(a(1), { epic: true }), issue(a(2), { state: "closed" })], {
    [issueKey(a(1))]: [a(2)],
  });
  const incomplete = await discover(
    closed,
    { kind: "epic", ref: a(1) },
    yes,
    () => Promise.resolve(false),
  );
  assertEquals(incomplete.selectedComplete, false);
  assertEquals(incomplete.unverified.length, 1);
  assertEquals(
    (await discover(closed, { kind: "epic", ref: a(1) }, yes, yes)).selectedComplete,
    true,
  );
});

Deno.test("urgent refresh sees newly promoted work and removes closed work", async () => {
  const items = [issue(a(1), { priority: "Urgent" }), issue(a(2), { priority: "Low" })];
  const source = fixture(items);
  assertEquals(
    (await discover(source, { kind: "urgent", repo: "WebJamApps/a" }, yes, yes)).selected.map((i) =>
      i.ref
    ),
    [a(1)],
  );
  items[0].state = "closed";
  items[1].priority = "Urgent";
  assertEquals(
    (await discover(source, { kind: "urgent", repo: "WebJamApps/a" }, yes, yes)).selected.map((i) =>
      i.ref
    ),
    [a(2)],
  );
});

Deno.test("filtered urgent discovery refreshes matches and follows different-label blockers", async () => {
  const items = [
    issue(a(1), { priority: "Urgent", labels: ["Terra"] }),
    issue(a(2), { priority: "Urgent", labels: ["Neon"] }),
    issue(a(3), { priority: "Low", labels: ["Terra"] }),
    issue(b(1), { labels: ["Neon"] }),
  ];
  const source = fixture(items, {}, { [issueKey(a(1))]: [b(1)] });
  const scope = { kind: "urgent" as const, repo: "WebJamApps/a", label: "Terra" };
  const first = await discover(source, scope, yes, yes);
  assertEquals(first.selected.map((i) => i.ref), [a(1)]);
  assertEquals(first.dependencyClear.map((i) => i.ref), [b(1)]);
  items[0].labels = ["Neon"];
  items[2].priority = "Urgent";
  const refreshed = await discover(source, scope, yes, yes);
  assertEquals(refreshed.selected.map((i) => i.ref), [a(3)]);
  assertEquals(refreshed.dependencyClear.map((i) => i.ref), [a(3)]);
});

Deno.test("matching filtered Epic stays held without expanding children", async () => {
  const source = fixture([
    issue(a(1), { epic: true, priority: "Urgent", labels: ["Terra"] }),
    issue(a(2), { labels: ["Neon"] }),
  ], { [issueKey(a(1))]: [a(2)] });
  const result = await discover(
    source,
    { kind: "urgent", repo: "WebJamApps/a", label: "Terra" },
    yes,
    yes,
  );
  assertEquals(result.heldEpics?.map((i) => i.ref), [a(1)]);
  assertEquals(result.children, []);
  assertEquals(result.selectedComplete, false);
});

function raw(refValue: IssueRef): Record<string, unknown> {
  return {
    number: refValue.number,
    repository_url: `https://api.github.com/repos/${refValue.repo}`,
    state: "open",
    title: "Task",
    body: "",
    type: null,
    labels: [],
    issue_field_values: [],
    sub_issues_summary: { total: 0 },
    issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 0 },
  };
}
Deno.test("GitHub adapter uses paginated native evidence and rejects failed or incomplete reads", async () => {
  const calls: string[][] = [];
  const runner: CommandRunner = (args) => {
    calls.push(args);
    const body = args[1].includes("sub_issues")
      ? [[raw(a(2))], [raw(b(2))]]
      : { ...raw(a(1)), sub_issues_summary: { total: 2 } };
    return Promise.resolve({ code: 0, stdout: JSON.stringify(body), stderr: "" });
  };
  const source = githubDiscovery(runner);
  assertEquals(await source.children(a(1)), [a(2), b(2)]);
  assertEquals(calls[1].includes("--paginate"), true);
  assertEquals((await source.issue(a(1))).ref, a(1));
  const failed = githubDiscovery(() => Promise.resolve({ code: 1, stdout: "", stderr: "private" }));
  await assertRejects(() => failed.blockers(a(1)), Error, "GitHub issue read failed");
  const malformed = githubDiscovery(() =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify({ ...raw(a(1)), issue_field_values: undefined }),
      stderr: "",
    })
  );
  await assertRejects(() => malformed.issue(a(1)), Error, "Invalid GitHub issue evidence");
});

Deno.test("Epic prerequisites expose only their children and parent blockers gate descendants", async () => {
  const items = [
    issue(a(1), { priority: "Urgent" }),
    issue(b(1), { epic: true }),
    issue(b(2)),
    issue(b(3)),
    issue(b(4)),
  ];
  const source = fixture(items, { [issueKey(b(1))]: [b(2), b(3)] }, {
    [issueKey(a(1))]: [b(1)],
    [issueKey(b(1))]: [b(4)],
  });
  const result = await discover(source, { kind: "urgent", repo: "WebJamApps/a" }, yes, yes);
  assertEquals(result.dependencyClear.map((i) => i.ref), [b(4)]);
  assertEquals(result.children.map((edge) => edge.child), [b(2), b(3)]);
  const unblocked = fixture(items, { [issueKey(b(1))]: [b(2), b(3)] }, {
    [issueKey(a(1))]: [b(1)],
  });
  const next = await discover(unblocked, { kind: "urgent", repo: "WebJamApps/a" }, yes, yes);
  assertEquals(next.dependencyClear.map((i) => i.ref), [b(2), b(3)]);
});

Deno.test("native pagination and summary counts refuse truncated and conflicting evidence", async () => {
  const base = raw(a(1));
  const runner = (response: unknown, parent = base): CommandRunner => (args) =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify(args.includes("--slurp") ? response : parent),
      stderr: "",
    });
  await assertRejects(() => githubDiscovery(runner([])).children(a(1)), Error, "paginated");
  assertEquals(await githubDiscovery(runner([[]])).children(a(1)), []);
  const missingChild = { ...base, sub_issues_summary: { total: 2 } };
  await assertRejects(
    () => githubDiscovery(runner([[raw(a(2))]], missingChild)).children(a(1)),
    Error,
    "Incomplete",
  );
  const hiddenBlocker = {
    ...base,
    issue_dependencies_summary: { blocked_by: 1, total_blocked_by: 1 },
  };
  await assertRejects(
    () => githubDiscovery(runner([[]], hiddenBlocker)).blockers(a(1)),
    Error,
    "Incomplete",
  );
  await assertRejects(
    () => githubDiscovery(runner([[raw(a(2))], [raw(a(2))]])).children(a(1)),
    Error,
    "inconsistent",
  );
  const missingFieldName = { ...base, issue_field_values: [{ value: 1 }] };
  await assertRejects(
    () => githubDiscovery(runner([[]], missingFieldName)).issue(a(1)),
    Error,
    "Invalid GitHub issue",
  );
  await assertRejects(
    () => githubDiscovery(runner([[]])).issue({ repo: "../..", number: 1 }),
    Error,
    "Invalid issue reference",
  );
  const duplicate = githubDiscovery(runner([[raw(a(2))], [{ ...raw(a(2)), title: "different" }]]));
  await assertRejects(() => duplicate.openIssues("WebJamApps/a"), Error, "Duplicate");
});

Deno.test("selected parent Epic blockers gate all nested descendants", async () => {
  const items = [
    issue(a(1), { epic: true }),
    issue(a(2), { epic: true }),
    issue(a(3)),
    issue(b(4)),
  ];
  const source = fixture(items, { [issueKey(a(1))]: [a(2)], [issueKey(a(2))]: [a(3)] }, {
    [issueKey(a(1))]: [b(4)],
  });
  const result = await discover(source, { kind: "epic", ref: a(1) }, yes, yes);
  assertEquals(result.dependencyClear.map((item) => item.ref), [b(4)]);
  const hierarchyLoop = fixture(items, { [issueKey(a(1))]: [a(2)], [issueKey(a(2))]: [a(1)] });
  await assertRejects(
    () => discover(hierarchyLoop, { kind: "epic", ref: a(1) }, yes, yes),
    Error,
    "Cyclic Epic hierarchy",
  );
});

Deno.test("missing relationship counts cannot establish empty prerequisites", async () => {
  const parent = { ...raw(a(1)), issue_dependencies_summary: null };
  const source = githubDiscovery((args) =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify(args.includes("--slurp") ? [[]] : parent),
      stderr: "",
    })
  );
  await assertRejects(() => source.blockers(a(1)), Error, "Missing issue_dependencies_summary");
});

Deno.test("closed native blockers do not prevent readiness after merge", async () => {
  const parent = {
    ...raw(a(1)),
    issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 1 },
  };
  const closed = { ...raw(b(1)), state: "closed" };
  const runner: CommandRunner = (args) => {
    const value = args.includes("--slurp") ? [[closed]] : args[1].includes("/b/") ? closed : parent;
    return Promise.resolve({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  };
  const github = githubDiscovery(runner);
  assertEquals(await github.blockers(a(1)), [b(1)]);
  const source: DiscoverySource = {
    ...github,
    openIssues: () => Promise.resolve([issue(a(1), { priority: "Urgent" })]),
  };
  const result = await discover(source, { kind: "urgent", repo: "WebJamApps/a" }, yes, yes);
  assertEquals(result.dependencyClear.map((item) => item.ref), [a(1)]);
  const mismatch = githubDiscovery((args) =>
    Promise.resolve({
      code: 0,
      stdout: JSON.stringify(
        args.includes("--slurp")
          ? [[closed]]
          : { ...parent, issue_dependencies_summary: { blocked_by: 1, total_blocked_by: 1 } },
      ),
      stderr: "",
    })
  );
  await assertRejects(() => mismatch.blockers(a(1)), Error, "inconsistent");
});

Deno.test("cycles crossing Epic hierarchy are reported without hiding independent work", async () => {
  const items = [issue(a(1), { epic: true }), issue(a(2)), issue(b(1)), issue(b(2))];
  const hierarchy = { [issueKey(a(1))]: [a(2)] };
  const source = fixture(items, hierarchy, {
    [issueKey(a(1))]: [b(1), b(2)],
    [issueKey(b(1))]: [a(2)],
  });
  const result = await discover(source, { kind: "epic", ref: a(1) }, yes, yes);
  assertEquals(result.dependencyClear.map((i) => i.ref), [b(2)]);
  assertEquals(
    result.cycles.some((cycle) =>
      cycle.some((ref) => issueKey(ref) === issueKey(a(2))) &&
      cycle.some((ref) => issueKey(ref) === issueKey(b(1)))
    ),
    true,
  );
  const selfWait = fixture(items, hierarchy, { [issueKey(a(2))]: [a(1)] });
  const loop = await discover(selfWait, { kind: "epic", ref: a(1) }, yes, yes);
  assertEquals(
    loop.cycles.some((cycle) =>
      cycle.some((ref) => issueKey(ref) === issueKey(a(1))) &&
      cycle.some((ref) => issueKey(ref) === issueKey(a(2)))
    ),
    true,
  );
  const normal = await discover(fixture(items, hierarchy), { kind: "epic", ref: a(1) }, yes, yes);
  assertEquals(normal.cycles, []);
  assertEquals(normal.dependencyClear.map((i) => i.ref), [a(2)]);
});

Deno.test("Priority requires complete and consistent selected option evidence", async () => {
  const read = (field: Record<string, unknown>) => {
    const value = {
      ...raw(a(1)),
      issue_field_values: [{ issue_field_name: "Priority", ...field }],
    };
    return githubDiscovery(() =>
      Promise.resolve({ code: 0, stdout: JSON.stringify(value), stderr: "" })
    ).issue(a(1));
  };
  await assertRejects(() => read({}), Error, "Invalid GitHub issue");
  await assertRejects(
    () => read({ value: 2, single_select_option: { id: 1, name: "Low" } }),
    Error,
    "Invalid GitHub issue",
  );
  assertEquals((await read({ value: null, single_select_option: null })).priority, null);
  assertEquals(
    (await read({ value: 1, single_select_option: { id: 1, name: "Low" } })).priority,
    "Low",
  );
  assertEquals(
    (await read({ value: 2, single_select_option: { id: 2, name: "Urgent" } })).priority,
    "Urgent",
  );
});

import { assertEquals, assertRejects } from "@std/assert";
import {
  prerequisiteFingerprint,
  type PrerequisiteIssue,
  type PrerequisitePull,
  type PrerequisiteSource,
  readPrerequisites,
} from "../src/work-issue/prerequisite.ts";
import { issueKey, type IssueRef } from "../src/director/discovery.ts";

const repo = "WebJamApps/example";
const ref = (number: number): IssueRef => ({ repo, number });
const commit = (digit: string) => digit.repeat(40);

function fixture() {
  const issues = new Map<number, PrerequisiteIssue>();
  for (const n of [1, 2, 3, 4]) {
    issues.set(n, {
      ref: ref(n),
      state: "open",
      epic: n === 4,
      title: `Issue ${n}`,
      body: `Requirements ${n}`,
      labels: [],
      comments: [],
    });
  }
  const blockers = new Map<number, IssueRef[]>([[1, [ref(2)]]]);
  const children = new Map<number, IssueRef[]>([[4, [ref(1)]]]);
  const parents = new Map<number, IssueRef>();
  const pulls = new Map<number, PrerequisitePull[]>([[2, [{
    issue: ref(2),
    repository: repo,
    number: 20,
    state: "open",
    draft: true,
    owner: "worker",
    body: "Closes #2",
    headRepository: repo,
    headBranch: "topic/2",
    head: commit("2"),
    baseBranch: "dev",
    base: commit("a"),
    reviews: [],
    checks: [{ name: "tests", status: "passed" }],
  }]]]);
  const tips = new Map([["dev", commit("a")], ["topic/2", commit("2")]]);
  const ancestry = new Set([
    `${commit("a")}:${commit("2")}`,
    `${commit("2")}:${commit("2")}`,
    `${commit("a")}:${commit("a")}`,
  ]);
  const source: PrerequisiteSource = {
    issue: (id) => {
      const issue = issues.get(id.number);
      if (!issue || issueKey(issue.ref) !== issueKey(id)) {
        return Promise.reject(new Error("missing issue"));
      }
      return Promise.resolve(structuredClone(issue));
    },
    parent: (id) => Promise.resolve(parents.get(id.number) ?? null),
    children: (id) => Promise.resolve(children.get(id.number) ?? []),
    blockers: (id) => Promise.resolve(blockers.get(id.number) ?? []),
    pulls: (id) => Promise.resolve(structuredClone(pulls.get(id.number) ?? [])),
    remoteTip: (_repo, name) => Promise.resolve(tips.get(name) ?? ""),
    isAncestor: (_repo, a, b) => Promise.resolve(ancestry.has(`${a}:${b}`)),
    mergeBase: () => Promise.resolve(commit("a")),
    hasDiff: () => Promise.resolve(true),
  };
  return { source, issues, blockers, children, parents, pulls, tips, ancestry };
}

Deno.test("published draft is a candidate and changed checks invalidate evidence", async () => {
  const f = fixture();
  const first = await readPrerequisites(f.source, ref(1));
  assertEquals(first.candidate?.head, commit("2"));
  const before = await prerequisiteFingerprint(first);
  f.pulls.get(2)![0].checks = [{ name: "tests", status: "failed" }];
  const after = await prerequisiteFingerprint(await readPrerequisites(f.source, ref(1)));
  assertEquals(before === after, false);
});

Deno.test("dev may advance independently while the published comparison stays valid", async () => {
  const f = fixture();
  f.tips.set("dev", commit("b"));
  f.ancestry.add(`${commit("a")}:${commit("b")}`);
  const evidence = await readPrerequisites(f.source, ref(1));
  assertEquals(evidence.comparisons[0].mergeBase, commit("a"));
  assertEquals(evidence.candidate?.head, commit("2"));
});

Deno.test("one published pull request may supply two prerequisites", async () => {
  const f = fixture();
  f.blockers.set(1, [ref(2), ref(3)]);
  f.pulls.set(3, [{ ...f.pulls.get(2)![0], issue: ref(3) }]);
  const evidence = await readPrerequisites(f.source, ref(1));
  assertEquals(evidence.pulls.length, 2);
  assertEquals(evidence.candidate?.head, commit("2"));
  f.pulls.get(3)![0].owner = "different";
  await assertRejects(() => readPrerequisites(f.source, ref(1)), Error, "Ambiguous");
});

Deno.test("inherited prerequisites are included and inconsistent parentage is refused", async () => {
  const f = fixture();
  f.blockers.delete(1);
  f.blockers.set(4, [ref(2)]);
  f.parents.set(1, ref(4));
  const evidence = await readPrerequisites(f.source, ref(1));
  assertEquals(evidence.edges[0].inheritedFrom, ref(4));
  f.children.set(4, []);
  await assertRejects(() => readPrerequisites(f.source, ref(1)), Error, "parentage");
});

Deno.test("an ordinary transitive prerequisite inherits its Epic's blockers", async () => {
  const f = fixture();
  f.parents.set(2, ref(4));
  f.children.set(4, [ref(2)]);
  f.blockers.set(4, [ref(3)]);
  f.pulls.set(3, [{
    ...f.pulls.get(2)![0],
    issue: ref(3),
    number: 30,
    headBranch: "topic/3",
    head: commit("3"),
  }]);
  f.pulls.get(2)![0].baseBranch = "topic/3";
  f.pulls.get(2)![0].base = commit("3");
  f.tips.set("topic/3", commit("3"));
  f.ancestry.add(`${commit("a")}:${commit("3")}`);
  f.ancestry.add(`${commit("3")}:${commit("2")}`);
  f.ancestry.add(`${commit("3")}:${commit("3")}`);
  const evidence = await readPrerequisites(f.source, ref(1));
  assertEquals(
    evidence.edges.some((edge) =>
      edge.issue.number === 2 && edge.blockedBy.number === 3 && edge.inheritedFrom?.number === 4
    ),
    true,
  );
  assertEquals(evidence.candidate?.head, commit("2"));
});

Deno.test("unverified heads, forks, unrelated targets and cycles are held", async () => {
  for (
    const mutation of [
      (f: ReturnType<typeof fixture>) => f.tips.set("topic/2", commit("3")),
      (f: ReturnType<typeof fixture>) => f.pulls.get(2)![0].headRepository = "Other/example",
      (f: ReturnType<typeof fixture>) => f.pulls.get(2)![0].baseBranch = "main",
      (f: ReturnType<typeof fixture>) => f.pulls.get(2)![0].baseBranch = "unrelated",
      (f: ReturnType<typeof fixture>) => f.blockers.set(2, [ref(1)]),
    ]
  ) {
    const f = fixture();
    mutation(f);
    await assertRejects(() => readPrerequisites(f.source, ref(1)));
  }
});

Deno.test("open Epic without open children cannot supply a branch", async () => {
  const f = fixture();
  f.blockers.set(1, [ref(4)]);
  f.children.set(4, [ref(3)]);
  f.issues.get(3)!.state = "closed";
  await assertRejects(() => readPrerequisites(f.source, ref(1)), Error, "no open children");
});

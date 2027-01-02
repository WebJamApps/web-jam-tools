import { assertEquals, assertRejects } from "@std/assert";
import {
  prerequisiteFingerprint,
  type PrerequisiteIssue,
  type PrerequisitePull,
  type PrerequisiteSource,
  readPrerequisites,
} from "../src/work-issue/prerequisite.ts";
import { issueKey, type IssueRef } from "../src/director/discovery.ts";
import { validateJudgment } from "../src/work-issue/assessment.ts";
import { consumeAssessment, saveAssessment } from "../src/work-issue/assessment_store.ts";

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
    title: "Parent pull request",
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

Deno.test("assessment must cover every input and independent external conditions", async () => {
  const f = fixture();
  const evidence = await readPrerequisites(f.source, ref(1));
  const judgment = {
    fingerprint: await prerequisiteFingerprint(evidence),
    inputs: [{
      prerequisite: ref(2),
      requirement: "Published function",
      source: "src/function.ts",
      commit: commit("2"),
      reviewEffect: "No relevant findings",
      reason: "Function implements the needed contract",
      satisfied: true,
    }],
    external: [
      { issue: ref(1), reason: "No unmet external action", clear: true },
      { issue: ref(2), reason: "No unmet external action", clear: true },
    ],
  };
  await validateJudgment(evidence, judgment, () => Promise.resolve(true));
  await assertRejects(
    () => validateJudgment(evidence, { ...judgment, inputs: [] }, () => Promise.resolve(true)),
    Error,
    "lacks a behavioral judgment",
  );
  await assertRejects(
    () =>
      validateJudgment(evidence, {
        ...judgment,
        external: [{ issue: ref(1), reason: "Credential missing", clear: false }],
      }, () => Promise.resolve(true)),
    Error,
    "External conditions",
  );
  await assertRejects(
    () => validateJudgment(evidence, judgment, () => Promise.resolve(false)),
    Error,
    "verified behavioral evidence",
  );
  evidence.target.body += " changed";
  await assertRejects(
    () => validateJudgment(evidence, judgment, () => Promise.resolve(true)),
    Error,
    "stale",
  );
});

Deno.test("cross-repository contracts require evidence on the target checkout", async () => {
  const f = fixture();
  const other = { repo: "WebJamApps/service", number: 9 };
  f.blockers.set(1, [other]);
  const source: PrerequisiteSource = {
    ...f.source,
    issue: (id) =>
      id.repo === other.repo
        ? Promise.resolve({
          ref: other,
          state: "open",
          epic: false,
          title: "Contract",
          body: "Provide contract",
          labels: [],
          comments: [],
        })
        : f.source.issue(id),
    pulls: (id, repository) =>
      id.repo === other.repo ? Promise.resolve([]) : f.source.pulls(id, repository),
  };
  const evidence = await readPrerequisites(source, ref(1));
  assertEquals(evidence.candidate, null);
  assertEquals(evidence.crossRepository[0].issue.ref, other);
  const judgment = {
    fingerprint: await prerequisiteFingerprint(evidence),
    inputs: [{
      prerequisite: other,
      requirement: "Available contract",
      source: "test/contract.ts",
      commit: commit("a"),
      reviewEffect: "No relevant findings",
      reason: "Target test exercises the deployed contract",
      satisfied: true,
    }],
    external: [{ issue: ref(1), reason: "No external action", clear: true }, {
      issue: other,
      reason: "Deployment verified",
      clear: true,
    }],
  };
  await validateJudgment(evidence, judgment, () => Promise.resolve(true));
  judgment.inputs[0].commit = commit("2");
  await assertRejects(
    () => validateJudgment(evidence, judgment, () => Promise.resolve(true)),
    Error,
    "verified behavioral evidence",
  );
});

Deno.test("a cross-repository issue can have its work in the target repository", async () => {
  const f = fixture();
  const other = { repo: "WebJamApps/specs", number: 9 };
  f.blockers.set(1, [other]);
  const source: PrerequisiteSource = {
    ...f.source,
    issue: (id) =>
      id.repo === other.repo
        ? Promise.resolve({
          ref: other,
          state: "open",
          epic: false,
          title: "Required work",
          body: "Implement in target",
          labels: [],
          comments: [],
        })
        : f.source.issue(id),
    pulls: (id, repository) =>
      id.repo === other.repo && repository === repo
        ? Promise.resolve([{ ...f.pulls.get(2)![0], issue: other }])
        : f.source.pulls(id, repository),
  };
  const evidence = await readPrerequisites(source, ref(1));
  assertEquals(evidence.repository, repo);
  assertEquals(evidence.candidate?.head, commit("2"));
  assertEquals(evidence.crossRepository, []);
});

Deno.test("source issue and target checkout remain distinct", async () => {
  const f = fixture();
  const target = { repo: "WebJamApps/specs", number: 21 };
  const upstream = { repo: "WebJamApps/specs", number: 22 };
  const source: PrerequisiteSource = {
    ...f.source,
    issue: (id) =>
      Promise.resolve({
        ref: id,
        state: "open",
        epic: false,
        title: `Issue ${id.number}`,
        body: "Requirements",
        labels: [],
        comments: [],
      }),
    blockers: (id) => Promise.resolve(id.number === target.number ? [upstream] : []),
    pulls: (id, repository) =>
      Promise.resolve(
        id.number === upstream.number && repository === repo
          ? [{ ...f.pulls.get(2)![0], issue: upstream }]
          : [],
      ),
  };
  const evidence = await readPrerequisites(source, target, repo);
  assertEquals(evidence.target.ref, target);
  assertEquals(evidence.repository, repo);
  assertEquals(evidence.candidate?.head, commit("2"));
});

Deno.test("assessment is session-bound, stale-safe and consumed by at most one setup", async () => {
  const home = await Deno.makeTempDir({ prefix: "prerequisite-assessment-" });
  try {
    const f = fixture();
    const evidence = await readPrerequisites(f.source, ref(1));
    const judgment = {
      fingerprint: await prerequisiteFingerprint(evidence),
      inputs: [{
        prerequisite: ref(2),
        requirement: "Published function",
        source: "src/function.ts",
        commit: commit("2"),
        reviewEffect: "No relevant findings",
        reason: "Function supplies contract",
        satisfied: true,
      }],
      external: [
        { issue: ref(1), reason: "No external action", clear: true },
        { issue: ref(2), reason: "No external action", clear: true },
      ],
    };
    const verify = () => Promise.resolve(true);
    const id = await saveAssessment(home, "session-one", evidence, judgment, verify);
    let writes = 0;
    const consume = (session: string, read = () => Promise.resolve(evidence)) =>
      consumeAssessment(home, session, id, issueKey(ref(1)), read, verify, () => {
        writes++;
        return Promise.resolve("started");
      });
    await assertRejects(() => consume("session-other"));
    const changed = structuredClone(evidence);
    changed.target.body += " changed";
    await assertRejects(
      () => consume("session-one", () => Promise.resolve(changed)),
      Error,
      "changed",
    );
    const raced = await Promise.allSettled([consume("session-one"), consume("session-one")]);
    assertEquals(raced.filter((result) => result.status === "fulfilled").length, 1);
    assertEquals(writes, 1);
    await assertRejects(() => consume("session-one"), Error, "consumed");
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

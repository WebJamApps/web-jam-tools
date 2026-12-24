// web-jam-tools#2400: the one check that remembers a pull request's source branch for every step.
import { assertEquals, assertRejects } from "@std/assert";
import { evidenceChanged } from "../src/director/branch_target.ts";
import {
  ConfirmedSource,
  keepSourceBranches,
  listedSourceFor,
} from "../src/director/confirmed_source.ts";
import { consumedCheckouts } from "../src/director/consumed_checkout.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import type { AssignmentStatus, RunRecord } from "../src/director/record.ts";

const repository = "WebJamApps/web-jam-tools", UNREADABLE = [undefined, null, "", "a..b", 42];

Deno.test("only a readable saved name establishes the branch, and two different ones never do", () => {
  for (const unreadable of UNREADABLE) {
    const saved = new ConfirmedSource(unreadable, "feature", undefined, "feature");
    assertEquals([saved.branch, saved.conflicts], ["feature", false]);
    assertEquals(saved.confirms("feature"), true);
    // An answer never confirms a branch that it does not name, whether one is known or not.
    for (const source of [saved, new ConfirmedSource(unreadable)]) {
      const known = source.branch;
      assertEquals([source.confirms(unreadable), source.branch], [false, known]);
    }
  }
  assertEquals(new ConfirmedSource("feature").confirms("renamed"), false);
  const conflicting = new ConfirmedSource("feature", "renamed");
  assertEquals([conflicting.branch, conflicting.conflicts], [undefined, true]);
  for (const name of ["feature", "renamed", "other"]) {
    assertEquals(conflicting.confirms(name), false);
  }
});

Deno.test("the first readable answer names an unknown branch for every later one", () => {
  const source = new ConfirmedSource(undefined);
  assertEquals(source.confirms("a..b"), false);
  assertEquals(source.confirms("feature"), true);
  assertEquals([source.confirms("renamed"), source.branch], [false, "feature"]);
});

Deno.test("reading again for a missing branch keeps what the first answer showed", async () => {
  const pr: PullRequest = {
    repository,
    number: 7,
    title: "PR",
    state: "open",
    draft: false,
    owner: "author",
    headRepository: repository,
    headBranch: "feature",
    head: "a".repeat(40),
    base: "b".repeat(40),
    baseBranch: "dev",
  };
  const read = async (...answers: Partial<PullRequest>[]) => {
    let reads = 0;
    const result = await new ConfirmedSource("feature").read(
      {
        open: () => Promise.reject(new Error("unused")),
        read: () => Promise.resolve({ ...pr, ...answers[reads++] }),
        baseTip: () => Promise.reject(new Error("unused")),
      },
      repository,
      7,
    );
    assertEquals(reads, answers.length);
    return result;
  };
  // A readable name ends the reading, also when it is another one. The caller judges it.
  assertEquals((await read({ headBranch: "renamed" })).headBranch, "renamed");
  for (const headBranch of [undefined, "a..b"]) {
    assertEquals(await read({ headBranch }, {}), pr);
    // The title and the reported base may change without moving what is worked on.
    assertEquals(await read({ headBranch, title: "Old", base: "c".repeat(40) }, {}), pr);
    assertEquals((await read({ headBranch }, { headBranch })).headBranch, headBranch);
    for (
      const moved of [
        { head: "d".repeat(40) },
        { state: "closed" as const },
        { draft: true },
        { baseBranch: "main" },
        { headRepository: "other/project" },
        { headRepository: null },
        { number: 8 },
        { repository: "WebJamApps/other" },
      ]
    ) {
      const error = await assertRejects(
        () => read({ headBranch, ...moved }, {}),
        Error,
        "changed",
        JSON.stringify(moved),
      );
      // A new read can settle it, so the pull request is not blocked for good.
      assertEquals(evidenceChanged(error), true);
    }
  }
});

/** A running repair and its checkout, with only the fields that the kept names depend on. */
const repairRun = (names: {
  listed?: string;
  claim?: string;
  action?: string;
  verified?: string;
  status?: AssignmentStatus;
  digest?: string;
}): RunRecord => {
  const path = "/tmp/fix-pr-7";
  const refs = { head: "a".repeat(40), baseBranch: "dev", baseTip: "b".repeat(40) };
  return {
    pullRequests: [{ pullRequest: { repository, number: 7, headBranch: names.listed } }],
    repairCheckouts: [{
      ...refs,
      repository,
      number: 7,
      path,
      status: "consumed",
      digest: names.digest ?? "d",
      headBranch: names.claim,
    }],
    assignments: [{
      key: `${repository}#7`,
      repository: repository.toUpperCase(),
      number: 7,
      skill: "fix-pr",
      status: names.status ?? "dispatched",
      prAction: { ...refs, worktree: path, worktreeDigest: "d", headBranch: names.action },
      handoffs: [{ id: "h", verifiedTarget: names.verified && { branch: names.verified } }],
    }],
  } as unknown as RunRecord;
};
const kept = (record: RunRecord) => {
  const { assignments: [{ prAction }], repairCheckouts: [claim] = [] } = keepSourceBranches(record);
  return [prAction!, claim].map((work) => work.sourceUnknown ? "unknown" : work.headBranch);
};

Deno.test("a replaced list leaves every open repair the one branch that it had", () => {
  for (const unreadable of [undefined, "a..b"]) {
    const older = { listed: "listed", claim: unreadable, action: unreadable };
    assertEquals(kept(repairRun(older)), ["listed", "listed"]);
    assertEquals(kept(repairRun({ ...older, listed: unreadable })), ["unknown", "unknown"]);
    // What the repair itself saved or verified counts before a list that may have moved on.
    for (const own of ["claim", "action", "verified"]) {
      assertEquals(kept(repairRun({ ...older, [own]: "feature" })), ["feature", "feature"], own);
    }
  }
  // Names that contradict each other stay as they are, and so do finished repairs.
  const conflict = repairRun({ listed: "feature", verified: "feature", claim: "renamed" });
  assertEquals(kept(conflict), [undefined, "renamed"]);
  assertEquals(kept(repairRun({ listed: "listed", status: "completed" })), [undefined, undefined]);
  // A checkout of an earlier repair is not evidence for this one.
  assertEquals(kept(repairRun({ listed: "listed", digest: "e", claim: "old" })), ["listed", "old"]);
});

Deno.test("an earlier checkout for another base at the same commit names no repair", () => {
  for (const earlier of ["old-source", undefined]) {
    const record = repairRun({ listed: "feature" }), [current] = record.repairCheckouts!;
    const release = { ...current, baseBranch: "release", headBranch: earlier };
    for (const claims of [[release, current], [current, release]]) {
      const after = keepSourceBranches({ ...record, repairCheckouts: claims });
      assertEquals(after.assignments[0].prAction!.headBranch, "feature");
      assertEquals(
        after.repairCheckouts,
        claims.map((claim) => claim === release ? release : { ...claim, headBranch: "feature" }),
      );
    }
  }
});

Deno.test("a transferred repair keeps the branch of the checkout that it took over", () => {
  // The first worker changed files, so the action names other contents than the claim.
  const record = repairRun({ listed: "renamed", claim: "feature", digest: "start" });
  record.transferIntents = [{
    nextHandoffId: "h",
    assignment: `${repository}#7`,
    worktree: "/tmp/fix-pr-7",
    worktreeDigest: "d",
    status: "completed",
  }] as unknown as RunRecord["transferIntents"];
  assertEquals(kept(record), ["feature", "feature"]);
  const [repair] = record.assignments;
  assertEquals(consumedCheckouts(record, repair).length, 0);
  assertEquals(consumedCheckouts(record, repair, "any").length, 1);
  for (
    const other of [
      { nextHandoffId: "old" },
      { assignment: `${repository}#8` },
      { worktree: "/tmp/fix-pr-8" },
      { worktreeDigest: "e" },
      { status: "intended" as const },
    ]
  ) {
    const transferIntents = [{ ...record.transferIntents![0], ...other }];
    const found = consumedCheckouts({ ...record, transferIntents }, repair, "transferred");
    assertEquals(found.length, 0, JSON.stringify(other));
  }
});

Deno.test("only the checkout with every reference of the repair belongs to it", () => {
  const record = repairRun({}), [repair] = record.assignments, [claim] = record.repairCheckouts!;
  for (const files of ["original", "transferred", "any"] as const) {
    const found = (change: Partial<typeof claim>) =>
      consumedCheckouts({ repairCheckouts: [{ ...claim, ...change }] }, repair, files).length;
    assertEquals(found({}), 1);
    assertEquals(found({ digest: "e" }), files === "any" ? 1 : 0);
    for (
      const change of [
        { repository: "WebJamApps/other" },
        { number: 8 },
        { path: "/tmp/fix-pr-8" },
        { head: "c".repeat(40) },
        { baseBranch: "release" },
        { baseTip: "c".repeat(40) },
        { status: "created" as const },
        { status: "cancelled" as const },
      ]
    ) assertEquals(found(change), 0, `${files} ${JSON.stringify(change)}`);
  }
  // A repair for an issue uses the checkout of its pull request.
  const issue = { ...repair, number: 42, pullRequest: { number: 7 } } as typeof repair;
  assertEquals(consumedCheckouts(record, issue).length, 1);
  assertEquals(consumedCheckouts(record, { ...repair, prAction: undefined }).length, 0);
});

Deno.test("work without a known branch takes none from a later list", () => {
  const before = repairRun({});
  const after = { ...before, ...keepSourceBranches(before), ...repairRun({ listed: "later" }) };
  Object.assign(after, keepSourceBranches(before));
  assertEquals(kept(after), ["unknown", "unknown"]);
  const { prAction } = after.assignments[0], claim = after.repairCheckouts![0];
  const listed = (...work: Parameters<typeof listedSourceFor>[3][]) =>
    listedSourceFor(after, repository, 7, ...work);
  assertEquals([listed(), listed({}), listed({ headBranch: "x" })], ["later", "later", "later"]);
  assertEquals([listed(claim), listed({}, prAction!)], [undefined, undefined]);
});

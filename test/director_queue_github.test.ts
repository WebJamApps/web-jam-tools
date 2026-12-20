import { assertEquals, assertRejects } from "@std/assert";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import type { RunRecord } from "../src/director/record.ts";

Deno.test("live queue facts permit an unowned PR and retain only reference-bound reviews", async () => {
  const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
  const pr = {
    repository: repo,
    number: 7,
    title: "Change",
    state: "open" as const,
    draft: false,
    owner: "author",
    headRepository: repo,
    head,
    base,
    baseBranch: "dev",
  };
  const details = {
    number: 7,
    state: "OPEN",
    headRefOid: head,
    headRefName: "feature",
    headRepository: { nameWithOwner: repo },
    baseRefName: "dev",
    baseRefOid: base,
    mergeable: "MERGEABLE",
    reviews: [] as Array<{ body: string; submittedAt: string }>,
    comments: [],
    statusCheckRollup: [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" }],
  };
  let checkedOut = false;
  let checkedBranch = "feature";
  let dirty = true;
  let checkedHead = "c".repeat(40);
  const run: QueueRead = (_command, args) => {
    if (args[0] === "remote") {
      return Promise.resolve({ code: 0, stdout: `https://github.com/${repo}.git\n` });
    }
    if (args[0] === "worktree") {
      return Promise.resolve({
        code: 0,
        stdout: `worktree /tmp/repo\0HEAD ${checkedHead}\0branch refs/heads/${
          checkedOut ? checkedBranch : "dev"
        }\0\0`,
      });
    }
    if (args[0] === "status") return Promise.resolve({ code: 0, stdout: dirty ? "dirty" : "" });
    if (args[0] === "pr") return Promise.resolve({ code: 0, stdout: JSON.stringify(details) });
    if (args[1]?.includes("/compare/")) {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: "ahead",
        }),
      });
    }
    if (args[1] === `repos/${repo}`) {
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ permissions: { push: true } }) });
    }
    return Promise.resolve({ code: 1, stdout: "" });
  };
  const record = { reviewReceipts: [] } as unknown as RunRecord;
  const inspect = async () => ({
    pullRequest: pr,
    currentBaseTip: base,
    activeAuthor: null,
    repairInProgress: null,
    repairAccess: "unknown" as const,
    ...await githubQueueFacts(pr, base, record, "/tmp/home", run),
  });
  assertEquals(reviewQueue([await inspect()]).items[0].action, "review");
  details.reviews.push({
    submittedAt: "2026-12-19T00:00:00Z",
    body:
      "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: ✅ Passed.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra",
  });
  assertEquals(reviewQueue([await inspect()]).items[0].action, "review");
  record.reviewReceipts = [{
    repository: repo,
    number: 7,
    head,
    baseBranch: "dev",
    baseTip: base,
    reviewer: "Codex — GPT-6.3 Astra",
  }];
  assertEquals(reviewQueue([await inspect()]).items[0].action, "ready");
  record.reviewReceipts[0].baseBranch = "release";
  assertEquals(reviewQueue([await inspect()]).items[0].action, "review");
  record.reviewReceipts[0].baseBranch = "dev";
  record.reviewReceipts[0].baseTip = "f".repeat(40);
  assertEquals(reviewQueue([await inspect()]).items[0].action, "review");
  checkedOut = true;
  assertEquals((await inspect()).activeAuthor, true);
  assertEquals(
    (await githubQueueFacts(pr, base, record, "/tmp/home", run, "/tmp/repo")).activeAuthor,
    true,
  );
  checkedHead = head;
  dirty = false;
  assertEquals(
    (await githubQueueFacts(pr, base, record, "/tmp/home", run, "/tmp/repo")).activeAuthor,
    false,
  );
  checkedBranch = "fix-pr/7";
  assertEquals((await githubQueueFacts(pr, base, record, "/tmp/home", run)).activeAuthor, true);
  assertEquals(
    (await githubQueueFacts(pr, base, record, "/tmp/home", run, undefined, "/tmp/repo"))
      .activeAuthor,
    false,
  );
  assertEquals(
    (await githubQueueFacts(pr, base, record, "/tmp/home", run, undefined, "/tmp/other"))
      .activeAuthor,
    true,
  );
  checkedHead = "c".repeat(40);
  // A verified stopped repair checkout may remain on its earlier head after a later PR update.
  assertEquals(
    (await githubQueueFacts(pr, base, record, "/tmp/home", run, undefined, undefined, "/tmp/repo"))
      .activeAuthor,
    false,
  );
  checkedOut = false;
  details.baseRefOid = "f".repeat(40);
  await assertRejects(inspect);
});

Deno.test("Node repository queue decisions compare package versions at the verified refs", async () => {
  const repository = "WebJamApps/JaMmusic", head = "a".repeat(40), base = "b".repeat(40);
  const pr = {
    repository,
    number: 9,
    title: "Change",
    state: "open" as const,
    draft: false,
    owner: "author",
    headRepository: repository,
    head,
    base,
    baseBranch: "dev",
  };
  let headVersion = "1.2.4";
  const run: QueueRead = (_command, args) => {
    if (args[0] === "remote") {
      return Promise.resolve({ code: 0, stdout: `git@github.com:${repository}.git\n` });
    }
    if (args[0] === "worktree") {
      return Promise.resolve({
        code: 0,
        stdout: `worktree /tmp/repo\0HEAD ${"c".repeat(40)}\0branch refs/heads/dev\0\0`,
      });
    }
    if (args[0] === "pr") {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          number: 9,
          state: "OPEN",
          headRefOid: head,
          headRefName: "feature",
          headRepository: { nameWithOwner: repository },
          baseRefName: "dev",
          baseRefOid: base,
          mergeable: "MERGEABLE",
          reviews: [],
          comments: [],
          statusCheckRollup: [{ __typename: "StatusContext", state: "SUCCESS" }],
        }),
      });
    }
    if (args[1]?.includes("/compare/")) {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: "ahead",
        }),
      });
    }
    if (args[1]?.includes("/contents/package.json")) {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          encoding: "base64",
          content: btoa(
            JSON.stringify({ version: args[1].includes(head) ? headVersion : "1.2.3" }),
          ),
        }),
      });
    }
    if (args[1] === `repos/${repository}`) {
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ permissions: { push: true } }) });
    }
    return Promise.resolve({ code: 1, stdout: "" });
  };
  const record = { reviewReceipts: [] } as unknown as RunRecord;
  const inspect = async () => ({
    pullRequest: pr,
    currentBaseTip: base,
    activeAuthor: null,
    repairInProgress: null,
    repairAccess: "unknown" as const,
    ...await githubQueueFacts(pr, base, record, "/tmp/home", run),
  });
  assertEquals(reviewQueue([await inspect()]).items[0].action, "review");
  headVersion = "1.2.3";
  assertEquals(reviewQueue([await inspect()]).items[0].action, "repair-base");
  headVersion = "not-semver";
  assertEquals(reviewQueue([await inspect()]).items[0].action, "blocked");
  // Stale reported base A while live tip is B still compares package.json against live tip B
  const staleBase = "e".repeat(40);
  const stalePr = { ...pr, base: staleBase };
  headVersion = "1.2.3";
  const staleRun: QueueRead = (command, args) => {
    if (args[0] === "pr") {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          number: 9,
          state: "OPEN",
          headRefOid: head,
          headRefName: "feature",
          headRepository: { nameWithOwner: repository },
          baseRefName: "dev",
          baseRefOid: staleBase,
          mergeable: "MERGEABLE",
          reviews: [],
          comments: [],
          statusCheckRollup: [{ __typename: "StatusContext", state: "SUCCESS" }],
        }),
      });
    }
    if (args[1]?.includes(`/compare/${staleBase}...${base}`)) {
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          base_commit: { sha: staleBase },
          merge_base_commit: { sha: staleBase },
          status: "ahead",
        }),
      });
    }
    return run(command, args);
  };
  const staleInspected = {
    pullRequest: stalePr,
    currentBaseTip: base,
    activeAuthor: null,
    repairInProgress: null,
    repairAccess: "unknown" as const,
    ...await githubQueueFacts(stalePr, base, record, "/tmp/home", staleRun),
  };
  assertEquals(reviewQueue([staleInspected]).items[0].action, "repair-base");
});

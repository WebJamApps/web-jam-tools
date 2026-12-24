import { assertEquals, assertRejects } from "@std/assert";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import type { RunRecord } from "../src/director/record.ts";
import { join } from "@std/path";

Deno.test("queue ownership recognizes only the exact independently observed repair commit", async () => {
  const root = await Deno.makeTempDir(), repository = "WebJamApps/web-jam-tools";
  try {
    const repo = join(root, "WebJamApps", "web-jam-tools"),
      checkout = join(root, "repair"),
      other = join(root, "other");
    await Deno.mkdir(repo, { recursive: true });
    // Host Git configuration can rewrite the fixture's origin; keep this repository isolated.
    const env = { HOME: root, PATH: Deno.env.get("PATH") ?? "", GIT_CONFIG_NOSYSTEM: "1" };
    const git = async (cwd: string, args: string[]) => {
      const result = await new Deno.Command("git", {
        args,
        cwd,
        clearEnv: true,
        env,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (!result.success) throw new Error(`git ${args[0]} failed`);
      return new TextDecoder().decode(result.stdout).trim();
    };
    await git(repo, ["init", "-b", "dev"]);
    await git(repo, ["config", "user.name", "Fixture"]);
    await git(repo, ["config", "user.email", "fixture@example.invalid"]);
    await git(repo, ["remote", "add", "origin", `https://github.com/${repository}.git`]);
    await Deno.writeTextFile(join(repo, "fixture.txt"), "before\n");
    await git(repo, ["add", "fixture.txt"]);
    await git(repo, ["commit", "-m", "fixture"]);
    const head = await git(repo, ["rev-parse", "HEAD"]), base = "b".repeat(40);
    await git(repo, ["worktree", "add", "-b", "fix-pr/7", checkout, head]);
    await Deno.writeTextFile(join(checkout, "fixture.txt"), "after\n");
    await git(checkout, ["add", "fixture.txt"]);
    await git(checkout, ["commit", "-m", "saved repair"]);
    const localHead = await git(checkout, ["rev-parse", "HEAD"]);
    await Deno.writeTextFile(join(repo, "dev.txt"), "advanced\n");
    await git(repo, ["add", "dev.txt"]);
    await git(repo, ["commit", "-m", "advance dev"]);
    const pr = {
      repository,
      number: 7,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    const run: QueueRead = async (command, args, cwd) => {
      if (command === "git") {
        const result = await new Deno.Command("git", {
          args,
          cwd,
          clearEnv: true,
          env,
          stdin: "null",
          stdout: "piped",
          stderr: "null",
        }).output();
        return { code: result.code, stdout: new TextDecoder().decode(result.stdout) };
      }
      if (args[0] === "pr") {
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 7,
            state: "OPEN",
            headRefOid: head,
            headRefName: "feature",
            headRepository: { nameWithOwner: repository },
            baseRefName: "dev",
            baseRefOid: base,
            mergeable: "MERGEABLE",
            reviews: [],
            comments: [],
            statusCheckRollup: [],
          }),
        };
      }
      if (args[1]?.includes("/compare/")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            base_commit: { sha: base },
            merge_base_commit: { sha: base },
            status: "ahead",
          }),
        };
      }
      if (args[1] === `repos/${repository}`) {
        return { code: 0, stdout: JSON.stringify({ permissions: { push: true } }) };
      }
      return { code: 1, stdout: "" };
    };
    const record = { reviewReceipts: [] } as unknown as RunRecord;
    const read = (path: string, proof?: string) =>
      githubQueueFacts(pr, base, record, root, run, undefined, path, undefined, proof);
    assertEquals((await read(checkout)).activeAuthor, true);
    assertEquals((await read(checkout, localHead)).activeAuthor, false);
    assertEquals((await read(checkout, "f".repeat(40))).activeAuthor, true);
    assertEquals((await read(other, localHead)).activeAuthor, true);
    await git(repo, ["worktree", "add", "-b", "feature", other, head]);
    assertEquals((await read(checkout, localHead)).activeAuthor, true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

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
    reviews: [] as Array<{ body: string; submittedAt: string; commit: { oid: string } }>,
    comments: [],
    statusCheckRollup: [{
      __typename: "CheckRun",
      name: "build",
      status: "COMPLETED",
      conclusion: "SUCCESS",
    }],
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
    commit: { oid: head },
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
  const draft = { ...pr, draft: true };
  const finishDraft = () =>
    githubQueueFacts(
      draft,
      base,
      record,
      "/tmp/home",
      run,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
  assertEquals((await githubQueueFacts(draft, base, record, "/tmp/home", run)).activeAuthor, null);
  assertEquals((await finishDraft()).activeAuthor, false);
  checkedOut = true;
  assertEquals((await finishDraft()).activeAuthor, true);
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
          statusCheckRollup: [{
            __typename: "StatusContext",
            context: "ci/circleci: build",
            state: "SUCCESS",
          }],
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
          statusCheckRollup: [{
            __typename: "StatusContext",
            context: "ci/circleci: build",
            state: "SUCCESS",
          }],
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

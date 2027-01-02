import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  checkoutIdle,
  checkoutPublicationHold,
  type CheckoutPublicationProof,
} from "../src/director/checkout_publication.ts";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import type { RunRecord } from "../src/director/record.ts";
import { reviewQueue } from "../src/director/review_queue.ts";

Deno.test("stopped checkout publication accounts for rebased patches and the full live range", async () => {
  const root = await Deno.makeTempDir();
  try {
    const repo = join(root, "WebJamApps", "web-jam-tools");
    await Deno.mkdir(repo, { recursive: true });
    // A version check alone doesn't establish visibility. A running Docker
    // container can make lsof report unreadable mounts even in an empty directory.
    const available = await new Deno.Command("lsof", {
      args: ["-nPO", "-F", "p", "+d", repo],
      signal: AbortSignal.timeout(10_000),
    })
      .output().then((r) => r.code === 1 && !r.stdout.length && !r.stderr.length).catch(() =>
        false
      );
    assertEquals(await checkoutIdle(repo), available);
    const editor = await Deno.open(join(repo, "editing"), { write: true, create: true });
    try {
      assertEquals(await checkoutIdle(repo), false);
    } finally {
      editor.close();
      await Deno.remove(join(repo, "editing"));
    }
    // Git may start maintenance in the background after commits. It must not keep writing this
    // disposable repository while the fixture's finally block removes it.
    const env = {
      HOME: root,
      PATH: Deno.env.get("PATH") ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "maintenance.auto",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "gc.auto",
      GIT_CONFIG_VALUE_1: "0",
    };
    const run: QueueRead = async (_command, args, cwd) => {
      const result = await new Deno.Command("git", {
        args,
        cwd: cwd ?? repo,
        env,
        clearEnv: true,
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output();
      return { code: result.code, stdout: new TextDecoder().decode(result.stdout) };
    };
    const git = async (...args: string[]) => {
      const result = await run("git", args, repo);
      if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed`);
      return result.stdout.trim();
    };
    await git("init", "-b", "dev");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await git("remote", "add", "origin", "https://github.com/WebJamApps/web-jam-tools.git");
    await Deno.writeTextFile(join(repo, "file"), "one\ntwo\n");
    await git("add", "file");
    await git("commit", "-m", "base");
    const base = await git("rev-parse", "HEAD");
    await git("checkout", "-b", "feature");
    await Deno.writeTextFile(join(repo, "file"), "one\nchanged\n");
    await git("commit", "-am", "local patch");
    const local = await git("rev-parse", "HEAD");
    await git("checkout", "-b", "published", base);
    await Deno.writeTextFile(join(repo, "other"), "base advance\n");
    await git("add", "other");
    await git("commit", "-m", "base advanced");
    await git("cherry-pick", local);
    const rebased = await git("rev-parse", "HEAD");
    await Deno.writeTextFile(join(repo, "later"), "later commit\n");
    await git("add", "later");
    await git("commit", "-m", "later");
    const live = await git("rev-parse", "HEAD");
    await git("checkout", "feature");
    const proof: CheckoutPublicationProof = {
      path: repo,
      localHead: local,
      liveHead: live,
      number: 7,
      ownerAndWritesSettled: true,
      separatePatchesSettled: true,
    };
    // Isolate the standard repair directory from the nested author's parent.
    const repairs = join(root, "repairs");
    await Deno.mkdir(repairs);
    const checkPublication = (read: QueueRead, evidence: CheckoutPublicationProof) =>
      checkoutPublicationHold(read, evidence, repairs);
    assertEquals(await checkPublication(run, proof), undefined);
    for (
      const [name, reason] of [
        ["fix-pr-7.patch", "separate repair patch"],
        ["fix-pr-7-comment.md", "pending repair artifact"],
        ["fix-pr-7-checks.json", "pending repair artifact"],
      ]
    ) {
      const artifact = join(repairs, name);
      await Deno.writeTextFile(artifact, "pending");
      assertStringIncludes((await checkPublication(run, proof))!, reason);
      await Deno.remove(artifact);
    }
    assertEquals(await git("rev-parse", "HEAD"), local);
    assertEquals(await git("rev-parse", "published"), live);
    const repository = "WebJamApps/web-jam-tools";
    const pr = {
      repository,
      number: 7,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "feature",
      head: live,
      base,
      baseBranch: "dev",
    };
    const withGithub: QueueRead = (command, args, cwd) => {
      if (command === "git") return run(command, args, cwd);
      if (args[0] === "pr") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            number: Number(args[2]),
            state: "OPEN",
            headRefOid: args[2] === "2521" ? rebased : live,
            headRefName: "feature",
            headRepository: { nameWithOwner: repository },
            baseRefName: "dev",
            baseRefOid: base,
            mergeable: args[2] === "2521" ? "CONFLICTING" : "MERGEABLE",
            reviews: [],
            comments: [],
            statusCheckRollup: [],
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
      if (args[1] === `repos/${repository}`) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ permissions: { push: true } }),
        });
      }
      return Promise.resolve({ code: 1, stdout: "" });
    };
    const record = { reviewReceipts: [] } as unknown as RunRecord;
    // The old checkout survived publication with a different SHA. A later commit on
    // 2518 must survive too. On 2521 a conflict must take priority over stale approval.
    const proofPaths = [{ path: repo, head: local }];
    for (const number of [2518, 2521]) {
      const current = { ...pr, number, head: number === 2518 ? live : rebased };
      const facts = await githubQueueFacts(
        current,
        base,
        {
          ...record,
          reviewReceipts: [{
            repository,
            number,
            head: local,
            baseTip: base,
            baseBranch: "dev",
            reviewer: "Codex — GPT-6.3 Astra",
          }],
        },
        root,
        withGithub,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        proofPaths,
        repairs,
      );
      assertEquals(facts.activeAuthor, false);
      assertEquals(facts.review?.reviewedHead, "");
      if (number === 2521) {
        assertEquals(
          reviewQueue([{
            pullRequest: current,
            currentBaseTip: base,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed",
            ...facts,
          }]).items[0].action,
          "repair-base",
        );
      }
    }
    assertEquals(await git("rev-parse", "published"), live);
    assertEquals(await git("rev-parse", "HEAD"), local);
    assertEquals((await githubQueueFacts(pr, base, record, root, withGithub)).activeAuthor, true);
    assertEquals(
      (await githubQueueFacts(
        pr,
        base,
        record,
        root,
        withGithub,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        [{ path: repo, head: local }],
        repairs,
      )).activeAuthor,
      false,
    );
    const whitespace = join(root, "whitespace");
    await git("worktree", "add", "-b", "whitespace", whitespace, base);
    await Deno.writeTextFile(join(whitespace, "file"), "one\nchanged  \n");
    const whitespaceCommit = await run(
      "git",
      ["commit", "-am", "different whitespace"],
      whitespace,
    );
    assertEquals(whitespaceCommit.code, 0);
    const whitespaceHead = (await run("git", ["rev-parse", "HEAD"], whitespace)).stdout.trim();
    assertStringIncludes(
      (await checkPublication(run, {
        ...proof,
        path: whitespace,
        localHead: whitespaceHead,
      }))!,
      "unpublished",
    );
    assertEquals(
      (await run("git", ["rev-parse", "HEAD"], whitespace)).stdout.trim(),
      whitespaceHead,
    );
    await Deno.writeTextFile(join(root, "WebJamApps", "fix-pr-7-saved.patch"), "saved patch\n");
    assertStringIncludes((await checkPublication(run, proof))!, "separate repair patch");
    await Deno.remove(join(root, "WebJamApps", "fix-pr-7-saved.patch"));
    await Deno.writeTextFile(join(root, "WebJamApps", "fix-pr-7-comment.md"), "pending result\n");
    assertStringIncludes((await checkPublication(run, proof))!, "pending repair artifact");
    await Deno.remove(join(root, "WebJamApps", "fix-pr-7-comment.md"));
    await Deno.writeTextFile(join(repo, "untracked"), "new\n");
    assertStringIncludes((await checkPublication(run, proof))!, "untracked");
    await Deno.remove(join(repo, "untracked"));
    await Deno.writeTextFile(join(repo, "file"), "stashed\n");
    await git("stash", "push");
    assertStringIncludes((await checkPublication(run, proof))!, "stash");
    await git("stash", "drop");
    const unavailable: QueueRead = (command, args, cwd) =>
      args[0] === "rev-list" ? Promise.resolve({ code: 1, stdout: "" }) : run(command, args, cwd);
    assertStringIncludes((await checkPublication(unavailable, proof))!, "unreadable");
    await Deno.writeTextFile(join(repo, "unpublished"), "new commit\n");
    await git("add", "unpublished");
    await git("commit", "-m", "unpublished");
    const unpublished = await git("rev-parse", "HEAD");
    assertStringIncludes(
      (await checkPublication(run, { ...proof, localHead: unpublished }))!,
      "unpublished",
    );
    assertEquals(await git("rev-parse", "HEAD"), unpublished);
    assertEquals(await git("rev-parse", "published"), live);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

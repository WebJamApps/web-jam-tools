import { assertEquals, assertRejects } from "@std/assert";
import { captureReviewPost, saveReviewPost } from "../src/director/review_post.ts";
import {
  claimPullRequestAction,
  recordOutcome,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("a moved base after the guarded post leaves a one-shot unresolved intent", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A),
      repo = "WebJamApps/web-jam-tools",
      head = "a".repeat(40),
      base = "b".repeat(40);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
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
    let liveBase = base;
    const source = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(liveBase),
    };
    await refreshPullRequestRun(run.runId, source, options);
    const handoff = crypto.randomUUID();
    const claim = await claimPullRequestAction(
      run.runId,
      {
        repository: repo,
        number: 7,
        targetKind: "pr",
        skill: "pr-review",
        worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
        pullRequest: { number: 7 },
        prAction: {
          head,
          baseBranch: "dev",
          baseTip: base,
          promptDigest: "c".repeat(64),
          worktree: "/tmp/fixture",
          worktreeDigest: "d".repeat(64),
          action: "review",
          reviewer: "Astra",
        },
      },
      handoff,
      options,
    );
    await recordOutcome(run.runId, claim.key, handoff, {
      reportedModel: "gpt-6.3-astra",
      observedEffort: "high",
      sessionRef: SESSION_A,
    }, options);
    const identity = () => Promise.resolve("Codex — GPT-6.3 Astra"),
      body = "Review\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";
    const capture = await captureReviewPost(
      run.runId,
      handoff,
      repo,
      7,
      head,
      body,
      options,
      source,
      identity,
    );
    liveBase = "e".repeat(40);
    await assertRejects(() => saveReviewPost(capture, options, source, identity), Error, "changed");
    liveBase = base;
    await assertRejects(
      () => captureReviewPost(run.runId, handoff, repo, 7, head, body, options, source, identity),
      Error,
      "already used",
    );
    const saved = await readRun(run.runId, options);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.reviewPosts?.[0].status, "posting");
    assertEquals(saved.record.reviewReceipts, undefined);
  }));

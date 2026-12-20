import { assertEquals, assertRejects } from "@std/assert";
import { attestPrAttribution, challengePrAttribution } from "../src/director/pr_attribution.ts";
import { finishPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import { githubPrHandoffSource } from "../src/director/pr_handoff_source.ts";
import { recordOutcome, refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { captureReviewPost, saveReviewPost } from "../src/director/review_post.ts";
import { readRun } from "../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("production handoff accepts only a review of its captured head and base", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const director = fixture.options(SESSION_A),
      repo = "WebJamApps/web-jam-tools",
      head = "a".repeat(40),
      base = "b".repeat(40);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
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
    const prs = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    };
    await refreshPullRequestRun(run.runId, prs, director);
    const attribution = {
      read: () =>
        Promise.resolve({
          ref: { repo, number: 7 },
          head,
          baseTip: base,
          body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
          commits: [head],
          comments: [],
        }),
      label: () => Promise.resolve("Terra"),
    };
    const challenge = await challengePrAttribution(
      run.runId,
      { repo, number: 7 },
      director,
      attribution,
    );
    await attestPrAttribution(
      run.runId,
      { repo, number: 7 },
      {
        digest: challenge.digest,
        contributors: [{ commit: head, source: "body", model: "Terra" }],
      },
      director,
      attribution,
    );
    const body =
      "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: ✅ Passed.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";
    let reviewedCommit = "d".repeat(40);
    const queue = {
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            baseTip: base,
            reviewedHead: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
    };
    const source = githubPrHandoffSource(run.runId, director, {
      attribution,
      pullRequests: prs,
      queue,
      native: () => Promise.resolve([]),
      capacity: () => Promise.resolve(true),
      ranks: () => Promise.resolve({ terra: 1, astra: 2 }),
      effort: () => Promise.resolve(["high"]),
      fingerprint: () => Promise.resolve("c".repeat(64)),
      stopped: () => Promise.resolve(true),
      workerAuthor: () => Promise.resolve("Codex — GPT-6.3 Astra"),
      command: (name) =>
        name === "git" ? Promise.resolve(`https://github.com/${repo}.git`) : Promise.resolve(
          JSON.stringify({
            number: 7,
            state: "OPEN",
            headRefName: "feature",
            headRefOid: head,
            headRepository: { nameWithOwner: repo },
            baseRefName: "dev",
            baseRefOid: base,
            reviews: [{
              body,
              submittedAt: new Date().toISOString(),
              commit: { oid: reviewedCommit },
            }],
            comments: [],
          }),
        ),
    });
    const prepared = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 7,
        skill: "pr-review",
        worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
        worktree: "/tmp/fixture",
        instructions: "Review independently.",
      },
      source,
      director,
    );
    await recordOutcome(run.runId, prepared.key, prepared.handoffId, {
      reportedModel: "gpt-6.3-astra",
      observedEffort: "high",
      sessionRef: "worker",
      turnStatus: "finished",
    }, director);
    await assertRejects(() =>
      finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director)
    );
    reviewedCommit = head;
    await assertRejects(() =>
      finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director)
    );
    const identity = () => Promise.resolve("Codex — GPT-6.3 Astra");
    const capture = await captureReviewPost(
      run.runId,
      prepared.handoffId,
      repo,
      7,
      head,
      body,
      director,
      prs,
      identity,
    );
    await assertRejects(() =>
      captureReviewPost(run.runId, prepared.handoffId, repo, 7, head, body, director, prs, identity)
    );
    await saveReviewPost(capture, director, prs, identity);
    assertEquals(
      (await finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director)).status,
      "completed",
    );
    const saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(
      saved.record.reviewReceipts?.map((
        receipt,
      ) => [receipt.head, receipt.baseTip, receipt.reviewer]),
      [[head, base, "Codex — GPT-6.3 Astra"]],
    );
  }));

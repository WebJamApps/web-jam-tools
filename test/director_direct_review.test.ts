import { assertEquals, assertRejects } from "@std/assert";
import { run as postReview } from "../scripts/post-pr-review.ts";
import { prepareDirectReview } from "../src/director/direct_review.ts";
import { attestPrAttribution, challengePrAttribution } from "../src/director/pr_attribution.ts";
import { finishPrHandoff } from "../src/director/pr_handoff.ts";
import { githubPrHandoffSource } from "../src/director/pr_handoff_source.ts";
import { captureReviewPost, saveReviewPost } from "../src/director/review_post.ts";
import { refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("direct Astra review records guarded post and checks captured head and base", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await Deno.writeTextFile(
      fixture.sessionPath(SESSION_A),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.3-astra", effort: "high" },
      }) + "\n",
      { append: true },
    );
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
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    let liveBase = base;
    const prs = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(liveBase),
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
    const queue = {
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: liveBase,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: liveBase, state: "current" as const },
          version: { head, baseTip: liveBase, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            baseTip: liveBase,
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
            baseRefOid: liveBase,
            reviews: [{ body, submittedAt: new Date().toISOString(), commit: { oid: head } }],
            comments: [],
          }),
        ),
    });
    const prepared = await prepareDirectReview(
      run.runId,
      {
        repository: repo,
        number: 7,
        worktree: "/tmp/fixture",
        instructions: "Review independently.",
      },
      source,
      director,
    );
    await assertRejects(() =>
      finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director)
    );
    let posts = 0;
    const result = await postReview([
      "--repo",
      repo,
      "--pr",
      "7",
      "--body-file",
      "/tmp/review",
      "--head-sha",
      head,
      "--director-run",
      run.runId,
      "--director-handoff",
      prepared.handoffId,
    ], {
      signing: director,
      readFileText: () => Promise.resolve(body),
      runCmd: (args) => {
        if (args[2] === "review") {
          posts++;
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ head_sha: head, last_review_sha: head }),
          stderr: "",
        });
      },
      directorPost: {
        capture: (runId, handoff, repository, number, sha, text) =>
          captureReviewPost(runId, handoff, repository, number, sha, text, director, prs),
        save: (capture) => saveReviewPost(capture, director, prs),
      },
    });
    assertEquals([result, posts], [0, 1]);
    liveBase = "f".repeat(40);
    await assertRejects(() =>
      finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director)
    );
    liveBase = base;
    assertEquals(
      (await finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director)).status,
      "completed",
    );
    const saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.reviewReceipts?.map((receipt) => [receipt.head, receipt.baseTip]), [[
      head,
      base,
    ]]);
  }));

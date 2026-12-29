import { assertEquals, assertRejects } from "@std/assert";
import { run as postReview } from "../scripts/post-pr-review.ts";
import { directReviewWorker, prepareDirectReview } from "../src/director/direct_review.ts";
import { attestPrAttribution, challengePrAttribution } from "../src/director/pr_attribution.ts";
import { finishPrHandoff } from "../src/director/pr_handoff.ts";
import { githubPrHandoffSource } from "../src/director/pr_handoff_source.ts";
import { captureReviewPost, saveReviewPost } from "../src/director/review_post.ts";
import { type DirectorOptions, refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { isDirectCoordinatorReview } from "../src/director/terminal_capacity.ts";
import { ClaudeSession, OPUS_AUTHOR } from "./support/claude_fixture.ts";
import {
  type DirectorFixture,
  SESSION_A,
  withDirectorFixture,
} from "./support/director_fixture.ts";

type Tool = "codex" | "claude-code";
const REVIEWER = {
  codex: "Codex — GPT-6.3 Astra",
  "claude-code": OPUS_AUTHOR,
};
const repo = "WebJamApps/web-jam-tools",
  head = "a".repeat(40),
  base = "b".repeat(40);

/** The coordinator's own session, in the middle of a Director command. */
async function coordinator(fixture: DirectorFixture, tool: Tool): Promise<DirectorOptions> {
  if (tool === "claude-code") {
    const claude = new ClaudeSession(fixture, SESSION_A);
    await claude.start("prs web-jam-tools");
    await claude.reply(undefined, { effort: "high", perTurnEffort: "high" });
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    return claude.options();
  }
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
  return fixture.options(SESSION_A);
}

/** One open pull request whose review the coordinator could take itself. */
async function reviewable(
  director: DirectorOptions,
  reviewer: string,
  { author = "Codex — GPT-6.1 Terra", label = "Terra", available = true, repairs = "" } = {},
) {
  const first = "c".repeat(40), commits = repairs ? [first, head] : [head];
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
  const live = { base };
  const prs = {
    open: () => Promise.resolve([pr]),
    read: () => Promise.resolve(pr),
    baseTip: () => Promise.resolve(live.base),
  };
  await refreshPullRequestRun(run.runId, prs, director);
  const attribution = {
    read: () =>
      Promise.resolve({
        ref: { repo, number: 7 },
        head,
        baseTip: base,
        body: "Work\n\n🤖 Work by " + author,
        commits,
        comments: repairs ? [{ id: "IC_fix", body: "Repair\n\n🤖 Fixed by " + reviewer }] : [],
      }),
    label: (signed: string) => Promise.resolve(repairs && signed === reviewer ? repairs : label),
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
      contributors: [
        { commit: commits[0], source: "body", model: label },
        ...(repairs ? [{ commit: head, source: "comment:IC_fix", model: repairs }] : []),
      ],
    },
    director,
    attribution,
  );
  const body =
    "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: ✅ Passed.\n\n### Nits\n✅ None\n\n🤖 Reviewed by " +
    reviewer;
  const queue = {
    inspect: () =>
      Promise.resolve({
        pullRequest: pr,
        currentBaseTip: live.base,
        activeAuthor: false,
        repairInProgress: false,
        repairAccess: "allowed" as const,
        branch: { head, baseTip: live.base, state: "current" as const },
        version: { head, baseTip: live.base, state: "not-applicable" as const },
        review: {
          findings: { reviews: [], comments: [] },
          head,
          baseTip: live.base,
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
    capacity: () => Promise.resolve(available),
    ranks: () => Promise.resolve({ terra: 1, astra: 2, opus: 3 }),
    effort: () => Promise.resolve(["high"]),
    fingerprint: () => Promise.resolve("c".repeat(64)),
    workerAuthor: () => Promise.resolve(reviewer),
    command: (name) =>
      name === "git" ? Promise.resolve(`https://github.com/${repo}.git`) : Promise.resolve(
        JSON.stringify({
          number: 7,
          state: "OPEN",
          headRefName: "feature",
          headRefOid: head,
          headRepository: { nameWithOwner: repo },
          baseRefName: "dev",
          baseRefOid: live.base,
          reviews: [{ body, submittedAt: new Date().toISOString(), commit: { oid: head } }],
          comments: [],
        }),
      ),
  });
  const start = () =>
    prepareDirectReview(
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
  return { run, prs, source, body, live, start };
}

for (const tool of ["codex", "claude-code"] as const) {
  Deno.test(`direct ${tool} review records guarded post and checks captured head and base`, () =>
    withDirectorFixture(async (fixture) => {
      const director = await coordinator(fixture, tool);
      const { run, prs, source, body, live, start } = await reviewable(director, REVIEWER[tool]);
      const prepared = await start();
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
          if (args.includes("reviews") && !args.includes("--jq")) {
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ reviews: [{ body, commit: { oid: head } }] }),
              stderr: "",
            });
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
      live.base = "f".repeat(40);
      await assertRejects(() =>
        finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director)
      );
      live.base = base;
      assertEquals(
        (await finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director))
          .status,
        "completed",
      );
      const saved = await readRun(run.runId, director);
      if (!("record" in saved)) throw new Error("missing run");
      assertEquals(saved.record.reviewReceipts?.map((receipt) => [receipt.head, receipt.baseTip]), [
        [
          head,
          base,
        ],
      ]);
      const [assignment] = saved.record.assignments;
      assertEquals(
        [assignment.worker.tool, assignment.worker.effort, assignment.allowance],
        [tool, "high", tool],
      );
      assertEquals(isDirectCoordinatorReview(saved.record, assignment), true);
    }));

  const model = tool === "codex" ? "Astra" : "Opus";
  for (
    const [name, given, message] of [
      ["its own model's work", { author: REVIEWER[tool], label: model }, "ineligible"],
      ["work its model repaired", { repairs: model }, "ineligible"],
      ["without its own allowance", { available: false }, "allowance"],
    ] as const
  ) {
    Deno.test(`${tool} coordinator cannot directly review: ${name}`, () =>
      withDirectorFixture(async (fixture) => {
        const director = await coordinator(fixture, tool);
        const { run, start } = await reviewable(director, REVIEWER[tool], given);
        await assertRejects(start, Error, message);
        const saved = await readRun(run.runId, director);
        assertEquals("record" in saved && saved.record.assignments, []);
      }));
  }
}

Deno.test("a direct Opus review needs its recorded effort and no Ultracode", () =>
  withDirectorFixture(async (fixture) => {
    const claude = new ClaudeSession(fixture, SESSION_A);
    const worker = () =>
      directReviewWorker({ tool: "claude-code", sessionId: SESSION_A }, claude.options());
    await claude.start();
    await assertRejects(worker, Error, "verified Opus session");
    await claude.reply(undefined, { effort: "xhigh", perTurnEffort: "xhigh" });
    assertEquals(await worker(), {
      tool: "claude-code",
      model: "claude-opus-5-6",
      effort: "xhigh",
      ultracode: false,
    });
    await claude.row({ type: "attachment", attachment: { type: "ultra_effort_enter" } });
    await assertRejects(worker, Error, "not Ultracode");
    await claude.say("Continue");
    claude.model = "claude-sonnet-5-6";
    await claude.reply(undefined, { effort: "high", perTurnEffort: "high" });
    await assertRejects(worker, Error, "verified Opus session");
  }));

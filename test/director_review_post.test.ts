import { assertEquals, assertRejects } from "@std/assert";
import type { PullRequest } from "../src/director/pull_requests.ts";
import {
  captureReviewPost,
  type ReviewPostCapture,
  saveReviewPost,
} from "../src/director/review_post.ts";
import {
  claimPullRequestAction,
  consumeAgyPrLaunch,
  consumePrLaunch,
  recordAgyPrStart,
  recordAllowanceQuestion,
  recordClaudePrStart,
  recordOutcome,
  recordQuestion,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

for (const tool of ["agy", "claude-code"] as const) {
  Deno.test(`${tool} Sonnet may post only after its consumed handoff reports the same session`, () =>
    withDirectorFixture(async (fixture) => {
      await fixture.session(SESSION_A);
      await fixture.invocation(SESSION_A, "prs web-jam-tools");
      const options = fixture.options(SESSION_A, {
          readAllowanceBalances: () => Promise.resolve({ "agy-claude-gpt": [0.5, 0.5] }),
        }),
        repo = "WebJamApps/web-jam-tools",
        head = "a".repeat(40),
        base = "b".repeat(40);
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
      const pr = {
        repository: repo,
        number: 7,
        title: "Change",
        state: "open" as const,
        draft: true,
        owner: "author",
        headRepository: repo,
        headBranch: "feature",
        head,
        base,
        baseBranch: "dev",
      };
      const source = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      };
      await refreshPullRequestRun(run.runId, source, options);
      const action = {
        head,
        baseBranch: "dev",
        baseTip: base,
        promptDigest: "c".repeat(64),
        worktree: "/tmp/fixture",
        worktreeDigest: "d".repeat(64),
        action: "review" as const,
        reviewer: "Sonnet",
      };
      const handoff = crypto.randomUUID(),
        model = tool === "agy" ? "claude-sonnet-5-5-high" : "claude-sonnet-5-6";
      const claim = await claimPullRequestAction(
        run.runId,
        {
          repository: repo,
          number: 7,
          targetKind: "pr",
          skill: "pr-review",
          worker: {
            tool,
            model,
            effort: "high",
            ...(tool === "claude-code" ? { ultracode: false } : {}),
          },
          pullRequest: { number: 7 },
          prAction: action,
        },
        handoff,
        options,
      );
      const author = tool === "agy"
        ? "agy — Claude Sonnet 5.5 (High)"
        : "Claude Code — Claude Sonnet 5.6";
      const identity = () => Promise.resolve(author), body = `Review\n\n🤖 Reviewed by ${author}`;
      await assertRejects(() =>
        captureReviewPost(run.runId, handoff, repo, 7, head, body, options, source, identity)
      );
      if (tool === "agy") {
        await consumeAgyPrLaunch(run.runId, claim.key, handoff, model, action, options);
        await recordAgyPrStart(run.runId, claim.key, handoff, "agy-session", model, options);
      } else {
        await consumePrLaunch(run.runId, claim.key, handoff, tool, model, action, options);
        await recordClaudePrStart(run.runId, claim.key, handoff, "agy-session", model, options);
      }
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
      await saveReviewPost(capture, options, source, identity);
      await assertRejects(
        () =>
          recordOutcome(run.runId, claim.key, handoff, {
            reportedModel: model,
            sessionRef: "different",
            observedEffort: "high",
          }, options),
        Error,
        "differs",
      );
      await recordOutcome(run.runId, claim.key, handoff, {
        reportedModel: model,
        sessionRef: "agy-session",
        observedEffort: "high",
        turnStatus: "finished",
      }, options);
      const saved = await readRun(run.runId, options);
      if (!("record" in saved)) throw new Error("missing run");
      assertEquals([saved.record.assignments[0].status, saved.record.reviewPosts?.[0].sessionId], [
        "dispatched",
        "agy-session",
      ]);
    }));
}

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
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    let liveBase = base;
    // The source branch that each next read names, when it differs from the listed one.
    let named: (string | undefined)[] = [];
    const source = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(named.length ? { ...pr, headBranch: named.shift() } : pr),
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
    const unconfirmed = [
      [undefined, undefined],
      ["feature..bad", undefined],
      ["renamed"],
      ["feature", undefined, "feature..bad"],
      ["feature", "renamed"],
    ];
    for (const answers of unconfirmed) {
      named = [...answers];
      await assertRejects(
        () => captureReviewPost(run.runId, handoff, repo, 7, head, body, options, source, identity),
        Error,
        "changed",
        `${answers}`,
      );
    }
    // One answer without the name is read again.
    named = [undefined, "feature", "feature..bad", "feature"];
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
    assertEquals([capture.headBranch, named], ["feature", []]);
    for (const answers of unconfirmed) {
      named = [...answers];
      await assertRejects(
        () => saveReviewPost(capture, options, source, identity),
        Error,
        "changed",
        `${answers}`,
      );
    }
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

/** A dispatched Codex review whose list, answers and saved names a test can replace. */
const withReview = (
  test: (run: {
    capture: () => Promise<ReviewPostCapture>;
    save: (capture: ReviewPostCapture) => Promise<void>;
    /** What each next read answers instead of the unchanged pull request. */
    answer: (...changes: Partial<PullRequest>[]) => void;
    /** Rename the source branch everywhere, and let the run see it in a new list. */
    rename: (name: string) => Promise<void>;
    /** Leave out the names that a run from before this check did not save. */
    forget: (tracked?: string) => Promise<void>;
    status: () => Promise<string | undefined>;
  }) => Promise<void>,
) =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A), repo = "WebJamApps/web-jam-tools";
    const head = "a".repeat(40), base = "b".repeat(40);
    const { runId } = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const pr: PullRequest = {
      repository: repo,
      number: 7,
      title: "Change",
      state: "open",
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    let answers: Partial<PullRequest>[] = [];
    const source = {
      open: () => Promise.resolve([{ ...pr }]),
      read: () => Promise.resolve({ ...pr, ...answers.shift() }),
      baseTip: () => Promise.resolve(base),
      compare: (_repo: string, left: string) =>
        Promise.resolve({
          base_commit: { sha: left },
          merge_base_commit: { sha: left },
          status: "ahead",
        }),
    };
    await refreshPullRequestRun(runId, source, options);
    const handoff = crypto.randomUUID();
    const claim = (headBranch: string) =>
      claimPullRequestAction(
        runId,
        {
          repository: repo,
          number: 7,
          targetKind: "pr",
          skill: "pr-review",
          worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
          pullRequest: { number: 7 },
          prAction: {
            head,
            headBranch,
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
    // The list names another branch than the inspection that prepared this review.
    await assertRejects(() => claim("old-name"), Error, "moved or is outside the run");
    const { key } = await claim("feature");
    await recordOutcome(runId, key, handoff, {
      reportedModel: "gpt-6.3-astra",
      observedEffort: "high",
      sessionRef: SESSION_A,
    }, options);
    const record = async () => {
      const saved = await readRun(runId, options);
      if (!("record" in saved)) throw new Error("missing run");
      return saved.record;
    };
    const author = "Codex — GPT-6.3 Astra", identity = () => Promise.resolve(author);
    const body = `Review\n\n🤖 Reviewed by ${author}`;
    await test({
      capture: () =>
        captureReviewPost(runId, handoff, repo, 7, head, body, options, source, identity),
      save: (capture) => saveReviewPost(capture, options, source, identity),
      answer: (...changes) => void (answers = changes),
      rename: async (name) => {
        answers = [];
        pr.headBranch = name;
        await refreshPullRequestRun(runId, source, options);
        assertEquals((await record()).pullRequests![0].pullRequest.headBranch, name);
      },
      forget: async (tracked) => {
        const older = await record();
        delete older.assignments[0].prAction!.headBranch;
        older.pullRequests![0].pullRequest.headBranch = tracked;
        await saveRecord(older, options);
      },
      status: async () => (await record()).reviewPosts?.[0].status,
    });
  });

Deno.test("a review keeps the branch of its handoff when the run later lists another one", () =>
  withReview(async ({ capture, save, rename, status }) => {
    await rename("renamed");
    await assertRejects(capture, Error, "changed");
    assertEquals(await status(), undefined);
    await rename("feature");
    const captured = await capture();
    await rename("renamed");
    await assertRejects(() => save(captured), Error, "changed");
    assertEquals(await status(), "posting");
    await rename("feature");
    await save(captured);
    assertEquals(await status(), "posted");
  }));

Deno.test("a new list never renames an older review that saved no branch", () =>
  withReview(async ({ capture, save, rename, forget, status }) => {
    await forget("feature");
    // A second refresh sees only the new name, and still does not make it the reviewed one.
    for (let refresh = 0; refresh < 2; refresh++) {
      await rename("renamed");
      await assertRejects(capture, Error, "changed");
      assertEquals(await status(), undefined);
    }
    await rename("feature");
    const captured = await capture();
    assertEquals(captured.headBranch, "feature");
    await save(captured);
    assertEquals(await status(), "posted");
  }));

Deno.test("a new list during a post neither renames an older review nor strands the post", async () => {
  for (const tracked of ["feature", undefined]) {
    await withReview(async ({ capture, save, rename, forget, status }) => {
      await forget(tracked);
      const captured = await capture();
      await rename("renamed");
      await assertRejects(() => save(captured), Error, "changed");
      assertEquals(await status(), "posting");
      await rename("feature");
      await save(captured);
      assertEquals(await status(), "posted");
    });
  }
  // A list that replaced one without a name is no evidence, so the first answer names the branch.
  await withReview(async ({ capture, save, rename, forget, answer }) => {
    await forget();
    await rename("listed");
    answer({ headBranch: "feature" }, { headBranch: "feature" });
    const captured = await capture();
    assertEquals(captured.headBranch, "feature");
    assertEquals(captured.assignment.prAction!.sourceUnknown, undefined);
    await assertRejects(() => save(captured), Error, "changed");
  });
});

Deno.test("a review post keeps the first readable branch through every read and attempt", () =>
  withReview(async ({ capture, save, answer, forget, status }) => {
    const named = (...names: (string | undefined)[]) =>
      answer(...names.map((headBranch) => ({ headBranch })));
    // An older run may have saved no name, or one that Git refuses.
    await forget("bad..branch");
    for (const names of [["feature", "renamed"], [undefined, undefined], ["a..b", "a..b"]]) {
      named(...names);
      await assertRejects(capture, Error, "changed", `${names}`);
    }
    // A reported base that moved starts another attempt, which has to find the same branch.
    const old = "e".repeat(40);
    for (const last of ["renamed", undefined]) {
      const again = { headBranch: last };
      answer({ base: old }, {}, again, again, again, again);
      await assertRejects(capture, Error, "changed", last);
    }
    assertEquals(await status(), undefined);
    answer({ headBranch: "bad..branch" }, { headBranch: "feature" });
    const captured = await capture();
    assertEquals(captured.headBranch, "feature");
    named("renamed", "renamed");
    await assertRejects(() => save(captured), Error, "changed");
    assertEquals(await status(), "posting");
    answer({ base: old }, {}, {}, {});
    await save(captured);
    assertEquals(await status(), "posted");
  }));

Deno.test("a changed head counts even when the answer that shows it names no branch", () =>
  withReview(async ({ capture, save, answer, status }) => {
    const moved = { headBranch: undefined, head: "f".repeat(40) };
    const cases = [[moved], [{}, moved]];
    for (const answers of cases) {
      answer(...answers);
      await assertRejects(capture, Error, "changed");
    }
    answer();
    const captured = await capture();
    for (const answers of cases) {
      answer(...answers);
      await assertRejects(() => save(captured), Error, "changed");
    }
    assertEquals(await status(), "posting");
    answer();
    await save(captured);
  }));

Deno.test("an agy allowance question does not stop an unrelated Codex review while blocking a dependent agy review, and a question for the whole run lets a running review post", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A, {
        readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
        allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
      }),
      repo = "WebJamApps/web-jam-tools",
      headA = "a".repeat(40),
      headB = "1".repeat(40),
      base = "b".repeat(40);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const prA = {
      repository: repo,
      number: 11,
      title: "Codex reviewed PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head: headA,
      base,
      baseBranch: "dev",
    };
    const prB = {
      repository: repo,
      number: 12,
      title: "Agy reviewed PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head: headB,
      base,
      baseBranch: "dev",
    };
    const source = {
      open: () => Promise.resolve([prA, prB]),
      read: (_repo: string, number: number) => Promise.resolve(number === 11 ? prA : prB),
      baseTip: () => Promise.resolve(base),
    };
    await refreshPullRequestRun(run.runId, source, options);

    // 1) Claim an unrelated Codex review on PR #11.
    const codexHandoff = crypto.randomUUID();
    const codexClaim = await claimPullRequestAction(
      run.runId,
      {
        repository: repo,
        number: 11,
        targetKind: "pr",
        skill: "pr-review",
        worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
        pullRequest: { number: 11 },
        prAction: {
          head: headA,
          baseBranch: "dev",
          baseTip: base,
          promptDigest: "c".repeat(64),
          worktree: "/tmp/fixture-11",
          worktreeDigest: "d".repeat(64),
          action: "review",
          reviewer: "Astra",
        },
      },
      codexHandoff,
      options,
    );
    await recordOutcome(run.runId, codexClaim.key, codexHandoff, {
      reportedModel: "gpt-6.3-astra",
      observedEffort: "high",
      sessionRef: SESSION_A,
    }, options);

    // 2) Claim a dependent Antigravity Neon review on PR #12.
    const agyHandoff = crypto.randomUUID();
    const agyAction = {
      head: headB,
      baseBranch: "dev",
      baseTip: base,
      promptDigest: "e".repeat(64),
      worktree: "/tmp/fixture-12",
      worktreeDigest: "f".repeat(64),
      action: "review" as const,
      reviewer: "Neon",
    };
    const agyClaim = await claimPullRequestAction(
      run.runId,
      {
        repository: repo,
        number: 12,
        targetKind: "pr",
        skill: "pr-review",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        pullRequest: { number: 12 },
        prAction: agyAction,
      },
      agyHandoff,
      options,
    );
    await consumeAgyPrLaunch(
      run.runId,
      agyClaim.key,
      agyHandoff,
      "gemini-4-neon-high",
      agyAction,
      options,
    );
    await recordAgyPrStart(
      run.runId,
      agyClaim.key,
      agyHandoff,
      "agy-session-12",
      "gemini-4-neon-high",
      options,
    );

    // Record a missing agy-gemini allowance question (no assignment).
    await recordAllowanceQuestion(
      run.runId,
      "agy-gemini",
      "Capacity for agy-gemini could not be verified.",
      options,
    );

    // Dependent agy-gemini review MUST wait.
    const agyAuthor = "agy — Gemini 4 Neon (High)";
    await assertRejects(
      () =>
        captureReviewPost(
          run.runId,
          agyHandoff,
          repo,
          12,
          headB,
          `Review\n\n🤖 Reviewed by ${agyAuthor}`,
          options,
          source,
          () => Promise.resolve(agyAuthor),
        ),
      Error,
      "pending questions",
    );

    // Unrelated Codex review MUST succeed through capture AND save.
    const codexAuthor = "Codex — GPT-6.3 Astra";
    const codexBody = `Review\n\n🤖 Reviewed by ${codexAuthor}`;
    const codexIdentity = () => Promise.resolve(codexAuthor);
    const capture = await captureReviewPost(
      run.runId,
      codexHandoff,
      repo,
      11,
      headA,
      codexBody,
      options,
      source,
      codexIdentity,
    );
    await saveReviewPost(capture, options, source, codexIdentity);

    const afterCodex = await readRun(run.runId, options);
    if (!("record" in afterCodex)) throw new Error("missing run");
    assertEquals(afterCodex.record.reviewPosts?.map((post) => [post.handoffId, post.status]), [
      [codexHandoff, "posted"],
    ]);

    // Global human approval (no assignment, no allowance) still blocks an unrelated Codex review.
    const prC = { ...prA, number: 13, head: "2".repeat(40) };
    const sourceC = {
      open: () => Promise.resolve([prA, prB, prC]),
      read: () => Promise.resolve(prC),
      baseTip: () => Promise.resolve(base),
    };
    await refreshPullRequestRun(run.runId, sourceC, options);
    const codexHandoff2 = crypto.randomUUID();
    const codexClaim2 = await claimPullRequestAction(
      run.runId,
      {
        repository: repo,
        number: 13,
        targetKind: "pr",
        skill: "pr-review",
        worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
        pullRequest: { number: 13 },
        prAction: {
          head: prC.head,
          baseBranch: "dev",
          baseTip: base,
          promptDigest: "9".repeat(64),
          worktree: "/tmp/fixture-13",
          worktreeDigest: "8".repeat(64),
          action: "review",
          reviewer: "Astra",
        },
      },
      codexHandoff2,
      options,
    );
    await recordOutcome(run.runId, codexClaim2.key, codexHandoff2, {
      reportedModel: "gpt-6.3-astra",
      observedEffort: "high",
      sessionRef: SESSION_A,
    }, options);
    await recordQuestion(run.runId, {
      id: "q-global-approval",
      text: "Approve continuing this run?",
      holds: "run",
      pullRequest: null,
      from: `codex ${SESSION_A}`,
      askedAt: "2026-12-20T18:15:00.000Z",
    }, options);
    const post = () =>
      captureReviewPost(
        run.runId,
        codexHandoff2,
        repo,
        13,
        prC.head,
        codexBody,
        options,
        sourceC,
        codexIdentity,
      );
    // A question for the whole run holds what starts later. This review is running, so it posts.
    await post();
    await recordQuestion(run.runId, {
      id: "q-this-review",
      text: "Keep this review?",
      assignment: codexClaim2.key,
      from: `codex ${SESSION_A}`,
      askedAt: "2026-12-20T18:16:00.000Z",
    }, options);
    await assertRejects(post, Error, "pending questions");
  }));

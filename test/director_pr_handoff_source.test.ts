import { publicationQueue } from "./support/completed_agy.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { challengeCodexOverride } from "../src/director/codex_reservation_override.ts";
import { WEEKLY_WINDOW_MINUTES } from "../src/director/codex_capacity.ts";
import { prepareDirectReview } from "../src/director/direct_review.ts";
import { attestPrAttribution, challengePrAttribution } from "../src/director/pr_attribution.ts";
import { finishPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import {
  githubPrHandoffSource,
  hasPostedReviewForHead,
} from "../src/director/pr_handoff_source.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import {
  attestCodexOverride,
  claimAssignment,
  consumeAgyPrLaunch,
  recordOutcome,
  refreshPullRequestRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { captureReviewPost, saveReviewPost } from "../src/director/review_post.ts";
import type { ReviewEvidence } from "../src/director/review_decision.ts";
import { readRun, runPaths, saveRecord, withFileLock } from "../src/director/store.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  HUMAN_META,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import {
  balance,
  NEON,
  OTHER_RUN,
  REQUEST,
  RESERVATION_CASES,
  sized,
} from "./support/director_reservation_fixture.ts";

Deno.test("base advancement uses the old and new tips and rejects unrelated history", async () => {
  const oldTip = "a".repeat(40), newTip = "b".repeat(40);
  let status = "ahead";
  const source = githubPrHandoffSource("unused", {}, {
    command: (name, args) => {
      assertEquals(name, "gh");
      assertEquals(args, [
        "api",
        `repos/WebJamApps/web-jam-tools/compare/${oldTip}...${newTip}`,
        "--method",
        "GET",
      ]);
      return Promise.resolve(JSON.stringify({
        base_commit: { sha: oldTip },
        merge_base_commit: { sha: status === "ahead" ? oldTip : "c".repeat(40) },
        status,
      }));
    },
  });
  await source.baseAdvanced!("WebJamApps/web-jam-tools", oldTip, newTip);
  status = "diverged";
  await assertRejects(() => source.baseAdvanced!("WebJamApps/web-jam-tools", oldTip, newTip));
});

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
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    let reads = 0;
    // The source branch that each next read names, when it is not every other one.
    let named: (string | undefined)[] = [];
    const prs = {
      open: () => Promise.resolve([pr]),
      // Every other answer leaves the source branch out.
      read: () =>
        Promise.resolve(
          named.length
            ? { ...pr, headBranch: named.shift() }
            : ++reads % 2
            ? pr
            : { ...pr, headBranch: undefined },
        ),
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
    let queueReviews: unknown[] = [];
    // Another signed review of the same moment, which leaves unclear which one is the newest.
    const submittedAt = new Date(Date.now() + 10_000).toISOString();
    let tied: string[] = [];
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
            findings: { reviews: queueReviews, comments: [] },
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
    const checkedModels: string[] = [];
    const dependencies: NonNullable<Parameters<typeof githubPrHandoffSource>[2]> = {
      attribution,
      pullRequests: prs,
      queue,
      native: () => Promise.resolve([]),
      capacity: (worker) => {
        checkedModels.push(worker.model);
        return Promise.resolve(true);
      },
      ranks: () => Promise.resolve({ terra: 1, sonnet: 1, astra: 2 }),
      effort: () => Promise.resolve(["high"]),
      fingerprint: () => Promise.resolve("c".repeat(64)),
      stopped: () => Promise.resolve(true),
      workerAuthor: () => Promise.resolve("Codex — GPT-6.3 Astra"),
      command: (name) =>
        name === "git" ? Promise.resolve(`https://github.com/${repo}.git`) : Promise.resolve(
          JSON.stringify({
            number: 7,
            state: "OPEN",
            headRefName: pr.headBranch,
            headRefOid: head,
            headRepository: { nameWithOwner: repo },
            baseRefName: "dev",
            baseRefOid: base,
            reviews: [
              ...tied.map((body) => ({ body, submittedAt, commit: { oid: head } })),
              { body, submittedAt, commit: { oid: reviewedCommit } },
            ],
            comments: [],
          }),
        ),
    };
    const source = githubPrHandoffSource(run.runId, director, dependencies);
    for (
      const worker of [
        { tool: "codex", model: "gpt-6.2-sol" },
        { tool: "agy", model: "claude-opus-5-5-high" },
        { tool: "claude-code", model: "claude-fable-5-2", ultracode: false },
      ] as const
    ) {
      const selection = await source.select(repo, 7, { ...worker, effort: "high" }, "pr-review");
      assertEquals(selection.eligible, false);
    }
    assertEquals(checkedModels, []);
    const sonnet = { tool: "agy" as const, model: "claude-sonnet-5-5-high", effort: "high" };
    const before = await readRun(run.runId, director);
    for (const count of [0, 1, 12]) {
      const failed = githubPrHandoffSource(run.runId, {
        ...director,
        readTerminalOrigin: () => Promise.resolve(undefined),
        readExternalJobs: () =>
          Promise.resolve(Array.from({ length: count }, (_, i) => ({ id: `possible-${i}` }))),
      }, dependencies);
      await assertRejects(
        () => failed.select(repo, 7, sonnet, "pr-review"),
        Error,
        "Terminal origin",
      );
      assertEquals(await readRun(run.runId, director), before);
    }
    const selection = await source.select(repo, 7, sonnet, "pr-review");
    assertEquals(selection.eligible, true);
    assertEquals(selection.workerSettingsVerified, true);
    assertEquals(checkedModels, [sonnet.model]);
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
    queueReviews = [{ body, submittedAt: new Date().toISOString(), commit: { oid: head } }];
    await assertRejects(
      () =>
        source.select(
          repo,
          7,
          { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
          "pr-review",
        ),
      Error,
      "already reached GitHub",
    );
    tied = [body.replace("✅ Passed", "✅ Read")];
    await assertRejects(
      () => finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director),
      Error,
      "current signed review by the assigned worker",
    );
    tied = [];
    for (const answers of [["renamed"], [undefined, "renamed"], ["feature", undefined, "a..b"]]) {
      named = [...answers];
      await assertRejects(
        () => finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director),
        Error,
        undefined,
        `${answers}`,
      );
    }
    // Every answer and the list itself agree on a new name, which the review was not prepared on.
    const renameTo = async (name: string) => {
      pr.headBranch = name;
      named = [];
      reads = 0;
      await refreshPullRequestRun(run.runId, prs, director);
    };
    await renameTo("renamed");
    await assertRejects(
      () => finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director),
      Error,
    );
    await renameTo("feature");
    assertEquals(
      (await finishPrHandoff(run.runId, prepared.key, prepared.handoffId, source, director)).status,
      "completed",
    );
    const saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.assignments[0].prAction?.headBranch, "feature");
    const partialBody = "Findings from the assigned worker\n🤖 Reviewed by Codex — GPT-6.3 Astra";
    const withPost = structuredClone(saved.record);
    withPost.reviewPosts![0].bodyDigest = await invocationDigest(partialBody);
    const result = { reviews: [{ body: partialBody, commit: { oid: head } }], comments: [] };
    assertEquals(await hasPostedReviewForHead(result, head, repo, 7, base, [withPost]), true);
    assertEquals(await hasPostedReviewForHead(result, head, repo, 8, base, [withPost]), false);
    assertEquals(
      await hasPostedReviewForHead(result, head, repo, 7, "f".repeat(40), [withPost]),
      false,
    );
    assertEquals(
      await hasPostedReviewForHead(
        { ...result, reviews: [{ ...result.reviews[0], body: partialBody + " altered" }] },
        head,
        repo,
        7,
        base,
        [withPost],
      ),
      false,
    );
    await assertRejects(
      () => hasPostedReviewForHead({ reviews: [null] }, head, repo, 7, base, [withPost]),
      Error,
      "malformed",
    );
    assertEquals(
      saved.record.reviewReceipts?.map((
        receipt,
      ) => [receipt.head, receipt.baseTip, receipt.reviewer]),
      [[head, base, "Codex — GPT-6.3 Astra"]],
    );
  }));

Deno.test("PR review handoff verifies live Codex weekly-only capacity, blocks failures, shares timeout question, and retires it on recovery", () =>
  withDirectorFixture(async (fixture) => {
    const now = new Date("2026-12-20T18:11:00.000Z");
    const futureReset = Math.floor(Date.parse("2026-12-27T18:00:00.000Z") / 1000);
    await fixture.session(SESSION_A, {
      meta: {
        ...HUMAN_META,
        account_scoped: true,
        creator_account_id: "acct-codex-1",
        model_provider: "openai",
      },
    });
    await fixture.invocation(SESSION_A, "prs web-jam-tools", new Date(now.getTime() - 3000));
    await Deno.writeTextFile(
      fixture.sessionPath(SESSION_A),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-20T18:10:00.000Z",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: {
              used_percent: 16,
              window_minutes: WEEKLY_WINDOW_MINUTES,
              resets_at: futureReset,
            },
            secondary: null,
          },
        },
      }) + "\n",
      { append: true },
    );

    let nextAccount: unknown = undefined;
    const director = fixture.options(SESSION_A, {
      now: () => now,
      readCodexAccount: () => Promise.resolve(nextAccount),
    });
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    const pr = {
      repository: repo,
      number: 11,
      title: "Worker change",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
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
          ref: { repo, number: 11 },
          head,
          baseTip: base,
          body: "Work\n\n🤖 Work by Claude Code — Claude Opus 5.5",
          commits: [head],
          comments: [],
        }),
      label: () => Promise.resolve("Opus"),
    };
    const challenge = await challengePrAttribution(
      run.runId,
      { repo, number: 11 },
      director,
      attribution,
    );
    await attestPrAttribution(
      run.runId,
      { repo, number: 11 },
      {
        digest: challenge.digest,
        contributors: [{ commit: head, source: "body", model: "Opus" }],
      },
      director,
      attribution,
    );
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
    let nativeWorkers: string[] = ["/root/one", "/root/two", "/root/three"];
    const makeSource = () =>
      githubPrHandoffSource(run.runId, director, {
        attribution,
        pullRequests: prs,
        queue,
        native: () => Promise.resolve(nativeWorkers),
        ranks: () => Promise.resolve({ sol: 4, opus: 4, astra: 5 }),
        effort: () => Promise.resolve(["high"]),
        fingerprint: () => Promise.resolve("c".repeat(64)),
        command: () => Promise.resolve(`https://github.com/${repo}.git`),
      });
    const reviewRequest = {
      repository: repo,
      number: 11,
      skill: "pr-review" as const,
      worker: { tool: "codex" as const, model: "gpt-6.3-astra", effort: "high" },
      worktree: "/tmp/fixture",
      instructions: "Review Claude PR independently.",
    };

    // 1) When terminal is full, refuse without asking a Codex capacity question.
    await assertRejects(() => preparePrHandoff(run.runId, reviewRequest, makeSource(), director));
    let saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.length, 0);

    // 2) Once a place opens and app server times out, refuse and share 1 question across retries.
    nativeWorkers = [];
    await assertRejects(() => preparePrHandoff(run.runId, reviewRequest, makeSource(), director));
    await assertRejects(() => preparePrHandoff(run.runId, reviewRequest, makeSource(), director));
    saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.filter((q) => !q.answer).length, 1);

    // A selection under the run's lock judges the same, and neither waits for that lock nor asks.
    saved.record.pendingQuestions = [];
    await saveRecord(saved.record, director);
    const { repository, number, worker, skill } = reviewRequest;
    const locked = await withFileLock(
      runPaths(run.runId, director).lock,
      () => makeSource().select(repository, number, worker, skill, undefined, true),
      director,
    );
    saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals([locked.eligible, saved.record.pendingQuestions], [false, []]);
    await assertRejects(() => preparePrHandoff(run.runId, reviewRequest, makeSource(), director));

    // 3) Denied account retires the missing-fact question (now known denied) and still blocks launch.
    nextAccount = {
      ordinaryUsageAllowed: false,
      accountId: "acct-codex-1",
      rateLimits: {},
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 16,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: futureReset,
          },
          secondary: null,
        },
      },
    };
    await assertRejects(() => preparePrHandoff(run.runId, reviewRequest, makeSource(), director));
    saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.filter((q) => !q.answer).length, 0);

    // 4) Changed account also blocks launch.
    nextAccount = {
      ordinaryUsageAllowed: true,
      accountId: "acct-other-2",
      rateLimits: {},
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 16,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: futureReset,
          },
          secondary: null,
        },
      },
    };
    await assertRejects(() => preparePrHandoff(run.runId, reviewRequest, makeSource(), director));

    // 5) Valid weekly-only response for the verified account retires any open question and succeeds!
    nextAccount = {
      ordinaryUsageAllowed: true,
      accountId: "acct-codex-1",
      rateLimits: {},
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          primary: {
            usedPercent: 16,
            windowDurationMins: WEEKLY_WINDOW_MINUTES,
            resetsAt: futureReset,
          },
          secondary: null,
          spendControlReached: false,
          rateLimitReachedType: null,
        },
      },
    };
    // The live weekly reading is valid, but a different run already reserved 44%.
    await fixture.session(SESSION_B);
    const elsewhere = fixture.options(SESSION_B, {
      now: () => new Date(now.getTime() - 2000),
      allowanceMinimums: { codex: 0.44 },
      readAllowanceBalances: () => Promise.resolve({ codex: [1] }),
    });
    const epic = await startRun(EPIC_SCOPE, elsewhere);
    await claimAssignment(epic.runId, {
      repository: repo,
      number: 12,
      skill: "work-issue",
      worker: reviewRequest.worker,
    }, elsewhere);
    director.allowanceMinimums = { codex: 0.08 };
    director.readAllowanceBalances = () => Promise.resolve({ codex: [0.25] });
    await assertRejects(() => preparePrHandoff(run.runId, reviewRequest, makeSource(), director));
    await fixture.human(
      SESSION_A,
      "Proceed despite the earlier Codex reservations",
      new Date(now.getTime() - 1000),
    );
    const override = await challengeCodexOverride(run.runId, director);
    await attestCodexOverride(run.runId, {
      digest: override.digest,
      acceptExistingCodexReservations: true,
    }, director);
    const prepared = await preparePrHandoff(run.runId, reviewRequest, makeSource(), director);
    assertEquals(prepared.key, `pr:${repo}#11`);
    saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.filter((q) => !q.answer).length, 0);
  }));

Deno.test("Last-place trial: Director claims 3rd place, races issue vs PR review atomically, releases finished repair and keeps direct review place-free", () =>
  withDirectorFixture(async (fixture) => {
    const pane = {
      socketPath: "/tmp/tmux-1000/default",
      serverPid: 101,
      paneId: "%1",
      panePid: 102,
      paneTty: "/dev/pts/1",
    };
    const terminalB = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/default:101:%2",
      tmuxSocket: "/tmp/tmux-1000/default",
      tmuxServerPid: 101,
      tmuxPane: "%2",
      tty: "/dev/pts/2",
    };
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "work on the Director epic");
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, "prs web-jam-tools");
    // Ensure turn_context has effort for direct review in SESSION_B.
    await Deno.writeTextFile(
      fixture.sessionPath(SESSION_B),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.3-astra", effort: "high" },
      }) + "\n",
      { append: true },
    );

    const allowanceEvidence = {
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9], "agy-gemini": [0.9], "claude-code": [0.9] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1, "claude-code": 0.1 },
    };
    const sharedPane = (session: string) => {
      const env: Record<string, string | undefined> = {
        ...fixture.env(session),
        TMUX: `${pane.socketPath},${pane.serverPid},0`,
        TMUX_PANE: pane.paneId,
      };
      return fixture.options(session, {
        ...allowanceEvidence,
        env: (name) => env[name],
        readTmuxPane: () => Promise.resolve(pane),
        readCallerPids: () => Promise.resolve([9001, 667199, 4517, 1]),
        verifySharedCodexTerminal: (_pane, _key, thread, purpose) =>
          Promise.resolve({
            ok: thread === session && purpose === "capacity",
            pairingKey: "667199:4517:103:102:2992040-2994729",
          }),
      });
    };
    const optsA = sharedPane(SESSION_A);
    const optsB = sharedPane(SESSION_B);
    const optsOtherTerminal = fixture.options(SESSION_B, {
      ...allowanceEvidence,
      readTerminalOrigin: () => Promise.resolve(terminalB),
    });

    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const epicRun = await startRun(EPIC_SCOPE, optsA);
    const prRun = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, optsB);
    const makePr = (number: number) => ({
      repository: repo,
      number,
      title: `PR ${number}`,
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    });
    const pr7 = makePr(7);
    const pr8 = makePr(8);
    const pr9 = makePr(9);
    const prs = {
      open: () => Promise.resolve([pr7, pr8, pr9]),
      read: (_r: string, n: number) => Promise.resolve(n === 7 ? pr7 : n === 8 ? pr8 : pr9),
      baseTip: () => Promise.resolve(base),
    };
    await refreshPullRequestRun(prRun.runId, prs, optsB);

    const attribution = {
      read: (_r: { repo: string; number: number }) =>
        Promise.resolve({
          ref: _r,
          head,
          baseTip: base,
          body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
          commits: [head],
          comments: [],
        }),
      label: () => Promise.resolve("Terra"),
    };
    for (const num of [7, 8, 9]) {
      const ch = await challengePrAttribution(
        prRun.runId,
        { repo, number: num },
        optsB,
        attribution,
      );
      await attestPrAttribution(
        prRun.runId,
        { repo, number: num },
        { digest: ch.digest, contributors: [{ commit: head, source: "body", model: "Terra" }] },
        optsB,
        attribution,
      );
    }

    // Occupy 2 places in Terminal A (two live issue workers in epicRun).
    await claimAssignment(epicRun.runId, {
      repository: repo,
      number: 101,
      skill: "work-issue",
      worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
    }, optsA);
    await claimAssignment(epicRun.runId, {
      repository: repo,
      number: 102,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, optsA);

    const makeQueue = (num: number) => ({
      inspect: () =>
        Promise.resolve({
          pullRequest: num === 7 ? pr7 : num === 8 ? pr8 : pr9,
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
    });
    const makeSource = (num: number, dirOpts = optsB) =>
      githubPrHandoffSource(prRun.runId, dirOpts, {
        attribution,
        pullRequests: prs,
        queue: makeQueue(num),
        native: () => Promise.resolve([]),
        capacity: () => Promise.resolve(true),
        ranks: () => Promise.resolve({ terra: 1, neon: 2, astra: 5 }),
        effort: () => Promise.resolve(["high"]),
        fingerprint: () => Promise.resolve("c".repeat(64)),
        command: () => Promise.resolve(`https://github.com/${repo}.git`),
      });

    // Race an issue launch against a PR review for the 3rd (last) place in Terminal A!
    const [issueRace, prRace] = await Promise.allSettled([
      claimAssignment(epicRun.runId, {
        repository: repo,
        number: 103,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
      }, optsA),
      preparePrHandoff(
        prRun.runId,
        {
          repository: repo,
          number: 7,
          skill: "pr-review",
          worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
          worktree: "/tmp/fixture-pr7",
          instructions: "Review independently.",
        },
        makeSource(7),
        optsB,
      ),
    ]);
    const wins = [issueRace, prRace].filter((r) => r.status === "fulfilled");
    const losses = [issueRace, prRace].filter((r) => r.status === "rejected");
    assertEquals(wins.length, 1, "Exactly one competitor must win the last place");
    assertEquals(losses.length, 1, "The other competitor must be refused under ownership lock");

    // With Terminal A now full (3/3), a direct coordinator review by Astra takes 0 background places!
    const direct = await prepareDirectReview(
      prRun.runId,
      {
        repository: repo,
        number: 8,
        worktree: "/tmp/fixture-pr8",
        instructions: "Direct Astra review.",
      },
      makeSource(8),
      optsB,
    );
    assertEquals(direct.direct, true);

    // Release the winning 3rd reservation as notStarted -> frees the 3rd place immediately!
    if (issueRace.status === "fulfilled") {
      await recordOutcome(
        epicRun.runId,
        issueRace.value.key,
        issueRace.value.handoffId,
        { notStarted: true },
        optsA,
      );
      // Now PR #7 can claim the freed 3rd place!
      const prepared7 = await preparePrHandoff(
        prRun.runId,
        {
          repository: repo,
          number: 7,
          skill: "pr-review",
          worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
          worktree: "/tmp/fixture-pr7",
          instructions: "Review independently.",
        },
        makeSource(7),
        optsB,
      );
      assertEquals(prepared7.key, `pr:${repo}#7`);
      // Finish PR #7's turn (keeping its claim!) -> releases its place so #103 can start,
      // while duplicate pickup of PR #7 is still refused!
      await recordOutcome(prRun.runId, prepared7.key, prepared7.handoffId, {
        reportedModel: "gemini-4-neon-high",
        observedEffort: "high",
        sessionRef: "conv-pr7",
        turnStatus: "finished",
      }, optsB);
      await assertRejects(() =>
        preparePrHandoff(
          prRun.runId,
          {
            repository: repo,
            number: 7,
            skill: "pr-review",
            worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
            worktree: "/tmp/fixture-pr7",
            instructions: "Duplicate review must fail.",
          },
          makeSource(7),
          optsB,
        )
      );
      const claim103 = await claimAssignment(epicRun.runId, {
        repository: repo,
        number: 103,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
      }, optsA);
      assertEquals(claim103.key, `${repo}#103`);
    } else if (prRace.status === "fulfilled") {
      await recordOutcome(
        prRun.runId,
        prRace.value.key,
        prRace.value.handoffId,
        { notStarted: true },
        optsB,
      );
      const claim103 = await claimAssignment(epicRun.runId, {
        repository: repo,
        number: 103,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
      }, optsA);
      assertEquals(claim103.key, `${repo}#103`);
    }

    // Even with Terminal A full (3/3), Terminal B is completely free to start PR #9!
    const prepared9 = await preparePrHandoff(
      prRun.runId,
      {
        repository: repo,
        number: 9,
        skill: "pr-review",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        worktree: "/tmp/fixture-pr9",
        instructions: "Review in Terminal B.",
      },
      makeSource(9, optsOtherTerminal),
      optsOtherTerminal,
    );
    assertEquals(prepared9.key, `pr:${repo}#9`);
  }));

async function astraPr(fixture: DirectorFixture) {
  await fixture.session(SESSION_A);
  await fixture.invocation(SESSION_A, "prs web-jam-tools");
  const director = fixture.options(SESSION_A);
  const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
  const pr = {
    repository: repo,
    number: 15,
    title: "Reviewed PR",
    state: "open" as const,
    draft: false,
    owner: "author",
    headRepository: repo,
    headBranch: "feature",
    head,
    base,
    baseBranch: "dev",
  };
  const prs = {
    open: () => Promise.resolve([pr]),
    read: () => Promise.resolve(pr),
    baseTip: () => Promise.resolve(base),
  };
  const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
  await refreshPullRequestRun(run.runId, prs, director);
  const attribution = {
    read: () =>
      Promise.resolve({
        ref: { repo, number: 15 },
        head,
        baseTip: base,
        body: "Work\n\n🤖 Work by Codex — GPT-6.3 Astra",
        commits: [head],
        comments: [],
      }),
    label: () => Promise.resolve("Astra"),
  };
  const challenge = await challengePrAttribution(
    run.runId,
    { repo, number: 15 },
    director,
    attribution,
  );
  await attestPrAttribution(
    run.runId,
    { repo, number: 15 },
    {
      digest: challenge.digest,
      contributors: [{ commit: head, source: "body", model: "Astra" }],
    },
    director,
    attribution,
  );
  const review: ReviewEvidence = {
    findings: { reviews: [], comments: [] },
    head,
    baseTip: base,
    reviewedHead: "",
    reviewedBaseTip: "",
    reviewer: "",
    independent: null,
    checks: "passed",
    mergeable: "clean",
  };
  const dependencies = {
    attribution,
    pullRequests: prs,
    queue: {
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review,
        }),
    },
    native: () => Promise.resolve([]),
    effort: () => Promise.resolve(["high"]),
    ranks: () => Promise.resolve({ astra: 2, opus: 2, neon: 2, sonnet: 1 }),
    fingerprint: () => Promise.resolve("c".repeat(64)),
    command: (_name: string, args: string[]) =>
      Promise.resolve(args[0] === "rev-parse" ? head : `https://github.com/${repo}.git`),
  };
  return { director, repo, run, head, base, review, dependencies };
}

Deno.test("production PR handoff source permits unrelated feedback on head", () =>
  withDirectorFixture(async (fixture) => {
    const { director, repo, run, head, review: evidence, dependencies } = await astraPr(fixture);
    evidence.findings = {
      reviews: [{
        body: "Please check this line.",
        submittedAt: "2026-12-20T12:00:00.000Z",
        commit: { oid: head },
      }],
      comments: [],
    };
    const source = githubPrHandoffSource(run.runId, director, {
      ...dependencies,
      capacity: () => Promise.resolve(true),
    });
    const opus = {
      tool: "claude-code" as const,
      model: "claude-opus-5-6",
      effort: "high",
      ultracode: false,
    };
    const review = await source.select(repo, 15, opus, "pr-review");
    assertEquals(review.eligible, true);
    assertEquals(review.workerSettingsVerified, true);
    assertEquals(review.reviewer, "opus");
    const legacy = { ...opus, model: "claude-opus-5-5" };
    assertEquals((await source.select(repo, 15, legacy, "pr-review")).eligible, false);
    const worker = { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" };
    assertEquals((await source.select(repo, 15, worker, "pr-review")).eligible, true);
    evidence.findings = {
      reviews: [{
        body: "## PR Review Summary\n**✅ Approved**\n\n🤖 Reviewed by agy — Gemini Neon",
        submittedAt: "2026-12-20T12:00:00.000Z",
        commit: { oid: head },
      }],
      comments: [],
    };
    await assertRejects(
      () => source.select(repo, 15, worker, "pr-review"),
      Error,
      "already reached GitHub",
    );
    // An older review on a prior commit does not block reviewing the new head.
    evidence.findings = {
      reviews: [{
        body: "## PR Review Summary\n**🛑 Changes Requested**",
        submittedAt: "2026-12-20T10:00:00.000Z",
        commit: { oid: "9".repeat(40) },
      }],
      comments: [],
    };
    const selected = await source.select(repo, 15, worker, "pr-review");
    assertEquals(selected.eligible, true);
    assertEquals(selected.action, "review");
  }));

const astraWorker = { tool: "codex" as const, model: "gpt-6.3-astra", effort: "high" };

Deno.test("Must Fix and failed checks return to Astra, with Opus 5.6 review when Neon is unavailable", () =>
  withDirectorFixture(async (fixture) => {
    const { director, repo, run, head, base, review, dependencies } = await astraPr(fixture);
    const reviewer = "Claude Code — Claude Opus 5.6";
    review.reviewedHead = head;
    review.reviewedBaseTip = base;
    review.independent = true;
    review.reviewer = reviewer;
    review.findings = {
      reviews: [{
        body: `## PR Review Summary
**🛑 Changes Requested**

### 🛑 Must Fix Items
- 🛑 Correct the repair route.

### Checklist Verification
- **Scope**: ✅ In scope.

### Suggestions
✅ None

### Nits
✅ None

🤖 Reviewed by ${reviewer}`,
        submittedAt: "2026-12-20T12:00:00.000Z",
        commit: { oid: head },
      }],
      comments: [],
    };
    const probes: string[] = [];
    let neonAvailable = true, opusAvailable = true;
    const source = githubPrHandoffSource(run.runId, director, {
      ...dependencies,
      capacity: (worker) => {
        probes.push(worker.model);
        return Promise.resolve(
          worker.tool === "codex" ||
            (worker.model === "claude-opus-5-6" && opusAvailable) ||
            (worker.model === "gemini-4-neon-high" && neonAvailable),
        );
      },
    });
    const select = () => source.select(repo, 15, astraWorker, "fix-pr");
    assertEquals((await select()).reviewer, "neon");
    neonAvailable = false;
    probes.length = 0;
    const repair = await select();
    assertEquals(repair.action, "fix-implementer");
    assertEquals(repair.eligible, true, JSON.stringify(repair));
    assertEquals(repair.reviewer, "opus");
    assertEquals([...new Set(probes)], [
      astraWorker.model,
      "gemini-4-neon-high",
      "claude-opus-5-6",
    ]);
    review.checks = "failed";
    review.findings = { reviews: [], comments: [] };
    assertEquals((await select()).eligible, true);
    opusAvailable = false;
    assertEquals((await select()).eligible, false);
    opusAvailable = true;
    const terra = { ...astraWorker, model: "gpt-6.1-terra" };
    assertEquals((await source.select(repo, 15, terra, "fix-pr")).eligible, false);

    const minimums = { codex: 0.08, "claude-code": 0.12 };
    director.allowanceMinimums = minimums;
    director.readAllowanceBalances = () =>
      Promise.resolve({ codex: [0.5], "claude-code": [0.12, 0.5] });
    await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 15,
        skill: "fix-pr",
        worker: astraWorker,
        worktree: fixture.root,
        instructions: "Repair the failing checks",
      },
      source,
      director,
    );
    const saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    const [assignment] = saved.record.assignments;
    assertEquals(assignment.prAction?.reviewer, "opus");
    const reservation = assignment.handoffs[0].allowanceReservation;
    assertEquals(reservation?.allowances, ["codex", "claude-code"]);
    assertEquals(reservation?.minimums, minimums);
  }));

Deno.test("Astra repairs check both Claude windows against other Opus reservations", () =>
  withDirectorFixture(async (fixture) => {
    const { director, repo, run, review, dependencies } = await astraPr(fixture);
    review.checks = "failed";
    await fixture.session(SESSION_B);
    const other = fixture.options(SESSION_B, {
      allowanceMinimums: { "claude-code": 0.2, codex: 0.1 },
      readAllowanceBalances: () => Promise.resolve({ "claude-code": [1, 1], codex: [1] }),
    });
    const epic = await startRun(EPIC_SCOPE, other);
    await claimAssignment(epic.runId, {
      repository: repo,
      number: 19,
      skill: "work-issue",
      worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
    }, other);
    director.allowanceMinimums = { codex: 0.08, "claude-code": 0.12 };
    director.readCodexAccount = () =>
      Promise.resolve({
        ordinaryUsageAllowed: true,
        accountId: "fixture",
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: {
              usedPercent: 10,
              windowDurationMins: WEEKLY_WINDOW_MINUTES,
              resetsAt: Math.floor(Date.now() / 1000) + 3600,
            },
            secondary: null,
          },
        },
      });
    const source = githubPrHandoffSource(run.runId, director, dependencies);
    const eligible = async (remaining: number[]) => {
      director.claudeCapacityCache = {
        reading: {
          started: performance.now(),
          result: Promise.resolve({ status: "available", remaining }),
        },
      };
      director.readAllowanceBalances = () =>
        Promise.resolve({ "claude-code": remaining, codex: [0.9] });
      return (await source.select(repo, 15, astraWorker, "fix-pr")).eligible;
    };
    assertEquals(await eligible([0.3199, 0.8]), false);
    assertEquals(await eligible([0.8, 0.3199]), false);
    assertEquals(await eligible([0.32, 0.8]), true);
  }));

Deno.test("Helium can bring a branch up to date and a coding worker outside that lane cannot", () =>
  withDirectorFixture(async (fixture) => {
    const { director, repo, run, dependencies } = await astraPr(fixture);
    const source = githubPrHandoffSource(run.runId, director, {
      ...dependencies,
      capacity: () => Promise.resolve(true),
      ranks: () => Promise.resolve({ helium: 1, astra: 2, opus: 2, neon: 2 }),
      queue: {
        inspect: async () => {
          const item = await dependencies.queue.inspect();
          return { ...item, branch: { ...item.branch, state: "behind" as const } };
        },
      },
    });
    for (const [model, eligible] of [["gemini-helium-high", true], ["gemini-4-neon-high", false]]) {
      const worker = { tool: "agy" as const, model: String(model), effort: "high" };
      const selection = await source.select(repo, 15, worker, "fix-pr");
      assertEquals([selection.action, selection.eligible], ["repair-base", eligible], worker.model);
    }
  }));

Deno.test("expired hook allows a single repair handoff and refuses a conflict before delivery", async () => {
  for (const conflict of [false, true]) {
    await withDirectorFixture(async (fx) => {
      const { reserve, queue, runId, options, pr, pulls, pathToRepair, digest, log } =
        await publicationQueue(fx);
      await reserve();
      const target = {
        repository: pr.repository,
        number: 7,
        skill: "fix-pr" as const,
        worktree: pathToRepair,
        worker: { tool: "codex" as const, model: "gpt-6.1-terra", effort: "xhigh" as const },
        instructions: "Update the branch",
      };
      const source = () => {
        const handoff = githubPrHandoffSource(runId, options, {
          queue: queue(),
          pullRequests: pulls,
        });
        handoff.select = () =>
          Promise.resolve({
            eligible: true,
            workerSettingsVerified: true,
            contributors: ["Neon", "Terra"],
            model: target.worker.model,
            skill: target.skill,
            action: "repair-base",
            reviewer: "Astra",
            reason: "Independent review",
          });
        handoff.checkout = async () => {
          if (conflict) await Deno.writeTextFile(log, "{bad");
          return digest;
        };
        return handoff;
      };
      const deliver = () => preparePrHandoff(runId, target, source(), options);
      if (conflict) await assertRejects(deliver);
      else {
        assertEquals((await deliver()).key, "pr:" + pr.repository + "#7");
        await assertRejects(deliver);
      }
      const saved = await readRun(runId, options);
      if (!("record" in saved)) throw new Error("unreadable");
      assertEquals(
        saved.record.assignments.filter((a) => a.status === "intended").length,
        conflict ? 0 : 1,
      );
      assertEquals(saved.record.repairCheckouts?.length, 1);
      assertEquals(saved.record.repairCheckouts?.[0].status, conflict ? "created" : "consumed");
      assertEquals(saved.record.approvals, []);
    });
  }
});
Deno.test("installed review selection reads live balances against another Director's reservations", () =>
  withDirectorFixture(async (fixture) => {
    // No injected capacity or balances: the real reader calls this stand-in for `agy usage`.
    const bin = `${fixture.root}/bin`, usage = `${fixture.root}/usage`;
    await Deno.mkdir(bin);
    await Deno.writeTextFile(`${bin}/agy`, `#!/bin/sh\ncat '${usage}'\n`, { mode: 0o755 });
    const now = new Date("2026-12-20T12:00:00Z");
    const report = async (remaining: number) => {
      const buckets = ["weekly", "5h"].map((window) => ({
        window,
        remaining_fraction: remaining,
        reset_time: "2026-12-20T16:00:00Z",
      }));
      await Deno.writeTextFile(
        usage,
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: ["Gemini Models", "Claude and GPT models"].map((name) => ({ name, buckets })),
            },
          },
        }),
      );
    };
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const env = {
      ...fixture.env(SESSION_A),
      PATH: `${bin}:${Deno.env.get("PATH") ?? "/usr/bin:/bin"}`,
    } as Record<string, string>;
    const director = fixture.options(SESSION_A, {
      env: (name) => env[name],
      now: () => now,
      readTerminalOrigin: () => Promise.resolve({ kind: "session", id: "session:fixture" }),
    });
    const repo = EPIC_SCOPE.repository, head = "a".repeat(40), base = "b".repeat(40);
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    const pr = {
      repository: repo,
      number: 7,
      title: "PR 7",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "fix/pr-7",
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
    const ref = { repo, number: 7 };
    const attribution = {
      read: () =>
        Promise.resolve({
          ref,
          head,
          baseTip: base,
          body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
          commits: [head],
          comments: [],
        }),
      label: () => Promise.resolve("Terra"),
    };
    const challenge = await challengePrAttribution(run.runId, ref, director, attribution);
    await attestPrAttribution(
      run.runId,
      ref,
      {
        digest: challenge.digest,
        contributors: [{ commit: head, source: "body", model: "Terra" }],
      },
      director,
      attribution,
    );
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
      ranks: () => Promise.resolve({ terra: 1, neon: 2, astra: 5 }),
      fingerprint: () => Promise.resolve("c".repeat(64)),
      command: () => Promise.resolve(`https://github.com/${repo}.git`),
    });
    const eligible = async () => (await source.select(repo, 7, NEON, "pr-review", false)).eligible;
    await Deno.mkdir(runPaths(OTHER_RUN, director).dir, { recursive: true });
    await saveRecord(RESERVATION_CASES[0].run(), director);
    await report(0.9);
    // Without an estimate for this review, the shared total cannot be checked.
    assertEquals(await eligible(), false);
    const allowance = "agy-gemini" as const;
    await updateRun(
      run.runId,
      (record) => ({ ...record, planJudgments: { minimums: { [allowance]: REQUEST } } }),
      director,
    );
    for (const item of RESERVATION_CASES) {
      await saveRecord(item.run(), director);
      await report(balance(item, allowance, REQUEST));
      assertEquals(await eligible(), sized(item, allowance), item.name);
      await report(balance(item, allowance, REQUEST - 0.001));
      assertEquals(await eligible(), false, item.name);
    }
    // The prepared review keeps its own reservation until launch, and cannot launch once released.
    await saveRecord(RESERVATION_CASES[1].run(), director);
    await report(REQUEST);
    const prepared = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 7,
        skill: "pr-review",
        worker: NEON,
        worktree: "/tmp/fixture",
        instructions: "Review independently.",
      },
      source,
      director,
    );
    const saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    const assignment = saved.record.assignments[0];
    const kept = structuredClone(saved.record);
    assignment.handoffs[0].allowanceReservation!.releasedAt = now.toISOString();
    await saveRecord(saved.record, director);
    const launch = () =>
      consumeAgyPrLaunch(
        run.runId,
        prepared.key,
        prepared.handoffId,
        NEON.model,
        assignment.prAction!,
        director,
      );
    await assertRejects(launch, Error, "already released");
    await saveRecord(kept, director);
    await launch();
  }));

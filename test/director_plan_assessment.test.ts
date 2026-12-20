import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { WEEKLY_WINDOW_MINUTES } from "../src/director/codex_capacity.ts";
import {
  attestOperatorAvailability,
  attestOperatorLimit,
  challengeOperatorLimit,
  inspectOperatorCapacity,
} from "../src/director/operator_capacity.ts";
import { githubPlanSource, planningCapacities } from "../src/director/plan_assessment.ts";
import { startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  HUMAN_META,
  SESSION_A,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const capacities = () =>
  Promise.resolve({
    codex: { status: "available" as const, remaining: [0.9, 0.9] },
    "claude-code": { status: "unknown" as const, remaining: [] },
    "agy-gemini": { status: "unknown" as const, remaining: [] },
    "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
  });

const repo = "WebJamApps/web-jam-tools";
const rawPr = (
  number: number,
  overrides: {
    state?: "open" | "closed";
    merged_at?: string | null;
    body?: string | null;
    headRef?: string;
    headSha?: string;
    baseRef?: string;
    baseRepo?: string;
  } = {},
) => ({
  number,
  state: overrides.state ?? "closed",
  merged_at: overrides.merged_at ?? null,
  body: overrides.body ?? "unrelated",
  head: {
    ref: overrides.headRef ?? "other",
    sha: overrides.headSha ?? "a".repeat(40),
    repo: { full_name: overrides.baseRepo ?? repo },
  },
  base: {
    ref: overrides.baseRef ?? "dev",
    repo: { full_name: overrides.baseRepo ?? repo },
  },
});

Deno.test("PR history is paginated once per repository, including after 1000 entries", async () => {
  const rows = Array.from(
    { length: 1105 },
    (_, index) => rawPr(index + 1),
  );
  rows[10] = rawPr(11, {
    state: "closed",
    merged_at: "2026-12-18T10:00:00Z",
    headRef: "agy/2357-task",
    headSha: "1".repeat(40),
    body: "Part of #2357",
  });
  rows[1103] = rawPr(1104, {
    state: "open",
    headRef: "agy/2357-task",
    headSha: "2".repeat(40),
    body: "Follow-up",
  });
  rows[1104] = rawPr(1105, { body: "Closes #2356", headRef: "branch", state: "closed" });
  const pages = Array.from({ length: 12 }, (_, index) => rows.slice(index * 100, (index + 1) * 100))
    .filter((page) => page.length);
  let reads = 0;
  const source = githubPlanSource(() => "/tmp/test", () => {
    reads++;
    return Promise.resolve(pages);
  }, () => Promise.resolve(false));
  const makeIssue = (number: number) => ({
    ref: { repo, number },
    title: "Task",
    body: "",
    state: "open" as const,
    epic: false,
    priority: null,
    labels: [],
  });
  const [one, two, reused] = await Promise.all([
    source.inspect(makeIssue(2355)),
    source.inspect(makeIssue(2356)),
    source.inspectWork!(makeIssue(2357)),
  ]);
  assertEquals([one, two, reused.state, reused.pulls?.map((item) => item.number), reads], [
    "clean",
    "history",
    "active",
    [11, 1104],
    1,
  ]);
  const incomplete = githubPlanSource(
    () => "/tmp/test",
    () => Promise.resolve([pages[0].slice(0, 20), pages[1]]),
    () => Promise.resolve(false),
  );
  await assertRejects(
    () => incomplete.inspect(makeIssue(2355)),
    Error,
    `PR history is incomplete for ${repo}`,
  );
  const duplicated = githubPlanSource(
    () => "/tmp/test",
    () => Promise.resolve([[rawPr(1), rawPr(1)]]),
    () => Promise.resolve(false),
  );
  await assertRejects(() => duplicated.inspect(makeIssue(2355)), Error, "incomplete");
  const wrongRepo = githubPlanSource(
    () => "/tmp/test",
    () => Promise.resolve([[rawPr(1, { baseRepo: "WebJamApps/other" })]]),
    () => Promise.resolve(false),
  );
  await assertRejects(() => wrongRepo.inspect(makeIssue(2355)), Error, "malformed");
});

Deno.test("failed PR history leaves affected work pending without leaking private contents", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const source = githubPlanSource(
      () => fixture.root,
      () => Promise.reject(new Error("SECRET_PRIVATE_BODY_TOKEN_XYZ")),
      () => Promise.resolve(false),
    );
    const options = {
      director,
      discover: discoverWithLabels(["Terra"]),
      planSource: {
        ...source,
        nativeWorkers: () => Promise.resolve([]),
        capacities,
      },
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 2 }),
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
      work: Array<{ key: string; state: string; failure?: string }>;
      historyFailures?: Array<{ repository: string; reason: string }>;
    };
    assertEquals(challenge.work[0].state, "unreadable");
    assertEquals(challenge.work[0].failure, `PR history is unavailable for ${repo}`);
    assertEquals(challenge.historyFailures, [{
      repository: repo,
      reason: `PR history is unavailable for ${repo}`,
    }]);
    assertEquals(JSON.stringify(challenge).includes("SECRET_PRIVATE_BODY_TOKEN_XYZ"), false);
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      assessmentInput: {
        digest: challenge.digest,
        places: 2,
        minimums: { codex: 0.1 },
        choices: [{
          key: `${repo.toLowerCase()}#2355`,
          worker: "gpt-6.1-terra",
          tool: "codex",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
    });
    const planned = await directorCommand(["plan", run.runId], options) as Array<{
      status: string;
      reason: string;
    }>;
    assertEquals(planned[0].status, "waiting");
    assertEquals(planned[0].reason, `PR history is unavailable for ${repo}`);
  }));

Deno.test("a failed PR history read in one repository leaves only that repository's work pending", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const otherRepo = "WebJamApps/web-jam-back";
    const epic = {
      ref: { repo, number: 2352 },
      title: "Epic",
      body: "",
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    };
    const issueA = {
      ref: { repo, number: 2355 },
      title: "Task A",
      body: "",
      state: "open" as const,
      epic: false,
      priority: null,
      labels: ["Terra"],
    };
    const issueB = {
      ref: { repo: otherRepo, number: 900 },
      title: "Task B",
      body: "",
      state: "open" as const,
      epic: false,
      priority: null,
      labels: ["Terra"],
    };
    const snapshot = {
      selected: [epic, issueA, issueB],
      issues: [epic, issueA, issueB],
      children: [
        { parent: epic.ref, child: issueA.ref },
        { parent: epic.ref, child: issueB.ref },
      ],
      dependencies: [],
      dependencyClear: [issueA, issueB],
      cycles: [],
      unverified: [],
      selectedComplete: false,
    };
    const source = githubPlanSource(
      () => fixture.root,
      (targetRepo) =>
        targetRepo === repo
          ? Promise.resolve([[]])
          : Promise.reject(new Error("SECRET_OTHER_REPO_ERROR")),
      () => Promise.resolve(false),
    );
    const options = {
      director,
      discover: () => Promise.resolve(snapshot),
      planSource: {
        ...source,
        nativeWorkers: () => Promise.resolve([]),
        capacities,
      },
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, sol: 2, astra: 3 }),
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
      historyFailures?: Array<{ repository: string; reason: string }>;
    };
    assertEquals(challenge.historyFailures, [{
      repository: otherRepo,
      reason: `PR history is unavailable for ${otherRepo}`,
    }]);
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      assessmentInput: {
        digest: challenge.digest,
        places: 2,
        minimums: { codex: 0.1 },
        choices: [
          {
            key: `${repo.toLowerCase()}#2355`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "high",
            reviewer: "Astra",
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          },
          {
            key: `${otherRepo.toLowerCase()}#900`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "high",
            reviewer: "Sol",
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          },
        ],
      },
    });
    const planned = await directorCommand(["plan", run.runId], options) as Array<{
      key: string;
      status: string;
      reason: string;
    }>;
    assertEquals(
      planned.find((item) => item.key === `${repo.toLowerCase()}#2355`)?.status,
      "candidate",
    );
    assertEquals(
      planned.find((item) => item.key === `${otherRepo.toLowerCase()}#900`)?.status,
      "waiting",
    );
    assertEquals(
      planned.find((item) => item.key === `${otherRepo.toLowerCase()}#900`)?.reason,
      `PR history is unavailable for ${otherRepo}`,
    );
  }));

Deno.test("a changed pull request head invalidates the attested plan", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let headSha = "a".repeat(40);
    const makeSource = () => ({
      ...githubPlanSource(
        () => fixture.root,
        () =>
          Promise.resolve([[
            rawPr(40, {
              state: "open",
              headRef: "agy/2355-task",
              headSha,
              body: "Closes #2355",
            }),
          ]]),
        () => Promise.resolve(false),
      ),
      nativeWorkers: () => Promise.resolve([]),
      capacities,
    });
    const options = {
      director,
      discover: discoverWithLabels(["Terra"]),
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 2 }),
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], {
      ...options,
      planSource: makeSource(),
    }) as { digest: string };
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      planSource: makeSource(),
      assessmentInput: {
        digest: challenge.digest,
        places: 2,
        minimums: { codex: 0.1 },
        choices: [],
      },
    });
    headSha = "b".repeat(40);
    await assertRejects(
      () => directorCommand(["plan", run.runId], { ...options, planSource: makeSource() }),
      Error,
      "changed",
    );
  }));

Deno.test("live planning accepts only scoped judgments and invalidates changed evidence", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let state: "clean" | "history" = "clean";
    let native: string[] = [];
    let remaining = [0.9, 0.9];
    const options = {
      director,
      discover: discoverWithLabels(["Terra"]),
      planSource: {
        inspect: () => Promise.resolve(state),
        nativeWorkers: () => Promise.resolve(native),
        capacities: async () => ({
          ...await capacities(),
          codex: { status: "available" as const, remaining },
        }),
      },
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 2 }),
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    const choices = [{
      key: `${EPIC_SCOPE.repository.toLowerCase()}#2355`,
      worker: "gpt-6.1-terra",
      tool: "codex",
      effort: "high",
      reviewer: "Astra",
      minutes: 30,
      uncertain: true,
      fitsCapacity: true,
    }];
    await assertRejects(() =>
      directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest: challenge.digest,
          places: 2,
          minimums: { codex: 0.1 },
          choices: [{ ...choices[0], eligible: true }],
        },
      })
    );
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      assessmentInput: { digest: challenge.digest, places: 2, choices, minimums: { codex: 0.1 } },
    });
    const plan = await directorCommand(["plan", run.runId], options) as Array<{ status: string }>;
    assertEquals(plan[0].status, "candidate");
    remaining = [0.05, 0.9];
    assertEquals(
      (await directorCommand(["plan", run.runId], options) as Array<{ status: string }>)[0].status,
      "waiting",
    );
    remaining = [0.9, 0.9];
    native = ["/root/other-one", "/root/other-two"];
    await assertRejects(() => directorCommand(["plan", run.runId], options), Error, "changed");
    const occupied = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      assessmentInput: { digest: occupied.digest, places: 2, choices, minimums: { codex: 0.1 } },
    });
    assertEquals(
      (await directorCommand(["plan", run.runId], options) as Array<{ status: string }>)[0].status,
      "waiting",
    );
    native = [];
    state = "history";
    await assertRejects(() => directorCommand(["plan", run.runId], options), Error, "changed");
    const fresh = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      assessmentInput: { digest: fresh.digest, places: 2, choices, minimums: { codex: 0.1 } },
    });
    assertEquals(
      (await directorCommand(["plan", run.runId], options) as Array<{ status: string }>)[0].status,
      "waiting",
    );
  }));

Deno.test("human-only steps stay visible without requiring a worker checkout", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const discover = discoverWithLabels(["Josh"]);
    const options = {
      director,
      discover,
      planSource: {
        inspect: () => Promise.reject(new Error("manual work must not require checkout")),
        nativeWorkers: () => Promise.resolve([]),
        capacities,
      },
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 2 }),
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      assessmentInput: { digest: challenge.digest, places: 2, choices: [], minimums: {} },
    });
    const [planned] = await directorCommand(["plan", run.runId], options) as Array<
      { status: string; manualPending: boolean }
    >;
    assertEquals([planned.status, planned.manualPending], ["manual", true]);
  }));

Deno.test("an exhausted Opus lane can plan the standing Neon fallback", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
    const current = async () => ({
      ...await capacities(),
      "claude-code": { status: "exhausted" as const, remaining: [] },
      "agy-gemini": { status: "available" as const, remaining: [0.8, 0.7] },
    });
    const options = {
      director,
      discover: discoverWithLabels(["Opus"]),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: current,
      },
      toolCapacity: (name: string) =>
        Promise.resolve(name === "claude-code" ? "exhausted" as const : "available" as const),
      reviewRanks: () => Promise.resolve({ neon: 2, astra: 2 }),
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    const choices = [{
      key: `${EPIC_SCOPE.repository.toLowerCase()}#2355`,
      worker: "gemini-4-neon-high",
      tool: "agy",
      effort: "high",
      reviewer: "Astra",
      minutes: 60,
      uncertain: true,
      fitsCapacity: true,
    }];
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      assessmentInput: {
        digest: challenge.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.2 },
        choices,
      },
    });
    const [planned] = await directorCommand(["plan", run.runId], options) as Array<
      { status: string; choice?: { worker: string } }
    >;
    assertEquals([planned.status, planned.choice?.worker], ["candidate", "gemini-4-neon-high"]);
  }));

Deno.test("weekly-only Codex account response drives planning, fallback, long-wait refresh, shared question, and preserved outage", () =>
  withDirectorFixture(async (fixture) => {
    const t0 = new Date("2026-12-20T18:11:00.000Z");
    const tPlus6m = new Date("2026-12-20T18:17:00.000Z");
    const tPlus7m = new Date("2026-12-20T18:18:00.000Z");
    const tPlus8m = new Date("2026-12-20T18:19:00.000Z");
    const futureReset = Math.floor(Date.parse("2026-12-27T18:00:00.000Z") / 1000);

    await fixture.session(SESSION_A, {
      meta: {
        ...HUMAN_META,
        account_scoped: true,
        creator_account_id: "acct-codex-1",
        model_provider: "openai",
      },
    });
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

    let now = t0;
    let accountReads = 0;
    let nextAccount: () => Promise<unknown> = () =>
      Promise.resolve({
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
      });
    const director = () =>
      fixture.options(SESSION_A, {
        now: () => now,
        readCodexAccount: () => {
          accountReads++;
          return nextAccount();
        },
      });

    const run = await startRun(EPIC_SCOPE, director());

    // Record a dated Claude Code outage until Tuesday at 7 p.m. Eastern (2026-12-23T00:00:00Z).
    await fixture.human(SESSION_A, "Claude Code is out until Tuesday at 7 p.m. Eastern.", t0);
    const claudeChallenge = await challengeOperatorLimit(run.runId, "claude-code", director());
    await attestOperatorLimit(run.runId, "claude-code", claudeChallenge.digest, true, director(), {
      resetUntil: "Tuesday at 7 p.m. Eastern",
    });

    // Also record a fresh positive Codex report at t0 while the terminal is full.
    await fixture.human(SESSION_A, "Codex is available right now.", t0);
    const codexPos = await challengeOperatorLimit(run.runId, "codex", director());
    await attestOperatorAvailability(
      run.runId,
      "codex",
      codexPos.digest,
      true,
      director(),
      () => Promise.resolve({ status: "unknown" }),
    );

    let nativeWorkers = ["/root/worker-one", "/root/worker-two"];
    const makeOptions = () => ({
      director: director(),
      discover: discoverWithLabels(["Opus"]),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve(nativeWorkers),
        capacities: async (id: string, dirOpts: Parameters<typeof planningCapacities>[1]) => {
          const live = await planningCapacities(id, dirOpts);
          return {
            ...live,
            "agy-gemini": { status: "available" as const, remaining: [0.8, 0.7] },
          };
        },
      },
      agyGeminiUsage: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ neon: 2, astra: 2 }),
    });

    const choice = {
      key: `${EPIC_SCOPE.repository.toLowerCase()}#2355`,
      worker: "gemini-4-neon-high",
      tool: "agy" as const,
      effort: "high",
      reviewer: "Astra",
      minutes: 45,
      uncertain: true,
      fitsCapacity: true,
    };

    // 1) At t0 while terminal is full: weekly-only Codex account response is shared once per pass,
    //    pairing and wait reason are retained, and 0 capacity questions are asked.
    accountReads = 0;
    const challengeFull = await directorCommand(["challenge-plan", run.runId], makeOptions()) as {
      digest: string;
      capacities: { codex: { status: string; remaining: number[] } };
    };
    assertEquals(challengeFull.capacities.codex, { status: "available", remaining: [0.84] });
    assertEquals(accountReads, 1);

    await directorCommand(["attest-plan", run.runId], {
      ...makeOptions(),
      assessmentInput: {
        digest: challengeFull.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.2 },
        choices: [choice],
      },
    });
    accountReads = 0;
    const planFull = await directorCommand(["plan", run.runId], makeOptions()) as Array<{
      status: string;
      reason: string;
      choice?: { worker: string; reviewer: string };
    }>;
    assertEquals(planFull[0].status, "waiting");
    assertEquals(planFull[0].reason, "Waiting for an available place");
    assertEquals(planFull[0].choice?.worker, "gemini-4-neon-high");
    assertEquals(planFull[0].choice?.reviewer, "Astra");
    assertEquals(accountReads, 1); // Shared across readAssessedPlan + withToolCapacity + reconcile!
    let saved = await readRun(run.runId, director());
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.length, 0);

    // 2) Advance past 5 minutes (tPlus6m) while still full and app server times out:
    //    positive Codex report expired, still 0 questions asked, dated Claude outage preserved!
    now = tPlus6m;
    nextAccount = () => Promise.resolve(undefined);
    const planFullTimedOut = await directorCommand(["plan", run.runId], makeOptions()) as Array<{
      status: string;
    }>;
    assertEquals(planFullTimedOut[0].status, "waiting");
    saved = await readRun(run.runId, director());
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.length, 0);
    const claudeState6m = await inspectOperatorCapacity(run.runId, "claude-code", director());
    assertEquals(claudeState6m.status, "exhausted");
    assertEquals(claudeState6m.resetAt, "2026-12-23T00:00:00.000Z");

    // 3) Wait clears at tPlus7m (1 worker finishes) while app server still times out:
    //    reassess -> plan records exactly 1 shared codex question across retries!
    now = tPlus7m;
    nativeWorkers = ["/root/worker-one"];
    const challengeTimeout = await directorCommand(
      ["challenge-plan", run.runId],
      makeOptions(),
    ) as { digest: string; capacities: { codex: { status: string } } };
    assertEquals(challengeTimeout.capacities.codex.status, "unknown");
    await directorCommand(["attest-plan", run.runId], {
      ...makeOptions(),
      assessmentInput: {
        digest: challengeTimeout.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.2 },
        choices: [choice],
      },
    });
    const planTimeout1 = await directorCommand(["plan", run.runId], makeOptions()) as Array<{
      status: string;
      reason: string;
      choice?: { worker: string; reviewer: string };
    }>;
    assertEquals(planTimeout1[0].status, "waiting");
    assertEquals(planTimeout1[0].reason, "Waiting for verified codex review capacity");
    assertEquals(planTimeout1[0].choice?.reviewer, "Astra");
    await directorCommand(["plan", run.runId], makeOptions());
    saved = await readRun(run.runId, director());
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.filter((q) => !q.answer).length, 1);

    // 4) App server recovers at tPlus8m with weekly-only ordinaryUsageAllowed=true:
    //    refresh -> plan promotes Neon + Astra to candidate AND retires the codex question!
    now = tPlus8m;
    nextAccount = () =>
      Promise.resolve({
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
      });
    const challengeRecovered = await directorCommand(
      ["challenge-plan", run.runId],
      makeOptions(),
    ) as { digest: string; capacities: { codex: { status: string; remaining: number[] } } };
    assertEquals(challengeRecovered.capacities.codex, { status: "available", remaining: [0.84] });
    await directorCommand(["attest-plan", run.runId], {
      ...makeOptions(),
      assessmentInput: {
        digest: challengeRecovered.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.2 },
        choices: [choice],
      },
    });
    const planRecovered = await directorCommand(["plan", run.runId], makeOptions()) as Array<{
      status: string;
      choice?: { worker: string; reviewer: string };
    }>;
    assertEquals(planRecovered[0].status, "candidate");
    assertEquals(planRecovered[0].choice?.worker, "gemini-4-neon-high");
    assertEquals(planRecovered[0].choice?.reviewer, "Astra");
    saved = await readRun(run.runId, director());
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(saved.record.pendingQuestions.filter((q) => !q.answer).length, 0);

    // 5) Two windows with different balances ([0.85, 0.05]) hold when minimums.codex is 0.1.
    nextAccount = () =>
      Promise.resolve({
        ordinaryUsageAllowed: true,
        accountId: "acct-codex-1",
        rateLimits: {},
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            primary: { usedPercent: 15, windowDurationMins: 300, resetsAt: futureReset },
            secondary: {
              usedPercent: 95,
              windowDurationMins: WEEKLY_WINDOW_MINUTES,
              resetsAt: futureReset,
            },
            spendControlReached: false,
            rateLimitReachedType: null,
          },
        },
      });
    const planTight = await directorCommand(["plan", run.runId], makeOptions()) as Array<{
      status: string;
    }>;
    assertEquals(planTight[0].status, "waiting");

    // 6) Denial, exhaustion, missing field, and changed account all block while preserving the dated Claude outage.
    for (
      const variant of [
        {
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
        },
        {
          ordinaryUsageAllowed: true,
          accountId: "acct-codex-1",
          rateLimits: {},
          rateLimitsByLimitId: {
            codex: {
              limitId: "codex",
              primary: {
                usedPercent: 100,
                windowDurationMins: WEEKLY_WINDOW_MINUTES,
                resetsAt: futureReset,
              },
              secondary: null,
            },
          },
        },
        {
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
            },
          },
        },
        {
          ordinaryUsageAllowed: true,
          accountId: "acct-different-2",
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
        },
      ]
    ) {
      nextAccount = () => Promise.resolve(variant);
      const ch = await directorCommand(["challenge-plan", run.runId], makeOptions()) as {
        capacities: { codex: { status: string }; "claude-code": { status: string } };
      };
      assertEquals(ch.capacities.codex.status === "available", false);
      assertEquals(ch.capacities["claude-code"].status, "exhausted");
      const claudeState = await inspectOperatorCapacity(run.runId, "claude-code", director());
      assertEquals(claudeState.resetAt, "2026-12-23T00:00:00.000Z");
    }
  }));

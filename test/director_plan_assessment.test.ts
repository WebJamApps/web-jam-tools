import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { WEEKLY_WINDOW_MINUTES } from "../src/director/codex_capacity.ts";
import {
  attestOperatorAvailability,
  attestOperatorLimit,
  challengeOperatorLimit,
  inspectOperatorCapacity,
} from "../src/director/operator_capacity.ts";
import {
  githubPlanSource,
  planningCapacities,
  readAssessedPlan,
} from "../src/director/plan_assessment.ts";
import {
  claimAssignment,
  claimPullRequestAction,
  recordOutcome,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import { routingCapacity } from "../src/director/routing_capacity.ts";
import {
  countTerminalLiveJobs,
  DIRECTOR_TERMINAL_LIMIT,
  resolveTerminalOrigin,
} from "../src/director/terminal_capacity.ts";
import { discoverFixture, discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  HUMAN_META,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import {
  balance,
  expectedTotals,
  OTHER_RUN,
  REQUEST,
  RESERVATION_CASES,
  sized,
} from "./support/director_reservation_fixture.ts";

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

Deno.test("issue plans hold non-Codex reviewers without consuming a competing Neon worker", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const discover: typeof discoverFixture = async (scope) => {
      const snapshot = await discoverWithLabels(["Terra"])(scope);
      const root = snapshot.selected[0];
      const neon = { ...snapshot.issues[1], ref: { repo, number: 2356 }, labels: ["Neon"] };
      return {
        ...snapshot,
        selected: [...snapshot.selected, neon],
        issues: [...snapshot.issues, neon],
        children: [...snapshot.children, { parent: root.ref, child: neon.ref }],
        dependencyClear: [...snapshot.dependencyClear, neon],
      };
    };
    let codexRemaining = 0.9;
    const source = {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve([]),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [codexRemaining] },
          "claude-code": { status: "available" as const, remaining: [0.9] },
          "agy-gemini": { status: "available" as const, remaining: [0.15] },
          "agy-claude-gpt": { status: "available" as const, remaining: [0.9] },
        }),
    };
    const options = {
      director,
      discover,
      planSource: source,
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      agyGeminiUsage: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, neon: 2, astra: 5, sol: 4, luna: 3 }),
    };
    const terraKey = `${repo.toLowerCase()}#2355`, neonKey = `${repo.toLowerCase()}#2356`;
    const baseChoice = { effort: "high", minutes: 30, uncertain: false, fitsCapacity: true };
    const terra = {
      ...baseChoice,
      key: terraKey,
      worker: "gpt-6.1-terra",
      tool: "codex",
      reviewer: "Neon",
    };
    const neon = {
      ...baseChoice,
      key: neonKey,
      worker: "gemini-4-neon-high",
      tool: "agy",
      reviewer: "Astra",
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    const attest = (choices: unknown[]) =>
      directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest: challenge.digest,
          places: 2,
          minimums: { codex: 0.1, "agy-gemini": 0.1 },
          choices,
        },
      });
    await attest([terra, neon]);
    const plan = await directorCommand(["plan", run.runId], options) as Array<
      { key: string; status: string }
    >;
    assertEquals(plan.find((item) => item.key === terraKey)?.status, "waiting");
    assertEquals(
      plan.find((item) => item.key === neonKey)?.status,
      "candidate",
      JSON.stringify(plan),
    );
    const evidence = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(evidence.choices[terraKey][0].reviewerAvailable, false);
    assertEquals(evidence.choices[neonKey][0].reviewerAvailable, true);

    await attest(
      ["Neon", "Hydrogen", "Carbon", "Opus", "Haiku"].map((reviewer) => ({ ...terra, reviewer })),
    );
    const unsupported = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(unsupported.choices[terraKey].map((choice) => choice.reviewerAvailable), [
      false,
      false,
      false,
      false,
      false,
    ]);

    await attest(["Astra", "Terra", "Sol", "Luna"].map((reviewer) => ({ ...neon, reviewer })));
    const codexReviewers = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(codexReviewers.choices[neonKey].map((choice) => choice.reviewerAvailable), [
      true,
      true,
      true,
      true,
    ]);
    assertEquals(codexReviewers.reviewerSlots.Astra, 2);
    codexRemaining = 0.05;
    const scarce = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(scarce.choices[neonKey].map((choice) => choice.reviewerAvailable), [
      false,
      false,
      false,
      false,
    ]);
    assertEquals(scarce.reviewerSlots.Astra, 0);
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

Deno.test("Counting live work in a terminal: 3-place limit, deduplication, idle finished worker, legacy origin, terminal change, and reviewer cap", () =>
  withDirectorFixture(async (fixture) => {
    const tmuxEnvA = "/tmp/tmux-1000/default,4444,0";
    const paneA = "%11";
    const paneB = "%22";
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "work");
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, "prs web-jam-tools");

    const makeOpts = (
      session: string,
      pane: string,
      extra: Partial<Parameters<typeof fixture.options>[1]> = {},
    ) =>
      fixture.options(session, {
        env: (name) =>
          name === "TMUX" ? tmuxEnvA : name === "TMUX_PANE" ? pane : fixture.env(session)[name],
        readTmuxPane: (_tmux, requestedPane) =>
          Promise.resolve({
            socketPath: "/tmp/tmux-1000/default",
            serverPid: 4444,
            paneId: requestedPane,
            paneTty: requestedPane === paneA ? "/dev/pts/11" : "/dev/pts/22",
            panePid: 4445,
          }),
        readCallerPids: () => Promise.resolve([4446, 4445, 4444, 1]),
        readAllowanceBalances: () =>
          Promise.resolve({ codex: [0.9], "agy-gemini": [0.9], "claude-code": [0.9] }),
        allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1, "claude-code": 0.1 },
        ...extra,
      });

    // Verify tmux server + pane origin resolution and reject mismatched/forged pane.
    const originA = await resolveTerminalOrigin(makeOpts(SESSION_A, paneA));
    assertEquals(originA?.id, "tmux:/tmp/tmux-1000/default:4444:%11");
    const forged = await resolveTerminalOrigin(
      makeOpts(SESSION_A, paneA, {
        readTmuxPane: () =>
          Promise.resolve({
            socketPath: "/tmp/tmux-1000/default",
            serverPid: 9999,
            paneId: paneA,
            paneTty: "/dev/pts/11",
          }),
      }),
    );
    assertEquals(forged, undefined);
    const otherPane = await resolveTerminalOrigin(
      makeOpts(SESSION_A, paneA, {
        readCallerPids: () => Promise.resolve([4446, 9999, 4444, 1]),
      }),
    );
    assertEquals(otherPane, undefined);

    const optsA = makeOpts(SESSION_A, paneA);
    const optsB = makeOpts(SESSION_B, paneB);
    const epicRun = await startRun(EPIC_SCOPE, optsA);
    const prRun = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, optsB);
    const head = "a".repeat(40), base = "b".repeat(40);
    const prObj = (n: number) => ({
      repository: repo,
      number: n,
      title: `PR ${n}`,
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      head,
      base,
      baseBranch: "dev",
    });
    await refreshPullRequestRun(
      prRun.runId,
      {
        open: () => Promise.resolve([prObj(1), prObj(2)]),
        read: (_r, n) => Promise.resolve(prObj(n)),
        baseTip: () => Promise.resolve(base),
      },
      optsB,
    );

    // Leave two finished repairs awaiting publication in Terminal B (PR run).
    for (const num of [1, 2]) {
      const h = crypto.randomUUID();
      const c = await claimPullRequestAction(
        prRun.runId,
        {
          repository: repo,
          number: num,
          targetKind: "pr",
          skill: "fix-pr",
          worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
          pullRequest: { number: num },
          prAction: {
            head,
            baseBranch: "dev",
            baseTip: base,
            promptDigest: "c".repeat(64),
            worktree: `/tmp/fix-pr-${num}`,
            worktreeDigest: "d".repeat(64),
            action: "repair-base",
            reviewer: "Astra",
          },
        },
        h,
        optsB,
      );
      await recordOutcome(prRun.runId, c.key, c.handoffId, {
        reportedModel: "gemini-4-hydrogen-high",
        observedEffort: "high",
        sessionRef: `conv-repair-${num}`,
        turnStatus: "finished",
      }, optsB);
    }

    // Build a 4-issue Epic snapshot in Terminal A (plus Epic root #2352 and open prerequisite PR on #2359).
    const epicRoot = {
      ref: { repo, number: 2352 },
      title: "Director Epic",
      body: "",
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    };
    const makeIssue = (number: number, labels: string[] = ["Terra"]) => ({
      ref: { repo, number },
      title: `Issue ${number}`,
      body: "",
      state: "open" as const,
      epic: false,
      priority: null,
      labels,
    });
    const fourIssues = [2355, 2356, 2357, 2358].map((n) => makeIssue(n));
    const openPrereq = makeIssue(2359);
    const snapshot = {
      selected: [epicRoot],
      issues: [epicRoot, openPrereq, ...fourIssues],
      children: [openPrereq, ...fourIssues].map((item) => ({
        parent: epicRoot.ref,
        child: item.ref,
      })),
      dependencies: [],
      dependencyClear: [openPrereq, ...fourIssues],
      cycles: [],
      unverified: [],
      selectedComplete: true,
    };

    let codexRemaining = [0.9];
    let nativeListing: Record<string, "running" | "idle" | "completed" | "failed"> = {
      "/root": "running",
    };
    let externalJobs: Array<{
      id: string;
      tool?: "codex" | "claude-code" | "agy" | "helper";
      nativePath?: string;
      terminalOrigin?: typeof originA;
    }> = [];

    const makePlanOpts = (dir = optsA) => ({
      director: {
        ...dir,
        readExternalJobs: () => Promise.resolve(externalJobs),
      },
      discover: () => Promise.resolve(snapshot),
      planSource: {
        inspect: (issue: { ref: { number: number } }) =>
          Promise.resolve(issue.ref.number === 2359 ? "active" as const : "clean" as const),
        nativeListing: () => Promise.resolve(nativeListing),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: codexRemaining },
            "claude-code": { status: "unknown" as const, remaining: [] },
            "agy-gemini": { status: "available" as const, remaining: [0.9, 0.9] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 5 }),
    });

    const choices = fourIssues.map((item, idx) => ({
      key: `${repo.toLowerCase()}#${item.ref.number}`,
      worker: "gpt-6.1-terra",
      tool: "codex" as const,
      effort: "high",
      reviewer: "Astra",
      minutes: 40 - idx * 5,
      uncertain: true,
      fitsCapacity: true,
    }));

    const challenge = await directorCommand(["challenge-plan", epicRun.runId], makePlanOpts()) as {
      digest: string;
      terminalCapacity: {
        limit: number;
        occupied: number;
        remaining: number;
        finishedClaimCount: number;
      };
    };
    assertEquals(challenge.terminalCapacity.limit, DIRECTOR_TERMINAL_LIMIT);
    assertEquals(challenge.terminalCapacity.occupied, 0);
    assertEquals(challenge.terminalCapacity.remaining, 3);
    assertEquals(challenge.terminalCapacity.finishedClaimCount, 2);

    // Reject places > 3.
    await assertRejects(
      () =>
        directorCommand(["attest-plan", epicRun.runId], {
          ...makePlanOpts(),
          assessmentInput: {
            digest: challenge.digest,
            places: 4,
            minimums: { codex: 0.1 },
            choices,
          },
        }),
      Error,
      "malformed",
    );

    // Admit 3 of 4 in empty Terminal A while open prerequisite #2359 consumes 0 places!
    await directorCommand(["attest-plan", epicRun.runId], {
      ...makePlanOpts(),
      assessmentInput: {
        digest: challenge.digest,
        places: 3,
        minimums: { codex: 0.1 },
        choices,
      },
    });
    const plan3 = await directorCommand(["plan", epicRun.runId], makePlanOpts()) as Array<{
      key: string;
      status: string;
      reason: string;
    }>;
    assertEquals(plan3.filter((r) => r.status === "candidate").length, 3);
    assertEquals(plan3.find((r) => r.key === `${repo.toLowerCase()}#2359`)?.status, "active");
    assertEquals(plan3.find((r) => r.key === `${repo.toLowerCase()}#2358`)?.status, "waiting");

    // Reviewer capacity for just 1 job (codexRemaining = [0.15], minimum = 0.1 -> 1 Astra slot).
    codexRemaining = [0.15];
    const plan1Reviewer = await directorCommand(["plan", epicRun.runId], makePlanOpts()) as Array<{
      key: string;
      status: string;
      reason: string;
    }>;
    assertEquals(plan1Reviewer.filter((r) => r.status === "candidate").length, 1);
    assertEquals(
      plan1Reviewer.filter((r) => r.reason === "Waiting for an independent reviewer").length,
      3,
    );
    codexRemaining = [0.9];

    // Helper visible TWICE (in both nativeListing and externalJobs) is counted ONCE!
    nativeListing = { "/root": "running", "/root/standalone-helper": "running" };
    externalJobs = [{
      id: "helper-1",
      tool: "helper",
      nativePath: "/root/standalone-helper",
      terminalOrigin: originA,
    }];
    const chHelper = await directorCommand(["challenge-plan", epicRun.runId], makePlanOpts()) as {
      digest: string;
      terminalCapacity: { occupied: number; remaining: number };
    };
    assertEquals(chHelper.terminalCapacity.occupied, 1);
    assertEquals(chHelper.terminalCapacity.remaining, 2);

    // Idle native worker with a verified finished turn releases its place!
    const finishedClaim = await claimAssignment(epicRun.runId, {
      repository: repo,
      number: 990,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, optsA);
    await recordOutcome(epicRun.runId, finishedClaim.key, finishedClaim.handoffId, {
      reportedModel: "gpt-6.1-terra",
      observedEffort: "high",
      sessionRef: "worker-finished-990",
      turnStatus: "finished",
    }, optsA);
    const finishedTask = await nativeTaskName(
      finishedClaim.handoffId,
      repo,
      990,
      "work-issue",
      "gpt-6.1-terra",
      "high",
    );
    nativeListing = {
      "/root": "running",
      [`/root/${finishedTask}`]: "idle",
    };
    externalJobs = [];
    const savedEpic = await readRun(epicRun.runId, optsA);
    if (!("record" in savedEpic)) throw new Error("missing epic");
    const idleReport = await countTerminalLiveJobs({
      currentTerminal: originA,
      coordinatorSessionId: SESSION_A,
      runs: [savedEpic.record],
      nativeListing,
    });
    assertEquals(idleReport.occupied, 0);
    assertEquals(idleReport.finishedClaimCount, 1);

    // Interrupted launch (status: intended) + legacy record without origin (no terminalOrigin, no turnStatus)
    // both fail closed and count in this terminal!
    const pendingClaim = await claimAssignment(epicRun.runId, {
      repository: repo,
      number: 991,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, optsA);
    const legacyClaim = await claimAssignment(epicRun.runId, {
      repository: repo,
      number: 992,
      skill: "work-issue",
      worker: { tool: "claude-code", model: "claude-opus-5-5", effort: "high", ultracode: false },
    }, optsA);
    await recordOutcome(epicRun.runId, legacyClaim.key, legacyClaim.handoffId, {
      reportedModel: "claude-opus-5-5",
      observedEffort: "high",
      sessionRef: "legacy-claude-992",
    }, optsA);
    // Strip terminalOrigin to simulate an older saved record without an origin.
    const latestEpic = await readRun(epicRun.runId, optsA);
    if (!("record" in latestEpic)) throw new Error("missing epic");
    const stripped = structuredClone(latestEpic.record);
    const legacyAssignment = stripped.assignments.find((a) => a.number === 992)!;
    delete legacyAssignment.handoffs[0].terminalOrigin;
    await saveRecord(stripped, optsA);

    const mixedReport = await countTerminalLiveJobs({
      currentTerminal: originA,
      coordinatorSessionId: SESSION_A,
      runs: [stripped],
      nativeListing: { "/root": "running" },
    });
    assertEquals(mixedReport.occupied, 2);
    assertEquals(mixedReport.jobs.some((j) => j.kind === "pending-launch"), true);
    assertEquals(mixedReport.jobs.some((j) => j.kind === "unattributed-origin"), true);

    // Change of terminal: in Terminal B, pendingClaim (originA) is elsewhere (0 places in B),
    // while legacyAssignment (no origin) still fails closed (1 place in B)!
    const originB = await resolveTerminalOrigin(optsB);
    const reportInB = await countTerminalLiveJobs({
      currentTerminal: originB,
      coordinatorSessionId: SESSION_B,
      runs: [stripped],
      nativeListing: { "/root": "running" },
    });
    assertEquals(reportInB.occupied, 1);
    assertEquals(reportInB.elsewhereCount, 1);

    // Fresh conversation SESSION_C in the SAME terminal A inherits its live jobs!
    await fixture.session(SESSION_C);
    const reportSameTerminalNewSession = await countTerminalLiveJobs({
      currentTerminal: originA,
      coordinatorSessionId: SESSION_C,
      runs: [stripped],
      nativeListing: { "/root": "running" },
    });
    assertEquals(reportSameTerminalNewSession.occupied, 2);
    assertEquals(pendingClaim.key, `${repo}#991`);
  }));

Deno.test("When another Director owns the work: Two Directors trial with finished repair, uncertain review, dependent issue, and independent pickup", () =>
  withDirectorFixture(async (fixture) => {
    const term1 = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/default:88:%1",
      tmuxSocket: "/tmp/tmux-1000/default",
      tmuxServerPid: 88,
      tmuxPane: "%1",
      tty: "/dev/pts/1",
    };
    const term2 = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/default:88:%2",
      tmuxSocket: "/tmp/tmux-1000/default",
      tmuxServerPid: 88,
      tmuxPane: "%2",
      tty: "/dev/pts/2",
    };
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, "work");
    const opts1 = fixture.options(SESSION_A, { readTerminalOrigin: () => Promise.resolve(term1) });
    const opts2 = fixture.options(SESSION_B, { readTerminalOrigin: () => Promise.resolve(term2) });

    const head = "a".repeat(40), base = "b".repeat(40);
    const prRun = await startRun({ kind: "prs", repository: repo, goal: "PR queue" }, opts1);
    const pr1 = {
      repository: repo,
      number: 71,
      title: "Finished repair",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      head,
      base,
      baseBranch: "dev",
    };
    const pr2 = { ...pr1, number: 72, title: "Uncertain review" };
    await refreshPullRequestRun(
      prRun.runId,
      {
        open: () => Promise.resolve([pr1, pr2]),
        read: (_r, n) => Promise.resolve(n === 71 ? pr1 : pr2),
        baseTip: () => Promise.resolve(base),
      },
      opts1,
    );
    // Terminal 1: finished repair + uncertain review.
    const r1 = await claimPullRequestAction(
      prRun.runId,
      {
        repository: repo,
        number: 71,
        targetKind: "pr",
        skill: "fix-pr",
        worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
        pullRequest: { number: 71 },
        prAction: {
          head,
          baseBranch: "dev",
          baseTip: base,
          promptDigest: "c".repeat(64),
          worktree: "/tmp/fix-pr-71",
          worktreeDigest: "d".repeat(64),
          action: "repair-base",
          reviewer: "Astra",
        },
      },
      crypto.randomUUID(),
      opts1,
    );
    await recordOutcome(prRun.runId, r1.key, r1.handoffId, {
      reportedModel: "gemini-4-hydrogen-high",
      observedEffort: "high",
      sessionRef: "conv-r71",
      turnStatus: "finished",
    }, opts1);
    const r2 = await claimPullRequestAction(
      prRun.runId,
      {
        repository: repo,
        number: 72,
        targetKind: "pr",
        skill: "pr-review",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        pullRequest: { number: 72 },
        prAction: {
          head,
          baseBranch: "dev",
          baseTip: base,
          promptDigest: "e".repeat(64),
          worktree: "/tmp/review-pr-72",
          worktreeDigest: "f".repeat(64),
          action: "review",
          reviewer: "Neon",
        },
      },
      crypto.randomUUID(),
      opts1,
    );
    await recordOutcome(prRun.runId, r2.key, r2.handoffId, { exitCode: 1 }, opts1);

    const prStateSnapshot = await Deno.readTextFile(
      runPaths(prRun.runId, { stateDir: fixture.stateDir }).state,
    );

    // Terminal 2: Helium Epic with prerequisite #2355 (open PR), dependent #2356, independent #2357.
    const epicRun = await startRun(EPIC_SCOPE, opts2);
    let prereqOpen = true;
    const makeDiscover = () => () => {
      const epicRoot = {
        ref: { repo, number: 2352 },
        title: "Director Epic",
        body: "",
        state: "open" as const,
        epic: true,
        priority: null,
        labels: [],
      };
      const prereq = {
        ref: { repo, number: 2355 },
        title: "Prerequisite",
        body: "",
        state: prereqOpen ? "open" as const : "closed" as const,
        epic: false,
        priority: null,
        labels: ["Terra"],
      };
      const dep = {
        ref: { repo, number: 2356 },
        title: "Dependent",
        body: "",
        state: "open" as const,
        epic: false,
        priority: null,
        labels: ["Terra"],
      };
      const indep = {
        ref: { repo, number: 2357 },
        title: "Independent",
        body: "",
        state: "open" as const,
        epic: false,
        priority: null,
        labels: ["Terra"],
      };
      return Promise.resolve({
        selected: [epicRoot],
        issues: [epicRoot, prereq, dep, indep],
        children: [prereq, dep, indep].map((item) => ({ parent: epicRoot.ref, child: item.ref })),
        dependencies: prereqOpen ? [{ issue: dep.ref, blockedBy: prereq.ref }] : [],
        dependencyClear: prereqOpen ? [prereq, indep] : [dep, indep],
        cycles: [],
        unverified: [],
        selectedComplete: true,
      });
    };
    const makeOpts2 = () => ({
      director: opts2,
      discover: makeDiscover(),
      planSource: {
        inspect: (issue: { ref: { number: number } }) =>
          Promise.resolve(issue.ref.number === 2355 ? "active" as const : "clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities,
      },
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 5 }),
    });
    const ch = await directorCommand(["challenge-plan", epicRun.runId], makeOpts2()) as {
      digest: string;
    };
    await directorCommand(["attest-plan", epicRun.runId], {
      ...makeOpts2(),
      assessmentInput: {
        digest: ch.digest,
        places: 3,
        minimums: { codex: 0.1 },
        choices: [
          {
            key: `${repo.toLowerCase()}#2356`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "high",
            reviewer: "Astra",
            minutes: 25,
            uncertain: false,
            fitsCapacity: true,
          },
          {
            key: `${repo.toLowerCase()}#2357`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "high",
            reviewer: "Astra",
            minutes: 20,
            uncertain: false,
            fitsCapacity: true,
          },
        ],
      },
    });
    const plan = await directorCommand(["plan", epicRun.runId], makeOpts2()) as Array<{
      key: string;
      status: string;
      blockedBy?: string[];
    }>;
    assertEquals(plan.find((i) => i.key === `${repo.toLowerCase()}#2357`)?.status, "candidate");
    assertEquals(plan.find((i) => i.key === `${repo.toLowerCase()}#2356`)?.status, "waiting");
    assertEquals(plan.find((i) => i.key === `${repo.toLowerCase()}#2356`)?.blockedBy, [
      `${repo.toLowerCase()}#2355`,
    ]);
    // Zero changes to Terminal 1's PR queue, zero questions/alerts in Terminal 2!
    assertEquals(
      await Deno.readTextFile(runPaths(prRun.runId, { stateDir: fixture.stateDir }).state),
      prStateSnapshot,
    );
    const savedEpic = await readRun(epicRun.runId, opts2);
    if (!("record" in savedEpic)) throw new Error("missing epic");
    assertEquals(savedEpic.record.pendingQuestions.length, 0);
    assertEquals(savedEpic.record.coordinatorAlerts ?? [], []);

    // Once the prerequisite clears, #2356 becomes eligible after re-assessment!
    prereqOpen = false;
    const chAfter = await directorCommand(["challenge-plan", epicRun.runId], makeOpts2()) as {
      digest: string;
    };
    await directorCommand(["attest-plan", epicRun.runId], {
      ...makeOpts2(),
      assessmentInput: {
        digest: chAfter.digest,
        places: 3,
        minimums: { codex: 0.1 },
        choices: [
          {
            key: `${repo.toLowerCase()}#2356`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "high",
            reviewer: "Astra",
            minutes: 25,
            uncertain: false,
            fitsCapacity: true,
          },
          {
            key: `${repo.toLowerCase()}#2357`,
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "high",
            reviewer: "Astra",
            minutes: 20,
            uncertain: false,
            fitsCapacity: true,
          },
        ],
      },
    });
    const planAfter = await directorCommand(["plan", epicRun.runId], makeOpts2()) as Array<{
      key: string;
      status: string;
    }>;
    assertEquals(
      planAfter.find((i) => i.key === `${repo.toLowerCase()}#2356`)?.status,
      "candidate",
    );
  }));

Deno.test("an estimated Claude Code assignment with unreadable windows waits during planning", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
    const options = {
      director,
      discover: discoverWithLabels(["Opus"]),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        // Available from Josh's report, with no reading from the display.
        capacities: async () => ({
          ...await capacities(),
          "claude-code": { status: "available" as const, remaining: [] },
        }),
      },
      toolCapacity: () => Promise.resolve("available" as const),
      reviewRanks: () => Promise.resolve({ opus: 4, astra: 5 }),
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    const planned = async (minimums: Record<string, number>) => {
      await directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest: challenge.digest,
          places: 2,
          minimums,
          choices: [{
            key: `${EPIC_SCOPE.repository.toLowerCase()}#2355`,
            worker: "claude-opus-5-6",
            tool: "claude-code",
            effort: "high",
            reviewer: "Astra",
            minutes: 60,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
      });
      const [item] = await directorCommand(["plan", run.runId], options) as Array<
        { status: string; reason: string }
      >;
      return [item.status, item.reason];
    };
    assertEquals(await planned({ codex: 0.1, "claude-code": 0.1 }), [
      "waiting",
      "Fresh Claude Code windows are required for the estimate",
    ]);
    // Without an estimate there is nothing to size, so the report still allows the work.
    assertEquals((await planned({ codex: 0.1 }))[0], "candidate");
  }));

Deno.test("planning and fallback read another Director's reservations the same way", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    for (const item of RESERVATION_CASES) {
      const director = fixture.options(SESSION_A, {
        stateDir: `${fixture.root}/${crypto.randomUUID()}/director`,
      });
      const run = await startRun(EPIC_SCOPE, director);
      await Deno.mkdir(runPaths(OTHER_RUN, director).dir, { recursive: true });
      await saveRecord(item.run(), director);
      let spare = REQUEST;
      const discover = discoverWithLabels(["Opus"]);
      const planSource = {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: async () => ({
          ...await capacities(),
          codex: { status: "available" as const, remaining: [balance(item, "codex", spare)] },
          "claude-code": { status: "exhausted" as const, remaining: [] },
          "agy-gemini": {
            status: "available" as const,
            remaining: [balance(item, "agy-gemini", spare)],
          },
        }),
      };
      const options = {
        director,
        discover,
        planSource,
        toolCapacity: (name: string) =>
          Promise.resolve(name === "claude-code" ? "exhausted" as const : "available" as const),
        reviewRanks: () => Promise.resolve({ neon: 2, astra: 2 }),
      };
      const key = `${EPIC_SCOPE.repository.toLowerCase()}#2355`;
      const read = async () => {
        const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
          digest: string;
          activeReservations: Record<string, number>;
        };
        assertEquals(challenge.activeReservations, expectedTotals(item).counts, item.name);
        await directorCommand(["attest-plan", run.runId], {
          ...options,
          assessmentInput: {
            digest: challenge.digest,
            places: 2,
            minimums: { codex: REQUEST, "agy-gemini": REQUEST },
            choices: [{
              key,
              worker: "gemini-4-neon-high",
              tool: "agy",
              effort: "high",
              reviewer: "Astra",
              minutes: 60,
              uncertain: true,
              fitsCapacity: true,
            }],
          },
        });
        const plan = () => readAssessedPlan(run.runId, discover, director, planSource);
        const [choice] = (await plan()).choices[key];
        const route = await routingCapacity(
          run.runId,
          key,
          plan,
          (name) => Promise.resolve(name === "claude-code" ? "exhausted" : "available"),
          director,
        );
        return [
          choice.workerAvailable,
          choice.reviewerAvailable,
          (await plan()).reviewerSlots.Astra,
          route.evidence.neon,
        ];
      };
      const worker = sized(item, "agy-gemini"), reviewer = sized(item, "codex");
      assertEquals(
        await read(),
        [worker, reviewer, reviewer ? 1 : 0, worker && reviewer ? "available" : "unknown"],
        item.name,
      );
      spare = REQUEST - 0.001;
      assertEquals(await read(), [false, false, 0, "unknown"], item.name);
    }
  }));

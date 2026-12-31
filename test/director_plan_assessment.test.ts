import { parseClaudeUsage, readClaudeCapacity } from "../src/director/claude_capacity.ts";
import { fullWeek, installClaudeUsage } from "./support/claude_usage.ts";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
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
  claimContinuation,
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
            reviewer: "Astra",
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
    for (const count of [0, 1, 12]) {
      const unresolved = {
        ...options,
        director: {
          ...director,
          readTerminalOrigin: () => Promise.resolve(undefined),
          readExternalJobs: () =>
            Promise.resolve(Array.from({ length: count }, (_, i) => ({ id: `possible-${i}` }))),
        },
      };
      const challenge = await directorCommand(["challenge-plan", run.runId], unresolved) as {
        terminalCapacity: { remaining: number; confirmedLocal: number; possibleLocal: number };
      };
      assertEquals(challenge.terminalCapacity.remaining, 0);
      assertEquals(challenge.terminalCapacity.confirmedLocal, 0);
      assertEquals(challenge.terminalCapacity.possibleLocal, count);
      const held = await directorCommand(["plan", run.runId], unresolved) as Array<
        { status: string }
      >;
      assertEquals(held[0].status, "waiting");
    }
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

Deno.test("a review draws on its own tool's allowance and competes with the work planned beside it", () =>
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
    let codexRemaining = 0.9, geminiRemaining = 0.15, claude = [0.9, 0.9], agyClaude = [0.9, 0.9];
    const source = {
      inspect: () => Promise.resolve("clean" as const),
      nativeWorkers: () => Promise.resolve([]),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [codexRemaining] },
          "claude-code": { status: "available" as const, remaining: claude },
          "agy-gemini": { status: "available" as const, remaining: [0.9, geminiRemaining] },
          "agy-claude-gpt": { status: "available" as const, remaining: agyClaude },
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
    const attest = (choices: unknown[], more: Record<string, number> = {}) =>
      directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest: challenge.digest,
          places: 2,
          minimums: { codex: 0.1, "agy-gemini": 0.1, ...more },
          choices,
        },
      });
    await attest([terra, neon]);
    const statuses = async () => {
      const plan = await directorCommand(["plan", run.runId], options) as Array<
        { key: string; status: string; reason: string }
      >;
      return [terraKey, neonKey].map((key) => {
        const item = plan.find((entry) => entry.key === key)!;
        return item.status === "candidate" ? item.status : item.reason;
      });
    };
    // Neon's review of Terra and Neon's own work share Gemini. Its tighter window covers one.
    const shared = "Waiting for allowance that other planned work needs";
    assertEquals(await statuses(), ["candidate", shared]);
    const evidence = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(evidence.choices[terraKey][0].reviewerAvailable, true);
    assertEquals(evidence.choices[neonKey][0].reviewerAvailable, true);
    assertEquals(evidence.allowanceSlots, { codex: 9, "agy-gemini": 1 });
    geminiRemaining = 0.25;
    assertEquals(await statuses(), ["candidate", "candidate"]);
    geminiRemaining = 0.05;
    const short = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(short.choices[terraKey][0].reviewerAvailable, false);
    assertEquals(short.choices[terraKey][0].workerAvailable, true);
    geminiRemaining = 0.15;

    await attest(
      ["Neon", "Carbon", "Opus", "claude-sonnet-5-6", "claude-sonnet-5-5-high", "Sonnet"].map((
        reviewer,
      ) => ({ ...terra, reviewer })),
    );
    // The Claude pools have no estimate here, and a bare "Sonnet" names no tool to charge.
    const unsized = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(
      unsized.choices[terraKey].map((choice) => [choice.reviewer, choice.reviewerAvailable]),
      [
        ["Neon", true],
        ["Carbon", true],
        ["Opus", false],
        ["claude-sonnet-5-6", false],
        ["claude-sonnet-5-5-high", false],
        ["Sonnet", false],
      ],
    );

    // With estimates, each reviewer follows both windows of its own pool and no other.
    const reviewers = ["Neon", "Opus", "claude-sonnet-5-6", "claude-sonnet-5-5-high"];
    await attest(reviewers.map((reviewer) => ({ ...terra, reviewer })), {
      "claude-code": 0.1,
      "agy-claude-gpt": 0.1,
    });
    const available = async () =>
      (await readAssessedPlan(run.runId, discover, director, source)).choices[terraKey]
        .map((choice) => choice.reviewerAvailable);
    assertEquals(await available(), [true, true, true, true]);
    for (const short of [[0.05, 0.9], [0.9, 0.05]]) {
      claude = short;
      assertEquals(await available(), [true, false, false, true]);
      claude = [0.9, 0.9];
      agyClaude = short;
      assertEquals(await available(), [true, true, true, false]);
      agyClaude = [0.9, 0.9];
    }

    for (const reviewer of ["Sol", "gpt-6.2-sol", "Fable", "claude-opus-5-5-high"]) {
      await assertRejects(() => attest([{ ...neon, reviewer }]), Error, "outside");
    }
    await attest(["Astra", "Terra", "Luna"].map((reviewer) => ({ ...neon, reviewer })));
    const codexReviewers = await readAssessedPlan(run.runId, discover, director, source);
    assertEquals(codexReviewers.choices[neonKey].map((choice) => choice.reviewerAvailable), [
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

Deno.test("only a verified full Claude week permits fallback and the reviewer must still fit", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
    await installClaudeUsage(fixture.env(SESSION_A), fullWeek);
    let claude = parseClaudeUsage(fullWeek.replace("100% used", "99% used"));
    let reviewRoom = 0.05;
    const current = async () => ({
      ...await capacities(),
      "claude-code": claude,
      codex: { status: "available" as const, remaining: [reviewRoom] },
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
        Promise.resolve(name === "claude-code" ? claude.status : "available" as const),
      reviewRanks: () => Promise.resolve({ neon: 2, astra: 2 }),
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
    const assess = async () => {
      const challenge = await directorCommand(["challenge-plan", run.runId], options) as {
        digest: string;
      };
      await directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest: challenge.digest,
          places: 2,
          minimums: { codex: 0.1, "agy-gemini": 0.2 },
          choices,
        },
      });
    };
    assertEquals(claude.status, "unknown");
    await assertRejects(assess, Error, "outside the live issue or model lane");
    claude = await readClaudeCapacity(director);
    await assess();
    const [held] = await directorCommand(["plan", run.runId], options) as Array<
      { status: string; reason: string }
    >;
    assertEquals([held.status, held.reason], [
      "waiting",
      "Waiting for sufficient codex review capacity",
    ]);
    reviewRoom = 0.9;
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
    await fixture.invocation(SESSION_A, "work on the Director epic");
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
      headBranch: "feature",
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

    // Both finished repairs still hold 0.1 for their Astra reviews. Of 0.35, that leaves 0.15, which
    // is enough for just 1 job at a minimum of 0.1 -> 1 Astra slot.
    codexRemaining = [0.35];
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
      worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
    }, optsA);
    await recordOutcome(epicRun.runId, legacyClaim.key, legacyClaim.handoffId, {
      reportedModel: "claude-opus-5-6",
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
    assertEquals(mixedReport.uncertainJobs.some((j) => j.kind === "unattributed-origin"), true);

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
    await fixture.invocation(SESSION_B, "work on the Director epic");
    const opts1 = fixture.options(SESSION_A, {
      readTerminalOrigin: () => Promise.resolve(term1),
      // The finished repair still waits for Astra, so other Codex work must know that share's size.
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
    });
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
      headBranch: "feature",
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

Deno.test("unverifiable sibling activity holds planning and locked launch with no assignments", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const base = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, base);
    const pane = {
      socketPath: "/tmp/tmux-test/socket",
      serverPid: 4444,
      paneId: "%1",
      paneTty: "/dev/pts/11",
      panePid: 4445,
    };
    const opts = fixture.options(SESSION_A, {
      env: (name) =>
        name === "TMUX"
          ? `${pane.socketPath},4444,0`
          : name === "TMUX_PANE"
          ? pane.paneId
          : fixture.env(SESSION_A)[name],
      readTmuxPane: () => Promise.resolve(pane),
      readCallerPids: () => Promise.resolve([4446, 1]),
      verifySharedCodexTerminal: () =>
        Promise.resolve({
          ok: true,
          pairingKey: "fixture-pair",
          siblingThreads: [SESSION_B],
        }),
      readNativeListing: () => Promise.reject(new Error("private fixture detail")),
      readExternalJobs: () => Promise.resolve([]),
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
      allowanceMinimums: { codex: 0.1 },
    });
    const planDeps = {
      director: opts,
      discover: discoverWithLabels(["Terra"]),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities,
      },
      toolCapacity: () => Promise.resolve("available" as const),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 5 }),
    };
    for (
      const action of [
        () => directorCommand(["challenge-plan", run.runId], planDeps),
        () =>
          claimAssignment(run.runId, {
            repository: repo,
            number: 2355,
            skill: "work-issue",
            worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
          }, opts),
      ]
    ) {
      const error = await assertRejects(
        action,
        Error,
        "Sibling native worker activity cannot be verified",
      );
      assert(!error.message.includes(SESSION_B));
      assert(!error.message.includes("private fixture detail"));
    }
    const ambiguousOpts = {
      ...opts,
      readNativeListing: () => Promise.resolve({ "/root": "running" as const }),
      verifySharedCodexTerminal: () =>
        Promise.resolve({
          ok: false,
          failureCode: "thread_binding_ambiguous",
          failureReason: "Codex thread terminal snapshot binding is ambiguous",
        }),
    };
    const challenge = await directorCommand(["challenge-plan", run.runId], {
      ...planDeps,
      director: ambiguousOpts,
    }) as { terminalCapacity: { occupied: number; remaining: number } };
    assertEquals([challenge.terminalCapacity.occupied, challenge.terminalCapacity.remaining], [
      0,
      0,
    ]);
    await assertRejects(
      () =>
        claimAssignment(run.runId, {
          repository: repo,
          number: 2355,
          skill: "work-issue",
          worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
        }, ambiguousOpts),
      Error,
      "No workstream place is available",
    );
    const saved = await readRun(run.runId, base);
    assert("record" in saved);
    assertEquals(saved.record.assignments.length, 0);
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

Deno.test("shared Codex background server and direct client agree across planning and launch on the six-record reproduction", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, "work on urgent issues");
    const repo = EPIC_SCOPE.repository;
    const otherOrigin = {
      kind: "tmux" as const,
      id: "tmux:/tmp/tmux-1000/other:8888:%0",
      tmuxSocket: "/tmp/tmux-1000/other",
      tmuxServerPid: 8888,
      tmuxPane: "%0",
      tty: "/dev/pts/1",
    };
    const paneOne = {
      socketPath: "/tmp/tmux-1000/default",
      serverPid: 10630,
      paneId: "%3",
      paneTty: "/dev/pts/4",
      panePid: 661646,
    };
    const paneTwo = {
      socketPath: "/tmp/tmux-1000/default",
      serverPid: 10630,
      paneId: "%4",
      paneTty: "/dev/pts/5",
      panePid: 771747,
    };
    const seedOptsFor = (paneId: string) =>
      fixture.options(SESSION_B, {
        readTerminalOrigin: () =>
          Promise.resolve({
            ...otherOrigin,
            id: `tmux:/tmp/tmux-1000/other:8888:${paneId}`,
            tmuxPane: paneId,
          }),
        readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9, 0.9] }),
        allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
      });
    const otherRunOpts = seedOptsFor("%0");
    const otherRun = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Other terminal work",
    }, otherRunOpts);

    // Seed the exact 6-record reproduction:
    // 5 records on a different tmux server/pane (4 pending + 1 uncertain) + 1 uncertain without origin.
    for (
      const [number, seedPane] of [[501, "%0"], [502, "%0"], [503, "%0"], [504, "%1"]] as const
    ) {
      await claimAssignment(otherRun.runId, {
        repository: "WebJamApps/web-jam-back",
        number,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
      }, seedOptsFor(seedPane));
    }
    const uncElsewhere = await claimAssignment(otherRun.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 505,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, seedOptsFor("%1"));
    await recordOutcome(
      otherRun.runId,
      uncElsewhere.key,
      uncElsewhere.handoffId,
      { exitCode: 1 },
      seedOptsFor("%1"),
    );
    const uncNoOrigin = await claimAssignment(otherRun.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 506,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, seedOptsFor("%1"));
    await recordOutcome(
      otherRun.runId,
      uncNoOrigin.key,
      uncNoOrigin.handoffId,
      { exitCode: 1 },
      seedOptsFor("%1"),
    );
    const savedOther = await readRun(otherRun.runId, otherRunOpts);
    if (!("record" in savedOther)) throw new Error("missing other run");
    const seededOther = structuredClone(savedOther.record);
    for (const assignment of seededOther.assignments) {
      if (assignment.number === 506) delete assignment.handoffs[0].terminalOrigin;
      else assignment.handoffs[0].terminalOrigin = otherOrigin;
    }
    await saveRecord(seededOther, otherRunOpts);

    const makeTerminalOpts = (
      pane: typeof paneOne,
      mode: "shared-ok" | "shared-mid-exit" | "shared-unreadable" | "shared-no-client" | "direct",
    ) => {
      let checkCount = 0;
      const baseEnv: Record<string, string | undefined> = {
        ...fixture.env(SESSION_A),
        TMUX: `${pane.socketPath},${pane.serverPid},0`,
        TMUX_PANE: pane.paneId,
      };
      return fixture.options(SESSION_A, {
        env: (name) => baseEnv[name],
        readTmuxPane: () => Promise.resolve(pane),
        readCallerPids: () =>
          Promise.resolve(
            mode === "direct" ? [9901, pane.panePid, pane.serverPid, 1] : [9901, 667199, 4517, 1],
          ),
        ...(mode === "direct" ? {} : {
          verifySharedCodexTerminal: (_pane, _key, thread, purpose) => {
            if (thread !== SESSION_A || purpose !== "capacity") {
              return Promise.resolve({ ok: false });
            }
            checkCount++;
            if (mode === "shared-ok") {
              return Promise.resolve({
                ok: true,
                pairingKey: `667199:4517:${pane.panePid + 100}:${pane.panePid}:2992040-2994729`,
              });
            }
            if (mode === "shared-mid-exit") {
              return Promise.resolve(
                checkCount % 2 === 1
                  ? {
                    ok: true,
                    pairingKey: `667199:4517:${pane.panePid + 100}:${pane.panePid}:2992040-2994729`,
                  }
                  : {
                    ok: false,
                    failureReason: "interactive Codex client verification changed during check",
                  },
              );
            }
            if (mode === "shared-no-client") {
              return Promise.resolve({
                ok: false,
                failureReason:
                  "Director cannot link this conversation to a live Codex client in the recorded pane.",
              });
            }
            return Promise.reject(new Error(`unreadable:${SESSION_A}`));
          },
        }),
        readExternalJobs: () => Promise.resolve([]),
        readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9, 0.9] }),
        allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
      });
    };

    const epicRoot = {
      ref: { repo, number: 2352 },
      title: "Director Epic",
      body: "",
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    };
    const prereqs = [2601, 2602, 2603].map((number) => ({
      ref: { repo, number },
      title: `Prereq ${number}`,
      body: "",
      state: "open" as const,
      epic: false,
      priority: null,
      labels: ["Terra"],
    }));
    const snapshot = {
      selected: [epicRoot],
      issues: [epicRoot, ...prereqs],
      children: prereqs.map((child) => ({ parent: epicRoot.ref, child: child.ref })),
      dependencies: [],
      dependencyClear: prereqs,
      cycles: [],
      unverified: [],
      selectedComplete: true,
    };
    const choices = prereqs.map((item, idx) => ({
      key: `${repo.toLowerCase()}#${item.ref.number}`,
      worker: "gpt-6.1-terra",
      tool: "codex" as const,
      effort: "high",
      reviewer: "Astra",
      minutes: 30 - idx * 5,
      uncertain: true,
      fitsCapacity: true,
    }));
    const planDeps = (director: ReturnType<typeof makeTerminalOpts>) => ({
      director,
      discover: () => Promise.resolve(snapshot),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeListing: () => Promise.resolve({ "/root": "running" as const }),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.9] },
            "claude-code": { status: "unknown" as const, remaining: [] },
            "agy-gemini": { status: "available" as const, remaining: [0.9, 0.9] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      reviewRanks: () => Promise.resolve({ terra: 1, astra: 5 }),
    });

    const sharedOkOpts = makeTerminalOpts(paneOne, "shared-ok");
    const run = await startRun(EPIC_SCOPE, sharedOkOpts);

    // 1. Shared-server verified: planning reports 1 occupied, 2 remaining, 5 elsewhere, and admits 2 of 3 prereqs.
    const chOk = await directorCommand(["challenge-plan", run.runId], planDeps(sharedOkOpts)) as {
      digest: string;
      terminalCapacity: {
        occupied: number;
        remaining: number;
        elsewhereCount: number;
        originFailure?: string;
      };
    };
    assertEquals(chOk.terminalCapacity.occupied, 1);
    assertEquals(chOk.terminalCapacity.remaining, 2);
    assertEquals(chOk.terminalCapacity.elsewhereCount, 5);
    assertEquals(chOk.terminalCapacity.originFailure, undefined);

    // A new coordinator process must honor the persisted zero budget. Only
    // attesting a fresh challenge can raise it, even with two free places.
    await directorCommand(["attest-plan", run.runId], {
      ...planDeps(sharedOkOpts),
      assessmentInput: {
        digest: chOk.digest,
        places: 0,
        minimums: { codex: 0.1 },
        choices,
      },
    });
    const restarted = planDeps(makeTerminalOpts(paneOne, "shared-ok"));
    const held = await directorCommand(["plan", run.runId], restarted) as Array<{ status: string }>;
    assertEquals(held.map((item) => item.status), ["waiting", "waiting", "waiting"]);
    await assertRejects(
      () =>
        claimAssignment(run.runId, {
          repository: repo,
          number: 2601,
          skill: "work-issue",
          worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
        }, restarted.director),
      Error,
      "No workstream place is available",
    );
    const fresh = await directorCommand(["challenge-plan", run.runId], restarted) as {
      digest: string;
    };
    await directorCommand(["attest-plan", run.runId], {
      ...restarted,
      assessmentInput: {
        digest: fresh.digest,
        places: 3,
        minimums: { codex: 0.1 },
        choices,
      },
    });
    const planOk = await directorCommand(["plan", run.runId], planDeps(sharedOkOpts)) as Array<{
      key: string;
      status: string;
    }>;
    assertEquals(planOk.filter((r) => r.status === "candidate").length, 2);
    assertEquals(planOk.filter((r) => r.status === "waiting").length, 1);

    // 2. Shared-server mid-check exit & unreadable lookup fail closed identically across
    //    challenge-plan, plan, and launch without leaking session identifiers.
    for (
      const [mode, expectedPhrase] of [
        ["shared-mid-exit", "changed during check"],
        ["shared-unreadable", "could not be read"],
        ["shared-no-client", "cannot link this conversation"],
      ] as const
    ) {
      const failOpts = makeTerminalOpts(paneOne, mode);
      const chFail = await directorCommand(["challenge-plan", run.runId], planDeps(failOpts)) as {
        terminalCapacity: {
          occupied: number;
          confirmedLocal: number;
          possibleLocal: number;
          remaining: number;
          elsewhereCount: number;
          originFailure?: string;
          waitReason?: string;
        };
      };
      assertEquals(chFail.terminalCapacity.occupied, 6);
      assertEquals(chFail.terminalCapacity.confirmedLocal, 0);
      assertEquals(chFail.terminalCapacity.possibleLocal, 6);
      assertEquals(chFail.terminalCapacity.remaining, 0);
      assertEquals(chFail.terminalCapacity.elsewhereCount, 0);
      assertStringIncludes(chFail.terminalCapacity.originFailure ?? "", expectedPhrase);
      assertStringIncludes(chFail.terminalCapacity.waitReason ?? "", expectedPhrase);
      assert(!(chFail.terminalCapacity.waitReason ?? "").includes(SESSION_A));

      const planFail = await directorCommand(["plan", run.runId], planDeps(failOpts)) as Array<{
        status: string;
        waitDetail?: string;
      }>;
      assertEquals(planFail.filter((r) => r.status === "candidate").length, 0);
      assertEquals(planFail.filter((r) => r.status === "waiting").length, 3);
      for (const item of planFail) {
        assertStringIncludes(item.waitDetail ?? "", expectedPhrase);
        assert(!(item.waitDetail ?? "").includes(SESSION_A));
      }

      const err = await assertRejects(
        () =>
          claimAssignment(run.runId, {
            repository: repo,
            number: 2601,
            skill: "work-issue",
            worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
          }, failOpts),
        Error,
        expectedPhrase,
      );
      assert(!err.message.includes(SESSION_A));
    }

    // 3. Direct-client path and shared-server path both allow claiming 2 local jobs (filling 3rd place)
    //    and refuse the 4th total job (3rd new launch), while all 6 pre-existing assignments keep owners.
    const directOpts = makeTerminalOpts(paneTwo, "direct");
    const chDirect = await directorCommand(["challenge-plan", run.runId], planDeps(directOpts)) as {
      terminalCapacity: { occupied: number; remaining: number; elsewhereCount: number };
    };
    assertEquals(chDirect.terminalCapacity.occupied, 1);
    assertEquals(chDirect.terminalCapacity.remaining, 2);
    assertEquals(chDirect.terminalCapacity.elsewhereCount, 5);

    const claim1 = await claimAssignment(run.runId, {
      repository: repo,
      number: 2601,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, sharedOkOpts);
    const claim2 = await claimAssignment(run.runId, {
      repository: repo,
      number: 2602,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, sharedOkOpts);
    assertEquals(claim1.key, `${repo}#2601`);
    assertEquals(claim2.key, `${repo}#2602`);

    // 3rd local job (1 originless + 2 claimed = 3 occupied) is now full; 4th is refused in both planning and launch.
    const chFull = await directorCommand(["challenge-plan", run.runId], planDeps(sharedOkOpts)) as {
      terminalCapacity: { occupied: number; remaining: number };
    };
    assertEquals(chFull.terminalCapacity.occupied, 3);
    assertEquals(chFull.terminalCapacity.remaining, 0);
    await assertRejects(
      () =>
        claimAssignment(run.runId, {
          repository: repo,
          number: 2603,
          skill: "work-issue",
          worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
        }, sharedOkOpts),
      Error,
      "No workstream place is available",
    );

    // Direct client in paneTwo sees paneOne's 2 claimed jobs as elsewhere (still 1 occupied, 2 remaining)!
    const chPaneTwo = await directorCommand(
      ["challenge-plan", run.runId],
      planDeps(directOpts),
    ) as {
      terminalCapacity: { occupied: number; remaining: number; elsewhereCount: number };
    };
    assertEquals(chPaneTwo.terminalCapacity.occupied, 1);
    assertEquals(chPaneTwo.terminalCapacity.remaining, 2);
    assertEquals(chPaneTwo.terminalCapacity.elsewhereCount, 7);

    // Continuation requires a fresh two-pass check, including when the last
    // verified turn finished in this same pane.
    await recordOutcome(run.runId, claim1.key, claim1.handoffId, {
      reportedModel: "gpt-6.1-terra",
      observedEffort: "high",
      sessionRef: "worker-finished-2601",
      turnStatus: "finished",
    }, sharedOkOpts);
    await assertRejects(
      () => claimContinuation(run.runId, claim1.key, makeTerminalOpts(paneOne, "shared-mid-exit")),
      Error,
      "changed during check",
    );
    const resumed = await claimContinuation(run.runId, claim1.key, sharedOkOpts);
    const continued = resumed.record.assignments.find((item) => item.key === claim1.key);
    assertEquals(continued?.continuation?.terminalOrigin?.tmuxPane, paneOne.paneId);

    // All 6 original records in the other run retain their owners untouched.
    const verifiedOther = await readRun(otherRun.runId, otherRunOpts);
    if (!("record" in verifiedOther)) throw new Error("missing other run");
    assertEquals(verifiedOther.record.assignments.length, 6);
    assertEquals(verifiedOther.record.coordinator.sessionId, SESSION_B);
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
          (name) => Promise.resolve({ status: name === "claude-code" ? "exhausted" : "available" }),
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

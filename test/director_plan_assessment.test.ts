import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { githubPlanSource } from "../src/director/plan_assessment.ts";
import { startRun } from "../src/director/run.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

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

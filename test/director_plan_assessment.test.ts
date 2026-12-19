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

Deno.test("PR history is paginated once per repository, including after 1000 entries", async () => {
  const rows = Array.from(
    { length: 1105 },
    () => ({ body: "unrelated", headRefName: "other", state: "closed" }),
  );
  rows[1104] = { body: "Closes #2356", headRefName: "branch", state: "closed" };
  const pages = Array.from({ length: 12 }, (_, index) => rows.slice(index * 100, (index + 1) * 100))
    .filter((page) => page.length);
  let reads = 0;
  const source = githubPlanSource(() => "/tmp/test", () => {
    reads++;
    return Promise.resolve(pages);
  }, () => Promise.resolve(false));
  const makeIssue = (number: number) => ({
    ref: { repo: "WebJamApps/web-jam-tools", number },
    title: "Task",
    body: "",
    state: "open" as const,
    epic: false,
    priority: null,
    labels: [],
  });
  const [one, two] = await Promise.all([
    source.inspect(makeIssue(2355)),
    source.inspect(makeIssue(2356)),
  ]);
  assertEquals([one, two, reads], ["clean", "history", 1]);
  const incomplete = githubPlanSource(
    () => "/tmp/test",
    () => Promise.resolve([pages[0].slice(0, 20), pages[1]]),
    () => Promise.resolve(false),
  );
  await assertRejects(() => incomplete.inspect(makeIssue(2355)), Error, "incomplete");
});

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

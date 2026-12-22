import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { readRun } from "../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("CLI usage names planning, queue, PR handoff and final verification commands", async () => {
  const error = await assertRejects(() => directorCommand([]));
  assert(error instanceof Error);
  for (
    const command of [
      "plan",
      "queue",
      "prepare-pr",
      "launch-pr",
      "finish-pr",
      "complete-prs",
      "complete-issues",
    ]
  ) {
    assertStringIncludes(error.message, command);
  }
});

Deno.test("CLI rejects malformed and out-of-range reservation estimates", async () => {
  for (const input of ["{}", "null", '{"codex":0}', '{"codex":1.1}', '{"other":0.1}', "not-json"]) {
    await assertRejects(
      () => directorCommand(["prepare-pr", "--minimums", input]),
      Error,
      "minimums",
    );
  }
});

Deno.test("CLI refresh persists a PR list and refuses completion without final verification", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = fx.options(SESSION_A);
    const run = await directorCommand(["start-prs", "WebJamApps/web-jam-tools", "PR queue"], {
      director,
    }) as { runId: string };
    const pullRequests = {
      open: () =>
        Promise.resolve([{
          repository: "WebJamApps/web-jam-tools",
          number: 11,
          title: "Draft",
          state: "open" as const,
          draft: true,
          owner: "author",
          headRepository: null,
          head: "b".repeat(40),
          base: "c".repeat(40),
          baseBranch: "dev",
        }]),
      read: () => {
        throw new Error("unexpected read");
      },
      baseTip: () => Promise.resolve("a".repeat(40)),
    };
    await directorCommand(["refresh-prs", run.runId], { director, pullRequests });
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.pullRequests?.[0].pullRequest.headRepository, null);
    assertEquals(saved.record.pullRequests?.[0].baseTip, "a".repeat(40));
    const { updateRun } = await import("../src/director/run.ts");
    await assertRejects(() =>
      updateRun(run.runId, (record) => ({ ...record, status: "complete" }), director)
    );
  }));

Deno.test("CLI starts a run and performs a simulated Claude handoff", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const readiness = {
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Opus"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    const run = await directorCommand([
      "start-epic",
      "WebJamApps/web-jam-tools",
      "2352",
      "Director",
    ], { director }) as { runId: string };
    const args = [
      "dispatch-claude",
      run.runId,
      "WebJamApps/web-jam-tools",
      "2355",
      fx.root,
      "claude-opus-5-6",
      "xhigh",
      "Respect guards.",
    ];
    let calls = 0;
    const snapshot = await discoverFixture({
      kind: "epic",
      ref: { repo: "WebJamApps/web-jam-tools", number: 2352 },
    });
    let designVerified = false;
    const key = "webjamapps/web-jam-tools#2355";
    const planEvidence = {
      places: 2,
      active: [],
      manual: [],
      contributors: { [key]: [] },
      reviewerSlots: { Astra: 1 },
      choices: {
        [key]: [{
          worker: "claude-opus-5-6",
          tool: "claude-code" as const,
          effort: "xhigh",
          allowance: "claude-code" as const,
          reviewer: "Astra",
          eligible: true,
          reviewerEligible: true,
          workerAvailable: true,
          reviewerAvailable: true,
          minutes: 30,
          uncertain: true,
        }],
      },
    };
    const options = {
      director,
      codexCapacity: () => Promise.resolve({ status: "available" as const }),
      toolCapacity: () => Promise.resolve("available" as const),
      reviewRanks: () => Promise.resolve({ opus: 4, astra: 5 }),
      readiness,
      readPlanEvidence: () => Promise.resolve(planEvidence),
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      discoverySource: {
        issue: (ref: { number: number }) =>
          Promise.resolve(snapshot.issues.find((item) => item.ref.number === ref.number)!),
        children: () => Promise.resolve([snapshot.issues[1].ref]),
        blockers: () => Promise.resolve([]),
        openIssues: () => Promise.resolve([]),
        openEpics: () => Promise.resolve([]),
      },
      verifyEpic: () => Promise.resolve(designVerified),
      verifyClosed: () => Promise.resolve(false),
      launch: (input: { effort: string; ultracode: boolean }) => {
        calls++;
        assertEquals(input.effort, "xhigh");
        assertEquals(input.ultracode, false);
        return Promise.resolve({
          evidence: {
            reportedModel: "claude-opus-5-6",
            sessionRef: "worker",
            observedEffort: "xhigh",
            observedUltracode: "unknown" as const,
          },
          turn: "finished" as const,
        });
      },
    };
    await assertRejects(() => directorCommand(args.with(2, "Other/web-jam-tools"), options));
    assertEquals(calls, 0);
    await assertRejects(() => directorCommand(args, options));
    assertEquals(calls, 0);
    designVerified = true;
    const plan = await directorCommand(["plan", run.runId], {
      ...options,
      planEvidence,
    }) as { status: string }[];
    assertEquals(plan[0].status, "candidate");
    const otherEffort = {
      ...planEvidence,
      choices: { [key]: [{ ...planEvidence.choices[key][0], effort: "high" }] },
    };
    await assertRejects(() =>
      directorCommand(args, {
        ...options,
        readPlanEvidence: () => Promise.resolve(otherEffort),
      })
    );
    assertEquals(calls, 0);
    await directorCommand(args, options);
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].worker.sessionRef, "worker");
    assertEquals(calls, 1);
  }));

Deno.test("default queue source completes an empty PR scope and holds an unverified owner", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = fx.options(SESSION_A);
    const run = await directorCommand(["start-prs", "WebJamApps/web-jam-tools", "PR queue"], {
      director,
    }) as { runId: string };
    const pr = {
      repository: "WebJamApps/web-jam-tools",
      number: 11,
      title: "Draft",
      state: "open" as const,
      draft: true,
      owner: "author",
      headRepository: null,
      head: "b".repeat(40),
      base: "c".repeat(40),
      baseBranch: "dev",
    };
    let open = true;
    const pullRequests = {
      open: () => Promise.resolve(open ? [pr] : []),
      read: () => Promise.resolve({ ...pr, state: "closed" as const }),
      baseTip: () => Promise.resolve(pr.base),
    };
    const held = await directorCommand(["queue", run.runId], { director, pullRequests }) as {
      items: Array<{ action: string }>;
    };
    assertEquals(held.items[0].action, "blocked");
    open = false;
    const complete = await directorCommand(["complete-prs", run.runId], {
      director,
      pullRequests,
    }) as { status: string };
    assertEquals(complete.status, "complete");
  }));

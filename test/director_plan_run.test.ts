import { assert, assertEquals, assertRejects } from "@std/assert";
import { replanRun } from "../src/director/plan_run.ts";
import {
  claimAssignment,
  recordOutcome,
  recordQuestion,
  requestDecision,
  startRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { verifyNewWorkPolicy } from "../src/director/work_policy.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("whole-run plan uses discovery and saves the next assignment and reason", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const key = "webjamapps/web-jam-tools#2355";
    const plan = await replanRun(run.runId, discoverFixture, {
      places: 2,
      active: [],
      manual: [],
      contributors: { [key]: [] },
      reviewerSlots: { Astra: 1 },
      choices: {
        [key]: [{
          worker: "claude-opus-5-6",
          tool: "claude-code" as const,
          effort: "high",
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
    }, options);
    assertEquals(plan[0].status, "candidate");
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals((saved.record.plan as { items: unknown[] }).items, plan);
  }));

const KEY = "webjamapps/web-jam-tools#2355";
const evidence = {
  places: 2,
  active: [],
  manual: [],
  contributors: { [KEY]: [] },
  reviewerSlots: { Astra: 1 },
  choices: {
    [KEY]: [{
      worker: "gpt-6.1-terra",
      tool: "codex" as const,
      effort: "high",
      allowance: "codex" as const,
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

/** An Epic with one ready issue, and an open pull request of a prerequisite elsewhere. */
const withEpic = (
  test: (
    run: {
      id: string;
      options: ReturnType<Parameters<Parameters<typeof withDirectorFixture>[0]>[0]["options"]>;
      plan: () => ReturnType<typeof replanRun>;
      policy: (inspected?: () => Promise<unknown>) => ReturnType<typeof verifyNewWorkPolicy>;
      claim: () => ReturnType<typeof claimAssignment>;
    },
  ) => Promise<void>,
  linked = true,
) =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const { runId: id } = await startRun(EPIC_SCOPE, options);
    if (linked) {
      const read = await readRun(id, options);
      assert("record" in read);
      read.record.reviewQueue = {
        issueLinks: [{
          repository: "WebJamApps/web-jam-back",
          number: 40,
          issues: [{ repo: "WebJamApps/web-jam-back", number: 39 }],
        }],
      };
      await saveRecord(read.record, options);
    }
    const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
    await test({
      id,
      options,
      plan: () => replanRun(id, discoverFixture, evidence, options),
      policy: (during) =>
        verifyNewWorkPolicy(
          id,
          { repository: EPIC_SCOPE.repository, number: 2355, worker },
          {
            discover: discoverFixture,
            plan: async () => {
              await during?.();
              return evidence;
            },
            reviewRanks: () => Promise.resolve({ terra: 2, astra: 5 }),
            queue: { inspect: () => Promise.reject(new Error("no pull request to read")) },
          },
          options,
        ),
      claim: () =>
        claimAssignment(id, {
          repository: EPIC_SCOPE.repository,
          number: 2355,
          skill: "work-issue",
          worker,
        }, options),
    });
  });

Deno.test("a question for the whole run holds an Epic's next issue until Josh answers it", () =>
  withEpic(async ({ id, options, plan, policy, claim }) => {
    const { created } = await requestDecision(
      id,
      { holds: "run", pullRequest: { repository: "WebJamApps/web-jam-back", number: 40 } },
      "Change the plan of this Epic?",
      options,
    );
    assert(created);
    const [item] = await plan();
    assertEquals(item.status, "waiting");
    assertEquals(item.reason, "Waiting for Josh to answer a question that holds this work");
    await assertRejects(() => policy(), Error);
    await assertRejects(claim, Error, "A question waiting for Josh holds");
  }));

Deno.test("a question about an unrelated pull request lets an Epic's next issue start", () =>
  withEpic(async ({ id, options, plan, claim }) => {
    // A prerequisite's pull request is in another repository that this run covers.
    const { question } = await requestDecision(
      id,
      { holds: "pull-request", pullRequest: { repository: "webjamapps/web-jam-back", number: 40 } },
      "Rebase the prerequisite?",
      options,
    );
    assertEquals(question.pullRequest, { repository: "WebJamApps/web-jam-back", number: 40 });
    assertEquals((await plan())[0].status, "candidate");
    const { key, handoffId } = await claim();
    // A later question for the whole run leaves the worker that is already running alone.
    await recordQuestion(id, {
      id: "later",
      text: "Pause new work?",
      holds: "run",
      pullRequest: null,
      from: "coordinator",
      askedAt: new Date().toISOString(),
    }, options);
    const record = await recordOutcome(id, key, handoffId, {
      reportedModel: "gpt-6.1-terra",
      observedEffort: "high",
      sessionRef: "worker",
      turnStatus: "finished",
    }, options);
    assertEquals(record.assignments[0].handoffs[0].outcome?.turnStatus, "finished");
  }));

Deno.test("a question saved while an issue is being checked still holds it", () =>
  withEpic(async ({ id, options, policy }) => {
    await assertRejects(
      () =>
        policy(() =>
          requestDecision(id, { holds: "run", pullRequest: null }, "Pause new work?", options)
        ),
      Error,
      "A question waiting for Josh holds",
    );
  }, false));

import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  type DirectorIssue,
  discover,
  type DiscoverySource,
  issueKey,
  type IssueRef,
} from "../src/director/discovery.ts";
import {
  attestPlan,
  challengePlan,
  githubPlanSource,
  type PlanSource,
  readAssessedPlan,
} from "../src/director/plan_assessment.ts";
import { replanRun } from "../src/director/plan_run.ts";
import type { OperationalBlocker } from "../src/director/record.ts";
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
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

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

Deno.test("planning assessment and replanRun trace verified tool failures across existing work, other owners, incomplete pages, and stale digests", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const urgentUrl =
      "https://github.com/WebJamApps/web-jam-back/issues?q=is%3Aissue%20state%3Aopen%20field.priority%3AUrgent%20label%3ATerra";
    await fx.invocation(SESSION_A, urgentUrl);
    await fx.session(SESSION_B);
    const optionsA = fx.options(SESSION_A);
    const optionsB = fx.options(SESSION_B);
    const run = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Filtered Urgent run",
      selection: {
        url: urgentUrl,
        query: "is:issue state:open field.priority:Urgent label:Terra",
        label: "Terra",
      },
    }, optionsA);

    // Another Director run owns upstream WebJamApps/web-jam-tools#17.
    const otherRun = await startRun(EPIC_SCOPE, optionsB);
    await claimAssignment(
      otherRun.runId,
      {
        repository: "WebJamApps/web-jam-tools",
        number: 17,
        skill: "work-issue",
        worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
      },
      { ...optionsB, allowanceMinimums: { codex: 0.1 } },
    );

    const now = "2026-12-31T05:30:00Z";
    const mkBlocker = (
      id: string,
      from: string,
      to: string,
      reason: string,
      digestChar: string,
    ): OperationalBlocker => ({
      id,
      issue: from,
      operation: "repair",
      observation: {
        ref: `check:${id}`,
        check: "pr_worktree_progress.baseTip",
        target: from,
        observedAt: now,
        digest: digestChar.repeat(64),
      },
      toolRevision: "b".repeat(40),
      blockerIssue: to,
      reason,
      judgmentDigest: digestChar.repeat(64),
      coordinatorSessionId: SESSION_A,
      coordinatorGeneration: 1,
      lastCheckedAt: now,
      nextStep: "follow-upstream",
    });

    const loaded = await readRun(run.runId, optionsA);
    assert("record" in loaded);
    loaded.record.issues = [
      { key: "WebJamApps/web-jam-back#11", status: "outstanding" },
      { key: "WebJamApps/web-jam-back#12", status: "outstanding" },
      { key: "WebJamApps/web-jam-back#13", status: "outstanding" },
    ];
    loaded.record.operationalBlockers = [
      mkBlocker(
        "ob-11",
        "WebJamApps/web-jam-back#11",
        "WebJamApps/web-jam-tools#17",
        "backend repair waits on tooling fix",
        "4",
      ),
      mkBlocker(
        "ob-12",
        "WebJamApps/web-jam-back#12",
        "WebJamApps/web-jam-tools#17",
        "second backend task waits on same tooling fix",
        "5",
      ),
    ];
    await saveRecord(loaded.record, optionsA);

    const items: DirectorIssue[] = [
      {
        ref: { repo: "WebJamApps/web-jam-back", number: 11 },
        title: "Backend 11",
        body: "",
        state: "open",
        epic: false,
        priority: "Urgent",
        labels: ["Terra"],
      },
      {
        ref: { repo: "WebJamApps/web-jam-back", number: 12 },
        title: "Backend 12",
        body: "",
        state: "open",
        epic: false,
        priority: "Urgent",
        labels: ["Terra"],
      },
      {
        ref: { repo: "WebJamApps/web-jam-back", number: 13 },
        title: "Independent 13",
        body: "",
        state: "open",
        epic: false,
        priority: "Urgent",
        labels: ["Terra"],
      },
      {
        ref: { repo: "WebJamApps/web-jam-tools", number: 17 },
        title: "Tooling 17",
        body: "",
        state: "open",
        epic: false,
        priority: null,
        labels: ["Terra"],
      },
      {
        ref: { repo: "WebJamApps/web-jam-tools", number: 18 },
        title: "Inventory 18",
        body: "",
        state: "open",
        epic: false,
        priority: null,
        labels: ["Terra"],
      },
    ];
    const discoverySource: DiscoverySource = {
      issue: (ref: IssueRef) => {
        const found = items.find((item) => issueKey(item.ref) === issueKey(ref));
        return found ? Promise.resolve(found) : Promise.reject(new Error("missing"));
      },
      children: () => Promise.resolve([]),
      blockers: (ref: IssueRef) =>
        Promise.resolve(
          ref.repo === "WebJamApps/web-jam-tools" && ref.number === 17
            ? [{ repo: "WebJamApps/web-jam-tools", number: 18 }]
            : [],
        ),
      openIssues: (repoName: string) =>
        Promise.resolve(
          items.filter((item) => item.ref.repo === repoName && item.state === "open"),
        ),
      openEpics: () => Promise.resolve([]),
    };
    const producer = (scope: Parameters<typeof discover>[1]) =>
      discover(discoverySource, scope, () => Promise.resolve(true), () => Promise.resolve(true));

    const capacities = () =>
      Promise.resolve({
        codex: { status: "available" as const, remaining: [0.9, 0.9] },
        "claude-code": { status: "unknown" as const, remaining: [] },
        "agy-gemini": { status: "unknown" as const, remaining: [] },
        "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
      });

    // Existing open draft on upstream WebJamApps/web-jam-tools#18 prevents duplicate starts;
    // independent WebJamApps/web-jam-back#13 is clean and proceeds.
    const rawDraftPr = {
      number: 901,
      state: "open",
      merged_at: null,
      body: "Closes #18",
      head: {
        ref: "agy/18-inventory",
        sha: "c".repeat(40),
        repo: { full_name: "WebJamApps/web-jam-tools" },
      },
      base: {
        ref: "dev",
        repo: { full_name: "WebJamApps/web-jam-tools" },
      },
    };
    const planSourceWithDraft: PlanSource = {
      ...githubPlanSource(
        () => fx.root,
        (repoName) =>
          Promise.resolve(repoName === "WebJamApps/web-jam-tools" ? [[rawDraftPr]] : [[]]),
        () => Promise.resolve(false),
      ),
      capacities,
      nativeListing: () => Promise.resolve({}),
    };

    const challenge = await challengePlan(run.runId, producer, optionsA, planSourceWithDraft);
    assertEquals(
      challenge.work.find((w) => w.key === "webjamapps/web-jam-tools#18")?.state,
      "active",
    );
    assertEquals(
      challenge.work.find((w) => w.key === "webjamapps/web-jam-tools#18")?.pulls?.map((p) =>
        p.number
      ),
      [901],
    );
    assertEquals(
      challenge.work.find((w) => w.key === "webjamapps/web-jam-back#13")?.state,
      "clean",
    );

    await attestPlan(
      run.runId,
      {
        digest: challenge.digest,
        places: 2,
        minimums: { codex: 0.1 },
        choices: [
          {
            key: "webjamapps/web-jam-back#13",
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
      producer,
      optionsA,
      planSourceWithDraft,
    );

    const assessed = await readAssessedPlan(run.runId, producer, optionsA, planSourceWithDraft);
    assertEquals(assessed.ownedByOtherRun, {
      "webjamapps/web-jam-tools#17": otherRun.runId,
    });
    assert(assessed.active.includes("webjamapps/web-jam-tools#18"));

    const plan = await replanRun(run.runId, producer, assessed, optionsA);
    assertEquals(
      plan.filter((item) => item.status === "candidate").map((item) => item.key),
      ["webjamapps/web-jam-back#13"],
    );
    assertEquals(plan.find((item) => item.key === "webjamapps/web-jam-tools#18")?.status, "active");
    assertEquals(
      plan.find((item) => item.key === "webjamapps/web-jam-tools#17")?.ownedByRun,
      otherRun.runId,
    );
    assertEquals(
      plan.find((item) => item.key === "webjamapps/web-jam-tools#17")?.operationalReasons?.length,
      2,
    );

    // Incomplete PR history page ({"page":null}) in web-jam-tools fails closed for tools work while independent web-jam-back#13 stays clean.
    const incompletePageSource: PlanSource = {
      ...githubPlanSource(
        () => fx.root,
        (repoName) =>
          Promise.resolve(repoName === "WebJamApps/web-jam-tools" ? [{ page: null }] : [[]]),
        () => Promise.resolve(false),
      ),
      capacities,
      nativeListing: () => Promise.resolve({}),
    };
    const partialChallenge = await challengePlan(
      run.runId,
      producer,
      optionsA,
      incompletePageSource,
    );
    assertEquals(
      partialChallenge.work.find((w) => w.key === "webjamapps/web-jam-tools#18")?.state,
      "unreadable",
    );
    assertEquals(
      partialChallenge.work.find((w) => w.key === "webjamapps/web-jam-back#13")?.state,
      "clean",
    );
    assertEquals(partialChallenge.historyFailures?.length, 1);

    // Adding a new operational blocker invalidates the previously attested plan digest.
    const afterAttest = await readRun(run.runId, optionsA);
    assert("record" in afterAttest);
    afterAttest.record.operationalBlockers = [
      ...(afterAttest.record.operationalBlockers ?? []),
      mkBlocker(
        "ob-13",
        "WebJamApps/web-jam-back#13",
        "WebJamApps/web-jam-tools#18",
        "newly discovered blocker on 13",
        "6",
      ),
    ];
    await saveRecord(afterAttest.record, optionsA);
    await assertRejects(
      () => readAssessedPlan(run.runId, producer, optionsA, planSourceWithDraft),
      Error,
      "Planning evidence changed",
    );
  }));

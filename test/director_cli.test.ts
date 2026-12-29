import { discoverFixture } from "./support/director_discovery_fixture.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import {
  addHandoffIntent,
  beginContinuation,
  NOTICE_SCHEMA,
  observeContinuation,
  type OperationalBlocker,
  operationalBlockersFor,
  parseRunRecord,
  RECORD_SCHEMA,
  recordHandoffOutcome,
  recordLaunchRefusal,
  type RunRecord,
  type WorkerRef,
} from "../src/director/record.ts";
import type {
  OperationalBlockerChallenge,
  OperationalBlockerObservationInput,
  OperationalBlockerSource,
} from "../src/director/run.ts";
import { defaultOperationalBlockerSource } from "../src/director/run.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { SESSION_A, SESSION_B, snapshot, withDirectorFixture } from "./support/director_fixture.ts";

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
      "challenge-operational-blocker",
      "attest-operational-blocker",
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

Deno.test("operational blocker CLI enforces literal fixture cases for permitted, denied and fail-closed match evidence", () =>
  withDirectorFixture(async (fx) => {
    const AFFECTED_REPO = "WebJamApps/web-jam-back";
    const AFFECTED_NUMBER = 11;
    const AFFECTED_KEY = `${AFFECTED_REPO}#${AFFECTED_NUMBER}`;
    const TOOL_REPO = "WebJamApps/web-jam-tools";
    const PR_NUMBER = 42;
    const PR_KEY = `pr:${AFFECTED_REPO}#${PR_NUMBER}`;
    const HANDOFF_ID = "handoff-repair-1";
    const HEAD = "a".repeat(40);
    const BASE_TIP = "b".repeat(40);
    const TOOL_REVISION = "1".repeat(40);
    const OBSERVED_AT = "2026-12-27T05:00:00.000Z";
    const CHECKED_AT = "2026-12-27T05:05:00.000Z";
    const REASON = "pr_worktree_progress.baseTip rejects ancestor base tips fixed by #17";

    // Literal fixture inputs from "When a tool blocks a run" acceptance criteria.
    const VALID_SCENARIO = { step: "repair", owner: 1, target: "a", matches: [17] } as const;
    const VARIANT_CHANGED_OWNER = { owner: 2 } as const;
    const VARIANT_OLD_TARGET = { target: "b" } as const;
    const VARIANT_TWO_MATCHES = { matches: [17, 18] } as const;
    const VARIANT_NO_MATCHES = { matches: [] } as const;
    const VARIANT_WORKER_MESSAGE = { workerMessage: "use issue 17" } as const;
    const VARIANT_PR_SCOPE = { scope: "prs" } as const;
    const VARIANT_MISSING_OBSERVATION = { observation: null } as const;
    const VARIANT_EMPTY = {} as const;

    type ScenarioInput = {
      step: string;
      owner: number;
      target: string;
      matches: readonly number[];
      scope?: "epic" | "urgent" | "prs";
      workerMessage?: string;
      observation?: null;
      emptyInput?: boolean;
      unreadableIssue?: boolean;
      closedIssue?: boolean;
      unsupportedRepo?: boolean;
      changedIssueBodyAfterChallenge?: boolean;
      changedToolRevisionAfterChallenge?: boolean;
      unreadableToolRevision?: boolean;
      untrackedIssue?: boolean;
    };

    const issuesCatalog = (changedBody = false, closed = false) =>
      new Map<number, {
        ref: { repo: string; number: number };
        title: string;
        body: string;
        state: "open" | "closed";
        epic: boolean;
        labels: string[];
      }>([
        [17, {
          ref: { repo: TOOL_REPO, number: 17 },
          title: "Director: accept ancestor baseTip for stopped repairs",
          body: changedBody
            ? "Updated acceptance criteria after challenge."
            : "Accept ancestor baseTip when files are unchanged.",
          state: closed ? "closed" : "open",
          epic: false,
          labels: ["Neon"],
        }],
        [18, {
          ref: { repo: TOOL_REPO, number: 18 },
          title: "Director: alternate repair checkout fix",
          body: "Another plausible fix for checkout checks.",
          state: "open",
          epic: false,
          labels: ["Neon"],
        }],
      ]);

    async function setupScenario(
      fixture: Parameters<Parameters<typeof withDirectorFixture>[0]>[0],
      scenario: ScenarioInput,
    ) {
      await fixture.session(SESSION_A);
      await fixture.session(SESSION_B);
      const scopeKind = scenario.scope ?? "epic";
      await fixture.invocation(
        SESSION_A,
        scopeKind === "prs"
          ? "prs web-jam-back"
          : scopeKind === "urgent"
          ? "urgent issues web-jam-back"
          : "work on the Director epic",
      );
      const directorA = fixture.options(SESSION_A, { now: () => new Date(CHECKED_AT) });
      const directorB = fixture.options(SESSION_B, { now: () => new Date(CHECKED_AT) });

      // Start the primary run AND an unrelated sibling run to prove links stay scoped to one run.
      const run = await directorCommand(
        scopeKind === "prs"
          ? ["start-prs", AFFECTED_REPO, "PR queue"]
          : scopeKind === "urgent"
          ? ["start-urgent", AFFECTED_REPO, "Urgent queue"]
          : ["start-epic", TOOL_REPO, "2352", "Director"],
        { director: directorA },
      ) as { runId: string };

      const saved = await readRun(run.runId, directorA);
      assert("record" in saved);
      let seeded = saved.record;
      if (scopeKind !== "prs") {
        const linkedIssueNum = scenario.untrackedIssue ? 99 : AFFECTED_NUMBER;
        const linkedIssueKey = `${AFFECTED_REPO}#${linkedIssueNum}`;
        seeded = {
          ...addHandoffIntent(
            seeded,
            {
              repository: AFFECTED_REPO,
              number: PR_NUMBER,
              targetKind: "pr",
              skill: "fix-pr",
              worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
              pullRequest: { number: PR_NUMBER },
              prAction: {
                linkedIssues: [linkedIssueKey.toLowerCase()],
                head: HEAD,
                headBranch: `fix-${PR_NUMBER}`,
                baseBranch: "dev",
                baseTip: BASE_TIP,
                promptDigest: "c".repeat(64),
                worktreeDigest: "d".repeat(64),
                worktree: `/tmp/fix-pr-${PR_NUMBER}`,
                action: "repair-base",
                reviewer: "Astra",
              },
            },
            HANDOFF_ID,
            OBSERVED_AT,
          ),
          selectedIssueRefs: [{ repo: AFFECTED_REPO, number: linkedIssueNum }],
          issues: [{ key: linkedIssueKey, status: "outstanding" }],
          reviewQueue: {
            refreshedAt: OBSERVED_AT,
            issueLinks: [{
              issues: [{ repo: AFFECTED_REPO, number: linkedIssueNum }],
              repository: AFFECTED_REPO,
              number: PR_NUMBER,
              head: HEAD,
              headBranch: `fix-${PR_NUMBER}`,
              headRepository: AFFECTED_REPO,
              baseBranch: "dev",
              reportedBase: BASE_TIP,
              baseTip: BASE_TIP,
              draft: true,
              owners: [],
            }],
          },
          recoveryHolds: [PR_KEY],
        };
        await saveRecord(seeded, directorA);
      }

      // Create an independent second run in the same state directory.
      await fixture.invocation(SESSION_B, "urgent issues web-jam-tools");
      const otherRun = await directorCommand(["start-urgent", TOOL_REPO, "Other run"], {
        director: directorB,
      }) as { runId: string };

      let currentTarget: string = VALID_SCENARIO.target;
      let currentToolRevision = TOOL_REVISION;
      let issueBodyMutated = false;

      const makeObservation = (): OperationalBlockerObservationInput | null =>
        scenario.observation === null ? null : {
          ref: `handoff:${HANDOFF_ID}`,
          check: "pr_worktree_progress.baseTip",
          target: VALID_SCENARIO.target,
          observedAt: OBSERVED_AT,
          digest: "e".repeat(64),
          pullRequest: {
            repository: AFFECTED_REPO,
            number: PR_NUMBER,
            head: HEAD,
            baseBranch: "dev",
            baseTip: BASE_TIP,
          },
        };

      const source: OperationalBlockerSource = {
        observe: () => Promise.resolve(makeObservation()),
        liveTarget: () => Promise.resolve(currentTarget),
        toolRevision: () =>
          scenario.unreadableToolRevision
            ? Promise.reject(new Error("git rev-parse failed"))
            : Promise.resolve(currentToolRevision),
        issue: (ref) => {
          if (scenario.unreadableIssue) {
            return Promise.reject(new Error("GitHub 502 while reading issue"));
          }
          const found = issuesCatalog(issueBodyMutated, scenario.closedIssue).get(ref.number);
          if (!found) return Promise.reject(new Error(`Missing fixture issue #${ref.number}`));
          return Promise.resolve(found);
        },
      };

      const candidateRepo = scenario.unsupportedRepo ? "OtherOrg/web-jam-tools" : TOOL_REPO;
      const candidateNums = scenario.matches.length > 0 ? [...scenario.matches] : [17];
      const baseArgs = [
        run.runId,
        AFFECTED_REPO,
        String(AFFECTED_NUMBER),
        scenario.step,
        ...candidateNums.flatMap((n) => [candidateRepo, String(n)]),
        ...(scopeKind === "prs" ? [] : [
          "--pr",
          AFFECTED_REPO,
          String(PR_NUMBER),
          "--assignment",
          PR_KEY,
          "--handoff",
          HANDOFF_ID,
        ]),
      ];

      return {
        fixture,
        runId: run.runId,
        otherRunId: otherRun.runId,
        directorA,
        directorB,
        source,
        baseArgs,
        candidateRepo,
        setTarget: (value: string) => {
          currentTarget = value;
        },
        setToolRevision: (value: string) => {
          currentToolRevision = value;
        },
        mutateIssueBody: () => {
          issueBodyMutated = true;
        },
      };
    }

    // 1. PERMITTED baseline: {"step":"repair","owner":1,"target":"a","matches":[17]}
    {
      const ctx = await setupScenario(fx, { ...VALID_SCENARIO });
      const otherBefore = await readRun(ctx.otherRunId, ctx.directorB);
      assert("record" in otherBefore);

      const challenge = await directorCommand(
        ["challenge-operational-blocker", ...ctx.baseArgs],
        { director: ctx.directorA, operationalBlockerSource: ctx.source },
      ) as OperationalBlockerChallenge;
      assertEquals(challenge.issue, AFFECTED_KEY);
      assertEquals(challenge.operation, "repair");
      assertEquals(challenge.liveTarget, "a");
      assertEquals(challenge.toolRevision, TOOL_REVISION);
      assertEquals(challenge.candidates.map((c) => c.ref.number), [17]);

      // Interrupted save before rename preserves the prior complete record; retry persists cleanly.
      const beforeInterrupt = await snapshot(fx.stateDir);
      await assertRejects(
        () =>
          directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
            director: {
              ...ctx.directorA,
              beforeRename: () => Promise.reject(new Error("interrupted before rename")),
            },
            operationalBlockerSource: ctx.source,
            assessmentInput: {
              digest: challenge.digest,
              matches: [{ repo: TOOL_REPO, number: 17 }],
              reason: REASON,
            },
          }),
        DirectorRefusal,
        "interrupted before rename",
      );
      const afterInterrupt = await readRun(ctx.runId, ctx.directorA);
      assert("record" in afterInterrupt);
      assertEquals(operationalBlockersFor(afterInterrupt.record), []);
      const stateKey = Object.keys(beforeInterrupt).find((p) =>
        p.endsWith(`${ctx.runId}/state.json`)
      )!;
      assertEquals(await Deno.readTextFile(stateKey), beforeInterrupt[stateKey]);

      const recorded = await directorCommand(
        ["attest-operational-blocker", ...ctx.baseArgs],
        {
          director: ctx.directorA,
          operationalBlockerSource: ctx.source,
          assessmentInput: {
            digest: challenge.digest,
            matches: [{ repo: TOOL_REPO, number: 17 }],
            reason: REASON,
          },
        },
      ) as OperationalBlocker;
      assertEquals(recorded.blockerIssue, `${TOOL_REPO}#17`);
      assertEquals(recorded.operation, "repair");
      assertEquals(recorded.observation.target, "a");
      assertEquals(recorded.toolRevision, TOOL_REVISION);
      assertEquals(recorded.coordinatorGeneration, 1);
      assertEquals(recorded.nextStep, "follow-upstream");

      // Survives restart / fresh reload and leaves the other run completely untouched.
      const reloaded = await readRun(ctx.runId, ctx.directorA);
      assert("record" in reloaded);
      assertEquals(operationalBlockersFor(reloaded.record), [recorded]);
      const otherAfter = await readRun(ctx.otherRunId, ctx.directorB);
      assert("record" in otherAfter);
      assertEquals(otherAfter.record, otherBefore.record);

      // Re-attesting an identical active operational blocker is refused without duplicating it.
      await assertRejects(
        () =>
          directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
            director: ctx.directorA,
            operationalBlockerSource: ctx.source,
            assessmentInput: {
              digest: challenge.digest,
              matches: [{ repo: TOOL_REPO, number: 17 }],
              reason: REASON,
            },
          }),
        DirectorRefusal,
        "already recorded",
      );

      // Protected field check: non-protected updateRun cannot forge operationalBlockers.
      const { updateRun } = await import("../src/director/run.ts");
      await assertRejects(
        () => updateRun(ctx.runId, (r) => ({ ...r, operationalBlockers: [] }), ctx.directorA),
        DirectorRefusal,
        "Protected state",
      );
    }

    // Malformed CLI arguments fail closed before touching any run record.
    for (
      const badArgs of [
        ["challenge-operational-blocker", "20261227T050500Z-0123abcd"],
        [
          "challenge-operational-blocker",
          "20261227T050500Z-0123abcd",
          AFFECTED_REPO,
          "11",
          "deploy",
          TOOL_REPO,
          "17",
        ],
        [
          "challenge-operational-blocker",
          "20261227T050500Z-0123abcd",
          AFFECTED_REPO,
          "11",
          "repair",
          TOOL_REPO,
        ],
        [
          "challenge-operational-blocker",
          "20261227T050500Z-0123abcd",
          AFFECTED_REPO,
          "11",
          "repair",
          TOOL_REPO,
          "17",
          "--unknown",
        ],
      ]
    ) {
      await assertRejects(() => directorCommand(badArgs));
    }

    // 2. Varying one fact at a time against the valid baseline — all DENIED or FAIL-CLOSED.
    const negativeCases: Array<{
      name: string;
      scenario: ScenarioInput;
      run: (ctx: Awaited<ReturnType<typeof setupScenario>>) => Promise<void>;
    }> = [
      {
        name: "changed owner: {owner:2}",
        scenario: { ...VALID_SCENARIO, ...VARIANT_CHANGED_OWNER },
        run: async (ctx) => {
          const challenge = await directorCommand(
            ["challenge-operational-blocker", ...ctx.baseArgs],
            { director: ctx.directorA, operationalBlockerSource: ctx.source },
          ) as OperationalBlockerChallenge;
          // Owner 2 takes over the run before owner 1 attests (generation 1 -> 2).
          await ctx.fixture.invocation(SESSION_B, `resume ${ctx.runId}`);
          const { resumeRun } = await import("../src/director/run.ts");
          const resumed = await resumeRun(ctx.runId, ctx.directorB);
          assertEquals(resumed.kind, "resumed");
          const before = await snapshot(ctx.fixture.stateDir);
          // Owner 1's stale attestation is refused.
          const err = await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: {
                  digest: challenge.digest,
                  matches: [{ repo: TOOL_REPO, number: 17 }],
                  reason: REASON,
                },
              }),
            DirectorRefusal,
            "coordinated by session",
          );
          assertEquals(err.kind, "conflict");
          // Owner 2 replaying owner 1's challenge digest is also refused.
          const err2 = await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorB,
                operationalBlockerSource: ctx.source,
                assessmentInput: {
                  digest: challenge.digest,
                  matches: [{ repo: TOOL_REPO, number: 17 }],
                  reason: REASON,
                },
              }),
            DirectorRefusal,
            "evidence changed",
          );
          assertEquals(err2.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "old target: {target:'b'}",
        scenario: { ...VALID_SCENARIO, ...VARIANT_OLD_TARGET },
        run: async (ctx) => {
          const challenge = await directorCommand(
            ["challenge-operational-blocker", ...ctx.baseArgs],
            { director: ctx.directorA, operationalBlockerSource: ctx.source },
          ) as OperationalBlockerChallenge;
          const before = await snapshot(ctx.fixture.stateDir);
          ctx.setTarget(VARIANT_OLD_TARGET.target);
          const err = await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: {
                  digest: challenge.digest,
                  matches: [{ repo: TOOL_REPO, number: 17 }],
                  reason: REASON,
                },
              }),
            DirectorRefusal,
            "live target changed",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "two plausible matches: {matches:[17,18]}",
        scenario: { ...VALID_SCENARIO, ...VARIANT_TWO_MATCHES },
        run: async (ctx) => {
          const challenge = await directorCommand(
            ["challenge-operational-blocker", ...ctx.baseArgs],
            { director: ctx.directorA, operationalBlockerSource: ctx.source },
          ) as OperationalBlockerChallenge;
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: {
                  digest: challenge.digest,
                  matches: VARIANT_TWO_MATCHES.matches.map((number) => ({
                    repo: TOOL_REPO,
                    number,
                  })),
                  reason: REASON,
                },
              }),
            DirectorRefusal,
            "Multiple plausible tooling issues",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "no matching issue: {matches:[]}",
        scenario: { ...VALID_SCENARIO, ...VARIANT_NO_MATCHES },
        run: async (ctx) => {
          const challenge = await directorCommand(
            ["challenge-operational-blocker", ...ctx.baseArgs],
            { director: ctx.directorA, operationalBlockerSource: ctx.source },
          ) as OperationalBlockerChallenge;
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: {
                  digest: challenge.digest,
                  matches: [...VARIANT_NO_MATCHES.matches],
                  reason: REASON,
                },
              }),
            DirectorRefusal,
            "No matching open tooling issue",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "worker message alone: {workerMessage:'use issue 17'}",
        scenario: { ...VALID_SCENARIO, ...VARIANT_WORKER_MESSAGE },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: { ...VARIANT_WORKER_MESSAGE },
              }),
            DirectorRefusal,
            "worker message alone",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "PR-list request: {scope:'prs'}",
        scenario: { ...VALID_SCENARIO, ...VARIANT_PR_SCOPE },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["challenge-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
              }),
            DirectorRefusal,
            "pull request list retains its original scope",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "missing observation: {observation:null}",
        scenario: { ...VALID_SCENARIO, ...VARIANT_MISSING_OBSERVATION },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err1 = await assertRejects(
            () =>
              directorCommand(["challenge-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
              }),
            DirectorRefusal,
            "observation is missing",
          );
          assertEquals(err1.kind, "unreadable");
          const err2 = await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: { ...VARIANT_MISSING_OBSERVATION },
              }),
            DirectorRefusal,
            "observation",
          );
          assertEquals(err2.kind, "unreadable");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "empty judgment input: {}",
        scenario: { ...VALID_SCENARIO, emptyInput: true },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: { ...VARIANT_EMPTY },
              }),
            DirectorRefusal,
            "valid challenge digest",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "unreadable GitHub issue fails closed",
        scenario: { ...VALID_SCENARIO, unreadableIssue: true },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["challenge-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
              }),
            DirectorRefusal,
            "cannot be read from GitHub",
          );
          assertEquals(err.kind, "unreadable");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "closed tooling issue is refused",
        scenario: { ...VALID_SCENARIO, closedIssue: true },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["challenge-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
              }),
            DirectorRefusal,
            "must be open",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "unsupported repository is refused",
        scenario: { ...VALID_SCENARIO, unsupportedRepo: true },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["challenge-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
              }),
            DirectorRefusal,
            "supported WebJamApps repository",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name:
          "changed issue body or installed tool revision between challenge and attest is refused",
        scenario: {
          ...VALID_SCENARIO,
          changedIssueBodyAfterChallenge: true,
          changedToolRevisionAfterChallenge: true,
        },
        run: async (ctx) => {
          const challenge = await directorCommand(
            ["challenge-operational-blocker", ...ctx.baseArgs],
            { director: ctx.directorA, operationalBlockerSource: ctx.source },
          ) as OperationalBlockerChallenge;
          const before = await snapshot(ctx.fixture.stateDir);
          ctx.mutateIssueBody();
          await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: {
                  digest: challenge.digest,
                  matches: [{ repo: TOOL_REPO, number: 17 }],
                  reason: REASON,
                },
              }),
            DirectorRefusal,
            "evidence changed",
          );
          ctx.setToolRevision("9".repeat(40));
          await assertRejects(
            () =>
              directorCommand(["attest-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
                assessmentInput: {
                  digest: challenge.digest,
                  matches: [{ repo: TOOL_REPO, number: 17 }],
                  reason: REASON,
                },
              }),
            DirectorRefusal,
            "evidence changed",
          );
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "unreadable tool revision fails closed",
        scenario: { ...VALID_SCENARIO, unreadableToolRevision: true },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["challenge-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
              }),
            DirectorRefusal,
            "installed tool revision cannot be read",
          );
          assertEquals(err.kind, "unreadable");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
      {
        name: "untracked affected issue outside run is refused",
        scenario: { ...VALID_SCENARIO, untrackedIssue: true },
        run: async (ctx) => {
          const before = await snapshot(ctx.fixture.stateDir);
          const err = await assertRejects(
            () =>
              directorCommand(["challenge-operational-blocker", ...ctx.baseArgs], {
                director: ctx.directorA,
                operationalBlockerSource: ctx.source,
              }),
            DirectorRefusal,
            "not an active selection",
          );
          assertEquals(err.kind, "conflict");
          assertEquals(await snapshot(ctx.fixture.stateDir), before);
        },
      },
    ];

    for (const testCase of negativeCases) {
      await withDirectorFixture(async (isolatedFx) => {
        const ctx = await setupScenario(isolatedFx, testCase.scenario);
        await testCase.run(ctx);
      });
    }
  }));

Deno.test("operational blocker shared evidence check works across Claude Code and Codex coordinators and all three worker tools", () =>
  withDirectorFixture(async (fx) => {
    const AFFECTED_REPO = "WebJamApps/web-jam-back";
    const TOOL_REPO = "WebJamApps/web-jam-tools";
    const HEAD = "a".repeat(40);
    const OLD_BASE = "b".repeat(40);
    const NEW_BASE = "c".repeat(40);
    const NOW = "2026-12-27T05:10:00.000Z";

    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("urgent issues web-jam-back");
    const claudeOpts = claude.options({ now: () => new Date(NOW) });

    // Start an Urgent run coordinated by Claude Code (Opus 5.6).
    const run = await directorCommand(["start-urgent", AFFECTED_REPO, "Urgent queue"], {
      director: claudeOpts,
    }) as { runId: string };
    const loaded = await readRun(run.runId, claudeOpts);
    assert("record" in loaded);

    // Seed stopped work across all three worker tools (codex, claude-code, agy).
    const workers: Array<[number, number, WorkerRef]> = [
      [11, 41, { tool: "codex", model: "gpt-6.1-terra", effort: "high" }],
      [12, 42, { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false }],
      [13, 43, { tool: "agy", model: "gemini-4-neon-high", effort: "high" }],
    ];
    let seeded = loaded.record;
    seeded.selectedIssueRefs = workers.map(([n]) => ({ repo: AFFECTED_REPO, number: n }));
    seeded.issues = workers.map(([n]) => ({ key: `${AFFECTED_REPO}#${n}`, status: "outstanding" }));
    seeded.reviewQueue = {
      refreshedAt: NOW,
      issueLinks: workers.map(([issueNum, prNum]) => ({
        issues: [{ repo: AFFECTED_REPO, number: issueNum }],
        repository: AFFECTED_REPO,
        number: prNum,
        head: HEAD,
        headBranch: `fix-${prNum}`,
        headRepository: AFFECTED_REPO,
        baseBranch: "dev",
        reportedBase: OLD_BASE,
        baseTip: OLD_BASE,
        draft: true,
        owners: [],
      })),
    };
    seeded.repairCheckouts = workers.map(([, prNum]) => ({
      id: `00000000-0000-4000-8000-${String(prNum).padStart(12, "0")}`,
      repository: AFFECTED_REPO,
      number: prNum,
      head: HEAD,
      headBranch: `fix-${prNum}`,
      baseBranch: "dev",
      baseTip: OLD_BASE,
      path: `/tmp/fix-pr-${prNum}`,
      status: "consumed" as const,
      digest: "2".repeat(64),
    }));
    for (const [issueNum, prNum, worker] of workers) {
      const handoffId = `h-${issueNum}`;
      seeded = addHandoffIntent(
        seeded,
        {
          repository: AFFECTED_REPO,
          number: prNum,
          targetKind: "pr",
          skill: "fix-pr",
          worker,
          pullRequest: { number: prNum },
          prAction: {
            linkedIssues: [`${AFFECTED_REPO.toLowerCase()}#${issueNum}`],
            head: HEAD,
            headBranch: `fix-${prNum}`,
            baseBranch: "dev",
            baseTip: OLD_BASE,
            promptDigest: "1".repeat(64),
            worktreeDigest: "2".repeat(64),
            worktree: `/tmp/fix-pr-${prNum}`,
            action: "repair-base",
            reviewer: "Astra",
          },
        },
        handoffId,
        NOW,
      );
      seeded = recordHandoffOutcome(
        seeded,
        `pr:${AFFECTED_REPO}#${prNum}`,
        handoffId,
        {
          reportedModel: worker.model,
          sessionRef: `worker-${issueNum}`,
          ...(worker.tool === "claude-code"
            ? { observedEffort: "high", observedUltracode: "off" as const }
            : { observedEffort: "high" }),
          turnStatus: "finished",
        },
        NOW,
      );
    }
    await saveRecord(seeded, claudeOpts);

    // Exercise the defaultOperationalBlockerSource via simulated GitHub discoverySource,
    // pullRequests, issueHistory, and prWorktreeSource.
    const pullRequests = {
      open: () => Promise.resolve([]),
      read: (repository: string, number: number) =>
        Promise.resolve({
          repository,
          number,
          title: `Repair PR #${number}`,
          state: "open" as const,
          draft: true,
          owner: "author",
          headRepository: repository,
          headBranch: `fix-${number}`,
          head: HEAD,
          base: OLD_BASE,
          baseBranch: "dev",
        }),
      baseTip: () => Promise.resolve(NEW_BASE),
    };
    const issueHistory = () => ({
      read: (repository: string) =>
        Promise.resolve(
          workers.map(([issueNum, prNum]) => ({
            repository,
            number: prNum,
            state: "open" as const,
            merged: false,
            body: `Closes #${issueNum}`,
            headRefName: `fix-${prNum}`,
            headSha: HEAD,
            headRepository: repository,
            baseRefName: "dev",
          })),
        ),
    });
    const prWorktreeSource = {
      pullRequests,
      stopped: () => Promise.resolve(true),
      head: () => Promise.resolve(HEAD),
      verify: () => Promise.resolve("2".repeat(64)),
    };
    const discoverySource = {
      issue: (ref: { repo: string; number: number }) =>
        Promise.resolve({
          ref,
          title: `Tooling fix #${ref.number}`,
          body: "Fix ancestor baseTip handling.",
          state: "open" as const,
          epic: false,
          priority: "High",
          labels: ["Neon"],
        }),
      children: () => Promise.resolve([]),
      blockers: () => Promise.resolve([]),
      openIssues: () => Promise.resolve([]),
      openEpics: () => Promise.resolve([]),
    };

    const sharedSources = {
      discoverySource,
      pullRequests,
      issueHistory,
      prWorktreeSource,
    };

    // Claude Code coordinator verifies and records blocker for the agy worker's stopped repair,
    // omitting optional --pr/--assignment/--handoff flags to prove identifiers are resolved and persisted.
    const agyMinimalArgs = [
      run.runId,
      AFFECTED_REPO,
      "13",
      "repair",
      TOOL_REPO,
      "17",
    ];
    // Without a stopped failure condition (matching baseTip, no refusal), default observe fails closed.
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...agyMinimalArgs], {
          director: claudeOpts,
          ...sharedSources,
          pullRequests: { ...pullRequests, baseTip: () => Promise.resolve(OLD_BASE) },
        }),
      DirectorRefusal,
      "observation is missing",
    );
    // If the worker is still running (not verified stopped), pr_worktree_progress.baseTip fails closed.
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...agyMinimalArgs], {
          director: claudeOpts,
          ...sharedSources,
          prWorktreeSource: { ...prWorktreeSource, stopped: () => Promise.resolve(false) },
        }),
      DirectorRefusal,
      "observation is missing",
    );

    const challenge = await directorCommand(["challenge-operational-blocker", ...agyMinimalArgs], {
      director: claudeOpts,
      ...sharedSources,
    }) as OperationalBlockerChallenge;
    assertEquals(challenge.coordinatorTool, "claude-code");
    assertEquals(challenge.observation.check, "pr_worktree_progress.baseTip");
    assertEquals(challenge.liveTarget, `dev:${NEW_BASE}@${HEAD}`);
    assertEquals(challenge.assignment, `pr:${AFFECTED_REPO}#43`);
    assertEquals(challenge.handoffId, "h-13");
    assertEquals(challenge.pullRequest?.number, 43);

    const recorded = await directorCommand(["attest-operational-blocker", ...agyMinimalArgs], {
      director: claudeOpts,
      ...sharedSources,
      assessmentInput: {
        digest: challenge.digest,
        matches: [{ repo: TOOL_REPO, number: 17 }],
        reason: "pr_worktree_progress.baseTip refuses ancestor base tip after dev moved",
      },
    }) as OperationalBlocker;
    assertEquals(recorded.blockerIssue, `${TOOL_REPO}#17`);
    assertEquals(recorded.coordinatorGeneration, 1);
    assertEquals(recorded.assignment, `pr:${AFFECTED_REPO}#43`);
    assertEquals(recorded.handoffId, "h-13");
    assertEquals(recorded.pullRequest?.number, 43);

    // Claude Code coordinator also challenges and attests the Claude Code worker's stopped repair.
    const claudeWorkerArgs = [
      run.runId,
      AFFECTED_REPO,
      "12",
      "repair",
      TOOL_REPO,
      "17",
      "--pr",
      AFFECTED_REPO,
      "42",
      "--assignment",
      `pr:${AFFECTED_REPO}#42`,
      "--handoff",
      "h-12",
    ];
    const claudeWorkerChallenge = await directorCommand(
      ["challenge-operational-blocker", ...claudeWorkerArgs],
      { director: claudeOpts, ...sharedSources },
    ) as OperationalBlockerChallenge;
    assertEquals(claudeWorkerChallenge.observation.check, "pr_worktree_progress.baseTip");
    assertEquals(claudeWorkerChallenge.assignment, `pr:${AFFECTED_REPO}#42`);
    assertEquals(claudeWorkerChallenge.handoffId, "h-12");

    const claudeWorkerRecorded = await directorCommand(
      ["attest-operational-blocker", ...claudeWorkerArgs],
      {
        director: claudeOpts,
        ...sharedSources,
        assessmentInput: {
          digest: claudeWorkerChallenge.digest,
          matches: [{ repo: TOOL_REPO, number: 17 }],
          reason: "Same ancestor baseTip refusal blocks Claude Code repair on PR #42",
        },
      },
    ) as OperationalBlocker;
    assertEquals(claudeWorkerRecorded.blockerIssue, `${TOOL_REPO}#17`);
    assertEquals(claudeWorkerRecorded.coordinatorGeneration, 1);

    // An Antigravity/worker session claiming the environment cannot invoke the coordinator check.
    const beforeDenied = await snapshot(fx.stateDir);
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...agyMinimalArgs], {
          director: {
            ...claudeOpts,
            env: (name) =>
              name === "AGY_CONVERSATION_ID" ? "agy-worker-conv" : claudeOpts.env?.(name),
          },
          ...sharedSources,
        }),
      DirectorRefusal,
      "Antigravity",
    );
    assertEquals(await snapshot(fx.stateDir), beforeDenied);

    // Codex coordinator takes over (generation 2), preserves generation 1's blockers,
    // rechecks the original stopped operation (#13 / PR #43) with the successor, and attests Codex (#11).
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`);
    const codexOpts = fx.options(SESSION_B, { now: () => new Date(NOW) });
    const { resumeRun } = await import("../src/director/run.ts");
    const resumed = await resumeRun(run.runId, codexOpts);
    assertEquals(resumed.kind, "resumed");

    const successorArgs = [...agyMinimalArgs, TOOL_REPO, "18"];
    const recheckAgyChallenge = await directorCommand(
      ["challenge-operational-blocker", ...successorArgs],
      { director: codexOpts, ...sharedSources },
    ) as OperationalBlockerChallenge;
    assertEquals(recheckAgyChallenge.coordinatorTool, "codex");
    assertEquals(recheckAgyChallenge.coordinatorGeneration, 2);
    assert(recheckAgyChallenge.digest !== challenge.digest);
    // Re-attesting a contradictory blocker on the already-attested observation is refused.
    const beforeContradict = await snapshot(fx.stateDir);
    await assertRejects(
      () =>
        directorCommand(
          ["attest-operational-blocker", ...successorArgs],
          {
            director: codexOpts,
            ...sharedSources,
            assessmentInput: {
              digest: recheckAgyChallenge.digest,
              matches: [{ repo: TOOL_REPO, number: 18 }],
              reason: "Attempt conflicting match after takeover",
            },
          },
        ),
      DirectorRefusal,
      `already recorded for ${recheckAgyChallenge.issue} (repair) observation ${challenge.observation.ref}`,
    );
    assertEquals(await snapshot(fx.stateDir), beforeContradict);

    const codexArgs = [
      run.runId,
      AFFECTED_REPO,
      "11",
      "repair",
      TOOL_REPO,
      "17",
      "--pr",
      AFFECTED_REPO,
      "41",
      "--assignment",
      `pr:${AFFECTED_REPO}#41`,
      "--handoff",
      "h-11",
    ];
    const challenge2 = await directorCommand(["challenge-operational-blocker", ...codexArgs], {
      director: codexOpts,
      ...sharedSources,
    }) as OperationalBlockerChallenge;
    assertEquals(challenge2.coordinatorTool, "codex");
    assertEquals(challenge2.coordinatorGeneration, 2);

    const recorded2 = await directorCommand(["attest-operational-blocker", ...codexArgs], {
      director: codexOpts,
      ...sharedSources,
      assessmentInput: {
        digest: challenge2.digest,
        matches: [{ repo: TOOL_REPO, number: 17 }],
        reason: "Same ancestor baseTip refusal blocks codex repair on PR #41",
      },
    }) as OperationalBlocker;
    assertEquals(recorded2.coordinatorGeneration, 2);

    const finalRead = await readRun(run.runId, codexOpts);
    assert("record" in finalRead);
    assertEquals(operationalBlockersFor(finalRead.record).map((item) => item.issue), [
      `${AFFECTED_REPO}#13`,
      `${AFFECTED_REPO}#12`,
      `${AFFECTED_REPO}#11`,
    ]);
  }));

Deno.test("operational blocker default source enforces evidence, current attempt, live PR links, contradictory matches, and post-read ownership", () =>
  withDirectorFixture(async (fx) => {
    const AFFECTED_REPO = "WebJamApps/web-jam-back";
    const TOOL_REPO = "WebJamApps/web-jam-tools";
    const HEAD = "a".repeat(40);
    const NEW_HEAD = "f".repeat(40);
    const OLD_BASE = "b".repeat(40);
    const NEW_BASE = "c".repeat(40);
    const NOW = "2026-12-27T05:20:00.000Z";

    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-back");
    const directorA = fx.options(SESSION_A, { now: () => new Date(NOW) });

    const run = await directorCommand(["start-urgent", AFFECTED_REPO, "Urgent queue"], {
      director: directorA,
    }) as { runId: string };

    const basePullRequests = {
      open: () => Promise.resolve([]),
      read: (repository: string, number: number) =>
        Promise.resolve({
          repository,
          number,
          title: `Repair PR #${number}`,
          state: "open" as const,
          draft: true,
          owner: "author",
          headRepository: repository,
          headBranch: `fix-${number}`,
          head: HEAD,
          base: OLD_BASE,
          baseBranch: "dev",
        }),
      baseTip: () => Promise.resolve(NEW_BASE),
    };
    const makeHistory =
      (entries: Array<{ number: number; body: string; headSha?: string }>) => () => ({
        read: (repository: string) =>
          Promise.resolve(
            entries.map((entry) => ({
              repository,
              number: entry.number,
              state: "open" as const,
              merged: false,
              body: entry.body,
              headRefName: `fix-${entry.number}`,
              headSha: entry.headSha ?? HEAD,
              headRepository: repository,
              baseRefName: "dev",
            })),
          ),
      });
    const prWorktreeSource = {
      pullRequests: basePullRequests,
      stopped: () => Promise.resolve(true),
      head: () => Promise.resolve(HEAD),
      verify: () => Promise.resolve("2".repeat(64)),
    };
    const makeDiscovery = (onIssue?: () => Promise<void>) => ({
      issue: async (ref: { repo: string; number: number }) => {
        if (onIssue) await onIssue();
        return {
          ref,
          title: `Tooling fix #${ref.number}`,
          body: "Fix ancestor baseTip handling.",
          state: "open" as const,
          epic: false,
          priority: "High",
          labels: ["Neon"],
        };
      },
      children: () => Promise.resolve([]),
      blockers: () => Promise.resolve([]),
      openIssues: () => Promise.resolve([]),
      openEpics: () => Promise.resolve([]),
    });

    // Helper to reset the run record cleanly for each edge-case check.
    const seedRun = async (mutate: (rec: RunRecord) => RunRecord) => {
      const loaded = await readRun(run.runId, directorA);
      assert("record" in loaded);
      const base: RunRecord = {
        ...loaded.record,
        schema: RECORD_SCHEMA,
        selectedIssueRefs: [{ repo: AFFECTED_REPO, number: 11 }],
        issues: [{ key: `${AFFECTED_REPO}#11`, status: "outstanding" }],
        assignments: [],
        repairCheckouts: [{
          id: "00000000-0000-4000-8000-000000000041",
          repository: AFFECTED_REPO,
          number: 41,
          head: HEAD,
          headBranch: "fix-41",
          baseBranch: "dev",
          baseTip: OLD_BASE,
          path: "/tmp/fix-pr-41",
          status: "consumed",
          digest: "2".repeat(64),
        }],
        reviewQueue: {
          refreshedAt: NOW,
          limit: 4,
          issueLinks: [{
            issues: [{ repo: AFFECTED_REPO, number: 11 }],
            repository: AFFECTED_REPO,
            number: 41,
            head: HEAD,
            headBranch: "fix-41",
            headRepository: AFFECTED_REPO,
            baseBranch: "dev",
            reportedBase: OLD_BASE,
            baseTip: OLD_BASE,
            draft: true,
            owners: [],
          }],
        },
        recoveryHolds: undefined,
        operationalBlockers: undefined,
      };
      const next = mutate(base);
      await saveRecord(next, directorA);
      return next;
    };

    const addRepair = (
      rec: RunRecord,
      handoffId: string,
      withOutcome = true,
      worker: WorkerRef = { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    ): RunRecord => {
      let next = addHandoffIntent(
        rec,
        {
          repository: AFFECTED_REPO,
          number: 41,
          targetKind: "pr",
          skill: "fix-pr",
          worker,
          pullRequest: { number: 41 },
          prAction: {
            linkedIssues: [`${AFFECTED_REPO.toLowerCase()}#11`],
            head: HEAD,
            headBranch: "fix-41",
            baseBranch: "dev",
            baseTip: OLD_BASE,
            promptDigest: "1".repeat(64),
            worktreeDigest: "2".repeat(64),
            worktree: "/tmp/fix-pr-41",
            action: "repair-base",
            reviewer: "Astra",
          },
        },
        handoffId,
        NOW,
      );
      if (withOutcome) {
        next = recordHandoffOutcome(
          next,
          `pr:${AFFECTED_REPO}#41`,
          handoffId,
          {
            reportedModel: worker.model,
            sessionRef: "worker-41",
            observedEffort: "high",
            turnStatus: "finished",
          },
          NOW,
        );
      }
      return next;
    };

    const history41 = makeHistory([{ number: 41, body: "Closes #11" }]);
    const repairArgs = [run.runId, AFFECTED_REPO, "11", "repair", TOOL_REPO, "17"];

    const sources = {
      director: directorA,
      discoverySource: makeDiscovery(),
      pullRequests: basePullRequests,
      issueHistory: history41,
      prWorktreeSource,
    };
    const unchangedBase = {
      ...sources,
      pullRequests: { ...basePullRequests, baseTip: () => Promise.resolve(OLD_BASE) },
    };
    const argsFor = (step: string) => [run.runId, AFFECTED_REPO, "11", step, TOOL_REPO, "17"];
    const challengeFor = async (step: string, options = sources) =>
      await directorCommand(
        ["challenge-operational-blocker", ...argsFor(step)],
        options,
      ) as OperationalBlockerChallenge;
    const attest = async (step: string, digest: string, options = sources) =>
      await directorCommand(["attest-operational-blocker", ...argsFor(step)], {
        ...options,
        assessmentInput: {
          digest,
          matches: [{ repo: TOOL_REPO, number: 17 }],
          reason: "Verified stale base tip prevents this checkout from progressing",
        },
      }) as OperationalBlocker;
    const refresh = (history = history41, closed = false) =>
      refreshReviewQueue(
        run.runId,
        {
          issueHistory: history,
          inspect: async (repository, number) => ({
            pullRequest: {
              ...await basePullRequests.read(repository, number),
              state: closed ? "closed" as const : "open" as const,
            },
            currentBaseTip: NEW_BASE,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed",
            ownerRuns: [],
          }),
        },
        undefined,
        directorA,
      );
    const expectUnchanged = async (attempt: () => Promise<unknown>, reason: string) => {
      const before = await snapshot(fx.stateDir);
      await assertRejects(attempt, DirectorRefusal, reason);
      assertEquals(await snapshot(fx.stateDir), before);
    };

    // Each read is internally stable. A different checkout between commands
    // still requires a fresh judgment, even when the PR has not moved.
    const stopped = await seedRun((rec) => addRepair(rec, "h-stopped"));
    const repair = await challengeFor("repair");
    for (
      const change of [
        { head: () => Promise.resolve(NEW_HEAD) },
        { verify: () => Promise.resolve("3".repeat(64)) },
      ]
    ) {
      await expectUnchanged(() =>
        attest("repair", repair.digest, {
          ...sources,
          prWorktreeSource: { ...prWorktreeSource, ...change },
        }), "evidence changed");
    }
    stopped.repairCheckouts![0].id = crypto.randomUUID();
    await saveRecord(stopped, directorA);
    await expectUnchanged(() => attest("repair", repair.digest), "evidence changed");

    const key = `pr:${AFFECTED_REPO}#41`;
    for (const failure of ["busy", "unstarted", "identity"]) {
      await seedRun((rec) => {
        const pending = addRepair(rec, "h-launch", false, {
          tool: "claude-code",
          model: "claude-opus-5-6",
          effort: "high",
          ultracode: false,
        });
        if (failure === "busy") {
          return recordLaunchRefusal(pending, key, "h-launch", {
            tool: "claude-code",
            coordinatorGeneration: 1,
            recordedAt: NOW,
            reason: "The Claude Code reviewer tool is busy before launch",
          });
        }
        return recordHandoffOutcome(
          pending,
          key,
          "h-launch",
          failure === "identity"
            ? { reportedModel: "different", sessionRef: "other" }
            : { notStarted: true },
          NOW,
        );
      });
      await expectUnchanged(() => challengeFor("repair", unchangedBase), "observation is missing");
      await expectUnchanged(
        () => attest("repair", repair.digest, unchangedBase),
        "observation is missing",
      );
    }

    // The continuation supersedes the original finished handoff. A generic
    // turn failure alone still cannot establish the base-tip refusal.
    const pending = await seedRun((rec) =>
      beginContinuation(addRepair(rec, "h-first"), key, "turn-2", NOW)
    );
    const uncertain = observeContinuation(pending, key, "turn-2", {}, false, undefined, NOW);
    for (const record of [pending, uncertain]) {
      await saveRecord(record, directorA);
      for (const step of ["repair", "continuation"]) {
        await expectUnchanged(() => challengeFor(step), "does not match current attempt");
      }
    }
    const skipped = observeContinuation(
      pending,
      key,
      "turn-2",
      { notStarted: true },
      true,
      undefined,
      NOW,
    );
    await saveRecord(skipped, directorA);
    assertEquals(
      (await challengeFor("repair")).observation.ref,
      "handoff:h-first:pr_worktree_progress.baseTip",
    );
    const failed = observeContinuation(
      pending,
      key,
      "turn-2",
      {
        sessionRef: "worker-41",
        reportedModel: "gpt-6.1-terra",
        turnStatus: "failed",
      },
      true,
      false,
      NOW,
    );
    await saveRecord(failed, directorA);
    await expectUnchanged(() => challengeFor("repair"), 'current attempt step "continuation"');
    await expectUnchanged(
      () => challengeFor("continuation", unchangedBase),
      "observation is missing",
    );
    const turn = await challengeFor("continuation");
    assertEquals(turn.observation.ref, "continuation:turn-2:pr_worktree_progress.baseTip");
    const finished = structuredClone(failed);
    finished.assignments[0].continuation!.outcome!.turnStatus = "finished";
    finished.assignments[0].continuation!.outcome!.observableChange = true;
    await saveRecord(finished, directorA);
    const latest = await challengeFor("continuation");
    assertEquals(latest.observation.ref, turn.observation.ref);
    assert(latest.digest !== turn.digest);
    const later = beginContinuation(finished, key, "turn-3", NOW);
    await saveRecord(later, directorA);
    await expectUnchanged(() => challengeFor("continuation"), "does not match current attempt");
    const laterSkipped = observeContinuation(
      later,
      key,
      "turn-3",
      { notStarted: true },
      true,
      undefined,
      NOW,
    );
    await saveRecord(laterSkipped, directorA);
    const priorTurn = await challengeFor("continuation");
    assertEquals(priorTurn.observation.ref, latest.observation.ref);
    assert(priorTurn.digest !== latest.digest);
    await expectUnchanged(() => attest("continuation", latest.digest), "evidence changed");
    assertEquals(
      (await attest("continuation", priorTurn.digest)).observation,
      priorTurn.observation,
    );
    const changed = structuredClone(failed);
    changed.assignments[0].continuation!.outcome!.observableChange = true;
    await saveRecord(changed, directorA);
    await expectUnchanged(() => attest("continuation", turn.digest), "evidence changed");
    await saveRecord(failed, directorA);
    assertEquals((await attest("continuation", turn.digest)).observation, turn.observation);

    // A reserved path proves nothing. An intact created checkout can be
    // checked against the live base before an assignment exists.
    const checkout = await seedRun((rec) => {
      const claim = rec.repairCheckouts![0];
      claim.status = "reserved";
      claim.draft = true;
      delete claim.digest;
      return rec;
    });
    await expectUnchanged(() => challengeFor("checkout"), "observation is missing");
    const claim = checkout.repairCheckouts![0];
    claim.status = "created";
    claim.digest = "2".repeat(64);
    await saveRecord(checkout, directorA);
    await expectUnchanged(() => challengeFor("checkout", unchangedBase), "observation is missing");
    const created = await challengeFor("checkout");
    assertEquals(created.observation.ref, `checkout:${claim.id}:repair_checkout.baseTip`);
    claim.id = crypto.randomUUID();
    await saveRecord(checkout, directorA);
    await expectUnchanged(() => attest("checkout", created.digest), "evidence changed");
    const fresh = await challengeFor("checkout");
    const saved = await attest("checkout", fresh.digest);
    assertEquals(saved.observation.ref, fresh.observation.ref);
    assertEquals(saved.assignment, undefined);
    assertEquals(saved.pullRequest?.number, 41);

    // Queue refresh may advance only the target base; both original claims remain inspectable.
    await seedRun((rec) => addRepair(rec, "h-refresh"));
    await refresh();
    const repairAfterRefresh = await challengeFor("repair");
    assertEquals(
      repairAfterRefresh.observation.ref,
      "handoff:h-refresh:pr_worktree_progress.baseTip",
    );
    const refreshedRun = await readRun(run.runId, directorA);
    assert("record" in refreshedRun);
    assertEquals(
      (refreshedRun.record.reviewQueue as { issueLinks: Array<{ unverified?: boolean }> })
        .issueLinks[0].unverified,
      true,
    );
    const defaultSource = defaultOperationalBlockerSource({
      discoveryIssue: makeDiscovery().issue,
      pullRequests: basePullRequests,
      issueHistory: history41,
      prWorktree: prWorktreeSource,
    });
    const { verifyIssuePrLink: _verify, ...withoutLinkVerification } = defaultSource;
    await expectUnchanged(() =>
      directorCommand(["challenge-operational-blocker", ...repairArgs], {
        director: directorA,
        operationalBlockerSource: withoutLinkVerification,
      }), "requires live verification");
    await expectUnchanged(
      () =>
        challengeFor("repair", {
          ...sources,
          issueHistory: makeHistory([{ number: 41, body: "Closes #11" }, {
            number: 42,
            body: "Closes #11",
          }]),
        }),
      "issue link changed",
    );
    await expectUnchanged(
      () =>
        challengeFor("repair", {
          ...sources,
          issueHistory: () => ({ read: () => Promise.reject(new Error("unreadable")) }),
        }),
      "cannot be verified",
    );
    await expectUnchanged(
      () =>
        challengeFor("repair", {
          ...sources,
          pullRequests: {
            ...basePullRequests,
            read: async (repository, number) => ({
              ...await basePullRequests.read(repository, number),
              head: NEW_HEAD,
            }),
          },
        }),
      "source head changed",
    );
    await attest("repair", repairAfterRefresh.digest);

    await seedRun((rec) => {
      rec.repairCheckouts![0].status = "created";
      rec.repairCheckouts![0].draft = true;
      return rec;
    });
    await refresh();
    const checkoutAfterRefresh = await challengeFor("checkout");
    const savedAfterRefresh = await attest("checkout", checkoutAfterRefresh.digest);
    assertEquals(savedAfterRefresh.observation.ref, checkoutAfterRefresh.observation.ref);
    await refresh(makeHistory([]), true);
    const afterClosure = await readRun(run.runId, directorA);
    assert("record" in afterClosure);
    // A legacy created checkout retains its last issue association as unverified
    // until recovery can establish the complete selection independently.
    const retainedLinks = (afterClosure.record.reviewQueue as {
      issueLinks: Array<{ number: number; unverified?: boolean }>;
    }).issueLinks;
    assertEquals(retainedLinks.map(({ number, unverified }) => ({ number, unverified })), [
      { number: 41, unverified: true },
    ]);
    assertEquals(operationalBlockersFor(afterClosure.record), [savedAfterRefresh]);
    const unrelated = structuredClone(afterClosure.record);
    unrelated.operationalBlockers![0].checkoutLink!.link.issues = [{
      repo: AFFECTED_REPO,
      number: 12,
    }];
    assertThrows(() => parseRunRecord(unrelated, run.runId), Error, "checkoutLink");
    const noLongerSelected = structuredClone(afterClosure.record);
    noLongerSelected.selectedIssueRefs = [];
    noLongerSelected.issues = [];
    await saveRecord(noLongerSelected, directorA);
    const reloaded = await readRun(run.runId, directorA);
    assert("record" in reloaded);
    assertEquals(operationalBlockersFor(reloaded.record), [savedAfterRefresh]);

    // 1a. Intended handoff with no outcome + changed baseTip must NOT become pr_worktree_progress.baseTip.
    await seedRun((rec) => addRepair(rec, "h-intended", false));
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...repairArgs], {
          director: directorA,
          discoverySource: makeDiscovery(),
          pullRequests: basePullRequests,
          issueHistory: history41,
          prWorktreeSource,
        }),
      DirectorRefusal,
      "observation is missing",
    );

    // 1b. Worker permission notice + recovery hold alone must NOT produce a tooling blocker observation.
    await seedRun((rec) => {
      const next = addRepair(rec, "h-perm", true);
      next.schema = NOTICE_SCHEMA;
      next.assignments[0].handoffs[0].notices = [{
        id: "notice-perm-1",
        turn: "handoff:h-perm",
        reason: "permission",
        recordedAt: NOW,
        worker: next.assignments[0].worker,
        evidence: {
          reportedModel: "gpt-6.1-terra",
          sessionRef: "worker-41",
          observedEffort: "high",
          turnStatus: "blocked",
        },
      }];
      next.recoveryHolds = [`pr:${AFFECTED_REPO}#41`];
      return next;
    });
    const beforePerm = await snapshot(fx.stateDir);
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...repairArgs], {
          director: directorA,
          discoverySource: makeDiscovery(),
          pullRequests: basePullRequests,
          issueHistory: history41,
          prWorktreeSource,
        }),
      DirectorRefusal,
      "observation is missing",
    );
    assertEquals(await snapshot(fx.stateDir), beforePerm);

    // 2a. Recording a fix-pr handoff as "review" is refused.
    await seedRun((rec) => addRepair(rec, "h-cur", true));
    await assertRejects(
      () =>
        directorCommand(
          [
            "challenge-operational-blocker",
            run.runId,
            AFFECTED_REPO,
            "11",
            "review",
            TOOL_REPO,
            "17",
            "--assignment",
            `pr:${AFFECTED_REPO}#41`,
            "--handoff",
            "h-cur",
          ],
          {
            director: directorA,
            discoverySource: makeDiscovery(),
            pullRequests: basePullRequests,
            issueHistory: history41,
            prWorktreeSource,
          },
        ),
      DirectorRefusal,
      'does not match current attempt step "repair"',
    );

    // 2b. Recording a superseded/completed handoff after a newer handoff replaced it is refused.
    await seedRun((rec) => {
      let next = addRepair(rec, "h-old", true);
      next.assignments[0].status = "completed";
      next = addRepair(next, "h-new", true);
      return next;
    });
    await assertRejects(
      () =>
        directorCommand(
          [
            "challenge-operational-blocker",
            ...repairArgs,
            "--assignment",
            `pr:${AFFECTED_REPO}#41`,
            "--handoff",
            "h-old",
          ],
          {
            director: directorA,
            discoverySource: makeDiscovery(),
            pullRequests: basePullRequests,
            issueHistory: history41,
            prWorktreeSource,
          },
        ),
      DirectorRefusal,
      "superseded",
    );

    // 3a. Unlinked PR assignment (no linkedIssues) is refused.
    await seedRun((rec) => {
      const next = addRepair(rec, "h-unlinked", true);
      next.assignments[0].prAction!.linkedIssues = undefined;
      return next;
    });
    await assertRejects(
      () =>
        directorCommand(
          [
            "challenge-operational-blocker",
            ...repairArgs,
            "--assignment",
            `pr:${AFFECTED_REPO}#41`,
            "--handoff",
            "h-unlinked",
          ],
          {
            director: directorA,
            discoverySource: makeDiscovery(),
            pullRequests: basePullRequests,
            issueHistory: history41,
            prWorktreeSource,
          },
        ),
      DirectorRefusal,
      "not linked to affected issue",
    );

    // 3b. Issue assignment with no PR rejects an unrelated open PR supplied via --pr.
    await seedRun((rec) =>
      addHandoffIntent(
        rec,
        {
          repository: AFFECTED_REPO,
          number: 11,
          targetKind: "issue",
          skill: "work-issue",
          worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
        },
        "h-issue-1",
        NOW,
      )
    );
    await assertRejects(
      () =>
        directorCommand(
          [
            "challenge-operational-blocker",
            run.runId,
            AFFECTED_REPO,
            "11",
            "issue",
            TOOL_REPO,
            "17",
            "--pr",
            AFFECTED_REPO,
            "999",
            "--assignment",
            `${AFFECTED_REPO}#11`,
            "--handoff",
            "h-issue-1",
          ],
          {
            director: directorA,
            discoverySource: makeDiscovery(),
            pullRequests: basePullRequests,
            issueHistory: history41,
            prWorktreeSource,
          },
        ),
      DirectorRefusal,
      "has no linked pull request",
    );

    // 3c. Changed source head must NOT pass as a base-tip failure.
    await seedRun((rec) => addRepair(rec, "h-head", true));
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...repairArgs], {
          director: directorA,
          discoverySource: makeDiscovery(),
          pullRequests: {
            ...basePullRequests,
            read: (repository: string, number: number) =>
              Promise.resolve({
                repository,
                number,
                title: `Repair PR #${number}`,
                state: "open" as const,
                draft: true,
                owner: "author",
                headRepository: repository,
                headBranch: `fix-${number}`,
                head: NEW_HEAD,
                base: OLD_BASE,
                baseBranch: "dev",
              }),
          },
          issueHistory: history41,
          prWorktreeSource,
        }),
      DirectorRefusal,
      "source head changed",
    );

    // 3d. Live issue-to-PR link dropped in PR body is caught via issue_pr_links.ts.
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...repairArgs], {
          director: directorA,
          discoverySource: makeDiscovery(),
          pullRequests: basePullRequests,
          issueHistory: makeHistory([{ number: 41, body: "No issue link anymore" }]),
          prWorktreeSource,
        }),
      DirectorRefusal,
      "issue-to-PR link",
    );

    // 4. Challenging with two candidates [17, 18], attesting #17, then reusing the same digest
    //    for #18 is rejected under the lock; state remains unchanged.
    const twoCandidateArgs = [
      run.runId,
      AFFECTED_REPO,
      "11",
      "repair",
      TOOL_REPO,
      "17",
      TOOL_REPO,
      "18",
    ];
    const twoChallenge = await directorCommand(
      ["challenge-operational-blocker", ...twoCandidateArgs],
      {
        director: directorA,
        discoverySource: makeDiscovery(),
        pullRequests: basePullRequests,
        issueHistory: history41,
        prWorktreeSource,
      },
    ) as OperationalBlockerChallenge;
    const attested17 = await directorCommand(
      ["attest-operational-blocker", ...twoCandidateArgs],
      {
        director: directorA,
        discoverySource: makeDiscovery(),
        pullRequests: basePullRequests,
        issueHistory: history41,
        prWorktreeSource,
        assessmentInput: {
          digest: twoChallenge.digest,
          matches: [{ repo: TOOL_REPO, number: 17 }],
          reason: "Verified #17 fixes pr_worktree_progress.baseTip",
        },
      },
    ) as OperationalBlocker;
    assertEquals(attested17.blockerIssue, `${TOOL_REPO}#17`);
    const after17 = await snapshot(fx.stateDir);
    await assertRejects(
      () =>
        directorCommand(["attest-operational-blocker", ...twoCandidateArgs], {
          director: directorA,
          discoverySource: makeDiscovery(),
          pullRequests: basePullRequests,
          issueHistory: history41,
          prWorktreeSource,
          assessmentInput: {
            digest: twoChallenge.digest,
            matches: [{ repo: TOOL_REPO, number: 18 }],
            reason: "Contradictory second choice reusing the same challenge digest",
          },
        }),
      DirectorRefusal,
      "already recorded",
    );
    assertEquals(await snapshot(fx.stateDir), after17);

    // 5. Appending a new Director invocation in the same session DURING the candidate read
    //    refuses the stale request immediately before saving and leaves state unchanged.
    await seedRun((rec) => addRepair(rec, "h-race", true));
    const raceChallenge = await directorCommand(
      ["challenge-operational-blocker", ...repairArgs],
      {
        director: directorA,
        discoverySource: makeDiscovery(),
        pullRequests: basePullRequests,
        issueHistory: history41,
        prWorktreeSource,
      },
    ) as OperationalBlockerChallenge;
    const beforeRace = await snapshot(fx.stateDir);
    let appendedDuringRead = false;
    const raceErr = await assertRejects(
      () =>
        directorCommand(["attest-operational-blocker", ...repairArgs], {
          director: directorA,
          discoverySource: makeDiscovery(async () => {
            if (!appendedDuringRead) {
              appendedDuringRead = true;
              await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
            }
          }),
          pullRequests: basePullRequests,
          issueHistory: history41,
          prWorktreeSource,
          assessmentInput: {
            digest: raceChallenge.digest,
            matches: [{ repo: TOOL_REPO, number: 17 }],
            reason: "Should be refused because a new Director invocation arrived mid-read",
          },
        }),
      DirectorRefusal,
      "invocation changed",
    );
    assertEquals(raceErr.kind, "conflict");
    assertEquals(await snapshot(fx.stateDir), beforeRace);
  }));

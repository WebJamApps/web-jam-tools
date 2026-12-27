import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import {
  addHandoffIntent,
  type OperationalBlocker,
  operationalBlockersFor,
  recordHandoffOutcome,
  type WorkerRef,
} from "../src/director/record.ts";
import type {
  OperationalBlockerChallenge,
  OperationalBlockerObservationInput,
  OperationalBlockerSource,
} from "../src/director/run.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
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
                linkedIssues: [
                  (scenario.untrackedIssue ? `${AFFECTED_REPO}#99` : AFFECTED_KEY).toLowerCase(),
                ],
                head: HEAD,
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
          issues: scenario.untrackedIssue
            ? [{ key: `${AFFECTED_REPO}#99`, status: "outstanding" }]
            : [{ key: AFFECTED_KEY, status: "outstanding" }],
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
    seeded.issues = workers.map(([n]) => ({ key: `${AFFECTED_REPO}#${n}`, status: "outstanding" }));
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

    // Exercise the defaultOperationalBlockerSource via simulated GitHub discoverySource & pullRequests.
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

    // Claude Code coordinator verifies and records blocker for the agy worker's stopped repair.
    const agyArgs = [
      run.runId,
      AFFECTED_REPO,
      "13",
      "repair",
      TOOL_REPO,
      "17",
      "--pr",
      AFFECTED_REPO,
      "43",
      "--assignment",
      `pr:${AFFECTED_REPO}#43`,
      "--handoff",
      "h-13",
    ];
    // Without a stopped failure condition (matching baseTip, no hold/refusal/notice), default observe fails closed.
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...agyArgs], {
          director: claudeOpts,
          discoverySource,
          pullRequests: { ...pullRequests, baseTip: () => Promise.resolve(OLD_BASE) },
        }),
      DirectorRefusal,
      "observation is missing",
    );

    const challenge = await directorCommand(["challenge-operational-blocker", ...agyArgs], {
      director: claudeOpts,
      discoverySource,
      pullRequests,
    }) as OperationalBlockerChallenge;
    assertEquals(challenge.coordinatorTool, "claude-code");
    assertEquals(challenge.observation.check, "pr_worktree_progress.baseTip");
    assertEquals(challenge.liveTarget, `dev:${NEW_BASE}@${HEAD}`);

    const recorded = await directorCommand(["attest-operational-blocker", ...agyArgs], {
      director: claudeOpts,
      discoverySource,
      pullRequests,
      assessmentInput: {
        digest: challenge.digest,
        matches: [{ repo: TOOL_REPO, number: 17 }],
        reason: "pr_worktree_progress.baseTip refuses ancestor base tip after dev moved",
      },
    }) as OperationalBlocker;
    assertEquals(recorded.blockerIssue, `${TOOL_REPO}#17`);
    assertEquals(recorded.coordinatorGeneration, 1);

    // An Antigravity/worker session claiming the environment cannot invoke the coordinator check.
    const beforeDenied = await snapshot(fx.stateDir);
    await assertRejects(
      () =>
        directorCommand(["challenge-operational-blocker", ...agyArgs], {
          director: {
            ...claudeOpts,
            env: (name) =>
              name === "AGY_CONVERSATION_ID" ? "agy-worker-conv" : claudeOpts.env?.(name),
          },
          discoverySource,
          pullRequests,
        }),
      DirectorRefusal,
      "Antigravity",
    );
    assertEquals(await snapshot(fx.stateDir), beforeDenied);

    // Codex coordinator takes over (generation 2), preserves generation 1's blocker, and verifies a second task.
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`);
    const codexOpts = fx.options(SESSION_B, { now: () => new Date(NOW) });
    const { resumeRun } = await import("../src/director/run.ts");
    const resumed = await resumeRun(run.runId, codexOpts);
    assertEquals(resumed.kind, "resumed");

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
      discoverySource,
      pullRequests,
    }) as OperationalBlockerChallenge;
    assertEquals(challenge2.coordinatorTool, "codex");
    assertEquals(challenge2.coordinatorGeneration, 2);

    const recorded2 = await directorCommand(["attest-operational-blocker", ...codexArgs], {
      director: codexOpts,
      discoverySource,
      pullRequests,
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
      `${AFFECTED_REPO}#11`,
    ]);
  }));

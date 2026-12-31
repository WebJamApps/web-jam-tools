import { assertEquals, assertRejects } from "@std/assert";
import { verifyNewWorkPolicy } from "../src/director/work_policy.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import {
  claimAssignment,
  finishAssignment,
  recordAssignmentProgress,
  recordOutcome,
  requestDecision,
  startRun,
} from "../src/director/run.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("new work stops when four tracked PRs are approved", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const options = fixture.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    for (let n = 1; n <= 4; n++) {
      const claim = await claimAssignment(run.runId, {
        repository: EPIC_SCOPE.repository,
        number: n,
        skill: "work-issue",
        worker: { tool: "codex", model: "gpt-6.1-terra" },
      }, options);
      await recordOutcome(run.runId, claim.key, claim.handoffId, {
        reportedModel: "gpt-6.1-terra",
        sessionRef: `worker-${n}`,
      }, options);
      await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
        pullRequest: { number: n },
      }, options);
      await finishAssignment(
        run.runId,
        claim.key,
        claim.handoffId,
        "completed",
        "Finished",
        options,
      );
    }
    const head = "a".repeat(40), base = "b".repeat(40), key = "webjamapps/web-jam-tools#2355";
    let approved = true, unreadable = false;
    const source = {
      discover: discoverFixture,
      reviewRanks: () => Promise.resolve({ terra: 2, astra: 5 }),
      plan: () =>
        Promise.resolve({
          places: 2,
          active: [],
          manual: [],
          contributors: { [key]: [] },
          reviewerSlots: { Astra: 1 },
          choices: {
            [key]: [{
              worker: "gpt-6.1-terra",
              tool: "codex" as const,
              effort: "high",
              allowance: "codex" as const,
              reviewer: "Astra",
              eligible: true,
              reviewerEligible: true,
              workerAvailable: true,
              reviewerAvailable: true,
              minutes: 10,
              uncertain: true,
            }],
          },
        }),
      queue: {
        inspect: (repository: string, number: number) =>
          unreadable ? Promise.reject(new Error("offline")) : Promise.resolve({
            pullRequest: {
              repository,
              number,
              title: "PR",
              state: "open" as const,
              draft: false,
              owner: "author",
              headRepository: repository,
              head,
              base,
              baseBranch: "dev",
            },
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: { head, baseTip: base, state: "current" as const },
            version: { head, baseTip: base, state: "not-applicable" as const },
            currentBaseTip: base,
            review: {
              head,
              reviewedHead: head,
              baseTip: base,
              reviewedBaseTip: base,
              independent: true,
              reviewer: "Codex — GPT-6.3 Astra",
              checks: "passed" as const,
              mergeable: "clean" as const,
              findings: {
                reviews: approved
                  ? [{
                    submittedAt: "2026-12-18T09:00:00Z",
                    body:
                      "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra",
                  }]
                  : [],
                comments: [],
              },
            },
          }),
      },
    };
    await assertRejects(
      () =>
        verifyNewWorkPolicy(
          run.runId,
          {
            repository: EPIC_SCOPE.repository,
            number: 2355,
            worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
          },
          source,
          options,
        ),
      Error,
      "queue",
    );
    approved = false;
    const target = {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      worker: { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" },
    };
    await verifyNewWorkPolicy(run.runId, target, source, options);
    for (let n = 1; n <= 4; n++) {
      await requestDecision(
        run.runId,
        {
          holds: "pull-request",
          pullRequest: { repository: EPIC_SCOPE.repository, number: n },
        },
        `Review pull request ${n}?`,
        options,
      );
    }
    const queue = await refreshReviewQueue(run.runId, source.queue, undefined, options);
    assertEquals([queue.ready, queue.uncertain, queue.mayAssignNewIssues], [0, 0, true]);
    assertEquals(queue.items.map((item) => item.action), Array(4).fill("blocked"));
    await verifyNewWorkPolicy(run.runId, target, source, options);
    unreadable = true;
    await assertRejects(
      () => verifyNewWorkPolicy(run.runId, target, source, options),
      Error,
      "queue",
    );
  }));

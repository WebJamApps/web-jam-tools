import { assertEquals } from "@std/assert";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import {
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import {
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";

for (const tool of ["agy", "codex"] as const) {
  Deno.test(`a draft with a stopped ${tool} owner preserves its worker for continuation`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
      const options = fx.options(SESSION_A);
      const repository = "WebJamApps/web-jam-tools";
      if (tool === "codex") {
        await fx.session(SESSION_B, {
          model: "gpt-6.2-sol",
          meta: {
            source: {
              subagent: {
                thread_spawn: { parent_thread_id: SESSION_A, agent_path: "/root/worker" },
              },
            },
          },
        });
      }
      const run = await startRun({ kind: "urgent", repository, goal: "Urgent work" }, options);
      const claim = await claimAssignment(run.runId, {
        repository,
        number: 2355,
        skill: "work-issue",
        worker: {
          tool,
          model: tool === "agy" ? "gemini-4-hydrogen-high" : "gpt-6.2-sol",
          effort: "high",
        },
      }, options);
      await recordOutcome(run.runId, claim.key, claim.handoffId, {
        sessionRef: tool === "agy" ? "session" : SESSION_B,
        reportedModel: tool === "agy" ? "gemini-4-hydrogen-high" : "gpt-6.2-sol",
        observedEffort: "high",
        turnStatus: "finished",
      }, options);
      await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
        worktree: "/tmp/example",
        worktreeDigest: "d".repeat(64),
        pullRequest: { number: 7 },
      }, options);
      const pr = {
        repository,
        number: 7,
        title: "Draft",
        state: "open" as const,
        draft: true,
        owner: "author",
        headRepository: repository,
        head: "a".repeat(40),
        base: "b".repeat(40),
        baseBranch: "dev",
      };
      const pullRequests = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(pr.base),
      };
      const source = githubQueueSource(
        run.runId,
        options,
        pullRequests,
        () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      );
      assertEquals(
        (await refreshReviewQueue(run.runId, source, undefined, options)).items[0].action,
        "resume-author",
      );
      if (tool === "codex") {
        await fx.session(SESSION_B, {
          model: "gpt-6.2-sol",
          meta: {
            source: {
              subagent: {
                thread_spawn: { parent_thread_id: SESSION_C, agent_path: "/root/worker" },
              },
            },
          },
        });
        assertEquals(
          (await refreshReviewQueue(run.runId, source, undefined, options)).items[0].action,
          "active",
        );
      }
      const unknown = githubQueueSource(
        run.runId,
        options,
        pullRequests,
        () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
      );
      assertEquals(
        (await refreshReviewQueue(run.runId, unknown, undefined, options)).items[0].action,
        "active",
      );
    }));
}

import { assertEquals } from "@std/assert";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { directorCommand } from "../scripts/director.ts";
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

Deno.test("a finished author's verified draft can be reviewed while unknown drafts remain held", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
    const options = fx.options(SESSION_A), repository = "WebJamApps/web-jam-tools";
    const run = await startRun({ kind: "urgent", repository, goal: "Urgent work" }, options);
    const claim = await claimAssignment(run.runId, {
      repository,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
    }, options);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      sessionRef: "worker",
      reportedModel: "gemini-4-hydrogen-high",
      observedEffort: "high",
      turnStatus: "finished",
    }, options);
    const digest = "d".repeat(64), head = "a".repeat(40), base = "b".repeat(40);
    await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
      worktree: fx.root,
      worktreeDigest: digest,
    }, options);
    await directorCommand(["observe-issue-pr", run.runId, claim.key, "7"], {
      director: options,
      issuePrSource: {
        stopped: () => Promise.resolve(true),
        author: () => Promise.resolve("agy — Gemini Hydrogen"),
        inspect: () => Promise.resolve({ head, base, draft: true, worktreeDigest: digest }),
      },
    });
    const pr = {
      repository,
      number: 7,
      title: "Draft",
      state: "open" as const,
      draft: true,
      owner: "author",
      headRepository: repository,
      head,
      base,
      baseBranch: "dev",
    };
    const pulls = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    };
    let checked = false;
    const source = githubQueueSource(
      run.runId,
      options,
      pulls,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      (_pr, _base, _record, _home, _run, checkout) => {
        assertEquals(checkout, fx.root);
        checked = true;
        return Promise.resolve({
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            head,
            baseTip: base,
            reviewedHead: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
            findings: { reviews: [], comments: [] },
          },
        });
      },
    );
    assertEquals((await source.inspect(repository, 7)).activeAuthor, false);
    assertEquals(checked, true);
    assertEquals(
      (await refreshReviewQueue(run.runId, source, undefined, options)).items[0].action,
      "review",
    );
    pr.head = "e".repeat(40);
    checked = false;
    assertEquals((await source.inspect(repository, 7)).activeAuthor, null);
    assertEquals(checked, false);
    pr.head = head;
    const unknown = githubQueueSource(
      run.runId,
      options,
      pulls,
      () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
    );
    assertEquals((await unknown.inspect(repository, 7)).activeAuthor, null);
    assertEquals(
      (await refreshReviewQueue(run.runId, unknown, undefined, options)).items[0].action,
      "blocked",
    );
    assertEquals(pr.draft, true);
  }));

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

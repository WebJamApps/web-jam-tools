import { assertEquals } from "@std/assert";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import {
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("a draft with a stopped verified owner preserves its worker for continuation", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
    const options = fx.options(SESSION_A);
    const repository = "WebJamApps/web-jam-tools";
    const run = await startRun({ kind: "urgent", repository, goal: "Urgent work" }, options);
    const claim = await claimAssignment(run.runId, {
      repository,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
    }, options);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      sessionRef: "session",
      reportedModel: "gemini-4-hydrogen-high",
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

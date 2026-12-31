import { assertEquals, assertRejects } from "@std/assert";
import { runLocalMonitor } from "../src/director/monitor_run.ts";
import {
  claimAssignment,
  prepareMonitorWait,
  recordQuestion,
  recordQueueSnapshot,
  resumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { readRun, runPaths, saveRecord, withFileLock } from "../src/director/store.ts";
import { githubPullRequests } from "../src/director/pull_requests.ts";
import {
  SESSION_A,
  SESSION_B,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const base = "a".repeat(40);
const date = Date.parse("2026-12-18T12:00:00.000Z");
const source = githubPullRequests((args) =>
  Promise.resolve({
    code: 0,
    stderr: "",
    stdout: JSON.stringify(
      args[1].includes("/commits/") ? { sha: base } : {
        number: 7,
        state: "open",
        merged_at: null,
        draft: false,
        title: "Change",
        user: { login: "author" },
        head: { sha: base, repo: { full_name: URGENT_SCOPE.repository } },
        base: { sha: base, ref: "dev", repo: { full_name: URGENT_SCOPE.repository } },
      },
    ),
  })
);

async function seed(fixture: Parameters<Parameters<typeof withDirectorFixture>[0]>[0]) {
  await fixture.session(SESSION_A);
  await fixture.invocation(SESSION_A, "urgent issues web-jam-back");
  const options = fixture.options(SESSION_A, { now: () => new Date(date) });
  const run = await startRun(URGENT_SCOPE, options);
  await withFileLock(runPaths(run.runId, options).lock, async () => {
    await saveRecord({
      ...run,
      reviewQueue: {
        limit: 4,
        uncertain: 0,
        items: [
          { repository: URGENT_SCOPE.repository, number: 7, action: "ready", reason: "approved" },
        ],
      },
    }, options);
  }, options);
  return { options, id: run.runId };
}

Deno.test("monitor preparation refuses absent, negative and unreadable idle evidence", () =>
  withDirectorFixture(async (fixture) => {
    const { options, id } = await seed(fixture);
    await assertRejects(() => prepareMonitorWait(id, undefined, options));
    await assertRejects(() => prepareMonitorWait(id, () => Promise.resolve("other-work"), options));
    await assertRejects(() =>
      prepareMonitorWait(id, () => Promise.reject(new Error("offline")), options)
    );
    const saved = await readRun(id, options);
    if (!("record" in saved)) throw new Error("missing fixture");
    assertEquals(saved.record.monitorWait, undefined);
  }));

Deno.test("independent monitor saves timeout without any coordinator call", () =>
  withDirectorFixture(async (fixture) => {
    const { options, id } = await seed(fixture);
    await prepareMonitorWait(id, () => Promise.resolve("only-merges"), options);
    let now = date, polls = 0;
    const result = await runLocalMonitor(id, source, {
      stateDir: options.stateDir,
      clock: {
        now: () => now,
        sleep: (ms) => {
          polls++;
          now += ms;
          return Promise.resolve();
        },
      },
    });
    assertEquals(result, "timeout");
    assertEquals(polls, 12);
    const saved = await readRun(id, options);
    if (!("record" in saved)) throw new Error("missing fixture");
    assertEquals(saved.record.status, "paused");
    assertEquals(saved.record.monitorWait, undefined);
  }));

Deno.test("a concurrent run change cancels the wait without overwriting it", () =>
  withDirectorFixture(async (fixture) => {
    const { options, id } = await seed(fixture);
    await prepareMonitorWait(id, () => Promise.resolve("only-merges"), options);
    let now = date;
    const result = await runLocalMonitor(id, source, {
      stateDir: options.stateDir,
      clock: {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          await updateRun(id, (record) => ({
            ...record,
            decisions: [
              ...record.decisions,
              { id: "decision", summary: "New work", decidedAt: new Date(now).toISOString() },
            ],
          }), options);
        },
      },
    });
    assertEquals(result, "superseded");
    const saved = await readRun(id, options);
    if (!("record" in saved)) throw new Error("missing fixture");
    assertEquals(saved.record.status, "active");
    assertEquals(saved.record.decisions.length, 1);
  }));

Deno.test("new assignment, question, queue refresh or takeover invalidates a wait before the observer starts", async () => {
  for (const change of ["assignment", "question", "queue", "takeover"] as const) {
    await withDirectorFixture(async (fixture) => {
      const { options, id } = await seed(fixture);
      await prepareMonitorWait(id, () => Promise.resolve("only-merges"), options);
      const saved = await readRun(id, options);
      if (!("record" in saved)) throw new Error("missing fixture");
      if (change === "assignment") {
        await claimAssignment(id, {
          repository: URGENT_SCOPE.repository,
          number: 8,
          skill: "work-issue",
          worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
        }, options);
      } else if (change === "question") {
        await recordQuestion(id, {
          id: "q",
          text: "Decision?",
          holds: "run",
          pullRequest: null,
          from: "worker",
          askedAt: new Date(date).toISOString(),
        }, options);
      } else if (change === "queue") {
        await recordQueueSnapshot(id, {
          fingerprint: JSON.stringify({ pullRequests: saved.record.pullRequests, assignments: [] }),
          previousQueue: saved.record.reviewQueue,
          previousLimit: 4,
        }, {
          items: [],
          ready: 0,
          uncertain: 0,
          mayAssignNewIssues: true,
          limit: 4,
          readings: [],
          readAt: new Date(date).toISOString(),
          refreshedAt: new Date(date).toISOString(),
        }, options);
      } else {
        await fixture.session(SESSION_B);
        await fixture.invocation(SESSION_B, `resume ${id}`);
        await resumeRun(id, fixture.options(SESSION_B, { now: () => new Date(date) }));
      }
      await assertRejects(() => runLocalMonitor(id, source, { stateDir: options.stateDir }));
      const after = await readRun(id, options);
      if (!("record" in after)) throw new Error("missing fixture");
      assertEquals(after.record.monitorWait, undefined, change);
      assertEquals(after.record.status, "active", change);
    });
  }
});

Deno.test("a failed observation releases the wait so it can be prepared again", () =>
  withDirectorFixture(async (fixture) => {
    const { options, id } = await seed(fixture);
    await prepareMonitorWait(id, () => Promise.resolve("only-merges"), options);
    await assertRejects(() =>
      runLocalMonitor(id, { ...source, read: () => Promise.reject(new Error("offline")) }, {
        stateDir: options.stateDir,
        clock: { now: () => date, sleep: () => Promise.resolve() },
      })
    );
    const retry = await prepareMonitorWait(id, () => Promise.resolve("only-merges"), options);
    assertEquals(typeof (retry.monitorWait as { id: unknown }).id, "string");
  }));

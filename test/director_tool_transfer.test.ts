/** Moving one run between a Codex and a Claude Code coordinator, in both directions. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  approvalApplies,
  type RunRecord,
  type RunScope,
  type WorkerRef,
} from "../src/director/record.ts";
import { refreshDirectorDiscovery } from "../src/director/discovery_seam.ts";
import { watchCoordinatorLimit } from "../src/director/limit_watch.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import {
  claimAssignment,
  type DirectorOptions,
  recordAllowanceQuestion,
  recordApproval,
  refreshPullRequestRun,
  resumeRun,
  retireAllowanceQuestions,
  startOrResumeRun,
  startRun,
  updateRun,
  useApproval,
} from "../src/director/run.ts";
import { listRuns, readRun, saveRecord } from "../src/director/store.ts";
import type { Capacity } from "../src/director/quota.ts";
import { directorCommand } from "../scripts/director.ts";
import { urgentScopeFor } from "../src/director/urgent_selection.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import {
  type DirectorFixture,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const REPO = "WebJamApps/web-jam-tools";

/** One session on one tool, which Josh can ask for work. */
interface Host {
  tool: "codex" | "claude-code";
  id: string;
  ask(args: string): Promise<void>;
  options(extra?: Partial<DirectorOptions>): DirectorOptions;
}

/** Requests are ordered by the millisecond in which Josh sent them. */
const later = () => new Promise<void>((resolve) => setTimeout(resolve, 3));

async function codex(fx: DirectorFixture, id: string): Promise<Host> {
  await fx.session(id);
  return {
    tool: "codex",
    id,
    ask: async (args) => {
      await later();
      await fx.invocation(id, args);
    },
    options: (extra) => fx.options(id, extra),
  };
}

function claude(fx: DirectorFixture, id: string): Promise<Host> {
  const session = new ClaudeSession(fx, id);
  return Promise.resolve({
    tool: "claude-code",
    id,
    ask: async (args) => {
      await later();
      await session.start(args);
    },
    options: (extra) => session.options(extra),
  });
}

const DIRECTIONS = [["Codex", codex, "Claude Code", claude], [
  "Claude Code",
  claude,
  "Codex",
  codex,
]] as const;

const LINK = "https://github.com/WebJamApps/web-jam-tools/issues?q=is%3Aissue+state%3Aopen+" +
  "label%3AOpus+field.priority%3AUrgent";
const SCOPES: ReadonlyArray<[name: string, said: string, scope: RunScope]> = [
  ["Epic", "epic 2352", { kind: "epic", repository: REPO, epic: 2352, goal: "Helium" }],
  ["filtered Urgent queue", LINK, urgentScopeFor(REPO, "Opus issues", LINK)],
  [
    "ordered pull request list",
    "prs web-jam-tools, oldest first",
    { kind: "prs", repository: REPO, goal: "PRs", order: "oldest-first" },
  ],
];
const WORKERS: readonly WorkerRef[] = [
  { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
  { tool: "claude-code", model: "claude-sonnet-5-6", effort: "high", ultracode: false },
  { tool: "agy", model: "claude-sonnet-5-5-high", effort: "high" },
];

async function saved(host: Host, runId: string): Promise<RunRecord> {
  const run = await readRun(runId, host.options());
  assert("record" in run);
  return run.record;
}

const owner = ({ coordinator }: RunRecord) => [
  coordinator.tool,
  coordinator.sessionId,
  coordinator.generation,
];

for (const [from, first, to, second] of DIRECTIONS) {
  for (const [name, said, scope] of SCOPES) {
    Deno.test(`a repeated ${name} request moves its run from ${from} to ${to} once and back`, () =>
      withDirectorFixture(async (fx) => {
        const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
        await a.ask(said);
        const { runId } = await startRun(scope, a.options());
        assertEquals(owner(await saved(a, runId)), [a.tool, SESSION_A, 1]);

        await b.ask(said);
        const moved = await startOrResumeRun(scope, b.options());
        assert(moved.kind === "resumed");
        assertEquals([moved.record.runId, ...owner(moved.record)], [runId, b.tool, SESSION_B, 2]);
        // An answer that was lost is asked for again without another transfer.
        await startOrResumeRun(scope, b.options());
        assertEquals(owner(await saved(b, runId)), [b.tool, SESSION_B, 2]);

        // The tool that lost the run cannot act on it or take it back with its old request.
        await assertRejects(
          () => updateRun(runId, (run) => run, a.options()),
          Error,
          "is coordinated by",
        );
        await assertRejects(() => startOrResumeRun(scope, a.options()), Error, "not newer");
        assertEquals(owner(await saved(a, runId)), [b.tool, SESSION_B, 2]);

        await a.ask(said);
        await startOrResumeRun(scope, a.options());
        const back = await saved(a, runId);
        assertEquals(owner(back), [a.tool, SESSION_A, 3]);
        assertEquals(back.previousCoordinators.map(({ tool }) => tool), [a.tool, b.tool]);
        assertEquals((await listRuns(a.options())).length, 1);
      }));

    Deno.test(`${from} and ${to} asking for one ${name} at once leave the later request in control`, () =>
      withDirectorFixture(async (fx) => {
        const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
        await a.ask(said);
        const { runId } = await startRun(scope, a.options());
        await a.ask(said);
        await b.ask(said);
        const results = await Promise.allSettled([
          startOrResumeRun(scope, b.options()),
          startOrResumeRun(scope, a.options()),
        ]);
        assertEquals(results[0].status, "fulfilled");
        const { coordinator, previousCoordinators } = await saved(b, runId);
        assertEquals([coordinator.tool, coordinator.sessionId], [b.tool, SESSION_B]);
        assertEquals(coordinator.generation, previousCoordinators.length + 1);
        assertEquals((await listRuns(b.options())).length, 1);
      }));
  }

  for (const worker of WORKERS) {
    Deno.test(`a running ${worker.tool} worker is kept when its run moves from ${from} to ${to}`, () =>
      withDirectorFixture(async (fx) => {
        const [, said, scope] = SCOPES[0];
        const limits = {
          readAllowanceBalances: () =>
            Promise.resolve({
              codex: [0.9],
              "claude-code": [0.9, 0.9],
              "agy-claude-gpt": [0.9, 0.9],
            }),
          allowanceMinimums: { codex: 0.1, "claude-code": 0.1, "agy-claude-gpt": 0.1 },
          readNativeListing: () => Promise.resolve({}),
        };
        const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
        await a.ask(said);
        const { runId } = await startRun(scope, a.options());
        const work = { repository: REPO, number: 2355, skill: "work-issue" as const, worker };
        await claimAssignment(runId, work, a.options(limits));
        const [original] = (await saved(a, runId)).assignments;

        await b.ask(said);
        // Interrupted just after the new owner was saved.
        await startOrResumeRun(scope, b.options({ markRecovery: true }));
        const cut = await saved(b, runId);
        assertEquals(owner(cut), [b.tool, SESSION_B, 2]);
        await assertRejects(
          () => claimAssignment(runId, { ...work, number: 2356 }, b.options(limits)),
          Error,
          "reconciliation",
        );
        const result = await resumeAndReconcile(runId, {
          discover: discoverFixture,
          plan: () =>
            Promise.resolve({
              places: 1,
              active: [],
              manual: [],
              choices: {},
              contributors: {},
              reviewerSlots: {},
              assignments: [],
              waiting: [],
              unavailable: [],
              approvalRequired: [],
              pendingDecisions: [],
            } as never),
          queue: {
            pullRequests: {
              open: () => Promise.resolve([]),
              read: () => Promise.reject(new Error("unexpected")),
              baseTip: () => Promise.reject(new Error("unexpected")),
            },
            inspect: () => Promise.reject(new Error("unexpected")),
          },
          inspect: () => Promise.resolve({ worker: "running", worktree: "none" }),
        }, b.options(limits));
        assert(result.kind === "reconciled");
        assertEquals(owner(result.record), [b.tool, SESSION_B, 2]);
        assertEquals(result.record.assignments, [original]);
        await assertRejects(() => claimAssignment(runId, work, b.options(limits)));
        await assertRejects(() => claimAssignment(runId, work, a.options(limits)));
      }));
  }

  Deno.test(`approvals stay with a run that moves from ${from} to ${to}, and cannot be replayed`, () =>
    withDirectorFixture(async (fx) => {
      const [, said, scope] = SCOPES[0];
      const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
      await a.ask(said);
      const { runId } = await startRun(scope, a.options());
      const wide = {
        id: "for-the-run",
        action: "expand-epic",
        target: REPO,
        scope: "run" as const,
        sessionId: SESSION_A,
        recordedAt: new Date().toISOString(),
      };
      const own = { ...wide, id: "for-the-session", scope: "session" as const };
      await recordApproval(runId, wide, a.options());
      await recordApproval(runId, own, a.options());
      await b.ask(`resume ${runId}`);
      await resumeRun(runId, b.options());
      const request = { tool: b.tool, sessionId: SESSION_B, action: wide.action, target: REPO };
      const after = await saved(b, runId);
      assertEquals(after.approvals, [{ ...wide, tool: a.tool }, { ...own, tool: a.tool }]);
      assertEquals(approvalApplies(after, wide.id, request).applies, true);
      assertEquals(approvalApplies(after, own.id, request).applies, false);
      for (const old of [{ ...wide, id: "late" }, wide]) {
        await assertRejects(
          () => recordApproval(runId, old, a.options()),
          Error,
          "is coordinated by",
        );
      }
      await assertRejects(() => useApproval(runId, own.id, b.options()), Error, "cannot transfer");
      await useApproval(runId, wide.id, b.options());
      await assertRejects(() => useApproval(runId, wide.id, b.options()), Error, "already used");
      assertEquals(approvalApplies(await saved(b, runId), wide.id, request).applies, false);
    }));

  Deno.test(`an approval for a ${from} session does not cover a ${to} session with the same id`, () =>
    withDirectorFixture(async (fx) => {
      const [, said, scope] = SCOPES[0];
      const a = await first(fx, SESSION_A), b = await second(fx, SESSION_A);
      await a.ask(said);
      const { runId } = await startRun(scope, a.options());
      const own = {
        id: "for-the-session",
        action: "expand-epic",
        target: REPO,
        scope: "session" as const,
        sessionId: SESSION_A,
        recordedAt: new Date().toISOString(),
      };
      await recordApproval(runId, own, a.options());
      const covers = (tool: Host["tool"], run: RunRecord) =>
        approvalApplies(run, own.id, {
          tool,
          sessionId: SESSION_A,
          action: own.action,
          target: REPO,
        })
          .applies;
      await b.ask(`resume ${runId}`);
      await resumeRun(runId, b.options());
      const moved = await saved(b, runId);
      assertEquals([covers(a.tool, moved), covers(b.tool, moved)], [true, false]);
      await assertRejects(() => useApproval(runId, own.id, b.options()), Error, "cannot transfer");
      await assertRejects(
        () => recordApproval(runId, { ...own, id: "other", tool: a.tool }, b.options()),
        Error,
        "the tool that received it",
      );
      // Its own session can still use it once.
      await a.ask(`resume ${runId}`);
      await resumeRun(runId, a.options());
      await useApproval(runId, own.id, a.options());
      assertEquals(covers(a.tool, await saved(a, runId)), false);
    }));

  Deno.test(`a discovery begun by ${from} is refused after the run went to ${to} and back`, () =>
    withDirectorFixture(async (fx) => {
      const [, said, scope] = SCOPES[0];
      const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
      await a.ask(said);
      const { runId } = await startRun(scope, a.options());
      const ready = async () => (await saved(a, runId)).readyCandidates;
      await assertRejects(
        () =>
          refreshDirectorDiscovery(runId, async (read) => {
            const old = await discoverFixture(read);
            for (const host of [b, a]) {
              await host.ask(said);
              await startOrResumeRun(scope, host.options());
            }
            await refreshDirectorDiscovery(runId, async (again) => ({
              ...await discoverFixture(again),
              dependencyClear: [],
            }), a.options());
            return old;
          }, a.options()),
        Error,
        "changed hands",
      );
      assertEquals([owner(await saved(a, runId))[2], await ready()], [3, []]);
      await refreshDirectorDiscovery(runId, discoverFixture, a.options());
      assertEquals(await ready(), [`${REPO}#2355`.toLowerCase()]);
    }));

  Deno.test(`pull requests read by ${from} are refused after the run went to ${to} and back`, () =>
    withDirectorFixture(async (fx) => {
      const [, said, scope] = SCOPES[2];
      const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
      await a.ask(said);
      const { runId } = await startRun(scope, a.options());
      const away = async () => {
        for (const host of [b, a]) {
          await host.ask(said);
          await startOrResumeRun(scope, host.options());
        }
      };
      const pr = {
        repository: REPO,
        number: 7,
        title: "Fix",
        url: `https://github.com/${REPO}/pull/7`,
        draft: false,
        state: "open" as const,
        head: "a".repeat(40),
        headBranch: "feature",
        headRepository: REPO,
        baseBranch: "dev",
        owner: "JoshuaVSherman",
        base: "b".repeat(40),
        createdAt: "2026-12-24T00:00:00Z",
      };
      const list = (open: () => Promise<typeof pr[]>) => ({
        open,
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve("b".repeat(40)),
      });
      const full = list(() => Promise.resolve([pr]));
      await assertRejects(
        () =>
          refreshPullRequestRun(
            runId,
            list(async () => {
              await away();
              await refreshPullRequestRun(runId, list(() => Promise.resolve([])), a.options());
              return [pr];
            }),
            a.options(),
          ),
        Error,
        "changed hands",
      );
      assertEquals((await saved(a, runId)).pullRequests, []);
      await refreshPullRequestRun(runId, full, a.options());
      const before = await saved(a, runId);
      await assertRejects(
        () =>
          refreshReviewQueue(
            runId,
            {
              pullRequests: full,
              inspect: async () => {
                await away();
                throw new Error("unreadable");
              },
            },
            undefined,
            a.options(),
          ),
        Error,
        "changed hands",
      );
      const after = await saved(a, runId);
      assertEquals([after.reviewQueue, after.reviewReceipts], [
        before.reviewQueue,
        before.reviewReceipts,
      ]);
      assertEquals(owner(after)[2], 5);
    }));

  Deno.test(`capacity read by ${from} is refused after the run went to ${to} and back`, () =>
    withDirectorFixture(async (fx) => {
      const [, said, scope] = SCOPES[0];
      const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
      await a.ask(said);
      const { runId } = await startRun(scope, a.options());
      const began = (await saved(a, runId)).coordinator;
      for (const host of [b, a]) {
        await host.ask(said);
        await startOrResumeRun(scope, host.options());
      }
      await recordAllowanceQuestion(runId, "codex", "Is Codex usable?", a.options());
      const retire = (since: typeof began) =>
        retireAllowanceQuestions(
          runId,
          ["codex"],
          () => "Usable",
          a.options({ readUnder: since }),
        );
      await assertRejects(
        () => recordAllowanceQuestion(runId, "codex", "Again?", a.options({ readUnder: began })),
        Error,
        "changed hands",
      );
      await assertRejects(() => retire(began), Error, "changed hands");
      assertEquals((await saved(a, runId)).pendingQuestions[0].answer, undefined);
      assertEquals(await retire((await saved(a, runId)).coordinator), 1);
    }));

  for (const command of ["plan", "resume"] as const) {
    Deno.test(`a ${command} begun by ${from} changes nothing after the run went to ${to} and back`, () =>
      withDirectorFixture(async (fx) => {
        const [, said, scope] = SCOPES[0];
        const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
        await a.ask(said);
        const { runId } = await startRun(scope, a.options());
        const key = `${REPO}#2355`.toLowerCase();
        const plan = (
          codex: Capacity,
          during: { [step in "evidence" | "codex" | "capacity" | "queue"]?: () => Promise<void> } =
            {},
        ) =>
          directorCommand([command, runId], {
            director: a.options(),
            discover: discoverFixture,
            reviewRanks: () => Promise.resolve({ opus: 4, astra: 5 }),
            codexCapacity: async () => {
              await during.codex?.();
              return { status: codex };
            },
            readPlanEvidence: async () => {
              await during.evidence?.();
              return {
                places: 1,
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
                    uncertain: false,
                  }],
                },
              };
            },
            toolCapacity: async (allowance) => {
              await during.capacity?.();
              return allowance === "codex" ? codex : "available";
            },
            queueSource: {
              inspect: () => Promise.reject(new Error("no pull request")),
              issueHistory: () => ({
                read: async () => {
                  await during.queue?.();
                  return [];
                },
              }),
            },
          });
        const found = async () => {
          const { plan, pendingQuestions, recoveryPending, recoveryHolds } = await saved(a, runId);
          assertEquals([recoveryPending, recoveryHolds ?? []], [undefined, []]);
          return [
            (plan as { items: { status: string }[] }).items.map((item) => item.status),
            pendingQuestions.map((question) => question.allowance),
          ];
        };
        for (
          const step of command === "plan"
            ? ["evidence", "capacity"]
            : ["evidence", "codex", "queue"]
        ) {
          let moved = false;
          await assertRejects(
            () =>
              plan("unknown", {
                [step]: async () => {
                  if (moved) return;
                  moved = true;
                  for (const host of [b, a]) {
                    await host.ask(said);
                    await startOrResumeRun(scope, host.options());
                  }
                  await plan("available");
                },
              }),
            Error,
            "changed hands",
            step,
          );
          assertEquals(await found(), [["candidate"], []], step);
        }
        // The same reading counts when nobody else had the run.
        await plan("unknown");
        assertEquals(await found(), [["waiting"], command === "plan" ? ["codex"] : []]);
      }));
  }

  Deno.test(`one watcher is left after a run moves from ${from} to ${to}`, () =>
    withDirectorFixture(async (fx) => {
      const [, said, scope] = SCOPES[0];
      const a = await first(fx, SESSION_A), b = await second(fx, SESSION_B);
      await a.ask(said);
      const { runId } = await startRun(scope, a.options());
      const read: string[] = [];
      const watch = (host: Host) => {
        const { promise: ready, resolve } = Promise.withResolvers<void>();
        let ended: string | undefined;
        const done = watchCoordinatorLimit(runId, {
          ...host.options(),
          readSession: (id) => {
            read.push(id);
            return Promise.resolve("");
          },
          sleep: later,
          ready: () => Promise.resolve(resolve()),
        }).then((result) => ended = result);
        return { ready, done, ended: () => ended };
      };
      const before = watch(a);
      await before.ready;
      await b.ask(said);
      await startOrResumeRun(scope, b.options());
      assertEquals(await before.done, "stopped");
      read.length = 0;
      const after = watch(b), extra = watch(b);
      assertEquals(await Promise.race([after.done, extra.done]), "stopped");
      await later();
      assertEquals([after, extra].filter((item) => item.ended() === undefined).length, 1);
      assertEquals([...new Set(read)], [SESSION_B]);
      await updateRun(runId, (run) => ({ ...run, status: "paused" }), b.options());
      await Promise.all([after.done, extra.done]);
    }));

  Deno.test(`one session ID on both ${from} and ${to} never proves ownership`, () =>
    withDirectorFixture(async (fx) => {
      const [, said, scope] = SCOPES[0];
      const a = await first(fx, SESSION_A);
      await a.ask(said);
      const { runId } = await startRun(scope, a.options());
      const same = await second(fx, SESSION_A);
      await same.ask("status");
      await assertRejects(
        () => updateRun(runId, (run) => run, same.options()),
        Error,
        "is coordinated by",
      );
      await assertRejects(
        () => refreshDirectorDiscovery(runId, discoverFixture, same.options()),
        Error,
        "The active owned run cannot be read",
      );
      await assertRejects(
        () =>
          refreshReviewQueue(
            runId,
            { inspect: () => Promise.reject(new Error("unexpected")) } as never,
            undefined,
            same.options(),
          ),
        Error,
        "The active owned run cannot be read",
      );
      assertEquals(owner(await saved(a, runId)), [a.tool, SESSION_A, 1]);
    }));
}

Deno.test("a run saved before Claude Code could coordinate moves there from Codex", () =>
  withDirectorFixture(async (fx) => {
    const [, said, scope] = SCOPES[0];
    const a = await codex(fx, SESSION_A), b = await claude(fx, SESSION_B);
    await a.ask(said);
    const { runId } = await startRun(scope, a.options());
    const legacy = await saved(a, runId);
    delete legacy.coordinator.tool;
    await saveRecord(legacy, a.options());
    await b.ask(said);
    await startOrResumeRun(scope, b.options());
    const moved = await saved(b, runId);
    assertEquals(owner(moved), ["claude-code", SESSION_B, 2]);
    assertEquals(moved.previousCoordinators[0].sessionId, SESSION_A);
    await assertRejects(
      () => updateRun(runId, (run) => run, a.options()),
      Error,
      "is coordinated by",
    );
  }));

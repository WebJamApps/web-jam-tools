import { assertCallerLoss } from "./support/director_caller_loss.ts";
import { runClaudeTurn } from "../src/director/claude.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { directorCommand } from "../scripts/director.ts";
import { observeWait } from "../src/director/monitor.ts";
import { githubPullRequests } from "../src/director/pull_requests.ts";
import { classifyWorkerNotices } from "../src/director/worker_notices.ts";
import { independentFindings } from "../src/director/independent_findings.ts";
import { githubPrHandoffSource } from "../src/director/pr_handoff_source.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { type QueueItemEvidence, reviewQueue } from "../src/director/review_queue.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import type { ConversationMessage } from "../src/director/human_messages.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { DirectorRefusal, type RefusalKind } from "../src/director/identity.ts";
import {
  activeAssignment,
  addHandoffIntent,
  approvalApplies,
  beginContinuation,
  type HandoffRequest,
  observeContinuation,
  recordHandoffOutcome,
  reportedTurn,
  type RunRecord,
  type RunScope,
} from "../src/director/record.ts";
import {
  attestReply,
  challengeReply,
  claimAssignment,
  completeIssueRun,
  finishAssignment,
  recordAnswer,
  recordApproval,
  recordAssignmentProgress,
  recordOutcome,
  recordQuestion,
  resumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import type { DiscoveryProducer } from "../src/director/discovery_seam.ts";
import {
  directorStateDir,
  listRuns,
  newRunId,
  readRun,
  runPaths,
  saveRecord,
  withFileLock,
} from "../src/director/store.ts";

const completedDiscovery: DiscoveryProducer = (scope) => {
  const root = scope.kind === "epic"
    ? [{
      ref: scope.ref,
      title: "Epic",
      body: "",
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    }]
    : [];
  return Promise.resolve({
    selected: root,
    issues: root,
    children: [],
    dependencies: [],
    dependencyClear: [],
    cycles: [],
    unverified: [],
    selectedComplete: true,
  });
};
const emptyQueue = { inspect: () => Promise.reject(new Error("unexpected PR read")) };
import {
  ASTRA_AUTHOR,
  type DirectorFixture,
  EPIC_SCOPE,
  FIXTURE_ROSTER,
  SESSION_A,
  SESSION_B,
  snapshot,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const KEY = "WebJamApps/web-jam-tools#2353";
const OPUS: HandoffRequest = {
  repository: "WebJamApps/web-jam-tools",
  number: 2353,
  skill: "work-issue",
  worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "xhigh", ultracode: true },
};

async function refused(
  promise: () => Promise<unknown>,
  kind: RefusalKind,
  includes: string,
): Promise<void> {
  const error = await assertRejects(promise, DirectorRefusal, includes);
  assertEquals((error as DirectorRefusal).kind, kind);
}

async function started(
  fx: DirectorFixture,
  id = SESSION_A,
  scope: RunScope = EPIC_SCOPE,
): Promise<RunRecord> {
  await fx.session(id);
  return await startRun(scope, fx.options(id));
}

async function mode(path: string): Promise<number> {
  return (await Deno.stat(path)).mode! & 0o777;
}

async function recordOf(fx: DirectorFixture, runId: string): Promise<RunRecord> {
  const read = await readRun(runId, { stateDir: fx.stateDir });
  assert("record" in read, JSON.stringify(read));
  return read.record;
}

async function oldWorker(
  fx: DirectorFixture,
  skill: HandoffRequest["skill"] = "work-issue",
  target = OPUS,
) {
  const run = await started(fx);
  const worker = new ClaudeSession(fx, SESSION_B);
  const pr = skill !== "work-issue";
  const key = pr ? `pr:${target.repository}#${target.number}` : KEY;
  const handoffId = crypto.randomUUID();
  const prompt = pr
    ? `/${skill} ${target.repository}#${target.number}\n\nDirector run ${run.runId}, assignment ${key}, handoff ${handoffId}.`
    : "/work-issue web-jam-tools#2353\n\nImplement the assigned change.";
  const request: HandoffRequest = pr
    ? {
      ...target,
      skill,
      targetKind: "pr",
      pullRequest: { number: target.number },
      prAction: {
        head: "a".repeat(40),
        baseBranch: "dev",
        baseTip: "b".repeat(40),
        promptDigest: await invocationDigest(prompt),
        worktreeDigest: "d".repeat(64),
        action: skill === "pr-review" ? "review" : "fix-implementer",
        reviewer: "Astra",
        worktree: fx.root,
      },
    }
    : OPUS;
  const intended = addHandoffIntent(run, request, handoffId, run.createdAt);
  const evidence = { sessionRef: worker.id, reportedModel: worker.model };
  if (pr) intended.assignments[0].handoffs[0].started = evidence;
  await worker.row({ type: "user", message: { role: "user", content: prompt } });
  await worker.reply([{
    type: "tool_use",
    name: "Bash",
    id: "call",
    input: { command: "git status" },
  }]);
  await worker.row({
    type: "user",
    message: {
      role: "user",
      content: [{
        type: "tool_result",
        tool_use_id: "call",
        is_error: true,
        content:
          "Permission to use Bash has been denied because Claude Code is running in dontAsk mode.",
      }],
    },
  });
  const now = new Date().toISOString();
  const record = recordHandoffOutcome(intended, key, handoffId, {
    ...evidence,
    observedEffort: "xhigh",
    turnStatus: "blocked",
  }, now);
  const entry = {
    id: crypto.randomUUID(),
    assignment: key,
    from: `claude-code ${worker.id}`,
    askedAt: now,
    savedAt: now,
    text: pr
      ? `The ${skill} worker for ${key} needs attention.`
      : `Claude reported a denied or deferred tool for ${key}; inspect its saved session and use the existing permission controls before resuming.`,
  };
  record.pendingQuestions.push(entry);
  record.updatedAt = now;
  return { worker, record, entry, prompt };
}

Deno.test("repair settlement verifies the current digest twice across aliases and skips removed paths", () =>
  withDirectorFixture(async (fx) => {
    const { record } = await oldWorker(fx, "fix-pr");
    const options = fx.options(SESSION_A);
    const path = join(fx.root, "repair"), alias = join(fx.root, "alias");
    await Deno.mkdir(path);
    await Deno.symlink(path, alias);
    const canonical = await Deno.realPath(path);
    const previous = record.assignments[0];
    previous.status = "completed";
    previous.endedReason = "Verified PR action result";
    previous.worktree = previous.prAction!.worktree = path;
    previous.worktreeDigest = previous.prAction!.worktreeDigest;
    const current = structuredClone(previous);
    current.handoffs[0].id = crypto.randomUUID();
    current.worktree = current.prAction!.worktree = alias;
    const digest = "e".repeat(64);
    current.worktreeDigest = digest;
    record.assignments.push(current);
    record.pendingQuestions = [];
    const { repository, number } = OPUS;
    const pr = {
      repository,
      number,
      title: "Repair",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "feature",
      head: "c".repeat(40),
      base: previous.prAction!.baseTip,
      baseBranch: "dev",
    };
    // This reservation preceded both repairs and no longer describes the checkout.
    const reservation = `/tmp/fix-pr-${number}`;
    record.repairCheckouts = [{
      id: crypto.randomUUID(),
      repository,
      number,
      path: reservation,
      head: previous.prAction!.head,
      headBranch: pr.headBranch,
      baseBranch: pr.baseBranch,
      baseTip: pr.base,
      digest: "0".repeat(64),
      status: "cancelled",
      release: {
        reason: "source-head-changed",
        observedHead: pr.head,
        observedBaseTip: pr.base,
        coordinatorSessionId: SESSION_A,
        coordinatorGeneration: 1,
        releasedAt: record.updatedAt,
      },
    }];
    await saveRecord(record, options);
    const verified: string[][] = [];
    let actual = digest;
    let previousState: "running" | "unknown" | "stopped" = "stopped";
    let unusedReads = 0;
    const source = githubQueueSource(
      record.runId,
      options,
      {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(pr.base),
      },
      (worker) =>
        Promise.resolve({
          worker: worker.worktreeDigest === previous.worktreeDigest ? previousState : "stopped",
          worktree: worker.worktreeDigest === actual ? "unchanged" : "changed",
        }),
      false,
      () => Promise.resolve({ activeAuthor: false, repairInProgress: false }),
      (candidate) => Deno.realPath(candidate === reservation ? path : candidate),
      undefined,
      undefined,
      () => {
        unusedReads++;
        return Promise.reject(new Error("stale reservation"));
      },
      undefined,
      (checkout, expected) => {
        verified.push([checkout, expected]);
        return Promise.resolve(pr.head);
      },
    );
    const held = async () => (await source.inspect(repository, number)).activeAuthor;
    assertEquals(await held(), false);
    assertEquals(unusedReads, 0);
    assertEquals(verified, [[canonical, digest], [canonical, digest]]);
    record.repairCheckouts = [];
    await saveRecord(record, options);
    // The newer repair matches, but the earlier worker could still be writing.
    previousState = "unknown";
    const blocked = await source.inspect(repository, number);
    assertEquals(blocked.activeAuthor, true);
    assertEquals(blocked.repairInProgress, true);
    assertEquals(blocked.obstacle, "A worker has not been verified stopped");
    previousState = "running";
    assertEquals(await held(), true);
    previousState = "stopped";
    actual = "f".repeat(64);
    assertEquals(await held(), true);
    await Deno.remove(path);
    assertEquals(await held(), true); // Dangling alias
    await Deno.remove(alias);
    assertEquals(await held(), false);
    assertEquals(verified.length, 2);
  }));

for (
  const scenario of [
    "replay",
    "unreadable",
    "pending",
    "live",
    "human",
    "moved",
    "later turn",
    "merged",
    "same head",
    "posted",
    "advanced base",
    "reported ancestor",
    "mismatched post",
    "self review",
  ]
) {
  Deno.test(`priority review 6494236658 after an unattended refusal: ${scenario}`, () =>
    withDirectorFixture(async (fx) => {
      const repository = OPUS.repository, number = 2509;
      const { record, entry, worker } = await oldWorker(fx, "pr-review", { ...OPUS, number });
      const { runId } = record, options = fx.options(SESSION_A);
      const assignment = record.assignments[0], action = assignment.prAction!;
      const head = "17c891b36f6181c9e9c04943ca48f3fd5e8ad43c";
      const base = scenario === "advanced base" ? "c".repeat(40) : action.baseTip;
      action.head = scenario === "same head" ? head : "043885cd".padEnd(40, "0");
      action.reviewer = "Opus";
      action.headBranch = "priority-check";
      const pr = {
        repository,
        number,
        head,
        base: scenario === "reported ancestor" ? "e".repeat(40) : base,
        baseBranch: "dev",
        headBranch: action.headBranch,
        headRepository: repository,
        draft: false,
        owner: "worker",
        title: "Priority checks",
        state: scenario === "merged" ? "merged" as const : "open" as const,
      };
      const reviewer = "Codex — GPT-6.3 Astra";
      const body = [
        "## PR Review Summary",
        "**🛑 Changes Requested**",
        "### 🛑 Must Fix Items",
        "- 🛑 Check dependencies",
        "- 🛑 Check the parent",
        "- 🛑 Check related issues",
        "### Suggestions",
        "✅ None",
        "### Checklist Verification",
        "- **Priority checks** 🛑",
        "### Nits",
        "✅ None",
        "🤖 Reviewed by " + reviewer,
      ].join("\n");
      const submittedAt = "2026-12-24T09:39:39Z";
      const findings = { reviews: [{ body, submittedAt, commit: { oid: head } }], comments: [] };
      const historical = ["posted", "mismatched post"].includes(scenario);
      // A successful earlier post doesn't produce a tool refusal notice.
      if (scenario === "posted") record.pendingQuestions = [];
      const priorBody = body.replace(reviewer, "Claude Code — Claude Opus 5.6");
      if (scenario === "pending" || historical) {
        record.reviewPosts = [{
          key: entry.assignment,
          handoffId: assignment.handoffs[0].id,
          head: action.head,
          baseTip: base,
          baseBranch: "dev",
          bodyDigest: scenario === "posted" ? await invocationDigest(priorBody) : "a".repeat(64),
          status: historical ? "posted" : "posting",
          reviewer: "Claude Code — Claude Opus 5.6",
          sessionId: worker.id,
        }];
      }
      if (scenario === "human") {
        record.pendingQuestions.push({
          ...entry,
          id: crypto.randomUUID(),
          text: "Allow the write?",
        });
      }
      if (scenario === "later turn") {
        await worker.row({ type: "user", message: { role: "user", content: "Wait" } });
      }
      record.recoveryHolds = historical ? [KEY, entry.assignment] : [KEY];
      await saveRecord(record, options);
      let reads = 0, lookups = 0;
      const pulls = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () =>
          Promise.resolve(++reads % 2 === 0 && scenario === "moved" ? "c".repeat(40) : base),
      };
      const handoffs = githubPrHandoffSource(runId, options, {
        pullRequests: pulls,
        stopped: () => Promise.resolve(scenario !== "live"),
        workerAuthor: () => Promise.resolve("Claude Code — Claude Opus 5.6"),
        command: (name, args) => {
          assertEquals([name, args[0]], ["gh", "api"]);
          lookups++;
          return Promise.resolve(
            scenario === "unreadable" ? "[]" : JSON.stringify([[{
              id: 6494236658,
              submitted_at: submittedAt,
              commit_id: historical ? action.head : head,
              body: historical ? priorBody : body,
              state: "COMMENTED",
            }]]),
          );
        },
      });
      const inspect = async (): Promise<QueueItemEvidence> => {
        const saved = await recordOf(fx, runId);
        const active = !!activeAssignment(saved, entry.assignment);
        const review = await independentFindings(
          saved,
          pr,
          {
            head,
            baseTip: base,
            baseBranch: "dev",
            reviewedHead: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            findings,
            checks: "passed",
            mergeable: "clean",
          },
          options,
          { label: () => Promise.resolve("Astra"), read: () => Promise.reject() },
          () =>
            Promise.resolve({
              contributors: [scenario === "self review" ? "Astra" : "Luna"],
              head,
              baseBranch: "dev",
              baseTip: base,
            }),
          () => Promise.resolve({ astra: 4, luna: 1 }),
        );
        return {
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: active,
          repairInProgress: false,
          repairAccess: "allowed",
          branch: {
            head,
            baseTip: base,
            state: "current",
            reportedBase: pr.base,
            reportedBaseState: pr.base === base ? "current" : "ancestor",
          },
          version: { head, baseTip: base, state: "not-applicable" },
          review,
        };
      };
      const refresh = () =>
        refreshReviewQueue(runId, { inspect, stoppedHandoffs: () => handoffs }, undefined, options);
      if (scenario === "replay") await Promise.allSettled([refresh(), refresh()]);
      const first = await refresh();
      const second = await refresh();
      const saved = await recordOf(fx, runId);
      const settled = [
        "replay",
        "same head",
        "merged",
        "posted",
        "self review",
        "advanced base",
        "reported ancestor",
      ].includes(scenario);
      if (scenario === "posted") {
        assertEquals(saved.assignments[0].handoffs[0].notices?.length ?? 0, 0);
      }
      assertEquals(saved.assignments[0].status, settled ? "released" : "dispatched");
      assertEquals(
        saved.pendingQuestions.length,
        scenario === "human" || scenario === "later turn" ? 1 : 0,
      );
      assertEquals(
        saved.recoveryHolds,
        scenario === "mismatched post" ? [KEY, entry.assignment] : [KEY],
      );
      assertEquals(saved.reviewReceipts ?? [], []);
      assertEquals(saved.approvals, []);
      assertEquals(first.items, second.items);
      if (settled) {
        assertEquals(lookups, 1);
        assertEquals(first.items.map((item) => item.action), [
          scenario === "merged"
            ? "closed"
            : scenario === "self review"
            ? "blocked"
            : "fix-implementer",
        ]);
        const item = await inspect();
        assertEquals(item.review?.reviewer, reviewer);
        assertEquals(
          reviewQueue([{ ...item, review: { ...item.review!, independent: false } }]).ready,
          0,
        );
      } else assertEquals(first.items[0].action, "active");
    }));
}

for (const skill of ["work-issue", "pr-review", "fix-pr"] as const) {
  Deno.test(`older ${skill} notice survives an interrupted save and two replays without answering Josh`, () =>
    withDirectorFixture(async (fx) => {
      const { record, entry } = await oldWorker(fx, skill);
      const director = fx.options(SESSION_A);
      const { runId } = record;
      const real = { ...entry, id: "decision", text: "Approve this checkout change?" };
      record.pendingQuestions.push(real, { ...entry, id: "copy", from: "coordinator" }, {
        ...entry,
        id: "answered",
        from: "another",
        answer: { text: "No", answeredAt: entry.askedAt },
      }, { ...entry, id: "usage", from: "director", allowance: "codex" });
      record.recoveryHolds = ["WebJamApps/web-jam-tools#2354"];
      await saveRecord(record, director);
      const preview = await directorCommand(["status", runId], { director }) as {
        pendingQuestions: { id: string }[];
        checks: { nextCheck: string }[];
      };
      assertEquals(preview.pendingQuestions.map((item) => item.id), ["decision", "copy", "usage"]);
      assertStringIncludes(preview.checks[0].nextCheck, "permission result");
      assertEquals(await recordOf(fx, runId), record);
      assertEquals(
        (await observeWait(
          record,
          githubPullRequests(() => Promise.reject(new Error("unexpected read"))),
        )).changed,
        true,
      );
      await assertRejects(
        () =>
          resumeRun(runId, {
            ...director,
            beforeRename: () => Promise.reject(new Error("interrupted")),
          }),
        DirectorRefusal,
        "interrupted",
      );
      assertEquals(await recordOf(fx, runId), record);
      await resumeRun(runId, director);
      const after = await recordOf(fx, runId);
      assertEquals(after.pendingQuestions, record.pendingQuestions.slice(1));
      assertEquals(after.recoveryHolds, record.recoveryHolds);
      assertEquals(after.assignments[0].handoffs[0].notices?.[0].original, entry);
      assertEquals(after.assignments[0].status, "dispatched");
      assertEquals(after.approvals, []);
      await resumeRun(runId, director);
      assertEquals(await recordOf(fx, runId), after);
      await assertRejects(() =>
        directorCommand(["answer", runId, entry.assignment, entry.id, "fake"], { director })
      );
      assertEquals(await recordOf(fx, runId), after);
    }));
}

Deno.test("a legacy agy review needs one conversation, one prompt and its own permission result", () =>
  withDirectorFixture(async (fx) => {
    const { record, entry, prompt } = await oldWorker(fx, "pr-review");
    const a = record.assignments[0], attempt = a.handoffs[0];
    const session = "fixture-conversation";
    const model = "claude-sonnet-5-5-high";
    a.worker = { tool: "agy", model, sessionRef: session, effort: "high" };
    a.allowance = "agy-claude-gpt";
    attempt.started = { sessionRef: session, reportedModel: model, worktree: fx.root };
    Object.assign(attempt.outcome!, {
      sessionRef: session,
      reportedModel: model,
      observedEffort: "high",
    });
    entry.from = "agy " + session;
    const hook = join(fx.root, "hooks.jsonl");
    const transcript = join(fx.root, "conversation.jsonl");
    const elsewhere = join(fx.root, "elsewhere");
    await Deno.mkdir(elsewhere);
    fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = hook;
    const ranIn = (cwd: string) =>
      Deno.writeTextFile(
        hook,
        JSON.stringify({
          conversationId: session,
          modelName: model,
          transcriptPath: transcript,
          cwd,
        }) + "\n",
      );
    await ranIn(fx.root);
    const director = fx.options(SESSION_A);
    for (const reason of ["HUMAN", "UNKNOWN", "UNATTENDED"]) {
      const rows = [
        { type: "USER_INPUT", source: "USER_EXPLICIT", content: prompt },
        {
          type: "PLANNER_RESPONSE",
          source: "MODEL",
          status: "DONE",
          tool_calls: [{ name: "run_command", id: "cmd" }],
        },
        {
          type: "TOOL_RESULT",
          source: "SYSTEM",
          status: "DENIED",
          permission_mode: "request-review",
          reason,
          tool_call_id: "cmd",
        },
      ];
      await Deno.writeTextFile(
        transcript,
        rows.map((row, step_index) =>
          JSON.stringify({ ...row, step_index, timestamp: entry.askedAt })
        ).join("\n") + "\n",
      );
      if (reason === "UNATTENDED") {
        // The same refusal from another checkout, or a start recorded in one, proves nothing.
        const before = structuredClone(record);
        await ranIn(elsewhere);
        assertEquals(await classifyWorkerNotices(record, director.env), false);
        assertEquals(record, before);
        await ranIn(fx.root);
        attempt.started.worktree = elsewhere;
        assertEquals(await classifyWorkerNotices(record, director.env), false);
        assertEquals(record.pendingQuestions, [entry]);
        attempt.started.worktree = fx.root;
      }
      assertEquals(await classifyWorkerNotices(record, director.env), reason === "UNATTENDED");
    }
    assertEquals(attempt.notices?.[0].original, entry);
    assertEquals(record.pendingQuestions, []);
    await saveRecord(record, director);
  }));

Deno.test("keep copied, ambiguous, answered and conflicting worker entries in place", () =>
  withDirectorFixture(async (fx) => {
    const { record, worker, entry } = await oldWorker(fx);
    const director = fx.options(SESSION_A);
    for (
      const change of [
        { from: "coordinator" },
        { from: "agy " + worker.id },
        { assignment: "other" },
        { answer: { text: "No", answeredAt: entry.askedAt } },
        { allowance: "codex" as const },
        { askedAt: "2001-01-01T00:00:00.000Z" },
        { id: "not-generated" },
      ]
    ) {
      const copy = { ...record, pendingQuestions: [{ ...entry, ...change }] };
      assertEquals(await classifyWorkerNotices(copy, director.env), false);
    }
    const duplicate = {
      ...record,
      pendingQuestions: [entry, { ...entry, id: crypto.randomUUID() }],
    };
    assertEquals(await classifyWorkerNotices(duplicate, director.env), false);
    const second = join(worker.path, "../../another", worker.id + ".jsonl");
    await Deno.mkdir(join(second, ".."), { recursive: true });
    await Deno.copyFile(worker.path, second);
    assertEquals(await classifyWorkerNotices(record, director.env), false);
    await Deno.remove(second);
    const original = await Deno.readTextFile(worker.path);
    for (
      const text of ["Josh denied the request", "Waiting for the original prompt", "Try again?"]
    ) {
      await Deno.writeTextFile(worker.path, original.replace(/Permission to use Bash[^"]+/, text));
      assertEquals(await classifyWorkerNotices(record, director.env), false);
    }
    await Deno.writeTextFile(worker.path, original);
    await worker.say("No, stop this action.");
    assertEquals(await classifyWorkerNotices(record, director.env), false);
    assertEquals(record.pendingQuestions, [entry]);
  }));

Deno.test("a stopped reviewer without a hold gets an inspection and a separate decision", () =>
  withDirectorFixture(async (fx) => {
    const { record, entry } = await oldWorker(fx, "pr-review");
    const director = fx.options(SESSION_A);
    const { runId } = record;
    await saveRecord(record, director);
    const queue = await directorCommand(["queue", runId], {
      director,
      queueSource: {
        inspect: (repository, number) =>
          Promise.resolve({
            pullRequest: {
              repository,
              number,
              state: "open",
              draft: true,
              owner: "worker",
              headRepository: repository,
              head: "a".repeat(40),
              base: "b".repeat(40),
              baseBranch: "dev",
              title: "Review",
            },
            activeAuthor: true,
            repairInProgress: false,
            repairAccess: "denied",
          }),
      },
    }) as { items: { action: string; reason: string }[] };
    assertEquals(queue.items[0].action, "active");
    assertStringIncludes(queue.items[0].reason, "review posting result");
    const decision = "Approve the checkout change for the reviewer?";
    const ask = () =>
      directorCommand(["ask", runId, entry.assignment, decision], { director }) as Promise<{
        created: boolean;
        question: { id: string };
      }>;
    const { created, question } = await ask();
    assert(created);
    assertEquals(await ask(), { created: false, question });
    await fx.shown(SESSION_A, decision);
    const reply = await fx.human(SESSION_A, "No");
    const answer = (key: string) =>
      directorCommand(["answer", runId, key, question.id, reply], { director });
    await assertRejects(() => answer(KEY));
    const result = await answer(entry.assignment);
    assertEquals(await answer(entry.assignment), result);
    const saved = await recordOf(fx, runId);
    assertEquals(saved.pendingQuestions.length, 1);
    assertEquals(saved.pendingQuestions[0].answer?.text, "No");
    assertEquals(saved.assignments[0].handoffs[0].notices?.[0].id, entry.id);
    assertEquals(saved.approvals, []);
  }));

Deno.test("a started run is saved privately as one complete record", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    const paths = runPaths(record.runId, { stateDir: fx.stateDir });
    assertEquals(await recordOf(fx, record.runId), record);
    assertEquals(record.coordinator.sessionId, SESSION_A);
    assertEquals(record.coordinator.author, ASTRA_AUTHOR);
    assertEquals(await mode(paths.state), 0o600);
    assertEquals(await mode(paths.lock), 0o600);
    assertEquals(await mode(paths.dir), 0o700);
    assertEquals(await mode(join(fx.stateDir, "runs")), 0o700);
    await assertRejects(() => Deno.stat(paths.temp), Deno.errors.NotFound);
    assertEquals((await listRuns({ stateDir: fx.stateDir })).length, 1);
  }));

Deno.test("the record lives under ~/.local/state and needs HOME to find it", () => {
  assertEquals(
    directorStateDir({ env: (name) => (name === "HOME" ? "/home/someone" : undefined) }),
    "/home/someone/.local/state/web-jam-tools/director",
  );
  assertThrows(() => directorStateDir({ env: () => undefined }), Error, "HOME is unset");
  assert(/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}$/.test(newRunId(new Date("2026-12-18T09:00:00Z"))));
  assertEquals(newRunId(new Date("2026-12-18T09:00:00.123Z")).slice(0, 16), "20261218T090000Z");
  assertThrows(() => runPaths("../escape"), Error, "Not a Director run id");
});

Deno.test("refused coordinators leave the state folder untouched", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    const before = await snapshot(fx.stateDir);
    await fx.session(SESSION_B, { model: "gpt-6.2-sol" });
    await refused(() => startRun(URGENT_SCOPE, fx.options(SESSION_B)), "ineligible", "may not");
    await refused(() => resumeRun(undefined, fx.options(SESSION_B)), "ineligible", "may not");
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_B)),
      "ineligible",
      "may not",
    );
    await refused(
      () => updateRun(record.runId, (r) => r, fx.options(SESSION_B)),
      "ineligible",
      "may not",
    );
    delete fx.env(SESSION_A).CODEX_THREAD_ID;
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_A)),
      "missing",
      "CODEX_THREAD_ID",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("a coordinator whose model changes mid-run can no longer change it", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    const before = await snapshot(fx.stateDir);
    await fx.switchModel(SESSION_A, "gpt-6.2-sol");
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_A)),
      "ineligible",
      "GPT-6.2 Sol",
    );
    await refused(
      () => resumeRun(record.runId, fx.options(SESSION_A)),
      "ineligible",
      "GPT-6.2 Sol",
    );
    assertEquals(await snapshot(fx.stateDir), before);
    await fx.switchModel(SESSION_A, "gpt-6.3-astra");
    assertEquals((await claimAssignment(record.runId, OPUS, fx.options(SESSION_A))).key, KEY);
  }));

Deno.test("identity is checked again after waiting for the run lock", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    let release!: () => void;
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => locked = resolve);
    const gate = new Promise<void>((resolve) => release = resolve);
    const holder = withFileLock(runPaths(epic.runId, fx.options(SESSION_A)).lock, async () => {
      locked();
      await gate;
    }, fx.options(SESSION_A));
    await ready;
    let verified!: () => void;
    const startedCheck = new Promise<void>((resolve) => verified = resolve);
    const pending = claimAssignment(
      epic.runId,
      OPUS,
      fx.options(SESSION_A, {
        readRoster: () => {
          verified();
          return Promise.resolve([...FIXTURE_ROSTER]);
        },
      }),
    );
    await startedCheck;
    await fx.switchModel(SESSION_A, "gpt-6.2-sol");
    // Listen before releasing the lock, or a quick refusal arrives with nothing waiting for it.
    const refusal = refused(() => pending, "ineligible", "may not coordinate");
    release();
    await holder;
    await refusal;
    assertEquals((await recordOf(fx, epic.runId)).assignments.length, 0);
  }));

Deno.test({
  name: "a verified caller losing its CLI before the run lock cannot resume",
  ignore: Deno.build.os !== "linux",
  fn: () =>
    withDirectorFixture(async (fx) => {
      const run = await started(fx);
      await fx.invocation(SESSION_A, "resume " + run.runId);
      await assertCallerLoss(fx, run.runId, { kind: "resume" });
    }),
});

Deno.test("changed caller evidence is refused under the run lock without changing saved work", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await recordOf(fx, epic.runId);
    let checks = 0;
    await refused(
      () =>
        claimAssignment(
          epic.runId,
          OPUS,
          fx.options(SESSION_A, {
            readCallerAncestry: () =>
              Promise.resolve(++checks === 1 ? ["bash", "codex"] : ["bash", "codex", "codex"]),
          }),
        ),
      "ineligible",
      "direct Codex",
    );
    assertEquals(checks, 2);
    assertEquals(await recordOf(fx, epic.runId), before);
  }));

Deno.test("one coordinator per run: another session changes nothing until it resumes", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    await fx.session(SESSION_B);
    const before = await snapshot(fx.stateDir);
    await refused(
      () => updateRun(record.runId, (r) => r, fx.options(SESSION_B)),
      "conflict",
      "takes it over only through $director resume",
    );
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_B)),
      "conflict",
      `coordinated by session ${SESSION_A}`,
    );
    assertEquals(await snapshot(fx.stateDir), before);

    await fx.invocation(SESSION_B, "resume");
    const resumed = await resumeRun(undefined, fx.options(SESSION_B));
    assert(resumed.kind === "resumed");
    assertEquals(resumed.previousCoordinator?.sessionId, SESSION_A);
    assertEquals(resumed.record.coordinator.sessionId, SESSION_B);
    assertEquals(resumed.record.coordinator.generation, 2);
    assertEquals(resumed.record.previousCoordinators[0].sessionId, SESSION_A);
    await refused(
      () => claimAssignment(record.runId, OPUS, fx.options(SESSION_A)),
      "conflict",
      `coordinated by session ${SESSION_B}`,
    );
    assertEquals((await claimAssignment(record.runId, OPUS, fx.options(SESSION_B))).key, KEY);
  }));

Deno.test("resume picks the one unfinished run, asks among several, and says when there is none", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    assertEquals(await resumeRun(undefined, fx.options(SESSION_A)), { kind: "none" });
    const epic = await startRun(EPIC_SCOPE, fx.options(SESSION_A));
    const same = await resumeRun(undefined, fx.options(SESSION_A));
    assert(same.kind === "resumed");
    assertEquals(same.record, epic);
    assertEquals(same.previousCoordinator, undefined);

    await fx.invocation(SESSION_A, "work on urgent issues");
    const urgent = await startRun(URGENT_SCOPE, fx.options(SESSION_A));
    await fx.invocation(SESSION_A, "resume");
    const choice = await resumeRun(undefined, fx.options(SESSION_A));
    assert(choice.kind === "choose");
    assertEquals(
      choice.candidates.map((c) => [c.runId, c.repository, c.goal]).sort(),
      [
        [epic.runId, EPIC_SCOPE.repository, EPIC_SCOPE.goal],
        [urgent.runId, URGENT_SCOPE.repository, URGENT_SCOPE.goal],
      ].sort(),
    );

    await fx.invocation(SESSION_A, `resume ${urgent.runId}`);
    await resumeRun(urgent.runId, fx.options(SESSION_A));
    await completeIssueRun(
      urgent.runId,
      completedDiscovery,
      emptyQueue,
      () => Promise.resolve(true),
      fx.options(SESSION_A),
    );
    await fx.invocation(SESSION_A, "resume");
    const one = await resumeRun(undefined, fx.options(SESSION_A));
    assert(one.kind === "resumed" && one.record.runId === epic.runId);
    await refused(() => resumeRun(urgent.runId, fx.options(SESSION_A)), "conflict", "is complete");
    await refused(
      () => updateRun(urgent.runId, (r) => r, fx.options(SESSION_A)),
      "conflict",
      "is complete",
    );

    await updateRun(epic.runId, (r) => ({ ...r, status: "paused" }), fx.options(SESSION_A));
    const reopened = await resumeRun(epic.runId, fx.options(SESSION_A));
    assert(reopened.kind === "resumed" && reopened.record.status === "active");
  }));

Deno.test("an unreadable run is offered for a decision, never resumed or ignored", () =>
  withDirectorFixture(async (fx) => {
    const record = await started(fx);
    const paths = runPaths(record.runId, { stateDir: fx.stateDir });
    await Deno.writeTextFile(paths.state, '{"schema":1,');
    const choice = await resumeRun(undefined, fx.options(SESSION_A));
    assert(choice.kind === "choose");
    assertStringIncludes(choice.candidates[0].unreadable!, "not a complete run record");
    await refused(
      () => resumeRun(record.runId, fx.options(SESSION_A)),
      "unreadable",
      "not a complete",
    );
    await fx.invocation(SESSION_A, "urgent issues web-jam-back");
    await refused(
      () => startRun(URGENT_SCOPE, fx.options(SESSION_A)),
      "unreadable",
      "already covers Urgent issues in WebJamApps/web-jam-back is unknown",
    );
    await refused(
      () => updateRun(record.runId, (r) => r, fx.options(SESSION_A)),
      "unreadable",
      "not a complete",
    );
    await Deno.remove(paths.state);
    await refused(
      () => resumeRun(record.runId, fx.options(SESSION_A)),
      "unreadable",
      "no saved record",
    );
  }));

Deno.test("starting a second run for the same work is refused", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    await refused(
      () => startRun(EPIC_SCOPE, fx.options(SESSION_A)),
      "conflict",
      "resume it instead",
    );
    await refused(
      () =>
        startRun(
          { ...EPIC_SCOPE, repository: "webjamapps/WEB-JAM-TOOLS", goal: "other words" },
          fx.options(SESSION_A),
        ),
      "conflict",
      epic.runId,
    );
    await fx.invocation(SESSION_A, "work on epic 2153");
    await startRun({ ...EPIC_SCOPE, epic: 2153 }, fx.options(SESSION_A));
    await fx.invocation(SESSION_A, "work on urgent issues");
    await startRun(URGENT_SCOPE, fx.options(SESSION_A));
    await refused(() => startRun(URGENT_SCOPE, fx.options(SESSION_A)), "conflict", "Urgent issues");
    await fx.invocation(SESSION_A, `resume ${epic.runId}`);
    await resumeRun(epic.runId, fx.options(SESSION_A));
    await completeIssueRun(
      epic.runId,
      completedDiscovery,
      emptyQueue,
      () => Promise.resolve(true),
      fx.options(SESSION_A),
    );
    await fx.invocation(SESSION_A, "work on epic 2352 again");
    await startRun(EPIC_SCOPE, fx.options(SESSION_A));
  }));

Deno.test("one owner per assignment across runs", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "urgent issues web-jam-back");
    const urgent = await startRun(URGENT_SCOPE, fx.options(SESSION_B));
    const capacity = {
      readAllowanceBalances: () => Promise.resolve({ "claude-code": [0.9], codex: [0.9] }),
      allowanceMinimums: { "claude-code": 0.1, codex: 0.1 },
    };
    const claim = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A, capacity));
    assertEquals(activeAssignment(await recordOf(fx, epic.runId), KEY)?.status, "intended");
    const before = await snapshot(fx.stateDir);
    await refused(
      () => claimAssignment(urgent.runId, { ...OPUS, skill: "fix-pr" }, fx.options(SESSION_B)),
      "conflict",
      `${KEY} is owned by run ${epic.runId}`,
    );
    await refused(
      () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
      "conflict",
      "already intended",
    );
    assertEquals(await snapshot(fx.stateDir), before);
    // The same number in another repository is a different assignment.
    await claimAssignment(
      urgent.runId,
      { ...OPUS, repository: "WebJamApps/web-jam-back" },
      fx.options(SESSION_B, capacity),
    );

    await recordOutcome(epic.runId, KEY, claim.handoffId, { exitCode: 0 }, fx.options(SESSION_A));
    await refused(
      () => claimAssignment(urgent.runId, OPUS, fx.options(SESSION_B)),
      "conflict",
      "uncertain",
    );
    await finishAssignment(
      epic.runId,
      KEY,
      claim.handoffId,
      "released",
      "Josh moved it to the Urgent run",
      fx.options(SESSION_A),
    );
    const moved = await claimAssignment(urgent.runId, OPUS, fx.options(SESSION_B, capacity));
    assertEquals(moved.key, KEY);
  }));

Deno.test("a missing or unreadable terminal cannot reserve a place, even with no jobs", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await recordOf(fx, epic.runId);
    for (
      const readTerminalOrigin of [
        () => Promise.resolve(undefined),
        () => Promise.reject(new Error("private terminal details")),
      ]
    ) {
      for (const count of [0, 1, 12]) {
        const options = fx.options(SESSION_A, {
          readTerminalOrigin,
          readExternalJobs: () =>
            Promise.resolve(Array.from({ length: count }, (_, i) => ({ id: `possible-${i}` }))),
        });
        const error = await assertRejects(() => claimAssignment(epic.runId, OPUS, options), Error);
        assertStringIncludes(error.message.toLowerCase(), "terminal origin");
        assert(!error.message.includes("private terminal details"));
        assertEquals(await recordOf(fx, epic.runId), before);
      }
    }
    const claimed = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    assertEquals(claimed.key, KEY);
  }));

Deno.test("an unreadable or missing published record blocks claims", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "urgent issues web-jam-back");
    const urgent = await startRun(URGENT_SCOPE, fx.options(SESSION_B));
    const urgentPaths = runPaths(urgent.runId, { stateDir: fx.stateDir });
    const good = await Deno.readTextFile(urgentPaths.state);
    await Deno.chmod(urgentPaths.state, 0o000);
    try {
      await refused(
        () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
        "unreadable",
        `whether it owns ${KEY} is unknown`,
      );
    } finally {
      await Deno.chmod(urgentPaths.state, 0o600);
    }
    await Deno.writeTextFile(
      urgentPaths.state,
      good.replace('"status": "active"', '"status": "lost"'),
    );
    await refused(
      () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
      "unreadable",
      "status",
    );
    await Deno.remove(urgentPaths.state);
    await Deno.writeTextFile(urgentPaths.temp, good.slice(0, 40));
    await refused(
      () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
      "unreadable",
      "has no state.json",
    );
    const missing = await readRun(urgent.runId, { stateDir: fx.stateDir });
    assert("missing" in missing);
  }));

Deno.test("dispatch records the worker's session; an outcome is checked, not assumed", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const { handoffId } = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    const dispatched = await recordOutcome(epic.runId, KEY, handoffId, {
      reportedModel: "claude-opus-5-6",
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "claude-session-7",
      exitCode: 0,
    }, fx.options(SESSION_A));
    assertEquals(activeAssignment(dispatched, KEY)?.worker.sessionRef, "claude-session-7");
    await refused(
      () => recordOutcome(epic.runId, KEY, handoffId, { exitCode: 1 }, fx.options(SESSION_A)),
      "conflict",
      "already recorded dispatched",
    );
    const done = await finishAssignment(
      epic.runId,
      KEY,
      handoffId,
      "completed",
      "PR merged",
      fx.options(SESSION_A),
    );
    assertEquals(done.assignments[0].status, "completed");
    assertEquals(await recordOf(fx, epic.runId), done);
  }));

for (const skill of ["work-issue", "pr-review", "fix-pr"] as const) {
  Deno.test(`a ${skill} worker starts and resumes in auto mode or holds its work`, () =>
    withDirectorFixture(async (fx) => {
      const home = `${fx.root}/home`, bin = `${fx.root}/stand-in`, id = "mode-worker";
      const projects = `${home}/.claude/projects/work`;
      await Deno.mkdir(bin);
      await Deno.mkdir(projects, { recursive: true });
      const worker = { ...OPUS.worker, ultracode: false };
      const { model, effort } = worker;
      const rows = (values: unknown[]) =>
        values.map((row) => JSON.stringify(row)).join("\n") + "\n";
      await Deno.writeTextFile(
        `${projects}/${id}.jsonl`,
        rows([
          { type: "user", sessionId: id, message: { role: "user", content: "work" } },
          {
            type: "assistant",
            sessionId: id,
            effort,
            perTurnEffort: effort,
            message: { role: "assistant", model },
          },
        ]),
      );
      // Outside auto mode the stand-in waits, so it reaches its work only if nothing stops it.
      await Deno.writeTextFile(
        `${bin}/claude`,
        `#!/bin/sh
printf '%s\\n' "$@" > args
cat init
[ -s init ] || exit 0
grep -q '"permissionMode":"auto"' init || exec sleep 20
touch worked
cat rest
`,
        { mode: 0o700 },
      );
      await Deno.writeTextFile(
        `${fx.root}/rest`,
        rows([
          { type: "assistant", session_id: id, message: { model } },
          { type: "result", subtype: "success", is_error: false, session_id: id },
        ]),
      );
      // A launch can also fail to report any mode at all.
      const openings: Record<string, string> = {
        "no opening": rows([{ type: "assistant", session_id: id, message: { model } }]),
        malformed: "not json\n",
        "no subtype": rows([
          { type: "system", session_id: id, model, permissionMode: "acceptEdits" },
        ]),
        nothing: "",
      };
      const turn = async (mode: string | undefined, sessionRef?: string) => {
        await Deno.writeTextFile(
          `${fx.root}/init`,
          openings[mode!] ??
            rows([{
              type: "system",
              subtype: "init",
              session_id: id,
              model,
              permissionMode: mode,
            }]),
        );
        await Deno.remove(`${fx.root}/worked`).catch(() => {});
        const outcome = await runClaudeTurn({
          cwd: fx.root,
          prompt: "work",
          model,
          effort: effort!,
          ultracode: false,
          sessionRef,
        });
        const args = (await Deno.readTextFile(`${fx.root}/args`)).split("\n");
        assertEquals(args[args.indexOf("--permission-mode") + 1], "auto");
        assertEquals(args.includes("--resume"), sessionRef !== undefined);
        const worked = await Deno.stat(`${fx.root}/worked`).then(() => true, () => false);
        assertEquals(worked, mode === "auto");
        return { evidence: { ...outcome.evidence, ...reportedTurn(outcome) }, turn: outcome.turn };
      };
      const run = await started(fx), now = run.createdAt;
      const pr = skill !== "work-issue";
      const key = pr ? `pr:${OPUS.repository}#${OPUS.number}` : KEY;
      const request: HandoffRequest = { ...OPUS, worker, skill };
      if (pr) {
        request.targetKind = "pr";
        request.pullRequest = { number: OPUS.number };
        request.prAction = {
          head: "a".repeat(40),
          baseBranch: "dev",
          baseTip: "b".repeat(40),
          promptDigest: await invocationDigest("work"),
          worktreeDigest: "d".repeat(64),
          action: skill === "pr-review" ? "review" : "fix-implementer",
          reviewer: "Astra",
          worktree: fx.root,
        };
      }
      const intended = addHandoffIntent(run, request, "start", now);
      const previous = ["PATH", "HOME"].map((name) => [name, Deno.env.get(name)] as const);
      Deno.env.set("PATH", `${bin}:${Deno.env.get("PATH")}`);
      Deno.env.set("HOME", home);
      try {
        const held = [
          [undefined, "unknown", "did not report"],
          ["acceptEdits", "acceptEdits", "acceptEdits mode"],
          ...Object.keys(openings).map((name) => [name, "unknown", "did not report"] as const),
        ] as const;
        for (const [mode, reported, reason] of held) {
          const { evidence } = await turn(mode);
          const saved = recordHandoffOutcome(intended, key, "start", evidence, now);
          // Later evidence that names no mode cannot release the hold.
          const again = recordHandoffOutcome(saved, key, "start", {
            reportedModel: model,
            sessionRef: id,
            observedEffort: effort,
          }, now);
          for (const record of [saved, again]) {
            const outcome = activeAssignment(record, key)!.handoffs[0].outcome!;
            assertEquals(outcome.status, "uncertain", mode);
            assertEquals(outcome.observedPermissionMode, reported);
            assertStringIncludes(outcome.reason, reason);
          }
        }
        const first = await turn("auto");
        assertEquals(first.turn, "finished");
        const dispatched = recordHandoffOutcome(intended, key, "start", first.evidence, now);
        const outcome = activeAssignment(dispatched, key)!.handoffs[0].outcome!;
        assertEquals([outcome.status, outcome.observedPermissionMode], ["dispatched", "auto"]);
        const resumed = beginContinuation(dispatched, key, "next", now);
        for (const [mode, reported, reason] of [...held, ["auto", "auto", undefined]] as const) {
          const next = await turn(mode, id);
          const ended = next.turn !== "unknown";
          const saved = observeContinuation(resumed, key, "next", next.evidence, ended, true, now);
          const outcome = activeAssignment(saved, key)!.continuation!.outcome!;
          assertEquals(outcome.status, reason ? "uncertain" : "observed", mode);
          assertEquals(outcome.observedPermissionMode, reported);
          if (reason) {
            assertStringIncludes(outcome.reason, reason);
            // A later receipt with everything except the mode cannot release the hold.
            const receipt = {
              sessionRef: id,
              reportedModel: model,
              observedEffort: effort,
              turnStatus: "finished",
            } as const;
            const again = observeContinuation(saved, key, "next", receipt, true, true, now);
            const held = activeAssignment(again, key)!.continuation!.outcome!;
            assertEquals([held.status, held.observedPermissionMode], ["uncertain", reported]);
            assertStringIncludes(held.reason, reason);
          }
          await saveRecord(saved, fx.options(SESSION_A));
          const read = await recordOf(fx, run.runId);
          assertEquals(activeAssignment(read, key)!.continuation!.outcome, outcome);
        }
      } finally {
        for (const [name, value] of previous) {
          if (value === undefined) Deno.env.delete(name);
          else Deno.env.set(name, value);
        }
      }
    }));
}

Deno.test("blank or conflicting session reports cannot erase saved observation", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const { handoffId } = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await recordOutcome(
      epic.runId,
      KEY,
      handoffId,
      { sessionRef: "session-a" },
      fx.options(SESSION_A),
    );
    const before = await snapshot(fx.stateDir);
    for (const blank of ["", " \t"]) {
      await refused(
        () =>
          recordOutcome(epic.runId, KEY, handoffId, {
            reportedModel: OPUS.worker.model,
            observedEffort: "xhigh",
            observedUltracode: "unknown" as const,
            sessionRef: blank,
          }, fx.options(SESSION_A)),
        "conflict",
        "must not be blank",
      );
      assertEquals(await snapshot(fx.stateDir), before);
    }
    const missing = await recordOutcome(epic.runId, KEY, handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
    }, fx.options(SESSION_A));
    assertEquals(activeAssignment(missing, KEY)?.handoffs[0].outcome?.sessionRef, "session-a");
    const held = await snapshot(fx.stateDir);
    await refused(
      () =>
        recordOutcome(epic.runId, KEY, handoffId, {
          reportedModel: OPUS.worker.model,
          observedEffort: "xhigh",
          observedUltracode: "unknown" as const,
          sessionRef: "session-b",
        }, fx.options(SESSION_A)),
      "conflict",
      "earlier observed session",
    );
    assertEquals(await snapshot(fx.stateDir), held);
    const verified = await recordOutcome(epic.runId, KEY, handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "session-a",
    }, fx.options(SESSION_A));
    assertEquals(activeAssignment(verified, KEY)?.worker.sessionRef, "session-a");
    assertEquals(await recordOf(fx, epic.runId), verified);
    const paths = runPaths(epic.runId, fx.options(SESSION_A));
    for (const field of ["worker", "outcome"] as const) {
      const damaged = structuredClone(verified);
      if (field === "worker") damaged.assignments[0].worker.sessionRef = " \t";
      else damaged.assignments[0].handoffs[0].outcome!.sessionRef = " \t";
      await Deno.writeTextFile(paths.state, JSON.stringify(damaged));
      const read = await readRun(epic.runId, fx.options(SESSION_A));
      assert("unreadable" in read);
      assertStringIncludes(read.unreadable, "sessionRef");
    }
  }));

Deno.test("stale completion and generic edits cannot change current ownership", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const first = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await recordOutcome(epic.runId, KEY, first.handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "first",
    }, fx.options(SESSION_A));
    await finishAssignment(
      epic.runId,
      KEY,
      first.handoffId,
      "completed",
      "done",
      fx.options(SESSION_A),
    );
    const second = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await recordOutcome(epic.runId, KEY, second.handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "second",
    }, fx.options(SESSION_A));
    await refused(
      () =>
        finishAssignment(
          epic.runId,
          KEY,
          first.handoffId,
          "completed",
          "stale",
          fx.options(SESSION_A),
        ),
      "conflict",
      "not the current owner",
    );
    await refused(
      () => updateRun(epic.runId, (r) => ({ ...r, assignments: [] }), fx.options(SESSION_A)),
      "conflict",
      "Protected state",
    );
    await refused(
      () => updateRun(epic.runId, (r) => ({ ...r, status: "complete" }), fx.options(SESSION_A)),
      "conflict",
      "active assignments",
    );
    assertEquals(
      activeAssignment(await recordOf(fx, epic.runId), KEY)?.worker.sessionRef,
      "second",
    );
  }));

Deno.test("progress survives takeover and stays bound to the latest verified handoff", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const first = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await recordOutcome(epic.runId, KEY, first.handoffId, {
      reportedModel: OPUS.worker.model,
      observedEffort: "xhigh",
      observedUltracode: "unknown" as const,
      sessionRef: "first",
    }, fx.options(SESSION_A));
    await recordAssignmentProgress(epic.runId, KEY, first.handoffId, {
      worktree: "/tmp/worktree",
      pullRequest: { number: 2365 },
    }, fx.options(SESSION_A));
    await finishAssignment(
      epic.runId,
      KEY,
      first.handoffId,
      "completed",
      "worker finished",
      fx.options(SESSION_A),
    );
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${epic.runId}`);
    const resumed = await resumeRun(epic.runId, fx.options(SESSION_B));
    assert(resumed.kind === "resumed");
    assertEquals(resumed.record.assignments[0].worktree, "/tmp/worktree");
    assertEquals(resumed.record.assignments[0].pullRequest, { number: 2365 });
    await refused(
      () =>
        recordAssignmentProgress(
          epic.runId,
          KEY,
          first.handoffId,
          { worktree: "/tmp/stale" },
          fx.options(SESSION_A),
        ),
      "conflict",
      "coordinated by session",
    );
    const updated = await recordAssignmentProgress(epic.runId, KEY.toLowerCase(), first.handoffId, {
      pullRequest: { number: 2365, review: "approved", merge: "merged" },
    }, fx.options(SESSION_B));
    assertEquals(updated.assignments[0].status, "completed");
    assertEquals(updated.assignments[0].worktree, "/tmp/worktree");
    assertEquals(updated.assignments[0].pullRequest, {
      number: 2365,
      review: "approved",
      merge: "merged",
    });
    assertEquals((await recordOf(fx, epic.runId)).assignments[0], updated.assignments[0]);
    const second = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_B));
    await refused(
      () =>
        recordAssignmentProgress(
          epic.runId,
          KEY,
          first.handoffId,
          { worktree: "/tmp/stale" },
          fx.options(SESSION_B),
        ),
      "conflict",
      "not the latest assignment",
    );
    await refused(
      () =>
        recordAssignmentProgress(
          epic.runId,
          KEY,
          second.handoffId,
          { worktree: "/tmp/unverified" },
          fx.options(SESSION_B),
        ),
      "conflict",
      "requires a verified handoff",
    );
    assertEquals((await recordOf(fx, epic.runId)).assignments[0].status, "completed");
  }));

Deno.test("a change cannot activate an assignment or replace the coordinator", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await snapshot(fx.stateDir);
    await refused(
      () =>
        updateRun(epic.runId, (r) => ({
          ...r,
          assignments: [{
            key: KEY,
            repository: OPUS.repository,
            number: OPUS.number,
            skill: "work-issue",
            worker: OPUS.worker,
            status: "dispatched",
            handoffs: [{ id: "h", intendedAt: r.createdAt }],
          }],
        }), fx.options(SESSION_A)),
      "conflict",
      "Protected state",
    );
    await refused(
      () =>
        updateRun(epic.runId, (r) => ({
          ...r,
          coordinator: { ...r.coordinator, sessionId: SESSION_B },
        }), fx.options(SESSION_A)),
      "conflict",
      "coordinators",
    );
    await refused(
      () =>
        updateRun(
          epic.runId,
          (r) => ({ ...r, scope: { ...r.scope, repository: "bad" } }),
          fx.options(SESSION_A),
        ),
      "conflict",
      "run scope",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("a saved record keeps questions and approval references, and grants nothing on resume", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    await recordQuestion(epic.runId, {
      id: "q-1",
      text: "Opus reached its weekly limit. Hand the fix to Neon?",
      holds: "run",
      pullRequest: null,
      from: "claude-code claude-session-7",
      askedAt: epic.createdAt,
    }, fx.options(SESSION_A));
    await recordApproval(epic.runId, {
      id: "a-1",
      action: "answer-question",
      target: "q-1",
      scope: "session",
      sessionId: SESSION_A,
      recordedAt: epic.createdAt,
    }, fx.options(SESSION_A));
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${epic.runId}`);
    const resumed = await resumeRun(undefined, fx.options(SESSION_B));
    assert(resumed.kind === "resumed");
    assertEquals(resumed.record.pendingQuestions.map((q) => q.id), ["q-1"]);
    const check = approvalApplies(resumed.record, "a-1", {
      sessionId: SESSION_B,
      action: "answer-question",
      target: "q-1",
    });
    assert(!check.applies && check.reason.includes("cannot transfer"));
  }));

Deno.test("credentials are never saved in the record", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await snapshot(fx.stateDir);
    const token = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    await refused(
      () =>
        recordQuestion(epic.runId, {
          id: "q-1",
          text: `use ${token} to push`,
          holds: "run",
          pullRequest: null,
          from: "codex worker",
          askedAt: epic.createdAt,
        }, fx.options(SESSION_A)),
      "conflict",
      "credential-shaped",
    );
    const synthetic = ["ghp", "_", "A".repeat(36)].join("");
    await refused(
      () =>
        recordQuestion(epic.runId, {
          id: "q-3",
          text: `example ${synthetic}`,
          holds: "run",
          pullRequest: null,
          from: "worker",
          askedAt: epic.createdAt,
        }, fx.options(SESSION_A)),
      "conflict",
      "credential-shaped",
    );
    await refused(
      () =>
        recordQuestion(epic.runId, {
          id: "q-2",
          text: `webjam-fixture-ok ${token}`,
          holds: "run",
          pullRequest: null,
          from: "worker",
          askedAt: epic.createdAt,
        }, fx.options(SESSION_A)),
      "conflict",
      "credential-shaped",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("quoted credential strings and nested keys are scanned before JSON escaping", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await snapshot(fx.stateDir);
    const header = `curl -H "Authorization: Basic ${"Z".repeat(24)}"`;
    await refused(
      () =>
        recordQuestion(epic.runId, {
          id: "q",
          text: header,
          holds: "run",
          pullRequest: null,
          from: "worker",
          askedAt: epic.createdAt,
        }, fx.options(SESSION_A)),
      "conflict",
      "credential-shaped",
    );
    await refused(
      () =>
        updateRun(
          epic.runId,
          (r) => ({ ...r, extension: [{ nested: header }] }),
          fx.options(SESSION_A),
        ),
      "conflict",
      "credential-shaped",
    );
    await refused(
      () =>
        updateRun(
          epic.runId,
          (r) => ({ ...r, extension: { [header]: "x" } }),
          fx.options(SESSION_A),
        ),
      "conflict",
      "credential-shaped",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("an interrupted save keeps the last complete record and the next save recovers", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const paths = runPaths(epic.runId, { stateDir: fx.stateDir });
    // What a crash part way through writing leaves: a partial, wider-mode state.tmp.
    await Deno.writeTextFile(paths.temp, '{"schema":1,"runId":"', { mode: 0o644 });
    await Deno.chmod(paths.temp, 0o644);
    assertEquals(await recordOf(fx, epic.runId), epic);
    const resumed = await resumeRun(undefined, fx.options(SESSION_A));
    assert(resumed.kind === "resumed" && resumed.record.runId === epic.runId);
    const { handoffId } = await claimAssignment(epic.runId, OPUS, fx.options(SESSION_A));
    await assertRejects(() => Deno.stat(paths.temp), Deno.errors.NotFound);
    assertEquals(await mode(paths.state), 0o600);

    // A save that cannot write leaves the last complete record readable and unchanged.
    const saved = await Deno.readTextFile(paths.state);
    await Deno.chmod(paths.dir, 0o500);
    try {
      await refused(
        () =>
          finishAssignment(epic.runId, KEY, handoffId, "released", "test", fx.options(SESSION_A)),
        "unreadable",
        "Cannot save run",
      );
    } finally {
      await Deno.chmod(paths.dir, 0o700);
    }
    assertEquals(await Deno.readTextFile(paths.state), saved);
  }));

Deno.test("saveRecord refuses an invalid record without writing", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const before = await snapshot(fx.stateDir);
    await assertRejects(
      () =>
        saveRecord({ ...epic, status: "lost" as RunRecord["status"] }, { stateDir: fx.stateDir }),
      Error,
      "invalid record",
    );
    assertEquals(await snapshot(fx.stateDir), before);
  }));

Deno.test("a held run lock makes a change wait, then refuse", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const paths = runPaths(epic.runId, { stateDir: fx.stateDir });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const holder = withFileLock(paths.lock, async () => {
      locked();
      await held;
    });
    await isLocked;
    await refused(
      () => updateRun(epic.runId, (r) => r, fx.options(SESSION_A, { lockWaitMs: 100 })),
      "unreadable",
      "held by another Director process",
    );
    release();
    await holder;
    await updateRun(epic.runId, (r) => r, fx.options(SESSION_A, { lockWaitMs: 100 }));
  }));

Deno.test("an unreadable runs folder refuses rather than reporting no runs", () =>
  withDirectorFixture(async (fx) => {
    await started(fx);
    const runs = join(fx.stateDir, "runs");
    await fx.invocation(SESSION_A, "work on urgent issues");
    await Deno.chmod(runs, 0o000);
    try {
      await refused(
        () => resumeRun(undefined, fx.options(SESSION_A)),
        "unreadable",
        "Cannot list Director runs",
      );
    } finally {
      await Deno.chmod(runs, 0o700);
    }
  }));

Deno.test("a change to a run with no saved record, or no writable folder, is refused", () =>
  withDirectorFixture(async (fx) => {
    const epic = await started(fx);
    const paths = runPaths(epic.runId, { stateDir: fx.stateDir });
    await Deno.rename(paths.state, `${paths.state}.moved`);
    await refused(
      () => claimAssignment(epic.runId, OPUS, fx.options(SESSION_A)),
      "unreadable",
      "has no saved record",
    );
    await refused(
      () => updateRun(epic.runId, (r) => r, fx.options(SESSION_A)),
      "unreadable",
      "no saved record",
    );
    await Deno.rename(`${paths.state}.moved`, paths.state);

    const runs = join(fx.stateDir, "runs");
    await fx.invocation(SESSION_A, "work on urgent issues");
    await Deno.chmod(runs, 0o500);
    try {
      await refused(
        () => startRun(URGENT_SCOPE, fx.options(SESSION_A)),
        "unreadable",
        "Cannot create the folder for run",
      );
    } finally {
      await Deno.chmod(runs, 0o700);
    }
    await Deno.remove(paths.lock);
    await Deno.chmod(paths.dir, 0o500);
    try {
      await refused(
        () => updateRun(epic.runId, (r) => r, fx.options(SESSION_A)),
        "unreadable",
        "Cannot open the lock",
      );
    } finally {
      await Deno.chmod(paths.dir, 0o700);
    }
  }));

Deno.test("recordAnswer compares (tool, sessionId, messageId) on takeover and retry", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.session(SESSION_B);
    const t0 = Date.now();
    const t1 = t0 + 1_000;
    const t2 = t0 + 2_000;
    const t3 = t0 + 3_000;
    const t4 = t0 + 4_000;
    const t5 = t0 + 5_000;
    const q1Text = "Proceed with step one?";
    const q2Text = "Proceed with step two?";
    const convA = [
      { shown: q1Text, sentAt: t1, coordinator: true },
      { josh: { text: "yes", messageId: "2", timestamp: new Date(t2).toISOString() } },
    ];
    const convB = [
      { shown: q2Text, sentAt: t4, coordinator: true },
      { josh: { text: "yes", messageId: "2", timestamp: new Date(t5).toISOString() } },
    ];
    const readConversation = (session: { sessionId: string }) =>
      Promise.resolve(session.sessionId === SESSION_A ? convA : convB);

    const optsA = (nowMs: number) =>
      fx.options(SESSION_A, {
        now: () => new Date(nowMs),
        readInvocation: () =>
          Promise.resolve({
            sessionId: SESSION_A,
            messageId: "0",
            timestamp: new Date(t0).toISOString(),
            digest: "a".repeat(64),
            arguments: "work on the Director epic",
          }),
        readConversation,
      });
    const optsB = (nowMs: number) =>
      fx.options(SESSION_B, {
        now: () => new Date(nowMs),
        readInvocation: () =>
          Promise.resolve({
            sessionId: SESSION_B,
            messageId: "0",
            timestamp: new Date(t3).toISOString(),
            digest: "b".repeat(64),
            arguments: "resume",
          }),
        readConversation,
      });

    const run = await startRun(EPIC_SCOPE, optsA(t0));
    await recordQuestion(
      run.runId,
      {
        id: "q-1",
        text: q1Text,
        holds: "run",
        pullRequest: null,
        from: "coordinator",
        askedAt: new Date(t1).toISOString(),
      },
      optsA(t1),
    );
    // Answer q-1 at step 2 of SESSION_A, then retry idempotently in SESSION_A.
    await recordAnswer(run.runId, "q-1", "2", optsA(t2));
    await recordAnswer(run.runId, "q-1", "2", optsA(t2 + 100));

    // Take over in SESSION_B and ask q-2.
    await resumeRun(run.runId, optsB(t3));
    await recordQuestion(
      run.runId,
      {
        id: "q-2",
        text: q2Text,
        holds: "run",
        pullRequest: null,
        from: "coordinator",
        askedAt: new Date(t4).toISOString(),
      },
      optsB(t4),
    );
    // Calling recordAnswer on already-answered q-1 with messageId "2" from SESSION_B must NOT hit SESSION_A's retry shortcut.
    await assertRejects(
      () => recordAnswer(run.runId, "q-1", "2", optsB(t5)),
      Error,
    );
    // Answering q-2 with messageId "2" from SESSION_B succeeds cleanly.
    const after = await recordAnswer(run.runId, "q-2", "2", optsB(t5));
    assertEquals(after.pendingQuestions[0].answer?.reply?.sessionId, SESSION_A);
    assertEquals(after.pendingQuestions[1].answer?.reply?.sessionId, SESSION_B);
    assertEquals(after.pendingQuestions[1].answer?.reply?.messageId, "2");
  }));

Deno.test("a reply typed before a question was shown never settles it, however late it arrives", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const t0 = Date.now(), at = (seconds: number) => t0 + seconds * 1_000;
    const iso = (seconds: number) => new Date(at(seconds)).toISOString();
    const conversation: ConversationMessage[] = [];
    const say = (messageId: string, text: string, typed: number, delivered: number) =>
      conversation.push({
        josh: { text, messageId, timestamp: iso(delivered), typedAt: at(typed) },
      });
    const options = (seconds: number) =>
      fx.options(SESSION_A, {
        now: () => new Date(at(seconds)),
        readInvocation: () =>
          Promise.resolve({
            sessionId: SESSION_A,
            messageId: "0",
            timestamp: iso(0),
            digest: "a".repeat(64),
            arguments: "work on the Director epic",
          }),
        readConversation: () => Promise.resolve(conversation),
      });
    const { runId } = await startRun(EPIC_SCOPE, options(0));
    const text = "Who fixes the failing test?";
    await recordQuestion(runId, {
      id: "q-1",
      text,
      holds: "run",
      pullRequest: null,
      from: "coordinator",
      askedAt: iso(2),
    }, options(2));
    const attest = async (messageId: string, seconds: number, extra = {}) => {
      const { digest, messages } = await challengeReply(runId, "q-1", options(seconds));
      const reply = messages.find(({ ref }) => ref.endsWith(`/${messageId}`))!;
      const judgment = { digest, reply: reply.ref, fits: ["q-1"], ...extra };
      return { reply, saved: attestReply(runId, "q-1", judgment, options(seconds)) };
    };
    const reading = { reading: "Terra fixes it." };

    // He types while Director works. The question appears before his message is delivered.
    conversation.push({ shown: text, sentAt: at(3), coordinator: true });
    say("1", "let Terra take it", 1, 4);
    const early = await attest("1", 5, reading);
    assertEquals(early.reply.asked, []);
    await assertRejects(() => early.saved, Error, "before this question was asked");

    // A reply typed before the follow-up was saved cannot clear it up either.
    const unclear = "Which of the two did you mean?";
    say("2", "the usual one", 6, 7);
    const second = await attest("2", 8, { followUp: unclear });
    // The question still counts as shown to him before the message that he typed after seeing it.
    assertEquals(second.reply.asked, ["q-1"]);
    await second.saved;
    conversation.push({ shown: unclear, sentAt: at(9), coordinator: true });
    say("3", "Terra", 7, 10);
    const late = await attest("3", 11, reading);
    await assertRejects(() => late.saved, Error, "wait for what he sends after that");

    say("4", "Terra for this one", 12, 13);
    const clear = await attest("4", 14, reading);
    assertEquals(clear.reply.asked, ["q-1"]);
    assertEquals((await clear.saved).answer?.text, "Terra for this one");
  }));

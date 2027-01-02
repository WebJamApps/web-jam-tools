import { directorCommand } from "../scripts/director.ts";
import { startRun } from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { ClaudeEvidence } from "../src/director/claude.ts";
import { inspectInterruptedTurn } from "../src/director/claude_interruption.ts";
import { settleInterruption } from "../src/director/claude_recovery.ts";
import { recordedPatch } from "../src/director/interrupted_checkout.ts";
import { prepareExternalReceipt } from "../src/director/external_receipt.ts";
import {
  addHandoffIntent,
  newRunRecord,
  parseRunRecord,
  recordHandoffOutcome,
  workerRestriction,
} from "../src/director/record.ts";
import {
  ASTRA_AUTHOR,
  EPIC_SCOPE,
  SESSION_A,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const model = "claude-opus-5-6", session = "test-session", now = "2026-12-18T09:00:00.000Z";
const key = "WebJamApps/web-jam-tools#2353", id = "20261218T090000Z-0123abcd";
const worker = { tool: "claude-code" as const, model, effort: "high", ultracode: false };
const quotaLimits = { status: "rejected", rateLimitType: "five_hour", resetsAt: 1797700000 };
const rejection = { type: "rate_limit_event", rate_limit_info: quotaLimits };
const reply = { type: "assistant", message: { model } };
const error = {
  type: "assistant",
  message: { model: "<synthetic>" },
  uuid: "end",
  isApiErrorMessage: true,
  error: "rate_limit",
  quotaLimits,
};
const init = { type: "system", subtype: "init", model, permissionMode: "auto" };
const result = { type: "result", is_error: true, permission_denials: [{ tool_name: "Bash" }] };
function collect(...events: unknown[]) {
  const stream = new ClaudeEvidence();
  for (const e of [init, ...events, result]) {
    stream.accept(JSON.stringify({ session_id: session, ...e as object }));
  }
  return stream;
}
Deno.test("a rejected Claude window and a permission refusal preserve independent evidence in either order", () => {
  for (const events of [[rejection, error], [error, rejection], [error], [rejection]]) {
    const res = collect(...Array(83).fill(reply), ...events).outcome(1);
    assertEquals(res.evidence.reportedModel, model);
    assertEquals(res.quota, {
      window: "five_hour",
      resetAt: new Date(quotaLimits.resetsAt * 1000).toISOString(),
    });
    assertEquals(res.permissionBlocked, true);
    assertEquals(res.turn, "blocked");
  }
  for (
    const invalid of [
      { ...error, isApiErrorMessage: undefined },
      { ...error, session_id: "other" },
      { ...reply, message: { model: "another" } },
      { ...error, message: { model: "another" } },
    ]
  ) {
    assertEquals(collect(reply, invalid).outcome(1).evidence.reportedModel, undefined);
  }
  assertEquals(collect(error).outcome(1).evidence.reportedModel, undefined);
  assertEquals(collect(reply, error, reply).outcome(1).quota, undefined);
  assertEquals(
    collect(reply, { ...error, parent_tool_use_id: "helper" }).outcome(1).quota,
    undefined,
  );
  assertEquals(
    collect(reply, { ...error, quotaLimits: { status: "allowed_warning" } }).outcome(1).quota,
    undefined,
  );
  assertEquals(
    collect(reply, error, { ...rejection, rate_limit_info: { ...quotaLimits, resetsAt: 999 } })
      .outcome(1).turn,
    "unknown",
  );
});
function intentForWorker(fresh = newRunRecord({
  runId: id,
  scope: EPIC_SCOPE,
  coordinator: { sessionId: SESSION_A, author: ASTRA_AUTHOR },
  now,
})) {
  return addHandoffIntent(
    fresh,
    {
      repository: EPIC_SCOPE.repository,
      number: 2353,
      skill: "work-issue",
      worker,
      coordinatorGeneration: fresh.coordinator.generation,
    },
    "abc123",
    now,
  );
}

function uncertain(fresh?: ReturnType<typeof newRunRecord>) {
  return recordHandoffOutcome(intentForWorker(fresh), key, "abc123", {
    observedPermissionMode: "auto",
    sessionRef: session,
    exitCode: 1,
    turnStatus: "blocked",
    noticeReason: "permission",
  }, now);
}
const digest = "b".repeat(64),
  checkout = { path: "/tmp/agy-worktrees/test", digest, remote: "a".repeat(64) };
Deno.test("a saved refusal is settled once with the original attempt and two matching observations", async () => {
  const run = uncertain(), a = run.assignments[0];
  const turn = () =>
    Promise.resolve({
      messages: [],
      evidence: {
        session,
        event: "end",
        digest,
        quota: { window: "five_hour" },
        refusals: ["call"],
        noReply: false,
      },
    });
  let count = 0;
  const changed = () => Promise.resolve({ ...checkout, digest: String(count++) });
  assertEquals(await settleInterruption(run, a, {}, now, { turn, checkout: changed }), undefined);
  assertEquals(a.status, "uncertain");
  const sources = { turn, checkout: () => Promise.resolve(checkout) };
  const settled = await settleInterruption(run, a, {}, now, sources);
  assert(settled);
  const after = parseRunRecord(settled, id), assigned = after.assignments[0];
  assertEquals(assigned.status, "dispatched");
  assertEquals(assigned.worker.sessionRef, session);
  assertEquals(assigned.worktreeDigest, digest);
  assertEquals(assigned.handoffs[0].interruptions?.[0].original, a.handoffs[0].outcome);
  assertEquals(after.usageLimits?.length, 1);
  assertEquals(workerRestriction(assigned), undefined);
  assertEquals(assigned.handoffs[0].notices?.length, 1);
  assertEquals(await settleInterruption(after, assigned, {}, now, sources), undefined);
  assigned.handoffs[0].interruptions![0].session = "other";
  assertThrows(() => parseRunRecord(after, id));
});

Deno.test("the saved ordered turn verifies a synthetic event only by unique identity and refuses human denials", async () => {
  const home = await Deno.makeTempDir();
  try {
    const dir = home + "/.claude/projects/test";
    await Deno.mkdir(dir, { recursive: true });
    const a = uncertain().assignments[0];
    const denied = "PreToolUse:Bash hook error: [guard] blocked";
    const command = "/work-issue web-jam-tools#2353\n\nDirector handoff: abc123\n\nDo the work.";
    const rows = [
      { type: "user", message: { content: command } },
      {
        type: "assistant",
        effort: "high",
        perTurnEffort: "high",
        message: { model, content: [{ type: "tool_use", id: "call", name: "Bash" }] },
      },
      {
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "call", is_error: true, content: denied }],
        },
        toolUseResult: "Error: " + denied,
      },
      error,
    ].map((r, i) => ({
      uuid: String(i),
      parentUuid: i ? String(i - 1) : null,
      sessionId: session,
      timestamp: now,
      cwd: home + "/WebJamApps/web-jam-tools",
      ...r,
    }));
    const file = dir + "/" + session + ".jsonl";
    const text = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const env = () => home;
    await Deno.writeTextFile(file, text);
    const { evidence } = await inspectInterruptedTurn(a, env);
    assertEquals(evidence.refusals, ["call"]);
    await assertRejects(() =>
      inspectInterruptedTurn({ ...a, worker: { ...a.worker, ultracode: true } }, env)
    );
    const withHelper = rows.map((r, i) =>
      i === 2 ? { ...r, toolUseResult: { status: "async_launched", agentId: "helper" } } : r
    );
    await Deno.writeTextFile(file, withHelper.map((r) => JSON.stringify(r)).join("\n") + "\n");
    await assertRejects(() => inspectInterruptedTurn(a, env), Error, "helper");
    await Deno.writeTextFile(file, text);
    const stream = collect(reply, {
      ...error,
      isApiErrorMessage: undefined,
      quotaLimits: undefined,
    });
    assertEquals(stream.outcome(1).evidence.reportedModel, undefined);
    await stream.corroborate(home);
    assertEquals(stream.outcome(1).evidence.reportedModel, model);
    assertEquals(stream.outcome(1).quota?.window, "five_hour");
    assertEquals(
      (await prepareExternalReceipt("claude-code", session, "resume", env, evidence)).priorTurn,
      "end",
    );
    for (
      const altered of [
        text.replaceAll(denied, "Josh refused"),
        text.replace(model, "wrong-model"),
        text.trimEnd(),
        text + text,
        text +
        JSON.stringify({
          ...reply,
          sessionId: session,
          uuid: "later",
          message: { model, stop_reason: "end_turn" },
        }) + "\n",
      ]
    ) {
      await Deno.writeTextFile(file, altered);
      await assertRejects(() => inspectInterruptedTurn(a, env));
      await assertRejects(() =>
        prepareExternalReceipt("claude-code", session, "resume", env, evidence)
      );
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("ordinary failed commands and Edit errors stay verified while human refusals still hold", async () => {
  const home = await Deno.makeTempDir();
  try {
    const dir = home + "/.claude/projects/test";
    await Deno.mkdir(dir, { recursive: true });
    const file = dir + "/" + session + ".jsonl";
    const env = () => home;
    const command = "/work-issue web-jam-tools#2353\n\nDirector handoff: abc123\n\nDo the work.";
    const denied = "PreToolUse:Bash hook error: [guard] blocked";
    const failedTest = "Exit code 1\n1 failed";
    const denial = "File is in a directory that is denied by your permission settings.";
    const wrappedDenial = `<tool_use_error>${denial}</tool_use_error>`;
    const editInner = "String to replace not found in file.";
    const editError = `<tool_use_error>${editInner}</tool_use_error>`;
    const writeTurn = async (steps: Record<string, unknown>[]) => {
      const rows = [
        { type: "user", message: { content: command } },
        ...steps,
        error,
      ].map((r, i) => ({
        uuid: String(i),
        parentUuid: i ? String(i - 1) : null,
        sessionId: session,
        timestamp: now,
        cwd: home + "/WebJamApps/web-jam-tools",
        ...r,
      }));
      await Deno.writeTextFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    };
    const callRow = (id: string, name: string) => ({
      type: "assistant",
      effort: "high",
      perTurnEffort: "high",
      message: { model, content: [{ type: "tool_use", id, name }] },
    });
    const errorRow = (id: string, content: string, toolUseResult: unknown) => ({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: id, is_error: true, content }],
      },
      toolUseResult,
    });
    const withoutNotice = recordHandoffOutcome(intentForWorker(), key, "abc123", {
      observedPermissionMode: "auto",
      sessionRef: session,
      exitCode: 1,
      turnStatus: "blocked",
    }, now).assignments[0];
    const withNotice = uncertain().assignments[0];

    // One ordinary failed Bash test run with no guard refusal.
    await writeTurn([
      callRow("test-run", "Bash"),
      errorRow("test-run", failedTest, "Error: " + failedTest),
    ]);
    assertEquals((await inspectInterruptedTurn(withoutNotice, env)).evidence.refusals, []);

    // A failed Bash test run beside an automatic PreToolUse guard refusal.
    await writeTurn([
      callRow("test-run", "Bash"),
      errorRow("test-run", failedTest, "Error: " + failedTest),
      callRow("guarded", "Bash"),
      errorRow("guarded", denied, "Error: " + denied),
    ]);
    assertEquals((await inspectInterruptedTurn(withNotice, env)).evidence.refusals, ["guarded"]);

    // An ordinary failed Edit (<tool_use_error> matched with Claude Code's "Error: " + inner).
    await writeTurn([
      callRow("edit-1", "Edit"),
      errorRow("edit-1", editError, "Error: " + editInner),
    ]);
    assertEquals((await inspectInterruptedTurn(withoutNotice, env)).evidence.refusals, []);

    // Human refusal, mismatched toolUseResult, and unrecognized text still hold.
    for (
      const [name, content, toolUseResult] of [
        ["Bash", "The user doesn't want to proceed with this tool use.", "User rejected tool use"],
        ["Bash", failedTest, "User rejected tool use"],
        ["Bash", failedTest, undefined],
        ["Edit", editError, "User rejected tool use"],
        ["Read", wrappedDenial, "Error: " + denial],
        ["Read", wrappedDenial, "Error: " + wrappedDenial],
        [
          "Bash",
          "Unexpected failure without exit code",
          "Error: Unexpected failure without exit code",
        ],
      ] as const
    ) {
      await writeTurn([
        callRow("bad", name),
        errorRow("bad", content, toolUseResult),
      ]);
      await assertRejects(
        () => inspectInterruptedTurn(withoutNotice, env),
        Error,
        "unverified source of a refusal",
      );
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("legacy script edits need the setup and entire output patch", () => {
  const path = "/tmp/agy-worktrees/test", head = "b".repeat(40);
  const patch = Array.from(
    { length: 11 },
    (_, i) => "diff --git a/f" + i + " b/f" + i + "\n+change",
  ).join("\n");
  const rows = ["handle-agy-tasks.sh --setup-only test#1", "git diff"].flatMap((command, i) => [
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: String(i), name: "Bash", input: { command } }] },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: String(i) }] },
      toolUseResult: { stdout: i ? patch : "HEAD is now at bbbbbbbb test\n" + path },
    },
  ]);
  assert(recordedPatch(rows, path, head, patch, "test#1"));
  assert(!recordedPatch(rows, path, head, patch, "test#2"));
  assert(!recordedPatch(rows, path, head, patch + "\n+unexplained", "test#1"));
  assert(!recordedPatch(rows, path, "c".repeat(40), patch, "test#1"));
});

Deno.test("a continuation rejected before a reply needs matching delivery and unchanged prior work", async () => {
  const launched = recordHandoffOutcome(intentForWorker(), key, "abc123", {
    sessionRef: session,
    reportedModel: model,
    observedEffort: "high",
    observedPermissionMode: "auto",
    observedUltracode: "off",
    turnStatus: "blocked",
  }, now);
  const prior = launched.assignments[0];
  prior.worktree = checkout.path;
  prior.worktreeDigest = digest;
  prior.continuation = {
    id: "def456",
    coordinatorGeneration: 1,
    intendedAt: now,
    priorTurnStatus: "blocked",
    priorPrompted: false,
    askObstacle: false,
    launch: {
      tool: "claude-code",
      state: "delivering",
      worktree: checkout.path,
      worktreeDigest: digest,
      promptDigest: digest,
      updatedAt: now,
    },
    outcome: {
      status: "uncertain",
      attempted: true,
      recordedAt: now,
      observedPermissionMode: "auto",
      exitCode: 1,
      reason: "terminal rejection",
    },
  };
  const sources = {
    turn: () =>
      Promise.resolve({
        messages: [],
        evidence: {
          session,
          event: "end",
          digest,
          quota: { window: "five_hour" },
          refusals: [],
          noReply: true,
        },
      }),
    checkout: () => Promise.resolve(checkout),
  };
  assertEquals(await settleInterruption(launched, prior, {}, now, sources), undefined);
  prior.continuation.external = {
    sessionId: session,
    coordinatorSessionId: SESSION_A,
    transcriptPath: "/test",
    prefixLength: 100,
    prefixDigest: digest,
    priorTurn: "previous",
    worktreeDigest: digest,
    promptDigest: digest,
  };
  assertEquals(
    await settleInterruption(launched, prior, {}, now, {
      ...sources,
      checkout: () => Promise.resolve({ ...checkout, digest: checkout.remote }),
    }),
    undefined,
  );
  const next = await settleInterruption(launched, prior, {}, now, sources);
  assert(next);
  const after = parseRunRecord(next, id).assignments[0];
  assertEquals(after.worker, prior.worker);
  assertEquals(after.continuation?.outcome?.observableChange, false);
  assertEquals(after.continuation?.outcome?.status, "observed");
  assertEquals(next.usageLimits?.length, 1);
  assertEquals(await settleInterruption(next, after, {}, now, sources), undefined);
});

Deno.test("observing a missing Claude conversation twice reports a hold and preserves the claim", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    const director = fixture.options(SESSION_A);
    const fresh = await startRun(EPIC_SCOPE, director);
    const run = uncertain(fresh);
    await saveRecord(run, director);
    const before = await readRun(run.runId, director);
    for (let i = 0; i < 2; i++) {
      const result = await directorCommand(["observe-workers", run.runId], { director }) as {
        checks: { interruptionHold?: string }[];
        pendingQuestions: unknown[];
      };
      assert(result.checks[0].interruptionHold);
      assertEquals(result.pendingQuestions, []);
      assertEquals(await readRun(run.runId, director), before);
    }
  }));

import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { UncertainAuthorship } from "../hooks/lib/agent_messages.ts";
import { directorCommand } from "../scripts/director.ts";
import { type Endpoint, labelled } from "../src/agent-message/record.ts";
import { readConversation } from "../src/director/human_messages.ts";
import { verifyCoordinator } from "../src/director/identity.ts";
import { neonExclusion } from "../src/director/neon_exclusion.ts";
import { readDirectorInvocation } from "../src/director/invocation.ts";
import {
  attestOperatorAvailability,
  attestOperatorLimit,
  challengeOperatorLimit,
  inspectOperatorCapacity,
} from "../src/director/operator_capacity.ts";
import { resumeRun, startRun } from "../src/director/run.ts";
import { toolCapacity } from "../src/director/tool_capacity.ts";
import { AgyCoordinator } from "./support/agy_coordinator_fixture.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("takeover after delivery coverage advances expires the previous coordinator's positive report", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start();
    const old = claude.options();
    const run = await startRun(EPIC_SCOPE, old);
    await claude.say("Claude Code is available.");
    await claude.call();
    const report = await challengeOperatorLimit(run.runId, "claude-code", old);
    await attestOperatorAvailability(
      run.runId,
      "claude-code",
      report.digest,
      true,
      old,
      () => Promise.resolve({ status: "unknown" }),
    );
    assertEquals(
      (await inspectOperatorCapacity(run.runId, "claude-code", old)).status,
      "available",
    );

    const reportedAt = Date.parse(report.observedAt);
    const later = new Date(reportedAt + 5 * 24 * 60 * 60_000);
    await fx.session(SESSION_B, { at: later });
    await fx.invocation(SESSION_B, `resume ${run.runId}`, later);
    const options = fx.options(SESSION_B, { now: () => later });
    await Deno.writeTextFile(
      join(fx.root, "home", ".claude", "state", "agent-messages", "sent.jsonl"),
      JSON.stringify({ coverageStart: reportedAt + 2 * 24 * 60 * 60_000 }) + "\n",
      { mode: 0o600 },
    );
    assertEquals((await resumeRun(run.runId, options)).kind, "resumed");
    const state = await inspectOperatorCapacity(run.runId, "claude-code", options);
    assertEquals([state.status, state.expired, state.invalid], ["unknown", true, undefined]);
    for (const provider of ["available", "unknown", "exhausted"] as const) {
      assertEquals(
        await toolCapacity(run.runId, "claude-code", options, {
          provider: () => Promise.resolve({ status: provider }),
        }),
        provider,
      );
    }
    const plan = await directorCommand(["challenge-plan", run.runId], {
      director: options,
      discover: discoverWithLabels(["Terra"]),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: async (id, opts) => ({
          codex: { status: "available", remaining: [0.9, 0.9] },
          "claude-code": {
            status: await toolCapacity(id, "claude-code", opts, {
              provider: () => Promise.resolve({ status: "unknown" }),
            }),
            remaining: [],
          },
          "agy-gemini": { status: "unknown", remaining: [] },
          "agy-claude-gpt": { status: "unknown", remaining: [] },
        }),
      },
    }) as { digest: string };
    assert(plan.digest);
    // A separate uncertainty in the current coordinator's invocation still fails closed.
    await Deno.writeTextFile(
      join(fx.root, "home", ".claude", "state", "agent-messages", "sent.jsonl"),
      JSON.stringify({ coverageStart: later.getTime() + 1 }) + "\n",
      { mode: 0o600 },
    );
    await assertRejects(
      () => inspectOperatorCapacity(run.runId, "claude-code", options),
      UncertainAuthorship,
    );
  }));

Deno.test("expired coverage cannot authorize a Gemini exclusion from a prior coordinator", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start();
    const run = await startRun(EPIC_SCOPE, claude.options());
    await claude.say("Do not use Gemini.");
    const later = new Date(Date.now() + 5 * 86400000);
    await fx.session(SESSION_B, { at: later });
    await fx.invocation(SESSION_B, `resume ${run.runId}`, later);
    const options = fx.options(SESSION_B, { now: () => later });
    await Deno.writeTextFile(
      join(fx.root, "home", ".claude", "state", "agent-messages", "sent.jsonl"),
      JSON.stringify({ coverageStart: later.getTime() - 86400000 }) + "\n",
      { mode: 0o600 },
    );
    const resumed = await resumeRun(run.runId, options);
    assert(resumed.kind === "resumed");
    const check = () => neonExclusion(resumed.record, options);
    await assertRejects(
      check,
      UncertainAuthorship,
      'Send "Do not use Gemini." or "Use Gemini again."',
    );
    await fx.human(SESSION_B, 'Was the instruction "Use Gemini again."?', later);
    await assertRejects(check, UncertainAuthorship);
    await fx.human(SESSION_B, "Use Gemini again.", later);
    assertEquals(await check(), undefined);
    const altered = structuredClone(resumed.record);
    altered.previousCoordinators[0].invocation!.digest = "0".repeat(64);
    await assertRejects(() => neonExclusion(altered, options), UncertainAuthorship);
  }));

Deno.test("expired coverage on an earlier Antigravity coordinator leaves planning unblocked unless Gemini or Neon was mentioned", async () => {
  for (const mention of [false, true]) {
    await withDirectorFixture(async (fx) => {
      const agyId = "11111111-1111-4111-8111-111111111111";
      const agy = new AgyCoordinator(fx, agyId);
      await agy.say("/director work on epic 2352");
      const run = await startRun(EPIC_SCOPE, agy.options());
      if (mention) await agy.say("Do not use Gemini.");
      const later = new Date(Date.now() + 5 * 86400000);
      await fx.session(SESSION_B, { at: later });
      await fx.invocation(SESSION_B, `resume ${run.runId}`, later);
      const options = fx.options(SESSION_B, { now: () => later });
      await Deno.writeTextFile(
        join(fx.root, "home", ".claude", "state", "agent-messages", "sent.jsonl"),
        JSON.stringify({ coverageStart: later.getTime() - 86400000 }) + "\n",
        { mode: 0o600 },
      );
      const resumed = await resumeRun(run.runId, options);
      assert(resumed.kind === "resumed");
      if (mention) {
        await assertRejects(() => neonExclusion(resumed.record, options), UncertainAuthorship);
        await fx.human(SESSION_B, "Do not use Gemini.", later);
        assert((await neonExclusion(resumed.record, options))?.provider);
      } else {
        assertEquals(await neonExclusion(resumed.record, options), undefined);
      }
    });
  }
});

Deno.test("an earlier owner's unverified delivery holds neonExclusion only when the conversation mentions Gemini or Neon", async () => {
  for (const mention of [false, true]) {
    await withDirectorFixture(async (fx) => {
      const claude = new ClaudeSession(fx, SESSION_A);
      await claude.start();
      const run = await startRun(EPIC_SCOPE, claude.options());
      const body = "please check the build status right now";
      const deliveryAt = Date.now() - 1000;
      await claude.say(body);
      if (mention) await claude.say("Do not use Gemini.");
      const from: Endpoint = {
        tool: "codex",
        session: SESSION_B,
        server: 1,
        pane: 1,
        tab: 1,
        pid: 100,
        start: "1",
        tty: "/dev/pts/1",
      };
      const to: Endpoint = {
        tool: "claude",
        session: SESSION_A,
        server: 1,
        pane: 2,
        tab: 2,
        pid: 200,
        start: "1",
        tty: "/dev/pts/2",
      };
      const later = new Date(Date.now() + 60_000);
      await fx.session(SESSION_B, { at: later });
      await fx.invocation(SESSION_B, `resume ${run.runId}`, later);
      const options = fx.options(SESSION_B, { now: () => later });
      const ledgerPath = join(fx.root, "home", ".claude", "state", "agent-messages", "sent.jsonl");
      await Deno.writeTextFile(
        ledgerPath,
        [
          JSON.stringify({ coverageStart: 0 }),
          JSON.stringify({
            id: "d1",
            from,
            to,
            text: labelled(from, body),
            boundary: { count: 0, digest: "0".repeat(64) },
            typing: deliveryAt,
            enter: deliveryAt,
            outcome: "typed, not entered",
          }),
        ].join("\n") + "\n",
        { mode: 0o600 },
      );
      const resumed = await resumeRun(run.runId, options);
      assert(resumed.kind === "resumed");
      if (mention) {
        await assertRejects(
          () => neonExclusion(resumed.record, options),
          UncertainAuthorship,
          "Cannot verify a unique delivery and original entry",
        );
        await fx.human(SESSION_B, "Use Gemini again.", later);
        assertEquals(await neonExclusion(resumed.record, options), undefined);
      } else {
        assertEquals(await neonExclusion(resumed.record, options), undefined);
      }
    });
  }
});

Deno.test("a dated exhaustion report still requires original attribution after takeover", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start();
    const old = claude.options();
    const run = await startRun(EPIC_SCOPE, old);
    await claude.say("Claude Code is exhausted until tomorrow.");
    await claude.call();
    const report = await challengeOperatorLimit(run.runId, "claude-code", old);
    const at = Date.parse(report.observedAt);
    await attestOperatorLimit(run.runId, "claude-code", report.digest, true, old, {
      resetAt: new Date(at + 24 * 60 * 60_000).toISOString(),
      timeZone: "UTC",
    });
    const later = new Date(at + 60 * 60_000);
    await fx.session(SESSION_B, { at: later });
    await fx.invocation(SESSION_B, `resume ${run.runId}`, later);
    const options = fx.options(SESSION_B, { now: () => later });
    await Deno.writeTextFile(
      join(fx.root, "home", ".claude", "state", "agent-messages", "sent.jsonl"),
      JSON.stringify({ coverageStart: at + 1 }) + "\n",
      { mode: 0o600 },
    );
    assertEquals((await resumeRun(run.runId, options)).kind, "resumed");
    await assertRejects(
      () => inspectOperatorCapacity(run.runId, "claude-code", options),
      UncertainAuthorship,
    );
  }));

Deno.test("current positive reports retain attribution checks", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start();
    const options = claude.options();
    const run = await startRun(EPIC_SCOPE, options);
    await claude.say("Claude Code is available.");
    await claude.call();
    const report = await challengeOperatorLimit(run.runId, "claude-code", options);
    await attestOperatorAvailability(
      run.runId,
      "claude-code",
      report.digest,
      true,
      options,
      () => Promise.resolve({ status: "unknown" }),
    );
    const invocation = await readDirectorInvocation(await verifyCoordinator(options), options);
    await Deno.writeTextFile(
      join(fx.root, "home", ".claude", "state", "agent-messages", "sent.jsonl"),
      JSON.stringify({ coverageStart: Date.parse(report.observedAt) + 1 }) + "\n",
      { mode: 0o600 },
    );
    await assertRejects(
      () =>
        inspectOperatorCapacity(run.runId, "claude-code", {
          ...options,
          readInvocation: () => Promise.resolve(invocation),
        }),
      UncertainAuthorship,
    );
  }));

Deno.test("availability expiring during report verification cannot grant capacity", () =>
  withDirectorFixture(async (fx) => {
    const at = new Date("2026-12-24T15:00:00.000Z");
    await fx.session(SESSION_A, { at });
    const initial = fx.options(SESSION_A, { now: () => at });
    const run = await startRun(EPIC_SCOPE, initial);
    await fx.human(SESSION_A, "Claude Code is available.", at);
    const report = await challengeOperatorLimit(run.runId, "claude-code", initial);
    await attestOperatorAvailability(
      run.runId,
      "claude-code",
      report.digest,
      true,
      initial,
      () => Promise.resolve({ status: "unknown" }),
    );
    const invocation = await readDirectorInvocation(await verifyCoordinator(initial), initial);
    for (const [afterRead, expected] of [[300_000, "available"], [301_000, "unknown"]] as const) {
      let now = at.getTime() + 299_000;
      let reads = 0;
      const options = fx.options(SESSION_A, {
        now: () => new Date(now),
        readInvocation: () => Promise.resolve(invocation),
        readConversation: async (session, opts) => {
          const messages = await readConversation(session, opts);
          reads++;
          now = at.getTime() + afterRead;
          return messages;
        },
      });
      assertEquals(
        await toolCapacity(run.runId, "claude-code", options, {
          provider: () => Promise.resolve({ status: "unknown" }),
        }),
        expected,
      );
      assertEquals(reads, 1);
    }
  }));

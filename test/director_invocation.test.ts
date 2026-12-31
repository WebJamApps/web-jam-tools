import { join } from "@std/path";
import { publishAgyIdentity } from "../hooks/lib/agy_identity.ts";
import { checkIn, emptyHistory, json, linkDelivery, offer } from "./fixtures/agent_messages.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { replay } from "./support/director_delivery_fixture.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  claimAssignment,
  recordAnswer,
  recordQuestion,
  resumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { readHumanMessages } from "../src/director/human_messages.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import { listRuns } from "../src/director/store.ts";
import {
  EPIC_SCOPE,
  FIXTURE_ROSTER,
  SESSION_A,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import {
  invocationDigest,
  invocationMatchesScope,
  verifyListRequest,
} from "../src/director/invocation.ts";

Deno.test("repository PR invocation binds both mode and repository", () => {
  const scope = { kind: "prs" as const, repository: "WebJamApps/web-jam-tools", goal: "PRs" };
  assertEquals(invocationMatchesScope("prs web-jam-tools", scope), true);
  assertEquals(invocationMatchesScope("prs WebJamApps/web-jam-tools", scope), true);
  assertEquals(invocationMatchesScope("prs other", scope), false);
  assertEquals(invocationMatchesScope("urgent issues web-jam-tools", scope), false);
  assertEquals(invocationMatchesScope("prs web-jam-tools", URGENT_SCOPE), false);
});

Deno.test("clear scope contradictions refuse while descriptive Epic requests stay available", () => {
  assertEquals(invocationMatchesScope("urgent issues web-jam-back", EPIC_SCOPE), false);
  assertEquals(invocationMatchesScope("urgent issues web-jam-tools", URGENT_SCOPE), false);
  assertEquals(invocationMatchesScope("urgent issues web-jam-back", URGENT_SCOPE), true);
  assertEquals(invocationMatchesScope("urgent issues web-jam-back label:bug", URGENT_SCOPE), false);
  assertEquals(
    invocationMatchesScope(
      "urgent issues https://github.com/WebJamApps/web-jam-back/issues?q=is%3Aissue",
      URGENT_SCOPE,
    ),
    false,
  );
  const filtered =
    "https://github.com/WebJamApps/web-jam-back/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra";
  assertEquals(invocationMatchesScope(filtered, URGENT_SCOPE), false);
  assertEquals(invocationMatchesScope(filtered, EPIC_SCOPE), false);
  assertEquals(invocationMatchesScope("epic #99", EPIC_SCOPE), false);
  assertEquals(invocationMatchesScope("epic 99", EPIC_SCOPE), false);
  assertEquals(invocationMatchesScope("epic #2352", EPIC_SCOPE), true);
  assertEquals(
    invocationMatchesScope("epic https://github.com/WebJamApps/web-jam-back/issues/99", EPIC_SCOPE),
    false,
  );
  assertEquals(
    invocationMatchesScope(
      "epic https://github.com/WebJamApps/web-jam-tools/issues/99",
      EPIC_SCOPE,
    ),
    false,
  );
  assertEquals(
    invocationMatchesScope(
      "epic https://github.com/WebJamApps/web-jam-tools/issues/2352",
      EPIC_SCOPE,
    ),
    true,
  );
  assertEquals(
    invocationMatchesScope("work on epic WebJamApps/web-jam-tools#2353", EPIC_SCOPE),
    false,
  );
  assertEquals(
    invocationMatchesScope("work on epic WebJamApps/web-jam-tools#2352", EPIC_SCOPE),
    true,
  );
  assertEquals(
    invocationMatchesScope(
      "work on that epic for the design-issue skill i cannot remember the number",
      EPIC_SCOPE,
    ),
    true,
  );
});

Deno.test("a direct urgent request cannot create an unrelated Epic run", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-back");
    await assertRejects(
      () => startRun(EPIC_SCOPE, fx.options(SESSION_A)),
      Error,
      "contradicts this run",
    );
    for (
      const [args, reason] of [
        ["epic #99", "names Epic 99"],
        [
          "epic https://github.com/WebJamApps/web-jam-back/issues/99",
          "names WebJamApps/web-jam-back",
        ],
      ]
    ) {
      await fx.invocation(SESSION_A, args);
      await assertRejects(
        () => startRun(EPIC_SCOPE, fx.options(SESSION_A)),
        Error,
        reason,
      );
    }
    await fx.invocation(
      SESSION_A,
      "work on that epic for the design-issue skill i cannot remember the number",
    );
    assertEquals((await startRun(EPIC_SCOPE, fx.options(SESSION_A))).scope, EPIC_SCOPE);
  }));

Deno.test("each human invocation owns one immutable run and a later call cannot reuse it", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const epic = await startRun(EPIC_SCOPE, fx.options(SESSION_A));
    assert(epic.coordinator.invocation?.messageId);
    await assertRejects(
      () => startRun(URGENT_SCOPE, fx.options(SESSION_A)),
      Error,
      "scope contradicts",
    );
    await fx.invocation(SESSION_A, "work on urgent issues");
    const urgent = await startRun(URGENT_SCOPE, fx.options(SESSION_A));
    assert(urgent.coordinator.invocation?.messageId !== epic.coordinator.invocation?.messageId);
    await assertRejects(
      () => updateRun(epic.runId, (record) => record, fx.options(SESSION_A)),
      Error,
      "does not own this run",
    );
    await assertRejects(
      () => resumeRun(epic.runId, fx.options(SESSION_A)),
      Error,
      "explicitly resume",
    );
    await fx.invocation(SESSION_A, `resume ${epic.runId}`);
    const resumed = await resumeRun(epic.runId, fx.options(SESSION_A));
    assert(resumed.kind === "resumed");
    assertEquals(resumed.record.coordinator.generation, 2);
    await fx.human(SESSION_A, "Please stop this run");
    await assertRejects(
      () =>
        claimAssignment(epic.runId, {
          repository: EPIC_SCOPE.repository,
          number: 123,
          skill: "fix-pr",
          worker: { tool: "codex", model: "gpt-6.1-terra" },
        }, fx.options(SESSION_A)),
      Error,
      "cancelled",
    );
    await fx.invocation(SESSION_A, `resume ${epic.runId}`);
    assertEquals((await resumeRun(epic.runId, fx.options(SESSION_A))).kind, "resumed");
  }));

for (const tool of ["codex", "claude"] as const) {
  Deno.test(
    tool + " a linked invocation is never human and a later answer cannot supply it",
    () =>
      withDirectorFixture(async (fx) => {
        const claude = tool === "claude" ? new ClaudeSession(fx, SESSION_A) : null;
        if (claude) await claude.start();
        else await fx.session(SESSION_A);
        const options = claude?.options() ?? fx.options(SESSION_A);
        const path = claude?.path ?? fx.sessionPath(SESSION_A);
        const text = (claude ? "/" : "$") + "director work on the Director epic";
        const link = linkDelivery(tool, SESSION_A, path, text);
        const history = emptyHistory(fx.root + "/home");
        Deno.writeTextFileSync(history, json(link), { append: true });
        if (claude) await claude.sayMidTurn("1");
        else await fx.human(SESSION_A, "1");
        await assertRejects(() => startRun(EPIC_SCOPE, options), Error, "invocation is missing");
      }),
  );
  Deno.test(
    tool + " another answer cannot dismiss a possible stop mixed with a check-in",
    () =>
      withDirectorFixture(async (fx) => {
        const f = await replay(fx, tool);
        await f.authorize();
        await f.deliver(checkIn, "Cancel the override " + checkIn);
        f.at(offer + 61000);
        await f.say("1", offer + 61000);
        await assertRejects(f.challenge, Error, "Restate the instruction separately");
      }),
  );
}

Deno.test("Antigravity Neon accepts /director and /webjam-tasks:director, honors first message without conversationId, and refuses invalid evidence before any write", () =>
  withDirectorFixture(async (fx) => {
    const home = join(fx.root, "home");
    const agyDir = join(home, ".gemini", "antigravity-cli");
    const brainRoot = join(agyDir, "brain");
    const identityDir = join(fx.root, "agy-identities");
    const historyPath = join(agyDir, "history.jsonl");
    const command = "deno task director start-epic WebJamApps/web-jam-tools 2352";
    const baseMs = Date.parse("2026-12-31T10:00:00.000Z");

    const setupConv = async (
      convId: string,
      promptText: string,
      opts: {
        omitHistoryId?: boolean;
        omitFromHistory?: boolean;
        model?: string;
        includeDelivery?: boolean;
      } = {},
    ) => {
      const logs = join(brainRoot, convId, ".system_generated", "logs");
      await Deno.mkdir(logs, { recursive: true });
      const transcriptPath = join(logs, "transcript_full.jsonl");
      const model = opts.model ?? "gemini-4-neon-high";
      await Deno.writeTextFile(
        transcriptPath,
        [
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: new Date(baseMs).toISOString(),
            content: `<USER_REQUEST>\n${promptText}\n</USER_REQUEST>`,
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model,
            created_at: new Date(baseMs + 5_000).toISOString(),
            tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
          },
        ].map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
      if (!opts.omitFromHistory) {
        const entry = opts.omitHistoryId
          ? { display: promptText, timestamp: baseMs + 500, workspace: home }
          : {
            display: promptText,
            timestamp: baseMs + 500,
            workspace: home,
            conversationId: convId,
          };
        await Deno.writeTextFile(historyPath, JSON.stringify(entry) + "\n", { append: true });
      }
      if (opts.includeDelivery) {
        const sent = emptyHistory(home);
        await Deno.writeTextFile(
          sent,
          json(linkDelivery("agy", convId, transcriptPath, promptText)),
          { append: true },
        );
      }
      const expectedUid = (await Deno.stat(fx.root)).uid!;
      const published = await publishAgyIdentity(
        { conversationId: convId, modelName: model, transcriptPath },
        { identityDir, expectedUid, now: () => new Date(baseMs + 6_000) },
      );
      assertEquals(published.ok, true);
      const vars: Record<string, string | undefined> = {
        HOME: home,
        AGY_CONVERSATION_ID: convId,
        AGY_MODEL_NAME: model,
        AGY_TRANSCRIPT_PATH: transcriptPath,
      };
      return {
        transcriptPath,
        options: {
          env: (name: string) => vars[name],
          stateDir: fx.stateDir,
          identityDir,
          now: () => new Date(baseMs + 6_000),
          readRoster: () => Promise.resolve(FIXTURE_ROSTER),
          readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
          readAgyCallShells: () =>
            Promise.resolve([{ launchedAt: baseMs + 6_000, args: `/bin/bash -c ${command} ` }]),
        },
      };
    };

    // Denied before any write: missing history.jsonl, malformed JSON in history.jsonl,
    // script-launched prompt (empty history.jsonl), duplicate prompts 2s apart with one history row,
    // injected agent message, wrong model, bad prefix.
    const scriptConv = await setupConv("conv-script", "/director work on epic 2352", {
      omitFromHistory: true,
    });
    const missingHistErr = await assertRejects(
      () => startRun(EPIC_SCOPE, scriptConv.options),
      Error,
      "Check 3 (typed history) failed",
    );
    assertEquals((missingHistErr as Error).message.includes("cannot be read"), true);
    assertEquals((missingHistErr as Error).message.includes(historyPath), true);
    assertEquals(
      (missingHistErr as Error).message.includes("type the request again as its own message"),
      true,
    );
    assertEquals(await listRuns({ stateDir: fx.stateDir }), []);

    await Deno.writeTextFile(historyPath, "{malformed-json\n");
    const malformedErr = await assertRejects(
      () => startRun(EPIC_SCOPE, scriptConv.options),
      Error,
      "Check 3 (typed history) failed",
    );
    assertEquals((malformedErr as Error).message.includes("unreadable"), true);
    assertEquals(
      (malformedErr as Error).message.includes("type the request again as its own message"),
      true,
    );
    assertEquals(await listRuns({ stateDir: fx.stateDir }), []);

    await Deno.writeTextFile(historyPath, "");
    const emptyErr = await assertRejects(
      () => startRun(EPIC_SCOPE, scriptConv.options),
      Error,
      "Check 3 (typed history) failed",
    );
    assertEquals(
      (emptyErr as Error).message.includes("type the request again as its own message"),
      true,
    );
    assertEquals(await listRuns({ stateDir: fx.stateDir }), []);

    // Two identical prompts 2 seconds apart with one history entry refuse ambiguity before any write.
    const dupConv = await setupConv("conv-dup-steps", "/director work on epic 2352");
    await Deno.writeTextFile(
      dupConv.transcriptPath,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(baseMs).toISOString(),
          content: "<USER_REQUEST>\n/director work on epic 2352\n</USER_REQUEST>",
        },
        {
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(baseMs + 2_000).toISOString(),
          content: "<USER_REQUEST>\n/director work on epic 2352\n</USER_REQUEST>",
        },
        {
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(baseMs + 5_000).toISOString(),
          tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await assertRejects(
      () => startRun(EPIC_SCOPE, dupConv.options),
      Error,
      "Check 3 (typed history) failed",
    );
    assertEquals(await listRuns({ stateDir: fx.stateDir }), []);

    const injectedConv = await setupConv(
      "conv-injected",
      "/director work on epic 2352",
      { includeDelivery: true },
    );
    await assertRejects(() => startRun(EPIC_SCOPE, injectedConv.options), Error, "missing");
    assertEquals(await listRuns({ stateDir: fx.stateDir }), []);

    const wrongModelConv = await setupConv("conv-helium", "/director work on epic 2352", {
      model: "gemini-helium-high",
    });
    await assertRejects(() => startRun(EPIC_SCOPE, wrongModelConv.options), Error, "only Neon");
    assertEquals(await listRuns({ stateDir: fx.stateDir }), []);

    const dollarConv = await setupConv("conv-dollar", "$director work on epic 2352");
    await assertRejects(() => startRun(EPIC_SCOPE, dollarConv.options), Error, "missing");
    assertEquals(await listRuns({ stateDir: fx.stateDir }), []);

    // Permitted: first message without conversationId using `/webjam-tasks:director`.
    const pluginConv = await setupConv(
      "conv-plugin-first",
      "/webjam-tasks:director work on epic 2352",
      { omitHistoryId: true },
    );
    const run = await startRun(EPIC_SCOPE, pluginConv.options);
    assertEquals(run.coordinator.tool, "agy");
    assertEquals(run.coordinator.sessionId, "conv-plugin-first");
    assertEquals(run.coordinator.author, "agy — Gemini Neon");

    // Permitted: `/director` starts a second scope (Urgent) cleanly.
    const directConv = await setupConv(
      "conv-direct",
      "/director urgent issues web-jam-back",
    );
    const urgent = await startRun(URGENT_SCOPE, directConv.options);
    assertEquals(urgent.coordinator.tool, "agy");
    assertEquals(urgent.coordinator.sessionId, "conv-direct");

    // Recovery after earlier ambiguity: two `1` replies a second apart followed by a uniquely
    // matched `/director` at +20s starts the run while keeping both original `1` turns refused as
    // answers.
    const convRecoverOnes = "conv-recover-ones";
    const recoverCmd = "/director prs web-jam-tools";
    const recoverLogs = join(brainRoot, convRecoverOnes, ".system_generated", "logs");
    await Deno.mkdir(recoverLogs, { recursive: true });
    const recoverTranscript = join(recoverLogs, "transcript_full.jsonl");
    const recoverBase = baseMs + 60_000;
    const prQuestion = "Choose an option:\n1. Proceed";
    await Deno.writeTextFile(
      recoverTranscript,
      [
        {
          step_index: 0,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(recoverBase - 2_000).toISOString(),
          content: prQuestion,
        },
        {
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(recoverBase).toISOString(),
          content: "<USER_REQUEST>\n1\n</USER_REQUEST>",
        },
        {
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(recoverBase + 1_000).toISOString(),
          content: "<USER_REQUEST>\n1\n</USER_REQUEST>",
        },
        {
          step_index: 3,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(recoverBase + 20_000).toISOString(),
          content: `<USER_REQUEST>\n${recoverCmd}\n</USER_REQUEST>`,
        },
        {
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(recoverBase + 25_000).toISOString(),
          content: prQuestion,
          tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      historyPath,
      [
        {
          display: "1",
          timestamp: recoverBase + 200,
          workspace: home,
          conversationId: convRecoverOnes,
        },
        {
          display: "1",
          timestamp: recoverBase + 1_200,
          workspace: home,
          conversationId: convRecoverOnes,
        },
        {
          display: recoverCmd,
          timestamp: recoverBase + 20_200,
          workspace: home,
          conversationId: convRecoverOnes,
        },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      { append: true },
    );
    const expectedUid = (await Deno.stat(fx.root)).uid!;
    assertEquals(
      (await publishAgyIdentity(
        {
          conversationId: convRecoverOnes,
          modelName: "gemini-4-neon-high",
          transcriptPath: recoverTranscript,
        },
        { identityDir, expectedUid, now: () => new Date(recoverBase + 26_000) },
      )).ok,
      true,
    );
    const recoverVars: Record<string, string | undefined> = {
      HOME: home,
      AGY_CONVERSATION_ID: convRecoverOnes,
      AGY_MODEL_NAME: "gemini-4-neon-high",
      AGY_TRANSCRIPT_PATH: recoverTranscript,
    };
    const recoverOptions = {
      env: (name: string) => recoverVars[name],
      stateDir: fx.stateDir,
      identityDir,
      now: () => new Date(recoverBase + 26_000),
      readRoster: () => Promise.resolve(FIXTURE_ROSTER),
      readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
      readAgyCallShells: () =>
        Promise.resolve([{ launchedAt: recoverBase + 26_000, args: `/bin/bash -c ${command} ` }]),
    };
    const prsScope = {
      kind: "prs" as const,
      repository: "WebJamApps/web-jam-tools",
      goal: "Review PRs",
    };
    const recoveredRun = await startRun(prsScope, recoverOptions);
    assertEquals(recoveredRun.coordinator.invocation?.messageId, "3");
    await recordQuestion(
      recoveredRun.runId,
      {
        id: "q-ambig",
        text: prQuestion,
        holds: "run",
        pullRequest: null,
        from: "coordinator",
        askedAt: new Date(recoverBase - 2_000).toISOString(),
      },
      recoverOptions,
    );
    // Neither original ambiguous `1` turn can answer the question.
    for (const ambigStep of ["1", "2"]) {
      await assertRejects(
        () => recordAnswer(recoveredRun.runId, "q-ambig", ambigStep, recoverOptions),
        DirectorRefusal,
        "cannot be verified",
      );
    }

    // Retyping an ambiguous `/director` command at +20s recovers, while any saved request pointing
    // to the original ambiguous command steps remains refused.
    const retypeCmd = "/director prs web-jam-back";
    const retypeBase = baseMs + 120_000;
    const convRetype = "conv-retype-cmd";
    const retypeLogs = join(brainRoot, convRetype, ".system_generated", "logs");
    await Deno.mkdir(retypeLogs, { recursive: true });
    const retypeTranscript = join(retypeLogs, "transcript_full.jsonl");
    await Deno.writeTextFile(
      retypeTranscript,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(retypeBase).toISOString(),
          content: `<USER_REQUEST>\n${retypeCmd}\n</USER_REQUEST>`,
        },
        {
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(retypeBase + 2_000).toISOString(),
          content: `<USER_REQUEST>\n${retypeCmd}\n</USER_REQUEST>`,
        },
        {
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(retypeBase + 20_000).toISOString(),
          content: `<USER_REQUEST>\n${retypeCmd}\n</USER_REQUEST>`,
        },
        {
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(retypeBase + 25_000).toISOString(),
          tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      historyPath,
      [
        {
          display: retypeCmd,
          timestamp: retypeBase + 200,
          workspace: home,
          conversationId: convRetype,
        },
        {
          display: retypeCmd,
          timestamp: retypeBase + 20_200,
          workspace: home,
          conversationId: convRetype,
        },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      { append: true },
    );
    assertEquals(
      (await publishAgyIdentity(
        {
          conversationId: convRetype,
          modelName: "gemini-4-neon-high",
          transcriptPath: retypeTranscript,
        },
        { identityDir, expectedUid, now: () => new Date(retypeBase + 26_000) },
      )).ok,
      true,
    );
    const retypeVars: Record<string, string | undefined> = {
      HOME: home,
      AGY_CONVERSATION_ID: convRetype,
      AGY_MODEL_NAME: "gemini-4-neon-high",
      AGY_TRANSCRIPT_PATH: retypeTranscript,
    };
    const retypeOptions = {
      env: (name: string) => retypeVars[name],
      stateDir: fx.stateDir,
      identityDir,
      now: () => new Date(retypeBase + 26_000),
      readRoster: () => Promise.resolve(FIXTURE_ROSTER),
      readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
      readAgyCallShells: () =>
        Promise.resolve([{ launchedAt: retypeBase + 26_000, args: `/bin/bash -c ${command} ` }]),
    };
    const retriedBackRun = await startRun(
      { kind: "prs", repository: "WebJamApps/web-jam-back", goal: "Retried PRs" },
      retypeOptions,
    );
    assertEquals(retriedBackRun.coordinator.invocation?.messageId, "2");
    const savedDigest = await invocationDigest(retypeCmd);
    for (const [stepId, ts] of [["0", retypeBase], ["1", retypeBase + 2_000]] as const) {
      const forged = {
        ...retriedBackRun,
        coordinator: {
          ...retriedBackRun.coordinator,
          invocation: {
            messageId: stepId,
            timestamp: new Date(ts).toISOString(),
            digest: savedDigest,
          },
        },
      };
      await assertRejects(
        () =>
          verifyListRequest(
            forged,
            (owner) =>
              readHumanMessages(
                { tool: owner.tool ?? "agy", sessionId: owner.sessionId },
                { env: retypeOptions.env },
              ),
          ),
        Error,
        "missing from its session",
      );
    }
  }));

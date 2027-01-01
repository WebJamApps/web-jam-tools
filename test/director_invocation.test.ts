import { join } from "@std/path";
import { publishAgyIdentity } from "../hooks/lib/agy_identity.ts";
import { checkIn, emptyHistory, json, linkDelivery, offer } from "./fixtures/agent_messages.ts";
import { AgyCoordinator } from "./support/agy_coordinator_fixture.ts";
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

Deno.test("an unreadable Neon check names itself and its cause, asks for the request again and changes no run", () =>
  withDirectorFixture(async (fx) => {
    const session = new AgyCoordinator(fx, "conv-neon-unreadable");
    const scope = { kind: "prs" as const, repository: "WebJamApps/web-jam-tools", goal: "PRs" };
    await session.say("/director prs web-jam-tools");
    const { runId } = await startRun(scope, session.options());
    const state = join(fx.stateDir, "runs", runId, "state.json");
    const saved = await Deno.readTextFile(state);
    // Each request has its own words, because equal ones this close together are ambiguous.
    await session.say("/director review all PRs in web-jam-tools");

    const ledger = emptyHistory(join(fx.root, "home"));
    const broken = join(fx.stateDir, "runs", "20261231T100000Z-00000000");
    const runs = join(fx.stateDir, "runs");
    const nothing = () => Promise.resolve();
    const record = await Deno.readTextFile(session.transcriptPath);
    // Damage one of Josh's messages and keep his typed history and Neon's command intact.
    const damagedMessage = (entry: number, change: Record<string, unknown>, fields: string) => ({
      check: "Check 3 (typed history) failed",
      cause: `the user message in entry ${entry} of the Antigravity conversation record has a ` +
        `missing or invalid ${fields}`,
      damage: () =>
        Deno.writeTextFile(
          session.transcriptPath,
          record.trimEnd().split("\n").map((line, index) =>
            index === entry - 1 ? JSON.stringify({ ...JSON.parse(line), ...change }) : line
          ).join("\n") + "\n",
        ),
      repair: () => Deno.writeTextFile(session.transcriptPath, record),
    });
    const cases: Array<{
      check: string;
      cause: string;
      damage?: () => Promise<void>;
      repair?: () => Promise<void>;
      extra?: Parameters<typeof session.options>[0];
    }> = [
      {
        check: "Check 1 (match the command) failed",
        cause: "The calling process ancestry cannot be read",
        extra: { readCallerAncestry: () => Promise.reject(new Error("unreadable")) },
      },
      {
        check: "Check 2 (model) failed",
        cause: "roster is unreadable",
        extra: { readRoster: () => Promise.reject(new Error("roster is unreadable")) },
      },
      damagedMessage(3, { created_at: undefined }, "created_at"),
      damagedMessage(3, { step_index: undefined }, "step_index"),
      damagedMessage(3, { content: undefined }, "content"),
      damagedMessage(3, { created_at: "soon" }, "created_at"),
      damagedMessage(3, { step_index: -1 }, "step_index"),
      damagedMessage(3, { content: "/director" }, "content"),
      damagedMessage(
        3,
        { content: "", step_index: "2", created_at: "" },
        "content and step_index and created_at",
      ),
      // An earlier message counts too, because it can hold a stop.
      damagedMessage(1, { created_at: undefined }, "created_at"),
      {
        check: "Check 4 (messages from other agents) failed",
        cause: `Cannot tell who sent the instruction. Cannot read or verify ${ledger}`,
        damage: () => Deno.rename(ledger, `${ledger}.away`),
        repair: () => Deno.rename(`${ledger}.away`, ledger),
      },
      {
        check: "Check 5 (exclude workers and helpers) failed",
        cause: "Published run 20261231T100000Z-00000000 has no state.json",
        damage: () => Deno.mkdir(broken),
        repair: () => Deno.remove(broken),
      },
      {
        check: "Check 5 (exclude workers and helpers) failed",
        cause: "Cannot list Director runs in",
        damage: async () => {
          await Deno.rename(runs, `${runs}.away`);
          await Deno.writeTextFile(runs, "");
        },
        repair: async () => {
          await Deno.remove(runs);
          await Deno.rename(`${runs}.away`, runs);
        },
      },
    ];
    for (const { check, cause, damage = nothing, repair = nothing, extra } of cases) {
      await damage();
      const refused = await assertRejects(
        () => startRun(scope, session.options(extra)),
        DirectorRefusal,
        check,
      );
      await repair();
      assert(refused.message.includes(cause), refused.message);
      assert(
        refused.message.endsWith("once it can be read, type the request again as its own message"),
        refused.message,
      );
      assertEquals(await Deno.readTextFile(state), saved);
      assertEquals((await listRuns({ stateDir: fx.stateDir })).length, 1);
    }

    // A roster with no Neon entry, or with two, needs a correction first.
    const withoutNeon = FIXTURE_ROSTER.filter((entry) => entry !== "Gemini Neon");
    for (
      const [count, roster] of [
        [0, withoutNeon],
        [2, [...withoutNeon, "Gemini Neon", "Gemini Neon"]],
      ] as const
    ) {
      const refused = await assertRejects(
        () => startRun(scope, session.options({ readRoster: () => Promise.resolve([...roster]) })),
        DirectorRefusal,
        `Check 2 (model) failed: ${count} author roster entries stand for`,
      );
      assert(
        refused.message.endsWith(
          "once the roster is corrected, type the request again as its own message",
        ),
        refused.message,
      );
      assertEquals(await Deno.readTextFile(state), saved);
      assertEquals((await listRuns({ stateDir: fx.stateDir })).length, 1);
    }

    // One doubtful message keeps its own cause. Only a fresh request can replace it.
    await session.say("[Message from someone else] /director prs web-jam-tools");
    const doubtful = await assertRejects(
      () => startRun(scope, session.options()),
      DirectorRefusal,
      "Check 4 (messages from other agents) failed",
    );
    assert(doubtful.message.includes("Labelled message without a verified delivery"));
    assert(doubtful.message.endsWith("; type the request again as its own message"));
    assertEquals(await Deno.readTextFile(state), saved);

    // With the evidence readable again, a fresh request reaches the same run.
    await session.say(`/director resume ${runId}`);
    assertEquals((await resumeRun(runId, session.options())).kind, "resumed");
  }));

Deno.test("a stop whose type or source is damaged still prevents a start and a resume", () =>
  withDirectorFixture(async (fx) => {
    const scope = { kind: "prs" as const, repository: "WebJamApps/web-jam-tools", goal: "PRs" };
    /** Change the last message that Josh typed. His typed history and Neon's command stay intact. */
    const change = async (session: AgyCoordinator, fields: Record<string, unknown>) => {
      const rows = (await Deno.readTextFile(session.transcriptPath)).trimEnd().split("\n")
        .map((line) => JSON.parse(line));
      const index = rows.findLastIndex((row) => row.type === "USER_INPUT");
      rows[index] = { ...rows[index], ...fields };
      await Deno.writeTextFile(
        session.transcriptPath,
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
      return index + 1;
    };
    const damages: [Record<string, unknown>, string][] = [
      ...[undefined, null, "", " ", 7, ["USER_EXPLICIT"], "user_explicit", "USER"].map((
        source,
      ): [Record<string, unknown>, string] => [{ source }, "source"]),
      [{ type: "USER_INPUTS" }, "type"],
      [{ source: null, created_at: "" }, "source and created_at"],
    ];
    const refused = async (act: () => Promise<unknown>, entry: number, fields: string) => {
      const { message } = await assertRejects(
        act,
        DirectorRefusal,
        "Check 3 (typed history) failed",
      );
      assert(
        message.endsWith(
          `the user message in entry ${entry} of the Antigravity conversation record has a ` +
            `missing or invalid ${fields}; once it can be read, type the request again as its own message`,
        ),
        message,
      );
    };

    const fresh = new AgyCoordinator(fx, "conv-neon-start");
    await fresh.say("/director prs web-jam-tools");
    await fresh.say("stop");
    const intact = await Deno.readTextFile(fresh.transcriptPath);
    await assertRejects(() => startRun(scope, fresh.options()), Error);
    for (const [fields, named] of damages) {
      const entry = await change(fresh, fields);
      await refused(() => startRun(scope, fresh.options()), entry, named);
      assertEquals(await listRuns({ stateDir: fx.stateDir }), []);
      await Deno.writeTextFile(fresh.transcriptPath, intact);
    }

    const session = new AgyCoordinator(fx, "conv-neon-resume");
    await session.say("/director review all PRs in web-jam-tools");
    const { runId } = await startRun(scope, session.options());
    const state = join(fx.stateDir, "runs", runId, "state.json");
    await session.say(`/director resume ${runId}`);

    // Input that Antigravity marks as its own is no message from Josh, so it stops nothing.
    const current = await Deno.readTextFile(session.transcriptPath);
    for (const source of ["SYSTEM", "SYSTEM_SDK", "MODEL"]) {
      const rows = current.trimEnd().split("\n");
      const automated = { type: "USER_INPUT", source, status: "DONE", content: "stop" };
      rows.splice(-1, 0, JSON.stringify(automated));
      await Deno.writeTextFile(session.transcriptPath, rows.join("\n") + "\n");
      assertEquals((await resumeRun(runId, session.options())).kind, "resumed", source);
    }
    await Deno.writeTextFile(session.transcriptPath, current);

    const saved = await Deno.readTextFile(state);
    await session.say("stop");
    const stopped = await Deno.readTextFile(session.transcriptPath);
    await assertRejects(() => resumeRun(runId, session.options()), Error);
    for (const [fields, named] of damages) {
      const entry = await change(session, fields);
      await refused(() => resumeRun(runId, session.options()), entry, named);
      assertEquals(await Deno.readTextFile(state), saved);
      assertEquals((await listRuns({ stateDir: fx.stateDir })).length, 1);
      await Deno.writeTextFile(session.transcriptPath, stopped);
    }
  }));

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
        historyText?: string;
        atMs?: number;
        model?: string;
        includeDelivery?: boolean;
      } = {},
    ) => {
      const logs = join(brainRoot, convId, ".system_generated", "logs");
      await Deno.mkdir(logs, { recursive: true });
      const transcriptPath = join(logs, "transcript_full.jsonl");
      const model = opts.model ?? "gemini-4-neon-high";
      const startMs = opts.atMs ?? baseMs;
      await Deno.writeTextFile(
        transcriptPath,
        [
          {
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: new Date(startMs).toISOString(),
            content: `<USER_REQUEST>\n${promptText}\n</USER_REQUEST>`,
          },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model,
            created_at: new Date(startMs + 5_000).toISOString(),
            tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
          },
        ].map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
      if (!opts.omitFromHistory) {
        const display = opts.historyText ?? promptText;
        const entry = opts.omitHistoryId
          ? { display, timestamp: startMs + 500, workspace: home }
          : {
            display,
            timestamp: startMs + 500,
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
        { identityDir, expectedUid, now: () => new Date(startMs + 6_000) },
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
          now: () => new Date(startMs + 6_000),
          readRoster: () => Promise.resolve(FIXTURE_ROSTER),
          readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
          readAgyCallShells: () =>
            Promise.resolve([{ launchedAt: startMs + 6_000, args: `/bin/bash -c ${command} ` }]),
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

    // Permitted: first message without conversationId using `/webjam-tasks:director` in transcript
    // while typed history recorded `/director` with extra spacing around the command name.
    const pluginConv = await setupConv(
      "conv-plugin-first",
      "/webjam-tasks:director work on epic 2352",
      {
        omitHistoryId: true,
        historyText: "  /director   work on epic 2352  ",
        atMs: baseMs + 30_000,
      },
    );
    const run = await startRun(EPIC_SCOPE, pluginConv.options);
    assertEquals(run.coordinator.tool, "agy");
    assertEquals(run.coordinator.sessionId, "conv-plugin-first");
    assertEquals(run.coordinator.author, "agy — Gemini Neon");

    // Permitted: `/director` in transcript while typed history recorded `/webjam-tasks:director`.
    const directConv = await setupConv(
      "conv-direct",
      "/director urgent issues web-jam-back",
      {
        historyText: "/webjam-tasks:director urgent issues web-jam-back",
        atMs: baseMs + 40_000,
      },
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

    // End-to-end Must Fix 3 & 4: start PR run -> delayed `1` answer typed 30s before delivery ->
    // two ambiguous `1` replies 1s apart -> resume with `/director resume <run-id>` ->
    // `verifyListRequest` still finds and verifies the original start request, while both ambiguous
    // `1` replies stay rejected.
    const flowBase = baseMs + 240_000;
    const convFlow = "conv-start-ambig-resume-verify";
    const flowLogs = join(brainRoot, convFlow, ".system_generated", "logs");
    await Deno.mkdir(flowLogs, { recursive: true });
    const flowTranscript = join(flowLogs, "transcript_full.jsonl");
    const flowStartCmd = "/webjam-tasks:director prs JaMmusic";
    const flowQuestion = "Choose how to handle JaMmusic PRs:\n1. Proceed";
    const flowScope = {
      kind: "prs" as const,
      repository: "WebJamApps/JaMmusic",
      goal: "Review JaMmusic PRs",
    };
    const writeFlowTranscript = async (rows: unknown[]) => {
      await Deno.writeTextFile(
        flowTranscript,
        rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
      );
    };
    const flowOptionsAt = (atMs: number) => ({
      env: (name: string) =>
        ({
          HOME: home,
          AGY_CONVERSATION_ID: convFlow,
          AGY_MODEL_NAME: "gemini-4-neon-high",
          AGY_TRANSCRIPT_PATH: flowTranscript,
        })[name],
      stateDir: fx.stateDir,
      identityDir,
      now: () => new Date(atMs),
      readRoster: () => Promise.resolve(FIXTURE_ROSTER),
      readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
      readAgyCallShells: () =>
        Promise.resolve([{ launchedAt: atMs, args: `/bin/bash -c ${command} ` }]),
    });

    await writeFlowTranscript([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(flowBase).toISOString(),
        content: `<USER_REQUEST>\n${flowStartCmd}\n</USER_REQUEST>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        created_at: new Date(flowBase + 5_000).toISOString(),
        content: flowQuestion,
        tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
      },
    ]);
    await Deno.writeTextFile(
      historyPath,
      JSON.stringify({
        display: "/director prs JaMmusic",
        timestamp: flowBase + 300,
        workspace: home,
        conversationId: convFlow,
      }) + "\n",
      { append: true },
    );
    assertEquals(
      (await publishAgyIdentity(
        {
          conversationId: convFlow,
          modelName: "gemini-4-neon-high",
          transcriptPath: flowTranscript,
        },
        { identityDir, expectedUid, now: () => new Date(flowBase + 6_000) },
      )).ok,
      true,
    );
    const startedFlow = await startRun(flowScope, flowOptionsAt(flowBase + 6_000));
    assertEquals(startedFlow.coordinator.invocation?.messageId, "0");

    // Delayed `1` reply typed 30s before delivery answers the question cleanly.
    await recordQuestion(
      startedFlow.runId,
      {
        id: "q-delayed",
        text: flowQuestion,
        holds: "run",
        pullRequest: null,
        from: "coordinator",
        askedAt: new Date(flowBase + 5_000).toISOString(),
      },
      flowOptionsAt(flowBase + 6_000),
    );
    await writeFlowTranscript([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(flowBase).toISOString(),
        content: `<USER_REQUEST>\n${flowStartCmd}\n</USER_REQUEST>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        created_at: new Date(flowBase + 7_000).toISOString(),
        content: flowQuestion,
      },
      {
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(flowBase + 40_000).toISOString(),
        content: "<USER_REQUEST>\n1\n</USER_REQUEST>",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        created_at: new Date(flowBase + 42_000).toISOString(),
        tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
      },
    ]);
    await Deno.writeTextFile(
      historyPath,
      JSON.stringify({
        display: "1",
        timestamp: flowBase + 10_000,
        workspace: home,
        conversationId: convFlow,
      }) + "\n",
      { append: true },
    );
    const answeredDelayed = await recordAnswer(
      startedFlow.runId,
      "q-delayed",
      "2",
      flowOptionsAt(flowBase + 43_000),
    );
    assertEquals(answeredDelayed.pendingQuestions[0].answer?.reply?.messageId, "2");

    // Now two ambiguous `1` replies arrive a second apart, followed by `/director resume <run-id>`.
    await recordQuestion(
      startedFlow.runId,
      {
        id: "q-after-ambig",
        text: flowQuestion,
        holds: "run",
        pullRequest: null,
        from: "coordinator",
        askedAt: new Date(flowBase + 42_000).toISOString(),
      },
      flowOptionsAt(flowBase + 43_000),
    );
    const resumeCmd = `/director resume ${startedFlow.runId}`;
    await writeFlowTranscript([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(flowBase).toISOString(),
        content: `<USER_REQUEST>\n${flowStartCmd}\n</USER_REQUEST>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        created_at: new Date(flowBase + 7_000).toISOString(),
        content: flowQuestion,
      },
      {
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(flowBase + 40_000).toISOString(),
        content: "<USER_REQUEST>\n1\n</USER_REQUEST>",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        created_at: new Date(flowBase + 42_000).toISOString(),
        content: flowQuestion,
      },
      {
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(flowBase + 60_000).toISOString(),
        content: "<USER_REQUEST>\n1\n</USER_REQUEST>",
      },
      {
        step_index: 5,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(flowBase + 61_000).toISOString(),
        content: "<USER_REQUEST>\n1\n</USER_REQUEST>",
      },
      {
        step_index: 6,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: new Date(flowBase + 80_000).toISOString(),
        content: `<USER_REQUEST>\n${resumeCmd}\n</USER_REQUEST>`,
      },
      {
        step_index: 7,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        created_at: new Date(flowBase + 82_000).toISOString(),
        tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
      },
    ]);
    await Deno.writeTextFile(
      historyPath,
      [
        { display: "1", timestamp: flowBase + 60_200, workspace: home, conversationId: convFlow },
        { display: "1", timestamp: flowBase + 61_200, workspace: home, conversationId: convFlow },
        {
          display: resumeCmd,
          timestamp: flowBase + 80_200,
          workspace: home,
          conversationId: convFlow,
        },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      { append: true },
    );
    const resumedFlow = await resumeRun(
      startedFlow.runId,
      flowOptionsAt(flowBase + 83_000),
    );
    assertEquals(resumedFlow.kind, "resumed");
    if (resumedFlow.kind !== "resumed") throw new Error("expected resumed run");
    // Original start request (step 0) survived ambiguity recovery so verifyListRequest succeeds!
    const verifiedList = await verifyListRequest(
      resumedFlow.record,
      (owner) =>
        readHumanMessages(
          { tool: owner.tool ?? "agy", sessionId: owner.sessionId },
          { env: flowOptionsAt(flowBase + 83_000).env },
        ),
    );
    assertEquals(verifiedList.messageId, "0");
    assertEquals(verifiedList.generation, 1);
    // Both ambiguous `1` replies stay rejected as answers.
    for (const ambigStep of ["4", "5"]) {
      await assertRejects(
        () =>
          recordAnswer(
            startedFlow.runId,
            "q-after-ambig",
            ambigStep,
            flowOptionsAt(flowBase + 83_000),
          ),
        DirectorRefusal,
        "cannot be verified",
      );
    }

    // Ambiguous `stop` after a PR list start must STILL count as a stop even after a later
    // unrelated `/director` request recovers the session.
    const stopBase = baseMs + 400_000;
    const convAmbigStop = "conv-ambig-stop";
    const stopLogs = join(brainRoot, convAmbigStop, ".system_generated", "logs");
    await Deno.mkdir(stopLogs, { recursive: true });
    const stopTranscript = join(stopLogs, "transcript_full.jsonl");
    const stopPrCmd = "/director prs CollegeLutheran";
    const stopScope = {
      kind: "prs" as const,
      repository: "WebJamApps/CollegeLutheran",
      goal: "Review CollegeLutheran PRs",
    };
    const stopOptionsAt = (atMs: number) => ({
      env: (name: string) =>
        ({
          HOME: home,
          AGY_CONVERSATION_ID: convAmbigStop,
          AGY_MODEL_NAME: "gemini-4-neon-high",
          AGY_TRANSCRIPT_PATH: stopTranscript,
        })[name],
      stateDir: fx.stateDir,
      identityDir,
      now: () => new Date(atMs),
      readRoster: () => Promise.resolve(FIXTURE_ROSTER),
      readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
      readAgyCallShells: () =>
        Promise.resolve([{ launchedAt: atMs, args: `/bin/bash -c ${command} ` }]),
    });
    await Deno.writeTextFile(
      stopTranscript,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(stopBase).toISOString(),
          content: `<USER_REQUEST>\n${stopPrCmd}\n</USER_REQUEST>`,
        },
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(stopBase + 5_000).toISOString(),
          tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      historyPath,
      JSON.stringify({
        display: stopPrCmd,
        timestamp: stopBase + 200,
        workspace: home,
        conversationId: convAmbigStop,
      }) + "\n",
      { append: true },
    );
    assertEquals(
      (await publishAgyIdentity(
        {
          conversationId: convAmbigStop,
          modelName: "gemini-4-neon-high",
          transcriptPath: stopTranscript,
        },
        { identityDir, expectedUid, now: () => new Date(stopBase + 6_000) },
      )).ok,
      true,
    );
    const stoppedPrRun = await startRun(stopScope, stopOptionsAt(stopBase + 6_000));
    await Deno.writeTextFile(
      stopTranscript,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(stopBase).toISOString(),
          content: `<USER_REQUEST>\n${stopPrCmd}\n</USER_REQUEST>`,
        },
        {
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(stopBase + 10_000).toISOString(),
          content: "<USER_REQUEST>\nstop\n</USER_REQUEST>",
        },
        {
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(stopBase + 11_000).toISOString(),
          content: "<USER_REQUEST>\nstop\n</USER_REQUEST>",
        },
        {
          step_index: 3,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(stopBase + 30_000).toISOString(),
          content: "<USER_REQUEST>\n/director urgent issues web-jam-tools\n</USER_REQUEST>",
        },
        {
          step_index: 4,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(stopBase + 32_000).toISOString(),
          tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      historyPath,
      [
        {
          display: "stop",
          timestamp: stopBase + 10_200,
          workspace: home,
          conversationId: convAmbigStop,
        },
        {
          display: "stop",
          timestamp: stopBase + 11_200,
          workspace: home,
          conversationId: convAmbigStop,
        },
        {
          display: "/director urgent issues web-jam-tools",
          timestamp: stopBase + 30_200,
          workspace: home,
          conversationId: convAmbigStop,
        },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      { append: true },
    );
    await assertRejects(
      () =>
        verifyListRequest(
          stoppedPrRun,
          (owner) =>
            readHumanMessages(
              { tool: owner.tool ?? "agy", sessionId: owner.sessionId },
              { env: stopOptionsAt(stopBase + 33_000).env },
            ),
        ),
      Error,
      "called off",
    );

    // A delayed `stop` typed 20s before delivery cancels the Director request before any write.
    const delayStopBase = baseMs + 500_000;
    const convDelayStop = "conv-delay-stop-run";
    const delayStopLogs = join(brainRoot, convDelayStop, ".system_generated", "logs");
    await Deno.mkdir(delayStopLogs, { recursive: true });
    const delayStopTranscript = join(delayStopLogs, "transcript_full.jsonl");
    await Deno.writeTextFile(
      delayStopTranscript,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(delayStopBase).toISOString(),
          content: "<USER_REQUEST>\n/director prs TimShermanMusic\n</USER_REQUEST>",
        },
        {
          step_index: 1,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(delayStopBase + 30_000).toISOString(),
          content: "<USER_REQUEST>\nstop\n</USER_REQUEST>",
        },
        {
          step_index: 2,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(delayStopBase + 32_000).toISOString(),
          tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      historyPath,
      [
        {
          display: "/director prs TimShermanMusic",
          timestamp: delayStopBase + 200,
          workspace: home,
          conversationId: convDelayStop,
        },
        {
          display: "stop",
          timestamp: delayStopBase + 10_000,
          workspace: home,
          conversationId: convDelayStop,
        },
      ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      { append: true },
    );
    assertEquals(
      (await publishAgyIdentity(
        {
          conversationId: convDelayStop,
          modelName: "gemini-4-neon-high",
          transcriptPath: delayStopTranscript,
        },
        { identityDir, expectedUid, now: () => new Date(delayStopBase + 33_000) },
      )).ok,
      true,
    );
    await assertRejects(
      () =>
        startRun(
          { kind: "prs", repository: "WebJamApps/WebJamPg", goal: "Stopped PRs" },
          {
            env: (name: string) =>
              ({
                HOME: home,
                AGY_CONVERSATION_ID: convDelayStop,
                AGY_MODEL_NAME: "gemini-4-neon-high",
                AGY_TRANSCRIPT_PATH: delayStopTranscript,
              })[name],
            stateDir: fx.stateDir,
            identityDir,
            now: () => new Date(delayStopBase + 33_000),
            readRoster: () => Promise.resolve(FIXTURE_ROSTER),
            readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
            readAgyCallShells: () =>
              Promise.resolve([{
                launchedAt: delayStopBase + 33_000,
                args: `/bin/bash -c ${command} `,
              }]),
          },
        ),
      DirectorRefusal,
      "missing, changed or cancelled",
    );

    // Must Fix 1 (typing-time verification): a `1` typed at +2s BEFORE the question was saved
    // (+6s) and shown (+7s) must be refused even when delivered at +40s, while a `1` typed at +10s
    // (after saved and shown) and delivered at +40s succeeds above.
    const earlyBase = baseMs + 600_000;
    const convEarly = "conv-early-typed-reply";
    const earlyLogs = join(brainRoot, convEarly, ".system_generated", "logs");
    await Deno.mkdir(earlyLogs, { recursive: true });
    const earlyTranscript = join(earlyLogs, "transcript_full.jsonl");
    const earlyQuestion = "Choose how to handle TimShermanMusic PRs:\n1. Proceed";
    const earlyOptionsAt = (atMs: number) => ({
      env: (name: string) =>
        ({
          HOME: home,
          AGY_CONVERSATION_ID: convEarly,
          AGY_MODEL_NAME: "gemini-4-neon-high",
          AGY_TRANSCRIPT_PATH: earlyTranscript,
        })[name],
      stateDir: fx.stateDir,
      identityDir,
      now: () => new Date(atMs),
      readRoster: () => Promise.resolve(FIXTURE_ROSTER),
      readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
      readAgyCallShells: () =>
        Promise.resolve([{ launchedAt: atMs, args: `/bin/bash -c ${command} ` }]),
    });
    await Deno.writeTextFile(
      earlyTranscript,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(earlyBase).toISOString(),
          content: "<USER_REQUEST>\n/director prs TimShermanMusic\n</USER_REQUEST>",
        },
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(earlyBase + 5_000).toISOString(),
          tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      historyPath,
      JSON.stringify({
        display: "/director prs TimShermanMusic",
        timestamp: earlyBase + 200,
        workspace: home,
        conversationId: convEarly,
      }) + "\n",
      { append: true },
    );
    assertEquals(
      (await publishAgyIdentity(
        {
          conversationId: convEarly,
          modelName: "gemini-4-neon-high",
          transcriptPath: earlyTranscript,
        },
        { identityDir, expectedUid, now: () => new Date(earlyBase + 6_000) },
      )).ok,
      true,
    );
    const earlyRun = await startRun(
      { kind: "prs", repository: "WebJamApps/TimShermanMusic", goal: "Early reply PRs" },
      earlyOptionsAt(earlyBase + 6_000),
    );
    await recordQuestion(
      earlyRun.runId,
      {
        id: "q-early",
        text: earlyQuestion,
        holds: "run",
        pullRequest: null,
        from: "coordinator",
        askedAt: new Date(earlyBase + 6_000).toISOString(),
      },
      earlyOptionsAt(earlyBase + 6_000),
    );
    await Deno.writeTextFile(
      earlyTranscript,
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(earlyBase).toISOString(),
          content: "<USER_REQUEST>\n/director prs TimShermanMusic\n</USER_REQUEST>",
        },
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(earlyBase + 7_000).toISOString(),
          content: earlyQuestion,
        },
        {
          step_index: 2,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          status: "DONE",
          created_at: new Date(earlyBase + 40_000).toISOString(),
          content: "<USER_REQUEST>\n1\n</USER_REQUEST>",
        },
        {
          step_index: 3,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          model: "gemini-4-neon-high",
          created_at: new Date(earlyBase + 42_000).toISOString(),
          tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
        },
      ].map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    await Deno.writeTextFile(
      historyPath,
      JSON.stringify({
        display: "1",
        timestamp: earlyBase + 2_000,
        workspace: home,
        conversationId: convEarly,
      }) + "\n",
      { append: true },
    );
    await assertRejects(
      () => recordAnswer(earlyRun.runId, "q-early", "2", earlyOptionsAt(earlyBase + 43_000)),
      DirectorRefusal,
      "cannot be verified",
    );
  }));

Deno.test("verifyListRequest excludes the request only by matching tool, session, and messageId across takeovers", async () => {
  const t0 = "2026-12-31T12:00:00.000Z";
  const t1 = "2026-12-31T12:05:00.000Z";
  const t2 = "2026-12-31T12:10:00.000Z";
  const cmd = "/director prs web-jam-tools";
  const digest = await invocationDigest(cmd);
  const run = {
    schema: 1 as const,
    runId: "20261231T120000Z-takeover",
    status: "active" as const,
    scope: {
      kind: "prs" as const,
      repository: "WebJamApps/web-jam-tools",
      goal: "Review PRs",
    },
    coordinator: {
      tool: "agy" as const,
      sessionId: "conv-b",
      author: "agy — Gemini Neon",
      generation: 2,
      since: t1,
      invocation: { messageId: "4", timestamp: t1, digest },
    },
    previousCoordinators: [{
      tool: "agy" as const,
      sessionId: "conv-a",
      author: "agy — Gemini Neon",
      generation: 1,
      since: t0,
      endedAt: t1,
      invocation: { messageId: "0", timestamp: t0, digest },
    }],
    issues: [],
    dependencies: [],
    assignments: [],
    pendingQuestions: [],
    decisions: [],
    approvals: [],
    createdAt: t0,
    updatedAt: t1,
  };

  // Colliding step "4" in earlier session conv-a carrying a later "stop" MUST halt generation 2.
  await assertRejects(
    () =>
      verifyListRequest(run, (owner) =>
        Promise.resolve(
          owner.sessionId === "conv-b" ? [{ text: cmd, messageId: "4", timestamp: t1 }] : [
            { text: cmd, messageId: "0", timestamp: t0 },
            { text: "stop", messageId: "4", timestamp: t2 },
          ],
        )),
    Error,
    "called off",
  );

  // Colliding step "4" in earlier session conv-a carrying a later push restriction MUST apply.
  const restricted = await verifyListRequest(run, (owner) =>
    Promise.resolve(
      owner.sessionId === "conv-b" ? [{ text: cmd, messageId: "4", timestamp: t1 }] : [
        { text: cmd, messageId: "0", timestamp: t0 },
        { text: "review only, do not push", messageId: "4", timestamp: t2 },
      ],
    ));
  assertEquals(restricted.generation, 2);
  assertEquals(restricted.restriction, "review only, do not push");

  // Even when a different tool shares the exact same sessionId AND step "4", it must not be skipped.
  const crossToolRun = {
    ...run,
    previousCoordinators: [{
      ...run.previousCoordinators[0],
      tool: "claude-code" as const,
      sessionId: "conv-b",
    }],
  };
  await assertRejects(
    () =>
      verifyListRequest(crossToolRun, (owner) =>
        Promise.resolve(
          owner.tool === "agy" ? [{ text: cmd, messageId: "4", timestamp: t1 }] : [
            { text: cmd, messageId: "0", timestamp: t0 },
            { text: "stop", messageId: "4", timestamp: t2 },
          ],
        )),
    Error,
    "called off",
  );
});

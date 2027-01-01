import { installCallerPair } from "./support/director_caller_loss.ts";
import { assertEquals, assertFalse, assertRejects, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { publishAgyIdentity } from "../hooks/lib/agy_identity.ts";
import { rewriteCommand } from "../hooks/lib/check_agy_skill_run.ts";
import {
  DirectorRefusal,
  type NestedProcessChain,
  type NestedProcessInfo,
  type NestedRouteExpectation,
  parseCallerStatus,
  parseProcStatStartTime,
  PERMITTED_COORDINATORS,
  type RefusalKind,
  sameCallerPair,
  verifyCodexWorker,
  verifyCoordinator,
} from "../src/director/identity.ts";
import {
  claimAssignment,
  recordAgyWorkerStart,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { EPIC_SCOPE } from "./support/director_fixture.ts";
import {
  codexRunningModel,
  readAuthorRoster,
  readCodexActiveTurn,
  readCodexIdentity,
} from "../src/shared/codex_running_model.ts";
import {
  ASTRA_AUTHOR,
  FIXTURE_ROSTER,
  HUMAN_META,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

async function refusedAs(
  promise: () => Promise<unknown>,
  kind: RefusalKind,
  includes: string,
): Promise<void> {
  const error = await assertRejects(promise, DirectorRefusal, includes);
  assertEquals((error as DirectorRefusal).kind, kind);
}

Deno.test("permitted: a human-started Astra session coordinates", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    assertEquals(await verifyCoordinator(fx.options(SESSION_A)), {
      tool: "codex",
      sessionId: SESSION_A,
      author: ASTRA_AUTHOR,
      rosterName: "GPT-6.3 Astra",
    });
    assertEquals(PERMITTED_COORDINATORS, ["GPT-6.3 Astra"]);
  }));

Deno.test("permitted: the real roster probe names Astra", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const identity = await verifyCoordinator({
      ...fx.options(SESSION_A),
      readRoster: readAuthorRoster,
    });
    assertEquals(identity.author, ASTRA_AUTHOR);
  }));

Deno.test("permitted: a later model joins by being added to the permitted coordinators", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A, { model: "gpt-6.2-sol" });
    await refusedAs(() => verifyCoordinator(fx.options(SESSION_A)), "ineligible", "GPT-6.2 Sol");
    const identity = await verifyCoordinator({
      ...fx.options(SESSION_A),
      permitted: [...PERMITTED_COORDINATORS, "GPT-6.2 Sol"],
    });
    assertEquals(identity.author, "Codex — GPT-6.2 Sol");
  }));

Deno.test("denied: a roster model that is not a permitted coordinator", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A, { model: "gpt-6.2-sol" });
    await refusedAs(
      () => verifyCoordinator(fx.options(SESSION_A)),
      "ineligible",
      "may not coordinate",
    );
  }));

Deno.test("denied: a model the roster does not name", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A, { model: "gpt-7-nova" });
    await refusedAs(
      () => verifyCoordinator(fx.options(SESSION_A)),
      "ineligible",
      "not on the roster",
    );
  }));

Deno.test("denied: a changed identity — the newest turn switched away from Astra", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await verifyCoordinator(fx.options(SESSION_A));
    await fx.switchModel(SESSION_A, "gpt-6.2-sol");
    await refusedAs(() => verifyCoordinator(fx.options(SESSION_A)), "ineligible", "GPT-6.2 Sol");
  }));

for (
  const [label, meta] of [
    ["a codex exec worker", { source: "exec", originator: "codex_exec" }],
    ["a helper started by another session", {
      source: { subagent: { thread_spawn: { parent_thread_id: SESSION_B, depth: 1 } } },
      originator: "codex-tui",
    }],
    ["a thread with a parent", { ...HUMAN_META, parent_thread_id: SESSION_B }],
    ["a thread the system started", { ...HUMAN_META, thread_source: "subagent" }],
  ] as const
) {
  Deno.test(`denied: ${label} cannot coordinate`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A, { meta });
      await refusedAs(
        () => verifyCoordinator(fx.options(SESSION_A)),
        "ineligible",
        "not started by Josh",
      );
    }));
}

Deno.test("indeterminate: no Codex session id", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    delete fx.env(SESSION_A).CODEX_THREAD_ID;
    await refusedAs(() => verifyCoordinator(fx.options(SESSION_A)), "missing", "CODEX_THREAD_ID");
  }));

for (
  const [name, value] of [["CLAUDECODE", "1"], ["CLAUDE_CODE_SESSION_ID", SESSION_B], [
    "AGY_CONVERSATION_ID",
    "conversation-1",
  ]]
) {
  Deno.test(`indeterminate: ${name} beside an inherited Codex id is refused`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      fx.env(SESSION_A)[name] = value;
      await refusedAs(
        () => verifyCoordinator(fx.options(SESSION_A)),
        "ambiguous",
        "both claim this session",
      );
    }));
}

Deno.test("indeterminate: missing, unreadable and duplicated session files", () =>
  withDirectorFixture(async (fx) => {
    await refusedAs(
      () => verifyCoordinator(fx.options(SESSION_A)),
      "missing",
      "No session file",
    );
    const path = await fx.session(SESSION_A);
    await Deno.chmod(path, 0o000);
    try {
      await refusedAs(() => verifyCoordinator(fx.options(SESSION_A)), "missing", "Could not read");
    } finally {
      await Deno.chmod(path, 0o600);
    }
    const other = join(fx.codexHome, "sessions", "2026", "12", "17");
    await Deno.mkdir(other, { recursive: true });
    await Deno.copyFile(path, join(other, `rollout-2026-12-17T09-00-00-${SESSION_A}.jsonl`));
    await refusedAs(
      () => verifyCoordinator(fx.options(SESSION_A)),
      "ambiguous",
      "Multiple session files",
    );
  }));

Deno.test("indeterminate: an unreadable or ambiguous roster", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await refusedAs(
      () =>
        verifyCoordinator({
          ...fx.options(SESSION_A),
          readRoster: () => Promise.reject(new Error("roster probe failed")),
        }),
      "missing",
      "roster probe failed",
    );
    await refusedAs(
      () =>
        verifyCoordinator({
          ...fx.options(SESSION_A),
          readRoster: () => Promise.resolve([...FIXTURE_ROSTER, "GPT-6.3 Astra"]),
        }),
      "ambiguous",
      "Two author roster entries",
    );
  }));

Deno.test("indeterminate: damaged session records and a missing or doubled session_meta", () =>
  withDirectorFixture(async (fx) => {
    const path = await fx.session(SESSION_A);
    const good = await Deno.readTextFile(path);
    // A partial line could be a newer turn and cannot be ignored.
    await Deno.writeTextFile(path, good + '{"type":"turn_con');
    await refusedAs(
      () => verifyCoordinator(fx.options(SESSION_A)),
      "missing",
      "Cannot read complete session records",
    );
    const [meta, turn] = good.trim().split("\n");
    for (
      const [content, message] of [
        [`${meta}\n{damaged\n${turn}\n`, "Cannot read complete session records"],
        [`${meta}\n${turn}\n{damaged\n`, "Cannot read complete session records"],
        [
          `${JSON.stringify({ type: "session_meta", payload: HUMAN_META })}\n${turn}\n`,
          "metadata id does not match",
        ],
        [
          `${
            JSON.stringify({ type: "session_meta", payload: { ...HUMAN_META, id: SESSION_B } })
          }\n${turn}\n`,
          "metadata id does not match",
        ],
        [`${turn}\n`, "Expected one session_meta"],
        [`${meta}\n${meta}\n${turn}\n`, "Expected one session_meta"],
        [`{"type":"session_meta","payload":"text"}\n${turn}\n`, "Invalid session_meta"],
        [`${meta}\n`, "No turn_context"],
      ]
    ) {
      await Deno.writeTextFile(path, content);
      await refusedAs(() => verifyCoordinator(fx.options(SESSION_A)), "missing", message);
    }
  }));

Deno.test("readCodexIdentity reports the newest model, roster name and session_meta", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.switchModel(SESSION_A, "gpt-6.2-sol");
    const identity = await readCodexIdentity(fx.options(SESSION_A));
    assertEquals(identity.threadId, SESSION_A);
    assertEquals(identity.model, "gpt-6.2-sol");
    assertEquals(identity.rosterName, "GPT-6.2 Sol");
    assertEquals(identity.author, "Codex — GPT-6.2 Sol");
    assertEquals(identity.sessionMeta, { id: SESSION_A, ...HUMAN_META });
    assertEquals(identity.sessionPath, fx.sessionPath(SESSION_A));
  }));

Deno.test("a direct Codex caller is required even when its thread ID is inherited", () =>
  withDirectorFixture(async (fx) => {
    assertEquals(parseCallerStatus("Name:\ttmux: server\nPPid:\t4440\n"), {
      name: "tmux: server",
      parent: 4440,
    });
    await fx.session(SESSION_A);
    for (const names of [["deno", "sh", "deno", "bash", "codex"], ["bash", "codex"]]) {
      assertEquals(
        (await verifyCoordinator(fx.options(SESSION_A, {
          readCallerAncestry: () => Promise.resolve(names),
        }))).sessionId,
        SESSION_A,
      );
    }
    for (
      const names of [
        ["bash", "agy", "bash", "codex"],
        ["bash", "claude", "bash", "codex"],
        ["bash", "worker", "codex"],
        ["bash", "codex", "codex"],
        ["bash", "codex", "bash", "codex"],
        ["bash", "codex", "codex", "codex"],
        ["bash", "bash", "codex"],
        ["bash", "init"],
      ]
    ) {
      await refusedAs(
        () =>
          verifyCoordinator(fx.options(SESSION_A, {
            readCallerAncestry: () => Promise.resolve(names),
          })),
        "ineligible",
        "direct Codex",
      );
    }
    await refusedAs(
      () =>
        verifyCoordinator(fx.options(SESSION_A, {
          readCallerAncestry: () => Promise.reject(new Error("unavailable")),
        })),
      "missing",
      "ancestry cannot be read",
    );
  }));

Deno.test({
  name: "Linux reader verifies live adjacent executables and refuses mismatched packages",
  ignore: Deno.build.os !== "linux",
  fn: () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const home = fx.env(SESSION_A).HOME;
      const { client, server } = await installCallerPair(home);
      const module = new URL("../src/director/identity.ts", import.meta.url).href;
      const check = `import { verifyCoordinator } from ${JSON.stringify(module)};
      try { await verifyCoordinator({readRoster: () => Promise.resolve(${
        JSON.stringify(FIXTURE_ROSTER)
      })}); console.log("accepted"); }
      catch (error) { console.log(error.kind); }`;
      const serverLauncher = `const [deno, code] = Deno.args;
      const child = await new Deno.Command(deno, {args: ["eval", code], stdout: "inherit", stderr: "inherit"}).output();
      Deno.exit(child.code);`;
      const launcher = `const [near, script, deno, code, result] = Deno.args;
      const child = await new Deno.Command(near, {args: ["eval", script, deno, code], stdout: "piped", stderr: "piped"}).output();
      await Deno.writeTextFile(result, JSON.stringify({code: child.code, stdout: new TextDecoder().decode(child.stdout), stderr: new TextDecoder().decode(child.stderr)}));`;
      let index = 0;
      const run = async (far: string, near: string) => {
        const result = join(fx.root, `linux-caller-${index++}.json`);
        const started = await new Deno.Command("setsid", {
          args: ["-f", far, "eval", launcher, near, serverLauncher, Deno.execPath(), check, result],
          clearEnv: true,
          env: {
            ...fx.env(SESSION_A),
            DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
          },
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).output();
        assertEquals(started.code, 0);
        for (let i = 0; i < 200; i++) {
          try {
            const output = JSON.parse(await Deno.readTextFile(result));
            assertEquals(output.code, 0, output.stderr);
            return output.stdout.trim();
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound || error instanceof SyntaxError)) {
              throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
        }
        throw new Error("Linux caller fixture timed out");
      };
      assertEquals(await run(client, server), "accepted");
      assertEquals(await run(client, client), "ineligible");
      assertEquals(await run(server, client), "ineligible");
      assertEquals(await run(server, server), "ineligible");
      const missing = join(home, "other/codex");
      await Deno.mkdir(join(home, "other"));
      await Deno.rename(server, missing);
      assertEquals(await run(client, missing), "ineligible");
      await Deno.link(client, server);
      assertEquals(await run(client, server), "ineligible");
    }),
});

Deno.test("an unmarked worker process cannot use a human session's inherited ID", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const moduleUrl = new URL("../src/director/identity.ts", import.meta.url).href;
    const source = `import {verifyCoordinator} from ${JSON.stringify(moduleUrl)};
      try { await verifyCoordinator({readRoster: () => Promise.resolve(${
      JSON.stringify(FIXTURE_ROSTER)
    })}); console.log("accepted"); }
      catch (error) { console.log(error.kind); }`;
    const worker =
      `const {spawnSync}=require('node:child_process'); const r=spawnSync(process.argv[1], ['eval', process.argv[2]], {encoding:'utf8'}); process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.status ?? 1);`;
    const output = await new Deno.Command("node", {
      args: ["-e", worker, Deno.execPath(), source],
      clearEnv: true,
      env: {
        ...fx.env(SESSION_A),
        DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(output.code, 0, new TextDecoder().decode(output.stderr));
    assertEquals(new TextDecoder().decode(output.stdout).trim(), "ineligible");
  }));

Deno.test("codexRunningModel still signs a session that records no session_meta", () =>
  withDirectorFixture(async (fx) => {
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      '{"type":"turn_context","payload":{"model":"gpt-6.3-astra"}}\n',
    );
    assertEquals(await codexRunningModel(fx.options(SESSION_A)), ASTRA_AUTHOR);
  }));

Deno.test("verifyCodexWorker resolves a depth-1 subagent worker in an active turn and refuses coordinator privilege", () =>
  withDirectorFixture(async (fx) => {
    const agentPath = `/root/director_${"a".repeat(32)}`;
    const workerMeta = {
      originator: "codex-tui",
      thread_source: "subagent",
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: SESSION_A,
            depth: 1,
            agent_path: agentPath,
          },
        },
      },
    };
    const path = fx.sessionPath(SESSION_B);
    await Deno.writeTextFile(
      path,
      [
        { type: "session_meta", payload: { id: SESSION_B, ...workerMeta } },
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
        {
          type: "turn_context",
          payload: { model: "gpt-6.2-sol", effort: "high", turn_id: "turn-1" },
        },
        { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
        {
          type: "turn_context",
          payload: { model: "gpt-6.2-sol", effort: "high", turn_id: "turn-2" },
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    const worker = await verifyCodexWorker(fx.options(SESSION_B));
    assertEquals(worker.sessionId, SESSION_B);
    assertEquals(worker.parentSessionId, SESSION_A);
    assertEquals(worker.agentPath, agentPath);
    assertEquals(worker.model, "gpt-6.2-sol");
    assertEquals(worker.rosterName, "GPT-6.2 Sol");
    assertEquals(worker.author, "Codex — GPT-6.2 Sol");
    assertEquals(worker.effort, "high");
    assertEquals(worker.turnId, "turn-2");
    assertEquals(worker.completedTurns, ["turn-1"]);
    // The verified worker still cannot coordinate.
    await refusedAs(
      () => verifyCoordinator(fx.options(SESSION_B)),
      "ineligible",
      "not started by Josh",
    );
  }));

Deno.test("verifyCodexWorker refuses human coordinator sessions, invalid spawn metadata and non-active or damaged turns", () =>
  withDirectorFixture(async (fx) => {
    const agentPath = `/root/director_${"b".repeat(32)}`;
    // A human-started coordinator session cannot use the worker read command.
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      [
        { type: "session_meta", payload: { id: SESSION_A, ...HUMAN_META } },
        { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
        {
          type: "turn_context",
          payload: { model: "gpt-6.3-astra", effort: "high", turn_id: "t1" },
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    await refusedAs(
      () => verifyCodexWorker(fx.options(SESSION_A)),
      "ineligible",
      "only a Codex worker",
    );

    const writeWorker = (meta: Record<string, unknown>, events: unknown[]) =>
      Deno.writeTextFile(
        fx.sessionPath(SESSION_B),
        [{ type: "session_meta", payload: { id: SESSION_B, ...meta } }, ...events]
          .map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
    const validMeta = {
      source: {
        subagent: {
          thread_spawn: { parent_thread_id: SESSION_A, depth: 1, agent_path: agentPath },
        },
      },
    };
    const activeTurn = [
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
      {
        type: "turn_context",
        payload: { model: "gpt-6.2-sol", effort: "high", turn_id: "turn-2" },
      },
    ];
    for (
      const [label, meta] of [
        ["nested depth 2", {
          source: {
            subagent: {
              thread_spawn: { parent_thread_id: SESSION_A, depth: 2, agent_path: agentPath },
            },
          },
        }],
        ["self parent", {
          source: {
            subagent: {
              thread_spawn: { parent_thread_id: SESSION_B, depth: 1, agent_path: agentPath },
            },
          },
        }],
        ["invalid agent path", {
          source: {
            subagent: {
              thread_spawn: { parent_thread_id: SESSION_A, depth: 1, agent_path: "/root/other" },
            },
          },
        }],
        ["exec worker", { source: "exec", originator: "codex_exec" }],
        ["conflicting top-level parent", {
          ...validMeta,
          parent_thread_id: "0c0c0c0c-3333-4ccc-8ccc-0c0c0c0c0c0c",
        }],
      ] as const
    ) {
      await writeWorker(meta, activeTurn);
      await refusedAs(
        () => verifyCodexWorker(fx.options(SESSION_B)),
        "ineligible",
        "worker",
      );
      void label;
    }

    // Finished turn (no active turn), missing effort, mismatched turn_context, overlapping turn, duplicate turn.
    await writeWorker(validMeta, [
      ...activeTurn,
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-2" } },
    ]);
    await refusedAs(
      () => verifyCodexWorker(fx.options(SESSION_B)),
      "missing",
      "No active Codex turn",
    );

    await writeWorker(validMeta, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
      { type: "turn_context", payload: { model: "gpt-6.2-sol", turn_id: "turn-2" } },
    ]);
    await refusedAs(() => verifyCodexWorker(fx.options(SESSION_B)), "missing", "no effort");

    await writeWorker(validMeta, [
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
      {
        type: "turn_context",
        payload: { model: "gpt-6.2-sol", effort: "high", turn_id: "turn-other" },
      },
    ]);
    await refusedAs(
      () => verifyCodexWorker(fx.options(SESSION_B)),
      "missing",
      "does not match active turn",
    );

    await writeWorker(validMeta, [
      ...activeTurn,
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-3" } },
    ]);
    await refusedAs(
      () => verifyCodexWorker(fx.options(SESSION_B)),
      "ambiguous",
      "Multiple active turns",
    );

    await writeWorker(validMeta, [
      ...activeTurn,
      { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-2" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "turn-2" } },
      {
        type: "turn_context",
        payload: { model: "gpt-6.2-sol", effort: "high", turn_id: "turn-2" },
      },
    ]);
    await refusedAs(
      () => verifyCodexWorker(fx.options(SESSION_B)),
      "ambiguous",
      "Duplicate turn_id",
    );

    // Truncated trailing JSON line fails closed.
    await writeWorker(validMeta, activeTurn);
    await Deno.writeTextFile(fx.sessionPath(SESSION_B), '{"type":"event_msg"', { append: true });
    await refusedAs(
      () => verifyCodexWorker(fx.options(SESSION_B)),
      "missing",
      "Cannot read complete session records",
    );

    // Direct active-turn parser unit check.
    const validText = [
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      { type: "turn_context", payload: { model: "gpt-6.2-sol", effort: "high", turn_id: "t1" } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n";
    assertEquals(readCodexActiveTurn(validText, "mem"), {
      turnId: "t1",
      model: "gpt-6.2-sol",
      effort: "high",
      completedTurns: [],
    });

    // Competing tool marker and unreadable file fail closed.
    await writeWorker(validMeta, activeTurn);
    fx.env(SESSION_B).AGY_CONVERSATION_ID = "conv-1";
    await refusedAs(
      () => verifyCodexWorker(fx.options(SESSION_B)),
      "ambiguous",
      "both claim this session",
    );
    delete fx.env(SESSION_B).AGY_CONVERSATION_ID;
    await Deno.chmod(fx.sessionPath(SESSION_B), 0o000);
    try {
      await refusedAs(() => verifyCodexWorker(fx.options(SESSION_B)), "missing", "Could not read");
    } finally {
      await Deno.chmod(fx.sessionPath(SESSION_B), 0o600);
    }
  }));

Deno.test("nested route verification authorizes only the expected installed program chain and preserves direct caller checks", () =>
  withDirectorFixture(async (fx) => {
    assertEquals(
      parseProcStatStartTime(
        "42 (deno (worker)) S 41 42 42 0 -1 4194304 1 0 0 0 0 0 0 0 20 0 1 0 987654 0 0",
      ),
      "987654",
    );
    await fx.session(SESSION_A);
    const route: Omit<NestedRouteExpectation, "readProcessChain"> = {
      kind: "agy-resume",
      wrapperScript: "/repo/scripts/handle-agy-tasks.sh",
      directorScript: "/repo/scripts/director.ts",
      denoConfig: "/repo/deno.json",
      launcherPid: 200,
      launcherStartTime: "12345",
      runId: "run-1",
      key: "WebJamApps/web-jam-tools#2438",
      continuationId: "cont-1",
    };
    const validChain = (
      subcommand = "resume-agy",
      withShell = true,
    ): NestedProcessInfo[] => [
      {
        pid: 300,
        parent: 200,
        name: "bash",
        exe: "/usr/bin/bash",
        scriptPath: route.wrapperScript,
        wrapperMode: "--director-resume",
        wrapperBinding: {
          runId: route.runId,
          key: route.key,
          continuationId: route.continuationId,
        },
      },
      {
        pid: 200,
        parent: 150,
        name: "deno",
        startTime: "12345",
        exe: "/home/joshua/.deno/bin/deno",
        denoCommand: "run",
        scriptPath: route.directorScript,
        directorSubcommand: subcommand,
      },
      {
        pid: 150,
        parent: withShell ? 120 : 100,
        name: "deno",
        exe: "/home/joshua/.deno/bin/deno",
        denoCommand: "task",
        denoTaskConfig: route.denoConfig,
        denoTaskName: "director",
      },
      ...(withShell ? [{ pid: 120, parent: 100, name: "bash", exe: "/usr/bin/bash" }] : []),
      { pid: 100, parent: 1, name: "codex", exe: "/usr/local/bin/codex" },
    ];

    // Permitted nested route with and without intermediate Codex shell, plus recovery retry subcommand.
    for (
      const chain of [
        validChain("resume-agy", true),
        validChain("resume-agy", false),
        validChain("recover-issue-continuation", true),
        validChain("deliver-repair-target", true),
      ]
    ) {
      const id = await verifyCoordinator(fx.options(SESSION_A, {
        nestedRoute: { ...route, readProcessChain: () => Promise.resolve(chain) },
      }));
      assertEquals(id.sessionId, SESSION_A);
    }

    // Direct caller check MUST still reject consecutive identical process names when nestedRoute is absent.
    await refusedAs(
      () =>
        verifyCoordinator(fx.options(SESSION_A, {
          readCallerAncestry: () => Promise.resolve(["bash", "deno", "deno", "bash", "codex"]),
        })),
      "ineligible",
      "direct Codex",
    );

    // Process names alone (without matching scripts, bindings, PID/startTime, or deno task) are rejected!
    const badChains: NestedProcessInfo[][] = [
      // Same process names only, no program metadata.
      [
        { pid: 300, parent: 200, name: "bash" },
        { pid: 200, parent: 150, name: "deno" },
        { pid: 150, parent: 120, name: "deno" },
        { pid: 120, parent: 100, name: "bash" },
        { pid: 100, parent: 1, name: "codex" },
      ],
      // Wrong wrapper script path.
      validChain().map((p, i) => i === 0 ? { ...p, scriptPath: "/tmp/evil.sh" } : p),
      // Wrong continuation binding on wrapper.
      validChain().map((p, i) =>
        i === 0 ? { ...p, wrapperBinding: { ...p.wrapperBinding!, continuationId: "other" } } : p
      ),
      // Wrong launcher PID or startTime.
      validChain().map((p, i) => i === 1 ? { ...p, startTime: "99999" } : p),
      // Wrong director script.
      validChain().map((p, i) => i === 1 ? { ...p, scriptPath: "/tmp/other.ts" } : p),
      // Wrong deno task name.
      validChain().map((p, i) => i === 2 ? { ...p, denoTaskName: "test" } : p),
      // Broken parent chain.
      validChain().map((p, i) => i === 0 ? { ...p, parent: 999 } : p),
      // Unrelated intermediate process (e.g., agy worker).
      [
        ...validChain("resume-agy", false).slice(0, 3),
        { pid: 100, parent: 90, name: "agy" },
        { pid: 90, parent: 1, name: "codex" },
      ],
      // Duplicate codex ancestor.
      [
        ...validChain("resume-agy", false),
        { pid: 1, parent: 0, name: "codex" },
      ],
    ];
    for (const chain of badChains) {
      await refusedAs(
        () =>
          verifyCoordinator(fx.options(SESSION_A, {
            nestedRoute: { ...route, readProcessChain: () => Promise.resolve(chain) },
          })),
        "ineligible",
        "nested Director launch route",
      );
    }

    // Verified Codex app-server + standalone client pair passes nestedRoute and preserves pair identity.
    const pairedChain: NestedProcessChain = {
      chain: [
        ...validChain("resume-agy", true).slice(0, 4),
        {
          pid: 100,
          parent: 90,
          name: "codex",
          exe: "/home/joshua/.codex/packages/app-server-daemon/current/bin/codex",
        },
        {
          pid: 90,
          parent: 1,
          name: "codex",
          exe: "/home/joshua/.codex/packages/standalone/current/bin/codex",
        },
      ],
      verifiedPair: "VERIFIED_PAIR:100:90",
    };
    const pairedA = await verifyCoordinator(fx.options(SESSION_A, {
      nestedRoute: { ...route, readProcessChain: () => Promise.resolve(pairedChain) },
    }));
    const pairedB = await verifyCoordinator(fx.options(SESSION_A, {
      nestedRoute: { ...route, readProcessChain: () => Promise.resolve(pairedChain) },
    }));
    const single = await verifyCoordinator(fx.options(SESSION_A, {
      nestedRoute: { ...route, readProcessChain: () => Promise.resolve(validChain()) },
    }));
    assertEquals(sameCallerPair(pairedA, pairedB), true);
    assertEquals(sameCallerPair(pairedA, single), false);

    // Unverified, mismatched, non-consecutive, or spurious pairs are rejected.
    const badPairChains: Array<NestedProcessInfo[] | NestedProcessChain> = [
      { chain: pairedChain.chain },
      { chain: pairedChain.chain, verifiedPair: "VERIFIED_PAIR:100:91" },
      { chain: validChain("resume-agy", true), verifiedPair: "VERIFIED_PAIR:100:90" },
      {
        chain: [
          ...validChain("resume-agy", true).slice(0, 4),
          { pid: 100, parent: 95, name: "codex" },
          { pid: 95, parent: 90, name: "bash" },
          { pid: 90, parent: 1, name: "codex" },
        ],
        verifiedPair: "VERIFIED_PAIR:100:90",
      },
    ];
    for (const bad of badPairChains) {
      await refusedAs(
        () =>
          verifyCoordinator(fx.options(SESSION_A, {
            nestedRoute: { ...route, readProcessChain: () => Promise.resolve(bad) },
          })),
        "ineligible",
        "nested Director launch route",
      );
    }

    // Inherited worker session is rejected even when the nested route chain matches.
    fx.env(SESSION_A).AGY_CONVERSATION_ID = "worker-conv";
    await refusedAs(
      () =>
        verifyCoordinator(fx.options(SESSION_A, {
          nestedRoute: { ...route, readProcessChain: () => Promise.resolve(validChain()) },
        })),
      "ambiguous",
      "both claim this session",
    );
  }));

Deno.test("Starting Director with Neon: all 5 identity checks, efforts, helpers, workers and private record", () =>
  withDirectorFixture(async (fx) => {
    const home = join(fx.root, "home");
    const convId = "conv-neon-main";
    const brainRoot = join(home, ".gemini", "antigravity-cli", "brain");
    const logsDir = join(brainRoot, convId, ".system_generated", "logs");
    const transcriptPath = join(logsDir, "transcript_full.jsonl");
    const identityDir = join(fx.root, "agy-identities");
    await Deno.mkdir(logsDir, { recursive: true });
    const command = "deno task director status";
    const now = new Date("2026-12-31T10:00:00.000Z");
    const plannerAt = "2026-12-31T09:59:59.000Z";
    const writeTranscript = async (rows: unknown[], target = transcriptPath) => {
      await Deno.writeTextFile(target, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    };
    const plannerRow = (model = "gemini-4-neon-high", cmd = command, step = 1) => ({
      step_index: step,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model,
      created_at: plannerAt,
      tool_calls: [{ name: "run_command", args: { CommandLine: cmd } }],
    });
    const userRow = (text = "/director work on the Director epic", step = 0) => ({
      step_index: step,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-31T09:59:55.000Z",
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    });
    await writeTranscript([userRow(), plannerRow()]);

    const expectedUid = (await Deno.stat(fx.root)).uid!;
    const publish = async (modelName = "gemini-4-neon-high", at = now) => {
      const res = await publishAgyIdentity(
        { conversationId: convId, modelName, transcriptPath },
        { identityDir, expectedUid, now: () => at },
      );
      assertEquals(res.ok, true);
    };
    await publish();

    const makeOptions = (
      envOverrides: Record<string, string | undefined> = {},
      extra: Partial<Parameters<typeof verifyCoordinator>[0]> = {},
    ) => {
      const vars: Record<string, string | undefined> = {
        HOME: home,
        AGY_CONVERSATION_ID: convId,
        AGY_MODEL_NAME: "gemini-4-neon-high",
        AGY_TRANSCRIPT_PATH: transcriptPath,
        ...envOverrides,
      };
      const rewritten = rewriteCommand(command, {
        conversationId: vars.AGY_CONVERSATION_ID,
        modelName: vars.AGY_MODEL_NAME,
        transcriptPath: vars.AGY_TRANSCRIPT_PATH,
      });
      return {
        env: (name: string) => vars[name],
        readRoster: () => Promise.resolve(FIXTURE_ROSTER),
        readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "bash", "agy", "tmux"]),
        readAgyCallShells: () =>
          Promise.resolve([{ launchedAt: now.getTime(), args: `/bin/bash -c ${rewritten} ` }]),
        identityDir,
        stateDir: fx.stateDir,
        now: () => now,
        ...extra,
      };
    };

    // Permitted: Neon with agy-skill-run.sh rewrite and with direct bash -c, at any effort Josh chose.
    const verified = await verifyCoordinator(makeOptions());
    assertEquals(verified.tool, "agy");
    assertEquals(verified.sessionId, convId);
    assertEquals(verified.author, "agy — Gemini Neon");
    assertEquals(verified.rosterName, "Gemini Neon");
    assertEquals(verified.agyCall?.command, command);

    for (
      const effortModel of ["gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-xhigh"]
    ) {
      await publish(effortModel);
      await writeTranscript([userRow(), plannerRow(effortModel)]);
      const res = await verifyCoordinator(
        makeOptions(
          { AGY_MODEL_NAME: effortModel },
          {
            readAgyCallShells: () =>
              Promise.resolve([{ launchedAt: now.getTime(), args: `/bin/bash -c ${command} ` }]),
          },
        ),
      );
      assertEquals(res.author, "agy — Gemini Neon");
    }
    await publish("gemini-4-neon-high");
    await writeTranscript([userRow(), plannerRow("gemini-4-neon-high")]);

    // Check 1 delayed launch tolerance: a command starting 30 seconds after its planner row
    // (e.g. after PreToolUse approval hooks) passes, while two equal shells at 30s stay ambiguous
    // and a start past AGY_LAUNCH_LATE_MS (60s after plannerAt) is refused.
    const delayed = await verifyCoordinator(
      makeOptions({}, {
        readAgyCallShells: () =>
          Promise.resolve([{
            launchedAt: Date.parse(plannerAt) + 30_000,
            args: `/bin/bash -c ${command} `,
          }]),
      }),
    );
    assertEquals(delayed.author, "agy — Gemini Neon");
    await refusedAs(
      () =>
        verifyCoordinator(
          makeOptions({}, {
            readAgyCallShells: () =>
              Promise.resolve([
                { launchedAt: Date.parse(plannerAt) + 30_000, args: `/bin/bash -c ${command} ` },
                { launchedAt: Date.parse(plannerAt) + 30_010, args: `/bin/bash -c ${command} ` },
              ]),
          }),
        ),
      "ambiguous",
      "Check 1",
    );

    // Check 1 failures: indirect ancestry, wrong command, two simultaneous shells, stale time, newer USER_INPUT.
    await refusedAs(
      () =>
        verifyCoordinator(
          makeOptions({}, { readCallerAncestry: () => Promise.resolve(["bash", "agy", "codex"]) }),
        ),
      "ineligible",
      "Check 1 (match the command) failed: The caller is not a direct Antigravity invocation",
    );
    await refusedAs(
      () =>
        verifyCoordinator(
          makeOptions({}, {
            readAgyCallShells: () =>
              Promise.resolve([{ launchedAt: now.getTime(), args: "/bin/bash -c echo other " }]),
          }),
        ),
      "missing",
      "Check 1",
    );
    await refusedAs(
      () =>
        verifyCoordinator(
          makeOptions({}, {
            readAgyCallShells: () =>
              Promise.resolve([
                { launchedAt: now.getTime(), args: `/bin/bash -c ${command} ` },
                { launchedAt: now.getTime() + 10, args: `/bin/bash -c ${command} ` },
              ]),
          }),
        ),
      "ambiguous",
      "Check 1",
    );
    await refusedAs(
      () =>
        verifyCoordinator(
          makeOptions({}, {
            readAgyCallShells: () =>
              Promise.resolve([{
                launchedAt: now.getTime() + 60_000,
                args: `/bin/bash -c ${command} `,
              }]),
          }),
        ),
      "missing",
      "Check 1",
    );

    // Check 2 failures: Helium/Carbon model, expired private record, shared temp log proves nothing, conflicting tools.
    for (const wrongModel of ["gemini-helium-high", "gemini-4-carbon-high"]) {
      await publish(wrongModel);
      await writeTranscript([userRow(), plannerRow(wrongModel)]);
      await refusedAs(
        () => verifyCoordinator(makeOptions({ AGY_MODEL_NAME: wrongModel })),
        "ineligible",
        "only Neon is permitted",
      );
    }
    await publish("gemini-4-neon-high");
    await writeTranscript([userRow(), plannerRow("gemini-4-neon-high")]);
    await refusedAs(
      () =>
        verifyCoordinator(
          makeOptions({}, { now: () => new Date(now.getTime() + 86_400_000) }),
        ),
      "missing",
      "Check 2",
    );
    await refusedAs(
      () => verifyCoordinator(makeOptions({ CLAUDECODE: "1" })),
      "ambiguous",
      "both claim this session",
    );
    // Mid-turn model switch away from Neon in transcript refuses with conflict.
    await writeTranscript([
      userRow(),
      plannerRow("gemini-4-neon-high", command, 1),
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-helium-high",
        created_at: "2026-12-31T10:00:00.000Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: command } }],
      },
    ]);
    await refusedAs(() => verifyCoordinator(makeOptions()), "ineligible", "Check 2");
    await writeTranscript([userRow(), plannerRow("gemini-4-neon-high")]);

    // Check 5 failures: unattended, worker env, helper with parent subagent file, Director-assigned worker.
    await refusedAs(
      () => verifyCoordinator(makeOptions({ WJT_UNATTENDED: "1" })),
      "ineligible",
      "Check 5",
    );
    await refusedAs(
      () => verifyCoordinator(makeOptions({ DIRECTOR_WORK_REPORT: "1" })),
      "ineligible",
      "Check 5",
    );
    const parentSubagentDir = join(brainRoot, "parent-conv", ".system_generated", "subagents");
    await Deno.mkdir(parentSubagentDir, { recursive: true });
    const subagentRecord = join(parentSubagentDir, `${convId}.json`);
    await Deno.writeTextFile(subagentRecord, JSON.stringify({ conversationId: convId }));
    await refusedAs(
      () => verifyCoordinator(makeOptions()),
      "ineligible",
      "parent conversation",
    );
    await Deno.remove(subagentRecord);

    // A conversation recorded as an assigned Director worker cannot coordinate — even during the
    // interval after recordAgyWorkerStart before any outcome is recorded (including after restart).
    await fx.session(SESSION_A);
    const codexRun = await startRun(EPIC_SCOPE, fx.options(SESSION_A));
    const claim = await claimAssignment(
      codexRun.runId,
      {
        repository: EPIC_SCOPE.repository,
        number: 2355,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
      },
      fx.options(SESSION_A),
    );
    await recordAgyWorkerStart(
      codexRun.runId,
      claim.key,
      claim.handoffId,
      convId,
      "gemini-4-neon-high",
      "/tmp/agy-worker-2355",
      fx.options(SESSION_A),
    );
    await refusedAs(
      () => verifyCoordinator(makeOptions()),
      "ineligible",
      "belongs to a Director assignment",
    );
    await recordOutcome(
      codexRun.runId,
      claim.key,
      claim.handoffId,
      {
        reportedModel: "gemini-4-neon-high",
        observedEffort: "high",
        sessionRef: convId,
        turnStatus: "finished",
      },
      fx.options(SESSION_A),
    );
    await refusedAs(
      () => verifyCoordinator(makeOptions()),
      "ineligible",
      "belongs to a Director assignment",
    );
  }));

Deno.test("installed deno task director permits reading DIRECTOR_WORK_REPORT both absent and present", () =>
  withDirectorFixture(async (fx) => {
    const repoRoot = fromFileUrl(new URL("../", import.meta.url));
    const home = join(fx.root, "installed-agy-home");
    const convId = "conv-installed-env";
    const transcriptPath = join(
      home,
      ".gemini",
      "antigravity-cli",
      "brain",
      convId,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    await Deno.mkdir(join(home, ".gemini", "antigravity-cli", "brain", convId), {
      recursive: true,
    });
    const baseEnv: Record<string, string> = {
      HOME: home,
      PATH: Deno.env.get("PATH") ?? "/usr/local/bin:/usr/bin:/bin",
      TMPDIR: "/tmp",
      WJT_SURFACE: "agy",
      AGY_CONVERSATION_ID: convId,
      AGY_MODEL_NAME: "gemini-4-neon-high",
      AGY_TRANSCRIPT_PATH: transcriptPath,
    };
    const denoDir = Deno.env.get("DENO_DIR");
    if (denoDir) baseEnv.DENO_DIR = denoDir;

    const runInstalled = async (extraEnv: Record<string, string> = {}) => {
      const out = await new Deno.Command(Deno.execPath(), {
        args: [
          "task",
          "--config",
          join(repoRoot, "deno.json"),
          "director",
          "status",
          "20261231T100000Z-fixture1",
        ],
        cwd: repoRoot,
        clearEnv: true,
        env: { ...baseEnv, ...extraEnv },
        stdout: "piped",
        stderr: "piped",
      }).output();
      return {
        code: out.code,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
      };
    };

    const absent = await runInstalled();
    assertFalse(
      absent.stderr.includes('Requires env access to "DIRECTOR_WORK_REPORT"'),
      `expected DIRECTOR_WORK_REPORT env permission, got: ${absent.stderr}`,
    );

    const present = await runInstalled({ DIRECTOR_WORK_REPORT: "/tmp/worker-report.json" });
    assertEquals(present.code, 1);
    assertFalse(
      present.stderr.includes('Requires env access to "DIRECTOR_WORK_REPORT"'),
      `expected DIRECTOR_WORK_REPORT env permission, got: ${present.stderr}`,
    );
    assertStringIncludes(
      present.stderr,
      "Check 5 (exclude workers and helpers) failed",
    );
  }));

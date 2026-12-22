import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import {
  DirectorRefusal,
  parseCallerStatus,
  PERMITTED_COORDINATORS,
  readDirectorProcessIdentity,
  readDirectorProcessSnapshot,
  type RefusalKind,
  verifyCoordinator,
  verifyDirectorPrProcessChain,
  verifyDirectorRepairProcessChain,
} from "../src/director/identity.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import {
  codexRunningModel,
  readAuthorRoster,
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

Deno.test("process identity binds the live PID to its parent and kernel start tick", async () => {
  const self = await readDirectorProcessIdentity(Deno.pid);
  assertEquals(self.pid, Deno.pid);
  assertEquals(self.parent, Deno.ppid);
  assertEquals(/^\d+$/.test(self.startTick), true);
  assertEquals(await readDirectorProcessIdentity(Deno.pid), self);
  const snapshot = await readDirectorProcessSnapshot(Deno.pid);
  assertEquals(snapshot.pid, self.pid);
  assertEquals(snapshot.parent, self.parent);
  assertEquals(snapshot.startTick, self.startTick);
  assertEquals(snapshot.executable, await Deno.realPath(Deno.execPath()));
  assertEquals(snapshot.cwd, await Deno.realPath(Deno.cwd()));
  assertEquals(snapshot.arguments.length > 0, true);
  await assertRejects(() => readDirectorProcessIdentity(0), Error, "Invalid process identity");
  await assertRejects(() => readDirectorProcessIdentity(2_147_483_647), Error, "cannot be read");
});

Deno.test("nested PR route binds its live launcher, exact programs and reserved handoff", async () => {
  const cwd = await Deno.realPath(new URL("../", import.meta.url));
  const deno = await Deno.realPath(Deno.execPath());
  const bash = await Deno.realPath("/bin/bash");
  const launcher = { pid: 1234, parent: 99, startTick: "101" };
  const route = {
    launcher,
    runId: "run",
    key: "pr:WebJamApps/web-jam-tools#12",
    handoffId: "handoff",
    model: "gemini-4-neon-high",
    prompt: "fixture prompt",
    worktree: cwd,
  };
  const handoff = [route.runId, route.key, route.handoffId, route.model, route.prompt];
  const processes = new Map([
    [Deno.pid, {
      pid: Deno.pid,
      parent: 1235,
      startTick: "103",
      executable: deno,
      cwd,
      arguments: ["deno", "run", `${cwd}/src/director/agy_pr_guard.ts`, ...handoff],
    }],
    [1235, {
      pid: 1235,
      parent: 1234,
      startTick: "102",
      executable: bash,
      cwd,
      arguments: ["bash", `${cwd}/scripts/handle-agy-tasks.sh`, "--director-pr-action", ...handoff],
    }],
    [1234, {
      ...launcher,
      executable: deno,
      cwd,
      arguments: [
        "deno",
        "run",
        "scripts/director.ts",
        "launch-pr",
        route.runId,
        route.key,
        route.handoffId,
        route.prompt,
      ],
    }],
  ]);
  const read = (pid: number) => {
    const process = processes.get(pid);
    if (!process) throw new Error("missing process");
    return Promise.resolve(process);
  };
  assertEquals(await verifyDirectorPrProcessChain(route, read), true);
  assertEquals(
    await verifyDirectorPrProcessChain(
      { ...route, launcher: { ...launcher, startTick: "999" } },
      read,
    ),
    false,
  );
  assertEquals(await verifyDirectorPrProcessChain({ ...route, handoffId: "other" }, read), false);
  assertEquals(await verifyDirectorPrProcessChain({ ...route, prompt: "changed" }, read), false);
  processes.get(1235)!.arguments[2] = "--director-resume";
  assertEquals(await verifyDirectorPrProcessChain(route, read), false);
  processes.get(1235)!.arguments[2] = "--director-pr-action";
  processes.get(1235)!.parent = 1236;
  assertEquals(await verifyDirectorPrProcessChain(route, read), false);
});

Deno.test("nested repair route binds the delivery prompt, worker and original command", async () => {
  const cwd = await Deno.realPath(new URL("../", import.meta.url));
  const deno = await Deno.realPath(Deno.execPath()), bash = await Deno.realPath("/bin/bash");
  const launcher = { pid: 1234, parent: 99, startTick: "101" };
  const outer = ["deliver-repair-target", "run", "assignment", "handoff"];
  const route = {
    launcher,
    runId: "run",
    key: "assignment",
    handoffId: "handoff",
    continuationId: "continuation",
    session: "worker",
    model: "gemini-4-neon-high",
    promptDigest: await invocationDigest("target"),
    outerArgsDigest: await invocationDigest(JSON.stringify(outer)),
    worktree: cwd,
  };
  const args = [route.runId, route.key, route.continuationId, route.session, route.model];
  const processes = new Map([
    [Deno.pid, {
      pid: Deno.pid,
      parent: 1235,
      startTick: "103",
      executable: deno,
      cwd,
      arguments: ["deno", "run", `${cwd}/src/director/agy_resume_guard.ts`, ...args],
    }],
    [1235, {
      pid: 1235,
      parent: 1234,
      startTick: "102",
      executable: bash,
      cwd,
      arguments: [
        "bash",
        `${cwd}/scripts/handle-agy-tasks.sh`,
        "--director-resume",
        ...args,
        "target",
      ],
    }],
    [1234, {
      ...launcher,
      executable: deno,
      cwd,
      arguments: ["deno", "run", "scripts/director.ts", ...outer],
    }],
  ]);
  const read = (pid: number) => {
    const process = processes.get(pid);
    if (!process) throw new Error("missing process");
    return Promise.resolve(process);
  };
  assertEquals(await verifyDirectorRepairProcessChain(route, read), true);
  assertEquals(await verifyDirectorRepairProcessChain({ ...route, session: "other" }, read), false);
  assertEquals(
    await verifyDirectorRepairProcessChain({ ...route, handoffId: "other" }, read),
    false,
  );
  assertEquals(
    await verifyDirectorRepairProcessChain({
      ...route,
      promptDigest: await invocationDigest("changed"),
    }, read),
    false,
  );
  assertEquals(
    await verifyDirectorRepairProcessChain({
      ...route,
      launcher: { ...launcher, startTick: "999" },
    }, read),
    false,
  );
});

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

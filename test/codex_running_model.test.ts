import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  findTerraRepairWorker,
  readAuthorRoster,
  resolveSigningAuthor,
  type RunningModelOptions,
  selectTerraRepairWorker,
} from "../src/shared/codex_running_model.ts";

Deno.test("Terra assignment ignores unrelated native children but validates relevant identities", () => {
  const parent = "01a10611-a947-7b00-87b3-414e9e2085eb";
  const otherParent = "01a10611-a947-7b00-87b3-414e9e2085ed";
  const workerId = "01a10611-a947-7b00-87b3-414e9e2085ec";
  const otherId = "01a10611-a947-7b00-87b3-414e9e2085ef";
  const expected = { parent, taskPath: "/root/fix_1907", after: "2026-12-31T12:00:00Z" };
  const meta = (id: string, parentId: string, task: string, originator: string) => ({
    type: "session_meta",
    timestamp: "2026-12-31T12:00:01Z",
    payload: {
      id,
      originator,
      thread_source: "subagent",
      parent_thread_id: parentId,
      source: {
        subagent: { thread_spawn: { parent_thread_id: parentId, agent_path: task, depth: 1 } },
      },
    },
  });
  const snapshot = (id: string, rows: unknown[]) => ({
    path: `rollout-${id}.jsonl`,
    text: rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
  });
  const workerMeta = meta(workerId, parent, expected.taskPath, "codex-tui");
  const worker = snapshot(workerId, [
    workerMeta,
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
    { type: "turn_context", payload: { turn_id: "turn", model: "gpt-6.1-terra", effort: "xhigh" } },
  ]);
  const otherMeta = meta(otherId, otherParent, "/root/other_task", "codex_exec");
  const other = snapshot(otherId, [otherMeta]);
  assertEquals(selectTerraRepairWorker([other, worker], expected).threadId, workerId);
  const plainFragment = { ...other, text: other.text + "plain-text-fragment" };
  assertEquals(selectTerraRepairWorker([plainFragment, worker], expected).threadId, workerId);
  const guardian = {
    type: "session_meta",
    payload: {
      id: otherId,
      thread_source: "guardian_review",
      parent_thread_id: otherParent,
      source: { subagent: { other: "guardian" } },
    },
  };
  assertEquals(
    selectTerraRepairWorker([snapshot(otherId, [guardian]), worker], expected).threadId,
    workerId,
  );
  assertThrows(() =>
    selectTerraRepairWorker([
      snapshot(otherId, [{
        ...guardian,
        payload: { ...guardian.payload, parent_thread_id: parent },
      }]),
      worker,
    ], expected)
  );
  assertThrows(() =>
    selectTerraRepairWorker([
      snapshot(otherId, [{
        ...guardian,
        payload: { ...guardian.payload, parent_thread_id: undefined },
      }]),
      worker,
    ], expected)
  );
  assertThrows(() =>
    selectTerraRepairWorker([
      snapshot(otherId, [{
        ...guardian,
        payload: {
          ...guardian.payload,
          source: {
            subagent: {
              other: "guardian",
              thread_spawn: { parent_thread_id: parent, agent_path: expected.taskPath },
            },
          },
        },
      }]),
      worker,
    ], expected)
  );
  assertThrows(() =>
    selectTerraRepairWorker([snapshot(otherId, [guardian, workerMeta]), worker], expected)
  );
  assertEquals(
    selectTerraRepairWorker([
      snapshot(otherId, [meta(otherId, parent, "/root/other_task", "codex_exec")]),
      worker,
    ], expected).threadId,
    workerId,
  );
  assertThrows(
    () =>
      selectTerraRepairWorker([snapshot(workerId, [
        meta(workerId, parent, expected.taskPath, "codex_exec"),
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
        {
          type: "turn_context",
          payload: { turn_id: "turn", model: "gpt-6.1-terra", effort: "xhigh" },
        },
      ])], expected),
    Error,
    "Invalid Terra worker metadata",
  );
  assertThrows(() =>
    selectTerraRepairWorker([
      snapshot(otherId, [{
        ...otherMeta,
        payload: { ...otherMeta.payload, parent_thread_id: parent },
      }]),
      worker,
    ], expected)
  );
  assertThrows(() =>
    selectTerraRepairWorker([snapshot(otherId, [otherMeta, workerMeta]), worker], expected)
  );
  assertThrows(() => selectTerraRepairWorker([other, worker, worker], expected));
});

Deno.test("Terra assignment selects one active direct worker and refuses copied or changed records", () => {
  const expected = {
    parent: "01a10611-a947-7b00-87b3-414e9e2085eb",
    taskPath: "/root/fix_1907",
    after: "2026-12-31T12:00:00Z",
  };
  const id = "01a10611-a947-7b00-87b3-414e9e2085ec";
  const meta = {
    type: "session_meta",
    timestamp: "2026-12-31T12:00:01Z",
    payload: {
      id,
      thread_source: "subagent",
      source: {
        subagent: {
          thread_spawn: {
            parent_thread_id: expected.parent,
            agent_path: "/root/fix_1907",
            depth: 1,
          },
        },
      },
    },
  };
  const start = { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } };
  const context = {
    type: "turn_context",
    payload: { turn_id: "turn", model: "gpt-6.1-terra", effort: "xhigh" },
  };
  const snapshot = (records: unknown[]) => ({
    path: `rollout-${id}.jsonl`,
    text: records.map((r) => JSON.stringify(r)).join("\n") + "\n",
  });
  const worker = snapshot([meta, start, context]);
  assertEquals(selectTerraRepairWorker([worker], expected), {
    threadId: id,
    path: worker.path,
    turnId: "turn",
  });
  const unrelatedId = "01a10611-a947-7b00-87b3-414e9e2085ef";
  const unrelated = {
    path: `rollout-${unrelatedId}.jsonl`,
    text: JSON.stringify({ type: "session_meta", payload: { id: unrelatedId, source: "cli" } }) +
      '\n{"timestamp":"2026-12-31T12:00:02Z","type":"response_item","payload":',
  };
  assertEquals(selectTerraRepairWorker([unrelated, worker], expected).threadId, id);
  const unreadableRow = {
    ...unrelated,
    text: unrelated.text.split("\n")[0] + '\n{"type":"response_item","payload":bad}\n',
  };
  assertEquals(selectTerraRepairWorker([unreadableRow, worker], expected).threadId, id);
  for (
    const suspect of [
      { ...unrelated, text: '{"type":"session_meta","payload":' },
      {
        ...unrelated,
        text: JSON.stringify({ type: "session_meta", payload: { id: unrelatedId } }) + "\n",
      },
      {
        ...unrelated,
        text: JSON.stringify({
          type: "session_meta",
          payload: { id: unrelatedId, source: "cli", thread_source: "subagent" },
        }) + "\n",
      },
      {
        ...unrelated,
        text: JSON.stringify({
          type: "session_meta",
          payload: { id: unrelatedId, source: "cli", parent_thread_id: expected.parent },
        }) + "\n",
      },
      {
        ...unrelated,
        text: JSON.stringify({
          type: "session_meta",
          payload: { id: unrelatedId, source: "cli", originator: "codex_exec" },
        }) + "\n",
      },
      { ...unrelated, text: unrelated.text.split("\n")[0] + '\n{"type":"session_meta","payload":' },
      { ...unrelated, text: unrelated.text.split("\n")[0] + "\n" + JSON.stringify(meta) + "\n" },
      { ...unrelated, text: unrelated.text.split("\n")[0] + '\n{"unknown":' },
      {
        ...unrelated,
        text: unrelated.text.split("\n")[0] + '\n{"type":"response_item","type":"session_m',
      },
      {
        ...unrelated,
        text: unrelated.text.split("\n")[0] + '\n{"type":"session_meta","payload":{"source":',
      },
    ]
  ) {
    let refused = false;
    try {
      selectTerraRepairWorker([suspect, worker], expected);
    } catch {
      refused = true;
    }
    assertEquals(refused, true);
  }
  for (
    const records of [
      [meta, meta, start, context],
      [meta, start, { ...context, payload: { ...context.payload, effort: "high" } }],
      [meta, start],
      [meta, start, context, { ...context, payload: { ...context.payload, effort: "high" } }],
    ]
  ) {
    let refused = false;
    try {
      selectTerraRepairWorker([snapshot(records)], expected);
    } catch {
      refused = true;
    }
    assertEquals(refused, true);
  }
  let refused = false;
  try {
    selectTerraRepairWorker([worker, worker], expected);
  } catch {
    refused = true;
  }
  assertEquals(refused, true);
  refused = false;
  try {
    selectTerraRepairWorker([{ ...worker, text: worker.text.slice(0, -1) }], expected);
  } catch {
    refused = true;
  }
  assertEquals(refused, true);
});

Deno.test("Terra assignment discovers workers only in the native session store", async () => {
  const home = await Deno.makeTempDir({ prefix: "terra-assignment-" });
  const directory = join(home, "sessions");
  const parent = "01a10611-a947-7b00-87b3-414e9e2085eb";
  const id = "01a10611-a947-7b00-87b3-414e9e2085ec";
  const expected = { parent, taskPath: "/root/fix_1907", after: "2026-12-31T12:00:00Z" };
  const rows = [
    {
      type: "session_meta",
      timestamp: "2026-12-31T12:00:01Z",
      payload: {
        id,
        source: {
          subagent: {
            thread_spawn: { parent_thread_id: parent, agent_path: expected.taskPath, depth: 1 },
          },
        },
      },
    },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
    { type: "turn_context", payload: { turn_id: "turn", model: "gpt-6.1-terra", effort: "xhigh" } },
  ];
  try {
    await Deno.mkdir(directory);
    const path = join(directory, `rollout-${id}.jsonl`);
    const text = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    await Deno.writeTextFile(path, text);
    const options = { env: (name: string) => name === "CODEX_HOME" ? home : undefined };
    assertEquals((await findTerraRepairWorker(expected, options)).threadId, id);
    const unrelatedId = "01a10611-a947-7b00-87b3-414e9e2085ef";
    const unrelatedPath = join(directory, `rollout-${unrelatedId}.jsonl`);
    const unrelatedText =
      JSON.stringify({ type: "session_meta", payload: { id: unrelatedId, source: "cli" } }) +
      '\n{"type":"event_msg","payload":';
    const selectedWithNewUnrelated = await findTerraRepairWorker(expected, {
      ...options,
      readSession: async (file) => {
        if (file === path) await Deno.writeTextFile(unrelatedPath, unrelatedText);
        return await Deno.readTextFile(file);
      },
    });
    assertEquals(selectedWithNewUnrelated.threadId, id);
    await Deno.remove(unrelatedPath);
    await assertRejects(
      () =>
        findTerraRepairWorker(expected, {
          ...options,
          readSession: async (file) => {
            if (file === path) {
              await Deno.writeTextFile(unrelatedPath, '{"type":"session_meta","payload":');
            }
            return await Deno.readTextFile(file);
          },
        }),
      Error,
      "identity",
    );
    await Deno.remove(unrelatedPath);
    let reads = 0;
    await assertRejects(
      () =>
        findTerraRepairWorker(expected, {
          ...options,
          readSession: async (file) => {
            const value = await Deno.readTextFile(file);
            if (file === path && ++reads === 2) {
              return value.replace('"effort":"xhigh"', '"effort":"high"');
            }
            return value;
          },
        }),
      Error,
      "effort",
    );
    await Deno.mkdir(join(directory, "copy"));
    const duplicate = join(directory, "copy", `rollout-${id}.jsonl`);
    await assertRejects(
      () =>
        findTerraRepairWorker(expected, {
          ...options,
          readSession: async (file) => {
            if (file === path) await Deno.writeTextFile(duplicate, text);
            return await Deno.readTextFile(file);
          },
        }),
      Error,
      "exactly one",
    );
    await Deno.remove(duplicate);
    let workerReads = 0;
    await assertRejects(
      () =>
        findTerraRepairWorker(expected, {
          ...options,
          readSession: async (file) => {
            if (file === path && ++workerReads === 2) await Deno.writeTextFile(duplicate, text);
            return await Deno.readTextFile(file);
          },
        }),
      Error,
      "session set changed",
    );
    await assertRejects(() => findTerraRepairWorker(expected, options), Error, "exactly one");
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
import {
  LUNA_SIGNATURE,
  SIGNING_SESSION_ID,
  withSigningFixture,
} from "./support/codex_signing_fixture.ts";
import { runWhoami } from "../scripts/whoami.ts";
import { AGY_IDENTITIES, withAgySigningFixture } from "./support/agy_signing_fixture.ts";

for (const identity of AGY_IDENTITIES) {
  Deno.test(`agy signing binds ${identity.conversationId} despite typed and forced Flash names`, () =>
    withAgySigningFixture(async (options, env) => {
      env.FORCED_PR_AUTHOR = "agy — Gemini Flash";
      assertEquals(await resolveSigningAuthor("agy — Gemini Flash", options), identity.author);
      const output: string[] = [];
      assertEquals(await runWhoami({ ...options, signing: true }, (s) => output.push(s)), 0);
      assertEquals(output, [identity.author]);
    }, identity));
}

for (const key of ["AGY_CONVERSATION_ID", "AGY_MODEL_NAME", "AGY_TRANSCRIPT_PATH"]) {
  Deno.test(`agy signing refuses missing ${key}, not a typed fallback`, () =>
    withAgySigningFixture(async (options, env) => {
      delete env[key];
      await assertRejects(() => resolveSigningAuthor("agy — Gemini Flash", options));
    }));
}

for (const key of ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]) {
  Deno.test(`agy signing refuses competing ${key}`, () =>
    withAgySigningFixture(async (options, env) => {
      env[key] = SESSION_ID;
      await assertRejects(
        () => resolveSigningAuthor("agy — Gemini Flash", options),
        Error,
        "two tools",
      );
    }));
}

Deno.test("agy signing refuses unknown, mismatched, missing and unreadable evidence and ambiguous roster", () =>
  withAgySigningFixture(async (options, env, identityPath) => {
    // A damaged diagnostic log must not disrupt signing when the private identity record is intact.
    await Deno.writeTextFile(
      env.AGY_HOOK_RECORD_PATH,
      `{bad\n{"event":"PreToolUse","toolCall":{"name":"read_file","args":{}}}\n`,
    );
    assertEquals(
      await resolveSigningAuthor("agy — Gemini Flash", options),
      AGY_IDENTITIES[0].author,
    );

    for (const model of ["gemini-4-argon-medium", "gemini-3.8-flash-high"]) {
      env.AGY_MODEL_NAME = model;
      await assertRejects(() => resolveSigningAuthor("agy — Gemini Flash", options));
    }
    env.AGY_MODEL_NAME = AGY_IDENTITIES[0].modelName;
    await assertRejects(() =>
      resolveSigningAuthor(undefined, { ...options, invocationContext: null })
    );
    await assertRejects(
      () =>
        resolveSigningAuthor(undefined, {
          ...options,
          readRoster: async () => [...await readAuthorRoster(), "Gemini Carbon"],
        }),
      Error,
      "Two author roster entries",
    );
    await assertRejects(
      () =>
        resolveSigningAuthor(undefined, {
          ...options,
          readRoster: () => Promise.reject(new Error("unreadable roster")),
        }),
      Error,
      "unreadable roster",
    );
    await Deno.chmod(identityPath, 0o000);
    try {
      await assertRejects(
        () => resolveSigningAuthor(undefined, options),
        Error,
        "Antigravity identity verification failed",
      );
    } finally {
      await Deno.chmod(identityPath, 0o600);
    }
    await Deno.writeTextFile(identityPath, "damaged\n");
    await assertRejects(
      () => resolveSigningAuthor(undefined, options),
      Error,
      "Antigravity identity verification failed",
    );
    await Deno.remove(identityPath);
    await assertRejects(
      () => resolveSigningAuthor("agy — Gemini Flash", options),
      Error,
      "Antigravity identity verification failed",
    );
  }));

const SESSION_ID = "01a10611-a947-7b00-87b3-414e9e2085eb";
for (const author of ["Codex — GPT-6.2 Sol", undefined]) {
  Deno.test(`signing a/b: lookup replaces ${author ?? "missing author"}`, () =>
    withSigningFixture(async (options) => {
      assertEquals(await resolveSigningAuthor(author, options), LUNA_SIGNATURE);
    }));
}

for (const id of [undefined, ""]) {
  Deno.test(`signing c/i: ${id === undefined ? "unset" : "empty"} session preserves typed author`, async () => {
    const options = {
      env: () => id,
      readRoster: () => Promise.reject(new Error("must not look up")),
    };
    assertEquals(await resolveSigningAuthor("Claude Code — Opus", options), "Claude Code — Opus");
    assertEquals(await resolveSigningAuthor(undefined, options), undefined);
  });
}

for (const author of [undefined, "Codex — GPT-6.2 Sol"]) {
  Deno.test(`signing f/g: forced author with lookup refuses ${author ?? "no typed name"}`, () =>
    withSigningFixture(async (options, env) => {
      env.FORCED_PR_AUTHOR = "agy — Gemini Flash (High)";
      await assertRejects(
        () => resolveSigningAuthor(author, options),
        Error,
        "CODEX_THREAD_ID and FORCED_PR_AUTHOR",
      );
    }));
}

Deno.test("signing h: missing session refuses despite a valid typed name", () =>
  withSigningFixture(async (options, _env, sessionPath) => {
    await Deno.remove(sessionPath);
    await assertRejects(
      () => resolveSigningAuthor(LUNA_SIGNATURE, options),
      Error,
      SIGNING_SESSION_ID,
    );
  }));

Deno.test("whoami signing bridge supplies lookup with no typed author and reports conflicts", () =>
  withSigningFixture(async (options, env) => {
    const output: string[] = [];
    const errors: string[] = [];
    assertEquals(
      await runWhoami({ ...options, signing: true }, (s) => output.push(s), (s) => errors.push(s)),
      0,
    );
    assertEquals(output, [LUNA_SIGNATURE]);
    env.FORCED_PR_AUTHOR = "agy — Gemini Flash (High)";
    assertEquals(
      await runWhoami({ ...options, signing: true }, (s) => output.push(s), (s) => errors.push(s)),
      1,
    );
    assertEquals(output, [LUNA_SIGNATURE]);
    assertStringIncludes(errors[0], "CODEX_THREAD_ID and FORCED_PR_AUTHOR");
  }));
const FILE_NAME = `rollout-2026-10-04T04-39-43-${SESSION_ID}.jsonl`;
const LUNA_TURN = '{"type":"turn_context","payload":{"model":"gpt-6-luna"}}';

async function fixture(
  test: (options: RunningModelOptions, path: string, home: string) => Promise<void>,
  text = LUNA_TURN,
) {
  const home = await Deno.makeTempDir({ prefix: "codex-running-model-" });
  const path = join(home, "sessions", "2026", "10", "04", FILE_NAME);
  await Deno.mkdir(join(home, "sessions", "2026", "10", "04"), { recursive: true });
  await Deno.writeTextFile(path, text);
  const env: Record<string, string> = { CODEX_HOME: home, CODEX_THREAD_ID: SESSION_ID };
  try {
    await test({ env: (name) => env[name], readRoster: readAuthorRoster }, path, home);
  } finally {
    await Deno.chmod(path, 0o600).catch(() => {});
    await Deno.remove(home, { recursive: true });
  }
}

async function invoke(options: RunningModelOptions) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runWhoami(options, (text) => stdout.push(text), (text) => stderr.push(text));
  return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
}

async function refuses(options: RunningModelOptions, ...reasons: string[]) {
  const result = await invoke(options);
  assertEquals(result.code, 1);
  assertEquals(result.stdout, "");
  for (const reason of reasons) assertStringIncludes(result.stderr, reason);
}

const successfulCases = [
  {
    case: "Terra resolves its recorded API slug through the sole roster",
    text: '{"type":"turn_context","payload":{"model":"gpt-6.1-terra"}}',
    signature: "Codex — GPT-6.1 Terra",
  },
  { case: "a: one turn", text: LUNA_TURN, signature: "Codex — GPT-6 Luna" },
  {
    case: "b: switch to the newest turn",
    text: `${LUNA_TURN}\n{"type":"turn_context","payload":{"model":"gpt-6.2-sol"}}`,
    signature: "Codex — GPT-6.2 Sol",
  },
  {
    case: "c: Astra",
    text: '{"type":"turn_context","payload":{"model":"gpt-6.3-astra"}}',
    signature: "Codex — GPT-6.3 Astra",
  },
  {
    case: "d: torn last line",
    text: `${LUNA_TURN}\n{"type":"respon`,
    signature: "Codex — GPT-6 Luna",
  },
  {
    case: "e: response_item cannot change the model",
    text: `${LUNA_TURN}\n{"type":"response_item","payload":{"model":"gpt-6.2-sol"}}`,
    signature: "Codex — GPT-6 Luna",
  },
];

for (const example of successfulCases) {
  Deno.test(example.case, () =>
    fixture(async (options) => {
      assertEquals(await invoke(options), { code: 0, stdout: example.signature, stderr: "" });
    }, example.text));
}

Deno.test("f: unrostered model refuses", () =>
  fixture(async (options) => {
    await refuses(options, "gpt-6-sol", "no author roster entry");
  }, '{"type":"turn_context","payload":{"model":"gpt-6-sol"}}'));

Deno.test("g: missing file names the session id", () =>
  fixture(async (options, path) => {
    await Deno.remove(path);
    await refuses(options, SESSION_ID);
  }));

Deno.test("h: duplicate files name both paths", () =>
  fixture(async (options, path, home) => {
    const secondDirectory = join(home, "sessions", "2026", "10", "03");
    await Deno.mkdir(secondDirectory);
    const second = join(secondDirectory, FILE_NAME);
    await Deno.writeTextFile(second, LUNA_TURN);
    await refuses(options, path, second);
  }));

Deno.test("i: no turn_context names the file", () =>
  fixture(async (options, path) => {
    await refuses(options, "No turn_context", path);
  }, '{"type":"response_item","payload":{"model":"gpt-6-luna"}}'));

Deno.test("j: newest turn has no model; no fallback to an earlier turn", () =>
  fixture(async (options, path) => {
    await refuses(options, "newest turn_context has no model", path);
  }, `${LUNA_TURN}\n{"type":"turn_context","payload":{}}`));

Deno.test("k: unreadable mode 000 file names the path", () =>
  fixture(async (options, path) => {
    await Deno.chmod(path, 0o000);
    await refuses(options, "Could not read session file", path);
  }));

for (const id of ["*", "../../x"]) {
  Deno.test(`l: invalid session id ${id} refuses before any file search`, () =>
    fixture(async (options) => {
      // Searching this nonexistent home would report a search failure instead.
      await refuses(
        {
          ...options,
          env: (name) => name === "CODEX_THREAD_ID" ? id : "/does-not-exist",
        },
        "not a session id",
        id,
      );
    }));
}

Deno.test("m: roster probe exits nonzero", () =>
  fixture(async (options) => {
    await refuses(
      {
        ...options,
        readRoster: async () => {
          const result = await new Deno.Command("bash", { args: ["-c", "exit 1"] }).output();
          throw new Error(`exit ${result.code}`);
        },
      },
      "roster could not be read",
      "exit 1",
    );
  }));

Deno.test("n: duplicate normalized roster entries refuse", () =>
  fixture(async (options) => {
    await refuses(
      {
        ...options,
        readRoster: async () => [...await readAuthorRoster(), "gpt-6 luna"],
      },
      "Two author roster entries",
      "gpt-6-luna",
    );
  }));

for (const id of [undefined, ""]) {
  Deno.test(`o: ${id === undefined ? "unset" : "empty"} session id is not Codex`, () =>
    fixture(async (options) => {
      await refuses({ ...options, env: () => id }, "Not a Codex session");
    }));
}

for (const model of ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.2-astra"]) {
  Deno.test(`retired ${model} session refuses to sign (web-jam-tools#1868)`, () =>
    fixture(async (options) => {
      await refuses(options, `Model ${model} has no author roster entry`);
    }, `{"type":"turn_context","payload":{"model":"${model}"}}`));
}

Deno.test("p: real roster probe supplies the normalized model names", async () => {
  const names = (await readAuthorRoster()).map((entry) => entry.toLowerCase().replaceAll(" ", "-"));
  for (const model of ["gpt-6-luna", "gpt-6.2-sol", "gpt-6.3-astra"]) {
    assertEquals(names.filter((name) => name === model).length, 1);
  }
});

Deno.test("whoami task uses scoped permissions with a custom CODEX_HOME", () =>
  fixture(async (_options, _path, home) => {
    const result = await new Deno.Command(Deno.execPath(), {
      args: ["task", "--quiet", "whoami"],
      cwd: new URL("../", import.meta.url).pathname,
      env: { CODEX_HOME: home, CODEX_THREAD_ID: SESSION_ID },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0);
    assertEquals(new TextDecoder().decode(result.stdout), "Codex — GPT-6 Luna\n");
    assertEquals(new TextDecoder().decode(result.stderr), "");
  }));

Deno.test("HOME fallback locates the session when CODEX_HOME is empty", () =>
  fixture(async (options, _path, home) => {
    const userHome = await Deno.makeTempDir({ prefix: "codex-home-fallback-" });
    try {
      await Deno.rename(home, join(userHome, ".codex"));
      const result = await invoke({
        ...options,
        env: (name) => name === "HOME" ? userHome : name === "CODEX_HOME" ? "" : SESSION_ID,
      });
      assertEquals(result, { code: 0, stdout: "Codex — GPT-6 Luna", stderr: "" });
      await Deno.rename(join(userHome, ".codex"), home);
    } finally {
      await Deno.remove(userHome, { recursive: true });
    }
  }));

Deno.test("missing HOME and CODEX_HOME refuses", () =>
  fixture(async (options) => {
    await refuses({
      ...options,
      env: (name) => name === "CODEX_THREAD_ID" ? SESSION_ID : undefined,
    }, "CODEX_HOME and HOME are unset");
  }));

Deno.test("unreadable sessions directory names the search path", () =>
  fixture(async (options, _path, home) => {
    const sessions = join(home, "sessions");
    await Deno.chmod(sessions, 0o000);
    try {
      await refuses(options, "Could not search", sessions);
    } finally {
      await Deno.chmod(sessions, 0o700);
    }
  }));

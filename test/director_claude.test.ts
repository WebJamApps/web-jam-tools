import { assertEquals, assertThrows } from "@std/assert";
import { claudeArguments, ClaudeEvidence, collectClaudeTurn } from "../src/director/claude.ts";

Deno.test("Claude launch and resume preserve independent effort and Ultracode", () => {
  const args = claudeArguments({
    cwd: "/tmp",
    prompt: "continue",
    model: "claude-opus-5-5",
    effort: "high",
    ultracode: true,
    sessionRef: "session-1",
  });
  assertEquals(args.slice(-2), ["--resume", "session-1"]);
  assertEquals(args[args.indexOf("--effort") + 1], "high");
  assertEquals(args[args.indexOf("--settings") + 1], '{"ultracode":true}');
  assertEquals(args.includes("--dangerously-skip-permissions"), false);
  assertEquals(args[args.indexOf("--permission-mode") + 1], "auto");
  assertThrows(() =>
    claudeArguments({
      cwd: "/tmp",
      prompt: "go",
      model: "m",
      effort: "high",
      ultracode: true,
      sessionRef: " ",
    })
  );
});

Deno.test("Claude session identity requires matching main-stream evidence", () => {
  const evidence = new ClaudeEvidence();
  evidence.accept(
    JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "s",
      model: "model",
      permissionMode: "auto",
    }),
  );
  evidence.accept(
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: "helper",
      message: { model: "other" },
    }),
  );
  evidence.accept(
    JSON.stringify({ type: "assistant", parent_tool_use_id: null, message: { model: "model" } }),
  );
  evidence.accept(JSON.stringify({ type: "result", session_id: "s", modelUsage: { other: {} } }));
  assertEquals(evidence.evidence(0), {
    exitCode: 0,
    observedPermissionMode: "auto",
    sessionRef: "s",
    reportedModel: "model",
  });
  assertEquals(evidence.evidence(0, "different"), {
    exitCode: 0,
    observedPermissionMode: "auto",
    sessionRef: "s",
  });
  evidence.accept("not json");
  assertEquals(evidence.evidence(0), {
    exitCode: 0,
    observedPermissionMode: "auto",
    sessionRef: "s",
  });
});

Deno.test("missing or conflicting main identity cannot verify a launch", () => {
  const evidence = new ClaudeEvidence();
  evidence.accept(
    JSON.stringify({
      type: "system",
      subtype: "init",
      session_id: "s",
      model: "expected",
      permissionMode: "auto",
    }),
  );
  assertEquals(evidence.evidence(0), {
    exitCode: 0,
    observedPermissionMode: "auto",
    sessionRef: "s",
  });
  evidence.accept(
    JSON.stringify({
      type: "assistant",
      parent_tool_use_id: null,
      message: { model: "different" },
    }),
  );
  assertEquals(evidence.evidence(0), {
    exitCode: 0,
    observedPermissionMode: "auto",
    sessionRef: "s",
  });
});

Deno.test("deferred and denied tools cannot be mistaken for a completed turn", () => {
  for (
    const result of [
      { stop_reason: "tool_deferred" },
      { stop_reason: "tool_deferred_unavailable" },
      { permission_denials: [{ tool_name: "write" }] },
    ]
  ) {
    const evidence = new ClaudeEvidence();
    evidence.accept(
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "s",
        model: "m",
        permissionMode: "auto",
      }),
    );
    evidence.accept(JSON.stringify({ type: "assistant", message: { model: "m" } }));
    evidence.accept(
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        session_id: "s",
        ...result,
      }),
    );
    assertEquals(evidence.outcome(0).turn, "blocked");
  }
});

Deno.test("conflicting, malformed or out-of-order events preserve only observed session", () => {
  const init = {
    type: "system",
    subtype: "init",
    session_id: "s",
    model: "m",
    permissionMode: "auto",
  };
  const assistant = { type: "assistant", session_id: "s", message: { model: "m" } };
  const result = { type: "result", session_id: "s", subtype: "success", is_error: false };
  for (
    const stream of [
      [assistant, init, result],
      [init, { ...assistant, session_id: "other" }, result],
      [init, assistant, { ...result, session_id: "other" }],
      [init, assistant, { ...result, permission_denials: "invalid" }],
      [init, assistant, result, assistant],
    ]
  ) {
    const evidence = new ClaudeEvidence();
    for (const event of stream) evidence.accept(JSON.stringify(event));
    const observedPermissionMode = stream[0] === init ? "auto" : "unknown";
    assertEquals(evidence.outcome(0), {
      evidence: { exitCode: 0, observedPermissionMode, sessionRef: "s" },
      turn: "unknown",
    });
  }
});

Deno.test("oversized output stops the process and retains the observed session only", async () => {
  let signal: number | Deno.Signal | undefined;
  const encoder = new TextEncoder();
  const init = JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "s",
    model: "m",
    permissionMode: "auto",
  });
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(init + "\n" + "x".repeat(1024 * 1024 + 1)));
      controller.close();
    },
  });
  const result = await collectClaudeTurn({
    stdout,
    status: Promise.resolve({ success: false, code: 137, signal: "SIGKILL" }),
    kill: (value) => {
      signal = value;
    },
  });
  assertEquals(signal, "SIGKILL");
  assertEquals(result, {
    evidence: { exitCode: 137, observedPermissionMode: "auto", sessionRef: "s" },
    turn: "unknown",
  });
});

Deno.test("a turn outside auto mode stops at once and keeps the reported mode", async () => {
  const init = { type: "system", subtype: "init", session_id: "s", model: "m" };
  const rest = [
    { type: "assistant", session_id: "s", message: { model: "m" } },
    { type: "result", session_id: "s", subtype: "success", is_error: false },
  ];
  for (
    const [reported, saved] of [
      [undefined, "unknown"],
      [7, "unknown"],
      ["", "unknown"],
      ["two words", "unknown"],
      ["acceptEdits", "acceptEdits"],
      ["bypassPermissions", "bypassPermissions"],
      ["auto", "auto"],
    ] as const
  ) {
    // The second stream ends inside the opening event, before a newline.
    for (const complete of [true, false]) {
      const signals: unknown[] = [], starts: unknown[] = [];
      const rows = [{ ...init, permissionMode: reported }, ...(complete ? rest : [])];
      const text = rows.map((row) => JSON.stringify(row)).join("\n") + (complete ? "\n" : "");
      const result = await collectClaudeTurn(
        {
          stdout: ReadableStream.from([new TextEncoder().encode(text)]),
          status: Promise.resolve({ code: 0 }),
          kill: (signal) => {
            signals.push(signal);
          },
        },
        undefined,
        (event) => {
          starts.push(event);
          return Promise.resolve();
        },
      );
      const finished = saved === "auto" && complete;
      assertEquals(result.evidence.observedPermissionMode, saved);
      assertEquals(signals, saved === "auto" ? [] : ["SIGKILL"]);
      assertEquals(result.turn, finished ? "finished" : "unknown");
      assertEquals(result.evidence.reportedModel, finished ? "m" : undefined);
      assertEquals(starts.length, finished ? 1 : 0);
    }
  }
});

Deno.test("a turn without a readable opening event stops at once with an unknown mode", async () => {
  const row = (value: unknown) => JSON.stringify(value) + "\n";
  const init = row({
    type: "system",
    subtype: "init",
    session_id: "s",
    model: "m",
    permissionMode: "auto",
  });
  const assistant = row({ type: "assistant", session_id: "s", message: { model: "m" } });
  const result = row({ type: "result", session_id: "s", subtype: "success", is_error: false });
  const user = row({ type: "user", session_id: "s", message: { role: "user", content: [] } });
  const hook = row({
    type: "system",
    subtype: "hook_started",
    hook_event: "SessionStart",
    session_id: "s",
  });
  const startup = [
    hook,
    row({ type: "system", subtype: "hook_progress", hook_event: "SessionStart", session_id: "s" }),
    row({ type: "system", subtype: "hook_response", hook_event: "Setup", session_id: "s" }),
    row({ type: "system", subtype: "plugin_install", status: "started", session_id: "s" }),
  ];
  // Each is a system event, but none is one that Claude Code sends while it starts.
  const malformed = [
    {},
    { subtype: null },
    { subtype: 7 },
    { subtype: "" },
    { subtype: "Init" },
    { subtype: "status" },
    { subtype: "hook_started" },
    { subtype: "hook_started", hook_event: "PreToolUse" },
    { subtype: ["plugin_install"] },
  ].map((fields) =>
    row({ type: "system", session_id: "s", model: "m", permissionMode: "acceptEdits", ...fields })
  );
  for (
    // The number is how many of the chunks are read before the worker is stopped.
    const [chunks, reads, mode] of [
      ...malformed.flatMap((bad) =>
        [
          [[bad, assistant, result], 1, "unknown"],
          [[bad, init, assistant, result], 1, "unknown"],
          [[hook, bad, init, assistant, result], 2, "unknown"],
        ] as const
      ),
      [[assistant, result], 1, "unknown"],
      [[assistant, init, result], 1, "unknown"],
      [[user, init, assistant, result], 1, "unknown"],
      [["not json\n", init, assistant, result], 1, "unknown"],
      [["[]\n", init, assistant, result], 1, "unknown"],
      [[init.slice(0, 40) + "\n", assistant, result], 1, "unknown"],
      [[hook, assistant, result], 2, "unknown"],
      [["x".repeat(1024 * 1024 + 1), init], 1, "unknown"],
      // The stream ends before any opening event.
      [[], 0, "unknown"],
      [[hook], 1, "unknown"],
      [["not json"], 1, "unknown"],
      [[init.slice(0, 40)], 1, "unknown"],
      // Claude Code's own startup events can come first.
      [[hook, init, assistant, result], 4, "auto"],
      [[...startup, init, assistant, result], 7, "auto"],
    ] as const
  ) {
    const signals: unknown[] = [], starts: unknown[] = [];
    let read = 0;
    const outcome = await collectClaudeTurn(
      {
        stdout: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (read < chunks.length) controller.enqueue(new TextEncoder().encode(chunks[read++]));
            else controller.close();
          },
        }, { highWaterMark: 0 }),
        status: Promise.resolve({ code: 0 }),
        kill: (signal) => {
          signals.push(signal);
        },
      },
      undefined,
      (event) => {
        starts.push(event);
        return Promise.resolve();
      },
    );
    const name = chunks.map((chunk) => chunk.slice(0, 120)).join("");
    assertEquals(outcome.evidence.observedPermissionMode, mode, name);
    assertEquals(outcome.turn, mode === "auto" ? "finished" : "unknown", name);
    assertEquals(outcome.evidence.reportedModel, mode === "auto" ? "m" : undefined, name);
    assertEquals(signals, mode === "auto" ? [] : ["SIGKILL"], name);
    assertEquals(starts.length, mode === "auto" ? 1 : 0, name);
    assertEquals(read, reads, name);
  }
});

Deno.test("only a rejected structured rate event records a limit and reset", () => {
  const build = (status: string) => {
    const evidence = new ClaudeEvidence();
    evidence.accept(
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "s",
        model: "m",
        permissionMode: "auto",
      }),
    );
    evidence.accept(
      JSON.stringify({ type: "assistant", session_id: "s", message: { model: "m" } }),
    );
    evidence.accept(
      JSON.stringify({
        type: "rate_limit_event",
        session_id: "s",
        rate_limit_info: { status, resetsAt: 1797700000, errorCode: "credits_required" },
      }),
    );
    evidence.accept(
      JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s" }),
    );
    return evidence.outcome(0);
  };
  assertEquals(build("allowed_warning").turn, "finished");
  const limited = build("rejected");
  assertEquals(limited.turn, "blocked");
  assertEquals(limited.quota?.resetAt, new Date(1797700000 * 1000).toISOString());
  assertEquals(JSON.stringify(limited).includes("credits_required"), false);
});

Deno.test("applied Claude settings come from the main session and preserve unknown Ultracode", async () => {
  const { observeClaudeSettings } = await import("../src/director/claude.ts");
  const home = await Deno.makeTempDir({ prefix: "director-claude-settings-" });
  try {
    const dir = `${home}/.claude/projects/work`;
    await Deno.mkdir(dir, { recursive: true });
    const path = `${dir}/session.jsonl`;
    const rows = [
      { type: "user", sessionId: "session", message: { role: "user", content: "work" } },
      {
        type: "assistant",
        sessionId: "session",
        effort: "high",
        perTurnEffort: "high",
        message: { role: "assistant", model: "claude-opus-5-5" },
      },
    ];
    await Deno.writeTextFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    assertEquals(await observeClaudeSettings("session", "claude-opus-5-5", home), {
      effort: "high",
      ultracode: "unknown",
    });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        type: "attachment",
        sessionId: "session",
        attachment: { type: "ultra_effort_enter" },
      }) + "\n",
      { append: true },
    );
    assertEquals(await observeClaudeSettings("session", "claude-opus-5-5", home), {
      effort: "high",
      ultracode: "on",
    });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        type: "user",
        sessionId: "session",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool", content: "done" }],
        },
      }) + "\n",
      { append: true },
    );
    assertEquals(await observeClaudeSettings("session", "claude-opus-5-5", home), {
      effort: "high",
      ultracode: "on",
    });
    await Deno.writeTextFile(path, JSON.stringify(rows[0]) + "\n", { append: true });
    assertEquals(await observeClaudeSettings("session", "claude-opus-5-5", home), {
      effort: "unknown",
      ultracode: "unknown",
    });
    await Deno.writeTextFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", {
      append: true,
    });
    assertEquals(await observeClaudeSettings("session", "claude-opus-5-5", home), {
      effort: "high",
      ultracode: "unknown",
    });
    rows[1].perTurnEffort = "xhigh";
    await Deno.writeTextFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    assertEquals(await observeClaudeSettings("session", "claude-opus-5-5", home), {
      effort: "unknown",
      ultracode: "unknown",
    });
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

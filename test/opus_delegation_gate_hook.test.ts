import {
  claudeRows,
  historyFixture,
  hookTestHome,
  json,
  linkDelivery,
  offer,
} from "./fixtures/agent_messages.ts";
const home = hookTestHome();
// opus_delegation_gate_hook.test.ts — web-jam-tools#641
//
// Exercises hooks/opus-delegation-gate.sh end-to-end by shelling out to it
// (Deno.Command) with mocked PreToolUse JSON on stdin, plus real temp
// transcript JSONL files standing in for Claude Code's actual transcript.

import { assert, assertEquals } from "@std/assert";
import { folderCases, verifyFolderRow } from "./helpers/write_folder_cases.ts";

for (const [index, row] of folderCases("/repo", "/scratch", "/home/test").entries()) {
  Deno.test(`folder design table, Fable: ${row.name}`, () =>
    verifyFolderRow(index, "opus-delegation-gate"));
}

const SCRIPT_PATH = new URL(
  "../hooks/opus-delegation-gate.sh",
  import.meta.url,
).pathname;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runHook(
  payload: Record<string, unknown>,
  env: Record<string, string> = {},
  args = [SCRIPT_PATH],
): Promise<RunResult> {
  const input = JSON.stringify(payload);
  const cmd = new Deno.Command("bash", {
    args,
    // CircleCI's Bash startup file can prepend real binaries ahead of the test fixtures,
    // and live ~/.claude/state/workflow-switch.json must not release unrelated test cases.
    env: {
      HOME: home,
      WORKFLOW_SWITCH_PATH: "/nonexistent/workflow-switch.json",
      WORKFLOW_SWITCH_LOG_PATH: "/nonexistent/workflow-switch.log",
      ...env,
      BASH_ENV: "",
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

async function withTranscript(
  lines: Record<string, unknown>[],
  fn: (path: string) => Promise<void>,
): Promise<void> {
  const path = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    await Deno.writeTextFile(
      path,
      json(...claudeRows(path.split("/").at(-1)!.slice(0, -6), lines)),
    );
    await fn(path);
  } finally {
    await Deno.remove(path);
  }
}

// Claude Code marks a prompt Josh actually sent `origin.kind: "human"`; only those carry approval
// (web-jam-tools#965).
function userTurn(content: string): Record<string, unknown> {
  return { type: "user", origin: { kind: "human" }, message: { role: "user", content } };
}

function notificationTurn(content: string): Record<string, unknown> {
  return {
    type: "user",
    origin: { kind: "task-notification" },
    promptSource: "system",
    message: { role: "user", content },
  };
}

function metaTurn(content: string): Record<string, unknown> {
  return { type: "user", isMeta: true, message: { role: "user", content } };
}

function workIssueTurn(args: string): Record<string, unknown> {
  return userTurn(
    `<command-message>work-issue</command-message>\n<command-name>/work-issue</command-name>\n<command-args>${args}</command-args>`,
  );
}

// A stand-in `gh` on PATH for the D-7 cases, with its own label cache directory: issue 1 is labeled
// Opus, issue 2 Sonnet, issue 3 Fable, and any other number fails to look up.
async function withFakeGh(fn: (env: Record<string, string>) => Promise<void>): Promise<void> {
  const bin = await Deno.makeTempDir();
  const cache = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      `${bin}/gh`,
      `#!/usr/bin/env bash\ncase "$3" in\n  1) echo '{"labels":[{"name":"Opus"}]}' ;;\n  2) echo '{"labels":[{"name":"Sonnet"}]}' ;;\n  3) echo '{"labels":[{"name":"Fable"}]}' ;;\n  *) exit 1 ;;\nesac\n`,
    );
    await Deno.chmod(`${bin}/gh`, 0o755);
    await fn({ PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`, OPUS_GATE_CACHE_DIR: cache });
  } finally {
    await Deno.remove(bin, { recursive: true });
    await Deno.remove(cache, { recursive: true });
  }
}

function assistantTurn(model: string, content = "understood"): Record<string, unknown> {
  return { type: "assistant", message: { role: "assistant", model, content } };
}

function sidechainTurn(model: string, content = "subagent response"): Record<string, unknown> {
  return { type: "assistant", isSidechain: true, message: { role: "assistant", model, content } };
}

function assertDenied(stdout: string, expectedInReason: string[] = []): void {
  assert(stdout.trim().length > 0, "expected non-empty output on deny");
  const parsed = JSON.parse(stdout);
  assertEquals(
    parsed.hookSpecificOutput?.permissionDecision,
    "deny",
    `expected a deny decision, got: ${stdout}`,
  );
  const reason = parsed.hookSpecificOutput?.permissionDecisionReason as string;
  assert(
    typeof reason === "string" && reason.length > 0,
    "expected permissionDecisionReason string",
  );
  for (const needle of expectedInReason) {
    assert(
      reason.includes(needle),
      `expected reason to contain "${needle}", got:\n${reason}`,
    );
  }
}

function assertAllowed(res: RunResult): void {
  assertEquals(res.code, 0, `expected exit code 0, got ${res.code}: ${res.stderr}`);
  if (res.stdout.trim()) {
    const output = JSON.parse(res.stdout).hookSpecificOutput;
    assertEquals(output.hookEventName, "PreToolUse");
    assertEquals(output.permissionDecision, undefined);
    assert(typeof output.additionalContext === "string" && output.additionalContext.length > 0);
  }
}

function assertAllowedWithNote(res: RunResult, expected: string): void {
  assertAllowed(res);
  const note = JSON.parse(res.stdout).hookSpecificOutput.additionalContext;
  assert(note.includes(expected), note);
  assert(note.includes("hand it to Opus or a cheaper model"), note);
  assert(!res.stderr.trim(), "the note belongs in agent context, not terminal stderr");
}

// Target file inside the current repository
const IN_REPO_FILE = SCRIPT_PATH;

// --- Step 1: Subagent tool call allowed ---

Deno.test("subagent tool call (agent_id present) is allowed immediately without transcript check", async () => {
  const res = await runHook({
    agent_id: "agent-sonnet-subagent-1",
    tool_input: { file_path: IN_REPO_FILE },
    // invalid transcript_path would fail if checked
    transcript_path: "/nonexistent/transcript.jsonl",
  });
  assertAllowed(res);
});

Deno.test("subagent tool call (agent_id present) is still allowed under permission_mode 'default'", async () => {
  const res = await runHook({
    agent_id: "agent-sonnet-subagent-1",
    permission_mode: "default",
    tool_input: { file_path: IN_REPO_FILE },
    transcript_path: "/nonexistent/transcript.jsonl",
  });
  assertAllowed(res);
});

// --- Auto mode: subagent calls (D-6, web-jam-tools#965) ---
//
// Each case builds a real session layout: <root>/sess.jsonl plus
// <root>/sess/subagents/agent-<id>.{jsonl,meta.json}. The payload passes the MAIN transcript as
// transcript_path, which is what Claude Code 2.1.267 sends; the shape case also passes the
// subagent's own jsonl. Case (b) is the web-jam-tools#663 regression guard: a Fable subagent
// that Fable started without Josh asking is still refused.

interface AgentSpec {
  id: string;
  meta?: Record<string, unknown>;
  lines?: Record<string, unknown>[];
}

interface Session {
  mainPath: string;
  agentPath: (id: string) => string;
}

async function withSession(
  main: Record<string, unknown>[],
  agents: AgentSpec[],
  fn: (session: Session) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir();
  const subagentsDir = `${root}/sess/subagents`;
  const toJsonl = (lines: Record<string, unknown>[]) =>
    lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  try {
    await Deno.mkdir(subagentsDir, { recursive: true });
    await Deno.writeTextFile(`${root}/sess.jsonl`, json(...claudeRows("sess", main)));
    for (const agent of agents) {
      if (agent.meta) {
        await Deno.writeTextFile(
          `${subagentsDir}/agent-${agent.id}.meta.json`,
          JSON.stringify(agent.meta),
        );
      }
      if (agent.lines) {
        await Deno.writeTextFile(`${subagentsDir}/agent-${agent.id}.jsonl`, toJsonl(agent.lines));
      }
    }
    await fn({
      mainPath: `${root}/sess.jsonl`,
      agentPath: (id) => `${subagentsDir}/agent-${id}.jsonl`,
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

function spawnTurn(toolUseId: string): Record<string, unknown> {
  return {
    type: "assistant",
    message: {
      role: "assistant",
      model: "claude-fable-5-2",
      content: [{ type: "tool_use", id: toolUseId, name: "Agent", input: {} }],
    },
  };
}

function agentMeta(
  model: string,
  toolUseId: string,
  parentAgentId: string | null = null,
): Record<string, unknown> {
  return {
    agentType: "general-purpose",
    model,
    toolUseId,
    parentAgentId,
    spawnDepth: parentAgentId ? 2 : 1,
  };
}

function subagentCall(agentId: string, transcript_path: string): Record<string, unknown> {
  return {
    agent_id: agentId,
    permission_mode: "auto",
    tool_input: { file_path: IN_REPO_FILE },
    transcript_path,
  };
}

Deno.test("(a) auto mode: a Sonnet subagent's edit proceeds", async () => {
  await withSession(
    [userTurn("fix this with a subagent"), spawnTurn("toolu_a")],
    [{ id: "s1", meta: agentMeta("sonnet", "toolu_a") }],
    async ({ mainPath }) => assertAllowed(await runHook(subagentCall("s1", mainPath))),
  );
});

Deno.test("(b) auto mode: a Fable subagent whose spawning human prompt carries no approval is refused", async () => {
  await withSession(
    [userTurn("please fix this file"), spawnTurn("toolu_b")],
    [{ id: "o1", meta: agentMeta("fable", "toolu_b") }],
    async ({ mainPath }) => {
      const res = await runHook(subagentCall("o1", mainPath));
      assertEquals(res.code, 0);
      assertDenied(res.stdout, [IN_REPO_FILE, "refused a subagent's write", "neither contains"]);
    },
  );
});

Deno.test("(c) auto mode: a Fable subagent spawned by a 'fable edit ok' prompt proceeds after later prompts lack it", async () => {
  await withSession(
    [
      userTurn("fable edit ok — spawn an agent to fix it"),
      spawnTurn("toolu_c"),
      assistantTurn("claude-fable-5-2"),
      userTurn("how is it going?"),
    ],
    [{ id: "o1", meta: agentMeta("fable", "toolu_c") }],
    async ({ mainPath }) => assertAllowed(await runHook(subagentCall("o1", mainPath))),
  );
});

Deno.test("(d) auto mode: a Fable subagent whose spawning prompt asks for a Fable subagent proceeds", async () => {
  await withSession(
    [userTurn("dispatch to a Fable subagent"), spawnTurn("toolu_d")],
    [{ id: "o1", meta: agentMeta("fable", "toolu_d") }],
    async ({ mainPath }) => assertAllowed(await runHook(subagentCall("o1", mainPath))),
  );
});

Deno.test("(e) auto mode: a nested Sonnet subagent under a Fable subagent proceeds", async () => {
  await withSession(
    [userTurn("please fix this file"), spawnTurn("toolu_e")],
    [{ id: "o1", meta: agentMeta("fable", "toolu_e") }, {
      id: "s2",
      meta: agentMeta("sonnet", "toolu_inner", "o1"),
    }],
    async ({ mainPath }) => assertAllowed(await runHook(subagentCall("s2", mainPath))),
  );
});

Deno.test("(f) auto mode: a nested Fable subagent under an authorized Fable subagent proceeds", async () => {
  await withSession(
    [userTurn("fable edit ok, use a subagent"), spawnTurn("toolu_f")],
    [{ id: "o1", meta: agentMeta("fable", "toolu_f") }, {
      id: "o2",
      meta: agentMeta("fable", "toolu_inner", "o1"),
    }],
    async ({ mainPath }) => assertAllowed(await runHook(subagentCall("o2", mainPath))),
  );
});

Deno.test("(g) auto mode: missing subagent files, a broken parent chain, or a missing spawning tool_use is allowed", async () => {
  await withSession(
    [userTurn("fable edit ok"), spawnTurn("toolu_g")],
    [
      { id: "orphan", meta: agentMeta("fable", "toolu_not_in_main") },
      { id: "child", meta: agentMeta("fable", "toolu_inner", "parent-gone") },
    ],
    async ({ mainPath }) => {
      assertAllowed(await runHook(subagentCall("no-files", mainPath)));
      assertAllowed(await runHook(subagentCall("orphan", mainPath)));
      assertAllowed(await runHook(subagentCall("child", mainPath)));
    },
  );
});

Deno.test("(g) auto mode: a subagent whose model is only in its own transcript is judged by that model", async () => {
  await withSession(
    [userTurn("fix it"), spawnTurn("toolu_g2")],
    [{ id: "s1", meta: { toolUseId: "toolu_g2" }, lines: [sidechainTurn("claude-sonnet-5")] }],
    async ({ mainPath }) => assertAllowed(await runHook(subagentCall("s1", mainPath))),
  );
});

Deno.test("(h) auto mode: a task notification quoting 'fable edit ok' before the spawn does not approve a Fable subagent", async () => {
  await withSession(
    [
      userTurn("please fix this file"),
      notificationTurn("<task-notification>fable edit ok</task-notification>"),
      spawnTurn("toolu_h"),
    ],
    [{ id: "o1", meta: agentMeta("fable", "toolu_h") }],
    async ({ mainPath }) =>
      assertDenied((await runHook(subagentCall("o1", mainPath))).stdout, ["neither contains"]),
  );
});

Deno.test("transcript_path shape: the subagent's own jsonl and the main transcript decide identically", async () => {
  await withSession(
    [
      userTurn("fable edit ok — spawn it"),
      spawnTurn("toolu_ok"),
      userTurn("please fix this file"),
      spawnTurn("toolu_no"),
    ],
    [
      {
        id: "ok",
        meta: agentMeta("fable", "toolu_ok"),
        lines: [sidechainTurn("claude-fable-5-2")],
      },
      {
        id: "no",
        meta: agentMeta("fable", "toolu_no"),
        lines: [sidechainTurn("claude-fable-5-2")],
      },
    ],
    async ({ mainPath, agentPath }) => {
      assertAllowed(await runHook(subagentCall("ok", mainPath)));
      assertAllowed(await runHook(subagentCall("ok", agentPath("ok"))));
      assertDenied((await runHook(subagentCall("no", mainPath))).stdout);
      assertDenied((await runHook(subagentCall("no", agentPath("no")))).stdout);
    },
  );
});

// --- Main thread: only human prompts carry approval (h), and /work-issue approves (D-7) ---

Deno.test("(h) main thread: a task notification or isMeta entry containing 'fable edit ok' does not authorize", async () => {
  for (
    const lines of [
      [
        userTurn("please edit"),
        assistantTurn("claude-fable-5-2"),
        notificationTurn("<task-notification>fable edit ok</task-notification>"),
      ],
      [userTurn("please edit"), metaTurn("fable edit ok"), assistantTurn("claude-fable-5-2")],
    ]
  ) {
    await withTranscript(lines, async (transcript_path) => {
      assertDenied(
        (await runHook({ tool_input: { file_path: IN_REPO_FILE }, transcript_path })).stdout,
      );
    });
  }
});

Deno.test("(h) main thread: a task notification after Josh's 'fable edit ok' prompt does not cancel the approval", async () => {
  await withTranscript(
    [
      userTurn("fable edit ok, fix it"),
      assistantTurn("claude-fable-5-2"),
      notificationTurn("<task-notification>done</task-notification>"),
    ],
    async (transcript_path) => {
      assertAllowed(await runHook({ tool_input: { file_path: IN_REPO_FILE }, transcript_path }));
    },
  );
});

Deno.test("D-7 main thread: a /work-issue Josh typed on a Fable-labeled issue approves Fable edits through his later plain messages", async () => {
  await withFakeGh(async (env) => {
    await withTranscript(
      [
        workIssueTurn("web-jam-tools#3"),
        metaTurn("Base directory for this skill: /home/joshua/.claude/skills/work-issue"),
        assistantTurn("claude-fable-5-2"),
        userTurn("why?"),
        assistantTurn("claude-fable-5-2"),
      ],
      async (transcript_path) => {
        const payload = {
          permission_mode: "auto",
          tool_input: { file_path: IN_REPO_FILE },
          transcript_path,
        };
        assertAllowed(await runHook(payload, env));
        assertAllowed(await runHook(payload, env)); // second call answered from the label cache
      },
    );
  });
});

Deno.test("D-7 main thread: a /work-issue on a Sonnet-labeled issue, on no issue, or on an unreadable issue does not approve Fable", async () => {
  await withFakeGh(async (env) => {
    for (
      const args of [
        "web-jam-tools#2",
        "when the label is Fable = Fable can edit",
        "web-jam-tools#99",
      ]
    ) {
      await withTranscript(
        [workIssueTurn(args), assistantTurn("claude-fable-5-2")],
        async (transcript_path) => {
          assertDenied(
            (await runHook({ tool_input: { file_path: IN_REPO_FILE }, transcript_path }, env))
              .stdout,
          );
        },
      );
    }
  });
});

Deno.test("D-7 main thread: another slash command after /work-issue ends the approval", async () => {
  await withFakeGh(async (env) => {
    for (
      const later of [
        userTurn(
          "<command-message>pr-review</command-message>\n<command-name>/pr-review</command-name>",
        ),
        { type: "user", message: { role: "user", content: "<command-name>/model</command-name>" } },
      ]
    ) {
      await withTranscript(
        [
          workIssueTurn("web-jam-tools#1"),
          assistantTurn("claude-fable-5-2"),
          later,
          assistantTurn("claude-fable-5-2"),
        ],
        async (transcript_path) => {
          assertDenied(
            (await runHook({ tool_input: { file_path: IN_REPO_FILE }, transcript_path }, env))
              .stdout,
          );
        },
      );
    }
  });
});

Deno.test("main-thread (no agent_id) Fable call under permission_mode 'auto' is denied without escape phrase (unchanged baseline)", async () => {
  await withTranscript(
    [userTurn("please edit this file directly"), assistantTurn("claude-fable-5-2")],
    async (transcript_path) => {
      const res = await runHook({
        permission_mode: "auto",
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertEquals(res.code, 0);
      assertDenied(res.stdout);
    },
  );
});

// --- Step 2: No target path in tool input allowed ---

Deno.test("tool call without file_path or notebook_path or path is allowed", async () => {
  const res = await runHook({
    tool_input: {},
    transcript_path: "/nonexistent/transcript.jsonl",
  });
  assertAllowed(res);
});

// --- Step 3: Target path outside git working tree allowed ---

Deno.test("target path outside any git repository is allowed", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const outOfRepoFile = `${tempDir}/notes.txt`;
    const res = await runHook({
      tool_input: { file_path: outOfRepoFile },
      // invalid transcript_path would fail if checked
      transcript_path: "/nonexistent/transcript.jsonl",
    });
    assertAllowed(res);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// --- Step 5: Session model is not Fable allowed ---

Deno.test("in-repo write by Sonnet main session is allowed", async () => {
  await withTranscript(
    [userTurn("please edit code"), assistantTurn("claude-sonnet-4-6")],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertAllowed(res);
    },
  );
});

Deno.test("in-repo write by Haiku main session is allowed", async () => {
  await withTranscript(
    [userTurn("please edit code"), assistantTurn("claude-haiku-3-5")],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertAllowed(res);
    },
  );
});

Deno.test("in-repo write by gpt-6-luna main session is allowed (web-jam-tools#1140)", async () => {
  await withTranscript(
    [userTurn("please edit code"), assistantTurn("gpt-6-luna")],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertAllowed(res);
    },
  );
});

Deno.test("in-repo write by gpt-6-sol main session is allowed (web-jam-tools#1140)", async () => {
  await withTranscript(
    [userTurn("please edit code"), assistantTurn("gpt-6-sol")],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertAllowed(res);
    },
  );
});

Deno.test("in-repo write by gpt-6-astra main session is allowed (web-jam-tools#1140)", async () => {
  await withTranscript(
    [userTurn("please edit code"), assistantTurn("gpt-6-astra")],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertAllowed(res);
    },
  );
});

Deno.test("in-repo write by claude-fable-5-2 main session without Josh's choice of Fable is denied (web-jam-tools#1140)", async () => {
  await withTranscript(
    [
      userTurn("please edit this file directly"),
      assistantTurn("claude-fable-5-2"),
    ],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertEquals(res.code, 0);
      assertDenied(res.stdout, [
        IN_REPO_FILE,
        "This session runs on Fable",
      ]);
    },
  );
});

// --- Step 6: Escape phrase 'fable edit ok' present in latest user message ---

Deno.test("Fable session is allowed when latest user message contains 'fable edit ok'", async () => {
  await withTranscript(
    [
      userTurn("fable edit ok, go ahead and fix this file"),
      assistantTurn("claude-fable-5-2"),
    ],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertAllowed(res);
    },
  );
});

Deno.test("Fable session with NotebookEdit is allowed when latest user message contains 'fable edit ok'", async () => {
  await withTranscript(
    [
      userTurn("fable edit ok — edit notebook"),
      assistantTurn("claude-fable-5-2"),
    ],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { notebook_path: IN_REPO_FILE },
        transcript_path,
      });
      assertAllowed(res);
    },
  );
});

// --- Step 7: Refusals (denials) ---

Deno.test("Fable main session in-repo write without escape phrase is denied with complete refusal message", async () => {
  await withTranscript(
    [
      userTurn("please edit this file directly"),
      assistantTurn("claude-fable-5-2"),
    ],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertEquals(res.code, 0);
      assertDenied(res.stdout, [
        IN_REPO_FILE,
        "This session runs on Fable",
        "a /work-issue he typed on an issue he labeled Fable",
        "a /fix-pr he typed naming a pull request",
        "fable edit ok",
        "fable edit off",
        'An Opus or Sol label, or "opus edit ok", does not choose Fable.',
        "Opus, Sonnet or Haiku in Claude Code, or agy",
      ]);
    },
  );
});

Deno.test("Fable session where the escape phrase was in an older turn is still allowed", async () => {
  // Josh's approval is session-scoped. It used to be read from his latest prompt alone, so any
  // following message silently withdrew permission he had already given and he had to retype the
  // phrase before every edit — the guard policing him rather than the agent.
  await withTranscript(
    [
      userTurn("fable edit ok — first turn"),
      assistantTurn("claude-fable-5-2", "done turn 1"),
      userTurn("now do another edit on this file"),
      assistantTurn("claude-fable-5-2"),
    ],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertEquals(res.code, 0);
      assertEquals(res.stdout.trim(), "", "an approved session emits no denial");
    },
  );
});

Deno.test("Fable session is denied again once Josh withdraws his approval", async () => {
  await withTranscript(
    [
      userTurn("fable edit ok"),
      assistantTurn("claude-fable-5-2", "done turn 1"),
      userTurn("fable edit off"),
      assistantTurn("claude-fable-5-2"),
    ],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertEquals(res.code, 0);
      assertDenied(res.stdout);
    },
  );
});

Deno.test("Fable session with interleaved Haiku subagent is still recognized as Fable and denied without escape phrase", async () => {
  await withTranscript(
    [
      userTurn("run subagent and then do edit"),
      assistantTurn("claude-fable-5-2"),
      sidechainTurn("claude-haiku-3-5"),
    ],
    async (transcript_path) => {
      const res = await runHook({
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      assertEquals(res.code, 0);
      assertDenied(res.stdout);
    },
  );
});

Deno.test("fix-pr: the installed shell entry point allows the active typed call and denies after pr-review", async () => {
  for (const [later, expected] of [["go ahead", "allow"], ["/pr-review", "deny"]]) {
    await withTranscript([
      userTurn("/fix-pr web-jam-tools#1318"),
      assistantTurn("claude-fable-5-2"),
      userTurn(later),
    ], async (transcript_path) => {
      const res = await runHook({
        tool_name: "Write",
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      });
      if (expected === "allow") {
        assertAllowed(res);
        assertEquals(res.stdout, "");
      } else {
        assertDenied(res.stdout);
      }
    });
  }
});

Deno.test("task grants through the shell: a typed task edits its own repository, not another, until fable edit off (two real repositories)", async () => {
  const root = await Deno.makeTempDir({ prefix: "opus-gate-two-repos-" });
  try {
    for (
      const [name, url] of [
        ["tools", "https://github.com/WebJamApps/web-jam-tools.git"],
        ["music", "git@github.com:WebJamApps/JaMmusic.git"],
      ]
    ) {
      const repo = `${root}/${name}`;
      for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", url]]) {
        const { success } = await new Deno.Command("git", { args, stdout: "null", stderr: "null" })
          .output();
        assert(success, args.join(" "));
      }
    }
    await withFakeGh(async (env) => {
      const tasks = [
        workIssueTurn("JaMmusic#3"),
        userTurn("/fix-pr https://github.com/WebJamApps/JaMmusic/pull/5"),
      ];
      for (const task of tasks) {
        for (const withdrawn of [false, true]) {
          const lines = [task, assistantTurn("claude-fable-5-2")];
          if (withdrawn) lines.push(userTurn("fable edit off"), assistantTurn("claude-fable-5-2"));
          await withTranscript(lines, async (transcript_path) => {
            const write = (file_path: string) =>
              runHook({ tool_name: "Write", tool_input: { file_path }, transcript_path }, env);
            const own = await write(`${root}/music/src/a.ts`);
            if (withdrawn) assertDenied(own.stdout);
            else assertAllowed(own);
            assertDenied((await write(`${root}/tools/hooks/b.ts`)).stdout, [
              withdrawn ? "fable edit off" : "outside that repository",
            ]);
          });
        }
      }
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("task grants through the shell: a write is judged where it lands through symlinks, even from outside any working tree, and replacing a link by the folder holding it", async () => {
  const root = await Deno.makeTempDir({ prefix: "opus-gate-symlinks-" });
  try {
    for (
      const [name, url] of [
        ["tools", "https://github.com/WebJamApps/web-jam-tools.git"],
        ["music", "git@github.com:WebJamApps/JaMmusic.git"],
      ]
    ) {
      const repo = `${root}/${name}`;
      for (const args of [["init", "-q", repo], ["-C", repo, "remote", "add", "origin", url]]) {
        const { success } = await new Deno.Command("git", { args, stdout: "null", stderr: "null" })
          .output();
        assert(success, args.join(" "));
      }
    }
    await Deno.mkdir(`${root}/music/src`);
    await Deno.mkdir(`${root}/tools/src`);
    await Deno.mkdir(`${root}/outside`);
    await Deno.writeTextFile(`${root}/music/src/b.ts`, "");
    await Deno.writeTextFile(`${root}/tools/src/a.ts`, "");
    await Deno.symlink(`${root}/music/src`, `${root}/tools/music-dir`);
    await Deno.symlink(`${root}/music/src/b.ts`, `${root}/outside/to-music.ts`);
    await Deno.symlink(`${root}/tools/src/a.ts`, `${root}/outside/to-tools.ts`);
    await Deno.symlink(`${root}/music/src/missing.ts`, `${root}/outside/dangling.ts`);
    // Links kept in a repository that point outside any working tree.
    await Deno.writeTextFile(`${root}/outside/target.txt`, "");
    await Deno.symlink(`${root}/outside/target.txt`, `${root}/music/src/to-outside.txt`);
    await Deno.symlink(`${root}/outside/target.txt`, `${root}/tools/src/to-outside.txt`);
    // A link kept in the task's repository that points to a regular file in another repository.
    await Deno.symlink(`${root}/music/src/b.ts`, `${root}/tools/src/to-music.ts`);
    // A folder in the task's repository whose existing child entry links into another repository.
    await Deno.mkdir(`${root}/tools/drop`);
    await Deno.symlink(`${root}/music/src/b.ts`, `${root}/tools/drop/a.ts`);
    // A folder in the task's repository whose "src" subfolder links into another repository.
    await Deno.mkdir(`${root}/tools/drop2`);
    await Deno.symlink(`${root}/music/src`, `${root}/tools/drop2/src`);

    const lines = [
      userTurn("/fix-pr https://github.com/WebJamApps/web-jam-tools/pull/5"),
      assistantTurn("claude-fable-5-2"),
    ];
    await withTranscript(lines, async (transcript_path) => {
      const write = (file_path: string) =>
        runHook({ tool_name: "Write", tool_input: { file_path }, transcript_path });
      const bash = (command: string) =>
        runHook({
          tool_name: "Bash",
          tool_input: { command },
          transcript_path,
          cwd: `${root}/tools`,
        });

      // The ".." after a directory link, through Bash and Write.
      assertDenied((await bash("printf x > music-dir/../c.ts")).stdout);
      assertDenied((await write(`${root}/tools/music-dir/../c.ts`)).stdout);
      // A file link outside any working tree that points into another repository.
      assertDenied((await write(`${root}/outside/to-music.ts`)).stdout);
      assertDenied((await bash(`printf x > ${root}/outside/to-music.ts`)).stdout);
      // A dangling link cannot be verified, so it is never inside the task's repository.
      assertDenied((await write(`${root}/outside/dangling.ts`)).stdout);
      // The task's own repository through a link, and a plain file outside any working tree.
      assertAllowed(await write(`${root}/outside/to-tools.ts`));
      assertAllowed(await bash(`printf x > ${root}/outside/to-tools.ts`));
      assertAllowed(await write(`${root}/outside/plain.txt`));
      assertAllowed(await bash("printf x > src/new.ts"));

      // Replacing a link changes the repository holding it, wherever the link points.
      const musicLink = `${root}/music/src/to-outside.txt`;
      assertDenied((await bash(`sed -i 's/a/b/' ${musicLink}`)).stdout);
      assertDenied((await bash(`perl -pi -e 's/a/b/' ${musicLink}`)).stdout);
      assertDenied((await bash(`mv ${root}/outside/plain.txt ${musicLink}`)).stdout);
      assertAllowed(await bash("sed -i 's/a/b/' src/to-outside.txt"));
      assertAllowed(await bash(`sed -i 's/a/b/' ${root}/outside/to-music.ts`));
      // Writing through the same links lands where they point.
      assertAllowed(await bash(`printf x > ${musicLink}`));
      assertAllowed(await bash(`sed --follow-symlinks -i 's/a/b/' ${musicLink}`));
      assertDenied(
        (await bash(`sed --follow-symlinks -i 's/a/b/' ${root}/outside/to-music.ts`)).stdout,
      );

      // A move changes the entries at both ends, so each must stay in the task's repository.
      const musicFile = `${root}/music/src/b.ts`;
      assertAllowed(await bash("mv src/a.ts src/a2.ts"));
      assertDenied((await bash(`mv src/a.ts ${root}/music/src/new.ts`)).stdout);
      assertDenied((await bash(`mv ${musicFile} src/b.ts`)).stdout);
      assertDenied((await bash(`mv -t src ${musicFile}`)).stdout);
      assertAllowed(await bash(`mv ${root}/outside/plain.txt src/plain.txt`));
      const rename = (from: string, to: string) =>
        bash(`node -e "require('fs').renameSync('${from}', '${to}')"`);
      assertAllowed(await rename("src/a.ts", "src/a2.ts"));
      assertDenied((await rename("src/a.ts", `${root}/music/src/new.ts`)).stdout);
      assertDenied((await rename(musicFile, "src/b.ts")).stdout);
      assertDenied(
        (await bash(`deno eval "Deno.renameSync('${musicFile}', 'src/b.ts')"`)).stdout,
      );

      // The destination check follows the operation: a link to a regular file is itself replaced,
      // and a link to a folder gains a new entry inside the folder it points to unless -T.
      for (
        const command of ["mv src/a.ts", "install src/a.ts", "cp --remove-destination src/a.ts"]
      ) {
        assertAllowed(await bash(`${command} src/to-music.ts`));
        assertDenied((await bash(`${command} music-dir`)).stdout);
        assertAllowed(await bash(`${command.replace(" ", " -T ")} music-dir`));
      }
      // Plain cp writes through a link to a file, into the repository it points to.
      assertDenied((await bash("cp src/a.ts src/to-music.ts")).stdout);

      // Into a folder, the source's existing child entry is what is written: plain cp follows the
      // child link into the other repository, while a move or install replaces the child itself.
      assertDenied((await bash("cp src/a.ts drop")).stdout);
      assertDenied((await bash("cp -t drop src/a.ts")).stdout);
      assertDenied((await bash("cp src/to-outside.txt src/a.ts drop")).stdout);
      assertAllowed(await bash("cp src/to-outside.txt drop"));
      for (const command of ["mv", "install", "cp --remove-destination"]) {
        assertAllowed(await bash(`${command} src/a.ts drop`));
      }
      // GNU cp --parents keeps the nested source path beneath the folder, so drop/src/a.ts (new,
      // in this repository) is written rather than drop/a.ts, and drop2/src/a.ts lands through
      // drop2's link into the other repository. Without --parents the two layouts swap.
      assertAllowed(await bash("cp --parents src/a.ts drop"));
      assertDenied((await bash("cp --parents src/a.ts drop2")).stdout);
      assertAllowed(await bash("cp src/a.ts drop2"));
    });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

// --- Allow on missing/unreadable transcript (workflow guard default) ---

Deno.test("missing transcript_path is allowed (workflow default)", async () => {
  const res = await runHook({
    tool_input: { file_path: IN_REPO_FILE },
  });
  assertAllowedWithNote(res, "The session transcript could not be read");
});

Deno.test("nonexistent transcript file is allowed (workflow default)", async () => {
  const res = await runHook({
    tool_input: { file_path: IN_REPO_FILE },
    transcript_path: "/tmp/nonexistent-transcript-gate-test.jsonl",
  });
  assertAllowedWithNote(res, "The session transcript could not be read");
});

Deno.test("empty transcript file is allowed (workflow default)", async () => {
  await withTranscript([], async (transcript_path) => {
    const res = await runHook({
      tool_input: { file_path: IN_REPO_FILE },
      transcript_path,
    });
    assertAllowedWithNote(res, "The session model could not be determined");
  });
});

Deno.test("checker failure ignores Bash startup files and allows with agent context", async () => {
  await withFakeGh(async (env) => {
    const bin = env.PATH.split(":")[0];
    await Deno.writeTextFile(`${bin}/deno`, "#!/usr/bin/env bash\nexit 1\n");
    await Deno.chmod(`${bin}/deno`, 0o755);
    const startupFile = `${bin}/bash-env.sh`;
    await Deno.writeTextFile(
      startupFile,
      "export PATH=/usr/bin:/bin\nprintf 'unexpected Bash startup file\\n' >&2\nexit 99\n",
    );
    const res = await runHook({
      tool_name: "Write",
      tool_input: { file_path: IN_REPO_FILE },
    }, { ...env, BASH_ENV: startupFile });
    assertAllowedWithNote(res, "checker returned no usable decision");
  });
});

// --- Matcher regex verification ---

Deno.test("install-hooks.sh registers the gate on Bash, Write, Edit and NotebookEdit", async () => {
  const installer = await Deno.readTextFile(
    new URL("../scripts/install-hooks.sh", import.meta.url),
  );
  const entry = installer.match(/"([^"]*)::opus-delegation-gate\.sh"/);
  assert(entry, "opus-delegation-gate.sh is registered in install-hooks.sh");
  const re = new RegExp(`^(?:${entry[1]})$`);
  assertEquals(re.test("Edit"), true);
  assertEquals(re.test("Write"), true);
  assertEquals(re.test("NotebookEdit"), true);
  assertEquals(re.test("Bash"), true);
  assertEquals(re.test("Read"), false);
});

// --- Bash: a file write through Bash is gated like Edit/Write ---

const REPO_DIR = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

function bashPayload(
  command: string,
  transcript_path: string,
  extra: Record<string, unknown> = {},
) {
  return { tool_name: "Bash", tool_input: { command }, cwd: REPO_DIR, transcript_path, ...extra };
}

const UNAUTHORIZED_FABLE = [userTurn("please look at this"), assistantTurn("claude-fable-5-2")];

const BASH_WRITES_REFUSED = [
  "python3 - <<'EOF'\nopen('hooks/x.ts','w').write('x')\nEOF",
  "sed -i 's/a/b/' src/a.ts",
  "echo x > src/a.ts",
  "cat foo | tee src/a.ts",
  `cd ${REPO_DIR} && node -e "require('fs').writeFileSync('src/a.ts', 'x')"`,
];

const BASH_NON_WRITES_ALLOWED = [
  "git commit -m x",
  "deno task test",
  "grep -n foo src/a.ts",
  "echo hi 2>&1",
  "ls > /dev/null",
  "git status && git diff && git log --oneline -5",
  "gh pr view 1 --json title",
];

Deno.test("Bash: an unapproved Fable session's file-writing command is refused like an Edit", async () => {
  await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
    for (const command of BASH_WRITES_REFUSED) {
      const res = await runHook(bashPayload(command, transcript_path));
      assertEquals(res.code, 0, command);
      assertDenied(res.stdout, ["Bash command that writes to", "fable edit ok"]);
    }
  });
});

Deno.test("Bash: commands that write no file, or write only outside a git working tree, are allowed", async () => {
  const outside = await Deno.makeTempDir();
  try {
    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const commands = [
        ...BASH_NON_WRITES_ALLOWED,
        `echo x > ${outside}/notes.md`,
        `sed -i 's/a/b/' ${outside}/notes.md`,
        `python3 - <<'EOF'\nopen('${outside}/n.txt','w')\nEOF`,
      ];
      for (const command of commands) {
        assertAllowed(await runHook(bashPayload(command, transcript_path)));
      }
    });
  } finally {
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("Bash: an approved Fable session, a Sonnet session, a non-auto subagent and a non-Fable agy model may write", async () => {
  await withTranscript(
    [
      userTurn("yes dispatch the fix for that hook right now to Fable please"),
      assistantTurn("claude-fable-5-2"),
    ],
    async (transcript_path) => {
      for (const command of BASH_WRITES_REFUSED) {
        assertAllowed(await runHook(bashPayload(command, transcript_path)));
      }
    },
  );
  await withTranscript(
    [userTurn("please edit code"), assistantTurn("claude-sonnet-4-6")],
    async (transcript_path) => {
      assertAllowed(await runHook(bashPayload("echo x > src/a.ts", transcript_path)));
    },
  );
  assertAllowed(
    await runHook(bashPayload("echo x > src/a.ts", "/nonexistent.jsonl", { agent_id: "a1" })),
  );
  assertAllowed(
    await runHook(
      bashPayload("echo x > src/a.ts", "/nonexistent.jsonl", {
        modelName: "gemini-3.8-flash-high",
      }),
    ),
  );
});

Deno.test("Bash: an agy payload naming a Fable model without a transcript exits 0 silently", async () => {
  const res = await runHook(
    bashPayload("echo x > src/a.ts", "/nonexistent.jsonl", {
      modelName: "claude-fable-4-6-thinking",
    }),
  );
  assertEquals(res.code, 0);
  assertEquals(res.stdout, "");
  assertEquals(res.stderr, "");
});

Deno.test("agy early exit: claude-opus-5-5-high and all other agy models exit 0 silently across Bash, apply_patch, Edit, Write, and NotebookEdit (web-jam-tools#1896)", async () => {
  const agyModels = [
    "claude-opus-5-5-high",
    "gemini-4-hydrogen-high",
    "gemini-4-argon-high",
    "gemini-4-neon-high",
    "claude-sonnet-5-5-high",
  ];

  // Even when a Claude Code unauthorized-Fable transcript is supplied, non-empty modelName exits 0
  // before tool-branch parsing or transcript checks run.
  await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
    for (const modelName of agyModels) {
      const payloads: Array<{ label: string; body: Record<string, unknown> }> = [
        {
          label: "Bash",
          body: bashPayload(`echo x > ${IN_REPO_FILE}`, transcript_path, { modelName }),
        },
        {
          label: "apply_patch",
          body: applyPatchPayload(`*** Add File: ${IN_REPO_FILE}\n+test\n`, transcript_path, {
            modelName,
          }),
        },
        {
          label: "Edit",
          body: {
            tool_name: "Edit",
            tool_input: { file_path: IN_REPO_FILE },
            cwd: REPO_DIR,
            transcript_path,
            modelName,
          },
        },
        {
          label: "Write",
          body: {
            tool_name: "Write",
            tool_input: { file_path: IN_REPO_FILE },
            cwd: REPO_DIR,
            transcript_path,
            modelName,
          },
        },
        {
          label: "NotebookEdit",
          body: {
            tool_name: "NotebookEdit",
            tool_input: { notebook_path: `${REPO_DIR}/nb.ipynb` },
            cwd: REPO_DIR,
            transcript_path,
            modelName,
          },
        },
      ];

      for (const { label, body } of payloads) {
        const res = await runHook(body);
        assertEquals(res.code, 0, `${modelName} ${label} exit code`);
        assertEquals(res.stdout, "", `${modelName} ${label} should produce empty stdout`);
        assertEquals(res.stderr, "", `${modelName} ${label} should produce empty stderr`);
      }
    }

    // Blank / whitespace modelName does not bypass Claude Code transcript checks.
    for (const blankModel of ["", "   "]) {
      const res = await runHook({
        tool_name: "Edit",
        tool_input: { file_path: IN_REPO_FILE },
        cwd: REPO_DIR,
        transcript_path,
        modelName: blankModel,
      });
      assertEquals(res.code, 0);
      assertDenied(res.stdout, ["fable edit ok"]);
    }
  });
});

Deno.test("agy shim end-to-end: claude-opus-5-5-high edit_file and run_command allow silently (web-jam-tools#1896)", async () => {
  const shimPath = new URL("../hooks/agy-hook-shim.sh", import.meta.url).pathname;
  const matcherB64 = btoa("Bash|Write|Edit|NotebookEdit");
  const env = { AGY_HOOK_RECORD_PATH: "off", BASH_ENV: "" };

  for (
    const toolCall of [
      { name: "edit_file", args: { TargetFile: IN_REPO_FILE } },
      { name: "write_to_file", args: { TargetFile: IN_REPO_FILE } },
      { name: "run_command", args: { CommandLine: `echo x > ${IN_REPO_FILE}`, Cwd: REPO_DIR } },
    ]
  ) {
    const child = new Deno.Command("bash", {
      args: [shimPath, "PreToolUse", matcherB64, SCRIPT_PATH],
      env,
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(
      new TextEncoder().encode(
        JSON.stringify({
          conversationId: "conv-fable-agy-test",
          modelName: "claude-opus-5-5-high",
          toolCall,
        }),
      ),
    );
    await writer.close();
    const { code, stdout, stderr } = await child.output();
    assertEquals(code, 0, `${toolCall.name}: ${new TextDecoder().decode(stderr)}`);
    assertEquals(JSON.parse(new TextDecoder().decode(stdout)), { decision: "allow" });
  }
});

Deno.test("Bash reproduction: deno eval containing a Python heredoc writing via pathlib allows", async () => {
  await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
    const cmd = `deno eval '
const script = \`
cd ${REPO_DIR}
python3 - <<EOF
import pathlib
p = pathlib.Path("/home/joshua/Dropbox/test.txt")
p.write_text("hello")
EOF
\`;
console.log(script);
'`;
    const res = await runHook(bashPayload(cmd, transcript_path));
    assertAllowed(res);
  });
});

Deno.test("Bash: a real write chained onto a read-only invocation is still refused", async () => {
  await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
    for (
      const cmd of [
        `deno eval 'console.log(1)' && echo pwned > ${IN_REPO_FILE}`,
        `python3 -c 'print(1)'; echo pwned > ${IN_REPO_FILE}`,
        `node -e 'console.log(1)' && echo pwned > ${IN_REPO_FILE}`,
        `echo pwned > ${IN_REPO_FILE} # deno eval`,
      ]
    ) {
      assertDenied((await runHook(bashPayload(cmd, transcript_path))).stdout, [
        "Bash command that writes to",
      ]);
    }
  });
});

// --- Codex apply_patch tests (web-jam-tools#1138) ---

function applyPatchPayload(
  command: string,
  transcript_path: string,
  extra: Record<string, unknown> = {},
) {
  return {
    tool_name: "apply_patch",
    tool_input: { command },
    cwd: REPO_DIR,
    transcript_path,
    ...extra,
  };
}

Deno.test("apply_patch: in-repo patch by unauthorized Fable session is denied", async () => {
  await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
    const res = await runHook(
      applyPatchPayload(`*** Add File: ${IN_REPO_FILE}\n+test\n`, transcript_path),
    );
    assertEquals(res.code, 0);
    assertDenied(res.stdout, [
      IN_REPO_FILE,
      "apply_patch targeting",
      "fable edit ok",
    ]);
  });
});

Deno.test("apply_patch: in-repo patch by approved Fable session ('fable edit ok') is allowed", async () => {
  await withTranscript(
    [
      userTurn("fable edit ok, apply the patch"),
      assistantTurn("claude-fable-5-2"),
    ],
    async (transcript_path) => {
      const res = await runHook(
        applyPatchPayload(`*** Add File: ${IN_REPO_FILE}\n+test\n`, transcript_path),
      );
      assertAllowed(res);
    },
  );
});

Deno.test("apply_patch: in-repo patch by Sonnet session is allowed", async () => {
  await withTranscript(
    [userTurn("please apply patch"), assistantTurn("claude-sonnet-4-6")],
    async (transcript_path) => {
      const res = await runHook(
        applyPatchPayload(`*** Add File: ${IN_REPO_FILE}\n+test\n`, transcript_path),
      );
      assertAllowed(res);
    },
  );
});

Deno.test("apply_patch: patch with out-of-tree files only is allowed on unauthorized Fable", async () => {
  const outside = await Deno.makeTempDir();
  try {
    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        applyPatchPayload(
          `*** Update File: ${outside}/notes.md\n--- a/notes\n+++ b/notes\n`,
          transcript_path,
        ),
      );
      assertAllowed(res);
    });
  } finally {
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("apply_patch: two files in one patch where one is in-repo is denied on unauthorized Fable", async () => {
  const outside = await Deno.makeTempDir();
  try {
    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const patch = `*** Add File: ${outside}/out-of-tree.txt
+outside
*** Update File: ${IN_REPO_FILE}
--- a/f
+++ b/f
`;
      const res = await runHook(applyPatchPayload(patch, transcript_path));
      assertEquals(res.code, 0);
      assertDenied(res.stdout, [
        IN_REPO_FILE,
        "apply_patch targeting",
        "fable edit ok",
      ]);
    });
  } finally {
    await Deno.remove(outside, { recursive: true });
  }
});

Deno.test("apply_patch: patch with no parseable file path is refused (fails closed)", async () => {
  await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
    const res = await runHook(
      applyPatchPayload("malformed patch without header lines\n", transcript_path),
    );
    assertEquals(res.code, 0);
    assertDenied(res.stdout, ["no file path could be parsed"]);
  });
});

// --- Workflow switch tests (web-jam-tools#1046) ---

Deno.test("workflow switch: unexpired switch naming 'opus-delegation-gate' allows refused Fable Bash write and logs release", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "opus-delegation-gate", expires_at: future }),
    );

    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        bashPayload("echo x > src/a.ts", transcript_path),
        { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
      );
      assertAllowed(res);

      const log = await Deno.readTextFile(logPath);
      assert(log.includes("released guard: opus-delegation-gate"));
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workflow switch: unexpired switch naming 'all workflow guards' allows refused Fable Bash write and logs release", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "all workflow guards", expires_at: future }),
    );

    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        bashPayload("echo x > src/a.ts", transcript_path),
        { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
      );
      assertAllowed(res);

      const log = await Deno.readTextFile(logPath);
      assert(log.includes("released guard: opus-delegation-gate"));
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workflow switch: expired switch naming 'opus-delegation-gate' still refuses Fable Bash write", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "opus-delegation-gate", expires_at: past }),
    );

    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        bashPayload("echo x > src/a.ts", transcript_path),
        { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
      );
      assertEquals(res.code, 0);
      assertDenied(res.stdout, ["Bash command that writes to", "fable edit ok"]);
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workflow switch: switch naming different guard still refuses Fable Bash write", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "agy-model-guard", expires_at: future }),
    );

    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        bashPayload("echo x > src/a.ts", transcript_path),
        { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
      );
      assertEquals(res.code, 0);
      assertDenied(res.stdout, ["Bash command that writes to", "fable edit ok"]);
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workflow switch: unparseable expiry still refuses Fable Bash write", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "opus-delegation-gate", expires_at: "not-a-valid-date" }),
    );

    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        bashPayload("echo x > src/a.ts", transcript_path),
        { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
      );
      assertEquals(res.code, 0);
      assertDenied(res.stdout, ["Bash command that writes to", "fable edit ok"]);
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workflow switch: malformed JSON state file proceeds as absent and refuses Fable Bash write", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    await Deno.writeTextFile(switchPath, "{ broken json content");

    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        bashPayload("echo x > src/a.ts", transcript_path),
        { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
      );
      assertEquals(res.code, 0);
      assertDenied(res.stdout, ["Bash command that writes to", "fable edit ok"]);
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workflow switch: unexpired switch naming 'opus-delegation-gate' allows unparseable apply_patch and logs release", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "opus-delegation-gate", expires_at: future }),
    );

    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        applyPatchPayload("malformed patch without header lines\n", transcript_path),
        { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
      );
      assertAllowed(res);

      const log = await Deno.readTextFile(logPath);
      assert(log.includes("released guard: opus-delegation-gate"));
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("workflow switch: expired switch naming 'opus-delegation-gate' still refuses unparseable apply_patch", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const switchPath = `${dir}/switch.json`;
    const logPath = `${dir}/switch.log`;
    const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await Deno.writeTextFile(
      switchPath,
      JSON.stringify({ guard: "opus-delegation-gate", expires_at: past }),
    );

    await withTranscript(UNAUTHORIZED_FABLE, async (transcript_path) => {
      const res = await runHook(
        applyPatchPayload("malformed patch without header lines\n", transcript_path),
        { WORKFLOW_SWITCH_PATH: switchPath, WORKFLOW_SWITCH_LOG_PATH: logPath },
      );
      assertEquals(res.code, 0);
      assertDenied(res.stdout, [
        "refused apply_patch command because no file path could be parsed",
      ]);
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- Revision 1.3.0: Opus coding and Josh's choice of Fable (web-jam-tools#1781) ---
//
// Each case is a row of "Opus coding and Josh’s choice of Fable" in delegation-gate-design.md.
// Helper launch limits (the two-slot cap, an agent-selected or inherited Fable launch) belong to the
// subagent cap, web-jam-tools#708, and are tested with it.

/** Asserts the gate allowed the call silently: no refusal and no note. */
function assertAllowedSilently(res: RunResult): void {
  assertEquals(res.code, 0, res.stderr);
  assertEquals(res.stdout.trim(), "", res.stdout);
}

Deno.test("1.3.0: a main session recorded as claude-opus-5-5 edits a repository file directly with Edit, Write, NotebookEdit and Bash", async () => {
  await withTranscript(
    [userTurn("please edit this file directly"), assistantTurn("claude-opus-5-5")],
    async (transcript_path) => {
      for (const tool_name of ["Edit", "Write"]) {
        assertAllowedSilently(
          await runHook({ tool_name, tool_input: { file_path: IN_REPO_FILE }, transcript_path }),
        );
      }
      assertAllowedSilently(
        await runHook({
          tool_name: "NotebookEdit",
          tool_input: { notebook_path: IN_REPO_FILE },
          transcript_path,
        }),
      );
      for (const command of BASH_WRITES_REFUSED) {
        assertAllowedSilently(await runHook(bashPayload(command, transcript_path)));
      }
    },
  );
});

Deno.test("1.3.0: an Opus main session in auto mode edits directly with no edit grant", async () => {
  await withTranscript(
    [userTurn("fix it"), assistantTurn("claude-opus-5-5")],
    async (transcript_path) => {
      assertAllowedSilently(
        await runHook({
          permission_mode: "auto",
          tool_name: "Edit",
          tool_input: { file_path: IN_REPO_FILE },
          transcript_path,
        }),
      );
    },
  );
});

Deno.test("1.3.0: an Opus helper edits code in auto mode although Josh's message never asked for Opus", async () => {
  await withSession(
    [userTurn("please fix the failing test"), spawnTurn("toolu_opus_helper")],
    [{
      id: "helper",
      meta: agentMeta("opus", "toolu_opus_helper"),
      lines: [sidechainTurn("claude-opus-5-5")],
    }],
    async ({ mainPath }) => {
      assertAllowedSilently(await runHook(subagentCall("helper", mainPath)));
    },
  );
});

Deno.test("1.3.0: an Opus session runs a formatter with an earlier Opus refusal and a withdrawn Opus grant in the transcript", async () => {
  await withTranscript(
    [
      userTurn("opus edit ok"),
      assistantTurn("claude-opus-5-5"),
      userTurn("opus edit off"),
      {
        type: "user",
        message: {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "toolu_old",
            is_error: true,
            content: "⛔ Opus delegation gate: refused a write to 'src/a.ts'.",
          }],
        },
      },
      assistantTurn("claude-opus-5-5"),
    ],
    async (transcript_path) => {
      assertAllowedSilently(await runHook(bashPayload("deno fmt src/a.ts", transcript_path)));
      assertAllowedSilently(await runHook(bashPayload("echo x > src/a.ts", transcript_path)));
    },
  );
});

Deno.test("1.3.0: a Fable session with only an Opus or Sol assignment or an old Opus grant is refused", async () => {
  await withFakeGh(async (env) => {
    for (
      const lines of [
        [workIssueTurn("web-jam-tools#1"), assistantTurn("claude-fable-5-2")],
        [userTurn("opus edit ok"), assistantTurn("claude-fable-5-2")],
        [userTurn("use Opus to fix it"), assistantTurn("claude-fable-5-2")],
      ]
    ) {
      await withTranscript(lines, async (transcript_path) => {
        const res = await runHook(
          { tool_name: "Edit", tool_input: { file_path: IN_REPO_FILE }, transcript_path },
          env,
        );
        assertDenied(res.stdout, ["This session runs on Fable"]);
      });
    }
  });
});

Deno.test("1.3.0: Josh chooses Fable for the named task, and the Fable session edits within it", async () => {
  await withFakeGh(async (env) => {
    for (
      const lines of [
        [workIssueTurn("web-jam-tools#3"), assistantTurn("claude-fable-5-2")],
        [userTurn("use Fable to fix PR 968"), assistantTurn("claude-fable-5-2")],
        [userTurn("/fix-pr web-jam-tools#1318"), assistantTurn("claude-fable-5-2")],
      ]
    ) {
      await withTranscript(lines, async (transcript_path) => {
        assertAllowedSilently(
          await runHook(
            { tool_name: "Edit", tool_input: { file_path: IN_REPO_FILE }, transcript_path },
            env,
          ),
        );
      });
    }
  });
});

Deno.test("1.3.0: a Fable helper Josh did not choose is refused in auto mode, an Opus label notwithstanding", async () => {
  await withFakeGh(async (env) => {
    await withSession(
      [workIssueTurn("web-jam-tools#1"), spawnTurn("toolu_fable_helper")],
      [{
        id: "fable",
        meta: agentMeta("fable", "toolu_fable_helper"),
        lines: [sidechainTurn("claude-fable-5-2")],
      }],
      async ({ mainPath }) => {
        const res = await runHook(subagentCall("fable", mainPath), env);
        assertDenied(res.stdout, ["A Fable subagent may edit only when"]);
      },
    );
  });
});

Deno.test("1.3.0: an unreadable session identity applies the workflow default", async () => {
  const res = await runHook({
    tool_name: "Edit",
    tool_input: { file_path: IN_REPO_FILE },
    transcript_path: "/nonexistent/transcript.jsonl",
  });
  assertAllowedWithNote(res, "could not be read");
});

Deno.test("Claude delegation symlink and agy shim use the same gate with disposable delivery evidence", async () => {
  using history = historyFixture("claude");
  const hooks = history.home + "/.claude/hooks";
  Deno.mkdirSync(hooks);
  const gate = hooks + "/opus-delegation-gate.sh";
  const shim = hooks + "/agy-hook-shim.sh";
  Deno.symlinkSync(SCRIPT_PATH, gate);
  Deno.symlinkSync(new URL("../hooks/agy-hook-shim.sh", import.meta.url).pathname, shim);
  assertEquals(Deno.realPathSync(gate), Deno.realPathSync(SCRIPT_PATH));
  const ask = "fable edit ok, spawn a Fable subagent";
  const transcript_path = history.home + "/dest.jsonl";
  const entries = claudeRows("dest", [{
    ...userTurn(ask),
    timestamp: new Date(offer).toISOString(),
  }, spawnTurn("toolu_a")]);
  Deno.writeTextFileSync(transcript_path, json(...entries));
  Deno.mkdirSync(history.home + "/dest/subagents", { recursive: true });
  Deno.writeTextFileSync(
    history.home + "/dest/subagents/agent-a.meta.json",
    JSON.stringify({ model: "fable", toolUseId: "toolu_a" }),
  );
  const env = { HOME: history.home, AGY_HOOK_RECORD_PATH: "off" };
  const decision = (agent_id?: string) =>
    runHook(
      {
        tool_name: "Edit",
        agent_id,
        permission_mode: "auto",
        tool_input: { file_path: IN_REPO_FILE },
        transcript_path,
      },
      env,
      [gate],
    );
  const link = linkDelivery("claude", "dest", transcript_path, ask);
  history.save([link]);
  assertDenied((await decision()).stdout);
  assertDenied((await decision("a")).stdout);
  history.save([{ ...link, link: undefined, outcome: "pending" }]);
  assertAllowedWithNote(await decision(), "Cannot tell who sent");
  history.save([]);
  assertAllowed(await decision());
  const result = await runHook(
    {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "touch " + IN_REPO_FILE, Cwd: Deno.cwd() },
      },
      modelName: "gemini-4-neon-high",
      conversationId: "dest",
      transcriptPath: transcript_path,
    },
    env,
    [shim, "PreToolUse", btoa("Bash"), gate],
  );
  assertEquals(result.code, 0);
  assertEquals(JSON.parse(result.stdout).decision, "allow");
});

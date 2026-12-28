// test/agent_alert_test.ts — web-jam-tools#1176, web-jam-tools#1211
//
// Drives scripts/agent-alert.sh with a fake curl on PATH and a throwaway tmux server (tmux -L).
// Verifies all acceptance criteria cases and the in-pane exercise check:
// 1. alerts for session `agents` + tab `codex` + argument `codex` + moment `prompt`
// 2. marks tab silently and sends no notification for moment `finished`
// 3. defaults to `finished`, marks tab, sends no notification, and warns on stderr when moment is missing or unknown
// 4. silent with `TMUX_PANE` unset
// 5. silent in session `other`
// 6. silent for argument `agy` in tab `claude`
// 7. silent for Codex first input `Generate a concise, single-line task title of at most 36 characters and under five words`
// 8. exits 0 when `curl` times out or fails
// 9. mark clears on tab switch
// 10. notification body is exactly `<Agent> is waiting for you`
// 11. exercises the change itself: run claude finished and prompt inside agents session claude tab

import { assert, assertEquals, assertRejects } from "@std/assert";
import { hasActiveUserTurn, permissionAlert } from "../hooks/lib/codex_permission_alert.ts";
import type { Endpoint } from "../src/agent-message/record.ts";
import { tmuxRunner } from "../src/agents-web/server.ts";

Deno.test("managed Codex handler sends once per event from its verified pane", async () => {
  const home = await Deno.makeTempDir({ prefix: "codex-permission-test-" });
  const socket = home + "/tmux.sock";
  const tmux = tmuxRunner(["-S", socket, "-f", "/dev/null"]);
  const id = "11111111-1111-4111-8111-111111111111";
  const turn = "22222222-2222-4222-8222-222222222222";
  const rollout = `${home}/.codex/sessions/day/rollout-${id}.jsonl`;
  const lock = `${home}/.codex/thread-writer-locks/${id}.lock`;
  const rows = [
    { type: "session_meta", payload: { id, source: "cli", originator: "codex-tui" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: turn } },
    { type: "turn_context", payload: { turn_id: turn, model: "test", effort: "high" } },
    {
      type: "response_item",
      timestamp: "2026-01-01T00:00:00Z",
      payload: {
        type: "message",
        role: "user",
        id: "input",
        content: [{ type: "input_text", text: "test" }],
        internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
      },
    },
  ];
  try {
    for (
      const dir of [
        home + "/.codex/sessions/day",
        home + "/.codex/thread-writer-locks",
        home + "/.claude/hooks",
        home + "/bin",
      ]
    ) await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(rollout, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await Deno.writeTextFile(lock, "");
    await Deno.symlink("/bin/bash", home + "/codex");
    await Deno.symlink(ALERT_SCRIPT, home + "/.claude/hooks/agent-alert.sh");
    await Deno.writeTextFile(
      home + "/bin/curl",
      '#!/bin/sh\nfor arg in "$@"; do case "$arg" in X-Sequence-ID:*) exit 99;; esac; done\nprintf "attempt\\n" >> "$CURL_OUT"\nexit "${CURL_FAILURE:-0}"\n',
    );
    await Deno.chmod(home + "/bin/curl", 0o755);
    const created = await tmux([
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "codex",
      "-P",
      "-F",
      "#{pane_id}",
      "/bin/bash",
      "-c",
      'flock -F "$1" "$2" -c "echo pending-question; read -r line"',
      "wrapper",
      lock,
      home + "/codex",
    ]);
    assertEquals(created.code, 0, created.stderr);
    const pane = created.stdout.trim();
    const info = await tmux(["display-message", "-p", "-t", pane, "#{pid}"]);
    const env = {
      HOME: home,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
      PATH: `${home}/bin:${Deno.env.get("PATH")}`,
      TMUX: `${socket},${info.stdout.trim()},0`,
      TMUX_PANE: pane,
      NTFY_TOPIC: "test-only",
      NTFY_SERVER: "http://127.0.0.1",
      CURL_OUT: home + "/attempts",
      WJT_SURFACE: "codex",
    };
    const invoke = async (payload: object, extra: Record<string, string> = {}) => {
      const process = new Deno.Command("bash", {
        args: [REPO_ROOT + "hooks/codex-permission-alert.sh"],
        cwd: home,
        env: { ...env, ...extra },
        clearEnv: true,
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
      }).spawn();
      const writer = process.stdin.getWriter();
      await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
      await writer.close();
      return await process.output();
    };
    // Wait for the foreground fake's exclusive writer lock, rather than racing startup.
    const { Owners } = await import("../src/agent-message/owner.ts");
    const details = await tmux([
      "display-message",
      "-p",
      "-t",
      pane,
      "#{pid}\t#{pane_id}\t#{window_index}\t#{pane_tty}\t#{pane_pid}",
    ]);
    const [server, p, tab, tty, root] = details.stdout.trim().split("\t");
    const owners = new Owners(home, env.TMUX);
    let found = false;
    for (let i = 0; i < 50 && !found; i++) {
      found = await owners.identify({
        server: Number(server),
        pane: Number(p.slice(1)),
        tab: Number(tab),
        tty,
        root: Number(root),
      }, false).then(() => true, () => false);
      if (!found) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(found, "fake Codex must hold its writer lock");
    const payload = { session_id: id, turn_id: turn, transcript_path: rollout };
    for (let i = 0; i < 2; i++) {
      const result = await invoke(payload, { AGENT_ALERT_ID: "same-id" });
      assertEquals(result.code, 0);
      assertEquals(new TextDecoder().decode(result.stdout), "");
      assertEquals(new TextDecoder().decode(result.stderr), "");
    }
    assertEquals(await Deno.readTextFile(home + "/attempts"), "attempt\nattempt\n");
    const helperId = "33333333-3333-4333-8333-333333333333";
    const helperTurn = "44444444-4444-4444-8444-444444444444";
    const helperPath = `${home}/.codex/sessions/day/rollout-${helperId}.jsonl`;
    const helperRows = [
      {
        type: "session_meta",
        payload: {
          id: helperId,
          originator: "codex-tui",
          source: { subagent: { thread_spawn: { parent_thread_id: id, depth: 1 } } },
        },
      },
      { type: "event_msg", payload: { type: "task_started", turn_id: helperTurn } },
      { type: "turn_context", payload: { turn_id: helperTurn, model: "test", effort: "high" } },
    ];
    await Deno.writeTextFile(
      helperPath,
      helperRows.map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    const helperResult = await invoke({
      session_id: id,
      agent_id: helperId,
      turn_id: helperTurn,
      transcript_path: helperPath,
    });
    assertEquals(new TextDecoder().decode(helperResult.stderr), "");
    assertEquals(await Deno.readTextFile(home + "/attempts"), "attempt\nattempt\nattempt\n");
    await invoke(payload, { CURL_FAILURE: "1" });
    assertEquals(
      await Deno.readTextFile(home + "/attempts"),
      "attempt\nattempt\nattempt\nattempt\n",
    );
    const secondId = "55555555-5555-4555-8555-555555555555";
    const secondPath = `${home}/.codex/sessions/day/rollout-${secondId}.jsonl`;
    const secondLock = `${home}/.codex/thread-writer-locks/${secondId}.lock`;
    await Deno.writeTextFile(
      secondPath,
      rows.map((row) => JSON.stringify(row).replace(id, secondId)).join("\n") + "\n",
    );
    await Deno.writeTextFile(secondLock, "");
    const second = await tmux([
      "new-window",
      "-d",
      "-t",
      "agents:",
      "-n",
      "codex",
      "-P",
      "-F",
      "#{pane_id}",
      "/bin/bash",
      "-c",
      'flock -F "$1" "$2" -c "echo second-question; read -r line"',
      "wrapper",
      secondLock,
      home + "/codex",
    ]);
    assertEquals(second.code, 0, second.stderr);
    const secondPane = second.stdout.trim();
    const secondDetails = await tmux([
      "display-message",
      "-p",
      "-t",
      secondPane,
      "#{pid}\t#{pane_id}\t#{window_index}\t#{pane_tty}\t#{pane_pid}",
    ]);
    const [sServer, sPane, sTab, sTty, sRoot] = secondDetails.stdout.trim().split("\t");
    let secondReady = false;
    for (let i = 0; i < 50 && !secondReady; i++) {
      secondReady = await owners.identify({
        server: Number(sServer),
        pane: Number(sPane.slice(1)),
        tab: Number(sTab),
        tty: sTty,
        root: Number(sRoot),
      }, false).then(() => true, () => false);
      if (!secondReady) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(secondReady);
    const [a, b] = await Promise.all([
      invoke(payload, { CURL_OUT: home + "/first" }),
      invoke({ session_id: secondId, turn_id: turn, transcript_path: secondPath }, {
        TMUX_PANE: secondPane,
        CURL_OUT: home + "/second",
      }),
    ]);
    assertEquals(new TextDecoder().decode(a.stderr), "");
    assertEquals(new TextDecoder().decode(b.stderr), "");
    assertEquals(await Deno.readTextFile(home + "/first"), "attempt\n");
    assertEquals(await Deno.readTextFile(home + "/second"), "attempt\n");
    assertEquals(
      (await tmux(["show-option", "-w", "-v", "-t", pane, "@waiting"])).stdout.trim(),
      "1",
    );
    assertEquals(
      (await tmux(["show-option", "-w", "-v", "-t", secondPane, "@waiting"])).stdout.trim(),
      "1",
    );
    assert((await tmux(["capture-pane", "-p", "-t", pane])).stdout.includes("pending-question"));
    await invoke({ ...payload, turn_id: "stale" });
    await invoke(payload, { WJT_UNATTENDED: "1" });
    assertEquals(
      await Deno.readTextFile(home + "/attempts"),
      "attempt\nattempt\nattempt\nattempt\n",
    );
  } finally {
    await tmux(["kill-server"]);
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Codex permission events recheck the exact owner before each effect", async () => {
  const owner: Endpoint = {
    tool: "codex",
    session: "session",
    server: 1,
    pane: 2,
    tab: 2,
    pid: 3,
    start: "4",
    tty: "/dev/pts/1",
  };
  const event = { session_id: "session", turn_id: "turn", agent_id: "helper" };
  const actions: string[] = [];
  for (let i = 0; i < 2; i++) {
    await permissionAlert(event, () => Promise.resolve(owner), (mode) => {
      actions.push(mode);
      return Promise.resolve();
    });
  }
  assertEquals(actions, ["mark-only", "send-only", "mark-only", "send-only"]);
  let calls = 0;
  actions.length = 0;
  await assertRejects(() =>
    permissionAlert(
      event,
      () => Promise.resolve(++calls === 3 ? { ...owner, pid: 9 } : owner),
      (mode) => {
        actions.push(mode);
        return Promise.resolve();
      },
    )
  );
  assertEquals(actions, ["mark-only"]);
  actions.length = 0;
  await assertRejects(() =>
    permissionAlert(event, () => Promise.resolve({ ...owner, session: "other" }), (mode) => {
      actions.push(mode);
      return Promise.resolve();
    })
  );
  assertEquals(actions, []);
});

Deno.test("Codex permission alerts require a human input within the active turn", () => {
  const start = JSON.stringify({
    type: "event_msg",
    payload: { type: "task_started", turn_id: "t" },
  });
  const base = {
    lines: [start, "{}"],
    active: true,
    turns: [{ ref: "u", text: "", time: 1, index: 1 }],
  };
  assert(hasActiveUserTurn(base, "t"));
  assertEquals(hasActiveUserTurn({ ...base, active: false }, "t"), false);
  assertEquals(hasActiveUserTurn({ ...base, turns: [{ ...base.turns[0], index: 0 }] }, "t"), false);
  assertEquals(
    hasActiveUserTurn({
      ...base,
      turns: [{ ...base.turns[0], text: "Generate a concise, single-line task title" }],
    }, "t"),
    false,
  );
  assertEquals(hasActiveUserTurn(base, "different"), false);
});

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const ALERT_SCRIPT = `${REPO_ROOT}scripts/agent-alert.sh`;
const AGENTS_SCRIPT = `${REPO_ROOT}scripts/agents.sh`;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(
  cmd: string,
  args: string[],
  env?: Record<string, string>,
): Promise<RunResult> {
  const command = new Deno.Command(cmd, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    // Default the laptop-window step to a stub so an SSH_CONNECTION inherited from the
    // caller can never open a real gnome-terminal window.
    env: { ...Deno.env.toObject(), AGENTS_LAPTOP_WINDOW_CMD: "true", ...(env ?? {}) },
  });
  const { code, stdout, stderr } = await command.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

// Codex's `notify` appends its agent-turn-complete JSON as the final argv
// argument with stdin set to null (codex-rs/hooks/src/legacy_notify.rs).
function codexNotifyJson(...inputMessages: string[]): string {
  return JSON.stringify({
    type: "agent-turn-complete",
    "thread-id": "test-thread",
    "turn-id": "1",
    cwd: "/tmp",
    "input-messages": inputMessages,
    "last-assistant-message": "done",
  });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

async function withThrowawayTmux(
  fn: (socketName: string, tmpDir: string, fakeBinDir: string) => Promise<void>,
): Promise<void> {
  const tmpDir = await Deno.makeTempDir({ prefix: "agent-alert-test-" });
  const fakeBinDir = `${tmpDir}/bin`;
  await Deno.mkdir(fakeBinDir, { recursive: true });
  const socketName = `test-${crypto.randomUUID().slice(0, 8)}`;

  // Fake curl recording arguments and payload to a file specified by CURL_OUT.
  const fakeCurl = `${fakeBinDir}/curl`;
  await Deno.writeTextFile(
    fakeCurl,
    `#!/usr/bin/env bash
if [ -n "\${FAKE_CURL_EXIT_CODE:-}" ]; then
  exit "\$FAKE_CURL_EXIT_CODE"
fi
BODY=""
HEADERS=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-d" ]; then
    shift
    BODY="$1"
  elif [ "$1" = "-H" ]; then
    shift
    HEADERS="\${HEADERS} -H $1"
  elif [ "$1" = "-w" ]; then
    shift
    printf "%s" "\${FAKE_CURL_STATUS-200}"
  elif [ "$1" = "-L" ] || [ "$1" = "--location" ]; then
    exit 99
  fi
  shift
done
if [ -n "\${CURL_OUT:-}" ]; then
  printf "%s" "$BODY" > "$CURL_OUT"
fi
if [ -n "\${CURL_ARGS_OUT:-}" ]; then
  printf "%s" "\${HEADERS# }" > "$CURL_ARGS_OUT"
fi
exit 0
`,
  );
  await Deno.chmod(fakeCurl, 0o755);

  try {
    await fn(socketName, tmpDir, fakeBinDir);
  } finally {
    await run("tmux", ["-L", socketName, "kill-server"], { TMUX_TMPDIR: tmpDir });
    try {
      await Deno.remove(tmpDir, { recursive: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

Deno.test("alerts for session 'agents' + tab 'codex' + argument 'codex' + moment 'prompt' + first input 'Run the shell command: touch x'", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    // Start agents session with tabs claude (1) and codex (2)
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "claude",
      "sleep 60",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    await run("tmux", ["-L", socketName, "set", "-t", "agents", "base-index", "1"], {
      TMUX_TMPDIR: tmpDir,
    });
    await run(
      "tmux",
      ["-L", socketName, "new-window", "-t", "agents:2", "-n", "codex", "sleep 60"],
      {
        TMUX_TMPDIR: tmpDir,
      },
    );
    await run("tmux", ["-L", socketName, "select-window", "-t", "agents:1"], {
      TMUX_TMPDIR: tmpDir,
    });

    const paneRes = await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:codex", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    );
    const paneId = paneRes.stdout.trim();
    assert(paneId.length > 0, "expected valid pane ID");

    const curlOut = `${tmpDir}/curl_alert.txt`;
    const curlArgsOut = `${tmpDir}/curl_args.txt`;
    const res = await run(
      "bash",
      [ALERT_SCRIPT, "codex", "prompt", codexNotifyJson("Run the shell command: touch x")],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        CURL_ARGS_OUT: curlArgsOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0, `agent-alert.sh failed: ${res.stderr}`);

    // Verify tab mark in tmux: @waiting is 1
    const waitingRes = await run(
      "tmux",
      ["-L", socketName, "show", "-w", "-t", "agents:codex", "-v", "@waiting"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(waitingRes.stdout.trim(), "1");

    // Verify notification was sent
    assert(await pathExists(curlOut), "curl should have been called");
    const body = await Deno.readTextFile(curlOut);
    assertEquals(body, "Codex is waiting for you");

    // Verify Priority header is included
    assert(await pathExists(curlArgsOut), "curl args should have been captured");
    const args = await Deno.readTextFile(curlArgsOut);
    assert(args.includes("-H Priority: high"), "curl should include Priority: high header");

    const warningPath = tmpDir + "/warning.txt";
    await run("bash", [ALERT_SCRIPT, "codex", "prompt", "possible-answer"], {
      TMUX_PANE: paneId,
      TMUX_SOCKET: socketName,
      TMUX_TMPDIR: tmpDir,
      PATH: fakeBinDir + ":" + (Deno.env.get("PATH") ?? ""),
      CURL_OUT: warningPath,
      CURL_ARGS_OUT: curlArgsOut,
      HOME: tmpDir,
    });
    assertEquals(
      (await Deno.readTextFile(warningPath)).trim(),
      "Check Codex now. An agent may have entered an answer.",
    );
    // The generated ntfy topic file is private to the user.
    const topicInfo = await Deno.stat(`${tmpDir}/.config/agent-alerts/ntfy-topic`);
    assertEquals(
      (topicInfo.mode ?? 0) & 0o077,
      0,
      "topic file must not be readable by group/others",
    );
  });
});

Deno.test("marks tab silently and sends no notification for moment 'finished'", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "claude",
      "sleep 60",
    ], { TMUX_TMPDIR: tmpDir });
    await run("tmux", ["-L", socketName, "set", "-t", "agents", "base-index", "1"], {
      TMUX_TMPDIR: tmpDir,
    });
    await run(
      "tmux",
      ["-L", socketName, "new-window", "-t", "agents:2", "-n", "codex", "sleep 60"],
      { TMUX_TMPDIR: tmpDir },
    );
    const paneRes = await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:codex", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    );
    const paneId = paneRes.stdout.trim();

    const curlOut = `${tmpDir}/curl_finished.txt`;
    const res = await run(
      "bash",
      [ALERT_SCRIPT, "codex", "finished", codexNotifyJson("Run the shell command: touch x")],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0, `agent-alert.sh failed: ${res.stderr}`);
    assertEquals(res.stderr, "");

    // Verify tab mark in tmux: @waiting is 1
    const waitingRes = await run(
      "tmux",
      ["-L", socketName, "show", "-w", "-t", "agents:codex", "-v", "@waiting"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(waitingRes.stdout.trim(), "1");

    // Verify notification was NOT sent
    assert(!(await pathExists(curlOut)), "curl should not have been called for finished moment");
  });
});

Deno.test("defaults to 'finished', marks tab, sends no notification, and warns on stderr when moment is missing", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "codex",
      "sleep 60",
    ], { TMUX_TMPDIR: tmpDir });
    const paneId = (await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:codex", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    )).stdout.trim();

    const curlOut = `${tmpDir}/curl_missing.txt`;
    const res = await run(
      "bash",
      [ALERT_SCRIPT, "codex"],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0);
    assertEquals(
      res.stderr,
      "warning: agent-alert.sh: missing or unknown moment '' (expected 'prompt' or 'finished') — defaulting to finished\n",
    );

    const waitingRes = await run(
      "tmux",
      ["-L", socketName, "show", "-w", "-t", "agents:codex", "-v", "@waiting"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(waitingRes.stdout.trim(), "1");
    assert(
      !(await pathExists(curlOut)),
      "curl should not have been called when defaulting to finished",
    );
  });
});

Deno.test("defaults to 'finished', marks tab, sends no notification, and warns on stderr when moment is unknown", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "codex",
      "sleep 60",
    ], { TMUX_TMPDIR: tmpDir });
    const paneId = (await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:codex", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    )).stdout.trim();

    const curlOut = `${tmpDir}/curl_unknown.txt`;
    const res = await run(
      "bash",
      [ALERT_SCRIPT, "codex", "unexpected"],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0);
    assertEquals(
      res.stderr,
      "warning: agent-alert.sh: missing or unknown moment 'unexpected' (expected 'prompt' or 'finished') — defaulting to finished\n",
    );

    const waitingRes = await run(
      "tmux",
      ["-L", socketName, "show", "-w", "-t", "agents:codex", "-v", "@waiting"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(waitingRes.stdout.trim(), "1");
    assert(
      !(await pathExists(curlOut)),
      "curl should not have been called when defaulting to finished",
    );
  });
});

Deno.test("silent with TMUX_PANE unset", async () => {
  await withThrowawayTmux(async (_socketName, tmpDir, fakeBinDir) => {
    const curlOut = `${tmpDir}/curl_unset.txt`;
    const res = await run(
      "bash",
      [ALERT_SCRIPT, "codex", "prompt", codexNotifyJson("Run the shell command: touch x")],
      {
        TMUX_PANE: "",
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0);
    assert(!(await pathExists(curlOut)), "should be silent when TMUX_PANE is unset");
  });
});

Deno.test("silent in session 'other'", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "other",
      "-n",
      "codex",
      "sleep 60",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    const paneRes = await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "other:codex", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    );
    const paneId = paneRes.stdout.trim();

    const curlOut = `${tmpDir}/curl_other.txt`;
    const res = await run(
      "bash",
      [ALERT_SCRIPT, "codex", "prompt", codexNotifyJson("Run the shell command: touch x")],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0);
    assert(!(await pathExists(curlOut)), "should be silent for session other");

    const waitingRes = await run(
      "tmux",
      ["-L", socketName, "show", "-w", "-t", "other:codex", "-v", "@waiting"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(waitingRes.stdout.trim(), "");
  });
});

Deno.test("silent for argument 'agy' in tab 'claude'", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "claude",
      "sleep 60",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    const paneRes = await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:claude", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    );
    const paneId = paneRes.stdout.trim();

    const curlOut = `${tmpDir}/curl_mismatch.txt`;
    const res = await run(
      "bash",
      [ALERT_SCRIPT, "agy", "prompt"],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0);
    assert(!(await pathExists(curlOut)), "should be silent when tab name does not match argument");

    const waitingRes = await run(
      "tmux",
      ["-L", socketName, "show", "-w", "-t", "agents:claude", "-v", "@waiting"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(waitingRes.stdout.trim(), "");
  });
});

Deno.test(
  "silent for Codex first input 'Generate a concise, single-line task title of at most 36 characters and under five words'",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
      await run("tmux", [
        "-L",
        socketName,
        "new-session",
        "-d",
        "-s",
        "agents",
        "-n",
        "codex",
        "sleep 60",
      ], {
        TMUX_TMPDIR: tmpDir,
      });
      const paneRes = await run(
        "tmux",
        ["-L", socketName, "list-panes", "-t", "agents:codex", "-F", "#{pane_id}"],
        { TMUX_TMPDIR: tmpDir },
      );
      const paneId = paneRes.stdout.trim();

      const curlOut = `${tmpDir}/curl_codex_title.txt`;
      const titleJson = codexNotifyJson(
        "Generate a concise, single-line task title of at most 36 characters and under five words",
      );

      // Verify finished moment is silent
      const resFinished = await run(
        "bash",
        [ALERT_SCRIPT, "codex", "finished", titleJson],
        {
          TMUX_PANE: paneId,
          TMUX_SOCKET: socketName,
          TMUX_TMPDIR: tmpDir,
          PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
          CURL_OUT: curlOut,
          HOME: tmpDir,
        },
      );
      assertEquals(resFinished.code, 0);
      assert(
        !(await pathExists(curlOut)),
        "should be silent for Codex title-writing step on finished moment",
      );

      let waitingRes = await run(
        "tmux",
        ["-L", socketName, "show", "-w", "-t", "agents:codex", "-v", "@waiting"],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(waitingRes.stdout.trim(), "");

      // Verify prompt moment is also silent
      const resPrompt = await run(
        "bash",
        [ALERT_SCRIPT, "codex", "prompt", titleJson],
        {
          TMUX_PANE: paneId,
          TMUX_SOCKET: socketName,
          TMUX_TMPDIR: tmpDir,
          PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
          CURL_OUT: curlOut,
          HOME: tmpDir,
        },
      );
      assertEquals(resPrompt.code, 0);
      assert(
        !(await pathExists(curlOut)),
        "should be silent for Codex title-writing step on prompt moment",
      );

      waitingRes = await run(
        "tmux",
        ["-L", socketName, "show", "-w", "-t", "agents:codex", "-v", "@waiting"],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(waitingRes.stdout.trim(), "");
    });
  },
);

Deno.test("alerts when the title text is not Codex's first input message", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "codex",
      "sleep 60",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    const paneId = (await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:codex", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    )).stdout.trim();

    const curlOut = `${tmpDir}/curl_codex_later.txt`;
    const res = await run(
      "bash",
      [
        ALERT_SCRIPT,
        "codex",
        "prompt",
        codexNotifyJson(
          "Run the shell command: touch x",
          "Generate a concise, single-line task title",
        ),
      ],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0);
    assertEquals(await Deno.readTextFile(curlOut), "Codex is waiting for you");
  });
});

Deno.test("exits 0 when curl times out or fails", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "codex",
      "sleep 60",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    const paneRes = await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:codex", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    );
    const paneId = paneRes.stdout.trim();

    // Test curl timeout (exit 28)
    const resTimeout = await run(
      "bash",
      [ALERT_SCRIPT, "codex", "prompt", codexNotifyJson("Run the shell command: touch x")],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        FAKE_CURL_EXIT_CODE: "28",
        HOME: tmpDir,
      },
    );
    assertEquals(resTimeout.code, 0, "must exit 0 on curl timeout");

    // Test curl connection failure (exit 7)
    const resFailed = await run(
      "bash",
      [ALERT_SCRIPT, "codex", "prompt", codexNotifyJson("Run the shell command: touch x")],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        FAKE_CURL_EXIT_CODE: "7",
        HOME: tmpDir,
      },
    );
    assertEquals(resFailed.code, 0, "must exit 0 on curl failure");
  });
});

Deno.test("with an alert ID, a skipped or failed notification is reported and the ID is sent", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    const env = { TMUX_TMPDIR: tmpDir };
    const tmux = (...args: string[]) => run("tmux", ["-L", socketName, ...args], env);
    await tmux("new-session", "-d", "-s", "agents", "-n", "claude", "sleep 60");
    const pane = await tmux("list-panes", "-t", "agents:claude", "-F", "#{pane_id}");
    const curlArgs = `${tmpDir}/curl_args.txt`;
    const alert = async (id: string, extra: Record<string, string> = {}, moment = "prompt") =>
      (await run("bash", [ALERT_SCRIPT, "claude", moment], {
        ...env,
        TMUX_PANE: pane.stdout.trim(),
        TMUX_SOCKET: socketName,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_ARGS_OUT: curlArgs,
        HOME: tmpDir,
        AGENT_ALERT_ID: id,
        ...extra,
      })).code;
    const failing = { FAKE_CURL_EXIT_CODE: "22" }, elsewhere = { TMUX_PANE: "" };
    assertEquals(await alert("a".repeat(70)), 0);
    const sent = await Deno.readTextFile(curlArgs);
    assertEquals(sent, `-H Priority: high -H X-Sequence-ID: ${"a".repeat(64)}`);
    assertEquals(await alert("limit-1", failing), 1);
    // curl exits 0 for a redirect, although nothing reached the phone.
    for (
      const [status, code] of [["302", 1], ["307", 1], ["000", 1], ["", 1], ["204", 0]] as const
    ) {
      assertEquals(await alert("limit-1", { FAKE_CURL_STATUS: status }), code, status);
    }
    assertEquals(await alert("limit-1", elsewhere), 3);
    assertEquals(await alert("limit-1", {}, "finished"), 3);
    // Without an ID, the hooks still never see a failure.
    assertEquals([await alert("", failing), await alert("", elsewhere)], [0, 0]);
    assertEquals(await alert("", { FAKE_CURL_STATUS: "302" }), 0);
    assertEquals(await alert(""), 0);
    assertEquals(await Deno.readTextFile(curlArgs), "-H Priority: high");
  });
});

Deno.test("with an alert ID, a .curlrc that follows redirects cannot turn one into a success", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const env = { TMUX_TMPDIR: tmpDir };
    const tmux = (...args: string[]) => run("tmux", ["-L", socketName, ...args], env);
    await tmux("new-session", "-d", "-s", "agents", "-n", "claude", "sleep 60");
    const pane = await tmux("list-panes", "-t", "agents:claude", "-F", "#{pane_id}");
    await Deno.writeTextFile(`${tmpDir}/.curlrc`, "location\n");
    // The real curl sends to a local server that prints its port and then each requested path.
    const serverFile = `${tmpDir}/server.ts`;
    await Deno.writeTextFile(
      serverFile,
      `const onListen = ({ port }: { port: number }) => console.log(port);
Deno.serve({ hostname: "127.0.0.1", port: 0, onListen }, (request) => {
  const path = new URL(request.url).pathname;
  console.log(path);
  const status = Number(path.slice(1)) || 200;
  return new Response(null, { status, headers: status > 299 ? { location: "/landed" } : {} });
});
`,
    );
    const server = new Deno.Command(Deno.execPath(), {
      args: ["run", "--no-prompt", "--no-config", "--allow-net=127.0.0.1", serverFile],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const output = server.stdout.pipeThrough(new TextDecoderStream()).getReader();
    let paths = "";
    try {
      const port = (await output.read()).value?.trim();
      const alert = async (status: string, id: string) =>
        (await run("bash", [ALERT_SCRIPT, "claude", "prompt"], {
          ...env,
          TMUX_PANE: pane.stdout.trim(),
          TMUX_SOCKET: socketName,
          HOME: tmpDir,
          CURL_HOME: tmpDir,
          NO_PROXY: "127.0.0.1",
          NTFY_SERVER: `http://127.0.0.1:${port}`,
          NTFY_TOPIC: status,
          AGENT_ALERT_ID: id,
        })).code;
      assertEquals([await alert("302", "limit-1"), await alert("307", "limit-1")], [1, 1]);
      assertEquals([await alert("500", "limit-1"), await alert("200", "limit-1")], [1, 0]);
      // The hooks keep the user's settings, which also shows that this .curlrc is in effect.
      assertEquals(await alert("302", ""), 0);
    } finally {
      server.kill("SIGKILL");
      for (let part = await output.read(); !part.done; part = await output.read()) {
        paths += part.value;
      }
      await server.status;
    }
    assertEquals(paths.trim().split("\n"), ["/302", "/307", "/500", "/200", "/302", "/landed"]);
  });
});

Deno.test("mark clears on tab switch", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, _fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "claude",
      "sleep 60",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    await run("tmux", ["-L", socketName, "set", "-t", "agents", "base-index", "1"], {
      TMUX_TMPDIR: tmpDir,
    });
    await run(
      "tmux",
      ["-L", socketName, "new-window", "-t", "agents:2", "-n", "codex", "sleep 60"],
      {
        TMUX_TMPDIR: tmpDir,
      },
    );
    await run("tmux", ["-L", socketName, "select-window", "-t", "agents:1"], {
      TMUX_TMPDIR: tmpDir,
    });
    await run("tmux", [
      "-L",
      socketName,
      "set-hook",
      "-t",
      "agents",
      "after-select-window",
      "set -w -u @waiting",
    ], {
      TMUX_TMPDIR: tmpDir,
    });

    // Mark tab 2 (codex)
    await run("tmux", ["-L", socketName, "set", "-w", "-t", "agents:2", "@waiting", "1"], {
      TMUX_TMPDIR: tmpDir,
    });
    const beforeRes = await run(
      "tmux",
      ["-L", socketName, "show", "-w", "-t", "agents:2", "-v", "@waiting"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(beforeRes.stdout.trim(), "1");

    // Switch to tab 2 (codex)
    await run("tmux", ["-L", socketName, "select-window", "-t", "agents:2"], {
      TMUX_TMPDIR: tmpDir,
    });

    // Verify @waiting is cleared
    const afterRes = await run(
      "tmux",
      ["-L", socketName, "show", "-w", "-t", "agents:2", "-v", "@waiting"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(afterRes.stdout.trim(), "");
  });
});

Deno.test("notification body is exactly '<Agent> is waiting for you'", async () => {
  await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
    await run("tmux", [
      "-L",
      socketName,
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "codex",
      "sleep 60",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    const paneRes = await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:codex", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    );
    const paneId = paneRes.stdout.trim();

    const curlOut = `${tmpDir}/curl_body.txt`;
    const res = await run(
      "bash",
      [ALERT_SCRIPT, "codex", "prompt"],
      {
        TMUX_PANE: paneId,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: curlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(res.code, 0);
    const body = await Deno.readTextFile(curlOut);
    assertEquals(body, "Codex is waiting for you");

    // Also verify claude and agy body forms
    await run(
      "tmux",
      ["-L", socketName, "new-window", "-t", "agents", "-n", "claude", "sleep 60"],
      {
        TMUX_TMPDIR: tmpDir,
      },
    );
    const claudePane = (await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:claude", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    )).stdout.trim();
    const claudeCurlOut = `${tmpDir}/curl_claude.txt`;
    await run(
      "bash",
      [ALERT_SCRIPT, "claude", "prompt"],
      {
        TMUX_PANE: claudePane,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: claudeCurlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(await Deno.readTextFile(claudeCurlOut), "Claude is waiting for you");

    await run("tmux", ["-L", socketName, "new-window", "-t", "agents", "-n", "agy", "sleep 60"], {
      TMUX_TMPDIR: tmpDir,
    });
    const agyPane = (await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:agy", "-F", "#{pane_id}"],
      { TMUX_TMPDIR: tmpDir },
    )).stdout.trim();
    const agyCurlOut = `${tmpDir}/curl_agy.txt`;
    await run(
      "bash",
      [ALERT_SCRIPT, "agy", "prompt"],
      {
        TMUX_PANE: agyPane,
        TMUX_SOCKET: socketName,
        TMUX_TMPDIR: tmpDir,
        PATH: `${fakeBinDir}:${Deno.env.get("PATH") ?? ""}`,
        CURL_OUT: agyCurlOut,
        HOME: tmpDir,
      },
    );
    assertEquals(await Deno.readTextFile(agyCurlOut), "agy is waiting for you");
  });
});

Deno.test(
  "exercises the change itself: run scripts/agent-alert.sh claude finished and prompt inside agents session claude tab",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir, fakeBinDir) => {
      // Create session using scripts/agents.sh (claude drops to shell immediately)
      const initRes = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "true",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_CHECK_SNAP_UPDATES_CMD: "true",
        AGENTS_LAPTOP_WINDOW_CMD: "true",
        HOME: tmpDir,
      });
      assertEquals(initRes.code, 0, `agents.sh failed: ${initRes.stderr}`);

      // Ensure tab mark is cleared before test
      await run("tmux", ["-L", socketName, "set", "-w", "-t", "agents:claude", "-u", "@waiting"], {
        TMUX_TMPDIR: tmpDir,
      });

      const curlOutFinished = `${tmpDir}/in_pane_curl_finished.txt`;
      // 1. Run agent-alert.sh claude finished directly from inside the claude tab
      const finishedCmd =
        `PATH="${fakeBinDir}:$PATH" CURL_OUT="${curlOutFinished}" HOME="${tmpDir}" bash "${ALERT_SCRIPT}" claude finished; echo finished-done > "${tmpDir}/finished-done.txt"`;
      await run(
        "tmux",
        ["-L", socketName, "send-keys", "-t", "agents:claude", finishedCmd, "C-m"],
        { TMUX_TMPDIR: tmpDir },
      );

      // Wait up to 3 seconds for finished command to complete
      let finishedDone = false;
      for (let i = 0; i < 30; i++) {
        if (await pathExists(`${tmpDir}/finished-done.txt`)) {
          finishedDone = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(finishedDone, "expected finished command to complete");

      // Verify tab is marked
      const waitingFinished = await run(
        "tmux",
        ["-L", socketName, "show", "-w", "-t", "agents:claude", "-v", "@waiting"],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(waitingFinished.stdout.trim(), "1");

      // Verify no ntfy request was sent
      assert(!(await pathExists(curlOutFinished)), "finished moment must not make ntfy request");

      // Clear the tab mark
      await run("tmux", ["-L", socketName, "set", "-w", "-t", "agents:claude", "-u", "@waiting"], {
        TMUX_TMPDIR: tmpDir,
      });

      // 2. Run agent-alert.sh claude prompt directly from inside the claude tab
      const curlOutPrompt = `${tmpDir}/in_pane_curl_prompt.txt`;
      const curlArgsPrompt = `${tmpDir}/in_pane_curl_args_prompt.txt`;
      const promptCmd =
        `PATH="${fakeBinDir}:$PATH" CURL_OUT="${curlOutPrompt}" CURL_ARGS_OUT="${curlArgsPrompt}" HOME="${tmpDir}" bash "${ALERT_SCRIPT}" claude prompt`;
      await run(
        "tmux",
        ["-L", socketName, "send-keys", "-t", "agents:claude", promptCmd, "C-m"],
        { TMUX_TMPDIR: tmpDir },
      );

      // Wait up to 3 seconds for curlOutPrompt to appear
      let foundPrompt = false;
      for (let i = 0; i < 30; i++) {
        if (await pathExists(curlOutPrompt)) {
          foundPrompt = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert(foundPrompt, "expected fake curl output from inside the claude tab for prompt moment");

      const body = await Deno.readTextFile(curlOutPrompt);
      assertEquals(body, "Claude is waiting for you");

      const args = await Deno.readTextFile(curlArgsPrompt);
      assert(args.includes("-H Priority: high"), "prompt curl must include Priority: high header");

      // Verify tab is marked
      const waitingPrompt = await run(
        "tmux",
        ["-L", socketName, "show", "-w", "-t", "agents:claude", "-v", "@waiting"],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(waitingPrompt.stdout.trim(), "1");
    });
  },
);

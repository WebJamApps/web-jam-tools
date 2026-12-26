import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { inputLock } from "../src/agent-message/input.ts";
import { TmuxTerminal } from "../src/agent-message/terminal.ts";
import { inspect } from "../src/agent-message/screen.ts";
import { type Endpoint, labelled, type Tool } from "../src/agent-message/record.ts";
import { tmuxRunner } from "../src/agents-web/server.ts";
import { agyId, claudeId, codexId, Owners } from "../src/agent-message/owner.ts";
import { isAgySession } from "../src/shared/codex_running_model.ts";

Deno.test("each tool gets a private pane with literal input, exact cursor and no fallback by name", async () => {
  const root = await Deno.makeTempDir();
  const tmux = tmuxRunner(["-S", root + "/test.sock", "-f", "/dev/null"]);
  const checked = async (...args: string[]) => {
    const result = await tmux(args);
    assertEquals(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  try {
    const caller = await checked(
      "new-session",
      "-d",
      "-x",
      "110",
      "-y",
      "12",
      "-s",
      "agents",
      "-n",
      "shell",
      "-P",
      "-F",
      "#{pane_id}",
      "cat",
    );
    // Only the owner records are synthetic. Use tmux's actual pane metadata.
    const terminal = new TmuxTerminal(tmux, {
      identify: (p) =>
        Promise.resolve({ ...p, pid: p.root, start: "1", session: "synthetic" + p.pane }),
      read: () => Promise.resolve({ lines: [], turns: [], active: false }),
    }, Number(caller.slice(1)));
    await assertRejects(() => terminal.caller(), Error, "Sender");
    await assertRejects(() => terminal.locate(9), Error, "Open tabs");
    let index = 2;
    for (const tool of ["claude", "codex", "agy"] as const) {
      const marker = { claude: "❯", codex: "›", agy: ">" }[tool];
      await checked(
        "new-window",
        "-d",
        "-t",
        "agents:" + index,
        "-n",
        tool,
        "/bin/bash",
        "-c",
        "cat; exit",
      );
      const owner = await terminal.locate(index);
      await terminal.type(owner, marker + (tool === "claude" ? "\u00a0" : " "));
      await terminal.sleep(50);
      const s = await terminal.screen(owner);
      assertEquals(inspect(s, tool), "empty");
      const message = labelled(owner, "C-c ; Enter");
      await terminal.type(owner, message);
      for (let n = 0; n < 20; n++) {
        await terminal.sleep(25);
        if (inspect(await terminal.screen(owner), tool, message) === "exact") break;
      }
      assertEquals(inspect(await terminal.screen(owner), tool, message), "exact");
      await checked("move-window", "-s", "agents:" + index, "-t", "agents:" + (index + 10));
      assertEquals((await terminal.locate(owner)).tab, index + 10);
      await terminal.type(owner);
      index++;
    }
    await checked(
      "new-window",
      "-d",
      "-t",
      "agents:6",
      "-n",
      "codex",
      "/bin/bash",
      "-c",
      'printf "› \\033[2mAsk Codex to do anything\\033[0m\\r\\033[2C"; cat; exit',
    );
    const codex = await terminal.locate(6);
    await terminal.sleep(100);
    const idle = await terminal.screen(codex);
    assertEquals(idle.lines[idle.y], "› Ask Codex to do anything");
    assertEquals(inspect(idle, "codex"), "empty");
    assertEquals(inspect({ ...idle, dimHint: false }, "codex"), "draft");
    assertEquals(inspect({ ...idle, x: 3 }, "codex"), "draft");
  } finally {
    await tmux(["kill-server"]);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("an interactive agy behind bash must own the unique live presence lock", async () => {
  const home = await Deno.makeTempDir();
  const tmux = tmuxRunner(["-S", home + "/test.sock", "-f", "/dev/null"]);
  const dir = home + "/.gemini/antigravity-cli";
  const logs = dir + "/brain/test/.system_generated/logs";
  const lock = dir + "/presence/test.lock";
  try {
    await Deno.mkdir(dir + "/presence", { recursive: true });
    await Deno.mkdir(logs, { recursive: true });
    await Deno.writeTextFile(logs + "/transcript.jsonl", "");
    await Deno.writeTextFile(dir + "/presence/stale.lock", "");
    // Model agy's process name, foreground tty and held lock, without a
    // --conversation argument or launching an actual agent.
    await Deno.symlink("/bin/bash", home + "/agy");
    const pane = await tmux([
      "new-session",
      "-d",
      "-s",
      "agents",
      "-n",
      "agy",
      "/bin/bash",
      "-c",
      'flock -F "$1" "$2" -c "read -r line"; exit',
      "wrapper",
      lock,
      home + "/agy",
    ]);
    assertEquals(pane.code, 0, pane.stderr);
    const terminal = new TmuxTerminal(tmux, new Owners(home, "synthetic"), 99);
    let found: Endpoint | undefined;
    for (let n = 0; n < 20 && !found; n++) {
      await terminal.sleep(25);
      found = await terminal.locate(0).catch(() => undefined);
    }
    const owner = found;
    assert(owner);
    assertEquals(owner.session, "test");
    await terminal.screen(owner);
    await assertRejects(() => agyId(home, owner.pid, "0"));
    await Deno.remove(lock);
    await Deno.writeTextFile(lock, "");
    await assertRejects(() => terminal.locate(owner));
  } finally {
    await tmux(["kill-server"]);
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("agy rejects unlocked, shared and ambiguous presence records", async () => {
  const home = await Deno.makeTempDir();
  try {
    const dir = home + "/.gemini/antigravity-cli/presence";
    await Deno.mkdir(dir, { recursive: true });
    // Read only our own start ticks under the suite's scoped permissions.
    const ticks = await new Deno.Command("/bin/bash", {
      args: [
        "-c",
        'read -r stat < "/proc/$1/stat"; read -ra fields <<< "${stat##*) }"; echo "${fields[19]}"',
        "ticks",
        String(Deno.pid),
      ],
    }).output();
    const start = new TextDecoder().decode(ticks.stdout).trim();
    const lookup = () => agyId(home, Deno.pid, start);
    using one = await Deno.open(dir + "/one.lock", { create: true, read: true, write: true });
    await assertRejects(lookup);
    one.lockSync(false);
    await assertRejects(lookup);
    one.unlockSync();
    one.lockSync(true);
    assertEquals(await lookup(), "one");
    using two = await Deno.open(dir + "/two.lock", { create: true, write: true });
    two.lockSync(true);
    await assertRejects(lookup);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("the scoped agent-message task permits the shared Codex caller check", async () => {
  const config = JSON.parse(await Deno.readTextFile(new URL("../deno.json", import.meta.url)));
  const task = config.tasks["agent-message"];
  const allowed = new Set(/--allow-env=(\S+)/.exec(task)![1].split(","));
  assert(task.includes("--no-prompt"));
  assertEquals(
    isAgySession({
      env: (key) => {
        assert(allowed.has(key), key);
        return undefined;
      },
    }),
    false,
  );
});

Deno.test("an input lock survives a crashing writer as an unlocked private file", async () => {
  const root = await Deno.makeTempDir();
  try {
    const target = { server: 17, pane: 6 };
    const path = root + "/input-17-6.lock";
    const child = new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        `const file = Deno.openSync(Deno.args[0],{create:true,write:true,mode:0o600});file.lockSync(true);console.log("locked");setInterval(()=>{},1000)`,
        path,
      ],
      stdout: "piped",
    }).spawn();
    try {
      const reader = child.stdout.getReader();
      assert(!(await reader.read()).done);
      await reader.cancel();
      assertThrows(() => inputLock(root, target));
    } finally {
      child.kill("SIGKILL");
      await child.status;
    }
    const before = await Deno.stat(path);
    using fresh = inputLock(root, target);
    assertEquals(fresh.statSync().ino, before.ino);
    assertEquals(fresh.statSync().mode! & 0o777, 0o600);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("owner records use the original paths and reject unknown or duplicate files", async () => {
  const home = await Deno.makeTempDir();
  try {
    const owners = new Owners(home, "synthetic");
    const endpoint = (tool: Tool) => ({
      tool,
      pane: 0,
      server: 1,
      pid: 1,
      tab: 3,
      tty: "/dev/pts/3",
      start: "1",
      session: "abc",
    });
    for (const tool of ["claude", "agy", "codex"] as const) {
      const owner = endpoint(tool);
      await assertRejects(() => owners.read(owner));
      const path = tool === "claude"
        ? "/.claude/projects/test/abc.jsonl"
        : tool === "agy"
        ? "/.gemini/antigravity-cli/brain/abc/.system_generated/logs/transcript.jsonl"
        : "/.codex/sessions/day/rollout-abc.jsonl";
      await Deno.mkdir(home + path.slice(0, path.lastIndexOf("/")), { recursive: true });
      const raw = tool === "codex"
        ? JSON.stringify({
          type: "session_meta",
          payload: { source: "cli", originator: "codex-tui", id: "abc" },
        }) + "\n"
        : "";
      await Deno.writeTextFile(home + path, raw);
      assertEquals((await owners.read(owner)).turns, []);
      await Deno.writeTextFile(home + path, "{");
      await assertRejects(() => owners.read(owner));
    }
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("a live Codex thread needs a unique, current pane binding and a writer lock", async () => {
  const home = await Deno.makeTempDir();
  const dir = home + "/.codex/";
  const snapshot = dir + "shell_snapshots/";
  const locks = dir + "thread-writer-locks/";
  try {
    await Deno.mkdir(snapshot, { recursive: true });
    await Deno.mkdir(locks);
    const lookup = () => codexId(home, "/test.sock,19,0", 2, "1");
    const id = crypto.randomUUID();
    const content = 'declare -x TMUX="/test.sock,19,0"\nexport TMUX_PANE="%2"\n';
    const file = snapshot + id + "." + Date.now() + ".sh";
    await Deno.writeTextFile(file, content);
    const path = locks + id + ".lock";
    using lock = await Deno.open(path, { create: true, write: true });
    await assertRejects(lookup);
    lock.lockSync(true);
    assertEquals(await lookup(), id);
    await assertRejects(() => codexId(home, "/test.sock,19,0", 3, "1"));
    await assertRejects(() => codexId(home, "/test.sock,20,0", 2, "1"));
    await assertRejects(() => codexId(home, "/test.sock,19,0", 2, "9999999999999"));
    await Deno.writeTextFile(file, content + 'export TMUX_PANE="%8"\n');
    await assertRejects(lookup);
    await Deno.writeTextFile(file, content);
    const other = crypto.randomUUID();
    await Deno.writeTextFile(snapshot + other + "." + Date.now() + ".sh", content);
    using second = await Deno.open(locks + other + ".lock", { create: true, write: true });
    second.lockSync(true);
    await assertRejects(lookup);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("Claude Code session records reject a reused PID or multiple active conversations", async () => {
  const home = await Deno.makeTempDir();
  try {
    const dir = home + "/.claude/sessions";
    await Deno.mkdir(dir, { recursive: true });
    const record = (sessionId: string) => JSON.stringify({ pid: 28, procStart: 123, sessionId });
    await Deno.writeTextFile(dir + "/source.json", record("first"));
    assertEquals(await claudeId(home, 28, "123"), "first");
    await assertRejects(() => claudeId(home, 28, "456"));
    await Deno.writeTextFile(dir + "/other.json", record("second"));
    await assertRejects(() => claudeId(home, 28, "123"));
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

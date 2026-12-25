import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { inputLock } from "../src/agent-message/input.ts";
import { TmuxTerminal } from "../src/agent-message/terminal.ts";
import { inspect } from "../src/agent-message/screen.ts";
import { type Endpoint, labelled, type Tool } from "../src/agent-message/record.ts";
import { tmuxRunner } from "../src/agents-web/server.ts";
import { claudeId, codexId, Owners } from "../src/agent-message/owner.ts";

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
      "claude",
      "-P",
      "-F",
      "#{pane_id}",
      "cat",
    );
    // Only the foreground program name is synthetic. Targets, coordinates,
    // text, cursor and server identities all come from the disposable server.
    const terminal = new TmuxTerminal(async (args) => {
      const out = await tmux(args);
      if (args[0] === "list-panes") {
        out.stdout = out.stdout.split("\n").map((line) => {
          const fields = line.split("\t");
          if (fields[1] !== caller && fields[7] === "cat") fields[7] = fields[3];
          return fields.join("\t");
        }).join("\n");
      }
      if (args[0] === "display-message") {
        out.stdout = out.stdout.replace(/ cat (claude|codex|agy)\n$/, " $1 $1\n");
      }
      return out;
    }, {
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
        "cat",
      );
      let owner: Endpoint | undefined;
      for (let n = 0; n < 40 && !owner; n++) {
        await terminal.sleep(25);
        owner = await terminal.locate(index).catch(() => undefined);
      }
      assert(owner, "Missing synthetic foreground " + tool);
      await terminal.type(owner, marker + " ");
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
  } finally {
    await tmux(["kill-server"]);
    await Deno.remove(root, { recursive: true });
  }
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

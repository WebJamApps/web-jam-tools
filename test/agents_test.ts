// test/agents_test.ts — web-jam-tools#1174
//
// Drives scripts/agents.sh against throwaway tmux servers (tmux -L) to verify:
// 1. Session `agents` is created with tabs `claude`, `codex`, `agy` (tab indices 1, 2, 3) in $HOME.
// 2. Session settings (window-size latest, base-index 1) are applied to the agents session only.
// 3. Tab names stay fixed (automatic-rename is off).
// 4. A second run attaches instead of creating a second session.
// 5. A tab drops to a plain shell prompt when its agent exits instead of closing.
// 6. The update command runs before a new session is created, never on attach, and a failure only warns.
// 7. CLI flags (-L, -S, --no-attach, --help, unknown args) behave correctly.
// 8. The mobile web server starts in the background unless one is running, and a failed start
//    only warns (web-jam-tools#2070).

import { assert, assertEquals, assertRejects } from "@std/assert";
import { ACTIVE_REPOS } from "../src/shared/repos.ts";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const AGENTS_SCRIPT = `${REPO_ROOT}scripts/agents.sh`;
// Every run gets a throwaway folder for the web server's PID file and log, so no test reads or
// writes the live ~/.config/agent-alerts.
const DEFAULT_WEB_DIR = Deno.makeTempDirSync({ prefix: "agents-web-dir-" });

Deno.test("agents installs a session-local shell command for future Codex clients", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const env = {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
    };
    const started = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(started.code, 0, started.stderr);
    const option = await run("tmux", [
      "-L",
      socketName,
      "show-options",
      "-v",
      "-t",
      "agents",
      "default-command",
    ], env);
    assert(option.stdout.includes("agents-codex.bash"), option.stdout);
  });
});

Deno.test("managed Codex preserves argument boundaries and refuses to guess changed syntax", async () => {
  const dir = await Deno.makeTempDir({ prefix: "agents-codex-" });
  try {
    const bin = `${dir}/bin`;
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      `${bin}/codex`,
      `#!/bin/bash
case "$*" in
  --version) echo 'codex-cli 0.180.0'; exit ;;
  --help) if [[ \${CHANGED-} ]]; then echo changed; else echo root; fi; exit ;;
  'resume --help') echo resume; exit ;;
  'fork --help') echo fork; exit ;;
  'agents --help') echo agents; exit ;;
esac
printf '%s\\0' "$@" > "$RECORD"
exit 7
`,
      { mode: 0o755 },
    );
    // The hash substitute makes the syntax fixture independent of a laptop installation.
    await Deno.writeTextFile(
      `${bin}/sha256sum`,
      `#!/bin/bash
read -r input
case "$input" in
 root) hash=4c1b51325a409918b58f887a88b3063c580eb43b3e3a646a8fcbf4b447d87b05 ;;
 resume) hash=f0b2899cfb5be2b2ffc0cb548efc10910a4d3f3ecf5346cfd1a4c9c3bb056985 ;;
 fork) hash=d926190e1b6aaacd36ec0df544eb46040db6b4dddf994363055833be42214571 ;;
 agents) hash=75fb5cd0608148d965249ada91e3130e77dea9c86264faf32f260d0aecbf99d2 ;;
 *) hash=changed ;;
esac
printf '%s  -\\n' "$hash"
`,
      { mode: 0o755 },
    );
    const examples: Array<[string[], "local" | "pass" | "warn"]> = [
      [[], "local"],
      [["review this"], "local"],
      [["-m", "example"], "local"],
      [["--profile", "example", "resume", "--last"], "local"],
      [["resume"], "local"],
      [["resume", "--last"], "local"],
      [["resume", "saved session"], "local"],
      [["fork", "--last"], "local"],
      [["agents"], "local"],
      [["--no-daemon"], "pass"],
      [["--no-daemon", "resume"], "pass"],
      [["resume", "--no-daemon"], "pass"],
      [["--", "--no-daemon"], "local"],
      [["--", "exec"], "local"],
      [["-m", "example", "resume this"], "local"],
      [["--remote", "unix://"], "pass"],
      [["resume", "--remote", "unix://"], "pass"],
      [["--cloud"], "pass"],
      [["--help"], "pass"],
      [["--version"], "pass"],
      [["exec", "example"], "pass"],
      [["e", "example"], "pass"],
      [["exec", "resume", "--last"], "pass"],
      [["review"], "pass"],
      [["app-server"], "pass"],
      [["remote-control", "--help"], "pass"],
      [["login", "--help"], "pass"],
      [["hello"], "local"],
      [["--future-option", "exec", "resume"], "warn"],
    ];
    for (const [args, outcome] of examples) {
      const result = await run("bash", [
        "-c",
        'source "$1" install; shift; codex "$@"',
        "test",
        `${REPO_ROOT}scripts/agents-codex.bash`,
        ...args,
      ], {
        HOME: dir,
        RECORD: `${dir}/args`,
        PATH: `${bin}:/usr/bin:/bin`,
      });
      if (args.join(" ") === "--help" || args.join(" ") === "--version") {
        assertEquals(result.code, 0);
        continue;
      }
      assertEquals(result.code, 7, JSON.stringify(args));
      const recorded = (await Deno.readTextFile(`${dir}/args`)).split("\0").slice(0, -1);
      assertEquals(recorded, outcome === "local" ? ["--no-daemon", ...args] : args);
      assertEquals(result.stderr.includes("uncertain Codex syntax"), outcome === "warn");
    }
    const changed = await run("bash", [
      "-c",
      'source "$1" install; codex hello',
      "test",
      `${REPO_ROOT}scripts/agents-codex.bash`,
    ], {
      HOME: dir,
      RECORD: `${dir}/args`,
      PATH: `${bin}:/usr/bin:/bin`,
      CHANGED: "1",
    });
    assertEquals(changed.code, 7);
    assert(changed.stderr.includes("unsupported"));
    assertEquals((await Deno.readTextFile(`${dir}/args`)).split("\0").slice(0, -1), ["hello"]);
    const child = await run("bash", [
      "-c",
      'source "$1" install; bash -c "type -t codex"',
      "test",
      `${REPO_ROOT}scripts/agents-codex.bash`,
    ], {
      HOME: dir,
      PATH: `${bin}:/usr/bin:/bin`,
    });
    assertEquals(child.stdout.trim(), "file");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("managed login and post-agent shells preserve startup files and appended prompt hooks", async () => {
  await withThrowawayTmux(async (socketName, dir) => {
    await Deno.writeTextFile(
      `${dir}/.bash_profile`,
      `printf L >> "$HOME/startup"
source "$HOME/.bashrc"
PROMPT_COMMAND+=('printf H >> "$HOME/hooks"')
`,
    );
    await Deno.writeTextFile(`${dir}/.bashrc`, 'printf I >> "$HOME/startup"\n');
    const env = {
      HOME: dir,
      SHELL: "/bin/bash",
      TMUX_TMPDIR: dir,
      PROMPT_COMMAND: "",
      AGENTS_CLAUDE_CMD: "true",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
    };
    const tmux = (...args: string[]) => run("tmux", ["-L", socketName, ...args], env);
    const waitForFile = async (name: string, pattern: RegExp) => {
      for (let i = 0; i < 100; i++) {
        const content = await Deno.readTextFile(`${dir}/${name}`).catch(() => "");
        if (pattern.test(content)) return content;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`Timed out waiting for ${name}`);
    };
    const start = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(start.code, 0, start.stderr);
    await waitForFile("startup", /^I$/);
    assertEquals((await tmux("new-window", "-d", "-t", "agents", "-n", "ordinary")).code, 0);
    await waitForFile("startup", /^ILI$/);
    await waitForFile("hooks", /H/);
    assertEquals(
      (await tmux(
        "send-keys",
        "-t",
        "agents:ordinary",
        'type -t codex > "$HOME/window-type"',
        "Enter",
      )).code,
      0,
    );
    assertEquals((await waitForFile("window-type", /function/)).trim(), "function");
    const split = await tmux(
      "split-window",
      "-d",
      "-P",
      "-F",
      "#{pane_id}",
      "-t",
      "agents:ordinary",
    );
    assertEquals(split.code, 0, split.stderr);
    await waitForFile("startup", /^ILILI$/);
    assertEquals(
      (await tmux(
        "send-keys",
        "-t",
        split.stdout.trim(),
        'type -t codex > "$HOME/split-type"',
        "Enter",
      )).code,
      0,
    );
    assertEquals((await waitForFile("split-type", /function/)).trim(), "function");
    assert((await Deno.readTextFile(`${dir}/hooks`)).length >= 2);
    const secondAttach = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(secondAttach.code, 0, secondAttach.stderr);
    assertEquals(await Deno.readTextFile(`${dir}/startup`), "ILILI");
  });
});

Deno.test("attach preserves a custom session shell command", async () => {
  await withThrowawayTmux(async (socketName, dir) => {
    const env = {
      HOME: dir,
      SHELL: "/bin/bash",
      TMUX_TMPDIR: dir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
    };
    const tmux = (...args: string[]) => run("tmux", ["-L", socketName, ...args], env);
    const start = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(start.code, 0, start.stderr);
    assertEquals(
      (await tmux("set-option", "-t", "agents", "default-command", "exec /bin/sh")).code,
      0,
    );
    const attach = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(attach.code, 0, attach.stderr);
    assert(attach.stderr.includes("custom tmux default-command preserved"));
    assertEquals(
      (await tmux("show-options", "-v", "-t", "agents", "default-command")).stdout.trim(),
      "exec /bin/sh",
    );
  });
});

Deno.test("an explicitly selected non-Bash shell is preserved with a warning", async () => {
  await withThrowawayTmux(async (socketName, dir) => {
    const env = {
      HOME: dir,
      SHELL: "/bin/sh",
      TMUX_TMPDIR: dir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
    };
    const started = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(started.code, 0, started.stderr);
    assert(started.stderr.includes("warning: non-Bash shell preserved"), started.stderr);
    const option = await run("tmux", [
      "-L",
      socketName,
      "show-options",
      "-Av",
      "-t",
      "agents",
      "default-command",
    ], env);
    assertEquals(option.code, 0, option.stderr);
    assertEquals(option.stdout.trim(), "");
    const attached = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(attached.code, 0, attached.stderr);
    assert(attached.stderr.includes("warning: non-Bash shell preserved"), attached.stderr);
  });
});

Deno.test("agents preserves inherited tmux startup overrides", async () => {
  for (
    const [option, value] of [["default-command", "exec /bin/sh"], ["default-shell", "/bin/sh"]]
  ) {
    await withThrowawayTmux(async (socketName, dir) => {
      const env = {
        HOME: dir,
        SHELL: "/bin/bash",
        TMUX_TMPDIR: dir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
      };
      const tmux = (...args: string[]) => run("tmux", ["-L", socketName, ...args], env);
      assertEquals((await tmux("new-session", "-d", "-s", "other", "sleep 60")).code, 0);
      assertEquals((await tmux("set-option", "-g", option, value)).code, 0);
      const start = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(start.code, 0, start.stderr);
      assert(
        start.stderr.includes("independent Codex startup could not be confirmed"),
        start.stderr,
      );
      assertEquals(
        (await tmux("show-options", "-Av", "-t", "agents", option)).stdout.trim(),
        value,
      );
      if (option === "default-shell") {
        assertEquals(
          (await tmux("show-options", "-Av", "-t", "agents", "default-command")).stdout.trim(),
          "",
        );
      }
    });
  }
});

Deno.test("attach adopts a later inherited shell override", async () => {
  for (
    const [option, value] of [["default-command", "exec /bin/sh"], ["default-shell", "/bin/sh"]]
  ) {
    await withThrowawayTmux(async (socketName, dir) => {
      const env = {
        HOME: dir,
        SHELL: "/bin/bash",
        TMUX_TMPDIR: dir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
      };
      const tmux = (...args: string[]) => run("tmux", ["-L", socketName, ...args], env);
      const first = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(first.code, 0, first.stderr);
      assert(
        (await tmux("show-options", "-qv", "-t", "agents", "default-command")).stdout.includes(
          "agents-codex.bash",
        ),
      );
      assertEquals((await tmux("set-option", "-g", option, value)).code, 0);
      const attach = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(attach.code, 0, attach.stderr);
      assert(
        attach.stderr.includes("independent Codex startup could not be confirmed"),
        attach.stderr,
      );
      assertEquals(
        (await tmux("show-options", "-Av", "-t", "agents", option)).stdout.trim(),
        value,
      );
      assertEquals(
        (await tmux("show-options", "-qv", "-t", "agents", "default-command")).stdout.trim(),
        "",
      );
    });
  }
});

Deno.test("a login alias is preserved without a shell syntax error", async () => {
  await withThrowawayTmux(async (socketName, dir) => {
    await Deno.writeTextFile(`${dir}/.bash_profile`, "alias codex='printf existing'\n");
    const env = {
      HOME: dir,
      SHELL: "/bin/bash",
      TMUX_TMPDIR: dir,
      PROMPT_COMMAND: "",
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
    };
    const tmux = (...args: string[]) => run("tmux", ["-L", socketName, ...args], env);
    const start = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(start.code, 0, start.stderr);
    assertEquals((await tmux("new-window", "-d", "-t", "agents", "-n", "alias")).code, 0);
    assertEquals(
      (await tmux("send-keys", "-t", "agents:alias", 'type -t codex > "$HOME/alias-type"', "Enter"))
        .code,
      0,
    );
    let kind = "";
    for (let i = 0; i < 100 && !kind; i++) {
      kind = await Deno.readTextFile(`${dir}/alias-type`).catch(() => "");
      if (!kind) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assertEquals(kind.trim(), "alias");
    const screen = (await tmux("capture-pane", "-p", "-t", "agents:alias")).stdout.replaceAll(
      "\n",
      "",
    );
    assert(screen.includes("existing codex definition preserved"), screen);
    assert(!screen.includes("syntax error"), screen);
  });
});

Deno.test("a profile replacing the setup keeps its prompt hook and receives a warning", async () => {
  await withThrowawayTmux(async (socketName, dir) => {
    await Deno.writeTextFile(
      `${dir}/.bash_profile`,
      `PROMPT_COMMAND='printf H >> "$HOME/hooks"'\n`,
    );
    const env = {
      HOME: dir,
      SHELL: "/bin/bash",
      TMUX_TMPDIR: dir,
      PROMPT_COMMAND: "",
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
    };
    const tmux = (...args: string[]) => run("tmux", ["-L", socketName, ...args], env);
    const start = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(start.code, 0, start.stderr);
    assertEquals((await tmux("new-window", "-d", "-t", "agents", "-n", "conflict")).code, 0);
    for (let i = 0; i < 100; i++) {
      if ((await Deno.readTextFile(`${dir}/hooks`).catch(() => "")).includes("H")) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert((await Deno.readTextFile(`${dir}/hooks`)).includes("H"));
    const screen = await tmux("capture-pane", "-p", "-t", "agents:conflict");
    assert(
      screen.stdout.replaceAll("\n", "").includes("independent Codex startup cannot be confirmed"),
      screen.stdout,
    );
  });
});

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
    stdout: "piped",
    stderr: "piped",
    // Default the laptop-window step, agy-config check, token-expiry, snap-update, health-report and fetch-repos checks to stubs so tests stay isolated.
    env: {
      ...Deno.env.toObject(),
      // The standard fixture models a Bash session, regardless of the test runner's shell.
      // Individual tests can still select another shell through their explicit env override.
      SHELL: "/bin/bash",
      // Never inherit the tmux session the test runner happens to run in: its pane id (e.g. %0)
      // also names a pane on the throwaway server, so agents.sh would think it runs inside the
      // target session and send its output to the restart hold pane. agents.sh treats empty as unset.
      TMUX: "",
      TMUX_PANE: "",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_CHECK_TOKEN_EXPIRY_CMD: "true",
      AGENTS_CHECK_ORG_LIMITS_CMD: "true",
      AGENTS_CHECK_SNAP_UPDATES_CMD: "true",
      AGENTS_HEALTH_REPORT_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
      AGENTS_FETCH_REPOS_CMD: "true",
      // Unstubbed, these ran the real update-all.sh (claude/agy/codex updates) and update-scripts.sh,
      // which pulls dev into the canonical clone and reinstalls the machine's hooks from it.
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      // Unstubbed, this started the real mobile web server on the laptop's Tailscale address.
      AGENTS_WEB_CMD: "true",
      AGENTS_WEB_DIR: DEFAULT_WEB_DIR,
      ...(env ?? {}),
    },
  });
  const { code, stdout, stderr } = await command.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

async function withThrowawayTmux(
  fn: (socketName: string, tmpDir: string) => Promise<void>,
): Promise<void> {
  const tmpDir = await Deno.makeTempDir({ prefix: "agents-test-" });
  const socketName = `test-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await fn(socketName, tmpDir);
  } finally {
    // Kill the throwaway server if it is running
    await run("tmux", ["-L", socketName, "kill-server"], { TMUX_TMPDIR: tmpDir });
    try {
      await Deno.remove(tmpDir, { recursive: true });
    } catch {
      // ignore cleanup errors
    }
  }
}

Deno.test("agents.sh creates session 'agents' with tabs claude, codex, agy (indices 1, 2, 3) in $HOME", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0, `agents.sh failed: ${res.stdout}\n${res.stderr}`);

    // Verify session existence
    const hasSession = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
      TMUX_TMPDIR: tmpDir,
    });
    assertEquals(hasSession.code, 0, "session 'agents' should exist");

    // Verify windows: index, name, pane_current_path.
    // A pane just created with `-c "$HOME"` briefly reports the directory the
    // tmux server was started from, until its process has changed directory.
    // Poll until the paths settle (bounded), then assert, so a read that lands
    // in that window does not fail the test.
    const homeDir = Deno.env.get("HOME")!;
    const expectedWindows = [
      `1:claude:${homeDir}`,
      `2:codex:${homeDir}`,
      `3:agy:${homeDir}`,
    ];
    let actualWindows: string[] = [];
    for (let attempt = 0; attempt < 50; attempt++) {
      const listWindows = await run(
        "tmux",
        [
          "-L",
          socketName,
          "list-windows",
          "-t",
          "agents",
          "-F",
          "#{window_index}:#{window_name}:#{pane_current_path}",
        ],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(listWindows.code, 0);
      actualWindows = listWindows.stdout.trim().split("\n");
      if (actualWindows.join("\n") === expectedWindows.join("\n")) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assertEquals(actualWindows, expectedWindows);

    // Verify active window is tab 1 (claude)
    const activeWindow = await run(
      "tmux",
      ["-L", socketName, "list-windows", "-t", "agents", "-F", "#{window_index}:#{window_active}"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(activeWindow.code, 0);
    const activeLines = activeWindow.stdout.trim().split("\n");
    assertEquals(activeLines, ["1:1", "2:0", "3:0"]);

    // Verify session settings: window-size latest
    const windowSize = await run(
      "tmux",
      ["-L", socketName, "show", "-t", "agents", "-v", "window-size"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(windowSize.code, 0);
    assertEquals(windowSize.stdout.trim(), "latest");

    // Verify session settings: base-index 1
    const baseIndex = await run(
      "tmux",
      ["-L", socketName, "show", "-t", "agents", "-v", "base-index"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(baseIndex.code, 0);
    assertEquals(baseIndex.stdout.trim(), "1");
  });
});

Deno.test("agents.sh turns off automatic-rename so tab names stay fixed", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0);

    // Verify automatic-rename is 0 for all windows
    const autoRename = await run(
      "tmux",
      [
        "-L",
        socketName,
        "list-windows",
        "-t",
        "agents",
        "-F",
        "#{window_name}:#{automatic-rename}",
      ],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(autoRename.code, 0);
    const renameLines = autoRename.stdout.trim().split("\n");
    assertEquals(renameLines, ["claude:0", "codex:0", "agy:0"]);

    // Run a command in the pane and ensure window name does not rename
    await run("tmux", [
      "-L",
      socketName,
      "send-keys",
      "-t",
      "agents:claude",
      "echo renamed-test",
      "C-m",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    await new Promise((r) => setTimeout(r, 200));

    const checkWindow = await run(
      "tmux",
      ["-L", socketName, "display-message", "-t", "agents:1", "-p", "#{window_name}"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(checkWindow.stdout.trim(), "claude");
  });
});

Deno.test("agents.sh second run attaches to existing session without creating a duplicate", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    // First run creates the session
    const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res1.code, 0);

    // Second run targets the same socket
    const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res2.code, 0, `Second run failed: ${res2.stdout}\n${res2.stderr}`);

    // Verify there is still only one session named 'agents'
    const listSessions = await run("tmux", [
      "-L",
      socketName,
      "list-sessions",
      "-F",
      "#{session_name}",
    ], {
      TMUX_TMPDIR: tmpDir,
    });
    assertEquals(listSessions.code, 0);
    const sessions = listSessions.stdout.trim().split("\n");
    assertEquals(sessions, ["agents"]);
  });
});

Deno.test("agents.sh started twice at the same moment never fails with duplicate session", async () => {
  // The laptop and the tablet connecting at once must both succeed and share one session.
  for (let trial = 0; trial < 5; trial++) {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const env = {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_UPDATE_SCRIPTS_CMD: "true",
        AGENTS_LAPTOP_WINDOW_CMD: "true",
      };
      const [first, second] = await Promise.all([
        run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env),
        run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env),
      ]);
      assertEquals(first.code, 0, `first run failed: ${first.stderr}`);
      assertEquals(second.code, 0, `second run failed: ${second.stderr}`);

      const sessions = await run("tmux", [
        "-L",
        socketName,
        "list-sessions",
        "-F",
        "#{session_name}",
      ], {
        TMUX_TMPDIR: tmpDir,
      });
      assertEquals(sessions.stdout.trim().split("\n"), ["agents"]);

      const windows = await run(
        "tmux",
        ["-L", socketName, "list-windows", "-t", "agents", "-F", "#{window_index}:#{window_name}"],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(windows.stdout.trim().split("\n"), ["1:claude", "2:codex", "3:agy"]);
    });
  }
});

Deno.test("agents.sh drops a tab to a plain shell when its agent exits instead of closing the tab", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    // Configure the claude tab to run an agent that exits immediately
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sh -c 'exit 0'",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0);

    // Wait briefly for the exit command to finish and exec to shell
    await new Promise((r) => setTimeout(r, 200));

    // The claude tab must still exist and be open
    const listWindows = await run(
      "tmux",
      ["-L", socketName, "list-windows", "-t", "agents", "-F", "#{window_index}:#{window_name}"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(listWindows.code, 0);
    const windows = listWindows.stdout.trim().split("\n");
    assert(
      windows.includes("1:claude"),
      `claude window should still exist, got: ${windows.join(", ")}`,
    );

    // Verify the command currently running in the pane is a shell (bash/sh)
    const currentCmd = await run(
      "tmux",
      ["-L", socketName, "list-panes", "-t", "agents:claude", "-F", "#{pane_current_command}"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(currentCmd.code, 0);
    const runningCmd = currentCmd.stdout.trim();
    assert(
      runningCmd === "bash" || runningCmd === "sh",
      `expected pane to drop to a shell (bash or sh), got: ${runningCmd}`,
    );
  });
});

Deno.test("agents run through its ~/.local/bin symlink passes the repo's claude-settings.json to claude (web-jam-tools#1176)", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    // install-hooks.sh links scripts/agents.sh as ~/.local/bin/agents; run it the same way.
    const binDir = `${tmpDir}/bin`;
    await Deno.mkdir(binDir);
    await Deno.symlink(AGENTS_SCRIPT, `${binDir}/agents`);
    // A fake claude that records the arguments it was started with.
    const argsOut = `${tmpDir}/claude-args.txt`;
    await Deno.writeTextFile(
      `${binDir}/claude`,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsOut}"\n`,
    );
    await Deno.chmod(`${binDir}/claude`, 0o755);

    const res = await run(`${binDir}/agents`, ["-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}`,
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0, res.stderr);

    let args = "";
    for (let i = 0; i < 30 && !args; i++) {
      try {
        args = await Deno.readTextFile(argsOut);
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    assertEquals(args.trim().split("\n"), [
      "--settings",
      `${REPO_ROOT}scripts/claude-settings.json`,
    ]);
  });
});

Deno.test("agents started over SSH starts every tab without SSH_* variables, so agy keeps its keyring login", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    // Each tab records the SSH variables its agent command sees.
    const probe = (name: string) =>
      `echo "[$SSH_CONNECTION|$SSH_CLIENT|$SSH_TTY]" > ${tmpDir}/${name}.env; sleep 60`;
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      SSH_CONNECTION: "100.85.167.74 43414 100.66.248.113 22",
      SSH_CLIENT: "100.85.167.74 43414 22",
      SSH_TTY: "/dev/pts/0",
      AGENTS_CLAUDE_CMD: probe("claude"),
      AGENTS_CODEX_CMD: probe("codex"),
      AGENTS_AGY_CMD: probe("agy"),
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0, res.stderr);

    for (const name of ["claude", "codex", "agy"]) {
      let seen = "";
      for (let i = 0; i < 30 && !seen; i++) {
        try {
          seen = (await Deno.readTextFile(`${tmpDir}/${name}.env`)).trim();
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      assertEquals(seen, "[||]", `${name} tab saw SSH variables: ${seen}`);
    }
  });
});

Deno.test("agents starts the agy tab with no model or effort, so the operator's saved choice holds", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const bin = `${tmpDir}/bin`;
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      `${bin}/agy`,
      `#!/usr/bin/env bash\nprintf '%s:%s\\n' "$#" "$*" > '${tmpDir}/agy.args'\nsleep 60\n`,
      { mode: 0o755 },
    );
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "",
    });
    assertEquals(res.code, 0, res.stderr);
    let seen = "";
    for (let i = 0; i < 30 && !seen; i++) {
      seen = (await Deno.readTextFile(`${tmpDir}/agy.args`).catch(() => "")).trim();
      if (!seen) await new Promise((r) => setTimeout(r, 100));
    }
    assertEquals(seen, "0:");
  });
});

Deno.test("agents.sh supports -S socket path and --no-attach", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agents-test-sock-" });
  const socketPath = `${tmpDir}/custom_socket`;
  try {
    const res = await run("bash", [AGENTS_SCRIPT, "-S", socketPath, "--no-attach"], {
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0, res.stderr);

    const hasSession = await run("tmux", ["-S", socketPath, "has-session", "-t", "agents"]);
    assertEquals(hasSession.code, 0, "session should exist on custom socket path");
  } finally {
    await run("tmux", ["-S", socketPath, "kill-server"]);
    try {
      await Deno.remove(tmpDir, { recursive: true });
    } catch {
      // ignore
    }
  }
});

Deno.test("agents.sh --help prints usage and exits 0", async () => {
  const res = await run("bash", [AGENTS_SCRIPT, "--help"]);
  assertEquals(res.code, 0);
  assert(res.stdout.includes("Usage:"));
  assert(res.stdout.includes("[-L socket]"));
  assert(res.stdout.includes("[--restart]"));
});

Deno.test("agents.sh refuses unknown arguments", async () => {
  const res = await run("bash", [AGENTS_SCRIPT, "--invalid-flag"]);
  assertEquals(res.code, 1);
  assert(res.stderr.includes("error: unknown argument: --invalid-flag"));
});

Deno.test("agents.sh runs the update command before the new session exists, and not when it only attaches", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const marker = `${tmpDir}/update-ran.txt`;
    // Records whether the `agents` session existed at the moment the update ran.
    const updateCmd = `sh -c 'if tmux -L ${socketName} has-session -t agents 2>/dev/null; ` +
      `then echo session-existed; else echo no-session-yet; fi >> "${marker}"'`;
    const env = {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: updateCmd,
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    };
    const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(res1.code, 0, res1.stderr);
    assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), ["no-session-yet"]);

    // Second run only attaches, so the update command must not run again.
    const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(res2.code, 0, res2.stderr);
    assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), ["no-session-yet"]);
  });
});

Deno.test("agents.sh still creates the session and exits 0, with a warning, when the update command fails", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "exit 1",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0, res.stderr);
    assert(res.stderr.includes("warning: update-all failed"), `no warning in: ${res.stderr}`);
    const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
      TMUX_TMPDIR: tmpDir,
    });
    assertEquals(has.code, 0);
  });
});

Deno.test("agents.sh runs update-scripts after update-all and before the new session exists, and not when it only attaches", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const marker = `${tmpDir}/order.txt`;
    const sessionState = `if tmux -L ${socketName} has-session -t agents 2>/dev/null; ` +
      `then echo session-existed; else echo no-session-yet; fi`;
    const env = {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: `echo update-all >> "${marker}"`,
      AGENTS_UPDATE_SCRIPTS_CMD: `echo "update-scripts $(${sessionState})" >> "${marker}"`,
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    };
    const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(res1.code, 0, res1.stderr);
    const expected = ["update-all", "update-scripts no-session-yet"];
    assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);

    // Second run only attaches, so neither update command runs again.
    const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(res2.code, 0, res2.stderr);
    assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);
  });
});

Deno.test("agents.sh still creates the session and exits 0, with a warning, when the update-scripts command fails", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "exit 1",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0, res.stderr);
    assert(
      res.stderr.includes(
        "warning: update-scripts failed; starting the agents with the hooks already installed",
      ),
      `no warning in: ${res.stderr}`,
    );
    assert(!res.stderr.includes("warning: update-all failed"), res.stderr);
    const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
      TMUX_TMPDIR: tmpDir,
    });
    assertEquals(has.code, 0);
  });
});

Deno.test("agents.sh still creates the session and exits 0, with a warning, when fetch dev fails", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_FETCH_REPOS_CMD: "exit 1",
    });
    assertEquals(res.code, 0, res.stderr);
    assert(
      res.stderr.includes(
        "warning: fetch dev failed; starting the agents anyway",
      ),
      `no warning in: ${res.stderr}`,
    );
    assert(!res.stderr.includes("warning: update-all failed"), res.stderr);
    const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
      TMUX_TMPDIR: tmpDir,
    });
    assertEquals(has.code, 0);
  });
});

Deno.test("agents.sh fetches dev for the eight clones in its update step and warns on clone failure", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_FETCH_REPOS_CMD: "",
      AGENTS_WEBJAMAPPS_DIR: tmpDir,
    });
    assertEquals(res.code, 0, res.stderr);
    assert(
      res.stderr.includes("warning: fetch dev failed for web-jam-tools"),
      `no warning in: ${res.stderr}`,
    );
    const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
      TMUX_TMPDIR: tmpDir,
    });
    assertEquals(has.code, 0);
  });
});

Deno.test("agents.sh runs fetch dev after update-scripts and before the new session exists, and not when it only attaches", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const marker = `${tmpDir}/order.txt`;
    const sessionState = `if tmux -L ${socketName} has-session -t agents 2>/dev/null; ` +
      `then echo session-existed; else echo no-session-yet; fi`;
    const env = {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: `echo update-all >> "${marker}"`,
      AGENTS_UPDATE_SCRIPTS_CMD: `echo "update-scripts $(${sessionState})" >> "${marker}"`,
      AGENTS_FETCH_REPOS_CMD: `echo "fetch-repos $(${sessionState})" >> "${marker}"`,
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    };
    const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(res1.code, 0, res1.stderr);
    const expected = [
      "update-all",
      "update-scripts no-session-yet",
      "fetch-repos no-session-yet",
    ];
    assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);

    // Second run only attaches, so fetch command does not run again.
    const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(res2.code, 0, res2.stderr);
    assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);
  });
});

Deno.test(
  "agents.sh runs check-token-expiry after update-all and before update-scripts when creating a new session, and not when it only attaches (web-jam-tools#1534)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const marker = `${tmpDir}/order.txt`;
      const sessionState = `if tmux -L ${socketName} has-session -t agents 2>/dev/null; ` +
        `then echo session-existed; else echo no-session-yet; fi`;
      const env = {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: `echo update-all >> "${marker}"`,
        AGENTS_CHECK_TOKEN_EXPIRY_CMD:
          `echo "check-token-expiry $(${sessionState})" >> "${marker}"`,
        AGENTS_UPDATE_SCRIPTS_CMD: `echo "update-scripts $(${sessionState})" >> "${marker}"`,
        AGENTS_LAPTOP_WINDOW_CMD: "true",
      };
      const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res1.code, 0, res1.stderr);
      const expected = [
        "update-all",
        "check-token-expiry no-session-yet",
        "update-scripts no-session-yet",
      ];
      assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);

      // Second run only attaches, so check-token-expiry does not run again.
      const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res2.code, 0, res2.stderr);
      assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);
    });
  },
);

Deno.test(
  "agents.sh starts the agents and exits 0 whatever check-token-expiry reports (web-jam-tools#1534)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_CHECK_TOKEN_EXPIRY_CMD: "echo 'warning: GitHub token expires soon' >&2; exit 1",
        AGENTS_UPDATE_SCRIPTS_CMD: "true",
        AGENTS_LAPTOP_WINDOW_CMD: "true",
      });
      assertEquals(res.code, 0, res.stderr);
      assert(
        res.stderr.includes("warning: GitHub token expires soon"),
        `expected check warning in: ${res.stderr}`,
      );
      assert(
        res.stderr.includes(
          "warning: GitHub token expiry check failed; starting the agents anyway",
        ),
        `expected failure warning in: ${res.stderr}`,
      );
      const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
        TMUX_TMPDIR: tmpDir,
      });
      assertEquals(has.code, 0);
    });
  },
);

Deno.test(
  "agents.sh runs the snap update check after the token check and before update-scripts when creating a new session, and not when it only attaches",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const marker = `${tmpDir}/order.txt`;
      const env = {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_CHECK_TOKEN_EXPIRY_CMD: `echo check-token-expiry >> "${marker}"`,
        AGENTS_CHECK_SNAP_UPDATES_CMD: `echo check-snap-updates >> "${marker}"`,
        AGENTS_UPDATE_SCRIPTS_CMD: `echo update-scripts >> "${marker}"`,
      };
      const expected = ["check-token-expiry", "check-snap-updates", "update-scripts"];
      const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res1.code, 0, res1.stderr);
      assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);

      const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res2.code, 0, res2.stderr);
      assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);
    });
  },
);

Deno.test(
  "agents.sh runs check-org-interaction-limits after check-token-expiry and before snap updates on new session, and skips on attach (web-jam-tools#2075)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const marker = `${tmpDir}/order.txt`;
      const env = {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_CHECK_TOKEN_EXPIRY_CMD: `echo check-token-expiry >> "${marker}"`,
        AGENTS_CHECK_ORG_LIMITS_CMD: `echo check-org-limits >> "${marker}"`,
        AGENTS_CHECK_SNAP_UPDATES_CMD: `echo check-snap-updates >> "${marker}"`,
        AGENTS_UPDATE_SCRIPTS_CMD: `echo update-scripts >> "${marker}"`,
      };
      const expected = [
        "check-token-expiry",
        "check-org-limits",
        "check-snap-updates",
        "update-scripts",
      ];
      const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res1.code, 0, res1.stderr);
      assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);

      // Attaching to an existing session must not re-run check-org-limits.
      const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res2.code, 0, res2.stderr);
      assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), expected);
    });
  },
);

Deno.test(
  "agents.sh starts the agents and exits 0 whatever check-org-interaction-limits reports (web-jam-tools#2075)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_CHECK_ORG_LIMITS_CMD:
          "echo 'warning: no GitHub organization interaction limit is active' >&2; exit 1",
        AGENTS_UPDATE_SCRIPTS_CMD: "true",
        AGENTS_LAPTOP_WINDOW_CMD: "true",
      });
      assertEquals(res.code, 0, res.stderr);
      assert(
        res.stderr.includes("warning: no GitHub organization interaction limit is active"),
        `expected check warning in: ${res.stderr}`,
      );
      assert(
        res.stderr.includes(
          "warning: GitHub org interaction-limits check failed; starting the agents anyway",
        ),
        `expected failure warning in: ${res.stderr}`,
      );
      const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
        TMUX_TMPDIR: tmpDir,
      });
      assertEquals(has.code, 0);
    });
  },
);

Deno.test("agents.sh starts the agents and exits 0 when the snap update check fails", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_CHECK_SNAP_UPDATES_CMD: "exit 1",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
    });
    assertEquals(res.code, 0, res.stderr);
    assert(
      res.stderr.includes("warning: snap update check failed; starting the agents anyway"),
      `expected failure warning in: ${res.stderr}`,
    );
    const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
      TMUX_TMPDIR: tmpDir,
    });
    assertEquals(has.code, 0);
  });
});

Deno.test(
  "agents.sh runs health-report first before anything else, and runs it again when attaching (web-jam-tools#1660)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const marker = `${tmpDir}/order.txt`;
      const env = {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_HEALTH_REPORT_CMD: `echo health-report >> "${marker}"`,
        AGENTS_UPDATE_CMD: `echo update-all >> "${marker}"`,
        AGENTS_LAPTOP_WINDOW_CMD: "true",
      };

      // 1. Initial run creates session: health-report runs first, then update-all
      const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res1.code, 0, res1.stderr);
      assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), [
        "health-report",
        "update-all",
      ]);

      // 2. Second run attaches to existing session: health-report runs again (update-all does not)
      const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res2.code, 0, res2.stderr);
      assertEquals((await Deno.readTextFile(marker)).trim().split("\n"), [
        "health-report",
        "update-all",
        "health-report",
      ]);
    });
  },
);

Deno.test(
  "agents.sh warns and continues when health-report exits 1 (web-jam-tools#1660)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_HEALTH_REPORT_CMD: "exit 1",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_LAPTOP_WINDOW_CMD: "true",
      });
      assertEquals(res.code, 0, res.stderr);
      assert(
        res.stderr.includes("warning: health-report failed; continuing anyway"),
        `expected warning in stderr: ${res.stderr}`,
      );
      const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
        TMUX_TMPDIR: tmpDir,
      });
      assertEquals(has.code, 0);
    });
  },
);

// ---- Laptop window over SSH (web-jam-tools#1128) ----

const SSH_ENV = { SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" };

function stubEnv(tmpDir: string, windowCmd: string, extra: Record<string, string> = {}) {
  return {
    TMUX_TMPDIR: tmpDir,
    AGENTS_CLAUDE_CMD: "sleep 60",
    AGENTS_CODEX_CMD: "sleep 60",
    AGENTS_AGY_CMD: "sleep 60",
    AGENTS_UPDATE_CMD: "true",
    AGENTS_UPDATE_SCRIPTS_CMD: "true",
    AGENTS_LAPTOP_WINDOW_CMD: windowCmd,
    AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
    ...extra,
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

Deno.test("agents.sh over SSH opens the laptop window when it creates the session", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const marker = `${tmpDir}/window-ran.txt`;
    const res = await run(
      "bash",
      [AGENTS_SCRIPT, "-L", socketName, "--no-attach"],
      stubEnv(tmpDir, `touch "${marker}"`, SSH_ENV),
    );
    assertEquals(res.code, 0, res.stderr);
    assert(await exists(marker), "laptop-window stub did not run");
  });
});

Deno.test("agents.sh runs the laptop-window command without SSH_* variables so the window is not counted as an SSH client", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const marker = `${tmpDir}/window-env.txt`;
    const cmd =
      `echo "\${SSH_CONNECTION:-none}:\${SSH_CLIENT:-none}:\${SSH_TTY:-none}" > "${marker}"`;
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      ...stubEnv(tmpDir, cmd, SSH_ENV),
      SSH_CLIENT: "192.0.2.1 50000 22",
      SSH_TTY: "/dev/pts/9",
    });
    assertEquals(res.code, 0, res.stderr);
    assertEquals((await Deno.readTextFile(marker)).trim(), "none:none:none");
  });
});

Deno.test("agents.sh over SSH opens the laptop window when the session exists with no attached clients", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const marker = `${tmpDir}/window-ran.txt`;
    const first = await run(
      "bash",
      [AGENTS_SCRIPT, "-L", socketName, "--no-attach"],
      stubEnv(tmpDir, "true"),
    );
    assertEquals(first.code, 0, first.stderr);
    assert(!(await exists(marker)));
    const res = await run(
      "bash",
      [AGENTS_SCRIPT, "-L", socketName, "--no-attach"],
      stubEnv(tmpDir, `touch "${marker}"`, SSH_ENV),
    );
    assertEquals(res.code, 0, res.stderr);
    assert(await exists(marker), "laptop-window stub did not run on the attach path");
  });
});

Deno.test("agents.sh without SSH_CONNECTION does not open the laptop window", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const marker = `${tmpDir}/window-ran.txt`;
    const res = await run(
      "bash",
      ["-c", `unset SSH_CONNECTION; exec bash "${AGENTS_SCRIPT}" -L ${socketName} --no-attach`],
      stubEnv(tmpDir, `touch "${marker}"`),
    );
    assertEquals(res.code, 0, res.stderr);
    assert(!(await exists(marker)), "laptop-window stub ran without SSH_CONNECTION");
  });
});

Deno.test("agents.sh exits 0 and prints nothing when the laptop-window command fails", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run(
      "bash",
      [AGENTS_SCRIPT, "-L", socketName, "--no-attach"],
      stubEnv(tmpDir, "exit 1", SSH_ENV),
    );
    assertEquals(res.code, 0, res.stderr);
    assertEquals(res.stderr, "");
  });
});

async function attachClient(socketName: string, tmpDir: string, ssh: boolean) {
  const proc = new Deno.Command("script", {
    args: ["-qc", `tmux -L ${socketName} attach -t agents`, "/dev/null"],
    stdin: "piped",
    stdout: "null",
    stderr: "null",
    env: { ...Deno.env.toObject(), TMUX_TMPDIR: tmpDir, TERM: "xterm", ...(ssh ? SSH_ENV : {}) },
    clearEnv: false,
  });
  // Deno cannot unset an inherited variable through `env`, so strip it through `env -u`.
  const wrapped = ssh ? proc : new Deno.Command("env", {
    args: [
      "-u",
      "SSH_CONNECTION",
      "script",
      "-qc",
      `tmux -L ${socketName} attach -t agents`,
      "/dev/null",
    ],
    stdin: "piped",
    stdout: "null",
    stderr: "null",
    env: { ...Deno.env.toObject(), TMUX_TMPDIR: tmpDir, TERM: "xterm" },
  });
  const child = wrapped.spawn();
  for (let i = 0; i < 50; i++) {
    const l = await run("tmux", ["-L", socketName, "list-clients", "-t", "agents"], {
      TMUX_TMPDIR: tmpDir,
    });
    if (l.stdout.trim()) return child;
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error("throwaway tmux client never attached");
}

Deno.test("agents.sh skips the laptop window when a non-SSH tmux client is attached, and opens it when only an SSH client is", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const first = await run(
      "bash",
      [AGENTS_SCRIPT, "-L", socketName, "--no-attach"],
      stubEnv(tmpDir, "true"),
    );
    assertEquals(first.code, 0, first.stderr);

    const sshClient = await attachClient(socketName, tmpDir, true);
    try {
      const marker = `${tmpDir}/ssh-only.txt`;
      const res = await run(
        "bash",
        [AGENTS_SCRIPT, "-L", socketName, "--no-attach"],
        stubEnv(tmpDir, `touch "${marker}"`, SSH_ENV),
      );
      assertEquals(res.code, 0, res.stderr);
      assert(await exists(marker), "stub should run when only an SSH client is attached");
    } finally {
      try {
        sshClient.kill();
      } catch { /* already gone */ }
      await run("tmux", ["-L", socketName, "detach-client", "-a"], { TMUX_TMPDIR: tmpDir });
    }
    await new Promise((r) => setTimeout(r, 300));

    const laptopClient = await attachClient(socketName, tmpDir, false);
    try {
      const marker = `${tmpDir}/laptop-present.txt`;
      const res = await run(
        "bash",
        [AGENTS_SCRIPT, "-L", socketName, "--no-attach"],
        stubEnv(tmpDir, `touch "${marker}"`, SSH_ENV),
      );
      assertEquals(res.code, 0, res.stderr);
      assert(!(await exists(marker)), "stub ran although a laptop client is attached");
    } finally {
      try {
        laptopClient.kill();
      } catch { /* already gone */ }
    }
  });
});

Deno.test("claude-settings.json configures prompt moment for permission_prompt and finished moment for Stop (web-jam-tools#1211)", async () => {
  const settingsText = await Deno.readTextFile(`${REPO_ROOT}scripts/claude-settings.json`);
  const settings = JSON.parse(settingsText);

  // Notification (permission_prompt) hook passes prompt moment
  const notificationHooks = settings.hooks?.Notification;
  assert(Array.isArray(notificationHooks), "expected hooks.Notification array");
  const promptEntry = notificationHooks.find((e: { matcher?: string }) =>
    e.matcher === "permission_prompt"
  );
  assert(promptEntry, "expected permission_prompt matcher entry in Notification");
  assertEquals(
    promptEntry.hooks?.[0]?.command,
    "$HOME/.claude/hooks/agent-alert.sh claude prompt",
  );

  // Stop hook passes finished moment
  const stopHooks = settings.hooks?.Stop;
  assert(Array.isArray(stopHooks), "expected hooks.Stop array");
  assertEquals(
    stopHooks[0]?.hooks?.[0]?.command,
    "$HOME/.claude/hooks/agent-alert.sh claude finished",
  );
});

Deno.test("agents leaves permission registration to installer and keeps finished notify", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const binDir = `${tmpDir}/bin`;
    await Deno.mkdir(binDir);
    // A fake codex that records the arguments it was started with.
    const argsOut = `${tmpDir}/codex-args.txt`;
    await Deno.writeTextFile(
      `${binDir}/codex`,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsOut}"\n`,
    );
    await Deno.chmod(`${binDir}/codex`, 0o755);

    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}`,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(res.code, 0, res.stderr);

    let args = "";
    for (let i = 0; i < 30 && !args; i++) {
      try {
        args = await Deno.readTextFile(argsOut);
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const lines = args.trim().split("\n");
    const home = Deno.env.get("HOME")!;
    assert(!args.includes("hooks.PermissionRequest"), `unexpected override in: ${args}`);
    assert(
      lines.includes("-c") && lines.includes(
        `notify=["${home}/.claude/hooks/agent-alert.sh", "codex", "finished"]`,
      ),
      `expected notify override with finished moment in: ${args}`,
    );
  });
});

Deno.test("agents prints warning when agy Tool Permission is not request-review, and stays silent when it is (web-jam-tools#1212)", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    // When Tool Permission is always-proceed, prints warning naming setting and value found.
    const resWarn = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\talways-proceed\\n'",
    });
    assertEquals(resWarn.code, 0, resWarn.stderr);
    assert(
      resWarn.stderr.includes(
        "warning: agy Tool Permission is 'always-proceed' (expected 'request-review')",
      ),
      `expected warning about always-proceed in stderr: ${resWarn.stderr}`,
    );

    // Clean up server to test fresh creation with request-review
    await run("tmux", ["-L", socketName, "kill-server"], { TMUX_TMPDIR: tmpDir });

    // When Tool Permission is request-review, prints no warning.
    const resOk = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
    });
    assertEquals(resOk.code, 0, resOk.stderr);
    assert(
      !resOk.stderr.includes("warning: agy Tool Permission"),
      `expected no Tool Permission warning in stderr: ${resOk.stderr}`,
    );
  });
});

Deno.test("agents prints warning when agy Tool Permission fails, times out, or prints no toolPermission line (web-jam-tools#1212)", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    // Command fails
    const resFail = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "exit 1",
    });
    assertEquals(resFail.code, 0, resFail.stderr);
    assert(
      resFail.stderr.includes("warning: agy Tool Permission could not be read"),
      `expected could-not-be-read warning on exit 1 in: ${resFail.stderr}`,
    );

    await run("tmux", ["-L", socketName, "kill-server"], { TMUX_TMPDIR: tmpDir });

    // Command prints no toolPermission line
    const resMissing = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "printf 'otherSetting\\tfoo\\n'",
    });
    assertEquals(resMissing.code, 0, resMissing.stderr);
    assert(
      resMissing.stderr.includes("warning: agy Tool Permission could not be read"),
      `expected could-not-be-read warning on missing line in: ${resMissing.stderr}`,
    );

    await run("tmux", ["-L", socketName, "kill-server"], { TMUX_TMPDIR: tmpDir });

    // Command times out
    const resTimeout = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "sleep 10",
    });
    assertEquals(resTimeout.code, 0, resTimeout.stderr);
    assert(
      resTimeout.stderr.includes("warning: agy Tool Permission could not be read"),
      `expected could-not-be-read warning on timeout in: ${resTimeout.stderr}`,
    );
  });
});

Deno.test("agents does not check agy Tool Permission when only attaching to existing session (web-jam-tools#1212)", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    // Create session with clean config
    const resCreate = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
    });
    assertEquals(resCreate.code, 0, resCreate.stderr);

    // Attach to existing session with a failing/warning AGY_CONFIG_CMD
    const resAttach = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
      TMUX_TMPDIR: tmpDir,
      AGENTS_UPDATE_CMD: "false", // would warn if run
      AGENTS_UPDATE_SCRIPTS_CMD: "false", // would warn if run
      AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\talways-proceed\\n'", // would warn if run
      AGENTS_LAPTOP_WINDOW_CMD: "true",
    });
    assertEquals(resAttach.code, 0, resAttach.stderr);
    assert(
      !resAttach.stderr.includes("warning: agy Tool Permission"),
      `attach should not check agy Tool Permission: ${resAttach.stderr}`,
    );
    assert(
      !resAttach.stderr.includes("warning: update-all"),
      `attach should not run update-all: ${resAttach.stderr}`,
    );
    assert(
      !resAttach.stderr.includes("warning: update-scripts"),
      `attach should not run update-scripts: ${resAttach.stderr}`,
    );
  });
});

// ---- Session restart (web-jam-tools#1255) ----

for (
  const scenario of [
    {
      name: "local restart reuses the existing laptop terminal",
      laptop: true,
      ssh: false,
      attaches: false,
    },
    {
      name: "SSH restart reuses the laptop terminal and attaches the remote caller",
      laptop: true,
      ssh: true,
      attaches: true,
    },
    {
      name: "local restart attaches when no laptop terminal is open",
      laptop: false,
      ssh: false,
      attaches: true,
    },
  ]
) {
  Deno.test(`agents.sh ${scenario.name}`, async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const attachmentMarker = `${tmpDir}/caller-attached`;
      const windowMarker = `${tmpDir}/window-opened`;
      const env = stubEnv(tmpDir, `touch '${windowMarker}'`);
      const initial = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(initial.code, 0, initial.stderr);
      const client = scenario.laptop ? await attachClient(socketName, tmpDir, false) : undefined;
      try {
        const before = await run("tmux", [
          "-L",
          socketName,
          "list-clients",
          "-t",
          "agents",
          "-F",
          "#{client_pid}",
        ], env);
        assertEquals(before.code, 0);
        const binDir = `${tmpDir}/bin`;
        await Deno.mkdir(binDir);
        await Deno.writeTextFile(
          `${binDir}/tmux`,
          `#!/usr/bin/env bash
for arg in "$@"; do
  if [ "$arg" = "attach-session" ]; then
    touch '${attachmentMarker}'
    exit 0
  fi
done
exec /usr/bin/tmux "$@"
`,
        );
        await Deno.chmod(`${binDir}/tmux`, 0o755);
        const restarted = await run("env", [
          "-u",
          "SSH_CONNECTION",
          "-u",
          "TMUX",
          "-u",
          "TMUX_PANE",
          ...(scenario.ssh ? [`SSH_CONNECTION=${SSH_ENV.SSH_CONNECTION}`] : []),
          "bash",
          AGENTS_SCRIPT,
          "-L",
          socketName,
          "--restart",
        ], {
          ...env,
          AGENTS_FORCE_ATTACH: "1",
          PATH: `${binDir}:${Deno.env.get("PATH") || ""}`,
        });
        assertEquals(restarted.code, 0, restarted.stderr);
        assert(restarted.stdout.includes("Restarting 'agents' tmux session..."));
        assertEquals(
          await exists(attachmentMarker),
          scenario.attaches,
          "the caller should attach only when another laptop terminal is not being reused or the caller is remote",
        );
        assert(!await exists(windowMarker), "restart must not launch another laptop window");
        const after = await run("tmux", [
          "-L",
          socketName,
          "list-clients",
          "-t",
          "agents",
          "-F",
          "#{client_pid}",
        ], env);
        assertEquals(after.code, 0);
        assertEquals(after.stdout, before.stdout, "the original laptop client must stay attached");
        const windows = await run("tmux", [
          "-L",
          socketName,
          "list-windows",
          "-t",
          "agents",
          "-F",
          "#{window_name}",
        ], env);
        assertEquals(windows.stdout.trim().split("\n"), ["claude", "codex", "agy"]);
      } finally {
        if (client) {
          await run("tmux", ["-L", socketName, "detach-client", "-a"], env);
          try {
            client.kill();
          } catch { /* already detached */ }
          await client.status;
        }
      }
    });
  });
}

Deno.test(
  "agents.sh --restart against existing session ends old session and creates fresh session with 3 tabs",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const env = {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: "sleep 60",
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_UPDATE_SCRIPTS_CMD: "true",
        AGENTS_LAPTOP_WINDOW_CMD: "true",
        AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
      };

      // 1. Initial creation
      const res1 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res1.code, 0, res1.stderr);

      const list1 = await run(
        "tmux",
        [
          "-L",
          socketName,
          "list-windows",
          "-t",
          "agents",
          "-F",
          "#{window_index}:#{window_name}:#{window_id}",
        ],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(list1.code, 0);
      const oldWindows = list1.stdout.trim().split("\n");
      assertEquals(oldWindows.map((w) => w.split(":").slice(0, 2).join(":")), [
        "1:claude",
        "2:codex",
        "3:agy",
      ]);
      const oldIds = oldWindows.map((w) => w.split(":")[2]);

      // 2. Plain run (no --restart) against existing session only attaches without recreating windows
      const res2 = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(res2.code, 0, res2.stderr);
      assert(!res2.stdout.includes("Restarting"));

      const list2 = await run(
        "tmux",
        [
          "-L",
          socketName,
          "list-windows",
          "-t",
          "agents",
          "-F",
          "#{window_index}:#{window_name}:#{window_id}",
        ],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(list2.stdout.trim().split("\n"), oldWindows);

      // 3. Run with --restart against existing session
      const res3 = await run(
        "bash",
        [AGENTS_SCRIPT, "-L", socketName, "--no-attach", "--restart"],
        env,
      );
      assertEquals(res3.code, 0, res3.stderr);
      assert(res3.stdout.includes("Restarting 'agents' tmux session..."));

      const list3 = await run(
        "tmux",
        [
          "-L",
          socketName,
          "list-windows",
          "-t",
          "agents",
          "-F",
          "#{window_index}:#{window_name}:#{window_id}",
        ],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(list3.code, 0);
      const newWindows = list3.stdout.trim().split("\n");
      assertEquals(newWindows.map((w) => w.split(":").slice(0, 2).join(":")), [
        "1:claude",
        "2:codex",
        "3:agy",
      ]);
      const newIds = newWindows.map((w) => w.split(":")[2]);
      for (const id of newIds) {
        assert(
          !oldIds.includes(id),
          `expected new window ID ${id} to not be in old IDs ${oldIds.join(",")}`,
        );
      }
    });
  },
);

Deno.test("agents.sh --restart with no session behaves like a first run", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const env = {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
    };

    const res = await run(
      "bash",
      [AGENTS_SCRIPT, "-L", socketName, "--no-attach", "--restart"],
      env,
    );
    assertEquals(res.code, 0, res.stderr);
    assert(
      !res.stdout.includes("Restarting 'agents' tmux session..."),
      "should not print restart message on first run",
    );

    const list = await run(
      "tmux",
      ["-L", socketName, "list-windows", "-t", "agents", "-F", "#{window_index}:#{window_name}"],
      { TMUX_TMPDIR: tmpDir },
    );
    assertEquals(list.code, 0);
    assertEquals(list.stdout.trim().split("\n"), ["1:claude", "2:codex", "3:agy"]);
  });
});

Deno.test(
  "agents.sh --restart typed from inside session survives, ends old session, and creates fresh session",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const runnerScript = `${tmpDir}/run-restart.sh`;
      const insideMarker = `${tmpDir}/inside.marker`;
      const restartMarker = `${tmpDir}/restart.marker`;
      await Deno.writeTextFile(
        runnerScript,
        `#!/usr/bin/env bash
echo inside-started > "${insideMarker}"
while [ ! -f "${restartMarker}" ]; do sleep 0.05; done
export AGENTS_CLAUDE_CMD="sleep 60"
export AGENTS_CODEX_CMD="sleep 60"
export AGENTS_AGY_CMD="sleep 60"
export AGENTS_UPDATE_CMD="true"
export AGENTS_UPDATE_SCRIPTS_CMD="true"
export AGENTS_LAPTOP_WINDOW_CMD="true"
export AGENTS_AGY_CONFIG_CMD="printf 'toolPermission\\trequest-review\\n'"
exec bash "${AGENTS_SCRIPT}" -L "${socketName}" --no-attach --restart
`,
      );
      await Deno.chmod(runnerScript, 0o755);

      // Start initial session with tab 1 executing runnerScript inside the pane
      const env = {
        TMUX_TMPDIR: tmpDir,
        AGENTS_CLAUDE_CMD: runnerScript,
        AGENTS_CODEX_CMD: "sleep 60",
        AGENTS_AGY_CMD: "sleep 60",
        AGENTS_UPDATE_CMD: "true",
        AGENTS_UPDATE_SCRIPTS_CMD: "true",
        AGENTS_LAPTOP_WINDOW_CMD: "true",
        AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
      };
      const resInit = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
      assertEquals(resInit.code, 0, resInit.stderr);
      const oldList = await run(
        "tmux",
        ["-L", socketName, "list-windows", "-t", "agents", "-F", "#{window_id}"],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(oldList.code, 0);
      const oldIds = oldList.stdout.trim().split("\n");

      // Verify that runnerScript started from inside the pane
      let sawInside = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        if (await exists(insideMarker)) {
          sawInside = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      assert(sawInside, "expected runnerScript to execute inside pane");
      await Deno.writeTextFile(restartMarker, "restart");

      // Poll until the new session exists with new windows and new window IDs
      let newWindows: string[] = [];
      for (let attempt = 0; attempt < 50; attempt++) {
        await new Promise((r) => setTimeout(r, 100));
        const list = await run(
          "tmux",
          [
            "-L",
            socketName,
            "list-windows",
            "-t",
            "agents",
            "-F",
            "#{window_index}:#{window_name}:#{window_id}",
          ],
          { TMUX_TMPDIR: tmpDir },
        );
        if (list.code === 0) {
          const lines = list.stdout.trim().split("\n");
          if (
            lines.length === 3 &&
            lines.every((line) => !oldIds.includes(line.split(":")[2])) &&
            lines[0].startsWith("1:claude") &&
            lines[1].startsWith("2:codex") &&
            lines[2].startsWith("3:agy")
          ) {
            newWindows = lines;
            break;
          }
        }
      }

      assert(newWindows.length === 3, "expected 3 new windows after restart from inside pane");
      assertEquals(newWindows.map((w) => w.split(":").slice(0, 2).join(":")), [
        "1:claude",
        "2:codex",
        "3:agy",
      ]);
    });
  },
);

Deno.test("agents.sh --restart fails closed if ending the old session fails", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    // Create shim tmux in tmpDir/bin that fails on kill-session
    const binDir = `${tmpDir}/bin`;
    await Deno.mkdir(binDir, { recursive: true });
    const shimPath = `${binDir}/tmux`;
    await Deno.writeTextFile(
      shimPath,
      `#!/usr/bin/env bash
for arg in "$@"; do
  if [ "$arg" = "kill-session" ] && [ "\${!#}" = "agents" ]; then
    echo "simulated kill-session failure: operation not permitted" >&2
    exit 1
  fi
done
exec /usr/bin/tmux "$@"
`,
    );
    await Deno.chmod(shimPath, 0o755);

    const env = {
      TMUX_TMPDIR: tmpDir,
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
    };

    // 1. Create the session with normal tmux
    const resInit = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(resInit.code, 0, resInit.stderr);
    const setOption = await run("tmux", ["-L", socketName, "set", "-s", "exit-empty", "off"], env);
    assertEquals(setOption.code, 0);

    // 2. Run --restart with shim in PATH so kill-session fails
    const resRestart = await run("bash", [
      AGENTS_SCRIPT,
      "-L",
      socketName,
      "--no-attach",
      "--restart",
    ], {
      ...env,
      PATH: `${binDir}:${Deno.env.get("PATH") || ""}`,
    });
    assertEquals(resRestart.code, 1);
    assert(resRestart.stderr.includes("error: could not end tmux session 'agents'"));
    assert(resRestart.stderr.includes("simulated kill-session failure"));
    const option = await run("tmux", ["-L", socketName, "show", "-s", "-v", "exit-empty"], env);
    assertEquals(option.stdout.trim(), "off");
    const sessions = await run(
      "tmux",
      ["-L", socketName, "list-sessions", "-F", "#{session_name}"],
      env,
    );
    assertEquals(
      sessions.stdout.trim(),
      "agents",
      "failed restart must clean up its holding session",
    );
  });
});

Deno.test(
  "agents.sh fails closed if tmux has-session errors for a reason other than 'no session'",
  async () => {
    const badDir = await Deno.makeTempDir({ prefix: "agents-test-baddir-" });
    await Deno.chmod(badDir, 0o000);
    try {
      const res = await run("bash", [
        AGENTS_SCRIPT,
        "-S",
        `${badDir}/sock`,
        "--no-attach",
        "--restart",
      ]);
      assertEquals(res.code, 1);
      assert(
        res.stderr.includes("error: tmux has-session failed:"),
        `expected fail-closed error, got: ${res.stderr}`,
      );
    } finally {
      await Deno.chmod(badDir, 0o700);
      await Deno.remove(badDir, { recursive: true });
    }
  },
);

Deno.test("agents.sh --restart combines with -S socket path and --no-attach", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agents-test-sock-restart-" });
  const socketPath = `${tmpDir}/custom_socket`;
  try {
    const env = {
      AGENTS_CLAUDE_CMD: "sleep 60",
      AGENTS_CODEX_CMD: "sleep 60",
      AGENTS_AGY_CMD: "sleep 60",
      AGENTS_UPDATE_CMD: "true",
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
      AGENTS_LAPTOP_WINDOW_CMD: "true",
      AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
    };

    const res1 = await run("bash", [AGENTS_SCRIPT, "-S", socketPath, "--no-attach"], env);
    assertEquals(res1.code, 0, res1.stderr);

    const res2 = await run(
      "bash",
      [AGENTS_SCRIPT, "-S", socketPath, "--no-attach", "--restart"],
      env,
    );
    assertEquals(res2.code, 0, res2.stderr);
    assert(res2.stdout.includes("Restarting 'agents' tmux session..."));

    const has = await run("tmux", ["-S", socketPath, "has-session", "-t", "agents"]);
    assertEquals(has.code, 0);
  } finally {
    await run("tmux", ["-S", socketPath, "kill-server"]);
    try {
      await Deno.remove(tmpDir, { recursive: true });
    } catch {
      // ignore
    }
  }
});

for (const value of ["on", "off"]) {
  Deno.test(`agents.sh preserves server exit-empty=${value} on plain creation and restart`, async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const env = stubEnv(tmpDir, "true");
      const keeper = await run(
        "tmux",
        ["-L", socketName, "new-session", "-d", "-s", "keeper", "sleep 60"],
        env,
      );
      assertEquals(keeper.code, 0, keeper.stderr);
      const set = await run("tmux", ["-L", socketName, "set", "-s", "exit-empty", value], env);
      assertEquals(set.code, 0);
      for (const flags of [[], ["--restart"]]) {
        const result = await run(
          "bash",
          [AGENTS_SCRIPT, "-L", socketName, "--no-attach", ...flags],
          env,
        );
        assertEquals(result.code, 0, result.stderr);
        const option = await run("tmux", ["-L", socketName, "show", "-s", "-v", "exit-empty"], env);
        assertEquals(option.stdout.trim(), value);
        const sessions = await run(
          "tmux",
          ["-L", socketName, "list-sessions", "-F", "#{session_name}"],
          env,
        );
        assertEquals(sessions.stdout.trim().split("\n").sort(), ["agents", "keeper"]);
      }
    });
  });
}

Deno.test("agents.sh inside-session restart retains SSH and laptop clients and reloads all agent processes", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const fixture = await setupFetchFixture(tmpDir, {
      WebJamSocketCluster: "stalled",
    });
    const config = `${tmpDir}/installed-config`;
    const updateLog = `${tmpDir}/updates`;
    const windowMarker = `${tmpDir}/unexpected-window`;
    await Deno.writeTextFile(config, "initial\n");
    const agentCommand = (name: string) =>
      `printf '%s:' "$$" >> '${tmpDir}/${name}.log'; cat '${config}' >> '${tmpDir}/${name}.log'; sleep 60`;
    const env = stubEnv(tmpDir, `touch '${windowMarker}'`, {
      AGENTS_CLAUDE_CMD: agentCommand("claude"),
      AGENTS_CODEX_CMD: agentCommand("codex"),
      AGENTS_AGY_CMD: agentCommand("agy"),
      AGENTS_UPDATE_CMD:
        `if tmux -L '${socketName}' has-session -t '=agents' 2>/dev/null; then exit 1; fi; echo updated >> '${updateLog}'`,
      AGENTS_UPDATE_SCRIPTS_CMD: "true",
    });
    const initial = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], env);
    assertEquals(initial.code, 0, initial.stderr);
    for (let attempt = 0; attempt < 50; attempt++) {
      if (
        await exists(`${tmpDir}/agy.log`) &&
        (await Deno.readTextFile(`${tmpDir}/agy.log`)).includes("initial")
      ) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const names = ["claude", "codex", "agy"];
    const oldLogs = await Promise.all(
      names.map((name) => Deno.readTextFile(`${tmpDir}/${name}.log`)),
    );
    assert(oldLogs.every((log) => log.trim().endsWith(":initial")));
    const oldWindows = await run(
      "tmux",
      ["-L", socketName, "list-windows", "-t", "agents", "-F", "#{window_id}"],
      env,
    );
    assertEquals(oldWindows.code, 0);
    const oldIds = oldWindows.stdout.trim().split("\n");
    const clients: Deno.ChildProcess[] = [];
    try {
      clients.push(await attachClient(socketName, tmpDir, true));
      clients.push(await attachClient(socketName, tmpDir, false));
      let originalClients = "";
      for (let attempt = 0; attempt < 50; attempt++) {
        const result = await run(
          "tmux",
          ["-L", socketName, "list-clients", "-t", "agents", "-F", "#{client_pid}"],
          env,
        );
        originalClients = result.stdout.trim().split("\n").sort().join("\n");
        if (originalClients.split("\n").length === 2) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assertEquals(originalClients.split("\n").length, 2);
      // Simulate installing new hooks/skills, then invoke restart from a shell
      // inside the old session, with no desktop-window fallback available.
      await Deno.writeTextFile(config, "new-hooks-and-skills\n");
      const control = await run(
        "tmux",
        [
          "-L",
          socketName,
          "new-window",
          "-t",
          "agents",
          "-n",
          "restart-control",
          "exec bash --noprofile --norc",
        ],
        env,
      );
      assertEquals(control.code, 0, control.stderr);
      const sent = await run(
        "tmux",
        [
          "-L",
          socketName,
          "send-keys",
          "-t",
          "agents:restart-control",
          `AGENTS_FETCH_REPOS_CMD='' AGENTS_WEBJAMAPPS_DIR='${fixture.reposDir}' AGENTS_FETCH_TIMEOUT=1s AGENTS_FETCH_KILL_AFTER=1s GIT_SSH_COMMAND='${fixture.fakeSsh}' bash '${AGENTS_SCRIPT}' -L '${socketName}' --restart`,
          "Enter",
        ],
        env,
      );
      assertEquals(sent.code, 0, sent.stderr);
      let newWindows: string[] = [];
      let restoredClients = "";
      let parkedPaneText = "";
      for (let attempt = 0; attempt < 150; attempt++) {
        if (!parkedPaneText.includes("Fetching dev for the session-load report...")) {
          const allSessions = await run(
            "tmux",
            ["-L", socketName, "list-sessions", "-F", "#{session_name}"],
            env,
          );
          const holdSession = allSessions.stdout
            .trim()
            .split("\n")
            .find((s) => s.startsWith("agents-restart-"));
          if (holdSession) {
            const holdCap = await run(
              "tmux",
              ["-L", socketName, "capture-pane", "-J", "-t", holdSession, "-p"],
              env,
            );
            if (holdCap.code === 0 && holdCap.stdout.trim()) {
              parkedPaneText = holdCap.stdout;
            }
          }
        }
        const windows = await run(
          "tmux",
          [
            "-L",
            socketName,
            "list-windows",
            "-t",
            "agents",
            "-F",
            "#{window_index}:#{window_name}:#{window_id}",
          ],
          env,
        );
        newWindows = windows.stdout.trim().split("\n");
        const attached = await run(
          "tmux",
          ["-L", socketName, "list-clients", "-t", "agents", "-F", "#{client_pid}"],
          env,
        );
        restoredClients = attached.stdout.trim().split("\n").sort().join("\n");
        const logs = await Promise.all(
          names.map((name) => Deno.readTextFile(`${tmpDir}/${name}.log`)),
        );
        if (
          newWindows.length === 3 && newWindows.every((line) =>
            !oldIds.includes(line.split(":")[2])
          ) && restoredClients === originalClients && logs.every((log) =>
            log.includes(":new-hooks-and-skills")
          )
        ) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assertEquals(newWindows.map((line) => line.split(":").slice(0, 2).join(":")), [
        "1:claude",
        "2:codex",
        "3:agy",
      ]);
      assert(newWindows.every((line) => !oldIds.includes(line.split(":")[2])));
      assertEquals(
        restoredClients,
        originalClients,
        "the same terminal clients must stay attached",
      );
      for (const [index, name] of names.entries()) {
        const lines = (await Deno.readTextFile(`${tmpDir}/${name}.log`)).trim().split("\n");
        assertEquals(lines.length, 2);
        assertEquals(`${lines[0]}\n`, oldLogs[index]);
        assert(lines[1].endsWith(":new-hooks-and-skills"));
        assert(lines[0].split(":")[0] !== lines[1].split(":")[0], "agent process must be replaced");
      }
      assertEquals((await Deno.readTextFile(updateLog)).trim().split("\n"), ["updated", "updated"]);
      assert(!await exists(windowMarker), "restart must reuse existing terminals");
      assert(
        parkedPaneText.includes("Fetching dev for the session-load report..."),
        `expected parked holding session pane to show fetch progress, got: ${parkedPaneText}`,
      );
      const tab1Pane = await run(
        "tmux",
        ["-L", socketName, "capture-pane", "-J", "-t", "agents:1", "-p"],
        env,
      );
      assertEquals(tab1Pane.code, 0, tab1Pane.stderr);
      assert(
        tab1Pane.stdout.includes("Fetching dev for the session-load report..."),
        `expected returning client pane (agents:1) to show fetch progress, got: ${tab1Pane.stdout}`,
      );
      assert(
        tab1Pane.stdout.includes(
          "warning: fetch dev timed out for WebJamSocketCluster after 1s; starting the agents anyway",
        ),
        `expected returning client pane (agents:1) to show stalled-fetch warning, got: ${tab1Pane.stdout}`,
      );
      assertEquals(
        await fixture.localOriginDevSha("web-jam-tools"),
        await fixture.remoteDevSha("web-jam-tools"),
        "inside-session restart should advance origin/dev for healthy repositories",
      );
      const sessions = await run("tmux", [
        "-L",
        socketName,
        "list-sessions",
        "-F",
        "#{session_name}",
      ], env);
      assertEquals(sessions.stdout.trim(), "agents");
    } finally {
      await run("tmux", ["-L", socketName, "detach-client", "-a"], env);
      for (const client of clients) {
        try {
          client.kill();
        } catch { /* already detached */ }
        await client.status;
      }
    }
  });
});

// ---- Bounded concurrent dev fetch (web-jam-tools#1922) ----

type FetchFixtureMode = "healthy" | "stalled" | "failing";

async function runGit(args: string[], cwd?: string): Promise<string> {
  const res = await new Deno.Command("git", {
    args,
    cwd,
    env: {
      ...Deno.env.toObject(),
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  const stdout = new TextDecoder().decode(res.stdout).trim();
  const stderr = new TextDecoder().decode(res.stderr).trim();
  if (res.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${res.code}): ${stderr}`);
  }
  return stdout;
}

async function setupFetchFixture(
  tmpDir: string,
  modes: Partial<Record<(typeof ACTIVE_REPOS)[number], FetchFixtureMode>>,
) {
  const reposDir = `${tmpDir}/WebJamApps`;
  const remotesDir = `${tmpDir}/remotes`;
  const seedDir = `${tmpDir}/seed`;
  await Deno.mkdir(reposDir, { recursive: true });
  await Deno.mkdir(remotesDir, { recursive: true });
  await Deno.mkdir(seedDir, { recursive: true });

  const fakeSsh = `${tmpDir}/fake-ssh.sh`;
  await Deno.writeTextFile(fakeSsh, "#!/usr/bin/env bash\nexec sleep 30\n");
  await Deno.chmod(fakeSsh, 0o755);

  const initialShas: Record<string, string> = {};

  await Promise.all(ACTIVE_REPOS.map(async (repo) => {
    const mode = modes[repo] ?? "healthy";
    const remotePath = `${remotesDir}/${repo}.git`;
    const workPath = `${seedDir}/${repo}`;
    const clonePath = `${reposDir}/${repo}`;

    await runGit(["init", "--bare", "-b", "dev", remotePath]);
    await runGit(["init", "-b", "dev", workPath]);
    await runGit(["config", "user.name", "Test User"], workPath);
    await runGit(["config", "user.email", "test@example.com"], workPath);
    await Deno.writeTextFile(`${workPath}/AGENTS.md`, `initial ${repo}\n`);
    await runGit(["add", "AGENTS.md"], workPath);
    await runGit(["commit", "-m", "initial"], workPath);
    await runGit(["remote", "add", "origin", remotePath], workPath);
    await runGit(["push", "origin", "dev"], workPath);
    initialShas[repo] = await runGit(["rev-parse", "HEAD"], workPath);

    await runGit(["clone", "--branch", "dev", remotePath, clonePath]);

    if (mode === "healthy") {
      await Deno.writeTextFile(`${workPath}/AGENTS.md`, `updated ${repo}\n`);
      await runGit(["commit", "-am", "update"], workPath);
      await runGit(["push", "origin", "dev"], workPath);
    } else if (mode === "stalled") {
      await runGit(["remote", "set-url", "origin", `ssh://stalled.invalid/${repo}.git`], clonePath);
    } else if (mode === "failing") {
      await runGit(
        ["remote", "set-url", "origin", `${remotesDir}/missing-${repo}.git`],
        clonePath,
      );
    }
  }));

  return {
    reposDir,
    fakeSsh,
    initialShas,
    async pushNewCommit(repo: (typeof ACTIVE_REPOS)[number], content: string): Promise<string> {
      const workPath = `${seedDir}/${repo}`;
      await Deno.writeTextFile(`${workPath}/AGENTS.md`, content);
      await runGit(["commit", "-am", "advance dev"], workPath);
      await runGit(["push", "origin", "dev"], workPath);
      return await runGit(["rev-parse", "HEAD"], workPath);
    },
    async remoteDevSha(repo: (typeof ACTIVE_REPOS)[number]): Promise<string> {
      return await runGit(["rev-parse", "dev"], `${remotesDir}/${repo}.git`);
    },
    async localOriginDevSha(repo: (typeof ACTIVE_REPOS)[number]): Promise<string> {
      return await runGit(["rev-parse", "origin/dev"], `${reposDir}/${repo}`);
    },
  };
}

Deno.test(
  "agents.sh bounds stalled SSH fetches and reports per-repo timeout/failure outcomes on initial startup while healthy fetches succeed (web-jam-tools#1922)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const fixture = await setupFetchFixture(tmpDir, {
        WebJamSocketCluster: "stalled",
        AppersonAuto: "failing",
      });
      const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        ...stubEnv(tmpDir, "true"),
        AGENTS_FETCH_REPOS_CMD: "",
        AGENTS_WEBJAMAPPS_DIR: fixture.reposDir,
        AGENTS_FETCH_TIMEOUT: "1s",
        AGENTS_FETCH_KILL_AFTER: "1s",
        GIT_SSH_COMMAND: fixture.fakeSsh,
      });
      assertEquals(res.code, 0, res.stderr);
      assert(
        res.stdout.includes("Fetching dev for the session-load report..."),
        `expected fetch announcement in stdout: ${res.stdout}`,
      );
      assert(
        res.stderr.includes(
          "warning: fetch dev timed out for WebJamSocketCluster after 1s; starting the agents anyway",
        ),
        `expected timeout warning for WebJamSocketCluster in stderr: ${res.stderr}`,
      );
      assert(
        res.stderr.includes(
          "warning: fetch dev failed for AppersonAuto (exit 128); starting the agents anyway",
        ),
        `expected failure warning for AppersonAuto in stderr: ${res.stderr}`,
      );
      for (const repo of ACTIVE_REPOS) {
        if (repo === "WebJamSocketCluster" || repo === "AppersonAuto") continue;
        assert(
          !res.stderr.includes(repo),
          `unexpected warning for healthy repo ${repo}: ${res.stderr}`,
        );
        assertEquals(
          await fixture.localOriginDevSha(repo),
          await fixture.remoteDevSha(repo),
          `healthy repo ${repo} should have updated origin/dev`,
        );
      }
      assertEquals(
        await fixture.localOriginDevSha("WebJamSocketCluster"),
        fixture.initialShas["WebJamSocketCluster"],
        "stalled repo should keep its last available origin/dev",
      );
      const windows = await run(
        "tmux",
        ["-L", socketName, "list-windows", "-t", "agents", "-F", "#{window_index}:#{window_name}"],
        { TMUX_TMPDIR: tmpDir },
      );
      assertEquals(windows.code, 0);
      assertEquals(windows.stdout.trim().split("\n"), ["1:claude", "2:codex", "3:agy"]);
    });
  },
);

Deno.test(
  "agents.sh bounds stalled SSH fetches during --restart while healthy fetches advance (web-jam-tools#1922)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const fixture = await setupFetchFixture(tmpDir, {
        WebJamSocketCluster: "stalled",
      });
      const initial = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        ...stubEnv(tmpDir, "true"),
      });
      assertEquals(initial.code, 0, initial.stderr);

      const newSha = await fixture.pushNewCommit("web-jam-tools", "restarted dev\n");

      const restarted = await run(
        "bash",
        [AGENTS_SCRIPT, "-L", socketName, "--no-attach", "--restart"],
        {
          ...stubEnv(tmpDir, "true"),
          AGENTS_FETCH_REPOS_CMD: "",
          AGENTS_WEBJAMAPPS_DIR: fixture.reposDir,
          AGENTS_FETCH_TIMEOUT: "1s",
          AGENTS_FETCH_KILL_AFTER: "1s",
          GIT_SSH_COMMAND: fixture.fakeSsh,
        },
      );
      assertEquals(restarted.code, 0, restarted.stderr);
      assert(restarted.stdout.includes("Restarting 'agents' tmux session..."));
      assert(restarted.stdout.includes("Fetching dev for the session-load report..."));
      assert(
        restarted.stderr.includes(
          "warning: fetch dev timed out for WebJamSocketCluster after 1s; starting the agents anyway",
        ),
        `expected timeout warning on restart: ${restarted.stderr}`,
      );
      assertEquals(await fixture.localOriginDevSha("web-jam-tools"), newSha);
    });
  },
);

Deno.test(
  "agents.sh runs all eight repository fetches concurrently when multiple stalls occur at once (web-jam-tools#1922)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const allStalled = Object.fromEntries(
        ACTIVE_REPOS.map((repo) => [repo, "stalled" as const]),
      );
      const fixture = await setupFetchFixture(tmpDir, allStalled);
      const startMs = performance.now();
      const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        ...stubEnv(tmpDir, "true"),
        AGENTS_FETCH_REPOS_CMD: "",
        AGENTS_WEBJAMAPPS_DIR: fixture.reposDir,
        AGENTS_FETCH_TIMEOUT: "1s",
        AGENTS_FETCH_KILL_AFTER: "1s",
        GIT_SSH_COMMAND: fixture.fakeSsh,
      });
      const elapsedMs = performance.now() - startMs;
      assertEquals(res.code, 0, res.stderr);
      assert(
        elapsedMs < 5000,
        `expected concurrent 1s timeouts across 8 repos to finish in <5000ms, took ${
          Math.round(elapsedMs)
        }ms`,
      );
      for (const repo of ACTIVE_REPOS) {
        assert(
          res.stderr.includes(
            `warning: fetch dev timed out for ${repo} after 1s; starting the agents anyway`,
          ),
          `missing timeout warning for ${repo} in stderr: ${res.stderr}`,
        );
      }
      const has = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
        TMUX_TMPDIR: tmpDir,
      });
      assertEquals(has.code, 0);
    });
  },
);

Deno.test(
  "agents.sh skips repository fetches when attaching to an existing session (web-jam-tools#1922)",
  async () => {
    await withThrowawayTmux(async (socketName, tmpDir) => {
      const fixture = await setupFetchFixture(tmpDir, {
        WebJamSocketCluster: "stalled",
      });
      const initial = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        ...stubEnv(tmpDir, "true"),
      });
      assertEquals(initial.code, 0, initial.stderr);

      const newSha = await fixture.pushNewCommit("web-jam-tools", "unfetched on attach\n");

      const attach = await run("bash", [AGENTS_SCRIPT, "-L", socketName, "--no-attach"], {
        ...stubEnv(tmpDir, "true"),
        AGENTS_FETCH_REPOS_CMD: "",
        AGENTS_WEBJAMAPPS_DIR: fixture.reposDir,
        AGENTS_FETCH_TIMEOUT: "1s",
        AGENTS_FETCH_KILL_AFTER: "1s",
        GIT_SSH_COMMAND: fixture.fakeSsh,
      });
      assertEquals(attach.code, 0, attach.stderr);
      assert(
        !attach.stdout.includes("Fetching dev for the session-load report..."),
        `attach should not run fetches: ${attach.stdout}`,
      );
      assertEquals(attach.stderr, "");
      assert(
        (await fixture.localOriginDevSha("web-jam-tools")) !== newSha,
        "attach must not fetch remote commits",
      );
    });
  },
);

// --- Mobile web server startup (web-jam-tools#2070) ---

const AGENT_STUBS = {
  AGENTS_CLAUDE_CMD: "sleep 60",
  AGENTS_CODEX_CMD: "sleep 60",
  AGENTS_AGY_CMD: "sleep 60",
};

/** Ends a background stub whose PID it wrote to a file, if it is still running. */
async function stopRecorded(pidFile: string): Promise<void> {
  try {
    const pid = Number((await Deno.readTextFile(pidFile)).split("\n")[0]);
    if (pid > 0) Deno.kill(pid, "SIGTERM");
  } catch {
    // already gone
  }
}

function isRunning(pid: number): boolean {
  try {
    Deno.kill(pid, "SIGCONT");
    return true;
  } catch {
    return false;
  }
}

/**
 * A shell command standing in for the server: it takes the lock on web-server.lock with flock,
 * records its PID and the tmux socket it serves in web-server.pid, and keeps running.
 */
function lockedServer(pidFile: string, socket: string): string {
  const lockFile = pidFile.replace(/\.pid$/, ".lock");
  return `exec flock ${lockFile} sh -c 'printf "%s\\n%s\\n" "$$" "${socket}" > ${pidFile}; exec sleep 30'`;
}

Deno.test("agents.sh starts the mobile web server in the background when it creates the session", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const webDir = `${tmpDir}/web`;
    const pidFile = `${webDir}/web-server.pid`;
    const seen = `${tmpDir}/socket-seen`;
    try {
      const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
        TMUX_TMPDIR: tmpDir,
        ...AGENT_STUBS,
        AGENTS_WEB_DIR: webDir,
        AGENTS_WEB_CMD: `echo listening; ` +
          `echo "$AGENTS_WEB_TMUX_SOCKET_NAME|$AGENTS_WEB_TMUX_SOCKET_PATH" > ${seen}; ` +
          lockedServer(pidFile, `-L ${socketName}`),
      });
      assertEquals(res.code, 0, res.stderr);
      assert(!res.stderr.includes("mobile web server"), res.stderr);
      const pid = Number((await Deno.readTextFile(pidFile)).split("\n")[0]);
      assert(isRunning(pid), "the web server keeps running after agents.sh returns");
      assertEquals((await Deno.stat(webDir)).mode! & 0o777, 0o700);
      assert((await Deno.readTextFile(`${webDir}/web-server.log`)).includes("listening"));
      // The server is told the socket this run used, so it acts on the same tmux session.
      assertEquals((await Deno.readTextFile(seen)).trim(), `${socketName}|`);
    } finally {
      await stopRecorded(pidFile);
    }
  });
});

Deno.test("agents.sh leaves a running mobile web server alone and starts one on attach when none runs", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const webDir = `${tmpDir}/web`;
    const pidFile = `${webDir}/web-server.pid`;
    await Deno.mkdir(webDir, { recursive: true });
    const marker = `${tmpDir}/web-started`;
    const env = {
      TMUX_TMPDIR: tmpDir,
      ...AGENT_STUBS,
      AGENTS_WEB_DIR: webDir,
      AGENTS_WEB_CMD: `echo start >> ${marker}`,
    };
    const holder = new Deno.Command("bash", {
      args: ["-c", lockedServer(pidFile, `-L ${socketName}`)],
    }).spawn();
    try {
      for (let i = 0; i < 50 && !(await Deno.readTextFile(pidFile).catch(() => "")); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      // A server holding the lock, with a live PID, for this socket: left alone, no warning.
      const first = await run("bash", [AGENTS_SCRIPT, "-L", socketName], env);
      assertEquals(first.code, 0, first.stderr);
      assert(!first.stderr.includes("mobile web server"), first.stderr);
      await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
    } finally {
      await stopRecorded(pidFile);
      await holder.status;
    }

    // The file now names a live but unrelated process (this test) and nobody holds its lock:
    // that is no server, so attaching starts one.
    await Deno.writeTextFile(pidFile, `${Deno.pid}\n-L ${socketName}\n`);
    const attach = await run("bash", [AGENTS_SCRIPT, "-L", socketName], env);
    assertEquals(attach.code, 0, attach.stderr);
    assertEquals((await Deno.readTextFile(marker)).trim(), "start");
  });
});

Deno.test("agents.sh warns and starts no second server when one runs for another tmux socket", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const webDir = `${tmpDir}/web`;
    const pidFile = `${webDir}/web-server.pid`;
    await Deno.mkdir(webDir, { recursive: true });
    const marker = `${tmpDir}/web-started`;
    const holder = new Deno.Command("bash", { args: ["-c", lockedServer(pidFile, "default")] })
      .spawn();
    try {
      for (let i = 0; i < 50 && !(await Deno.readTextFile(pidFile).catch(() => "")); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
        TMUX_TMPDIR: tmpDir,
        ...AGENT_STUBS,
        AGENTS_WEB_DIR: webDir,
        AGENTS_WEB_CMD: `echo start >> ${marker}`,
      });
      assertEquals(res.code, 0, res.stderr);
      assert(
        res.stderr.includes(
          `warning: a mobile web server for tmux socket 'default' is already running; ` +
            `not starting one for '-L ${socketName}'`,
        ),
        res.stderr,
      );
      await assertRejects(() => Deno.stat(marker), Deno.errors.NotFound);
    } finally {
      await stopRecorded(pidFile);
      await holder.status;
    }
  });
});

Deno.test("agents.sh warns with the server's reason and starts the agents when the web server fails", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
      TMUX_TMPDIR: tmpDir,
      ...AGENT_STUBS,
      AGENTS_WEB_DIR: `${tmpDir}/web`,
      AGENTS_WEB_CMD:
        "echo 'agents-web: refusing to start: tailscale ip -4 failed: not running' >&2; exit 1",
    });
    assertEquals(res.code, 0, res.stderr);
    assert(
      res.stderr.includes(
        "warning: mobile web server did not start (exit 1): agents-web: refusing to start: " +
          "tailscale ip -4 failed: not running; starting the agents anyway",
      ),
      res.stderr,
    );
    const hasSession = await run("tmux", ["-L", socketName, "has-session", "-t", "agents"], {
      TMUX_TMPDIR: tmpDir,
    });
    assertEquals(hasSession.code, 0, "the agents start anyway");
  });
});

Deno.test("agents.sh does not wait on a web server that is still starting", async () => {
  await withThrowawayTmux(async (socketName, tmpDir) => {
    const bgPid = `${tmpDir}/bg.pid`;
    try {
      const started = Date.now();
      const res = await run("bash", [AGENTS_SCRIPT, "-L", socketName], {
        TMUX_TMPDIR: tmpDir,
        ...AGENT_STUBS,
        AGENTS_WEB_DIR: `${tmpDir}/web`,
        AGENTS_WEB_START_WAIT: "3",
        // Never writes a PID file and never exits within the wait.
        AGENTS_WEB_CMD: `echo $$ > ${bgPid}; exec sleep 30`,
      });
      assertEquals(res.code, 0, res.stderr);
      assert(!res.stderr.includes("mobile web server"), res.stderr);
      assert(Date.now() - started < 15_000, "agents.sh returned without waiting on the server");
      assert(isRunning(Number((await Deno.readTextFile(bgPid)).trim())));
    } finally {
      await stopRecorded(bgPid);
    }
  });
});

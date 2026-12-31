// Opt-in Linux integration trial: the normal suite does not assume a laptop Codex installation.
// Every request is answered by the loopback server below; no account credentials are loaded.
// Run with: DIRECTOR_REAL_CODEX_TRIAL=1 deno test -A test/director_entry_process.test.ts
import {
  assert,
  assertEquals,
  AssertionError,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { readRun, runPaths, runsDir, saveRecord, withFileLock } from "../src/director/store.ts";
import { countTerminalLiveJobs } from "../src/director/terminal_capacity.ts";
import type { TerminalOrigin } from "../src/director/record.ts";

const enabled = Deno.env.get("DIRECTOR_REAL_CODEX_TRIAL") === "1";
const repo = fromFileUrl(new URL("..", import.meta.url));
const decoder = new TextDecoder();
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

async function processStart(pid: number): Promise<string> {
  const stat = await Deno.readTextFile(`/proc/${pid}/stat`);
  const start = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  if (!start || !/^\d+$/.test(start)) throw new Error("Cannot identify the fixture process");
  return start;
}

async function waitFor<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let i = 0; i < 600; i++) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function events(output: Record<string, unknown>[]) {
  const response = {
    id: "resp_local",
    object: "response",
    created_at: 1,
    status: "completed",
    output,
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  const rows = [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    ...output.map((item) => ({ type: "response.output_item.done", output_index: 0, item })),
    { type: "response.completed", response },
  ];
  return rows.map((row) => `event: ${row.type}\ndata: ${JSON.stringify(row)}\n\n`).join("");
}

Deno.test({
  name: "installed independent Codex reaches Director in its real tmux pane",
  ignore: !enabled || Deno.build.os !== "linux",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const root = await Deno.makeTempDir({ prefix: "director-real-codex-" });
    const home = join(root, "home"), codexHome = join(home, ".codex");
    const store = { stateDir: join(home, ".local/state/web-jam-tools/director") };
    const socket = join(root, "tmux.sock"), bin = join(root, "bin");
    const fixtureRepo = join(home, "WebJamApps/web-jam-tools");
    const installed = Deno.env.get("DIRECTOR_TRIAL_CODEX") ??
      join(Deno.env.get("HOME")!, ".codex/packages/standalone/current/bin/codex");
    const installedServer = Deno.env.get("DIRECTOR_TRIAL_CODEX_SERVER") ??
      join(Deno.env.get("HOME")!, ".codex/packages/app-server-daemon/current/bin/codex");
    let sharedPid: number | undefined;
    let sharedStart: string | undefined;
    const fixtureJobs: Array<{ pid: number; start: string; pane: string }> = [];
    const calls: Array<{ code: number; output: string }> = [];
    let command = "";
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const body = await request.json();
        const input = body.input as Array<Record<string, unknown>>;
        const user = input.findLastIndex((item) => item.role === "user");
        const result = input.slice(user + 1).find((item) =>
          item.type === "custom_tool_call_output"
        );
        if (!result) {
          const source = `const r=await tools.exec_command(${
            JSON.stringify({ cmd: command, yield_time_ms: 10000 })
          });text(JSON.stringify(r));`;
          return new Response(
            events([{
              id: "fc_local",
              type: "custom_tool_call",
              name: "exec",
              namespace: "functions",
              call_id: "call_local",
              input: source,
              status: "completed",
            }]),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        const parts = result.output as Array<{ text?: string }>;
        const raw = parts.find((part) => part.text?.startsWith("{"))?.text;
        if (raw) {
          const value = JSON.parse(raw);
          calls.push({ code: value.exit_code, output: value.output });
        }
        return new Response(
          events([{
            id: "msg_local",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "Trial step complete.", annotations: [] }],
          }]),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    );
    const address = server.addr as Deno.NetAddr;
    const env: Record<string, string> = {
      HOME: home,
      SHELL: "/bin/bash",
      CODEX_HOME: codexHome,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
      PATH: `${bin}:${Deno.env.get("PATH") ?? "/usr/bin:/bin"}`,
      TERM: "xterm-256color",
      TRIAL_KEY: "local",
      DENO_NO_UPDATE_CHECK: "1",
      AGY_HOOK_RECORD_PATH: "off",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost",
    };
    const run = async (program: string, args: string[], extra: Record<string, string> = {}) => {
      const result = await new Deno.Command(program, {
        args,
        env: { ...env, ...extra },
        clearEnv: true,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      return {
        code: result.code,
        stdout: decoder.decode(result.stdout),
        stderr: decoder.decode(result.stderr),
      };
    };
    const tmux = (...args: string[]) => run("tmux", ["-S", socket, ...args]);
    try {
      await Deno.mkdir(join(home, ".claude/state/agent-messages"), {
        recursive: true,
        mode: 0o700,
      });
      await Deno.chmod(join(home, ".claude/state/agent-messages"), 0o700);
      await Deno.writeTextFile(
        join(home, ".claude/state/agent-messages/sent.jsonl"),
        '{"coverageStart":0}\n',
        { mode: 0o600 },
      );
      await Deno.mkdir(codexHome, { recursive: true });
      await Deno.mkdir(join(home, ".claude/hooks"), { recursive: true });
      await Deno.writeTextFile(
        join(home, ".claude/hooks/agent-alert.sh"),
        '#!/bin/bash\nif [[ $1 == codex && $2 == prompt ]]; then printf "%s\\n" "$4" >> "$HOME/permission-actions"; elif [[ $1 == codex && $2 == finished ]]; then printf "finished\\n" >> "$HOME/finished-actions"; fi\n',
        { mode: 0o755 },
      );
      await Deno.mkdir(bin);
      await Deno.mkdir(fixtureRepo, { recursive: true });
      for (const name of ["src", "hooks", "codex", "skills"]) {
        await Deno.symlink(join(repo, name), join(fixtureRepo, name));
      }
      for (const name of ["deno.json", "deno.lock", "package.json"]) {
        await Deno.copyFile(join(repo, name), join(fixtureRepo, name));
      }
      await Deno.mkdir(join(fixtureRepo, "scripts"));
      for await (const entry of Deno.readDir(join(repo, "scripts"))) {
        if (entry.name === "director.ts" || entry.name === "agent-alert.sh") continue;
        await Deno.symlink(
          join(repo, "scripts", entry.name),
          join(fixtureRepo, "scripts", entry.name),
        );
      }
      await Deno.writeTextFile(join(fixtureRepo, "scripts/agent-alert.sh"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      const script = await Deno.readTextFile(join(repo, "scripts/director.ts"));
      const needle =
        "const result = await directorCommand(Deno.args, { assessmentInput, watchReady });";
      assert(script.includes(needle));
      const trace =
        `pid=$PPID; for ((i=0; i<65 && pid>1; i++)); do name= parent=; while read -r key value rest; do case "$key" in Name:) name=$value;; PPid:) parent=$value;; esac; done < "/proc/$pid/status"; [[ $name && $parent ]] || exit 1; printf '%s:%s:%s,' "$name" "$pid" "$parent"; pid=$parent; done`;
      const probe =
        `const trialOrigin = await (await import("../src/director/terminal_capacity.ts")).resolveTerminalOriginDetail();\n    const trialChain = await new Deno.Command("/bin/bash", { args: ["-c", ${
          JSON.stringify(trace)
        }], stdout: "piped" }).output();\n    if (!trialChain.success) throw new Error("Cannot read fixture caller ancestry");\n    console.error("TRIAL_CHAIN=" + new TextDecoder().decode(trialChain.stdout));\n    console.error("TRIAL_ORIGIN=" + JSON.stringify(trialOrigin));\n    ${needle}`;
      await Deno.writeTextFile(
        join(fixtureRepo, "scripts/director.ts"),
        script.replace(needle, probe),
      );
      for (const name of ["agy", "claude"]) {
        await Deno.writeTextFile(join(bin, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      }
      await Deno.writeTextFile(
        join(bin, "gh"),
        "#!/bin/sh\ncase \"$*\" in\n  'api repos/WebJamApps/web-jam-tools/pulls?state=open&per_page=100 --method GET --paginate --slurp') printf '[[]]\\n' ;;\n  *) exit 1 ;;\nesac\n",
        { mode: 0o755 },
      );
      for (const name of ["notify-send", "gdbus"]) {
        await Deno.writeTextFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      await Deno.symlink(installed, join(bin, "codex"));
      await Deno.writeTextFile(
        join(codexHome, "config.toml"),
        `model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nmodel_provider = "local"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n[model_providers.local]\nname = "Offline trial"\nbase_url = "http://127.0.0.1:${address.port}/v1"\nwire_api = "responses"\nenv_key = "TRIAL_KEY"\n`,
      );
      const sharedSocket = join(codexHome, "app-server-control/app-server-control.sock");
      await Deno.mkdir(join(codexHome, "app-server-control"));
      for (
        const [role, path] of [["standalone", installed], ["app-server-daemon", installedServer]]
      ) {
        const dir = join(codexHome, "packages", role, "current/bin");
        await Deno.mkdir(dir, { recursive: true });
        await Deno.symlink(path, join(dir, "codex"));
      }
      command = `deno task --config ${
        shellQuote(join(fixtureRepo, "deno.json"))
      } director start-prs WebJamApps/web-jam-tools queue`;
      const launcherEnv = {
        AGENTS_CLAUDE_CMD: "sleep 120",
        AGENTS_AGY_CMD: "sleep 120",
        AGENTS_WEB_DIR: join(root, "web"),
        AGENTS_UPDATE_CMD: "true",
        AGENTS_UPDATE_SCRIPTS_CMD: "true",
        AGENTS_FETCH_REPOS_CMD: "true",
        AGENTS_LAPTOP_WINDOW_CMD: "true",
        AGENTS_CHECK_TOKEN_EXPIRY_CMD: "true",
        AGENTS_CHECK_ORG_LIMITS_CMD: "true",
        AGENTS_CHECK_SNAP_UPDATES_CMD: "true",
        AGENTS_HEALTH_REPORT_CMD: "true",
        AGENTS_WEB_CMD: "true",
        AGENTS_AGY_CONFIG_CMD: "printf 'toolPermission\\trequest-review\\n'",
      };
      const launch = () =>
        run("bash", [
          join(fixtureRepo, "scripts/agents.sh"),
          "-S",
          socket,
          "--no-attach",
        ], launcherEnv);
      const start = await launch();
      assertEquals(start.code, 0, start.stderr);
      const sharedClient = await tmux(
        "new-window",
        "-d",
        "-t",
        "agents",
        "-n",
        "shared",
        `while [ ! -S ${shellQuote(sharedSocket)} ]; do sleep 0.1; done; exec ${
          shellQuote(installed)
        } --remote ${
          shellQuote(`unix://${sharedSocket}`)
        } --dangerously-bypass-approvals-and-sandbox -C ${shellQuote(home)}`,
      );
      assertEquals(sharedClient.code, 0, sharedClient.stderr);
      const sharedPane = (await tmux("display-message", "-p", "-t", "agents:shared", "#{pane_id}"))
        .stdout.trim();
      const serverPid = (await tmux("display-message", "-p", "-t", "agents:shared", "#{pid}"))
        .stdout.trim();
      const pidFile = join(root, "shared.pid");
      const detached = await run("setsid", [
        "-f",
        "bash",
        "-c",
        'printf "%s" "$$" > "$1"; shift; exec "$@" </dev/null >/dev/null 2>&1',
        "trial-server",
        pidFile,
        installedServer,
        "app-server",
        "--listen",
        `unix://${sharedSocket}`,
      ], { TMUX: `${socket},${serverPid},0`, TMUX_PANE: sharedPane });
      assertEquals(detached.code, 0, detached.stderr);
      sharedPid = Number(
        await waitFor(async () => {
          try {
            const value = await Deno.readTextFile(pidFile);
            return value ? value : undefined;
          } catch (error) {
            if (error instanceof Deno.errors.NotFound) return undefined;
            throw error;
          }
        }, "shared server pid"),
      );
      sharedStart = await processStart(sharedPid);
      await waitFor(async () => {
        try {
          return (await Deno.stat(sharedSocket)).isSocket ? true : undefined;
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) return undefined;
          throw error;
        }
      }, "isolated shared app-server");
      const submit = async (target: string, index: number) => {
        await waitFor(async () => {
          const screen = await tmux("capture-pane", "-p", "-t", target);
          return screen.stdout.includes("permissions:") || screen.stdout.includes("Ask Codex")
            ? true
            : undefined;
        }, "Codex prompt");
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assertEquals(
          (await tmux("send-keys", "-t", target, "-l", "$director prs web-jam-tools")).code,
          0,
        );
        await new Promise((resolve) => setTimeout(resolve, 1000));
        assertEquals((await tmux("send-keys", "-t", target, "Enter")).code, 0);
        const result = await waitFor(() => Promise.resolve(calls[index]), "Director turn");
        await new Promise((resolve) => setTimeout(resolve, 500));
        return result;
      };
      const paneInfo = async (target: string) => {
        const result = await tmux(
          "display-message",
          "-p",
          "-t",
          target,
          "#{pane_id}|#{pane_pid}|#{pane_tty}|#{pid}",
        );
        assertEquals(result.code, 0, "The live fixture pane must be readable");
        const [id, pidText, tty, serverText] = result.stdout.trim().split("|");
        assert(/^%\d+$/.test(id) && /^\d+$/.test(pidText) && /^\d+$/.test(serverText));
        const pid = Number(pidText), server = Number(serverText);
        return { id, pid, tty, server, start: await processStart(pid) };
      };
      const readChain = (output: string) => {
        const raw = /^TRIAL_CHAIN=([^\n]+)$/m.exec(output)?.[1];
        assert(raw, "The Director command must capture its own live ancestry");
        const chain = raw.split(",").filter(Boolean).map((item) => {
          const parsed = /^(.*):(\d+):(\d+)$/.exec(item);
          assert(parsed, "Malformed caller ancestry");
          return { name: parsed[1], pid: Number(parsed[2]), parent: Number(parsed[3]) };
        });
        assert(chain.length > 0);
        for (let i = 0; i + 1 < chain.length; i++) {
          assertEquals(chain[i].parent, chain[i + 1].pid, "Caller ancestry must be contiguous");
        }
        return chain;
      };
      const readOrigin = (output: string): unknown => {
        const raw = /^TRIAL_ORIGIN=(\{[^\n]*\})$/m.exec(output)?.[1];
        assert(raw, "The Director command must capture the terminal resolver result");
        return JSON.parse(raw);
      };
      const assertOrigin = async (output: string, pane: Awaited<ReturnType<typeof paneInfo>>) => {
        const socketPath = await Deno.realPath(socket);
        assertEquals(readOrigin(output), {
          origin: {
            kind: "tmux",
            id: `tmux:${socketPath}:${pane.server}:${pane.id}`,
            tmuxSocket: socketPath,
            tmuxServerPid: pane.server,
            tmuxPane: pane.id,
            tty: pane.tty,
          },
        });
      };
      const assertIndependent = async (
        label: string,
        output: string,
        pane: Awaited<ReturnType<typeof paneInfo>>,
      ) => {
        const chain = readChain(output);
        const codex = chain.filter((item) => item.name === "codex");
        assertEquals(codex.length, 1, `${label} must have exactly one Codex ancestor`);
        assert(
          chain.some((item) => item.pid === pane.pid),
          `${label} must descend from its live pane`,
        );
        assert(
          chain.findIndex((item) => item.pid === codex[0].pid) <=
            chain.findIndex((item) => item.pid === pane.pid),
          `${label} Codex client must descend from the pane process`,
        );
        assert(
          !chain.some((item) => item.pid === sharedPid),
          `${label} cannot descend from the detached writer`,
        );
        assertEquals(await processStart(pane.pid), pane.start, `${label} pane process changed`);
        const executable = await Deno.stat(`/proc/${codex[0].pid}/exe`);
        const expected = await Deno.stat(installed);
        assert(
          executable.dev === expected.dev && executable.ino === expected.ino,
          `${label} must use the installed standalone client`,
        );
        await assertOrigin(output, pane);
        console.log(`${label} caller process names: ${chain.map((item) => item.name).join(",")},`);
      };
      const initialPane = await paneInfo("agents:2");
      const first = await submit("agents:2", 0);
      assertEquals(first.code, 0, first.output);
      assertStringIncludes(first.output, '"author": "Codex — GPT-6.3 Astra"');
      await assertIndependent("Fresh", first.output, initialPane);
      await waitFor(async () => {
        const actions = await Deno.readTextFile(join(home, "finished-actions")).catch(() => "");
        return actions.includes("finished\n") ? true : undefined;
      }, "initial completion notification");
      const initialClient = readChain(first.output).find((item) => item.name === "codex");
      assert(initialClient);
      const initialClientStart = await processStart(initialClient.pid);
      for (let attach = 0; attach < 2; attach++) {
        const attached = await launch();
        assertEquals(attached.code, 0, attached.stderr);
        assertEquals(await paneInfo("agents:2"), initialPane);
        assertEquals(await processStart(initialClient.pid), initialClientStart);
      }
      const pane = initialPane.id;
      const session = /"sessionId": "([^"]+)"/.exec(first.output)?.[1];
      assert(session);
      const runId = /"runId": "([^"]+)"/.exec(first.output)?.[1];
      assert(runId);
      const otherPane = (await tmux("display-message", "-p", "-t", "agents:1", "#{pane_id}")).stdout
        .trim();
      const beforeStale = await Deno.readTextFile(runPaths(runId, store).state);
      command = `env TMUX_PANE=${shellQuote(otherPane)} deno task --config ${
        shellQuote(join(fixtureRepo, "deno.json"))
      } director status ${shellQuote(runId)}`;
      const stale = await submit("agents:2", 1);
      // The later status command can fail on request ownership independently of the terminal.
      // Judge this control solely by the resolver result captured inside the command.
      assertEquals(readOrigin(stale.output), {
        failureReason: "caller Codex process does not match the installed app-server executable",
      });
      assertEquals(await Deno.readTextFile(runPaths(runId, store).state), beforeStale);
      const unreadableBin = join(root, "unreadable-bin");
      await Deno.mkdir(unreadableBin);
      await Deno.writeTextFile(join(unreadableBin, "tmux"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      command = `env PATH=${shellQuote(`${unreadableBin}:${env.PATH}`)} deno task --config ${
        shellQuote(join(fixtureRepo, "deno.json"))
      } director status ${shellQuote(runId)}`;
      const unreadable = await submit("agents:2", 2);
      assertEquals(readOrigin(unreadable.output), { failureReason: "tmux pane lookup failed" });
      assertEquals(await Deno.readTextFile(runPaths(runId, store).state), beforeStale);
      command = `deno task --config ${
        shellQuote(join(fixtureRepo, "deno.json"))
      } director start-prs WebJamApps/web-jam-tools queue`;
      const managedWindow = async (name: string, text: string, jobs = 0) => {
        const result = await tmux("new-window", "-d", "-t", "agents", "-n", name, "-c", home);
        if (result.code === 0) {
          const marker = join(root, `${name}-type`);
          assertEquals(
            (await tmux(
              "send-keys",
              "-t",
              `agents:${name}`,
              "-l",
              `type -t codex > ${shellQuote(marker)}`,
            )).code,
            0,
          );
          assertEquals((await tmux("send-keys", "-t", `agents:${name}`, "Enter")).code, 0);
          const kind = await waitFor(async () => {
            try {
              const value = await Deno.readTextFile(marker);
              return value.trim() || undefined;
            } catch (error) {
              if (error instanceof Deno.errors.NotFound) return undefined;
              throw error;
            }
          }, `managed ${name} shell`);
          assertEquals(
            kind,
            "function",
            (await tmux("capture-pane", "-p", "-t", `agents:${name}`)).stdout,
          );
          const supportedFile = join(root, `${name}-supported`);
          assertEquals(
            (await tmux(
              "send-keys",
              "-t",
              `agents:${name}`,
              "-l",
              `_agents_codex_supported; printf '%s' "$?" > ${shellQuote(supportedFile)}`,
            )).code,
            0,
          );
          assertEquals((await tmux("send-keys", "-t", `agents:${name}`, "Enter")).code, 0);
          const supported = await waitFor(async () => {
            try {
              const value = await Deno.readTextFile(supportedFile);
              return value || undefined;
            } catch (error) {
              if (error instanceof Deno.errors.NotFound) return undefined;
              throw error;
            }
          }, `managed ${name} syntax`);
          assertEquals(
            supported,
            "0",
            (await tmux("capture-pane", "-p", "-t", `agents:${name}`)).stdout,
          );
          if (jobs) {
            const jobFile = join(root, `${name}-jobs`);
            const startJobs =
              `for ((n=0;n<${jobs};n++)); do sleep 180 >/dev/null 2>&1 & printf '%s\\n' "$!" >> ${
                shellQuote(jobFile)
              }; done`;
            assertEquals(
              (await tmux("send-keys", "-t", `agents:${name}`, "-l", startJobs)).code,
              0,
            );
            assertEquals((await tmux("send-keys", "-t", `agents:${name}`, "Enter")).code, 0);
            const pids = await waitFor(async () => {
              const contents = await Deno.readTextFile(jobFile).catch(() => "");
              const values = contents.trim().split("\n").filter(Boolean).map(Number);
              return values.length === jobs ? values : undefined;
            }, `managed ${name} jobs`);
            for (const pid of pids) {
              fixtureJobs.push({ pid, start: await processStart(pid), pane: name });
            }
          }
          assertEquals((await tmux("send-keys", "-t", `agents:${name}`, "-l", text)).code, 0);
          assertEquals((await tmux("send-keys", "-t", `agents:${name}`, "Enter")).code, 0);
        }
        return result;
      };
      const resumed = await managedWindow("resume", `codex resume ${shellQuote(session)}`);
      assertEquals(resumed.code, 0, resumed.stderr);
      await waitFor(async () => {
        const screen = await tmux("capture-pane", "-p", "-t", "agents:resume");
        return screen.stdout.includes("This conversation is open in another app")
          ? true
          : undefined;
      }, "held conversation refusal");
      const fresh = await managedWindow("fresh", "codex", 3);
      assertEquals(fresh.code, 0, fresh.stderr);
      const recovered = await submit("agents:fresh", 3);
      assertEquals(recovered.code, 0, recovered.output);
      const recoveredRecord = JSON.parse(recovered.output.slice(recovered.output.indexOf("\n{\n")));
      assertEquals(recoveredRecord.kind, "reconciled");
      assertEquals(recoveredRecord.record.runId, runId);
      assertEquals(recoveredRecord.record.coordinator.generation, 2);
      assertEquals(recoveredRecord.record.previousCoordinators.length, 1);
      assertEquals(recoveredRecord.record.previousCoordinators[0].sessionId, session);
      assertEquals(recoveredRecord.record.assignments, []);
      const freshPane = (await tmux("display-message", "-p", "-t", "agents:fresh", "#{pane_id}"))
        .stdout.trim();
      assertStringIncludes(recovered.output, `"tmuxPane":"${freshPane}"`);
      assert(freshPane !== pane);

      await tmux("kill-window", "-t", "agents:resume");
      assertEquals((await tmux("send-keys", "-t", "agents:2", "C-d")).code, 0);
      await waitFor(async () => {
        const current = await tmux(
          "display-message",
          "-p",
          "-t",
          "agents:2",
          "#{pane_current_command}",
        );
        return current.stdout.trim() === "bash" ? true : undefined;
      }, "initial client to exit to its shell");
      const freeResume = await managedWindow(
        "free-resume",
        `codex resume ${shellQuote(session)}`,
        2,
      );
      assertEquals(freeResume.code, 0, freeResume.stderr);
      await waitFor(async () => {
        const screen = await tmux("capture-pane", "-p", "-t", "agents:free-resume");
        return screen.stdout.includes("Trial step complete.") && screen.stdout.includes("Ask Codex")
          ? true
          : undefined;
      }, "resumed transcript and prompt");
      const resumedInfo = await paneInfo("agents:free-resume");
      const resumedTurn = await submit("agents:free-resume", 4);
      assertEquals(resumedTurn.code, 0, resumedTurn.output);
      await assertIndependent("Resumed", resumedTurn.output, resumedInfo);
      const resumedRecord = JSON.parse(
        resumedTurn.output.slice(resumedTurn.output.indexOf("\n{\n")),
      );
      assertEquals(resumedRecord.record.runId, runId);
      assertEquals(resumedRecord.record.coordinator.sessionId, session);
      assertEquals(resumedRecord.record.coordinator.author, "Codex — GPT-6.3 Astra");
      assert(resumedRecord.record.coordinator.invocation.messageId);
      assertEquals(resumedRecord.record.coordinator.generation, 3);
      assertEquals(resumedRecord.record.assignments, []);
      const resumedPane = resumedInfo.id;
      assert(resumedPane !== pane);
      const freshOrigin = (readOrigin(recovered.output) as { origin: TerminalOrigin }).origin;
      const resumedOrigin = (readOrigin(resumedTurn.output) as { origin: TerminalOrigin }).origin;
      const externalJobs = fixtureJobs.map((job) => ({
        id: `pid:${job.pid}`,
        tool: "helper" as const,
        terminalOrigin: job.pane === "fresh" ? freshOrigin : resumedOrigin,
      }));
      for (const job of fixtureJobs) assertEquals(await processStart(job.pid), job.start);
      const count = (origin: TerminalOrigin) =>
        countTerminalLiveJobs({
          currentTerminal: origin,
          coordinatorSessionId: session,
          runs: [],
          nativeListing: { "/root": "running" },
          externalJobs,
        });
      const full = await count(freshOrigin);
      const available = await count(resumedOrigin);
      assertEquals([full.occupied, full.remaining, available.occupied, available.remaining], [
        3,
        0,
        2,
        1,
      ]);
      console.log("Verified terminal counts: three jobs and no places; two jobs and one place.");

      const sharedInfo = await paneInfo("agents:shared");
      const sharedTurn = await submit("agents:shared", 5);
      assertEquals(sharedTurn.code, 0, sharedTurn.output);
      const sharedChain = readChain(sharedTurn.output);
      assert(
        sharedChain.some((item) => item.name === "codex" && item.pid === sharedPid),
        "The shared control must descend from the detached writer",
      );
      assert(
        !sharedChain.some((item) => item.pid === sharedInfo.pid),
        "The shared writer must be outside the client pane's ancestry",
      );
      await assertRejects(
        () => assertIndependent("Detached shared writer", sharedTurn.output, sharedInfo),
        AssertionError,
        "must descend from its live pane",
      );
      assertEquals(await processStart(sharedPid), sharedStart);
      assertEquals(await processStart(sharedInfo.pid), sharedInfo.start);
      const writerExe = await Deno.stat(`/proc/${sharedPid}/exe`);
      const expectedWriter = await Deno.stat(installedServer);
      assert(writerExe.dev === expectedWriter.dev && writerExe.ino === expectedWriter.ino);
      console.log(
        `Shared writer caller process names: ${sharedChain.map((item) => item.name).join(",")},`,
      );
      const sharedRecord = JSON.parse(sharedTurn.output.slice(sharedTurn.output.indexOf("\n{\n")));
      assertEquals(sharedRecord.record.runId, runId);
      assertEquals(sharedRecord.record.coordinator.generation, 4);
      assertEquals(sharedRecord.record.assignments, []);
      const sharedSession = sharedRecord.record.coordinator.sessionId;
      assertEquals(readOrigin(sharedTurn.output), {
        failureReason: "Codex thread has no verified terminal snapshot binding",
      });
      const held = await managedWindow("held-shared", `codex resume ${shellQuote(sharedSession)}`);
      assertEquals(held.code, 0, held.stderr);
      await waitFor(async () => {
        const screen = await tmux("capture-pane", "-p", "-t", "agents:held-shared");
        return screen.stdout.includes("This conversation is open in another app")
          ? true
          : undefined;
      }, "shared writer refusal");
      const replacement = await managedWindow("replacement", "codex");
      assertEquals(replacement.code, 0, replacement.stderr);
      const lockProbe = `const f=await Deno.open(${
        JSON.stringify(join(runPaths(runId, store).dir, "watch-5.lock"))
      },{write:true});console.log("WHILE_COMMAND_LOCKED="+!await f.tryLock(true));f.close()`;
      command += `; trial_result=$?; deno eval ${shellQuote(lockProbe)}; exit "$trial_result"`;
      const sharedRecovery = await submit("agents:replacement", 6);
      assertEquals(sharedRecovery.code, 0, sharedRecovery.output);
      assertStringIncludes(sharedRecovery.output, "WHILE_COMMAND_LOCKED=true");
      const replacementRecord = JSON.parse(
        sharedRecovery.output.slice(
          sharedRecovery.output.indexOf("\n{\n"),
          sharedRecovery.output.indexOf("\nWHILE_COMMAND_LOCKED="),
        ),
      );
      assertEquals(replacementRecord.record.runId, runId);
      assertEquals(replacementRecord.record.coordinator.generation, 5);
      assertEquals(replacementRecord.record.previousCoordinators.at(-1).sessionId, sharedSession);
      assertEquals(replacementRecord.record.assignments, []);
      const replacementPane =
        (await tmux("display-message", "-p", "-t", "agents:replacement", "#{pane_id}")).stdout
          .trim();
      assertStringIncludes(sharedRecovery.output, `"tmuxPane":"${replacementPane}"`);
      assert((await tmux("has-session", "-t", "agents")).code === 0);
      assert(
        (await tmux("capture-pane", "-p", "-t", "agents:shared")).stdout.includes(
          "Trial step complete.",
        ),
      );
      assertStringIncludes(
        (await tmux("capture-pane", "-p", "-t", "agents:held-shared")).stdout,
        "This conversation is open in another app",
      );
      const runDir = runPaths(runId, store).dir;
      const unlocked = async (generation: number) => {
        using file = await Deno.open(join(runDir, `watch-${generation}.lock`), { write: true });
        return await file.tryLock(true);
      };
      await Deno.stat(join(runDir, "watch-5.lock"));
      assertEquals(await unlocked(5), false, "the current observer must hold its lock");
      const duplicate = await run("deno", [
        "task",
        "--config",
        join(fixtureRepo, "deno.json"),
        "director",
        "watch-limit",
        runId,
      ]);
      assertEquals(duplicate.code, 0, duplicate.stderr);
      assertStringIncludes(duplicate.stdout, "READY");
      await waitFor(async () => {
        for (const generation of [1, 2, 3, 4]) if (!await unlocked(generation)) return undefined;
        return true;
      }, "obsolete observers to stop");
      assertEquals(await unlocked(5), false);
      assertEquals(
        (await Array.fromAsync(Deno.readDir(runsDir(store)))).filter((entry) => entry.isDirectory)
          .length,
        1,
      );
      const split = await tmux(
        "split-window",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-t",
        "agents:1",
        "-c",
        home,
      );
      assertEquals(split.code, 0, split.stderr);
      const splitPane = split.stdout.trim();
      assertEquals((await tmux("send-keys", "-t", splitPane, "-l", "codex")).code, 0);
      assertEquals((await tmux("send-keys", "-t", splitPane, "Enter")).code, 0);
      const splitTurn = await submit(splitPane, 7);
      assertEquals(splitTurn.code, 0, splitTurn.output);
      await assertIndependent("Split", splitTurn.output, await paneInfo(splitPane));
      const splitOrigin = (readOrigin(splitTurn.output) as { origin: TerminalOrigin }).origin;
      const splitCount = await count(splitOrigin);
      assertEquals([splitCount.occupied, splitCount.remaining], [0, 3]);
      assertEquals((await tmux("send-keys", "-t", "agents:2", "-l", "codex")).code, 0);
      assertEquals((await tmux("send-keys", "-t", "agents:2", "Enter")).code, 0);
      const afterExit = await submit("agents:2", 8);
      assertEquals(afterExit.code, 0, afterExit.output);
      await assertIndependent("After exit", afterExit.output, await paneInfo("agents:2"));
      const alertSource = `import { readCodexSessionWithMeta, readCodexActiveTurn } from ${
        JSON.stringify(new URL("../src/shared/codex_running_model.ts", import.meta.url).href)
      }; const s = await readCodexSessionWithMeta(); const t = readCodexActiveTurn(s.text, s.path); const p = new Deno.Command("bash", {args:[${
        JSON.stringify(join(repo, "hooks/codex-permission-alert.sh"))
      }], stdin:"piped", stdout:"piped", stderr:"piped"}).spawn(); const w = p.stdin.getWriter(); await w.write(new TextEncoder().encode(JSON.stringify({session_id:s.threadId,turn_id:t.turnId,transcript_path:s.path}))); await w.close(); const r=await p.output(); console.log("ALERT_STATUS="+r.code); console.log("ALERT_UNVERIFIED="+new TextDecoder().decode(r.stderr).includes("cannot verify"));`;
      command = `deno eval --config ${shellQuote(join(fixtureRepo, "deno.json"))} ${
        shellQuote(alertSource)
      }`;
      const alert = await submit("agents:2", 9);
      assertEquals(alert.code, 0, alert.output);
      assertStringIncludes(alert.output, "ALERT_STATUS=0");
      assertStringIncludes(alert.output, "ALERT_UNVERIFIED=false");
      assertEquals(
        await Deno.readTextFile(join(home, "permission-actions")),
        "mark-only\nsend-only\n",
      );
      command = `deno eval --config ${shellQuote(join(fixtureRepo, "deno.json"))} ${
        shellQuote(alertSource)
      }`;
      const splitAlert = await submit(splitPane, 10);
      assertEquals(splitAlert.code, 0, splitAlert.output);
      assertStringIncludes(splitAlert.output, "ALERT_UNVERIFIED=true");
      assertEquals(
        await Deno.readTextFile(join(home, "permission-actions")),
        "mark-only\nsend-only\n",
      );
      command = `env TMUX_PANE=${shellQuote(otherPane)} deno eval --config ${
        shellQuote(join(fixtureRepo, "deno.json"))
      } ${shellQuote(alertSource)}`;
      const unverifiedAlert = await submit("agents:2", 11);
      assertEquals(unverifiedAlert.code, 0, unverifiedAlert.output);
      assertStringIncludes(unverifiedAlert.output, "ALERT_UNVERIFIED=true");
      assertEquals(
        await Deno.readTextFile(join(home, "permission-actions")),
        "mark-only\nsend-only\n",
      );
      console.log(
        "Stale and unreadable panes refused; the shared writer stayed held; one run and one current observer remained with no duplicate assignments.",
      );
    } finally {
      await (async () => {
        for (const job of fixtureJobs) {
          try {
            if (await processStart(job.pid) === job.start) Deno.kill(job.pid, "SIGTERM");
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        }
        await tmux("kill-server");
        if (sharedPid && sharedStart) {
          try {
            const actual = await Deno.stat(`/proc/${sharedPid}/exe`),
              expected = await Deno.stat(installedServer);
            if (
              actual.dev === expected.dev && actual.ino === expected.ino &&
              await processStart(sharedPid) === sharedStart
            ) {
              Deno.kill(sharedPid, "SIGTERM");
            }
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        }
        await server.shutdown();
        try {
          for await (const entry of Deno.readDir(runsDir(store))) {
            if (!entry.isDirectory || entry.name.startsWith(".")) continue;
            const paths = runPaths(entry.name, store);
            await withFileLock(paths.lock, async () => {
              const current = await readRun(entry.name, store);
              if ("record" in current) {
                current.record.status = "complete";
                await saveRecord(current.record, store);
              }
            }, store);
            const locks = (await Array.fromAsync(Deno.readDir(paths.dir))).filter((item) =>
              /^watch-\d+\.lock$/.test(item.name)
            );
            await waitFor(async () => {
              for (const lock of locks) {
                using file = await Deno.open(join(paths.dir, lock.name), { write: true });
                if (!await file.tryLock(true)) return undefined;
              }
              return true;
            }, "fixture observers to stop");
          }
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
        await waitFor(async () => {
          const result = await run("pgrep", ["-f", root]);
          if (result.code === 1) return true;
          if (result.code !== 0) throw new Error("Cannot check fixture processes");
          return undefined;
        }, "fixture processes to exit");
        await Deno.remove(root, { recursive: true });
      })();
    }
  },
});

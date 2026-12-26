// test/agents_web_test.ts — web-jam-tools#2070
//
// The closed guard and route case list of "Mobile web control & voice input" in
// ~/Dropbox/web-jam-llms/Operations/agent-remote-access-design-2026-09-26.md, one test per row.
// tmux is a fake that records every command, and token files live in a temporary home folder, so
// no test touches the live `agents` session or ~/.config/agent-alerts.

import { inputLock } from "../src/agent-message/input.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import {
  claimServer,
  createHandler,
  isTailscaleAddress,
  KEYS,
  loadOrCreateToken,
  MAX_TEXT_LENGTH,
  prepareStartup,
  type Tmux,
  type TmuxResult,
  tmuxRunner,
  tmuxSocketArgs,
} from "../src/agents-web/server.ts";

const TOKEN = "0123456789abcdef".repeat(4);
const BASE = "http://127.0.0.1:8787";
const CLI = new URL("../scripts/agents-web.ts", import.meta.url).pathname;

const fakeInputDir = Deno.makeTempDirSync({ prefix: "agents-web-test-" });
addEventListener("unload", () => Deno.removeSync(fakeInputDir, { recursive: true }));

function fakeTmux(
  answer: (args: string[]) => TmuxResult = (args) =>
    ok(args[0] === "list-windows" ? "claude\t42\t%1\t123\ncodex\t42\t%2\t124\n" : ""),
) {
  const calls: string[][] = [];
  const tmux: Tmux = (args) => {
    calls.push(args);
    return Promise.resolve(answer(args));
  };
  return {
    calls,
    handler: createHandler({
      token: TOKEN,
      tmux,
      inputDir: fakeInputDir,
    }),
  };
}

function ok(stdout: string): TmuxResult {
  return { code: 0, stdout, stderr: "" };
}

const authed = { Authorization: `Bearer ${TOKEN}` };
const postHeaders = { ...authed, "X-Requested-With": "agents-web" };

function post(path: string, body: unknown, headers: Record<string, string> = postHeaders) {
  return new Request(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function unauthenticatedRequests(): Request[] {
  return [
    new Request(`${BASE}/`),
    new Request(`${BASE}/api/state?tab=claude`),
    post("/api/send", { tab: "claude", text: "hi" }, { "X-Requested-With": "agents-web" }),
    post("/api/key", { tab: "claude", key: "y" }, { "X-Requested-With": "agents-web" }),
  ];
}

Deno.test("refuses every route with no token or cookie: 401, no tmux command", async () => {
  const { calls, handler } = fakeTmux();
  for (const req of unauthenticatedRequests()) {
    assertEquals((await handler(req)).status, 401, `${req.method} ${req.url}`);
  }
  assertEquals(calls, []);
});

Deno.test("refuses a wrong query token, cookie or bearer token: 401, no tmux command", async () => {
  const { calls, handler } = fakeTmux();
  const wrong = "f".repeat(64);
  const requests = [
    new Request(`${BASE}/?token=${wrong}`),
    new Request(`${BASE}/api/state?tab=claude`, {
      headers: { Cookie: `agents_web_session=${wrong}` },
    }),
    new Request(`${BASE}/api/state?tab=claude`, { headers: { Authorization: `Bearer ${wrong}` } }),
    post("/api/key", { tab: "claude", key: "y" }, {
      Authorization: `Bearer ${wrong}`,
      "X-Requested-With": "agents-web",
    }),
  ];
  for (const req of requests) assertEquals((await handler(req)).status, 401, req.url);
  assertEquals(calls, []);
});

Deno.test("GET /?token=<valid> redirects to / and sets the session cookie", async () => {
  const { calls, handler } = fakeTmux();
  const res = await handler(new Request(`${BASE}/?token=${TOKEN}`));
  assertEquals(res.status, 302);
  assertEquals(res.headers.get("Location"), "/");
  assertEquals(
    res.headers.get("Set-Cookie"),
    `agents_web_session=${TOKEN}; HttpOnly; SameSite=Strict; Path=/`,
  );
  assertEquals(calls, []);

  // The cookie then opens the page, which carries the textarea for voice typing.
  const page = await handler(
    new Request(`${BASE}/`, { headers: { Cookie: `agents_web_session=${TOKEN}` } }),
  );
  assertEquals(page.status, 200);
  assertStringIncludes(await page.text(), "<textarea");
});

Deno.test("GET /api/state while the session runs returns the three tabs, their marks and the pane", async () => {
  const { calls, handler } = fakeTmux((args) =>
    args[0] === "list-windows"
      ? ok("1\tclaude\t\n2\tcodex\t1\n3\tagy\t\n")
      : ok("\x1b[1mApprove?\x1b[0m (y/n)\n")
  );
  const res = await handler(new Request(`${BASE}/api/state?tab=claude`, { headers: authed }));
  assertEquals(res.status, 200);
  assertEquals(await res.json(), {
    sessionRunning: true,
    tabs: [
      { index: 1, name: "claude", waiting: false },
      { index: 2, name: "codex", waiting: true },
      { index: 3, name: "agy", waiting: false },
    ],
    activeTab: "claude",
    paneRead: true,
    output: "Approve? (y/n)\n",
  });
  assertEquals(calls, [
    ["list-windows", "-t", "=agents", "-F", "#{window_index}\t#{window_name}\t#{@waiting}"],
    ["capture-pane", "-p", "-S", "-200", "-t", "=agents:=claude"],
  ]);
});

Deno.test("GET /api/state while the session is not running reports it as not running", async () => {
  const { handler } = fakeTmux(() => ({ code: 1, stdout: "", stderr: "can't find session" }));
  const res = await handler(new Request(`${BASE}/api/state?tab=claude`, { headers: authed }));
  assertEquals(res.status, 200);
  assertEquals(await res.json(), { sessionRunning: false, tabs: [], output: "" });
});

Deno.test("refuses an unknown tab: 400, no tmux command", async () => {
  const { calls, handler } = fakeTmux();
  for (const tab of ["bash", "../", "claude;id"]) {
    const state = await handler(
      new Request(`${BASE}/api/state?tab=${encodeURIComponent(tab)}`, { headers: authed }),
    );
    assertEquals(state.status, 400, tab);
    for (const path of ["/api/select", "/api/send", "/api/key"]) {
      const res = await handler(post(path, { tab, text: "hi", key: "y" }));
      assertEquals(res.status, 400, `${path} ${tab}`);
    }
  }
  assertEquals(calls, []);
});

Deno.test("POST /api/send types the text literally, then Enter", async () => {
  const { calls, handler } = fakeTmux();
  const res = await handler(
    post("/api/send", { tab: "claude", text: "yes option 1", submit: true }),
  );
  assertEquals(res.status, 200);
  assertEquals(calls.filter((c) => c[0] === "send-keys"), [
    ["send-keys", "-t", "%1", "-l", "--", "yes option 1"],
    ["send-keys", "-t", "%1", "Enter"],
  ]);
});

Deno.test("POST /api/send with C-c and submit false sends the literal text and no Enter", async () => {
  const { calls, handler } = fakeTmux();
  const res = await handler(post("/api/send", { tab: "claude", text: "C-c", submit: false }));
  assertEquals(res.status, 200);
  assertEquals(calls.filter((c) => c[0] === "send-keys"), [[
    "send-keys",
    "-t",
    "%1",
    "-l",
    "--",
    "C-c",
  ]]);
});

Deno.test("refuses a POST without X-Requested-With: agents-web: 403, no tmux command", async () => {
  const { calls, handler } = fakeTmux();
  const send = await handler(post("/api/send", { tab: "claude", text: "hi" }, authed));
  const key = await handler(post("/api/key", { tab: "claude", key: "y" }, authed));
  assertEquals([send.status, key.status], [403, 403]);
  assertEquals(calls, []);
});

Deno.test("POST /api/key sends each allowlisted key to the tab", async () => {
  const { calls, handler } = fakeTmux();
  for (const key of KEYS) {
    assertEquals((await handler(post("/api/key", { tab: "codex", key }))).status, 200, key);
  }
  assertEquals(
    calls.filter((c) => c[0] === "send-keys"),
    KEYS.map((key) => ["send-keys", "-t", "%2", key]),
  );
});

Deno.test("refuses a key outside the allowlist: 400, no tmux command", async () => {
  const { calls, handler } = fakeTmux();
  for (const key of ["C-d", "Space", "Enter;rm"]) {
    assertEquals((await handler(post("/api/key", { tab: "agy", key }))).status, 400, key);
  }
  assertEquals(calls, []);
});

Deno.test("refuses empty or oversized text and an oversized body without running tmux", async () => {
  const { calls, handler } = fakeTmux();
  for (const text of ["", "x".repeat(MAX_TEXT_LENGTH + 1), 42]) {
    assertEquals((await handler(post("/api/send", { tab: "claude", text }))).status, 400);
  }
  const huge = await handler(post("/api/send", { tab: "claude", text: "x".repeat(70_000) }));
  assertEquals(huge.status, 413);
  assertEquals(calls, []);
});

Deno.test("POST /api/select switches to the tab", async () => {
  const { calls, handler } = fakeTmux();
  assertEquals((await handler(post("/api/select", { tab: "agy" }))).status, 200);
  assertEquals(calls, [["select-window", "-t", "=agents:=agy"]]);
});

async function withHome(fn: (home: string) => Promise<void>) {
  const home = await Deno.makeTempDir({ prefix: "agents-web-test-" });
  try {
    await fn(home);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

Deno.test("refuses to start on 0.0.0.0, a LAN address, or a failed tailscale ip -4", async () => {
  await withHome(async (home) => {
    const tailscale = () => Promise.resolve("100.66.248.113\n");
    for (const host of ["0.0.0.0", "192.168.1.200"]) {
      await assertRejects(() => prepareStartup({ host, port: 8787, home }, tailscale));
    }
    const failed = () => Promise.reject(new Error("tailscale is stopped"));
    await assertRejects(() => prepareStartup({ port: 8787, home }, failed), Error, "tailscale");
    const lan = () => Promise.resolve("192.168.1.200\n");
    await assertRejects(() => prepareStartup({ port: 8787, home }, lan), Error, "not a Tailscale");
    // Nothing was written for a refused start.
    await assertRejects(() => Deno.stat(`${home}/.config/agent-alerts`), Deno.errors.NotFound);

    const started = await prepareStartup({ port: 8787, home }, tailscale);
    assertEquals(started.host, "100.66.248.113");
    const local = await prepareStartup({ host: "127.0.0.1", port: 8787, home }, failed);
    assertEquals(local.host, "127.0.0.1");
  });
});

Deno.test("the CLI refuses --host 0.0.0.0 with a non-zero exit and writes nothing", async () => {
  await withHome(async (home) => {
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--no-prompt",
        "--allow-env=HOME,AGENTS_WEB_PORT,AGENTS_WEB_TMUX_SOCKET_NAME,AGENTS_WEB_TMUX_SOCKET_PATH",
        `--allow-read=${home}`,
        `--allow-write=${home}`,
        "--allow-run=tailscale,tmux",
        CLI,
        "--host",
        "0.0.0.0",
      ],
      env: { HOME: home },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(out.code, 1);
    assertStringIncludes(new TextDecoder().decode(out.stderr), "refusing to start");
    // Deno may make its own cache under the temporary home; no agent-alerts file is written.
    await assertRejects(() => Deno.stat(`${home}/.config`), Deno.errors.NotFound);
  });
});

Deno.test("refuses to start when the token file exists but cannot be read", async () => {
  await withHome(async (home) => {
    const dir = `${home}/.config/agent-alerts`;
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(`${dir}/web-token`, `${TOKEN}\n`);
    await Deno.chmod(`${dir}/web-token`, 0o000);
    const local = () => Promise.resolve("100.66.248.113");
    await assertRejects(
      () => prepareStartup({ host: "127.0.0.1", port: 8787, home }, local),
      Error,
      "cannot read",
    );
    // A file holding anything but a token refuses too.
    await Deno.chmod(`${dir}/web-token`, 0o600);
    await Deno.writeTextFile(`${dir}/web-token`, "not a token\n");
    await assertRejects(() => loadOrCreateToken(`${dir}/web-token`), Error, "does not hold");
  });
});

Deno.test("the first start makes a 0600 token in a 0700 folder and later starts reuse it", async () => {
  await withHome(async (home) => {
    const path = `${home}/.config/agent-alerts/web-token`;
    const token = await loadOrCreateToken(path);
    assert(/^[0-9a-f]{64}$/.test(token));
    assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    assertEquals((await Deno.stat(`${home}/.config/agent-alerts`)).mode! & 0o777, 0o700);
    assertEquals(await loadOrCreateToken(path), token);
  });
});

Deno.test("Tailscale addresses are exactly 100.64.0.0/10", () => {
  for (const host of ["100.64.0.1", "100.66.248.113", "100.127.255.255"]) {
    assert(isTailscaleAddress(host), host);
  }
  for (const host of ["100.63.0.1", "100.128.0.1", "10.0.0.1", "0.0.0.0", "100.64.0.256", "x"]) {
    assert(!isTailscaleAddress(host), host);
  }
});

// --- Review fixes on web-jam-tools#2078: exact tmux targets, one running server, task bind ---

Deno.test("GET /api/state reads no pane when the tab's window is missing", async () => {
  const { calls, handler } = fakeTmux((args) =>
    args[0] === "list-windows" ? ok("1\tclaude\t\n2\tclaudex\t\n") : ok("pane")
  );
  const res = await handler(new Request(`${BASE}/api/state?tab=codex`, { headers: authed }));
  const body = await res.json();
  assertEquals([res.status, body.sessionRunning, body.paneRead, body.output], [
    200,
    true,
    false,
    "",
  ]);
  assertEquals(calls.map((c) => c[0]), ["list-windows"]);
});

Deno.test("an action on a tab that is not open answers 409", async () => {
  const { handler } = fakeTmux(() => ({ code: 1, stdout: "", stderr: "can't find window" }));
  const res = await handler(post("/api/key", { tab: "claude", key: "y" }));
  assertEquals(res.status, 409);
});

Deno.test("the tmux socket comes from -L or -S, never both", () => {
  assertEquals(tmuxSocketArgs(undefined, undefined), []);
  assertEquals(tmuxSocketArgs("", ""), []);
  assertEquals(tmuxSocketArgs("probe", undefined), ["-L", "probe"]);
  assertEquals(tmuxSocketArgs(undefined, "/tmp/sock"), ["-S", "/tmp/sock"]);
  let refused = false;
  try {
    tmuxSocketArgs("probe", "/tmp/sock");
  } catch {
    refused = true;
  }
  assert(refused);
});

async function tmuxOn(socketPath: string, ...args: string[]) {
  const out = await new Deno.Command("tmux", { args: ["-S", socketPath, ...args] }).output();
  return out.code;
}

Deno.test("on a real tmux server, only the exact session and window are reached", async () => {
  const dir = await Deno.makeTempDir({ prefix: "agents-web-tmux-" });
  const sock = `${dir}/sock`;
  const handler = createHandler({
    token: TOKEN,
    inputDir: dir,
    tmux: tmuxRunner(tmuxSocketArgs(undefined, sock)),
  });
  const state = async () =>
    await (await handler(new Request(`${BASE}/api/state?tab=claude`, { headers: authed }))).json();
  try {
    // A session merely starting with "agents" is not the agents session.
    assertEquals(
      await tmuxOn(sock, "new-session", "-d", "-s", "agents2", "-n", "claude", "cat"),
      0,
    );
    assertEquals((await state()).sessionRunning, false);
    assertEquals((await handler(post("/api/send", { tab: "claude", text: "hi" }))).status, 409);

    // A window merely starting with "claude" is not the claude tab.
    assertEquals(
      await tmuxOn(sock, "new-session", "-d", "-s", "agents", "-n", "claudex", "cat"),
      0,
    );
    const missing = await state();
    assertEquals([missing.sessionRunning, missing.paneRead, missing.output], [true, false, ""]);
    assertEquals((await handler(post("/api/send", { tab: "claude", text: "hi" }))).status, 409);
    assertEquals((await handler(post("/api/select", { tab: "claude" }))).status, 409);

    // The exact window is reached, on the socket given.
    assertEquals(await tmuxOn(sock, "new-window", "-t", "=agents", "-n", "claude", "cat"), 0);
    const send = await handler(
      post("/api/send", { tab: "claude", text: "exact-hit", submit: false }),
    );
    assertEquals(send.status, 200);
    let seen = "";
    for (let i = 0; i < 20 && !seen.includes("exact-hit"); i++) {
      await new Promise((r) => setTimeout(r, 50));
      seen = (await state()).output;
    }
    assertStringIncludes(seen, "exact-hit");
  } finally {
    await tmuxOn(sock, "kill-server");
    await Deno.remove(dir, { recursive: true });
  }
});

async function lockHeld(lockPath: string): Promise<boolean> {
  const out = await new Deno.Command("flock", { args: ["-n", "-E", "75", lockPath, "true"] })
    .output();
  return out.code === 75;
}

Deno.test("the server claim refuses a second server and clears a leftover record", async () => {
  await withHome(async (home) => {
    const lockPath = `${home}/web-server.lock`;
    const pidPath = `${home}/web-server.pid`;
    // A leftover record naming a live but unrelated process (this test) sits beside a free lock.
    await Deno.writeTextFile(pidPath, `${Deno.pid}\ndefault\n`);
    const first = await claimServer(lockPath, pidPath);
    await assertRejects(() => Deno.stat(pidPath), Deno.errors.NotFound);
    assert(await lockHeld(lockPath), "agents.sh's flock sees the lock");
    await assertRejects(
      () => claimServer(lockPath, pidPath, 2),
      Error,
      "another agents-web server is running",
    );
    await first.publish(4242, ["-L", "probe"]);
    assertEquals(await Deno.readTextFile(pidPath), "4242\n-L probe\n");
    await assertRejects(() => claimServer(lockPath, pidPath, 2), Error, "(pid 4242)");
    await first.release();
    await assertRejects(() => Deno.stat(pidPath), Deno.errors.NotFound);
    assert((await Deno.stat(lockPath)).isFile, "the lock file is never removed");
    assert(!(await lockHeld(lockPath)));
  });
});

Deno.test("a start that overlaps a shutdown takes over the same lock file and is visible", async () => {
  await withHome(async (home) => {
    const lockPath = `${home}/web-server.lock`;
    const pidPath = `${home}/web-server.pid`;
    const first = await claimServer(lockPath, pidPath);
    await first.publish(1111, []);
    const { ino } = await Deno.stat(lockPath);
    // The contender has already opened the lock file and keeps retrying while the first stops.
    const contender = claimServer(lockPath, pidPath, 40);
    await new Promise((r) => setTimeout(r, 120));
    await first.release();
    const second = await contender;
    await second.publish(2222, []);
    assertEquals((await Deno.stat(lockPath)).ino, ino, "both servers locked the same file");
    assert(await lockHeld(lockPath), "agents.sh's flock sees the new server's lock");
    assertEquals(await Deno.readTextFile(pidPath), "2222\ndefault\n");
    await assertRejects(() => claimServer(lockPath, pidPath, 2), Error, "(pid 2222)");
    await second.release();
  });
});

const DENO_DIR = Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`;
const REPO_ROOT = new URL("..", import.meta.url).pathname;

/** Keep loopback access in a child: the normal test task does not grant the parent network. */
async function reservePort(): Promise<{ port: number; close: () => Promise<void> }> {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "eval",
      "--allow-net=127.0.0.1",
      `const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
       console.log(listener.addr.port);
       await Deno.stdin.read(new Uint8Array(1));
       listener.close();`,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const reader = child.stdout.getReader();
  let line = "";
  while (!line.includes("\n") && line.length < 16) {
    const next = await reader.read();
    if (next.done) break;
    line += new TextDecoder().decode(next.value);
  }
  reader.releaseLock();
  const port = Number(line.trim());
  if (!line.includes("\n") || !Number.isInteger(port) || port < 1 || port > 65535) {
    try {
      child.kill();
    } catch {
      // already ended
    }
    const result = await child.output();
    throw new Error(`loopback port reservation failed: ${new TextDecoder().decode(result.stderr)}`);
  }
  return {
    port,
    async close() {
      await child.stdin.close();
      const result = await child.output();
      if (!result.success) {
        throw new Error(
          `loopback port reservation failed: ${new TextDecoder().decode(result.stderr)}`,
        );
      }
    },
  };
}

async function unusedLoopbackPort(): Promise<number> {
  const reservation = await reservePort();
  await reservation.close();
  return reservation.port;
}

function freePort(): number {
  return 20000 + Math.floor(Math.random() * 30000);
}

/** A PATH whose `tailscale` prints the given output and exits with the given code. */
async function stubTailscale(dir: string, output: string, code: number): Promise<string> {
  const bin = `${dir}/bin`;
  await Deno.mkdir(bin);
  await Deno.writeTextFile(`${bin}/tailscale`, `#!/bin/sh\necho '${output}'\nexit ${code}\n`);
  await Deno.chmod(`${bin}/tailscale`, 0o755);
  return `${bin}:${Deno.env.get("PATH")}`;
}

class PortInUse extends Error {}

async function waitForPid(path: string, output: Promise<Deno.CommandOutput>): Promise<number> {
  for (let i = 0; i < 150; i++) {
    try {
      const pid = Number((await Deno.readTextFile(path)).split("\n")[0]);
      if (pid > 0) return pid;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const exited = await Promise.race([
      output.then((result) => ({ result })),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100)),
    ]);
    if (exited) {
      const stderr = new TextDecoder().decode(exited.result.stderr);
      if (
        !exited.result.success &&
        /^agents-web: refusing to start: Address already in use\b/m.test(stderr)
      ) {
        throw new PortInUse(stderr);
      }
      throw new Error(
        `agents-web exited ${exited.result.code} before publishing its PID: ${stderr}`,
      );
    }
  }
  throw new Error(`no PID recorded in ${path}`);
}

async function httpStatus(url: string): Promise<string> {
  const out = await new Deno.Command("curl", {
    args: ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "3", url],
    stdout: "piped",
  }).output();
  return new TextDecoder().decode(out.stdout);
}

function startTask(home: string, path: string, args: string[]) {
  return new Deno.Command(Deno.execPath(), {
    args: ["task", "--config", `${REPO_ROOT}deno.json`, "agents:web", ...args],
    env: { HOME: home, PATH: path, DENO_DIR },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
}

async function startOnFreePort(home: string, path: string, pidFile: string, firstPort: number) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = attempt === 0 ? firstPort : await unusedLoopbackPort();
    const child = startTask(home, path, ["--host", "127.0.0.1", "--port", String(port)]);
    const output = child.output();
    try {
      const pid = await waitForPid(pidFile, output);
      return { child, output, pid, port, attempts: attempt + 1 };
    } catch (error) {
      if (error instanceof PortInUse && attempt < 4) continue;
      try {
        child.kill("SIGKILL");
      } catch {
        // already ended
      }
      await output;
      throw error;
    }
  }
  throw new Error("no free loopback port after five attempts");
}

Deno.test("deno task agents:web binds the --host 127.0.0.1 it was given while Tailscale is up", async () => {
  await withHome(async (home) => {
    const path = await stubTailscale(home, "100.66.248.113", 0);
    const pidFile = `${home}/.config/agent-alerts/web-server.pid`;
    const unrelated = Promise.resolve({
      success: false,
      code: 2,
      signal: null,
      stdout: new Uint8Array(),
      stderr: new TextEncoder().encode("unrelated startup failure"),
    });
    const failure = await assertRejects(
      () => waitForPid(pidFile, unrelated),
      Error,
      "unrelated startup failure",
    );
    assert(!(failure instanceof PortInUse));
    // Force one collision to verify that only an address-in-use startup is retried.
    const occupied = await reservePort();
    let server: Awaited<ReturnType<typeof startOnFreePort>>;
    try {
      server = await startOnFreePort(home, path, pidFile, occupied.port);
    } finally {
      await occupied.close();
    }
    const { child, output, pid, port, attempts } = server;
    try {
      assert(attempts > 1);
      assertEquals(await httpStatus(`http://127.0.0.1:${port}/`), "401");

      // A second server, even on another allowed port, refuses while the first holds the file.
      const other = await reservePort();
      try {
        const second = await startTask(home, path, [
          "--host",
          "127.0.0.1",
          "--port",
          String(other.port),
        ]).output();
        assertEquals(second.code, 1);
        assertStringIncludes(
          new TextDecoder().decode(second.stderr),
          `another agents-web server is running (pid ${pid})`,
        );
      } finally {
        await other.close();
      }
      assertEquals(await httpStatus(`http://127.0.0.1:${other.port}/`), "000");

      Deno.kill(pid, "SIGTERM");
      const status = await output;
      assertEquals(status.code, 0, new TextDecoder().decode(status.stderr));
      await assertRejects(() => Deno.stat(pidFile), Deno.errors.NotFound);
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        // already ended
      }
    }
  });
});

Deno.test("deno task agents:web refuses to start when tailscale ip -4 fails", async () => {
  await withHome(async (home) => {
    const path = await stubTailscale(home, "Tailscale is stopped.", 1);
    const out = await startTask(home, path, ["--port", String(freePort())]).output();
    assertEquals(out.code, 1);
    assertStringIncludes(new TextDecoder().decode(out.stderr), "refusing to start: tailscale");
  });
});

Deno.test("phone and agents exclude each other until Enter and check the original pane", async () => {
  await withHome(async (inputDir) => {
    const recipient = { server: 42, pane: 3 };
    let pane = 3;
    let change = false;
    const sent: string[] = [];
    const handler = createHandler({
      token: TOKEN,
      inputDir,
      tmux: (args) => {
        if (args[0] === "list-windows") return Promise.resolve(ok("agy\t42\t%" + pane + "\t88\n"));
        assertEquals(args[2], "%3");
        assertThrows(() => inputLock(inputDir, recipient), Error, "busy");
        sent.push(args.at(-1)!);
        if (change) pane++;
        return Promise.resolve(ok(""));
      },
    });
    const send = () => handler(post("/api/send", { tab: "agy", text: "draft" }));
    {
      using _agent = inputLock(inputDir, recipient);
      assertEquals((await send()).status, 409);
      assertEquals((await handler(post("/api/key", { tab: "agy", key: "1" }))).status, 409);
      assertEquals(sent, []);
    }
    assertEquals((await send()).status, 200);
    assertEquals(sent, ["draft", "Enter"]);
    change = true;
    assertEquals((await send()).status, 409);
    assertEquals(sent, ["draft", "Enter", "draft"]);
    assertEquals(await Deno.readTextFile(inputDir + "/input-42-3.lock"), "");
  });
});

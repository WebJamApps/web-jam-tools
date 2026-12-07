// test/agents_web_test.ts — web-jam-tools#2070
//
// The closed guard and route case list of "Mobile web control & voice input" in
// ~/Dropbox/web-jam-llms/Operations/agent-remote-access-design-2026-09-26.md, one test per row.
// tmux is a fake that records every command, and token files live in a temporary home folder, so
// no test touches the live `agents` session or ~/.config/agent-alerts.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  createHandler,
  isTailscaleAddress,
  KEYS,
  loadOrCreateToken,
  MAX_TEXT_LENGTH,
  prepareStartup,
  type Tmux,
  type TmuxResult,
} from "../src/agents-web/server.ts";

const TOKEN = "0123456789abcdef".repeat(4);
const BASE = "http://127.0.0.1:8787";
const CLI = new URL("../scripts/agents-web.ts", import.meta.url).pathname;

function fakeTmux(answer: (args: string[]) => TmuxResult = () => ok("")) {
  const calls: string[][] = [];
  const tmux: Tmux = (args) => {
    calls.push(args);
    return Promise.resolve(answer(args));
  };
  return { calls, handler: createHandler({ token: TOKEN, tmux }) };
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
    output: "Approve? (y/n)\n",
  });
  assertEquals(calls, [
    ["list-windows", "-t", "agents", "-F", "#{window_index}\t#{window_name}\t#{@waiting}"],
    ["capture-pane", "-p", "-S", "-200", "-t", "agents:claude"],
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
  assertEquals(calls, [
    ["send-keys", "-t", "agents:claude", "-l", "--", "yes option 1"],
    ["send-keys", "-t", "agents:claude", "Enter"],
  ]);
});

Deno.test("POST /api/send with C-c and submit false sends the literal text and no Enter", async () => {
  const { calls, handler } = fakeTmux();
  const res = await handler(post("/api/send", { tab: "claude", text: "C-c", submit: false }));
  assertEquals(res.status, 200);
  assertEquals(calls, [["send-keys", "-t", "agents:claude", "-l", "--", "C-c"]]);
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
  assertEquals(calls, KEYS.map((key) => ["send-keys", "-t", "agents:codex", key]));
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
  assertEquals(calls, [["select-window", "-t", "agents:agy"]]);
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
        "--allow-env=HOME,AGENTS_WEB_PORT",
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

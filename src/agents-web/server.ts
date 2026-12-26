// src/agents-web/server.ts — the Tailscale-only mobile web page for the `agents` tmux session
// (web-jam-tools#2070).
//
// Josh opens it in Chrome on his phone to read each agent's tab, tap a tab or an approval key,
// and dictate text with Gboard voice typing into a plain <textarea>. Every route acts only on the
// `agents` session's three named tabs, text always goes through `tmux send-keys -l`, and every
// request needs the private token kept in ~/.config/agent-alerts/web-token.
//
// Design reference:
//   ~/Dropbox/web-jam-llms/Operations/agent-remote-access-design-2026-09-26.md
//   ("Mobile web control & voice input", "What it refuses to do", "Where things live").

import { inputLock } from "../agent-message/input.ts";

export const SESSION = "agents";
export const TABS = ["claude", "codex", "agy"] as const;
export const KEYS = ["Enter", "Escape", "Up", "Down", "Tab", "C-c", "1", "2", "3", "y", "n"];
export const COOKIE_NAME = "agents_web_session";
export const DEFAULT_PORT = 8787;
export const MAX_TEXT_LENGTH = 8000;
const MAX_BODY_BYTES = 64 * 1024;

export type Tab = typeof TABS[number];

export interface TmuxResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs one tmux command; tests pass a fake so no live session is ever touched. */
export type Tmux = (args: string[]) => Promise<TmuxResult>;

/**
 * The tmux socket the `agents` command used, as `agents.sh` hands it over: a socket name (`-L`)
 * or a socket path (`-S`), never both. Neither means tmux's default socket.
 */
export function tmuxSocketArgs(name: string | undefined, path: string | undefined): string[] {
  if (name && path) throw new Error("give a tmux socket name or a socket path, not both");
  if (name) return ["-L", name];
  if (path) return ["-S", path];
  return [];
}

/** The real tmux, always on the given socket. */
export function tmuxRunner(socketArgs: string[]): Tmux {
  return async (args) => {
    const out = await new Deno.Command("tmux", {
      args: [...socketArgs, ...args],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    return {
      code: out.code,
      stdout: decoder.decode(out.stdout),
      stderr: decoder.decode(out.stderr),
    };
  };
}

/** tmux targets that match only the exact `agents` session and the exact tab window. */
export const SESSION_TARGET = `=${SESSION}`;
export function windowTarget(tab: Tab): string {
  return `=${SESSION}:=${tab}`;
}

/** Compares two secrets in constant time by comparing their SHA-256 digests. */
export async function tokensMatch(given: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(given)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const viewA = new Uint8Array(a);
  const viewB = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) diff |= viewA[i] ^ viewB[i];
  return diff === 0;
}

/** True for an IPv4 address inside Tailscale's 100.64.0.0/10 range. */
export function isTailscaleAddress(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const octets = match.slice(1).map(Number);
  if (octets.some((o) => o > 255)) return false;
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

/**
 * The address to bind: the explicit `--host` when it is 127.0.0.1 (tests) or a Tailscale address,
 * otherwise the address `tailscale ip -4` reports. Anything else, `0.0.0.0` and LAN addresses
 * included, refuses to start.
 */
export async function resolveBindHost(
  explicitHost: string | undefined,
  tailscaleIp: () => Promise<string>,
): Promise<string> {
  if (explicitHost !== undefined) {
    if (explicitHost === "127.0.0.1" || isTailscaleAddress(explicitHost)) return explicitHost;
    throw new Error(
      `--host ${explicitHost} is not a Tailscale address (only 127.0.0.1 is allowed besides)`,
    );
  }
  let reported: string;
  try {
    reported = (await tailscaleIp()).trim().split("\n")[0].trim();
  } catch (err) {
    throw new Error(`tailscale ip -4 failed: ${(err as Error).message}`);
  }
  if (!isTailscaleAddress(reported)) {
    throw new Error(`tailscale ip -4 reported "${reported}", not a Tailscale address`);
  }
  return reported;
}

export const realTailscaleIp = async (): Promise<string> => {
  const out = await new Deno.Command("tailscale", {
    args: ["ip", "-4"],
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(5000),
  }).output();
  if (out.code !== 0) {
    throw new Error(new TextDecoder().decode(out.stderr).trim() || `exit ${out.code}`);
  }
  return new TextDecoder().decode(out.stdout);
};

/**
 * Reads the private token, or makes one (32 random bytes, hex) when the file does not exist yet,
 * written 0600 in a 0700 folder. A token file that exists but cannot be read, or does not hold a
 * token, refuses to start.
 */
export async function loadOrCreateToken(path: string): Promise<string> {
  try {
    const token = (await Deno.readTextFile(path)).trim();
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error(`${path} does not hold a web token`);
    return token;
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) {
      throw new Error(`cannot read ${path}: ${(err as Error).message}`);
    }
  }
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  await Deno.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true, mode: 0o700 });
  await Deno.writeTextFile(path, `${token}\n`, { createNew: true, mode: 0o600 });
  await Deno.chmod(path, 0o600);
  return token;
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_PATTERN = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`,
  "g",
);

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

function isTab(value: unknown): value is Tab {
  return typeof value === "string" && (TABS as readonly string[]).includes(value);
}

function cookieToken(req: Request): string | null {
  for (const part of (req.headers.get("Cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === COOKIE_NAME) return part.slice(eq + 1).trim();
  }
  return null;
}

function bearerToken(req: Request): string | null {
  const match = /^Bearer (.+)$/.exec(req.headers.get("Authorization") ?? "");
  return match ? match[1].trim() : null;
}

/** Reads a request body, refusing one larger than the limit without reading the rest. */
async function readBody(req: Request): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const c of chunks) {
    all.set(c, offset);
    offset += c.length;
  }
  return new TextDecoder().decode(all);
}

async function inputTarget(tmux: Tmux, tab: Tab) {
  const result = await tmux([
    "list-windows",
    "-t",
    SESSION_TARGET,
    "-F",
    "#{window_name}\t#{pid}\t#{pane_id}\t#{pane_pid}",
  ]);
  const rows = result.stdout.trimEnd().split("\n").filter((row) => row.startsWith(tab + "\t"));
  const match = rows.length === 1 && /^\w+\t([1-9]\d*)\t%(\d+)\t([1-9]\d*)$/.exec(rows[0]);
  if (result.code !== 0 || !match) throw new Error("No single live target");
  return { server: Number(match[1]), pane: Number(match[2]), identity: rows[0] };
}

export interface HandlerOptions {
  inputDir: string;
  token: string;
  tmux: Tmux;
}

/** The request handler for every route; tmux runs only after every check has passed. */
export function createHandler(
  { token, tmux, inputDir }: HandlerOptions,
): (req: Request) => Promise<Response> {
  const authenticated = async (req: Request): Promise<boolean> => {
    const given = bearerToken(req) ?? cookieToken(req);
    return given !== null && await tokensMatch(given, token);
  };

  const state = async (tab: Tab): Promise<Response> => {
    const windows = await tmux([
      "list-windows",
      "-t",
      SESSION_TARGET,
      "-F",
      "#{window_index}\t#{window_name}\t#{@waiting}",
    ]);
    if (windows.code !== 0) return json(200, { sessionRunning: false, tabs: [], output: "" });
    const tabs = windows.stdout.split("\n").flatMap((line) => {
      const [index, name, waiting] = line.split("\t");
      return isTab(name) ? [{ index: Number(index), name, waiting: waiting === "1" }] : [];
    });
    // Read the pane only when exactly one window carries the tab's name; the exact target refuses
    // a missing or doubled name anyway, and then the pane shows nothing.
    const open = tabs.filter((t) => t.name === tab).length === 1;
    const pane = open
      ? await tmux(["capture-pane", "-p", "-S", "-200", "-t", windowTarget(tab)])
      : { code: 1, stdout: "", stderr: "" };
    const paneRead = pane.code === 0;
    const output = paneRead ? stripAnsi(pane.stdout) : "";
    // paneRead: the tab's pane was captured just now. The page enables its keys and Send only then.
    return json(200, { sessionRunning: true, tabs, activeTab: tab, paneRead, output });
  };

  const act = async (args: string[][]): Promise<Response> => {
    for (const a of args) {
      const res = await tmux(a);
      if (res.code !== 0) {
        return json(409, { error: "the agents session or that tab is not open" });
      }
    }
    return json(200, { ok: true });
  };

  const input = async (tab: Tab, steps: string[][]) => {
    try {
      const original = await inputTarget(tmux, tab);
      using _lock = inputLock(inputDir, original);
      for (const [index, keys] of steps.entries()) {
        if ((await inputTarget(tmux, tab)).identity !== original.identity) break;
        const result = await tmux(["send-keys", "-t", "%" + original.pane, ...keys]);
        if (result.code !== 0) break;
        if (index === steps.length - 1) return json(200, { ok: true });
      }
    } catch { /* Unreadable target or contended lock. Never replay. */ }
    return json(409, { error: "Check the tab before retrying. Some text may remain." });
  };

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const queryToken = url.searchParams.get("token");

    if (req.method === "GET" && url.pathname === "/" && queryToken !== null) {
      if (!await tokensMatch(queryToken, token)) return json(401, { error: "unauthorized" });
      return new Response(null, {
        status: 302,
        headers: {
          Location: "/",
          "Set-Cookie": `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/`,
          "Cache-Control": "no-store",
        },
      });
    }
    if (queryToken !== null || !await authenticated(req)) {
      return json(401, { error: "unauthorized" });
    }

    if (req.method === "GET" && url.pathname === "/") {
      return new Response(PAGE_HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      const tab = url.searchParams.get("tab");
      return isTab(tab) ? await state(tab) : json(400, { error: "unknown tab" });
    }

    const postRoutes = ["/api/select", "/api/send", "/api/key"];
    if (!postRoutes.includes(url.pathname)) return json(404, { error: "not found" });
    if (req.method !== "POST") return json(405, { error: "method not allowed" });
    if (req.headers.get("X-Requested-With") !== "agents-web") {
      return json(403, { error: "missing X-Requested-With: agents-web" });
    }
    const raw = await readBody(req);
    if (raw === null) return json(413, { error: "request body too large" });
    let body: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
      body = parsed;
    } catch {
      return json(400, { error: "the body must be a JSON object" });
    }
    const tab = body.tab;
    if (!isTab(tab)) return json(400, { error: "unknown tab" });
    const target = windowTarget(tab);

    if (url.pathname === "/api/select") return await act([["select-window", "-t", target]]);

    if (url.pathname === "/api/send") {
      const text = body.text;
      if (typeof text !== "string" || text.length === 0 || text.length > MAX_TEXT_LENGTH) {
        return json(400, { error: `text must be 1 to ${MAX_TEXT_LENGTH} characters` });
      }
      const steps = [["-l", "--", text]];
      if (body.submit !== false) steps.push(["Enter"]);
      return await input(tab, steps);
    }

    const key = body.key;
    if (typeof key !== "string" || !KEYS.includes(key)) return json(400, { error: "unknown key" });
    return await input(tab, [[key]]);
  };
}

export const PAGE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#111418">
<title>agents</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: #111418; color: #e6e6e6;
    font-family: system-ui, sans-serif; }
  body { display: flex; flex-direction: column; }
  #tabs, #keys { display: flex; gap: 6px; padding: 6px; }
  #keys { flex-wrap: wrap; }
  button { background: #2a2f36; color: #e6e6e6; border: 1px solid #3a4048; border-radius: 8px;
    font-size: 17px; padding: 10px 12px; }
  button:disabled { opacity: 0.4; }
  #tabs button { flex: 1; font-size: 18px; position: relative; }
  #tabs button.active { background: #3b5bdb; border-color: #3b5bdb; }
  .badge { color: #ff6b6b; font-weight: bold; margin-left: 4px; }
  #wrap { flex: 1; position: relative; min-height: 0; }
  #out { position: absolute; inset: 0; margin: 0; padding: 8px; overflow: auto; white-space: pre-wrap;
    word-break: break-word; font: 13px/1.35 ui-monospace, monospace; background: #0b0d10; }
  #jump { position: absolute; right: 10px; bottom: 10px; display: none; }
  #status { padding: 4px 8px; color: #ffa94d; font-size: 14px; }
  #compose { display: flex; gap: 6px; padding: 6px; }
  textarea { flex: 1; min-height: 64px; font-size: 17px; background: #0b0d10; color: #e6e6e6;
    border: 1px solid #3a4048; border-radius: 8px; padding: 8px; }
  #send { background: #2f9e44; border-color: #2f9e44; }
</style>
</head>
<body>
<div id="tabs">
  <button data-tab="claude">Claude</button>
  <button data-tab="codex">Codex</button>
  <button data-tab="agy">agy</button>
</div>
<div id="status"></div>
<div id="wrap"><pre id="out"></pre><button id="jump">Jump to bottom</button></div>
<div id="keys">
  <button data-key="Enter">Enter</button><button data-key="1">1</button>
  <button data-key="2">2</button><button data-key="3">3</button>
  <button data-key="y">y</button><button data-key="n">n</button>
  <button data-key="Escape">Esc</button><button data-key="Up">&uarr;</button>
  <button data-key="Down">&darr;</button><button data-key="C-c">Ctrl-C</button>
</div>
<div id="compose"><textarea id="text" placeholder="Type or tap the mic to dictate"></textarea>
  <button id="send">Send</button></div>
<script>
  const out = document.getElementById("out");
  const jump = document.getElementById("jump");
  const status = document.getElementById("status");
  const text = document.getElementById("text");
  const controls = document.querySelectorAll("#keys button, #send");
  // tab: the tab Josh picked. shown: the tab whose pane is on screen, or null while a switch
  // waits for that tab's first pane. Keys and Send act only on the shown tab, and are disabled
  // until the picked tab's pane is on screen.
  let tab = localStorage.getItem("agents-web-tab") || "claude";
  let shown = null;
  let latest = 0;
  let pending = 0;
  let follow = true;
  const warnings = new Set();
  // Longer than the two-second poll, so a slow laptop still answers, but finite.
  const STATE_DEADLINE_MS = 6000;

  function setShown(value) {
    shown = value;
    for (const c of controls) c.disabled = shown === null;
  }

  function post(path, target, body) {
    return fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Requested-With": "agents-web" },
      body: JSON.stringify(Object.assign({ tab: target }, body)),
    }).then((r) => { if (!r.ok) status.textContent = "Not sent (" + r.status + ")"; return r; });
  }

  // The current request failed: drop the pane it would have replaced and lock the controls until
  // a fresh pane arrives, so nothing is sent against output that may be stale.
  function failed(message) {
    out.textContent = "";
    setShown(null);
    status.textContent = message;
  }

  // The timer polls only when no request is waiting, so a reply slower than the timer still
  // lands; one that never answers is abandoned at STATE_DEADLINE_MS. A tab switch or an action
  // asks again at once (fresh), which drops the older request.
  async function refresh(fresh) {
    if (pending !== 0 && !fresh) return;
    const seq = ++latest;
    pending = seq;
    const want = tab;
    // A request that has not answered by the deadline is abandoned, so polling carries on.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), STATE_DEADLINE_MS);
    let r, s;
    try {
      r = await fetch("/api/state?tab=" + want, { cache: "no-store", signal: deadline.signal });
      s = r.status === 200 ? await r.json() : null;
    } catch {
      if (seq === latest) failed("Laptop unreachable; is Tailscale on?");
      return;
    } finally {
      clearTimeout(timer);
      if (pending === seq) pending = 0;
    }
    // A dropped request's answer, or one for a tab no longer picked, never replaces the screen.
    if (seq !== latest || want !== tab) return;
    if (r.status === 401) { failed("Signed out: open the bookmarked link again."); return; }
    if (!s) { failed("Could not read the agents (" + r.status + ")"); return; }
    status.textContent = !s.sessionRunning ? "The agents session is not running." :
      s.paneRead ? (warnings.has(want) ? "Check the " + want + " tab before retrying." : "") : "The " + want + " tab is not open.";
    for (const b of document.querySelectorAll("#tabs button")) {
      const t = (s.tabs || []).find((x) => x.name === b.dataset.tab);
      b.classList.toggle("active", b.dataset.tab === tab);
      b.textContent = b.dataset.tab === "agy" ? "agy" :
        b.dataset.tab[0].toUpperCase() + b.dataset.tab.slice(1);
      if (t && t.waiting) {
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = "!";
        b.appendChild(badge);
      }
    }
    out.textContent = s.output || "";
    // Keys and Send work only while the picked tab's pane was just read.
    setShown(s.sessionRunning && s.paneRead ? want : null);
    if (follow) out.scrollTop = out.scrollHeight;
  }

  // Sends to the tab on screen, never to one picked but not yet shown.
  async function act(path, body) {
    const target = shown;
    if (target === null || target !== tab) return null;
    const r = await post(path, target, body).catch(() => null);
    if (!r || !r.ok) warnings.add(target);
    else warnings.delete(target);
    setShown(null);
    refresh(true);
    return r;
  }

  out.addEventListener("scroll", () => {
    follow = out.scrollTop + out.clientHeight >= out.scrollHeight - 40;
    jump.style.display = follow ? "none" : "block";
  });
  jump.addEventListener("click", () => { follow = true; out.scrollTop = out.scrollHeight; });
  for (const b of document.querySelectorAll("#tabs button")) {
    b.addEventListener("click", () => {
      if (b.dataset.tab === tab && shown === tab) return;
      tab = b.dataset.tab;
      localStorage.setItem("agents-web-tab", tab);
      // Drop the old pane and lock the controls until this tab's own pane arrives.
      setShown(null);
      out.textContent = "";
      status.textContent = "Loading " + tab + "...";
      for (const t of document.querySelectorAll("#tabs button")) {
        t.classList.toggle("active", t.dataset.tab === tab);
      }
      follow = true;
      post("/api/select", tab, {});
      refresh(true);
    });
  }
  for (const b of document.querySelectorAll("#keys button")) {
    b.addEventListener("click", () => act("/api/key", { key: b.dataset.key }));
  }
  document.getElementById("send").addEventListener("click", async () => {
    if (!text.value) return;
    const draft = text.value;
    const r = await act("/api/send", { text: draft, submit: true });
    if (r && r.ok && text.value === draft) text.value = "";
  });
  setShown(null);
  refresh(true);
  setInterval(() => refresh(false), 2000);
</script>
</body>
</html>
`;

export interface StartupOptions {
  host?: string;
  port: number;
  home: string;
}

export interface Startup {
  host: string;
  port: number;
  token: string;
  pidPath: string;
  lockPath: string;
}

/**
 * The running server's claim. Two files in ~/.config/agent-alerts:
 * - web-server.lock: never removed. The server holds an exclusive lock on it for as long as it
 *   runs, so the kernel drops the claim however the process ends; `agents.sh` tests the same lock
 *   with `flock`. Because the file is never unlinked, every contender locks the same file.
 * - web-server.pid: the record, written whole (temporary file, then rename) once the server is
 *   listening, holding its PID and the tmux socket it serves; removed when it exits.
 */
export interface ServerClaim {
  /** Records the PID and socket once listening. */
  publish(pid: number, socket: string[]): Promise<void>;
  /** Removes the record if it is still this server's, then lets go of the lock. */
  release(): Promise<void>;
}

/**
 * Takes the lock, or refuses when another server holds it. A record left by a server that died,
 * or naming some unrelated live process, sits beside a free lock and is removed.
 */
export async function claimServer(
  lockPath: string,
  pidPath: string,
  attempts = 5,
): Promise<ServerClaim> {
  const lock = await Deno.open(lockPath, { read: true, write: true, create: true, mode: 0o600 });
  let locked = false;
  for (let i = 0; i < attempts && !locked; i++) {
    // A brief `flock -n` check by agents.sh can hold the lock for a moment; try again shortly.
    if (i > 0) await new Promise((r) => setTimeout(r, 50));
    locked = await lock.tryLock(true);
  }
  if (!locked) {
    lock.close();
    let holder = "";
    try {
      holder = (await Deno.readTextFile(pidPath)).split("\n")[0].trim();
    } catch {
      // no record yet: name no PID
    }
    throw new Error(`another agents-web server is running${holder ? ` (pid ${holder})` : ""}`);
  }
  await Deno.remove(pidPath).catch(() => {});
  let published = "";
  return {
    async publish(pid, socket) {
      const temp = `${pidPath}.${pid}.tmp`;
      await Deno.writeTextFile(temp, `${pid}\n${socket.join(" ") || "default"}\n`, { mode: 0o600 });
      await Deno.rename(temp, pidPath);
      published = String(pid);
    },
    async release() {
      try {
        // Only this server writes the record while it holds the lock; check anyway.
        const first = (await Deno.readTextFile(pidPath)).split("\n")[0];
        if (published && first === published) await Deno.remove(pidPath);
      } catch {
        // already gone
      }
      lock.close();
    },
  };
}

/** Everything that must hold before binding; any failure refuses to start. */
export async function prepareStartup(
  options: StartupOptions,
  tailscaleIp: () => Promise<string>,
): Promise<Startup> {
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error(`port ${options.port} is not a valid TCP port`);
  }
  const host = await resolveBindHost(options.host, tailscaleIp);
  const dir = `${options.home}/.config/agent-alerts`;
  const token = await loadOrCreateToken(`${dir}/web-token`);
  return {
    host,
    port: options.port,
    token,
    pidPath: `${dir}/web-server.pid`,
    lockPath: `${dir}/web-server.lock`,
  };
}

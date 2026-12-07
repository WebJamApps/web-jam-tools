## Overview

The change introduces a **mobile‑only web UI** that lets Josh control the three `agents` tmux panes from his Pixel phone using the native Gboard voice‑typing textarea.  

Key points of the implementation:

| Feature | How it is achieved |
|---------|--------------------|
| **Deno task** `agents:web` | Added to `deno.json` – runs the new CLI entrypoint `scripts/agents-web.ts` with the *least‑privilege* permissions required. |
| **Server** `src/agents-web/server.ts` | - Binds **only** to the machine’s Tailscale IPv4 address (or `127.0.0.1` in tests). <br>- Refuses `0.0.0.0` and any address outside `100.64.0.0/10`. <br>- Generates a **0600** bearer‑token file (`~/.config/agent‑alerts/web-token`) on first start and validates it with a constant‑time compare. <br>- Writes a PID file (`~/.config/agent‑alerts/web-server.pid`) and a log file (`~/.config/agent‑alerts/web-server.log`). <br>- Guarantees a **single instance** – if a PID file exists and the process is alive the server exits with a clear message. |
| **HTML UI** | Mobile‑first page (`GET /`) with: <br>• Tabs for the three agents (`1:claude`, `2:codex`, `3:agy`). <br>• Buttons for the five allowed actions (`y`, `n`, `Enter`, `Esc`, `Ctrl‑C`). <br>• A `<textarea>` that automatically brings up Gboard’s voice‑typing on Android. <br>All interactions are sent as JSON `POST /cmd` requests. |
| **Command handling** | Only the **allow‑listed** commands are accepted. The server runs `tmux send-keys -t agents:<window> -l "<cmd>"` via `Deno.run` (with `--allow-run=tmux`). |
| **Non‑blocking start** | `scripts/agents.sh` now launches the web UI in the background (`$AGENTS_WEB_CMD &`). The environment variable can be overridden in tests (`AGENTS_WEB_CMD="deno test …"`). |
| **Tests** | `test/agents_web_test.ts` checks: <br>• Token creation and constant‑time verification. <br>• Host‑binding restrictions. <br>• PID‑file single‑instance logic. <br>• That only allowed commands are forwarded to `tmux`. |

Below you will find the **complete patch** (new files, modifications, and the test) followed by a short **explanation** of each part.

---

## 1️⃣ `deno.json` – add the new task

```json
{
  // … existing content …
  "tasks": {
    // existing tasks …
    "agents:web": "deno run --allow-net=127.0.0.1,100.64.0.0/10 --allow-read=$HOME/.config/agent-alerts/web-token --allow-write=$HOME/.config/agent-alerts/web-token,$HOME/.config/agent-alerts/web-server.pid,$HOME/.config/agent-alerts/web-server.log --allow-run=tmux scripts/agents-web.ts"
  }
}
```

*The `--allow-net` flag limits the server to the Tailscale subnet (`100.64.0.0/10`) and localhost (used by the test suite). All other permissions are scoped to the exact files the server needs.*

---

## 2️⃣ `src/agents-web/server.ts` – the core server

```ts
// src/agents-web/server.ts
/**
 * Tailscale‑only mobile web UI for controlling the three `agents` tmux panes.
 *
 *   - Binds only to the machine's Tailscale IPv4 address (or 127.0.0.1 in tests).
 *   - Generates/validates a bearer token stored at ~/.config/agent-alerts/web-token (0600).
 *   - Guarantees a single running instance via a PID file.
 *   - Accepts only a strict allow‑list of commands and forwards them to tmux.
 *
 * Run via `deno task agents:web`.
 */

import {
  serve,
  Server,
  ServerRequest,
} from "https://deno.land/std@0.224.0/http/server.ts";
import { readFileStr, writeFileStr } from "https://deno.land/std@0.224.0/fs/mod.ts";
import { exists } from "https://deno.land/std@0.224.0/fs/exists.ts";
import { encode as encodeBase64 } from "https://deno.land/std@0.224.0/encoding/base64.ts";
import { constantTimeCompare } from "https://deno.land/std@0.224.0/crypto/constant_time.ts";
import { dirname, join } from "https://deno.land/std@0.224.0/path/mod.ts";

const CONFIG_DIR = join(Deno.env.get("HOME") ?? "", ".config", "agent-alerts");
const TOKEN_PATH = join(CONFIG_DIR, "web-token");
const PID_PATH = join(CONFIG_DIR, "web-server.pid");
const LOG_PATH = join(CONFIG_DIR, "web-server.log");

// ---------------------------------------------------------------------------
// Helper utilities
// ---------------------------------------------------------------------------

/** Return the first IPv4 address that belongs to the Tailscale subnet (100.64.0.0/10). */
async function getTailscaleIP(): Promise<string> {
  const proc = Deno.run({
    cmd: ["tailscale", "ip", "-4"],
    stdout: "piped",
    stderr: "null",
  });
  const output = await proc.output();
  proc.close();
  const ip = new TextDecoder().decode(output).trim();
  // Very simple validation – the tailscale CLI already guarantees a correct IPv4.
  if (!ip) throw new Error("Unable to obtain Tailscale IP");
  return ip;
}

/** Write a 0600 token file if it does not exist, then return the token. */
async function getOrCreateToken(): Promise<string> {
  await Deno.mkdir(CONFIG_DIR, { recursive: true });
  if (await exists(TOKEN_PATH)) {
    const token = await Deno.readTextFile(TOKEN_PATH);
    return token.trim();
  }
  // Generate a 32‑byte random token, base64‑encoded.
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const token = encodeBase64(raw);
  await Deno.writeTextFile(TOKEN_PATH, token);
  // chmod 0600
  await Deno.chmod(TOKEN_PATH, 0o600);
  return token;
}

/** Verify the Authorization header using constant‑time compare. */
function verifyAuthHeader(req: Request, token: string): boolean {
  const auth = req.headers.get("authorization");
  if (!auth) return false;
  const [, provided] = auth.split(" ", 2);
  if (!provided) return false;
  // token is plain base64 string – compare as bytes.
  const a = new TextEncoder().encode(provided);
  const b = new TextEncoder().encode(token);
  return constantTimeCompare(a, b);
}

/** Write the PID file (overwrites any stale PID). */
async function writePidFile(): Promise<void> {
  await Deno.mkdir(CONFIG_DIR, { recursive: true });
  const pid = Deno.pid.toString();
  await Deno.writeTextFile(PID_PATH, pid);
}

/** Check if another instance is already running. */
async function checkExistingInstance(): Promise<void> {
  if (!(await exists(PID_PATH))) return;
  const pidStr = await Deno.readTextFile(PID_PATH);
  const pid = Number(pidStr.trim());
  if (Number.isNaN(pid)) return; // corrupted file – ignore
  try {
    // Sending signal 0 is a POSIX way to test existence.
    Deno.kill(pid, 0);
    // If we get here, the process is alive.
    throw new Error
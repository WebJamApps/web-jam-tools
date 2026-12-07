// scripts/agents-web.ts — `deno task agents:web`: serve the mobile web page for the `agents`
// tmux session on the laptop's Tailscale address only (web-jam-tools#2070).
//
// Usage: deno task agents:web [--host 127.0.0.1] [--port 8787]
//   --host  only 127.0.0.1 (tests) or a Tailscale address; default: `tailscale ip -4`
//   --port  default AGENTS_WEB_PORT, else 8787
//
// Writes its PID to ~/.config/agent-alerts/web-server.pid once it is listening and removes it on
// exit. It never prints the token.

import { parseArgs } from "@std/cli/parse-args";
import {
  createHandler,
  DEFAULT_PORT,
  prepareStartup,
  realTailscaleIp,
  realTmux,
} from "../src/agents-web/server.ts";

async function main(): Promise<number> {
  const args = parseArgs(Deno.args, { string: ["host", "port"] });
  const home = Deno.env.get("HOME");
  if (!home) {
    console.error("agents-web: refusing to start: HOME is not set");
    return 1;
  }
  const portText = args.port ?? Deno.env.get("AGENTS_WEB_PORT") ?? String(DEFAULT_PORT);

  let startup;
  try {
    startup = await prepareStartup(
      { host: args.host, port: Number(portText), home },
      realTailscaleIp,
    );
  } catch (err) {
    console.error(`agents-web: refusing to start: ${(err as Error).message}`);
    return 1;
  }

  const controller = new AbortController();
  let server: Deno.HttpServer;
  try {
    server = Deno.serve(
      {
        hostname: startup.host,
        port: startup.port,
        signal: controller.signal,
        onListen: ({ hostname, port }) =>
          console.log(`agents-web: listening on http://${hostname}:${port}/`),
      },
      createHandler({ token: startup.token, tmux: realTmux }),
    );
  } catch (err) {
    console.error(`agents-web: refusing to start: ${(err as Error).message}`);
    return 1;
  }

  const pid = String(Deno.pid);
  await Deno.writeTextFile(startup.pidPath, `${pid}\n`, { mode: 0o600 });
  const stop = async () => {
    try {
      if ((await Deno.readTextFile(startup.pidPath)).trim() === pid) {
        await Deno.remove(startup.pidPath);
      }
    } catch {
      // Already gone or replaced by another server: leave it.
    }
    controller.abort();
  };
  Deno.addSignalListener("SIGTERM", stop);
  Deno.addSignalListener("SIGINT", stop);
  await server.finished;
  return 0;
}

Deno.exit(await main());

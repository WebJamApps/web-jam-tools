// scripts/agents-web.ts — serve the mobile web page for the `agents` tmux session on the
// laptop's Tailscale address only (web-jam-tools#2070). `deno task agents:web` runs it through
// scripts/agents-web.sh, which grants network access to the one address it binds.
//
// Usage: agents-web.ts [--host <address>] [--port 8787]
//   --host  only 127.0.0.1 (tests) or a Tailscale address; default: `tailscale ip -4`
//   --port  default AGENTS_WEB_PORT, else 8787
// AGENTS_WEB_TMUX_SOCKET_NAME / AGENTS_WEB_TMUX_SOCKET_PATH: the tmux socket `agents` used
// (tmux -L / -S); neither means the default socket.
//
// It claims ~/.config/agent-alerts/web-server.pid before binding and refuses to start while
// another server holds it, records its PID there once listening, and gives the file up on exit.
// It never prints the token.

import { parseArgs } from "@std/cli/parse-args";
import {
  claimPidFile,
  createHandler,
  DEFAULT_PORT,
  type PidClaim,
  prepareStartup,
  realTailscaleIp,
  tmuxRunner,
  tmuxSocketArgs,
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
  let socket: string[];
  let claim: PidClaim;
  try {
    socket = tmuxSocketArgs(
      Deno.env.get("AGENTS_WEB_TMUX_SOCKET_NAME"),
      Deno.env.get("AGENTS_WEB_TMUX_SOCKET_PATH"),
    );
    startup = await prepareStartup(
      { host: args.host, port: Number(portText), home },
      realTailscaleIp,
    );
    claim = await claimPidFile(startup.pidPath);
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
      createHandler({ token: startup.token, tmux: tmuxRunner(socket) }),
    );
  } catch (err) {
    await claim.release();
    console.error(`agents-web: refusing to start: ${(err as Error).message}`);
    return 1;
  }

  await claim.publish(Deno.pid, socket);
  const stop = () => controller.abort();
  Deno.addSignalListener("SIGTERM", stop);
  Deno.addSignalListener("SIGINT", stop);
  await server.finished;
  await claim.release();
  return 0;
}

Deno.exit(await main());

import { resolveCodexTokenOwnerSync } from "./codex_session_reader.ts";
import {
  readCodexActiveTurn,
  readCodexSessionWithMeta,
} from "../../src/shared/codex_running_model.ts";
import { tmuxRunner } from "../../src/agents-web/server.ts";
import { Owners, type Pane } from "../../src/agent-message/owner.ts";
import { type Endpoint, sameOwner } from "../../src/agent-message/record.ts";
import type { Transcript } from "../../src/agent-message/transcript.ts";

type Event = {
  session_id?: unknown;
  turn_id?: unknown;
  transcript_path?: unknown;
  agent_id?: unknown;
};

export function hasActiveUserTurn(transcript: Transcript, turnId: string): boolean {
  const start = transcript.lines.findLastIndex((line) => {
    const row = JSON.parse(line);
    return row.type === "event_msg" && row.payload?.type === "task_started" &&
      row.payload.turn_id === turnId;
  });
  const last = transcript.turns.at(-1);
  return transcript.active && start >= 0 && !!last && last.index > start &&
    !last.text.startsWith("Generate a concise, single-line task title");
}

/** Check again before each effect; neither command input nor transcript is logged. */
export async function permissionAlert(
  event: Event,
  verify: () => Promise<Endpoint>,
  act: (mode: "mark-only" | "send-only") => Promise<void>,
): Promise<void> {
  if (typeof event.session_id !== "string" || typeof event.turn_id !== "string") {
    throw new Error("Cannot verify Codex permission event");
  }
  const first = await verify();
  if (first.tool !== "codex" || first.session !== event.session_id) {
    throw new Error("Cannot verify Codex permission owner");
  }
  if (!sameOwner(first, await verify())) throw new Error("Codex pane owner changed");
  await act("mark-only");
  if (!sameOwner(first, await verify())) throw new Error("Codex pane owner changed");
  await act("send-only");
}

async function main() {
  const event = JSON.parse(await new Response(Deno.stdin.readable).text()) as Event;
  const home = Deno.env.get("HOME") ?? "";
  const tmux = Deno.env.get("TMUX") ?? "";
  const paneId = Deno.env.get("TMUX_PANE") ?? "";
  if (Deno.env.get("WJT_UNATTENDED") || !/^\/[^,]+,\d+,\d+$/.test(tmux) || !/^%\d+$/.test(paneId)) {
    return;
  }
  const run = tmuxRunner(["-S", tmux.split(",")[0]]);
  const owners = new Owners(home, tmux);
  const verify = async () => {
    const result = await run([
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{session_name}\t#{window_name}\t#{pid}\t#{pane_id}\t#{window_index}\t#{pane_tty}\t#{pane_pid}\t#{pane_dead}",
    ]);
    const [session, name, server, pane, tab, tty, root, dead] = result.stdout.trim().split("\t");
    if (
      result.code || session !== "agents" || name !== "codex" || pane !== paneId ||
      server !== tmux.split(",")[1] ||
      !/^[1-9]\d*$/.test(server) || !/^\d+$/.test(tab) || !/^\/dev\/pts\/\d+$/.test(tty) ||
      !/^[1-9]\d*$/.test(root) || dead !== "0"
    ) throw new Error("Cannot verify Codex pane");
    const p: Pane = {
      server: Number(server),
      pane: Number(pane.slice(1)),
      tab: Number(tab),
      tty,
      root: Number(root),
    };
    const owner = await owners.identify(p, false);
    if (owner.tool !== "codex" || owner.session !== event.session_id) {
      throw new Error("Cannot verify Codex session");
    }
    const parent = await readCodexSessionWithMeta({
      env: (key) => key === "CODEX_THREAD_ID" ? owner.session : Deno.env.get(key),
    });
    const parentTurn = readCodexActiveTurn(parent.text, parent.path);
    const transcript = await owners.read(owner);
    if (!hasActiveUserTurn(transcript, parentTurn.turnId)) {
      throw new Error("Cannot verify active user turn");
    }
    const resolved = resolveCodexTokenOwnerSync({
      threadId: owner.session,
      rolloutPath: event.transcript_path,
      requireRolloutPath: true,
    });
    if (resolved !== owner.session) throw new Error("Cannot verify event session");
    const eventText = await Deno.readTextFile(String(event.transcript_path));
    const eventMeta = eventText.split("\n").filter(Boolean).map((line) => JSON.parse(line))
      .find((row) => row.type === "session_meta")?.payload;
    const helper = eventMeta?.id !== owner.session;
    if (helper !== (typeof event.agent_id === "string" && event.agent_id.length > 0)) {
      throw new Error("Cannot verify event agent");
    }
    const eventTurn = readCodexActiveTurn(eventText, "Codex event session");
    if (
      eventTurn.turnId !== event.turn_id || (!event.agent_id && parentTurn.turnId !== event.turn_id)
    ) {
      throw new Error("Cannot verify event turn");
    }
    return owner;
  };
  await permissionAlert(event, verify, async (mode) => {
    await new Deno.Command(`${home}/.claude/hooks/agent-alert.sh`, {
      args: ["codex", "prompt", "", mode],
      env: { TMUX_SOCKET: "", AGENT_ALERT_ID: "" },
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    console.error("Codex permission alert: cannot verify the originating pane or active turn");
  }
}

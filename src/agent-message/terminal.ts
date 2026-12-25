import type { Tmux } from "../agents-web/server.ts";
import type { Terminal } from "./deliver.ts";
import type { Owners, Pane } from "./owner.ts";
import { type Endpoint, sameOwner, type Tool } from "./record.ts";

export class TmuxTerminal implements Terminal {
  constructor(
    readonly tmux: Tmux,
    readonly owners: Pick<Owners, "identify" | "read">,
    readonly callerPane: number,
  ) {}

  now = () => Date.now();
  sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  read = (owner: Endpoint) => this.owners.read(owner);
  caller = () => this.resolve(this.callerPane, true);
  locate = (target: number | Endpoint) => this.resolve(target, false);

  private async resolve(target: number | Endpoint, caller: boolean) {
    const format =
      "#{pid}\t#{pane_id}\t#{window_index}\t#{window_name}\t#{pane_tty}\t#{pane_pid}\t#{pane_dead}\t#{pane_current_command}";
    const data = await this.tmux(["list-panes", "-s", "-t", "=agents", "-F", format]);
    const panes: Pane[] = [];
    const tabs = new Set<number>();
    for (const line of data.stdout.trimEnd().split("\n")) {
      const [server, id, index, tool, tty, root, dead, command] = line.split("\t");
      if (!/^\d+$/.test(index)) continue;
      tabs.add(Number(index));
      if (
        !/^[1-9]\d*$/.test(server) || !/^%\d+$/.test(id) || !/^[1-9]\d*$/.test(root) ||
        !/^\/dev\/pts\/\d+$/.test(tty) || !["codex", "claude", "agy"].includes(tool) ||
        dead !== "0" || command !== tool
      ) continue;
      panes.push({
        server: Number(server),
        pane: Number(id.slice(1)),
        tab: Number(index),
        tool: tool as Tool,
        tty,
        root: Number(root),
      });
    }
    const candidates = panes.filter((p) =>
      typeof target === "number"
        ? (caller ? p.pane === target : p.tab === target)
        : p.server === target.server && p.pane === target.pane
    );
    if (
      data.code !== 0 || candidates.length !== 1 ||
      (!caller && panes.some((p) => p.pane === this.callerPane && p.tab === candidates[0].tab))
    ) {
      throw new Error(
        (caller ? "Sender" : "Recipient") + " not found or ambiguous. Open tabs " +
          [...tabs].join(", "),
      );
    }
    try {
      const owner = await this.owners.identify(candidates[0], caller);
      if (typeof target !== "number" && !sameOwner(owner, target)) throw new Error();
      return owner;
    } catch {
      throw new Error(
        "Cannot verify " + (caller ? "sender" : "recipient") + " in tab " + candidates[0].tab,
      );
    }
  }

  async screen(owner: Endpoint) {
    const id = "%" + owner.pane;
    const args = [
      "display-message",
      "-p",
      "-t",
      id,
      "#{pid} #{pane_id} #{pane_width} #{pane_height} #{cursor_x} #{cursor_y} #{cursor_flag} #{pane_in_mode} #{window_active} #{session_attached} #{pane_tty} #{pane_current_command} #{window_name}",
    ];
    const before = await this.tmux(args);
    const pane = await this.tmux(["capture-pane", "-p", "-t", id]);
    const after = await this.tmux(args);
    const [
      server,
      paneId,
      width,
      height,
      x,
      y,
      cursor,
      mode,
      active,
      attached,
      tty,
      command,
      name,
    ] = after.stdout
      .trim().split(" ");
    if (
      before.code || pane.code || after.code || before.stdout !== after.stdout ||
      Number(server) !== owner.server || tty !== owner.tty || command !== owner.tool ||
      name !== owner.tool ||
      paneId !== id || mode !== "0" || !/^[01]$/.test(active) || !/^\d+$/.test(attached)
    ) throw new Error("Pane changed");
    const lines = pane.stdout.replace(/\n$/, "").split("\n");
    const clients = active === "1" && attached !== "0"
      ? await this.tmux(["list-clients", "-t", "=agents", "-F", "#{client_pid}"])
      : undefined;
    if (clients && (clients.code !== 0 || !/^\d+(?:\n\d+)*\n$/.test(clients.stdout))) {
      throw new Error("Cannot verify viewers");
    }
    return {
      lines,
      width: Number(width),
      height: Number(height),
      cursorVisible: cursor === "1",
      x: Number(x),
      y: Number(y),
      viewers: clients?.stdout ?? "",
    };
  }

  async type(owner: Endpoint, text?: string) {
    const action = text === undefined ? ["Enter"] : ["-l", "--", text];
    const result = await this.tmux(["send-keys", "-t", "%" + owner.pane, ...action]);
    if (result.code !== 0) throw new Error("Uncertain keys");
  }

  async warn(owner: Endpoint) {
    await new Deno.Command("scripts/agent-alert.sh", {
      args: [owner.tool, "prompt", "possible-answer"],
      env: { TMUX_PANE: "%" + owner.pane },
      stdout: "null",
      stderr: "null",
      stdin: "null",
    }).output();
  }
}

/** Claude Code session records in the shapes that Claude Code 2.1.356 writes. */
import { dirname, join } from "@std/path";
import type { CallShell } from "../../src/director/claude_session.ts";
import type { DirectorOptions } from "../../src/director/run.ts";
import type { DirectorFixture } from "./director_fixture.ts";

export const OPUS_MODEL = "claude-opus-5-6";
export const OPUS_AUTHOR = "Claude Code — Claude Opus";
export const DIRECTOR_TASK =
  "deno task --config ~/WebJamApps/web-jam-tools/deno.json director status";

type Row = Record<string, unknown>;

/** How Claude Code stores a skill command that Josh typed. */
export const storedCommand = (args: string, name = "director") =>
  `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>` +
  (args ? `\n<command-args>${args}</command-args>` : "");

/** A shell as Claude Code starts it for `command`. */
export const shellFor = (command: string, launchedAt = Date.now()): CallShell => ({
  launchedAt,
  args: "/bin/bash -c source /home/x/.claude/shell-snapshots/s.sh 2>/dev/null || true && eval '" +
    command.replaceAll("'", `'"'"'`) + "' < /dev/null && pwd -P >| /tmp/claude-1a2b-cwd ",
});

export class ClaudeSession {
  #last: string | null = null;
  #running: string | undefined;
  entrypoint = "cli";
  model = OPUS_MODEL;
  /** The shell of the command being checked, then others started with it. */
  shells: CallShell[] = [shellFor(DIRECTOR_TASK)];

  constructor(readonly fx: DirectorFixture, readonly id: string) {}

  get path(): string {
    return join(this.fx.root, "home", ".claude", "projects", "-work", `${this.id}.jsonl`);
  }

  async raw(text: string, path = this.path): Promise<void> {
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, text, { append: true });
  }

  /** Append one row to the main conversation and return its uuid. */
  async row(value: Row): Promise<string> {
    const uuid = crypto.randomUUID();
    const row = {
      parentUuid: this.#last,
      isSidechain: false,
      uuid,
      timestamp: new Date().toISOString(),
      userType: "external",
      entrypoint: this.entrypoint,
      sessionId: this.id,
      version: "2.1.356",
      ...value,
    };
    await this.raw(JSON.stringify(row) + "\n");
    this.#last = uuid;
    return uuid;
  }

  /** Continue from an earlier row, as rewinding does. */
  rewind(uuid: string): void {
    this.#last = uuid;
  }

  /** Josh types `/director <args>`. Claude Code then adds the skill's own text as a second row. */
  async command(args: string, extra: Row = {}, name = "director"): Promise<string> {
    const uuid = await this.row({
      type: "user",
      origin: { kind: "human" },
      message: { role: "user", content: storedCommand(args, name) },
      ...extra,
    });
    await this.skillBody(name);
    return uuid;
  }

  async skillBody(name = "director"): Promise<string> {
    return await this.row({
      type: "user",
      isMeta: true,
      invokedSkill: { name, path: `userSettings:${name}` },
      message: {
        role: "user",
        content: [{ type: "text", text: `/${name} urgent issues web-jam-back` }],
      },
    });
  }

  async say(text: string, extra: Row = {}): Promise<string> {
    return await this.row({
      type: "user",
      origin: { kind: "human" },
      promptSource: "typed",
      message: { role: "user", content: text },
      ...extra,
    });
  }

  /** Josh sends a message while Claude is working. */
  async sayMidTurn(text: string, origin: Row = { kind: "human" }): Promise<string> {
    return await this.row({
      type: "attachment",
      attachment: { type: "queued_command", prompt: text, commandMode: "prompt", origin },
    });
  }

  async reply(content: unknown[] = [{ type: "text", text: "Working" }], extra: Row = {}) {
    return await this.row({
      type: "assistant",
      message: { role: "assistant", model: this.model, content },
      ...extra,
    });
  }

  /** The row that lists a call, then the shell that runs its command. */
  async callStarted(id: string, command = DIRECTOR_TASK): Promise<void> {
    await this.raw(
      JSON.stringify({
        type: "call-started",
        sessionId: this.id,
        timestamp: new Date().toISOString(),
        toolUseId: id,
        name: "Bash",
        input: { command },
      }) + "\n",
    );
    this.shells = [shellFor(command)];
  }

  /** The main conversation is running `command`. Its previous foreground call has finished. */
  async call(command = DIRECTOR_TASK, id = `toolu_${crypto.randomUUID()}`): Promise<string> {
    if (this.#running) await this.result(this.#running);
    this.#running = id;
    await this.callStarted(id, command);
    await this.reply([{ type: "tool_use", id, name: "Bash", input: { command } }]);
    return id;
  }

  async result(id: string, toolUseResult: Row = { stdout: "" }): Promise<void> {
    if (id === this.#running) this.#running = undefined;
    await this.row({
      type: "user",
      toolUseResult,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "" }] },
    });
  }

  /** Compaction starts a new chain. `from` names the row that it continues from. */
  async compact(from: { logical?: string; tail?: string }): Promise<string> {
    return await this.row({
      type: "system",
      subtype: "compact_boundary",
      parentUuid: null,
      logicalParentUuid: from.logical ?? crypto.randomUUID(),
      compactMetadata: {
        trigger: "auto",
        ...(from.tail ? { preservedSegment: { tailUuid: from.tail } } : {}),
      },
    });
  }

  async ended(id: string): Promise<void> {
    await this.row({
      type: "user",
      promptSource: "system",
      origin: { kind: "task-notification" },
      message: {
        role: "user",
        content:
          `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n</task-notification>`,
      },
    });
  }

  /** A helper of this session runs `command`, `delay` ms from now, in its own record. */
  async helperCall(command = DIRECTOR_TASK, delay = 1_000, folder = "subagents"): Promise<void> {
    this.shells = [shellFor(command, Date.now() + delay)];
    await this.raw(
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        uuid: crypto.randomUUID(),
        parentUuid: null,
        sessionId: this.id,
        entrypoint: this.entrypoint,
        message: {
          role: "assistant",
          model: this.model,
          content: [{ type: "tool_use", id: "toolu_helper", name: "Bash", input: { command } }],
        },
      }) + "\n",
      join(this.path.slice(0, -".jsonl".length), folder, "agent-a1.jsonl"),
    );
  }

  /** A coordinator Josh started by typing `/director <args>`, now running a Director command. */
  async start(args = "work on the Director epic"): Promise<string> {
    await this.command(args);
    return await this.call();
  }

  env(): Record<string, string> {
    return {
      HOME: join(this.fx.root, "home"),
      CODEX_HOME: this.fx.codexHome,
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: this.id,
      TERM_SESSION_ID: "fixture",
    };
  }

  options(extra: Partial<DirectorOptions> = {}, env: Record<string, string> = {}): DirectorOptions {
    const vars: Record<string, string> = { ...this.env(), ...env };
    return this.fx.options(this.id, {
      env: (name) => vars[name],
      readCallerAncestry: () => Promise.resolve(["deno", "bash", "claude", "bash", "tmux: server"]),
      readCallShells: () => Promise.resolve([...this.shells]),
      recordWaitMs: 0,
      ...extra,
    });
  }
}

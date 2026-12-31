/** A `codex` command that saves sessions in the shapes that codex-cli 0.180.0 writes. It calls no model. */
import { fromFileUrl, join } from "@std/path";
import type { DirectorFixture } from "./director_fixture.ts";

/** What the next runs of the command do differently from a normal finished turn. */
export interface FakeCodex {
  /** The model, effort or folder that it really uses. */
  model?: string;
  effort?: string;
  cwd?: string;
  /** The instruction that it records. */
  prompt?: string;
  /** Extra or replaced fields of `session_meta`. */
  meta?: Record<string, unknown>;
  /** How its turn ends. "never" leaves it unfinished, and "wait" does so until it is killed. */
  end?: "complete" | "error" | "aborted" | "never" | "wait";
  /** Stop before a session exists. */
  silent?: boolean;
  exitCode?: number;
  /** A second session that it names in its output. */
  alsoNames?: string;
  /** Leave this many turns behind instead of one. */
  turns?: number;
  /** Lines to run in its working directory before its turn ends. */
  work?: string;
}

export interface CodexCall {
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}

export class CodexCli {
  constructor(readonly fx: DirectorFixture, readonly bin: string) {}

  static async install(fx: DirectorFixture): Promise<CodexCli> {
    const bin = join(fx.root, "codex-bin");
    await Deno.mkdir(bin, { recursive: true });
    await Deno.mkdir(join(fx.codexHome, "sessions"), { recursive: true });
    const script = fromFileUrl(new URL("./fake_codex.ts", import.meta.url));
    await Deno.writeTextFile(
      join(bin, "codex"),
      `#!/bin/sh\nexec "${Deno.execPath()}" run --no-config --no-check --no-lock -A "${script}" "$@"\n`,
      { mode: 0o755 },
    );
    return new CodexCli(fx, bin);
  }

  /** The environment of a coordinator that finds this command. */
  env(id: string, base = this.fx.env(id)): (name: string) => string | undefined {
    const PATH = `${this.bin}:${Deno.env.get("PATH")}`;
    return (name) => name === "PATH" ? PATH : base[name];
  }

  async next(change: FakeCodex = {}): Promise<void> {
    await Deno.writeTextFile(join(this.fx.codexHome, "fake.json"), JSON.stringify(change));
  }

  async calls(): Promise<CodexCall[]> {
    try {
      const text = await Deno.readTextFile(join(this.fx.codexHome, "calls.jsonl"));
      return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }
}

/** A Neon coordinator's Antigravity records: its conversation, typed history and identity. */
import { join } from "@std/path";
import { publishAgyIdentity } from "../../hooks/lib/agy_identity.ts";
import type { DirectorOptions } from "../../src/director/run.ts";
import { DIRECTOR_TASK } from "./claude_fixture.ts";
import type { DirectorFixture } from "./director_fixture.ts";

const NEON_MODEL = "gemini-4-neon-high";

export class AgyCoordinator {
  #step = 0;
  #launchedAt = Date.now();

  constructor(readonly fx: DirectorFixture, readonly id: string) {}

  get #cli(): string {
    return join(this.fx.root, "home", ".gemini", "antigravity-cli");
  }

  get transcriptPath(): string {
    return join(this.#cli, "brain", this.id, ".system_generated", "logs", "transcript_full.jsonl");
  }

  async #row(value: Record<string, unknown>, at: number): Promise<void> {
    const row = {
      step_index: this.#step++,
      status: "DONE",
      created_at: new Date(at).toISOString(),
      ...value,
    };
    await Deno.mkdir(join(this.transcriptPath, ".."), { recursive: true });
    await Deno.writeTextFile(this.transcriptPath, JSON.stringify(row) + "\n", { append: true });
  }

  /** Josh types a message, then Neon runs a Director command. */
  async say(text: string): Promise<void> {
    const at = Date.now();
    await this.#row({
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    }, at);
    await Deno.writeTextFile(
      join(this.#cli, "history.jsonl"),
      JSON.stringify({ display: text, timestamp: at, conversationId: this.id }) + "\n",
      { append: true },
    );
    await this.#row({
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      model: NEON_MODEL,
      tool_calls: [{ name: "run_command", args: { CommandLine: DIRECTOR_TASK } }],
    }, at);
    this.#launchedAt = at;
    const published = await publishAgyIdentity(
      { conversationId: this.id, modelName: NEON_MODEL, transcriptPath: this.transcriptPath },
      { identityDir: this.#identityDir, expectedUid: (await Deno.stat(this.fx.root)).uid! },
    );
    if (!published.ok) throw new Error("The fixture identity was not published");
  }

  get #identityDir(): string {
    return join(this.fx.root, "agy-identities");
  }

  options(extra: Partial<DirectorOptions> = {}): DirectorOptions {
    const env: Record<string, string> = {
      HOME: join(this.fx.root, "home"),
      CODEX_HOME: this.fx.codexHome,
      AGY_CONVERSATION_ID: this.id,
      AGY_MODEL_NAME: NEON_MODEL,
      AGY_TRANSCRIPT_PATH: this.transcriptPath,
      TERM_SESSION_ID: "fixture",
    };
    return this.fx.options(this.id, {
      env: (name) => env[name],
      identityDir: this.#identityDir,
      readCallerAncestry: () => Promise.resolve(["bash", "deno", "bash", "agy", "tmux"]),
      // Director cannot list a Neon coordinator's native workers yet. It starts none here.
      readNativeListing: () => Promise.resolve({}),
      readAgyCallShells: () =>
        Promise.resolve([{
          launchedAt: this.#launchedAt,
          args: `/bin/bash -c ${DIRECTOR_TASK} `,
        }]),
      ...extra,
    });
  }
}

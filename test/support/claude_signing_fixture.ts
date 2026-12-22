import { dirname, join } from "@std/path";
import {
  readAuthorRoster,
  type RunningModelOptions,
} from "../../src/shared/codex_running_model.ts";

export const CLAUDE_SESSION = "claude-signing-fixture";

/** One recorded turn: a model whose command is still running, or one whose command has `ended`. */
export type Recorded = string | { ended: string };

let commands = 0;

const lines = (records: readonly Recorded[], isSidechain: boolean): string =>
  records.flatMap((record) => {
    const id = `command-${++commands}`;
    const model = typeof record === "string" ? record : record.ended;
    const use = { type: "tool_use", id, name: "Bash", input: { command: "true" } };
    const result = { type: "tool_result", tool_use_id: id };
    return [
      { type: "assistant", isSidechain, message: { model, content: [use] } },
      ...(typeof record === "string"
        ? []
        : [{ type: "user", isSidechain, message: { role: "user", content: [result] } }]),
    ];
  }).map((entry) => JSON.stringify(entry) + "\n").join("");

export const helperRecord = (home: string, name: string): string =>
  join(home, ".claude", "projects", "one", CLAUDE_SESSION, "subagents", name);

export async function writeHelper(
  home: string,
  name: string,
  records: readonly Recorded[],
): Promise<void> {
  await Deno.mkdir(dirname(helperRecord(home, name)), { recursive: true });
  await Deno.writeTextFile(helperRecord(home, name), lines(records, true));
}

/**
 * A disposable home holding one Claude Code session with these main-session records. `helpers`
 * maps a path below the session's `subagents` folder to that helper's records.
 */
export async function withClaudeSigningFixture<T>(
  main: readonly Recorded[],
  test: (options: RunningModelOptions, env: Record<string, string>) => Promise<T>,
  helpers: Readonly<Record<string, readonly Recorded[]>> = {},
): Promise<T> {
  const home = await Deno.makeTempDir({ prefix: "claude-signing-" });
  const project = join(home, ".claude", "projects", "one");
  const env: Record<string, string> = { HOME: home, CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION };
  try {
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(join(project, `${CLAUDE_SESSION}.jsonl`), lines(main, false));
    for (const [name, records] of Object.entries(helpers)) await writeHelper(home, name, records);
    return await test(
      { env: (name) => env[name], readRoster: readAuthorRoster, callWaitMs: 0 },
      env,
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

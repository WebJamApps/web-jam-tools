import { dirname, join } from "@std/path";
import {
  readAuthorRoster,
  type RunningModelOptions,
} from "../../src/shared/codex_running_model.ts";

export const CLAUDE_SESSION = "claude-signing-fixture";

/** One recorded line: a model that answered without tools, or a complete transcript entry. */
export type Recorded = string | Record<string, unknown>;

const lines = (records: readonly Recorded[], isSidechain: boolean): string =>
  records.map((record) =>
    JSON.stringify(
      typeof record === "string"
        ? { type: "assistant", isSidechain, message: { model: record, content: [] } }
        : { isSidechain, ...record },
    )
  ).join("\n") + "\n";

let calls = 0;

/**
 * A tool call by `model` with its result, recorded at `until`. A null `failed` leaves the call still
 * running.
 */
export function call(
  model: string,
  name: string,
  input: Record<string, unknown>,
  options: { at?: string; until?: string; cwd?: string; failed?: boolean | null } = {},
): Record<string, unknown>[] {
  const { at = "2026-12-21T10:00:00Z", cwd = "/work", failed = false } = options;
  const id = `call-${++calls}`;
  const use = { type: "tool_use", id, name, input };
  const result = { type: "tool_result", tool_use_id: id, is_error: failed };
  return [
    { type: "assistant", timestamp: at, cwd, message: { model, content: [use] } },
    ...(failed === null ? [] : [{
      type: "user",
      timestamp: options.until ?? at,
      message: { role: "user", content: [result] },
    }]),
  ];
}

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

import { dirname, join } from "@std/path";
import {
  readAuthorRoster,
  type RunningModelOptions,
} from "../../src/shared/codex_running_model.ts";

export const CLAUDE_SESSION = "claude-signing-fixture";

const turns = (models: readonly string[], isSidechain: boolean): string =>
  models.map((model) =>
    JSON.stringify({ type: "assistant", isSidechain, message: { model, content: [] } })
  ).join("\n") + "\n";

/**
 * A disposable home holding one Claude Code session that recorded `models`. `helpers` maps a path
 * below the session's `subagents` folder to the model that helper recorded.
 */
export async function withClaudeSigningFixture(
  models: readonly string[],
  test: (options: RunningModelOptions, env: Record<string, string>) => Promise<void>,
  helpers: Readonly<Record<string, string>> = {},
): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "claude-signing-" });
  const project = join(home, ".claude", "projects", "one");
  const env: Record<string, string> = { HOME: home, CLAUDE_CODE_SESSION_ID: CLAUDE_SESSION };
  try {
    await Deno.mkdir(project, { recursive: true });
    await Deno.writeTextFile(join(project, `${CLAUDE_SESSION}.jsonl`), turns(models, false));
    for (const [name, model] of Object.entries(helpers)) {
      const path = join(project, CLAUDE_SESSION, "subagents", name);
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeTextFile(path, turns([model], true));
    }
    await test({ env: (name) => env[name], readRoster: readAuthorRoster }, env);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

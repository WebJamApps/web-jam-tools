/**
 * scripts/prepare-worktree-settings.ts — web-jam-tools#2039
 *
 * Copies a worktree's local test settings from the repository's main development clone through the
 * shared helper in `src/shared/worktree_settings.ts`, printing one status line per file on standard
 * error and never a value from a file.
 *
 * Usage:
 *   deno run --config <web-jam-tools>/deno.json --allow-read --allow-write --allow-run=git \
 *     scripts/prepare-worktree-settings.ts --main-clone <dir> --worktree <dir> [--file <name>]...
 *
 * `--file` names a root settings file and may repeat; the default is `.env`.
 *
 * Exit status:
 *   0  local tests can run: every file was copied or is absent from both checkouts
 *   2  local tests are withheld: a stale copy or a refusal; the worktree stays usable for other work
 *   1  the command line itself was wrong
 *
 * Design: ~/Dropbox/web-jam-llms/AI_Misbehaves/draft-pr-design.md, "Local test settings in agent
 * worktrees" and "When local tests can run".
 */
import { prepareWorktreeSettings, statusLine } from "../src/shared/worktree_settings.ts";

const USAGE =
  "Usage: prepare-worktree-settings.ts --main-clone <dir> --worktree <dir> [--file <name>]...";

export function parseArgs(
  args: string[],
): { mainClone: string; worktree: string; files: string[] } | string {
  let mainClone = "";
  let worktree = "";
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag !== "--main-clone" && flag !== "--worktree" && flag !== "--file") {
      return `unknown argument '${flag}'`;
    }
    if (value === undefined || value === "" || value.startsWith("-")) {
      return `${flag} requires a value`;
    }
    if (flag === "--main-clone") mainClone = value;
    else if (flag === "--worktree") worktree = value;
    else files.push(value);
    i++;
  }
  if (!mainClone || !worktree) return "--main-clone and --worktree are both required";
  return { mainClone, worktree, files };
}

if (import.meta.main) {
  const parsed = parseArgs(Deno.args);
  if (typeof parsed === "string") {
    console.error(`prepare-worktree-settings: ${parsed}`);
    console.error(USAGE);
    Deno.exit(1);
  }
  let report;
  try {
    report = await prepareWorktreeSettings(parsed);
  } catch (error) {
    console.error(`prepare-worktree-settings: ${error instanceof Error ? error.message : error}`);
    console.error(USAGE);
    Deno.exit(1);
  }
  for (const result of report.results) console.error(statusLine(result));
  Deno.exit(report.testsCanRun ? 0 : 2);
}

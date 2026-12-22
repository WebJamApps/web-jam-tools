import { isAbsolute } from "@std/path";
import { checkWorktrees } from "../src/fix-pr/check_worktrees.ts";

const usage =
  "Usage: fix-pr:check-worktrees --repo-dir <absolute path> --branch <head> --pr <number>";

function parse(args: string[]) {
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (
      !["--repo-dir", "--branch", "--pr"].includes(key) || values.has(key) ||
      !value || value.startsWith("--") || value.includes("\0")
    ) throw new Error(usage);
    values.set(key, value);
  }
  const repoDir = values.get("--repo-dir"),
    branch = values.get("--branch"),
    raw = values.get("--pr");
  if (
    !repoDir || !isAbsolute(repoDir) || !branch || branch.startsWith("-") ||
    !raw || !/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))
  ) throw new Error(usage);
  return { repoDir, branch, pr: Number(raw) };
}

export function main(args: string[], report = (line: string) => console.error(line)): number {
  try {
    checkWorktrees(parse(args), report);
    return 0;
  } catch (error) {
    report(error instanceof Error ? error.message : "Worktree check failed");
    return 1;
  }
}

if (import.meta.main) Deno.exit(main(Deno.args));

import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { verifyRepairCheckout } from "../../src/director/repair_checkout.ts";
import type { DirectorOptions } from "../../src/director/run.ts";

/** Simulate an idle editor without relying on host process visibility.
 * Reverify the real checkout and its saved digest on each inspection. */
export function idleRepairCheckout(repo: string, number: number, head: string) {
  return async (path: string, digest: string, director: DirectorOptions) => {
    assertEquals(path, `/tmp/fix-pr-${number}`);
    assertEquals(await verifyRepairCheckout(repo, number, path, head, director), digest);
    return head;
  };
}

export async function runRealGit(cwd: string, args: string[]): Promise<string> {
  const result = await new Deno.Command("git", {
    cwd,
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  assert(result.success, `git ${args.join(" ")} failed`);
  return new TextDecoder().decode(result.stdout).trim();
}

export async function initRealRepairFixtureRepo(home: string, repo: string): Promise<string> {
  const repoName = repo.split("/")[1];
  assert(repoName, `expected owner/repo, got ${repo}`);
  const repoPath = join(home, "WebJamApps", repoName);
  await Deno.mkdir(repoPath, { recursive: true });
  await runRealGit(repoPath, ["init", "-b", "dev"]);
  await runRealGit(repoPath, ["config", "core.hooksPath", "/dev/null"]);
  await runRealGit(repoPath, ["config", "commit.gpgsign", "false"]);
  await runRealGit(repoPath, ["config", "user.name", "Fixture"]);
  await runRealGit(repoPath, ["config", "user.email", "fixture@example.invalid"]);
  const origin = `https://github.com/${repo}.git`;
  await runRealGit(repoPath, ["remote", "add", "origin", origin]);
  // A more specific fixture rule keeps host URL rewrites from changing its origin.
  await runRealGit(repoPath, ["config", `url.${origin}.insteadOf`, origin]);
  assertEquals(await runRealGit(repoPath, ["remote", "get-url", "origin"]), origin);
  return repoPath;
}

import { assertEquals, assertMatch, assertRejects } from "@std/assert";
import { verifiedPrCheckout } from "../src/director/agy_pr_guard.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("PR checkout verification requires an isolated clean checkout at the expected origin and head", async () => {
  const previousGlobal = Deno.env.get("GIT_CONFIG_GLOBAL");
  const previousNoSystem = Deno.env.get("GIT_CONFIG_NOSYSTEM");
  Deno.env.set("GIT_CONFIG_GLOBAL", "/dev/null");
  Deno.env.set("GIT_CONFIG_NOSYSTEM", "1");
  try {
    await withDirectorFixture(async ({ root }) => {
      const repo = `${root}/repo`, worktree = `${root}/checkout`;
      await Deno.mkdir(repo);
      async function git(cwd: string, ...args: string[]): Promise<string> {
        const result = await new Deno.Command("git", {
          args: ["-c", "core.hooksPath=/dev/null", ...args],
          cwd,
          stdout: "piped",
          stderr: "piped",
          stdin: "null",
        }).output();
        if (!result.success) throw new Error("Fixture git command failed");
        return new TextDecoder().decode(result.stdout).trim();
      }
      await git(repo, "init");
      await Deno.writeTextFile(`${repo}/file`, "fixture\n");
      await git(repo, "add", "file");
      await git(
        repo,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "fixture",
      );
      await git(repo, "remote", "add", "origin", "https://github.com/owner/repo.git");
      const head = await git(repo, "rev-parse", "HEAD");
      await git(repo, "worktree", "add", "--detach", worktree, head);
      const digest = await verifiedPrCheckout("owner/repo", worktree, head);
      assertMatch(digest, /^[0-9a-f]{64}$/);
      assertEquals(await verifiedPrCheckout("owner/repo", worktree, head), digest);
      await assertRejects(() => verifiedPrCheckout("owner/repo", repo, head));
      await assertRejects(() => verifiedPrCheckout("other/repo", worktree, head));
      await assertRejects(() => verifiedPrCheckout("owner/repo", worktree, "a".repeat(40)));
      await Deno.writeTextFile(`${worktree}/file`, "changed\n");
      await assertRejects(() => verifiedPrCheckout("owner/repo", worktree, head));
    });
  } finally {
    if (previousGlobal === undefined) Deno.env.delete("GIT_CONFIG_GLOBAL");
    else Deno.env.set("GIT_CONFIG_GLOBAL", previousGlobal);
    if (previousNoSystem === undefined) Deno.env.delete("GIT_CONFIG_NOSYSTEM");
    else Deno.env.set("GIT_CONFIG_NOSYSTEM", previousNoSystem);
  }
});

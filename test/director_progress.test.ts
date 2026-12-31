import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { join } from "@std/path";
import { worktreeFingerprint } from "../src/director/progress.ts";

Deno.test("worktree evidence detects tracked and untracked changes without recording their contents", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-progress-" });
  const git = (args: string[]) =>
    new Deno.Command("git", { args, cwd: root, stdout: "null", stderr: "null" }).output();
  try {
    assert((await git(["init", "-b", "dev"])).success);
    assert((await git(["config", "user.name", "Test"])).success);
    assert((await git(["config", "user.email", "test@example.com"])).success);
    await Deno.writeTextFile(join(root, "tracked"), "first\n");
    assert((await git(["add", "tracked"])).success);
    assert((await git(["commit", "-m", "fixture"])).success);
    // Force stale index stat data without changing the tracked file's content.
    const oldTime = new Date("2001-01-01T00:00:00Z");
    await Deno.utime(join(root, "tracked"), oldTime, oldTime);
    const index = await Deno.readFile(join(root, ".git", "index"));
    const clean = await worktreeFingerprint(root);
    assertEquals(await Deno.readFile(join(root, ".git", "index")), index);
    assertEquals(await worktreeFingerprint(root), clean);
    assertEquals(await Deno.readFile(join(root, ".git", "index")), index);
    await Deno.writeTextFile(join(root, "tracked"), "changed\n");
    const tracked = await worktreeFingerprint(root);
    assertNotEquals(tracked, clean);
    await Deno.writeTextFile(join(root, "untracked"), "first\n");
    const untracked = await worktreeFingerprint(root);
    await Deno.writeTextFile(join(root, "untracked"), "second\n");
    assertNotEquals(await worktreeFingerprint(root), untracked);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

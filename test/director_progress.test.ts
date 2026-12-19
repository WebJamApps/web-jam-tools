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
    const clean = await worktreeFingerprint(root);
    assertEquals(await worktreeFingerprint(root), clean);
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

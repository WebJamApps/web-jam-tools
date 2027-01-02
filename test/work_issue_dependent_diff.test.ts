import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { sameChildChanges } from "../src/work-issue/dependent_diff.ts";

Deno.test("child-only comparison survives upstream movement and a squash, but rejects extra changes", async () => {
  const dir = await Deno.makeTempDir({ prefix: "dependent-diff-" });
  const git = async (...args: string[]) => {
    const result = await new Deno.Command("git", {
      cwd: dir,
      args,
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!result.success) throw new Error("Disposable Git command failed");
    return new TextDecoder().decode(result.stdout).trim();
  };
  try {
    await git("init", "-b", "dev");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.invalid");
    await Deno.writeTextFile(join(dir, "base.txt"), "base\n");
    await git("add", "base.txt");
    await git("commit", "-m", "base");
    await git("switch", "-c", "parent");
    await Deno.writeTextFile(join(dir, "parent.txt"), "one\n");
    await git("add", "parent.txt");
    await git("commit", "-m", "parent");
    const originalBase = await git("rev-parse", "HEAD");
    await git("switch", "-c", "child");
    await Deno.writeTextFile(join(dir, "child.txt"), "dependent\n");
    await git("add", "child.txt");
    await git("commit", "-m", "child");
    const originalHead = await git("rev-parse", "HEAD");
    await git("switch", "parent");
    await Deno.writeTextFile(join(dir, "parent.txt"), "one\ntwo\n");
    await git("commit", "-am", "advance parent");
    const movedBase = await git("rev-parse", "HEAD");
    await git("switch", "child");
    await git("merge", "--no-ff", "parent", "-m", "refresh child");
    const refreshed = await git("rev-parse", "HEAD");
    assertEquals(
      await sameChildChanges(dir, originalBase, originalHead, movedBase, refreshed),
      true,
    );
    await Deno.writeTextFile(join(dir, "extra.txt"), "unrelated\n");
    await git("add", "extra.txt");
    await git("commit", "-m", "extra");
    assertEquals(
      await sameChildChanges(
        dir,
        originalBase,
        originalHead,
        movedBase,
        await git("rev-parse", "HEAD"),
      ),
      false,
    );
    await git("switch", "dev");
    await git("merge", "--squash", "parent");
    await git("commit", "-m", "squash parent");
    const squashed = await git("rev-parse", "HEAD");
    await git("switch", "-c", "reconstructed");
    await git("cherry-pick", originalHead);
    const reconstructed = await git("rev-parse", "HEAD");
    assertEquals(
      await sameChildChanges(dir, originalBase, originalHead, squashed, reconstructed),
      true,
    );
    await assertRejects(
      () => sameChildChanges(dir, originalBase, originalHead, squashed, originalHead),
      Error,
      "could not be verified",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

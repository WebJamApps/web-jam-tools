import { join } from "@std/path";

/** Install real alert scripts into an isolated test home for installer preflight. */
export async function installAlertFixture(repo: string, home: string): Promise<void> {
  const destination = join(home, ".claude/hooks");
  await Deno.mkdir(destination, { recursive: true });
  for (
    const [directory, name] of [
      ["hooks", "codex-permission-alert.sh"],
      ["scripts", "agent-alert.sh"],
    ]
  ) {
    const source = join(repo, directory, name);
    const target = join(destination, name);
    try {
      const info = await Deno.lstat(target);
      if (info.isSymlink) {
        if (await Deno.realPath(target) === await Deno.realPath(source)) continue;
        await Deno.remove(target);
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    await Deno.copyFile(source, target);
    await Deno.chmod(target, 0o755);
  }
}

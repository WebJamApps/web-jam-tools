// web-jam-tools#2475: when work was done, read from a real file and from a log that Git wrote.
import { assertEquals, assertThrows } from "@std/assert";
import { commitTimes, fileState, inCheckout, physicalPath } from "../src/shared/work_times.ts";

async function inFolder(test: (root: string) => Promise<void>): Promise<void> {
  const root = await Deno.realPath(await Deno.makeTempDir());
  try {
    await test(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("a path is followed the way a program opens it", () =>
  inFolder(async (root) => {
    await Deno.mkdir(`${root}/real/inner`, { recursive: true });
    await Deno.mkdir(`${root}/w`);
    await Deno.symlink(`${root}/real/inner`, `${root}/w/link`);
    for (
      const [from, path, found] of [
        ["w", "link", "real/inner"],
        ["w", "link/..", "real"],
        ["w/link", "..", "real"],
        ["w", "link/../new.md", "real/new.md"],
        ["w", `${root}/w/link/new.md`, "real/inner/new.md"],
        ["w", "./a/../b", "w/b"],
      ]
    ) assertEquals(physicalPath(`${root}/${from}`, path), `${root}/${found}`, path);
  }));

Deno.test("a file tells when its text changed, and when it was touched after that", () =>
  inFolder(async (root) => {
    const file = `${root}/a.md`, before = Date.now();
    await Deno.writeTextFile(file, "text");
    const { text, written, touched } = fileState(file)!;
    assertEquals(text, "text");
    // The kernel's clock can be a tick behind, which is what the range allows for.
    assertEquals(written.to >= before && written.from <= Date.now(), true);
    assertEquals(touched, undefined);
    // An older time given to the file hides the change, and the second time gives it away.
    await Deno.utime(file, new Date(1000), new Date(1000));
    const aged = fileState(file)!;
    assertEquals(aged.written.from, 1000);
    assertEquals(aged.touched!.to >= before && aged.touched!.from <= Date.now(), true);
    assertEquals(fileState(`${root}/missing.md`), undefined);
  }));

Deno.test("a checkout tells when each of its own commits was made", () =>
  inFolder(async (root) => {
    const git = async (seconds: number, ...args: string[]) => {
      const { success, stderr } = await new Deno.Command("git", {
        args: [
          "-c",
          "user.name=T",
          "-c",
          "user.email=t@example.com",
          "-C",
          `${root}/main`,
          ...args,
        ],
        env: { GIT_COMMITTER_DATE: `@${seconds} +0200`, GIT_CONFIG_GLOBAL: "/dev/null" },
      }).output();
      assertEquals(success, true, new TextDecoder().decode(stderr));
    };
    const seconds = (dir: string) => commitTimes(dir).map(({ from }) => from / 1000);
    await Deno.mkdir(`${root}/main/src`, { recursive: true });
    await git(100, "init", "-q");
    assertEquals(seconds(`${root}/main`), []);
    await git(100, "commit", "-qm", "first", "--allow-empty");
    await git(200, "commit", "-q", "--amend", "--allow-empty", "-m", "commit: again");
    await Deno.writeTextFile(`${root}/main/src/a.ts`, "");
    await git(300, "add", "-A");
    await git(300, "commit", "--dry-run");
    await git(400, "checkout", "-qb", "commit");
    await git(500, "reset", "-q", "--soft", "HEAD");
    await git(600, "worktree", "add", "-q", `${root}/tree`, "-b", "tree");
    await git(700, "-C", `${root}/tree`, "commit", "-qm", "own", "--allow-empty");
    assertEquals(seconds(`${root}/main/src`), [100, 200]);
    assertEquals(seconds(`${root}/tree`), [700]);
    assertEquals(seconds(root), []);
    // Commits that left no time are not the same as no commits.
    await Deno.remove(`${root}/main/.git/logs`, { recursive: true });
    for (const dir of ["main", "tree"]) {
      await Deno.remove(`${root}/main/.git/worktrees/tree/logs`, { recursive: true }).catch(
        () => {},
      );
      assertThrows(() => commitTimes(`${root}/${dir}`), Error, "keeps no log");
    }
    assertEquals(inCheckout(`${root}/main/src/a.ts`, `${root}/main`), true);
    assertEquals(inCheckout(`${root}/tree/a.ts`, `${root}/main`), false);
  }));

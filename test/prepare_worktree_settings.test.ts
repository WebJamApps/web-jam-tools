/**
 * test/prepare_worktree_settings.test.ts — web-jam-tools#2039
 *
 * The shared local-settings helper, against temporary repositories with a main clone and one
 * linked worktree. Covers the cases in ~/Dropbox/web-jam-llms/AI_Misbehaves/draft-pr-design.md,
 * "Local test settings in agent worktrees" and "When local tests can run". Every value below is a
 * made-up fixture setting.
 */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import {
  type GitRunner,
  prepareWorktreeSettings,
  runGit,
  type SettingsReport,
  statusLine,
} from "../src/shared/worktree_settings.ts";

const CLI = path.fromFileUrl(new URL("../scripts/prepare-worktree-settings.ts", import.meta.url));
const CONFIG = path.fromFileUrl(new URL("../deno.json", import.meta.url));
const SETTINGS = ".env";
const TEST_SETTINGS = ".env.test";
const BLUE = "EXAMPLE_COLOR=blue\n";
const GREEN = "EXAMPLE_COLOR=green\n";
const decoder = new TextDecoder();
// Permission tests mean nothing for root, which reads and writes past mode bits.
const isRoot =
  decoder.decode((await new Deno.Command("id", { args: ["-u"] }).output()).stdout).trim() === "0";

interface Fixture {
  root: string;
  main: string;
  worktree: string;
  git: (cwd: string, ...args: string[]) => Promise<string>;
}

/** A main clone on `dev` with one linked worktree on `feat`; `ignore` is the committed .gitignore. */
async function withFixture(
  fn: (f: Fixture) => Promise<void>,
  ignore = `${SETTINGS}\n${TEST_SETTINGS}\n`,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "worktree settings " });
  const main = path.join(root, "main");
  const worktree = path.join(root, "feat");
  const git = async (cwd: string, ...args: string[]) => {
    const output = await new Deno.Command("git", {
      args: ["-c", "core.hooksPath=/dev/null", ...args],
      cwd,
      env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).output();
    assertEquals(output.code, 0, decoder.decode(output.stderr));
    return decoder.decode(output.stdout).trim();
  };
  try {
    await Deno.mkdir(main);
    await git(main, "init", "-q", "-b", "dev");
    await git(main, "config", "user.name", "Settings Fixture");
    await git(main, "config", "user.email", "settings@example.invalid");
    await Deno.writeTextFile(path.join(main, ".gitignore"), ignore);
    await git(main, "add", ".gitignore");
    await git(main, "commit", "-q", "-m", "base");
    await git(main, "worktree", "add", "-q", "-b", "feat", worktree);
    await fn({ root, main, worktree, git });
  } finally {
    await Deno.chmod(root, 0o700).catch(() => {});
    for await (const entry of Deno.readDir(root)) {
      await Deno.chmod(path.join(root, entry.name), 0o700).catch(() => {});
    }
    await Deno.remove(root, { recursive: true });
  }
}

async function readOrNull(filename: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(filename);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

async function modeOf(filename: string): Promise<number> {
  return ((await Deno.lstat(filename)).mode ?? 0) & 0o777;
}

function only(report: SettingsReport) {
  assertEquals(report.results.length, 1);
  return report.results[0];
}

/** A Git runner recording each temporary folder the helper asks Git to list before writing. */
function recordTemporaryChecks(): { git: GitRunner; folders: string[] } {
  const folders: string[] = [];
  const git: GitRunner = (cwd, args) => {
    if (args[0] === "ls-files" && args.includes("--others") && args.at(-1)?.includes(".tmp-")) {
      folders.push(args.at(-1) as string);
    }
    return runGit(cwd, args);
  };
  return { git, folders };
}

/**
 * The run's one temporary folder is gone afterwards; recreated holding settings, its copy stays out
 * of ordinary staging and out of the untracked listing with no ignore rule applied, and even an
 * explicit forced `git add` leaves the index without it.
 */
async function assertTemporaryCopyOutOfStaging(f: Fixture, folders: string[]): Promise<void> {
  assertEquals(folders.length, 1);
  const [folder] = folders;
  await assertRejects(() => Deno.lstat(path.join(f.worktree, folder)), Deno.errors.NotFound);
  const relative = `${folder}/.git/${SETTINGS}`;
  await Deno.mkdir(path.join(f.worktree, folder, ".git"), { recursive: true, mode: 0o700 });
  await Deno.writeTextFile(path.join(f.worktree, relative), BLUE, { mode: 0o600 });
  assertEquals(await f.git(f.worktree, "status", "--porcelain", "--untracked-files=all"), "");
  assertEquals(await f.git(f.worktree, "add", "--all", "--dry-run"), "");
  assertEquals(await f.git(f.worktree, "ls-files", "--others", "--", folder), "");
  await f.git(f.worktree, "add", "--force", "--", relative);
  assertEquals(await f.git(f.worktree, "ls-files", "--cached", "--", folder), "");
  await Deno.remove(path.join(f.worktree, folder), { recursive: true });
}

/** Status lines must name the outcome without disclosing any fixture value. */
function assertNoValues(text: string): void {
  for (const value of ["EXAMPLE_COLOR", "blue", "green"]) {
    assert(!text.includes(value), `status disclosed a value: ${text}`);
  }
}

/**
 * The workflow step: run the helper's command line, then a harmless test command that records it
 * ran, only when the helper says local tests can run.
 */
async function prepareThenTest(f: Fixture, ...files: string[]) {
  const output = await new Deno.Command("deno", {
    args: [
      "run",
      "--quiet",
      "--config",
      CONFIG,
      "--allow-read",
      `--allow-write=${f.worktree}`,
      "--allow-run=git",
      CLI,
      "--main-clone",
      f.main,
      "--worktree",
      f.worktree,
      ...files.flatMap((file) => ["--file", file]),
    ],
    stdin: "null",
  }).output();
  const marker = path.join(f.root, "tests-ran");
  await Deno.remove(marker).catch(() => {});
  if (output.code === 0) await Deno.writeTextFile(marker, "ran\n");
  const stderr = decoder.decode(output.stderr);
  assertNoValues(stderr);
  return { code: output.code, stderr, testsRan: (await readOrNull(marker)) !== null };
}

Deno.test("an ignored regular source is copied with mode 600 and stays out of ordinary staging", async () => {
  await withFixture(async (f) => {
    await Deno.writeTextFile(path.join(f.main, SETTINGS), BLUE);
    const recorder = recordTemporaryChecks();
    const report = await prepareWorktreeSettings({
      mainClone: f.main,
      worktree: f.worktree,
      git: recorder.git,
    });
    assertEquals(only(report), { file: SETTINGS, outcome: "copied" });
    assert(report.testsCanRun);
    const copy = path.join(f.worktree, SETTINGS);
    assertEquals(await Deno.readTextFile(copy), BLUE);
    assertEquals(await modeOf(copy), 0o600);
    assertEquals(await f.git(f.worktree, "status", "--porcelain"), "");
    assertEquals(await f.git(f.worktree, "add", "--all", "--dry-run"), "");
    assertEquals(await f.git(f.worktree, "ls-files", "--others", "--exclude-standard"), "");
    await assertTemporaryCopyOutOfStaging(f, recorder.folders);
    const line = statusLine(only(report));
    assertStringIncludes(line, `${SETTINGS}: copied`);
    assertNoValues(line);
  });
});

Deno.test("an existing copy with stale values is replaced by the current main file, and tests run", async () => {
  await withFixture(async (f) => {
    const copy = path.join(f.worktree, SETTINGS);
    await Deno.writeTextFile(copy, BLUE, { mode: 0o644 });
    await Deno.chmod(copy, 0o644);
    await Deno.writeTextFile(path.join(f.main, SETTINGS), GREEN);
    const result = await prepareThenTest(f);
    assertEquals(result.code, 0, result.stderr);
    assert(result.testsRan);
    assertStringIncludes(result.stderr, `${SETTINGS}: copied`);
    assertEquals(await Deno.readTextFile(copy), GREEN);
    assertEquals(await modeOf(copy), 0o600);
    // Removals reach the worktree too: the copy always mirrors the current main file.
    await Deno.writeTextFile(path.join(f.main, SETTINGS), "");
    assertEquals((await prepareThenTest(f)).code, 0);
    assertEquals(await Deno.readTextFile(copy), "");
  });
});

Deno.test("absent from both checkouts reports absent and tests run", async () => {
  await withFixture(async (f) => {
    const result = await prepareThenTest(f, SETTINGS, TEST_SETTINGS);
    assertEquals(result.code, 0, result.stderr);
    assert(result.testsRan);
    assertStringIncludes(result.stderr, `${SETTINGS}: absent`);
    assertStringIncludes(result.stderr, `${TEST_SETTINGS}: absent`);
    assertEquals(await readOrNull(path.join(f.worktree, SETTINGS)), null);
  });
});

Deno.test("a worktree-only copy is reported stale, kept, and withholds tests", async () => {
  await withFixture(async (f) => {
    const copy = path.join(f.worktree, SETTINGS);
    await Deno.writeTextFile(copy, BLUE);
    const result = await prepareThenTest(f);
    assertEquals(result.code, 2);
    assert(!result.testsRan);
    assertStringIncludes(result.stderr, `${SETTINGS}: stale copy`);
    assertStringIncludes(result.stderr, "local tests are withheld");
    assertEquals(await Deno.readTextFile(copy), BLUE);
    // The worktree stays available for non-test work.
    assertEquals(await f.git(f.worktree, "symbolic-ref", "--short", "HEAD"), "feat");
  });
});

Deno.test("a tracked destination refuses and keeps the destination as it was", async () => {
  await withFixture(async (f) => {
    const copy = path.join(f.worktree, SETTINGS);
    await Deno.writeTextFile(copy, BLUE);
    await f.git(f.worktree, "add", "--force", SETTINGS);
    await Deno.writeTextFile(path.join(f.main, SETTINGS), GREEN);
    const result = await prepareThenTest(f);
    assertEquals(result.code, 2);
    assert(!result.testsRan);
    assertStringIncludes(result.stderr, `${SETTINGS} has an index entry in the worktree`);
    assertEquals(await Deno.readTextFile(copy), BLUE);
  });
});

Deno.test("a tracked source in the main clone refuses the copy", async () => {
  await withFixture(async (f) => {
    await Deno.writeTextFile(path.join(f.main, SETTINGS), BLUE);
    await f.git(f.main, "add", "--force", SETTINGS);
    const report = await prepareWorktreeSettings({ mainClone: f.main, worktree: f.worktree });
    assertEquals(only(report).outcome, "refused");
    assertStringIncludes(only(report).reason ?? "", "index entry in the main clone");
    assertEquals(await readOrNull(path.join(f.worktree, SETTINGS)), null);
  });
});

Deno.test("a rule anchored to the root refreshes the copy, and both paths stay out of staging", async () => {
  await withFixture(async (f) => {
    const copy = path.join(f.worktree, SETTINGS);
    await Deno.writeTextFile(copy, BLUE);
    await Deno.writeTextFile(path.join(f.main, SETTINGS), GREEN);
    const recorder = recordTemporaryChecks();
    const report = await prepareWorktreeSettings({
      mainClone: f.main,
      worktree: f.worktree,
      git: recorder.git,
    });
    assertEquals(only(report), { file: SETTINGS, outcome: "copied" });
    assert(report.testsCanRun);
    assertEquals(await Deno.readTextFile(copy), GREEN);
    assertEquals(await modeOf(copy), 0o600);
    assertEquals(await f.git(f.worktree, "status", "--porcelain", "--untracked-files=all"), "");
    assertEquals(await f.git(f.worktree, "add", "--all", "--dry-run"), "");
    await assertTemporaryCopyOutOfStaging(f, recorder.folders);
  }, `/${SETTINGS}\n${TEST_SETTINGS}\n`);
});

Deno.test("a temporary copy Git would list refuses before any settings are written", async () => {
  await withFixture(async (f) => {
    const copy = path.join(f.worktree, SETTINGS);
    await Deno.writeTextFile(copy, BLUE);
    await Deno.writeTextFile(path.join(f.main, SETTINGS), GREEN);
    const listsTemporary: GitRunner = (cwd, args) =>
      args[0] === "ls-files" && args.includes("--others")
        ? Promise.resolve({ code: 0, stdout: `${args.at(-1)}\0` })
        : runGit(cwd, args);
    const report = await prepareWorktreeSettings({
      mainClone: f.main,
      worktree: f.worktree,
      git: listsTemporary,
    });
    const result = only(report);
    assertEquals(result.outcome, "refused");
    assertStringIncludes(
      result.reason ?? "",
      `Git could not confirm the temporary copy of ${SETTINGS} is outside ordinary staging`,
    );
    assert(!report.testsCanRun);
    assertEquals(await Deno.readTextFile(copy), BLUE);
    const leftovers = [...Deno.readDirSync(f.worktree)].filter((e) => e.name.includes(".tmp-"));
    assertEquals(leftovers, []);
  });
});

Deno.test("a missing ignore rule refuses, and a retry after the repair copies and runs tests", async () => {
  await withFixture(async (f) => {
    await Deno.writeTextFile(path.join(f.main, SETTINGS), BLUE);
    const refused = await prepareThenTest(f);
    assertEquals(refused.code, 2);
    assert(!refused.testsRan);
    assertStringIncludes(refused.stderr, `${SETTINGS} is not ignored by Git in the main clone`);
    assertEquals(await readOrNull(path.join(f.worktree, SETTINGS)), null);

    // The repair: an ignore rule in the shared exclude file covers both checkouts.
    const exclude = path.join(f.main, ".git", "info", "exclude");
    await Deno.writeTextFile(exclude, `${SETTINGS}\n`, { append: true });
    const retried = await prepareThenTest(f);
    assertEquals(retried.code, 0, retried.stderr);
    assert(retried.testsRan);
    assertEquals(await Deno.readTextFile(path.join(f.worktree, SETTINGS)), BLUE);
  }, `${TEST_SETTINGS}\n`);
});

Deno.test("a symbolic link on either side refuses the copy", async () => {
  await withFixture(async (f) => {
    const target = path.join(f.root, "elsewhere");
    await Deno.writeTextFile(target, BLUE);
    await Deno.symlink(target, path.join(f.main, SETTINGS));
    const fromLink = only(
      await prepareWorktreeSettings({ mainClone: f.main, worktree: f.worktree }),
    );
    assertEquals(fromLink.outcome, "refused");
    assertStringIncludes(fromLink.reason ?? "", `main clone's ${SETTINGS} is a symbolic link`);
    assertEquals(await readOrNull(path.join(f.worktree, SETTINGS)), null);

    await Deno.remove(path.join(f.main, SETTINGS));
    await Deno.writeTextFile(path.join(f.main, SETTINGS), GREEN);
    await Deno.symlink(target, path.join(f.worktree, SETTINGS));
    const toLink = only(await prepareWorktreeSettings({ mainClone: f.main, worktree: f.worktree }));
    assertEquals(toLink.outcome, "refused");
    assertStringIncludes(toLink.reason ?? "", `worktree's ${SETTINGS} is a symbolic link`);
    assertEquals(await Deno.readTextFile(target), BLUE, "the link's target must not be written");
    assert((await Deno.lstat(path.join(f.worktree, SETTINGS))).isSymlink);
  });
});

Deno.test("a destination that is not a regular file refuses the copy", async () => {
  await withFixture(async (f) => {
    await Deno.writeTextFile(path.join(f.main, SETTINGS), BLUE);
    await Deno.mkdir(path.join(f.worktree, SETTINGS));
    const result = only(await prepareWorktreeSettings({ mainClone: f.main, worktree: f.worktree }));
    assertEquals(result.outcome, "refused");
    assertStringIncludes(result.reason ?? "", "is not a regular file");
  });
});

Deno.test({
  name: "an unreadable source refuses and keeps the earlier copy",
  ignore: isRoot,
  fn: async () => {
    await withFixture(async (f) => {
      const copy = path.join(f.worktree, SETTINGS);
      await Deno.writeTextFile(copy, BLUE);
      const source = path.join(f.main, SETTINGS);
      await Deno.writeTextFile(source, GREEN);
      await Deno.chmod(source, 0o000);
      try {
        const result = await prepareThenTest(f);
        assertEquals(result.code, 2);
        assert(!result.testsRan);
        assertStringIncludes(result.stderr, `main clone's ${SETTINGS} could not be read`);
        assertEquals(await Deno.readTextFile(copy), BLUE);
      } finally {
        await Deno.chmod(source, 0o600);
      }
    });
  },
});

Deno.test("a failed ignore check refuses the copy", async () => {
  await withFixture(async (f) => {
    await Deno.writeTextFile(path.join(f.main, SETTINGS), BLUE);
    const failingCheck: GitRunner = (cwd, args) =>
      args[0] === "check-ignore" ? Promise.resolve({ code: 128, stdout: "" }) : runGit(cwd, args);
    const result = only(
      await prepareWorktreeSettings({ mainClone: f.main, worktree: f.worktree, git: failingCheck }),
    );
    assertEquals(result.outcome, "refused");
    assertStringIncludes(result.reason ?? "", `Git could not confirm ${SETTINGS} is ignored`);
    assertEquals(await readOrNull(path.join(f.worktree, SETTINGS)), null);
  });
});

Deno.test({
  name: "a failed write refuses and keeps the earlier copy",
  ignore: isRoot,
  fn: async () => {
    await withFixture(async (f) => {
      const copy = path.join(f.worktree, SETTINGS);
      await Deno.writeTextFile(copy, BLUE);
      await Deno.writeTextFile(path.join(f.main, SETTINGS), GREEN);
      await Deno.chmod(f.worktree, 0o555);
      try {
        const result = await prepareThenTest(f);
        assertEquals(result.code, 2);
        assert(!result.testsRan);
        assertStringIncludes(result.stderr, "could not be written with mode 600");
      } finally {
        await Deno.chmod(f.worktree, 0o755);
      }
      assertEquals(await Deno.readTextFile(copy), BLUE);
      const leftovers = [...Deno.readDirSync(f.worktree)].filter((e) => e.name.includes(".tmp-"));
      assertEquals(leftovers, []);
    });
  },
});

Deno.test("only distinct registered checkouts of one repository are accepted", async () => {
  await withFixture(async (f) => {
    await Deno.writeTextFile(path.join(f.main, SETTINGS), BLUE);
    const other = path.join(f.root, "other");
    await Deno.mkdir(other);
    await f.git(other, "init", "-q");
    const subfolder = path.join(f.worktree, "sub");
    await Deno.mkdir(subfolder);
    const cases: Array<[string, string]> = [
      [f.main, "are the same folder"],
      [other, "not checkouts of the same repository"],
      [subfolder, "is the root of a checkout"],
      [path.join(f.root, "missing"), "is the root of a checkout"],
    ];
    for (const [worktree, reason] of cases) {
      const result = only(await prepareWorktreeSettings({ mainClone: f.main, worktree }));
      assertEquals(result.outcome, "refused", worktree);
      assertStringIncludes(result.reason ?? "", reason);
    }
    assertEquals(await readOrNull(path.join(other, SETTINGS)), null);
  });
});

Deno.test("named-branch setup's second file is prepared alongside the first", async () => {
  await withFixture(async (f) => {
    await Deno.writeTextFile(path.join(f.main, SETTINGS), BLUE);
    await Deno.writeTextFile(path.join(f.main, TEST_SETTINGS), GREEN);
    const report = await prepareWorktreeSettings({
      mainClone: f.main,
      worktree: f.worktree,
      files: [SETTINGS, TEST_SETTINGS],
    });
    assertEquals(report.results.map((r) => r.outcome), ["copied", "copied"]);
    assertEquals(await Deno.readTextFile(path.join(f.worktree, TEST_SETTINGS)), GREEN);
    assertEquals(await modeOf(path.join(f.worktree, TEST_SETTINGS)), 0o600);
  });
});

Deno.test("filenames with a path part or pattern characters are refused outright", async () => {
  await withFixture(async (f) => {
    for (const file of ["../escape", "dir/.env", "*.env", "", ".."]) {
      await assertRejects(
        () => prepareWorktreeSettings({ mainClone: f.main, worktree: f.worktree, files: [file] }),
        Error,
        "plain root filenames",
      );
    }
  });
});

Deno.test("the command line refuses missing or unknown arguments", async () => {
  for (
    const args of [
      [],
      ["--main-clone", "/tmp"],
      ["--main-clone", "/tmp", "--worktree"],
      ["--main-clone", "/tmp", "--worktree", "--file", SETTINGS],
      ["--bogus", "x"],
    ]
  ) {
    const output = await new Deno.Command("deno", {
      args: ["run", "--quiet", "--config", CONFIG, "--allow-read", "--allow-run=git", CLI, ...args],
      stdin: "null",
    }).output();
    assertEquals(output.code, 1, args.join(" "));
    assertStringIncludes(decoder.decode(output.stderr), "Usage:");
  }
});

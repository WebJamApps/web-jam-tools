import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { main } from "../scripts/fix-pr-check-worktrees.ts";
import { checkWorktrees } from "../src/fix-pr/check_worktrees.ts";

const pr = 1502;
const fixBranch = "fix-pr/1502";

// Include the administrative records, refs, indexes and working files in every comparison.
function snapshot(root: string) {
  const files = new Map<string, string | Uint8Array>();
  function visit(dir: string) {
    for (const entry of Deno.readDirSync(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory) {
        files.set(path, "directory");
        visit(path);
      } else if (entry.isSymlink) {
        files.set(path, Deno.readLinkSync(path));
      } else {
        files.set(path, Deno.readFileSync(path));
        if (entry.name === "index") {
          files.set(path + ":mtime", String(Deno.statSync(path).mtime?.getTime()));
        }
      }
    }
  }
  visit(root);
  return files;
}

function fixture() {
  const tempDir = Deno.makeTempDirSync();
  const repoDir = join(tempDir, "main");
  const sibling = join(tempDir, "a b\ncheckout");
  const fixPath = join(tempDir, "fix-pr-1502");
  const moved = join(tempDir, "moved");
  const git = (dir: string, ...args: string[]) => {
    const out = new Deno.Command("git", {
      args: [
        "--no-optional-locks",
        "-C",
        dir,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      stdin: "null",
    }).outputSync();
    assert(out.success, new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout);
  };
  Deno.mkdirSync(repoDir);
  git(repoDir, "init", "-b", "dev");
  Deno.writeTextFileSync(join(repoDir, "song.ts"), "initial\n");
  git(repoDir, "add", "song.ts");
  git(repoDir, "commit", "-m", "initial");
  git(repoDir, "branch", "feature");
  const add = (path: string, ref: string) => git(repoDir, "worktree", "add", path, ref);
  const messages: string[] = [];
  const check = () => {
    messages.length = 0;
    const before = snapshot(tempDir);
    try {
      checkWorktrees({ repoDir, branch: "feature", pr }, (line) => messages.push(line), {
        tempDir,
      });
    } finally {
      assertEquals(snapshot(tempDir), before);
    }
  };
  return {
    repoDir,
    sibling,
    fixPath,
    moved,
    git,
    add,
    check,
    messages,
    [Symbol.dispose]() {
      Deno.removeSync(tempDir, { recursive: true });
    },
  };
}

Deno.test("skip only a missing prunable sibling, quoting spaces and newlines", () => {
  using f = fixture();
  f.add(f.sibling, "feature");
  Deno.renameSync(f.sibling, f.moved);
  f.check();
  assertEquals(f.messages.length, 1);
  assertStringIncludes(f.messages[0], JSON.stringify(f.sibling));
  assertStringIncludes(f.messages[0], "prunable");
  assert(!f.messages[0].includes("\n"));
  Deno.mkdirSync(f.sibling);
  assertThrows(() => f.check(), Error, JSON.stringify(f.sibling));
  Deno.removeSync(f.sibling);
  Deno.symlinkSync(join(f.moved, "absent"), f.sibling);
  assertThrows(() => f.check(), Error, JSON.stringify(f.sibling));
});

Deno.test("preserve a local commit, refuse unstaged, staged and untracked changes and locks", () => {
  using f = fixture();
  f.add(f.sibling, "feature");
  f.git(f.sibling, "commit", "--allow-empty", "-m", "unpublished");
  f.check();
  const dirty = () => assertThrows(() => f.check(), Error, JSON.stringify(f.sibling));
  Deno.writeTextFileSync(join(f.sibling, "song.ts"), "local\n");
  dirty();
  f.git(f.sibling, "add", "song.ts");
  dirty();
  f.git(f.sibling, "commit", "-m", "local changes");
  const note = join(f.sibling, "note.txt");
  Deno.writeTextFileSync(note, "notes");
  dirty();
  Deno.removeSync(note);
  f.git(f.repoDir, "worktree", "lock", "--reason", "storage", f.sibling);
  assertThrows(() => f.check(), Error, "Locked");
  Deno.renameSync(f.sibling, f.moved);
  assertThrows(() => f.check(), Error, "Locked");
});

Deno.test("the registered read-only task refuses a dirty PR checkout and reports its path", () => {
  using f = fixture();
  f.add(f.sibling, "feature");
  Deno.writeTextFileSync(join(f.sibling, "note"), "keep this");
  const before = snapshot(f.repoDir);
  const result = new Deno.Command(Deno.execPath(), {
    args: [
      "task",
      "fix-pr:check-worktrees",
      "--repo-dir",
      f.repoDir,
      "--branch",
      "feature",
      "--pr",
      String(pr),
    ],
    cwd: new URL("../", import.meta.url),
    stdin: "null",
  }).outputSync();
  assertEquals(result.code, 1);
  assertStringIncludes(
    new TextDecoder().decode(result.stderr),
    "Uncommitted changes in " + JSON.stringify(f.sibling),
  );
  assertEquals(snapshot(f.repoDir), before);
});

Deno.test("ignore unrelated locked feature-old even with edits", () => {
  using f = fixture();
  f.git(f.repoDir, "branch", "feature-old");
  f.add(f.sibling, "feature-old");
  f.git(f.repoDir, "worktree", "lock", f.sibling);
  Deno.writeTextFileSync(join(f.sibling, "note"), "private");
  f.check();
  assertEquals(f.messages, []);
});

Deno.test("preserve unpublished fix commits with a free path or clean registration", () => {
  using f = fixture();
  f.git(f.repoDir, "branch", fixBranch);
  f.add(f.fixPath, fixBranch);
  f.git(f.fixPath, "commit", "--allow-empty", "-m", "pending fix");
  f.check();
  f.git(f.repoDir, "worktree", "remove", f.fixPath);
  f.check();
  f.add(f.sibling, fixBranch);
  Deno.renameSync(f.sibling, f.moved);
  assertThrows(() => f.check(), Error, JSON.stringify(f.sibling));
});

Deno.test("a missing registered fix checkout never qualifies for the exception", () => {
  using f = fixture();
  f.git(f.repoDir, "branch", fixBranch);
  f.add(f.fixPath, fixBranch);
  Deno.renameSync(f.fixPath, f.moved);
  assertThrows(() => f.check(), Error, JSON.stringify(f.fixPath));
  assertEquals(f.messages, []);
});

Deno.test("protect an unregistered, detached, PR or other fix checkout at the fix path", () => {
  using f = fixture();
  const refuse = () => assertThrows(() => f.check(), Error, JSON.stringify(f.fixPath));
  Deno.mkdirSync(f.fixPath);
  refuse();
  Deno.removeSync(f.fixPath);
  f.git(f.repoDir, "worktree", "add", "--detach", f.fixPath);
  refuse();
  f.git(f.fixPath, "switch", "feature");
  refuse();
  f.git(f.fixPath, "switch", "-c", "fix-pr/1503");
  refuse();
});

// Controlled Git and lstat results exercise errors that depend on OS permissions or Git version.
const repoDir = "/fixture/main";
const sibling = "/fixture/other";
const missing = "/fixture/gone";
function record(path: string, branch: string, ...flags: string[]) {
  return ["worktree " + path, "HEAD " + "a".repeat(40), "branch refs/heads/" + branch, ...flags]
    .join("\0") + "\0\0";
}
const primary = record(repoDir, "dev");
const linked = record(sibling, "feature");

function simulated(list: string, options: {
  fail?: string;
  common?: string;
  root?: string;
  statError?: Error;
  dirty?: boolean;
  messages?: string[];
  branch?: string;
} = {}) {
  checkWorktrees(
    { repoDir, branch: options.branch ?? "feature", pr },
    (message) => options.messages?.push(message),
    {
      tempDir: "/fixture",
      git(args) {
        if (args[0] === "check-ref-format") return "";
        const [, path, cmd] = args;
        if (cmd === options.fail) throw new Error("exit 128");
        if (cmd === "worktree") return list;
        if (cmd === "rev-parse") {
          const root = path === sibling ? options.root ?? path : path;
          const common = path === sibling ? options.common ?? repoDir : repoDir;
          return root + "\n" + common + "/.git\n";
        }
        assertEquals(args, [
          "-C",
          sibling,
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ]);
        return options.dirty ? " M song.ts\0" : "";
      },
      lstat(path) {
        if (path === missing) throw options.statError ?? new Deno.errors.NotFound();
        if (path === "/fixture/fix-pr-1502") throw new Deno.errors.NotFound();
        return { isDirectory: true } as Deno.FileInfo;
      },
    },
  );
}

Deno.test("report a skip before a later blocker, never inspect the missing path with status", () => {
  const messages: string[] = [];
  const list = primary + record(missing, "feature", "prunable") + linked;
  assertThrows(() => simulated(list, { dirty: true, messages }), Error, JSON.stringify(sibling));
  assertEquals(messages.length, 1);
  assertStringIncludes(messages[0], JSON.stringify(missing));
});

Deno.test("require explicit prunable and NotFound, respect locks even with prunable", () => {
  const prunable = primary + record(missing, "feature", "prunable");
  simulated(prunable);
  for (const statError of [new Deno.errors.PermissionDenied(), new Deno.errors.NotADirectory()]) {
    assertThrows(() => simulated(prunable, { statError }), Error, missing);
  }
  assertThrows(() => simulated(primary + record(missing, "feature")), Error, missing);
  for (const lock of ["locked", "locked storage"]) {
    assertThrows(
      () => simulated(primary + record(missing, "feature", lock, "prunable")),
      Error,
      "Locked",
    );
  }
  assertThrows(
    () => simulated(primary + record(missing, "feature", "prunable", "locked")),
    Error,
    "Locked",
  );
  assertThrows(
    () => simulated(primary + record(missing, "feature", "locked prunable")),
    Error,
    "Locked",
  );
});

Deno.test("refuse incomplete or ambiguous records, wrong repository, status errors and self-targets", () => {
  for (
    const invalid of [
      "",
      primary.slice(0, -1),
      primary + linked + linked,
      primary + "worktree /bad\0\0",
      primary + record(sibling, "feature", "branch refs/heads/other"),
    ]
  ) {
    assertThrows(() => simulated(invalid), Error, "worktree list");
  }
  const list = primary + linked;
  for (const fail of ["worktree", "status", "rev-parse"]) {
    assertThrows(() => simulated(list, { fail }), Error, "git " + fail);
  }
  assertThrows(() => simulated(list, { common: "/elsewhere" }), Error, sibling);
  assertThrows(() => simulated(list, { root: "/parent" }), Error, sibling);
  assertThrows(() => simulated(list, { branch: fixBranch }), Error, "PR branch");
});

Deno.test("fix-pr:check-worktrees only grants filesystem reads and Git execution", async () => {
  const config = JSON.parse(await Deno.readTextFile(new URL("../deno.json", import.meta.url)));
  assertEquals(
    config.tasks["fix-pr:check-worktrees"],
    "deno run --no-prompt --allow-run=git --allow-read scripts/fix-pr-check-worktrees.ts",
  );
});

Deno.test("CLI rejects an invalid Git branch before listing worktrees", () => {
  const messages: string[] = [];
  const args = ["--repo-dir", repoDir, "--branch", "x..y", "--pr", String(pr)];
  assertEquals(main(args, (message) => messages.push(message)), 1);
  assertStringIncludes(messages[0], "Invalid PR branch");
});

Deno.test("CLI refuses missing, repeated or invalid options before inspecting a checkout", () => {
  const repo = ["--repo-dir", repoDir];
  const head = ["--branch", "feature"];
  const flags = [...repo, ...head, "--pr", "1502"];
  for (
    const args of [
      ...["0", "-1", "1.5", "9007199254740992", ""].map((
        value,
      ) => [...repo, ...head, "--pr", value]),
      [...flags, "--pr", "1503"],
      [...flags, ...head],
      [...flags, ...repo],
      [...repo, "--pr", "1502"],
      [...head, "--pr", "1502"],
      [...repo, ...head],
      [...flags, "--other", "x"],
    ]
  ) {
    const messages: string[] = [];
    assertEquals(main(args, (line) => messages.push(line)), 1);
    assertStringIncludes(messages[0], "Usage:");
  }
});

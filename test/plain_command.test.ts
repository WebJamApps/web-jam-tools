// web-jam-tools#2475: a plain command's success proves exactly what it did; nothing else is read.
import { assertEquals } from "@std/assert";
import { commitFolder, mayCommit, plainSteps } from "../src/shared/plain_command.ts";

const read = (command: string) => plainSteps(command, "/w", "/h");

Deno.test("a plain command is read as Bash runs it", () => {
  const cases: [string, string[], string?, string?][] = [
    ["  git add -A\n", ["git", "add", "-A"]],
    ['echo \'a $b\' "c \\"d\\$" e\'f\'"g"', ["echo", "a $b", 'c "d$', "efg"]],
    ["a b#1 c", ["a", "b#1", "c"]],
    ["ls ~ ~/x a~", ["ls", "/h", "/h/x"]],
    ["echo 2 > f", ["echo", "2"], "/w/f"],
    ["git status \\\n  -s 2>&1", ["git", "status", "-s"]],
    ["cat <<'E' > f\n$(x) 'y\nE\n", ["cat"], "/w/f", "$(x) 'y"],
    ["git commit -m \"$(cat <<'E'\na\n\nb\nE\n)\"", ["git", "commit", "-m", "a\n\nb"]],
  ];
  for (const [command, argv, output, input] of cases) {
    if (command.includes("a~")) assertEquals(read(command), undefined, command);
    else {assertEquals(
        read(command),
        [{ argv, cwd: "/w", output, opened: undefined, input }],
        command,
      );}
  }
  assertEquals(read("cd a && cd ../b &&\n ls > c")?.at(-1), {
    argv: ["ls"],
    cwd: "/w/b",
    output: "/w/b/c",
    opened: undefined,
    input: undefined,
  });
});

for (
  const command of [
    "",
    "a; b",
    "a\nb",
    "a | b",
    "a || b",
    "a & b",
    "a &",
    "a && ",
    "! a",
    "(a)",
    "{ a; }",
    "X=1 a",
    "X=1",
    "a $X",
    'a "$X"',
    "a `b`",
    'a "$(b)"',
    "a *",
    "a {b,c}",
    "a \\b",
    "a b\\\nc",
    "a <<'E' 'b\nc'\nE",
    "a <<'E' \\\n b\nE",
    "a # b",
    "a < b",
    "a <<E\n$(b)\nE",
    "a <<'E' && b\nE",
    "a <<'E'\nE\nb",
    "a <<'E'\nx",
    "a <<<b",
    "a >& b",
    "a >| b",
    "a > b > c",
    "a2>b",
    "a >",
    'a "b',
    "exit 0 && a",
    "'exec' a",
    "command a",
    "if a",
    "printf -v PATH x && a",
    "cd",
    "cd -",
    "cd -P a",
    "cd a b",
    // The first closing line ends the text; the rest would run.
    "git commit -m \"$(cat <<'E'\na\nE\nrm b\nE\n)\"",
  ]
) {
  Deno.test(`not read as a plain command: ${JSON.stringify(command)}`, () =>
    assertEquals(read(command), undefined));
}

Deno.test("an append is a sure write only when it surely adds text", () => {
  const cases: [string, "output" | "opened"][] = [
    ["cat /dev/null > f", "output"],
    ["echo >> f", "output"],
    ["cat <<'E' >> f\nx\nE", "output"],
    ["cat <<'E' >> f\nE", "opened"],
    ["cat a <<'E' >> f\nx\nE", "opened"],
    ["cat /dev/null >> f", "opened"],
    ["echo -n '' >> f", "opened"],
    ["date >> f", "opened"],
  ];
  for (const [command, kind] of cases) assertEquals(read(command)![0][kind], "/w/f", command);
});

Deno.test("a git command that is not spelled out may be a commit", () => {
  for (
    const [text, may] of [
      ["git com\\\nmit -m x", true],
      ['g""it com\\mit', true],
      ["git -C a com$X", true],
      ["git $X; date", true],
      ["git {commit,-m,x}", true],
      ["git -C $D status; date", false],
      ['git -C "$D" -c a=$B log | head', false],
    ] as const
  ) assertEquals(mayCommit(text), may, text);
});

Deno.test("a step commits only with options known to leave it committing", () => {
  const cases: [string, string | false | null][] = [
    ["git commit -m x", "/w"],
    ["git -C a -C b commit -qam 'x' --author=me c.ts", "/w/a/b"],
    ["git commit -m --short --date now -- -z", "/w"],
    ["git commit -m x --short", false],
    ["git commit -z", false],
    ["git commit --shor", null],
    ["git commit -qz", null],
    ["git commit --help", null],
    ["git -c a=b commit -m x", null],
    ["git show commit", false],
    ["git rebase --exec 'git commit --amend'", null],
    ["cat a <<'E'\ngit commit\nE", false],
    ["sh <<'E'\ngit commit\nE", null],
    ["timeout 9 git commit -m x", null],
    ["ls commit", false],
  ];
  for (const [command, folder] of cases) {
    assertEquals(commitFolder(read(command)!.at(-1)!), folder, command);
  }
});

Deno.test("a folder above a link is the one git and a redirection really use", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir());
  try {
    await Deno.mkdir(`${root}/real/inner`, { recursive: true });
    await Deno.mkdir(`${root}/w`);
    await Deno.symlink(`${root}/real/inner`, `${root}/w/link`);
    const last = (command: string) => plainSteps(command, `${root}/w`, "/h")!.at(-1)!;
    assertEquals(commitFolder(last("git -C link commit -m x")), `${root}/real/inner`);
    assertEquals(commitFolder(last("cd link && git commit -m x")), `${root}/real/inner`);
    assertEquals(commitFolder(last("git -C link/.. commit -m x")), `${root}/real`);
    assertEquals(commitFolder(last("cd link && git -C .. commit -m x")), `${root}/real`);
    assertEquals(last("date > link/../f").output, `${root}/real/f`);
    // The shell itself goes back up the way it came.
    assertEquals(commitFolder(last("cd link/.. && git commit -m x")), `${root}/w`);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

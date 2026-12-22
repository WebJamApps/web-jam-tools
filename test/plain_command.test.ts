// web-jam-tools#2475: a plain command's success proves exactly what it did; nothing else is read.
import { assertEquals } from "@std/assert";
import { plainSteps, unquoted } from "../src/shared/plain_command.ts";

const read = (command: string) => plainSteps(command, "/w", "/h");

Deno.test("a plain command is read as Bash runs it", () => {
  const cases: [string, string[]][] = [
    ["  git add -A\n", ["git", "add", "-A"]],
    ['echo \'a $b\' "c \\"d\\$" e\'f\'"g"', ["echo", "a $b", 'c "d$', "efg"]],
    ["a b#1 c", ["a", "b#1", "c"]],
    ["ls ~ ~/x a~", ["ls", "/h", "/h/x"]],
    ["echo 2 > f", ["echo", "2"]],
    ["git status \\\n  -s 2>&1", ["git", "status", "-s"]],
    ["cat <<'E' > f\n$(x) 'y\nE\n", ["cat"]],
    ["git commit -m \"$(cat <<'E'\na\n\nb\nE\n)\"", ["git", "commit", "-m", "a\n\nb"]],
  ];
  for (const [command, argv] of cases) {
    if (command.includes("a~")) assertEquals(read(command), undefined, command);
    else {assertEquals(
        read(command),
        [{ argv, cwd: "/w" }],
        command,
      );}
  }
  assertEquals(read("cd a && cd ../b &&\n ls > c")?.at(-1), {
    argv: ["ls"],
    cwd: "/w/b",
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

Deno.test("a command's text is compared without its quoting or continued lines", () =>
  assertEquals(unquoted("post\"-pr\"-re\\\nview \\a 'b'"), "post-pr-review a b"));

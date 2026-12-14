import { assertEquals, assertThrows } from "@std/assert";
import {
  findHeredocMarker,
  type InterpreterScript,
  quotedSubstitutionsIn,
  readInterpreterHeredocs,
  readInterpreterScript,
  resolveShellScriptOwnFolders,
  restoreQuotedSubstitutions,
  splitOnOperators,
  splitShellTokens,
  splitWithQuotedSubstitutions,
} from "../hooks/lib/normalize_command.ts";

const file = (path: string): InterpreterScript => ({ kind: "file", path });
const code = (code: string): InterpreterScript => ({ kind: "inline", code });
const stdin: InterpreterScript = { kind: "heredoc" };

Deno.test("literal script folder assignments distinguish invocation and real paths", async () => {
  const temp = await Deno.makeTempDir();
  try {
    const directory = await Deno.realPath(temp);
    await Deno.mkdir(`${directory}/installed`);
    const original = `${directory}/installed/fixture.sh`;
    const link = `${directory}/fixture.sh`;
    await Deno.writeTextFile(original, "#!/usr/bin/env bash\n");
    await Deno.symlink(original, link);
    const plain = 'HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"';
    const real = 'THERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"';
    const data = "cat <<'EOF'\n" + plain + "\nEOF";
    assertEquals(
      resolveShellScriptOwnFolders([data, plain, real].join("\n"), link),
      [data, `HERE='${directory}'`, `THERE='${directory}/installed'`].join("\n"),
    );
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

const designPath = "/home/joshua/Dropbox/web-jam-llms/AI_Misbehaves/hooks-design-2026-09-15.md";
const rows: Array<{
  command: string;
  script: InterpreterScript | null;
  args?: string[];
  preloads?: string[];
  language?: string;
}> = [
  { command: "python3 /tmp/s.py a.md", script: file("/tmp/s.py"), args: ["a.md"] },
  { command: "python3 -I -u /tmp/s.py", script: file("/tmp/s.py") },
  { command: "python3 -W ignore /tmp/s.py", script: file("/tmp/s.py") },
  { command: "python3 -X dev /tmp/s.py", script: file("/tmp/s.py") },
  { command: "python3 --check-hash-based-pycs never /tmp/s.py", script: file("/tmp/s.py") },
  { command: "/usr/bin/python3 /tmp/s.py", script: file("/tmp/s.py") },
  {
    command: `python3 - ${designPath} <<'EOF'\nprint(1)\nEOF`,
    script: stdin,
    args: [designPath],
    language: "python",
  },
  { command: "python3 <<'EOF'\nprint(1)\nEOF", script: stdin, language: "python" },
  { command: "python3 -c 'print(1)' a.md", script: code("print(1)"), args: ["a.md"] },
  { command: "python3 -m http.server 8000", script: null, args: ["8000"] },
  { command: "python3 --help", script: null },
  { command: "python3 --version", script: null },
  { command: "node /tmp/x.js a", script: file("/tmp/x.js"), args: ["a"] },
  { command: "node -r ./pre.js /tmp/x.js", script: file("/tmp/x.js"), preloads: ["./pre.js"] },
  {
    command: "node --require ./pre.js /tmp/x.js",
    script: file("/tmp/x.js"),
    preloads: ["./pre.js"],
  },
  {
    command: "node --import ./pre.mjs /tmp/x.js",
    script: file("/tmp/x.js"),
    preloads: ["./pre.mjs"],
  },
  { command: "node -r dotenv/config /tmp/x.js", script: file("/tmp/x.js") },
  { command: "node --env-file e.env /tmp/x.js", script: file("/tmp/x.js") },
  { command: "node -C dev /tmp/x.js", script: file("/tmp/x.js") },
  { command: "node -e 'console.log(1)'", script: code("console.log(1)") },
  { command: "node --eval='console.log(1)'", script: code("console.log(1)") },
  { command: "node -p '1+1'", script: code("1+1") },
  {
    command: "node --input-type=module <<'JS'\nconsole.log(1);\nJS",
    script: stdin,
    language: "javascript",
  },
  { command: "node - <<'JS'\nconsole.log(1);\nJS", script: stdin, language: "javascript" },
  { command: "node --version", script: null },
  { command: "deno run -A /tmp/s.ts a.md", script: file("/tmp/s.ts"), args: ["a.md"] },
  { command: "deno /tmp/s.ts a.md", script: file("/tmp/s.ts"), args: ["a.md"] },
  {
    command: "deno run --config deno.json --allow-read --allow-env /tmp/sim.ts",
    script: file("/tmp/sim.ts"),
  },
  { command: "deno run -c deno.json /tmp/sim.ts", script: file("/tmp/sim.ts") },
  { command: "deno run --lock lk.json main.ts", script: file("main.ts") },
  { command: "deno run --lock=lk.json main.ts", script: file("main.ts") },
  { command: "deno run --import-map map.json /tmp/s.ts", script: file("/tmp/s.ts") },
  { command: "deno run --preload pre.js main.js", script: file("main.js"), preloads: ["pre.js"] },
  { command: "deno run --allow-read=/tmp /tmp/s.ts", script: file("/tmp/s.ts") },
  { command: "deno run --check /tmp/s.ts", script: file("/tmp/s.ts") },
  { command: "deno run --env-file=.env.test /tmp/s.ts", script: file("/tmp/s.ts") },
  { command: "deno run --v8-flags=--max-old-space-size=8000 /tmp/s.ts", script: file("/tmp/s.ts") },
  { command: "deno run - <<'TS'\nconsole.log(1);\nTS", script: stdin, language: "typescript" },
  { command: "deno eval 'console.log(1)'", script: code("console.log(1)") },
  { command: "deno run --help", script: null },
  { command: "deno task design:lint-doc /tmp/x-design.md", script: null },
  // Deno module specifiers (command-reader-design.md 1.3.0, "Which argument is the script").
  { command: "deno run -A npm:jscpd /tmp/scratch", script: null, args: ["/tmp/scratch"] },
  { command: "deno run -A jsr:@std/cli /tmp/scratch", script: null, args: ["/tmp/scratch"] },
  { command: "deno run -A node:test /tmp/scratch", script: null, args: ["/tmp/scratch"] },
  {
    command: "deno run -A https://deno.land/std/examples/welcome.ts /tmp/scratch",
    script: null,
    args: ["/tmp/scratch"],
  },
  {
    command: "deno run -A http://127.0.0.1:8799/tool.ts /tmp/scratch",
    script: null,
    args: ["/tmp/scratch"],
  },
  { command: "deno run -A https:wjt-url /tmp/scratch", script: null, args: ["/tmp/scratch"] },
  { command: "deno run --preload npm:foo/init /tmp/s.ts", script: file("/tmp/s.ts") },
  {
    command: "deno run -A file:///tmp/s.ts /tmp/scratch",
    script: file("/tmp/s.ts"),
    args: ["/tmp/scratch"],
  },
  { command: "deno run -A file://localhost/tmp/s.ts", script: file("/tmp/s.ts") },
  {
    command:
      `deno run -A "data:application/typescript,Deno.readTextFileSync('/home/joshua/Dropbox/financial/a.txt')"`,
    script: code("Deno.readTextFileSync('/home/joshua/Dropbox/financial/a.txt')"),
  },
  {
    command:
      `deno run -A "data:text/javascript;base64,RGVuby5yZWFkVGV4dEZpbGVTeW5jKCcvaG9tZS9qb3NodWEvRHJvcGJveC9maW5hbmNpYWwvYS50eHQnKQ=="`,
    script: code("Deno.readTextFileSync('/home/joshua/Dropbox/financial/a.txt')"),
  },
  {
    command: "deno run -A npm:jscpd /home/joshua/Dropbox/financial/a.txt",
    script: null,
    args: ["/home/joshua/Dropbox/financial/a.txt"],
  },
];

Deno.test("Deno specifiers: file preloads, encoded data, bare deno, eval code and unknown schemes", () => {
  const read = (...argv: string[]) => readInterpreterScript(["deno", ...argv]);
  // A file:// preload is a local file to read; registry and web preloads are skipped.
  assertEquals(read("run", "--preload", "file:///tmp/pre.ts", "/tmp/s.ts")?.preloads, [
    "/tmp/pre.ts",
  ]);
  assertEquals(read("run", "--require=jsr:@std/dotenv/load", "/tmp/s.ts")?.preloads, []);
  assertEquals(read("run", "--preload", "https://x.test/p.ts", "/tmp/s.ts")?.preloads, []);
  // A file address names only its path, as Deno opens it: never a query or fragment.
  assertEquals(read("run", "file:///tmp/s.ts?x=%2Fa#frag")?.script, file("/tmp/s.ts"));
  assertEquals(
    read("run", "--preload", "file:///tmp/pre.ts?v=1#top", "/tmp/s.ts")?.preloads,
    ["/tmp/pre.ts"],
  );
  assertEquals(read("run", "file://localhost/tmp/a%2Fb.ts#x")?.script, file("/tmp/a/b.ts"));
  assertEquals(read("run", "file:/tmp/s.ts")?.script, file("/tmp/s.ts"));
  // A data: preload is code that runs first: it goes to the inline checks, not the file list.
  const inline = read("run", "--preload", "data:,Deno.readTextFileSync(%22/a%22)", "/tmp/s.ts");
  assertEquals(inline?.preloads, []);
  assertEquals(inline?.inlinePreloads, ['Deno.readTextFileSync("/a")']);
  assertEquals(read("run", "--preload", "/tmp/pre.ts", "/tmp/s.ts")?.inlinePreloads, []);
  // Percent-encoded file and data addresses are decoded.
  assertEquals(read("run", "file:///tmp/a%20b.ts")?.script, file("/tmp/a b.ts"));
  assertEquals(read("run", "data:,console.log(%22hi%22)")?.script, code('console.log("hi")'));
  // A data: address is read as Deno loads it (review of web-jam-tools#2082, second Must Fix
  // item): the fragment is dropped, a query stays in the code, and a lone % stays as written.
  const b64 = "data:text/javascript;base64,Y29uc29sZS5sb2coInJhbiIp";
  assertEquals(read("run", `${b64}#frag`)?.script, code('console.log("ran")'));
  assertEquals(
    read("run", "--preload", `${b64}#frag`, "/tmp/s.ts")?.inlinePreloads,
    ['console.log("ran")'],
  );
  assertEquals(read("run", "data:,a()?x=1#y")?.script, code("a()?x=1"));
  assertEquals(read("run", "data:,a(%22%zz%22)")?.script, code('a("%zz")'));
  // Deno refuses to load one it cannot decode, so it is no code at all, never its encoded text.
  const bad = read("run", "--preload", "data:;base64,@@@", "data:,main()");
  assertEquals(bad?.inlinePreloads, []);
  assertEquals(bad?.preloads, []);
  assertEquals(read("run", "data:;base64,@@@", "/tmp/x")?.script, null);
  assertEquals(read("run", "data:no-comma")?.script, null);
  // Bare `deno <specifier>` runs it like `deno run`.
  assertEquals(read("npm:jscpd", "/tmp/scratch")?.script, null);
  assertEquals(read("npm:jscpd", "/tmp/scratch")?.args, ["/tmp/scratch"]);
  // `deno eval` code is code, whatever it starts with.
  assertEquals(read("eval", "npm:x")?.script, code("npm:x"));
  // Anything else stays a local path for a guard to read: upper case, other hosts, other schemes.
  assertEquals(read("run", "NPM:jscpd")?.script, file("NPM:jscpd"));
  assertEquals(read("run", "file://otherhost/tmp/s.ts")?.script, file("file://otherhost/tmp/s.ts"));
  assertEquals(read("run", "https:other")?.script, file("https:other"));
  // Node keeps its own rules.
  assertEquals(readInterpreterScript(["node", "npm:x"])?.script, file("npm:x"));
});

for (const row of rows) {
  Deno.test(row.command.replaceAll("\n", "\\n"), () => {
    const header = row.command.split("\n")[0];
    const result = readInterpreterScript(
      splitShellTokens(header),
      findHeredocMarker(header) !== null,
    );
    assertEquals(result?.script ?? null, row.script);
    assertEquals(result?.preloads ?? [], row.preloads ?? []);
    assertEquals(result?.args ?? [], row.args ?? []);
    if (row.language) assertEquals(result?.language, row.language);
  });
}

Deno.test("Deno equals-only flags never consume the following script", () => {
  for (
    const flag of [
      "--check",
      "--watch",
      "--hmr",
      "--watch-exclude",
      "--env-file",
      "--coverage",
      "--no-check",
      "--node-modules-dir",
      "--vendor",
      "-r",
      "--reload",
      "--frozen-lockfile",
      "--unsafely-ignore-certificate-errors",
      "--inspect",
      "--inspect-brk",
      "--inspect-wait",
      "--v8-flags",
      "--allow-scripts",
      "-P",
      "--permission-set",
      "--allow-read",
      "--deny-write",
      "--ignore-certificate-errors",
    ]
  ) {
    assertEquals(
      readInterpreterScript(["deno", "run", flag, "e.env", "main.ts"])?.script,
      file("e.env"),
      flag,
    );
    assertEquals(
      readInterpreterScript(["deno", "run", `${flag}=value`, "main.ts"])?.script,
      file("main.ts"),
      flag,
    );
  }
});

Deno.test("script arguments never become options or preloads", () => {
  for (const prefix of [["python3"], ["node"], ["deno", "run"]]) {
    const result = readInterpreterScript([...prefix, "main", "-e", "data", "--require", "./data"]);
    assertEquals(result?.script, file("main"));
    assertEquals(result?.args, ["-e", "data", "--require", "./data"]);
    assertEquals(result?.preloads, []);
  }
});

Deno.test("value flags and preloads support detached, attached and equals spellings", () => {
  assertEquals(
    readInterpreterScript([
      "node",
      "--title",
      "fixture",
      "--require=./pre.js",
      "-r./other.js",
      "-e",
      "run()",
      "data",
    ])?.preloads,
    ["./pre.js", "./other.js"],
  );
  assertEquals(
    readInterpreterScript(["deno", "run", "--preload=pre.js", "--require", "other.js", "main.ts"])
      ?.preloads,
    ["pre.js", "other.js"],
  );
  assertEquals(
    readInterpreterScript(["python", "-Wignore", "-Xdev", "-Bc", "print(1)"])?.script,
    code("print(1)"),
  );
  assertEquals(
    readInterpreterScript(["node", "--loader", "./loader.mjs", "-pe", "1+1"])?.script,
    code("1+1"),
  );
  assertEquals(
    readInterpreterScript(["deno", "eval", "--ext", "ts", "console.log(1)", "data"])?.args,
    ["data"],
  );
});

Deno.test("heredoc selection keeps stdin code separate from scripts, inline code and data while inspecting bare deno, deno repl, and python -m", () => {
  for (
    const header of [
      "python3 file.py <<EOF",
      "node -e 'console.log(1)' <<EOF",
      "python3 --help <<EOF",
      "deno task test <<EOF",
      "cat <<EOF",
    ]
  ) {
    assertEquals(readInterpreterHeredocs(header), [], header);
  }
  assertEquals(readInterpreterHeredocs("deno <<'EOF'")[0]?.language, "typescript");
  assertEquals(readInterpreterHeredocs("deno repl <<'EOF'")[0]?.language, "typescript");
  assertEquals(readInterpreterHeredocs("deno repl -A <<'EOF'")[0]?.language, "typescript");
  assertEquals(readInterpreterHeredocs("python3 -m code <<'EOF'")[0]?.language, "python");
  assertEquals(
    readInterpreterHeredocs("cat <<EOF | /usr/bin/node --input-type=module")[0]?.language,
    "javascript",
  );
  assertEquals(readInterpreterHeredocs("env FOO=bar python3 - <<EOF")[0]?.language, "python");
});

Deno.test("implicit deno run reads file argument when not a subcommand", () => {
  assertEquals(readInterpreterScript(["deno", "/tmp/s.ts"])?.script, file("/tmp/s.ts"));
  assertEquals(readInterpreterScript(["deno", "-A", "/tmp/s.ts"])?.script, file("/tmp/s.ts"));
  assertEquals(readInterpreterScript(["deno", "--quiet", "/tmp/s.ts"])?.script, file("/tmp/s.ts"));
  assertEquals(readInterpreterScript(["deno", "test"]), null);
  assertEquals(readInterpreterScript(["deno", "task", "test"]), null);
  assertEquals(readInterpreterScript(["deno", "fmt"]), null);
  assertEquals(readInterpreterScript(["deno", "lint"]), null);
});

// Dropbox guards design 1.5.1, "Checking the issue setup command": each literal reader case with the
// output Bash prints for it, as a JSON string.
const continuationCases: Array<{ name: string; command: string; bash: string }> = [
  {
    name: "a continuation between arguments",
    command: "printf '<%s>' \\\n  ok",
    bash: "<ok>",
  },
  { name: "a continuation within an unquoted word", command: "printf '<%s>' o\\\nk", bash: "<ok>" },
  {
    name: "a continuation within a double-quoted word",
    command: "printf '<%s>' \"o\\\nk\"",
    bash: "<ok>",
  },
  {
    name: "a single-quoted literal backslash and newline",
    command: "printf '<%s>' 'o\\\nk'",
    bash: "<o\\\nk>",
  },
  {
    name: "an escaped backslash before a newline",
    command: "printf '<%s>' o\\\\\nprintf '<%s>' k",
    bash: "<o\\><k>",
  },
  {
    name: "an ordinary newline between commands",
    command: "printf '<%s>' o\nprintf '<%s>' k",
    bash: "<o><k>",
  },
];

/** What the printf commands print, as the shared reader splits them into commands and arguments. */
function printfThroughReader(command: string): string {
  const { segments, unterminated } = splitOnOperators(command);
  assertEquals(unterminated, false);
  let output = "";
  for (const segment of segments) {
    const tokens = splitShellTokens(segment);
    if (tokens.length === 0) continue;
    assertEquals(tokens[0], "printf");
    // A replacer function keeps `$'` and `$&` in an argument from acting as replacement patterns.
    for (const argument of tokens.slice(2)) output += tokens[1].replace("%s", () => argument);
  }
  return output;
}

for (const { name, command, bash } of continuationCases) {
  Deno.test(`the shared reader matches Bash for ${name}`, async () => {
    const run = await new Deno.Command("bash", {
      args: ["-c", command],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(run.code, 0, new TextDecoder().decode(run.stderr));
    assertEquals(new TextDecoder().decode(run.stdout), bash);
    assertEquals(printfThroughReader(command), bash);
  });
}

Deno.test("a backslash between single quotes never hides the closing quote", () => {
  const { segments, unterminated } = splitOnOperators("echo 'a\\'; echo b");
  assertEquals(unterminated, false);
  assertEquals(segments.map((segment) => splitShellTokens(segment)), [["echo", "a\\"], [
    "echo",
    "b",
  ]]);
});

// Bash ANSI-C quoting: in `$'...'` a backslash escapes the next character, an apostrophe included,
// while an ordinary single-quoted backslash stays literal. Each case with the output Bash prints.
const ansiCCases: Array<{ name: string; command: string; bash: string }> = [
  {
    name: "an ANSI-C escaped apostrophe before the next command",
    command: "printf '<%s>' $'it\\'s'; printf '<%s>' k",
    bash: "<it's><k>",
  },
  {
    name: "ANSI-C escape sequences",
    command: "printf '<%s>' $'a\\tb\\x41\\101\\u00e9\\q'",
    bash: "<a\tbAAé\\q>",
  },
  {
    name: "a dollar-apostrophe inside double quotes",
    command: "printf '<%s>' \"$'x\" k",
    bash: "<$'x><k>",
  },
  {
    name: "an ordinary single-quoted backslash beside an ANSI-C string",
    command: "printf '<%s>' 'a\\' $'b\\''; printf '<%s>' k",
    bash: "<a\\><b'><k>",
  },
];

for (const { name, command, bash } of ansiCCases) {
  Deno.test(`the shared reader matches Bash for ${name}`, async () => {
    const run = await new Deno.Command("bash", {
      args: ["-c", command],
      stdout: "piped",
      stderr: "piped",
      env: { LC_ALL: "C.UTF-8" },
    }).output();
    assertEquals(run.code, 0, new TextDecoder().decode(run.stderr));
    assertEquals(new TextDecoder().decode(run.stdout), bash);
    assertEquals(printfThroughReader(command), bash);
  });
}

Deno.test("an ANSI-C escaped apostrophe never hides a heredoc marker", () => {
  assertEquals(findHeredocMarker("cat $'it\\'s' - <<EOF"), ["EOF", false]);
  assertEquals(findHeredocMarker("cat $'it\\'s <<EOF'"), null);
});

/** Every command the reader hands a guard, the ones inside double-quoted `$(...)` at their place. */
function commandsSeen(command: string): string[][] {
  const { segments, unterminated, substitutions } = splitWithQuotedSubstitutions(command);
  assertEquals(unterminated, false, command);
  return segments.flatMap((segment) => [
    ...quotedSubstitutionsIn(segment).flatMap((index) => commandsSeen(substitutions[index])),
    splitShellTokens(segment).map((word) => restoreQuotedSubstitutions(word, substitutions)),
  ]).filter((words) => words.length > 0);
}

const runner = '"$HOOK_DIR/lib/run_hook.sh"';
const RUNNER = ["$HOOK_DIR/lib/run_hook.sh"];
// "Commands inside quoted assignments" in command-reader-design.md, row by row.
const quotedAssignmentRows: Array<{ fragment: string; seen: string[][] }> = [
  // Outside quotes the splitter already separates the command, and the lone `$` stays behind.
  { fragment: `result=$(${runner})`, seen: [["result=$"], RUNNER] },
  { fragment: `result="$(${runner})"`, seen: [RUNNER, [`result=$(${runner})`]] },
  {
    fragment: `if ! msg="$(${runner})"; then echo failed; fi`,
    seen: [RUNNER, ["if", "!", `msg=$(${runner})`], ["then", "echo", "failed"], ["fi"]],
  },
  {
    fragment: `msg="$(printf x | ${runner} | cat)"`,
    seen: [["printf", "x"], RUNNER, ["cat"], [`msg=$(printf x | ${runner} | cat)`]],
  },
  {
    fragment: `msg="$(MSG_FOR_PY="$msg" ${runner} 2>/dev/null || true)"`,
    seen: [
      ["MSG_FOR_PY=$msg", ...RUNNER, "2>/dev/null"],
      ["true"],
      [`msg=$(MSG_FOR_PY="$msg" ${runner} 2>/dev/null || true)`],
    ],
  },
  {
    fragment: `out="$(printf %s "$(${runner})")"; echo done`,
    seen: [
      RUNNER,
      ["printf", "%s", `$(${runner})`],
      [`out=$(printf %s "$(${runner})")`],
      ["echo", "done"],
    ],
  },
  { fragment: `msg='$(${runner})'`, seen: [[`msg=$(${runner})`]] },
  { fragment: 'msg="\\$(echo data)"', seen: [["msg=$(echo data)"]] },
];

for (const { fragment, seen } of quotedAssignmentRows) {
  Deno.test(`quoted assignment, commands seen: ${fragment}`, () => {
    assertEquals(commandsSeen(fragment), seen);
  });
}

Deno.test("the shared splitter still reads a double-quoted substitution as one argument", () => {
  // The other guards' reading is unchanged: only a caller that asks is handed the inner commands.
  assertEquals(splitOnOperators(`result="$(${runner})"`).segments, [`result="$(${runner})"`]);
});

async function bashParses(command: string): Promise<boolean> {
  const { success } = await new Deno.Command("bash", {
    args: ["-n", "-c", command],
    stdout: "null",
    stderr: "null",
  }).output();
  return success;
}

// Each body holds a `)` or a quote that does not close the substitution. Bash's own parser confirms
// that each is valid, and that the command after it is outside the quotes.
const bodies: Record<string, string> = {
  "nested quotes": `printf '%s' "$a" "b c"`,
  "a parenthesis in quotes": `printf ')' ")" $'\\')'`,
  "an escaped parenthesis": 'echo \\) \\"',
  "a double quote in single quotes": `echo a | sed 's/"//'`,
  "a comment": `echo a # don't stop ) "\n`,
  "a group and a subshell": "(echo a); { echo b; }",
  "parameter expansions": `echo "\${x:-)}" \${y%)} \${#z} "\${w//'"'/)}" "\${v:-'"'}"`,
  "arithmetic": "echo $(( (1 + 2) << 3 ))",
  "a subshell right after the opening": "(echo a) | (cat)",
  "backticks": "echo `echo \\`date\\` ')'`",
  "a here-string": `cat <<< ")" `,
  "process substitution": "diff <(echo a) <(echo b)",
  "a case block": `case "$x" in a) echo b ;; (c) echo d ;; *) echo case ;; esac`,
  "a case block inside a condition":
    "if true; then case $x in\n  esac_) echo a ;;\n  in) echo b ;;\nesac; fi",
  "case as an argument": "echo case in esac",
  "a quoted heredoc": `cat <<'EOF'\nit's :) and "half\nEOF\n`,
  "a tabbed heredoc with a dashed delimiter": `cat <<-"END-IT"\n\tit's :)\n\tEND-IT\n`,
  "two heredocs on one line": "cat <<A - 3<<B\n)\nA\n)\nB\n",
  // Where `case`, `in` and `esac` are reserved words, and where they are ordinary ones.
  "in and esac as arguments in a case": `case "$v" in a) echo in esac ;; b) bash "$evil" ;; esac`,
  "a word ending in /in": `case "$v" in a) echo foo/in esac ;; b) bash "$evil" ;; esac`,
  "esac as a later pattern": "case $v in a|esac) echo a ;; b) echo b ;; esac",
  "esac as a pattern in parentheses": "case $v in (esac) echo a ;; b) echo b ;; esac",
  "reserved words as a case subject":
    "case in in in) echo a ;; b) case esac in c) echo ;; esac esac",
  "esac as a file name": "case $v in a) echo a >&esac ;; b) echo b &>esac ;; esac",
  "every clause ending": "case $v in a) echo a ;& b) echo b ;;& c) echo c\nesac",
  "a case after time and coproc":
    "time -p case x in a) echo ;; esac; coproc C case x in a) echo ;; esac",
  "a case as a function body":
    "function f case x in a) echo ;; esac; g() case x in a) echo ;; esac",
  "a case after for": "for case do case x in a) echo ;; esac done",
  "a case after a continued line": "true && \\\ncase x in a) echo ;; esac",
  "esac straight after a closed block": "case x in a) if [[ b ]] then (c) fi esac",
  "reserved words in a test": "[[ a == b || case == in ]]; echo a",
  "reserved words in an array": "a=(case x in y); echo a",
  "a shift in an arithmetic command": "((x = (1 + 2) << 3))\necho a\n",
};

for (const [name, body] of Object.entries(bodies)) {
  Deno.test(`a double-quoted substitution ends where Bash ends it: ${name}`, async () => {
    const command = `x="a $(${body}) b"; echo after`;
    assertEquals(await bashParses(command), true, command);
    const read = splitWithQuotedSubstitutions(command);
    assertEquals(read.substitutions, [body]);
    assertEquals(read.segments.map((segment) => segment.trim()), [
      'x="a ${__WJT_OUTPUT_0__} b"',
      "echo after",
    ]);
    assertEquals(read.unterminated, false);
  });
}

// A quoted string ends where Bash ends it, whatever the expansions inside it hold, so the
// substitutions and the command after it are all still seen.
const quotedStrings: Array<[string, string[]]> = [
  [`"\${v:-'"'}" "$(id)" "\${w:-'"'}"`, ["id"]],
  [`"\${v:-"a ) b"}" "$(id)"`, ["id"]],
  [`"\${v:-"$(id)"}" "\${v:-$(id -u)}"`, ["id", "id -u"]],
  // Bash runs the command here: the apostrophes are ordinary text inside the double quotes.
  [`"\${v:-'$(id)'}"`, ["id"]],
  [`"\${v:-$'\\'"'}" "\${v:-\${w:-'"'}}" "$(id)"`, ["id"]],
  [`"\`echo '"'\`" "$(id)" "\`echo '"'\`"`, ["id"]],
  [`"$(( \${v:-'"'} + $(id) ))" "$(id -u)"`, ["id", "id -u"]],
  [`\${v:- #"$(id)"} "$(id -u)"`, ["id", "id -u"]],
  ['"$$(" "\\$(" "$(id)"', ["id"]],
];

for (const [strings, seen] of quotedStrings) {
  Deno.test(`a double-quoted string ends where Bash ends it: ${strings}`, async () => {
    const command = `echo ${strings}\necho after`;
    assertEquals(await bashParses(command), true, command);
    const read = splitWithQuotedSubstitutions(command);
    assertEquals(read.substitutions, seen);
    assertEquals(read.segments.at(-1), "echo after");
    assertEquals(read.unterminated, false);
  });
}

Deno.test("escaping quotes inside an expansion leaves the argument's value as written", () => {
  const { segments } = splitWithQuotedSubstitutions(`echo "\${v:-"a b"}" "\${w:-'"'}" "\\"q"`);
  assertEquals(splitShellTokens(segments[0]), [
    "echo",
    '${v:-"a b"}',
    `\${w:-'"'}`,
    '"q',
  ]);
});

Deno.test("deeply nested groups that only look like arithmetic are read without stalling", () => {
  // Reading each level twice would take 2^60 steps.
  const body = "$((echo ".repeat(60) + "a" + ") )".repeat(60);
  assertEquals(splitWithQuotedSubstitutions(`x="${body}"`).substitutions, [body.slice(2, -1)]);
});

Deno.test("only text Bash runs is read as a quoted substitution", () => {
  const taken = (command: string) => splitWithQuotedSubstitutions(command).substitutions;
  assertEquals(taken(`echo hi # "$(date)"\necho "$(id)"`), ["id"]);
  assertEquals(taken(`cat <<'EOF'\n"$(date)" it's\nEOF\necho "$(id)"`), ["id"]);
  assertEquals(taken(`python3 - <<'EOF'\nx = "$(date)"\nEOF\necho "$(id)"`), ["id"]);
  assertEquals(taken(`echo $'\\'"$(date)"' "$(id)"`), ["id"]);
  assertEquals(taken(`echo "$((1 + 2))" "$(( $(id) + 1 ))"`), ["id"]);
  assertEquals(taken(`x=$(echo "$(id)")`), ["id"]);
  // A shell runs this heredoc's body, so its quoted substitutions run too.
  assertEquals(taken(`bash <<'EOF'\nx="$(id)"\nEOF`), ["id"]);
});

Deno.test("an unclosed quoted substitution is refused as Bash refuses it", async () => {
  for (
    const command of [
      'msg="$(echo x"',
      `msg="$(${runner}"; echo done`,
      'msg="$(case a in b) echo c)"',
      'msg="$(cat <<EOF\nbody)"',
    ]
  ) {
    assertEquals(await bashParses(command), false, command);
    assertThrows(
      () => splitWithQuotedSubstitutions(command),
      Error,
      "unterminated command substitution",
    );
  }
});

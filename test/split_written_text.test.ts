// How a Codex script's strings are read, and what happens to text no shell would accept.
import { assertEquals } from "@std/assert";
import { splitScript, splitWrittenText } from "../hooks/lib/split_written_text.ts";

const SAVE = "printf '%s\\n' 'cat x' > /tmp/a.sh";
const SAVED = [
  { path: "/tmp/a.sh", content: "cat x\n", added: false, uncertain: false, altered: false },
];

Deno.test("each string of a Codex script is read as the shell would receive it", () => {
  for (
    const [name, script] of Object.entries({
      "double quotes": `run(${JSON.stringify(SAVE)})`,
      "a template": "run(`printf '%s\\\\n' 'cat x' > /tmp/a.sh`)",
      "a raw template": `run(String.raw\`${SAVE}\`)`,
      "coded characters": `run("\\u0070rint\\x66 '%s\\\\n' 'cat\\u{20}x' > /tmp/a.sh")`,
      "a comment with an apostrophe": `// don't stop\nrun(${JSON.stringify(SAVE)})`,
      "a block comment": `/* it's */ run(${JSON.stringify(SAVE)})`,
      "a pattern with a quote": `x.replace(/"/g, ""); run(${JSON.stringify(SAVE)})`,
      "an apostrophe in plain text": `don't\nrun(${JSON.stringify(SAVE)})`,
      "a string inside a template": `\`\${run(${JSON.stringify(SAVE)})}\``,
    })
  ) assertEquals(splitScript(script).written.map(({ lead: _, ...one }) => one), SAVED, name);
});

Deno.test("a template names the folder it loads and hides what it computes", () => {
  const saved = (script: string) => splitScript(script).written.map((one) => one.path);
  assertEquals(saved("run(`echo hi > ${load('tmp')}/a.sh`)"), ["${tmp}/a.sh"]);
  assertEquals(saved("run(`echo hi > ${t.output}/a.sh`)"), ["${t_output}/a.sh"]);
  const [computed] = splitScript("run(`echo ${list.join(' ')} > /tmp/a.sh`)").written;
  assertEquals(computed.uncertain, true);
});

Deno.test("text that prints nothing to a file is not recorded as written", () => {
  for (
    const text of [
      "echo",
      "cat <<'END'\nno end",
      "printf 'never closed",
      "git commit -m 'fix: echo'",
      "echo hi > /dev/null",
      "echo hi 2> /tmp/errors",
    ]
  ) assertEquals(splitWrittenText(text).written, [], text);
});

Deno.test("printed formats are rendered, and the ones that are not exact are marked", () => {
  for (
    const [command, content, uncertain] of [
      ["printf '%s-%s\\n' a b c", "a-b\nc-\n", false],
      ["printf '100%%\\t\"%b\"' 'a\\nb'", '100%\t"a\nb"', false],
      ["printf -- '%s' -x", "-x", false],
      ["printf '%5d' 7", "7", true],
      ["printf -v name '%s' x", "-v\nname\n%s\nx", true],
      ["echo -n 'a\\nb' c", "a\\nb c", false],
      ["echo -e 'a\\nb'", "a\nb", false],
      ["echo a*", "a*", true],
    ] as const
  ) {
    const [one] = splitWrittenText(`${command} > /tmp/f`).written;
    assertEquals([one.content, one.uncertain], [content, uncertain], command);
  }
});

Deno.test("nesting past the limit is reported as unknown", () => {
  let command = "echo done";
  for (let depth = 0; depth < 9; depth++) {
    command = `bash -c "${command.replace(/(["\\])/g, "\\$1")}"`;
  }
  assertEquals(splitWrittenText(command).unknown, true);
  assertEquals(splitWrittenText("bash -c 'echo done'").unknown, false);
});

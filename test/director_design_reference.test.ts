import { assertEquals } from "@std/assert";
import { hasDesignReference } from "../src/director/design_reference.ts";

const LOCAL = "/home/operator/WebJamApps/web-jam-tools/publications/design-issue.md";
const NAMES = [
  LOCAL,
  "~/WebJamApps/web-jam-tools/publications/design-issue.md",
  "https://github.com/WebJamApps/web-jam-tools/blob/dev/publications/design-issue.md",
];

/** Check every text with each way to name the design in place of "@". */
function check(expected: boolean, texts: string[]) {
  const wrong = texts.flatMap((text) => NAMES.map((name) => text.replaceAll("@", name)))
    .filter((text) => hasDesignReference(text, NAMES) !== expected);
  assertEquals(wrong, []);
}

Deno.test("a design reference counts wherever the issue names the whole path", () => {
  check(true, [
    "@",
    "Design: @",
    "Read @.",
    "Read @, then start",
    "Read @; then start",
    "(@)",
    "(see @).",
    "**@**",
    '"@"',
    "“@”",
    "| Design | @ |",
    "|@|next|",
    "@'s first section",
    "@:45",
    "@#sizing",
    "Read @#sizing, then start",
    "@?plain=1",
    "Read @ (section 5) first",
    "Read @ (section 5). Then start",
    "`@`",
    "`@`, section 5",
    "`` @ ``",
    "`@#sizing`",
    "`@:45`",
    "**`@`**",
    "`first` and `@` and `last`",
    "[Design](@)",
    "[Sizing](@#sizing)",
    "[Sizing](<@#sizing>)",
    '[Design](@ "The design")',
    "[Design](@ (copy))",
    "[`design-issue.md`](@)",
    "[the [new] design](@), section 5",
    "See [design].\n\n[design]: @\n",
    "[design]: <@>",
    "<@>",
    '<a href="@">Design</a>',
    "```text\n@\n```\n",
    "A stray ` mark.\n\nDesign: `@`",
    "Design: @<br>Next",
  ]);
  assertEquals(hasDesignReference(`Design: file://${LOCAL}`, NAMES), true);
  assertEquals(hasDesignReference(`\`file://${LOCAL}\``, NAMES), true);
});

Deno.test("a design reference never counts as part of a longer name", () => {
  const longer = ["x", ".bak", "-old", "~", "/notes", "..bak", "(archive).md", "%20(copy).md"];
  const places = ["=", "Read = first", "`=`", "[Design](=)", "[Design](<=>)", "<=>", "[d]: ="];
  check(false, places.flatMap((place) => longer.map((end) => place.replace("=", `@${end}`))));
  check(false, [
    "Design: another.md",
    "Design: /old@",
    "`/old@`",
    "[Design](/old@)",
    // A space belongs to the name between these marks.
    ...[" (copy).md", " copy.md", " - Copy.md"].flatMap((end) => [
      `\`@${end}\``,
      `\`\`@${end}\`\``,
      `[Design](<@${end}>)`,
      `[Design](@${end})`,
      `[d]: <@${end}>`,
      `<@${end}>`,
      `<a href="@${end}">Design</a>`,
      `"@${end}"`,
      `“@${end}”`,
    ]),
    "Read @ (copy).md first",
    "`@\n(copy).md`",
    "```text\n@ (copy).md\n```\n",
    "[Design](@(a(b)).md)",
    // The label only shows the path. The link leads to another file.
    "[@](https://example.com/other.md)",
    "[`@`](https://example.com/other.md)",
    "<!-- @ -->",
    // A command uses the file and does not say that it is the design.
    "`deno task design:lint-doc @`",
  ]);
});

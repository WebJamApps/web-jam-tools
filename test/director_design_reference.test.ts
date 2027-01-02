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
    "See [the design][spec].\n\n[spec]: <@>",
    "See [`@`][spec].\n\n[spec]: @",
    "See [design][].\n\n[Design]: @ 'Title'",
    "> See [design].\n>\n> [design]: @",
    "<@>",
    '<a href="@">Design</a>',
    '<a data-href="https://example.com/other.md" href="@">Design</a>',
    '<a href="@" data-href="https://example.com/other.md">Design</a>',
    "<a\n  title='a > b'\n  HREF='@'>Design</a>",
    "<a href=@#sizing>Design</a>",
    '<a name="design"></a>Design: @',
    "<code>@</code>",
    "<b>Design:</b> @",
    "<!-- A note -->\n[Design](@)",
    "<!--\n[Design](https://example.com/other.md)\n-->\n[Design](@)",
    "`<!--` starts a comment. [Design](@)",
    "[![Design](https://example.com/picture.png)](@)",
    "- [ ] Read [the design](@)",
    "```text\n[x]: https://example.com\n```\n\n`@`",
    "```text\n@\n```\n",
    "A stray ` mark.\n\nDesign: `@`",
    "Design: @<br>Next",
  ]);
  assertEquals(hasDesignReference(`Design: file://${LOCAL}`, NAMES), true);
  assertEquals(hasDesignReference(`\`file://${LOCAL}\``, NAMES), true);
});

Deno.test("a design reference never counts as part of a longer name", () => {
  const longer = ["x", ".bak", "-old", "~", "/notes", "..bak", "(archive).md", "%20(copy).md"];
  const places = [
    "=",
    "Read = first",
    "`=`",
    "[Design](=)",
    "[Design](<=>)",
    "<=>",
    "[d]\n\n[d]: =",
  ];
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
      `[d]\n\n[d]: <@${end}>`,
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

Deno.test("only what GitHub shows, and where a link really goes, names a design", () => {
  const other = "https://example.com/other.md";
  const labels = ["@", "`@`", "**`@`**", "the [new] `@`", "a [b [c] d] `@`", "`]` `@`"];
  check(false, [
    // The label only shows the path. The link leads to another file.
    ...labels.flatMap((label) => [
      `[${label}](${other})`,
      `[${label}](<${other}> "Title")`,
      `[${label}](${other}?a<b)`,
      `[${label}][spec]\n\n[spec]: ${other}`,
      `[${label}][Spec]\n\n[ spec ]: <${other}> 'Title'`,
      `[spec]: ${other}\n\n[${label}][spec]`,
      `> [${label}][spec]\n>\n> [spec]: ${other}`,
      `<a href="${other}">${label}</a>`,
      `<a href='${other}'>\n${label}\n</a>`,
      `<A\n HREF=${other}>${label}</A>`,
      `<a href="${other}">${label}`,
      `![${label}](${other})`,
    ]),
    `[@]\n\n[@]: ${other}`,
    `[@][]\n\n[@]: ${other}`,
    `[\`@\`]\n\n[\`@\`]: ${other}`,
    `[Design](${other} "@")`,
    `[Design](${other} "a \\"@\\" b")`,
    // Another attribute is not where the link goes.
    `<a data-href="@" href="${other}">Design</a>`,
    `<a href="${other}" data-href="@">Design</a>`,
    `<a title="@" href="${other}">Design</a>`,
    `<a href="${other}" href="@">Design</a>`,
    `<a title=' href="@"' href="${other}">Design</a>`,
    '<a data-href="@">Design</a>',
    '<a\n  name="@">Design</a>',
    '<div\n  title="@">Design</div>',
    // Nobody sees these.
    "<!--\n[Design](@)\n-->",
    "<!--\n\n`@`\n\n-->",
    "Design: <!-- a\n@ -->",
    "<!-- Design: @",
    "<!-- `a` -- > @ -->",
    "<!-- a > b @ -->",
    "<?php @ ?>",
    "[design]: @",
    "See [the design].\n\n[other]: @",
    "```@\ntext\n```",
    "![Design](@)",
    "Text\n\n[^1]: @",
    "Text\n\n[^1]: Note\n@\n\n    `@`",
    `<a href="${other}>@</a>`,
    `[Design][spec]\n\n<!--\n[spec]: @\n-->\n\n[spec]: ${other}`,
    "[Design][spec]\n\n<!--\n[spec]: @\n-->",
    // GitHub shows these as one longer name.
    "@<b>.bak</b>",
    "@<!-- a -->.bak",
    "<code>@ (copy).md</code>",
    "<code>@ copy.md</code>",
  ]);
});

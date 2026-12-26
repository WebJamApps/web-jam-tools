import { assertEquals } from "@std/assert";
import { markdownContentLines } from "../src/shared/markdown_lines.ts";

// Which `# H` lines Markdown shows as a heading outside a quotation, as MarkdownIt reads each text.
const CASES: ReadonlyArray<readonly [string, string, number[]]> = [
  ["a tabbed fence does not close one", "```\n\t```\n# H\n```\n# H", [5]],
  ["three spaces still close one", "```\n   ```\n# H", [3]],
  ["a tabbed fence does not open one", "\t```\n# H", [2]],
  ["a tab after a list marker fits the item", "-\t```\n\t# H\n\t```\n\t# H", [4]],
  ["a tab after a quotation marker is two columns", ">\t```\n> # H\n# H", [3]],
  ["a fence in a third-level item", "- a\n  - b\n    - ```\n      # H\n      ```\n# H", [6]],
  ["two list markers before a fence", "- - ```\n    # H\n    ```\n    # H", [4]],
  ["indented code after a list marker", "-      ```\n  # H", [2]],
  ["an item that starts blank", "-\n  ```\n  # H\n  ```\n  # H", [5]],
  ["a quotation ends a list", "- a\n> b\n\n    # H", []],
  ["a divider starts no list", "- - -\n    # H", []],
  ["a comment hides a heading", "<!--\n# H\n-->\n# H", [4]],
  ["a comment ends with its list item", "- <!--\n  # H\n# H", [3]],
  ["a comment inside a fence hides nothing after it", "```\n<!--\n```\n# H", [4]],
  ["a fence inside a comment hides nothing after it", "<!--\n```\n-->\n# H", [4]],
];

for (const [name, text, headings] of CASES) {
  Deno.test(`markdown lines: ${name}`, () => {
    const shown = [...markdownContentLines(text.split("\n"))].filter((line) =>
      !line.fenced && !line.commented && line.quoteDepth === 0 && line.indent < 4 &&
      line.line.trim() === "# H"
    );
    assertEquals(shown.map((line) => line.lineNum), headings);
  });
}

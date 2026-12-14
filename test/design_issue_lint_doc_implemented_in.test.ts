// test/design_issue_lint_doc_implemented_in.test.ts — web-jam-tools#1815
//
// The `design:lint-doc` rows of "Building waits for Gate 1", plus the `- Implemented in` parser.

import { assertEquals, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import { lintDesignDoc } from "../src/design-issue/lint_doc.ts";
import { parseImplementedIn } from "../src/design-issue/implemented_in.ts";

const ONE =
  "- Implemented in `WebJamApps/web-jam-tools`: `skills/design-issue/`, `src/design-issue/gate1.ts`.";

function design(line: string): string {
  return `# Design\n\n## Where Things Live\n\n${line}\n`;
}

/** Lints design two against a temporary root that also holds design one. */
function lintTwo(twoLine: string, oneLine = ONE) {
  const root = Deno.makeTempDirSync();
  try {
    Deno.mkdirSync(path.join(root, "Theme"));
    const onePath = path.join(root, "Theme", "one-design.md");
    const twoPath = path.join(root, "Theme", "two-design.md");
    Deno.writeTextFileSync(onePath, design(oneLine));
    Deno.writeTextFileSync(twoPath, design(twoLine));
    const violations = lintDesignDoc(design(twoLine), twoPath, { designDocsRoot: root })
      .violations.filter((v) => v.rule.startsWith("implemented-in-"));
    return { violations, onePath, twoPath };
  } finally {
    Deno.removeSync(root, { recursive: true });
  }
}

function assertRefused(twoLine: string, sharedPath: string) {
  const { violations, onePath, twoPath } = lintTwo(twoLine);
  assertEquals(violations.map((v) => v.rule), ["implemented-in-overlap"]);
  assertStringIncludes(violations[0].message, onePath);
  assertStringIncludes(violations[0].message, twoPath);
  assertStringIncludes(violations[0].message, `\`${sharedPath}\``);
}

Deno.test("design:lint-doc refuses a file inside a folder design one names", () => {
  assertRefused(
    "- Implemented in `WebJamApps/web-jam-tools`: `skills/design-issue/SKILL.md`.",
    "skills/design-issue/SKILL.md",
  );
});

Deno.test("design:lint-doc refuses a folder that holds design one's folder", () => {
  assertRefused(
    "- Implemented in `WebJamApps/web-jam-tools`: `skills/`.",
    "skills/design-issue/",
  );
});

Deno.test("design:lint-doc passes the same path in a different repository", () => {
  const line = "- Implemented in `WebJamApps/web-jam-back`: `src/design-issue/gate1.ts`.";
  assertEquals(lintTwo(line).violations, []);
});

Deno.test("design:lint-doc passes a sibling folder design one does not name", () => {
  const line = "- Implemented in `WebJamApps/web-jam-tools`: `skills/file-issue/`.";
  assertEquals(lintTwo(line).violations, []);
});

Deno.test("design:lint-doc refuses the same file, with or without the repository owner", () => {
  assertRefused(
    "- Implemented in `web-jam-tools` (canonical clone at `~/WebJamApps/web-jam-tools`): `src/design-issue/gate1.ts`.",
    "src/design-issue/gate1.ts",
  );
});

Deno.test("design:lint-doc does not treat a shared name prefix as a folder", () => {
  const line =
    "- Implemented in `web-jam-tools`: `src/design-issue/gate1.ts.bak`, `skills/design`.";
  assertEquals(lintTwo(line).violations, []);
});

Deno.test("design:lint-doc refuses an unreadable line in either design", () => {
  const good = "- Implemented in `web-jam-tools`: `skills/file-issue/`.";
  for (
    const bad of ["- Implemented in web-jam-tools: skills/", "- Implemented in `web-jam-tools`."]
  ) {
    for (const { violations } of [lintTwo(bad), lintTwo(good, bad)]) {
      assertEquals(violations.map((v) => v.rule), ["implemented-in-unreadable"]);
    }
  }
});

Deno.test("design:lint-doc refuses a line where only some paths are in backticks", () => {
  const partial = [
    "- Implemented in `web-jam-tools`: `src/a.ts`, src/b.ts.",
    "- Implemented in `web-jam-tools`: `src/a.ts` and src/b.ts.",
    "- Implemented in `web-jam-tools`: `src/a.ts`, `src/b.ts` (see also src/c.ts).",
    "- Implemented in `web-jam-tools`: `src/a.ts`, `src/b.ts.",
    "- Implemented in `web-jam-tools`: `src/a.ts`, ``.",
  ];
  const good = "- Implemented in `web-jam-tools`: `skills/file-issue/`.";
  for (const bad of partial) {
    // Claiming src/b.ts in the other design must not slip past the check either way round.
    for (const { violations } of [lintTwo(bad), lintTwo(good, bad)]) {
      assertEquals(violations.map((v) => v.rule), ["implemented-in-unreadable"], bad);
    }
    assertEquals(parseImplementedIn(design(bad)).entries, [], bad);
  }
});

Deno.test("parseImplementedIn accepts a list joined by commas and 'and'", () => {
  const parsed = parseImplementedIn(
    design("- Implemented in `web-jam-tools`: `a.ts`, `b.ts` and `c/`."),
  );
  assertEquals(parsed.unreadable, []);
  assertEquals(parsed.entries.map((e) => e.path), ["a.ts", "b.ts", "c"]);
});

Deno.test("parseImplementedIn reads wrapped items only under Where Things Live", () => {
  const content = [
    "# Design",
    "- Implemented in `outside`: `no.ts`.",
    "## Where Things Live",
    "```md",
    "- Implemented in `fenced`: `no.ts`.",
    "```",
    "### Files",
    "- Implemented in `WebJamApps/Web-Jam-Tools`: `./a/`,",
    "  `b.ts`.",
    "- Another file: `c.ts`",
    "## Next section",
    "- Implemented in `after`: `no.ts`.",
    "## Appendix",
    "### Where Things Live",
    "- Implemented in `appendix`: `no.ts`.",
  ].join("\n");
  assertEquals(parseImplementedIn(content), {
    entries: [
      { repo: "web-jam-tools", path: "a", token: "./a/", line: 8 },
      { repo: "web-jam-tools", path: "b.ts", token: "b.ts", line: 8 },
    ],
    unreadable: [],
  });
});

Deno.test("design:lint-doc refuses a file or folder spelled with . or .. components", () => {
  const spellings: Array<[string, string]> = [
    ["src/design-issue/../design-issue/gate1.ts", "src/design-issue/gate1.ts"],
    ["src/./design-issue/gate1.ts", "src/design-issue/gate1.ts"],
    ["./src//design-issue/gate1.ts", "src/design-issue/gate1.ts"],
    ["src/other/../design-issue/gate1.ts", "src/design-issue/gate1.ts"],
    ["skills/design-issue/../design-issue/SKILL.md", "skills/design-issue/SKILL.md"],
    ["skills/x/../design-issue/", "skills/design-issue/"],
  ];
  for (const [spelling, shared] of spellings) {
    const line = `- Implemented in \`WebJamApps/web-jam-tools\`: \`${spelling}\`.`;
    // Either design may be the one that spells the path oddly.
    const { violations } = lintTwo(line);
    assertEquals(violations.map((v) => v.rule), ["implemented-in-overlap"], spelling);
    assertStringIncludes(violations[0].message, `\`${shared.endsWith("/") ? shared : spelling}\``);
    assertEquals(
      lintTwo(ONE, line).violations.map((v) => v.rule),
      ["implemented-in-overlap"],
      spelling,
    );
  }
});

Deno.test("design:lint-doc refuses a path that cannot be put in normal form", () => {
  const unsafe = [
    "../web-jam-back/src/a.ts",
    "src/../../a.ts",
    "/etc/hosts",
    ".",
    "./",
    "src/..",
    "src\\design-issue\\gate1.ts",
  ];
  const good = "- Implemented in `web-jam-tools`: `skills/file-issue/`.";
  for (const token of unsafe) {
    const bad = `- Implemented in \`web-jam-tools\`: \`src/ok.ts\`, \`${token}\`.`;
    for (const { violations } of [lintTwo(bad), lintTwo(good, bad)]) {
      assertEquals(violations.map((v) => v.rule), ["implemented-in-unreadable"], token);
    }
    assertEquals(parseImplementedIn(design(bad)).entries, [], token);
  }
});

Deno.test("parseImplementedIn keeps the token as written and stores the normal-form path", () => {
  const parsed = parseImplementedIn(
    design("- Implemented in `web-jam-tools`: `./src/a/../b.ts`, `src//c/`."),
  );
  assertEquals(parsed.entries.map((e) => [e.token, e.path]), [
    ["./src/a/../b.ts", "src/b.ts"],
    ["src//c/", "src/c"],
  ]);
});

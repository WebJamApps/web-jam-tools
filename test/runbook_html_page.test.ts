import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import * as path from "@std/path";
import {
  blockerRendersRunbook,
  checkJoshBodyRunbookHtmlPages,
  extractRunbookMarkdownRefs,
  isRunbookMarkdownFilename,
  lintRunbookInvocationPath,
  parseRunbookBlockerView,
  resolveSiblingHtmlPath,
  type RunbookBlocker,
  runbookMarkdownPathsInBody,
  stripFencedCodeBlocks,
} from "../src/shared/runbook_html_page.ts";

Deno.test("isRunbookMarkdownFilename identifies runbooks and excludes design docs and other markdown", () => {
  assertEquals(isRunbookMarkdownFilename("cloudflare-setup-runbook.md"), true);
  assertEquals(isRunbookMarkdownFilename("runbook.md"), true);
  assertEquals(isRunbookMarkdownFilename("setup_runbook.md"), true);
  assertEquals(isRunbookMarkdownFilename("setup-runbook-2026-10-25.md"), true);
  assertEquals(isRunbookMarkdownFilename("setup-manual-steps-2026-10-18.md"), true);

  assertEquals(isRunbookMarkdownFilename("runbook-design.md"), false);
  assertEquals(isRunbookMarkdownFilename("promote-gigs-design-2026-10-11.md"), false);
  assertEquals(isRunbookMarkdownFilename("README.md"), false);
  assertEquals(isRunbookMarkdownFilename("cloudflare-setup-runbook.html"), false);
  assertEquals(isRunbookMarkdownFilename("runbooks-notes.md"), false);
});

Deno.test("stripFencedCodeBlocks removes backtick and tilde fences including nested markers", () => {
  const md = [
    "Outside before: `/tmp/a-runbook.md`",
    "```md",
    "~~~",
    "~/Dropbox/web-jam-llms/Ops/fenced-runbook.md",
    "~~~",
    "```",
    "~~~sh",
    "cat /tmp/tilde-fenced-runbook.md",
    "~~~",
    "Outside after: `/tmp/b-runbook.md`",
  ].join("\n");
  const stripped = stripFencedCodeBlocks(md);
  assertStringIncludes(stripped, "/tmp/a-runbook.md");
  assertStringIncludes(stripped, "/tmp/b-runbook.md");
  assertEquals(stripped.includes("fenced-runbook.md"), false);
  assertEquals(stripped.includes("tilde-fenced-runbook.md"), false);
});

Deno.test("runbookMarkdownPathsInBody extracts local runbook paths including anchors, queries, and percent-decoded file:// URIs", () => {
  const home = "/tmp/fake-home";
  const body = [
    "## Verification",
    "```",
    "file:///tmp/in-fence-runbook.html",
    "~/Dropbox/web-jam-llms/Ops/in-fence-runbook.md",
    "```",
    "See `~/Dropbox/web-jam-llms/Ops/cloudflare-runbook.md#step-3` and `/tmp/my dir/spaced-runbook.md?raw=1#s2`.",
    "Also $HOME/Dropbox/web-jam-llms/Ops/env-runbook.md and [link](file:///tmp/My%20Ops/linked-runbook.md#step-1).",
    "Non-runbook: `~/Dropbox/web-jam-llms/Ops/ops-design.md`, https://example.com/remote-runbook.md, and `cloudflare-runbook.md`.",
  ].join("\n");

  const extracted = extractRunbookMarkdownRefs(
    body,
    (name) => name === "HOME" ? home : undefined,
  );
  assertEquals(extracted.resolved, [
    {
      raw: "~/Dropbox/web-jam-llms/Ops/cloudflare-runbook.md",
      resolved: `${home}/Dropbox/web-jam-llms/Ops/cloudflare-runbook.md`,
    },
    {
      raw: "/tmp/my dir/spaced-runbook.md",
      resolved: "/tmp/my dir/spaced-runbook.md",
    },
    {
      raw: "$HOME/Dropbox/web-jam-llms/Ops/env-runbook.md",
      resolved: `${home}/Dropbox/web-jam-llms/Ops/env-runbook.md`,
    },
    {
      raw: "file:///tmp/My%20Ops/linked-runbook.md",
      resolved: "/tmp/My Ops/linked-runbook.md",
    },
  ]);
  assertEquals(extracted.unresolved, []);
  assertEquals(
    runbookMarkdownPathsInBody(body, (name) => name === "HOME" ? home : undefined),
    extracted.resolved,
  );
  assertEquals(
    resolveSiblingHtmlPath("/tmp/My Ops/linked-runbook.md"),
    "/tmp/My Ops/linked-runbook.html",
  );
});

Deno.test("checkJoshBodyRunbookHtmlPages: Outcome 1 (page present, anchored, percent-decoded file://, checkbox basename repeat, no runbook, fenced) passes", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "runbook-html-pass-" });
  try {
    const opsDir = path.join(tempDir, "My Ops");
    await Deno.mkdir(opsDir);
    const mdPath = path.join(opsDir, "setup-runbook.md");
    const htmlPath = path.join(opsDir, "setup-runbook.html");
    await Deno.writeTextFile(mdPath, "# Setup\n");
    await Deno.writeTextFile(htmlPath, '<html lang="en" data-theme="dark"></html>');

    // Page present with #anchor and repeated bare basename in checkbox
    await checkJoshBodyRunbookHtmlPages(
      `## Runbook\n\n\`${mdPath}#step-3\`\n\n- [ ] Josh has run every step in \`setup-runbook.md\`\n`,
      { issueTitle: "Manual verification: setup anchored" },
    );

    // Percent-encoded file:// URI with query and anchor
    const encodedUri = `file://${tempDir}/My%20Ops/setup-runbook.md?view=1#step-2`;
    await checkJoshBodyRunbookHtmlPages(
      `## Runbook\n\n${encodedUri}\n`,
      { issueTitle: "Manual verification: file URI decoded" },
    );

    // No runbook named
    await checkJoshBodyRunbookHtmlPages(
      "## Acceptance criteria\n\n- [ ] Josh confirms he ran it\n",
      { issueTitle: "Manual verification: no runbook" },
    );

    // Runbook .md inside a fence with no sibling .html
    const fencedOnly = path.join(tempDir, "only-in-fence-runbook.md");
    await checkJoshBodyRunbookHtmlPages(
      `## Example\n\n\`\`\`sh\ncat ${fencedOnly}\n\`\`\`\n`,
      { issueTitle: "Manual verification: fenced path" },
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("checkJoshBodyRunbookHtmlPages: Outcome 2 (page missing, including anchored and decoded file:// paths) refuses naming the runbook", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "runbook-html-missing-" });
  try {
    const mdPath = path.join(tempDir, "missing-page-runbook.md");
    await Deno.writeTextFile(mdPath, "# Missing page\n");

    const error = await assertRejects(
      () =>
        checkJoshBodyRunbookHtmlPages(
          `## Runbook\n\nFollow \`${mdPath}\`.\n`,
          {
            commandPrefix: "Refused to file issue",
            issueTitle: "Manual verification: missing html",
          },
        ),
      Error,
      "has no HTML page beside it",
    );
    assertStringIncludes(error.message, mdPath);
    assertStringIncludes(error.message, "missing-page-runbook.html");
    assertStringIncludes(error.message, "deno task design:lint-runbook");

    // Anchored path without sibling .html must not bypass the check
    const anchoredErr = await assertRejects(
      () =>
        checkJoshBodyRunbookHtmlPages(
          `## Runbook\n\nFollow \`${mdPath}#step-3\`.\n`,
          {
            commandPrefix: "Refused to file issue",
            issueTitle: "Manual verification: anchored missing",
          },
        ),
      Error,
      "has no HTML page beside it",
    );
    assertStringIncludes(anchoredErr.message, "missing-page-runbook.html");

    // Percent-encoded file:// path without sibling .html must refuse naming decoded .html path
    const spacesDir = path.join(tempDir, "My Ops");
    await Deno.mkdir(spacesDir);
    const missingEncodedUri = `file://${tempDir}/My%20Ops/absent-runbook.md`;
    const uriErr = await assertRejects(
      () =>
        checkJoshBodyRunbookHtmlPages(
          `## Runbook\n\n${missingEncodedUri}\n`,
          {
            commandPrefix: "Refused to file issue",
            issueTitle: "Manual verification: file uri missing",
          },
        ),
      Error,
      "has no HTML page beside it",
    );
    assertStringIncludes(uriErr.message, path.join(spacesDir, "absent-runbook.html"));
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("checkJoshBodyRunbookHtmlPages: Outcome 3 (cannot be told) fails closed on directory, unreadable HTML, malformed file:// URI, and bare/relative runbook names", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "runbook-html-cannot-tell-" });
  try {
    // 1. Sibling .html path is a directory instead of a regular file
    const mdForDir = path.join(tempDir, "dir-html-runbook.md");
    const htmlDir = path.join(tempDir, "dir-html-runbook.html");
    await Deno.mkdir(htmlDir);
    await assertRejects(
      () =>
        checkJoshBodyRunbookHtmlPages(
          `Follow \`${mdForDir}\`.\n`,
          { issueTitle: "Manual verification: dir html" },
        ),
      Error,
      "is not a regular file",
    );

    // 2. Stat/read error other than NotFound fails closed
    const mdForErr = path.join(tempDir, "perm-error-runbook.md");
    const error = await assertRejects(
      () =>
        checkJoshBodyRunbookHtmlPages(
          `Follow \`${mdForErr}\`.\n`,
          {
            issueTitle: "Manual verification: stat error",
            statPath: () => Promise.reject(new Deno.errors.PermissionDenied("Permission denied")),
          },
        ),
      Error,
      "cannot verify HTML page",
    );
    assertStringIncludes(error.message, mdForErr);

    // 3. Malformed percent-encoding in file:// path fails closed
    const badUriErr = await assertRejects(
      () =>
        checkJoshBodyRunbookHtmlPages(
          "Follow `file:///tmp/%ZZ/bad-runbook.md`.\n",
          { issueTitle: "Manual verification: bad file URI" },
        ),
      Error,
      "unreadable runbook path",
    );
    assertStringIncludes(badUriErr.message, "bad-runbook.md");

    // 4. Bare runbook name with no full path in the body fails closed
    const bareErr = await assertRejects(
      () =>
        checkJoshBodyRunbookHtmlPages(
          "- [ ] Josh has run every step in `x-runbook.md`\n",
          { issueTitle: "Manual verification: bare name" },
        ),
      Error,
      "not a full path",
    );
    assertStringIncludes(bareErr.message, "x-runbook.md");

    // 5. Relative runbook path fails closed even if same basename is elsewhere
    const presentMd = path.join(tempDir, "x-runbook.md");
    const presentHtml = path.join(tempDir, "x-runbook.html");
    await Deno.writeTextFile(presentMd, "# Present\n");
    await Deno.writeTextFile(presentHtml, '<html lang="en" data-theme="dark"></html>');
    const relErr = await assertRejects(
      () =>
        checkJoshBodyRunbookHtmlPages(
          `Run \`${presentMd}\` and check \`Ops/x-runbook.md\`.\n`,
          { issueTitle: "Manual verification: relative path" },
        ),
      Error,
      "not a full path",
    );
    assertStringIncludes(relErr.message, "Ops/x-runbook.md");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// --- "Paired Josh issues and the runbook HTML page check" (web-jam-tools#2095) ---

const FIN = "/home/joshua/Dropbox/web-jam-llms/financial";
const LLC_MD = `${FIN}/llc-income-for-penalty-check-runbook.md`;
const LLC_HTML = `${FIN}/llc-income-for-penalty-check-runbook.html`;
const LINT_LLC = `\`deno task design:lint-runbook ${LLC_MD}\``;
const homeEnv = (name: string) => name === "HOME" ? "/home/joshua" : undefined;

/** Stats a fake filesystem: `files` are readable regular files, `dirs` are directories, `denied`
 * throws PermissionDenied, and every other path is NotFound. */
function fakeStat(
  files: string[] = [],
  dirs: string[] = [],
  denied: string[] = [],
): (p: string) => Promise<{ isFile: boolean }> {
  return (p) => {
    if (files.includes(p)) return Promise.resolve({ isFile: true });
    if (dirs.includes(p)) return Promise.resolve({ isFile: false });
    if (denied.includes(p)) return Promise.reject(new Deno.errors.PermissionDenied("EACCES"));
    return Promise.reject(new Deno.errors.NotFound(p));
  };
}

const open2093 = (body: string): RunbookBlocker[] => [{ label: "2093", state: "OPEN", body }];

interface PairedCase {
  name: string;
  body: string;
  stat: (p: string) => Promise<{ isFile: boolean }>;
  loadBlockers?: () => Promise<RunbookBlocker[]>;
  refusal?: string[];
}

const PAIRED_CASES: PairedCase[] = [
  {
    name: "1. no blocked_by, .html exists -> pass without a blocker lookup",
    body: `Run \`${FIN}/tax-return-figures-runbook.md\`.`,
    stat: fakeStat([`${FIN}/tax-return-figures-runbook.html`]),
    loadBlockers: () => Promise.reject(new Error("blocker lookup must not run")),
  },
  {
    name: "2. OPEN 2093 runs design:lint-runbook on the exact path inline -> pass",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    loadBlockers: () => Promise.resolve(open2093(`Then run ${LINT_LLC}.`)),
  },
  {
    name: "3. OPEN 2093 runs it in a fenced block with ~ -> pass (normalized path matches)",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    loadBlockers: () =>
      Promise.resolve(
        open2093(
          "```sh\ndeno task design:lint-runbook ~/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md\n```",
        ),
      ),
  },
  {
    name: "4. body names ~ path; blocker uses leading flag, --runbook and $HOME -> pass",
    body: "Run `~/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md`.",
    stat: fakeStat(),
    loadBlockers: () =>
      Promise.resolve(
        open2093(
          '`deno task design:lint-runbook --strict --runbook "$HOME/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md"`',
        ),
      ),
  },
  {
    name: "5. in-plan blocker (open by definition) runs it -> pass",
    body: "Run `~/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md`.",
    stat: fakeStat(),
    loadBlockers: () =>
      Promise.resolve([{ label: "1", state: "OPEN", body: `Render with ${LINT_LLC}.` }]),
  },
  {
    name: "6. external blocker object WebJamApps/web-jam-tools#2093 runs it -> pass",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    loadBlockers: () =>
      Promise.resolve([{ label: "WebJamApps/web-jam-tools#2093", state: "OPEN", body: LINT_LLC }]),
  },
  {
    name: "7. a.html exists, b.html NotFound and OPEN 2093 renders b -> pass",
    body: `Run \`${FIN}/a-runbook.md\` then \`${FIN}/b-runbook.md\`.`,
    stat: fakeStat([`${FIN}/a-runbook.html`]),
    loadBlockers: () =>
      Promise.resolve(open2093(`\`deno task design:lint-runbook ${FIN}/b-runbook.md\``)),
  },
  {
    name: "8. no blocked_by, .html NotFound -> refused",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    refusal: ["llc-income-for-penalty-check-runbook.md", LLC_HTML],
  },
  {
    name: "9. CLOSED 2093 runs it -> refused",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    loadBlockers: () => Promise.resolve([{ label: "2093", state: "CLOSED", body: LINT_LLC }]),
    refusal: ["llc-income-for-penalty-check-runbook.md", "no open blocked_by blocker"],
  },
  {
    name: "10. OPEN 2093 mentions the path only in prose -> refused",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    loadBlockers: () => Promise.resolve(open2093(`Write \`${LLC_MD}\` for Josh.`)),
    refusal: ["llc-income-for-penalty-check-runbook.md", "no open blocked_by blocker"],
  },
  {
    name: "11. OPEN 2093 renders a different runbook -> refused",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    loadBlockers: () =>
      Promise.resolve(open2093(`\`deno task design:lint-runbook ${FIN}/other-runbook.md\``)),
    refusal: ["llc-income-for-penalty-check-runbook.md"],
  },
  {
    name: "12. both .html NotFound, OPEN 2093 renders only a -> refused naming b",
    body: `Run \`${FIN}/a-runbook.md\` then \`${FIN}/b-runbook.md\`.`,
    stat: fakeStat(),
    loadBlockers: () =>
      Promise.resolve(open2093(`\`deno task design:lint-runbook ${FIN}/a-runbook.md\``)),
    refusal: ["b-runbook.md"],
  },
  {
    name: "13. blocker 2093 cannot be read -> refused (fail closed), naming 2093",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    loadBlockers: () =>
      Promise.reject(new Error("blocker WebJamApps/web-jam-tools#2093 cannot be read")),
    refusal: ["2093", "cannot be read"],
  },
  {
    name: '14. in-plan blocker "nonexistent-id" resolves to nothing -> refused, naming it',
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat(),
    loadBlockers: () => Promise.reject(new Error('blocker "nonexistent-id" cannot be resolved')),
    refusal: ['"nonexistent-id"'],
  },
  {
    name: "15a. .html is a directory -> refused (never defers to blockers)",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat([], [LLC_HTML]),
    loadBlockers: () => Promise.resolve(open2093(LINT_LLC)),
    refusal: ["not a regular file"],
  },
  {
    name: "15b. .html stat throws PermissionDenied -> refused (never defers to blockers)",
    body: `Run \`${LLC_MD}\`.`,
    stat: fakeStat([], [], [LLC_HTML]),
    loadBlockers: () => Promise.resolve(open2093(LINT_LLC)),
    refusal: ["cannot verify HTML page"],
  },
  {
    name: "16. bare runbook name -> refused even when OPEN 2093 renders the full path",
    body: "Run `llc-income-for-penalty-check-runbook.md`.",
    stat: fakeStat(),
    loadBlockers: () => Promise.resolve(open2093(LINT_LLC)),
    refusal: ["not a full path", "llc-income-for-penalty-check-runbook.md"],
  },
];

for (const c of PAIRED_CASES) {
  Deno.test(`checkJoshBodyRunbookHtmlPages paired Josh case ${c.name}`, async () => {
    const run = () =>
      checkJoshBodyRunbookHtmlPages(c.body, {
        issueTitle: "Manual step: run the runbook",
        env: homeEnv,
        statPath: c.stat,
        loadBlockers: c.loadBlockers,
      });
    if (!c.refusal) {
      await run();
      return;
    }
    const err = await assertRejects(run, Error, "Refused to file issue");
    for (const fragment of c.refusal) assertStringIncludes(err.message, fragment);
  });
}

Deno.test("blockerRendersRunbook matches only a design:lint-runbook argument naming the exact path", () => {
  assertEquals(blockerRendersRunbook(LINT_LLC, LLC_MD, homeEnv), true);
  assertEquals(
    blockerRendersRunbook(
      "`deno task design:lint-runbook -- ${HOME}/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md`",
      LLC_MD,
      homeEnv,
    ),
    true,
  );
  assertEquals(
    blockerRendersRunbook(
      `\`deno task design:lint-runbook file://${LLC_MD}\``,
      LLC_MD,
      homeEnv,
    ),
    true,
  );
  assertEquals(blockerRendersRunbook(`Writes \`${LLC_MD}\`.`, LLC_MD, homeEnv), false);
  assertEquals(
    blockerRendersRunbook(
      "`deno task design:lint-runbook llc-income-for-penalty-check-runbook.md`",
      LLC_MD,
      homeEnv,
    ),
    false,
  );
});

Deno.test("parseRunbookBlockerView reads state and body and fails closed naming the blocker", () => {
  assertEquals(
    parseRunbookBlockerView("WebJamApps/web-jam-tools#2093", {
      code: 0,
      stdout: JSON.stringify({ state: "OPEN", body: LINT_LLC }),
      stderr: "",
    }),
    { label: "WebJamApps/web-jam-tools#2093", state: "OPEN", body: LINT_LLC },
  );
  for (
    const result of [
      { code: 1, stdout: "", stderr: "HTTP 401" },
      { code: 0, stdout: "not json", stderr: "" },
      { code: 0, stdout: JSON.stringify({ state: "OPEN" }), stderr: "" },
      { code: 0, stdout: JSON.stringify({ body: "x" }), stderr: "" },
      { code: 0, stdout: "null", stderr: "" },
    ]
  ) {
    const err = assertThrows(() =>
      parseRunbookBlockerView("WebJamApps/web-jam-tools#2093", result)
    );
    assertStringIncludes((err as Error).message, "WebJamApps/web-jam-tools#2093");
  }
});

Deno.test("blockerRendersRunbook counts only real design:lint-runbook invocations, never comments or prose", () => {
  const notInvocations = [
    // Prose naming the task and path, outside any code span
    `After design:lint-runbook ${LLC_MD} has run, Josh reads it.`,
    // A shell comment in a fenced block
    `\`\`\`sh\n# deno task design:lint-runbook ${LLC_MD}\n\`\`\``,
    // A trailing comment after another command
    `\`\`\`sh\ncat notes.md # deno task design:lint-runbook ${LLC_MD}\n\`\`\``,
    // The task name in a code span with no deno task invocation
    `\`design:lint-runbook ${LLC_MD}\``,
    // A different task whose argument mentions the task name
    `\`deno task design:lint-doc design:lint-runbook ${LLC_MD}\``,
    // The path only in a comment after the invocation
    `\`\`\`sh\ndeno task design:lint-runbook # ${LLC_MD}\n\`\`\``,
  ];
  for (const body of notInvocations) {
    assertEquals(blockerRendersRunbook(body, LLC_MD, homeEnv), false, body);
  }

  const invocations = [
    `\`\`\`sh\ncd ~/WebJamApps/web-jam-tools && deno task design:lint-runbook ${LLC_MD}\n\`\`\``,
    `\`deno task --config ~/WebJamApps/web-jam-tools/deno.json design:lint-runbook ${LLC_MD}\``,
  ];
  for (const body of invocations) {
    assertEquals(blockerRendersRunbook(body, LLC_MD, homeEnv), true, body);
  }
});

Deno.test("lintRunbookInvocationPath follows the task's option precedence: --runbook, then --doc, then the first argument", () => {
  assertEquals(
    lintRunbookInvocationPath(
      `deno task design:lint-runbook /tmp/other-runbook.md --runbook ${LLC_MD}`,
    ),
    LLC_MD,
  );
  assertEquals(
    lintRunbookInvocationPath(
      `deno task design:lint-runbook --doc ${LLC_MD} /tmp/other-runbook.md`,
    ),
    LLC_MD,
  );
  assertEquals(
    lintRunbookInvocationPath(
      `deno task design:lint-runbook --runbook=${LLC_MD} --doc /tmp/other-runbook.md`,
    ),
    LLC_MD,
  );
  assertEquals(lintRunbookInvocationPath(`deno task design:lint-runbook -- ${LLC_MD}`), LLC_MD);
  assertEquals(lintRunbookInvocationPath("deno task design:lint-runbook --json"), undefined);
  assertEquals(lintRunbookInvocationPath(`deno task design:lint-doc ${LLC_MD}`), undefined);

  // A blocker whose first argument names the runbook but whose --runbook renders another one
  assertEquals(
    blockerRendersRunbook(
      `\`deno task design:lint-runbook ${LLC_MD} --runbook ${FIN}/other-runbook.md\``,
      LLC_MD,
      homeEnv,
    ),
    false,
  );
});

Deno.test("a design:lint-runbook --help invocation renders nothing, so it never satisfies the check", () => {
  for (
    const command of [
      `deno task design:lint-runbook --help ${LLC_MD}`,
      `deno task design:lint-runbook -h ${LLC_MD}`,
      `deno task design:lint-runbook --runbook ${LLC_MD} --help`,
    ]
  ) {
    assertEquals(lintRunbookInvocationPath(command), undefined, command);
    assertEquals(blockerRendersRunbook(`\`${command}\``, LLC_MD, homeEnv), false, command);
  }
});

Deno.test("an operator inside a trailing shell comment never yields a render command", () => {
  assertEquals(
    blockerRendersRunbook(
      `\`cat notes.md # then && deno task design:lint-runbook ${LLC_MD}\``,
      LLC_MD,
      homeEnv,
    ),
    false,
  );
  assertEquals(
    blockerRendersRunbook(
      `\`\`\`sh\necho done #; deno task design:lint-runbook ${LLC_MD}\n\`\`\``,
      LLC_MD,
      homeEnv,
    ),
    false,
  );
});

Deno.test("a file:// URL naming another host is refused rather than read as a local relative path", async () => {
  const remote =
    "file://fileserver/home/joshua/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md";
  assertEquals(
    blockerRendersRunbook(`\`deno task design:lint-runbook ${remote}\``, LLC_MD, homeEnv),
    false,
  );
  const err = await assertRejects(
    () =>
      checkJoshBodyRunbookHtmlPages(`Run \`${remote}\`.`, {
        env: homeEnv,
        statPath: fakeStat(),
        loadBlockers: () => Promise.resolve(open2093(LINT_LLC)),
      }),
    Error,
    "unreadable runbook path",
  );
  assertStringIncludes(err.message, "only a local absolute file URL");
  // file://localhost/ and file:/// still name local files
  assertEquals(
    blockerRendersRunbook(
      `\`deno task design:lint-runbook file://localhost${LLC_MD}\``,
      LLC_MD,
      homeEnv,
    ),
    true,
  );
});

Deno.test("an option before the task name that is not known to run the task never satisfies the check", () => {
  for (
    const command of [
      `deno task --help design:lint-runbook ${LLC_MD}`,
      `deno task -h design:lint-runbook ${LLC_MD}`,
      `deno task --eval design:lint-runbook ${LLC_MD}`,
      `deno task --config deno.json --help design:lint-runbook ${LLC_MD}`,
    ]
  ) {
    assertEquals(lintRunbookInvocationPath(command), undefined, command);
    assertEquals(blockerRendersRunbook(`\`${command}\``, LLC_MD, homeEnv), false, command);
  }
  for (
    const command of [
      `deno task --config ~/WebJamApps/web-jam-tools/deno.json design:lint-runbook ${LLC_MD}`,
      `deno task --config=deno.json -q design:lint-runbook ${LLC_MD}`,
      `deno task --cwd /tmp --quiet design:lint-runbook ${LLC_MD}`,
    ]
  ) {
    assertEquals(lintRunbookInvocationPath(command), LLC_MD, command);
  }
});

// test/design_issue_lint_runbook.test.ts — web-jam-tools#743
//
// Unit and integration tests for runbook format linter: H1 title without personal names,
// sequentially numbered ## STEP N headings starting at 1, literal commands without placeholders,
// statement of what each step proves, statement of what a correct result looks like, and single action/surface per step.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import {
  findDateInRunbookFilename,
  lintAndRenderRunbookFile,
  lintRunbook,
  lintRunbookFile,
  runLintRunbookCli,
} from "../src/design-issue/lint_runbook.ts";
import { runCli } from "../src/design-issue/cli.ts";
import {
  blockerRendersRunbook,
  checkJoshBodyRunbookHtmlPages,
  lintRunbookInvocationPath,
} from "../src/shared/runbook_html_page.ts";

const FIXTURES_DIR = path.resolve(
  new URL("../test/fixtures/design-issue", import.meta.url).pathname,
);

Deno.test("lintRunbook returns valid for compliant runbook", () => {
  const validMarkdown = `# Manual Verification Runbook: Verify Feature Deployment

This runbook verifies feature deployment.

## STEP 1: Verify CLI Command

**Command:**
\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies that all tests execute cleanly.

**Expected result:**
All tests pass with exit code 0.

---

## STEP 2: Verify Lint Task

**Command:**
\`\`\`sh
deno task lint
\`\`\`

**What this proves:**
Verifies that linter reports zero errors.

**Expected result:**
Linter finishes with exit code 0.
`;

  const result = lintRunbook(validMarkdown, "runbook.md");
  assertEquals(result.valid, true);
  assertEquals(result.violations.length, 0);
});

Deno.test("lintRunbook flags personal names in H1 title", () => {
  const variations = [
    "# Josh Steps: Deno Deploy Verification",
    "# Josh: Manual Verification Runbook",
    "# Verification Runbook for Maria",
    "# Tim Steps: Deployment Guide",
    "# Henrickson Verification Walkthrough",
    "# Josh's Manual Verification Runbook",
  ];

  for (const title of variations) {
    const markdown = `${title}

## STEP 1: Run Command

**Command:**
\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies test execution.

**Expected result:**
Tests pass.
`;

    const result = lintRunbook(markdown, "runbook.md");
    assertEquals(result.valid, false, `Expected failure for title: ${title}`);
    const violation = result.violations.find((v) => v.rule === "no-personal-name-in-title");
    assertEquals(Boolean(violation), true);
  }
});

Deno.test("lintRunbook flags missing H1 title", () => {
  const markdown = `## STEP 1: Run Command

**Command:**
\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies test execution.

**Expected result:**
Tests pass.
`;

  const result = lintRunbook(markdown, "runbook.md");
  assertEquals(result.valid, false);
  const violation = result.violations.find((v) => v.rule === "require-h1-title");
  assertEquals(Boolean(violation), true);
});

Deno.test("lintRunbook flags missing step headings", () => {
  const markdown = `# Manual Verification Runbook: No Steps

This runbook has a title and description but no step headings.
`;

  const result = lintRunbook(markdown, "runbook.md");
  assertEquals(result.valid, false);
  const violation = result.violations.find((v) => v.rule === "require-step-headings");
  assertEquals(Boolean(violation), true);
});

Deno.test("lintRunbook flags malformed step headings", () => {
  const markdown = `# Manual Verification Runbook: Malformed Headings

### STEP 1: Malformed H3 Step Heading

**Command:**
\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies tests.

**Expected result:**
Tests pass.
`;

  const result = lintRunbook(markdown, "runbook.md");
  assertEquals(result.valid, false);
  const violation = result.violations.find((v) => v.rule === "malformed-step-heading");
  assertEquals(Boolean(violation), true);
});

Deno.test("lintRunbook flags non-sequential step numbering", () => {
  // Case A: Starts at STEP 2
  const docStartsAt2 = `# Manual Verification Runbook: Starts at 2

## STEP 2: First step labeled 2

**Command:**
\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies tests.

**Expected result:**
Tests pass.
`;

  const resStartsAt2 = lintRunbook(docStartsAt2, "runbook.md");
  assertEquals(resStartsAt2.valid, false);
  const v1 = resStartsAt2.violations.find((v) => v.rule === "sequential-step-numbering");
  assertEquals(Boolean(v1), true);

  // Case B: Skips step 2 (STEP 1 then STEP 3)
  const docSkips = `# Manual Verification Runbook: Skips step

## STEP 1: First

**Command:**
\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies tests.

**Expected result:**
Tests pass.

## STEP 3: Third

**Command:**
\`\`\`sh
deno task lint
\`\`\`

**What this proves:**
Verifies linter.

**Expected result:**
Linter passes.
`;

  const resSkips = lintRunbook(docSkips, "runbook.md");
  assertEquals(resSkips.valid, false);
  const v2 = resSkips.violations.find((v) => v.rule === "sequential-step-numbering");
  assertEquals(Boolean(v2), true);
});

Deno.test("lintRunbook flags placeholders in command blocks and commands", () => {
  const placeholders = [
    "<google-app-password>",
    "<token>",
    "<placeholder>",
    "<branch-name>",
    "<owner/repo>",
    "YOUR_API_KEY",
    "YOUR_TOKEN",
    "INSERT_API_KEY",
    "[placeholder]",
    "[YOUR_SECRET]",
    "TODO",
    "FIXME",
    "REPLACE_ME",
  ];

  for (const ph of placeholders) {
    const doc = `# Manual Verification Runbook: Placeholder Test

## STEP 1: Run with placeholder

**Command:**
\`\`\`sh
deno run script.ts --key ${ph}
\`\`\`

**What this proves:**
Verifies script.

**Expected result:**
Success.
`;

    const result = lintRunbook(doc, "runbook.md");
    assertEquals(result.valid, false, `Expected failure for placeholder: ${ph}`);
    const violation = result.violations.find((v) => v.rule === "no-command-placeholders");
    assertEquals(Boolean(violation), true);
  }
});

Deno.test("lintRunbook allows valid shell syntax and redirection", () => {
  const doc = `# Manual Verification Runbook: Valid Shell Syntax

## STEP 1: Complex Shell Command

**Command:**
\`\`\`sh
DISPLAY="\${DISPLAY:-:0}" google-chrome "file:///path/to/doc.html" >/dev/null 2>&1 &
cat < /dev/null
\`\`\`

**What this proves:**
Verifies that background redirection syntax is accepted cleanly.

**Expected result:**
Exit code 0.
`;

  const result = lintRunbook(doc, "runbook.md");
  assertEquals(result.valid, true);
  assertEquals(result.violations.length, 0);
});

Deno.test("lintRunbook flags missing proof statement in a step", () => {
  const doc = `# Manual Verification Runbook: Missing Proof

## STEP 1: Command without proof

**Command:**
\`\`\`sh
deno task test
\`\`\`

**Expected result:**
Tests pass.
`;

  const result = lintRunbook(doc, "runbook.md");
  assertEquals(result.valid, false);
  const violation = result.violations.find((v) => v.rule === "require-step-proof");
  assertEquals(Boolean(violation), true);
});

Deno.test("lintRunbook flags missing expected result statement in a step", () => {
  const doc = `# Manual Verification Runbook: Missing Expected Result

## STEP 1: Command without expected result

**Command:**
\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies tests.
`;

  const result = lintRunbook(doc, "runbook.md");
  assertEquals(result.valid, false);
  const violation = result.violations.find((v) => v.rule === "require-expected-result");
  assertEquals(Boolean(violation), true);
});

Deno.test("lintRunbook flags multiple distinct command blocks in one step", () => {
  const doc = `# Manual Verification Runbook: Multiple Command Blocks

## STEP 1: Step with two commands

\`\`\`sh
cd /home/joshua/WebJamApps/web-jam-tools
\`\`\`

Now run:

\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies tests.

**Expected result:**
Tests pass.
`;

  const result = lintRunbook(doc, "runbook.md");
  assertEquals(result.valid, false);
  const violation = result.violations.find((v) => v.rule === "single-action-per-step");
  assertEquals(Boolean(violation), true);
});

Deno.test("lintRunbook flags multiple numbered sub-actions in one step", () => {
  const doc = `# Manual Verification Runbook: Numbered Sub Actions

## STEP 1: Multiple Sub Actions

1. Open CircleCI dashboard.
2. Verify DENO_DEPLOY_TOKEN environment variable.

**What this proves:**
Verifies token.

**Expected result:**
Token exists.
`;

  const result = lintRunbook(doc, "runbook.md");
  assertEquals(result.valid, false);
  const violation = result.violations.find((v) => v.rule === "single-action-per-step");
  assertEquals(Boolean(violation), true);
});

Deno.test("lintRunbook flags multiple surfaces in one step", () => {
  const doc = `# Manual Verification Runbook: Multiple Surfaces

## STEP 1: Multi Surface Step

**Surface:** Terminal / Web Browser

**Command:**
\`\`\`sh
curl https://example.com
\`\`\`

**What this proves:**
Verifies endpoint.

**Expected result:**
HTTP 200.
`;

  const result = lintRunbook(doc, "runbook.md");
  assertEquals(result.valid, false);
  const violation = result.violations.find((v) => v.rule === "single-surface-per-step");
  assertEquals(Boolean(violation), true);
});

Deno.test("lintRunbookFile throws when path is missing or empty", async () => {
  await assertRejects(
    async () => {
      await lintRunbookFile("");
    },
    Error,
    "Runbook path is required",
  );

  await assertRejects(
    async () => {
      await lintRunbookFile("   ");
    },
    Error,
    "Runbook path is required",
  );
});

Deno.test("lintRunbookFile throws when file does not exist", async () => {
  await assertRejects(
    async () => {
      await lintRunbookFile("/tmp/non-existent-runbook-12345.md");
    },
    Error,
    "Runbook not found or cannot be read",
  );
});

Deno.test("lintRunbookFile throws when file is empty", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-empty-" });
  const emptyPath = path.join(tempDir, "empty.md");
  await Deno.writeTextFile(emptyPath, "   \n\n\t  ");

  try {
    await assertRejects(
      async () => {
        await lintRunbookFile(emptyPath);
      },
      Error,
      "is empty",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("lintRunbookFile passes valid fixture valid-runbook.md", async () => {
  const validFixturePath = path.join(FIXTURES_DIR, "valid-runbook.md");
  const result = await lintRunbookFile(validFixturePath);
  assertEquals(result.valid, true);
  assertEquals(result.violations.length, 0);
});

Deno.test("lintRunbookFile fails invalid fixture invalid-runbook.md with all violations", async () => {
  const invalidFixturePath = path.join(FIXTURES_DIR, "invalid-runbook.md");
  const result = await lintRunbookFile(invalidFixturePath);
  assertEquals(result.valid, false);

  const rulesViolated = result.violations.map((v) => v.rule);
  assertEquals(rulesViolated.includes("no-personal-name-in-title"), true);
  assertEquals(rulesViolated.includes("no-command-placeholders"), true);
  assertEquals(rulesViolated.includes("require-expected-result"), true);
  assertEquals(rulesViolated.includes("sequential-step-numbering"), true);
  assertEquals(rulesViolated.includes("single-surface-per-step"), true);
});

Deno.test("lintRunbookFile correctly flags individual invalid fixtures", async () => {
  const fixtures: Record<string, string> = {
    "invalid-runbook-personal-name.md": "no-personal-name-in-title",
    "invalid-runbook-no-steps.md": "require-step-headings",
    "invalid-runbook-non-sequential.md": "sequential-step-numbering",
    "invalid-runbook-placeholders.md": "no-command-placeholders",
    "invalid-runbook-missing-proof.md": "require-step-proof",
    "invalid-runbook-missing-expected.md": "require-expected-result",
    "invalid-runbook-multiple-actions.md": "single-action-per-step",
    "invalid-runbook-sub-actions.md": "single-action-per-step",
    "invalid-runbook-multiple-surfaces.md": "single-surface-per-step",
  };

  for (const [filename, expectedRule] of Object.entries(fixtures)) {
    const fixturePath = path.join(FIXTURES_DIR, filename);
    const result = await lintRunbookFile(fixturePath);
    assertEquals(result.valid, false, `Expected ${filename} to be invalid`);
    const hasExpectedRule = result.violations.some((v) => v.rule === expectedRule);
    assertEquals(
      hasExpectedRule,
      true,
      `Expected ${filename} to have violation for rule ${expectedRule}`,
    );
  }
});

Deno.test("runLintRunbookCli handles --help cleanly", async () => {
  const exitCode = await runLintRunbookCli(["--help"]);
  assertEquals(exitCode, 0);
});

Deno.test("runLintRunbookCli returns exit code 1 when runbook argument is missing", async () => {
  const exitCode = await runLintRunbookCli([]);
  assertEquals(exitCode, 1);
});

Deno.test("runLintRunbookCli returns exit code 1 when file does not exist", async () => {
  const exitCode = await runLintRunbookCli(["/tmp/non-existent-runbook-999.md"]);
  assertEquals(exitCode, 1);
});

Deno.test("runLintRunbookCli exits 0 for valid fixture and renders dark-mode HTML beside it", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-cli-valid-" });
  const tempRunbookPath = path.join(tempDir, "valid-runbook.md");
  await Deno.copyFile(path.join(FIXTURES_DIR, "valid-runbook.md"), tempRunbookPath);

  try {
    const exitCode = await runLintRunbookCli([tempRunbookPath]);
    assertEquals(exitCode, 0);

    const htmlPath = path.join(tempDir, "valid-runbook.html");
    const html = await Deno.readTextFile(htmlPath);
    assertStringIncludes(html, '<html lang="en" data-theme="dark">');
    assertStringIncludes(html, "Verify Gate 1 Design Document Rendering");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runLintRunbookCli exits 1 for invalid fixture and does not render HTML", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-cli-invalid-" });
  const tempRunbookPath = path.join(tempDir, "invalid-runbook.md");
  await Deno.copyFile(path.join(FIXTURES_DIR, "invalid-runbook.md"), tempRunbookPath);

  try {
    const exitCode = await runLintRunbookCli([tempRunbookPath]);
    assertEquals(exitCode, 1);

    const htmlPath = path.join(tempDir, "invalid-runbook.html");
    await assertRejects(
      async () => {
        await Deno.stat(htmlPath);
      },
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runLintRunbookCli supports --json flag", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-cli-json-" });
  const tempRunbookPath = path.join(tempDir, "valid-runbook.md");
  await Deno.copyFile(path.join(FIXTURES_DIR, "valid-runbook.md"), tempRunbookPath);

  try {
    const exitCode = await runLintRunbookCli([tempRunbookPath, "--json"]);
    assertEquals(exitCode, 0);
    const htmlStat = await Deno.stat(path.join(tempDir, "valid-runbook.html"));
    assertEquals(htmlStat.isFile, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("cli.ts routes lint-runbook subcommand correctly", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-route-" });
  const tempValidPath = path.join(tempDir, "valid-runbook.md");
  await Deno.copyFile(path.join(FIXTURES_DIR, "valid-runbook.md"), tempValidPath);

  try {
    const exitCodeValid = await runCli(["lint-runbook", tempValidPath]);
    assertEquals(exitCodeValid, 0);

    const htmlStat = await Deno.stat(path.join(tempDir, "valid-runbook.html"));
    assertEquals(htmlStat.isFile, true);

    const invalidFixturePath = path.join(FIXTURES_DIR, "invalid-runbook.md");
    const exitCodeInvalid = await runCli(["lint-runbook", invalidFixturePath]);
    assertEquals(exitCodeInvalid, 1);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("deno.json defines design:lint-runbook task", async () => {
  const denoJsonContent = await Deno.readTextFile(
    new URL("../deno.json", import.meta.url).pathname,
  );
  const config = JSON.parse(denoJsonContent);

  assertEquals(typeof config.tasks["design:lint-runbook"], "string");
  assertStringIncludes(config.tasks["design:lint-runbook"], "src/design-issue/cli.ts lint-runbook");
});

const COMPLIANT_RUNBOOK_BODY = `# Manual Verification Runbook: Cloudflare DNS Check

## STEP 1: Verify DNS Record

**Command:**
\`\`\`sh
deno task test
\`\`\`

**What this proves:**
Verifies DNS verification script passes.

**Expected result:**
Exit code 0.
`;

Deno.test("findDateInRunbookFilename detects dates in basename and ignores parent folders and benign numbers", () => {
  assertEquals(
    findDateInRunbookFilename("/tmp/2026-10-25/cloudflare-setup-runbook.md"),
    null,
  );
  assertEquals(
    findDateInRunbookFilename("node-22-oauth2-phase-2-runbook.md"),
    null,
  );
  assertEquals(
    findDateInRunbookFilename("setup-manual-steps-2026-10-25.md"),
    "2026-10-25",
  );
  assertEquals(
    findDateInRunbookFilename("setup-runbook-2026_10_25.md"),
    "2026_10_25",
  );
  assertEquals(
    findDateInRunbookFilename("setup-runbook-2026.10.25.md"),
    "2026.10.25",
  );
  assertEquals(
    findDateInRunbookFilename("setup-runbook-10-25-2026.md"),
    "10-25-2026",
  );
  assertEquals(
    findDateInRunbookFilename("setup-runbook-20261025.md"),
    "20261025",
  );
  assertEquals(
    findDateInRunbookFilename("setup-runbook-2026-02-03copy.md"),
    "2026-02-03",
  );
  assertEquals(
    findDateInRunbookFilename("topic-runbook-2026-10.md"),
    "2026-10",
  );
  assertEquals(
    findDateInRunbookFilename("topic-runbook-2026_10.md"),
    "2026_10",
  );
  assertEquals(
    findDateInRunbookFilename("topic-runbook-12345678.md"),
    null,
  );
});

Deno.test("lintRunbook rejects dated filenames when rejectDatedFilename is enabled", () => {
  const datedNames = [
    "standing-preamble-manual-steps-2026-10-03.md",
    "hooks-firing-probe-runbook-2026-09-16.md",
    "topic-runbook-2026_10_25.md",
    "topic-runbook-20261025.md",
    "topic-10-25-2026-runbook.md",
  ];

  for (const name of datedNames) {
    const res = lintRunbook(COMPLIANT_RUNBOOK_BODY, name, { rejectDatedFilename: true });
    assertEquals(res.valid, false, `Expected dated filename ${name} to fail`);
    assertEquals(
      res.violations.some((v) => v.rule === "no-dated-runbook-name"),
      true,
      `Expected no-dated-runbook-name violation for ${name}`,
    );
  }
});

Deno.test("runLintRunbookCli refuses dated runbook filenames and renders nothing", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-dated-" });
  const datedPath = path.join(tempDir, "cloudflare-setup-manual-steps-2026-10-25.md");
  await Deno.writeTextFile(datedPath, COMPLIANT_RUNBOOK_BODY);

  try {
    const exitCode = await runLintRunbookCli([datedPath]);
    assertEquals(exitCode, 1);

    const htmlPath = path.join(tempDir, "cloudflare-setup-manual-steps-2026-10-25.html");
    await assertRejects(
      async () => {
        await Deno.stat(htmlPath);
      },
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runLintRunbookCli re-renders dark HTML page when runbook is edited and re-checked", async () => {
  const datedParent = await Deno.makeTempDir({ prefix: "lint-runbook-2026-10-25-" });
  const runbookPath = path.join(datedParent, "cloudflare-dns-node-22-runbook.md");
  const htmlPath = path.join(datedParent, "cloudflare-dns-node-22-runbook.html");
  await Deno.writeTextFile(runbookPath, COMPLIANT_RUNBOOK_BODY);

  try {
    const firstCode = await runLintRunbookCli([runbookPath]);
    assertEquals(firstCode, 0);
    const firstHtml = await Deno.readTextFile(htmlPath);
    assertStringIncludes(firstHtml, '<html lang="en" data-theme="dark">');
    assertStringIncludes(firstHtml, "Verify DNS Record");

    const updatedBody = COMPLIANT_RUNBOOK_BODY.replace(
      "Verify DNS Record",
      "Verify Updated DNS Record",
    );
    await Deno.writeTextFile(runbookPath, updatedBody);

    const secondCode = await runLintRunbookCli([runbookPath]);
    assertEquals(secondCode, 0);
    const secondHtml = await Deno.readTextFile(htmlPath);
    assertStringIncludes(secondHtml, '<html lang="en" data-theme="dark">');
    assertStringIncludes(secondHtml, "Verify Updated DNS Record");
    assert(!secondHtml.includes("Verify DNS Record<"), "Expected stale heading to be replaced");
  } finally {
    await Deno.remove(datedParent, { recursive: true });
  }
});

Deno.test("Outcome 3 (cannot tell): design:lint-runbook fails closed on unreadable inputs and failed HTML writes", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-cannot-tell-" });

  try {
    // 1. Directory instead of file
    await assertRejects(
      async () => {
        await lintRunbookFile(tempDir);
      },
      Error,
      "not a regular file",
    );
    assertEquals(await runLintRunbookCli([tempDir]), 1);

    // 2. Invalid UTF-8 bytes
    const badUtf8Path = path.join(tempDir, "bad-utf8-runbook.md");
    await Deno.writeFile(badUtf8Path, new Uint8Array([0xff, 0xfe, 0x00]));
    await assertRejects(
      async () => {
        await lintRunbookFile(badUtf8Path);
      },
      Error,
      "cannot be read",
    );
    assertEquals(await runLintRunbookCli([badUtf8Path]), 1);
    await assertRejects(
      async () => {
        await Deno.stat(path.join(tempDir, "bad-utf8-runbook.html"));
      },
      Deno.errors.NotFound,
    );

    // 3. Renderer produces empty HTML or non-dark HTML -> fails closed and writes nothing
    const validPath = path.join(tempDir, "valid-topic-runbook.md");
    await Deno.writeTextFile(validPath, COMPLIANT_RUNBOOK_BODY);
    await assertRejects(
      async () => {
        await lintAndRenderRunbookFile(validPath, { renderImpl: () => "" });
      },
      Error,
      "empty",
    );
    await assertRejects(
      async () => {
        await lintAndRenderRunbookFile(validPath, {
          renderImpl: () => '<html lang="en" data-theme="light"><body>ok</body></html>',
        });
      },
      Error,
      'data-theme="dark"',
    );
    assertEquals(await runLintRunbookCli([validPath], { renderImpl: () => "" }), 1);
    await assertRejects(
      async () => {
        await Deno.stat(path.join(tempDir, "valid-topic-runbook.html"));
      },
      Deno.errors.NotFound,
    );

    // 4. Unwritable HTML destination (HTML path is an existing directory) -> refuses cleanly
    const blockedPath = path.join(tempDir, "blocked-write-runbook.md");
    const blockedHtmlDir = path.join(tempDir, "blocked-write-runbook.html");
    await Deno.writeTextFile(blockedPath, COMPLIANT_RUNBOOK_BODY);
    await Deno.mkdir(blockedHtmlDir);
    await assertRejects(
      async () => {
        await lintAndRenderRunbookFile(blockedPath);
      },
      Error,
      "Cannot write rendered runbook HTML",
    );
    assertEquals(await runLintRunbookCli([blockedPath]), 1);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("design:lint-runbook removes existing sibling HTML when a re-check fails or render fails", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-stale-html-" });
  const runbookPath = path.join(tempDir, "cloudflare-setup-runbook.md");
  const htmlPath = path.join(tempDir, "cloudflare-setup-runbook.html");

  try {
    // 1. Pass initially -> HTML is written.
    await Deno.writeTextFile(runbookPath, COMPLIANT_RUNBOOK_BODY);
    assertEquals(await runLintRunbookCli([runbookPath]), 0);
    assertEquals((await Deno.stat(htmlPath)).isFile, true);

    // 2. Edit into a failing state (remove Expected result) -> re-check exits 1 and removes stale HTML.
    const failingBody = COMPLIANT_RUNBOOK_BODY.replace(
      /\*\*Expected result:\*\*[\s\S]*$/,
      "",
    );
    await Deno.writeTextFile(runbookPath, failingBody);
    assertEquals(await runLintRunbookCli([runbookPath]), 1);
    await assertRejects(
      async () => {
        await Deno.stat(htmlPath);
      },
      Deno.errors.NotFound,
    );

    // 3. Pass again, then fail during render (non-dark output) -> stale HTML is removed.
    await Deno.writeTextFile(runbookPath, COMPLIANT_RUNBOOK_BODY);
    assertEquals(await runLintRunbookCli([runbookPath]), 0);
    assertEquals((await Deno.stat(htmlPath)).isFile, true);
    assertEquals(
      await runLintRunbookCli([runbookPath], {
        renderImpl: () => '<html lang="en" data-theme="light"><body>ok</body></html>',
      }),
      1,
    );
    await assertRejects(
      async () => {
        await Deno.stat(htmlPath);
      },
      Deno.errors.NotFound,
    );

    // 4. Pass again, then empty the runbook file -> re-check exits 1 and removes stale HTML.
    await Deno.writeTextFile(runbookPath, COMPLIANT_RUNBOOK_BODY);
    assertEquals(await runLintRunbookCli([runbookPath]), 0);
    assertEquals((await Deno.stat(htmlPath)).isFile, true);
    await Deno.writeTextFile(runbookPath, "   \n");
    assertEquals(await runLintRunbookCli([runbookPath]), 1);
    await assertRejects(
      async () => {
        await Deno.stat(htmlPath);
      },
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("design:lint-runbook embeds local images beside the runbook via docDir", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-local-image-" });
  const runbookPath = path.join(tempDir, "dashboard-walkthrough-runbook.md");
  const htmlPath = path.join(tempDir, "dashboard-walkthrough-runbook.html");
  const imagePath = path.join(tempDir, "screenshot.png");

  // Minimal valid 1x1 transparent PNG bytes.
  const pngBytes = new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
    0x01,
    0x08,
    0x06,
    0x00,
    0x00,
    0x00,
    0x1f,
    0x15,
    0xc4,
    0x89,
    0x00,
    0x00,
    0x00,
    0x0a,
    0x49,
    0x44,
    0x41,
    0x54,
    0x78,
    0x9c,
    0x63,
    0x00,
    0x01,
    0x00,
    0x00,
    0x05,
    0x00,
    0x01,
    0x0d,
    0x0a,
    0x2d,
    0xb4,
    0x00,
    0x00,
    0x00,
    0x00,
    0x49,
    0x45,
    0x4e,
    0x44,
    0xae,
    0x42,
    0x60,
    0x82,
  ]);
  await Deno.writeFile(imagePath, pngBytes);

  const runbookWithImage = `# Manual Verification Runbook: Dashboard Check

![Dashboard Screenshot](screenshot.png)

## STEP 1: Inspect Dashboard Setting

**Command:**
\`\`\`sh
deno task check
\`\`\`

**What this proves:**
Verifies dashboard configuration matches the screenshot.

**Expected result:**
Rendered screenshot appears cleanly with exit code 0.
`;
  await Deno.writeTextFile(runbookPath, runbookWithImage);

  try {
    const exitCode = await runLintRunbookCli([runbookPath]);
    assertEquals(exitCode, 0);
    const html = await Deno.readTextFile(htmlPath);
    assertStringIncludes(html, '<img src="data:image/png;base64,');
    assertStringIncludes(html, 'alt="Dashboard Screenshot"');
    assert(!html.includes("![Dashboard Screenshot](screenshot.png)"));
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("a file:// runbook path the HTML page check accepts from a blocker renders through design:lint-runbook (web-jam-tools#2095)", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-file-uri-" });
  try {
    const opsDir = path.join(tempDir, "My Ops");
    await Deno.mkdir(opsDir);
    const runbookPath = path.join(opsDir, "valid-runbook.md");
    await Deno.copyFile(path.join(FIXTURES_DIR, "valid-runbook.md"), runbookPath);
    const uri = `file://${encodeURI(runbookPath)}`;
    const blockerBody = `Render it with \`deno task design:lint-runbook ${uri}\`.`;

    // The guard reads the blocker's command as rendering exactly this runbook...
    assertEquals(blockerRendersRunbook(blockerBody, runbookPath), true);
    const argument = lintRunbookInvocationPath(`deno task design:lint-runbook ${uri}`);
    assertEquals(argument, uri);

    // ...and the task, given that same argument, lints and renders the page beside it.
    assertEquals(await runLintRunbookCli([argument!]), 0);
    const html = await Deno.readTextFile(path.join(opsDir, "valid-runbook.html"));
    assertStringIncludes(html, '<html lang="en" data-theme="dark">');

    // The Josh issue naming the runbook now passes on the rendered page itself.
    await checkJoshBodyRunbookHtmlPages(`Run \`${runbookPath}\`.`);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("an undecodable file:// runbook path fails in the task and never satisfies the HTML page check (web-jam-tools#2095)", async () => {
  const uri = "file:///tmp/bad%E0%A4%A-runbook.md";
  assertEquals(await runLintRunbookCli([uri]), 1);
  await assertRejects(
    () => lintAndRenderRunbookFile(uri),
    Error,
    "Cannot decode file:// runbook path",
  );
  assertEquals(
    blockerRendersRunbook(
      `\`deno task design:lint-runbook ${uri}\``,
      "/tmp/bad%E0%A4%A-runbook.md",
    ),
    false,
  );
});

Deno.test("design:lint-runbook refuses a file:// URL naming another host and leaves local files alone (web-jam-tools#2095)", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "lint-runbook-remote-uri-" });
  const cwd = Deno.cwd();
  try {
    // Before the fix, file://otherhost/x-runbook.md resolved to <cwd>/otherhost/x-runbook.md.
    Deno.chdir(tempDir);
    await Deno.mkdir(path.join(tempDir, "otherhost"));
    const strayHtml = path.join(tempDir, "otherhost", "x-runbook.html");
    await Deno.writeTextFile(strayHtml, "<html></html>");
    await Deno.copyFile(
      path.join(FIXTURES_DIR, "valid-runbook.md"),
      path.join(tempDir, "otherhost", "x-runbook.md"),
    );
    const uri = "file://otherhost/x-runbook.md";
    assertEquals(await runLintRunbookCli([uri]), 1);
    await assertRejects(
      () => lintAndRenderRunbookFile(uri),
      Error,
      "only a local absolute file URL",
    );
    assertEquals(await Deno.readTextFile(strayHtml), "<html></html>");
  } finally {
    Deno.chdir(cwd);
    await Deno.remove(tempDir, { recursive: true });
  }
});

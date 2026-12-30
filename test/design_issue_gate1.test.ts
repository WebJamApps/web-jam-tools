// test/design_issue_gate1.test.ts — web-jam-tools#741
//
// Unit and integration tests for Gate 1 helper: render, headless screenshot layout verification,
// and Chrome launch wiring.

import { assertEquals, assertFalse, assertRejects, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import {
  classifyTopicMatch,
  compareDesignDocMatches,
  defaultOpenBrowserImpl,
  defaultScreenshotImpl,
  DesignDocResolutionRefusal,
  expandHome,
  extractDateFromFilename,
  extractTopicFromText,
  findExistingDesignDoc,
  findExistingDesignDocs,
  formatMajorRevisionPrompt,
  isDesignDocFilename,
  isThemeLevelDesignDoc,
  matchesTopic,
  matchThemeFolder,
  normalizeThemeName,
  normalizeTopicSlug,
  parseDecisionsRecord,
  refuseRedundantDesignDoc,
  resolveCanonicalDesignDoc,
  resolveDesignDocsRoot,
  resolveHtmlPath,
  runGate1,
  TOPIC_MATCH_SOURCE_PRECEDENCE,
  type TopicMatchSource,
} from "../src/design-issue/gate1.ts";
import { runCandidatesCli } from "../src/design-issue/candidates.ts";
import { runCli, runGate1Cli, runMatchDesignCli } from "../src/design-issue/cli.ts";
import {
  approveGate1Record,
  getGate1ApprovedCopyPath,
  getGate1RecordPath,
  getGate1Status,
  loadGate1Record,
  openGate1Record,
  recordSweepNote,
  syncApprovedCopyOnMatch,
} from "../src/design-issue/gate1_record.ts";
import {
  extractSearchableLines,
  findChangedTermHits,
  hasDecisionRowDated,
  hasRevisionRowDated,
} from "../src/design-issue/sweep_other_designs.ts";
import { toLocalIsoDate } from "../src/design-issue/lint_doc.ts";

// A minimal document that still satisfies design:lint-doc's required sections (web-jam-tools#815)
// — used by tests below that are exercising gate1's render/screenshot/browser mechanics, not the
// linter itself, so the fixture just needs to pass rather than being representative content. The
// Proved date is computed at load time (web-jam-tools#1025) so this fixture never goes stale.
const TODAY = new Date().toISOString().slice(0, 10);
const MINIMAL_LINT_CLEAN_DOC = `# Test

## Section
Content

## Both surfaces
Identical on Claude Code, agy, and Codex.

## Load-bearing premises
| Premise | Proof | Proved |
|---|---|---|
| This is a test fixture, not a real design | Read this file | ${TODAY} |
`;

Deno.test("stored premise case q: Gate 1 prints 2 fresh, 3 carried and the source approval date", async () => {
  const temp = await Deno.makeTempDir({ prefix: "gate1-carried-counts-" });
  const docPath = path.join(temp, "fixture.md");
  const stateDir = path.join(temp, "state");
  const rows = [
    { premise: "P3", proof: "proof three", proved: "2026-10-03" },
    { premise: "P4", proof: "proof four", proved: "2026-10-03" },
    { premise: "P5", proof: "proof five", proved: "2026-10-03" },
  ];
  const logs: string[] = [];
  const original = console.log;
  try {
    await Deno.mkdir(stateDir);
    const doc =
      `# Fixture\n\n## Both surfaces\nClaude Code, agy and Codex.\n\n## Load-bearing premises\n| Premise | Proof | Proved |\n|---|---|---|\n| P1 | proof one | 2026-10-10 |\n| P2 | proof two | 2026-10-10 |\n${
        rows.map((row) => `| ${row.premise} | ${row.proof} | ${row.proved} |`).join("\n")
      }\n`;
    await Deno.writeTextFile(docPath, doc);
    const recordPath = getGate1RecordPath(docPath, stateDir);
    for (const source of ["approval", "adoption"]) {
      await Deno.writeTextFile(
        recordPath,
        JSON.stringify({
          docPath,
          presentedAt: "2026-10-03T12:00:00Z",
          presentedFingerprint: "fixture",
          approvedAt: "2026-10-03T12:00:00Z",
          approvedFingerprint: "fixture",
          premiseRows: rows,
          premiseRowsSource: source,
          premiseRowsStoredAt: "2026-10-03T12:00:00Z",
        }),
      );
      console.log = (...args: unknown[]) => logs.push(args.join(" "));
      assertEquals(
        await runGate1Cli([docPath, "--state-dir", stateDir, "--no-open"], {
          nowImpl: () => new Date("2026-10-10T12:00:00Z"),
          screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
        }),
        0,
      );
      assertStringIncludes(
        logs.join("\n"),
        `Premise rows: 2 fresh, 3 carried (from ${source} 2026-10-03)`,
      );
      const record = await loadGate1Record(docPath, { stateDir });
      assertEquals(record?.premiseRows, rows);
      assertEquals(record?.approvedAt, undefined);
    }
  } finally {
    console.log = original;
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("expandHome expands leading tilde to home directory", () => {
  const home = Deno.env.get("HOME") || "/home/joshua";
  assertEquals(expandHome("~/Dropbox/test.md"), `${home}/Dropbox/test.md`);
  assertEquals(expandHome("~"), home);
  assertEquals(expandHome("/var/log/test.md"), "/var/log/test.md");
  assertEquals(expandHome("relative/path.md"), "relative/path.md");
});

Deno.test("resolveHtmlPath replaces .md extension with .html or appends .html", () => {
  const home = Deno.env.get("HOME") || "/home/joshua";
  assertEquals(
    resolveHtmlPath("~/Dropbox/doc.md"),
    path.resolve(`${home}/Dropbox/doc.html`),
  );
  assertEquals(
    resolveHtmlPath("/tmp/sample-design.MD"),
    path.resolve("/tmp/sample-design.html"),
  );
  assertEquals(
    resolveHtmlPath("/tmp/sample-design"),
    path.resolve("/tmp/sample-design.html"),
  );
});

Deno.test("runGate1 throws when docPath is empty or missing", async () => {
  await assertRejects(
    async () => {
      await runGate1({ docPath: "" });
    },
    Error,
    "Design document path is required",
  );

  await assertRejects(
    async () => {
      await runGate1({ docPath: "   " });
    },
    Error,
    "Design document path is required",
  );
});

Deno.test("runGate1 throws when design document does not exist", async () => {
  const nonExistentPath = "/tmp/non-existent-gate1-doc-12345.md";
  await assertRejects(
    async () => {
      await runGate1({ docPath: nonExistentPath });
    },
    Error,
    "Design document not found or cannot be read",
  );
});

Deno.test("runGate1 throws when design document is empty", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-empty-" });
  const emptyDocPath = path.join(tempDir, "empty.md");
  await Deno.writeTextFile(emptyDocPath, "   \n\n  \t  ");

  try {
    await assertRejects(
      async () => {
        await runGate1({ docPath: emptyDocPath });
      },
      Error,
      "is empty",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 refuses to render or open a document that fails design:lint-doc", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-lint-fail-" });
  const docPath = path.join(tempDir, "doc.md");
  // Missing '## Both surfaces' and '## Load-bearing premises' — fails design:lint-doc.
  await Deno.writeTextFile(docPath, "# Test\n\n## Section\nContent");

  let screenshotCalled = false;
  let browserCalled = false;

  try {
    await assertRejects(
      async () => {
        await runGate1({
          docPath,
          screenshotImpl: () => {
            screenshotCalled = true;
            return Promise.resolve({ sizeBytes: 100 });
          },
          openBrowserImpl: () => {
            browserCalled = true;
            return Promise.resolve();
          },
        });
      },
      Error,
      "failed design:lint-doc",
    );

    // Refusal happens before rendering — neither the screenshot nor the browser step ever runs,
    // and no HTML file is written (web-jam-tools#815 acceptance criterion 5: "cannot be bypassed
    // by invoking design:gate1 directly").
    assertEquals(screenshotCalled, false);
    assertEquals(browserCalled, false);
    const htmlPath = path.join(tempDir, "doc.html");
    const htmlExists = await Deno.stat(htmlPath).then(() => true).catch(() => false);
    assertEquals(htmlExists, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1's refusal names each design:lint-doc violation", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-lint-fail-detail-" });
  const docPath = path.join(tempDir, "doc.md");
  await Deno.writeTextFile(docPath, "# Test\n\nStatus: Draft\n\n## Section\nContent");

  try {
    await assertRejects(
      async () => {
        await runGate1({ docPath });
      },
      Error,
      "no-status-line",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 refuses to render or open a document that fails design:verify-citations", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-citations-fail-" });
  const docPath = path.join(tempDir, "doc.md");
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  let screenshotCalled = false;
  let browserCalled = false;

  try {
    await assertRejects(
      async () => {
        await runGate1({
          docPath,
          screenshotImpl: () => {
            screenshotCalled = true;
            return Promise.resolve({ sizeBytes: 100 });
          },
          openBrowserImpl: () => {
            browserCalled = true;
            return Promise.resolve();
          },
          verifyCitationsImpl: () =>
            Promise.resolve({
              docPath,
              valid: false,
              violations: [
                {
                  rule: "drifted-citation-title",
                  message: "stubbed failure for test",
                  line: 1,
                },
              ],
            }),
        });
      },
      Error,
      "failed design:verify-citations",
    );

    assertEquals(screenshotCalled, false);
    assertEquals(browserCalled, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 proceeds past design:verify-citations when the stubbed check passes", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-citations-pass-" });
  const docPath = path.join(tempDir, "doc.md");
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  let verifyCitationsCalled = false;

  try {
    const result = await runGate1({
      docPath,
      noOpen: true,
      screenshotImpl: () => Promise.resolve({ sizeBytes: 100 }),
      verifyCitationsImpl: (_content, resultDocPath) => {
        verifyCitationsCalled = true;
        return Promise.resolve({ docPath: resultDocPath, valid: true, violations: [] });
      },
    });

    assertEquals(verifyCitationsCalled, true);
    assertEquals(result.opened, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("cli.ts's design:gate1 subcommand also refuses a document that fails design:lint-doc", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-cli-lint-fail-" });
  const docPath = path.join(tempDir, "doc.md");
  await Deno.writeTextFile(docPath, "# Test\n\n## Section\nContent");

  try {
    const exitCode = await runCli([docPath, "--no-open"]);
    assertEquals(exitCode, 1);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 renders HTML, verifies screenshot with stub, and opens browser", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-full-" });
  const docPath = path.join(tempDir, "sample-design-2026-08-23.md");
  const expectedHtmlPath = path.join(tempDir, "sample-design-2026-08-23.html");
  const customScreenshotPath = path.join(tempDir, "custom-screenshot.png");

  const markdownContent = `# Sample Feature Design

## Overview
This is a sample design document for testing Gate 1 automation.

| Component | Status |
| --- | --- |
| Gate 1 | In Progress |

## Both surfaces
Works on Claude Code, Antigravity, and Codex.

## Load-bearing premises
| Premise | Proof | Proved |
|---|---|---|
| Gate 1 automation renders markdown to HTML | Read render_design_doc.ts's output format | ${TODAY} |
`;

  await Deno.writeTextFile(docPath, markdownContent);

  let screenshotInvokedWithHtml = "";
  let screenshotInvokedWithDest = "";
  let browserOpenedWithHtml = "";
  let browserOpenedWithDisplay = "";

  try {
    const result = await runGate1({
      docPath,
      screenshotPath: customScreenshotPath,
      screenshotImpl: (htmlPath, screenshotPath) => {
        screenshotInvokedWithHtml = htmlPath;
        screenshotInvokedWithDest = screenshotPath;
        return Promise.resolve({ sizeBytes: 12345 });
      },
      openBrowserImpl: (htmlPath, display) => {
        browserOpenedWithHtml = htmlPath;
        browserOpenedWithDisplay = display || "";
        return Promise.resolve();
      },
      display: ":1",
    });

    assertEquals(result.docPath, path.resolve(docPath));
    assertEquals(result.htmlPath, expectedHtmlPath);
    assertEquals(result.screenshotPath, customScreenshotPath);
    assertEquals(result.screenshotSizeBytes, 12345);
    assertEquals(result.opened, true);

    // Verify HTML was written to disk
    const writtenHtml = await Deno.readTextFile(expectedHtmlPath);
    assertStringIncludes(writtenHtml, "<title>Sample Feature Design</title>");
    assertStringIncludes(writtenHtml, '<h2 id="overview">Overview</h2>');
    assertStringIncludes(writtenHtml, '<h2 id="both-surfaces">Both surfaces</h2>');

    // Verify screenshot runner inputs
    assertEquals(screenshotInvokedWithHtml, expectedHtmlPath);
    assertEquals(screenshotInvokedWithDest, customScreenshotPath);

    // Verify browser runner inputs
    assertEquals(browserOpenedWithHtml, expectedHtmlPath);
    assertEquals(browserOpenedWithDisplay, ":1");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 skips browser launch when noOpen is true", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-noopen-" });
  const docPath = path.join(tempDir, "doc.md");
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  let browserOpened = false;

  try {
    const result = await runGate1({
      docPath,
      noOpen: true,
      screenshotImpl: () => Promise.resolve({ sizeBytes: 100 }),
      openBrowserImpl: () => {
        browserOpened = true;
        return Promise.resolve();
      },
    });

    assertEquals(result.opened, false);
    assertEquals(browserOpened, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 fails loudly when screenshot verification fails", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-fail-shot-" });
  const docPath = path.join(tempDir, "doc.md");
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    await assertRejects(
      async () => {
        await runGate1({
          docPath,
          screenshotImpl: () => Promise.reject(new Error("Headless screenshot crashed")),
        });
      },
      Error,
      "Headless screenshot crashed",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 fails loudly when browser launch fails", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-fail-browser-" });
  const docPath = path.join(tempDir, "doc.md");
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    await assertRejects(
      async () => {
        await runGate1({
          docPath,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 200 }),
          openBrowserImpl: () => Promise.reject(new Error("Chrome failed to launch")),
        });
      },
      Error,
      "Chrome failed to launch",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// --- "Chrome launch detached session" (web-jam-tools#1887) ---

const DARK_MODE_HTML = `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head><title>Test</title></head>
<body><h1>Test</h1></body>
</html>
`;

async function gate1RecordExists(docPath: string, stateDir: string): Promise<boolean> {
  return await Deno.stat(getGate1RecordPath(docPath, stateDir))
    .then(() => true)
    .catch(() => false);
}

async function createExecutableStub(dir: string, name: string, body: string): Promise<string> {
  const filePath = path.join(dir, name);
  await Deno.writeTextFile(filePath, body);
  await Deno.chmod(filePath, 0o755);
  return filePath;
}

Deno.test('chrome launch case 1: lacks data-theme="dark" (or missing/empty) refuses before launching Chrome and does not open Gate 1 record', async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case1-" });
  const stateDir = path.join(tempDir, "state");
  const docPath = path.join(tempDir, "doc.md");
  await Deno.mkdir(stateDir);
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    let finderCalled = false;
    let runSyncCalled = false;
    let launchCalled = false;
    const probeDeps = {
      findExecutable: () => {
        finderCalled = true;
        return Promise.resolve("/stub/google-chrome");
      },
      isChromeRunning: () => Promise.resolve(false),
      runSync: () => {
        runSyncCalled = true;
        return Promise.resolve({ success: true, code: 0, stdout: "", stderr: "" });
      },
      launch: () => {
        launchCalled = true;
      },
    };

    // Missing file
    await assertRejects(
      () => defaultOpenBrowserImpl(path.join(tempDir, "missing.html"), ":0", probeDeps),
      Error,
      "dark-mode HTML verification failed",
    );

    // Empty file
    const emptyHtml = path.join(tempDir, "empty.html");
    await Deno.writeTextFile(emptyHtml, "   \n");
    await assertRejects(
      () => defaultOpenBrowserImpl(emptyHtml, ":0", probeDeps),
      Error,
      "dark-mode HTML verification failed",
    );

    // Non-dark <html> even when body text mentions data-theme="dark"
    const lightHtml = path.join(tempDir, "light.html");
    await Deno.writeTextFile(
      lightHtml,
      '<html lang="en" data-theme="light"><body>data-theme="dark"</body></html>',
    );
    await assertRejects(
      () => defaultOpenBrowserImpl(lightHtml, ":0", probeDeps),
      Error,
      "dark-mode HTML verification failed",
    );

    assertEquals(finderCalled, false);
    assertEquals(runSyncCalled, false);
    assertEquals(launchCalled, false);

    // Through runGate1: Gate 1 record must NOT be opened
    await assertRejects(
      () =>
        runGate1({
          docPath,
          stateDir,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
          renderDesignDocImpl: () => ({
            html: '<!DOCTYPE html><html lang="en"><body>Plain</body></html>',
            changeCount: 0,
          }),
          openBrowserDeps: probeDeps,
        }),
      Error,
      "dark-mode HTML verification failed",
    );
    assertEquals(await gate1RecordExists(docPath, stateDir), false);
    assertEquals(finderCalled, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test('chrome launch case 2: dark HTML + google-chrome on PATH + warm handoff prints "Opening in existing browser session." opens Gate 1 record', async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case2-" });
  const binDir = path.join(tempDir, "bin");
  const stateDir = path.join(tempDir, "state");
  const docPath = path.join(tempDir, "doc.md");
  await Deno.mkdir(binDir);
  await Deno.mkdir(stateDir);
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    const stubChrome = await createExecutableStub(
      binDir,
      "google-chrome",
      '#!/bin/sh\nprintf "Opening in existing browser session.\\n"\n',
    );
    const result = await runGate1({
      docPath,
      stateDir,
      display: ":99",
      screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
      openBrowserDeps: {
        env: { PATH: binDir, DISPLAY: ":1" },
        isChromeRunning: () => Promise.resolve(true),
      },
    });
    assertEquals(result.opened, true);
    assertEquals(await gate1RecordExists(docPath, stateDir), true);

    // Also verify exact args, env, and 10s timeout passed to runSync
    let capturedBin = "";
    let capturedArgs: string[] = [];
    let capturedEnv: Record<string, string> = {};
    let capturedTimeout = 0;
    const htmlPath = path.join(tempDir, "doc.html");
    await defaultOpenBrowserImpl(htmlPath, ":99", {
      env: { PATH: binDir, DISPLAY: ":1" },
      isChromeRunning: () => Promise.resolve(true),
      runSync: (bin, args, env, timeoutMs) => {
        capturedBin = bin;
        capturedArgs = args;
        capturedEnv = env;
        capturedTimeout = timeoutMs;
        return Promise.resolve({
          success: true,
          code: 0,
          stdout: "Opening in existing browser session.\n",
          stderr: "",
        });
      },
    });
    assertEquals(capturedBin, stubChrome);
    assertEquals(capturedArgs, [`file://${htmlPath}`]);
    assertEquals(capturedEnv["DISPLAY"], ":99");
    assertEquals(capturedTimeout, 10_000);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("chrome launch case 3: warm handoff exits 0 with empty stdout refuses and does not open Gate 1 record", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case3-" });
  const binDir = path.join(tempDir, "bin");
  const stateDir = path.join(tempDir, "state");
  const docPath = path.join(tempDir, "doc.md");
  await Deno.mkdir(binDir);
  await Deno.mkdir(stateDir);
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    await createExecutableStub(binDir, "google-chrome", "#!/bin/sh\nexit 0\n");
    await assertRejects(
      () =>
        runGate1({
          docPath,
          stateDir,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
          openBrowserDeps: {
            env: { PATH: binDir },
            isChromeRunning: () => Promise.resolve(true),
          },
        }),
      Error,
      "Chrome handoff could not be verified",
    );
    assertEquals(await gate1RecordExists(docPath, stateDir), false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("chrome launch case 4: warm handoff exits 1 or times out refuses and does not open Gate 1 record", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case4-" });
  const binDir = path.join(tempDir, "bin");
  const stateDir = path.join(tempDir, "state");
  const docPath = path.join(tempDir, "doc.md");
  await Deno.mkdir(binDir);
  await Deno.mkdir(stateDir);
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    // Non-zero exit (1)
    await createExecutableStub(
      binDir,
      "google-chrome",
      '#!/bin/sh\necho "display connection refused" >&2\nexit 1\n',
    );
    await assertRejects(
      () =>
        runGate1({
          docPath,
          stateDir,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
          openBrowserDeps: {
            env: { PATH: binDir },
            isChromeRunning: () => Promise.resolve(true),
          },
        }),
      Error,
      "Failed to launch Google Chrome: display connection refused",
    );
    assertEquals(await gate1RecordExists(docPath, stateDir), false);

    // Timeout via real defaultRunSync
    await createExecutableStub(
      binDir,
      "google-chrome",
      "#!/bin/sh\n/bin/sleep 5\n",
    );
    await assertRejects(
      () =>
        runGate1({
          docPath,
          stateDir,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
          openBrowserDeps: {
            env: { PATH: binDir },
            isChromeRunning: () => Promise.resolve(true),
            warmHandoffTimeoutMs: 50,
          },
        }),
      Error,
      "Failed to launch Google Chrome: warm handoff timed out",
    );
    assertEquals(await gate1RecordExists(docPath, stateDir), false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("chrome launch case 5: cold start with setsid on PATH launches setsid --fork and confirms live chrome process", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case5-" });
  const binDir = path.join(tempDir, "bin");
  const stateDir = path.join(tempDir, "state");
  const docPath = path.join(tempDir, "doc.md");
  await Deno.mkdir(binDir);
  await Deno.mkdir(stateDir);
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    const stubChrome = await createExecutableStub(binDir, "google-chrome", "#!/bin/sh\nexit 0\n");
    const stubSetsid = await createExecutableStub(binDir, "setsid", "#!/bin/sh\nexit 0\n");
    let checks = 0;
    let capturedBin = "";
    let capturedArgs: string[] = [];
    let capturedEnv: Record<string, string> = {};

    const result = await runGate1({
      docPath,
      stateDir,
      display: ":42",
      screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
      openBrowserDeps: {
        env: { PATH: binDir },
        isChromeRunning: () => {
          checks++;
          return Promise.resolve(checks >= 2);
        },
        waitMs: () => Promise.resolve(),
        launch: (bin, args, env) => {
          capturedBin = bin;
          capturedArgs = args;
          capturedEnv = env;
        },
      },
    });
    const htmlPath = path.join(tempDir, "doc.html");
    assertEquals(result.opened, true);
    assertEquals(await gate1RecordExists(docPath, stateDir), true);
    assertEquals(capturedBin, stubSetsid);
    assertEquals(capturedArgs, ["--fork", stubChrome, `file://${htmlPath}`]);
    assertEquals(capturedEnv["DISPLAY"], ":42");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("chrome launch case 6: cold start without setsid falls back to direct detached launch and confirms live chrome", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case6-" });
  const binDir = path.join(tempDir, "bin");
  const htmlPath = path.join(tempDir, "test.html");
  await Deno.mkdir(binDir);
  await Deno.writeTextFile(htmlPath, DARK_MODE_HTML);

  try {
    const stubChrome = await createExecutableStub(binDir, "google-chrome", "#!/bin/sh\nexit 0\n");
    let checks = 0;
    let capturedBin = "";
    let capturedArgs: string[] = [];
    let capturedEnv: Record<string, string> = {};

    await defaultOpenBrowserImpl(htmlPath, ":55", {
      env: { PATH: binDir },
      isChromeRunning: () => {
        checks++;
        return Promise.resolve(checks >= 2);
      },
      waitMs: () => Promise.resolve(),
      launch: (bin, args, env) => {
        capturedBin = bin;
        capturedArgs = args;
        capturedEnv = env;
      },
    });
    assertEquals(capturedBin, stubChrome);
    assertEquals(capturedArgs, [`file://${htmlPath}`]);
    assertEquals(capturedEnv["DISPLAY"], ":55");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("chrome launch case 7: cold start finds no running chrome process refuses and does not open Gate 1 record", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case7-" });
  const binDir = path.join(tempDir, "bin");
  const stateDir = path.join(tempDir, "state");
  const docPath = path.join(tempDir, "doc.md");
  await Deno.mkdir(binDir);
  await Deno.mkdir(stateDir);
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    await createExecutableStub(binDir, "google-chrome", "#!/bin/sh\nexit 0\n");
    await assertRejects(
      () =>
        runGate1({
          docPath,
          stateDir,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
          openBrowserDeps: {
            env: { PATH: binDir },
            isChromeRunning: () => Promise.resolve(false),
            waitMs: () => Promise.resolve(),
            launch: () => {},
          },
        }),
      Error,
      "Chrome did not stay running after launch",
    );
    assertEquals(await gate1RecordExists(docPath, stateDir), false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("chrome launch case 8: empty PATH or non-executable google-chrome refuses without spawning setsid or opening Gate 1 record", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case8-" });
  const binDir = path.join(tempDir, "bin");
  const stateDir = path.join(tempDir, "state");
  const docPath = path.join(tempDir, "doc.md");
  const setsidLog = path.join(tempDir, "setsid-called.log");
  await Deno.mkdir(binDir);
  await Deno.mkdir(stateDir);
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    // Empty PATH
    await assertRejects(
      () =>
        runGate1({
          docPath,
          stateDir,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
          openBrowserDeps: {
            env: { PATH: "" },
          },
        }),
      Error,
      "google-chrome was not found on PATH",
    );
    assertEquals(await gate1RecordExists(docPath, stateDir), false);

    // Non-executable google-chrome + executable setsid on PATH
    const nonExecChrome = path.join(binDir, "google-chrome");
    await Deno.writeTextFile(nonExecChrome, "#!/bin/sh\nexit 0\n");
    await Deno.chmod(nonExecChrome, 0o644);
    await createExecutableStub(
      binDir,
      "setsid",
      `#!/usr/bin/env bash\necho "SPAWNED" >> "${setsidLog}"\n`,
    );

    await assertRejects(
      () =>
        runGate1({
          docPath,
          stateDir,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
          openBrowserDeps: {
            env: { PATH: binDir },
          },
        }),
      Error,
      "google-chrome was not found on PATH",
    );
    assertEquals(await gate1RecordExists(docPath, stateDir), false);
    const setsidSpawned = await Deno.stat(setsidLog).then(() => true).catch(() => false);
    assertEquals(setsidSpawned, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("chrome launch cases 9 & 10: custom injected launch throwing NotFound or spawn denied reports exact error", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-cases9-10-" });
  const htmlPath = path.join(tempDir, "test.html");
  await Deno.writeTextFile(htmlPath, DARK_MODE_HTML);

  try {
    // Case 9: Deno.errors.NotFound via OpenBrowserDeps
    await assertRejects(
      () =>
        defaultOpenBrowserImpl(htmlPath, ":0", {
          findExecutable: (b) =>
            Promise.resolve(b === "google-chrome" ? "/stub/google-chrome" : null),
          isChromeRunning: () => Promise.resolve(false),
          launch: () => {
            throw new Deno.errors.NotFound("google-chrome: No such file or directory");
          },
        }),
      Error,
      "google-chrome was not found on PATH",
    );

    // Case 10: Error("spawn denied") via OpenBrowserDeps
    await assertRejects(
      () =>
        defaultOpenBrowserImpl(htmlPath, ":0", {
          findExecutable: (b) =>
            Promise.resolve(b === "google-chrome" ? "/stub/google-chrome" : null),
          isChromeRunning: () => Promise.resolve(false),
          launch: () => {
            throw new Error("spawn denied");
          },
        }),
      Error,
      "Failed to launch Google Chrome: spawn denied",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("chrome launch case 11: real launcher with stub google-chrome and real /usr/bin/setsid runs in detached session and survives process-group teardown", async () => {
  const setsidStat = await Deno.stat("/usr/bin/setsid").catch(() => null);
  if (!setsidStat?.isFile) {
    throw new Error("Expected /usr/bin/setsid to exist for session-isolation test");
  }

  const tempDir = await Deno.makeTempDir({ prefix: "gate1-chrome-case11-" });
  const binDir = path.join(tempDir, "bin");
  const htmlPath = path.join(tempDir, "test.html");
  const logPath = path.join(tempDir, "stub-chrome.log");
  const runnerLogPath = path.join(tempDir, "runner.log");
  const runnerScript = path.join(tempDir, "run-open.ts");
  await Deno.mkdir(binDir);
  await Deno.writeTextFile(htmlPath, DARK_MODE_HTML);

  let stubPid: number | null = null;
  try {
    // Stub google-chrome records PID, PGID, SID, arg1, DISPLAY and sleeps so liveness & teardown can be observed.
    await createExecutableStub(
      binDir,
      "google-chrome",
      `#!/usr/bin/env bash
set -euo pipefail
ps_info="$(ps -o pid=,pgid=,sid= -p $$)"
{
  printf 'PS=%s\\n' "$ps_info"
  printf 'ARG=%s\\n' "$1"
  printf 'DISPLAY=%s\\n' "\${DISPLAY:-}"
} > "${logPath}.tmp"
mv "${logPath}.tmp" "${logPath}"
sleep 15
`,
    );

    const gate1ModuleUrl = new URL("../src/design-issue/gate1.ts", import.meta.url).href;
    await Deno.writeTextFile(
      runnerScript,
      `import { defaultOpenBrowserImpl } from ${JSON.stringify(gate1ModuleUrl)};
const runnerPs = new TextDecoder().decode(
  (await new Deno.Command("ps", { args: ["-o", "pgid=,sid=", "-p", String(Deno.pid)], stdout: "piped" }).output()).stdout,
).trim();
await Deno.writeTextFile(${JSON.stringify(runnerLogPath)}, runnerPs);
let calls = 0;
await defaultOpenBrowserImpl(${JSON.stringify(htmlPath)}, ":77", {
  env: {
    PATH: ${JSON.stringify(`${binDir}:/usr/bin:/bin`)},
    HOME: ${JSON.stringify(Deno.env.get("HOME") ?? tempDir)},
  },
  isChromeRunning: async () => {
    calls++;
    if (calls === 1) return false;
    try {
      const content = await Deno.readTextFile(${JSON.stringify(logPath)});
      const m = content.match(/^PS=\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)/m);
      if (!m) return false;
      Deno.kill(Number(m[1]), 0);
      return true;
    } catch {
      return false;
    }
  },
  // Synchronize with the stub instead of squeezing six polls into 300ms on a busy CI host.
  waitMs: async () => {
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      try {
        await Deno.stat(${JSON.stringify(logPath)});
        return;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("Chrome stub did not publish its process record within 10 seconds");
  },
});
`,
    );

    const repoRoot = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "..");
    // Run the caller inside its own session/process-group via real /usr/bin/setsid --wait,
    // mimicking agy's command runner tearing down its process group on exit.
    const runnerOut = await new Deno.Command("/usr/bin/setsid", {
      args: [
        "--wait",
        Deno.execPath(),
        "run",
        "--cached-only",
        "--config",
        path.join(repoRoot, "deno.json"),
        "--allow-env",
        "--allow-read",
        "--allow-write",
        "--allow-run",
        runnerScript,
      ],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(
      runnerOut.success,
      true,
      `runner failed: ${new TextDecoder().decode(runnerOut.stderr)}`,
    );

    const runnerPsMatch = (await Deno.readTextFile(runnerLogPath)).match(/(\d+)\s+(\d+)/);
    assertEquals(runnerPsMatch !== null, true);
    const runnerPgid = Number(runnerPsMatch![1]);
    const runnerSid = Number(runnerPsMatch![2]);

    // Explicitly send SIGKILL to the runner's process group (if anything remains) to simulate teardown.
    try {
      Deno.kill(-runnerPgid, "SIGKILL");
    } catch {
      // expected once the runner exited
    }

    const logContent = await Deno.readTextFile(logPath);
    const psMatch = logContent.match(/^PS=\s*(\d+)\s+(\d+)\s+(\d+)/m);
    assertEquals(psMatch !== null, true, `missing PS line in ${logContent}`);
    stubPid = Number(psMatch![1]);
    const stubPgid = Number(psMatch![2]);
    const stubSid = Number(psMatch![3]);

    const parentPsOut = await new Deno.Command("ps", {
      args: ["-o", "pgid=,sid=", "-p", String(Deno.pid)],
      stdout: "piped",
    }).output();
    const parentMatch = new TextDecoder().decode(parentPsOut.stdout).trim().match(/(\d+)\s+(\d+)/);
    assertEquals(parentMatch !== null, true);
    const parentPgid = Number(parentMatch![1]);
    const parentSid = Number(parentMatch![2]);

    assertEquals(stubPgid !== parentPgid, true, "stub PGID must differ from parent Deno PGID");
    assertEquals(stubSid !== parentSid, true, "stub SID must differ from parent Deno SID");
    assertEquals(stubPgid !== runnerPgid, true, "stub PGID must differ from runner PGID");
    assertEquals(stubSid !== runnerSid, true, "stub SID must differ from runner SID");
    assertStringIncludes(logContent, `ARG=file://${htmlPath}`);
    assertStringIncludes(logContent, "DISPLAY=:77");

    // Verify stub is still alive after runner exited and survived process-group teardown
    Deno.kill(stubPid, 0);
  } finally {
    if (stubPid !== null) {
      try {
        Deno.kill(stubPid, "SIGKILL");
      } catch {
        // already exited
      }
    }
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("defaultScreenshotImpl invokes browser with isolated temporary --user-data-dir and cleans it up", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-profile-" });
  const htmlPath = path.join(tempDir, "test.html");
  const screenshotPath = path.join(tempDir, "screenshot.png");
  await Deno.writeTextFile(htmlPath, "<h1>Test</h1>");

  let capturedBin = "";
  let capturedArgs: string[] = [];
  let capturedUserDataDir = "";

  try {
    const result = await defaultScreenshotImpl(
      htmlPath,
      screenshotPath,
      async (bin, args) => {
        capturedBin = bin;
        capturedArgs = args;
        const dirArg = args.find((a) => a.startsWith("--user-data-dir="));
        if (dirArg) {
          capturedUserDataDir = dirArg.slice("--user-data-dir=".length);
        }
        // Verify the temporary directory exists while browser command executes
        const dirStat = await Deno.stat(capturedUserDataDir);
        assertEquals(dirStat.isDirectory, true);

        // Write a fake screenshot file so stat check succeeds
        await Deno.writeTextFile(screenshotPath, "fake-screenshot-data");
        return { success: true };
      },
    );

    assertEquals(capturedBin, "google-chrome");
    assertStringIncludes(capturedUserDataDir, "gate1-chrome-profile-");
    assertEquals(capturedArgs.includes("--headless=new"), true);
    assertEquals(capturedArgs.includes(`--user-data-dir=${capturedUserDataDir}`), true);
    assertEquals(capturedArgs.includes(`--screenshot=${screenshotPath}`), true);
    assertEquals(result.sizeBytes > 0, true);

    // Verify temp directory was cleaned up in finally block
    await assertRejects(
      async () => {
        await Deno.stat(capturedUserDataDir);
      },
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("defaultScreenshotImpl cleans up temporary --user-data-dir when all screenshot methods fail", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-fail-profile-" });
  const htmlPath = path.join(tempDir, "missing.html");
  const screenshotPath = path.join(tempDir, "screenshot.png");
  // A missing input also makes the Playwright fallback fail when it is installed.

  let capturedUserDataDir = "";

  try {
    await assertRejects(
      async () => {
        await defaultScreenshotImpl(
          htmlPath,
          screenshotPath,
          (_bin, args) => {
            const dirArg = args.find((a) => a.startsWith("--user-data-dir="));
            if (dirArg) {
              capturedUserDataDir = dirArg.slice("--user-data-dir=".length);
            }
            return Promise.reject(new Error("Command failed"));
          },
        );
      },
      Error,
    );

    assertEquals(capturedUserDataDir.includes("gate1-chrome-profile-"), true);
    // Verify temp directory was cleaned up even when screenshot fails
    await assertRejects(
      async () => {
        await Deno.stat(capturedUserDataDir);
      },
      Deno.errors.NotFound,
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("cli.ts handles --help flag cleanly", async () => {
  const exitCode = await runCli(["--help"]);
  assertEquals(exitCode, 0);
});

Deno.test("cli.ts returns error code 1 when doc argument is missing", async () => {
  const exitCode = await runCli([]);
  assertEquals(exitCode, 1);
});

Deno.test("cli.ts returns error code 1 when doc file does not exist", async () => {
  const exitCode = await runCli(["/tmp/non-existent-gate1-doc-999.md", "--no-open"]);
  assertEquals(exitCode, 1);
});

Deno.test("cli.ts runs Gate 1 on valid file with --no-open", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-test-cli-" });
  const docPath = path.join(tempDir, "feature-design.md");
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    const exitCode = await runCli([docPath, "--no-open"], {
      screenshotImpl: () => Promise.resolve({ sizeBytes: 15505 }),
    });
    assertEquals(exitCode, 0);

    const htmlPath = path.join(tempDir, "feature-design.html");
    const htmlExists = await Deno.stat(htmlPath).then(() => true).catch(() => false);
    assertEquals(htmlExists, true);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// A suite run must launch no browser ("Epics, repositories and sub-issues", web-jam-tools#1455), so
// this live check runs only when asked for: WJT_LIVE_CHROME=1 deno task test <this file>.
Deno.test("defaultScreenshotImpl takes a real screenshot when google-chrome is available (opt-in: WJT_LIVE_CHROME=1)", async () => {
  if (Deno.env.get("WJT_LIVE_CHROME") !== "1") return;
  // Check if google-chrome is on PATH
  let hasChrome = false;
  try {
    const cmd = new Deno.Command("google-chrome", {
      args: ["--version"],
      stdout: "null",
      stderr: "null",
    });
    const output = await cmd.output();
    hasChrome = output.success;
  } catch {
    hasChrome = false;
  }

  if (!hasChrome) {
    console.log("Skipping live google-chrome screenshot test: google-chrome not found on PATH");
    return;
  }

  const tempDir = await Deno.makeTempDir({ prefix: "gate1-live-chrome-" });
  const htmlPath = path.join(tempDir, "test.html");
  const screenshotPath = path.join(tempDir, "screenshot.png");

  await Deno.writeTextFile(
    htmlPath,
    "<!DOCTYPE html><html><body><h1>Live Screenshot Test</h1></body></html>",
  );

  try {
    const { sizeBytes } = await defaultScreenshotImpl(htmlPath, screenshotPath);
    assertEquals(sizeBytes > 0, true, "Screenshot size must be > 0 bytes");

    const fileStat = await Deno.stat(screenshotPath);
    assertEquals(fileStat.size, sizeBytes);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("deno.json defines design:gate1, design:match-design, render_design_doc, and write_issue_approval_token tasks", async () => {
  const denoJsonContent = await Deno.readTextFile(
    new URL("../deno.json", import.meta.url).pathname,
  );
  const config = JSON.parse(denoJsonContent);

  assertEquals(typeof config.tasks["design:gate1"], "string");
  assertEquals(typeof config.tasks["design:match-design"], "string");
  assertEquals(typeof config.tasks["render_design_doc"], "string");
  assertEquals(typeof config.tasks["write_issue_approval_token"], "string");

  assertStringIncludes(config.tasks["design:gate1"], "src/design-issue/cli.ts");
  assertStringIncludes(config.tasks["design:match-design"], "src/design-issue/cli.ts match-design");
  assertStringIncludes(config.tasks["render_design_doc"], "scripts/render_design_doc.ts");
  assertStringIncludes(
    config.tasks["write_issue_approval_token"],
    "scripts/write_issue_approval_token.ts",
  );
});

// Tests for automatic feature matching and Major Revision resolution (web-jam-tools#886)

Deno.test("normalizeTopicSlug produces clean lowercase kebab-case slug", () => {
  assertEquals(normalizeTopicSlug("Design-Issue"), "design-issue");
  assertEquals(normalizeTopicSlug("book_gig"), "book-gig");
  assertEquals(normalizeTopicSlug("  skills/design-issue  "), "skills-design-issue");
  assertEquals(normalizeTopicSlug("---multiple---hyphens---"), "multiple-hyphens");
});

Deno.test("extractTopicFromText extracts canonical topic slug from diverse titles and formats", () => {
  assertEquals(
    extractTopicFromText(
      "skills/design-issue: automatically match existing feature design documents on Epics for Major Revisions",
    ),
    "design-issue",
  );
  assertEquals(
    extractTopicFromText("skills/book-gig: automated venue followups"),
    "book-gig",
  );
  assertEquals(
    extractTopicFromText("[Epic] design-issue skill enhancements and fixes"),
    "design-issue",
  );
  assertEquals(
    extractTopicFromText('web-jam-tools#737 ("design-issue skill enhancements and fixes")'),
    "design-issue",
  );
  assertEquals(
    extractTopicFromText("src/design-issue/gate1.ts: candidate resolution"),
    "design-issue",
  );
  assertEquals(
    extractTopicFromText("CollegeLutheran bulletin archive browser"),
    "collegelutheran",
  );
  assertEquals(extractTopicFromText("design-issue"), "design-issue");
  assertEquals(extractTopicFromText(""), "");
});

Deno.test("isDesignDocFilename correctly identifies design documents and filters non-design artifacts", () => {
  // Valid design documents
  assertEquals(
    isDesignDocFilename("design-issue-enhancements-design-2026-08-23.md"),
    true,
  );
  assertEquals(isDesignDocFilename("book-gig-skill-design-2026-08-16.md"), true);
  assertEquals(isDesignDocFilename("simple-feature-design.md"), true);

  // Non-design artifacts (must be filtered out)
  assertEquals(
    isDesignDocFilename("design-issue-manual-steps-2026-08-23.md"),
    false,
  );
  assertEquals(
    isDesignDocFilename("pr-review-josh-steps-2026-08-22.md"),
    false,
  );
  assertEquals(
    isDesignDocFilename("book-gig-run-2026-10-16-to-2026-10-18.md"),
    false,
  );
  assertEquals(
    isDesignDocFilename("design-issue-enhancements-design-2026-08-23.md.bak-20260827"),
    false,
  );
  assertEquals(
    isDesignDocFilename("design-issue-enhancements-design-2026-08-23.html"),
    false,
  );
  assertEquals(isDesignDocFilename("venue-zipcodes.json"), false);
});

Deno.test("extractDateFromFilename extracts ISO date from filename when present", () => {
  assertEquals(
    extractDateFromFilename("design-issue-enhancements-design-2026-08-23.md"),
    "2026-08-23",
  );
  assertEquals(
    extractDateFromFilename("book-gig-skill-design-2026-08-16.md"),
    "2026-08-16",
  );
  assertEquals(extractDateFromFilename("undated-feature-design.md"), undefined);
});

Deno.test("matchesTopic accurately matches document filenames to topic slugs", () => {
  assertEquals(
    matchesTopic("design-issue-enhancements-design-2026-08-23.md", "design-issue"),
    true,
  );
  assertEquals(
    matchesTopic("book-gig-skill-design-2026-08-16.md", "book-gig"),
    true,
  );
  assertEquals(
    matchesTopic("issue-design-skill-design-2026-08-08.md", "design-issue"),
    true,
  );
  assertEquals(
    matchesTopic("pr-review-self-posting-design-2026-08-22.md", "pr-review"),
    true,
  );

  // Non-matching topics
  assertEquals(
    matchesTopic("agents-md-duplication-design-2026-08-12.md", "design-issue"),
    false,
  );
  assertEquals(
    matchesTopic("book-gig-skill-design-2026-08-16.md", "pr-review"),
    false,
  );
  assertEquals(
    matchesTopic("design-issue-manual-steps-2026-08-23.md", "design-issue"),
    false,
  );
});

Deno.test("findExistingDesignDocs and findExistingDesignDoc discover canonical files and order newest-first", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "design-doc-disc-" });
  const themeDir1 = path.join(tempDir, "Token_Savings");
  const themeDir2 = path.join(tempDir, "gig-outreach");
  await Deno.mkdir(themeDir1, { recursive: true });
  await Deno.mkdir(themeDir2, { recursive: true });

  // Older and newer design docs for design-issue
  const docOlder = path.join(themeDir1, "issue-design-skill-design-2026-08-08.md");
  const docNewer = path.join(themeDir1, "design-issue-enhancements-design-2026-08-23.md");
  const docRunbook = path.join(themeDir1, "design-issue-manual-steps-2026-08-23.md");
  const docBak = path.join(themeDir1, "design-issue-enhancements-design-2026-08-23.md.bak-1");

  // Gig outreach doc
  const docGig = path.join(themeDir2, "book-gig-skill-design-2026-08-16.md");

  await Deno.writeTextFile(docOlder, "# Older Design");
  await Deno.writeTextFile(docNewer, "# Newer Design");
  await Deno.writeTextFile(docRunbook, "# Runbook");
  await Deno.writeTextFile(docBak, "# Backup");
  await Deno.writeTextFile(docGig, "# Book Gig");

  try {
    // Discovery across all themes
    const matches = await findExistingDesignDocs({
      topic: "design-issue",
      dropboxDir: tempDir,
    });
    assertEquals(matches.length, 2);
    // Newest first
    assertEquals(matches[0].filename, "design-issue-enhancements-design-2026-08-23.md");
    assertEquals(matches[0].date, "2026-08-23");
    assertEquals(matches[1].filename, "issue-design-skill-design-2026-08-08.md");
    assertEquals(matches[1].date, "2026-08-08");

    // findExistingDesignDoc returns newest canonical document
    const canonical = await findExistingDesignDoc({
      title: "skills/design-issue: automatically match existing feature design documents",
      dropboxDir: tempDir,
    });
    assertEquals(canonical !== null, true);
    assertEquals(canonical?.filename, "design-issue-enhancements-design-2026-08-23.md");
    assertEquals(canonical?.theme, "Token_Savings");
    assertStringIncludes(canonical?.suggestion || "", "Proposing a Major Revision");

    // Scoped theme search
    const gigDoc = await findExistingDesignDoc({
      topic: "book-gig",
      theme: "gig-outreach",
      dropboxDir: tempDir,
    });
    assertEquals(gigDoc !== null, true);
    assertEquals(gigDoc?.filename, "book-gig-skill-design-2026-08-16.md");

    // Unmatched topic returns null
    const notFound = await findExistingDesignDoc({
      topic: "unknown-feature",
      dropboxDir: tempDir,
    });
    assertEquals(notFound, null);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("formatMajorRevisionPrompt articulates the Major Revision protocol", () => {
  const prompt = formatMajorRevisionPrompt(
    "/home/joshua/Dropbox/web-jam-llms/Token_Savings/design-issue-enhancements-design-2026-08-23.md",
    "design-issue",
  );
  assertStringIncludes(prompt, 'Found existing canonical design document for "design-issue"');
  assertStringIncludes(prompt, "Proposing a Major Revision");
  assertStringIncludes(prompt, "Record a new entry in ## Revision History");
  assertStringIncludes(
    prompt,
    "Update architecture, ERD, decisions, and both-surfaces sections in-place",
  );
  assertStringIncludes(prompt, "Preserve the document as the single source of truth");
  assertStringIncludes(prompt, "Strictly refuse creating redundant parallel design documents");
});

Deno.test("refuseRedundantDesignDoc throws on pre-existing document and passes when none exists", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "refuse-redun-" });
  const themeDir = path.join(tempDir, "Token_Savings");
  await Deno.mkdir(themeDir, { recursive: true });
  const docPath = path.join(themeDir, "design-issue-enhancements-design-2026-08-23.md");
  await Deno.writeTextFile(docPath, "# Existing Design");

  try {
    // Should throw Error refusing parallel document creation when document exists
    await assertRejects(
      async () => {
        await refuseRedundantDesignDoc({
          topic: "design-issue",
          dropboxDir: tempDir,
        });
      },
      Error,
      'Refusing to create redundant parallel design document for "design-issue"',
    );

    // Should return null and not throw when no document exists
    const result = await refuseRedundantDesignDoc({
      topic: "non-existent-topic",
      dropboxDir: tempDir,
    });
    assertEquals(result, null);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runMatchDesignCli CLI prints match and returns 0 or 1 appropriately", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "cli-match-" });
  const themeDir = path.join(tempDir, "Token_Savings");
  await Deno.mkdir(themeDir, { recursive: true });
  const docPath = path.join(themeDir, "design-issue-enhancements-design-2026-08-23.md");
  await Deno.writeTextFile(docPath, "# Existing Design");

  try {
    // Matching query returns 0
    const exitCode0 = await runMatchDesignCli(
      ["design-issue", "--dropbox-dir", tempDir, "--state-dir", path.join(tempDir, ".state")],
    );
    assertEquals(exitCode0, 0);

    // Unmatched query returns 1
    const exitCode1 = await runMatchDesignCli(
      ["unknown-feature", "--dropbox-dir", tempDir],
    );
    assertEquals(exitCode1, 2);

    // Missing query returns 1
    const exitCodeMissing = await runMatchDesignCli([]);
    assertEquals(exitCodeMissing, 1);

    // Help returns 0
    const exitCodeHelp = await runMatchDesignCli(["--help"]);
    assertEquals(exitCodeHelp, 0);

    // Routed through runCli
    const exitCodeRouted = await runCli([
      "match-design",
      "design-issue",
      "--dropbox-dir",
      tempDir,
      "--state-dir",
      path.join(tempDir, ".state"),
    ]);
    assertEquals(exitCodeRouted, 0);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runCandidatesCli resolves Epic argument to existing canonical design doc and prompts Major Revision", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "candidates-epic-" });
  const themeDir = path.join(tempDir, "Token_Savings");
  await Deno.mkdir(themeDir, { recursive: true });
  const docPath = path.join(themeDir, "design-issue-enhancements-design-2026-08-23.md");
  await Deno.writeTextFile(docPath, "# Existing Design");

  const logs: string[] = [];

  try {
    const exitCode = await runCandidatesCli(
      [
        "--epic",
        "design-issue",
        "--dropbox-dir",
        tempDir,
      ],
      {
        log: (msg) => logs.push(msg),
      },
    );

    assertEquals(exitCode, 0);
    const joined = logs.join("\n");
    assertStringIncludes(joined, 'Resolved existing canonical design document for "design-issue"');
    assertStringIncludes(joined, docPath);
    assertStringIncludes(joined, "Suggested action: Major Revision to existing design document");
    assertStringIncludes(joined, "Record a new entry in ## Revision History");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 refuses to process redundant parallel design document when pre-existing canonical doc exists", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-redundant-refusal-" });
  const themeDir = path.join(tempDir, "Gig_Outreach");
  await Deno.mkdir(themeDir, { recursive: true });

  // Pre-existing canonical doc
  const canonicalDocPath = path.join(themeDir, "book-gig-skill-design-2026-08-16.md");
  await Deno.writeTextFile(canonicalDocPath, MINIMAL_LINT_CLEAN_DOC);

  // Redundant parallel doc
  const redundantDocPath = path.join(themeDir, "book-gig-skill-phase-2-design-2026-09-03.md");
  await Deno.writeTextFile(redundantDocPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    await assertRejects(
      async () => {
        await runGate1({
          docPath: redundantDocPath,
          dropboxDir: tempDir,
          noOpen: true,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 100 }),
        });
      },
      Error,
      'Refusing to process redundant parallel design document for "book-gig"',
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 succeeds when performing Major Revision in-place on existing canonical doc", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-inplace-revision-" });
  const themeDir = path.join(tempDir, "Gig_Outreach");
  await Deno.mkdir(themeDir, { recursive: true });

  const canonicalDocPath = path.join(themeDir, "book-gig-skill-design-2026-08-16.md");
  await Deno.writeTextFile(canonicalDocPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    const result = await runGate1({
      docPath: canonicalDocPath,
      dropboxDir: tempDir,
      noOpen: true,
      screenshotImpl: () => Promise.resolve({ sizeBytes: 120 }),
    });

    assertEquals(result.docPath, path.resolve(canonicalDocPath));
    assertEquals(result.opened, false);
    assertEquals(result.screenshotSizeBytes, 120);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runCandidatesCli: explicitly parses boolean --find-existing flag without errors", async () => {
  const logs: string[] = [];
  const exitCode = await runCandidatesCli(
    ["--find-existing"],
    {
      runner: () => Promise.resolve({ code: 0, stdout: "[]", stderr: "" }),
      log: (msg) => logs.push(msg),
    },
  );

  assertEquals(exitCode, 0);
  assertStringIncludes(logs.join("\n"), "No open 'Needs Design' candidate issues found");
});

// --- web-jam-tools#942: the canonical-document precondition and its three guard outcomes ---
//
// The pre-existing refusal above guards *writing a duplicate file*, at the end of Phase 1. A design
// run that creates no document never trips it, so these cover the precondition that fires up front
// instead — including the outcome that must never silently look like "no document found".

const DOC_WITH_DECISIONS_RECORD = `# Book Gig Skill Design

## Appendix — Decisions Record

| ID | Topic | Options Considered | Decision / Outcome |
|---|---|---|---|
| D-1 | Invocation | 1. Flexible CLI (Rec)<br>2. Strict flags | **Option 1 approved by Josh on 2026-08-16**: accepts natural or ISO weekend dates. |
| D-4 | Pitch Delivery | 1. Gmail drafts (Rec)<br>2. Direct send | **Option 1 approved on 2026-08-16**: generates Gmail drafts for review; Josh sends. |
`;

Deno.test("web-jam-tools#942 outcome 1: a topic with an existing canonical document resolves it and reports its decisions record", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "precondition-outcome-1-" });
  const themeDir = path.join(tempDir, "gig-outreach");
  await Deno.mkdir(themeDir, { recursive: true });
  const docPath = path.join(themeDir, "book-gig-skill-design-2026-08-16.md");
  await Deno.writeTextFile(docPath, DOC_WITH_DECISIONS_RECORD);

  try {
    const resolution = await resolveCanonicalDesignDoc({
      topic: "book-gig",
      dropboxDir: tempDir,
    });

    assertEquals(resolution.outcome, "existing-document");
    assertEquals(resolution.match?.path, docPath);
    assertEquals(resolution.decisions.length, 2);
    assertEquals(resolution.decisions[0].id, "D-1");
    assertStringIncludes(
      resolution.decisions[0].outcome,
      "Option 1 approved by Josh on 2026-08-16",
    );
    assertEquals(resolution.decisions[1].id, "D-4");
    assertStringIncludes(resolution.decisions[1].outcome, "generates Gmail drafts for review");

    // The CLI surfaces the decisions record alongside the path, and exits 0.
    const logs: string[] = [];
    const exitCode = await runMatchDesignCli(
      ["book-gig", "--dropbox-dir", tempDir, "--state-dir", path.join(tempDir, ".state")],
      { log: (msg) => logs.push(msg) },
    );
    assertEquals(exitCode, 0);
    const joined = logs.join("\n");
    assertStringIncludes(joined, 'Resolved existing canonical design document for "book-gig"');
    assertStringIncludes(joined, docPath);
    assertStringIncludes(joined, "Decisions record — 2 entries already settled");
    assertStringIncludes(joined, "D-1:");
    assertStringIncludes(joined, "D-4:");
    assertStringIncludes(joined, "Suggested action: Major Revision to existing design document");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("web-jam-tools#942 outcome 2: an unmatched topic asks Josh rather than claiming no design exists", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "precondition-outcome-2-" });
  const themeDir = path.join(tempDir, "gig-outreach");
  await Deno.mkdir(themeDir, { recursive: true });
  await Deno.writeTextFile(
    path.join(themeDir, "book-gig-skill-design-2026-08-16.md"),
    DOC_WITH_DECISIONS_RECORD,
  );

  try {
    const resolution = await resolveCanonicalDesignDoc({
      topic: "brand-new-feature",
      dropboxDir: tempDir,
    });

    assertEquals(resolution.outcome, "could-not-tell");
    assertEquals(resolution.match, null);
    assertEquals(resolution.decisions.length, 0);

    const logs: string[] = [];
    const exitCode = await runMatchDesignCli(
      ["brand-new-feature", "--dropbox-dir", tempDir],
      { log: (msg) => logs.push(msg) },
    );
    assertEquals(exitCode, 2);
    assertStringIncludes(
      logs.join("\n"),
      "could not tell",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("web-jam-tools#942 outcome 3: an unreadable or missing theme folder REFUSES, naming the path, and never reports 'no document found'", async () => {
  const missingRoot = path.join(
    await Deno.makeTempDir({ prefix: "precondition-outcome-3-" }),
    "nonexistent-theme-root",
  );

  // The resolver refuses rather than returning an empty result.
  const refusal = await assertRejects(
    () => resolveCanonicalDesignDoc({ topic: "book-gig", dropboxDir: missingRoot }),
    DesignDocResolutionRefusal,
  );
  assertStringIncludes(refusal.message, missingRoot);
  assertEquals(refusal.resolutionPath, missingRoot);

  // The CLI exits non-zero, names the path, and — the distinction this issue exists for — does
  // NOT print the "no existing design document" wording that outcome 2 prints.
  const logs: string[] = [];
  const errors: string[] = [];
  const exitCode = await runMatchDesignCli(
    ["book-gig", "--dropbox-dir", missingRoot],
    { log: (msg) => logs.push(msg), errorLog: (msg) => errors.push(msg) },
  );
  assertEquals(exitCode, 2);
  const allOutput = [...logs, ...errors].join("\n");
  assertStringIncludes(allOutput, missingRoot);
  assertStringIncludes(allOutput, "Refusing to proceed with the design run");
  assertEquals(
    allOutput.includes("No existing design document found"),
    false,
    "an indeterminate check must never report a genuine no-document result",
  );

  // A theme folder that exists but cannot be listed refuses the same way, naming that folder.
  const unreadableRoot = await Deno.makeTempDir({ prefix: "precondition-unreadable-" });
  const unreadableTheme = path.join(unreadableRoot, "gig-outreach");
  await Deno.mkdir(unreadableTheme, { recursive: true });
  await Deno.chmod(unreadableTheme, 0o000);

  try {
    const themeRefusal = await assertRejects(
      () => resolveCanonicalDesignDoc({ topic: "book-gig", dropboxDir: unreadableRoot }),
      DesignDocResolutionRefusal,
    );
    assertStringIncludes(themeRefusal.message, unreadableTheme);

    const themeErrors: string[] = [];
    const themeExit = await runMatchDesignCli(
      ["book-gig", "--dropbox-dir", unreadableRoot],
      { log: () => {}, errorLog: (msg) => themeErrors.push(msg) },
    );
    assertEquals(themeExit, 2);
    assertStringIncludes(themeErrors.join("\n"), unreadableTheme);
  } finally {
    await Deno.chmod(unreadableTheme, 0o700);
    await Deno.remove(unreadableRoot, { recursive: true });
  }

  // A topic that cannot be resolved is equally indeterminate, and equally refuses.
  const emptyTopicRoot = await Deno.makeTempDir({ prefix: "precondition-empty-topic-" });
  try {
    await assertRejects(
      () => resolveCanonicalDesignDoc({ title: "", dropboxDir: emptyTopicRoot }),
      DesignDocResolutionRefusal,
      "no topic slug could be resolved",
    );
  } finally {
    await Deno.remove(emptyTopicRoot, { recursive: true });
  }
});

Deno.test("web-jam-tools#942: a resolved canonical document that cannot be read refuses rather than resolving", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "precondition-unreadable-doc-" });
  const themeDir = path.join(tempDir, "gig-outreach");
  await Deno.mkdir(themeDir, { recursive: true });
  const docPath = path.join(themeDir, "book-gig-skill-design-2026-08-16.md");
  await Deno.writeTextFile(docPath, DOC_WITH_DECISIONS_RECORD);

  try {
    const refusal = await assertRejects(
      () =>
        resolveCanonicalDesignDoc({
          topic: "book-gig",
          dropboxDir: tempDir,
          readTextFileImpl: () => Promise.reject(new Error("EACCES: permission denied")),
        }),
      DesignDocResolutionRefusal,
    );
    assertStringIncludes(refusal.message, docPath);
    assertStringIncludes(refusal.message, "found but could not be read");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("web-jam-tools#942: resolveDesignDocsRoot honours DESIGN_DOCS_ROOT above DROPBOX_BASE_DIR, and an explicit path above both", () => {
  const priorDesignRoot = Deno.env.get("DESIGN_DOCS_ROOT");
  const priorDropboxBase = Deno.env.get("DROPBOX_BASE_DIR");

  try {
    Deno.env.delete("DESIGN_DOCS_ROOT");
    Deno.env.delete("DROPBOX_BASE_DIR");
    assertEquals(
      resolveDesignDocsRoot(),
      path.resolve(expandHome("~/Dropbox/web-jam-llms")),
    );

    Deno.env.set("DROPBOX_BASE_DIR", "/tmp/dropbox-base");
    assertEquals(resolveDesignDocsRoot(), "/tmp/dropbox-base");

    Deno.env.set("DESIGN_DOCS_ROOT", "/nonexistent-theme-root");
    assertEquals(resolveDesignDocsRoot(), "/nonexistent-theme-root");
    assertEquals(resolveDesignDocsRoot("/tmp/explicit-root"), "/tmp/explicit-root");
  } finally {
    if (priorDesignRoot === undefined) Deno.env.delete("DESIGN_DOCS_ROOT");
    else Deno.env.set("DESIGN_DOCS_ROOT", priorDesignRoot);
    if (priorDropboxBase === undefined) Deno.env.delete("DROPBOX_BASE_DIR");
    else Deno.env.set("DROPBOX_BASE_DIR", priorDropboxBase);
  }
});

Deno.test("web-jam-tools#942: DESIGN_DOCS_ROOT pointed at a nonexistent theme root makes design:match-design refuse", async () => {
  const priorDesignRoot = Deno.env.get("DESIGN_DOCS_ROOT");
  Deno.env.set("DESIGN_DOCS_ROOT", "/nonexistent-theme-root");

  const errors: string[] = [];
  const logs: string[] = [];
  try {
    const exitCode = await runMatchDesignCli(
      ["book-gig"],
      { log: (msg) => logs.push(msg), errorLog: (msg) => errors.push(msg) },
    );
    assertEquals(exitCode, 2);
    assertStringIncludes(errors.join("\n"), "/nonexistent-theme-root");
    assertEquals(
      [...logs, ...errors].join("\n").includes("No existing design document found"),
      false,
    );
  } finally {
    if (priorDesignRoot === undefined) Deno.env.delete("DESIGN_DOCS_ROOT");
    else Deno.env.set("DESIGN_DOCS_ROOT", priorDesignRoot);
  }
});

Deno.test("web-jam-tools#942: the Gate 1 refusal on a redundant parallel document is unchanged and still fires beside the precondition", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-refusal-still-there-" });
  const themeDir = path.join(tempDir, "gig-outreach");
  await Deno.mkdir(themeDir, { recursive: true });
  await Deno.writeTextFile(
    path.join(themeDir, "book-gig-skill-design-2026-08-16.md"),
    MINIMAL_LINT_CLEAN_DOC,
  );
  const redundantDocPath = path.join(themeDir, "book-gig-skill-phase-2-design-2026-09-06.md");
  await Deno.writeTextFile(redundantDocPath, MINIMAL_LINT_CLEAN_DOC);

  try {
    // The precondition lists both ambiguous matches up front...
    const resolution = await resolveCanonicalDesignDoc({
      topic: "book-gig",
      dropboxDir: tempDir,
    });
    assertEquals(resolution.outcome, "could-not-tell");
    assertEquals(resolution.candidates?.length, 2);

    // ...and the late refusal still refuses the duplicate file independently.
    await assertRejects(
      () =>
        runGate1({
          docPath: redundantDocPath,
          dropboxDir: tempDir,
          noOpen: true,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 100 }),
        }),
      Error,
      'Refusing to process redundant parallel design document for "book-gig"',
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("web-jam-tools#942: parseDecisionsRecord reads both decisions-record table shapes and ignores other appendices", () => {
  const fourColumn = parseDecisionsRecord(DOC_WITH_DECISIONS_RECORD);
  assertEquals(fourColumn.map((entry) => entry.id), ["D-1", "D-4"]);

  const threeColumn = parseDecisionsRecord(`# Doc

## Appendix A — ground facts

| Fact | Proof |
|---|---|
| Not a decision | Checked |

## Appendix B — decision record

| # | Decision | Outcome |
|---|---|---|
| 1 | Milestone / theme | **AI Misbehaves** — Josh picked option 1 |
| 2 | Fate of the alias | **Officially retired.** Josh picked option 2 |

## Appendix C — what Josh asked for, verbatim

| Quote | Date |
|---|---|
| "not a decision either" | 2026-09-06 |
`);
  assertEquals(threeColumn.length, 2);
  assertEquals(threeColumn[0].id, "1");
  assertStringIncludes(threeColumn[0].outcome, "AI Misbehaves");
  assertEquals(threeColumn[1].id, "2");
  assertStringIncludes(threeColumn[1].outcome, "Officially retired.");

  // A document with no decisions record yields no entries rather than throwing.
  assertEquals(parseDecisionsRecord("# Doc\n\nNo appendix here.\n"), []);
  assertEquals(parseDecisionsRecord(""), []);

  // Long outcomes are truncated for the CLI line, never dropped.
  const long = parseDecisionsRecord(
    `## Appendix — Decisions Record\n\n| ID | Outcome |\n|---|---|\n| D-9 | ${"x".repeat(400)} |\n`,
    50,
  );
  assertEquals(long.length, 1);
  assertEquals(long[0].outcome.length, 51);
  assertStringIncludes(long[0].outcome, "…");
});

// web-jam-tools#1098: Resolver tests for 6 key sources, pairwise collisions, and theme-level fallback.

Deno.test("web-jam-tools#1098: classifyTopicMatch correctly classifies all 6 sources", () => {
  // Source 1: Direct prefix <topic>- (without prefix-before-design)
  assertEquals(
    classifyTopicMatch("book-gig-overview-2026-08-16.md", "book-gig"),
    null, // not a design doc filename without -design
  );
  // Direct prefix design doc with simple topic prefix
  assertEquals(
    classifyTopicMatch("book-gig-design-2026-08-16.md", "book-gig"),
    "exact-prefix-before-design", // S3 (exact prefix) takes precedence when prefix === normTopic
  );
  assertEquals(
    classifyTopicMatch("book-gig-skill-design-2026-08-16.md", "book-gig"),
    "prefix-starts-with-topic", // S4: prefix-before-design starting with <topic>-
  );
  assertEquals(
    classifyTopicMatch("book_gig-skill-design-2026-08-16.md", "book-gig"),
    "underscore-variant", // S2: underscore variant
  );
  assertEquals(
    classifyTopicMatch("issue-design-skill-design-2026-08-08.md", "design-issue"),
    "all-tokens-contained", // S5: all topic tokens in prefix-before-design
  );
  assertEquals(
    classifyTopicMatch("gig-outreach-design-2026-09-18.md", "book-gig", "gig-outreach"),
    "theme-fallback", // S6: theme-level fallback
  );
  assertEquals(
    classifyTopicMatch("gig-outreach-design-2026-09-18.md", "venue-mining", "gig-outreach"),
    "theme-fallback", // S6: theme-level fallback
  );

  // isThemeLevelDesignDoc helper tests
  assertEquals(isThemeLevelDesignDoc("gig-outreach-design-2026-09-18.md", "gig-outreach"), true);
  assertEquals(isThemeLevelDesignDoc("gig_outreach-design-2026-09-18.md", "gig-outreach"), true);
  assertEquals(isThemeLevelDesignDoc("gig-outreach-design.md", "gig-outreach"), true);
  assertEquals(isThemeLevelDesignDoc("other-feature-design-2026-09-18.md", "gig-outreach"), false);

  // TOPIC_MATCH_SOURCE_PRECEDENCE ordering
  assertEquals(TOPIC_MATCH_SOURCE_PRECEDENCE["direct-prefix"], 1);
  assertEquals(TOPIC_MATCH_SOURCE_PRECEDENCE["underscore-variant"], 2);
  assertEquals(TOPIC_MATCH_SOURCE_PRECEDENCE["exact-prefix-before-design"], 3);
  assertEquals(TOPIC_MATCH_SOURCE_PRECEDENCE["prefix-starts-with-topic"], 4);
  assertEquals(TOPIC_MATCH_SOURCE_PRECEDENCE["all-tokens-contained"], 5);
  assertEquals(TOPIC_MATCH_SOURCE_PRECEDENCE["theme-fallback"], 6);

  // When theme does not match or is omitted, S6 does not match
  assertEquals(
    classifyTopicMatch("gig-outreach-design-2026-09-18.md", "venue-mining", "access-controls"),
    null,
  );
  assertEquals(
    classifyTopicMatch("gig-outreach-design-2026-09-18.md", "venue-mining"),
    null,
  );
});

Deno.test("web-jam-tools#1098: matchesTopic matches all 6 sources and respects theme argument", () => {
  // S1 / S3
  assertEquals(matchesTopic("book-gig-design-2026-08-16.md", "book-gig"), true);
  // S4
  assertEquals(matchesTopic("book-gig-skill-design-2026-08-16.md", "book-gig"), true);
  // S2
  assertEquals(matchesTopic("book_gig-skill-design-2026-08-16.md", "book-gig"), true);
  // S5
  assertEquals(matchesTopic("issue-design-skill-design-2026-08-08.md", "design-issue"), true);
  // S6 with matching theme
  assertEquals(matchesTopic("gig-outreach-design-2026-09-18.md", "book-gig", "gig-outreach"), true);
  assertEquals(
    matchesTopic("gig-outreach-design-2026-09-18.md", "venue-mining", "gig-outreach"),
    true,
  );
  // S6 with mismatching theme
  assertEquals(
    matchesTopic("gig-outreach-design-2026-09-18.md", "book-gig", "Token_Savings"),
    false,
  );
  // S6 without theme
  assertEquals(matchesTopic("gig-outreach-design-2026-09-18.md", "book-gig"), false);
});

Deno.test("web-jam-tools#1098: compareDesignDocMatches resolves all 21 pairwise collisions correctly", () => {
  // Helper to create synthetic match objects
  const makeMatch = (opts: {
    filename: string;
    source: TopicMatchSource;
    date?: string;
    theme?: string;
  }) => ({
    path: `/tmp/${opts.theme || "theme"}/${opts.filename}`,
    theme: opts.theme || "theme",
    filename: opts.filename,
    topic: "test-topic",
    date: opts.date,
    isMatch: true,
    suggestion: "prompt",
    source: opts.source,
  });

  // --- Rule 1: Topic-level matches (S1..S5) ALWAYS beat Theme-level fallback (S6) ---
  // Even if S6 has a newer date:
  const s6Newer = makeMatch({
    filename: "gig-outreach-design-2026-09-18.md",
    source: "theme-fallback",
    date: "2026-09-18",
  });
  const s1Older = makeMatch({
    filename: "test-topic-design-2026-08-01.md",
    source: "direct-prefix",
    date: "2026-08-01",
  });
  const s2Older = makeMatch({
    filename: "test_topic-design-2026-08-01.md",
    source: "underscore-variant",
    date: "2026-08-01",
  });
  const s3Older = makeMatch({
    filename: "test-topic-design-2026-08-01.md",
    source: "exact-prefix-before-design",
    date: "2026-08-01",
  });
  const s4Older = makeMatch({
    filename: "test-topic-ext-design-2026-08-01.md",
    source: "prefix-starts-with-topic",
    date: "2026-08-01",
  });
  const s5Older = makeMatch({
    filename: "topic-test-ext-design-2026-08-01.md",
    source: "all-tokens-contained",
    date: "2026-08-01",
  });

  // 1. {S1, S6}: S1 wins unconditionally
  assertEquals(compareDesignDocMatches(s1Older, s6Newer) < 0, true, "{S1, S6} -> S1 must beat S6");
  assertEquals(compareDesignDocMatches(s6Newer, s1Older) > 0, true, "{S6, S1} -> S1 must beat S6");

  // 2. {S2, S6}: S2 wins unconditionally
  assertEquals(compareDesignDocMatches(s2Older, s6Newer) < 0, true, "{S2, S6} -> S2 must beat S6");
  assertEquals(compareDesignDocMatches(s6Newer, s2Older) > 0, true, "{S6, S2} -> S2 must beat S6");

  // 3. {S3, S6}: S3 wins unconditionally
  assertEquals(compareDesignDocMatches(s3Older, s6Newer) < 0, true, "{S3, S6} -> S3 must beat S6");
  assertEquals(compareDesignDocMatches(s6Newer, s3Older) > 0, true, "{S6, S3} -> S3 must beat S6");

  // 4. {S4, S6}: S4 wins unconditionally
  assertEquals(compareDesignDocMatches(s4Older, s6Newer) < 0, true, "{S4, S6} -> S4 must beat S6");
  assertEquals(compareDesignDocMatches(s6Newer, s4Older) > 0, true, "{S6, S4} -> S4 must beat S6");

  // 5. {S5, S6}: S5 wins unconditionally
  assertEquals(compareDesignDocMatches(s5Older, s6Newer) < 0, true, "{S5, S6} -> S5 must beat S6");
  assertEquals(compareDesignDocMatches(s6Newer, s5Older) > 0, true, "{S6, S5} -> S5 must beat S6");

  // --- Rule 2: Distinct pairs among topic-level matches (S1..S5) ---
  // On date tie, source precedence: S1 (1) > S2 (2) > S3 (3) > S4 (4) > S5 (5)
  const date = "2026-08-16";
  const s1 = makeMatch({ filename: "a-s1-design-2026-08-16.md", source: "direct-prefix", date });
  const s2 = makeMatch({
    filename: "b-s2-design-2026-08-16.md",
    source: "underscore-variant",
    date,
  });
  const s3 = makeMatch({
    filename: "c-s3-design-2026-08-16.md",
    source: "exact-prefix-before-design",
    date,
  });
  const s4 = makeMatch({
    filename: "d-s4-design-2026-08-16.md",
    source: "prefix-starts-with-topic",
    date,
  });
  const s5 = makeMatch({
    filename: "e-s5-design-2026-08-16.md",
    source: "all-tokens-contained",
    date,
  });

  // 6. {S1, S2}: S1 beats S2
  assertEquals(compareDesignDocMatches(s1, s2) < 0, true, "{S1, S2} -> S1 beats S2 on date tie");
  // 7. {S1, S3}: S1 beats S3
  assertEquals(compareDesignDocMatches(s1, s3) < 0, true, "{S1, S3} -> S1 beats S3 on date tie");
  // 8. {S1, S4}: S1 beats S4
  assertEquals(compareDesignDocMatches(s1, s4) < 0, true, "{S1, S4} -> S1 beats S4 on date tie");
  // 9. {S1, S5}: S1 beats S5
  assertEquals(compareDesignDocMatches(s1, s5) < 0, true, "{S1, S5} -> S1 beats S5 on date tie");

  // 10. {S2, S3}: S2 beats S3
  assertEquals(compareDesignDocMatches(s2, s3) < 0, true, "{S2, S3} -> S2 beats S3 on date tie");
  // 11. {S2, S4}: S2 beats S4
  assertEquals(compareDesignDocMatches(s2, s4) < 0, true, "{S2, S4} -> S2 beats S4 on date tie");
  // 12. {S2, S5}: S2 beats S5
  assertEquals(compareDesignDocMatches(s2, s5) < 0, true, "{S2, S5} -> S2 beats S5 on date tie");

  // 13. {S3, S4}: S3 beats S4
  assertEquals(compareDesignDocMatches(s3, s4) < 0, true, "{S3, S4} -> S3 beats S4 on date tie");
  // 14. {S3, S5}: S3 beats S5
  assertEquals(compareDesignDocMatches(s3, s5) < 0, true, "{S3, S5} -> S3 beats S5 on date tie");

  // 15. {S4, S5}: S4 beats S5
  assertEquals(compareDesignDocMatches(s4, s5) < 0, true, "{S4, S5} -> S4 beats S5 on date tie");

  // Between topic-level sources, newer date beats older regardless of source:
  const s5NewerDate = makeMatch({
    filename: "s5-newer-design-2026-09-01.md",
    source: "all-tokens-contained",
    date: "2026-09-01",
  });
  assertEquals(
    compareDesignDocMatches(s5NewerDate, s1) < 0,
    true,
    "Newer date in S5 beats older date in S1",
  );

  // --- Rule 3: 6 Self-collisions (each source against itself) ---
  // Newer date wins; on date tie, filename descending wins.
  const testSelfCollision = (src: TopicMatchSource) => {
    const older = makeMatch({
      filename: `doc-older-${src}-2026-07-01.md`,
      source: src,
      date: "2026-07-01",
    });
    const newer = makeMatch({
      filename: `doc-newer-${src}-2026-08-01.md`,
      source: src,
      date: "2026-08-01",
    });
    assertEquals(compareDesignDocMatches(newer, older) < 0, true, `${src} newer date wins`);

    // Date tie -> filename descending (b.localeCompare(a))
    const fileAlpha = makeMatch({
      filename: `alpha-${src}-2026-08-01.md`,
      source: src,
      date: "2026-08-01",
    });
    const fileBeta = makeMatch({
      filename: `beta-${src}-2026-08-01.md`,
      source: src,
      date: "2026-08-01",
    });
    assertEquals(
      compareDesignDocMatches(fileBeta, fileAlpha) < 0,
      true,
      `${src} filename descending wins`,
    );
  };

  // 16. {S1, S1}
  testSelfCollision("direct-prefix");
  // 17. {S2, S2}
  testSelfCollision("underscore-variant");
  // 18. {S3, S3}
  testSelfCollision("exact-prefix-before-design");
  // 19. {S4, S4}
  testSelfCollision("prefix-starts-with-topic");
  // 20. {S5, S5}
  testSelfCollision("all-tokens-contained");
  // 21. {S6, S6}
  testSelfCollision("theme-fallback");
});

Deno.test("web-jam-tools#1098: theme folder with both theme-level and topic-level docs resolves to topic-level one", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "theme-fallback-test-" });
  const themeDir = path.join(tempDir, "gig-outreach");
  await Deno.mkdir(themeDir, { recursive: true });

  // A theme folder holds both gig-outreach-design-*.md (theme-level doc, newer date 2026-09-18)
  // and book-gig-design-*.md (topic-level doc, older date 2026-08-16)
  const themeDoc = path.join(themeDir, "gig-outreach-design-2026-09-18.md");
  const topicDoc = path.join(themeDir, "book-gig-design-2026-08-16.md");

  await Deno.writeTextFile(
    themeDoc,
    "# Gig Outreach Design\n\n## Appendix B — decision record\n\n| # | Decision | Outcome |\n|---|---|---|\n| 1 | Scope | Unified gig outreach |\n",
  );
  await Deno.writeTextFile(
    topicDoc,
    "# Book Gig Design\n\n## Appendix B — decision record\n\n| # | Decision | Outcome |\n|---|---|---|\n| 1 | Cadence | Bi-weekly pitches |\n",
  );

  try {
    // 1. Topic 'book-gig' resolves to the topic-level doc, NOT the newer theme-level doc
    const bookGigMatch = await findExistingDesignDoc({
      topic: "book-gig",
      theme: "gig-outreach",
      dropboxDir: tempDir,
    });
    assertEquals(bookGigMatch !== null, true);
    assertEquals(bookGigMatch?.filename, "book-gig-design-2026-08-16.md");
    assertEquals(bookGigMatch?.source, "exact-prefix-before-design");

    // Also works without explicit theme option when scanning all themes
    const bookGigMatchAll = await findExistingDesignDoc({
      topic: "book-gig",
      dropboxDir: tempDir,
    });
    assertEquals(bookGigMatchAll !== null, true);
    assertEquals(bookGigMatchAll?.filename, "book-gig-design-2026-08-16.md");

    // 2. Topic 'venue-mining' has no topic-level doc in gig-outreach, so it resolves to theme-level fallback
    const venueMiningMatch = await findExistingDesignDoc({
      topic: "venue-mining",
      theme: "gig-outreach",
      dropboxDir: tempDir,
    });
    assertEquals(venueMiningMatch !== null, true);
    assertEquals(venueMiningMatch?.filename, "gig-outreach-design-2026-09-18.md");
    assertEquals(venueMiningMatch?.source, "theme-fallback");
    assertEquals(venueMiningMatch?.theme, "gig-outreach");

    // 3. Step zero lists shared words but never resolves an unrelated theme document.
    const resolution = await resolveCanonicalDesignDoc({
      topic: "venue-mining",
      theme: "gig-outreach",
      dropboxDir: tempDir,
    });
    assertEquals(resolution.outcome, "could-not-tell");
    assertEquals(resolution.match, null);
    assertEquals(resolution.decisions.length, 0);

    // 4. refuseRedundantDesignDoc throws when trying to create parallel document for venue-mining in gig-outreach
    await assertRejects(
      async () => {
        await refuseRedundantDesignDoc({
          topic: "venue-mining",
          theme: "gig-outreach",
          dropboxDir: tempDir,
        });
      },
      Error,
      "Refusing to create redundant parallel design document",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 opens Gate 1 record as open and clears any earlier approval", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-run-record-" });
  const docPath = path.join(tempDir, "sample-design-2026-09-25.md");
  await Deno.writeTextFile(docPath, MINIMAL_LINT_CLEAN_DOC);
  const stateDir = path.join(tempDir, "state");

  try {
    const result = await runGate1({
      docPath,
      noOpen: true,
      screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
      verifyCitationsImpl: (_c, dPath) =>
        Promise.resolve({ valid: true, violations: [], docPath: dPath }),
      stateDir,
    });

    assertEquals(typeof result.recordPath, "string");
    const status1 = await getGate1Status(docPath, { stateDir });
    assertEquals(status1.status, "open");

    // Approve the record
    await approveGate1Record(docPath, "Approved by Josh", { stateDir });
    const status2 = await getGate1Status(docPath, { stateDir });
    assertEquals(status2.status, "approved");
    assertEquals(status2.reply, "Approved by Josh");

    // Re-run runGate1 on the same document: approval must be cleared and reset to open
    const rerunResult = await runGate1({
      docPath,
      noOpen: true,
      screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
      verifyCitationsImpl: (_c, dPath) =>
        Promise.resolve({ valid: true, violations: [], docPath: dPath }),
      stateDir,
    });

    assertEquals(typeof rerunResult.recordPath, "string");
    const status3 = await getGate1Status(docPath, { stateDir });
    assertEquals(status3.status, "open");
    assertEquals(status3.reply, undefined);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("web-jam-tools#1394: matchThemeFolder matches theme folder ignoring casing and separators", () => {
  assertEquals(normalizeThemeName("AI Misbehaves"), "ai_misbehaves");
  assertEquals(normalizeThemeName("Access Controls"), "access_controls");
  assertEquals(normalizeThemeName("token-savings"), "token_savings");
  assertEquals(normalizeThemeName("Token_Savings"), "token_savings");

  assertEquals(matchThemeFolder("AI Misbehaves", ["AI_Misbehaves"]), {
    outcome: "match",
    folder: "AI_Misbehaves",
  });
  assertEquals(matchThemeFolder("Access Controls", ["Access_Controls"]), {
    outcome: "match",
    folder: "Access_Controls",
  });
  assertEquals(matchThemeFolder("token-savings", ["Token_Savings"]), {
    outcome: "match",
    folder: "Token_Savings",
  });
  assertEquals(matchThemeFolder("gig-outreach", ["gig-outreach"]), {
    outcome: "match",
    folder: "gig-outreach",
  });
  assertEquals(matchThemeFolder("AI_Misbehaves", ["AI_Misbehaves"]), {
    outcome: "match",
    folder: "AI_Misbehaves",
  });
  assertEquals(
    matchThemeFolder("token-savings", ["token-savings", "Token_Savings"]),
    {
      outcome: "match",
      folder: "token-savings",
    },
  );
  assertEquals(
    matchThemeFolder("Token Savings", ["token-savings", "Token_Savings"]),
    {
      outcome: "ambiguous",
      matches: ["Token_Savings", "token-savings"],
    },
  );
  assertEquals(matchThemeFolder("song-recordings", []), {
    outcome: "none",
  });
  assertEquals(matchThemeFolder("backup", ["backups", "backup-restore"]), {
    outcome: "none",
  });
});

Deno.test("web-jam-tools#1394: resolveCanonicalDesignDoc matches theme folder ignoring casing and separators (9-case closed set)", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "theme-folder-resolution-" });
  try {
    // Set up initial folders
    await Deno.mkdir(path.join(tempDir, "AI_Misbehaves"), { recursive: true });
    await Deno.mkdir(path.join(tempDir, "Access_Controls"), { recursive: true });
    await Deno.mkdir(path.join(tempDir, "Token_Savings"), { recursive: true });
    await Deno.mkdir(path.join(tempDir, "gig-outreach"), { recursive: true });
    await Deno.mkdir(path.join(tempDir, "backups"), { recursive: true });
    await Deno.mkdir(path.join(tempDir, "backup-restore"), { recursive: true });

    // 1. "AI Misbehaves" -> "AI_Misbehaves" (resolves)
    const res1 = await resolveCanonicalDesignDoc({
      topic: "test-topic",
      theme: "AI Misbehaves",
      dropboxDir: tempDir,
    });
    assertEquals(res1.outcome, "could-not-tell");

    // 2. "Access Controls" -> "Access_Controls" (resolves)
    const res2 = await resolveCanonicalDesignDoc({
      topic: "test-topic",
      theme: "Access Controls",
      dropboxDir: tempDir,
    });
    assertEquals(res2.outcome, "could-not-tell");

    // 3. "token-savings" -> "Token_Savings" (resolves)
    const res3 = await resolveCanonicalDesignDoc({
      topic: "test-topic",
      theme: "token-savings",
      dropboxDir: tempDir,
    });
    assertEquals(res3.outcome, "could-not-tell");

    // 4. "gig-outreach" -> "gig-outreach" (resolves)
    const res4 = await resolveCanonicalDesignDoc({
      topic: "test-topic",
      theme: "gig-outreach",
      dropboxDir: tempDir,
    });
    assertEquals(res4.outcome, "could-not-tell");

    // 5. "AI_Misbehaves" -> "AI_Misbehaves" (resolves)
    const res5 = await resolveCanonicalDesignDoc({
      topic: "test-topic",
      theme: "AI_Misbehaves",
      dropboxDir: tempDir,
    });
    assertEquals(res5.outcome, "could-not-tell");

    // Create "token-savings" alongside "Token_Savings"
    await Deno.mkdir(path.join(tempDir, "token-savings"), { recursive: true });
    await Deno.writeTextFile(
      path.join(tempDir, "token-savings", "test-topic-design-2026-10-14.md"),
      MINIMAL_LINT_CLEAN_DOC,
    );

    // 6. "token-savings" with ["token-savings", "Token_Savings"] present -> resolves to exact "token-savings"
    const res6 = await resolveCanonicalDesignDoc({
      topic: "test-topic",
      theme: "token-savings",
      dropboxDir: tempDir,
    });
    assertEquals(res6.outcome, "existing-document");
    assertEquals(res6.match?.theme, "token-savings");

    // 7. "Token Savings" with ["token-savings", "Token_Savings"] present -> refuses naming both
    const err7 = await assertRejects(
      () =>
        resolveCanonicalDesignDoc({
          topic: "test-topic",
          theme: "Token Savings",
          dropboxDir: tempDir,
        }),
      DesignDocResolutionRefusal,
    );
    assertStringIncludes(err7.message, 'multiple theme folders match "Token Savings"');
    assertStringIncludes(err7.message, '"Token_Savings"');
    assertStringIncludes(err7.message, '"token-savings"');

    // 8. "song-recordings" -> refuses naming path (no folder exists)
    const err8 = await assertRejects(
      () =>
        resolveCanonicalDesignDoc({
          topic: "test-topic",
          theme: "song-recordings",
          dropboxDir: tempDir,
        }),
      DesignDocResolutionRefusal,
    );
    assertStringIncludes(
      err8.message,
      'the theme folder "song-recordings" is missing or unreadable',
    );
    assertStringIncludes(err8.message, path.join(tempDir, "song-recordings"));

    // 9. "backup" with ["backups", "backup-restore"] present -> refuses naming path (neither matches; no prefix-match)
    const err9 = await assertRejects(
      () =>
        resolveCanonicalDesignDoc({
          topic: "test-topic",
          theme: "backup",
          dropboxDir: tempDir,
        }),
      DesignDocResolutionRefusal,
    );
    assertStringIncludes(err9.message, 'the theme folder "backup" is missing or unreadable');
    assertStringIncludes(err9.message, path.join(tempDir, "backup"));
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// --- "Epics, repositories and sub-issues" case 20 (web-jam-tools#1455) ---

const STAND_IN_CHILD_ENV = "WJT_STAND_IN_CHROME_CHILD";

Deno.test("epics case 20: the test files that reach the browser launcher record zero google-chrome launches", async () => {
  // The nested run below executes this file too; the guard keeps it from recursing.
  if (Deno.env.get(STAND_IN_CHILD_ENV)) return;

  const standInDir = await Deno.makeTempDir({ prefix: "stand-in-chrome-" });
  const launchLog = path.join(standInDir, "launches.log");
  const binDir = path.join(standInDir, "bin");
  await Deno.mkdir(binDir);
  await Deno.writeTextFile(
    path.join(binDir, "google-chrome"),
    `#!/bin/sh\necho "$@" >> "${launchLog}"\n`,
    { mode: 0o755 },
  );
  try {
    const repoDir = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "..");
    const files = [
      "test/design_issue_gate1.test.ts",
      "test/design_issue_lint_plan.test.ts",
      "test/design_issue_file_plan.test.ts",
      "test/create_issue.test.ts",
      "test/design_issue_lint_doc_proved_date.test.ts",
      "test/design_issue_lint_runbook.test.ts",
      "test/health_tracker_report_test.ts",
      "test/health_tracker_open_chrome_test.ts",
    ];
    const prevLiveChrome = Deno.env.get("WJT_LIVE_CHROME");
    Deno.env.set("WJT_LIVE_CHROME", "1");
    let result: Deno.CommandOutput;
    try {
      result = await new Deno.Command(Deno.execPath(), {
        args: [
          "test",
          "--cached-only",
          "--config",
          path.join(repoDir, "deno.json"),
          "--allow-env",
          "--allow-run",
          "--allow-read",
          "--allow-write",
          ...files.map((f) => path.join(repoDir, f)),
        ],
        cwd: repoDir,
        env: {
          PATH: `${binDir}:${Deno.env.get("PATH") ?? ""}`,
          [STAND_IN_CHILD_ENV]: "1",
          WJT_LIVE_CHROME: "",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
    } finally {
      if (prevLiveChrome === undefined) {
        Deno.env.delete("WJT_LIVE_CHROME");
      } else {
        Deno.env.set("WJT_LIVE_CHROME", prevLiveChrome);
      }
    }
    const stderr = new TextDecoder().decode(result.stderr);
    assertEquals(result.success, true, stderr + new TextDecoder().decode(result.stdout));

    let launches = "";
    try {
      launches = await Deno.readTextFile(launchLog);
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
    assertEquals(launches, "", "a test launched google-chrome");
  } finally {
    await Deno.remove(standInDir, { recursive: true });
  }
});

// --- "Checking the other designs" (web-jam-tools#1870) ---

const SWEEP_FIXTURES_DIR = new URL(
  "./fixtures/design-issue/other-designs-sweep",
  import.meta.url,
).pathname;

async function copySweepFixture(name: string, destDir: string): Promise<string> {
  const destPath = path.join(destDir, name);
  const content = await Deno.readTextFile(path.join(SWEEP_FIXTURES_DIR, name));
  await Deno.writeTextFile(destPath, content);
  return destPath;
}

Deno.test("checking other designs: decision record row dated presenting day refuses Gate 1 without --changed", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-sweep-req-changed-" });
  const docsDir = path.join(tempDir, "docs", "Token_Savings");
  const stateDir = path.join(tempDir, "state");
  await Deno.mkdir(docsDir, { recursive: true });

  try {
    const ownerPath = await copySweepFixture("owner-tier-order-design.md", docsDir);
    const fixedNow = () => new Date(2026, 10, 21, 12, 0, 0);

    assertEquals(hasDecisionRowDated(await Deno.readTextFile(ownerPath), "2026-11-21"), true);
    assertEquals(hasDecisionRowDated(await Deno.readTextFile(ownerPath), "2026-11-20"), false);

    await assertRejects(
      () =>
        runGate1({
          docPath: ownerPath,
          noOpen: true,
          dropboxDir: path.join(tempDir, "docs"),
          stateDir,
          nowImpl: fixedNow,
          screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
          verifyCitationsImpl: (_c, d) =>
            Promise.resolve({ valid: true, violations: [], docPath: d }),
        }),
      Error,
      'refusing Gate 1 without at least one --changed "<term>" argument',
    );

    await assertRejects(
      () =>
        runGate1({
          docPath: ownerPath,
          noOpen: true,
          dropboxDir: path.join(tempDir, "docs"),
          stateDir,
          nowImpl: fixedNow,
          changedTerms: ["   "],
          screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
          verifyCitationsImpl: (_c, d) =>
            Promise.resolve({ valid: true, violations: [], docPath: d }),
        }),
      Error,
      "--changed requires a non-empty search term",
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("checking other designs: whole-word case-sensitive search excludes history and searches backticks, quotes, and case lists", () => {
  const doc = `# Test
## Revision History
| Version | Date | Summary |
|---|---|---|
| 1.0.0 | 2026-10-01 | Hydrogen history |

## Body
Lowercase hydrogen and Hydrogen2 and myHydrogen must not match.
Whole word Hydrogen and \`Hydrogen\` and "Hydrogen" and Hydrogen-labeled must match.

> Verbatim quote mentioning Hydrogen must not match.

## Load-bearing premises
| Premise | Proof | Proved |
|---|---|---|
| Hydrogen premise | Checked | 2026-10-01 |

## Appendix C — Decision Record
| # | Decision | Outcome |
|---|---|---|
| 1 | Hydrogen choice | Shared |

## Appendix D — Premises that turned out false
| Premise | Reason |
|---|---|
| Hydrogen was slow | False |

## Appendix E — Case Lists
| Case | Outcome |
|---|---|
| \`Hydrogen\` | shared lane |
`;
  const searchable = extractSearchableLines(doc);
  assertEquals(searchable.some((l) => l.text.includes("Hydrogen history")), false);
  assertEquals(searchable.some((l) => l.text.includes("Verbatim quote")), false);
  assertEquals(searchable.some((l) => l.text.includes("Hydrogen premise")), false);
  assertEquals(searchable.some((l) => l.text.includes("Hydrogen choice")), false);
  assertEquals(searchable.some((l) => l.text.includes("Hydrogen was slow")), false);

  const hits = findChangedTermHits(doc, ["Hydrogen"]);
  assertEquals(hits.terms, ["Hydrogen"]);
  assertEquals(hits.lines, [9, 31]);
});

Deno.test("checking other designs: fixtures distinguish second normative table (unsettled) vs pointer (settled) and historical quotes vs local workflow (noted)", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-sweep-fixtures-" });
  const docsRoot = path.join(tempDir, "docs");
  const tokenDir = path.join(docsRoot, "Token_Savings");
  const opsDir = path.join(docsRoot, "Operations");
  const resumeDir = path.join(docsRoot, "resume-records");
  const stateDir = path.join(tempDir, "state");
  await Deno.mkdir(tokenDir, { recursive: true });
  await Deno.mkdir(opsDir, { recursive: true });
  await Deno.mkdir(resumeDir, { recursive: true });

  const fixedNow = () => new Date(2026, 10, 21, 12, 0, 0);
  const runBaseOpts = {
    noOpen: true,
    dropboxDir: docsRoot,
    stateDir,
    nowImpl: fixedNow,
    changedTerms: ["Hydrogen"],
    screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
    verifyCitationsImpl: (_c: string, d: string) =>
      Promise.resolve({ valid: true, violations: [], docPath: d }),
  };

  try {
    const ownerPath = await copySweepFixture("owner-tier-order-design.md", tokenDir);
    // resume-records copy must be ignored even though it mentions Hydrogen.
    await copySweepFixture("duplicate-normative-table-design.md", resumeDir);
    const duplicatePath = await copySweepFixture("duplicate-normative-table-design.md", opsDir);
    await copySweepFixture("historical-only-design.md", opsDir);

    // 1. Unsettled: second normative table + prescriptive case list refuses Gate 1 with lines and terms.
    const unsettledErr = await assertRejects(
      () => runGate1({ ...runBaseOpts, docPath: ownerPath }),
      Error,
      "Refusing Gate 1",
    );
    assertStringIncludes(unsettledErr.message, duplicatePath);
    assertStringIncludes(unsettledErr.message, "lines 13, 29");
    assertStringIncludes(unsettledErr.message, '"Hydrogen"');
    assertEquals(unsettledErr.message.includes("historical-only-design.md"), false);
    assertEquals(unsettledErr.message.includes("resume-records"), false);

    // 2. Replace duplicate normative table with pointer-to-owner fixture (revised today) + local workflow fixture.
    await Deno.remove(duplicatePath);
    const pointerPath = await copySweepFixture("pointer-to-owner-design.md", opsDir);
    const workflowPath = await copySweepFixture("local-workflow-design.md", opsDir);
    assertEquals(hasRevisionRowDated(await Deno.readTextFile(pointerPath), "2026-11-21"), true);

    // Local workflow is unsettled until noted via design:sweep-note.
    const workflowUnsettledErr = await assertRejects(
      () => runGate1({ ...runBaseOpts, docPath: ownerPath }),
      Error,
      workflowPath,
    );
    assertEquals(workflowUnsettledErr.message.includes(pointerPath), false);

    // Record sweep-note for local workflow.
    await recordSweepNote(
      ownerPath,
      workflowPath,
      "Local workflow consumes owner result without restating specification",
      { stateDir, nowImpl: fixedNow },
    );

    // 3. Now Gate 1 succeeds, records both settled entries, and renders them into HTML.
    const result = await runGate1({ ...runBaseOpts, docPath: ownerPath });
    assertEquals(result.otherDesignSweep?.terms, ["Hydrogen"]);
    assertEquals(result.otherDesignSweep?.entries.length, 2);

    const pointerEntry = result.otherDesignSweep?.entries.find((e) => e.otherPath === pointerPath);
    assertEquals(pointerEntry?.status, "revised");
    assertEquals(pointerEntry?.revisionDate, "2026-11-21");

    const workflowEntry = result.otherDesignSweep?.entries.find((e) =>
      e.otherPath === workflowPath
    );
    assertEquals(workflowEntry?.status, "noted");
    assertEquals(
      workflowEntry?.reason,
      "Local workflow consumes owner result without restating specification",
    );

    const record = await loadGate1Record(ownerPath, { stateDir });
    assertEquals(record?.otherDesignSweep?.entries.length, 2);

    const html = await Deno.readTextFile(result.htmlPath);
    assertStringIncludes(html, "Other designs checked for changed rulings");
    assertStringIncludes(html, pointerPath);
    assertStringIncludes(html, "Revised on 2026-11-21");
    assertStringIncludes(html, workflowPath);
    assertStringIncludes(
      html,
      "Local workflow consumes owner result without restating specification",
    );
    assertEquals(html.includes("historical-only-design.md"), false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("checking other designs: unreadable design blocks as unchecked until noted via design:sweep-note", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-sweep-unreadable-" });
  const docsRoot = path.join(tempDir, "docs");
  const tokenDir = path.join(docsRoot, "Token_Savings");
  const stateDir = path.join(tempDir, "state");
  await Deno.mkdir(tokenDir, { recursive: true });

  const fixedNow = () => new Date(2026, 10, 21, 12, 0, 0);

  try {
    const ownerPath = await copySweepFixture("owner-tier-order-design.md", tokenDir);
    const brokenSymlinkPath = path.join(tokenDir, "unreadable-archive-design.md");
    await Deno.symlink(path.join(tempDir, "missing-target.md"), brokenSymlinkPath);

    const uncheckedErr = await assertRejects(
      () =>
        runGate1({
          docPath: ownerPath,
          noOpen: true,
          dropboxDir: docsRoot,
          stateDir,
          nowImpl: fixedNow,
          changedTerms: ["Hydrogen"],
          screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
          verifyCitationsImpl: (_c, d) =>
            Promise.resolve({ valid: true, violations: [], docPath: d }),
        }),
      Error,
      "unchecked — cannot be read",
    );
    assertStringIncludes(uncheckedErr.message, brokenSymlinkPath);

    await recordSweepNote(
      ownerPath,
      brokenSymlinkPath,
      "Dangling archive symlink pending drive sync",
      { stateDir, nowImpl: fixedNow },
    );

    const result = await runGate1({
      docPath: ownerPath,
      noOpen: true,
      dropboxDir: docsRoot,
      stateDir,
      nowImpl: fixedNow,
      changedTerms: ["Hydrogen"],
      screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
      verifyCitationsImpl: (_c, d) => Promise.resolve({ valid: true, violations: [], docPath: d }),
    });
    assertEquals(result.otherDesignSweep?.entries, [
      {
        otherPath: brokenSymlinkPath,
        lines: [],
        terms: [],
        status: "unreadable-noted",
        reason: "Dangling archive symlink pending drive sync",
      },
    ]);

    const html = await Deno.readTextFile(result.htmlPath);
    assertStringIncludes(html, "Unchecked (unreadable, noted)");
    assertStringIncludes(html, "Dangling archive symlink pending drive sync");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("checking other designs: CLI --changed and --dropbox-dir work and deno.json registers design:sweep-note with scoped permissions", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-sweep-cli-" });
  const docsRoot = path.join(tempDir, "docs");
  const tokenDir = path.join(docsRoot, "Token_Savings");
  const stateDir = path.join(tempDir, "state");
  await Deno.mkdir(tokenDir, { recursive: true });

  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => logs.push(args.join(" "));
  console.error = (...args: unknown[]) => errors.push(args.join(" "));

  try {
    const ownerPath = await copySweepFixture("owner-tier-order-design.md", tokenDir);
    await copySweepFixture("historical-only-design.md", tokenDir);

    const badExit = await runGate1Cli(
      [ownerPath, "--changed", "", "--dropbox-dir", docsRoot, "--state-dir", stateDir, "--no-open"],
      {
        nowImpl: () => new Date(2026, 10, 21, 12, 0, 0),
        screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
        // The fixture's citations are made up; never look them up on GitHub (CI has no gh).
        verifyCitationsImpl: (_c, d) =>
          Promise.resolve({ valid: true, violations: [], docPath: d }),
      },
    );
    assertEquals(badExit, 1);
    assertStringIncludes(errors.join("\n"), "--changed requires a non-empty search term");

    const okExit = await runGate1Cli(
      [
        ownerPath,
        "--changed",
        "Hydrogen",
        "--dropbox-dir",
        docsRoot,
        "--state-dir",
        stateDir,
        "--no-open",
      ],
      {
        nowImpl: () => new Date(2026, 10, 21, 12, 0, 0),
        screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
        // The fixture's citations are made up; never look them up on GitHub (CI has no gh).
        verifyCitationsImpl: (_c, d) =>
          Promise.resolve({ valid: true, violations: [], docPath: d }),
      },
    );
    assertEquals(okExit, 0);
    assertStringIncludes(logs.join("\n"), '[design:gate1] Checked other designs for "Hydrogen"');

    const repoRoot = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "..");
    const denoConfig = JSON.parse(await Deno.readTextFile(path.join(repoRoot, "deno.json")));
    const sweepTask: string | undefined = denoConfig.tasks?.["design:sweep-note"];
    assertEquals(typeof sweepTask, "string");
    assertEquals(sweepTask?.includes(" -A "), false);
    assertEquals(sweepTask?.includes("--allow-env="), true);
    assertEquals(sweepTask?.includes("--allow-read="), true);
    assertEquals(sweepTask?.includes("--allow-write="), true);

    const helpRun = await new Deno.Command(Deno.execPath(), {
      args: ["task", "--config", path.join(repoRoot, "deno.json"), "design:sweep-note", "--help"],
      cwd: repoRoot,
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(helpRun.success, true, new TextDecoder().decode(helpRun.stderr));
    assertStringIncludes(new TextDecoder().decode(helpRun.stdout), "deno task design:sweep-note");
  } finally {
    console.log = origLog;
    console.error = origErr;
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("skills/design-issue/SKILL.md covers single-owner and Checking the other designs instructions before Gate 1", async () => {
  const repoRoot = path.resolve(path.dirname(path.fromFileUrl(import.meta.url)), "..");
  const skillText = await Deno.readTextFile(path.join(repoRoot, "skills/design-issue/SKILL.md"));
  assertStringIncludes(skillText, '"Checking the other designs"');
  assertStringIncludes(skillText, '"One document owns each rule"');
  assertStringIncludes(skillText, '--changed "<term>"');
  assertStringIncludes(skillText, "pointer to the owning document and its section");
  assertStringIncludes(
    skillText,
    'deno task design:sweep-note <doc.md> <other.md> --reason "<why>"',
  );
});

Deno.test("runMatchDesignCli manages rolling approved baseline copy with --state-dir, prints status, and fails closed on corrupt record", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "match-design-copy-cli-" });
  const dropboxDir = path.join(tempDir, "dropbox");
  const themeDir = path.join(dropboxDir, "Token_Savings");
  const stateDir = path.join(tempDir, "state");
  await Deno.mkdir(themeDir, { recursive: true });
  await Deno.mkdir(stateDir, { recursive: true });

  try {
    const docPath = path.join(themeDir, "sample-topic-design.md");
    const approvedText = "# Sample Topic\n\nApproved body.\n";
    await Deno.writeTextFile(docPath, approvedText);
    const copyPath = getGate1ApprovedCopyPath(docPath, stateDir);

    await openGate1Record(docPath, approvedText, { stateDir });
    const approved = await approveGate1Record(docPath, "i approve", { stateDir });
    assertEquals(await Deno.readTextFile(copyPath), approvedText);
    const approvedDate = toLocalIsoDate(new Date(approved.record.approvedAt!));

    // Backfill missing copy when document matches approvedFingerprint -> synced
    await Deno.remove(copyPath);
    const copyLogs: string[] = [];
    const codeCopy = await runMatchDesignCli(
      ["sample-topic", "--dropbox-dir", dropboxDir, "--state-dir", stateDir],
      { log: (m) => copyLogs.push(m), errorLog: () => {} },
    );
    assertEquals(codeCopy, 0);
    assertEquals(await Deno.readTextFile(copyPath), approvedText);
    assertStringIncludes(
      copyLogs.join("\n"),
      `[design:match-design] Approved baseline: synced ${copyPath}`,
    );

    // Replace stale copy when document still matches approvedFingerprint -> synced
    await Deno.writeTextFile(copyPath, "# Stale copy\n");
    const replaceLogs: string[] = [];
    const codeReplace = await runMatchDesignCli(
      [docPath, "--dropbox-dir", dropboxDir, "--state-dir", stateDir],
      { log: (m) => replaceLogs.push(m), errorLog: () => {} },
    );
    assertEquals(codeReplace, 0);
    assertEquals(await Deno.readTextFile(copyPath), approvedText);
    assertStringIncludes(
      replaceLogs.join("\n"),
      `[design:match-design] Approved baseline: synced ${copyPath}`,
    );

    // Modified document with existing copy -> kept existing
    await Deno.writeTextFile(docPath, "# Sample Topic\n\nEdited body.\n");
    const keptLogs: string[] = [];
    const codeKept = await runMatchDesignCli(
      [docPath, "--dropbox-dir", dropboxDir, "--state-dir", stateDir],
      { log: (m) => keptLogs.push(m), errorLog: () => {} },
    );
    assertEquals(codeKept, 0);
    assertEquals(await Deno.readTextFile(copyPath), approvedText);
    assertStringIncludes(
      keptLogs.join("\n"),
      `[design:match-design] Approved baseline: kept existing ${copyPath}`,
    );

    // Modified document without copy -> MISSING (and does not write wrong baseline)
    await Deno.remove(copyPath);
    const missingLogs: string[] = [];
    const codeMissing = await runMatchDesignCli(
      [docPath, "--dropbox-dir", dropboxDir, "--state-dir", stateDir],
      { log: (m) => missingLogs.push(m), errorLog: () => {} },
    );
    assertEquals(codeMissing, 0);
    await assertRejects(() => Deno.stat(copyPath), Deno.errors.NotFound);
    assertStringIncludes(
      missingLogs.join("\n"),
      `[design:match-design] Approved baseline: MISSING — document already differs from its ${approvedDate} approval and no .approved.md copy exists; yellow highlights will be unavailable at Gate 1 until re-approved.`,
    );

    // Corrupt Gate 1 record fails closed (exit 2)
    await Deno.writeTextFile(getGate1RecordPath(docPath, stateDir), "{broken json");
    const errors: string[] = [];
    const codeFail = await runMatchDesignCli(
      [docPath, "--dropbox-dir", dropboxDir, "--state-dir", stateDir],
      { log: () => {}, errorLog: (m) => errors.push(m) },
    );
    assertEquals(codeFail, 2);
    assertStringIncludes(errors.join("\n"), "could not tell");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("runGate1 hands approved baseline copy to renderer and preserves approval date across Gate 1 re-runs", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-approved-copy-render-" });
  const docsRoot = path.join(tempDir, "dropbox");
  const themeDir = path.join(docsRoot, "Token_Savings");
  const stateDir = path.join(tempDir, "state");
  await Deno.mkdir(themeDir, { recursive: true });
  await Deno.mkdir(stateDir, { recursive: true });

  try {
    const docPath = path.join(themeDir, "sample-highlight-design.md");
    const approvedDoc = `# Sample Highlight Design

## Revision History

| Version | Date | Epic / Issue | Why | Added / Modified Requirements |
|---|---|---|---|---|
| 1.0.0 | 2026-11-20 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Initial approved baseline. | — |

## Requirements

Original requirement text.

## Both surfaces

Identical on Claude Code, agy, and Codex.

## Load-bearing premises

| Premise | Proof | Proved |
|---|---|---|
| Base fact | Checked locally | ${TODAY} |
`;

    await Deno.writeTextFile(docPath, approvedDoc);
    await openGate1Record(docPath, approvedDoc, { stateDir });
    await approveGate1Record(docPath, "i approve", { stateDir });
    await syncApprovedCopyOnMatch(docPath, undefined, { stateDir });

    const revisedDoc = `# Sample Highlight Design

## Revision History

| Version | Date | Epic / Issue | Why | Added / Modified Requirements |
|---|---|---|---|---|
| 1.0.0 | 2026-11-20 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Initial approved baseline. | — |
| 1.1.0 | 2026-11-21 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Clarified requirement wording. | Modified: [Requirements](#requirements) |

## Requirements

Updated requirement text.

## Both surfaces

Identical on Claude Code, agy, and Codex.

## Load-bearing premises

| Premise | Proof | Proved |
|---|---|---|
| Base fact | Checked locally | ${TODAY} |
`;
    await Deno.writeTextFile(docPath, revisedDoc);

    // First Gate 1 presentation
    const first = await runGate1({
      docPath,
      dropboxDir: docsRoot,
      stateDir,
      noOpen: true,
      nowImpl: () => new Date(2026, 10, 21, 12, 0, 0),
      screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
      verifyCitationsImpl: (_c, d) => Promise.resolve({ valid: true, violations: [], docPath: d }),
    });
    const firstHtml = await Deno.readTextFile(first.htmlPath);
    assertStringIncludes(firstHtml, 'id="rev-banner"');
    assertStringIncludes(firstHtml, "2 changes since you approved this on ");
    assertStringIncludes(
      firstHtml,
      '<p class="rev-changed" data-rev-change="true">Updated requirement text.</p>',
    );

    // Second Gate 1 presentation before approval still keeps the approval date via premiseRowsStoredAt
    const second = await runGate1({
      docPath,
      dropboxDir: docsRoot,
      stateDir,
      noOpen: true,
      nowImpl: () => new Date(2026, 10, 21, 13, 0, 0),
      screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
      verifyCitationsImpl: (_c, d) => Promise.resolve({ valid: true, violations: [], docPath: d }),
    });
    const secondHtml = await Deno.readTextFile(second.htmlPath);
    assertStringIncludes(secondHtml, "2 changes since you approved this on ");

    // Corrupt/unreadable approved copy path (e.g. directory) fails closed without opening the Gate 1 record
    const recordBeforeRefusal = await loadGate1Record(docPath, { stateDir });
    const copyPath = getGate1ApprovedCopyPath(docPath, stateDir);
    await Deno.remove(copyPath);
    await Deno.mkdir(copyPath);
    await assertRejects(
      () =>
        runGate1({
          docPath,
          dropboxDir: docsRoot,
          stateDir,
          noOpen: true,
          nowImpl: () => new Date(2026, 10, 21, 13, 0, 0),
          screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
          verifyCitationsImpl: (_c, d) =>
            Promise.resolve({ valid: true, violations: [], docPath: d }),
        }),
      Error,
      "Cannot read approved baseline copy",
    );
    const recordAfterRefusal = await loadGate1Record(docPath, { stateDir });
    assertEquals(recordAfterRefusal?.presentedAt, recordBeforeRefusal?.presentedAt);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("rolling baseline & missing-baseline reporting: gate1-approve keeps/updates baseline across edits without match-design and gate1 prints count or missing warning + notice bar", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "gate1-rolling-baseline-" });
  const docsRoot = path.join(tempDir, "dropbox");
  const themeDir = path.join(docsRoot, "Token_Savings");
  const stateDir = path.join(tempDir, "state");
  await Deno.mkdir(themeDir, { recursive: true });
  await Deno.mkdir(stateDir, { recursive: true });

  const makeDoc = (revRows: string, bodyLine: string) =>
    `# Rolling Baseline Design

## Revision History

| Version | Date | Epic / Issue | Why | Added / Modified Requirements |
|---|---|---|---|---|
${revRows}

## Requirements

${bodyLine}

## Both surfaces

Identical on Claude Code, agy, and Codex.

## Load-bearing premises

| Premise | Proof | Proved |
|---|---|---|
| Base fact | Checked locally | 2026-11-21 |
`;

  const runCliGate1 = async (docPath: string, now: Date) => {
    const logs: string[] = [];
    const errors: string[] = [];
    const code = await runGate1Cli(
      [docPath, "--state-dir", stateDir, "--dropbox-dir", docsRoot, "--no-open"],
      {
        nowImpl: () => now,
        screenshotImpl: () => Promise.resolve({ sizeBytes: 1234 }),
        verifyCitationsImpl: (_c, d) =>
          Promise.resolve({ valid: true, violations: [], docPath: d }),
        log: (m) => logs.push(m),
        errorLog: (m) => errors.push(m),
      },
    );
    assertEquals(code, 0, `runGate1Cli failed: ${errors.join("\n")}`);
    const html = await Deno.readTextFile(resolveHtmlPath(docPath));
    return {
      code,
      stdout: logs.join("\n"),
      stderr: errors.join("\n"),
      html,
      mainHtml: html.split("<main>")[1]?.split("</main>")[0] ?? "",
    };
  };

  try {
    // Row 7: Brand-new document with no prior approval -> no warning, no notice bar, no highlights
    const brandNewDoc = path.join(themeDir, "brand-new-design.md");
    const v1 = makeDoc(
      `| 1.0.0 | 2026-11-20 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Initial baseline. | Added: [Requirements](#requirements) |`,
      "Initial requirement text.",
    );
    await Deno.writeTextFile(brandNewDoc, v1);

    const newRes = await runCliGate1(brandNewDoc, new Date(2026, 10, 21, 10, 0, 0));
    assertEquals(newRes.code, 0);
    assertFalse(newRes.stdout.includes("WARNING: no .approved.md baseline"));
    assertFalse(newRes.stdout.includes("Revision highlights:"));
    assertFalse(newRes.mainHtml.includes('id="rev-missing-baseline-banner"'));
    assertFalse(newRes.mainHtml.includes('id="rev-banner"'));
    assertFalse(newRes.mainHtml.includes("data-rev-change"));

    // Row 1 & Row 2: Approve v1, edit directly to v2 without match-design, approve v2, edit to v3, present v3
    await approveGate1Record(brandNewDoc, "i approve v1", { stateDir });
    const copyPath = getGate1ApprovedCopyPath(brandNewDoc, stateDir);
    assertEquals(await Deno.readTextFile(copyPath), v1);

    const v2 = makeDoc(
      `| 1.0.0 | 2026-11-20 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Initial baseline. | Added: [Requirements](#requirements) |
| 1.1.0 | 2026-11-21 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Revised directly. | Modified: [Requirements](#requirements) |`,
      "Second version requirement text.",
    );
    await Deno.writeTextFile(brandNewDoc, v2);

    const presentV2 = await runCliGate1(brandNewDoc, new Date(2026, 10, 21, 11, 0, 0));
    assertEquals(presentV2.code, 0);
    assertEquals(await Deno.readTextFile(copyPath), v1);
    const approvedV2 = await approveGate1Record(brandNewDoc, "i approve v2", { stateDir });
    const v2Date = toLocalIsoDate(new Date(approvedV2.record.approvedAt!));
    assertEquals(await Deno.readTextFile(copyPath), v2);

    // Edit to v3 without calling match-design -> design:gate1 highlights only v2->v3 and prints count
    const v3 = makeDoc(
      `| 1.0.0 | 2026-11-20 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Initial baseline. | Added: [Requirements](#requirements) |
| 1.1.0 | 2026-11-21 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Revised directly. | Modified: [Requirements](#requirements) |
| 1.2.0 | 2026-11-21 | [sample issue](https://github.com/WebJamApps/web-jam-tools/issues/1) | Third revision. | Modified: [Requirements](#requirements) |`,
      "Third version requirement text.",
    );
    await Deno.writeTextFile(brandNewDoc, v3);

    const presentV3 = await runCliGate1(brandNewDoc, new Date(2026, 10, 21, 12, 0, 0));
    assertEquals(presentV3.code, 0);
    assertStringIncludes(
      presentV3.html,
      '<p class="rev-changed" data-rev-change="true">Third version requirement text.</p>',
    );
    assertStringIncludes(
      presentV3.stdout,
      `[design:gate1] Revision highlights: 2 changes highlighted in yellow against ${v2Date} baseline`,
    );

    // Row 6a: Missing .approved.md with record.approvedAt present -> prints warning + renders notice bar, Gate 1 opens
    const missingApprovedDoc = path.join(themeDir, "missing-baseline-design.md");
    await Deno.writeTextFile(missingApprovedDoc, v1);
    await openGate1Record(missingApprovedDoc, v1, { stateDir });
    const missingApproved = await approveGate1Record(missingApprovedDoc, "i approve", { stateDir });
    const missingApprovedDate = toLocalIsoDate(new Date(missingApproved.record.approvedAt!));
    await Deno.remove(getGate1ApprovedCopyPath(missingApprovedDoc, stateDir));
    await Deno.writeTextFile(missingApprovedDoc, v2);

    const missingRun1 = await runCliGate1(missingApprovedDoc, new Date(2026, 10, 21, 13, 0, 0));
    assertEquals(missingRun1.code, 0);
    assertStringIncludes(
      missingRun1.stdout,
      `[design:gate1] WARNING: no .approved.md baseline found for previously approved document (last approved ${missingApprovedDate}) — rendering without yellow highlights.`,
    );
    assertStringIncludes(missingRun1.html, 'id="rev-missing-baseline-banner"');
    assertStringIncludes(
      missingRun1.html,
      `No approved baseline copy was found for the ${missingApprovedDate} approval — yellow revision highlights are unavailable for this presentation; approving Gate 1 will save a fresh baseline.`,
    );
    assertFalse(missingRun1.mainHtml.includes("data-rev-change"));
    const reopenedRecord = await loadGate1Record(missingApprovedDoc, { stateDir });
    assertEquals(reopenedRecord?.approvedAt, undefined);
    assertEquals(reopenedRecord?.premiseRowsSource, "approval");

    // Row 6b: Missing .approved.md when record.approvedAt was already cleared (premiseRowsSource === "approval")
    const missingRun2 = await runCliGate1(missingApprovedDoc, new Date(2026, 10, 21, 14, 0, 0));
    assertEquals(missingRun2.code, 0);
    assertStringIncludes(
      missingRun2.stdout,
      `[design:gate1] WARNING: no .approved.md baseline found for previously approved document (last approved ${missingApprovedDate}) — rendering without yellow highlights.`,
    );
    assertStringIncludes(missingRun2.html, 'id="rev-missing-baseline-banner"');
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

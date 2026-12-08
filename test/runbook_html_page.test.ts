import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import {
  checkJoshBodyRunbookHtmlPages,
  extractRunbookMarkdownRefs,
  isRunbookMarkdownFilename,
  resolveSiblingHtmlPath,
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

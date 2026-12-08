import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";
import {
  checkJoshBodyRunbookHtmlPages,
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

Deno.test("runbookMarkdownPathsInBody extracts local runbook paths and ignores fenced blocks and URLs", () => {
  const home = "/tmp/fake-home";
  const body = [
    "## Verification",
    "```",
    "file:///tmp/in-fence-runbook.html",
    "~/Dropbox/web-jam-llms/Ops/in-fence-runbook.md",
    "```",
    "See `~/Dropbox/web-jam-llms/Ops/cloudflare-runbook.md` and `/tmp/my dir/spaced-runbook.md`.",
    "Also $HOME/Dropbox/web-jam-llms/Ops/env-runbook.md and [link](file:///tmp/linked-runbook.md).",
    "Non-runbook: `~/Dropbox/web-jam-llms/Ops/ops-design.md`, https://example.com/remote-runbook.md, and `cloudflare-runbook.md`.",
  ].join("\n");

  const refs = runbookMarkdownPathsInBody(body, (name) => name === "HOME" ? home : undefined);
  assertEquals(refs, [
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
      raw: "file:///tmp/linked-runbook.md",
      resolved: "/tmp/linked-runbook.md",
    },
  ]);
  assertEquals(
    resolveSiblingHtmlPath("/tmp/linked-runbook.md"),
    "/tmp/linked-runbook.html",
  );
});

Deno.test("checkJoshBodyRunbookHtmlPages: Outcome 1 (page present, no runbook named, path inside fence) passes", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "runbook-html-pass-" });
  try {
    const mdPath = path.join(tempDir, "setup-runbook.md");
    const htmlPath = path.join(tempDir, "setup-runbook.html");
    await Deno.writeTextFile(mdPath, "# Setup\n");
    await Deno.writeTextFile(htmlPath, '<html lang="en" data-theme="dark"></html>');

    // Page present
    await checkJoshBodyRunbookHtmlPages(
      `## Runbook\n\n\`${mdPath}\`\n`,
      { issueTitle: "Manual verification: setup" },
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

Deno.test("checkJoshBodyRunbookHtmlPages: Outcome 2 (page missing) refuses naming the runbook", async () => {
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
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("checkJoshBodyRunbookHtmlPages: Outcome 3 (cannot be told) fails closed on directory or unreadable HTML", async () => {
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
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

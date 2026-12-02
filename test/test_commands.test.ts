// Every literal case of "Test commands an issue names" in "Appendix D — Case Lists" of
// ~/Dropbox/web-jam-llms/Token_Savings/design-issue-file-issue-design-2026-08-23.md
// (web-jam-tools#2001), with `gh api` stubbed by the repositories' files on `dev`.

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@^1.0.0";
import {
  checkIssueTestCommands,
  checkPlanRowTestCommands,
  testCommandsChecked,
} from "../src/shared/test_commands.ts";
import type { CommandResult, CommandRunner } from "../src/shared/repos.ts";

type Stub = Record<string, unknown | { error: string }>;

const LOCK_BACK = {
  lockfileVersion: 3,
  packages: {
    "": { name: "web-jam-back" },
    "node_modules/vitest": { bin: { vitest: "vitest.mjs" } },
    "node_modules/typescript": { bin: { tsc: "bin/tsc", tsserver: "bin/tsserver" } },
    "node_modules/eslint": { bin: "bin/eslint.js" },
    "node_modules/vitest/node_modules/nested": { bin: { mocha: "nested.js" } },
  },
};

/** The repositories' files on `dev`, exactly as the Appendix D list sets them out. */
export function appendixFiles(): Stub {
  return {
    "web-jam-back/package.json": {
      scripts: { test: "vitest", "test:unit": "vitest", "test:lint": "eslint", "lint:openapi": "x" },
    },
    "web-jam-back/package-lock.json": LOCK_BACK,
    "JaMmusic/package.json": { scripts: { test: "vitest", "test:e2e": "pw", "test:lint": "eslint" } },
    "JaMmusic/package-lock.json": {
      lockfileVersion: 3,
      packages: {
        "node_modules/vite": { bin: { vite: "bin/vite.js" } },
        "node_modules/vitest": { bin: { vitest: "vitest.mjs" } },
        "node_modules/playwright": { bin: { playwright: "cli.js" } },
      },
    },
    "web-jam-tools/deno.json": {
      tasks: { test: "x", check: "x", "install-skills": "x", "design:lint-runbook": "x" },
    },
  };
}

/** A `gh api repos/WebJamApps/<repo>/contents/<file>?ref=dev` stub over `files`; any other file
 * answers as GitHub does for a file that does not exist. Records every call. */
export function stubGh(files: Stub, calls: string[][] = []): CommandRunner {
  return (args: string[]): Promise<CommandResult> => {
    calls.push(args);
    const match = args[1]?.match(/^repos\/WebJamApps\/([^/]+)\/contents\/(.+)\?ref=dev$/);
    if (args[0] !== "api" || !match) {
      return Promise.resolve({ code: 1, stdout: "", stderr: `unexpected gh call: ${args.join(" ")}` });
    }
    const value = files[`${match[1]}/${match[2]}`];
    if (value === undefined) {
      return Promise.resolve({ code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
    }
    if (typeof value === "string") return Promise.resolve({ code: 0, stdout: value, stderr: "" });
    if (value && typeof value === "object" && "error" in value) {
      return Promise.resolve({ code: 1, stdout: "", stderr: String(value.error) });
    }
    return Promise.resolve({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  };
}

interface IssueCase {
  repo: string;
  body: string;
  title?: string;
  labels?: string[];
  isEpic?: boolean;
  files?: Stub;
}

function issueBody(
  testing: string,
  extra: { builds?: string; criteria?: string; nonGoals?: string } = {},
): string {
  return [
    "## What this builds",
    "",
    extra.builds ?? "Changes lib/x.",
    "",
    "## How to test locally",
    "",
    testing,
    "",
    "## Acceptance criteria",
    "",
    extra.criteria ?? "- [ ] lib/x changes",
    "",
    "## Non-goals",
    "",
    extra.nonGoals ?? "- Nothing else.",
    "",
  ].join("\n");
}

const span = (command: string) => `1. \`${command}\` passes.`;
const fence = (...lines: string[]) => ["```sh", ...lines, "```"].join("\n");

async function runIssue(c: IssueCase): Promise<string | null> {
  const labels = c.labels ?? ["Sol"];
  const hasJoshLabel = labels.includes("Josh");
  const hasModelLabel = labels.some((l) => l !== "Josh");
  if (!testCommandsChecked({ isEpic: c.isEpic ?? false, hasModelLabel, hasJoshLabel })) return null;
  return await checkIssueTestCommands({
    repo: c.repo,
    title: c.title ?? "lib/x: a change",
    body: c.body,
    runGh: stubGh(c.files ?? appendixFiles()),
  });
}

function assertRefused(result: string | null, ...names: string[]): void {
  assert(result !== null, "expected a refusal");
  for (const name of names) assertStringIncludes(result, name);
}

const PASS: Array<[string, string, string]> = [
  ["web-jam-back", "npx vitest run test/unit/helmet-csp.spec.ts", "pass"],
  ["web-jam-back", "npm run test:lint", "pass"],
  ["web-jam-back", "npm test -- test/unit/lib/cors.spec.ts", "pass"],
  ["web-jam-back", "npm t", "pass"],
  ["web-jam-back", "npm run-script test:unit", "pass"],
  ["web-jam-back", "npm run", "no name, not checked"],
  ["web-jam-back", "npm ci", "not read"],
  ["web-jam-back", "npx -y vitest run", "-y is skipped"],
  ["web-jam-back", "npx tsc --noEmit", "tsc is a bin entry"],
  ["web-jam-back", "gh api repos/WebJamApps/web-jam-back/issues", "not read"],
  ["JaMmusic", "NODE_ENV=production npx vite build --outDir /tmp/out", "setting dropped"],
  ["JaMmusic", "deno task design:lint-runbook /tmp/x-runbook.md", "web-jam-tools has the task"],
  ["web-jam-tools", "npm run test:lint", "web-jam-back has the script"],
  ["web-jam-tools", "deno task test test/x.test.ts", "pass"],
  [
    "web-jam-tools",
    "deno task --config ~/WebJamApps/web-jam-tools/deno.json install-skills",
    "the value is skipped and names web-jam-tools",
  ],
  ["web-jam-tools", "deno task -c deno.json check", "pass"],
  ["web-jam-tools", "deno task --cwd /tmp check", "pass"],
];

for (const [repo, command, why] of PASS) {
  Deno.test(`test commands: ${repo} \`${command}\` passes (${why})`, async () => {
    assertEquals(await runIssue({ repo, body: issueBody(span(command)) }), null);
  });
}

const REFUSED: Array<[string, string, string[]]> = [
  ["web-jam-back", "npx mocha test/unit/helmet-csp.spec.ts", [
    "`npx mocha`",
    "web-jam-back",
    "`package-lock.json`",
  ]],
  ["web-jam-back", "npm run lint", ["`lint`", "web-jam-back", "`package.json`"]],
  ["web-jam-back", "npm test && npx mocha test/a.spec.ts", ["`npx mocha`"]],
  ["web-jam-back", "npm test; npm run lint", ["`lint`"]],
  ["JaMmusic", "deno task no-such-task", ["`no-such-task`", "web-jam-tools", "`deno.json`"]],
  ["web-jam-tools", "npm run test:nowhere", [
    "`test:nowhere`",
    "web-jam-back's `package.json`",
    "JaMmusic's `package.json`",
  ]],
];

for (const [repo, command, names] of REFUSED) {
  Deno.test(`test commands: ${repo} \`${command}\` is refused`, async () => {
    assertRefused(await runIssue({ repo, body: issueBody(span(command)) }), ...names);
  });
}

Deno.test("test commands: a refusal names the issue and says what to do", async () => {
  const result = await runIssue({ repo: "web-jam-back", body: issueBody(span("npm run lint")) });
  assertRefused(result, 'Issue "lib/x: a change"', "## What this builds");
});

Deno.test("test commands: an acceptance criterion's command is read", async () => {
  const body = issueBody("1. Run the suite.", { criteria: "- [ ] `npx mocha test/a.spec.ts` passes" });
  assertRefused(await runIssue({ repo: "web-jam-back", body }), "`npx mocha`");
});

Deno.test("test commands: a command under ## Non-goals is not read", async () => {
  const body = issueBody(span("npm test"), { nonGoals: "No `npx mocha` run is needed." });
  assertEquals(await runIssue({ repo: "web-jam-back", body }), null);
});

Deno.test("test commands: a fenced line in ## How to test locally is read", async () => {
  const body = issueBody(fence("npm run lint"));
  assertRefused(await runIssue({ repo: "web-jam-back", body }), "`lint`");
});

Deno.test("test commands: a fenced line's leading `$ ` is dropped", async () => {
  const body = issueBody(fence("$ npx vitest run test/a.spec.ts"));
  assertEquals(await runIssue({ repo: "web-jam-back", body }), null);
});

Deno.test("test commands: a fenced `#` line is skipped and does not end the section", async () => {
  const body = issueBody(fence("# npx mocha is not used here", "npm test"));
  assertEquals(await runIssue({ repo: "web-jam-back", body }), null);
  const later = issueBody(fence("# a note", "npm run lint"));
  assertRefused(await runIssue({ repo: "web-jam-back", body: later }), "`lint`");
});

Deno.test("test commands: a fenced line ending in a backslash is joined to the next", async () => {
  const body = issueBody(fence("npx mocha \\", "test/a.spec.ts"));
  assertRefused(await runIssue({ repo: "web-jam-back", body }), "`npx mocha`");
});

Deno.test("test commands: a fenced block under ## Non-goals is not read", async () => {
  const body = issueBody(span("npm test"), { nonGoals: fence("npx mocha test/a.spec.ts") });
  assertEquals(await runIssue({ repo: "web-jam-back", body }), null);
});

Deno.test("test commands: escaped backticks are text", async () => {
  const body = issueBody("Run \\`npx mocha test/a.spec.ts\\` once");
  assertEquals(await runIssue({ repo: "web-jam-back", body }), null);
});

Deno.test("test commands: a command ## What this builds adds passes", async () => {
  const body = issueBody(span("npx playwright test"), {
    builds: "Adds the first spec, run with npx playwright test.",
  });
  assertEquals(await runIssue({ repo: "web-jam-back", body }), null);
});

Deno.test("test commands: a task ## What this builds names in backticks passes", async () => {
  const body = issueBody(span("deno task backlog-groom:apply --dry-run"), {
    builds: "Builds `deno task backlog-groom:apply`: one command that applies approved changes.",
  });
  assertEquals(await runIssue({ repo: "web-jam-tools", body }), null);
});

Deno.test("test commands: a task the title holds passes", async () => {
  const result = await runIssue({
    repo: "web-jam-tools",
    title: "design:check-skill-revision: compare a skill's revision with its design",
    body: issueBody(span("deno task design:check-skill-revision skills/fix-pr/SKILL.md")),
  });
  assertEquals(result, null);
});

Deno.test("test commands: a task neither the title nor ## What this builds holds is refused", async () => {
  const body = issueBody(span("deno task backlog-groom:apply --dry-run"));
  assertRefused(
    await runIssue({ repo: "web-jam-tools", body }),
    "`backlog-groom:apply`",
    "## What this builds",
  );
});

Deno.test("test commands: a name with a `-` after it there is a different name", async () => {
  const body = issueBody(span("deno task backlog-groom:apply"), {
    builds: "Builds `deno task backlog-groom:apply-all`.",
  });
  assertRefused(await runIssue({ repo: "web-jam-tools", body }), "`backlog-groom:apply`");
});

Deno.test("test commands: an Epic is not checked", async () => {
  const body = issueBody(span("npx mocha test/a.spec.ts"));
  assertEquals(await runIssue({ repo: "web-jam-back", body, isEpic: true }), null);
});

Deno.test("test commands: an issue labeled only Josh is not checked", async () => {
  const body = issueBody(span("npx mocha test/a.spec.ts"));
  assertEquals(await runIssue({ repo: "web-jam-back", body, labels: ["Josh"] }), null);
});

Deno.test("test commands: an issue labeled Josh and a model label is checked", async () => {
  const body = issueBody(span("npx mocha test/a.spec.ts"));
  assertRefused(
    await runIssue({ repo: "web-jam-back", body, labels: ["Josh", "Sol"] }),
    "`npx mocha`",
  );
});

// --- When a file cannot be read ---

Deno.test("test commands: HTTP 502 for package.json refuses, naming the repository and file", async () => {
  const files = { ...appendixFiles(), "web-jam-back/package.json": { error: "gh: HTTP 502" } };
  assertRefused(
    await runIssue({ repo: "web-jam-back", body: issueBody(span("npm test")), files }),
    "web-jam-back",
    "`package.json`",
  );
});

Deno.test("test commands: a package.json that is not JSON refuses", async () => {
  const files = { ...appendixFiles(), "web-jam-back/package.json": "<html>not json" };
  assertRefused(
    await runIssue({ repo: "web-jam-back", body: issueBody(span("npm test")), files }),
    "web-jam-back",
    "`package.json`",
  );
});

function noLockFiles(devDependencies: Record<string, string>): Stub {
  const files = appendixFiles();
  delete files["web-jam-back/package-lock.json"];
  files["web-jam-back/package.json"] = { scripts: { test: "vitest" }, devDependencies };
  return files;
}

Deno.test("test commands: with no lock file, a package name counts", async () => {
  const files = noLockFiles({ vitest: "^3" });
  assertEquals(
    await runIssue({ repo: "web-jam-back", body: issueBody(span("npx vitest run")), files }),
    null,
  );
});

Deno.test("test commands: with no lock file, only package names count", async () => {
  const files = noLockFiles({ typescript: "^5" });
  assertRefused(
    await runIssue({ repo: "web-jam-back", body: issueBody(span("npx tsc --noEmit")), files }),
    "`npx tsc`",
  );
});

Deno.test("test commands: HTTP 502 for web-jam-tools' deno.json refuses a JaMmusic issue", async () => {
  const files = { ...appendixFiles(), "web-jam-tools/deno.json": { error: "gh: HTTP 502" } };
  const body = issueBody(span("deno task design:lint-runbook /tmp/x-runbook.md"));
  assertRefused(await runIssue({ repo: "JaMmusic", body, files }), "web-jam-tools", "`deno.json`");
});

// --- In deno task design:lint-plan ---

function runRow(repo: string, cells: string[], rowTitle = "lib/x: a change") {
  return checkPlanRowTestCommands({
    repo,
    rowTitle,
    rowNumber: 3,
    cells,
    runGh: stubGh(appendixFiles()),
  });
}

Deno.test("test commands: a plan row whose Closes when cell runs vitest passes", async () => {
  assertEquals(await runRow("web-jam-back", ["`npx vitest run test/a.spec.ts` passes"]), null);
});

Deno.test("test commands: a plan row whose Closes when cell runs mocha is refused", async () => {
  assertRefused(
    await runRow("web-jam-back", ["`npx mocha test/a.spec.ts` passes"]),
    "Row 3",
    "`npx mocha`",
  );
});

Deno.test("test commands: a plan row whose Tests cell runs npm run lint is refused", async () => {
  assertRefused(await runRow("web-jam-back", ["unit tests, `npm run lint`"]), "Row 3", "`lint`");
});

Deno.test("test commands: a plan row whose title holds the task passes", async () => {
  const result = await runRow(
    "web-jam-tools",
    ["`deno task design:check-skill-revision skills/fix-pr/SKILL.md` passes"],
    "design:check-skill-revision: compare a skill's revision with its design",
  );
  assertEquals(result, null);
});

// --- In deno task edit-issue, on a web-jam-back issue ---

function runEdit(previous: string, next: string) {
  return checkIssueTestCommands({
    repo: "WebJamApps/web-jam-back",
    title: "lib/x: a change",
    body: issueBody(next),
    previousBody: issueBody(previous),
    runGh: stubGh(appendixFiles()),
  });
}

Deno.test("test commands: an edit keeping a command the issue already held passes", async () => {
  assertEquals(await runEdit(span("npm run lint"), `${span("npm run lint")}\n${span("npm run test:lint")}`), null);
});

Deno.test("test commands: an edit adding mocha is refused", async () => {
  assertRefused(
    await runEdit(span("npm test"), `${span("npm test")}\n${span("npx mocha test/a.spec.ts")}`),
    "`npx mocha`",
  );
});

Deno.test("test commands: an edit swapping in a provided command passes", async () => {
  assertEquals(await runEdit(span("npm run lint"), span("npm run test:lint")), null);
});

// --- Reading only what it needs ---

Deno.test("test commands: each file is read once per check, from dev", async () => {
  const calls: string[][] = [];
  const body = issueBody(fence("npm test", "npm run test:lint", "npx vitest run"));
  const result = await checkIssueTestCommands({
    repo: "web-jam-back",
    title: "lib/x: a change",
    body,
    runGh: stubGh(appendixFiles(), calls),
  });
  assertEquals(result, null);
  assertEquals(calls.map((c) => c[1]), [
    "repos/WebJamApps/web-jam-back/contents/package.json?ref=dev",
    "repos/WebJamApps/web-jam-back/contents/package-lock.json?ref=dev",
  ]);
});

Deno.test("test commands: a lock file's nested node_modules record is not top level", async () => {
  assertRefused(await runIssue({ repo: "web-jam-back", body: issueBody(span("npx mocha")) }), "`npx mocha`");
});

Deno.test("test commands: a string bin entry provides the package's own name", async () => {
  assertEquals(await runIssue({ repo: "web-jam-back", body: issueBody(span("npx eslint .")) }), null);
});

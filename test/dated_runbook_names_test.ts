import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { run as editIssue } from "../scripts/edit-issue.ts";
import { createIssueAndVerify, defaultExecDeps } from "../src/create-issue/lib.ts";
import { filePlan } from "../src/design-issue/file_plan.ts";
import { lintDesignDoc, lintDesignDocFile } from "../src/design-issue/lint_doc.ts";
import { lintPlanTableFile, validatePlanTable } from "../src/design-issue/lint_plan.ts";
import { parsePlanTable, PLAN_TABLE_HEADER } from "../src/design-issue/plan_table.ts";
import { findDatedRunbookNames, newDatedRunbookNames } from "../src/shared/dated_runbook_names.ts";
import { TEST_AUTHOR, withPassingProbe } from "./authored_by_test_helpers.ts";
import { repoFileAnswer } from "./support/test_commands_fixture.ts";

const operations = "~/Dropbox/web-jam-llms/Operations";
const current = "pixel-remote-access-runbook.md";
const dated = "pixel-remote-access-manual-steps-2026-12-07.md";
const rename = "laptop-ssh-lockdown-manual-steps-2026-10-28.md";
const recommendation = "<topic>-runbook.md";
const approve = () => ({ ok: true });
const ok = { code: 0, stdout: "", stderr: "" };
const rule = "no-dated-runbook-name";

function assertRefusal(message: string, filename: string, location: string) {
  assertStringIncludes(message, filename);
  assertStringIncludes(message, `date ${filename.match(/\d{4}-\d{2}-\d{2}/)?.[0]}`);
  assertStringIncludes(message, recommendation);
  assertStringIncludes(message, location);
}

// Appendix D, design:lint-doc.
for (
  const [name, markdown, filenames] of [
    ["undated topic", `Run \`${operations}/${current}\`.`, []],
    ["dated manual steps", `Run \`${operations}/${dated}\`.`, [dated]],
    [
      "dated runbook",
      "See `~/Dropbox/web-jam-llms/AI_Misbehaves/hooks-firing-probe-runbook-2026-09-16.md`.",
      ["hooks-firing-probe-runbook-2026-09-16.md"],
    ],
    [
      "design and plan references",
      `See \`${operations}/ubuntu-security-efficiency-design-2026-10-15.md\` and \`agent-remote-access-pixel-issue-plan-2026-12-07.md\`.`,
      [],
    ],
    ["rename source", `Rename \`${rename}\` to \`laptop-ssh-lockdown-runbook.md\`.`, []],
    [
      "dated rename target",
      `Rename \`${rename}\` to \`laptop-ssh-lockdown-runbook-2026-12-07.md\`.`,
      [rename, "laptop-ssh-lockdown-runbook-2026-12-07.md"],
    ],
    [
      "revision table, premises, and appendix",
      `## Revision History\n| Version | Note |\n| 1.0.0 | ${dated} |\n\n## Load-bearing Premises\n${dated}\n\n## Appendix A\n${dated}\n`,
      [],
    ],
    [
      "fenced linter command",
      `\`\`\`sh\ndeno task design:lint-runbook ${operations}/setup-2026-12-07.md\n\`\`\``,
      ["setup-2026-12-07.md"],
    ],
  ] as const
) {
  Deno.test(`dated runbook lint-doc: ${name}`, () => {
    const { violations } = lintDesignDoc(`# Design\n\n${markdown}`, "fixture-design.md");
    const findings = violations.filter((finding) => finding.rule === rule);
    assertEquals(findings.length, filenames.length);
    for (const [index, filename] of filenames.entries()) {
      assertRefusal(findings[index].message, filename, "fixture-design.md");
    }
  });
}

// Appendix D, design:lint-plan.
for (
  const [column, value, forbidden] of [
    [8, `\`deno task design:lint-runbook ${operations}/${current}\` prints PASS`, undefined],
    [8, `\`deno task design:lint-runbook ${operations}/${dated}\` prints PASS`, dated],
    [1, `author ${dated}`, dated],
    [7, `rename ${rename} -> laptop-ssh-lockdown-runbook.md`, undefined],
  ] as const
) {
  Deno.test(`dated runbook lint-plan: ${value}`, () => {
    const cells = [
      "1",
      "File runbook",
      "—",
      "Sol",
      "High",
      "web-jam-tools",
      "fixture",
      "deno task test",
      "passes",
    ];
    cells[column] = value;
    const markdown = `| ${
      PLAN_TABLE_HEADER.join(" | ")
    } |\n|---|---|---|---|---|---|---|---|---|\n| ${cells.join(" | ")} |`;
    const findings = validatePlanTable(parsePlanTable(markdown)!, {
      modelLabels: new Set(["Sol"]),
    }).filter((finding) => finding.rule === rule);
    assertEquals(findings.length, forbidden === undefined ? 0 : 1);
    if (forbidden) assertRefusal(findings[0].message, forbidden, "plan row at line 3");
  });
}

// Appendix D, both issue filing entry points. A later child's failure must prevent every write.
for (
  const [name, snippet, forbidden, kind] of [
    ["undated task runbook", `See \`${operations}/${current}\`.`],
    ["dated task runbook", `See \`${operations}/${dated}\`.`, dated],
    [
      "rename source",
      "Rename `agent-alerts-manual-steps-2026-10-03.md` to `agent-alerts-runbook.md`",
    ],
    [
      "non-goal",
      "## Non-goals\nDoes not touch `windows-desktop-remote-access-manual-steps-2026-10-14.md`",
    ],
    ["repo audit", `## Repo audit\nPreviously used ${dated}`],
    [
      "Josh-only issue with dated HTML",
      "Use file:///home/joshua/Dropbox/web-jam-llms/Operations/pixel-remote-access-manual-steps-2026-12-07.html",
      "pixel-remote-access-manual-steps-2026-12-07.html",
      "Josh",
    ],
    ["epic with dated Markdown", `See \`${dated}\`.`, dated, "Epic"],
    [
      "fenced linter command with flag",
      `## How to test locally\n\`\`\`sh\ndeno task design:lint-runbook --strict ${operations}/foo-2026-12-07.md\n\`\`\``,
      "foo-2026-12-07.md",
    ],
  ] as const
) {
  Deno.test(`dated runbook create-issue and file-plan: ${name}`, async () => {
    const fixture = JSON.parse(
      await Deno.readTextFile("test/fixtures/design-issue/fixture-plan.json"),
    );
    const item = kind === "Epic" ? fixture.epic : fixture.children[1];
    const body = `${item.body}\n\n${snippet}\n`;
    item.body = body;
    if (kind === "Josh") item.tier = "Josh";
    const dir = await Deno.makeTempDir();
    try {
      const planPath = `${dir}/plan.json`;
      await Deno.writeTextFile(planPath, JSON.stringify(fixture));
      const unexpected: string[][] = [];
      const deps = withPassingProbe({
        ...defaultExecDeps,
        readFileText: (name: string) =>
          name === "/fixture/body.md" ? Promise.resolve(body) : Deno.readTextFile(name),
        runCmd: (cmd: string[]) => {
          const reply = repoFileAnswer(cmd);
          if (reply) return Promise.resolve(reply);
          unexpected.push(cmd);
          throw new Error("Unexpected GitHub call");
        },
      });
      const options = {
        title: item.title,
        bodyFile: "/fixture/body.md",
        labels: [kind === "Epic" ? "Opus" : kind ?? "Sonnet"],
        type: kind === "Epic" ? "Epic" : "Task",
        author: TEST_AUTHOR,
        dryRun: !forbidden,
      };
      const create = () => createIssueAndVerify(options, deps, approve);
      const file = (dryRun: boolean) =>
        filePlan({ planPath, dryRun, author: TEST_AUTHOR, deps, approvalCheck: approve });
      if (forbidden) {
        assertRefusal((await assertRejects(create, Error)).message, forbidden, item.title);
        for (const dryRun of [false, true]) {
          assertRefusal(
            (await assertRejects(() => file(dryRun), Error)).message,
            forbidden,
            item.title,
          );
        }
      } else {
        await create();
        await file(true);
      }
      assertEquals(unexpected, []);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}

// Appendix D, edit-issue.
for (
  const [name, old, replacement, refusal] of [
    [
      "unrelated edit",
      "old-manual-steps-2026-10-03.md",
      "old-manual-steps-2026-10-03.md (unrelated edit)",
    ],
    ["undated replacement", "old-manual-steps-2026-10-03.md", "old-runbook.md"],
    [
      "new dated filename",
      "old-runbook.md",
      "new-manual-steps-2026-12-07.md",
      "new-manual-steps-2026-12-07.md",
    ],
    ["unreadable old body", null, "replacement", "could not read the current issue body"],
    ["labels only", "old-manual-steps-2026-10-03.md", undefined],
  ] as const
) {
  Deno.test(`dated runbook edit-issue: ${name}`, async () => {
    const calls: string[][] = [];
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (message: string) => errors.push(message);
    try {
      const args = ["--repo", "WebJamApps/web-jam-tools", "--issue", "42"];
      args.push(
        ...(replacement === undefined
          ? ["--add-label", "bug"]
          : ["--author", TEST_AUTHOR, "--body", replacement]),
      );
      const status = await editIssue(
        args,
        withPassingProbe({
          readFileText: () => Promise.reject(new Error("unexpected file read")),
          runCmd: (cmd: string[]) => {
            calls.push(cmd);
            return Promise.resolve(
              cmd[2] === "view"
                ? { ...ok, code: old === null ? 1 : 0, stdout: JSON.stringify({ body: old }) }
                : ok,
            );
          },
        }),
      );
      assertEquals(status, refusal ? 1 : 0);
      assertEquals(
        calls.filter((cmd) => cmd[2] === "view").length,
        replacement === undefined ? 0 : 1,
      );
      assertEquals(calls.filter((cmd) => cmd[2] === "edit").length, refusal ? 0 : 1);
      if (refusal) assertStringIncludes(errors.join("\n"), refusal);
      if (refusal?.endsWith(".md")) {
        assertRefusal(errors.join("\n"), refusal, "WebJamApps/web-jam-tools#42");
      }
    } finally {
      console.error = originalError;
    }
  });
}

Deno.test("dated runbook prose recognizes punctuation and Markdown emphasis", () => {
  for (
    const reference of [
      `${operations}/${dated}:`,
      `**${dated}**`,
      `_${dated}_`,
      `{file:///fixture/${dated}}.`,
    ]
  ) {
    const body = `Update ${reference} next.`;
    assertEquals(findDatedRunbookNames(body, "issue").map((hit) => hit.filename), [dated]);
    assertEquals(newDatedRunbookNames(`Update \`${dated}\` next.`, body), []);
  }
  assertEquals(
    newDatedRunbookNames(`Use \`${dated}\`.`, `Use _${dated}:`).map((hit) => hit.filename),
    [dated],
  );
  assertEquals(
    findDatedRunbookNames(`Rename **${rename}** to _laptop-ssh-lockdown-runbook.md_.`, "issue"),
    [],
  );
});

Deno.test("dated runbook rule still checks commands in nested fences and refuses an unreadable lint input", async () => {
  const fenced =
    `> \`\`\`sh\n> echo ${dated}\n> deno task design:lint-runbook --doc="path with spaces/setup-2026-12-07.md"\n> \`\`\``;
  assertEquals(findDatedRunbookNames(fenced, "design").map((hit) => hit.filename), [
    "setup-2026-12-07.md",
  ]);
  const dir = await Deno.makeTempDir();
  try {
    await assertRejects(
      () => lintDesignDocFile(`${dir}/missing.md`),
      Error,
      "Design document not found or cannot be read",
    );
    await assertRejects(() => lintPlanTableFile(`${dir}/missing-plan.md`), Deno.errors.NotFound);
  } finally {
    await Deno.remove(dir);
  }
});

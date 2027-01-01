/**
 * Unit tests for scripts/create-issue.ts and src/create-issue/lib.ts (web-jam-tools#514)
 */

import { appendixFiles, repoFileAnswer, stubGh } from "./support/test_commands_fixture.ts";
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { TEST_AUTHOR, withPassingProbe } from "./authored_by_test_helpers.ts";
import { AGY_IDENTITIES, withAgySigningFixture } from "./support/agy_signing_fixture.ts";
import { MODEL_LABEL_CASES } from "./support/model_label_cases.ts";
import { DESIGN_BODY_CASES } from "./support/design_body_cases.ts";
import { STEP_AFTER_MERGE_CASES } from "./support/step_after_merge_cases.ts";
import {
  OUTCOME_WORDING_CASES,
  OUTCOME_WORDING_DESIGN_DOC,
} from "./support/outcome_wording_cases.ts";

for (const row of DESIGN_BODY_CASES) {
  Deno.test(`create-issue one design: ${row.name}`, async () => {
    const { deps, calls } = probeDeps(`## What this builds\n${row.body}`, { code: 0, stderr: "" });
    const execute = () =>
      realCreateIssueAndVerify(
        {
          title: "Design body fixture",
          bodyFile: "/fixture.md",
          labels: ["Terra"],
          author: TEST_AUTHOR,
          dryRun: !row.refused,
        },
        deps,
        APPROVE_ALL,
      );
    if (row.refused) {
      const error = await assertRejects(execute, Error, "more than one design document");
      assertStringIncludes(error.message, "promote-gigs-design");
      assertStringIncludes(error.message, "nodejs-deno-upgrades-design");
    } else await execute();
    assertEquals(calls, []);
  });
}
import {
  LUNA_SIGNATURE,
  SIGNING_SESSION_ID,
  withSigningFixture,
} from "./support/codex_signing_fixture.ts";
import {
  ApprovalCheckResult,
  checkApprovalToken,
  createIssueAndVerify as realCreateIssueAndVerify,
  CreateIssueOptions,
  defaultExecDeps,
  ExecDeps,
  IssueData,
  normalizeRepo,
  parseArgs,
  verifyIssueAttributes,
} from "../src/create-issue/lib.ts";

// Most tests below exercise createIssueAndVerify's GraphQL/verification flow
// and are unrelated to the Gate 2 approval-token check (web-jam-tools#747) —
// they pass this always-approve stub as the third argument so they don't
// need a real token file on disk. The token check itself is exercised
// directly against checkApprovalToken() and, for the default (real-disk)
// path, against createIssueAndVerify() with the argument OMITTED, further
// down this file.
const APPROVE_ALL: (repoFull: string, title: string) => ApprovalCheckResult = () => ({ ok: true });

for (const identity of AGY_IDENTITIES) {
  Deno.test(`agy issue creation resolves ${identity.conversationId} before publishing`, () =>
    withAgySigningFixture(async (signing) => {
      const { deps, calls } = probeDeps("## What this builds\nBody", { code: 0, stderr: "" });
      deps.signing = signing;
      const result = await realCreateIssueAndVerify(
        {
          title: "Signing fixture",
          bodyFile: "/tmp/b.md",
          labels: ["Terra"],
          author: "agy — Gemini Flash",
          dryRun: true,
        },
        deps,
        APPROVE_ALL,
      );
      assertEquals(result.trimEnd().endsWith(`🤖 Authored by ${identity.author}`), true);
      assertEquals(calls, []);
    }, identity));
}

Deno.test("agy issue creation refuses missing record before any GitHub call", () =>
  withAgySigningFixture(async (signing, _env, recordPath) => {
    const { deps, calls } = probeDeps("Body", { code: 0, stderr: "" });
    deps.signing = signing;
    await Deno.remove(recordPath);
    await assertRejects(
      () =>
        realCreateIssueAndVerify(
          {
            title: "Signing fixture",
            bodyFile: "/tmp/b.md",
            labels: ["Terra"],
            author: "agy — Gemini Flash",
          },
          deps,
          APPROVE_ALL,
        ),
      Error,
      "Antigravity identity verification failed",
    );
    assertEquals(calls, []);
  }));

for (const { labels, reason, error } of MODEL_LABEL_CASES) {
  Deno.test(`create-issue enforces the shared rule: ${JSON.stringify(labels)}, reason ${JSON.stringify(reason)}`, async () => {
    const { deps, calls } = probeDeps("## What this builds\n\nFixture.", { code: 0, stderr: "" });
    const options = {
      title: "Label rule fixture",
      bodyFile: "/fixture.md",
      labels,
      escalationReason: reason,
      author: TEST_AUTHOR,
    };
    if (error) {
      for (const dryRun of [true, false]) {
        await assertRejects(
          () => realCreateIssueAndVerify({ ...options, dryRun }, deps, APPROVE_ALL),
          Error,
          error,
        );
      }
    } else {
      const result = await realCreateIssueAndVerify(
        { ...options, dryRun: true },
        deps,
        APPROVE_ALL,
      );
      assertStringIncludes(result, "dry run: would create issue");
      if (reason?.trim()) assertStringIncludes(result, reason);
    }
    assertEquals(calls, []);
  });
}

Deno.test("signing issue k: dry run replaces the typed author with Luna", () =>
  withSigningFixture(async (signing) => {
    const { deps, calls } = probeDeps("## What this builds\nBody", { code: 0, stderr: "" });
    deps.signing = signing;
    const result = await realCreateIssueAndVerify(
      {
        title: "Signing fixture",
        bodyFile: "/tmp/b.md",
        labels: ["Terra"],
        author: "Codex — GPT-6.2 Sol",
        dryRun: true,
      },
      deps,
      APPROVE_ALL,
    );
    assertEquals(result.trimEnd().endsWith(`🤖 Authored by ${LUNA_SIGNATURE}`), true);
    assertEquals(result.includes("🤖 Authored by Codex — GPT-6.2 Sol"), false);
    assertEquals(calls.some((cmd) => cmd.includes("create") || cmd.includes("graphql")), false);
  }));

Deno.test("signing issue n: missing session refuses before any GitHub call", () =>
  withSigningFixture(async (signing, _env, sessionPath) => {
    const { deps, calls } = probeDeps("Body", { code: 0, stderr: "" });
    deps.signing = signing;
    await Deno.remove(sessionPath);
    await assertRejects(
      () =>
        realCreateIssueAndVerify(
          {
            title: "Signing fixture",
            bodyFile: "/tmp/b.md",
            labels: ["Terra"],
            author: LUNA_SIGNATURE,
          },
          deps,
          APPROVE_ALL,
        ),
      Error,
      SIGNING_SESSION_ID,
    );
    assertEquals(calls, []);
  }));

// Authored-by footer (web-jam-tools#1205): the tests below are about other
// behavior, so this wrapper supplies a valid author and a fake roster probe.
// Tests of the footer itself call realCreateIssueAndVerify directly.
const createIssueAndVerify = (
  options: CreateIssueOptions,
  deps?: ExecDeps,
  approvalCheck?: (repoFull: string, title: string) => ApprovalCheckResult,
) =>
  realCreateIssueAndVerify(
    { author: TEST_AUTHOR, labels: ["Terra"], ...options },
    withPassingProbe(deps ?? defaultExecDeps),
    approvalCheck,
  );

Deno.test("parseArgs parses all supported CLI flags and formats", () => {
  const args = [
    "--repo",
    "WebJamApps/web-jam-tools",
    "--title",
    "Fix everything",
    "-F",
    "/tmp/body.md",
    "-t",
    "Bug",
    "-l",
    "Terra, Blocked",
    "-m",
    "v1.2",
    "--priority",
    "High",
    "--parent",
    "437",
    "--escalation-reason",
    "complex multi-file refactoring",
  ];

  const parsed = parseArgs(args);
  assertEquals(parsed.repo, "WebJamApps/web-jam-tools");
  assertEquals(parsed.title, "Fix everything");
  assertEquals(parsed.bodyFile, "/tmp/body.md");
  assertEquals(parsed.type, "Bug");
  assertEquals(parsed.labels, ["Terra", "Blocked"]);
  assertEquals(parsed.milestone, "v1.2");
  assertEquals(parsed.priority, "High");
  assertEquals(parsed.parent, 437);
  assertEquals(parsed.escalationReason, "complex multi-file refactoring");
});

Deno.test("parseArgs handles equals format (--key=val)", () => {
  const args = [
    "--repo=JaMmusic",
    "--title=New feature",
    "--body-file=/tmp/desc.md",
    "--type=Feature",
    "--labels=Sonnet,Needs Design",
    "--milestone=v2.0",
    "--priority=Urgent",
    "--parent=100",
    "--escalation-reason=arch design",
  ];

  const parsed = parseArgs(args);
  assertEquals(parsed.repo, "JaMmusic");
  assertEquals(parsed.title, "New feature");
  assertEquals(parsed.bodyFile, "/tmp/desc.md");
  assertEquals(parsed.type, "Feature");
  assertEquals(parsed.labels, ["Sonnet", "Needs Design"]);
  assertEquals(parsed.milestone, "v2.0");
  assertEquals(parsed.priority, "Urgent");
  assertEquals(parsed.parent, 100);
  assertEquals(parsed.escalationReason, "arch design");
});

Deno.test("normalizeRepo normalizes repo inputs correctly", () => {
  assertEquals(normalizeRepo(), {
    owner: "WebJamApps",
    name: "web-jam-tools",
    full: "WebJamApps/web-jam-tools",
  });
  assertEquals(normalizeRepo("JaMmusic"), {
    owner: "WebJamApps",
    name: "JaMmusic",
    full: "WebJamApps/JaMmusic",
  });
  assertEquals(normalizeRepo("OtherOrg/MyRepo"), {
    owner: "OtherOrg",
    name: "MyRepo",
    full: "OtherOrg/MyRepo",
  });
});

Deno.test("verifyIssueAttributes passes when all requested attributes match", () => {
  const actual: IssueData = {
    number: 514,
    title: "Add create-issue script",
    labels: [{ name: "Terra" }, { name: "Task" }],
    type: { name: "Task" },
    milestone: { title: "token-savings", number: 13 },
    issue_field_values: [
      {
        issue_field_id: 3909188,
        single_select_option: { id: 6835641, name: "High" },
      },
    ],
    parent: { number: 437 },
  };

  const requested = {
    title: "Add create-issue script",
    bodyFile: "/tmp/b.md",
    type: "Task",
    labels: ["Terra"],
    milestone: "token-savings",
    priority: "High",
    parent: 437,
  };

  const res = verifyIssueAttributes(actual, requested);
  assertEquals(res.ok, true);
  assertEquals(res.errors.length, 0);
});

Deno.test("verifyIssueAttributes handles parent_issue_url, milestone number, and field name priority", () => {
  const actual: IssueData = {
    number: 514,
    title: "Add create-issue script",
    milestone: { title: "v1.0", number: 13 },
    issue_field_values: [
      {
        issue_field_name: "Priority",
        single_select_option: { name: "Low" },
      },
    ],
    parent_issue_url: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/437",
  };

  const requested = {
    title: "Add create-issue script",
    bodyFile: "/tmp/b.md",
    milestone: "13",
    priority: "Low",
    parent: 437,
  };

  const res = verifyIssueAttributes(actual, requested);
  assertEquals(res.ok, true);
});

Deno.test("verifyIssueAttributes fails on type, milestone, priority, and parent missing/mismatch", () => {
  const actual: IssueData = {
    number: 10,
    title: "Test",
  };

  const res1 = verifyIssueAttributes(actual, { title: "Test", bodyFile: "/b", type: "Task" });
  assertEquals(res1.ok, false);
  assertStringIncludes(res1.errors[0], 'Type mismatch: expected "Task", got "none"');

  const res2 = verifyIssueAttributes(actual, { title: "Test", bodyFile: "/b", milestone: "v1.0" });
  assertEquals(res2.ok, false);
  assertStringIncludes(res2.errors[0], 'Milestone mismatch: expected "v1.0", got "none"');
});

Deno.test("verifyIssueAttributes fails on title mismatch", () => {
  const actual: IssueData = {
    number: 10,
    title: "Old Title",
  };
  const requested = { title: "New Title", bodyFile: "/tmp/b.md" };

  const res = verifyIssueAttributes(actual, requested);
  assertEquals(res.ok, false);
  assertStringIncludes(res.errors[0], "Title mismatch");
});

Deno.test("verifyIssueAttributes fails when requested label is missing", () => {
  const actual: IssueData = {
    number: 10,
    title: "Test",
    labels: [{ name: "Terra" }],
  };
  const requested = {
    title: "Test",
    bodyFile: "/tmp/b.md",
    labels: ["Terra", "Needs Design"],
  };

  const res = verifyIssueAttributes(actual, requested);
  assertEquals(res.ok, false);
  assertStringIncludes(res.errors[0], 'Label "Needs Design" did not stick');
});

Deno.test("verifyIssueAttributes fails when Priority did not stick", () => {
  const actual: IssueData = {
    number: 10,
    title: "Test",
    issue_field_values: [
      {
        issue_field_id: 3909188,
        single_select_option: { id: 6835642, name: "Medium" },
      },
    ],
  };
  const requested = { title: "Test", bodyFile: "/tmp/b.md", priority: "High" };

  const res = verifyIssueAttributes(actual, requested);
  assertEquals(res.ok, false);
  assertStringIncludes(res.errors[0], 'Priority mismatch: expected "High", got "Medium"');
});

Deno.test("verifyIssueAttributes fails when Parent issue did not stick", () => {
  const actual: IssueData = {
    number: 10,
    title: "Test",
    parent: { number: 100 },
  };
  const requested = { title: "Test", bodyFile: "/tmp/b.md", parent: 437 };

  const res = verifyIssueAttributes(actual, requested);
  assertEquals(res.ok, false);
  assertStringIncludes(res.errors[0], "Parent issue mismatch: expected #437, got #100");
});

Deno.test("verifyIssueAttributes fails when Parent repository does not match requested repository", () => {
  const actual: IssueData = {
    number: 10,
    title: "Test",
    parent: {
      number: 437,
      repository: { name: "JaMmusic", owner: { login: "WebJamApps" } },
    },
  };
  const requested = {
    title: "Test",
    bodyFile: "/tmp/b.md",
    parent: "WebJamApps/web-jam-tools#437",
  };

  const res = verifyIssueAttributes(actual, requested);
  assertEquals(res.ok, false);
  assertEquals(res.errors, [
    "Parent repository mismatch: expected web-jam-tools#437, got JaMmusic#437",
  ]);
});

Deno.test("verifyIssueAttributes passes when Parent repository matches requested repository", () => {
  const actual: IssueData = {
    number: 10,
    title: "Test",
    parent: {
      number: 437,
      repository: { name: "web-jam-tools", owner: { login: "WebJamApps" } },
    },
  };
  const requested = {
    title: "Test",
    bodyFile: "/tmp/b.md",
    parent: "WebJamApps/web-jam-tools#437",
  };

  const res = verifyIssueAttributes(actual, requested);
  assertEquals(res.ok, true);
  assertEquals(res.errors.length, 0);
});

Deno.test("createIssueAndVerify succeeds and returns formatted issue string with mocked deps", async () => {
  const executedCmds: string[][] = [];

  const mockDeps: ExecDeps = {
    runCmd(cmd: string[], _stdin?: string) {
      executedCmds.push(cmd);
      const cmdStr = cmd.join(" ");

      // web-jam-tools#901: duplicate search runs before the create call.
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues?state=open&")) {
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      }
      if (cmdStr.includes("gh issue create")) {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/web-jam-tools/issues/515\n",
          stderr: "",
        });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("GetChildAndTypes")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: { id: "CHILD_NODE_ID" },
                issueTypes: {
                  nodes: [
                    { id: "TYPE_TASK_ID", name: "Task" },
                    { id: "TYPE_BUG_ID", name: "Bug" },
                    { id: "TYPE_FEAT_ID", name: "Feature" },
                    { id: "TYPE_EPIC_ID", name: "Epic" },
                  ],
                },
              },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("SetIssueType")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ data: { updateIssue: { clientMutationId: null } } }),
          stderr: "",
        });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("GetChildNodeId")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: { repository: { issue: { id: "CHILD_NODE_ID" } } },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("SetPriority")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ data: { updateIssueFieldValue: {} } }),
          stderr: "",
        });
      }
      if (
        cmdStr.includes("graphql") &&
        (cmdStr.includes("GetIssueNodeIds") || cmdStr.includes("GetParentIssue"))
      ) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              parent: { issue: { id: "PARENT_ID" } },
              child: { issue: { id: "CHILD_ID" } },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("AddSubIssue")) {
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      }
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/515")) {
        const mockIssue: IssueData = {
          number: 515,
          title: "My New Issue",
          labels: [{ name: "Terra" }],
          type: { name: "Task" },
          milestone: { title: "token-savings" },
          parent: { number: 437 },
          issue_field_values: [
            {
              issue_field_id: 3909188,
              single_select_option: { id: 6835641, name: "High" },
            },
          ],
        };
        return Promise.resolve({ code: 0, stdout: JSON.stringify(mockIssue), stderr: "" });
      }

      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText() {
      return Promise.resolve("## What this builds\nTest body text");
    },
  };

  const options = {
    repo: "web-jam-tools",
    title: "My New Issue",
    bodyFile: "/tmp/body.md",
    type: "Task",
    labels: ["Terra"],
    milestone: "token-savings",
    priority: "High",
    parent: 437,
  };

  const result = await createIssueAndVerify(options, mockDeps, APPROVE_ALL);
  assertEquals(result, 'web-jam-tools#515 "My New Issue"');
});

Deno.test("createIssueAndVerify setting type to Epic succeeds with mocked GraphQL", async () => {
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      const cmdStr = cmd.join(" ");

      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues?state=open&")) {
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      }
      if (cmdStr.includes("gh issue create")) {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/web-jam-tools/issues/516\n",
          stderr: "",
        });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("GetChildAndTypes")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: { id: "CHILD_NODE_ID_516" },
                issueTypes: {
                  nodes: [
                    { id: "TYPE_TASK_ID", name: "Task" },
                    { id: "TYPE_EPIC_ID", name: "Epic" },
                  ],
                },
              },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("SetIssueType")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ data: { updateIssue: { clientMutationId: null } } }),
          stderr: "",
        });
      }
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/516")) {
        const mockIssue: IssueData = {
          number: 516,
          title: "My Epic Issue",
          labels: [{ name: "Terra" }],
          type: { name: "Epic" },
        };
        return Promise.resolve({ code: 0, stdout: JSON.stringify(mockIssue), stderr: "" });
      }

      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText() {
      return Promise.resolve("## What this builds\nEpic body text");
    },
  };

  const result = await createIssueAndVerify(
    {
      title: "My Epic Issue",
      bodyFile: "/tmp/body.md",
      type: "Epic",
    },
    mockDeps,
    APPROVE_ALL,
  );
  assertEquals(result, 'web-jam-tools#516 "My Epic Issue"');
});

Deno.test("createIssueAndVerify fallback GraphQL parent check when parent missing in REST", async () => {
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      const cmdStr = cmd.join(" ");

      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues?state=open&")) {
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      }
      if (cmdStr.includes("gh issue create")) {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/web-jam-tools/issues/515\n",
          stderr: "",
        });
      }
      if (
        cmdStr.includes("graphql") &&
        (cmdStr.includes("GetIssueNodeIds") || cmdStr.includes("GetParentIssue"))
      ) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              parent: { issue: { id: "P_ID" } },
              child: { issue: { id: "C_ID" } },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("AddSubIssue")) {
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      }
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/515")) {
        // Issue REST response without parent field
        const mockIssue: IssueData = {
          number: 515,
          title: "My New Issue",
          labels: [{ name: "Terra" }],
        };
        return Promise.resolve({ code: 0, stdout: JSON.stringify(mockIssue), stderr: "" });
      }
      if (cmdStr.includes("graphql") && cmdStr.includes("CheckParent")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: {
                  parent: { number: 437 },
                },
              },
            },
          }),
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText() {
      return Promise.resolve("Body");
    },
  };

  const result = await createIssueAndVerify(
    {
      title: "My New Issue",
      bodyFile: "/tmp/b.md",
      parent: 437,
    },
    mockDeps,
    APPROVE_ALL,
  );

  assertEquals(result, 'web-jam-tools#515 "My New Issue"');
});

Deno.test("createIssueAndVerify error handling branches", async () => {
  await assertRejects(
    () => createIssueAndVerify({ title: "", bodyFile: "/tmp/b.md" }),
    Error,
    "Missing required argument --title",
  );

  await assertRejects(
    () => createIssueAndVerify({ title: "Test", bodyFile: "" }),
    Error,
    "Missing required argument --body-file",
  );

  // Invalid issue type
  const failInvalidTypeDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("graphql") && str.includes("GetChildAndTypes")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: { id: "CID" },
                issueTypes: { nodes: [{ id: "T1", name: "Task" }] },
              },
            },
          }),
          stderr: "",
        });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("b"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", type: "UnknownType" },
        failInvalidTypeDeps,
        APPROVE_ALL,
      ),
    Error,
    'Invalid issue type "UnknownType"',
  );

  // Type query failure
  const failTypeQueryDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("graphql") && str.includes("GetChildAndTypes")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "type query error" });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("b"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", type: "Task" },
        failTypeQueryDeps,
        APPROVE_ALL,
      ),
    Error,
    "Failed to resolve issue type info",
  );

  // Type mutation failure
  const failTypeMutDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("graphql") && str.includes("GetChildAndTypes")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: { id: "CID" },
                issueTypes: { nodes: [{ id: "T1", name: "Task" }] },
              },
            },
          }),
          stderr: "",
        });
      }
      if (str.includes("graphql") && str.includes("SetIssueType")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "set type error" });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("b"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", type: "Task" },
        failTypeMutDeps,
        APPROVE_ALL,
      ),
    Error,
    "Failed to set issue Type via GraphQL",
  );

  // Invalid priority level
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", priority: "SuperHigh" },
        {
          runCmd: () =>
            Promise.resolve({
              code: 0,
              stdout: "https://github.com/org/repo/issues/1\n",
              stderr: "",
            }),
          readFileText: () => Promise.resolve("b"),
        },
        APPROVE_ALL,
      ),
    Error,
    'Invalid priority level "SuperHigh"',
  );

  // gh issue create failure
  const failCreateDeps: ExecDeps = {
    runCmd: () => Promise.resolve({ code: 1, stdout: "", stderr: "gh create error" }),
    readFileText: () => Promise.resolve("body"),
  };
  await assertRejects(
    () => createIssueAndVerify({ title: "T", bodyFile: "/b" }, failCreateDeps, APPROVE_ALL),
    Error,
    "Failed to create issue",
  );

  // Unparseable issue URL
  const badUrlDeps: ExecDeps = {
    runCmd: () => Promise.resolve({ code: 0, stdout: "bad output format", stderr: "" }),
    readFileText: () => Promise.resolve("body"),
  };
  await assertRejects(
    () => createIssueAndVerify({ title: "T", bodyFile: "/b" }, badUrlDeps, APPROVE_ALL),
    Error,
    "Could not parse issue number",
  );

  // Priority child node ID query failure
  const failChildNodeQueryDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("GetChildNodeId")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "node query error" });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("body"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", priority: "High" },
        failChildNodeQueryDeps,
        APPROVE_ALL,
      ),
    Error,
    "Failed to resolve child issue node ID for Priority",
  );

  // Priority GraphQL mutation failure
  const failPrioMutDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("GetChildNodeId")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ data: { repository: { issue: { id: "CID" } } } }),
          stderr: "",
        });
      }
      if (str.includes("SetPriority")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "prio mut error" });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("body"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", priority: "High" },
        failPrioMutDeps,
        APPROVE_ALL,
      ),
    Error,
    "Failed to set Priority field via GraphQL",
  );

  // Parent node ID query failure
  const failNodeIdQueryDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("GetIssueNodeIds") || str.includes("GetParentIssue")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "node query error" });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("body"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", parent: 100 },
        failNodeIdQueryDeps,
        APPROVE_ALL,
      ),
    Error,
    "lookup failed",
  );

  // Parent node IDs missing in data
  const missingNodeIdDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("GetIssueNodeIds") || str.includes("GetParentIssue")) {
        return Promise.resolve({ code: 0, stdout: JSON.stringify({ data: {} }), stderr: "" });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("body"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", parent: 100 },
        missingNodeIdDeps,
        APPROVE_ALL,
      ),
    Error,
    "not found",
  );

  // AddSubIssue mutation failure
  const failSubIssueMutDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("GetIssueNodeIds") || str.includes("GetParentIssue")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: { parent: { issue: { id: "P" } }, child: { issue: { id: "C" } } },
          }),
          stderr: "",
        });
      }
      if (str.includes("AddSubIssue")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "add sub issue error" });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("body"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", parent: 100 },
        failSubIssueMutDeps,
        APPROVE_ALL,
      ),
    Error,
    "Failed to attach parent sub-issue",
  );

  // Re-read API failure
  const failReadDeps: ExecDeps = {
    runCmd: (cmd) => {
      const str = cmd.join(" ");
      if (str.includes("gh api repos/")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "read api error" });
      }
      return Promise.resolve({
        code: 0,
        stdout: "https://github.com/org/repo/issues/1\n",
        stderr: "",
      });
    },
    readFileText: () => Promise.resolve("body"),
  };
  await assertRejects(
    () => createIssueAndVerify({ title: "T", bodyFile: "/b" }, failReadDeps, APPROVE_ALL),
    Error,
    "Failed to re-read created issue",
  );
});

Deno.test("defaultExecDeps executes real Deno reading and command execution", async () => {
  const tmpFile = await Deno.makeTempFile();
  await Deno.writeTextFile(tmpFile, "hello test");

  try {
    const text = await defaultExecDeps.readFileText(tmpFile);
    assertEquals(text, "hello test");

    const echoRes = await defaultExecDeps.runCmd(["echo", "hi"]);
    assertEquals(echoRes.code, 0);
    assertStringIncludes(echoRes.stdout, "hi");

    const catRes = await defaultExecDeps.runCmd(["cat"], "stdin content");
    assertEquals(catRes.code, 0);
    assertEquals(catRes.stdout, "stdin content");
  } finally {
    await Deno.remove(tmpFile);
  }
});

// --- Gate 2 approval-token check (web-jam-tools#747) ---
//
// checkApprovalToken() is the ONLY enforcement point on agy/Antigravity
// (acceptance criteria 1 & 2): it is exercised directly here with an
// explicit tokenPath, and separately through createIssueAndVerify() with
// its approvalCheck argument OMITTED — i.e. exactly how scripts/create-issue.ts
// calls it in production — using ISSUE_APPROVAL_TOKEN_PATH to point at a
// temp file (same pattern as test/require_approval_token_on_issue_write_hook.test.ts's
// withTokenFile helper), so this doesn't touch the real
// ~/.claude/state/issue-approval-token.json.

function futureIso(hoursFromNow = 4): string {
  return new Date(Date.now() + hoursFromNow * 3600_000).toISOString();
}

function pastIso(hoursAgo = 1): string {
  return new Date(Date.now() - hoursAgo * 3600_000).toISOString();
}

async function withTokenFile(
  token: Record<string, unknown> | null,
  fn: (path: string) => Promise<void> | void,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/issue-approval-token.json`;
  try {
    if (token !== null) {
      await Deno.writeTextFile(path, JSON.stringify(token));
    }
    await fn(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("checkApprovalToken: title covered by a live token for this repo is ok", async () => {
  await withTokenFile(
    {
      session_id: "session-A",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Fix the flux capacitor", "Rename the widget"],
      expires_at: futureIso(),
    },
    (tokenPath) => {
      const res = checkApprovalToken(
        "WebJamApps/web-jam-tools",
        "Fix the flux capacitor",
        tokenPath,
      );
      assertEquals(res.ok, true);
      assertEquals(res.reason, undefined);
    },
  );
});

Deno.test("checkApprovalToken: title NOT covered by the token is refused", async () => {
  await withTokenFile(
    {
      session_id: "session-A",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Fix the flux capacitor"],
      expires_at: futureIso(),
    },
    (tokenPath) => {
      const res = checkApprovalToken(
        "WebJamApps/web-jam-tools",
        "An issue nobody approved",
        tokenPath,
      );
      assertEquals(res.ok, false);
      assertStringIncludes(res.reason ?? "", "not among the titles approved");
    },
  );
});

Deno.test("checkApprovalToken: no token file at all is refused with a clear error", async () => {
  await withTokenFile(null, (tokenPath) => {
    const res = checkApprovalToken("WebJamApps/web-jam-tools", "Any title", tokenPath);
    assertEquals(res.ok, false);
    assertStringIncludes(res.reason ?? "", "No approval token found");
  });
});

Deno.test("checkApprovalToken: expired token is refused", async () => {
  await withTokenFile(
    {
      session_id: "session-A",
      repo: "WebJamApps/web-jam-tools",
      titles: ["Fix the flux capacitor"],
      expires_at: pastIso(),
    },
    (tokenPath) => {
      const res = checkApprovalToken(
        "WebJamApps/web-jam-tools",
        "Fix the flux capacitor",
        tokenPath,
      );
      assertEquals(res.ok, false);
      assertStringIncludes(res.reason ?? "", "expired");
    },
  );
});

Deno.test("checkApprovalToken: token scoped to a different repo is refused", async () => {
  await withTokenFile(
    {
      session_id: "session-A",
      repo: "WebJamApps/JaMmusic",
      titles: ["Fix the flux capacitor"],
      expires_at: futureIso(),
    },
    (tokenPath) => {
      const res = checkApprovalToken(
        "WebJamApps/web-jam-tools",
        "Fix the flux capacitor",
        tokenPath,
      );
      assertEquals(res.ok, false);
      assertStringIncludes(res.reason ?? "", "No approval in WebJamApps/web-jam-tools");
    },
  );
});

// --- checkApprovalToken directory-scan mode (web-jam-tools#1158) ---
//
// checkApprovalToken() has no session context, so with no explicit tokenPath and no
// ISSUE_APPROVAL_TOKEN_PATH override it scans every *.json file directly under the per-session token
// directory (HOME/.claude/state/issue-approval-tokens) instead of reading one fixed file. These tests
// point HOME at a temp dir so nothing here ever touches the real ~/.claude/state/.

async function withDefaultTokenDir(
  fn: (dir: string) => Promise<void> | void,
): Promise<void> {
  const homeDir = await Deno.makeTempDir();
  const dir = `${homeDir}/.claude/state/issue-approval-tokens`;
  const prevHome = Deno.env.get("HOME");
  const prevOverride = Deno.env.get("ISSUE_APPROVAL_TOKEN_PATH");
  const prevCodexThread = Deno.env.get("CODEX_THREAD_ID");
  const prevCodexHome = Deno.env.get("CODEX_HOME");
  const prevSurface = Deno.env.get("WJT_SURFACE");
  const prevAgyConv = Deno.env.get("AGY_CONVERSATION_ID");
  const prevAgyTranscript = Deno.env.get("AGY_TRANSCRIPT_PATH");
  const prevAgyModel = Deno.env.get("AGY_MODEL_NAME");
  Deno.env.delete("ISSUE_APPROVAL_TOKEN_PATH");
  Deno.env.delete("CODEX_THREAD_ID");
  Deno.env.delete("CODEX_HOME");
  Deno.env.delete("WJT_SURFACE");
  Deno.env.delete("AGY_CONVERSATION_ID");
  Deno.env.delete("AGY_TRANSCRIPT_PATH");
  Deno.env.delete("AGY_MODEL_NAME");
  Deno.env.set("HOME", homeDir);
  try {
    await fn(dir);
  } finally {
    if (prevHome === undefined) Deno.env.delete("HOME");
    else Deno.env.set("HOME", prevHome);
    if (prevOverride === undefined) Deno.env.delete("ISSUE_APPROVAL_TOKEN_PATH");
    else Deno.env.set("ISSUE_APPROVAL_TOKEN_PATH", prevOverride);
    if (prevCodexThread === undefined) Deno.env.delete("CODEX_THREAD_ID");
    else Deno.env.set("CODEX_THREAD_ID", prevCodexThread);
    if (prevCodexHome === undefined) Deno.env.delete("CODEX_HOME");
    else Deno.env.set("CODEX_HOME", prevCodexHome);
    if (prevSurface === undefined) Deno.env.delete("WJT_SURFACE");
    else Deno.env.set("WJT_SURFACE", prevSurface);
    if (prevAgyConv === undefined) Deno.env.delete("AGY_CONVERSATION_ID");
    else Deno.env.set("AGY_CONVERSATION_ID", prevAgyConv);
    if (prevAgyTranscript === undefined) Deno.env.delete("AGY_TRANSCRIPT_PATH");
    else Deno.env.set("AGY_TRANSCRIPT_PATH", prevAgyTranscript);
    if (prevAgyModel === undefined) Deno.env.delete("AGY_MODEL_NAME");
    else Deno.env.set("AGY_MODEL_NAME", prevAgyModel);
    await Deno.remove(homeDir, { recursive: true });
  }
}

Deno.test("checkApprovalToken (directory scan, no override): a missing token directory refuses (fails closed)", async () => {
  await withDefaultTokenDir((dir) => {
    const res = checkApprovalToken("WebJamApps/web-jam-tools", "Any title");
    assertEquals(res.ok, false);
    assertStringIncludes(res.reason ?? "", "No approval token directory found");
    assertStringIncludes(res.reason ?? "", dir);
  });
});

Deno.test("checkApprovalToken (directory scan, no override): a malformed file next to a valid matching file still proceeds", async () => {
  await withDefaultTokenDir(async (dir) => {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(`${dir}/malformed.json`, "{ not valid json");
    await Deno.writeTextFile(
      `${dir}/session-good.json`,
      JSON.stringify({
        session_id: "session-good",
        repo: "WebJamApps/web-jam-tools",
        titles: ["Directory scan title"],
        expires_at: new Date(Date.now() + 4 * 3600_000).toISOString(),
      }),
    );
    const res = checkApprovalToken("WebJamApps/web-jam-tools", "Directory scan title");
    assertEquals(res.ok, true);
  });
});

Deno.test("checkApprovalToken (directory scan, no override): refuses when no file in the directory matches repo/title", async () => {
  await withDefaultTokenDir(async (dir) => {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/session-other.json`,
      JSON.stringify({
        session_id: "session-other",
        repo: "WebJamApps/web-jam-tools",
        titles: ["A different title"],
        expires_at: new Date(Date.now() + 4 * 3600_000).toISOString(),
      }),
    );
    const res = checkApprovalToken("WebJamApps/web-jam-tools", "Directory scan title");
    assertEquals(res.ok, false);
    assertStringIncludes(res.reason ?? "", "is not among the titles approved by any live token");
  });
});

Deno.test("checkApprovalToken (directory scan, no override): refuses when the only matching file is expired", async () => {
  await withDefaultTokenDir(async (dir) => {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/session-expired.json`,
      JSON.stringify({
        session_id: "session-expired",
        repo: "WebJamApps/web-jam-tools",
        titles: ["Directory scan title"],
        expires_at: new Date(Date.now() - 3600_000).toISOString(),
      }),
    );
    const res = checkApprovalToken("WebJamApps/web-jam-tools", "Directory scan title");
    assertEquals(res.ok, false);
    assertStringIncludes(res.reason ?? "", "has expired");
  });
});

Deno.test("checkApprovalToken (directory scan, no override): two different sessions' files each independently satisfy their own title", async () => {
  await withDefaultTokenDir(async (dir) => {
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/session-A.json`,
      JSON.stringify({
        session_id: "session-A",
        repo: "WebJamApps/web-jam-tools",
        titles: ["Title A"],
        expires_at: new Date(Date.now() + 4 * 3600_000).toISOString(),
      }),
    );
    await Deno.writeTextFile(
      `${dir}/session-B.json`,
      JSON.stringify({
        session_id: "session-B",
        repo: "WebJamApps/web-jam-tools",
        titles: ["Title B"],
        expires_at: new Date(Date.now() + 4 * 3600_000).toISOString(),
      }),
    );
    assertEquals(checkApprovalToken("WebJamApps/web-jam-tools", "Title A").ok, true);
    assertEquals(checkApprovalToken("WebJamApps/web-jam-tools", "Title B").ok, true);
    assertEquals(checkApprovalToken("WebJamApps/web-jam-tools", "Title C").ok, false);
  });
});

Deno.test("createIssueAndVerify (default approvalCheck, no third arg): refuses to file when no token covers the title", async () => {
  await withTokenFile(null, async (tokenPath) => {
    const prevEnv = Deno.env.get("ISSUE_APPROVAL_TOKEN_PATH");
    Deno.env.set("ISSUE_APPROVAL_TOKEN_PATH", tokenPath);
    try {
      await assertRejects(
        () =>
          createIssueAndVerify(
            { title: "Untokenized test title", bodyFile: "/tmp/b.md" },
            {
              runCmd: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
              readFileText: () => Promise.resolve("body"),
            },
          ),
        Error,
        "Refused to file issue — Gate 2 approval required",
      );
    } finally {
      if (prevEnv === undefined) {
        Deno.env.delete("ISSUE_APPROVAL_TOKEN_PATH");
      } else {
        Deno.env.set("ISSUE_APPROVAL_TOKEN_PATH", prevEnv);
      }
    }
  });
});

Deno.test("createIssueAndVerify (default approvalCheck, no third arg): succeeds when a live token covers the repo and title", async () => {
  await withTokenFile(
    {
      session_id: "session-A",
      repo: "WebJamApps/web-jam-tools",
      titles: ["My Approved Issue"],
      expires_at: futureIso(),
    },
    async (tokenPath) => {
      const prevEnv = Deno.env.get("ISSUE_APPROVAL_TOKEN_PATH");
      const prevCodexThread = Deno.env.get("CODEX_THREAD_ID");
      const prevCodexHome = Deno.env.get("CODEX_HOME");
      const prevSurface = Deno.env.get("WJT_SURFACE");
      const prevAgyConv = Deno.env.get("AGY_CONVERSATION_ID");
      const prevAgyTranscript = Deno.env.get("AGY_TRANSCRIPT_PATH");
      const prevAgyModel = Deno.env.get("AGY_MODEL_NAME");
      Deno.env.delete("CODEX_THREAD_ID");
      Deno.env.delete("CODEX_HOME");
      Deno.env.delete("WJT_SURFACE");
      Deno.env.delete("AGY_CONVERSATION_ID");
      Deno.env.delete("AGY_TRANSCRIPT_PATH");
      Deno.env.delete("AGY_MODEL_NAME");
      Deno.env.set("ISSUE_APPROVAL_TOKEN_PATH", tokenPath);
      try {
        const mockDeps: ExecDeps = {
          runCmd(cmd: string[]) {
            const cmdStr = cmd.join(" ");
            if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues?state=open&")) {
              return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
            }
            if (cmdStr.includes("gh issue create")) {
              return Promise.resolve({
                code: 0,
                stdout: "https://github.com/WebJamApps/web-jam-tools/issues/999\n",
                stderr: "",
              });
            }
            if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/999")) {
              const mockIssue: IssueData = {
                number: 999,
                title: "My Approved Issue",
                labels: [{ name: "Terra" }],
              };
              return Promise.resolve({ code: 0, stdout: JSON.stringify(mockIssue), stderr: "" });
            }
            return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
          },
          readFileText: () => Promise.resolve("body"),
        };
        const result = await createIssueAndVerify(
          { title: "My Approved Issue", bodyFile: "/tmp/b.md" },
          mockDeps,
        );
        assertEquals(result, 'web-jam-tools#999 "My Approved Issue"');
      } finally {
        if (prevEnv === undefined) {
          Deno.env.delete("ISSUE_APPROVAL_TOKEN_PATH");
        } else {
          Deno.env.set("ISSUE_APPROVAL_TOKEN_PATH", prevEnv);
        }
        if (prevCodexThread === undefined) Deno.env.delete("CODEX_THREAD_ID");
        else Deno.env.set("CODEX_THREAD_ID", prevCodexThread);
        if (prevCodexHome === undefined) Deno.env.delete("CODEX_HOME");
        else Deno.env.set("CODEX_HOME", prevCodexHome);
        if (prevSurface === undefined) Deno.env.delete("WJT_SURFACE");
        else Deno.env.set("WJT_SURFACE", prevSurface);
        if (prevAgyConv === undefined) Deno.env.delete("AGY_CONVERSATION_ID");
        else Deno.env.set("AGY_CONVERSATION_ID", prevAgyConv);
        if (prevAgyTranscript === undefined) Deno.env.delete("AGY_TRANSCRIPT_PATH");
        else Deno.env.set("AGY_TRANSCRIPT_PATH", prevAgyTranscript);
        if (prevAgyModel === undefined) Deno.env.delete("AGY_MODEL_NAME");
        else Deno.env.set("AGY_MODEL_NAME", prevAgyModel);
      }
    },
  );
});

Deno.test("parseArgs parses repeatable --blocked-by flags and formats", () => {
  const args = [
    "--title",
    "Test issue",
    "-F",
    "/tmp/body.md",
    "--parent",
    "737",
    "--blocked-by",
    "748",
    "--blocked-by",
    "#750",
    "--blocked-by=web-jam-back#990",
    "--blocked-by=OtherOrg/OtherRepo#10",
    "--dry-run",
  ];
  const parsed = parseArgs(args);
  assertEquals(parsed.parent, 737);
  assertEquals(parsed.blockedBy, [
    "748",
    "#750",
    "web-jam-back#990",
    "OtherOrg/OtherRepo#10",
  ]);
  assertEquals(parsed.dryRun, true);
});

Deno.test("verifyIssueAttributes verifies blocked-by dependencies", () => {
  const actual: IssueData = {
    number: 100,
    title: "Test",
    blocked_by: [
      { number: 748, repository: { name: "web-jam-tools" } },
      { number: 990, repository: { name: "web-jam-back" } },
    ],
  };

  // Case 1: Matching blockers stick
  const okResult = verifyIssueAttributes(actual, {
    title: "Test",
    bodyFile: "/tmp/b.md",
    blockedBy: ["748", "web-jam-back#990"],
  });
  assertEquals(okResult.ok, true);

  // Case 2: Missing blocker fails verification
  const failResult = verifyIssueAttributes(actual, {
    title: "Test",
    bodyFile: "/tmp/b.md",
    blockedBy: ["748", "750"],
  });
  assertEquals(failResult.ok, false);
  assertEquals(failResult.errors, ['Blocked-by dependency "750" did not stick']);
});

Deno.test("createIssueAndVerify: parent-equals-blocker is REFUSED before any create API call", async () => {
  let createCalled = false;
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      if (cmd.join(" ").includes("issue create")) {
        createCalled = true;
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("body"),
  };

  const err = await assertRejects(
    () =>
      createIssueAndVerify(
        {
          title: "Scratch Task",
          bodyFile: "/tmp/b.md",
          parent: 737,
          blockedBy: ["737"],
        },
        mockDeps,
        APPROVE_ALL,
      ),
    Error,
  );

  assertEquals(createCalled, false);
  assertStringIncludes(
    err.message,
    "Refused: requested blocker #737 is the parent #737 of this issue",
  );
});

Deno.test("createIssueAndVerify: ancestor blocker is REFUSED before any create API call", async () => {
  let createCalled = false;
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("issue create")) {
        createCalled = true;
      }
      // Parent 740 has grandparent 700
      if (cmdStr.includes("issue(number: 740)")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: {
                  parent: {
                    number: 700,
                    repository: { name: "web-jam-tools", owner: { login: "WebJamApps" } },
                  },
                },
              },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("issue(number: 700)")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: {
                  parent: null,
                },
              },
            },
          }),
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("body"),
  };

  const err = await assertRejects(
    () =>
      createIssueAndVerify(
        {
          title: "Child of 740",
          bodyFile: "/tmp/b.md",
          parent: 740,
          blockedBy: ["700"],
        },
        mockDeps,
        APPROVE_ALL,
      ),
    Error,
  );

  assertEquals(createCalled, false);
  assertStringIncludes(
    err.message,
    "Refused: requested blocker #700 is an ancestor of parent #740",
  );
});

Deno.test("createIssueAndVerify: accepted sibling dependency is registered and verified", async () => {
  const executedCommands: string[] = [];
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      const cmdStr = cmd.join(" ");
      executedCommands.push(cmdStr);

      // Create issue
      if (cmdStr.includes("gh issue create")) {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/web-jam-tools/issues/850\n",
          stderr: "",
        });
      }
      // Parent attach
      if (cmdStr.includes("GetIssueNodeIds") || cmdStr.includes("GetParentIssue")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              parent: { issue: { id: "PARENT_ID" } },
              child: { issue: { id: "CHILD_ID" } },
            },
          }),
          stderr: "",
        });
      }
      // Ancestor check for parent 737 -> no parent
      if (cmdStr.includes("GetParent") || cmdStr.includes("issue(number: 737)")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ data: { repository: { issue: { parent: null } } } }),
          stderr: "",
        });
      }
      if (cmdStr.includes("mutation AddSubIssue")) {
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      }
      // Database ID lookup for blocker 748
      if (cmdStr.includes("GetBlockerId")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: { repository: { issue: { databaseId: 12345678, id: "BLOCKER_NODE_ID" } } },
          }),
          stderr: "",
        });
      }
      // POST dependencies/blocked_by
      if (
        cmdStr.includes("POST repos/WebJamApps/web-jam-tools/issues/850/dependencies/blocked_by")
      ) {
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      }
      // Re-read issue
      if (
        cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/850") &&
        !cmdStr.includes("dependencies")
      ) {
        const issueData: IssueData = {
          number: 850,
          title: "Sibling child",
          labels: [{ name: "Terra" }],
          parent: { number: 737 },
        };
        return Promise.resolve({ code: 0, stdout: JSON.stringify(issueData), stderr: "" });
      }
      // Re-read dependencies
      if (
        cmdStr.includes("GET repos/WebJamApps/web-jam-tools/issues/850/dependencies/blocked_by") ||
        cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/850/dependencies/blocked_by")
      ) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify([{
            id: 12345678,
            number: 748,
            repository: { name: "web-jam-tools" },
          }]),
          stderr: "",
        });
      }

      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("body text"),
  };

  const result = await createIssueAndVerify(
    {
      title: "Sibling child",
      bodyFile: "/tmp/b.md",
      parent: 737,
      blockedBy: ["748"],
    },
    mockDeps,
    APPROVE_ALL,
  );

  assertEquals(result, 'web-jam-tools#850 "Sibling child"');
  const hasPostDep = executedCommands.some(
    (c) =>
      c.includes("POST repos/WebJamApps/web-jam-tools/issues/850/dependencies/blocked_by") &&
      c.includes("-F issue_id=12345678"),
  );
  assertEquals(hasPostDep, true);
});

Deno.test("createIssueAndVerify: --dry-run returns description without creating issue", async () => {
  let createCalled = false;
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      if (cmd.join(" ").includes("issue create")) {
        createCalled = true;
      }
      if (cmd.join(" ").includes("issue(number: 737)")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ data: { repository: { issue: { parent: null } } } }),
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("body"),
  };

  const result = await createIssueAndVerify(
    {
      title: "Dry run task",
      bodyFile: "/tmp/b.md",
      parent: 737,
      blockedBy: ["748"],
      dryRun: true,
    },
    mockDeps,
    () => ({ ok: false, reason: "No token needed for dry-run" }),
  );

  assertEquals(createCalled, false);
  assertEquals(
    result.split("\n")[0],
    'dry run: would create issue "Dry run task" in WebJamApps/web-jam-tools with body:',
  );
  assertEquals(result.trimEnd().endsWith("🤖 Authored by Claude Code — Opus"), true);
});

// --- Duplicate-search enforcement (web-jam-tools#901) ---

Deno.test("parseArgs parses --dedup-override and --dedup-override-reason (both formats)", () => {
  const spaced = parseArgs([
    "--title",
    "T",
    "--body-file",
    "/tmp/b.md",
    "--dedup-override",
    "web-jam-tools#885",
    "--dedup-override-reason",
    "narrower scope, docs only",
  ]);
  assertEquals(spaced.dedupOverride, "web-jam-tools#885");
  assertEquals(spaced.dedupOverrideReason, "narrower scope, docs only");

  const equals = parseArgs([
    "--title=T",
    "--body-file=/tmp/b.md",
    "--dedup-override=web-jam-tools#885",
    "--dedup-override-reason=narrower scope, docs only",
  ]);
  assertEquals(equals.dedupOverride, "web-jam-tools#885");
  assertEquals(equals.dedupOverrideReason, "narrower scope, docs only");
});

const EXISTING_DUP_TITLE =
  "skills/design-issue: support and validate structured Revision History tables for multi-phase design document updates";

Deno.test("createIssueAndVerify: refuses to file when a similar OPEN issue is found, naming the candidate", async () => {
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues?state=open&")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify([{ number: 885, title: EXISTING_DUP_TITLE }]),
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("body"),
  };

  const err = await assertRejects(
    () =>
      createIssueAndVerify(
        {
          title: "skills/design-issue: support and validate structured Revision History tables",
          bodyFile: "/tmp/b.md",
        },
        mockDeps,
        APPROVE_ALL,
      ),
    Error,
  );
  assertStringIncludes(err.message, "Refused to file issue — possible duplicate");
  assertStringIncludes(err.message, 'web-jam-tools#885 "');
});

Deno.test("createIssueAndVerify: no similar OPEN issue proceeds unchanged", async () => {
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues?state=open&")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify([{ number: 885, title: EXISTING_DUP_TITLE }]),
          stderr: "",
        });
      }
      if (cmdStr.includes("gh issue create")) {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/web-jam-tools/issues/902\n",
          stderr: "",
        });
      }
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/902")) {
        const mockIssue: IssueData = {
          number: 902,
          title: "docs: fix a broken link in the README",
          labels: [{ name: "Terra" }],
        };
        return Promise.resolve({ code: 0, stdout: JSON.stringify(mockIssue), stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("body"),
  };

  const result = await createIssueAndVerify(
    { title: "docs: fix a broken link in the README", bodyFile: "/tmp/b.md" },
    mockDeps,
    APPROVE_ALL,
  );
  assertEquals(result, 'web-jam-tools#902 "docs: fix a broken link in the README"');
});

Deno.test("createIssueAndVerify: refuses to file when the duplicate search itself fails (fails closed)", async () => {
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues?state=open&")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "gh: auth error" });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("body"),
  };

  const err = await assertRejects(
    () =>
      createIssueAndVerify(
        {
          title: "skills/design-issue: support and validate structured Revision History tables",
          bodyFile: "/tmp/b.md",
        },
        mockDeps,
        APPROVE_ALL,
      ),
    Error,
  );
  assertStringIncludes(err.message, "could not search");
  assertStringIncludes(err.message, "the search failed");
});

Deno.test("createIssueAndVerify: --dedup-override clears a duplicate deny and records the reason in the created body", async () => {
  let createdBody = "";
  const mockDeps: ExecDeps = {
    runCmd(cmd: string[]) {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues?state=open&")) {
        throw new Error("dedup search should have been skipped once an override reason is given");
      }
      if (cmdStr.includes("gh issue create")) {
        const bodyIdx = cmd.indexOf("--body");
        createdBody = bodyIdx >= 0 ? cmd[bodyIdx + 1] : "";
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/web-jam-tools/issues/903\n",
          stderr: "",
        });
      }
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/903")) {
        const mockIssue: IssueData = {
          number: 903,
          title: "skills/design-issue: support and validate structured Revision History tables",
          labels: [{ name: "Terra" }],
        };
        return Promise.resolve({ code: 0, stdout: JSON.stringify(mockIssue), stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("## What this builds\nOriginal body text"),
  };

  const result = await createIssueAndVerify(
    {
      title: "skills/design-issue: support and validate structured Revision History tables",
      bodyFile: "/tmp/b.md",
      dedupOverride: "web-jam-tools#885",
      dedupOverrideReason: "narrower scope, docs only",
    },
    mockDeps,
    APPROVE_ALL,
  );
  assertEquals(
    result,
    'web-jam-tools#903 "skills/design-issue: support and validate structured Revision History tables"',
  );
  assertStringIncludes(createdBody, "Original body text");
  assertStringIncludes(createdBody, "## Duplicate check");
  assertStringIncludes(createdBody, "considered web-jam-tools#885");
  assertStringIncludes(createdBody, "narrower scope, docs only");
});

// --- Body checks run by the task itself (web-jam-tools#1167) ---

function recordingDeps(body: string): { deps: ExecDeps; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      runCmd(cmd: string[]) {
        // The test-command check's read-only file reads are answered, not recorded: `calls`
        // holds every other gh call, which these tests assert never happens.
        const answer = repoFileAnswer(cmd);
        if (answer) return Promise.resolve(answer);
        calls.push(cmd);
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      },
      readFileText: () => Promise.resolve(body),
    },
  };
}

Deno.test("createIssueAndVerify refuses a deferred-verification body before any gh call (web-jam-tools#1167)", async () => {
  const { deps, calls } = recordingDeps("The old helper is assumed but not confirmed unused.");
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/tmp/b.md", type: "Task", labels: ["Terra"] },
        deps,
        APPROVE_ALL,
      ),
    Error,
    "Refused to file issue — deferred verification phrase 'assumed but not confirmed' in issue body.",
  );
  assertEquals(calls.length, 0);
});

Deno.test("createIssueAndVerify refuses an unresolvable-pointer body before any gh call (web-jam-tools#1167)", async () => {
  const { deps, calls } = recordingDeps("For the rest, see the epic.");
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/tmp/b.md", type: "Task", labels: ["Terra"] },
        deps,
        APPROVE_ALL,
      ),
    Error,
    "Refused to file issue — unresolvable pointer phrase 'see the epic' in issue body.",
  );
  assertEquals(calls.length, 0);
});

Deno.test("createIssueAndVerify lets a deferred-verification body through with Needs Design (web-jam-tools#1167)", async () => {
  const { deps } = recordingDeps("The old helper is assumed but not confirmed unused.");
  const result = await createIssueAndVerify(
    {
      title: "T",
      bodyFile: "/tmp/b.md",
      type: "Task",
      labels: ["Terra", "Needs Design"],
      dryRun: true,
    },
    deps,
    APPROVE_ALL,
  );
  assertEquals(
    result.split("\n")[0],
    'dry run: would create issue "T" in WebJamApps/web-jam-tools with body:',
  );
  assertEquals(result.trimEnd().endsWith("🤖 Authored by Claude Code — Opus"), true);
});

Deno.test("createIssueAndVerify skips both body checks for --type Epic (web-jam-tools#1167)", async () => {
  const { deps } = recordingDeps(
    "See the epic. The old helper is assumed but not confirmed unused.",
  );
  const result = await createIssueAndVerify(
    { title: "T", bodyFile: "/tmp/b.md", type: "Epic", labels: ["Terra"], dryRun: true },
    deps,
    APPROVE_ALL,
  );
  assertEquals(
    result.split("\n")[0],
    'dry run: would create issue "T" in WebJamApps/web-jam-tools with body:',
  );
  assertEquals(result.trimEnd().endsWith("🤖 Authored by Claude Code — Opus"), true);
});

// --- Authored-by footer (web-jam-tools#1205) ---

const ROSTER_REFUSAL =
  "ERROR: --author 'X' does not name a model on the roster (web-jam-tools#190).\n" +
  "         - Claude Opus\n         - Claude Sonnet 5.5\n";

/** Deps whose roster probe exits with the given result; everything else is recorded. */
function probeDeps(
  body: string,
  probe: { code: number; stderr: string } | "throw",
): { deps: ExecDeps; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    deps: {
      probeScriptPath: "/fake/create-draft-pr.sh",
      signing: { env: () => undefined },
      readFileText: () => Promise.resolve(body),
      runCmd(cmd: string[]) {
        if (cmd[0] === "/fake/create-draft-pr.sh") {
          if (probe === "throw") return Promise.reject(new Error("spawn ENOENT"));
          return Promise.resolve({ code: probe.code, stdout: "", stderr: probe.stderr });
        }
        calls.push(cmd);
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      },
    },
  };
}

function urgentEpicRows(...numbers: number[]) {
  return numbers.map((number) => ({
    number,
    state: "open",
    type: { name: "Epic" },
    labels: [],
    repository_url: "https://api.github.com/repos/WebJamApps/web-jam-tools",
    issue_field_values: [{
      issue_field_name: "Priority",
      single_select_option: { name: "Urgent" },
    }],
  }));
}

function createUrgentEpic(deps: ExecDeps, dryRun = false) {
  return realCreateIssueAndVerify(
    {
      title: "Epic capacity fixture",
      type: "Epic",
      priority: "Urgent",
      author: TEST_AUTHOR,
      labels: ["Terra"],
      bodyFile: "/fixture.md",
      dryRun,
    },
    deps,
    APPROVE_ALL,
  );
}

Deno.test("create-issue: a fourth counted Urgent Epic is refused before creation and in preview", async () => {
  const { deps } = probeDeps("## What this builds\nBody", { code: 0, stderr: "" });
  const run = deps.runCmd;
  const rows = urgentEpicRows(1, 2, 3);
  deps.urgentEpicLimit = () => 3;
  deps.runCmd = (args) => {
    if (args[2]?.includes("?state=open&type=Epic")) {
      assertEquals(args.slice(-2), ["--paginate", "--slurp"]);
      return Promise.resolve({
        code: 0,
        stdout: JSON.stringify([rows.slice(0, 2), rows.slice(2)]),
        stderr: "",
      });
    }
    if (args.includes("create") || args.join(" ").includes("mutation")) {
      throw new Error("unexpected write");
    }
    return run(args);
  };
  for (const dryRun of [true, false]) {
    await assertRejects(() => createUrgentEpic(deps, dryRun), Error, "limit of 3");
  }
  rows.pop();
  assertStringIncludes(await createUrgentEpic(deps, true), "dry run");
});

Deno.test("create-issue: a failed capacity recheck identifies the Epic that already exists", async () => {
  for (const failure of ["limit of 1", "Cannot establish Priority facts"]) {
    const { deps } = probeDeps("## What this builds\nBody", { code: 0, stderr: "" });
    const run = deps.runCmd;
    const events: string[] = [];
    const url = "https://github.com/WebJamApps/web-jam-tools/issues/515";
    const result = (stdout: string, code = 0) => Promise.resolve({ code, stdout, stderr: "" });
    deps.urgentEpicLimit = () => 1;
    deps.runCmd = (args) => {
      const command = args.join(" ");
      if (args[2]?.includes("?state=open&type=Epic")) {
        events.push("check");
        if (events.length === 1) return result("[[]]");
        return failure === "limit of 1"
          ? result(JSON.stringify([urgentEpicRows(1)]))
          : result("", 1);
      }
      if (command.startsWith("gh issue create")) {
        events.push("create");
        return result(url);
      }
      if (command.includes("GetChildAndTypes") || command.includes("GetChildNodeId")) {
        const repository = {
          issue: { id: "child" },
          issueTypes: { nodes: [{ id: "epic", name: "Epic" }] },
        };
        return result(JSON.stringify({ data: { repository } }));
      }
      if (command.includes("mutation")) {
        events.push(command.includes("SetIssueType") ? "type" : "unexpected write");
      }
      return run(args);
    };
    const error = await assertRejects(() => createUrgentEpic(deps), Error, failure);
    assertStringIncludes(error.message, `Created ${url}`);
    assertStringIncludes(error.message, "Priority and remaining links were not set");
    assertEquals(events, ["check", "create", "type", "check"]);
  }
});

Deno.test("createIssueAndVerify writes the Authored-by footer as the last line, after ## Duplicate check", async () => {
  const { deps } = probeDeps("## What this builds\nBody", { code: 0, stderr: "" });
  const result = await realCreateIssueAndVerify(
    {
      title: "T",
      bodyFile: "/tmp/b.md",
      author: "Claude Code — Opus",
      dedupOverrideReason: "different scope",
      labels: ["Terra"],
      dryRun: true,
    },
    deps,
    APPROVE_ALL,
  );
  assertEquals(result.trimEnd().endsWith("🤖 Authored by Claude Code — Opus"), true, result);
  assertEquals(result.indexOf("## Duplicate check") < result.indexOf("🤖 Authored by"), true);
});

Deno.test("createIssueAndVerify: a body already ending in a footer, filed with a duplicate-search override, carries exactly one footer", async () => {
  const { deps } = probeDeps(
    "## What this builds\nBody\n\n🤖 Authored by agy — Gemini Flash\n",
    { code: 0, stderr: "" },
  );
  const result = await realCreateIssueAndVerify(
    {
      title: "T",
      bodyFile: "/tmp/b.md",
      author: "Claude Code — Opus",
      dedupOverrideReason: "different scope",
      labels: ["Terra"],
      dryRun: true,
    },
    deps,
    APPROVE_ALL,
  );
  assertEquals(result.split("🤖 Authored by").length - 1, 1, result);
  assertEquals(result.includes("agy — Gemini Flash"), false, result);
  assertEquals(result.trimEnd().endsWith("🤖 Authored by Claude Code — Opus"), true, result);
  assertEquals(result.indexOf("## Duplicate check") < result.indexOf("🤖 Authored by"), true);
});

Deno.test("createIssueAndVerify refuses a missing --author and files nothing", async () => {
  const { deps, calls } = probeDeps("Body", { code: 1, stderr: ROSTER_REFUSAL });
  await assertRejects(
    () =>
      realCreateIssueAndVerify(
        { title: "T", bodyFile: "/tmp/b.md", labels: ["Terra"] },
        deps,
        APPROVE_ALL,
      ),
    Error,
    "--author is required",
  );
  assertEquals(calls.length, 0);
});

Deno.test("createIssueAndVerify refuses an empty --author and files nothing", async () => {
  const { deps, calls } = probeDeps("Body", { code: 1, stderr: ROSTER_REFUSAL });
  await assertRejects(
    () =>
      realCreateIssueAndVerify(
        { title: "T", bodyFile: "/tmp/b.md", labels: ["Terra"], author: "  " },
        deps,
        APPROVE_ALL,
      ),
    Error,
    "--author is required",
  );
  assertEquals(calls.length, 0);
});

Deno.test("createIssueAndVerify refuses an author not on the roster, names it and lists the roster", async () => {
  const { deps, calls } = probeDeps("Body", {
    code: 1,
    stderr: ROSTER_REFUSAL.replace("'X'", "'Codex — GPT-6'"),
  });
  const err = await assertRejects(() =>
    realCreateIssueAndVerify(
      { title: "T", bodyFile: "/tmp/b.md", labels: ["Terra"], author: "Codex — GPT-6" },
      deps,
      APPROVE_ALL,
    )
  );
  assertStringIncludes((err as Error).message, "Codex — GPT-6");
  assertStringIncludes((err as Error).message, "Claude Sonnet 5.5");
  assertEquals(calls.length, 0);
});

for (const author of ["Codex — GPT-6.1 Sol", "Codex — GPT-6 Astra"]) {
  Deno.test(`createIssueAndVerify refuses retired ${author} through the real roster and files nothing (web-jam-tools#1868)`, async () => {
    const { deps, calls } = probeDeps("Body", { code: 0, stderr: "" });
    const realProbe = new URL("../scripts/create-draft-pr.sh", import.meta.url).pathname;
    deps.probeScriptPath = realProbe;
    const recordOthers = deps.runCmd;
    deps.runCmd = async (cmd: string[]) => {
      if (cmd[0] !== realProbe) return recordOthers(cmd);
      const out = await new Deno.Command("bash", { args: cmd, stdout: "piped", stderr: "piped" })
        .output();
      const text = new TextDecoder();
      return { code: out.code, stdout: text.decode(out.stdout), stderr: text.decode(out.stderr) };
    };
    const err = await assertRejects(() =>
      realCreateIssueAndVerify(
        { title: "T", bodyFile: "/tmp/b.md", labels: ["Sol"], author },
        deps,
        APPROVE_ALL,
      )
    );
    assertStringIncludes((err as Error).message, author);
    assertStringIncludes((err as Error).message, "GPT-6.2 Sol");
    assertEquals(calls.length, 0);
  });
}

Deno.test("createIssueAndVerify: a probe that cannot run refuses with a different message than not-on-roster", async () => {
  const messages: string[] = [];
  for (
    const probe of ["throw", { code: 127, stderr: "bash: not found" }] as const
  ) {
    const { deps, calls } = probeDeps("Body", probe);
    const err = await assertRejects(() =>
      realCreateIssueAndVerify(
        { title: "T", bodyFile: "/tmp/b.md", labels: ["Terra"], author: "Claude Code — Opus" },
        deps,
        APPROVE_ALL,
      )
    );
    messages.push((err as Error).message);
    assertStringIncludes((err as Error).message, "roster check could not run");
    assertEquals(calls.length, 0);
  }
  const { deps } = probeDeps("Body", { code: 1, stderr: ROSTER_REFUSAL });
  const notOnRoster = await assertRejects(() =>
    realCreateIssueAndVerify(
      { title: "T", bodyFile: "/tmp/b.md", labels: ["Terra"], author: "X" },
      deps,
      APPROVE_ALL,
    )
  );
  for (const m of messages) assertEquals(m === (notOnRoster as Error).message, false);
  assertEquals((notOnRoster as Error).message.includes("could not run"), false);
});

Deno.test("createIssueAndVerify: a body already ending in a footer gets exactly one, naming --author", async () => {
  const { deps } = probeDeps("Body\n\n🤖 Authored by agy — Gemini Flash\n", {
    code: 0,
    stderr: "",
  });
  const result = await realCreateIssueAndVerify(
    {
      title: "T",
      bodyFile: "/tmp/b.md",
      labels: ["Terra"],
      author: "Claude Code — Opus",
      dryRun: true,
    },
    deps,
    APPROVE_ALL,
  );
  assertEquals(result.split("🤖 Authored by").length - 1, 1);
  assertEquals(result.includes("Gemini Flash"), false);
  assertEquals(result.trimEnd().endsWith("🤖 Authored by Claude Code — Opus"), true);
});

Deno.test("parseArgs reads --author in both forms", () => {
  assertEquals(parseArgs(["--author", "Claude Code — Opus"]).author, "Claude Code — Opus");
  assertEquals(parseArgs(["--author=Claude Code — Opus"]).author, "Claude Code — Opus");
});

Deno.test("epics case 13: create-issue --parent <N> in web-jam-tools links the issue under that parent", async () => {
  const commands: string[] = [];
  const mockDeps: ExecDeps = {
    runCmd(cmd) {
      const cmdStr = cmd.join(" ");
      commands.push(cmdStr);
      if (cmdStr.includes("issues?state=open")) {
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      }
      if (cmdStr.includes("GetParentIssue")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ data: { repository: { issue: { id: "PARENT_NODE_1355" } } } }),
          stderr: "",
        });
      }
      if (cmdStr.includes("gh issue create")) {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/web-jam-tools/issues/300\n",
          stderr: "",
        });
      }
      if (cmdStr.includes("GetIssueNodeIds")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              parent: { issue: { id: "PARENT_NODE_1355" } },
              child: { issue: { id: "CHILD_NODE_300" } },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("AddSubIssue")) {
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      }
      if (cmdStr.includes("gh api repos/WebJamApps/web-jam-tools/issues/300")) {
        const mockIssue: IssueData = {
          number: 300,
          title: "Same-repo child",
          labels: [{ name: "Terra" }],
          parent: {
            number: 1355,
            repository: { name: "web-jam-tools", owner: { login: "WebJamApps" } },
          },
        };
        return Promise.resolve({ code: 0, stdout: JSON.stringify(mockIssue), stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText() {
      return Promise.resolve("## What this builds\nBody text");
    },
  };

  const result = await createIssueAndVerify(
    { repo: "web-jam-tools", title: "Same-repo child", bodyFile: "/tmp/b.md", parent: 1355 },
    mockDeps,
    APPROVE_ALL,
  );
  assertEquals(result, 'web-jam-tools#300 "Same-repo child"');
  const lookup = commands.find((c) => c.includes("GetParentIssue")) ?? "";
  assertEquals(lookup.includes('repository(owner: "WebJamApps", name: "web-jam-tools")'), true);
  assertEquals(lookup.includes("issue(number: 1355)"), true);
  assertEquals(commands.some((c) => c.includes("AddSubIssue")), true);
});

Deno.test("epics case 14: create-issue --parent WebJamApps/web-jam-tools#<N> from JaMmusic links across repositories", async () => {
  const commands: string[] = [];
  const mockDeps: ExecDeps = {
    runCmd(cmd) {
      const cmdStr = cmd.join(" ");
      commands.push(cmdStr);
      if (cmdStr.includes("issues?state=open")) {
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      }
      if (cmdStr.includes("GetParentIssue")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: { id: "PARENT_NODE_1355" },
              },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("gh issue create")) {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/JaMmusic/issues/200\n",
          stderr: "",
        });
      }
      if (cmdStr.includes("GetIssueNodeIds")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              parent: { issue: { id: "PARENT_NODE_1355" } },
              child: { issue: { id: "CHILD_NODE_200" } },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("AddSubIssue")) {
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      }
      if (cmdStr.includes("gh api repos/WebJamApps/JaMmusic/issues/200")) {
        const mockIssue: IssueData = {
          number: 200,
          title: "Cross-repo child",
          labels: [{ name: "Terra" }],
          parent: {
            number: 1355,
            repository: { name: "web-jam-tools", owner: { login: "WebJamApps" } },
          },
        };
        return Promise.resolve({ code: 0, stdout: JSON.stringify(mockIssue), stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText() {
      return Promise.resolve("## What this builds\nBody text");
    },
  };

  const result = await createIssueAndVerify(
    {
      repo: "JaMmusic",
      title: "Cross-repo child",
      bodyFile: "/tmp/b.md",
      parent: "WebJamApps/web-jam-tools#1355",
    },
    mockDeps,
    APPROVE_ALL,
  );
  assertEquals(result, 'JaMmusic#200 "Cross-repo child"');
  assertEquals(commands.some((c) => c.includes("AddSubIssue")), true);
});

Deno.test("epics case 15: create-issue --parent WebJamApps/web-jam-tools#<N> fails naming GitHub's message when GitHub refuses the link", async () => {
  const mockDeps: ExecDeps = {
    runCmd(cmd) {
      const cmdStr = cmd.join(" ");
      if (cmdStr.includes("GetParentIssue")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: { repository: { issue: { id: "PARENT_ID" } } },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("gh issue create")) {
        return Promise.resolve({
          code: 0,
          stdout: "https://github.com/WebJamApps/web-jam-tools/issues/201\n",
          stderr: "",
        });
      }
      if (cmdStr.includes("GetIssueNodeIds")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            data: {
              parent: { issue: { id: "PARENT_ID" } },
              child: { issue: { id: "CHILD_ID" } },
            },
          }),
          stderr: "",
        });
      }
      if (cmdStr.includes("AddSubIssue")) {
        return Promise.resolve({
          code: 1,
          stdout: JSON.stringify({
            errors: [
              {
                message: "This issue already has 100 sub-issues, which is the maximum allowed.",
              },
            ],
          }),
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText() {
      return Promise.resolve("## What this builds\nBody text");
    },
  };

  const err = await assertRejects(
    () =>
      createIssueAndVerify(
        {
          repo: "JaMmusic",
          title: "T",
          bodyFile: "/b",
          parent: "WebJamApps/web-jam-tools#1355",
        },
        mockDeps,
        APPROVE_ALL,
      ),
    Error,
    "This issue already has 100 sub-issues, which is the maximum allowed.",
  );
  assertEquals(err.message.includes("Failed to attach parent sub-issue"), true);
});

Deno.test("epics case 16: create-issue --parent WebJamApps/web-jam-tools#<N> is refused before the issue is created when the parent lookup fails", async () => {
  const calls: string[] = [];
  const mockDeps: ExecDeps = {
    runCmd(cmd) {
      const cmdStr = cmd.join(" ");
      calls.push(cmdStr);
      if (cmdStr.includes("GetParentIssue")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ data: { repository: { issue: null } } }),
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText() {
      return Promise.resolve("## What this builds\nBody text");
    },
  };

  const err = await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", parent: "WebJamApps/web-jam-tools#999999" },
        mockDeps,
        APPROVE_ALL,
      ),
    Error,
    "WebJamApps/web-jam-tools#999999",
  );
  assertEquals(err.message.includes("not found"), true);
  assertEquals(calls.some((c) => c.includes("gh issue create")), false);

  // The lookup call itself failing refuses the same way.
  const failingCalls: string[] = [];
  const failingDeps: ExecDeps = {
    runCmd(cmd) {
      const cmdStr = cmd.join(" ");
      failingCalls.push(cmdStr);
      if (cmdStr.includes("GetParentIssue")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "HTTP 502: Bad Gateway" });
      }
      return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
    },
    readFileText: () => Promise.resolve("## What this builds\nBody text"),
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        { title: "T", bodyFile: "/b", parent: "WebJamApps/web-jam-tools#1355" },
        failingDeps,
        APPROVE_ALL,
      ),
    Error,
    "HTTP 502: Bad Gateway",
  );
  assertEquals(failingCalls.some((c) => c.includes("gh issue create")), false);
});

// --- Appendix D — "A step after the merge and its commands" (web-jam-tools#1724) ---

for (const c of STEP_AFTER_MERGE_CASES) {
  const type = c.isEpic ? "Epic" : "Task";
  const escalationReason = c.labels.includes("Opus") ? "Container epic" : undefined;
  Deno.test(`Appendix D step-after-merge (create-issue) ${c.name}`, async () => {
    const body = `## What this builds\n\nTask\n\n## Acceptance criteria\n\n- [ ] ${c.criterion}\n`;
    const { deps, calls } = recordingDeps(body);
    if (c.expectedError) {
      const error = await assertRejects(
        () =>
          createIssueAndVerify(
            {
              title: "Step after merge create-issue check",
              bodyFile: "/tmp/b.md",
              type,
              labels: c.labels,
              escalationReason,
            },
            deps,
            APPROVE_ALL,
          ),
        Error,
        c.expectedError,
      );
      assertStringIncludes(error.message, c.criterion);
      assertEquals(calls.length, 0);
    } else {
      const result = await createIssueAndVerify(
        {
          title: "Step after merge create-issue check",
          bodyFile: "/tmp/b.md",
          type,
          labels: c.labels,
          escalationReason,
          dryRun: true,
        },
        deps,
        APPROVE_ALL,
      );
      assertStringIncludes(result, "dry run: would create issue");
      assertEquals(calls.length, 0);
    }
  });
}

Deno.test("Appendix D step-after-merge (create-issue) case 24: unreadable body file is refused, naming the file", async () => {
  const calls: string[][] = [];
  const missingBodyPath = "/tmp/does-not-exist-step-after-merge-create-issue-24.md";
  const deps: ExecDeps = {
    runCmd(cmd: string[]) {
      calls.push(cmd);
      return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
    },
    readFileText: () => Promise.reject(new Deno.errors.NotFound("No such file or directory")),
  };
  const error = await assertRejects(
    () =>
      createIssueAndVerify(
        {
          title: "Unreadable body file check",
          bodyFile: missingBodyPath,
          type: "Task",
          labels: ["Terra"],
        },
        deps,
        APPROVE_ALL,
      ),
    Error,
    "cannot read body file",
  );
  assertStringIncludes(error.message, missingBodyPath);
  assertEquals(calls.length, 0);
});

// --- Appendix D — "Outcome wording in a criterion" (web-jam-tools#1775) ---

const READABLE_DESIGN_REF =
  "~/Dropbox/web-jam-llms/Operations/outcome-wording-fixture-design-2026-11-12.md";
const UNREADABLE_DESIGN_REF =
  "~/Dropbox/web-jam-llms/Operations/unreadable-outcome-wording-design-2026-11-12.md";

for (const c of OUTCOME_WORDING_CASES) {
  Deno.test(`Appendix D "Outcome wording in a criterion" (create-issue) ${c.name}`, async () => {
    const designSection = c.namesDesign === false
      ? ""
      : `\n## Design reference\n\n${
        c.unreadableDesign ? UNREADABLE_DESIGN_REF : READABLE_DESIGN_REF
      }\n`;
    const body =
      `## What this builds\n\nTask\n${designSection}\n## Acceptance criteria\n\n${c.criterion}\n`;
    const calls: string[][] = [];
    const deps: ExecDeps = {
      signing: { env: () => undefined },
      runCmd(cmd: string[]) {
        // The test-command check's read-only file reads are answered, not recorded: `calls`
        // holds every other gh call, which these tests assert never happens.
        const answer = repoFileAnswer(cmd);
        if (answer) return Promise.resolve(answer);
        calls.push(cmd);
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      },
      readFileText(filePath: string) {
        if (filePath.endsWith("unreadable-outcome-wording-design-2026-11-12.md")) {
          return Promise.reject(new Deno.errors.NotFound("No such file or directory"));
        }
        if (filePath.endsWith("outcome-wording-fixture-design-2026-11-12.md")) {
          return Promise.resolve(OUTCOME_WORDING_DESIGN_DOC);
        }
        return Promise.resolve(body);
      },
    };

    const type = c.isEpic ? "Epic" : "Task";
    const escalationReason = c.labels.includes("Opus") ? "Container epic" : undefined;

    if (c.unreadableDesign) {
      const error = await assertRejects(
        () =>
          createIssueAndVerify(
            {
              title: "Outcome wording create-issue check",
              bodyFile: "/tmp/b.md",
              type,
              labels: c.labels,
              escalationReason,
            },
            deps,
            APPROVE_ALL,
          ),
        Error,
        "cannot be read",
      );
      assertStringIncludes(error.message, "unreadable-outcome-wording-design-2026-11-12.md");
      assertEquals(calls.length, 0);
    } else if (c.expectedOutcomeWord) {
      const error = await assertRejects(
        () =>
          createIssueAndVerify(
            {
              title: "Outcome wording create-issue check",
              bodyFile: "/tmp/b.md",
              type,
              labels: c.labels,
              escalationReason,
            },
            deps,
            APPROVE_ALL,
          ),
        Error,
        "Refused to file issue",
      );
      assertStringIncludes(error.message, 'issue "Outcome wording create-issue check"');
      assertStringIncludes(error.message, c.criterion);
      assertStringIncludes(error.message, c.expectedOutcomeWord);
      assertEquals(calls.length, 0);
    } else {
      const result = await createIssueAndVerify(
        {
          title: "Outcome wording create-issue check",
          bodyFile: "/tmp/b.md",
          type,
          labels: c.labels,
          escalationReason,
          dryRun: true,
        },
        deps,
        APPROVE_ALL,
      );
      assertStringIncludes(result, "dry run: would create issue");
      assertEquals(calls.length, 0);
    }
  });
}

Deno.test('Issues filed from a design (create-issue): `- [ ] builds "Nope" as written` against a design without that heading is refused', async () => {
  const body =
    `## What this builds\n\nTask\n\n## Design reference\n\n${READABLE_DESIGN_REF}\n\n## Acceptance criteria\n\n- [ ] builds "Nope" as written\n`;
  const calls: string[][] = [];
  const deps: ExecDeps = {
    signing: { env: () => undefined },
    runCmd(cmd: string[]) {
      calls.push(cmd);
      return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
    },
    readFileText(filePath: string) {
      if (filePath.endsWith("outcome-wording-fixture-design-2026-11-12.md")) {
        return Promise.resolve(OUTCOME_WORDING_DESIGN_DOC);
      }
      return Promise.resolve(body);
    },
  };
  const error = await assertRejects(
    () =>
      createIssueAndVerify(
        {
          title: "Unknown heading create-issue check",
          bodyFile: "/tmp/b.md",
          type: "Task",
          labels: ["Sol"],
          dryRun: true,
        },
        deps,
        APPROVE_ALL,
      ),
    Error,
    "Refused to file issue",
  );
  assertStringIncludes(error.message, 'issue "Unknown heading create-issue check"');
  assertStringIncludes(error.message, '- [ ] builds "Nope" as written');
  assertStringIncludes(error.message, "Nope");
  assertEquals(calls.length, 0);
});

// --- "Test commands an issue names" (web-jam-tools#2001) ---

Deno.test("createIssueAndVerify refuses a web-jam-back issue that runs npx mocha, before the dry run (web-jam-tools#2001)", async () => {
  const body =
    "## What this builds\n\nChanges lib/x.\n\n## How to test locally\n\n1. `npx mocha test/a.spec.ts` passes.\n\n## Acceptance criteria\n\n- [ ] lib/x changes\n";
  const calls: string[][] = [];
  const deps: ExecDeps = {
    signing: { env: () => undefined },
    runCmd(cmd: string[]) {
      calls.push(cmd);
      return Promise.resolve(stubGh(appendixFiles())(cmd.slice(1)));
    },
    readFileText: () => Promise.resolve(body),
  };
  const error = await assertRejects(
    () =>
      createIssueAndVerify(
        {
          repo: "WebJamApps/web-jam-back",
          title: "probe: test command check",
          bodyFile: "/tmp/b.md",
          type: "Task",
          labels: ["Hydrogen"],
          author: "Claude Code — Claude Opus 5.5",
          dryRun: true,
        },
        deps,
        APPROVE_ALL,
      ),
    Error,
    "Refused to file issue",
  );
  for (const name of ["`npx mocha`", "web-jam-back", "`package-lock.json`"]) {
    assertStringIncludes(error.message, name);
  }
  assertEquals(calls.every((c) => c[1] === "api" && c[2].includes("/contents/")), true);
});

// --- "Manual Steps & Runbooks" Josh-body runbook HTML check (web-jam-tools#1565) ---

Deno.test("createIssueAndVerify enforces runbook HTML check for Josh-labeled bodies across all fixtures and outcomes (web-jam-tools#1565)", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "create-issue-runbook-html-" });
  try {
    const presentMd = `${tempDir}/present-runbook.md`;
    const presentHtml = `${tempDir}/present-runbook.html`;
    await Deno.writeTextFile(presentMd, "# Present\n");
    await Deno.writeTextFile(presentHtml, '<html lang="en" data-theme="dark"></html>');

    const missingMd = `${tempDir}/missing-runbook.md`;
    await Deno.writeTextFile(missingMd, "# Missing\n");

    const runWithBody = (
      body: string,
      labels: string[] = ["Josh"],
      statPath?: ExecDeps["statPath"],
    ) => {
      const calls: string[][] = [];
      const deps: ExecDeps = {
        signing: { env: () => undefined },
        approvalEnv: (k) => k === "HOME" ? tempDir : undefined,
        runCmd(cmd: string[]) {
          const fileAnswer = repoFileAnswer(cmd);
          if (fileAnswer) return Promise.resolve(fileAnswer);
          calls.push(cmd);
          return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
        },
        readFileText: () => Promise.resolve(body),
        statPath,
      };
      return {
        calls,
        run: () =>
          createIssueAndVerify(
            {
              title: "Manual verification: check runbook HTML",
              bodyFile: "/tmp/josh-body.md",
              type: "Task",
              labels,
              dryRun: true,
            },
            deps,
            APPROVE_ALL,
          ),
      };
    };

    // 1. Page present -> passes
    const presentCase = runWithBody(
      `## What this builds\n\nRunbook at \`${presentMd}\`.\n\n## Acceptance criteria\n\n- [ ] Josh confirms he ran it\n`,
    );
    const presentOut = await presentCase.run();
    assertStringIncludes(presentOut, "dry run: would create issue");
    assertEquals(presentCase.calls, []);

    // 2. Page missing -> refused naming the runbook, no gh calls
    const missingCase = runWithBody(
      `## What this builds\n\nRunbook at \`${missingMd}\`.\n\n## Acceptance criteria\n\n- [ ] Josh confirms he ran it\n`,
    );
    const missingErr = await assertRejects(missingCase.run, Error, "Refused to file issue");
    assertStringIncludes(missingErr.message, missingMd);
    assertStringIncludes(missingErr.message, "has no HTML page beside it");
    assertEquals(missingCase.calls, []);

    // 3. No runbook named -> passes
    const noneCase = runWithBody(
      "## What this builds\n\nManual walkthrough.\n\n## Acceptance criteria\n\n- [ ] Josh confirms he ran it\n",
    );
    assertStringIncludes(await noneCase.run(), "dry run: would create issue");

    // 4. .md path inside a fence -> passes
    const fencedCase = runWithBody(
      `## What this builds\n\nExample:\n\`\`\`sh\ncat ${missingMd}\n\`\`\`\n\n## Acceptance criteria\n\n- [ ] Josh confirms he ran it\n`,
    );
    assertStringIncludes(await fencedCase.run(), "dry run: would create issue");

    // 5. Outcome 3 (cannot be told) -> refuses fail-closed, no gh calls
    const unreadableCase = runWithBody(
      `## What this builds\n\nRunbook at \`${presentMd}\`.\n`,
      ["Josh"],
      () => Promise.reject(new Deno.errors.PermissionDenied("EACCES")),
    );
    const unreadableErr = await assertRejects(
      unreadableCase.run,
      Error,
      "cannot verify HTML page",
    );
    assertStringIncludes(unreadableErr.message, presentMd);
    assertEquals(unreadableCase.calls, []);

    // 6. Non-Josh agent issue (authoring the runbook before .html exists) -> passes
    const agentCase = runWithBody(
      `## What this builds\n\nAuthor \`${missingMd}\`.\n\n## Files changed\n\n- docs/x.md\n\n## Acceptance criteria\n\n- [ ] \`deno task test\` passes\n`,
      ["Hydrogen"],
    );
    assertStringIncludes(await agentCase.run(), "dry run: would create issue");

    // 7. Anchored runbook path with missing .html -> refused (must not bypass via #anchor)
    const anchoredMissingCase = runWithBody(
      `## What this builds\n\nRunbook at \`${missingMd}#step-3\`.\n`,
    );
    const anchoredMissingErr = await assertRejects(
      anchoredMissingCase.run,
      Error,
      "has no HTML page beside it",
    );
    assertStringIncludes(anchoredMissingErr.message, "missing-runbook.html");

    // 8. Percent-decoded file:// path with .html present -> passes
    const spacedDir = `${tempDir}/My Ops`;
    await Deno.mkdir(spacedDir);
    await Deno.writeTextFile(
      `${spacedDir}/spaced-runbook.html`,
      '<html lang="en" data-theme="dark"></html>',
    );
    const encodedUriCase = runWithBody(
      `## What this builds\n\nRunbook at \`file://${tempDir}/My%20Ops/spaced-runbook.md#step-1\`.\n`,
    );
    assertStringIncludes(await encodedUriCase.run(), "dry run: would create issue");

    // 9. Bare/relative runbook name without a full path -> refused ("cannot be told")
    const bareNameCase = runWithBody(
      "## Acceptance criteria\n\n- [ ] Josh has run every step in `x-runbook.md`\n",
    );
    const bareErr = await assertRejects(bareNameCase.run, Error, "not a full path");
    assertStringIncludes(bareErr.message, "x-runbook.md");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

// --- "Paired Josh issues and the runbook HTML page check" (web-jam-tools#2095) ---

Deno.test("createIssueAndVerify reads --blocked-by blockers for a missing runbook HTML page and fails closed (web-jam-tools#2095)", async () => {
  const FIN = "/home/joshua/Dropbox/web-jam-llms/financial";
  const LLC_MD = `${FIN}/llc-income-for-penalty-check-runbook.md`;
  const LLC_HTML = `${FIN}/llc-income-for-penalty-check-runbook.html`;
  const LINT_LLC = `\`deno task design:lint-runbook ${LLC_MD}\``;
  const VIEW_2093 = [
    "gh",
    "issue",
    "view",
    "2093",
    "--repo",
    "WebJamApps/web-jam-tools",
    "--json",
    "state,body",
  ];
  type View = { code: number; stdout: string; stderr: string };
  const open2093 = (body: string): View => ({
    code: 0,
    stdout: JSON.stringify({ state: "OPEN", body }),
    stderr: "",
  });

  const run = (opts: {
    body: string;
    blockedBy?: string[];
    files?: string[];
    dirs?: string[];
    denied?: string[];
    view2093?: View;
  }) => {
    const views: string[][] = [];
    const deps: ExecDeps = {
      signing: { env: () => undefined },
      approvalEnv: (k) => k === "HOME" ? "/home/joshua" : undefined,
      runCmd(cmd: string[]) {
        const fileAnswer = repoFileAnswer(cmd);
        if (fileAnswer) return Promise.resolve(fileAnswer);
        if (cmd[1] === "issue" && cmd[2] === "view") {
          views.push(cmd);
          assertEquals(cmd, VIEW_2093);
          return Promise.resolve(opts.view2093 ?? { code: 1, stdout: "", stderr: "no stub" });
        }
        return Promise.resolve({ code: 0, stdout: "[]", stderr: "" });
      },
      readFileText: () => Promise.resolve(opts.body),
      statPath: (p) => {
        if (opts.files?.includes(p)) return Promise.resolve({ isFile: true });
        if (opts.dirs?.includes(p)) return Promise.resolve({ isFile: false });
        if (opts.denied?.includes(p)) {
          return Promise.reject(new Deno.errors.PermissionDenied("EACCES"));
        }
        return Promise.reject(new Deno.errors.NotFound(p));
      },
    };
    return {
      views,
      run: () =>
        createIssueAndVerify(
          {
            title: "Manual step: run the LLC income runbook",
            bodyFile: "/tmp/josh-body.md",
            type: "Task",
            labels: ["Josh"],
            blockedBy: opts.blockedBy,
            dryRun: true,
          },
          deps,
          APPROVE_ALL,
        ),
    };
  };
  const joshBody = (...paths: string[]) =>
    `## What this builds\n\nRun ${
      paths.map((p) => `\`${p}\``).join(" and ")
    }.\n\n## Acceptance criteria\n\n- [ ] Josh confirms he ran it\n`;
  const passes = async (c: ReturnType<typeof run>) =>
    assertStringIncludes(await c.run(), "dry run: would create issue");
  const refuses = async (c: ReturnType<typeof run>, ...fragments: string[]) => {
    const err = await assertRejects(c.run, Error, "Refused to file issue");
    for (const f of fragments) assertStringIncludes(err.message, f);
  };

  // .html exists, no --blocked-by -> pass with no blocker lookup
  const present = run({
    body: joshBody(`${FIN}/tax-return-figures-runbook.md`),
    files: [`${FIN}/tax-return-figures-runbook.html`],
  });
  await passes(present);
  assertEquals(present.views, []);

  // OPEN 2093 runs design:lint-runbook on the exact path -> pass
  const inline = run({ body: joshBody(LLC_MD), blockedBy: ["2093"], view2093: open2093(LINT_LLC) });
  await passes(inline);
  assertEquals(inline.views.length, 1);

  // Fenced block with ~ -> pass (normalized path matches)
  await passes(run({
    body: joshBody(LLC_MD),
    blockedBy: ["2093"],
    view2093: open2093(
      "```sh\ndeno task design:lint-runbook ~/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md\n```",
    ),
  }));

  // Body names ~ path; blocker uses a leading flag, --runbook and $HOME -> pass
  await passes(run({
    body: joshBody("~/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md"),
    blockedBy: ["2093"],
    view2093: open2093(
      '`deno task design:lint-runbook --strict --runbook "$HOME/Dropbox/web-jam-llms/financial/llc-income-for-penalty-check-runbook.md"`',
    ),
  }));

  // a.html exists; b.html NotFound and OPEN 2093 renders b -> pass
  await passes(run({
    body: joshBody(`${FIN}/a-runbook.md`, `${FIN}/b-runbook.md`),
    blockedBy: ["2093"],
    files: [`${FIN}/a-runbook.html`],
    view2093: open2093(`\`deno task design:lint-runbook ${FIN}/b-runbook.md\``),
  }));

  // No --blocked-by, .html NotFound -> refused, no blocker lookup
  const unblocked = run({ body: joshBody(LLC_MD) });
  await refuses(unblocked, "llc-income-for-penalty-check-runbook.md", LLC_HTML);
  assertEquals(unblocked.views, []);

  // CLOSED 2093 -> refused
  await refuses(
    run({
      body: joshBody(LLC_MD),
      blockedBy: ["2093"],
      view2093: {
        code: 0,
        stdout: JSON.stringify({ state: "CLOSED", body: LINT_LLC }),
        stderr: "",
      },
    }),
    "llc-income-for-penalty-check-runbook.md",
  );

  // OPEN 2093 mentions the path only in prose -> refused
  await refuses(
    run({
      body: joshBody(LLC_MD),
      blockedBy: ["2093"],
      view2093: open2093(`Writes \`${LLC_MD}\`.`),
    }),
    "no open blocked_by blocker",
  );

  // OPEN 2093 renders a different runbook -> refused
  await refuses(
    run({
      body: joshBody(LLC_MD),
      blockedBy: ["2093"],
      view2093: open2093(`\`deno task design:lint-runbook ${FIN}/other-runbook.md\``),
    }),
    "llc-income-for-penalty-check-runbook.md",
  );

  // Both .html NotFound; OPEN 2093 renders only a -> refused naming b
  await refuses(
    run({
      body: joshBody(`${FIN}/a-runbook.md`, `${FIN}/b-runbook.md`),
      blockedBy: ["2093"],
      view2093: open2093(`\`deno task design:lint-runbook ${FIN}/a-runbook.md\``),
    }),
    "b-runbook.md",
  );

  // gh issue view 2093 exits 1, or prints invalid JSON -> refused (fail closed), naming 2093
  await refuses(
    run({
      body: joshBody(LLC_MD),
      blockedBy: ["2093"],
      view2093: { code: 1, stdout: "", stderr: "HTTP 401" },
    }),
    "WebJamApps/web-jam-tools#2093",
    "cannot be read",
  );
  await refuses(
    run({
      body: joshBody(LLC_MD),
      blockedBy: ["2093"],
      view2093: { code: 0, stdout: "{not json", stderr: "" },
    }),
    "WebJamApps/web-jam-tools#2093",
    "invalid JSON",
  );

  // .html is a directory, or stat throws PermissionDenied -> refused; never defers to the blocker
  const dir = run({
    body: joshBody(LLC_MD),
    blockedBy: ["2093"],
    dirs: [LLC_HTML],
    view2093: open2093(LINT_LLC),
  });
  await refuses(dir, "not a regular file");
  assertEquals(dir.views, []);
  const denied = run({
    body: joshBody(LLC_MD),
    blockedBy: ["2093"],
    denied: [LLC_HTML],
    view2093: open2093(LINT_LLC),
  });
  await refuses(denied, "cannot verify HTML page");
  assertEquals(denied.views, []);

  // Bare runbook name -> refused even though OPEN 2093 renders the full path
  await refuses(
    run({
      body: joshBody("llc-income-for-penalty-check-runbook.md"),
      blockedBy: ["2093"],
      view2093: open2093(LINT_LLC),
    }),
    "not a full path",
  );
});

// edit_issue.test.ts — web-jam-tools#685

import { assertEquals, assertStringIncludes } from "@std/assert";
import { appendixFiles, stubGh } from "./support/test_commands_fixture.ts";
import {
  addSubIssueMutation,
  PRIORITY_FIELD_ID,
  PRIORITY_FIELD_NODE_ID,
  PRIORITY_MAP,
  removeSubIssueMutation,
} from "../src/create-issue/lib.ts";
import { LUNA_SIGNATURE, withSigningFixture } from "./support/codex_signing_fixture.ts";
import { AGY_IDENTITIES, withAgySigningFixture } from "./support/agy_signing_fixture.ts";

for (const identity of AGY_IDENTITIES) {
  Deno.test(`agy body replacement signs as ${identity.conversationId}`, () =>
    withAgySigningFixture(async (signing) => {
      const { deps, calls } = footerDeps("Content\n🤖 Authored by agy — Gemini Flash\n");
      deps.signing = signing;
      assertEquals(
        await run([...BASE, "--author", "agy — Gemini Flash", "--body-file", "/tmp/b.md"], deps),
        0,
      );
      const edit = calls.find((cmd) => cmd[0] === "gh")!;
      assertEquals(
        edit[edit.indexOf("--body") + 1].trimEnd().endsWith(`🤖 Authored by ${identity.author}`),
        true,
      );
    }, identity));
}

Deno.test("agy body replacement missing record refuses before any subprocess call", () =>
  withAgySigningFixture(async (signing, _env, recordPath) => {
    const { deps, calls } = footerDeps("Content");
    deps.signing = signing;
    await Deno.remove(recordPath);
    assertEquals(
      await run([...BASE, "--author", "agy — Gemini Flash", "--body-file", "/tmp/b.md"], deps),
      1,
    );
    assertEquals(calls, []);
  }));
import { csvLabelNames, type Deps, findBodyFlags, run } from "../scripts/edit-issue.ts";
import { variedFakeBody } from "./support/varied_fake_value.ts";
import { DESIGN_EDIT_CASES } from "./support/design_body_cases.ts";

for (
  const row of [...DESIGN_EDIT_CASES, {
    name: "unreadable current body",
    old: null,
    body: "replacement",
    refused: true,
  }]
) {
  Deno.test(`edit-issue one design: ${row.name}`, async () => {
    const calls: string[][] = [];
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const deps: Deps = {
        signing: { env: () => undefined },
        readFileText: () => Promise.resolve(row.body),
        probeScriptPath: "/fake/probe",
        sleep: () => Promise.resolve(),
        runCmd: (cmd) => {
          calls.push(cmd);
          if (cmd[0] === "/fake/probe") return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          if (cmd[2] === "view") {
            return Promise.resolve({
              code: row.old === null ? 1 : 0,
              stdout: JSON.stringify({ body: row.old }),
              stderr: "unreadable",
            });
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      };
      assertEquals(
        await run([...BASE, "--author", "Claude Code — Opus", "--body-file", "/body.md"], deps),
        row.refused ? 1 : 0,
      );
      assertEquals(calls.filter((cmd) => cmd[2] === "edit").length, row.refused ? 0 : 1);
      assertEquals(calls.some((cmd) => cmd[2] === "view"), true);

      if (row.refused) {
        const errorText = errors.join("\n");
        if (row.name === "unreadable current body") {
          assertStringIncludes(errorText, "could not read the current issue body");
        } else if (row.name === "two to three") {
          assertStringIncludes(errorText, "more than one design document");
          assertStringIncludes(errorText, "promote-gigs-design");
          assertStringIncludes(errorText, "nodejs-deno-upgrades-design");
          assertStringIncludes(errorText, "hooks-design");
        } else if (row.name === "one to two") {
          assertStringIncludes(errorText, "more than one design document");
          assertStringIncludes(errorText, "promote-gigs-design");
          assertStringIncludes(errorText, "nodejs-deno-upgrades-design");
        }
      }
    } finally {
      console.error = origError;
    }
  });
}

// The original native-field tests isolate mutation and bounded read-back calls.
// Supply an otherwise unrelated graph whose values follow those reads.
function flatFacts(inner: Deps["runCmd"], existingParent: string | null = null): Deps["runCmd"] {
  let fields: unknown = [];
  let type: unknown = null;
  let parent = existingParent;
  return async (cmd) => {
    if (cmd.includes("--slurp")) return { code: 0, stdout: "[[]]", stderr: "" };
    if (cmd.at(-1)?.startsWith("{number,repository_url")) {
      const [, owner, repo, , n] = cmd[2].split("/");
      const stdout = JSON.stringify({
        number: Number(n),
        repository_url: `https://api.github.com/repos/${owner}/${repo}`,
        state: "open",
        labels: [],
        type,
        issue_field_values: fields,
        parent_issue_url: n === "10" ? parent : null,
      });
      return { code: 0, stdout, stderr: "" };
    }
    const result = await inner(cmd);
    if (result.code === 0) {
      if (cmd.at(-1) === ".issue_field_values") fields = JSON.parse(result.stdout);
      if (cmd.at(-1) === ".type") type = JSON.parse(result.stdout);
      if (cmd.at(-1) === ".parent_issue_url | tojson") parent = JSON.parse(result.stdout);
    }
    return result;
  };
}

function fakeDeps(overrides: Partial<Deps> = {}, parent?: string | null): Deps {
  const inner = overrides.runCmd ?? (() => Promise.resolve({ code: 0, stdout: "", stderr: "" }));
  return {
    signing: { env: () => undefined },
    readFileText: () => Promise.resolve("some body text"),
    sleep: () => Promise.resolve(),
    ...overrides,
    runCmd: flatFacts((cmd) =>
      cmd[0] === "gh" && cmd[2] === "view"
        ? Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ body: "Existing body" }),
          stderr: "",
        })
        : inner(cmd), parent),
  };
}

Deno.test("edit-issue: missing required args prints usage and exits 1", async () => {
  const code = await run(["--repo", "WebJamApps/web-jam-tools", "--issue", "685"], fakeDeps());
  assertEquals(code, 1);
});

Deno.test("edit-issue: a label edit with no body passes through untouched", async () => {
  let seenArgs: string[] = [];
  const code = await run(
    ["--repo", "WebJamApps/web-jam-tools", "--issue", "685", "--remove-label", "bug"],
    fakeDeps({
      runCmd: (cmd) => {
        seenArgs = cmd;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(seenArgs, [
    "gh",
    "issue",
    "edit",
    "685",
    "--repo",
    "WebJamApps/web-jam-tools",
    "--remove-label",
    "bug",
  ]);
});

Deno.test("edit-issue: an inline --body value is REFUSED when empty", async () => {
  const code = await run(
    ["--repo", "WebJamApps/web-jam-tools", "--issue", "685", "--body", ""],
    fakeDeps(),
  );
  assertEquals(code, 1);
});

Deno.test("edit-issue: a --body-file pointing at an empty file is REFUSED", async () => {
  const code = await run(
    ["--repo", "WebJamApps/web-jam-tools", "--issue", "685", "--body-file", "/tmp/empty.md"],
    fakeDeps({ readFileText: () => Promise.resolve("") }),
  );
  assertEquals(code, 1);
});

Deno.test("edit-issue: a credential-shaped literal in any argument value is REFUSED", async () => {
  const fake = "AIza" + variedFakeBody(35, 70);
  const code = await run(
    ["--repo", "WebJamApps/web-jam-tools", "--issue", "685", "--title", `leak ${fake}`],
    fakeDeps(),
  );
  assertEquals(code, 1);
});

Deno.test("edit-issue: --dry-run resolves without editing", async () => {
  let called = false;
  const code = await run(
    ["--repo", "WebJamApps/web-jam-tools", "--issue", "685", "--add-label", "Sonnet", "--dry-run"],
    fakeDeps({
      runCmd: () => {
        called = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(called, false);
});

Deno.test("edit-issue: builds gh argv with bare issue id and --repo flag (regression web-jam-tools#781)", async () => {
  let seenEditArgs: string[] = [];
  const code = await run(
    ["--repo", "WebJamApps/web-jam-tools", "--issue", "685", "--add-label", "Sonnet"],
    fakeDeps({
      runCmd: (cmd) => {
        seenEditArgs = cmd;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(seenEditArgs, [
    "gh",
    "issue",
    "edit",
    "685",
    "--repo",
    "WebJamApps/web-jam-tools",
    "--add-label",
    "Sonnet",
  ]);
});

// --- Authored-by footer (web-jam-tools#1205) ---

const BASE = ["--repo", "WebJamApps/web-jam-tools", "--issue", "685"];

Deno.test("signing edit l: dry run prints the looked-up Luna footer", () =>
  withSigningFixture(async (signing) => {
    const { deps, calls } = footerDeps("## Body\nContent");
    deps.signing = signing;
    const output: string[] = [];
    const log = console.log;
    console.log = (...values: unknown[]) => output.push(values.join(" "));
    try {
      assertEquals(
        await run([
          ...BASE,
          "--author",
          "Codex — GPT-6.2 Sol",
          "--body-file",
          "/tmp/b.md",
          "--dry-run",
        ], deps),
        0,
      );
    } finally {
      console.log = log;
    }
    assertEquals(output.join("\n").includes(`🤖 Authored by ${LUNA_SIGNATURE}`), true);
    assertEquals(output.join("\n").includes("🤖 Authored by Codex — GPT-6.2 Sol"), false);
    assertEquals(calls.some((cmd) => cmd[0] === "gh"), false);
  }));
const PROBE = "/fake/create-draft-pr.sh";

/** Deps whose roster probe returns `probe`; every other command is recorded in `calls`. */
function footerDeps(
  fileBody: string,
  probe: { code: number; stderr: string } | "throw" = { code: 0, stderr: "" },
): { deps: Deps; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    deps: fakeDeps({
      probeScriptPath: PROBE,
      readFileText: () => Promise.resolve(fileBody),
      runCmd: (cmd) => {
        if (cmd[0] === PROBE) {
          calls.push(cmd);
          if (probe === "throw") return Promise.reject(new Error("spawn ENOENT"));
          return Promise.resolve({ code: probe.code, stdout: "", stderr: probe.stderr });
        }
        calls.push(cmd);
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  };
}

Deno.test("edit-issue --body-file: replaces an earlier footer with exactly one naming --author, and does not pass --author to gh", async () => {
  const { deps, calls } = footerDeps("## Body\n\n🤖 Authored by agy — Gemini Flash\n");
  const code = await run(
    [...BASE, "--author", "Claude Code — Opus", "--body-file", "/tmp/b.md"],
    deps,
  );
  assertEquals(code, 0);
  const gh = calls.find((c) => c[0] === "gh")!;
  assertEquals(gh.includes("--author"), false);
  assertEquals(gh.includes("Claude Code — Opus"), false);
  const body = gh[gh.indexOf("--body") + 1];
  assertEquals(body.split("🤖 Authored by").length - 1, 1);
  assertEquals(body.trimEnd().endsWith("🤖 Authored by Claude Code — Opus"), true);
  assertEquals(gh.includes("--body-file"), false);
});

Deno.test("edit-issue --body: writes the footer onto an inline body", async () => {
  const { deps, calls } = footerDeps("");
  const code = await run(
    [...BASE, "--body", "Inline text", "--author", "Claude Code — Opus"],
    deps,
  );
  assertEquals(code, 0);
  const gh = calls.find((c) => c[0] === "gh")!;
  assertEquals(gh[gh.indexOf("--body") + 1], "Inline text\n\n🤖 Authored by Claude Code — Opus\n");
});

Deno.test("edit-issue: a body replacement with no --author is refused and edits nothing", async () => {
  const { deps, calls } = footerDeps("Body", {
    code: 1,
    stderr: "ERROR: --author '' does not name a model on the roster",
  });
  const code = await run([...BASE, "--body-file", "/tmp/b.md"], deps);
  assertEquals(code, 1);
  assertEquals(calls.filter((c) => c[0] === "gh").length, 0);
});

Deno.test("edit-issue: a body replacement with an author not on the roster is refused and edits nothing", async () => {
  const { deps, calls } = footerDeps("Body", {
    code: 1,
    stderr: "ERROR: --author 'Codex — GPT-6' does not name a model on the roster",
  });
  const code = await run([...BASE, "--author", "Codex — GPT-6", "--body", "x"], deps);
  assertEquals(code, 1);
  assertEquals(calls.filter((c) => c[0] === "gh").length, 0);
});

Deno.test("edit-issue: when the probe cannot run, the body edit is refused with the could-not-run message", async () => {
  const errors: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => errors.push(a.join(" "));
  try {
    for (const probe of ["throw", { code: 127, stderr: "not found" }] as const) {
      const { deps, calls } = footerDeps("Body", probe);
      const code = await run([...BASE, "--author", "Claude Code — Opus", "--body", "x"], deps);
      assertEquals(code, 1);
      assertEquals(calls.filter((c) => c[0] === "gh").length, 0);
    }
  } finally {
    console.error = orig;
  }
  assertEquals(errors.length, 2);
  for (const e of errors) assertEquals(e.includes("roster check could not run"), true);
});

Deno.test("edit-issue --add-label with no body flag and no --author succeeds and runs no roster probe", async () => {
  const { deps, calls } = footerDeps("Body");
  const code = await run([...BASE, "--add-label", "Haiku"], deps);
  assertEquals(code, 0);
  assertEquals(calls.filter((c) => c[0] === PROBE).length, 0);
});

// Every form the underlying gh command accepts for a body flag (web-jam-tools#1205).
const TEXT_FORMS: string[][] = [
  ["--body", "Inline text"],
  ["--body=Inline text"],
  ["-b", "Inline text"],
  ["-b=Inline text"],
  ["-bInline text"],
];
const FILE_FORMS: string[][] = [
  ["--body-file", "/tmp/b.md"],
  ["--body-file=/tmp/b.md"],
  ["-F", "/tmp/b.md"],
  ["-F=/tmp/b.md"],
  ["-F/tmp/b.md"],
];

for (const form of TEXT_FORMS) {
  Deno.test(`edit-issue ${form.join(" ")}: the body is roster-checked, gains the footer and reaches gh as --body`, async () => {
    const { deps, calls } = footerDeps("");
    const code = await run([...BASE, ...form, "--author", "Claude Code — Opus"], deps);
    assertEquals(code, 0);
    assertEquals(calls.filter((c) => c[0] === PROBE).length, 1);
    const gh = calls.find((c) => c[0] === "gh")!;
    assertEquals(gh.slice(-2), ["--body", "Inline text\n\n🤖 Authored by Claude Code — Opus\n"]);
    assertEquals(gh.filter((a) => a.startsWith("-b") || a.startsWith("--body=")), []);
  });
}

for (const form of FILE_FORMS) {
  Deno.test(`edit-issue ${form.join(" ")}: the file body is roster-checked, gains the footer and reaches gh as --body`, async () => {
    const { deps, calls } = footerDeps("## Body\n\n🤖 Authored by agy — Gemini Flash\n");
    const code = await run([...BASE, "--author", "Claude Code — Opus", ...form], deps);
    assertEquals(code, 0);
    assertEquals(calls.filter((c) => c[0] === PROBE).length, 1);
    const gh = calls.find((c) => c[0] === "gh")!;
    assertEquals(gh.slice(-2), ["--body", "## Body\n\n🤖 Authored by Claude Code — Opus\n"]);
    assertEquals(gh.filter((a) => a.startsWith("-F") || a.startsWith("--body-file")), []);
  });
}

for (const form of [...TEXT_FORMS, ...FILE_FORMS]) {
  Deno.test(`edit-issue ${form.join(" ")} with no --author is refused and edits nothing`, async () => {
    const { deps, calls } = footerDeps("Body", {
      code: 1,
      stderr: "ERROR: --author '' does not name a model on the roster",
    });
    const code = await run([...BASE, ...form], deps);
    assertEquals(code, 1);
    assertEquals(calls.filter((c) => c[0] === "gh").length, 0);
  });
}

Deno.test("edit-issue: a body given twice is refused before any probe or edit", async () => {
  for (
    const twice of [
      ["--body", "one", "-b", "two"],
      ["--body=one", "--body-file", "/tmp/b.md"],
      ["-F", "/tmp/b.md", "-F/tmp/c.md"],
    ]
  ) {
    const { deps, calls } = footerDeps("Body");
    const code = await run([...BASE, "--author", "Claude Code — Opus", ...twice], deps);
    assertEquals(code, 1);
    assertEquals(calls.length, 0);
  }
});

Deno.test("edit-issue: a body flag given last with no value is refused and edits nothing", async () => {
  for (const flag of ["--body", "-b", "--body-file", "-F"]) {
    const { deps, calls } = footerDeps("Body");
    const code = await run([...BASE, "--author", "Claude Code — Opus", flag], deps);
    assertEquals(code, 1);
    assertEquals(calls.length, 0);
  }
});

Deno.test("findBodyFlags: the value after a spaced flag is never read as a second flag", () => {
  assertEquals(findBodyFlags(["--body", "-b"]), [{ kind: "text", index: 0, span: 2, value: "-b" }]);
  assertEquals(findBodyFlags(["--add-label", "Haiku", "-F", "--body=x"]), [
    { kind: "file", index: 2, span: 2, value: "--body=x" },
  ]);
  assertEquals(findBodyFlags(["--add-label", "Haiku", "--title", "T"]), []);
});

/** Fake gh endpoints; unexpected calls fail instead of silently succeeding. */
function priorityDeps(level: string, override: Partial<Deps> = {}) {
  const calls: string[][] = [];
  const deps = fakeDeps({
    runCmd: (cmd) => {
      calls.push(cmd);
      let stdout: string;
      if (cmd[1] === "issue" && cmd[2] === "edit") stdout = "edited";
      else if (cmd.at(-1) === ".node_id") stdout = "I_test12\n";
      else if (cmd[2] === "graphql") {
        stdout = JSON.stringify({ data: { updateIssueFieldValue: { clientMutationId: null } } });
      } else if (cmd.at(-1) === ".issue_field_values") {
        stdout = JSON.stringify([
          { issue_field_name: "Other field", single_select_option: { name: "Urgent" } },
          { issue_field_id: PRIORITY_FIELD_ID, single_select_option: { name: level } },
        ]);
      } else throw new Error(`Unexpected command: ${cmd.join(" ")}`);
      return Promise.resolve({ code: 0, stdout, stderr: "" });
    },
    ...override,
  });
  return { calls, deps };
}

async function capturedRun(args: string[], deps: Deps) {
  const logs: string[] = [];
  const errors: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...values: unknown[]) => logs.push(values.join(" "));
  console.error = (...values: unknown[]) => errors.push(values.join(" "));
  try {
    return { code: await run(args, deps), logs, errors };
  } finally {
    console.log = log;
    console.error = error;
  }
}

const PRIORITY_BASE = ["--repo", "WebJamApps/web-jam-tools", "--issue", "12"];
const PRIORITY_ENDPOINT = "repos/WebJamApps/web-jam-tools/issues/12";

Deno.test("edit-issue: the registered task sets and verifies Priority with a stub gh", async () => {
  const dir = await Deno.makeTempDir({ prefix: "edit-issue-priority-" });
  try {
    await Deno.writeTextFile(
      `${dir}/gh`,
      [
        "#!/bin/sh",
        'case "$*" in',
        '  *"--slurp") echo "[[]]"; exit ;;',
        '  *"{number,repository_url"*)',
        '    fields="[]"',
        '    if grep -q "api graphql" "$EDIT_ISSUE_CALLS" 2>/dev/null; then fields=\'[{"issue_field_name":"Priority","single_select_option":{"name":"High"}}]\'; fi',
        '    printf \'{"number":12,"repository_url":"https://api.github.com/repos/WebJamApps/web-jam-tools","state":"open","type":null,"labels":[],"parent_issue_url":null,"issue_field_values":%s}\\n\' "$fields"; exit ;;',
        "esac",
        'printf "%s\\n" "$1 $2" >> "$EDIT_ISSUE_CALLS"',
        'case "$*" in',
        '  *".node_id") printf "%s\\n" "I_test12" ;;',
        '  *".issue_field_values") printf \'[{"issue_field_name":"Priority","single_select_option":{"name":"%s"}}]\\n\' "$EDIT_ISSUE_LEVEL" ;;',
        '  "api graphql "*) printf \'%s\\n\' \'{"data":{"updateIssueFieldValue":{"clientMutationId":null}}}\' ;;',
        "  *) exit 2 ;;",
        "esac",
      ].join("\n") + "\n",
    );
    await Deno.chmod(`${dir}/gh`, 0o755);
    const callsPath = `${dir}/calls-High`;
    const result = await new Deno.Command(Deno.execPath(), {
      args: ["task", "edit-issue", ...PRIORITY_BASE, "--priority", "High"],
      env: {
        PATH: `${dir}:${Deno.env.get("PATH") ?? ""}`,
        EDIT_ISSUE_CALLS: callsPath,
        EDIT_ISSUE_LEVEL: "High",
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stdout = new TextDecoder().decode(result.stdout);
    const stderr = new TextDecoder().decode(result.stderr);
    assertEquals(result.code, 0, stderr);
    assertEquals((await Deno.readTextFile(callsPath)).trim().split("\n"), [
      `api ${PRIORITY_ENDPOINT}`,
      "api graphql",
      `api ${PRIORITY_ENDPOINT}`,
    ]);
    assertStringIncludes(stdout, "read-back verified");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("edit-issue: refuses duplicate Priority flags before any call", async () => {
  const { calls, deps } = priorityDeps("High");
  for (const values of [["Critical", "High"], ["High", "Low"]]) {
    assertEquals(
      (await capturedRun([
        ...PRIORITY_BASE,
        "--priority",
        values[0],
        `--priority=${values[1]}`,
      ], deps)).code,
      1,
    );
  }
  assertEquals(calls, []);
});

Deno.test("edit-issue: a literal --priority body value still passes through with its footer", async () => {
  for (const body of ["--priority", "--priority=High"]) {
    const { calls, deps } = footerDeps("");
    const result = await capturedRun(
      [...BASE, "--author", "Claude Code — Opus", "--body", body],
      deps,
    );
    assertEquals(result.code, 0);
    const gh = calls.find((cmd) => cmd[0] === "gh")!;
    assertEquals(gh[gh.indexOf("--body") + 1], `${body}\n\n🤖 Authored by Claude Code — Opus\n`);
    assertEquals(calls.filter((cmd) => cmd[1] === "api"), []);
  }
});

Deno.test("edit-issue: combining a body replacement and Priority retains the editing author footer", async () => {
  const { calls, deps } = priorityDeps("High");
  const runner = deps.runCmd;
  deps.probeScriptPath = PROBE;
  deps.runCmd = (cmd) =>
    cmd[0] === PROBE ? Promise.resolve({ code: 0, stdout: "", stderr: "" }) : runner(cmd);
  const result = await capturedRun([
    ...PRIORITY_BASE,
    "--body",
    "Replacement",
    "--author",
    "Claude Code — Opus",
    "--priority",
    "High",
  ], deps);
  assertEquals(result.code, 0);
  assertEquals(
    calls[0][calls[0].indexOf("--body") + 1],
    "Replacement\n\n🤖 Authored by Claude Code — Opus\n",
  );
  assertEquals(calls.length, 4);
});

Deno.test("edit-issue: a missing or unreadable node ID stops before the Priority mutation", async () => {
  for (const node of ["", "null", 'unsafe"node', "failure", "throw"]) {
    const calls: string[][] = [];
    const deps = fakeDeps({
      runCmd: (cmd) => {
        calls.push(cmd);
        if (node === "throw") return Promise.reject(new Error("gh unavailable"));
        return Promise.resolve({
          code: node === "failure" ? 1 : 0,
          stdout: node,
          stderr: "denied",
        });
      },
    });
    const result = await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps);
    assertEquals(result.code, 1);
    assertEquals(calls.length, 1);
    assertStringIncludes(result.errors.join("\n"), "Priority High for WebJamApps/web-jam-tools#12");
  }
});

Deno.test("edit-issue: invalid or absent mutation responses and thrown field calls fail closed", async () => {
  for (
    const response of [
      "invalid JSON",
      "null",
      "{}",
      '{"data":{"updateIssueFieldValue":null}}',
      "throw",
    ]
  ) {
    const { deps } = priorityDeps("High");
    const runner = deps.runCmd;
    deps.runCmd = (cmd) => {
      if (cmd[2] !== "graphql") return runner(cmd);
      if (response === "throw") return Promise.reject(new Error("gh unavailable"));
      return Promise.resolve({ code: 0, stdout: response, stderr: "" });
    };
    const result = await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps);
    assertEquals(result.code, 1);
    assertEquals(result.logs, []);
  }
});

Deno.test("edit-issue: transient Priority failures retry and verify the native field by name", async () => {
  const { calls, deps } = priorityDeps("High");
  const runner = deps.runCmd;
  let attempts = 0;
  deps.runCmd = flatFacts((cmd) => {
    if (cmd[2] === "graphql" && ++attempts === 1) {
      return Promise.resolve({ code: 1, stdout: "", stderr: "i/o timeout" });
    }
    if (cmd.at(-1) === ".issue_field_values") {
      return Promise.resolve({
        code: 0,
        stdout: '[{"issue_field_name":"Priority","single_select_option":{"name":"High"}}]',
        stderr: "",
      });
    }
    return runner(cmd);
  });
  assertEquals((await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps)).code, 0);
  assertEquals(attempts, 2);
  assertEquals(calls.length, 2);
});

for (const level of ["Urgent", "High", "Medium", "Low"]) {
  Deno.test(`edit-issue: sets and verifies native Priority ${level}`, async () => {
    const { calls, deps } = priorityDeps(level);
    const result = await capturedRun([...PRIORITY_BASE, "--priority", level], deps);
    assertEquals(result.code, 0);
    assertEquals(calls.length, 3);
    assertEquals(calls[0], ["gh", "api", PRIORITY_ENDPOINT, "--jq", ".node_id"]);
    assertEquals(calls[1].slice(0, 4), ["gh", "api", "graphql", "-f"]);
    assertStringIncludes(calls[1][4], "updateIssueFieldValue");
    assertStringIncludes(calls[1][4], 'issueId: "I_test12"');
    assertStringIncludes(calls[1][4], `fieldId: "${PRIORITY_FIELD_NODE_ID}"`);
    assertStringIncludes(
      calls[1][4],
      `singleSelectOptionId: "${PRIORITY_MAP[level.toLowerCase()].node_id}"`,
    );
    assertEquals(calls[2], ["gh", "api", PRIORITY_ENDPOINT, "--jq", ".issue_field_values"]);
    assertStringIncludes(result.logs.join("\n"), `Priority to ${level}; read-back verified`);
    assertEquals(result.errors, []);
  });
}

for (const value of ["urgent", "Critical", "", "--dry-run"]) {
  Deno.test(`edit-issue: refuses invalid Priority ${JSON.stringify(value)} before any call`, async () => {
    const { calls, deps } = priorityDeps("High");
    const result = await capturedRun([
      ...PRIORITY_BASE,
      "--add-label",
      "Sol",
      "--body",
      "body",
      "--priority",
      value,
    ], deps);
    assertEquals(result.code, 1);
    assertEquals(calls, []);
    assertStringIncludes(result.errors.join("\n"), "Urgent, High, Medium or Low");
  });
}

Deno.test("edit-issue: refuses --priority without a value before any call", async () => {
  const { calls, deps } = priorityDeps("High");
  const result = await capturedRun([...PRIORITY_BASE, "--priority"], deps);
  assertEquals(result.code, 1);
  assertEquals(calls, []);
});

Deno.test("edit-issue: --priority=High is consumed rather than passed to gh", async () => {
  const { calls, deps } = priorityDeps("High");
  assertEquals((await capturedRun([...PRIORITY_BASE, "--priority=High"], deps)).code, 0);
  assertEquals(calls.length, 3);
});

Deno.test("edit-issue: a combined Priority and label edit reports both", async () => {
  const { calls, deps } = priorityDeps("High");
  const result = await capturedRun([
    ...PRIORITY_BASE,
    "--priority",
    "High",
    "--add-label",
    "Sol",
  ], deps);
  assertEquals(result.code, 0);
  assertEquals(calls[0], [
    "gh",
    "issue",
    "edit",
    "12",
    "--repo",
    "WebJamApps/web-jam-tools",
    "--add-label",
    "Sol",
  ]);
  assertEquals(calls.length, 4);
  assertStringIncludes(result.logs.join("\n"), "via gh issue edit");
  assertStringIncludes(result.logs.join("\n"), "Priority to High; read-back verified");
});

Deno.test("edit-issue: Priority dry runs preview both edits without any mutation", async () => {
  for (const extra of [[], ["--add-label", "Sol"]]) {
    const { calls, deps } = priorityDeps("High");
    const result = await capturedRun([
      ...PRIORITY_BASE,
      "--priority",
      "High",
      ...extra,
      "--dry-run",
    ], deps);
    assertEquals(result.code, 0);
    assertEquals(calls, []);
    assertStringIncludes(result.logs.join("\n"), "Priority to High and read it back");
    assertEquals(result.logs.length, extra.length ? 2 : 1);
  }
});

Deno.test("edit-issue: field failure names the target and requested Priority", async () => {
  const { deps } = priorityDeps("High");
  const runner = deps.runCmd;
  const calls: string[][] = [];
  deps.runCmd = (cmd) => {
    calls.push(cmd);
    return cmd[2] === "graphql"
      ? Promise.resolve({ code: 1, stdout: "", stderr: "field denied" })
      : runner(cmd);
  };
  const result = await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps);
  assertEquals(result.code, 1);
  assertEquals(calls.filter((cmd) => cmd[2] === "graphql" || cmd.at(-1) === ".node_id").length, 2);
  assertStringIncludes(result.errors.join("\n"), "Priority High for WebJamApps/web-jam-tools#12");
  assertStringIncludes(result.errors.join("\n"), "field call failed");
  assertEquals(result.logs, []);
});

Deno.test("edit-issue: a mismatched Priority read-back refuses verified success", async () => {
  const { deps } = priorityDeps("Medium");
  const result = await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps);
  assertEquals(result.code, 1);
  assertStringIncludes(result.errors.join("\n"), 'expected "High", got "Medium"');
  assertEquals(result.logs, []);
});

for (const failure of ["command", "throw", "invalid JSON", "null", "{}", "[]"]) {
  Deno.test(`edit-issue: refuses Priority verification when read-back is ${failure}`, async () => {
    const { deps } = priorityDeps("High");
    const runner = deps.runCmd;
    deps.runCmd = (cmd) => {
      if (cmd.at(-1) !== ".issue_field_values") return runner(cmd);
      if (failure === "throw") return Promise.reject(new Error("gh unavailable"));
      return Promise.resolve({
        code: failure === "command" ? 1 : 0,
        stdout: failure,
        stderr: "denied",
      });
    };
    const result = await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps);
    assertEquals(result.code, 1);
    assertStringIncludes(result.errors.join("\n"), failure === "[]" ? 'got "none"' : "unverified");
    assertEquals(result.logs, []);
  });
}

Deno.test("edit-issue: GraphQL errors with exit zero still fail the Priority edit", async () => {
  const { deps } = priorityDeps("High");
  const runner = deps.runCmd;
  deps.runCmd = (cmd) =>
    cmd[2] === "graphql"
      ? Promise.resolve({ code: 0, stdout: '{"errors":[{"message":"denied"}]}', stderr: "" })
      : runner(cmd);
  assertEquals((await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps)).code, 1);
});

Deno.test("edit-issue: combined edit failures stop or report partial success", async () => {
  for (const failEdit of [true, false]) {
    const { deps } = priorityDeps("High");
    const runner = deps.runCmd;
    const calls: string[][] = [];
    deps.runCmd = (cmd) => {
      calls.push(cmd);
      if ((failEdit && cmd[1] === "issue") || (!failEdit && cmd[2] === "graphql")) {
        return Promise.resolve({ code: 1, stdout: "", stderr: "denied" });
      }
      return runner(cmd);
    };
    const result = await capturedRun([
      ...PRIORITY_BASE,
      "--priority",
      "High",
      "--add-label",
      "Sol",
    ], deps);
    assertEquals(result.code, 1);
    assertEquals(
      calls.filter((cmd) => cmd[2] === "graphql" || cmd[2] === "edit").length,
      failEdit ? 1 : 2,
    );
    assertEquals(result.logs.length, failEdit ? 0 : 1);
    assertEquals(result.logs.some((line) => line.includes("read-back verified")), false);
  }
});

Deno.test("edit-issue: Priority leaves empty-body, author and credential guards in place", async () => {
  for (
    const extra of [
      ["--body", ""],
      ["--body", "replacement without author"],
      ["--title", "AIza" + variedFakeBody(35, 71)],
    ]
  ) {
    const { calls, deps } = priorityDeps("High");
    assertEquals(
      (await capturedRun([...PRIORITY_BASE, "--priority", "High", ...extra], deps)).code,
      1,
    );
    assertEquals(calls.filter((cmd) => cmd[0] === "gh"), []);
  }
});

Deno.test("edit-issue: refuses unsafe Priority targets before any call", async () => {
  for (
    const [repo, issue] of [
      ["WebJamApps/web-jam-tools/extra", "12"],
      ["WebJamApps/web-jam-tools", "-12"],
      ["WebJamApps/web-jam-tools", "1.5"],
      ["WebJamApps/web-jam-tools", "NaN"],
    ]
  ) {
    const { calls, deps } = priorityDeps("High");
    const result = await capturedRun(
      ["--repo", repo, "--issue", issue, "--priority", "High"],
      deps,
    );
    assertEquals(result.code, 1);
    assertEquals(calls, []);
  }
});

Deno.test("edit-issue: setPriority accepts both new I_ and legacy MDU6 node IDs and refuses invalid responses (#1443)", async () => {
  const acceptedIds = [
    "I_kwDODU1wBs8AAAABXhgg4w",
    "MDU6SXNzdWUxNjEzNDY2MTU3",
    "MDU6SXNzdWUxMg==",
  ];
  const refusedAnswers = [
    "",
    "null",
    "gh: Not Found (HTTP 404)",
    "I_",
    "MDU6",
    "MDU6A",
    "MDU6AB=",
  ];

  for (const nodeId of acceptedIds) {
    const { calls, deps } = priorityDeps("High");
    const runner = deps.runCmd;
    deps.runCmd = (cmd) => {
      if (cmd.at(-1) === ".node_id") {
        calls.push(cmd);
        return Promise.resolve({ code: 0, stdout: `${nodeId}\n`, stderr: "" });
      }
      return runner(cmd);
    };
    const result = await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps);
    assertEquals(result.code, 0, result.errors.join("\n"));
    assertEquals(calls.length, 3);
    assertEquals(calls[1].slice(0, 4), ["gh", "api", "graphql", "-f"]);
    assertStringIncludes(calls[1][4], `issueId: "${nodeId}"`);
  }

  for (const answer of refusedAnswers) {
    const { calls, deps } = priorityDeps("High");
    const runner = deps.runCmd;
    deps.runCmd = (cmd) => {
      if (cmd.at(-1) === ".node_id") {
        calls.push(cmd);
        return Promise.resolve({ code: 0, stdout: answer, stderr: "" });
      }
      return runner(cmd);
    };
    const result = await capturedRun([...PRIORITY_BASE, "--priority", "High"], deps);
    assertEquals(result.code, 1);
    assertStringIncludes(result.errors.join("\n"), "could not resolve the issue node ID");
    assertEquals(calls.length, 1);
    assertEquals(calls.some((cmd) => cmd[2] === "graphql"), false);
  }
});

const TYPE_AND_PARENT_BASE = ["--repo", "WebJamApps/web-jam-tools", "--issue", "10"];

const REPO_ISSUE_TYPES = [
  { id: "IT_task", name: "Task" },
  { id: "IT_bug", name: "Bug" },
  { id: "IT_feature", name: "Feature" },
  { id: "IT_epic", name: "Epic" },
];

/** Fake gh endpoints for `--type`, `--parent`, `--replace-parent`, and `--remove-parent` tests. */
function nativeFieldDeps(options: {
  childNodeId?: string;
  parentNodeId?: string;
  oldParentNodeId?: string;
  existingParentUrl?: string | null;
  initialIssueOverride?: { code: number; stdout: string } | "throw";
  readBackType?: string | null;
  readBackParentUrl?: string | null;
  readBackParentOverride?: { code: number; stdout: string } | "throw";
} = {}) {
  const calls: string[][] = [];
  const childNodeId = options.childNodeId ?? "I_child10";
  const parentNodeId = options.parentNodeId ?? "I_parent20";
  const oldParentNodeId = options.oldParentNodeId ?? "I_parent30";
  const deps = fakeDeps({
    runCmd: (cmd) => {
      calls.push(cmd);
      let stdout: string;
      if (cmd.at(-1) === "{node_id, parent_issue_url}") {
        if (options.initialIssueOverride === "throw") {
          return Promise.reject(new Error("gh unavailable"));
        }
        if (options.initialIssueOverride) {
          return Promise.resolve({
            code: options.initialIssueOverride.code,
            stdout: options.initialIssueOverride.stdout,
            stderr: options.initialIssueOverride.code === 0 ? "" : "api error",
          });
        }
        stdout = JSON.stringify({
          node_id: childNodeId,
          parent_issue_url: options.existingParentUrl ?? null,
        });
      } else if (cmd.at(-1) === ".node_id") {
        if (cmd[2] === "repos/WebJamApps/web-jam-tools/issues/10") {
          stdout = `${childNodeId}\n`;
        } else if (cmd[2]?.endsWith("/issues/30")) {
          stdout = `${oldParentNodeId}\n`;
        } else {
          stdout = `${parentNodeId}\n`;
        }
      } else if (cmd[2] === "graphql") {
        const query = cmd[4] ?? "";
        if (query.includes("issueTypes")) {
          stdout = JSON.stringify({
            data: { repository: { issueTypes: { nodes: REPO_ISSUE_TYPES } } },
          });
        } else if (query.includes("updateIssue")) {
          stdout = JSON.stringify({ data: { updateIssue: { clientMutationId: null } } });
        } else if (query.includes("addSubIssue")) {
          stdout = JSON.stringify({
            data: { addSubIssue: { issue: { id: parentNodeId }, subIssue: { id: childNodeId } } },
          });
        } else if (query.includes("removeSubIssue")) {
          stdout = JSON.stringify({
            data: {
              removeSubIssue: { issue: { id: oldParentNodeId }, subIssue: { id: childNodeId } },
            },
          });
        } else {
          throw new Error(`Unexpected graphql query: ${query}`);
        }
      } else if (cmd.at(-1) === ".type") {
        stdout = options.readBackType === null
          ? "null"
          : JSON.stringify({ name: options.readBackType ?? "Task" });
      } else if (cmd.at(-1) === ".parent_issue_url | tojson") {
        if (options.readBackParentOverride === "throw") {
          return Promise.reject(new Error("gh unavailable"));
        }
        if (options.readBackParentOverride) {
          return Promise.resolve({
            code: options.readBackParentOverride.code,
            stdout: options.readBackParentOverride.stdout,
            stderr: options.readBackParentOverride.code === 0 ? "" : "read error",
          });
        }
        const value = options.readBackParentUrl === undefined
          ? "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20"
          : options.readBackParentUrl;
        stdout = `${JSON.stringify(value)}\n`;
      } else {
        throw new Error(`Unexpected command: ${cmd.join(" ")}`);
      }
      return Promise.resolve({ code: 0, stdout, stderr: "" });
    },
  }, options.existingParentUrl);
  return { calls, deps };
}

for (const typeName of ["Task", "Bug", "Feature", "Epic"]) {
  Deno.test(`edit-issue: sets and reads back native --type ${typeName}`, async () => {
    const { calls, deps } = nativeFieldDeps({ readBackType: typeName });
    const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--type", typeName], deps);
    assertEquals(result.code, 0, result.errors.join("\n"));
    assertEquals(calls.length, 4);
    assertEquals(calls[0], [
      "gh",
      "api",
      "repos/WebJamApps/web-jam-tools/issues/10",
      "--jq",
      ".node_id",
    ]);
    assertStringIncludes(calls[1][4], "issueTypes");
    assertStringIncludes(calls[2][4], "updateIssue");
    assertStringIncludes(calls[2][4], `issueTypeId: "IT_${typeName.toLowerCase()}"`);
    assertEquals(calls[3], [
      "gh",
      "api",
      "repos/WebJamApps/web-jam-tools/issues/10",
      "--jq",
      ".type",
    ]);
    assertStringIncludes(result.logs.join("\n"), `Type to ${typeName}; read-back verified`);
    assertEquals(result.errors, []);
  });
}

for (
  const args of [["--type", "task"], ["--type", "Story"], ["--type"], [
    "--type",
    "Task",
    "--type",
    "Bug",
  ]]
) {
  Deno.test(`edit-issue: refuses invalid/duplicate ${args.join(" ")} before any call`, async () => {
    const { calls, deps } = nativeFieldDeps();
    const result = await capturedRun([...TYPE_AND_PARENT_BASE, ...args], deps);
    assertEquals(result.code, 1);
    assertEquals(calls, []);
  });
}

Deno.test("edit-issue: --type Task mismatch returning Bug exits 1 naming both values", async () => {
  const { deps } = nativeFieldDeps({ readBackType: "Bug" });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--type", "Task"], deps);
  assertEquals(result.code, 1);
  assertStringIncludes(result.errors.join("\n"), '"Task"');
  assertStringIncludes(result.errors.join("\n"), '"Bug"');
  assertEquals(result.logs, []);
});

Deno.test("edit-issue: --type Task accepts legacy node ID MDU6SXNzdWUxNjEzNDY2MTU3", async () => {
  const { calls, deps } = nativeFieldDeps({
    childNodeId: "MDU6SXNzdWUxNjEzNDY2MTU3",
    readBackType: "Task",
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--type", "Task"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertStringIncludes(calls[2][4], 'id: "MDU6SXNzdWUxNjEzNDY2MTU3"');
});

Deno.test("edit-issue: --type Task with 404 node ID stops before any mutation", async () => {
  const { calls, deps } = nativeFieldDeps({
    childNodeId: "gh: Not Found (HTTP 404)",
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--type", "Task"], deps);
  assertEquals(result.code, 1);
  assertEquals(calls.length, 1);
  assertEquals(calls.some((cmd) => cmd[2] === "graphql"), false);
  assertStringIncludes(result.errors.join("\n"), "could not resolve the issue node ID");
});

Deno.test("edit-issue: --parent 20 links unparented issue without replaceParent and reads back", async () => {
  const { calls, deps } = nativeFieldDeps({
    existingParentUrl: null,
    readBackParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20",
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--parent", "20"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(calls.length, 4);
  assertEquals(calls[0], [
    "gh",
    "api",
    "repos/WebJamApps/web-jam-tools/issues/10",
    "--jq",
    "{node_id, parent_issue_url}",
  ]);
  assertEquals(calls[1], [
    "gh",
    "api",
    "repos/WebJamApps/web-jam-tools/issues/20",
    "--jq",
    ".node_id",
  ]);
  assertStringIncludes(calls[2][4], "addSubIssue");
  assertStringIncludes(calls[2][4], 'issueId: "I_parent20"');
  assertStringIncludes(calls[2][4], 'subIssueId: "I_child10"');
  assertEquals(calls[2][4].includes("replaceParent"), false);
  assertEquals(
    calls[3],
    ["gh", "api", "repos/WebJamApps/web-jam-tools/issues/10", "--jq", ".parent_issue_url | tojson"],
  );
  assertStringIncludes(
    result.logs.join("\n"),
    "Parent to WebJamApps/web-jam-tools#20; read-back verified",
  );
});

Deno.test("edit-issue: --parent WebJamApps/JaMmusic#20 links across repositories and reads back", async () => {
  const { calls, deps } = nativeFieldDeps({
    readBackParentUrl: "https://api.github.com/repos/WebJamApps/JaMmusic/issues/20",
  });
  const result = await capturedRun(
    [...TYPE_AND_PARENT_BASE, "--parent", "WebJamApps/JaMmusic#20"],
    deps,
  );
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(calls[1], ["gh", "api", "repos/WebJamApps/JaMmusic/issues/20", "--jq", ".node_id"]);
  assertStringIncludes(
    result.logs.join("\n"),
    "Parent to WebJamApps/JaMmusic#20; read-back verified",
  );
});

for (
  const { args, parent } of [
    { args: ["--parent", "#20"], parent: "WebJamApps/web-jam-tools#20" },
    { args: ["--parent", "JaMmusic#20"], parent: "WebJamApps/JaMmusic#20" },
    { args: ["--parent=20"], parent: "WebJamApps/web-jam-tools#20" },
  ]
) {
  Deno.test(`edit-issue: ${args.join(" ")} links under ${parent} and reads back`, async () => {
    const [repo, number] = parent.split("#");
    const { calls, deps } = nativeFieldDeps({
      readBackParentUrl: `https://api.github.com/repos/${repo}/issues/${number}`,
    });
    const result = await capturedRun([...TYPE_AND_PARENT_BASE, ...args], deps);
    assertEquals(result.code, 0, result.errors.join("\n"));
    assertEquals(calls[1], ["gh", "api", `repos/${repo}/issues/${number}`, "--jq", ".node_id"]);
    assertStringIncludes(result.logs.join("\n"), `Parent to ${parent}; read-back verified`);
  });
}

Deno.test("edit-issue: --type=Bug sets and reads back the type", async () => {
  const { calls, deps } = nativeFieldDeps({ readBackType: "Bug" });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--type=Bug"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertStringIncludes(calls[2][4], 'issueTypeId: "IT_bug"');
  assertStringIncludes(result.logs.join("\n"), "Type to Bug; read-back verified");
});

for (
  const args of [
    ["--parent", "10"],
    ["--parent", "WebJamApps/web-jam-tools#10"],
    ["--parent", "0"],
    ["--parent", "abc"],
    ["--parent"],
    ["--parent", "20", "--parent", "21"],
  ]
) {
  Deno.test(`edit-issue: refuses invalid/self/duplicate ${args.join(" ")} before any call`, async () => {
    const { calls, deps } = nativeFieldDeps();
    const result = await capturedRun([...TYPE_AND_PARENT_BASE, ...args], deps);
    assertEquals(result.code, 1);
    assertEquals(calls, []);
  });
}

Deno.test("edit-issue: --parent 20 with read-back returning no parent exits 1 naming the issue", async () => {
  const { deps } = nativeFieldDeps({ readBackParentUrl: null });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--parent", "20"], deps);
  assertEquals(result.code, 1);
  assertStringIncludes(result.errors.join("\n"), "WebJamApps/web-jam-tools#10");
  assertStringIncludes(result.errors.join("\n"), "got none");
  assertEquals(result.logs, []);
});

Deno.test("edit-issue: --type and --parent work with --dry-run and literal body flags", async () => {
  const { calls: dryCalls, deps: dryDeps } = nativeFieldDeps();
  const dry = await capturedRun(
    [...TYPE_AND_PARENT_BASE, "--type", "Feature", "--parent", "20", "--dry-run"],
    dryDeps,
  );
  assertEquals(dry.code, 0);
  assertEquals(dryCalls, []);
  assertStringIncludes(dry.logs.join("\n"), "Type to Feature");
  assertStringIncludes(dry.logs.join("\n"), "parent WebJamApps/web-jam-tools#20");

  const { calls: removeDryCalls, deps: removeDryDeps } = nativeFieldDeps({
    existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
  });
  const removeDry = await capturedRun(
    [...TYPE_AND_PARENT_BASE, "--remove-parent", "--dry-run"],
    removeDryDeps,
  );
  assertEquals(removeDry.code, 0);
  assertEquals(removeDryCalls, []);
  assertStringIncludes(removeDry.logs.join("\n"), "detach WebJamApps/web-jam-tools#10");

  for (const body of ["--type", "--parent", "--replace-parent", "--remove-parent"]) {
    const { calls, deps } = footerDeps("");
    const res = await capturedRun(
      [...BASE, "--author", "Claude Code — Opus", "--body", body],
      deps,
    );
    assertEquals(res.code, 0);
    assertEquals(calls.filter((cmd) => cmd[1] === "api"), []);
  }
});

// --- --replace-parent and --remove-parent (backlog-groom-design.md "The apply command") ---

Deno.test("create-issue lib: addSubIssueMutation defaults to no replaceParent and removeSubIssueMutation builds RemoveSubIssue", () => {
  const attachDefault = addSubIssueMutation("I_p", "I_c");
  assertEquals(attachDefault.includes("replaceParent"), false);
  assertStringIncludes(attachDefault, 'issueId: "I_p"');
  assertStringIncludes(attachDefault, 'subIssueId: "I_c"');

  const attachReplace = addSubIssueMutation("I_p", "I_c", true);
  assertStringIncludes(attachReplace, "replaceParent: true");

  const detach = removeSubIssueMutation("I_p", "I_c");
  assertStringIncludes(detach, "removeSubIssue");
  assertStringIncludes(detach, 'issueId: "I_p"');
  assertStringIncludes(detach, 'subIssueId: "I_c"');
});

Deno.test("edit-issue: --parent 20 is a no-op when live parent_issue_url is already issue 20", async () => {
  const { calls, deps } = nativeFieldDeps({
    existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20",
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--parent", "20"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(calls.length, 0);
  assertEquals(calls.some((cmd) => cmd[2] === "graphql"), false);
  assertStringIncludes(result.logs.join("\n"), "already linked");
});

Deno.test("edit-issue: --parent 20 refuses without calling addSubIssue when linked to issue 30", async () => {
  const { calls, deps } = nativeFieldDeps({
    existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--parent", "20"], deps);
  assertEquals(result.code, 1);
  assertEquals(calls.length, 0);
  assertEquals(calls.some((cmd) => cmd[2] === "graphql"), false);
  const stderr = result.errors.join("\n");
  assertStringIncludes(stderr, "30");
  assertStringIncludes(stderr, "--replace-parent");
});

Deno.test("edit-issue: --parent 20 --replace-parent moves from issue 30, verifies read-back, and prints both parents", async () => {
  const { calls, deps } = nativeFieldDeps({
    existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
    readBackParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20",
  });
  const result = await capturedRun(
    [...TYPE_AND_PARENT_BASE, "--parent", "20", "--replace-parent"],
    deps,
  );
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(calls.length, 4);
  assertStringIncludes(calls[2][4], "addSubIssue");
  assertStringIncludes(calls[2][4], "replaceParent: true");
  const stdout = result.logs.join("\n");
  assertStringIncludes(stdout, "WebJamApps/web-jam-tools#30");
  assertStringIncludes(stdout, "WebJamApps/web-jam-tools#20");
  assertStringIncludes(stdout, "read-back verified");
});

Deno.test("edit-issue: --parent 20 --replace-parent on an unparented issue links with replaceParent false and prints set", async () => {
  const { calls, deps } = nativeFieldDeps({
    existingParentUrl: null,
    readBackParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20",
  });
  const result = await capturedRun(
    [...TYPE_AND_PARENT_BASE, "--parent", "20", "--replace-parent"],
    deps,
  );
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(calls.length, 4);
  assertStringIncludes(calls[2][4], "addSubIssue");
  assertEquals(calls[2][4].includes("replaceParent"), false);
  const stdout = result.logs.join("\n");
  assertStringIncludes(
    stdout,
    "set WebJamApps/web-jam-tools#10 Parent to WebJamApps/web-jam-tools#20",
  );
  assertEquals(stdout.includes("replaced"), false);
  assertStringIncludes(stdout, "read-back verified");
});

for (
  const args of [
    ["--replace-parent"],
    ["--parent", "20", "--replace-parent", "--replace-parent"],
    ["--replace-parent=true"],
    ["--remove-parent", "--parent", "20"],
    ["--remove-parent", "--replace-parent"],
    ["--remove-parent", "--parent", "20", "--replace-parent"],
    ["--remove-parent", "--remove-parent"],
    ["--remove-parent=true"],
  ]
) {
  Deno.test(`edit-issue: refuses conflicting/invalid/duplicate ${args.join(" ")} before any call`, async () => {
    const { calls, deps } = nativeFieldDeps();
    const result = await capturedRun([...TYPE_AND_PARENT_BASE, ...args], deps);
    assertEquals(result.code, 1);
    assertEquals(calls, []);
    assertEquals(result.logs, []);
  });
}

for (
  const badPayload of [
    { code: 1, stdout: "" },
    "throw" as const,
    { code: 0, stdout: "not json" },
    { code: 0, stdout: "null" },
    { code: 0, stdout: JSON.stringify({ node_id: "I_child10" }) },
    { code: 0, stdout: JSON.stringify({ node_id: "bad-node", parent_issue_url: null }) },
    { code: 0, stdout: JSON.stringify({ node_id: "I_child10", parent_issue_url: "not-a-url" }) },
  ]
) {
  Deno.test(`edit-issue: --parent and --remove-parent fail closed on target REST failure ${JSON.stringify(badPayload)}`, async () => {
    for (const flagArgs of [["--parent", "20"], ["--remove-parent"]]) {
      const { calls, deps } = nativeFieldDeps({
        initialIssueOverride: badPayload,
        existingParentUrl: flagArgs.includes("--remove-parent")
          ? "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30"
          : null,
      });
      const result = await capturedRun([...TYPE_AND_PARENT_BASE, ...flagArgs], deps);
      assertEquals(result.code, 1);
      assertEquals(calls.length, 1);
      assertEquals(calls.some((cmd) => cmd[2] === "graphql"), false);
      assertEquals(result.logs, []);
    }
  });
}

Deno.test("edit-issue: --remove-parent is a no-op when live parent_issue_url is null", async () => {
  const { calls, deps } = nativeFieldDeps({ existingParentUrl: null });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--remove-parent"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(calls.length, 0);
  assertEquals(calls.some((cmd) => cmd[2] === "graphql"), false);
  assertStringIncludes(result.logs.join("\n"), "no parent");
});

Deno.test("edit-issue: --remove-parent resolves parent 30 node ID, calls removeSubIssue, confirms null read-back, and prints detached parent", async () => {
  const { calls, deps } = nativeFieldDeps({
    existingParentUrl: "https://api.github.com/repos/WebJamApps/JaMmusic/issues/30",
    readBackParentUrl: null,
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--remove-parent"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(calls.length, 4);
  assertEquals(calls[0], [
    "gh",
    "api",
    "repos/WebJamApps/web-jam-tools/issues/10",
    "--jq",
    "{node_id, parent_issue_url}",
  ]);
  assertEquals(calls[1], [
    "gh",
    "api",
    "repos/WebJamApps/JaMmusic/issues/30",
    "--jq",
    ".node_id",
  ]);
  assertStringIncludes(calls[2][4], "removeSubIssue");
  assertStringIncludes(calls[2][4], 'issueId: "I_parent30"');
  assertStringIncludes(calls[2][4], 'subIssueId: "I_child10"');
  assertEquals(
    calls[3],
    ["gh", "api", "repos/WebJamApps/web-jam-tools/issues/10", "--jq", ".parent_issue_url | tojson"],
  );
  assertStringIncludes(result.logs.join("\n"), "WebJamApps/JaMmusic#30");
  assertStringIncludes(result.logs.join("\n"), "read-back verified");
});

Deno.test("edit-issue: --remove-parent exits 1 naming the issue and remaining parent when read-back stays non-null", async () => {
  const { deps } = nativeFieldDeps({
    existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
    readBackParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--remove-parent"], deps);
  assertEquals(result.code, 1);
  const stderr = result.errors.join("\n");
  assertStringIncludes(stderr, "WebJamApps/web-jam-tools#10");
  assertStringIncludes(stderr, "WebJamApps/web-jam-tools#30");
  assertEquals(result.logs, []);
});

Deno.test("edit-issue: --remove-parent fails closed when read-back fails or returns malformed url", async () => {
  for (
    const readBack of [
      { code: 0, stdout: "" },
      { code: 0, stdout: "\n" },
      { code: 0, stdout: "not json" },
      { code: 0, stdout: `${JSON.stringify("not-a-url")}\n` },
      { code: 1, stdout: "" },
      "throw" as const,
    ]
  ) {
    const { deps } = nativeFieldDeps({
      existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
      readBackParentOverride: readBack,
    });
    const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--remove-parent"], deps);
    assertEquals(result.code, 1);
    assertStringIncludes(result.errors.join("\n"), "unverified");
    assertEquals(result.logs, []);
  }
});

Deno.test("edit-issue: the registered task handles --parent, --replace-parent, and --remove-parent with a stub gh", async () => {
  const dir = await Deno.makeTempDir({ prefix: "edit-issue-parent-cli-" });
  try {
    await Deno.writeTextFile(
      `${dir}/gh`,
      [
        "#!/bin/sh",
        'printf "%s\\n" "$*" >> "$EDIT_ISSUE_CALLS"',
        'case "$*" in',
        '  *"--slurp") echo "[[]]" ;;',
        '  *"{number,repository_url"*)',
        "    parent=null",
        '    if [ "${2##*/}" = 10 ]; then',
        '      parent="$EDIT_ISSUE_EXISTING_PARENT"',
        '      if grep -q "api graphql" "$EDIT_ISSUE_CALLS"; then parent="$EDIT_ISSUE_READBACK_PARENT"; fi',
        "    fi",
        '    printf \'{"number":%s,"repository_url":"https://api.github.com/repos/WebJamApps/web-jam-tools","state":"open","type":null,"labels":[],"parent_issue_url":%s,"issue_field_values":[]}\\n\' "${2##*/}" "$parent" ;;',
        '  *"{node_id, parent_issue_url}"*) printf \'{"node_id":"I_child10","parent_issue_url":%s}\\n\' "$EDIT_ISSUE_EXISTING_PARENT" ;;',
        '  *".node_id") printf "%s\\n" "I_parent" ;;',
        '  "api graphql "*)',
        '    case "$*" in',
        '      *"addSubIssue"*) printf \'%s\\n\' \'{"data":{"addSubIssue":{"issue":{"id":"I_parent"},"subIssue":{"id":"I_child10"}}}}\' ;;',
        '      *"removeSubIssue"*) printf \'%s\\n\' \'{"data":{"removeSubIssue":{"issue":{"id":"I_parent"},"subIssue":{"id":"I_child10"}}}}\' ;;',
        "      *) exit 2 ;;",
        "    esac",
        "    ;;",
        '  *".parent_issue_url | tojson") printf "%s\\n" "$EDIT_ISSUE_READBACK_PARENT" ;;',
        "  *) exit 2 ;;",
        "esac",
      ].join("\n") + "\n",
    );
    await Deno.chmod(`${dir}/gh`, 0o755);

    const cases = [
      {
        name: "replace-parent",
        args: ["--parent", "20", "--replace-parent"],
        existing: '"https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30"',
        readback: '"https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20"',
        expectStdout:
          "replaced WebJamApps/web-jam-tools#10 Parent from WebJamApps/web-jam-tools#30 to WebJamApps/web-jam-tools#20; read-back verified",
      },
      {
        name: "remove-parent",
        args: ["--remove-parent"],
        existing: '"https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30"',
        readback: "null",
        expectStdout:
          "removed WebJamApps/web-jam-tools#10 Parent WebJamApps/web-jam-tools#30; read-back verified",
      },
    ];

    for (const c of cases) {
      const callsPath = `${dir}/calls-${c.name}`;
      const result = await new Deno.Command(Deno.execPath(), {
        args: ["task", "edit-issue", ...TYPE_AND_PARENT_BASE, ...c.args],
        env: {
          PATH: `${dir}:${Deno.env.get("PATH") ?? ""}`,
          EDIT_ISSUE_CALLS: callsPath,
          EDIT_ISSUE_EXISTING_PARENT: c.existing,
          EDIT_ISSUE_READBACK_PARENT: c.readback,
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      const stdout = new TextDecoder().decode(result.stdout);
      const stderr = new TextDecoder().decode(result.stderr);
      assertEquals(result.code, 0, stderr);
      assertStringIncludes(stdout, c.expectStdout);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- Bounded read-back verification (backlog-groom-design.md Cases 1–7) ---

type ReadBackResponse =
  | { code: number; stdout: string; stderr?: string }
  | "throw";

function boundedReadBackDeps(options: {
  readBackResponses: ReadBackResponse[];
  existingParentUrl?: string | null;
}) {
  const calls: string[][] = [];
  const sleeps: number[] = [];
  let readIndex = 0;

  const nextRead = (): Promise<{ code: number; stdout: string; stderr: string }> => {
    const response = options.readBackResponses[readIndex++] ??
      options.readBackResponses.at(-1)!;
    if (response === "throw") return Promise.reject(new Error("gh unavailable"));
    return Promise.resolve({
      code: response.code,
      stdout: response.stdout,
      stderr: response.stderr ?? (response.code === 0 ? "" : "api error"),
    });
  };

  const deps = fakeDeps({
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    runCmd: (cmd) => {
      calls.push(cmd);
      if (cmd.at(-1) === "{node_id, parent_issue_url}") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            node_id: "I_child10",
            parent_issue_url: options.existingParentUrl ?? null,
          }),
          stderr: "",
        });
      }
      if (cmd.at(-1) === ".node_id") {
        return Promise.resolve({
          code: 0,
          stdout: cmd[2]?.endsWith("/issues/30") ? "I_parent30\n" : "I_parent20\n",
          stderr: "",
        });
      }
      if (cmd[2] === "graphql") {
        const query = cmd[4] ?? "";
        if (query.includes("issueTypes")) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              data: { repository: { issueTypes: { nodes: REPO_ISSUE_TYPES } } },
            }),
            stderr: "",
          });
        }
        if (query.includes("updateIssueFieldValue")) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ data: { updateIssueFieldValue: { clientMutationId: null } } }),
            stderr: "",
          });
        }
        if (query.includes("updateIssue")) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ data: { updateIssue: { clientMutationId: null } } }),
            stderr: "",
          });
        }
        if (query.includes("addSubIssue")) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              data: { addSubIssue: { issue: { id: "I_parent20" }, subIssue: { id: "I_child10" } } },
            }),
            stderr: "",
          });
        }
        if (query.includes("removeSubIssue")) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              data: {
                removeSubIssue: { issue: { id: "I_parent30" }, subIssue: { id: "I_child10" } },
              },
            }),
            stderr: "",
          });
        }
      }
      if (
        cmd.at(-1) === ".type" ||
        cmd.at(-1) === ".issue_field_values" ||
        cmd.at(-1) === ".parent_issue_url | tojson"
      ) {
        return nextRead();
      }
      throw new Error(`Unexpected command: ${cmd.join(" ")}`);
    },
  }, options.existingParentUrl);

  return { calls, sleeps, deps };
}

Deno.test("edit-issue bounded read-back Case 1: immediate match performs zero mismatch sleeps", async () => {
  const cases = [
    {
      args: [...TYPE_AND_PARENT_BASE, "--type", "Feature"],
      response: { code: 0, stdout: JSON.stringify({ name: "Feature" }) },
      expect: "set WebJamApps/web-jam-tools#10 Type to Feature; read-back verified",
    },
    {
      args: [...PRIORITY_BASE, "--priority", "High"],
      response: {
        code: 0,
        stdout: JSON.stringify([{
          issue_field_id: PRIORITY_FIELD_ID,
          single_select_option: { name: "High" },
        }]),
      },
      expect: "set WebJamApps/web-jam-tools#12 Priority to High; read-back verified",
    },
    {
      args: [...TYPE_AND_PARENT_BASE, "--parent", "20"],
      response: {
        code: 0,
        stdout: JSON.stringify("https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20"),
      },
      expect:
        "set WebJamApps/web-jam-tools#10 Parent to WebJamApps/web-jam-tools#20; read-back verified",
    },
    {
      args: [...TYPE_AND_PARENT_BASE, "--parent", "20", "--replace-parent"],
      existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
      response: {
        code: 0,
        stdout: JSON.stringify("https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20"),
      },
      expect:
        "replaced WebJamApps/web-jam-tools#10 Parent from WebJamApps/web-jam-tools#30 to WebJamApps/web-jam-tools#20; read-back verified",
    },
    {
      args: [...TYPE_AND_PARENT_BASE, "--remove-parent"],
      existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
      response: { code: 0, stdout: "null" },
      expect:
        "removed WebJamApps/web-jam-tools#10 Parent WebJamApps/web-jam-tools#30; read-back verified",
    },
  ];

  for (const c of cases) {
    const { sleeps, deps } = boundedReadBackDeps({
      readBackResponses: [c.response],
      existingParentUrl: c.existingParentUrl ?? null,
    });
    const result = await capturedRun(c.args, deps);
    assertEquals(result.code, 0, result.errors.join("\n"));
    assertEquals(sleeps, []);
    assertStringIncludes(result.logs.join("\n"), c.expect);
  }
});

Deno.test("edit-issue bounded read-back Case 2: --type Feature stale on read 1 (Epic), matches on read 2 sleeps once", async () => {
  const { calls, sleeps, deps } = boundedReadBackDeps({
    readBackResponses: [
      { code: 0, stdout: JSON.stringify({ name: "Epic" }) },
      { code: 0, stdout: JSON.stringify({ name: "Feature" }) },
    ],
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--type", "Feature"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(sleeps, [2000]);
  assertEquals(calls.filter((cmd) => cmd.at(-1) === ".type").length, 2);
  assertStringIncludes(
    result.logs.join("\n"),
    "set WebJamApps/web-jam-tools#10 Type to Feature; read-back verified",
  );
});

Deno.test("edit-issue bounded read-back Case 3: --priority Urgent stale on reads 1-2 (Medium), matches on read 3 sleeps twice", async () => {
  const medium = JSON.stringify([{
    issue_field_id: PRIORITY_FIELD_ID,
    single_select_option: { name: "Medium" },
  }]);
  const urgent = JSON.stringify([{
    issue_field_id: PRIORITY_FIELD_ID,
    single_select_option: { name: "Urgent" },
  }]);
  const { calls, sleeps, deps } = boundedReadBackDeps({
    readBackResponses: [
      { code: 0, stdout: medium },
      { code: 0, stdout: medium },
      { code: 0, stdout: urgent },
    ],
  });
  const result = await capturedRun([...PRIORITY_BASE, "--priority", "Urgent"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(sleeps, [2000, 2000]);
  assertEquals(calls.filter((cmd) => cmd.at(-1) === ".issue_field_values").length, 3);
  assertStringIncludes(
    result.logs.join("\n"),
    "set WebJamApps/web-jam-tools#12 Priority to Urgent; read-back verified",
  );
});

Deno.test("edit-issue bounded read-back Case 4: --parent 20 and --replace-parent retry stale parent on read 1 and verify on read 2", async () => {
  const parent20 = JSON.stringify(
    "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/20",
  );
  const parent30 = JSON.stringify(
    "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
  );

  for (
    const scenario of [
      {
        args: [...TYPE_AND_PARENT_BASE, "--parent", "20"],
        existingParentUrl: null,
        read1: "null",
      },
      {
        args: [...TYPE_AND_PARENT_BASE, "--parent", "20", "--replace-parent"],
        existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
        read1: parent30,
      },
    ]
  ) {
    const { calls, sleeps, deps } = boundedReadBackDeps({
      existingParentUrl: scenario.existingParentUrl,
      readBackResponses: [
        { code: 0, stdout: scenario.read1 },
        { code: 0, stdout: parent20 },
      ],
    });
    const result = await capturedRun(scenario.args, deps);
    assertEquals(result.code, 0, result.errors.join("\n"));
    assertEquals(sleeps, [2000]);
    assertEquals(calls.filter((cmd) => cmd.at(-1) === ".parent_issue_url | tojson").length, 2);
    assertStringIncludes(result.logs.join("\n"), "read-back verified");
  }
});

Deno.test("edit-issue bounded read-back Case 5: --remove-parent stale on read 1 (30), null on read 2 sleeps once", async () => {
  const { calls, sleeps, deps } = boundedReadBackDeps({
    existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
    readBackResponses: [
      {
        code: 0,
        stdout: JSON.stringify("https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30"),
      },
      { code: 0, stdout: "null" },
    ],
  });
  const result = await capturedRun([...TYPE_AND_PARENT_BASE, "--remove-parent"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(sleeps, [2000]);
  assertEquals(calls.filter((cmd) => cmd.at(-1) === ".parent_issue_url | tojson").length, 2);
  assertStringIncludes(
    result.logs.join("\n"),
    "removed WebJamApps/web-jam-tools#10 Parent WebJamApps/web-jam-tools#30; read-back verified",
  );
});

Deno.test("edit-issue bounded read-back Case 6: persistent 3-attempt mismatch across all native edits sleeps twice and names final observed value", async () => {
  const priorityJson = (name: string) =>
    JSON.stringify([{ issue_field_id: PRIORITY_FIELD_ID, single_select_option: { name } }]);
  const parentUrl = (n: number) =>
    JSON.stringify(`https://api.github.com/repos/WebJamApps/web-jam-tools/issues/${n}`);

  const scenarios = [
    {
      args: [...TYPE_AND_PARENT_BASE, "--type", "Feature"],
      readKey: ".type",
      responses: [
        { code: 0, stdout: JSON.stringify({ name: "Epic" }) },
        { code: 0, stdout: JSON.stringify({ name: "Task" }) },
        { code: 0, stdout: JSON.stringify({ name: "Bug" }) },
      ],
      expectParts: ['"Feature"', '"Bug"', "after 3 read-back attempts"],
    },
    {
      args: [...PRIORITY_BASE, "--priority", "Urgent"],
      readKey: ".issue_field_values",
      responses: [
        { code: 0, stdout: priorityJson("Low") },
        { code: 0, stdout: priorityJson("Medium") },
        { code: 0, stdout: priorityJson("High") },
      ],
      expectParts: ['"Urgent"', '"High"', "after 3 read-back attempts"],
    },
    {
      args: [...TYPE_AND_PARENT_BASE, "--parent", "20"],
      readKey: ".parent_issue_url | tojson",
      responses: [
        { code: 0, stdout: "null" },
        { code: 0, stdout: parentUrl(30) },
        { code: 0, stdout: parentUrl(40) },
      ],
      expectParts: [
        "WebJamApps/web-jam-tools#20",
        "WebJamApps/web-jam-tools#40",
        "after 3 read-back attempts",
      ],
    },
    {
      args: [...TYPE_AND_PARENT_BASE, "--remove-parent"],
      existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
      readKey: ".parent_issue_url | tojson",
      responses: [
        { code: 0, stdout: parentUrl(30) },
        { code: 0, stdout: parentUrl(30) },
        { code: 0, stdout: parentUrl(30) },
      ],
      expectParts: ["expected none", "WebJamApps/web-jam-tools#30", "after 3 read-back attempts"],
    },
  ];

  for (const s of scenarios) {
    const { calls, sleeps, deps } = boundedReadBackDeps({
      existingParentUrl: s.existingParentUrl ?? null,
      readBackResponses: s.responses,
    });
    const result = await capturedRun(s.args, deps);
    assertEquals(result.code, 1);
    assertEquals(sleeps, [2000, 2000]);
    assertEquals(calls.filter((cmd) => cmd.at(-1) === s.readKey).length, 3);
    assertEquals(result.logs, []);
    const stderr = result.errors.join("\n");
    for (const part of s.expectParts) {
      assertStringIncludes(stderr, part);
    }
  }
});

Deno.test("edit-issue bounded read-back Case 7: unreadable or malformed read fails closed immediately without further retries", async () => {
  const scenarios: Array<{
    name: string;
    args: string[];
    existingParentUrl?: string | null;
    readKey: string;
    responses: ReadBackResponse[];
    expectedReads: number;
    expectedSleeps: number[];
    expectStderr: string;
  }> = [
    {
      name: "type non-zero on read 1",
      args: [...TYPE_AND_PARENT_BASE, "--type", "Feature"],
      readKey: ".type",
      responses: [{ code: 1, stdout: "", stderr: "forbidden" }],
      expectedReads: 1,
      expectedSleeps: [],
      expectStderr: "unverified: could not read back the native Type",
    },
    {
      name: "type malformed JSON on read 1",
      args: [...TYPE_AND_PARENT_BASE, "--type", "Feature"],
      readKey: ".type",
      responses: [{ code: 0, stdout: "{bad json" }],
      expectedReads: 1,
      expectedSleeps: [],
      expectStderr: "unverified: could not read back the native Type",
    },
    {
      name: "type stale on read 1 (Epic) then malformed JSON on read 2",
      args: [...TYPE_AND_PARENT_BASE, "--type", "Feature"],
      readKey: ".type",
      responses: [
        { code: 0, stdout: JSON.stringify({ name: "Epic" }) },
        { code: 0, stdout: "{bad json" },
      ],
      expectedReads: 2,
      expectedSleeps: [2000],
      expectStderr: "unverified: could not read back the native Type",
    },
    {
      name: "priority stale on read 1 then non-zero on read 2",
      args: [...PRIORITY_BASE, "--priority", "High"],
      readKey: ".issue_field_values",
      responses: [
        {
          code: 0,
          stdout: JSON.stringify([{
            issue_field_id: PRIORITY_FIELD_ID,
            single_select_option: { name: "Medium" },
          }]),
        },
        { code: 1, stdout: "", stderr: "denied" },
      ],
      expectedReads: 2,
      expectedSleeps: [2000],
      expectStderr: "unverified: could not read back the native Priority",
    },
    {
      name: "parent stale on read 1 then malformed url on read 2",
      args: [...TYPE_AND_PARENT_BASE, "--parent", "20"],
      readKey: ".parent_issue_url | tojson",
      responses: [
        { code: 0, stdout: "null" },
        { code: 0, stdout: JSON.stringify("not-a-url") },
      ],
      expectedReads: 2,
      expectedSleeps: [2000],
      expectStderr: "unverified: could not read back the native Parent",
    },
    {
      name: "remove-parent stale on read 1 then throw on read 2",
      args: [...TYPE_AND_PARENT_BASE, "--remove-parent"],
      existingParentUrl: "https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30",
      readKey: ".parent_issue_url | tojson",
      responses: [
        {
          code: 0,
          stdout: JSON.stringify("https://api.github.com/repos/WebJamApps/web-jam-tools/issues/30"),
        },
        "throw",
      ],
      expectedReads: 2,
      expectedSleeps: [2000],
      expectStderr: "unverified: could not read back the native Parent",
    },
  ];

  for (const s of scenarios) {
    const { calls, sleeps, deps } = boundedReadBackDeps({
      existingParentUrl: s.existingParentUrl ?? null,
      readBackResponses: s.responses,
    });
    const result = await capturedRun(s.args, deps);
    assertEquals(result.code, 1, s.name);
    assertEquals(sleeps, s.expectedSleeps, s.name);
    assertEquals(calls.filter((cmd) => cmd.at(-1) === s.readKey).length, s.expectedReads, s.name);
    assertEquals(result.logs, [], s.name);
    assertStringIncludes(result.errors.join("\n"), s.expectStderr, s.name);
  }
});

// --- "Test commands an issue names" (web-jam-tools#2001), on a web-jam-back issue ---

function testCommandDeps(
  currentTesting: string,
  newTesting: string,
  labels = ["Sol"],
  nativeType = "Task",
  title = "lib/x: a change",
) {
  const body = (testing: string) =>
    `## What this builds\n\nChanges lib/x.\n\n## How to test locally\n\n${testing}\n\n## Acceptance criteria\n\n- [ ] lib/x changes\n`;
  const calls: string[][] = [];
  const files = stubGh(appendixFiles());
  const deps: Deps = {
    signing: { env: () => undefined },
    probeScriptPath: PROBE,
    sleep: () => Promise.resolve(),
    readFileText: () => Promise.resolve(body(newTesting)),
    runCmd: (cmd) => {
      calls.push(cmd);
      if (cmd[0] === PROBE) return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      if (cmd[0] === "gh" && cmd[2] === "view") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            body: body(currentTesting),
            title,
            labels: labels.map((name) => ({ name })),
          }),
          stderr: "",
        });
      }
      if (cmd[0] === "gh" && cmd[1] === "api" && cmd[2].includes("/contents/")) {
        return files(cmd.slice(1));
      }
      if (cmd[0] === "gh" && cmd[1] === "api") {
        return Promise.resolve({ code: 0, stdout: `${nativeType}\n`, stderr: "" });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  };
  deps.runCmd = flatFacts(deps.runCmd);
  return { deps, calls };
}

const BACK = [
  "--repo",
  "WebJamApps/web-jam-back",
  "--issue",
  "7",
  "--author",
  "Claude Code — Opus",
];

Deno.test("edit-issue refuses a replacement body that adds npx mocha, before the body is replaced (web-jam-tools#2001)", async () => {
  const { deps, calls } = testCommandDeps(
    "1. `npm test` passes.",
    "1. `npm test` passes.\n2. `npx mocha test/a.spec.ts` passes.",
  );
  const result = await capturedRun([...BACK, "--body-file", "/tmp/b.md"], deps);
  assertEquals(result.code, 1);
  for (const name of ['"lib/x: a change"', "`npx mocha`", "web-jam-back", "`package-lock.json`"]) {
    assertStringIncludes(result.errors.join("\n"), name);
  }
  assertEquals(calls.some((c) => c[0] === "gh" && c[2] === "edit"), false);
});

Deno.test("edit-issue keeps a command the current body already held (web-jam-tools#2001)", async () => {
  const { deps, calls } = testCommandDeps(
    "1. `npm run lint` passes.",
    "1. `npm run lint` passes.\n2. `npm run test:lint` passes.",
  );
  const result = await capturedRun([...BACK, "--body-file", "/tmp/b.md"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  assertEquals(calls.some((c) => c[0] === "gh" && c[2] === "edit"), true);
});

Deno.test("edit-issue does not check an issue labeled only Josh (web-jam-tools#2001)", async () => {
  const { deps } = testCommandDeps("Run it.", "1. `npx mocha test/a.spec.ts` passes.", ["Josh"]);
  const result = await capturedRun([...BACK, "--body-file", "/tmp/b.md"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
});

Deno.test("edit-issue does not check an Epic, read from its native type (web-jam-tools#2001)", async () => {
  const { deps } = testCommandDeps(
    "Run it.",
    "1. `npx mocha test/a.spec.ts` passes.",
    ["Opus"],
    "Epic",
  );
  const result = await capturedRun([...BACK, "--body-file", "/tmp/b.md"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
});

// The title, type and labels checked are the ones this edit leaves the issue with.

const ADDS_MISSING = "1. `npm run missing-script` passes.";
const DECLARING_TITLE = "package.json: add missing-script";

Deno.test("edit-issue passes a command the current title declares when the title stays (web-jam-tools#2001)", async () => {
  const { deps } = testCommandDeps("Run it.", ADDS_MISSING, ["Sol"], "Task", DECLARING_TITLE);
  const result = await capturedRun([...BACK, "--body-file", "/tmp/b.md", "--dry-run"], deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
});

Deno.test("edit-issue checks the body against a --title given in the same call (web-jam-tools#2001)", async () => {
  for (
    const title of [
      ["--title", "lib/x: a change"],
      ["--title=lib/x: a change"],
      ["-t", "lib/x"],
      ["-t=lib/x"],
      ["-tlib/x"],
    ]
  ) {
    const { deps } = testCommandDeps("Run it.", ADDS_MISSING, ["Sol"], "Task", DECLARING_TITLE);
    const args = [...BACK, "--body-file", "/tmp/b.md", ...title, "--dry-run"];
    const result = await capturedRun(args, deps);
    assertEquals(result.code, 1, title.join(" "));
    assertStringIncludes(result.errors.join("\n"), "`npm run missing-script`");
  }
});

Deno.test("edit-issue checks the body when --type changes an Epic to a Task (web-jam-tools#2001)", async () => {
  for (const type of [["--type", "Task"], ["--type=Task"]]) {
    const { deps } = testCommandDeps("Run it.", ADDS_MISSING, ["Opus"], "Epic");
    const result = await capturedRun(
      [...BACK, "--body-file", "/tmp/b.md", ...type, "--dry-run"],
      deps,
    );
    assertEquals(result.code, 1, type.join(" "));
    assertStringIncludes(result.errors.join("\n"), "`npm run missing-script`");
  }
});

Deno.test("edit-issue does not check an issue --type makes an Epic (web-jam-tools#2001)", async () => {
  const { deps } = testCommandDeps("Run it.", ADDS_MISSING, ["Opus"], "Task");
  const args = [...BACK, "--body-file", "/tmp/b.md", "--type", "Epic", "--dry-run"];
  const result = await capturedRun(args, deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
});

Deno.test("edit-issue checks the body against labels the same call adds and removes (web-jam-tools#2001)", async () => {
  const toJoshOnly = testCommandDeps("Run it.", ADDS_MISSING, ["Sol"]);
  const dropped = await capturedRun(
    [...BACK, "--body-file", "/tmp/b.md", "--remove-label", "Sol", "--add-label=Josh", "--dry-run"],
    toJoshOnly.deps,
  );
  assertEquals(dropped.code, 0, dropped.errors.join("\n"));

  const toModel = testCommandDeps("Run it.", ADDS_MISSING, ["Josh"]);
  const added = await capturedRun(
    [...BACK, "--body-file", "/tmp/b.md", "--add-label", "Sol,Josh", "--dry-run"],
    toModel.deps,
  );
  assertEquals(added.code, 1);
  assertStringIncludes(added.errors.join("\n"), "`npm run missing-script`");
});

Deno.test("edit-issue refuses a replacement body when the same call adds and removes one label (web-jam-tools#2001)", async () => {
  for (
    const flags of [
      ["--add-label", "Sol", "--remove-label", "Sol"],
      ["--remove-label=Josh,sol", "--add-label=Sol"],
    ]
  ) {
    const { deps, calls } = testCommandDeps("Run it.", ADDS_MISSING, ["Josh", "Sol"]);
    const result = await capturedRun([...BACK, "--body-file", "/tmp/b.md", ...flags], deps);
    assertEquals(result.code, 1, flags.join(" "));
    assertStringIncludes(result.errors.join("\n"), "both adds and removes the label Sol");
    assertEquals(calls.some((c) => c[0] === "gh" && c[2] === "edit"), false);
  }
});

/** A gh stub over testCommandDeps whose label-only `gh issue edit` or type lookup fails. */
function failingExemptionDeps(labels: string[], fail: "labels" | "type") {
  const { deps, calls } = testCommandDeps("Run it.", ADDS_MISSING, labels);
  const inner = deps.runCmd;
  deps.runCmd = (cmd) => {
    const labelOnlyEdit = cmd[2] === "edit" && !cmd.includes("--body");
    const typeStep = cmd[1] === "api" && cmd.includes(".node_id");
    if ((fail === "labels" && labelOnlyEdit) || (fail === "type" && typeStep)) {
      calls.push(cmd);
      return Promise.resolve({ code: 1, stdout: "", stderr: "boom" });
    }
    return inner(cmd);
  };
  return { deps, calls };
}

const bodyWritten = (calls: string[][]) =>
  calls.some((c) => c[0] === "gh" && c[2] === "edit" && c.includes("--body"));

Deno.test("edit-issue sets a --type Epic before a body it leaves unchecked, and writes no body when that fails (web-jam-tools#2001)", async () => {
  const { deps, calls } = failingExemptionDeps(["Opus"], "type");
  const result = await capturedRun([...BACK, "--body-file", "/tmp/b.md", "--type", "Epic"], deps);
  assertEquals(result.code, 1);
  assertEquals(bodyWritten(calls), false);
});

Deno.test("edit-issue applies the labels that leave a body unchecked before the body, and writes no body when they fail (web-jam-tools#2001)", async () => {
  const { deps, calls } = failingExemptionDeps(["Sol"], "labels");
  const args = [...BACK, "--body-file", "/tmp/b.md", "--remove-label", "Sol", "--add-label=Josh"];
  const result = await capturedRun(args, deps);
  assertEquals(result.code, 1);
  const labelEdit = calls.find((c) => c[2] === "edit");
  assertEquals(labelEdit?.slice(6), ["--remove-label", "Sol", "--add-label=Josh"]);
  assertEquals(bodyWritten(calls), false);
});

Deno.test("edit-issue --dry-run lists call-set labels and type before the body they leave unchecked (web-jam-tools#2001)", async () => {
  const { deps } = testCommandDeps("Run it.", ADDS_MISSING, ["Sol"]);
  const args = [
    ...BACK,
    "--body-file",
    "/tmp/b.md",
    "--remove-label",
    "Sol",
    "--add-label",
    "Josh",
    "--type",
    "Epic",
    "--dry-run",
  ];
  const result = await capturedRun(args, deps);
  assertEquals(result.code, 0, result.errors.join("\n"));
  const out = result.logs.join("\n");
  const labels = out.indexOf("--remove-label Sol --add-label Josh");
  const type = out.indexOf("Type to Epic");
  const body = out.indexOf("--body ");
  assertEquals(labels !== -1 && labels < type && type < body, true, out);
});

Deno.test("csvLabelNames reads a label value as one CSV record, as GitHub CLI does (web-jam-tools#2001)", () => {
  assertEquals(csvLabelNames("sol"), ["sol"]);
  assertEquals(csvLabelNames('"Sol"'), ["Sol"]);
  assertEquals(csvLabelNames("Sol, Josh"), ["Sol", "Josh"]);
  assertEquals(csvLabelNames('"Sol,Josh",x'), ["Sol,Josh", "x"]);
  assertEquals(csvLabelNames('"a""b"'), ['a"b']);
  assertEquals(csvLabelNames("Sol\nJosh"), ["Sol"]);
  assertEquals(csvLabelNames(""), []);
  for (const bad of ['"Sol', 'So"l', '"Sol"x']) {
    let threw = false;
    try {
      csvLabelNames(bad);
    } catch {
      threw = true;
    }
    assertEquals(threw, true, bad);
  }
});

Deno.test("edit-issue checks the body when --add-label names a model label in another case or quoted (web-jam-tools#2001)", async () => {
  for (const value of ["Sol", "sol", '"Sol"', "SOL,josh"]) {
    const { deps, calls } = testCommandDeps("Run it.", ADDS_MISSING, ["Josh"]);
    const result = await capturedRun(
      [...BACK, "--body-file", "/tmp/b.md", "--add-label", value],
      deps,
    );
    assertEquals(result.code, 1, value);
    assertStringIncludes(result.errors.join("\n"), "`npm run missing-script`");
    assertEquals(calls.some((c) => c[0] === "gh" && c[2] === "edit"), false, value);
  }
});

Deno.test("edit-issue refuses a label value GitHub CLI cannot parse, before any write (web-jam-tools#2001)", async () => {
  const { deps, calls } = testCommandDeps("Run it.", ADDS_MISSING, ["Josh"]);
  const result = await capturedRun(
    [...BACK, "--body-file", "/tmp/b.md", "--add-label", '"Sol'],
    deps,
  );
  assertEquals(result.code, 1);
  assertStringIncludes(result.errors.join("\n"), "unterminated quote");
  assertEquals(calls.some((c) => c[0] === "gh" && c[2] === "edit"), false);
});

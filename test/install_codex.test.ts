import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { dirname, fromFileUrl, join, resolve } from "@std/path";
import { parse } from "@std/toml";
import { updateConfig } from "../src/install-codex/config.ts";
import { main } from "../src/install-codex/cli.ts";
import { EVENTS, hookCommand, readHookRegistrations } from "../src/install-codex/hooks.ts";
import { installCodex } from "../src/install-codex/install.ts";

const ROOT = fromFileUrl(new URL("../", import.meta.url));
const HOOKS = Deno.readTextFileSync(join(ROOT, "scripts/install-hooks.sh"));
const RULES = Deno.readTextFileSync(join(ROOT, "codex/rules/web-jam-tools.rules"));
const PRESERVED = `model = "gpt-6.1-sol"
model_reasoning_effort = "high"
personality = "pragmatic"
sandbox_mode = "workspace-write"
[projects."/x"]
trust_level = "trusted"
[tui]
notifications = true
[tui.status_line]
enabled = true
[hooks.state."/home/u/.codex/hooks.json:session_start:0:0"]
trusted_hash = "sha256:abc"
[mcp_servers.example]
command = "/opt/mcp"
[[hooks.PreToolUse]]
matcher = "Bash"
[[hooks.PreToolUse.hooks]]
type = "command"
command = "/opt/other/hook.sh"
`;

function snapshot(path: string): Record<string, string> {
  const result: Record<string, string> = {};
  function walk(directory: string): void {
    for (const entry of Deno.readDirSync(directory)) {
      const file = join(directory, entry.name);
      const key = file.slice(path.length + 1);
      if (entry.isSymlink) result[key] = `link:${Deno.readLinkSync(file)}`;
      else if (entry.isDirectory) {
        result[key] = "directory";
        walk(file);
      } else result[key] = Deno.readTextFileSync(file);
    }
  }
  walk(path);
  return result;
}

function fixture(run: (home: string, repo: string) => void): void {
  const temporary = Deno.makeTempDirSync({ prefix: "install-codex-test-" });
  const home = join(temporary, "home");
  const repo = join(temporary, "repo");
  try {
    for (
      const dir of [home, join(repo, "scripts"), join(repo, "codex/rules"), join(repo, "skills")]
    ) {
      Deno.mkdirSync(dir, { recursive: true });
    }
    Deno.writeTextFileSync(join(repo, "scripts/install-hooks.sh"), HOOKS);
    Deno.copyFileSync(join(ROOT, "scripts/agent-alert.sh"), join(repo, "scripts/agent-alert.sh"));
    Deno.writeTextFileSync(join(repo, "codex/rules/web-jam-tools.rules"), RULES);
    Deno.mkdirSync(join(repo, "hooks"));
    Deno.copyFileSync(
      join(ROOT, "hooks/codex-permission-alert.sh"),
      join(repo, "hooks/codex-permission-alert.sh"),
    );
    for (const entry of Deno.readDirSync(join(ROOT, "skills"))) {
      if (entry.isDirectory) Deno.mkdirSync(join(repo, "skills", entry.name));
    }
    Deno.mkdirSync(join(home, ".claude/hooks"), { recursive: true });
    for (const groups of Object.values(readHookRegistrations(HOOKS, home))) {
      for (const group of groups) {
        const name = group.hooks[0].command.split("/").at(-1)!.slice(0, -1);
        Deno.writeTextFileSync(join(home, ".claude/hooks", name), "#!/bin/sh\nexit 0\n");
        if (name === "codex-permission-alert.sh") {
          Deno.copyFileSync(join(repo, "hooks", name), join(home, ".claude/hooks", name));
          Deno.chmodSync(join(home, ".claude/hooks", name), 0o755);
        }
      }
    }
    Deno.copyFileSync(
      join(repo, "scripts/agent-alert.sh"),
      join(home, ".claude/hooks/agent-alert.sh"),
    );
    Deno.chmodSync(join(home, ".claude/hooks/agent-alert.sh"), 0o755);
    run(home, repo);
  } finally {
    Deno.removeSync(temporary, { recursive: true });
  }
}

function putConfig(home: string, text: string): string {
  const path = join(home, ".codex/config.toml");
  Deno.mkdirSync(dirname(path), { recursive: true });
  Deno.writeTextFileSync(path, text);
  return path;
}

function capture(run: () => number): { code: number; output: string } {
  const messages: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = console.error = (...args: unknown[]) => messages.push(args.join(" "));
  try {
    return { code: run(), output: messages.join("\n") };
  } finally {
    console.log = log;
    console.error = error;
  }
}

Deno.test("permission handler repairs duplicates and legacy while preserving unrelated handlers", () => {
  fixture((home, repo) => {
    const current = hookCommand(join(home, ".claude/hooks/codex-permission-alert.sh"));
    const legacy = `${home}/.claude/hooks/agent-alert.sh codex prompt`;
    const handler = (command: string) =>
      `[[hooks.PermissionRequest.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(command)}\n`;
    const path = putConfig(
      home,
      `[[hooks.PermissionRequest]]\nmatcher = ".*"\n${handler(legacy)}${handler(current)}${
        handler(current)
      }${handler("/opt/personal.sh")}`,
    );
    assertEquals(installCodex({ home, repo }), 0);
    const after = Deno.readTextFileSync(path);
    const groups =
      (parse(after).hooks as Record<string, { hooks: { command: string }[] }[]>).PermissionRequest;
    assertEquals(
      groups.flatMap((g) => g.hooks.map((h) => h.command)).sort(),
      [current, "/opt/personal.sh"].sort(),
    );
    assertEquals(installCodex({ home, repo }), 0);
    assertEquals(Deno.readTextFileSync(path), after);
    assertEquals(installCodex({ home, repo, check: true }), 0);
  });
});

Deno.test("conflicting permission alert is refused before any writes", () => {
  fixture((home, repo) => {
    putConfig(
      home,
      `[[hooks.PermissionRequest]]\nmatcher = ".*"\n[[hooks.PermissionRequest.hooks]]\ntype = "command"\ncommand = "/other/agent-alert.sh codex prompt"\n`,
    );
    const before = snapshot(home);
    const result = capture(() => installCodex({ home, repo }));
    assertEquals(result.code, 1);
    assertStringIncludes(result.output, "conflicting Codex permission alert source");
    assertEquals(snapshot(home), before);
  });
});

Deno.test("changed or non-executable installed permission handler prevents writes", () => {
  fixture((home, repo) => {
    const handler = join(home, ".claude/hooks/codex-permission-alert.sh");
    Deno.writeTextFileSync(handler, "#!/bin/sh\nexit 1\n");
    const before = snapshot(home);
    assertEquals(capture(() => installCodex({ home, repo })).code, 1);
    assertEquals(snapshot(home), before);
    Deno.copyFileSync(join(repo, "hooks/codex-permission-alert.sh"), handler);
    Deno.chmodSync(handler, 0o644);
    const missingMode = snapshot(home);
    assertEquals(capture(() => installCodex({ home, repo, check: true })).code, 1);
    assertEquals(snapshot(home), missingMode);
  });
});

Deno.test("missing alert sender prevents registration and is reported by check", () => {
  fixture((home, repo) => {
    Deno.removeSync(join(home, ".claude/hooks/agent-alert.sh"));
    const before = snapshot(home);
    for (const check of [true, false]) {
      const result = capture(() => installCodex({ home, repo, check }));
      assertEquals(result.code, 1);
      assertStringIncludes(result.output, "agent-alert.sh");
      assertEquals(snapshot(home), before);
    }
  });
});

Deno.test("separate Codex hook file is preserved and conflicting alert refuses installation", () => {
  fixture((home, repo) => {
    const path = join(home, ".codex/hooks.json");
    Deno.mkdirSync(dirname(path), { recursive: true });
    const other = {
      hooks: {
        PermissionRequest: [{
          matcher: ".*",
          hooks: [{ type: "command", command: "/opt/personal-hook.sh" }],
        }],
      },
    };
    Deno.writeTextFileSync(path, JSON.stringify(other));
    assertEquals(installCodex({ home, repo }), 0);
    assertEquals(JSON.parse(Deno.readTextFileSync(path)), other);
    other.hooks.PermissionRequest[0].hooks[0].command = "/opt/agent-alert.sh codex prompt";
    Deno.writeTextFileSync(path, JSON.stringify(other));
    const before = snapshot(home);
    const result = capture(() => installCodex({ home, repo }));
    assertEquals(result.code, 1);
    assertStringIncludes(result.output, "conflicting Codex permission alert source");
    assertEquals(snapshot(home), before);
    Deno.writeTextFileSync(path, "{");
    const invalid = snapshot(home);
    const check = capture(() => installCodex({ home, repo, check: true }));
    assertEquals(check.code, 1);
    assertStringIncludes(check.output, "cannot inspect permission hooks");
    assertEquals(snapshot(home), invalid);
  });
});

Deno.test("fresh home: exact nested registrations, matcher fidelity, sandbox and regular rules", () => {
  fixture((home, repo) => {
    assertEquals(installCodex({ home, repo }), 0);
    const text = Deno.readTextFileSync(join(home, ".codex/config.toml"));
    const config = parse(text);
    assertEquals(config.sandbox_mode, "danger-full-access");
    const expected = {
      SessionStart: [
        "notes-sync-reminder.sh",
        "backlog-groom-reminder.sh",
        "backup-refusal-reminder.sh",
        "hook-install-drift-reminder.sh",
        "permission-wildcard-drift-reminder.sh",
      ].map((name) => ["startup|resume", name]),
      PreToolUse: [
        ["Bash", "semver-push-reminder.sh"],
        ["Bash", "block-secret-dumps.sh"],
        ["Bash", "block-secret-literals.sh"],
        ["Bash", "block-dangerous-git-deploy.sh"],
        ["Bash", "gh-api-guard.sh"],
        ["Bash|mcp__.*", "block-irreversible-operations.sh"],
        ["Bash", "fmt-push-guard.sh"],
        ["Bash", "block-agy-non-flash-model.sh"],
        ["Bash|Edit|Write", "block-human-only-credentials.sh"],
        ["Bash|Edit|Write", "feature-branch-guard.sh"],
        ["mcp__codex_apps__gmail_.*", "haiku-only-gmail-gate.sh"],
        ["Bash|mcp__.*__issue_write", "require-model-label-on-issue-create.sh"],
        ["Write|Edit|NotebookEdit", "block-out-of-tree-write.sh"],
        ["Bash|Write|Edit|NotebookEdit", "opus-delegation-gate.sh"],
        ["Bash|mcp__.*__(issue_write|sub_issue_write)", "require-approval-token-on-issue-write.sh"],
        ["Bash", "block-raw-gh-write.sh"],
        ["Bash", "block-canonical-clone-change.sh"],
        ["Bash", "block-backend-mutation.sh"],
        ["Bash", "block-private-folder-read.sh"],
        // Codex reads files only through its shell tool (web-jam-tools#1860).
        ["Bash", "block-personal-numbers-read.sh"],
        ["Bash|Edit|Write|NotebookEdit", "block-production-media-change.sh"],
        [
          "Bash|(?:mcp__.*__)?(issue_write|pull_request_review_write|add_comment_to_pending_review|add_reply_to_pull_request_comment|update_issue_comment|add_issue_comment)",
          "check-issue-citation-on-write.sh",
        ],
        [".*", "block-tool-after-question.sh"],
        ["mcp__codex_apps__gmail_.*", "block-codex-gmail-write.sh"],
      ],
      PostToolUse: [
        ["Bash", "scan-output-for-secrets.sh"],
        ["Write|Edit", "regenerate-memory-index.sh"],
      ],
      Stop: [[undefined, "require-issue-citation-titles.sh"], [
        undefined,
        "require-clear-communication.sh",
      ]],
      // The prompt check is a UserPromptSubmit hook on Codex (web-jam-tools#1861).
      UserPromptSubmit: [[undefined, "block-personal-numbers-prompt.sh"]],
      PermissionRequest: [[".*", "codex-permission-alert.sh"]],
    };
    const hooks = config.hooks as Record<string, { matcher?: string; hooks: unknown[] }[]>;
    for (const event of EVENTS) {
      assertStringIncludes(text, `[[hooks.${event}.hooks]]`);
      assertEquals(
        hooks[event],
        expected[event].map(([matcher, name]) => ({
          ...(matcher === undefined ? {} : { matcher }),
          hooks: [{ type: "command", command: hookCommand(join(home, ".claude/hooks", name!)) }],
        })),
      );
    }
    assertEquals(hooks.SessionEnd, undefined);
    const path = join(home, ".codex/rules/web-jam-tools.rules");
    assert(Deno.lstatSync(path).isFile);
    assertEquals(Deno.readTextFileSync(path), RULES);
  });
});

Deno.test("installed Gmail matchers select both spellings of every operation and no other connector", () => {
  const operations = [
    "apply_labels_to_emails",
    "archive_emails",
    "batch_modify_email",
    "batch_read_email",
    "batch_read_email_threads",
    "bulk_label_matching_emails",
    "create_draft",
    "create_label",
    "delete_emails",
    "forward_emails",
    "get_profile",
    "list_drafts",
    "list_labels",
    "read_attachment",
    "read_email",
    "read_email_thread",
    "search_email_ids",
    "search_emails",
    "send_draft",
    "send_email",
    "update_draft",
    // Names the fence refuses must reach it too.
    "",
    "_create_draft",
    "unknown",
    "constructor",
    "list_sending_addresses",
    "set_label_color",
  ];
  fixture((home, repo) => {
    assertEquals(installCodex({ home, repo }), 0);
    const config = parse(Deno.readTextFileSync(join(home, ".codex/config.toml")));
    const groups = (config.hooks as {
      PreToolUse: { matcher: string; hooks: { command: string }[] }[];
    }).PreToolUse;
    for (const script of ["block-codex-gmail-write.sh", "haiku-only-gmail-gate.sh"]) {
      const matchers = groups
        .filter((group) => group.hooks.some((hook) => hook.command.includes(script)))
        .map((group) => group.matcher);
      assertEquals(matchers.length, 1, script);
      const whole = new RegExp(`^(?:${matchers[0]})$`);
      for (const operation of operations) {
        for (const prefix of ["mcp__codex_apps__gmail_", "mcp__codex_apps__gmail__"]) {
          assert(whole.test(prefix + operation), `${script}: ${prefix + operation}`);
        }
      }
      for (const other of ["mcp__gmail__send_email", "mcp__codex_apps__google_drive_list_files"]) {
        assertEquals(whole.test(other), false, `${script}: ${other}`);
      }
    }
  });
});

Deno.test("unmanaged values and files survive; repeat install/check preserve every byte", () => {
  fixture((home, repo) => {
    const path = putConfig(home, PRESERVED);
    const originals = parse(PRESERVED);
    const protectedFiles = [
      ".codex/hooks.json",
      ".codex/rules/default.rules",
      ".codex/skills/.system/keep",
      ".agents/AGENTS.md",
    ];
    for (const file of protectedFiles) {
      Deno.mkdirSync(dirname(join(home, file)), { recursive: true });
      Deno.writeTextFileSync(
        join(home, file),
        file === ".codex/hooks.json"
          ? '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"reaper-check"}]}]}}'
          : "keep me\n",
      );
    }
    const protectedBefore = snapshot(home);
    assertEquals(installCodex({ home, repo }), 0);
    const installed = parse(Deno.readTextFileSync(path));
    for (
      const key of [
        "model",
        "model_reasoning_effort",
        "personality",
        "projects",
        "tui",
        "mcp_servers",
      ]
    ) {
      assertEquals(installed[key], originals[key]);
    }
    const hooks = installed.hooks as Record<string, unknown>;
    assertEquals(hooks.state, (originals.hooks as Record<string, unknown>).state);
    assertEquals(
      (hooks.PreToolUse as unknown[])[0],
      (originals.hooks as Record<string, unknown[]>).PreToolUse[0],
    );
    assertEquals(Deno.readTextFileSync(path).match(/^sandbox_mode\s*=/gm)?.length, 1);
    const before = snapshot(home);
    assertEquals(installCodex({ home, repo }), 0);
    assertEquals(installCodex({ home, repo, check: true }), 0);
    assertEquals(snapshot(home), before);
    for (const file of protectedFiles) assertEquals(protectedBefore[file], snapshot(home)[file]);
  });
});

Deno.test("invalid TOML, missing hook, missing rules and unreadable arrays refuse before any writes", () => {
  for (const problem of ["toml", "hook", "rules", "array"]) {
    fixture((home, repo) => {
      if (problem === "toml") putConfig(home, "model = ");
      if (problem === "hook") Deno.removeSync(join(home, ".claude/hooks/block-raw-gh-write.sh"));
      if (problem === "rules") Deno.removeSync(join(repo, "codex/rules/web-jam-tools.rules"));
      if (problem === "array") {
        Deno.writeTextFileSync(join(repo, "scripts/install-hooks.sh"), "# no arrays\n");
      }
      const before = snapshot(home);
      for (const check of [false, true]) {
        const result = capture(() => installCodex({ home, repo, check }));
        assertEquals(result.code, 1);
        assertStringIncludes(result.output, "REFUSED:");
        if (problem === "toml") {
          assertStringIncludes(result.output, join(home, ".codex/config.toml"));
        }
        if (problem === "hook") {
          assertStringIncludes(result.output, "block-raw-gh-write.sh");
          assertStringIncludes(result.output, "run scripts/install-hooks.sh first");
        }
        assertEquals(snapshot(home), before);
      }
    });
  }
});

Deno.test("links every shared skill including Gmail; no agents folder; conflicted skill is skipped", () => {
  for (const conflict of [false, true]) {
    fixture((home, repo) => {
      if (conflict) Deno.mkdirSync(join(home, ".codex/skills/pr-review"), { recursive: true });
      const result = capture(() => installCodex({ home, repo }));
      assertEquals(result.code, conflict ? 1 : 0);
      const files = snapshot(home);
      assert(!Object.keys(files).some((path) => path.startsWith(".agents")));
      assertEquals(
        files[".codex/skills/handle-gmails"],
        `link:${join(repo, "skills/handle-gmails")}`,
      );
      assertEquals(files[".codex/skills/director"], `link:${join(repo, "skills/director")}`);
      for (const entry of Deno.readDirSync(join(repo, "skills"))) {
        if (!entry.isDirectory) continue;
        const target = join(home, ".codex/skills", entry.name);
        if (conflict && entry.name === "pr-review") {
          assert(Deno.lstatSync(target).isDirectory);
          assertStringIncludes(result.output, `SKIPPED: ${target}`);
        } else assertEquals(Deno.readLinkSync(target), join(repo, "skills", entry.name));
      }
      assert(Deno.lstatSync(join(home, ".codex/rules/web-jam-tools.rules")).isFile);
      assertEquals(
        parse(Deno.readTextFileSync(join(home, ".codex/config.toml"))).sandbox_mode,
        "danger-full-access",
      );
    });
  }
});

Deno.test("rules source changes: check reports drift without writing; install replaces copied bytes", () => {
  fixture((home, repo) => {
    assertEquals(installCodex({ home, repo }), 0);
    const updated = RULES + "\n# updated source\n";
    Deno.writeTextFileSync(join(repo, "codex/rules/web-jam-tools.rules"), updated);
    const before = snapshot(home);
    const result = capture(() => installCodex({ home, repo, check: true }));
    assertEquals(result.code, 1);
    assertStringIncludes(result.output, "DRIFT: rules file");
    assertEquals(snapshot(home), before);
    assertEquals(installCodex({ home, repo }), 0);
    assertEquals(Deno.readTextFileSync(join(home, ".codex/rules/web-jam-tools.rules")), updated);
  });
});

Deno.test("check on empty home names all missing components and creates nothing", () => {
  fixture((home, repo) => {
    const empty = Deno.makeTempDirSync({ prefix: "codex-empty-" });
    try {
      // Required hooks are fixtures at a separate home; no Codex file exists there.
      const before = snapshot(home);
      const result = capture(() => installCodex({ home, repo, check: true }));
      assertEquals(result.code, 1);
      for (const name of ["rules file", "hook registration", "sandbox_mode", "skill"]) {
        assertStringIncludes(result.output, name);
      }
      assertEquals(snapshot(home), before);
      // A literally empty home has missing prerequisites: refusal creates nothing.
      const emptyResult = capture(() => installCodex({ home: empty, repo, check: true }));
      assertEquals(emptyResult.code, 1);
      for (
        const name of ["rules file", "hook registration", "sandbox_mode", "skill", "missing hook"]
      ) {
        assertStringIncludes(emptyResult.output, name);
      }
      assertEquals(snapshot(empty), {});
    } finally {
      Deno.removeSync(empty, { recursive: true });
    }
  });
});

Deno.test("array additions, changed and removed registrations flow through without installer edits", () => {
  fixture((home, repo) => {
    assertEquals(installCodex({ home, repo }), 0);
    const changed = HOOKS.replace(
      "PRE_TOOL_USE_HOOKS=(",
      'PRE_TOOL_USE_HOOKS=(\n  "Read|Bash::extra.sh"',
    )
      .replace('"Bash::block-secret-dumps.sh"', '"Bash|Read::block-secret-dumps.sh"')
      .replace('  "Bash::block-secret-literals.sh"\n', "");
    Deno.writeTextFileSync(join(repo, "scripts/install-hooks.sh"), changed);
    Deno.writeTextFileSync(join(home, ".claude/hooks/extra.sh"), "exit 0\n");
    const before = snapshot(home);
    assertEquals(capture(() => installCodex({ home, repo, check: true })).code, 1);
    assertEquals(snapshot(home), before);
    assertEquals(installCodex({ home, repo }), 0);
    const hooks = parse(Deno.readTextFileSync(join(home, ".codex/config.toml"))).hooks as Record<
      string,
      unknown
    >;
    assertEquals(hooks.PreToolUse, readHookRegistrations(changed, home).PreToolUse);
    assertEquals(installCodex({ home, repo, check: true }), 0);
  });
});

Deno.test("mixed hook groups retain unrelated handlers; quotes in home are shell-safe", () => {
  const home = "/home/o'brien";
  const wanted = readHookRegistrations(HOOKS, home);
  const source =
    `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${
      JSON.stringify(hookCommand(join(home, ".claude/hooks/old.sh")))
    }\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "/opt/other/hook.sh"\n`;
  const result = updateConfig(source, wanted, home);
  const hooks = parse(result.text).hooks as Record<
    string,
    { hooks: { type: string; command: string }[] }[]
  >;
  assertEquals(hooks.PreToolUse[0].hooks, [{ type: "command", command: "/opt/other/hook.sh" }]);
  assertEquals(updateConfig(result.text, wanted, home).text, result.text);
  assertStringIncludes(wanted.Stop[0].hooks[0].command, "'\\''");
});

Deno.test("literal array reader rejects shell expansion, malformed entries and missing arrays", () => {
  for (
    const replacement of [
      '"Bash::$(command).sh"',
      '"Bash::bad/name.sh"',
      '"::extra.sh"',
      '"Bash::one.sh::two.sh"',
    ]
  ) {
    let failed = false;
    try {
      readHookRegistrations(
        HOOKS.replace('"Bash::semver-push-reminder.sh"', replacement),
        "/tmp/home",
      );
    } catch {
      failed = true;
    }
    assert(failed, replacement);
  }
  const start = HOOKS.slice(HOOKS.indexOf("SESSION_START_HOOKS=("));
  assertEquals(
    readHookRegistrations(start, "/tmp/home").SessionStart,
    readHookRegistrations(HOOKS, "/tmp/home").SessionStart,
  );
  assertEquals(
    readHookRegistrations(
      HOOKS.replace("PRE_TOOL_USE_HOOKS=(", "PRE_TOOL_USE_HOOKS=(\n# comment"),
      "/tmp/home",
    ).PreToolUse,
    readHookRegistrations(HOOKS, "/tmp/home").PreToolUse,
  );
});

Deno.test("non-regular config and directory targets refuse without writes; rules symlink becomes regular", () => {
  for (const path of [".codex/config.toml", ".codex/rules/web-jam-tools.rules", ".codex/skills"]) {
    fixture((home, repo) => {
      Deno.mkdirSync(dirname(join(home, path)), { recursive: true });
      if (path.endsWith("skills")) Deno.writeTextFileSync(join(home, path), "conflict");
      else Deno.mkdirSync(join(home, path));
      const before = snapshot(home);
      assertEquals(capture(() => installCodex({ home, repo })).code, 1);
      assertEquals(snapshot(home), before);
    });
  }
  fixture((home, repo) => {
    Deno.mkdirSync(join(home, ".codex/rules"), { recursive: true });
    const target = join(home, ".codex/rules/web-jam-tools.rules");
    Deno.symlinkSync(join(repo, "codex/rules/web-jam-tools.rules"), target);
    assertEquals(installCodex({ home, repo }), 0);
    assert(Deno.lstatSync(target).isFile);
  });
});

Deno.test("CLI handles help, invalid arguments and isolated --home install/check; worktree links target clone", () => {
  assertEquals(capture(() => main(["--help"])).code, 0);
  assertEquals(capture(() => main(["--unknown"])).code, 1);
  assertEquals(capture(() => main(["--home"])).code, 1);
  fixture((home) => {
    assertEquals(main(["--home", home]), 0);
    assertEquals(main(["--check", "--home", home]), 0);
    let canonical = ROOT.replace(/\/$/, "");
    if (Deno.lstatSync(join(ROOT, ".git")).isFile) {
      const git = Deno.readTextFileSync(join(ROOT, ".git")).trim().slice(8);
      const common = Deno.readTextFileSync(join(git, "commondir")).trim();
      canonical = dirname(resolve(git, common));
    }
    assertEquals(
      Deno.readLinkSync(join(home, ".codex/skills/pr-review")),
      join(canonical, "skills/pr-review"),
    );
  });
});

// Review fixes: config.toml is edited in place, so nothing the installer does not manage can
// change in form or meaning.

const COMMENTED = `# my settings
model = "gpt-6.1-sol"
last_checked = 2026-10-01T07:32:00-04:00
ratio = 1.0
released = 1979-05-27

# projects I trust
[projects."/x"]
trust_level = "trusted" # inline note
`;
const SANDBOX = 'sandbox_mode = "danger-full-access"\n';
const OTHER_HOOK = `
# note for my hook
[[hooks.PreToolUse]]
matcher = "Bash"

[[hooks.PreToolUse.hooks]]
type = "command"
command = "/opt/other/hook.sh"
`;

Deno.test("unmanaged text survives byte for byte: comments, an offset date-time, a float and a plain date", () => {
  fixture((home, repo) => {
    const path = putConfig(home, COMMENTED);
    assertEquals(installCodex({ home, repo }), 0);
    const installed = Deno.readTextFileSync(path);
    assert(installed.startsWith(SANDBOX + COMMENTED));
    assertEquals(
      (parse(installed).hooks as Record<string, unknown>).PreToolUse,
      readHookRegistrations(HOOKS, home).PreToolUse,
    );
    assertEquals(installCodex({ home, repo }), 0);
    assertEquals(installCodex({ home, repo, check: true }), 0);
    assertEquals(Deno.readTextFileSync(path), installed);
  });
});

Deno.test("an update replaces only the installer's own tables; an unrelated table and its comment stay as written", () => {
  fixture((home, repo) => {
    const path = putConfig(home, COMMENTED);
    assertEquals(installCodex({ home, repo }), 0);
    Deno.writeTextFileSync(path, Deno.readTextFileSync(path) + OTHER_HOOK);
    const changed = HOOKS.replace(
      "PRE_TOOL_USE_HOOKS=(",
      'PRE_TOOL_USE_HOOKS=(\n  "Read|Bash::extra.sh"',
    ).replace(
      "STOP_HOOKS=(require-issue-citation-titles.sh require-clear-communication.sh)",
      "STOP_HOOKS=(require-clear-communication.sh)",
    );
    Deno.writeTextFileSync(join(repo, "scripts/install-hooks.sh"), changed);
    Deno.writeTextFileSync(join(home, ".claude/hooks/extra.sh"), "exit 0\n");
    assertEquals(installCodex({ home, repo }), 0);
    const updated = Deno.readTextFileSync(path);
    assert(updated.startsWith(SANDBOX + COMMENTED));
    assertStringIncludes(updated, OTHER_HOOK);
    const wanted = readHookRegistrations(changed, home);
    const hooks = parse(updated).hooks as Record<string, { hooks: unknown[] }[]>;
    assertEquals(hooks.PreToolUse[0].hooks, [{ type: "command", command: "/opt/other/hook.sh" }]);
    assertEquals(hooks.PreToolUse.slice(1), wanted.PreToolUse);
    assertEquals(hooks.Stop, wanted.Stop);
    assertEquals(updated.match(/require-issue-citation-titles\.sh/g), null);
    assertEquals(installCodex({ home, repo, check: true }), 0);
    assertEquals(Deno.readTextFileSync(path), updated);
  });
});

Deno.test("sandbox_mode is set on its own line: replaced where it stands, quoted key and CRLF included", () => {
  const home = "/tmp/home";
  const wanted = readHookRegistrations(HOOKS, home);
  for (
    const source of [
      '# top\nmodel = "m"\nsandbox_mode = "workspace-write"\n\n[tui]\nnotifications = true\n',
      '"sandbox_mode" = "read-only"\n[tui]\nnotifications = true\n',
      'model = "m"\r\nsandbox_mode = "workspace-write"\r\n[tui]\r\nnotifications = true\r\n',
    ]
  ) {
    const { text } = updateConfig(source, wanted, home);
    const result = parse(text);
    assertEquals(result.sandbox_mode, "danger-full-access");
    assertEquals(result.tui, { notifications: true });
    assertEquals(text.match(/sandbox_mode/g)?.length, 1);
    for (const line of source.split("\n")) {
      if (!line.includes("sandbox_mode")) assertStringIncludes(text, line);
    }
    assertEquals(updateConfig(text, wanted, home).text, text);
  }
});

Deno.test("installer hook tables that cannot be edited in place are refused and nothing is written", () => {
  const home = "/tmp/home";
  const wanted = readHookRegistrations(HOOKS, home);
  const old = JSON.stringify(hookCommand(join(home, ".claude/hooks/old.sh")));
  for (
    const source of [
      // The whole event written as an inline array.
      `[hooks]\nPreToolUse = [{ matcher = "Bash", hooks = [{ type = "command", command = ${old} }] }]\n`,
      // The handlers written as an inline array.
      `[[hooks.PreToolUse]]\nmatcher = "Bash"\nhooks = [{ type = "command", command = ${old} }]\n`,
      // A comment inside the installer's own table.
      `[[hooks.Stop]]\n\n[[hooks.Stop.hooks]]\n# stray\ntype = "command"\ncommand = ${old}\n`,
    ]
  ) {
    assertThrows(
      () => updateConfig(source, wanted, home),
      Error,
      "cannot update the file in place",
    );
  }
  fixture((fixtureHome, repo) => {
    const inline = `[hooks]\nStop = [{ hooks = [{ type = "command", command = ${
      JSON.stringify(hookCommand(join(fixtureHome, ".claude/hooks/old.sh")))
    } }] }]\n`;
    putConfig(fixtureHome, inline);
    const before = snapshot(fixtureHome);
    for (const check of [false, true]) {
      const result = capture(() => installCodex({ home: fixtureHome, repo, check }));
      assertEquals(result.code, 1);
      assertStringIncludes(result.output, "REFUSED:");
      assertStringIncludes(result.output, join(fixtureHome, ".codex/config.toml"));
      assertEquals(snapshot(fixtureHome), before);
    }
  });
});

Deno.test("a skipped skill is reported with the same message by --check and by an install", () => {
  fixture((home, repo) => {
    Deno.mkdirSync(join(home, ".codex/skills/pr-review"), { recursive: true });
    const message = `SKIPPED: ${
      join(home, ".codex/skills/pr-review")
    }: existing path is not the canonical skill link`;
    const checked = capture(() => installCodex({ home, repo, check: true }));
    assertEquals(checked.code, 1);
    assertStringIncludes(checked.output, message);
    const installed = capture(() => installCodex({ home, repo }));
    assertEquals(installed.code, 1);
    assertStringIncludes(installed.output, message);
    // Everything else is in place, so only the skipped skill is left to report.
    const again = capture(() => installCodex({ home, repo, check: true }));
    assertEquals(again.code, 1);
    assertEquals(again.output, message);
  });
});

const GMAIL_APP = "apps.connector_2128aebfecb84f64a069897515042a44";
const SEND_TOOLS = ["send_email", "send_draft", "forward_emails"];
const GMAIL_DISABLED = SEND_TOOLS.map((tool) => `\n[${GMAIL_APP}.tools.${tool}]\nenabled = false\n`)
  .join("");
const OTHER_SEND_DISABLED = SEND_TOOLS.slice(1).map((tool) =>
  `\n[${GMAIL_APP}.tools.${tool}]\nenabled = false\n`
).join("");

/** A fully installed temporary home, with only the Gmail policy removed for each case. */
function gmailFixture(run: (home: string, repo: string, baseline: string) => void): void {
  fixture((home, repo) => {
    assertEquals(capture(() => installCodex({ home, repo })).code, 0);
    const installed = Deno.readTextFileSync(join(home, ".codex/config.toml"));
    assert(installed.endsWith(GMAIL_DISABLED));
    run(home, repo, installed.slice(0, -GMAIL_DISABLED.length));
  });
}

interface GmailSwitchCase {
  name: string;
  source: string;
  expected?: string;
  drift: string[];
  topLevel?: boolean;
}

const GMAIL_CASES: GmailSwitchCase[] = [
  { name: "no apps entry", source: "", expected: GMAIL_DISABLED, drift: SEND_TOOLS },
  {
    name: "all three explicit tables disabled",
    source: GMAIL_DISABLED,
    expected: GMAIL_DISABLED,
    drift: [],
  },
  ...[
    { name: "enabled true", value: "true", suffix: "" },
    { name: "enabled true with a comment", value: "true", suffix: " # note" },
    { name: "enabled has a string value", value: '"no"', suffix: "" },
  ].map(({ name, value, suffix }) => ({
    name,
    source: `\n[${GMAIL_APP}.tools.send_email]\nenabled = ${value}${suffix}\n` +
      OTHER_SEND_DISABLED,
    expected: `\n[${GMAIL_APP}.tools.send_email]\nenabled = false${suffix}\n` +
      OTHER_SEND_DISABLED,
    drift: ["send_email"],
  })),
  {
    name: "explicit table missing enabled",
    source: `\n[${GMAIL_APP}.tools.send_email]\n# keep this note\napproval_mode = "prompt"\n` +
      OTHER_SEND_DISABLED,
    expected:
      `\n[${GMAIL_APP}.tools.send_email]\nenabled = false\n# keep this note\napproval_mode = "prompt"\n` +
      OTHER_SEND_DISABLED,
    drift: ["send_email"],
  },
  {
    name: "all three dotted keys disabled",
    source: SEND_TOOLS.map((tool) => `${GMAIL_APP}.tools.${tool}.enabled = false\n`).join(""),
    expected: SEND_TOOLS.map((tool) => `${GMAIL_APP}.tools.${tool}.enabled = false\n`).join(""),
    drift: [],
    topLevel: true,
  },
  {
    name: "dotted key enabled is refused",
    source: `${GMAIL_APP}.tools.send_email.enabled = true\n`,
    drift: ["send_email"],
    topLevel: true,
  },
  {
    name: "inline apps table is refused",
    source: "apps = { }\n",
    drift: SEND_TOOLS,
    topLevel: true,
  },
  ...[
    {
      name: "disabled read tool is preserved",
      table: `${GMAIL_APP}.tools.read_email`,
      value: false,
    },
    {
      name: "ineffective gmail-prefixed key is preserved",
      table: `${GMAIL_APP}.tools.gmail_send_email`,
      value: false,
    },
    {
      name: "another connector is preserved",
      table: "apps.connector_0000.tools.send_email",
      value: true,
    },
  ].map(({ name, table, value }) => ({
    name,
    source: `\n[${table}]\nenabled = ${value}\n`,
    expected: `\n[${table}]\nenabled = ${value}\n` + GMAIL_DISABLED,
    drift: SEND_TOOLS,
  })),
];

for (const example of GMAIL_CASES) {
  Deno.test(`Gmail switch case: ${example.name}`, () => {
    gmailFixture((home, repo, baseline) => {
      const source = example.topLevel ? example.source + baseline : baseline + example.source;
      const path = putConfig(home, source);
      const before = snapshot(home);
      const checked = capture(() => installCodex({ home, repo, check: true }));
      assertEquals(checked.code, example.drift.length ? 1 : 0);
      for (const tool of example.drift) {
        assertStringIncludes(checked.output, `${GMAIL_APP}.tools.${tool}.enabled`);
      }
      assertEquals(snapshot(home), before, "check mode must never write");
      const installed = capture(() => installCodex({ home, repo }));
      if (example.expected === undefined) {
        assertEquals(installed.code, 1);
        assertStringIncludes(installed.output, "REFUSED:");
        assertStringIncludes(installed.output, "by hand");
        assertEquals(snapshot(home), before, "a refusal must not write any file");
        return;
      }
      assertEquals(installed.code, 0, installed.output);
      const expected = example.topLevel ? example.expected + baseline : baseline + example.expected;
      assertEquals(Deno.readTextFileSync(path), expected, "all unmanaged bytes must survive");
      const connector =
        (parse(expected).apps as Record<string, { tools: Record<string, unknown> }>)[
          GMAIL_APP.slice("apps.".length)
        ];
      for (const tool of SEND_TOOLS) {
        assertEquals((connector.tools[tool] as Record<string, unknown>).enabled, false);
      }
      const current = snapshot(home);
      assertEquals(capture(() => installCodex({ home, repo })).code, 0);
      assertEquals(capture(() => installCodex({ home, repo, check: true })).code, 0);
      assertEquals(snapshot(home), current, "repeat installation must be byte-identical");
    });
  });
}

Deno.test("Gmail switches preserve quoted keys, hash characters, CRLF and unrelated apps", () => {
  gmailFixture((home, repo, baseline) => {
    const source = baseline + OTHER_SEND_DISABLED +
      `\n["apps" . '${GMAIL_APP.slice(5)}' . tools . "send_email"]\r\n` +
      `  'enabled'  =  "no # quoted"  # retained note\r\n` +
      'description = "untouched"';
    const expected = source.replace('"no # quoted"', "false");
    const path = putConfig(home, source);
    const result = capture(() => installCodex({ home, repo }));
    assertEquals(result.code, 0, result.output);
    assertEquals(Deno.readTextFileSync(path), expected);
    assertEquals(capture(() => installCodex({ home, repo, check: true })).code, 0);
  });
});

Deno.test("Gmail table and enabled text inside multiline strings are not edited", () => {
  gmailFixture((home, repo, baseline) => {
    const decoy = `example = '''\n[${GMAIL_APP}.tools.send_email]\nenabled = true\n'''\n`;
    const source = decoy + baseline + OTHER_SEND_DISABLED +
      `\n[${GMAIL_APP}.tools.send_email]\nenabled = true # real\n`;
    const expected = decoy + baseline + OTHER_SEND_DISABLED +
      `\n[${GMAIL_APP}.tools.send_email]\nenabled = false # real\n`;
    const path = putConfig(home, source);
    const result = capture(() => installCodex({ home, repo }));
    assertEquals(result.code, 0, result.output);
    assertEquals(Deno.readTextFileSync(path), expected);
  });
});

Deno.test("Gmail switches refuse non-table ancestors and unsafe nested representations without writes", () => {
  for (
    const source of [
      "apps = []\n",
      `[apps]\n${GMAIL_APP.slice(5)} = false\n`,
      `[${GMAIL_APP}]\ntools = "no"\n`,
      `[${GMAIL_APP}.tools]\nsend_email = false\n`,
      `[apps]\n${GMAIL_APP.slice(5)} = {}\n`,
      `[${GMAIL_APP}]\ntools = {}\n`,
      `[${GMAIL_APP}.tools]\nsend_email = { enabled = true }\n`,
      `[${GMAIL_APP}.tools.send_email]\nenabled = """\nno\n"""\n`,
    ]
  ) {
    fixture((home, repo) => {
      putConfig(home, source);
      const before = snapshot(home);
      for (const check of [false, true]) {
        const result = capture(() => installCodex({ home, repo, check }));
        assertEquals(result.code, 1, source);
        assertStringIncludes(result.output, `${GMAIL_APP}.tools.send_email.enabled`);
        assertStringIncludes(result.output, "by hand");
        assertEquals(snapshot(home), before);
      }
    });
  }
});

Deno.test("Codex registrations leave out the Claude Code only subagent cap hooks (web-jam-tools#708)", () => {
  const registrations = readHookRegistrations(HOOKS, "/home/u");
  const commands = Object.values(registrations).flat().flatMap((r) =>
    r.hooks.map((h) => h.command)
  );
  for (
    const name of [
      "cap-concurrent-subagents.sh",
      "track-subagent-start.sh",
      "track-subagent-stop.sh",
    ]
  ) {
    assert(!commands.some((c) => c.includes(name)), `${name} must not be registered on Codex`);
  }
  assert(!(EVENTS as readonly string[]).some((event) => event.startsWith("Subagent")));
});

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { createIssueAndVerify, type ExecDeps } from "../src/create-issue/lib.ts";
import { withClaudeSigningFixture } from "./support/claude_signing_fixture.ts";
import { withSigningFixture } from "./support/codex_signing_fixture.ts";
import {
  AGY_IDENTITIES,
  AGY_NEGATIVE_CONTROLS,
  NEON_XHIGH,
  withAgySigningFixture,
} from "./support/agy_signing_fixture.ts";

const script = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
let sequence = 0;
const fakeGh = `#!/usr/bin/env bash
set -euo pipefail
if [ "$1 $2" = "issue view" ]; then
  if [ -f "$TEST_EDITED" ] && [ "\${TEST_FAILURE:-}" = "unreadable" ]; then echo null; else cat "$TEST_ISSUE"; fi
elif [ "$1 $2" = "issue edit" ]; then
  if [ "\${TEST_FAILURE:-}" = "edit" ]; then echo "fixture edit failed" >&2; exit 1; fi
  echo edit >> "$TEST_EDITED"
  shift 3
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --add-label)
        if [ "\${TEST_FAILURE:-}" = "drop" ]; then
          jq --arg v "$2" '.labels = [{name:$v}]' "$TEST_ISSUE" > "$TEST_ISSUE.tmp"
        else
          jq --arg v "$2" '.labels = ((.labels + [{name:$v}]) | unique_by(.name))' "$TEST_ISSUE" > "$TEST_ISSUE.tmp"
        fi
        mv "$TEST_ISSUE.tmp" "$TEST_ISSUE"; shift 2 ;;
      --remove-label)
        if [ "\${TEST_FAILURE:-}" != "mismatch" ]; then
          jq --arg v "$2" '.labels |= map(select(.name != $v))' "$TEST_ISSUE" > "$TEST_ISSUE.tmp"
          mv "$TEST_ISSUE.tmp" "$TEST_ISSUE"
        fi
        shift 2 ;;
      *) shift ;;
    esac
  done
elif [ "$1" = "api" ]; then echo '[]'
elif [ "$1 $2" = "pr list" ]; then :
else echo "unexpected fixture gh call" >&2; exit 1
fi
`;

async function command(args: string[], cwd: string) {
  const result = await new Deno.Command(args[0], {
    args: args.slice(1),
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout);
}

async function setupFixture(
  labels: string[],
  identity: Record<string, string>,
  author?: string,
  failure?: string,
) {
  const home = await Deno.makeTempDir({ prefix: "wjt-1468-" });
  const repo = `Fixture1468-${Deno.pid}-${sequence++}`;
  const cwd = `${home}/${repo}`;
  await Deno.mkdir(cwd);
  const issuePath = `${home}/issue.json`;
  await Deno.writeTextFile(
    issuePath,
    JSON.stringify({
      title: "Record working model",
      body: "Feature spec",
      comments: [],
      labels: labels.map((name) => ({ name })),
    }),
  );
  await Deno.writeTextFile(`${home}/gh`, fakeGh);
  await Deno.chmod(`${home}/gh`, 0o755);
  await command(["git", "init", "-b", "dev"], cwd);
  await command(["git", "config", "user.name", "Fixture"], cwd);
  await command(["git", "config", "user.email", "fixture@example.com"], cwd);
  await Deno.writeTextFile(`${cwd}/README.md`, "fixture\n");
  await command(["git", "add", "README.md"], cwd);
  await command(["git", "-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture"], cwd);
  await command(["git", "remote", "add", "origin", cwd], cwd);
  const args = [script, "--setup-only"];
  if (author) args.push("--author", author);
  args.push(`${repo}#1468`);
  try {
    const result = await new Deno.Command("bash", {
      args,
      cwd,
      clearEnv: true,
      env: {
        HOME: home,
        PATH: `${home}:${Deno.env.get("PATH") ?? ""}`,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
        AGY_WEBJAM_ROOT: home,
        TEST_ISSUE: issuePath,
        TEST_EDITED: `${home}/edited`,
        TEST_FAILURE: failure ?? "",
        ...identity,
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      code: result.code,
      edits: await Deno.readTextFile(`${home}/edited`).then(
        (log) => log.trim().split("\n").length,
        (error) => {
          if (error instanceof Deno.errors.NotFound) return 0;
          throw error;
        },
      ),
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
      labels: JSON.parse(await Deno.readTextFile(issuePath)).labels.map((l: { name: string }) =>
        l.name
      ),
      branches: await command([
        "git",
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads/agy/",
      ], cwd),
    };
  } finally {
    const worktrees = await command(["git", "worktree", "list", "--porcelain"], cwd);
    for (const match of worktrees.matchAll(/^worktree (.+)$/gm)) {
      if (match[1] !== cwd) await command(["git", "worktree", "remove", match[1]], cwd);
    }
    await Deno.remove(home, { recursive: true });
  }
}

async function withModel(
  model: string,
  test: (env: Record<string, string>, author?: string) => Promise<void>,
) {
  if (model === "Sol" || model === "Terra" || model === "Astra") {
    const slug = { Sol: "gpt-6.2-sol", Terra: "gpt-6.1-terra", Astra: "gpt-6.3-astra" }[model];
    await withSigningFixture(async (_options, env, path) => {
      await Deno.writeTextFile(
        path,
        JSON.stringify({
          type: "turn_context",
          payload: { model: slug },
        }) + "\n",
      );
      // A contradictory typed author must never replace the recorded Codex model.
      await test(env, "Claude Code — Claude Haiku 5.5");
    });
  } else if (model === "Opus" || model === "Sonnet" || model === "Fable") {
    const [author, recorded] = {
      Opus: ["Opus", "claude-opus-5-6"],
      Sonnet: ["Sonnet 5.6", "claude-sonnet-5-6"],
      Fable: ["Fable 5.2", "claude-fable-5-2"],
    }[model];
    await withClaudeSigningFixture(
      [recorded],
      (_options, env) => test(env, `Claude Code — ${author}`),
    );
  } else {
    const identity = AGY_IDENTITIES.find((value) => value.author.endsWith(model));
    if (!identity) throw new Error(`missing fixture ${model}`);
    await withAgySigningFixture(async (_options, env) => {
      await test(env, "agy — Gemini Hydrogen");
    }, identity);
  }
}

for (
  const labels of [["Sol"], ["Opus"], ["Sol", "Opus"], ["Opus", "Sol"], ["Astra"], ["Astra", "Sol"]]
) {
  Deno.test(`recorded Astra claims ${labels.join("/")} and preserves unrelated labels`, async () => {
    await withModel("Astra", async (env, author) => {
      const result = await setupFixture([...labels, "bug"], env, author);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.edits, labels.length === 1 && labels[0] === "Astra" ? 0 : 1);
      assertEquals(result.labels.sort(), ["Astra", "bug"]);
      assertStringIncludes(result.stdout, "Setup verified the author as Codex — GPT-6.3 Astra");
      assertStringIncludes(result.branches, "agy/1468-");
    });
  });
}

for (const model of ["gpt-6.2-astra", undefined]) {
  Deno.test(`Astra setup rejects ${model ?? "missing session evidence"} before an edit`, async () => {
    await withSigningFixture(async (_options, env, path) => {
      await Deno.writeTextFile(
        path,
        model ? JSON.stringify({ type: "turn_context", payload: { model } }) + "\n" : "",
      );
      const result = await setupFixture(["Sol"], env, "Codex — GPT-6.3 Astra");
      assertEquals(result.code, 1);
      assertEquals(result.edits, 0);
      assertEquals(result.branches, "");
    });
  });
}

for (const failure of ["edit", "unreadable", "mismatch", "drop"]) {
  Deno.test(`Astra refuses unverified top-lane setup on ${failure}`, async () => {
    await withModel("Astra", async (env, author) => {
      const result = await setupFixture(["Sol", "bug"], env, author, failure);
      assertEquals(result.code, 1);
      assertEquals(result.branches, "");
    });
  });
}

for (const lane of [["Sol", "Opus"], ["Hydrogen"], ["Terra", "Sonnet"], ["Neon"], ["Carbon"]]) {
  for (const model of lane) {
    if (model === "Sol") continue;
    for (const label of lane) {
      Deno.test(`setup records ${model} working ${label} without a model override`, async () => {
        await withModel(model, async (env, author) => {
          const result = await setupFixture([label, "Josh", "bug"], env, author);
          assertEquals(result.code, 0, result.stderr);
          assertEquals(result.labels.sort(), [model, "Josh", "bug"].sort());
          assertStringIncludes(result.stdout, "=== GEMINI-TASK READY ===");
          assertStringIncludes(result.stdout, "Setup verified the author as");
          assertEquals(result.stdout.includes("This agy launch exports FORCED_PR_AUTHOR"), false);
          assertStringIncludes(result.branches, "agy/1468-");
        });
      });
    }
  }
}

for (
  const [model, labels] of [
    ["Opus", ["Sol", "Opus"]],
    ["Terra", ["Terra", "Sonnet"]],
  ] as const
) {
  Deno.test(`setup collapses optional lane labels ${labels.join("/")}`, async () => {
    await withModel(model, async (env, author) => {
      const result = await setupFixture([...labels, "Josh"], env, author);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.labels.sort(), [model, "Josh"].sort());
    });
  });
}

Deno.test("setup refuses an issue still labeled with retired Argon before any branch exists", async () => {
  await withModel("Hydrogen", async (env, author) => {
    const result = await setupFixture(["Argon", "Hydrogen", "Josh"], env, author);
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, "retired model label (Argon)");
    assertEquals(result.branches, "");
  });
});

Deno.test("agy Sonnet uses its recorded identity for everyday-lane setup", async () => {
  await withAgySigningFixture(async (_options, env) => {
    const result = await setupFixture(["Terra", "Josh"], env, "agy — Gemini Argon");
    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.labels.sort(), ["Sonnet", "Josh"].sort());
  }, AGY_IDENTITIES.find((value) => value.label === "Sonnet")!);
});

for (const model of ["Sol", "Fable", "agy Opus"]) {
  Deno.test(`setup refuses held ${model} before any label edit or branch`, async () => {
    const verify = async (env: Record<string, string>, author?: string) => {
      const labels = model === "agy Opus" ? ["Opus"] : [model, "bug"];
      const result = await setupFixture(labels, env, author);
      assertEquals(result.code, 1);
      assertStringIncludes(result.stderr, "unavailable for new work");
      assertEquals(result.labels, labels);
      assertEquals(result.edits, 0);
      assertEquals(result.branches, "");
    };
    if (model === "agy Opus") {
      await withAgySigningFixture(
        (_options, env) => verify(env),
        AGY_IDENTITIES.find((value) => value.label === "Opus")!,
      );
    } else await withModel(model, verify);
  });
}

for (
  const [author, recorded, label] of [
    ["Claude Code — Claude Opus 5.6 (High)", "claude-opus-5-6", "Opus"],
    ["Claude Code — Claude Sonnet 5.6 (High)", "claude-sonnet-5-6", "Sonnet"],
    ["Claude Code — Claude Haiku 5.5 (High)", "claude-haiku-5-5", "Haiku"],
  ]
) {
  Deno.test(`setup accepts the signed author ${author}`, async () => {
    await withClaudeSigningFixture([recorded], async (_options, env) => {
      const result = await setupFixture([label, "Josh"], env, author);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.labels.sort(), [label, "Josh"].sort());
      assertStringIncludes(result.stdout, `Setup verified the author as ${author}`);
      assertStringIncludes(result.branches, "agy/1468-");
    });
  });
}

for (const failure of ["edit", "unreadable", "mismatch"]) {
  Deno.test(`setup ${failure} label update refuses before any branch exists`, async () => {
    await withModel("Opus", async (env, author) => {
      const result = await setupFixture(["Sol", "Josh"], env, author, failure);
      assertEquals(result.code, 1);
      assertStringIncludes(result.stderr, "Refused setup for Fixture1468-");
      assertEquals(result.branches, "");
    });
  });
}

for (
  const [model, labels, message] of [
    ["Astra", ["Sol", "Fable"], "ask Josh"],
    ["Astra", ["Sol", "Helium"], "ask Josh"],
    ["Opus", ["Astra"], "ask Josh"],
    ["Opus", ["Terra"], "ask Josh"],
    ["Opus", ["Hydrogen"], "ask Josh"],
    ["Opus", ["Fable"], "ask Josh"],
    ["Opus", ["Mystery", "Josh"], "ask Josh"],
    // "Claiming an existing mixed-lane issue": the working model's own label is absent.
    ["Terra", ["Sonnet", "Hydrogen"], "cannot take labels [Sonnet, Hydrogen]; ask Josh"],
    ["Opus", ["Hydrogen", "Sonnet"], "cannot take labels [Hydrogen, Sonnet]; ask Josh"],
    ["Sonnet", ["Sonnet", "Argon"], "retired model label (Argon)"],
    ["Sonnet", ["Sonnet", "Hydrogen", "Argon"], "retired model label (Argon)"],
  ] as const
) {
  Deno.test(`setup refuses ${model} on ${labels.join("/")} before branching`, async () => {
    await withModel(model, async (env, author) => {
      const result = await setupFixture([...labels], env, author);
      assertEquals(result.code, 1);
      assertEquals(result.branches, "");
      assertEquals(result.labels, labels);
      assertStringIncludes(result.stderr, message);
    });
  });
}

// "Claiming an existing mixed-lane issue": the working model's own label claims the issue.
for (
  const [model, labels, kept] of [
    ["Sonnet", ["Sonnet", "Hydrogen"], ["Sonnet"]],
    ["Hydrogen", ["Hydrogen", "Sonnet", "bug"], ["Hydrogen", "bug"]],
    ["Terra", ["Terra", "Sonnet", "Hydrogen"], ["Terra"]],
    ["Opus", ["Sonnet", "Hydrogen", "Opus"], ["Opus"]],
    ["Opus", ["Opus", "Hydrogen"], ["Opus"]],
    ["Opus", ["Opus", "Terra"], ["Opus"]],
    ["Terra", ["Sonnet"], ["Terra"]],
  ] as const
) {
  Deno.test(`setup lets ${model} claim ${labels.join("/")} without a question`, async () => {
    await withModel(model, async (env, author) => {
      const result = await setupFixture([...labels], env, author);
      assertEquals(result.code, 0, result.stderr);
      assertEquals(result.labels.sort(), [...kept].sort());
      assertEquals(result.stderr.includes("ask Josh"), false);
      assertStringIncludes(result.branches, "agy/1468-");
    });
  });
}

Deno.test("the issue filer still refuses a Sonnet and Hydrogen label set", async () => {
  const commands: string[][] = [];
  const reads: string[] = [];
  const deps: ExecDeps = {
    runCmd: (cmd) => {
      commands.push(cmd);
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    readFileText: (path) => {
      reads.push(path);
      return Promise.resolve("");
    },
  };
  await assertRejects(
    () =>
      createIssueAndVerify(
        {
          repo: "WebJamApps/web-jam-tools",
          title: "Mixed-lane label fixture",
          bodyFile: "/nonexistent/body.md",
          labels: ["Sonnet", "Hydrogen"],
        },
        deps,
        () => {
          throw new Error("the approval check must not run after a label refusal");
        },
      ),
    Error,
    "forbidden model-label combination",
  );
  assertEquals(commands, [], "no command, GitHub included, may run after a label refusal");
  assertEquals(reads, [], "the body file is not read after a label refusal");
});

Deno.test("a mixed-lane claim that loses a non-model label refuses before branching", async () => {
  await withModel("Sonnet", async (env, author) => {
    const result = await setupFixture(["Sonnet", "Hydrogen", "bug"], env, author, "drop");
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, "could not be verified (including non-model labels)");
    assertEquals(result.branches, "");
  });
});

Deno.test("setup refuses absent or contradictory recorded identity before branching", async () => {
  const contexts: Record<string, string>[] = [
    {},
    { WJT_SURFACE: "agy" },
    { CODEX_THREAD_ID: "invalid" },
    { CODEX_THREAD_ID: "invalid", CLAUDE_CODE_SESSION_ID: "fixture" },
  ];
  for (const env of contexts) {
    const result = await setupFixture(["Sol"], env, "Codex — GPT-6.2 Sol");
    assertEquals(result.code, 1);
    assertEquals(result.branches, "");
  }
});

async function runArgOrderCase(
  buildArgs: (repo: string) => string[],
  options: {
    initialLabels?: string[];
    withTargetRepo?: boolean;
    headlessStub?: boolean;
    retrySonnet?: boolean;
    identityEnv?: Record<string, string>;
  } = {},
) {
  const home = await Deno.makeTempDir({ prefix: "wjt-1975-" });
  const repo = `Fixture1975-${Deno.pid}-${sequence++}`;
  const initRepo = async (name: string) => {
    const dir = `${home}/${name}`;
    await Deno.mkdir(dir);
    await command(["git", "init", "-b", "dev"], dir);
    await command(["git", "config", "user.name", "Fixture"], dir);
    await command(["git", "config", "user.email", "fixture@example.com"], dir);
    await Deno.writeTextFile(`${dir}/README.md`, "fixture\n");
    await command(["git", "add", "README.md"], dir);
    await command(["git", "-c", "core.hooksPath=/dev/null", "commit", "-m", "fixture"], dir);
    await command(["git", "remote", "add", "origin", dir], dir);
    return dir;
  };
  const cwd = await initRepo(repo);
  const targetDir = options.withTargetRepo ? await initRepo("TargetRepo") : undefined;
  const issuePath = `${home}/issue.json`;
  const ghCalledPath = `${home}/gh-called`;
  await Deno.writeTextFile(
    issuePath,
    JSON.stringify({
      title: "Setup arg order",
      body: "Feature spec",
      comments: [],
      labels: (options.initialLabels ?? ["Opus"]).map((name) => ({ name })),
    }),
  );
  const ghScript = options.headlessStub
    ? fakeGh.replace(
      'elif [ "$1 $2" = "pr list" ]; then :',
      `elif [ "$1 $2" = "pr list" ]; then
  for a in "$@"; do if [ "$a" = "--head" ]; then echo "123"; exit 0; fi; done
elif [ "$1 $2" = "pr view" ]; then
  echo -e "Closes #1975\\n\\n🤖 Work by agy — ${
        options.retrySonnet ? "Claude Sonnet 5.5" : "Gemini Hydrogen"
      }"`,
    )
    : fakeGh;
  await Deno.writeTextFile(
    `${home}/gh`,
    ghScript.replace("set -euo pipefail", 'set -euo pipefail\ntouch "$TEST_GH_CALLED"'),
  );
  await Deno.chmod(`${home}/gh`, 0o755);
  if (options.headlessStub) {
    await Deno.writeTextFile(
      `${home}/agy`,
      `#!/usr/bin/env bash
echo "$2|\${FORCED_PR_AUTHOR:-probe}" >> "$HOME/agy-attempts"
if [ "$3" = "-p" ]; then exit 0; fi
if [ "${!!options.retrySonnet}" = true ] && [ ! -f "$HOME/crashed" ]; then
  touch "$HOME/crashed"
  exit 1
fi
git commit --allow-empty -m "feat: stub" >/dev/null 2>&1 || true
`,
    );
    await Deno.chmod(`${home}/agy`, 0o755);
  }
  try {
    const result = await new Deno.Command("bash", {
      args: [script, ...buildArgs(repo)],
      cwd,
      clearEnv: true,
      env: {
        HOME: home,
        PATH: `${home}:${Deno.env.get("PATH") ?? ""}`,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
        AGY_WEBJAM_ROOT: home,
        AGY_MODELS: "Gemini 4 Hydrogen (High)",
        ...(options.identityEnv ?? { CLAUDE_CODE_SESSION_ID: "fixture" }),
        TEST_ISSUE: issuePath,
        TEST_EDITED: `${home}/edited`,
        TEST_GH_CALLED: ghCalledPath,
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const ghCalled = await Deno.stat(ghCalledPath).then(() => true, () => false);
    const branchDir = targetDir ?? cwd;
    return {
      code: result.code,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
      ghCalled,
      starts: await Deno.readTextFile(`${home}/agy-attempts`).then(
        (text) => text.trim().split("\n"),
        (error) => {
          if (error instanceof Deno.errors.NotFound) return [];
          throw error;
        },
      ),
      targetDir,
      labels: JSON.parse(await Deno.readTextFile(issuePath)).labels.map((l: { name: string }) =>
        l.name
      ),
      branches: await command([
        "git",
        "for-each-ref",
        "--format=%(refname:short)",
        "refs/heads/agy/",
      ], branchDir),
    };
  } finally {
    for (const dir of targetDir ? [cwd, targetDir] : [cwd]) {
      const worktrees = await command(["git", "worktree", "list", "--porcelain"], dir);
      for (const match of worktrees.matchAll(/^worktree (.+)$/gm)) {
        if (match[1] !== dir) await command(["git", "worktree", "remove", match[1]], dir);
      }
    }
    await Deno.remove(home, { recursive: true });
  }
}

for (
  const [name, buildArgs] of [
    [
      'row 1: --setup-only --author "Claude Code — Opus" Repo#fixture',
      (repo: string) => ["--setup-only", "--author", "Claude Code — Opus", `${repo}#1975`],
    ],
    [
      'row 2: --setup-only Repo#fixture --author "Claude Code — Opus"',
      (repo: string) => ["--setup-only", `${repo}#1975`, "--author", "Claude Code — Opus"],
    ],
    [
      'row 3: Repo#fixture --setup-only --author="Claude Code — Opus"',
      (repo: string) => [`${repo}#1975`, "--setup-only", "--author=Claude Code — Opus"],
    ],
  ] as const
) {
  Deno.test(`setup arg order (${name}) records Opus`, async () => {
    const result = await runArgOrderCase(buildArgs, { initialLabels: ["Sol"] });
    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.labels, ["Opus"]);
    assertStringIncludes(result.stdout, "=== GEMINI-TASK READY ===");
    assertStringIncludes(result.branches, "agy/1975-");
  });
}

Deno.test("setup arg order (row 4: --setup-only Repo#fixture --repo TargetRepo --no-land) sets target repo and NO_LAND=1", async () => {
  await withAgySigningFixture(async (_options, identityEnv) => {
    const setupRes = await runArgOrderCase(
      (repo) => ["--setup-only", `${repo}#1975`, "--repo", "TargetRepo", "--no-land"],
      { initialLabels: ["Hydrogen"], withTargetRepo: true, identityEnv },
    );
    assertEquals(setupRes.code, 0, setupRes.stderr);
    assertStringIncludes(setupRes.stdout, `MAIN_CLONE: ${setupRes.targetDir} (untouched)`);
    assertStringIncludes(setupRes.branches, "agy/1975-");

    const headlessRes = await runArgOrderCase(
      (repo) => ["--headless", `${repo}#1975`, "--repo=TargetRepo", "--no-land"],
      { withTargetRepo: true, headlessStub: true, identityEnv },
    );
    assertEquals(headlessRes.code, 0, headlessRes.stderr);
    assertStringIncludes(
      headlessRes.stdout,
      "(--no-land specified — skipped checkout into main clone",
    );
  }, AGY_IDENTITIES[2]);
});

for (
  const [name, buildArgs, expectedToken] of [
    [
      "row 5: --setup-only Repo#fixture stray-arg",
      (repo: string) => ["--setup-only", `${repo}#1975`, "stray-arg"],
      "stray-arg",
    ],
    [
      "row 6: --setup-only Repo#fixture --bogus",
      (repo: string) => ["--setup-only", `${repo}#1975`, "--bogus"],
      "--bogus",
    ],
    [
      "row 7: --setup-only --bogus Repo#fixture",
      (repo: string) => ["--setup-only", "--bogus", `${repo}#1975`],
      "--bogus",
    ],
    [
      "row 8a: --setup-only Repo#fixture --author",
      (repo: string) => ["--setup-only", `${repo}#1975`, "--author"],
      "--author",
    ],
    [
      "row 8b: --setup-only Repo#fixture --author=",
      (repo: string) => ["--setup-only", `${repo}#1975`, "--author="],
      "--author",
    ],
    [
      "row 8c: --author --setup-only Repo#fixture",
      (repo: string) => ["--author", "--setup-only", `${repo}#1975`],
      "--author",
    ],
    [
      "row 9a: --setup-only Repo#fixture --repo",
      (repo: string) => ["--setup-only", `${repo}#1975`, "--repo"],
      "--repo",
    ],
    [
      "row 9b: --setup-only Repo#fixture --repo=",
      (repo: string) => ["--setup-only", `${repo}#1975`, "--repo="],
      "--repo",
    ],
    [
      "row 9c: --setup-only --repo --no-land Repo#fixture",
      (repo: string) => ["--setup-only", "--repo", "--no-land", `${repo}#1975`],
      "--repo",
    ],
    [
      "row 10: --setup-only (missing issue argument)",
      () => ["--setup-only"],
      "--author",
    ],
  ] as const
) {
  Deno.test(`setup arg parser refuses (${name}) before git or gh`, async () => {
    const result = await runArgOrderCase(buildArgs);
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, expectedToken);
    if (name.startsWith("row 10:")) {
      assertStringIncludes(result.stderr, "Usage:");
    }
    assertEquals(result.ghCalled, false);
    assertEquals(result.branches, "");
  });
}

// web-jam-tools#1878, "Signing from agy’s model record": Neon XHigh claims a Neon issue as Neon, and
// each negative control stops setup before any label edit or branch.
Deno.test("agy Neon XHigh setup records Neon from its recorded conversation", async () => {
  await withAgySigningFixture(async (_options, env) => {
    const result = await setupFixture(["Neon", "Josh"], env);
    assertEquals(result.code, 0, result.stderr);
    assertEquals(result.labels.sort(), ["Josh", "Neon"]);
    assertStringIncludes(result.branches, "agy/1468-");
  }, NEON_XHIGH);
});

Deno.test("the shell probes and retries Sonnet High with its matching signed author", async () => {
  const model = "Claude Sonnet 5.5 (High)";
  const author = "agy — Claude Sonnet 5.5";
  const result = await runArgOrderCase((repo) => ["--headless", `${repo}#1975`, "--no-land"], {
    headlessStub: true,
    retrySonnet: true,
    initialLabels: ["Sonnet"],
    identityEnv: { AGY_MODELS: model },
  });
  assertEquals(result.code, 0, result.stderr);
  assertEquals(result.starts, [`${model}|probe`, `${model}|${author}`, `${model}|${author}`]);
});

Deno.test("the shell rejects any held entry before a probe, branch or issue read", async () => {
  for (
    const [selection, reason] of [
      ["claude-opus-5-5-high", "unsupported or on hold"],
      ["Claude Opus 5.5 (High)", "unsupported or on hold"],
      ["claude-opus-5-5-xhigh", "unsupported or on hold"],
      ["Claude Opus 5.5 (Medium)", "unsupported or on hold"],
      ["Claude Sonnet 5.5 (High)|Claude Opus 5.5 (High)", "unsupported or on hold"],
      ["Gemini 4 Neon (XHigh)|Claude Opus 5.5 (XHigh)", "unsupported or on hold"],
      ["Claude Sonnet 5.5 (High)|", "unsupported or on hold"],
      ["Claude Sonnet 5.5 (High)\nClaude Opus 5.5 (High)", "unsupported or on hold"],
      ["claude-sonnet-5-5", "cannot be started or signed here"],
      ["claude-sonnet-5-60", "cannot be started or signed here"],
      ["claude-opus-5-6-extra", "cannot be started or signed here"],
    ]
  ) {
    const result = await runArgOrderCase((repo) => ["--headless", `${repo}#1975`], {
      identityEnv: { AGY_MODELS: selection },
      headlessStub: true,
    });
    assertEquals(result.code, 1);
    assertStringIncludes(result.stderr, reason, selection);
    assertEquals(result.starts, []);
    assertEquals(result.ghCalled, false);
    assertEquals(result.branches, "");
  }
});

for (const control of AGY_NEGATIVE_CONTROLS.filter(({ inProcessOnly }) => !inProcessOnly)) {
  Deno.test(`agy Neon XHigh setup refuses with ${control.name} before any write`, async () => {
    await withAgySigningFixture(async (options, env, recordPath) => {
      await control.apply(env, recordPath, options);
      const result = await setupFixture(["Sonnet", "Josh"], env);
      assertEquals(result.code, 1, result.stdout);
      assertStringIncludes(result.stderr, control.reason);
      assertEquals(result.labels, ["Sonnet", "Josh"]);
      assertEquals(result.branches, "");
    }, NEON_XHIGH);
  });
}

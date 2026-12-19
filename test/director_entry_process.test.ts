import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { readRun, runPaths, saveRecord, withFileLock } from "../src/director/store.ts";
import { installCodex } from "../src/install-codex/install.ts";
import { readHookRegistrations } from "../src/install-codex/hooks.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";

Deno.test("scoped installed command starts a local PR run with no provider", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const actual = fromFileUrl(new URL("../", import.meta.url));
    const home = fx.env(SESSION_A).HOME;
    const root = join(home, "WebJamApps/web-jam-tools");
    await Deno.mkdir(join(root, "skills/director"), { recursive: true });
    for (const name of ["scripts", "src", "hooks", "codex"]) {
      await Deno.symlink(join(actual, name), join(root, name));
    }
    await Deno.symlink(join(actual, "skills/fix-labels"), join(root, "skills/fix-labels"));
    for (const name of ["deno.json", "deno.lock"]) {
      await Deno.copyFile(join(actual, name), join(root, name));
    }
    await Deno.copyFile(
      join(actual, "skills/director/SKILL.md"),
      join(root, "skills/director/SKILL.md"),
    );
    const hooksDir = join(home, ".claude/hooks");
    await Deno.mkdir(hooksDir, { recursive: true });
    const installer = await Deno.readTextFile(join(actual, "scripts/install-hooks.sh"));
    for (const groups of Object.values(readHookRegistrations(installer, home))) {
      for (const group of groups) {
        const name = group.hooks[0].command.split("/").at(-1)!.slice(0, -1);
        await Deno.writeTextFile(join(hooksDir, name), "#!/bin/sh\nexit 0\n");
      }
    }
    assertEquals(installCodex({ home, repo: root }), 0);
    assertEquals(installCodex({ home, repo: root, check: true }), 0);
    assertEquals(
      await Deno.readLink(join(home, ".codex/skills/director")),
      join(root, "skills/director"),
    );
    const sessions = join(home, ".codex/sessions/2026/12/18");
    await Deno.mkdir(sessions, { recursive: true });
    await Deno.copyFile(fx.sessionPath(SESSION_A), join(sessions, `rollout-${SESSION_A}.jsonl`));
    const bin = join(fx.root, "bin");
    await Deno.mkdir(bin);
    for (const name of ["gdbus", "notify-send"]) {
      await Deno.writeTextFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const fake = join(bin, "codex");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fake);
    const parent = fromFileUrl(new URL("./support/director_entry_parent.ts", import.meta.url));
    const env = {
      ...fx.env(SESSION_A),
      CODEX_HOME: join(home, ".codex"),
      PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
    };
    const resultPath = join(fx.root, "result.json");
    const started = await new Deno.Command("setsid", {
      args: [
        "-f",
        fake,
        "run",
        "-A",
        parent,
        root,
        resultPath,
        "start-prs",
        "WebJamApps/web-jam-tools",
        "PR queue",
      ],
      cwd: root,
      clearEnv: true,
      env,
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals(started.code, 0);
    let result: { code: number; stdout: string; stderr: string } | undefined;
    for (let i = 0; i < 100 && !result; i++) {
      try {
        result = JSON.parse(await Deno.readTextFile(resultPath));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert(result);
    assertEquals(result.code, 0, result.stderr);
    const run = JSON.parse(result.stdout);
    assertEquals(run.scope.kind, "prs");
    const store = { stateDir: join(fx.env(SESSION_A).HOME, ".local/state/web-jam-tools/director") };
    await withFileLock(runPaths(run.runId, store).lock, async () => {
      const saved = await readRun(run.runId, store);
      assert("record" in saved);
      await saveRecord({ ...saved.record, status: "paused" }, store);
    }, store);
    // The watcher polls at most every 15 seconds and leaves when this fixture pauses the run.
    await new Promise((resolve) => setTimeout(resolve, 16_000));
  }));

Deno.test("installed entry point plans and hands off an urgent issue using offline sources", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
    const actual = fromFileUrl(new URL("../", import.meta.url));
    const home = fx.env(SESSION_A).HOME, root = join(home, "WebJamApps/web-jam-tools");
    await Deno.mkdir(join(root, "skills/director"), { recursive: true });
    for (const name of ["scripts", "src", "hooks", "codex"]) {
      await Deno.symlink(join(actual, name), join(root, name));
    }
    await Deno.symlink(join(actual, "skills/fix-labels"), join(root, "skills/fix-labels"));
    for (const name of ["deno.json", "deno.lock", "skills/director/SKILL.md"]) {
      await Deno.copyFile(join(actual, name), join(root, name));
    }
    const hooksDir = join(home, ".claude/hooks");
    await Deno.mkdir(hooksDir, { recursive: true });
    for (
      const groups of Object.values(
        readHookRegistrations(
          await Deno.readTextFile(join(actual, "scripts/install-hooks.sh")),
          home,
        ),
      )
    ) {
      for (const group of groups) {
        await Deno.writeTextFile(
          join(hooksDir, group.hooks[0].command.split("/").at(-1)!.slice(0, -1)),
          "#!/bin/sh\nexit 0\n",
        );
      }
    }
    assertEquals(installCodex({ home, repo: root }), 0);
    assertEquals(installCodex({ home, repo: root, check: true }), 0);
    const codexHome = join(home, ".codex"), sessions = join(codexHome, "sessions/2026/12/18");
    await Deno.mkdir(sessions, { recursive: true });
    const transcript = join(sessions, `rollout-${SESSION_A}.jsonl`);
    await Deno.copyFile(fx.sessionPath(SESSION_A), transcript);
    const now = new Date(), reset = Math.floor(now.getTime() / 1000) + 3600;
    for (
      const event of [
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "list_agents",
            status: "completed",
            call_id: "list",
            arguments: "{}",
          },
        },
        {
          type: "response_item",
          timestamp: now.toISOString(),
          payload: {
            type: "function_call_output",
            call_id: "list",
            output: JSON.stringify({ agents: [{ agent_name: "/root", agent_status: "running" }] }),
          },
        },
        {
          type: "event_msg",
          timestamp: now.toISOString(),
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 10, resets_at: reset },
              secondary: { used_percent: 10, resets_at: reset },
            },
          },
        },
      ]
    ) await Deno.writeTextFile(transcript, JSON.stringify(event) + "\n", { append: true });
    await Deno.writeTextFile(
      join(codexHome, "models_cache.json"),
      JSON.stringify({
        models: [{ slug: "gpt-6.1-terra", supported_reasoning_levels: [{ effort: "high" }] }],
      }),
    );
    const tier = join(
      home,
      "Dropbox/web-jam-llms/Token_Savings/model-tier-order-design-2026-10-02.md",
    );
    await Deno.mkdir(join(home, "Dropbox/web-jam-llms/Token_Savings"), { recursive: true });
    const labels = [...loadModelLabels()].filter((name) => name !== "Astra");
    await Deno.writeTextFile(tier, `## The tier order\n\n**${labels.join(" → ")} → Astra**\n`);
    const issue = {
      repository_url: "https://api.github.com/repos/WebJamApps/web-jam-tools",
      number: 17,
      title: "Fixture issue",
      body: "A fixture",
      state: "open",
      type: null,
      labels: [{ name: "Terra" }],
      issue_field_values: [{
        issue_field_name: "Priority",
        value: 1,
        single_select_option: { id: 1, name: "Urgent" },
      }],
      issue_dependencies_summary: { total_blocked_by: 0, blocked_by: 0 },
    };
    const bin = join(fx.root, "bin");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\ncase "$*" in\n  *"issues?state=open"*) printf '%s\\n' '${
        JSON.stringify([[issue]])
      }' ;;\n  *"dependencies/blocked_by"*) printf '%s\\n' '[[]]' ;;\n  *"issues/17"*) printf '%s\\n' '${
        JSON.stringify(issue)
      }' ;;\n  *"pulls?state=all"*) printf '%s\\n' '[[]]' ;;\n  "pr list "*) printf '%s\\n' '[]' ;;\n  *) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      join(bin, "git"),
      `#!/bin/sh\ncase "$*" in\n  "remote get-url origin") printf '%s\\n' 'https://github.com/WebJamApps/web-jam-tools.git' ;;\n  "for-each-ref "*|"ls-remote "*) exit 0 ;;\n  *) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    for (const name of ["gdbus", "notify-send"]) {
      await Deno.writeTextFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    await Deno.writeTextFile(join(bin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const fake = join(bin, "codex");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fake);
    const parent = fromFileUrl(new URL("./support/director_entry_parent.ts", import.meta.url));
    const env = {
      ...fx.env(SESSION_A),
      CODEX_HOME: codexHome,
      PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
    };
    const started = await new Deno.Command("setsid", {
      args: ["-f", fake, "run", "-A", parent, root, "--server", fx.root],
      cwd: root,
      clearEnv: true,
      env: { ...env, DIRECTOR_TEST_DETACHED: "1" },
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals(started.code, 0);
    let counter = 0;
    async function execute(args: string[], input?: unknown) {
      const number = counter++, resultPath = join(fx.root, `result-${number}.json`);
      await Deno.writeTextFile(
        join(fx.root, `request-${number}.json`),
        JSON.stringify({
          args,
          ...(input ? { input: JSON.stringify(input) } : {}),
        }),
      );
      let result: { code: number; stdout: string; stderr: string } | undefined;
      for (let i = 0; i < 200 && !result; i++) {
        try {
          result = JSON.parse(await Deno.readTextFile(resultPath));
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      assert(result);
      assertEquals(result.code, 0, `${args[0]}: ${result.stderr}`);
      return JSON.parse(result.stdout);
    }
    const run = await execute(["start-urgent", "WebJamApps/web-jam-tools", "Urgent fixtures"]);
    try {
      const challenge = await execute(["challenge-plan", run.runId]);
      await execute(["attest-plan", run.runId], {
        digest: challenge.digest,
        places: 2,
        minimums: { codex: 0.1 },
        choices: [{
          key: "webjamapps/web-jam-tools#17",
          worker: "gpt-6.1-terra",
          tool: "codex",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      });
      const plan = await execute(["plan", run.runId]);
      assertEquals(plan[0].status, "candidate");
      const result = await execute([
        "handoff-codex",
        run.runId,
        "WebJamApps/web-jam-tools",
        "17",
        root,
        "gpt-6.1-terra",
        "high",
        "Work the fixture",
      ]);
      assert(result);
      const resumed = await execute(["resume", run.runId]);
      assertEquals(resumed.kind, "reconciled");
      assertEquals(resumed.record.recoveryHolds, ["webjamapps/web-jam-tools#17"]);
    } finally {
      const store = { stateDir: join(home, ".local/state/web-jam-tools/director") };
      await withFileLock(runPaths(run.runId, store).lock, async () => {
        const saved = await readRun(run.runId, store);
        assert("record" in saved);
        await saveRecord({ ...saved.record, status: "paused" }, store);
      }, store);
      await new Promise((resolve) => setTimeout(resolve, 16_000));
      await Deno.writeTextFile(join(fx.root, "stop"), "");
    }
  }));

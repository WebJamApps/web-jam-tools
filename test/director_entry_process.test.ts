import { assert, assertEquals, assertRejects } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { readRun, runPaths, saveRecord, withFileLock } from "../src/director/store.ts";
import { installCodex } from "../src/install-codex/install.ts";
import { readHookRegistrations } from "../src/install-codex/hooks.ts";
import {
  linkScriptsWithoutExternalJobs,
  SESSION_A,
  SESSION_B,
  stubDirectorServices,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { INSTALLED_TIER_ORDER } from "./support/model_label_cases.ts";
import { installAlertFixture } from "./support/codex_alert_fixture.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { resumeRun } from "../src/director/run.ts";
import "./director_real_codex_trial.test.ts";

const exercisePrRun = (launchMode: "single" | "pair") =>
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
    await installAlertFixture(root, home);
    assertEquals(installCodex({ home, repo: root }), 0);
    assertEquals(installCodex({ home, repo: root, check: true }), 0);
    assertEquals(
      await Deno.readLink(join(home, ".codex/skills/director")),
      join(root, "skills/director"),
    );
    const sessions = join(home, ".codex/sessions/2026/12/18");
    await Deno.mkdir(sessions, { recursive: true });
    const transcript = join(sessions, `rollout-${SESSION_A}.jsonl`);
    await Deno.copyFile(fx.sessionPath(SESSION_A), transcript);
    const reset = Math.floor(Date.now() / 1000) + 3600;
    await Deno.writeTextFile(
      transcript,
      [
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
          timestamp: new Date().toISOString(),
          payload: {
            type: "function_call_output",
            call_id: "list",
            output: JSON.stringify({
              agents: [
                { agent_name: "/root", agent_status: "running" },
              ],
            }),
          },
        },
        {
          type: "event_msg",
          timestamp: new Date().toISOString(),
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 10, window_minutes: 300, resets_at: reset },
              secondary: { used_percent: 10, window_minutes: 10080, resets_at: reset },
            },
          },
        },
      ].map((event) => JSON.stringify(event)).join("\n") + "\n",
      { append: true },
    );
    await Deno.writeTextFile(
      join(home, ".codex/models_cache.json"),
      JSON.stringify({
        models: [
          { slug: "gpt-6.3-astra", supported_reasoning_levels: [{ effort: "high" }] },
        ],
      }),
    );
    const tierDir = join(home, "Dropbox/web-jam-llms/Token_Savings");
    await Deno.mkdir(tierDir, { recursive: true });
    await Deno.writeTextFile(
      join(tierDir, "model-tier-order-design-2026-10-02.md"),
      INSTALLED_TIER_ORDER,
    );
    const bin = join(fx.root, "bin");
    await Deno.mkdir(bin);
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const pr = {
      number: 7,
      title: "Offline PR",
      state: "open",
      draft: false,
      merged_at: null,
      user: { login: "author" },
      head: { sha: head, ref: "feature", repo: { full_name: repo } },
      base: { sha: base, ref: "dev", repo: { full_name: repo } },
    };
    const details = {
      number: 7,
      state: "OPEN",
      headRefOid: head,
      headRefName: "feature",
      headRepository: { nameWithOwner: repo },
      baseRefName: "dev",
      baseRefOid: base,
      mergeable: "MERGEABLE",
      reviews: [],
      comments: [],
      statusCheckRollup: [{
        __typename: "CheckRun",
        name: "build",
        status: "COMPLETED",
        conclusion: "SUCCESS",
      }],
    };
    const attribution = {
      number: 7,
      state: "OPEN",
      headRefName: "feature",
      headRefOid: head,
      headRepository: { nameWithOwner: repo },
      baseRefName: "dev",
      baseRefOid: base,
      body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
      commits: [{ oid: head }],
      comments: [],
    };
    const compare = {
      base_commit: { sha: base },
      merge_base_commit: { sha: base },
      status: "ahead",
      total_commits: 1,
      commits: [{ sha: head }],
    };
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\ncase "$*" in\n  *"pulls?state=open"*) printf '%s\\n' '${
        JSON.stringify([[pr]])
      }' ;;\n  *"pulls/7"*) printf '%s\\n' '${
        JSON.stringify(pr)
      }' ;;\n  *"commits/dev"*) printf '%s\\n' '${
        JSON.stringify({ sha: base })
      }' ;;\n  *"compare/"*) printf '%s\\n' '${
        JSON.stringify(compare)
      }' ;;\n  *"body,commits,comments"*) printf '%s\\n' '${
        JSON.stringify(attribution)
      }' ;;\n  "pr view "*) printf '%s\\n' '${
        JSON.stringify(details)
      }' ;;\n  "api repos/${repo} --method GET") printf '%s\\n' '{"permissions":{"push":true}}' ;;\n  *) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      join(bin, "git"),
      `#!/bin/sh\ncase "$*" in\n  "remote get-url origin") printf '%s\\n' 'https://github.com/${repo}.git' ;;\n  "worktree list --porcelain -z") printf 'worktree %s\\000HEAD ${base}\\000branch refs/heads/dev\\000\\000' "$PWD" ;;\n  "rev-parse HEAD") printf '%s\\n' '${base}' ;;\n  "status "*|"diff "*|"-c diff.autoRefreshIndex=false diff "*|"ls-files "*) exit 0 ;;\n  *) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    await stubDirectorServices(bin);
    const fake = join(bin, "codex");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fake);
    const parent = fromFileUrl(new URL("./support/director_entry_parent.ts", import.meta.url));
    const client = join(home, ".codex/packages/standalone/current/bin/codex");
    const server = join(home, ".codex/packages/app-server-daemon/current/bin/codex");
    for (const executable of [client, server]) {
      await Deno.mkdir(join(executable, ".."), { recursive: true });
      await Deno.copyFile(Deno.execPath(), executable);
      await Deno.chmod(executable, 0o755);
    }
    const launcher = `const [server, ...args] = Deno.args;
      const child = await new Deno.Command(server, { args: ["run", "-A", ...args], stdin: "null", stdout: "null", stderr: "null" }).output();
      Deno.exit(child.code);`;
    const env = {
      ...fx.env(SESSION_A),
      CODEX_HOME: join(home, ".codex"),
      PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
      DIRECTOR_TEST_DENO: Deno.execPath(),
      DIRECTOR_TEST_DETACHED: "1",
    };
    const resultPath = join(fx.root, "result.json");
    const started = await new Deno.Command("setsid", {
      args: launchMode === "pair"
        ? [
          "-f",
          client,
          "eval",
          launcher,
          server,
          parent,
          root,
          resultPath,
          "start-prs",
          "WebJamApps/web-jam-tools",
          "PR queue",
        ]
        : [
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
    const store = {
      stateDir: join(fx.env(SESSION_A).HOME, ".local/state/web-jam-tools/director"),
    };
    if (launchMode === "pair") {
      const saved = await Deno.readTextFile(runPaths(run.runId, store).state);
      const other = join(home, "other/codex");
      await Deno.mkdir(join(home, "other"), { recursive: true });
      await Deno.copyFile(server, other);
      await Deno.chmod(other, 0o755);
      const refusalBin = join(fx.root, "refusal-bin");
      await Deno.mkdir(refusalBin);
      for (const tool of ["gh", "git", "agy", "claude", "codex"]) {
        await Deno.writeTextFile(
          join(refusalBin, tool),
          `#!/bin/sh\nprintf '%s\\n' ${tool} >> "$HOME/refusal-tool-call"\nexit 1\n`,
          { mode: 0o755 },
        );
      }
      let refusalIndex = 0;
      const refusePair = async (far: string, near: string) => {
        const refusedPath = join(fx.root, `refused-result-${refusalIndex++}.json`);
        const launched = await new Deno.Command("setsid", {
          args: [
            "-f",
            far,
            "eval",
            launcher,
            near,
            parent,
            root,
            refusedPath,
            "resume",
            run.runId,
          ],
          cwd: root,
          clearEnv: true,
          env: { ...env, PATH: `${refusalBin}:${env.PATH}` },
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).output();
        assertEquals(launched.code, 0);
        let refusal: { code: number; stderr: string } | undefined;
        for (let i = 0; i < 150 && !refusal; i++) {
          try {
            refusal = JSON.parse(await Deno.readTextFile(refusedPath));
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound || error instanceof SyntaxError)) {
              throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        assert(refusal);
        assertEquals(refusal.code, 1);
        assert(refusal.stderr.includes("not a direct Codex invocation"));
        assertEquals(await Deno.readTextFile(runPaths(run.runId, store).state), saved);
        await assertRejects(() => Deno.stat(join(home, "refusal-tool-call")), Deno.errors.NotFound);
      };
      for (
        const [far, near] of [
          [client, client],
          [server, server],
          [server, client],
          [client, other],
        ]
      ) {
        await refusePair(far, near);
      }
      const backup = join(home, "backup/codex");
      await Deno.mkdir(join(home, "backup"), { recursive: true });
      await Deno.rename(server, backup);
      try {
        await refusePair(client, other);
        await Deno.link(client, server);
        try {
          await refusePair(client, server);
        } finally {
          await Deno.remove(server);
        }
      } finally {
        await Deno.rename(backup, server);
      }
    }
    let counter = 0;
    const execute = async (
      args: string[],
      input?: unknown,
      mode: "pair" | "single" = launchMode,
      refused = false,
    ) => {
      const path = join(fx.root, `pr-result-${counter++}.json`);
      const inputPath = `${path}.input`;
      if (input) await Deno.writeTextFile(inputPath, JSON.stringify(input));
      const started = await new Deno.Command("setsid", {
        args: mode === "pair"
          ? ["-f", client, "eval", launcher, server, parent, root, path, ...args]
          : ["-f", fake, "run", "-A", parent, root, path, ...args],
        cwd: root,
        clearEnv: true,
        env: { ...env, ...(input ? { DIRECTOR_TEST_INPUT: inputPath } : {}) },
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      assertEquals(started.code, 0);
      let response: { code: number; stdout: string; stderr: string } | undefined;
      for (let i = 0; i < 150 && !response; i++) {
        try {
          response = JSON.parse(await Deno.readTextFile(path));
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      assert(response);
      assertEquals(response.code, refused ? 1 : 0, `${args[0]}: ${response.stderr}`);
      return refused ? response.stderr : JSON.parse(response.stdout);
    };
    /** Add the row that the fixture just wrote to the conversation the installed command reads. */
    const converse = async <T>(write: Promise<T>): Promise<T> => {
      const result = await write;
      const rows = (await Deno.readTextFile(fx.sessionPath(SESSION_A))).trimEnd().split("\n");
      await Deno.writeTextFile(transcript, rows.at(-1) + "\n", { append: true });
      return result;
    };
    try {
      await execute(["refresh-prs", run.runId]);
      const queue = await execute(["queue", run.runId], undefined, "single");
      assertEquals(queue.items[0].action, "review");

      // Josh is asked about this pull request before anyone is assigned to it.
      const state = () => Deno.readTextFile(runPaths(run.runId, store).state);
      const ask = (target: string[], refused = false) =>
        execute(["ask", run.runId, ...target, "Review this now?"], undefined, launchMode, refused);
      const unasked = await state();
      assert((await ask([], true)).includes("Say what the question holds"));
      assert(
        (await ask(["--pr", "WebJamApps/JaMmusic#7"], true)).includes("not one of this run's"),
      );
      assertEquals(await state(), unasked);
      const { question, created } = await ask(["--pr", `${repo}#7`]);
      assert(created);
      assertEquals((await ask(["--pr", `${repo}#7`])).created, false);
      assertEquals((await execute(["queue", run.runId])).items[0].action, "blocked");
      await converse(fx.shown(SESSION_A, question.text));
      const reply = await converse(fx.human(SESSION_A, "yes"));
      const answer = (target: string[], refused = false) =>
        execute(
          ["answer", run.runId, ...target, question.id, reply],
          undefined,
          launchMode,
          refused,
        );
      const unanswered = await state();
      assert((await answer(["--whole-run"], true)).includes(`answer ${run.runId} --pr ${repo}#7`));
      assertEquals(await state(), unanswered);
      assertEquals((await answer(["--pr", `${repo}#7`])).answer.text, "yes");
      assertEquals((await execute(["queue", run.runId])).items[0].action, "review");

      // A reply that picks no listed choice is read whole and settles the question the same way.
      const { question: choice } = await execute([
        "ask",
        run.runId,
        "--pr",
        `${repo}#7`,
        "Who fixes it?\n1. Haiku\n2. Hold",
      ]);
      await converse(fx.shown(SESSION_A, choice.text));
      const words = "option 3 -- i said to use terra";
      const said = await converse(fx.human(SESSION_A, words));
      const evidence = await execute(["challenge-reply", run.runId, choice.id]);
      const read = await execute(["attest-reply", run.runId, choice.id], {
        digest: evidence.digest,
        reply: evidence.messages.find(({ ref }: { ref: string }) => ref.endsWith(`/${said}`)).ref,
        fits: [choice.id],
        reading: "Terra fixes it.",
      });
      assertEquals([read.answer.text, read.answer.reading], [words, "Terra fixes it."]);
      assertEquals((await execute(["queue", run.runId])).items[0].action, "review");

      const authors = await execute(["challenge-pr-authors", run.runId, repo, "7"]);
      await execute(["attest-pr-authors", run.runId, repo, "7"], {
        digest: authors.digest,
        contributors: [{ commit: head, source: "body", model: "Terra" }],
      });
      const handoff = await execute([
        "prepare-pr",
        run.runId,
        repo,
        "7",
        "pr-review",
        "codex",
        "gpt-6.3-astra",
        "high",
        root,
        "Review the offline fixture",
      ]);
      assert(handoff.prompt.includes("$pr-review"));
      const childPath = `/root/${handoff.taskName}`;
      await Deno.writeTextFile(
        transcript,
        [
          {
            type: "response_item",
            payload: {
              type: "function_call",
              namespace: "collaboration",
              name: "spawn_agent",
              call_id: "pr-spawn",
              arguments: JSON.stringify({ task_name: handoff.taskName }),
            },
          },
          {
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: "pr-spawn",
              output: JSON.stringify({ task_name: childPath }),
            },
          },
        ].map((event) => JSON.stringify(event)).join("\n") + "\n",
        { append: true },
      );
      const child = join(sessions, `rollout-${SESSION_B}.jsonl`);
      await Deno.writeTextFile(
        child,
        [
          {
            type: "session_meta",
            payload: {
              id: SESSION_B,
              source: {
                subagent: {
                  thread_spawn: {
                    parent_thread_id: SESSION_A,
                    agent_path: childPath,
                  },
                },
              },
            },
          },
          { type: "turn_context", payload: { model: "gpt-6.3-astra", effort: "high" } },
          { type: "event_msg", payload: { type: "task_started", turn_id: "pr-turn" } },
          { type: "event_msg", payload: { type: "task_complete", turn_id: "pr-turn" } },
        ].map((event) => JSON.stringify(event)).join("\n") + "\n",
      );
      await execute(["observe-codex", run.runId, handoff.key, handoff.handoffId, SESSION_B]);
      const resumed = await execute(["resume", run.runId]);
      assertEquals(resumed.kind, "reconciled");
      assertEquals(resumed.record.assignments[0].handoffs[0].outcome.turnStatus, "finished");
    } finally {
      await withFileLock(runPaths(run.runId, store).lock, async () => {
        const saved = await readRun(run.runId, store);
        assert("record" in saved);
        await saveRecord({ ...saved.record, status: "paused" }, store);
      }, store);
      await new Promise((resolve) => setTimeout(resolve, 16_000));
    }
  });

for (const mode of ["single", "pair"] as const) {
  Deno.test(`scoped installed command starts a local PR run with no provider (${mode})`, () =>
    exercisePrRun(mode));
}

for (
  const scenario of [
    "urgent",
    "urgent with an older reservation",
    "epic",
    "epic with an older reservation",
  ] as const
) {
  const scope = scenario.startsWith("epic") ? "epic" : "urgent";
  Deno.test(`installed entry point plans and hands off an issue using offline sources (${scenario})`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      await fx.invocation(
        SESSION_A,
        scope === "urgent" ? "urgent issues web-jam-tools" : "epic web-jam-tools#2352",
      );
      const actual = fromFileUrl(new URL("../", import.meta.url));
      const home = fx.env(SESSION_A).HOME, root = join(home, "WebJamApps/web-jam-tools");
      await Deno.mkdir(join(root, "skills/director"), { recursive: true });
      for (const name of ["src", "hooks", "codex"]) {
        await Deno.symlink(join(actual, name), join(root, name));
      }
      await linkScriptsWithoutExternalJobs(actual, root);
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
      await installAlertFixture(root, home);
      assertEquals(installCodex({ home, repo: root }), 0);
      assertEquals(installCodex({ home, repo: root, check: true }), 0);
      const codexHome = join(home, ".codex"), sessions = join(codexHome, "sessions/2026/12/18");
      await Deno.mkdir(sessions, { recursive: true });
      const transcript = join(sessions, `rollout-${SESSION_A}.jsonl`);
      await Deno.copyFile(fx.sessionPath(SESSION_A), transcript);
      const reset = Math.floor(Date.now() / 1000) + 3600;
      const usage = () => ({
        type: "event_msg",
        timestamp: new Date().toISOString(),
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 10, window_minutes: 300, resets_at: reset },
            secondary: { used_percent: 10, window_minutes: 10080, resets_at: reset },
          },
        },
      });
      const turn = { type: "turn_context", payload: { model: "gpt-6.3-astra", effort: "high" } };
      await Deno.writeTextFile(transcript, JSON.stringify(turn) + "\n", { append: true });
      await Deno.writeTextFile(
        join(codexHome, "models_cache.json"),
        JSON.stringify({
          models: ["gpt-6.1-terra", "gpt-6.3-astra", "gpt-6-luna"].map((slug) => ({
            slug,
            supported_reasoning_levels: [{ effort: "high" }],
          })),
        }),
      );
      const tier = join(
        home,
        "Dropbox/web-jam-llms/Token_Savings/model-tier-order-design-2026-10-02.md",
      );
      await Deno.mkdir(join(home, "Dropbox/web-jam-llms/Token_Savings"), { recursive: true });
      await Deno.writeTextFile(tier, INSTALLED_TIER_ORDER);
      const design = join(home, "Dropbox/web-jam-llms/director-fixture.md");
      await Deno.writeTextFile(design, "Offline Epic fixture");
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
      const epic = {
        ...issue,
        number: 2352,
        title: "Epic fixture",
        body: `Design: ${design}`,
        type: { name: "Epic" },
        labels: [],
        issue_field_values: [],
        sub_issues_summary: { total: 1 },
      };
      const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
      const prNumber = 1_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0];
      const checkout = `/tmp/fix-pr-${prNumber}`;
      const tip = "c".repeat(40);
      const advanced = join(fx.root, "advanced"), calls = join(fx.root, "calls");
      const created = join(fx.root, "created");
      await using _cleanup = {
        async [Symbol.asyncDispose]() {
          if (await Deno.stat(created).then(() => true, () => false)) await Deno.remove(checkout);
        },
      };
      const draft = {
        number: prNumber,
        title: "Draft fixture",
        state: "open",
        draft: true,
        merged_at: null,
        user: { login: "author" },
        head: { sha: head, ref: "agy/17-task", repo: { full_name: repo } },
        base: { sha: base, ref: "dev", repo: { full_name: repo } },
      };
      const body = "Closes #17\n\n🤖 Work by Codex — GPT-6.1 Terra";
      const issuePr = {
        number: prNumber,
        state: "OPEN",
        isDraft: true,
        headRefName: "agy/17-task",
        headRefOid: head,
        headRepository: { nameWithOwner: repo },
        baseRefName: "dev",
        baseRefOid: base,
        body,
      };
      const attribution = {
        number: prNumber,
        state: "OPEN",
        headRefName: "agy/17-task",
        headRefOid: head,
        headRepository: { nameWithOwner: repo },
        baseRefName: "dev",
        baseRefOid: base,
        body,
        commits: [{ oid: head }],
        comments: [],
      };
      const details = {
        number: prNumber,
        state: "OPEN",
        headRefOid: head,
        headRefName: "agy/17-task",
        headRepository: { nameWithOwner: repo },
        baseRefName: "dev",
        baseRefOid: base,
        mergeable: "MERGEABLE",
        reviews: [],
        comments: [],
        statusCheckRollup: [{
          __typename: "CheckRun",
          name: "build",
          status: "COMPLETED",
          conclusion: "SUCCESS",
        }],
      };
      const compare = {
        base_commit: { sha: base },
        merge_base_commit: { sha: base },
        status: "ahead",
        total_commits: 1,
        commits: [{ sha: head }],
      };
      const bin = join(fx.root, "bin");
      await Deno.mkdir(bin);
      await Deno.writeTextFile(
        join(bin, "gh"),
        `#!/bin/sh\nif [ -f '${calls}' ]; then printf 'gh %s\\n' "$*" >> '${calls}'; fi\ncase "$*" in\n  *"pulls?state=open"*) printf '%s\\n' '${
          JSON.stringify([[{ ...draft, body }]])
        }' ;;\n  *"compare/${base}...${tip}"*) printf '%s\\n' '${
          JSON.stringify({ ...compare, commits: [{ sha: tip }] })
        }' ;;\n  *"compare/${tip}...${head}"*) printf '%s\\n' '${
          JSON.stringify({ ...compare, base_commit: { sha: tip }, status: "diverged" })
        }' ;;\n    *"isDraft,headRefName,headRefOid,headRepository,baseRefName,baseRefOid,body"*) printf '%s\\n' '${
          JSON.stringify(issuePr)
        }' ;;\n  *"body,commits,comments"*) printf '%s\\n' '${
          JSON.stringify(attribution)
        }' ;;\n  "pr review "*) exit 0 ;;\n  "pr view "*) if [ -f '${fx.root}/review-state.json' ]; then cat '${fx.root}/review-state.json'; else printf '%s\\n' '${
          JSON.stringify(details)
        }'; fi ;;\n  *"pulls/${prNumber}"*) printf '%s\\n' '${
          JSON.stringify(draft)
        }' ;;\n  *"commits/dev"*) if [ -f '${advanced}' ]; then printf '%s\\n' '${
          JSON.stringify({ sha: tip })
        }'; else printf '%s\\n' '${
          JSON.stringify({ sha: base })
        }'; fi ;;\n  *"compare/"*) printf '%s\\n' '${
          JSON.stringify(compare)
        }' ;;\n  "api repos/${repo} --method GET") printf '%s\\n' '{"permissions":{"push":true}}' ;;\n  *"issues/2352/sub_issues"*) printf '%s\\n' '${
          JSON.stringify([[issue]])
        }' ;;\n  *"issues?state=open"*) printf '%s\\n' '${
          JSON.stringify([[issue]])
        }' ;;\n  *"dependencies/blocked_by"*) printf '%s\\n' '[[]]' ;;\n  *"issues/2352"*) printf '%s\\n' '${
          JSON.stringify(epic)
        }' ;;\n  *"issues/17"*) printf '%s\\n' '${
          JSON.stringify(issue)
        }' ;;\n  *"pulls?state=all"*) printf '%s\\n' '[[]]' ;;\n  "pr list "*) printf '%s\\n' '[]' ;;\n  *) exit 1 ;;\nesac\n`,
        { mode: 0o755 },
      );
      await Deno.writeTextFile(
        join(bin, "git"),
        `#!/bin/sh\nif [ -f '${calls}' ]; then printf 'git %s\\n' "$*" >> '${calls}'; fi\ncase "$*" in\n  "worktree add -b fix-pr/${prNumber} ${checkout} ${head}") mkdir '${checkout}' && touch '${created}' ;;\n  "fetch origin refs/pull/${prNumber}/head") exit 0 ;;\n  "rev-parse --verify FETCH_HEAD^{commit}") echo '${head}' ;;\n  "rev-parse --path-format=absolute --git-dir") echo "$PWD" ;;\n  "rev-parse --path-format=absolute --git-common-dir") echo '${root}' ;;\n    "remote get-url origin") printf '%s\\n' 'https://github.com/WebJamApps/web-jam-tools.git' ;;\n  "worktree list --porcelain -z") printf 'worktree ${fx.root}\\000HEAD ${head}\\000branch refs/heads/agy/17-task\\000\\000'; if [ -f '${created}' ]; then printf 'worktree ${checkout}\\000HEAD ${head}\\000branch refs/heads/fix-pr/${prNumber}\\000\\000'; fi ;;\n  "rev-parse --show-toplevel") printf '%s\\n' "$PWD" ;;\n  "branch --show-current"|"symbolic-ref --quiet --short HEAD") if [ "$PWD" = '${checkout}' ]; then echo 'fix-pr/${prNumber}'; else echo 'agy/17-task'; fi ;;\n  "rev-parse --verify HEAD^{commit}"|"rev-parse HEAD") printf '%s\\n' '${head}' ;;\n  "check-ref-format "*|"status "*|"diff "*|"-c diff.autoRefreshIndex=false diff "*|"ls-files "*) exit 0 ;;\n  "ls-remote --heads origin refs/heads/agy/17-task") printf '${head}\\trefs/heads/agy/17-task\\n' ;;\n  "for-each-ref "*|"ls-remote "*) exit 0 ;;\n  *) exit 1 ;;\nesac\n`,
        { mode: 0o755 },
      );
      await stubDirectorServices(bin);
      // lsof returns 1 with no diagnostics when no process has the checkout open.
      await Deno.writeTextFile(join(bin, "lsof"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      for (const tool of ["claude", "agy", "codex", "tmux"]) {
        await Deno.writeTextFile(
          join(bin, tool),
          `#!/bin/sh\nif [ -f '${calls}' ]; then echo '${tool}' >> '${calls}'; fi\nexit 1\n`,
          { mode: 0o755 },
        );
      }
      // Resolve every provider on the coordinator's PATH, then execute only its absolute fixture
      // path with a restricted PATH, so a broken stub cannot launch a host provider.
      await Deno.writeTextFile(calls, "");
      const coordinatorPath = `${bin}:${Deno.env.get("PATH") ?? ""}`;
      for (const tool of ["claude", "agy", "codex"]) {
        const resolved = await new Deno.Command("/bin/sh", {
          args: ["-c", 'command -v "$1"', "probe", tool],
          clearEnv: true,
          env: { PATH: coordinatorPath },
        }).output();
        assertEquals(resolved.code, 0);
        assertEquals(new TextDecoder().decode(resolved.stdout).trim(), join(bin, tool));
        const invoked = await new Deno.Command(join(bin, tool), {
          clearEnv: true,
          env: { PATH: bin },
        }).output();
        assertEquals(invoked.code, 1);
      }
      assertEquals(await Deno.readTextFile(calls), "claude\nagy\ncodex\n");
      await Deno.writeTextFile(calls, "");
      // The coordinator is a local Deno executable; PATH providers remain logging stubs.
      const fake = join(fx.root, "coordinator", "codex");
      await Deno.mkdir(join(fx.root, "coordinator"));
      await Deno.symlink(await Deno.realPath(Deno.execPath()), fake);
      const parent = fromFileUrl(new URL("./support/director_entry_parent.ts", import.meta.url));
      const env = {
        ...fx.env(SESSION_A),
        CODEX_HOME: codexHome,
        PATH: coordinatorPath,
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
      // Each installed command may wait behind other coverage workers. Capture a new listing and
      // usage reading at the point of use, with the same production freshness checks.
      const listWorkers = async (completed?: string) => {
        const call_id = crypto.randomUUID();
        const events = [
          usage(),
          {
            type: "response_item",
            payload: {
              type: "function_call",
              namespace: "collaboration",
              name: "list_agents",
              status: "completed",
              call_id,
              arguments: "{}",
            },
          },
          {
            type: "response_item",
            timestamp: new Date().toISOString(),
            payload: {
              type: "function_call_output",
              call_id,
              output: JSON.stringify({
                agents: [
                  { agent_name: "/root", agent_status: "running" },
                  ...(completed
                    ? [{ agent_name: completed, agent_status: { completed: "finished" } }]
                    : []),
                ],
              }),
            },
          },
        ];
        await Deno.writeTextFile(
          transcript,
          events.map((event) => JSON.stringify(event)).join("\n") + "\n",
          { append: true },
        );
      };
      await listWorkers();
      let counter = 0;
      async function execute(
        args: string[],
        input?: unknown,
        refusal?: string,
        overrideEnv?: Record<string, string>,
      ) {
        if (["challenge-plan", "attest-plan", "plan", "handoff-codex"].includes(args[0])) {
          await listWorkers();
        }
        const number = counter++, resultPath = join(fx.root, `result-${number}.json`);
        await Deno.writeTextFile(
          join(fx.root, `request-${number}.json`),
          JSON.stringify({
            args,
            ...(input ? { input: JSON.stringify(input) } : {}),
            ...(overrideEnv ? { env: overrideEnv } : {}),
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
        if (refusal) {
          assert(result.code !== 0 && result.stderr.includes(refusal), result.stderr);
          return;
        }
        assertEquals(result.code, 0, `${args[0]}: ${result.stderr}`);
        return JSON.parse(result.stdout);
      }
      const run = scope === "urgent"
        ? await execute(["start-urgent", "WebJamApps/web-jam-tools", "Urgent fixtures"])
        : await execute(["start-epic", "WebJamApps/web-jam-tools", "2352", "Epic fixture"]);
      try {
        if (scope === "epic") {
          const args = [run.runId, "WebJamApps/web-jam-tools", "2352", design];
          const epicChallenge = await execute(["challenge-epic", ...args]);
          await execute(["attest-epic", ...args], { digest: epicChallenge.digest, agrees: true });
        }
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
        const handoff = result.result as { key: string; handoffId: string; taskName: string };
        const childPath = `/root/${handoff.taskName}`;
        const spawn = [{
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "spawn_agent",
            call_id: "offline-spawn",
            arguments: JSON.stringify({ task_name: handoff.taskName }),
          },
        }, {
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "offline-spawn",
            output: JSON.stringify({ task_name: childPath }),
          },
        }];
        await Deno.writeTextFile(
          transcript,
          spawn.map((event) => JSON.stringify(event)).join("\n") + "\n",
          { append: true },
        );
        const child = join(sessions, `rollout-${SESSION_B}.jsonl`);
        await Deno.writeTextFile(
          child,
          [
            {
              type: "session_meta",
              payload: {
                id: SESSION_B,
                source: {
                  subagent: {
                    thread_spawn: {
                      parent_thread_id: SESSION_A,
                      agent_path: childPath,
                    },
                  },
                },
              },
            },
            { type: "turn_context", payload: { model: "gpt-6.1-terra", effort: "high" } },
          ].map((event) => JSON.stringify(event)).join("\n") + "\n",
        );
        await execute(["observe-codex", run.runId, handoff.key, handoff.handoffId, SESSION_B]);
        await Deno.writeTextFile(
          child,
          [
            { type: "event_msg", payload: { type: "task_started", turn_id: "offline-turn" } },
            { type: "event_msg", payload: { type: "task_complete", turn_id: "offline-turn" } },
          ].map((event) => JSON.stringify(event)).join("\n") + "\n",
          { append: true },
        );
        await execute(["observe-codex", run.runId, handoff.key, handoff.handoffId, SESSION_B]);
        await listWorkers(childPath);
        const resumed = await execute(["resume", run.runId]);
        assertEquals(resumed.kind, "reconciled");
        assertEquals(resumed.record.recoveryHolds, []);
        assertEquals(resumed.record.assignments[0].handoffs[0].outcome.turnStatus, "finished");
        {
          await execute(["observe-issue-worktree", run.runId, handoff.key]);
          await execute(["observe-issue-pr", run.runId, handoff.key, String(prNumber)]);
          const queue = await execute(["queue", run.runId]);
          assertEquals(queue.items[0].action, "review");
          const authors = await execute([
            "challenge-pr-authors",
            run.runId,
            repo,
            String(prNumber),
          ]);
          await execute(["attest-pr-authors", run.runId, repo, String(prNumber)], {
            digest: authors.digest,
            contributors: [{ commit: head, source: "body", model: "Terra" }],
          });
          const review = await execute([
            "prepare-direct-review",
            run.runId,
            repo,
            String(prNumber),
            root,
            "Review the draft fixture",
          ]);
          assert(review.prompt.includes("$pr-review"));
          const reviewBody =
            "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Fix the fixture.\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: 🛑 Failing.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";
          const bodyFile = join(fx.root, "review-body.md");
          await Deno.writeTextFile(bodyFile, reviewBody);
          await Deno.writeTextFile(
            join(fx.root, "review-state.json"),
            JSON.stringify({
              ...details,
              reviews: [{
                body: reviewBody,
                submittedAt: new Date().toISOString(),
                commit: { oid: head },
              }],
            }),
          );
          const posted = await new Deno.Command(Deno.execPath(), {
            args: [
              "task",
              "--config",
              join(root, "deno.json"),
              "post-pr-review",
              "--repo",
              repo,
              "--pr",
              String(prNumber),
              "--body-file",
              bodyFile,
              "--head-sha",
              head,
              "--director-run",
              run.runId,
              "--director-handoff",
              review.handoffId,
            ],
            cwd: root,
            clearEnv: true,
            env,
            stdin: "null",
            stdout: "piped",
            stderr: "piped",
          }).output();
          assertEquals(posted.code, 0, new TextDecoder().decode(posted.stderr));
          await Deno.writeTextFile(
            join(fx.root, "review-state.json"),
            JSON.stringify({
              ...details,
              reviews: [{
                body: reviewBody,
                submittedAt: new Date().toISOString(),
                commit: { oid: head },
              }],
            }),
          );
          await execute(["finish-pr", run.runId, review.key, review.handoffId]);
          assertEquals((await execute(["queue", run.runId])).items[0].action, "fix-implementer");
          assertEquals(draft.draft, true);
          const target = [run.runId, repo, String(prNumber)];
          const minimums = ["--minimums", JSON.stringify({ codex: 0.1 })];
          const store = { stateDir: join(home, ".local/state/web-jam-tools/director") };
          const read = async () => {
            const saved = await readRun(run.runId, store);
            assert("record" in saved);
            return saved.record;
          };
          await listWorkers(childPath);
          const reserved = await execute(["prepare-repair-checkout", ...target, ...minimums]);
          const original = await read();
          assertEquals(original.repairCheckouts?.[0].linkedIssues, ["webjamapps/web-jam-tools#17"]);
          if (scenario.endsWith("with an older reservation")) {
            // Only the disposable fixture predates issue lists. Recovery must leave it that way.
            await withFileLock(runPaths(run.runId, store).lock, async () => {
              const older = await read();
              delete older.repairCheckouts![0].linkedIssues;
              await saveRecord(older, store);
            }, store);
          }
          await Deno.writeTextFile(advanced, "");
          await Deno.writeTextFile(calls, "");
          await execute(["queue", run.runId]);
          const recover = (id: string) => execute(["reconcile-repair-checkout", run.runId, id]);
          const recovered = await recover(reserved.claimId);
          assertEquals(recovered.baseTip, tip);
          assert(recovered.claimId !== reserved.claimId);
          assertEquals((await recover(recovered.claimId)).claimId, recovered.claimId);
          const current = await read();
          assertEquals(current.assignments, original.assignments);
          const links = original.repairCheckouts![0].linkedIssues;
          assertEquals(current.repairCheckouts?.map((c) => c.linkedIssues), [
            scenario.endsWith("with an older reservation") ? undefined : links,
            links,
          ]);
          assertEquals(current.repairCheckouts?.map((c) => [c.status, c.path, c.digest]), [
            ["cancelled", checkout, original.repairCheckouts?.[0].digest],
            ["created", checkout, original.repairCheckouts?.[0].digest],
          ]);
          if (scenario === "epic") {
            // An Antigravity worker may inherit the coordinator's Codex ID, but cannot
            // use it to reconcile the reservation or launch provider operations.
            const before = await Deno.readTextFile(calls);
            await execute(
              ["reconcile-repair-checkout", run.runId, recovered.claimId],
              undefined,
              "Antigravity both claim this session",
              { AGY_CONVERSATION_ID: "offline-worker" },
            );
            assertEquals(await read(), current);
            assertEquals(await Deno.readTextFile(calls), before);
          }
          const operations = (await Deno.readTextFile(calls)).trim().split("\n");
          assert(operations.some((line) => line.includes("compare/")));
          assertEquals(
            operations.filter((line) => /^(codex|claude|agy)( |$)/.test(line)).length,
            0,
          );
          assertEquals(
            operations.filter((line) =>
              !/^(git (rev-parse|remote get-url|symbolic-ref|status|diff|-c diff\.autoRefreshIndex=false diff|ls-files|ls-remote|branch --show-current|worktree list|for-each-ref|check-ref-format)|gh (pr view|api .*--method GET))\b/
                .test(line)
            ),
            [],
          );
          const reassessed = await execute(["challenge-pr-authors", ...target]);
          await execute(["attest-pr-authors", ...target], {
            digest: reassessed.digest,
            contributors: [{ commit: head, source: "body", model: "Terra" }],
          });
          const prepare = async (refusal?: string) => {
            await listWorkers(childPath);
            return await execute(
              [
                "prepare-pr",
                ...target,
                "fix-pr",
                "codex",
                "gpt-6-luna",
                "high",
                checkout,
                "Rebase the offline draft",
                ...minimums,
              ],
              undefined,
              refusal,
            );
          };
          const repair = await prepare();
          assert(repair.prompt.includes("$fix-pr"));
          await prepare("linked PR owners do not match the reservation");
          const after = await read();
          assertEquals(after.repairCheckouts?.map((c) => c.status), ["cancelled", "consumed"]);
          assertEquals(
            after.assignments.filter((a) => a.skill === "fix-pr").flatMap((a) => a.handoffs).length,
            1,
          );
          if (scope === "epic") {
            // Set up Claude ownership in the disposable run; recovery below uses the installed
            // command and Claude's real process and transcript verification.
            await withFileLock(runPaths(run.runId, store).lock, async () => {
              if (scenario.endsWith("with an older reservation")) {
                delete original.repairCheckouts![0].linkedIssues;
              }
              await saveRecord(original, store);
            }, store);
            const session = crypto.randomUUID();
            const claude = new ClaudeSession(fx, session);
            await claude.start(`resume ${run.runId}`);
            const takeover = await resumeRun(run.runId, claude.options({ ...store }));
            assert(takeover.kind === "resumed");
            assertEquals(takeover.record.coordinator.tool, "claude-code");
            const fakeClaude = join(fx.root, "coordinator", "claude");
            await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeClaude);
            const claudeParent = fromFileUrl(
              new URL("./support/director_claude_entry_parent.ts", import.meta.url),
            );
            const claudeEnv = {
              ...env,
              CODEX_THREAD_ID: "",
              CLAUDE_CODE_SESSION_ID: session,
              CLAUDECODE: "1",
            };
            const spawned = await new Deno.Command("setsid", {
              args: ["-f", fakeClaude, "run", "-A", claudeParent, root, fx.root],
              cwd: root,
              clearEnv: true,
              env: claudeEnv,
              stdin: "null",
              stdout: "null",
              stderr: "null",
            }).output();
            assertEquals(spawned.code, 0);
            const waitFor = async (path: string) => {
              for (let i = 0; i < 300; i++) {
                try {
                  return await Deno.readTextFile(path);
                } catch (error) {
                  if (!(error instanceof Deno.errors.NotFound)) throw error;
                  await new Promise((resolve) => setTimeout(resolve, 100));
                }
              }
              throw new Error(`Claude fixture did not write ${path}`);
            };
            try {
              await waitFor(join(fx.root, "claude-ready"));
              let sequence = 0;
              const executeClaude = async (args: string[], refused = false) => {
                const quote = (s: string) => `'${s.replaceAll("'", `'"'"'`)}'`;
                const command = [
                  Deno.execPath(),
                  "task",
                  "--config",
                  join(root, "deno.json"),
                  "director",
                  ...args,
                ].map(quote).join(" ");
                await claude.call(command);
                const index = sequence++;
                await Deno.writeTextFile(
                  join(fx.root, `claude-request-${index}.json`),
                  JSON.stringify({ command }),
                );
                const result = JSON.parse(
                  await waitFor(join(fx.root, `claude-result-${index}.json`)),
                );
                assertEquals(result.code, refused ? 1 : 0, `${args[0]}: ${result.stderr}`);
                return refused ? result.stderr : JSON.parse(result.stdout);
              };
              await executeClaude(["queue", run.runId]);

              // A question for the whole run, about the pull request this issue is linked to.
              const linked = `${repo}#${prNumber}`;
              const { question, created } = await executeClaude(
                ["ask", run.runId, "--whole-run", "--about", linked, "Keep going?"],
              );
              assert(created);
              assertEquals(question.pullRequest, { repository: repo, number: prNumber });
              await claude.reply([{ type: "text", text: question.text }]);
              const reply = await claude.sayMidTurn("yes");
              const answer = (target: string[], refused = false) =>
                executeClaude(["answer", run.runId, ...target, question.id, reply], refused);
              const unanswered = (await read()).pendingQuestions;
              assert((await answer(["--pr", linked], true)).includes("--whole-run"));
              assertEquals((await read()).pendingQuestions, unanswered);
              assertEquals((await answer(["--whole-run"])).answer.text, "yes");
              await Deno.writeTextFile(calls, "");
              const recoveredByClaude = await executeClaude([
                "reconcile-repair-checkout",
                run.runId,
                reserved.claimId,
              ]);
              assertEquals(recoveredByClaude.baseTip, tip);
              assertEquals(
                (await executeClaude([
                  "reconcile-repair-checkout",
                  run.runId,
                  recoveredByClaude.claimId,
                ])).claimId,
                recoveredByClaude.claimId,
              );
              const claudeRecovered = await read();
              assertEquals(claudeRecovered.assignments, takeover.record.assignments);
              assertEquals(claudeRecovered.repairCheckouts?.map((c) => c.status), [
                "cancelled",
                "created",
              ]);
              assertEquals(claudeRecovered.repairCheckouts?.map((c) => c.linkedIssues), [
                scenario.endsWith("with an older reservation") ? undefined : links,
                links,
              ]);
              assertEquals(
                (await Deno.readTextFile(calls)).split("\n").filter((line) =>
                  /^(codex|claude|agy)( |$)/.test(line)
                ),
                [],
              );
            } finally {
              await Deno.writeTextFile(join(fx.root, "claude-stop"), "");
            }
          }
        }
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
    }, "/tmp/agy-worktrees"));
}

import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { installCodex } from "../src/install-codex/install.ts";
import { readHookRegistrations } from "../src/install-codex/hooks.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { installAlertFixture } from "./support/codex_alert_fixture.ts";

Deno.test("installed Director selects and refreshes a filtered paginated fixture", () =>
  withDirectorFixture(async (fx) => {
    const repo = "WebJamApps/web-jam-tools";
    const url =
      `https://github.com/${repo}/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra`;
    await fx.session(SESSION_A);
    await fx.invocation(
      SESSION_A,
      `${url} I want you to use Sonnet High from Agy with Terra High from Codex to work on these issues reviewing each other’s work until approved, do you understand?`,
    );
    const actual = fromFileUrl(new URL("../", import.meta.url));
    const home = fx.env(SESSION_A).HOME, root = join(home, "WebJamApps/web-jam-tools");
    await Deno.mkdir(join(root, "skills/director"), { recursive: true });
    for (const name of ["scripts", "src", "hooks", "codex"]) {
      await Deno.symlink(join(actual, name), join(root, name));
    }
    for (const name of ["deno.json", "deno.lock"]) {
      await Deno.copyFile(join(actual, name), join(root, name));
    }
    // The shared agy model table reads the generated model list from here.
    await Deno.symlink(join(actual, "skills/fix-labels"), join(root, "skills/fix-labels"));
    await Deno.symlink(
      join(actual, "skills/director/SKILL.md"),
      join(root, "skills/director/SKILL.md"),
    );
    const hooks = join(home, ".claude/hooks");
    await Deno.mkdir(hooks, { recursive: true });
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
          join(hooks, group.hooks[0].command.split("/").at(-1)!.slice(0, -1)),
          "#!/bin/sh\nexit 0\n",
        );
      }
    }
    await installAlertFixture(root, home);
    assertEquals(installCodex({ home, repo: root }), 0);
    assertEquals(
      await Deno.realPath(join(home, ".codex/skills/director/SKILL.md")),
      await Deno.realPath(join(actual, "skills/director/SKILL.md")),
    );
    const installedSkill = await Deno.readTextFile(join(home, ".codex/skills/director/SKILL.md"));
    assert(installedSkill.includes("For a filtered GitHub issues link"));
    assert(
      !installedSkill.includes("Filtered issue URLs and narrower issue lists are not supported"),
    );
    const sessions = join(home, ".codex/sessions/2026/12/18");
    await Deno.mkdir(sessions, { recursive: true });
    await Deno.copyFile(fx.sessionPath(SESSION_A), join(sessions, `rollout-${SESSION_A}.jsonl`));
    const bin = join(fx.root, "bin");
    await Deno.mkdir(bin);
    for (const name of ["gdbus", "notify-send"]) {
      await Deno.writeTextFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const raw = (number: number, label: string, priority: string) => ({
      number,
      repository_url: `https://api.github.com/repos/${repo}`,
      state: "open",
      title: `Task ${number}`,
      body: "",
      type: null,
      labels: [{ name: label }],
      issue_field_values: [{
        issue_field_name: "Priority",
        value: 1,
        single_select_option: { id: 1, name: priority },
      }],
      sub_issues_summary: { total: 0 },
      issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 0 },
    });
    const pages = join(fx.root, "pages.json"), issue = join(fx.root, "issue.json");
    await Deno.writeTextFile(
      pages,
      JSON.stringify([[raw(1, "Neon", "Urgent")], [raw(2, "Terra", "Urgent")]]),
    );
    await Deno.writeTextFile(issue, JSON.stringify(raw(2, "Terra", "Urgent")));
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\ncase "$*" in\n *"dependencies/blocked_by"*) printf '%s\\n' '[[]]' ;;\n *"issues?state=open"*) cat '${pages}' ;;\n *"issues/2"*) cat '${issue}' ;;\n *) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    const fake = join(bin, "codex");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fake);
    const parent = fromFileUrl(new URL("./support/director_entry_parent.ts", import.meta.url));
    const env = {
      ...fx.env(SESSION_A),
      CODEX_HOME: join(home, ".codex"),
      PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
    };
    let count = 0;
    async function execute(args: string[]) {
      const resultPath = join(fx.root, `urgent-result-${count++}.json`);
      const started = await new Deno.Command("setsid", {
        args: ["-f", fake, "run", "-A", parent, root, resultPath, ...args],
        cwd: root,
        clearEnv: true,
        env,
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      assertEquals(started.code, 0);
      let result: { code: number; stdout: string; stderr: string } | undefined;
      for (let i = 0; i < 150 && !result; i++) {
        try {
          result = JSON.parse(await Deno.readTextFile(resultPath));
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      assert(result);
      assertEquals(result.code, 0, result.stderr);
      return JSON.parse(result.stdout);
    }
    const run = await execute(["start-urgent", repo, "filtered"]);
    assertEquals(run.scope.selection.label, "Terra");
    assertEquals(
      (await execute(["discover", run.runId])).selected.map((item: { ref: { number: number } }) =>
        item.ref.number
      ),
      [2],
    );
    await Deno.writeTextFile(
      pages,
      JSON.stringify([[raw(1, "Terra", "Urgent")], [raw(2, "Neon", "Urgent")]]),
    );
    await Deno.writeTextFile(issue, JSON.stringify(raw(1, "Terra", "Urgent")));
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\ncase "$*" in\n *"dependencies/blocked_by"*) printf '%s\\n' '[[]]' ;;\n *"issues?state=open"*) cat '${pages}' ;;\n *"issues/1"*) cat '${issue}' ;;\n *) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    assertEquals(
      (await execute(["discover", run.runId])).selected.map((item: { ref: { number: number } }) =>
        item.ref.number
      ),
      [1],
    );
  }));

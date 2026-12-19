import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { readRun, runPaths, saveRecord, withFileLock } from "../src/director/store.ts";
import { installCodex } from "../src/install-codex/install.ts";
import { readHookRegistrations } from "../src/install-codex/hooks.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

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

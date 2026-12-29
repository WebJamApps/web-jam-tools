// install_hooks_agy_skill_run.test.ts — web-jam-tools#1320
//
// Exercises the installation of agy-skill-run-hook.sh and scripts/agy-skill-run.sh:
// - Registering hooks/agy-skill-run-hook.sh directly under PreToolUse (matcher ".*") as the LAST entry in agy's hooks file.
// - Linking scripts/agy-skill-run.sh as $HOOKS_DEST/agy-skill-run.sh (with backup on conflict).
// - Adding command(/home/joshua/.claude/hooks/agy-skill-run.sh) to permissions.allow in agy settings.json when missing.
// - Ensuring hooks/agy-skill-run-hook.sh is NEVER registered in Claude Code's settings.json.
// - Idempotency (running twice produces exactly one allow-list entry and one hook registration, last).
// - Re-ordering to last if other PreToolUse hooks are added or registered after it.
// - Flag and env var support: --agy-settings-path and AGY_SETTINGS_PATH.
// - Drift detection in --check mode: missing allow-list entry, missing hook, hook not last, missing symlink.
// - Fail-closed behavior on unparseable JSON or agy command errors.

import { assert, assertEquals } from "@std/assert";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const INSTALL_SCRIPT = `${REPO_ROOT}scripts/install-hooks.sh`;
const CHECK_SCRIPT = `${REPO_ROOT}scripts/check-hooks.sh`;
const AGY_SKILL_RUN_ALLOW_ENTRY = "command(/home/joshua/.claude/hooks/agy-skill-run.sh)";
const MANAGED_ENTRIES = [
  AGY_SKILL_RUN_ALLOW_ENTRY,
  `write_file(${Deno.env.get("HOME")}/Dropbox/web-jam-llms)`,
  `write_file(${Deno.env.get("HOME")}/WebJamApps)`,
];
const AGY_SKILL_RUN_HOOK_COMMAND = "$HOME/.claude/hooks/agy-skill-run-hook.sh";

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function run(
  cmd: string,
  args: string[],
  env?: Record<string, string>,
): Promise<RunResult> {
  const command = new Deno.Command(cmd, {
    args,
    stdout: "piped",
    stderr: "piped",
    env: {
      ...Deno.env.toObject(),
      CODEX_HOME: "",
      CODEX_HOOKS_PATH: "",
      // Keep installer fixtures independent of the workstation's agy installation.
      PATH: `${Deno.execPath().slice(0, Deno.execPath().lastIndexOf("/"))}:/usr/bin:/bin`,
      ...env,
    },
  });
  const { code, stdout, stderr } = await command.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

interface Sandbox {
  dir: string;
  hooksDir: string;
  settingsPath: string;
  agyHooksPath: string;
  agySettingsPath: string;
}

async function withSandbox(
  fn: (sandbox: Sandbox) => Promise<void>,
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const hooksDir = `${dir}/hooks`;
  const settingsPath = `${dir}/claude-settings.json`;
  const agyHooksPath = `${dir}/agy-hooks.json`;
  const agySettingsPath = `${dir}/agy-settings.json`;
  try {
    await fn({ dir, hooksDir, settingsPath, agyHooksPath, agySettingsPath });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("install-hooks.sh registers agy-skill-run-hook.sh as the last PreToolUse entry and creates symlink", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    const res = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(res.code, 0, res.stdout + res.stderr);

    // Verify scripts/agy-skill-run.sh is symlinked
    const symlinkPath = `${hooksDir}/agy-skill-run.sh`;
    const stat = await Deno.lstat(symlinkPath);
    assert(stat.isSymlink, "expected agy-skill-run.sh to be a symlink");
    const target = await Deno.readLink(symlinkPath);
    assert(target.endsWith("scripts/agy-skill-run.sh"), `unexpected link target: ${target}`);

    // Verify agy hooks.json PreToolUse has agy-skill-run-hook.sh registered as the LAST hook
    const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
    const preToolUse = agyHooks.hooks?.PreToolUse;
    assert(
      Array.isArray(preToolUse) && preToolUse.length > 0,
      "expected PreToolUse array in agy hooks",
    );
    const allHooks: string[] = [];
    for (const entry of preToolUse) {
      for (const h of entry.hooks || []) {
        if (h && typeof h.command === "string") {
          allHooks.push(h.command);
        }
      }
    }
    assert(allHooks.length > 0, "expected at least one hook in agy PreToolUse");
    assertEquals(
      allHooks[allHooks.length - 1],
      AGY_SKILL_RUN_HOOK_COMMAND,
      "agy-skill-run-hook.sh must be the very last hook in PreToolUse",
    );

    // Verify Claude Code's settings.json NEVER registers agy-skill-run-hook.sh
    const claudeSettings = JSON.parse(await Deno.readTextFile(settingsPath));
    const claudePreHooks = (claudeSettings.hooks?.PreToolUse || []).flatMap(
      (entry: { hooks?: Array<{ command?: string }> }) => entry.hooks ?? [],
    );
    assert(
      !claudePreHooks.some((h: { command?: string }) =>
        h.command?.includes("agy-skill-run-hook.sh")
      ),
      "agy-skill-run-hook.sh must never be registered in Claude Code's settings.json",
    );
    assert(
      !(claudeSettings.permissions?.allow || []).includes(AGY_SKILL_RUN_ALLOW_ENTRY),
      "agy allow-list entry must never appear in Claude Code's settings.json",
    );
  });
});

Deno.test("install-hooks.sh adds allow-list entry to agy settings.json and is idempotent", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    // Seed agy settings.json with pre-existing settings
    const initialSettings = {
      userCustom: "preserve-me",
      permissions: {
        allow: ["command(echo hello)"],
        deny: ["command(rm -rf /)"],
      },
    };
    await Deno.writeTextFile(agySettingsPath, JSON.stringify(initialSettings, null, 2));

    const res1 = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(res1.code, 0, res1.stdout + res1.stderr);

    const agySettings1 = JSON.parse(await Deno.readTextFile(agySettingsPath));
    assertEquals(agySettings1.userCustom, "preserve-me");
    assertEquals(agySettings1.permissions.deny, ["command(rm -rf /)"]);
    assert(
      agySettings1.permissions.allow.includes("command(echo hello)"),
      "pre-existing allow entry must be preserved",
    );
    assert(
      agySettings1.permissions.allow.includes(AGY_SKILL_RUN_ALLOW_ENTRY),
      "agy allow-list entry must be added",
    );
    const allowCount1 = agySettings1.permissions.allow.filter(
      (e: string) => e === AGY_SKILL_RUN_ALLOW_ENTRY,
    ).length;
    assertEquals(allowCount1, 1, "expected exactly 1 instance of allow entry");

    // Run again to verify idempotency
    const res2 = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(res2.code, 0, res2.stdout + res2.stderr);

    const agySettings2 = JSON.parse(await Deno.readTextFile(agySettingsPath));
    const allowCount2 = agySettings2.permissions.allow.filter(
      (e: string) => e === AGY_SKILL_RUN_ALLOW_ENTRY,
    ).length;
    assertEquals(allowCount2, 1, "running again must not duplicate allow entry");
  });
});

Deno.test("install-hooks.sh moves agy-skill-run-hook.sh to end if existing hooks are registered after it", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    // Seed agy hooks with agy-prompt-watch.sh AFTER agy-skill-run-hook.sh
    const initialHooks = {
      hooks: {
        PreToolUse: [
          {
            matcher: ".*",
            hooks: [
              { type: "command", command: AGY_SKILL_RUN_HOOK_COMMAND },
              { type: "command", command: "$HOME/.claude/hooks/agy-prompt-watch.sh" },
            ],
          },
          {
            matcher: "view_file",
            hooks: [{ type: "command", command: "/custom/read-guard.sh" }],
          },
        ],
      },
    };
    await Deno.writeTextFile(agyHooksPath, JSON.stringify(initialHooks, null, 2));

    const res = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(res.code, 0, res.stdout + res.stderr);

    const agyHooks = JSON.parse(await Deno.readTextFile(agyHooksPath));
    const preToolUse = agyHooks.hooks?.PreToolUse;
    assertEquals(preToolUse.at(-1), {
      matcher: ".*",
      hooks: [{ type: "command", command: AGY_SKILL_RUN_HOOK_COMMAND }],
    });
    assert(
      preToolUse.some((entry: { matcher: string; hooks: { command: string }[] }) =>
        entry.matcher === "view_file" && entry.hooks[0]?.command === "/custom/read-guard.sh"
      ),
    );
    const allHooks: string[] = [];
    for (const entry of preToolUse) {
      for (const h of entry.hooks || []) {
        if (h && typeof h.command === "string") {
          allHooks.push(h.command);
        }
      }
    }
    assertEquals(
      allHooks[allHooks.length - 1],
      AGY_SKILL_RUN_HOOK_COMMAND,
      "agy-skill-run-hook.sh must be moved to the end",
    );
    const agyHookCount = allHooks.filter((c) => c === AGY_SKILL_RUN_HOOK_COMMAND).length;
    assertEquals(agyHookCount, 1, "agy-skill-run-hook.sh must appear exactly once in PreToolUse");
    assert(
      allHooks.includes("$HOME/.claude/hooks/agy-prompt-watch.sh"),
      "other hook must be preserved",
    );
  });
});

function installerArgs(sandbox: Sandbox, check = false): string[] {
  return [
    INSTALL_SCRIPT,
    "--hooks-dir",
    sandbox.hooksDir,
    "--settings-path",
    sandbox.settingsPath,
    "--agy-hooks-path",
    sandbox.agyHooksPath,
    "--agy-settings-path",
    sandbox.agySettingsPath,
    ...(check ? ["--check"] : []),
  ];
}

async function fakeAgy(
  sandbox: Sandbox,
  output: string,
  exit = 0,
): Promise<Record<string, string>> {
  const bin = `${sandbox.dir}/bin`;
  await Deno.mkdir(bin, { recursive: true });
  await Deno.writeTextFile(
    `${bin}/agy`,
    '#!/bin/bash\nprintf "%s\\n" "$AGY_TEST_PERMISSION_OUTPUT"\nexit "$AGY_TEST_PERMISSION_EXIT"\n',
  );
  await Deno.chmod(`${bin}/agy`, 0o755);
  return {
    PATH: `${bin}:${Deno.execPath().slice(0, Deno.execPath().lastIndexOf("/"))}:/usr/bin:/bin`,
    AGY_TEST_PERMISSION_OUTPUT: output,
    AGY_TEST_PERMISSION_EXIT: String(exit),
  };
}

Deno.test("working-directory grants install safely and both checks read only saved settings", async () => {
  await withSandbox(async (sandbox) => {
    const home = `${sandbox.dir}/home`;
    await Deno.mkdir(home, { recursive: true });
    const entries = [
      AGY_SKILL_RUN_ALLOW_ENTRY,
      `write_file(${home}/Dropbox/web-jam-llms)`,
      `write_file(${home}/WebJamApps)`,
    ];
    const baseEnv = { HOME: home };
    const initial = {
      custom: "keep",
      permissions: { allow: ["command(echo hello)"], deny: [entries[2]], ask: [entries[1]] },
    };
    await Deno.writeTextFile(sandbox.agySettingsPath, JSON.stringify(initial));
    const installed = await run("bash", installerArgs(sandbox), baseEnv);
    assertEquals(installed.code, 0, installed.stdout + installed.stderr);
    const settings = JSON.parse(await Deno.readTextFile(sandbox.agySettingsPath));
    assertEquals(settings, {
      ...initial,
      permissions: { ...initial.permissions, allow: [...initial.permissions.allow, ...entries] },
    });
    const backups = () =>
      [...Deno.readDirSync(sandbox.dir)].filter((e) => e.name.startsWith("agy-settings.json.bak-"));
    assertEquals(backups().length, 1);
    const before = await Deno.readTextFile(sandbox.agySettingsPath);
    const repeat = await run("bash", installerArgs(sandbox), baseEnv);
    assertEquals(repeat.code, 0, repeat.stdout + repeat.stderr);
    assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), before);
    assertEquals(backups().length, 1);
    const fake = await fakeAgy(sandbox, "", 1);
    const callLog = `${sandbox.dir}/calls`;
    await Deno.writeTextFile(
      `${sandbox.dir}/bin/agy`,
      `#!/bin/bash\nprintf called >> "$AGY_TEST_CALL_LOG"\nexit 1\n`,
    );
    const env = { ...fake, ...baseEnv, AGY_TEST_CALL_LOG: callLog };
    const cases: Array<[unknown, string[] | null]> = [
      [settings, []],
      ...entries.map((entry): [unknown, string[]] => [
        { permissions: { allow: entries.filter((e) => e !== entry) } },
        [entry],
      ]),
      [{
        permissions: {
          allow: [entries[0], `${entries[2]}-extra`, `other\n${entries[2]}`],
          deny: [entries[2]],
          ask: [entries[1]],
        },
      }, [entries[1], entries[2]]],
      [{}, entries],
      [{ permissions: {} }, entries],
      [{ permissions: null }, null],
      [{ permissions: { allow: [1] } }, null],
      [{ permissions: { allow: "wrong" } }, null],
    ];
    for (const [value, missing] of cases) {
      await Deno.writeTextFile(sandbox.agySettingsPath, JSON.stringify(value));
      const content = await Deno.readTextFile(sandbox.agySettingsPath);
      const stat = await Deno.stat(sandbox.agySettingsPath);
      const link = await Deno.readLink(`${sandbox.hooksDir}/agy-skill-run.sh`);
      for (const script of [INSTALL_SCRIPT, CHECK_SCRIPT]) {
        const args = installerArgs(sandbox, true);
        args[0] = script;
        const result = await run("bash", args, env);
        assertEquals(result.code, missing?.length === 0 ? 0 : 1, result.stdout + result.stderr);
        if (missing === null) {
          assert(result.stderr.includes("cannot read agy permissions"), result.stderr);
        } else {for (const entry of entries) {
            const line = `drift: agy allow-list entry ${entry} is missing`;
            assertEquals(
              result.stderr.split(line).length - 1,
              missing.includes(entry) ? 1 : 0,
              result.stderr,
            );
          }}
        assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), content);
        assertEquals(
          (await Deno.stat(sandbox.agySettingsPath)).mtime?.getTime(),
          stat.mtime?.getTime(),
        );
        assertEquals(await Deno.readLink(`${sandbox.hooksDir}/agy-skill-run.sh`), link);
        assertEquals(backups().length, 1);
      }
    }
    const metadata = async () => {
      const stat = await Deno.lstat(sandbox.agySettingsPath);
      return {
        isFile: stat.isFile,
        isSymlink: stat.isSymlink,
        dev: stat.dev,
        ino: stat.ino,
        mode: stat.mode,
        size: stat.size,
        mtime: stat.mtime?.getTime(),
        ctime: stat.ctime?.getTime(),
      };
    };
    const backupNames = () => backups().map((entry) => entry.name).sort();
    const linkPath = `${sandbox.hooksDir}/agy-skill-run.sh`;
    const assertMissing = async () => {
      try {
        await Deno.lstat(sandbox.agySettingsPath);
        throw new Error("settings unexpectedly exist");
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    };
    for (const content of ["{", null]) {
      if (content === null) await Deno.remove(sandbox.agySettingsPath);
      else await Deno.writeTextFile(sandbox.agySettingsPath, content);
      for (const script of [INSTALL_SCRIPT, CHECK_SCRIPT]) {
        if (content === null) await assertMissing();
        const beforeMetadata = content === null ? null : await metadata();
        const beforeLink = await Deno.readLink(linkPath);
        const beforeBackups = backupNames();
        const args = installerArgs(sandbox, true);
        args[0] = script;
        const result = await run("bash", args, env);
        assertEquals(result.code, 1, result.stdout + result.stderr);
        if (content === null) {
          await assertMissing();
          for (const entry of entries) {
            assert(
              result.stderr.includes(`drift: agy allow-list entry ${entry} is missing`),
              result.stderr,
            );
          }
        } else {
          assert(result.stderr.includes("cannot read agy permissions"), result.stderr);
          assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), content);
          assertEquals(await metadata(), beforeMetadata);
        }
        assertEquals(await Deno.readLink(linkPath), beforeLink);
        assertEquals(backupNames(), beforeBackups);
      }
    }
    await Deno.writeTextFile(sandbox.agySettingsPath, JSON.stringify(settings));
    await Deno.chmod(sandbox.agySettingsPath, 0o000);
    try {
      let unreadable = false;
      try {
        await Deno.readTextFile(sandbox.agySettingsPath);
      } catch (error) {
        if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
        unreadable = true;
      }
      if (unreadable) {
        for (const script of [INSTALL_SCRIPT, CHECK_SCRIPT]) {
          const beforeMetadata = await metadata();
          const beforeLink = await Deno.readLink(linkPath);
          const beforeBackups = backupNames();
          const args = installerArgs(sandbox, true);
          args[0] = script;
          const result = await run("bash", args, env);
          assertEquals(result.code, 1, result.stdout + result.stderr);
          assert(result.stderr.includes("cannot read agy permissions"), result.stderr);
          assert(!result.stderr.includes("drift: agy allow-list entry"), result.stderr);
          assertEquals(await metadata(), beforeMetadata);
          assertEquals(await Deno.readLink(linkPath), beforeLink);
          assertEquals(backupNames(), beforeBackups);
          // Read only after checking the unreadable mode and metadata; restore it for the next entry point.
          await Deno.chmod(sandbox.agySettingsPath, 0o600);
          try {
            assertEquals(
              await Deno.readTextFile(sandbox.agySettingsPath),
              JSON.stringify(settings),
            );
          } finally {
            await Deno.chmod(sandbox.agySettingsPath, 0o000);
          }
        }
      }
    } finally {
      await Deno.chmod(sandbox.agySettingsPath, 0o600);
    }
    try {
      await Deno.stat(callLog);
      throw new Error("verification invoked agy");
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    const claude = await Deno.readTextFile(sandbox.settingsPath);
    const codex = await Deno.readTextFile(`${sandbox.dir}/codex-hooks.json`);
    for (const entry of entries) {
      assert(!claude.includes(entry));
      assert(!codex.includes(entry));
    }
  });
});

Deno.test("installer refuses unreadable successful CLI output without changing permissions", async () => {
  await withSandbox(async (sandbox) => {
    const original = JSON.stringify({ permissions: { allow: ["command(echo hello)"] } });
    await Deno.writeTextFile(sandbox.agySettingsPath, original);
    for (
      const output of [
        "",
        "unrelated text",
        `global allow ${AGY_SKILL_RUN_ALLOW_ENTRY}\nunreadable row`,
      ]
    ) {
      const env = await fakeAgy(sandbox, output);
      const result = await run("bash", installerArgs(sandbox), env);
      assert(result.code !== 0, output);
      assert(result.stderr.includes("cannot read agy permissions"), result.stderr);
      assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), original);

      // --check is read-only ("Verifying the hook installation"): it reads the
      // persisted settings and never runs the agy CLI, so the CLI's output
      // cannot affect it; the missing allow row is reported as drift.
      const checked = await run("bash", installerArgs(sandbox, true), env);
      assert(checked.code !== 0, output);
      assert(!checked.stderr.includes("cannot read agy permissions"), checked.stderr);
      assert(
        checked.stderr.includes(
          `drift: agy allow-list entry ${AGY_SKILL_RUN_ALLOW_ENTRY} is missing`,
        ),
        checked.stderr,
      );
      assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), original);
    }
    const failed = await run("bash", installerArgs(sandbox), await fakeAgy(sandbox, "", 1));
    assert(failed.code !== 0);
    assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), original);
  });
});

Deno.test("installer adds only missing managed rules and rejects disagreement and failed backup", async () => {
  await withSandbox(async (sandbox) => {
    const home = `${sandbox.dir}/home`;
    await Deno.mkdir(home, { recursive: true });
    const entries = [
      AGY_SKILL_RUN_ALLOW_ENTRY,
      `write_file(${home}/Dropbox/web-jam-llms)`,
      `write_file(${home}/WebJamApps)`,
    ];
    const env = { HOME: home };
    for (
      const existing of [
        [],
        [entries[0]],
        ...entries.map((_, i) => entries.filter((__, j) => i !== j)),
      ]
    ) {
      const original = {
        marker: "keep",
        permissions: { allow: existing, deny: ["deny-rule"], ask: ["ask-rule"] },
      };
      await Deno.writeTextFile(sandbox.agySettingsPath, JSON.stringify(original));
      const result = await run("bash", installerArgs(sandbox), env);
      assertEquals(result.code, 0, result.stdout + result.stderr);
      assertEquals(JSON.parse(await Deno.readTextFile(sandbox.agySettingsPath)), {
        ...original,
        permissions: {
          ...original.permissions,
          allow: [...existing, ...entries.filter((e) => !existing.includes(e))],
        },
      });
    }
    const original = JSON.stringify({ permissions: { allow: [] } });
    await Deno.writeTextFile(sandbox.agySettingsPath, original);
    const beforeBackups = [...Deno.readDirSync(sandbox.dir)].filter((e) =>
      e.name.startsWith("agy-settings.json.bak-")
    ).map((e) => e.name).sort();
    const mismatch = await run("bash", installerArgs(sandbox), {
      ...await fakeAgy(sandbox, `global allow ${entries[2]}`),
      ...env,
    });
    assertEquals(mismatch.code, 1, mismatch.stdout + mismatch.stderr);
    assert(mismatch.stderr.includes("disagrees"), mismatch.stderr);
    assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), original);
    assertEquals(
      [...Deno.readDirSync(sandbox.dir)].filter((e) => e.name.startsWith("agy-settings.json.bak-"))
        .map((e) => e.name).sort(),
      beforeBackups,
    );
    const bin = `${sandbox.dir}/bin`;
    await Deno.remove(`${bin}/agy`);
    await Deno.writeTextFile(
      `${bin}/cp`,
      '#!/bin/bash\ncase "$2" in *.bak-*) exit 1;; esac\nexec /usr/bin/cp "$@"\n',
    );
    await Deno.chmod(`${bin}/cp`, 0o755);
    const failed = await run("bash", installerArgs(sandbox), {
      ...env,
      PATH: `${bin}:${Deno.execPath().slice(0, Deno.execPath().lastIndexOf("/"))}:/usr/bin:/bin`,
    });
    assertEquals(failed.code, 1, failed.stdout + failed.stderr);
    assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), original);
    assertEquals(
      [...Deno.readDirSync(sandbox.dir)].filter((e) => e.name.startsWith("agy-settings.json.bak-"))
        .map((e) => e.name).sort(),
      beforeBackups,
    );
  });
});

Deno.test("installer requires an exact global allow row, preserving other grants", async () => {
  await withSandbox(async (sandbox) => {
    for (
      const output of [
        `global\tdeny\t${AGY_SKILL_RUN_ALLOW_ENTRY}`,
        `workspace\tallow\t${AGY_SKILL_RUN_ALLOW_ENTRY}`,
        `global\tallow\t${AGY_SKILL_RUN_ALLOW_ENTRY}-different`,
      ]
    ) {
      const original = {
        marker: "keep",
        permissions: { allow: [], deny: [AGY_SKILL_RUN_ALLOW_ENTRY] },
      };
      await Deno.writeTextFile(sandbox.agySettingsPath, JSON.stringify(original));
      const env = await fakeAgy(sandbox, output);
      const check = await run("bash", installerArgs(sandbox, true), env);
      assert(check.code !== 0);
      assert(check.stderr.includes("agy allow-list entry"), check.stderr);
      const install = await run("bash", installerArgs(sandbox), env);
      assertEquals(install.code, 0, install.stdout + install.stderr);
      assertEquals(JSON.parse(await Deno.readTextFile(sandbox.agySettingsPath)), {
        ...original,
        permissions: { ...original.permissions, allow: MANAGED_ENTRIES },
      });
    }
    const original = JSON.stringify({ permissions: { allow: MANAGED_ENTRIES } });
    await Deno.writeTextFile(sandbox.agySettingsPath, original);
    const env = await fakeAgy(
      sandbox,
      MANAGED_ENTRIES.map((e) => `global\tallow\t${e}`).join("\n"),
    );
    const install = await run("bash", installerArgs(sandbox), env);
    assertEquals(install.code, 0, install.stdout + install.stderr);
    assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), original);
  });
});

Deno.test("installer JSON fallback refuses malformed permission structures unchanged", async () => {
  await withSandbox(async (sandbox) => {
    for (
      const settings of [
        null,
        [],
        { permissions: null },
        { permissions: [] },
        { permissions: { allow: "wrong" } },
        { permissions: { allow: [1] } },
        { permissions: { deny: "wrong" } },
        { permissions: { ask: {} } },
      ]
    ) {
      const original = JSON.stringify(settings);
      await Deno.writeTextFile(sandbox.agySettingsPath, original);
      for (const check of [false, true]) {
        const result = await run("bash", installerArgs(sandbox, check));
        assert(result.code !== 0, original);
        assert(result.stderr.includes("cannot read agy permissions"), result.stderr);
        assertEquals(await Deno.readTextFile(sandbox.agySettingsPath), original);
      }
    }
  });
});

Deno.test("install-hooks.sh honors AGY_SETTINGS_PATH environment variable", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    const res = await run(
      "bash",
      [
        INSTALL_SCRIPT,
        "--hooks-dir",
        hooksDir,
        "--settings-path",
        settingsPath,
        "--agy-hooks-path",
        agyHooksPath,
      ],
      { AGY_SETTINGS_PATH: agySettingsPath },
    );
    assertEquals(res.code, 0, res.stdout + res.stderr);

    const agySettings = JSON.parse(await Deno.readTextFile(agySettingsPath));
    assert(
      agySettings.permissions?.allow?.includes(AGY_SKILL_RUN_ALLOW_ENTRY),
      "allow entry must be added to AGY_SETTINGS_PATH target",
    );
  });
});

Deno.test("install-hooks.sh backs up conflicting non-symlink file at agy-skill-run destination", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    await Deno.mkdir(hooksDir, { recursive: true });
    const targetPath = `${hooksDir}/agy-skill-run.sh`;
    await Deno.writeTextFile(targetPath, "pre-existing-content");

    const res = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(res.code, 0, res.stdout + res.stderr);

    const stat = await Deno.lstat(targetPath);
    assert(stat.isSymlink, "expected target to become a symlink");

    const entries = [...Deno.readDirSync(hooksDir)];
    const backupEntry = entries.find((e) => e.name.startsWith("agy-skill-run.sh.bak-"));
    assert(backupEntry, "expected backup file for previous agy-skill-run.sh");
    const backupContent = await Deno.readTextFile(`${hooksDir}/${backupEntry.name}`);
    assertEquals(backupContent, "pre-existing-content");
  });
});

Deno.test("install-hooks.sh --check passes on clean installation", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    const installRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

    const checkRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
      "--check",
    ]);
    assertEquals(checkRes.code, 0, checkRes.stdout + checkRes.stderr);
    assert(checkRes.stdout.includes("check passed (no drift)"));
  });
});

Deno.test("install-hooks.sh --check reports drift when agy allow-list entry is missing", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    const installRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

    // Strip allow entry from agy settings
    const settings = JSON.parse(await Deno.readTextFile(agySettingsPath));
    settings.permissions.allow = settings.permissions.allow.filter(
      (e: string) => e !== AGY_SKILL_RUN_ALLOW_ENTRY,
    );
    await Deno.writeTextFile(agySettingsPath, JSON.stringify(settings, null, 2));

    const checkRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
      "--check",
    ]);
    assertEquals(checkRes.code, 1, checkRes.stdout + checkRes.stderr);
    assert(
      checkRes.stderr.includes(
        `drift: agy allow-list entry ${AGY_SKILL_RUN_ALLOW_ENTRY} is missing`,
      ),
    );
  });
});

Deno.test("install-hooks.sh --check reports drift when agy-skill-run hook is not last or missing", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    const installRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

    // Append another hook after agy-skill-run-hook.sh in agy hooks.json
    const hooksData = JSON.parse(await Deno.readTextFile(agyHooksPath));
    hooksData.hooks.PreToolUse.push({
      matcher: ".*",
      hooks: [{ type: "command", command: "$HOME/.claude/hooks/trailing-hook.sh" }],
    });
    await Deno.writeTextFile(agyHooksPath, JSON.stringify(hooksData, null, 2));

    const checkResNotLast = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
      "--check",
    ]);
    assertEquals(checkResNotLast.code, 1, checkResNotLast.stdout + checkResNotLast.stderr);
    assert(checkResNotLast.stderr.includes("drift: agy-skill-run hook is not last"));

    // Remove agy-skill-run-hook.sh entirely
    hooksData.hooks.PreToolUse = hooksData.hooks.PreToolUse.filter(
      (entry: { hooks?: Array<{ command?: string }> }) =>
        !entry.hooks?.some((h) => h.command === AGY_SKILL_RUN_HOOK_COMMAND),
    );
    await Deno.writeTextFile(agyHooksPath, JSON.stringify(hooksData, null, 2));

    const checkResMissing = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
      "--check",
    ]);
    assertEquals(checkResMissing.code, 1, checkResMissing.stdout + checkResMissing.stderr);
    assert(checkResMissing.stderr.includes("drift: agy-skill-run hook is missing"));
  });
});

Deno.test("install-hooks.sh --check reports drift when agy-skill-run.sh symlink is missing", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    const installRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assertEquals(installRes.code, 0, installRes.stdout + installRes.stderr);

    // Remove the symlink
    await Deno.remove(`${hooksDir}/agy-skill-run.sh`);

    const checkRes = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
      "--check",
    ]);
    assertEquals(checkRes.code, 1, checkRes.stdout + checkRes.stderr);
    assert(checkRes.stderr.includes("drift: agy-skill-run script is not linked"));
  });
});

Deno.test("install-hooks.sh fails closed when agy hooks or settings JSON is unparseable", async () => {
  await withSandbox(async ({ hooksDir, settingsPath, agyHooksPath, agySettingsPath }) => {
    // Corrupt agy hooks JSON
    await Deno.writeTextFile(agyHooksPath, "not-valid-json{{{");

    const checkResHooks = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
      "--check",
    ]);
    assert(checkResHooks.code !== 0, "must fail closed on unparseable hooks file");
    assert(checkResHooks.stderr.includes("error: cannot parse agy hooks file"));

    // Valid hooks JSON, corrupted settings JSON
    await Deno.writeTextFile(agyHooksPath, JSON.stringify({ hooks: {} }));
    await Deno.writeTextFile(agySettingsPath, "{ unparseable settings JSON");

    const checkResSettings = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
      "--check",
    ]);
    assert(checkResSettings.code !== 0, "must fail closed on unparseable settings file");
    assert(checkResSettings.stderr.includes("cannot read agy permissions"));

    // Normal install mode must also fail closed on unparseable settings JSON
    const installResSettings = await run("bash", [
      INSTALL_SCRIPT,
      "--hooks-dir",
      hooksDir,
      "--settings-path",
      settingsPath,
      "--agy-hooks-path",
      agyHooksPath,
      "--agy-settings-path",
      agySettingsPath,
    ]);
    assert(
      installResSettings.code !== 0,
      "normal install mode must fail closed on unparseable settings file",
    );
    assert(installResSettings.stderr.includes("cannot read agy permissions"));
  });
});

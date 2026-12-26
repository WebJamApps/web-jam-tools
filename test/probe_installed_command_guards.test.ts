import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { readHookRegistrations } from "../src/install-codex/hooks.ts";
import { updateConfig } from "../src/install-codex/config.ts";
import {
  type ProbeGuard,
  probeInstalledGuard,
  type ProbeOptions,
} from "../scripts/probe-installed-command-guards.ts";

const ROOT = new URL("..", import.meta.url).pathname;
const SCRIPT = join(ROOT, "scripts/probe-installed-command-guards.ts");

const GUARD_SCRIPTS: Record<ProbeGuard, string> = {
  irreversible: "block-irreversible-operations.sh",
  "merge-deploy": "block-dangerous-git-deploy.sh",
};

async function fixture(
  run: (options: ProbeOptions) => Promise<void>,
  guard: ProbeGuard = "irreversible",
): Promise<void> {
  const dir = await Deno.makeTempDir({ prefix: "apostrophe-installed-" });
  const home = join(dir, "home");
  const repoDir = join(dir, "canonical-clone");
  const script = GUARD_SCRIPTS[guard];
  try {
    for (const path of [".claude/hooks", ".gemini/config", ".codex"]) {
      await Deno.mkdir(join(home, path), { recursive: true });
    }
    await Deno.mkdir(join(repoDir, "hooks/lib"), { recursive: true });
    for (
      const name of [
        "block-irreversible-operations.sh",
        "block-dangerous-git-deploy.sh",
        "agy-hook-shim.sh",
      ]
    ) {
      await Deno.copyFile(join(ROOT, "hooks", name), join(repoDir, "hooks", name));
      await Deno.symlink(join(repoDir, "hooks", name), join(home, ".claude/hooks", name));
    }
    for (
      const name of [
        "normalize_command.ts",
        "check_irreversible_operations.ts",
        "check_dangerous_git_deploy.ts",
        "check_gh_api.ts",
        "agy_hook_shim.ts",
        "agy_identity.ts",
        "agy_session_reader.ts",
        "detect_credential_literal.ts",
        "run_hook.sh",
      ]
    ) {
      await Deno.copyFile(join(ROOT, "hooks/lib", name), join(repoDir, "hooks/lib", name));
      if (name.endsWith(".sh")) {
        await Deno.chmod(join(repoDir, "hooks/lib", name), 0o755);
      }
    }

    const wanted = readHookRegistrations(
      await Deno.readTextFile(join(ROOT, "scripts/install-hooks.sh")),
      home,
    );
    const registration = wanted.PreToolUse.find((entry) =>
      entry.hooks[0].command.includes(script)
    )!;
    const matcher = registration.matcher!;
    const target = join(home, ".claude/hooks", script);
    const config = (command: string, match = matcher) =>
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: match, hooks: [{ type: "command", command }] }] },
      });
    await Deno.writeTextFile(join(home, ".claude/settings.json"), config(`"${target}"`));
    await Deno.writeTextFile(
      join(home, ".gemini/config/hooks.json"),
      config(
        `$HOME/.claude/hooks/agy-hook-shim.sh PreToolUse ${
          btoa(matcher)
        } $HOME/.claude/hooks/${script}`,
        ".*",
      ),
    );
    await Deno.writeTextFile(join(home, ".codex/config.toml"), updateConfig("", wanted, home).text);
    await run({ surface: "claude", home, repoDir, guard });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

for (const surface of ["claude", "agy", "codex"] as const) {
  Deno.test(`apostrophe installed ${surface}: CLI verifies existing registration and all 36 cases without changing config`, async () => {
    await fixture(async (options) => {
      const configs = [".claude/settings.json", ".gemini/config/hooks.json", ".codex/config.toml"];
      const before = await Promise.all(
        configs.map((path) => Deno.readTextFile(join(options.home, path))),
      );
      const result = await new Deno.Command("deno", {
        args: [
          "run",
          "--config",
          join(ROOT, "deno.json"),
          "--allow-read",
          "--allow-write=/tmp",
          "--allow-env=HOME",
          "--allow-run=bash",
          SCRIPT,
          "--guard",
          "irreversible",
          "--surface",
          surface,
          "--home",
          options.home,
          "--repo-dir",
          options.repoDir,
        ],
        env: { HOME: options.home },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
      assertStringIncludes(
        new TextDecoder().decode(result.stdout),
        `${surface} irreversible: 36/36 literal cases passed`,
      );
      assertEquals(
        await Promise.all(configs.map((path) => Deno.readTextFile(join(options.home, path)))),
        before,
      );
    });
  });
}

Deno.test("apostrophe probe sends a filesystem write only as data, without creating the file", async () => {
  await fixture(async (options) => {
    const destination = join(options.home, "must-not-exist");
    assertEquals(
      await probeInstalledGuard(options, [{
        id: 1,
        command: `touch '${destination}'`,
        irreversible: "allow",
      }]),
      { passed: 1, total: 1 },
    );
    await assertRejects(() => Deno.stat(destination), Deno.errors.NotFound);
  });
});

Deno.test("apostrophe probe refuses an arbitrary registration command rather than executing it", async () => {
  await fixture(async (options) => {
    const destination = join(options.home, "must-not-exist");
    const hook = join(options.home, ".claude/hooks/block-irreversible-operations.sh");
    await Deno.writeTextFile(
      join(options.home, ".claude/settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{
            matcher: "Bash",
            hooks: [{ type: "command", command: `touch '${destination}' ${hook}` }],
          }],
        },
      }),
    );
    await assertRejects(() => probeInstalledGuard(options), Error, "expected surface");
    await assertRejects(() => Deno.stat(destination), Deno.errors.NotFound);
  });
});

Deno.test("apostrophe probe refuses a broken symlink, missing registration and wrong Codex surface", async () => {
  await fixture(async (options) => {
    await assertRejects(
      () => probeInstalledGuard({ ...options, repoDir: join(options.home, "missing") }),
      Deno.errors.NotFound,
    );
    await Deno.writeTextFile(join(options.home, ".claude/settings.json"), "{}");
    await assertRejects(() => probeInstalledGuard(options), Error, "no PreToolUse");
    const path = join(options.home, ".codex/config.toml");
    await Deno.writeTextFile(
      path,
      (await Deno.readTextFile(path)).replaceAll("WJT_SURFACE=codex ", ""),
    );
    await assertRejects(
      () => probeInstalledGuard({ ...options, surface: "codex" }),
      Error,
      "expected surface",
    );
  });
});

// web-jam-tools#1422: the same probe, extended to the merge/deploy guard, proves its existing
// registration on each tool (Claude Code symlink, agy shim, Codex with WJT_SURFACE=codex) and its
// column of all 36 literal cases, without changing any configuration.
for (const surface of ["claude", "agy", "codex"] as const) {
  Deno.test(`apostrophe installed merge-deploy ${surface}: CLI verifies existing registration and all 36 cases without changing config`, async () => {
    await fixture(async (options) => {
      const configs = [".claude/settings.json", ".gemini/config/hooks.json", ".codex/config.toml"];
      const before = await Promise.all(
        configs.map((path) => Deno.readTextFile(join(options.home, path))),
      );
      const result = await new Deno.Command("deno", {
        args: [
          "run",
          "--config",
          join(ROOT, "deno.json"),
          "--allow-read",
          "--allow-write=/tmp",
          "--allow-env=HOME",
          "--allow-run=bash",
          SCRIPT,
          "--guard",
          "merge-deploy",
          "--surface",
          surface,
          "--home",
          options.home,
          "--repo-dir",
          options.repoDir,
        ],
        env: { HOME: options.home },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
      assertStringIncludes(
        new TextDecoder().decode(result.stdout),
        `${surface} merge-deploy: 36/36 literal cases passed`,
      );
      assertEquals(
        await Promise.all(configs.map((path) => Deno.readTextFile(join(options.home, path)))),
        before,
      );
    }, "merge-deploy");
  });
}

Deno.test("apostrophe merge-deploy probe reports a mismatched outcome and a case with no column", async () => {
  await fixture(async (options) => {
    await assertRejects(
      () =>
        probeInstalledGuard(options, [{
          id: 25,
          command: "git push origin dev # don't",
          irreversible: "allow",
          mergeDeploy: "allow",
        }]),
      Error,
      "literal case 25: expected allow, received operation",
    );
    await assertRejects(
      () => probeInstalledGuard(options, [{ id: 99, command: "echo hi", irreversible: "allow" }]),
      Error,
      "has no outcome for this guard",
    );
  }, "merge-deploy");
});

Deno.test("apostrophe probe CLI refuses an unknown guard name", async () => {
  const result = await new Deno.Command("deno", {
    args: [
      "run",
      "--config",
      join(ROOT, "deno.json"),
      "-A",
      SCRIPT,
      "--guard",
      "other",
      "--surface",
      "claude",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(result.code, 1);
  assertStringIncludes(
    new TextDecoder().decode(result.stderr),
    "--guard irreversible|merge-deploy",
  );
});

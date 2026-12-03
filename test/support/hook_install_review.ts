import { assertEquals, assertStringIncludes } from "@std/assert";
import * as path from "@std/path";

const repo = path.resolve(path.fromFileUrl(new URL("../..", import.meta.url)));
const reviewCommand = "bash scripts/install-hooks.sh --check";

export async function testHookInstallReview(
  hook: string,
  fixture: (home: string) => Promise<{ operation: string; refusal: string }>,
): Promise<void> {
  const temp = await Deno.makeTempDir({ prefix: "hook-install-review-" });
  try {
    const home = path.join(temp, "home");
    await Deno.mkdir(home);
    const { operation, refusal } = await fixture(home);
    const review = path.join(temp, "review-worktree");
    const scripts = path.join(review, "scripts");
    await Deno.mkdir(scripts, { recursive: true });
    const installer = path.join(scripts, "install-hooks.sh");
    const verifier = path.join(scripts, "check-hooks.sh");
    const missingMerge = "missing-settings-merge.ts";
    const missingDeps = "missing-hook-runtime-deps.ts";
    const installerSource = await Deno.readTextFile(path.join(repo, "scripts/install-hooks.sh"));
    const verifierSource = await Deno.readTextFile(
      path.join(repo, "scripts/check-hooks.sh"),
    );
    for (const entry of Deno.readDirSync(path.join(repo, "scripts"))) {
      if (entry.name === "install-hooks.sh" || entry.name === "check-hooks.sh") continue;
      await Deno.symlink(path.join(repo, "scripts", entry.name), path.join(scripts, entry.name));
    }
    await Deno.writeTextFile(path.join(scripts, "fixture-safe.sh"), "#!/usr/bin/env bash\ntrue\n");
    await Deno.writeTextFile(
      path.join(scripts, "fixture-blocked.sh"),
      `#!/usr/bin/env bash\n${operation}\n`,
    );
    const ownFolders = [
      ['$(dirname "${BASH_SOURCE[0]}")', false],
      ['$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")', true],
    ] as const;
    const resolvedCases = ownFolders.flatMap(([query, real]) =>
      [false, true].map((parent) => {
        const suffix = parent ? (real ? '"/..' : '/.."') : '"';
        const folder = `OWN_DIR="$(cd "${query}${suffix} && pwd)"`;
        const helperPath = parent ? "scripts/fixture-safe.sh" : "fixture-safe.sh";
        return {
          cwd: review,
          entry: `#!/usr/bin/env bash\n${folder}\nif ! "$OWN_DIR/${helperPath}"; then exit 1; fi\n`,
          helper: verifierSource,
          reason: "",
        };
      })
    );
    const hookPath = path.join(repo, "hooks", hook);
    const cases = [
      { cwd: repo, entry: installerSource, helper: verifierSource, reason: "" },
      ...resolvedCases,
      {
        cwd: review,
        entry: installerSource.replace("set -euo pipefail", `set -euo pipefail\n${operation}`),
        helper: verifierSource,
        reason: refusal,
      },
      {
        cwd: review,
        entry: [
          "#!/usr/bin/env bash",
          'OWN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
          'if ! "$OWN_DIR/fixture-unreadable.sh"; then exit 1; fi',
        ].join("\n"),
        helper: verifierSource,
        reason: `Cannot read the script ${path.join(scripts, "fixture-unreadable.sh")} yet`,
      },
      {
        cwd: review,
        entry: [
          "#!/usr/bin/env bash",
          'OWN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
          'if ! bash "$OWN_DIR/fixture-blocked.sh"; then exit 1; fi',
        ].join("\n"),
        helper: verifierSource,
        reason: refusal,
      },
      {
        cwd: review,
        entry: [
          "#!/usr/bin/env bash",
          `OWN_DIR="$(printf '%s' '${scripts}')"`,
          'bash "$OWN_DIR/fixture-safe.sh"',
        ].join("\n"),
        helper: verifierSource,
        reason: "cannot resolve script path",
      },
      {
        cwd: review,
        entry: installerSource,
        helper: `${operation}\n${verifierSource}`,
        reason: refusal,
      },
      {
        cwd: review,
        entry: installerSource,
        helper: verifierSource.replaceAll("merge-hooks-into-settings.ts", missingMerge),
        reason: `Cannot read the script ${path.join(scripts, missingMerge)} yet`,
      },
      {
        cwd: review,
        entry: installerSource,
        helper: verifierSource.replaceAll("check-hook-runtime-deps.ts", missingDeps),
        reason: `Cannot read the script ${path.join(scripts, missingDeps)} yet`,
      },
      {
        cwd: review,
        entry: installerSource,
        helper: null,
        reason: `Cannot read the script ${verifier} yet`,
      },
    ];
    for (const entry of cases) {
      await Deno.writeTextFile(installer, entry.entry);
      if (entry.helper === null) await Deno.remove(verifier);
      else await Deno.writeTextFile(verifier, entry.helper);
      for (const surface of ["claude", "agy", "codex"]) {
        const agy = surface === "agy";
        const codex = surface === "codex";
        // Codex carries both session cwd and per-command tool_input.workdir; keep them distinct
        // so both guards prove they inspect the command working directory rather than session cwd.
        const codexSessionCwd = entry.cwd === repo ? temp : repo;
        const payload = agy
          ? {
            toolCall: { name: "run_command", args: { CommandLine: reviewCommand, Cwd: entry.cwd } },
          }
          : codex
          ? {
            tool_name: "Bash",
            cwd: codexSessionCwd,
            tool_input: { command: reviewCommand, workdir: entry.cwd },
          }
          : { tool_name: "Bash", cwd: entry.cwd, tool_input: { command: reviewCommand } };
        const command = new Deno.Command("bash", {
          args: agy
            ? [path.join(repo, "hooks/agy-hook-shim.sh"), "PreToolUse", btoa("Bash"), hookPath]
            : [hookPath],
          env: {
            HOME: home,
            CLAUDE_SETTINGS_PATH: path.join(home, "settings.json"),
            DENO_DIR: Deno.env.get("DENO_DIR") ??
              path.join(Deno.env.get("HOME") ?? temp, ".cache/deno"),
            AGY_HOOK_RECORD_PATH: "off",
            WJT_SURFACE: surface,
          },
          stdin: "piped",
          stdout: "piped",
          stderr: "piped",
        }).spawn();
        const stdin = command.stdin.getWriter();
        await stdin.write(new TextEncoder().encode(JSON.stringify(payload)));
        await stdin.close();
        const result = await command.output();
        const stderr = new TextDecoder().decode(result.stderr);
        const stdout = new TextDecoder().decode(result.stdout);
        const denied = entry.reason !== "";
        assertEquals(result.code, agy ? 0 : denied ? 2 : 0, `${surface}: ${stderr}`);
        if (agy) assertEquals(JSON.parse(stdout).decision, denied ? "deny" : "allow", stdout);
        if (denied) assertStringIncludes(agy ? JSON.parse(stdout).reason : stderr, entry.reason);
      }
    }
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
}

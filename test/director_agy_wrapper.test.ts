import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";

const script = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
const decoder = new TextDecoder();

Deno.test("PR wrapper requires the guard and scrubs the worker environment", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-pr-wrapper-" });
  const bin = join(root, "bin");
  await Deno.mkdir(bin);
  try {
    const scripts: Record<string, string> = {
      pgrep: "#!/usr/bin/env bash\nexit 1\n",
      deno: '#!/usr/bin/env bash\nexit "${GUARD_RESULT:-0}"\n',
      agy:
        '#!/usr/bin/env bash\n[ -z "${DIRECTOR_FAKE_SECRET:-}" ] || exit 50\nprintf \'%s\\n\' "$@" > "$HOME/agy-args"\n',
    };
    for (const [name, body] of Object.entries(scripts)) {
      await Deno.writeTextFile(join(bin, name), body);
      await Deno.chmod(join(bin, name), 0o755);
    }
    const invoke = (guard: string) =>
      new Deno.Command("bash", {
        args: [
          script,
          "--director-pr-action",
          "run",
          "pr:WebJamApps/tools#7",
          "handoff",
          "gemini-4-hydrogen-high",
          "/pr-review WebJamApps/tools#7",
        ],
        clearEnv: true,
        env: {
          HOME: root,
          USER: "fixture",
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
          DIRECTOR_FAKE_SECRET: "fixture-only",
          GUARD_RESULT: guard,
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
    assertEquals((await invoke("1")).code, 1);
    await assertRejects(() => Deno.stat(join(root, "agy-args")));
    assertEquals((await invoke("0")).code, 0);
    const args = await Deno.readTextFile(join(root, "agy-args"));
    assertStringIncludes(args, "--mode\ndefault\n");
    assertStringIncludes(args, "/pr-review WebJamApps/tools#7");
    assert(!args.includes("--dangerously-skip-permissions"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Director agy wrapper runs one scrubbed turn with normal permissions", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-agy-wrapper-" });
  const name = `DirectorFixture${crypto.randomUUID().replaceAll("-", "")}`;
  const repo = join(root, name);
  const bin = join(root, "bin");
  const worktree = `/tmp/agy-worktrees/${name}-agy-123-test-director`;
  await Deno.mkdir(repo, { recursive: true });
  await Deno.mkdir(bin);
  const git = (args: string[]) =>
    new Deno.Command("git", { args, cwd: repo, stdout: "null", stderr: "null" }).output();
  try {
    assert((await git(["init", "-b", "dev"])).success);
    assert((await git(["config", "user.name", "Test"])).success);
    assert((await git(["config", "user.email", "test@example.com"])).success);
    await Deno.writeTextFile(join(repo, "README"), "fixture\n");
    assert((await git(["add", "README"])).success);
    assert((await git(["commit", "-m", "fixture"])).success);
    assert((await git(["remote", "add", "origin", repo])).success);
    const gh =
      `#!/usr/bin/env bash\nif [ "$1" = issue ]; then printf '%s' '{"title":"Test director","body":"fixture","comments":[]}'; elif [ "$1" = api ]; then printf '[]'; elif [ "$1" = pr ]; then printf ''; else exit 1; fi\n`;
    const agy =
      `#!/usr/bin/env bash\nset -eu\n[ -z "\${DIRECTOR_FAKE_SECRET:-}" ] || exit 50\nprintf '%s\\n' "$@" > "$HOME/agy-args"\nprintf '%s\\n' '{"event":"init","conversation_id":"session","init":{"cwd":"/tmp/example","model":"gemini-4-hydrogen-high","permission_mode":"request-review"}}'\n`;
    await Deno.writeTextFile(join(bin, "gh"), gh);
    await Deno.writeTextFile(join(bin, "agy"), agy);
    await Deno.chmod(join(bin, "gh"), 0o755);
    await Deno.chmod(join(bin, "agy"), 0o755);
    const result = await new Deno.Command("bash", {
      args: [script, "--director-turn", "--no-land", `${name}#123`],
      clearEnv: true,
      env: {
        HOME: root,
        USER: "fixture",
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        AGY_WEBJAM_ROOT: root,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
        AGY_MODELS: "gemini-4-hydrogen-high",
        DIRECTOR_FAKE_SECRET: "fixture-only",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/dev/null",
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, 0, decoder.decode(result.stderr));
    const stdout = decoder.decode(result.stdout).trim();
    assertEquals(JSON.parse(stdout).event, "init");
    const args = await Deno.readTextFile(join(root, "agy-args"));
    assertStringIncludes(args, "--mode\ndefault\n");
    assertStringIncludes(args, "--output-format\nstream-json\n");
    assert(!args.includes("--dangerously-skip-permissions"));
    assertStringIncludes(args, `/work-issue ${name}#123`);
  } finally {
    await git(["worktree", "remove", "--force", worktree]);
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("PR, transfer, and resume wrappers do not block on an unrelated running agy process", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-agy-two-neon-wrapper-" });
  const bin = join(root, "bin");
  await Deno.mkdir(bin);
  try {
    // Simulate another Neon worker or idle agy process running (pgrep -x agy exits 0!).
    const scripts: Record<string, string> = {
      pgrep: "#!/usr/bin/env bash\necho 99999\nexit 0\n",
      deno: "#!/usr/bin/env bash\nexit 0\n",
      agy: '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@" > "$HOME/agy-args"\n',
    };
    for (const [name, body] of Object.entries(scripts)) {
      await Deno.writeTextFile(join(bin, name), body);
      await Deno.chmod(join(bin, name), 0o755);
    }
    for (
      const args of [
        [
          "--director-pr-action",
          "run",
          "pr:WebJamApps/tools#7",
          "handoff",
          "gemini-4-neon-high",
          "/pr-review WebJamApps/tools#7",
        ],
        [
          "--director-transfer",
          "run",
          "WebJamApps/tools#7",
          "transfer",
          "launch",
          "gemini-4-neon-high",
          "continue transfer",
        ],
        [
          "--director-resume",
          "run",
          "WebJamApps/tools#7",
          "continuation",
          "conv-neon-1",
          "gemini-4-neon-high",
          "continue work",
        ],
      ]
    ) {
      const result = await new Deno.Command("bash", {
        args: [script, ...args],
        clearEnv: true,
        env: { HOME: root, USER: "fixture", PATH: `${bin}:${Deno.env.get("PATH") ?? ""}` },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, 0, `${args[0]} failed: ${decoder.decode(result.stderr)}`);
      const recorded = await Deno.readTextFile(join(root, "agy-args"));
      assertStringIncludes(recorded, "gemini-4-neon-high");
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("resume wrapper forwards prompt and resume token to guard only, and scrubs token from agy", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-resume-wrapper-token-" });
  const bin = join(root, "bin");
  await Deno.mkdir(bin);
  try {
    const scripts: Record<string, string> = {
      pgrep: "#!/usr/bin/env bash\nexit 1\n",
      deno:
        '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@" > "$HOME/guard-args"\nprintf \'%s\' "${DIRECTOR_RESUME_TOKEN:-}" > "$HOME/guard-token"\nexit "${GUARD_RESULT:-0}"\n',
      agy:
        '#!/usr/bin/env bash\n[ -z "${DIRECTOR_RESUME_TOKEN:-}" ] || exit 51\n[ -z "${DIRECTOR_FAKE_SECRET:-}" ] || exit 50\nprintf \'%s\\n\' "$@" > "$HOME/agy-args"\n',
    };
    for (const [name, body] of Object.entries(scripts)) {
      await Deno.writeTextFile(join(bin, name), body);
      await Deno.chmod(join(bin, name), 0o755);
    }
    const invoke = (guardResult: string) =>
      new Deno.Command("bash", {
        args: [
          script,
          "--director-resume",
          "run-1",
          "WebJamApps/web-jam-tools#2438",
          "cont-1",
          "conv-neon-1",
          "gemini-4-neon-high",
          "Continue the saved issue work",
        ],
        clearEnv: true,
        env: {
          HOME: root,
          USER: "fixture",
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
          DIRECTOR_RESUME_TOKEN: "a".repeat(64),
          DIRECTOR_FAKE_SECRET: "must-be-scrubbed",
          GUARD_RESULT: guardResult,
        },
        stdout: "piped",
        stderr: "piped",
      }).output();

    // Guard refusal stops before agy runs.
    assertEquals((await invoke("1")).code, 1);
    await assertRejects(() => Deno.stat(join(root, "agy-args")));

    // Guard success passes write permission, git, prompt and token to guard, then scrubs token from agy.
    const ok = await invoke("0");
    assertEquals(ok.code, 0, decoder.decode(ok.stderr));
    const guardArgs = await Deno.readTextFile(join(root, "guard-args"));
    assertStringIncludes(guardArgs, `--allow-write=${root}/.local/state/web-jam-tools/director`);
    assertStringIncludes(guardArgs, "git");
    assertStringIncludes(guardArgs, "Continue the saved issue work");
    assertEquals(await Deno.readTextFile(join(root, "guard-token")), "a".repeat(64));
    const agyArgs = await Deno.readTextFile(join(root, "agy-args"));
    assertStringIncludes(agyArgs, "--conversation\nconv-neon-1\n");
    assertStringIncludes(agyArgs, "Continue the saved issue work");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

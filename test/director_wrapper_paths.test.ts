import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";

Deno.test("Director wrapper paths invoke scoped guards from the saved checkout with a fake provider", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-wrapper-" });
  try {
    const bin = join(root, "bin"), cwd = join(root, "checkout");
    await Deno.mkdir(bin);
    await Deno.mkdir(cwd);
    const fake = async (name: string, body: string) => {
      const path = join(bin, name);
      await Deno.writeTextFile(path, `#!/bin/bash\n${body}\n`);
      await Deno.chmod(path, 0o700);
    };
    await fake("deno", 'printf "%s\\n" "$@" > "$HOME/guard-args"; pwd > "$HOME/guard-cwd"');
    await fake("pgrep", "exit 1");
    await fake("agy", 'printf "%s\\n" "$@" > "$HOME/provider-args"; printf "fake-provider\\n"');
    const script = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
    for (
      const [mode, args, guard] of [
        ["transfer", [
          "--director-transfer",
          "run",
          "key",
          "intent",
          "launch",
          "gemini-4-neon-high",
          "prompt",
        ], "agy_transfer_guard.ts"],
        ["resume", [
          "--director-resume",
          "run",
          "key",
          "intent",
          "session",
          "gemini-4-neon-high",
          "prompt",
        ], "agy_resume_guard.ts"],
      ] as const
    ) {
      const child = await new Deno.Command("bash", {
        args: [script, ...args],
        cwd,
        clearEnv: true,
        env: { HOME: root, PATH: `${bin}:/usr/bin:/bin`, USER: "fixture" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(child.code, 0, mode);
      assertStringIncludes(new TextDecoder().decode(child.stdout), "fake-provider");
      const guardArgs = await Deno.readTextFile(join(root, "guard-args"));
      assertStringIncludes(guardArgs, "--config\n");
      assertStringIncludes(guardArgs, "deno.json\n");
      assertStringIncludes(guardArgs, "/bin/bash");
      assertStringIncludes(guardArgs, guard);
      if (mode === "transfer") {
        assertStringIncludes(guardArgs, "launch\ngemini-4-neon-high\nprompt");
      }
      assertEquals((await Deno.readTextFile(join(root, "guard-cwd"))).trim(), cwd);
      const providerArgs = await Deno.readTextFile(join(root, "provider-args"));
      assertStringIncludes(providerArgs, "--mode\ndefault\n");
      assert(!providerArgs.includes("--dangerously-skip-permissions"));
      if (mode === "resume") assertStringIncludes(providerArgs, "--conversation\nsession\n");
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a Director launch whose model has no author stops before the guard and the provider", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-wrapper-" });
  try {
    const bin = join(root, "bin");
    await Deno.mkdir(bin);
    for (
      const [name, body] of [
        [
          "deno",
          'case "$*" in *--agy-launch-author*) echo "no author" >&2; exit 1;; esac; touch "$HOME/guard-ran"',
        ],
        ["pgrep", "exit 1"],
        ["agy", 'touch "$HOME/provider-ran"'],
      ]
    ) {
      const path = join(bin, name);
      await Deno.writeTextFile(path, `#!/bin/bash\n${body}\n`);
      await Deno.chmod(path, 0o700);
    }
    const script = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
    for (
      const args of [
        ["--director-pr-action", "run", "key", "handoff", "retired-model", "prompt"],
        ["--director-transfer", "run", "key", "intent", "launch", "retired-model", "prompt"],
        ["--director-resume", "run", "key", "intent", "session", "retired-model", "prompt"],
      ]
    ) {
      const child = await new Deno.Command("bash", {
        args: [script, ...args],
        cwd: root,
        clearEnv: true,
        env: { HOME: root, PATH: `${bin}:/usr/bin:/bin`, USER: "fixture" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(child.code, 1, args[0]);
      assertStringIncludes(new TextDecoder().decode(child.stderr), "no author");
      const left = [...Deno.readDirSync(root)].map((entry) => entry.name);
      assert(!left.includes("guard-ran"), args[0]);
      assert(!left.includes("provider-ran"), args[0]);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

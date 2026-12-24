// The model and effort an operator names reach every agy start the launcher makes (tier-order
// design, "The agy model guard" and "Signing from agy’s model record"). Runs the real launcher
// against a throwaway repository with stubbed gh and agy. No live agy call is made.
import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";

const LAUNCHER = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;

const FAKE_GH = `#!/usr/bin/env bash
case "\${1:-}" in
  issue) printf '%s' '{"title":"Model choice","body":"fixture","comments":[]}' ;;
  api) printf '[]' ;;
  pr) ;;
  *) exit 1 ;;
esac
`;

interface Start {
  kind: string;
  model: string;
  author: string;
}

interface LaunchInput {
  models?: string;
  flags?: string[];
  env?: Record<string, string>;
  /** Models whose availability probe fails. */
  unavailable?: string[];
}

/** Run the launcher and list each agy start: what it was for, its model and the author it carried. */
async function launch({ models, flags = [], env = {}, unavailable = [] }: LaunchInput) {
  const root = await Deno.makeTempDir({ prefix: "wjt2333-" });
  const name = `Fixture2333${crypto.randomUUID().replaceAll("-", "")}`;
  const repo = join(root, name);
  const bin = join(root, "bin");
  const starts = join(root, "starts");
  const git = (...args: string[]) =>
    new Deno.Command("git", { args, cwd: repo, stdout: "null", stderr: "null" }).output();
  await Deno.mkdir(repo);
  await Deno.mkdir(bin);
  const fakeAgy = `#!/usr/bin/env bash
model= kind=headless prev=
for arg in "$@"; do
  [ "$prev" = --model ] && model="$arg"
  [ "$arg" = -i ] && kind=interactive
  [ "$arg" = "reply with: ok" ] && kind=probe
  case "$arg" in "You are resuming"*) kind=retry ;; esac
  prev="$arg"
done
printf '%s\\t%s\\t%s\\n' "$kind" "$model" "\${FORCED_PR_AUTHOR:-}" >> '${starts}'
case "$kind" in
  interactive) exit 0 ;;
  probe) case '|${unavailable.join("|")}|' in *"|$model|"*) exit 1 ;; esac; exit 0 ;;
esac
exit 1
`;
  try {
    for (const [tool, body] of [["gh", FAKE_GH], ["agy", fakeAgy]]) {
      await Deno.writeTextFile(join(bin, tool), body, { mode: 0o755 });
    }
    await git("init", "-b", "dev");
    await git("config", "user.name", "Fixture");
    await git("config", "user.email", "fixture@example.com");
    await Deno.writeTextFile(join(repo, "README.md"), "fixture\n");
    await git("add", "README.md");
    await git("commit", "-m", "fixture");
    await git("remote", "add", "origin", repo);
    const result = await new Deno.Command("bash", {
      args: [LAUNCHER, "--no-land", ...flags, `${name}#7`],
      clearEnv: true,
      env: {
        HOME: root,
        USER: "fixture",
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
        AGY_WEBJAM_ROOT: root,
        AGY_MAX_ROUNDS: "2",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.hooksPath",
        GIT_CONFIG_VALUE_0: "/dev/null",
        ...(models === undefined ? {} : { AGY_MODELS: models }),
        ...env,
      },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    const text = await Deno.readTextFile(starts).catch(() => "");
    return {
      code: result.code,
      stderr: new TextDecoder().decode(result.stderr),
      starts: text.split("\n").filter(Boolean).map((line): Start => {
        const [kind, model, author] = line.split("\t");
        return { kind, model, author };
      }),
    };
  } finally {
    const listed = await new Deno.Command("git", {
      args: ["worktree", "list", "--porcelain"],
      cwd: repo,
      stdout: "piped",
      stderr: "null",
    }).output();
    for (const line of new TextDecoder().decode(listed.stdout).split("\n")) {
      const path = line.startsWith("worktree ") ? line.slice("worktree ".length) : "";
      if (path.startsWith("/tmp/agy-worktrees/") && path.includes(name)) {
        await git("worktree", "remove", "--force", path);
      }
    }
    await Deno.remove(root, { recursive: true });
  }
}

for (const model of ["Gemini 4 Neon (XHigh)", "gemini-4-neon-xhigh"]) {
  Deno.test(`headless launch keeps ${model} for its probe, turn and retry`, async () => {
    const run = await launch({ models: model, flags: ["--headless"] });
    assertEquals(run.starts, [
      { kind: "probe", model, author: "" },
      { kind: "headless", model, author: "agy — Gemini Neon" },
      { kind: "retry", model, author: "agy — Gemini Neon" },
    ], run.stderr);
    assertEquals(run.code, 1, "both stubbed turns fail, so the run reports failure");
  });

  Deno.test(`interactive launch keeps ${model}`, async () => {
    const run = await launch({ models: model });
    assertEquals(run.starts, [
      { kind: "probe", model, author: "" },
      { kind: "interactive", model, author: "agy — Gemini Neon" },
    ], run.stderr);
  });
}

for (const models of [undefined, ""]) {
  Deno.test(`a launch with AGY_MODELS ${models === undefined ? "unset" : "empty"} uses only the default at high`, async () => {
    const run = await launch({ models });
    assertEquals(run.starts, [
      { kind: "probe", model: "Gemini 4 Hydrogen (High)", author: "" },
      {
        kind: "interactive",
        model: "Gemini 4 Hydrogen (High)",
        author: "agy — Gemini Hydrogen",
      },
    ], run.stderr);
  });
}

Deno.test("an author left over from an earlier launch does not reach the new one", async () => {
  const run = await launch({
    models: "gemini-4-neon-xhigh",
    env: { FORCED_PR_AUTHOR: "agy — Gemini Hydrogen" },
  });
  assertEquals(run.starts.at(-1)?.author, "agy — Gemini Neon", run.stderr);
});

Deno.test("a named chain falls back in its own order and nothing is added to it", async () => {
  const [first, second] = ["Gemini 4 Neon (XHigh)", "claude-sonnet-5-5-medium"];
  const run = await launch({ models: `${first}|${second}`, unavailable: [first] });
  assertEquals(run.starts, [
    { kind: "probe", model: first, author: "" },
    { kind: "probe", model: second, author: "" },
    { kind: "interactive", model: second, author: "agy — Claude Sonnet 5.5" },
  ], run.stderr);

  const none = await launch({ models: first, unavailable: [first] });
  assertEquals(none.starts.map(({ kind, model }) => [kind, model]), [["probe", first]]);
  assertEquals(none.code, 1);
});

for (
  const [models, bad] of [
    ["Gemini 4 Neon (XHigh)|Gemini 4 Argon (High)", "Gemini 4 Argon (High)"],
    ["gemini-4-neon-xhigh-extra", "gemini-4-neon-xhigh-extra"],
    ["Gemini Neon", "Gemini Neon"],
    ["gemini-4-neon-high||claude-sonnet-5-5-high", ""],
  ]
) {
  Deno.test(`the launcher refuses ${JSON.stringify(models)} before starting agy`, async () => {
    const run = await launch({ models, flags: ["--headless"] });
    assertEquals([run.code, run.starts], [1, []], run.stderr);
    assertStringIncludes(run.stderr, `AGY_MODELS names '${bad}'`);
  });
}

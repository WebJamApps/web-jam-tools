/** A real wrapper/setup run with a fake provider and fake GitHub, entirely under /tmp. */
import { assert } from "@std/assert";
import { join } from "@std/path";
import { AgyEvidence, type AgyOutcome } from "../../src/director/agy.ts";

export async function fakeAgyWrapper(): Promise<
  {
    launch: (repo: string, number: number, model: string) => Promise<AgyOutcome>;
    cleanup: () => Promise<void>;
  }
> {
  const root = await Deno.makeTempDir({ prefix: "director-routed-agy-" });
  const bin = join(root, "bin"), repo = join(root, "web-jam-tools");
  await Deno.mkdir(bin);
  await Deno.mkdir(repo);
  const git = (args: string[]) =>
    new Deno.Command("git", { args, cwd: repo, stdout: "null", stderr: "null" }).output();
  assert((await git(["init", "-b", "dev"])).success);
  assert((await git(["config", "user.name", "Fixture"])).success);
  assert((await git(["config", "user.email", "fixture@example.com"])).success);
  await Deno.writeTextFile(join(repo, "README"), "fixture\n");
  assert((await git(["add", "README"])).success);
  assert((await git(["commit", "-m", "fixture"])).success);
  assert((await git(["remote", "add", "origin", repo])).success);
  await Deno.writeTextFile(
    join(bin, "gh"),
    `#!/usr/bin/env bash\nif [ "$1" = issue ]; then printf '%s' '{"title":"Routed task","body":"fixture","comments":[]}'; elif [ "$1" = api ]; then printf '[]'; elif [ "$1" = pr ]; then printf ''; else exit 1; fi\n`,
  );
  await Deno.writeTextFile(
    join(bin, "agy"),
    `#!/usr/bin/env bash\nset -eu\n[ "$1" = --model ]\nmodel="$2"\nfor arg in "$@"; do [ "$arg" != --dangerously-skip-permissions ] || exit 50; done\njq -nc --arg cwd "$PWD" --arg model "$model" '{event:"init",conversation_id:"fixture-session",init:{cwd:$cwd,model:$model,permission_mode:"request-review"}}'\njq -nc '{event:"result",result:{conversation_id:"fixture-session",status:"SUCCESS"}}'\n`,
  );
  await Deno.chmod(join(bin, "gh"), 0o755);
  await Deno.chmod(join(bin, "agy"), 0o755);
  let worktree: string | undefined;
  return {
    async launch(name, number, model) {
      const script = new URL("../../scripts/handle-agy-tasks.sh", import.meta.url).pathname;
      const result = await new Deno.Command("bash", {
        args: [script, "--director-turn", "--no-land", `${name}#${number}`],
        clearEnv: true,
        env: {
          HOME: root,
          USER: "fixture",
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
          AGY_WEBJAM_ROOT: root,
          AGY_MODELS: model,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: "/dev/null",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (!result.success) throw new Error("Fake wrapper setup failed");
      const evidence = new AgyEvidence();
      for (const line of new TextDecoder().decode(result.stdout).split("\n").filter(Boolean)) {
        evidence.accept(line);
      }
      const outcome = evidence.outcome(result.code);
      worktree = outcome.worktree;
      return outcome;
    },
    async cleanup() {
      if (worktree) await git(["worktree", "remove", "--force", worktree]);
      await Deno.remove(root, { recursive: true });
    },
  };
}

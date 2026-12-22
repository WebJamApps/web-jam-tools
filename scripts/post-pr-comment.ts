#!/usr/bin/env -S deno run --allow-read --allow-run --allow-env
/**
 * scripts/post-pr-comment.ts — web-jam-tools#685
 *
 * Guarded CLI over `gh pr comment`. hooks/block-raw-gh-write.sh denies the
 * raw form on both agent surfaces; this is the only route to it.
 */
import { checkedComment } from "./gh-write/guard.ts";
import { parseCommentArgs } from "../src/shared/signing_args.ts";
import type { RunningModelOptions } from "../src/shared/codex_running_model.ts";
import { type RunCmd, runWithRetry } from "./gh-write/gh_runner.ts";

export interface Deps {
  signing?: RunningModelOptions;
  readFileText: (path: string) => Promise<string>;
  runCmd: RunCmd;
  sleep?: (ms: number) => Promise<void>;
  createPrScriptPath?: string;
}

const USAGE =
  "usage: post-pr-comment --repo <owner/repo> --pr <n> --body-file <path> [--work-dir <path>] [--dry-run]";

export async function run(args: string[], deps: Deps): Promise<number> {
  const opts = parseCommentArgs(args);
  if (!opts.repo || !opts.pr || !opts.bodyFile) {
    console.error(USAGE);
    return 1;
  }

  const originalBody = await deps.readFileText(opts.bodyFile);
  let body: string;
  try {
    const work = { files: [opts.bodyFile], dir: opts.workDir };
    const signing = { ...deps.signing, work };
    body = await checkedComment(originalBody, signing, deps.runCmd, deps.createPrScriptPath);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  const ghArgs = [
    "gh",
    "pr",
    "comment",
    String(opts.pr),
    "--repo",
    opts.repo,
    ...(body === originalBody ? ["--body-file", opts.bodyFile] : ["--body", body]),
  ];

  if (opts.dryRun) {
    console.log(`dry run: would post comment via: ${ghArgs.join(" ")}`);
    return 0;
  }

  const result = await runWithRetry(deps.runCmd, ghArgs, { sleep: deps.sleep });
  if (result.code !== 0) {
    console.error(`gh pr comment failed after ${result.attempts} attempt(s): ${result.stderr}`);
    return 1;
  }
  console.log(`posted comment to ${opts.repo}#${opts.pr}`);
  return 0;
}

async function realRunCmd(cmd: string[]) {
  const command = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await command.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

if (import.meta.main) {
  const deps: Deps = { readFileText: (p) => Deno.readTextFile(p), runCmd: realRunCmd };
  Deno.exit(await run(Deno.args, deps));
}

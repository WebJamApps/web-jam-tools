#!/usr/bin/env -S deno run --allow-read --allow-run --allow-env
/**
 * scripts/post-pr-comment.ts — web-jam-tools#685
 *
 * Guarded CLI over `gh pr comment`. hooks/block-raw-gh-write.sh denies the
 * raw form on both agent surfaces; this is the only route to it.
 */
import {
  checkSignersOnRoster,
  closingReviewer,
  extractFooterEntries,
  REVIEW_SUMMARY_HEADER,
  rewriteSigningLines,
  runFormGuards,
} from "./gh-write/guard.ts";
import type { RunningModelOptions } from "../src/shared/codex_running_model.ts";
import { type RunCmd, runWithRetry } from "./gh-write/gh_runner.ts";

export interface Options {
  repo?: string;
  pr?: number;
  bodyFile?: string;
  /** The checkout whose commits a fix comment describes, as evidence of who made them. */
  workDir?: string;
  dryRun: boolean;
}

export function parseArgs(args: string[]): Options {
  const opts: Options = { dryRun: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--repo") opts.repo = args[++i];
    else if (arg === "--pr") opts.pr = Number(args[++i]);
    else if (arg === "--body-file") opts.bodyFile = args[++i];
    else if (arg === "--work-dir") opts.workDir = args[++i];
    else if (arg === "--dry-run") opts.dryRun = true;
  }
  return opts;
}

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
  const opts = parseArgs(args);
  if (!opts.repo || !opts.pr || !opts.bodyFile) {
    console.error(USAGE);
    return 1;
  }

  const originalBody = await deps.readFileText(opts.bodyFile);
  let body: string;
  try {
    body = await rewriteSigningLines(originalBody, {
      ...deps.signing,
      work: { files: [opts.bodyFile], dir: opts.workDir },
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const formResult = runFormGuards(body, {
    // A body carrying the review header is a Step 4 follow-up review; any other
    // comment (e.g. a "Fixed by" note) is posted exactly as before.
    requireReviewerLine: body.includes(REVIEW_SUMMARY_HEADER),
  });
  if (!formResult.ok) {
    console.error(formResult.error);
    return 1;
  }

  // --- Author roster check for Work-by footers and a follow-up review's reviewer line ---
  const signers = extractFooterEntries(body);
  if (body.includes(REVIEW_SUMMARY_HEADER)) signers.push(closingReviewer(body));
  const roster = await checkSignersOnRoster(signers, deps.runCmd, deps.createPrScriptPath);
  if (!roster.ok) {
    console.error(roster.error);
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

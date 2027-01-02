#!/usr/bin/env -S deno run --allow-read --allow-run --allow-env
/**
 * scripts/post-pr-review.ts — web-jam-tools#685
 *
 * Guarded CLI over `gh pr review --comment`. This is the ONLY route to that
 * verb — hooks/block-raw-gh-write.sh denies the raw form on both agent
 * surfaces, so a dispatched reviewing subagent (which has no human present
 * to answer a permission prompt) completes its own review post instead of
 * writing a scratch file and handing the path back to the orchestrating
 * session.
 *
 * Never `--approve` or `--request-changes`: a verdict that blocks or clears
 * a merge is Josh's, not an agent's — this CLI does not expose those flags
 * at all, by construction (§4 of the design document).
 */
import {
  checkSignersOnRoster,
  closingReviewer,
  isAlreadyReviewedAtHeadSha,
  readBodyFile,
  rewriteSigningLines,
  runFormGuards,
} from "./gh-write/guard.ts";
import type { RunningModelOptions } from "../src/shared/codex_running_model.ts";
import { type RunCmd, runWithRetry } from "./gh-write/gh_runner.ts";

export interface Options {
  repo?: string;
  pr?: number;
  bodyFile?: string;
  dryRun: boolean;
  headSha?: string;
  directorRun?: string;
  directorHandoff?: string;
  /**
   * True when `--head-sha` was supplied on the command line at all, regardless
   * of its value. Distinguishes "flag omitted" (headSha undefined, a
   * legitimate opt-out — see web-jam-tools#825) from "flag supplied with an
   * empty value" (a caller bug: the skill always passes this flag now, so an
   * empty value means the upstream SHA-capture command failed). `headSha`
   * alone can't tell those apart, since both leave it falsy.
   */
  headShaFlagPresent: boolean;
}

export function parseArgs(args: string[]): Options {
  const opts: Options = { dryRun: false, headShaFlagPresent: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--repo") opts.repo = args[++i];
    else if (arg === "--pr") opts.pr = Number(args[++i]);
    else if (arg === "--body-file") opts.bodyFile = args[++i];
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--director-run") opts.directorRun = args[++i];
    else if (arg === "--director-handoff") opts.directorHandoff = args[++i];
    else if (arg === "--head-sha") {
      opts.headShaFlagPresent = true;
      opts.headSha = args[++i];
    }
  }
  return opts;
}

export interface Deps {
  signing?: RunningModelOptions;
  readFileText: (path: string) => Promise<string>;
  runCmd: RunCmd;
  sleep?: (ms: number) => Promise<void>;
  createPrScriptPath?: string;
  dependentReviewGuard?: (
    repository: string,
    number: number,
    head: string | undefined,
  ) => Promise<boolean>;
  directorPost?: {
    capture: typeof import("../src/director/review_post.ts").captureReviewPost;
    save: typeof import("../src/director/review_post.ts").saveReviewPost;
  };
}

const USAGE =
  "usage: post-pr-review --repo <owner/repo> --pr <n> --body-file <path> [--dry-run] [--head-sha <oid>] [--director-run <id> --director-handoff <id>]";

export async function run(args: string[], deps: Deps): Promise<number> {
  const opts = parseArgs(args);
  if (!opts.repo || !opts.pr || !opts.bodyFile) {
    console.error(USAGE);
    return 1;
  }
  if (opts.headShaFlagPresent && !opts.headSha) {
    console.error(
      "refusing to post: --head-sha was supplied with an empty value — the skill always " +
        "passes this flag, so an empty value means the upstream SHA-capture command failed; " +
        "omit the flag entirely to opt out, or fix the caller to supply a real SHA",
    );
    return 1;
  }
  if (!!opts.directorRun !== !!opts.directorHandoff || (opts.directorRun && !opts.headSha)) {
    console.error(
      "refusing to post: a Director review requires its run, handoff and captured head SHA",
    );
    return 1;
  }
  try {
    const guard = deps.dependentReviewGuard ??
      (await import("../src/work-issue/dependent_guard.ts")).guardDependentReview;
    await guard(opts.repo, opts.pr, opts.headSha);
  } catch (error) {
    console.error(
      `refusing to post: dependent review evidence is unverified: ${
        error instanceof Error ? error.message : "unreadable"
      }`,
    );
    return 1;
  }

  let originalBody: string;
  let body: string;
  try {
    originalBody = await readBodyFile(deps, opts.bodyFile);
    body = await rewriteSigningLines(originalBody, deps.signing, true);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  const formResult = runFormGuards(body, {
    requireReviewHeader: true,
    requireReviewerLine: true,
    reviewForm: "review",
  });
  if (!formResult.ok) {
    console.error(formResult.error);
    return 1;
  }
  const signer = [closingReviewer(body)];
  const roster = await checkSignersOnRoster(signer, deps.runCmd, deps.createPrScriptPath);
  if (!roster.ok) {
    console.error(roster.error);
    return 1;
  }

  let evaluatedHead = opts.headSha;
  const already = await isAlreadyReviewedAtHeadSha(opts.repo, opts.pr, async (cmd) => {
    const result = await deps.runCmd(cmd);
    try {
      const parsed = JSON.parse(result.stdout);
      if (result.code === 0 && typeof parsed.head_sha === "string") {
        evaluatedHead = parsed.head_sha;
      }
    } catch { /* The existing guard treats an unreadable pre-check as inconclusive. */ }
    return result;
  }, opts.headSha);
  if (already.skip && !opts.directorRun) {
    console.log(`skipping post: ${already.reason} — not double-posting`);
    return 0;
  }
  if (already.stale) {
    console.error(already.reason);
    return 1;
  }

  const ghArgs = [
    "gh",
    "pr",
    "review",
    String(opts.pr),
    "--repo",
    opts.repo,
    "--comment",
    ...(body === originalBody && !opts.directorRun
      ? ["--body-file", opts.bodyFile]
      : ["--body", body]),
  ];

  if (opts.dryRun) {
    console.log(`dry run: would post review comment to ${opts.repo}#${opts.pr}`);
    return 0;
  }

  let captured: import("../src/director/review_post.ts").ReviewPostCapture | undefined;
  let directorPost = deps.directorPost;
  if (opts.directorRun && opts.directorHandoff) {
    try {
      if (!directorPost) {
        const module = await import("../src/director/review_post.ts");
        directorPost = { capture: module.captureReviewPost, save: module.saveReviewPost };
      }
      captured = await directorPost.capture(
        opts.directorRun,
        opts.directorHandoff,
        opts.repo,
        opts.pr,
        opts.headSha,
        body,
      );
    } catch (error) {
      console.error(`refusing to post: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  const result = await runWithRetry(deps.runCmd, ghArgs, { sleep: deps.sleep });
  if (result.code !== 0) {
    console.error(`gh pr review failed after ${result.attempts} attempt(s): ${result.stderr}`);
    return 1;
  }
  if (captured && directorPost) {
    try {
      await directorPost.save(captured);
    } catch (error) {
      console.error(
        `review was posted but its Director evidence could not be saved: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 1;
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await (deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(5000);
    try {
      const read = await deps.runCmd([
        "gh",
        "pr",
        "view",
        String(opts.pr),
        "--repo",
        opts.repo,
        "--json",
        "reviews",
      ]);
      const parsed = JSON.parse(read.stdout);
      if (
        read.code === 0 && evaluatedHead && Array.isArray(parsed.reviews) &&
        parsed.reviews.some((review: { body?: unknown; commit?: { oid?: unknown } }) =>
          review.body === body && review.commit?.oid === evaluatedHead
        )
      ) {
        console.log(
          `posted review comment to ${opts.repo}#${opts.pr}; reviewed commit ${evaluatedHead}`,
        );
        return 0;
      }
    } catch { /* Retry unreadable responses as well as reviews not yet visible. */ }
  }
  console.error(
    "GitHub accepted the review post, but it could not be confirmed; do not post it again.",
  );
  return 1;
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

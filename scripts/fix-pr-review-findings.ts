#!/usr/bin/env -S deno run --allow-run=gh
// scripts/fix-pr-review-findings.ts — read-only selector for `/fix-pr` review findings (web-jam-tools#2024)
//
// Usage: deno task fix-pr:review-findings --repo <Repo|WebJamApps/Repo> --pr <number>
//
// Prints the newest automated review carrying `## PR Review Summary` plus every newer or
// simultaneous automated review PR comment (`## PR Review Summary` + `🤖 Reviewed by ...`),
// failing closed on invalid arguments, `gh` errors, malformed JSON, or invalid timestamps.
import { normalizeRepoArg } from "../src/ci-failure-report/report.ts";
import {
  formatReviewFindings,
  selectCurrentReviewFindings,
} from "../src/fix-pr/review_findings.ts";

const USAGE = "usage: fix-pr:review-findings --repo <Repo|WebJamApps/Repo> --pr <number>";

/** Result of running `gh pr view`. */
export interface GhPrViewResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Injectable `gh pr view` executor for unit testing without spawning `gh`. */
export type GhPrViewRunner = (repo: string, pr: number) => Promise<GhPrViewResult>;

function parseArgs(args: string[]): { repo: string; prRaw: string } | null {
  let repo: string | undefined;
  let prRaw: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const match = /^--(repo|pr)(?:=(.*))?$/.exec(args[i]);
    if (!match) return null;
    const key = match[1] as "repo" | "pr";
    const value = match[2] !== undefined ? match[2] : args[++i];
    if (value === undefined) return null;
    if (key === "repo") {
      if (repo !== undefined) return null;
      repo = value;
    } else {
      if (prRaw !== undefined) return null;
      prRaw = value;
    }
  }

  return repo !== undefined && prRaw !== undefined ? { repo, prRaw } : null;
}

async function defaultGhRunner(repo: string, pr: number): Promise<GhPrViewResult> {
  const decoder = new TextDecoder();
  const out = await new Deno.Command("gh", {
    args: [
      "pr",
      "view",
      String(pr),
      "--repo",
      `WebJamApps/${repo}`,
      "--json",
      "reviews,comments",
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: out.code,
    stdout: decoder.decode(out.stdout),
    stderr: decoder.decode(out.stderr),
  };
}

/** CLI entry point for `fix-pr:review-findings`. */
export async function main(
  args: string[],
  ghRunner: GhPrViewRunner = defaultGhRunner,
  stdout: (line: string) => void = (line) => console.log(line),
  stderr: (line: string) => void = (line) => console.error(line),
): Promise<number> {
  const parsed = parseArgs(args);
  if (!parsed) {
    stderr(USAGE);
    return 1;
  }

  let repo: string;
  try {
    repo = normalizeRepoArg(parsed.repo);
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }

  if (!/^[1-9]\d*$/.test(parsed.prRaw.trim())) {
    stderr(`Invalid --pr ${JSON.stringify(parsed.prRaw)}: expected a positive integer.`);
    return 1;
  }
  const pr = Number.parseInt(parsed.prRaw.trim(), 10);

  const ghResult = await ghRunner(repo, pr);
  if (ghResult.code !== 0) {
    const detail = ghResult.stderr.trim() || `exit ${ghResult.code}`;
    stderr(`gh pr view ${pr} --repo WebJamApps/${repo} failed: ${detail}`);
    return 1;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(ghResult.stdout);
  } catch {
    stderr(`Malformed JSON from gh pr view ${pr} --repo WebJamApps/${repo}`);
    return 1;
  }

  try {
    const findings = selectCurrentReviewFindings(payload);
    stdout(formatReviewFindings(findings));
    return 0;
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  Deno.exit(await main(Deno.args));
}

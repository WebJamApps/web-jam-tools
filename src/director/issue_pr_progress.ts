/** Connect an observed work-issue handoff to its exact live pull request. */
import { gitLine, gitText } from "./git_output.ts";
import { stripFencedCodeBlocks } from "../fix-pr/review_findings.ts";
import { compareBaseToTip, isCommitSha } from "./branch_target.ts";
import { checksOutcome } from "./pr_reading.ts";
import type { Assignment } from "./record.ts";
import { activeAssignment } from "./record.ts";
import { worktreeFingerprint } from "./progress.ts";
import { localRecoverySource } from "./recovery_source.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import { associateVerifiedIssuePr, type DirectorOptions } from "./run.ts";
import { readRun } from "./store.ts";

interface WorkerPr {
  head: string;
  base: string;
  baseBranch?: string;
  baseTip?: string;
  headBranch?: string;
  checks?: ReturnType<typeof checksOutcome>;
  mergeable?: unknown;
  draft: boolean;
  worktreeDigest: string;
}
export interface IssuePrSource {
  stopped(assignment: Assignment): Promise<boolean>;
  author(assignment: Assignment): Promise<string>;
  inspect(assignment: Assignment, number: number, author: string): Promise<WorkerPr>;
}

export function references(body: string, repo: string, number: number): boolean {
  const regex =
    /\b(?:closes|fixes|resolves|part of)\s+((?:[a-z0-9_.-]+\/)?[a-z0-9_.-]+)?#([1-9][0-9]*)(?![0-9])/gi;
  const expected = repo.toLowerCase(), short = expected.split("/")[1];
  return [...stripFencedCodeBlocks(body).matchAll(regex)].some((match) =>
    Number(match[2]) === number && (!match[1] || [expected, short].includes(match[1].toLowerCase()))
  );
}

export function githubIssuePrSource(options: DirectorOptions = {}, deps: {
  command?: (name: string, args: string[], cwd?: string) => Promise<string>;
  fingerprint?: typeof worktreeFingerprint;
  includeChecks?: boolean;
} = {}): IssuePrSource {
  const recovery = localRecoverySource(options);
  const command = deps.command ?? (async (name: string, args: string[], cwd?: string) => {
    const result = await new Deno.Command(name, {
      args,
      cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!result.success || result.stdout.length > 8 * 1024 * 1024) {
      throw new Error("Worker PR evidence is unavailable");
    }
    return gitLine(gitText(result.stdout));
  });
  return {
    async stopped(assignment) {
      const result = await recovery(assignment);
      return result.worker === "stopped" && result.worktree === "unchanged";
    },
    author: (assignment) => verifiedWorkerAuthor(assignment.worker, options),
    async inspect(assignment, number, author) {
      if (!assignment.worktree || !assignment.worktreeDigest) {
        throw new Error("The verified worker checkout is unavailable");
      }
      const data: unknown = JSON.parse(
        await command("gh", [
          "pr",
          "view",
          String(number),
          "--repo",
          assignment.repository,
          "--json",
          "number,state,isDraft,headRefName,headRefOid,headRepository,baseRefName,baseRefOid,body" +
          (deps.includeChecks ? ",mergeable,statusCheckRollup" : ""),
        ]),
      );
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("PR metadata is malformed");
      }
      const pr = data as Record<string, unknown>;
      const repo = pr.headRepository as Record<string, unknown> | null;
      if (
        pr.number !== number || pr.state !== "OPEN" || typeof pr.isDraft !== "boolean" ||
        typeof pr.headRefName !== "string" || !pr.headRefName ||
        typeof pr.baseRefName !== "string" || !pr.baseRefName ||
        !isCommitSha(pr.headRefOid) || !isCommitSha(pr.baseRefOid) ||
        !repo || typeof repo.nameWithOwner !== "string" ||
        repo.nameWithOwner.toLowerCase() !== assignment.repository.toLowerCase() ||
        typeof pr.body !== "string" ||
        !references(pr.body, assignment.repository, assignment.number) ||
        stripFencedCodeBlocks(pr.body).trim().split(/\r?\n/).at(-1) !== `🤖 Work by ${author}`
      ) throw new Error("The worker PR target or signature is unverified");
      const cwd = assignment.worktree;
      const origin = await command("git", ["remote", "get-url", "origin"], cwd);
      const expected = [
        `https://github.com/${assignment.repository}`,
        `https://github.com/${assignment.repository}.git`,
        `git@github.com:${assignment.repository}`,
        `git@github.com:${assignment.repository}.git`,
      ];
      if (!expected.some((url) => url.toLowerCase() === origin.toLowerCase())) {
        throw new Error("Worker checkout origin changed");
      }
      await command("git", ["check-ref-format", `refs/heads/${pr.headRefName}`], cwd);
      await command("git", ["check-ref-format", `refs/heads/${pr.baseRefName}`], cwd);
      const tipRaw: unknown = JSON.parse(
        await command("gh", [
          "api",
          `repos/${assignment.repository}/commits/${encodeURIComponent(pr.baseRefName)}`,
          "--method",
          "GET",
        ]),
      );
      const baseTip = tipRaw && typeof tipRaw === "object" && !Array.isArray(tipRaw)
        ? (tipRaw as Record<string, unknown>).sha
        : undefined;
      if (!isCommitSha(baseTip)) throw new Error("The live target branch tip is unreadable");
      if (pr.baseRefOid !== baseTip) {
        const baseCompare: unknown = JSON.parse(
          await command("gh", [
            "api",
            `repos/${assignment.repository}/compare/${pr.baseRefOid}...${baseTip}`,
            "--method",
            "GET",
          ]),
        );
        compareBaseToTip(baseCompare, pr.baseRefOid, baseTip);
      }
      if (
        await command("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], cwd) !==
          pr.headRefName ||
        await command("git", ["rev-parse", "--verify", "HEAD^{commit}"], cwd) !== pr.headRefOid
      ) throw new Error("Worker checkout does not match the PR head");
      const remote = await command("git", [
        "ls-remote",
        "--heads",
        "origin",
        `refs/heads/${pr.headRefName}`,
      ], cwd);
      if (remote !== `${pr.headRefOid}\trefs/heads/${pr.headRefName}`) {
        throw new Error("The remote PR branch changed");
      }
      const worktreeDigest = await (deps.fingerprint ?? worktreeFingerprint)(cwd);
      if (worktreeDigest !== assignment.worktreeDigest) throw new Error("Worker checkout changed");
      return {
        head: pr.headRefOid,
        base: pr.baseRefOid,
        baseBranch: pr.baseRefName,
        baseTip,
        ...(deps.includeChecks
          ? {
            headBranch: pr.headRefName,
            checks: checksOutcome(pr.statusCheckRollup),
            mergeable: pr.mergeable,
          }
          : {}),
        draft: pr.isDraft,
        worktreeDigest,
      };
    },
  };
}

export async function observeIssuePr(
  runId: string,
  key: string,
  number: number,
  options: DirectorOptions = {},
  source: IssuePrSource = githubIssuePrSource(options),
) {
  const saved = await readRun(runId, options);
  const assignment = "record" in saved ? activeAssignment(saved.record, key) : undefined;
  if (
    !assignment || assignment.status !== "dispatched" || assignment.skill !== "work-issue" ||
    !assignment.worktree || !assignment.worktreeDigest || !assignment.worker.sessionRef ||
    !Number.isSafeInteger(number) || number < 1 || !assignment.handoffs.at(-1)?.outcome
  ) throw new Error("A verified worker and checkout are required");
  const handoff = assignment.handoffs.at(-1)!.id;
  if (!await source.stopped(assignment)) {
    throw new Error("The worker or checkout is not stopped and unchanged");
  }
  const author = await source.author(assignment);
  let verified: WorkerPr | undefined, readAt = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    readAt = (options.now?.() ?? new Date()).toISOString();
    const before = await source.inspect(assignment, number, author);
    if (!await source.stopped(assignment)) throw new Error("The worker or checkout changed");
    const after = await source.inspect(assignment, number, author);
    if (after.worktreeDigest !== assignment.worktreeDigest) {
      throw new Error("The worker PR changed during inspection");
    }
    if (JSON.stringify(before) === JSON.stringify(after)) {
      verified = after;
      break;
    }
    const onlyReportedBaseRefreshed = before.head === after.head &&
      before.baseBranch === after.baseBranch && before.baseTip === after.baseTip &&
      before.draft === after.draft && before.worktreeDigest === after.worktreeDigest &&
      before.base !== after.base;
    if (!onlyReportedBaseRefreshed || attempt === 1) {
      throw new Error("The worker PR changed during inspection");
    }
  }
  if (!verified) throw new Error("The worker PR changed during inspection");
  return await associateVerifiedIssuePr(
    runId,
    assignment,
    handoff,
    number,
    { head: verified.head, readAt },
    options,
    verified.baseBranch && verified.baseTip
      ? { baseBranch: verified.baseBranch, reportedBase: verified.base, baseTip: verified.baseTip }
      : undefined,
  );
}

/**
 * scripts/push.ts
 *
 * Guarded push command backing `deno task push`.
 * Pushes only the current feature branch. Outside a typed fix-pr run:
 *   1. deno task push
 *   2. deno task push --force-with-lease
 * From a repo without this task, load the shared config and pass --repo-dir
 * before the push flags to select that repo explicitly.
 * Inside a verified fix-pr run, --fix-comment <file> is required. The comment is validated and signed before pushing,
 * then posted through the shared post-pr-comment command only after a successful push.
 * Standalone pushes follow "The push" in skills/fix-pr/design.md.
 * The typed call's target is found anywhere in its arguments by the shared parser in
 * `hooks/lib/fix_pr_target.ts`; a CircleCI build or job link is resolved to its open pull request
 * through CircleCI's API (`--allow-net=circleci.com`, optional `CIRCLECI_TOKEN`). A link the command
 * cannot resolve gives no fix run.
 *
 * Refuses protected branches (dev, main), plain --force / -f, --delete / -d,
 * colon refspecs (:branch), and fails closed if the branch cannot be determined
 * (e.g. detached HEAD or not inside a git repository).
 */

import { gitLine, gitText } from "../src/director/git_output.ts";
import {
  checkFixRun,
  type FixRun,
  githubRepository,
  parseFixPrAssignment,
  type PullRequestRef,
  type PullRequestState,
  readTypedSkillCall,
  resolveFixPrTarget,
  type TargetResolverDeps,
} from "../hooks/lib/fix_run.ts";
import { resolve } from "@std/path";
import { signedFixComment } from "../src/shared/fix_comment.ts";
import {
  isAgySession,
  resolveSigningAuthor,
  type RunningModelOptions,
} from "../src/shared/codex_running_model.ts";
import { UncertainAuthorship } from "../hooks/lib/agent_messages.ts";
import type { CodexSkillCall } from "../hooks/lib/codex_session_reader.ts";
import { type DirectorPushDeps, runDirectorRepairPush } from "../src/director/repair_execute.ts";

export type PushOutcome = "allowed" | "refused" | "refused-fail-closed";

export interface PushDecision {
  outcome: PushOutcome;
  rule: string;
  reason: string;
  branch?: string;
  targetBranch?: string;
  forceWithLease?: boolean;
  fixComment?: string;
  fixRun?: FixRun;
}

/**
 * Evaluates the given arguments and current branch against push policy.
 */
export function evaluatePush(
  args: string[],
  branch: string | null,
  fixRun: FixRun = { kind: "none" },
): PushDecision {
  // Fail closed if the current branch cannot be determined
  if (!branch) {
    return {
      outcome: "refused-fail-closed",
      rule: "cannot-determine-branch",
      reason:
        "current branch cannot be determined (detached HEAD, git rev-parse failed, or not inside a git working tree)",
    };
  }

  // Refuse branch names git could read as an option (-) or a force marker (+)
  if (branch.startsWith("+") || branch.startsWith("-")) {
    return {
      outcome: "refused",
      rule: "unsafe-branch-name",
      reason:
        "current branch name starts with '+' or '-', which git could read as a force marker or an option (rename the branch)",
    };
  }

  // Refuse if current branch is dev or main
  if (branch === "dev" || branch === "main") {
    if (args.includes("--force-with-lease")) {
      return {
        outcome: "refused",
        rule: "protected-branch-force-with-lease",
        reason:
          `cannot push protected branch '${branch}' with '--force-with-lease' (protected branch — open a PR instead)`,
      };
    }
    return {
      outcome: "refused",
      rule: "protected-branch",
      reason: `cannot push protected branch '${branch}' (protected branch — open a PR instead)`,
    };
  }

  // Refuse --delete or -d
  if (
    args.includes("--delete") || args.includes("-d") ||
    args.some((a) => a.startsWith("--delete="))
  ) {
    const flag = args.includes("-d") ? "-d" : "--delete";
    return {
      outcome: "refused",
      rule: "branch-deletion",
      reason:
        `'${flag}' is not permitted via 'deno task push' (deleting remote branches is forbidden)`,
    };
  }

  // Refuse plain --force or -f
  if (
    args.some((a) => a === "--force" || a === "-f" || a.startsWith("--force="))
  ) {
    const flag = args.includes("-f") ? "-f" : "--force";
    return {
      outcome: "refused",
      rule: "plain-force",
      reason:
        `'${flag}' is not permitted via 'deno task push' (use '--force-with-lease' on feature branches)`,
    };
  }

  // Refuse colon refspec
  if (args.some((a) => a.includes(":"))) {
    return {
      outcome: "refused",
      rule: "colon-refspec",
      reason: "a colon refspec is not permitted via 'deno task push'",
    };
  }

  let forceWithLease = false;
  let fixComment: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--force-with-lease" && !forceWithLease) {
      forceWithLease = true;
    } else if (args[i] === "--fix-comment" && fixComment === undefined) {
      const file = args[++i];
      if (!file?.trim() || file.startsWith("-")) {
        return {
          outcome: "refused",
          rule: "missing-fix-comment",
          reason: "--fix-comment needs a file",
        };
      }
      fixComment = file;
    } else {
      return {
        outcome: "refused",
        rule: "unaccepted-arguments",
        reason:
          "deno task push accepts --force-with-lease and, inside a fix run, --fix-comment <file>",
      };
    }
  }
  if (fixRun.kind === "refused") {
    return { outcome: "refused", rule: "fix-run-mismatch", reason: fixRun.reason };
  }
  if (fixRun.kind !== "active" && branch.startsWith("fix-pr/")) {
    return {
      outcome: "refused",
      rule: "fix-pr-branch-outside-run",
      reason:
        `branch '${branch}' is a throwaway fix-pr branch and cannot be pushed outside a matching typed fix-pr run`,
    };
  }
  if (fixRun.kind === "active") {
    const targetBranch = fixRun.headRefName;
    if (!targetBranch) {
      return {
        outcome: "refused",
        rule: "fix-run-mismatch",
        reason: "the active fix-pr run has no target branch",
      };
    }
    if (targetBranch.startsWith("+") || targetBranch.startsWith("-")) {
      return {
        outcome: "refused",
        rule: "unsafe-branch-name",
        reason:
          "target branch name starts with '+' or '-', which git could read as a force marker or an option",
      };
    }
    if (targetBranch === "dev" || targetBranch === "main") {
      return {
        outcome: "refused",
        rule: forceWithLease ? "protected-branch-force-with-lease" : "protected-branch",
        reason: `cannot push protected target branch '${targetBranch}'`,
      };
    }
    if (
      branch !== targetBranch &&
      branch !== `fix-pr/${fixRun.pullRequest.number}`
    ) {
      return {
        outcome: "refused",
        rule: "fix-run-mismatch",
        reason: "current local branch does not match the active fix-pr pull request",
      };
    }
  }
  if (fixRun.kind === "active" && !fixComment) {
    return {
      outcome: "refused",
      rule: "missing-fix-comment",
      reason: "a push inside a typed fix-pr run requires --fix-comment <file>",
    };
  }
  if (fixRun.kind !== "active" && fixComment) {
    return {
      outcome: "refused",
      rule: "fix-comment-outside-run",
      reason: "--fix-comment requires a typed fix-pr run for this open PR branch",
    };
  }
  const targetBranch = fixRun.kind === "active" ? fixRun.headRefName : branch;
  return {
    outcome: "allowed",
    rule: forceWithLease ? "force-with-lease-push" : "plain-push",
    reason: targetBranch === branch
      ? `pushing feature branch '${branch}'`
      : `pushing fix branch '${branch}' to '${targetBranch}'`,
    branch,
    targetBranch,
    forceWithLease,
    fixComment,
    fixRun,
  };
}

export interface GitResult {
  code: number;
  stdout: string;
}

/** Runs a git command with piped output; injectable so fail-closed paths are testable. */
export type GitRunner = (args: string[], cwd?: string) => Promise<GitResult>;

/** Spawns the push with the given stdio and returns its exit code; injectable for tests. */
export type PushSpawner = (
  args: string[],
  cwd: string | undefined,
  stdio: { stdout: "inherit" | "piped"; stderr: "inherit" | "piped" },
) => Promise<number>;

const defaultGitRunner: GitRunner = async (args, cwd) => {
  const res = await new Deno.Command("git", {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { code: res.code, stdout: gitText(res.stdout) };
};

export type PullRequestLookup = (ref: PullRequestRef) => Promise<PullRequestState | null>;

async function lookupPullRequest(ref: PullRequestRef): Promise<PullRequestState | null> {
  const result = await new Deno.Command("gh", {
    args: [
      "pr",
      "view",
      String(ref.number),
      "--repo",
      ref.repo,
      "--json",
      "number,state,headRefName,headRepository,isCrossRepository",
    ],
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (result.code !== 0) return null;
  const pr = JSON.parse(new TextDecoder().decode(result.stdout));
  if (
    !pr || typeof pr !== "object" || Array.isArray(pr) ||
    !Number.isSafeInteger(pr.number) || typeof pr.state !== "string" ||
    typeof pr.headRefName !== "string" || typeof pr.isCrossRepository !== "boolean" ||
    (pr.headRepository !== null && typeof pr.headRepository?.nameWithOwner !== "string")
  ) return null;
  return pr;
}

export interface FixRunDeps {
  readSkillCall?: () => Promise<CodexSkillCall | null>;
  runGit?: GitRunner;
  lookupPullRequest?: PullRequestLookup;
  /** CircleCI and GitHub lookups that resolve a CircleCI build or job link to its pull request. */
  targetResolver?: TargetResolverDeps;
}

/**
 * Discovery failures are no approval; a verified call for a different branch is refused. A CircleCI
 * link the command cannot resolve to one open pull request gives no fix run.
 */
export async function resolveFixRun(
  branch: string | null,
  cwd?: string,
  deps: FixRunDeps = {},
): Promise<FixRun> {
  if (!branch) return { kind: "none" };
  let terraAssignment = false;
  try {
    const call = await (deps.readSkillCall ?? readTypedSkillCall)();
    if (call?.name.split(":").at(-1) !== "fix-pr") return { kind: "none" };
    const assignment = parseFixPrAssignment(call.arguments);
    if (assignment.kind === "refused") return assignment;
    terraAssignment = assignment.kind === "terra";
    const remote = await (deps.runGit ?? defaultGitRunner)(
      ["remote", "get-url", "--push", "--all", "origin"],
      cwd,
    );
    const repo = remote.code === 0 ? githubRepository(remote.stdout) : null;
    if (!repo) {
      return assignment.kind === "terra"
        ? { kind: "refused", reason: "the Terra repair repository could not be verified" }
        : { kind: "none" };
    }
    const resolution = await resolveFixPrTarget(call.arguments, repo, deps.targetResolver);
    const pr = resolution.kind === "resolved"
      ? await (deps.lookupPullRequest ?? lookupPullRequest)(resolution.ref)
      : null;
    return checkFixRun(call, repo, branch, pr, resolution);
  } catch (error) {
    if (error instanceof UncertainAuthorship) return { kind: "refused", reason: error.message };
    if (terraAssignment) {
      return { kind: "refused", reason: "the Terra repair evidence could not be read" };
    }
    return { kind: "none" };
  }
}

const defaultPushSpawner: PushSpawner = async (args, cwd, stdio) => {
  const status = await new Deno.Command("git", { args, cwd, ...stdio }).spawn().status;
  return status.code;
};

/** Require a terminal and affirmative confirmation before any force-with-lease push. */
export function confirmForcePush(
  target: string,
  isTerminal: () => boolean = () => Deno.stdin.isTerminal(),
  ask: (message: string) => boolean = globalThis.confirm,
): boolean {
  return isTerminal() === true && ask(`Force-push ${target} with --force-with-lease?`) === true;
}

/**
 * Resolves the short name of the currently checked out branch, or null if detached HEAD
 * or not inside a git working tree.
 */
export async function getCurrentBranch(
  cwd?: string,
  run: GitRunner = defaultGitRunner,
): Promise<string | null> {
  try {
    const isInside = await run(["rev-parse", "--is-inside-work-tree"], cwd);
    if (isInside.code !== 0) return null;
    if (isInside.stdout.trim() !== "true") return null;

    const sym = await run(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd);
    if (sym.code !== 0) return null;

    const branch = gitLine(sym.stdout);
    if (!branch || branch === "HEAD") return null;
    return branch;
  } catch {
    return null;
  }
}

/** Use the shared guarded comment command, including its retries and form checks. */
async function postFixComment(pr: PullRequestRef, path: string): Promise<number> {
  const status = await new Deno.Command(Deno.execPath(), {
    args: [
      "task",
      "--config",
      new URL("../deno.json", import.meta.url).pathname,
      "post-pr-comment",
      "--repo",
      pr.repo,
      "--pr",
      String(pr.number),
      "--body-file",
      path,
    ],
    stdout: "inherit",
    stderr: "inherit",
  }).spawn().status;
  return status.code;
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

/** Bind a rewrite to the observed remote tip only if this branch has included it. */
async function checkedLease(
  branch: string,
  target: string,
  cwd: string | undefined,
  run: GitRunner,
): Promise<string | null> {
  try {
    const remote = await run(
      ["rev-parse", "--verify", `refs/remotes/origin/${target}^{commit}`],
      cwd,
    );
    const commit = remote.stdout.trim();
    if (remote.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw new Error("remote-tracking commit is unavailable");
    }
    const head = await run(["merge-base", "--is-ancestor", commit, `refs/heads/${branch}`], cwd);
    if (head.code === 0) return commit;
    if (head.code !== 1) throw new Error("could not check branch tip");
    const history = await run(["reflog", "show", "--format=%H", `refs/heads/${branch}`], cwd);
    if (history.code !== 0) throw new Error("branch history is unavailable");
    for (const entry of history.stdout.trim().split(/\s+/).filter(Boolean)) {
      const included = await run(["merge-base", "--is-ancestor", commit, entry], cwd);
      if (included.code === 0) return commit;
      if (included.code !== 1) throw new Error("could not check branch history");
    }
    const missing = await run([
      "log",
      "--cherry-pick",
      "--right-only",
      "--no-merges",
      "--oneline",
      `refs/heads/${branch}...${commit}`,
    ], cwd);
    if (missing.code !== 0) throw new Error("could not list remote changes");
    console.error(
      `Refused (unseen-remote-commits): origin/${target} contains commits this branch has never included.`,
    );
    console.error(
      missing.stdout.trim() || "No change is missing; the same changes may already be present.",
    );
    console.error(`git fetch origin dev ${shellQuote(target)}`);
    console.error(`git rebase --onto ${shellQuote(`origin/${target}`)} origin/dev`);
    console.error("git rebase origin/dev");
  } catch (error) {
    console.error(
      `Refused (unseen-remote-commits): ${
        error instanceof Error ? error.message : String(error)
      }. Nothing was pushed.`,
    );
  }
  return null;
}

/**
 * Executes guarded push against the current repository.
 */
export async function runPush(
  args: string[],
  cwd?: string,
  options?: FixRunDeps & {
    branch?: string | null;
    stdout?: "inherit" | "piped";
    stderr?: "inherit" | "piped";
    spawnPush?: PushSpawner;
    confirmForce?: (target: string) => boolean;
    signing?: RunningModelOptions;
    prepareComment?: (path: string, call: CodexSkillCall | null) => Promise<void>;
    postComment?: (pr: PullRequestRef, path: string) => Promise<number>;
    director?: DirectorPushDeps;
    dependentGuard?: (cwd: string, branch: string) => Promise<unknown>;
  },
): Promise<number> {
  if (
    args.some((arg) =>
      [
        "--director-run",
        "--assignment",
        "--handoff",
        "--target",
        "--checks-file",
        "--expected-base",
        "--expected-remote",
        "--expected-local",
      ].includes(arg)
    )
  ) {
    try {
      const branch = options?.branch !== undefined
        ? options.branch
        : await getCurrentBranch(cwd, options?.runGit);
      const guard = options?.dependentGuard ??
        (await import("../src/work-issue/dependent_guard.ts")).guardDependentPublication;
      if (branch && await guard(cwd ?? Deno.cwd(), branch)) {
        console.error(
          "Refused (dependent publication): Director handoff must reconcile the standalone owner first.",
        );
        return 1;
      }
    } catch (error) {
      console.error(
        `Refused (dependent publication): ${
          error instanceof Error ? error.message : "unreadable evidence"
        }`,
      );
      return 1;
    }
    return await runDirectorRepairPush(args, cwd, options?.director);
  }
  const branch = options?.branch !== undefined
    ? options.branch
    : await getCurrentBranch(cwd, options?.runGit);

  let call: CodexSkillCall | null = null;
  try {
    call = await (options?.readSkillCall ?? readTypedSkillCall)();
  } catch (error) {
    if (error instanceof UncertainAuthorship) {
      console.error("Refused (push target): " + error.message);
      return 1;
    }
  }
  const fixRun = await resolveFixRun(branch, cwd, {
    ...options,
    readSkillCall: () => Promise.resolve(call),
  });
  const decision = evaluatePush(args, branch, fixRun);

  if (decision.outcome !== "allowed") {
    console.error(`Refused (${decision.rule}): ${decision.reason}`);
    return 1;
  }

  let dependent = false;
  try {
    const guard = options?.dependentGuard ??
      (await import("../src/work-issue/dependent_guard.ts")).guardDependentPublication;
    dependent = Boolean(await guard(cwd ?? Deno.cwd(), decision.branch!));
  } catch (error) {
    console.error(
      `Refused (dependent publication): ${
        error instanceof Error ? error.message : "unreadable evidence"
      }`,
    );
    return 1;
  }

  // Verify agy identity even for a plain push; this does not establish a fix run
  // or replace the independent force-push confirmation below.
  try {
    if (isAgySession(options?.signing)) await resolveSigningAuthor(undefined, options?.signing);
  } catch (error) {
    console.error(`Refused (signing): ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const commentPath = decision.fixComment ? resolve(cwd ?? Deno.cwd(), decision.fixComment) : null;
  if (commentPath) {
    try {
      if (options?.prepareComment) await options.prepareComment(commentPath, call);
      else {
        const body = await Deno.readTextFile(commentPath);
        const signed = await signedFixComment(body, call, options?.signing);
        await Deno.writeTextFile(commentPath, signed);
      }
    } catch (error) {
      console.error(
        `Refused (fix-comment): ${commentPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 1;
    }
  }

  // Explicit refspec: the branch name can never be read as an option or a force marker.
  const targetBranch = decision.targetBranch ?? decision.branch!;
  const refspec = `refs/heads/${decision.branch!}:refs/heads/${targetBranch}`;
  const gitArgs = targetBranch === decision.branch ? ["push", "-u", "origin"] : ["push", "origin"];
  try {
    if (decision.forceWithLease) {
      const commit = await checkedLease(
        decision.branch!,
        targetBranch,
        cwd,
        options?.runGit ?? defaultGitRunner,
      );
      if (!commit) return 1;
      gitArgs.push(`--force-with-lease=refs/heads/${targetBranch}:${commit}`);
      const target = fixRun.kind === "active"
        ? `${fixRun.pullRequest.repo} PR #${fixRun.pullRequest.number} from local '${decision.branch}' to 'origin/${targetBranch}'`
        : `feature branch '${decision.branch}' to 'origin/${targetBranch}'`;
      let confirmed = false;
      try {
        confirmed = (options?.confirmForce ?? confirmForcePush)(target) === true;
      } catch {
        // An unavailable prompt cannot authorize a write.
      }
      if (!confirmed) {
        console.error(
          "Refused (force-with-lease-confirmation): affirmative confirmation in an interactive terminal is required. Nothing was pushed.",
        );
        return 1;
      }
    }
    gitArgs.push(refspec);
    const pushed = await (options?.spawnPush ?? defaultPushSpawner)(gitArgs, cwd, {
      stdout: options?.stdout ?? "inherit",
      stderr: options?.stderr ?? "inherit",
    });
    if (pushed === 0 && dependent) {
      try {
        const guard = options?.dependentGuard ??
          (await import("../src/work-issue/dependent_guard.ts")).guardDependentPublication;
        if (!await guard(cwd ?? Deno.cwd(), decision.branch!)) {
          throw new Error("Dependent ownership disappeared");
        }
        if (!options?.dependentGuard) {
          const { recordDependentPublication } = await import(
            "../src/work-issue/dependent_guard.ts"
          );
          await recordDependentPublication(cwd ?? Deno.cwd(), decision.branch!);
        }
      } catch {
        console.error(
          "Push landed, but prerequisite evidence changed or became unreadable. Preserve the branch and reassess; do not repeat the push.",
        );
        return 1;
      }
    }
    if (pushed !== 0 || !commentPath || fixRun.kind !== "active") return pushed;
    try {
      if (await (options?.postComment ?? postFixComment)(fixRun.pullRequest, commentPath) === 0) {
        return 0;
      }
    } catch (error) {
      console.error(
        `Comment posting failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    console.error(
      "Push landed, but the fix comment was not posted. Do not push again. Retry the comment with:",
    );
    console.error(
      `deno task --config ${
        shellQuote(new URL("../deno.json", import.meta.url).pathname)
      } post-pr-comment --repo ${
        shellQuote(fixRun.pullRequest.repo)
      } --pr ${fixRun.pullRequest.number} --body-file ${shellQuote(commentPath)}`,
    );
    return 1;
  } catch (err) {
    console.error(
      `Failed to execute git push: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

if (import.meta.main) {
  const args = [...Deno.args];
  let cwd: string | undefined;
  if (args[0] === "--repo-dir") {
    args.shift();
    cwd = args.shift();
    if (!cwd || cwd.startsWith("--")) {
      console.error("Refused (missing-repo-dir): --repo-dir requires a repository directory");
      Deno.exit(1);
    }
  }
  if (args.length === 1 && args[0] === "--help") {
    console.log(
      "usage: deno task push [--repo-dir <path>] [--force-with-lease] [--fix-comment <file>]",
    );
    console.log(
      "Inside a typed fix-pr run, --fix-comment validates, signs, pushes, and posts the fix.",
    );
    console.log(
      "Director repairs require --repo-dir, --director-run, --assignment, --handoff, --target, --expected-local, --expected-remote, --expected-base, --checks-file and --fix-comment.",
    );
    Deno.exit(0);
  }
  const exitCode = await runPush(args, cwd);
  Deno.exit(exitCode);
}

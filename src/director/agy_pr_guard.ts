/** Consume a reserved PR handoff only after rereading its target and checkout. */
import { verifyCoordinator } from "./identity.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { activeAssignment, assignmentAllowances, hasBlockingQuestion } from "./record.ts";
import { consumeAgyPrLaunch, type DirectorOptions } from "./run.ts";
import { readRun } from "./store.ts";
import { worktreeFingerprint } from "./progress.ts";
import { githubOriginMatches } from "./origin.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import { ALLOWED_AGY_MODELS } from "../../hooks/lib/check_agy_model.ts";
import { agyCheckoutIdle, resolveTerminalOrigin, sameTerminalOrigin } from "./terminal_capacity.ts";

export interface AgyPrGuardOptions extends DirectorOptions {
  source?: PullRequestSource;
  realPath?: (path: string) => Promise<string>;
  fingerprint?: (path: string) => Promise<string>;
  origin?: (path: string) => Promise<string>;
  isolated?: (path: string) => Promise<boolean>;
  head?: (path: string) => Promise<string>;
  clean?: (path: string) => Promise<boolean>;
}

async function origin(path: string): Promise<string> {
  const result = await new Deno.Command("git", {
    args: ["remote", "get-url", "origin"],
    cwd: path,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || result.stdout.length > 8192) throw new Error("Origin unavailable");
  return new TextDecoder().decode(result.stdout).trim();
}

async function isolated(path: string): Promise<boolean> {
  const git = async (arg: string) => {
    const result = await new Deno.Command("git", {
      args: ["rev-parse", "--path-format=absolute", arg],
      cwd: path,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!result.success || result.stdout.length > 8192) {
      throw new Error("Worktree evidence unavailable");
    }
    return await Deno.realPath(new TextDecoder().decode(result.stdout).trim());
  };
  return await git("--git-dir") !== await git("--git-common-dir");
}

async function head(path: string): Promise<string> {
  const result = await new Deno.Command("git", {
    args: ["rev-parse", "HEAD"],
    cwd: path,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || result.stdout.length > 8192) throw new Error("Checkout head unavailable");
  return new TextDecoder().decode(result.stdout).trim();
}

async function clean(path: string): Promise<boolean> {
  const result = await new Deno.Command("git", {
    args: ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    cwd: path,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success) throw new Error("Worktree status unavailable");
  return result.stdout.length === 0;
}

/** Reusable production checkout verifier for a coordinator's PR evidence adapter. */
export async function verifiedPrCheckout(
  repository: string,
  path: string,
  expectedHead: string,
): Promise<string> {
  if (
    !await isolated(path) || !await clean(path) || await head(path) !== expectedHead ||
    !githubOriginMatches(await origin(path), repository)
  ) throw new Error("PR checkout cannot be verified");
  return await worktreeFingerprint(path);
}

export async function verifyAndConsumeAgyPr(
  runId: string,
  key: string,
  handoffId: string,
  model: string,
  prompt: string,
  cwd: string,
  options: AgyPrGuardOptions = {},
): Promise<boolean> {
  const coordinator = await verifyCoordinator(options);
  const call = await (options.readInvocation ?? readDirectorInvocation)(coordinator, options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.coordinator.sessionId !== coordinator.sessionId ||
    saved.record.coordinator.invocation?.messageId !== call.messageId ||
    saved.record.coordinator.invocation.timestamp !== call.timestamp ||
    saved.record.coordinator.invocation.digest !== call.digest
  ) return false;
  const item = activeAssignment(saved.record, key);
  const action = item?.prAction;
  const handoff = item?.handoffs.at(-1);
  if (
    !item || !action || !handoff || action.launchConsumed || item.status !== "intended" ||
    item.targetKind !== "pr" || item.worker.tool !== "agy" || item.worker.model !== model ||
    item.worker.effort !== "high" || handoff.id !== handoffId ||
    (handoff.coordinatorGeneration !== undefined &&
      handoff.coordinatorGeneration !== saved.record.coordinator.generation) ||
    !item.pullRequest || item.pullRequest.number !== item.number ||
    !["pr-review", "fix-pr"].includes(item.skill) ||
    !ALLOWED_AGY_MODELS.some((candidate) =>
      candidate.slug === model && !model.startsWith("claude-opus-")
    ) ||
    !prompt.startsWith(`/${item.skill} ${item.repository}#${item.number}\n\n`) ||
    await invocationDigest(prompt) !== action.promptDigest ||
    hasBlockingQuestion(saved.record, key, assignmentAllowances(item))
  ) return false;
  if (handoff.terminalOrigin) {
    const originMatch = sameTerminalOrigin(
      handoff.terminalOrigin,
      await resolveTerminalOrigin(options),
    );
    if (originMatch !== true) return false;
  }
  if (!await agyCheckoutIdle(cwd, handoff.started?.sessionRef, options)) return false;
  const realPath = options.realPath ?? Deno.realPath;
  if (
    await realPath(cwd) !== await realPath(action.worktree) ||
    await (options.fingerprint ?? worktreeFingerprint)(cwd) !== action.worktreeDigest ||
    !githubOriginMatches(await (options.origin ?? origin)(cwd), item.repository) ||
    !await (options.isolated ?? isolated)(cwd) ||
    !await (options.clean ?? clean)(cwd) ||
    await (options.head ?? head)(cwd) !== action.head
  ) return false;
  const source = options.source ?? githubPullRequests();
  const pr = await source.read(item.repository, item.number);
  if (
    pr.repository.toLowerCase() !== item.repository.toLowerCase() || pr.number !== item.number ||
    pr.state !== "open" || pr.head !== action.head || pr.baseBranch !== action.baseBranch ||
    await source.baseTip(item.repository, action.baseBranch) !== action.baseTip
  ) return false;
  await consumeAgyPrLaunch(runId, key, handoffId, model, action, options);
  return true;
}

if (import.meta.main) {
  try {
    if (
      Deno.args.length !== 5 ||
      !await verifyAndConsumeAgyPr(
        Deno.args[0],
        Deno.args[1],
        Deno.args[2],
        Deno.args[3],
        Deno.args[4],
        Deno.cwd(),
      )
    ) Deno.exit(1);
  } catch {
    Deno.exit(1);
  }
}

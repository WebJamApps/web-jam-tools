/** Consume a reserved PR handoff only after rereading its target and checkout. */
import { verifyCoordinator, verifyDirectorPrProcessChain } from "./identity.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { activeAssignment, assignmentAllowances, hasBlockingQuestion } from "./record.ts";
import { consumeAgyPrLaunch, type DirectorOptions, recordPrLaunchRefusal } from "./run.ts";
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
  busy?: () => Promise<boolean>;
  recordRefusal?: boolean;
}

/** Revalidate the saved launcher binding on every identity check, including under locks. */
function nestedPrOptions(
  runId: string,
  key: string,
  handoffId: string,
  model: string,
  prompt: string,
  cwd: string,
  options: AgyPrGuardOptions,
): AgyPrGuardOptions {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const nonce = env("DIRECTOR_AGY_PR_NONCE");
  if (!nonce) return options;
  return {
    ...options,
    verifyNestedCaller: async () => {
      try {
        const saved = await readRun(runId, options);
        if (!("record" in saved) || saved.record.status !== "active") return false;
        const item = activeAssignment(saved.record, key);
        const handoff = item?.handoffs.at(-1), route = handoff?.launchRoute;
        if (
          !item || item.targetKind !== "pr" || item.status !== "intended" ||
          item.worker.tool !== "agy" || item.worker.model !== model || !item.prAction ||
          item.prAction.launchConsumed || !handoff || handoff.id !== handoffId ||
          !route || route.coordinatorGeneration !== saved.record.coordinator.generation ||
          route.nonceDigest !== await invocationDigest(nonce) ||
          item.prAction.promptDigest !== await invocationDigest(prompt) ||
          await Deno.realPath(cwd) !== await Deno.realPath(item.prAction.worktree)
        ) return false;
        return await verifyDirectorPrProcessChain({
          launcher: { pid: route.pid, parent: route.parent, startTick: route.startTick },
          runId,
          key,
          handoffId,
          model,
          prompt,
          worktree: item.prAction.worktree,
        });
      } catch {
        return false;
      }
    },
  };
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

/** Record a durable pre-start refusal on the exact unconsumed Antigravity PR handoff. */
export async function recordAgyPrRefusal(
  runId: string,
  key: string,
  handoffId: string,
  model: string,
  prompt: string,
  cwd: string,
  reason: string,
  options: AgyPrGuardOptions = {},
): Promise<boolean> {
  if (!reason.trim()) return false;
  options = nestedPrOptions(runId, key, handoffId, model, prompt, cwd, options);
  const coordinator = await verifyCoordinator(options);
  const call = await (options.readInvocation ?? readDirectorInvocation)(coordinator, options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.recoveryPending !== undefined ||
    saved.record.recoveryHolds?.some((entry) => entry.toLowerCase() === key.toLowerCase()) ||
    saved.record.coordinator.sessionId !== coordinator.sessionId ||
    saved.record.coordinator.invocation?.messageId !== call.messageId ||
    saved.record.coordinator.invocation.timestamp !== call.timestamp ||
    saved.record.coordinator.invocation.digest !== call.digest
  ) return false;
  const item = activeAssignment(saved.record, key);
  const action = item?.prAction;
  const handoff = item?.handoffs.at(-1);
  if (
    !item || !action || action.launchConsumed || item.status !== "intended" ||
    item.targetKind !== "pr" || item.worker.tool !== "agy" || item.worker.model !== model ||
    item.worker.effort !== "high" || !handoff || handoff.id !== handoffId ||
    handoff.started || handoff.outcome || handoff.launchRefusal ||
    (handoff.coordinatorGeneration !== undefined &&
      handoff.coordinatorGeneration !== saved.record.coordinator.generation) ||
    !item.pullRequest || item.pullRequest.number !== item.number ||
    !["pr-review", "fix-pr"].includes(item.skill) ||
    !ALLOWED_AGY_MODELS.some((candidate) =>
      candidate.slug === model && !model.startsWith("claude-opus-")
    ) ||
    !prompt.startsWith(`/${item.skill} ${item.repository}#${item.number}\n\n`) ||
    await invocationDigest(prompt) !== action.promptDigest
  ) return false;
  const realPath = options.realPath ?? Deno.realPath;
  if (await realPath(cwd) !== await realPath(action.worktree)) return false;
  await recordPrLaunchRefusal(runId, key, handoffId, "agy", reason, options);
  return true;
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
  options = nestedPrOptions(runId, key, handoffId, model, prompt, cwd, options);
  const coordinator = await verifyCoordinator(options);
  const call = await (options.readInvocation ?? readDirectorInvocation)(coordinator, options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.recoveryPending !== undefined ||
    saved.record.recoveryHolds?.some((entry) => entry.toLowerCase() === key.toLowerCase()) ||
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
    handoff.started || handoff.outcome || handoff.launchRefusal ||
    (handoff.coordinatorGeneration !== undefined &&
      handoff.coordinatorGeneration !== saved.record.coordinator.generation) ||
    !item.pullRequest || item.pullRequest.number !== item.number ||
    !["pr-review", "fix-pr"].includes(item.skill) ||
    !ALLOWED_AGY_MODELS.some((candidate) =>
      candidate.slug === model && !model.startsWith("claude-opus-")
    ) ||
    !prompt.startsWith(`/${item.skill} ${item.repository}#${item.number}\n\n`) ||
    await invocationDigest(prompt) !== action.promptDigest
  ) return false;
  const realPath = options.realPath ?? Deno.realPath;
  try {
    if (await realPath(cwd) !== await realPath(action.worktree)) return false;
  } catch {
    return false;
  }
  const refuse = async (reason: string): Promise<false> => {
    if (options.recordRefusal) {
      await recordPrLaunchRefusal(runId, key, handoffId, "agy", reason, options).catch(() => {});
    }
    return false;
  };
  try {
    if (handoff.terminalOrigin) {
      const originMatch = sameTerminalOrigin(
        handoff.terminalOrigin,
        await resolveTerminalOrigin(options),
      );
      if (originMatch !== true) {
        return await refuse("Terminal origin could not be verified before Antigravity launch");
      }
    }
    if (!await agyCheckoutIdle(cwd, undefined, options)) {
      return await refuse("An Antigravity worker is already running in this checkout");
    }
  } catch {
    return await refuse("Antigravity process ownership could not be verified");
  }
  if (hasBlockingQuestion(saved.record, key, assignmentAllowances(item))) {
    return await refuse("A pending question blocks Antigravity launch");
  }
  if (options.busy) {
    try {
      if (await options.busy()) {
        return await refuse("An Antigravity process is already running");
      }
    } catch {
      return await refuse("Antigravity process state could not be checked");
    }
  }
  try {
    if (
      await (options.fingerprint ?? worktreeFingerprint)(cwd) !== action.worktreeDigest ||
      !githubOriginMatches(await (options.origin ?? origin)(cwd), item.repository) ||
      !await (options.isolated ?? isolated)(cwd) ||
      !await (options.clean ?? clean)(cwd) ||
      await (options.head ?? head)(cwd) !== action.head
    ) return await refuse("Checkout verification failed before Antigravity launch");
    const source = options.source ?? githubPullRequests();
    const pr = await source.read(item.repository, item.number);
    if (
      pr.repository.toLowerCase() !== item.repository.toLowerCase() || pr.number !== item.number ||
      pr.state !== "open" || pr.head !== action.head || pr.baseBranch !== action.baseBranch ||
      await source.baseTip(item.repository, action.baseBranch) !== action.baseTip
    ) return await refuse("Pull request references changed before Antigravity launch");
  } catch {
    return await refuse("Pull request or checkout evidence could not be verified before launch");
  }
  try {
    await consumeAgyPrLaunch(runId, key, handoffId, model, action, options);
  } catch {
    return await refuse("Terminal or allowance reservation could not be verified before launch");
  }
  return true;
}

if (import.meta.main) {
  try {
    // Only the live Director launcher receives this one-use value. A rejected caller cannot
    // create its own refusal evidence, even when it inherited a coordinator's session ID.
    if (!Deno.env.get("DIRECTOR_AGY_PR_NONCE")) Deno.exit(1);
    if (Deno.args.length === 7 && Deno.args[0] === "--refuse") {
      if (
        !await recordAgyPrRefusal(
          Deno.args[2],
          Deno.args[3],
          Deno.args[4],
          Deno.args[5],
          Deno.args[6],
          Deno.cwd(),
          Deno.args[1],
        )
      ) Deno.exit(1);
    } else if (
      Deno.args.length !== 5 ||
      !await verifyAndConsumeAgyPr(
        Deno.args[0],
        Deno.args[1],
        Deno.args[2],
        Deno.args[3],
        Deno.args[4],
        Deno.cwd(),
        { recordRefusal: true },
      )
    ) {
      Deno.exit(1);
    }
  } catch {
    Deno.exit(1);
  }
}

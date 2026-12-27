/** Consume a reserved PR handoff only after rereading its target and checkout. */
import { UncertainAuthorship } from "../../hooks/lib/agent_messages.ts";
import { ConfirmedSource } from "./confirmed_source.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { PR_CALLER_REFUSED } from "./agy.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import {
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  sameCoordinator,
} from "./record.ts";
import {
  consumeAgyPrLaunch,
  type DirectorOptions,
  LaunchEvidenceRefusal,
  recordPrLaunchRefusal,
} from "./run.ts";
import { readRun } from "./store.ts";
import { readGitEvidence, worktreeFingerprint } from "./progress.ts";
import { githubOriginMatches } from "./origin.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import {
  agyCheckoutIdle,
  resolveTerminalOriginDetail,
  sameTerminalOrigin,
} from "./terminal_capacity.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";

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
  const entries = await readGitEvidence(path, ["ls-files", "-v", "-z"]);
  const names = new TextDecoder().decode(entries).split("\0");
  if (names.pop() !== "" || names.some((entry) => !entry.startsWith("H "))) return false;
  const result = await new Deno.Command("git", {
    args: ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    cwd: path,
    env: { GIT_OPTIONAL_LOCKS: "0" },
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
  const coordinator = await verifyCoordinator(options);
  const call = await (options.readInvocation ?? readDirectorInvocation)(coordinator, options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.recoveryPending !== undefined ||
    saved.record.recoveryHolds?.some((entry) => entry.toLowerCase() === key.toLowerCase()) ||
    !sameCoordinator(saved.record.coordinator, coordinator) ||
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
    !supportedNewLaunch("agy", model) ||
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
  if (!supportedNewLaunch("agy", model)) return false;
  const coordinator = await verifyCoordinator(options);
  let uncertain: UncertainAuthorship | undefined;
  const call = await (options.readInvocation ?? readDirectorInvocation)(coordinator, options).catch(
    (error) => {
      if (!(error instanceof UncertainAuthorship)) throw error;
      uncertain = error;
      return readDirectorInvocation(coordinator, options, "record-refusal");
    },
  );
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    saved.record.recoveryPending !== undefined ||
    saved.record.recoveryHolds?.some((entry) => entry.toLowerCase() === key.toLowerCase()) ||
    !sameCoordinator(saved.record.coordinator, coordinator) ||
    saved.record.coordinator.invocation?.messageId !== call.messageId ||
    saved.record.coordinator.invocation.timestamp !== call.timestamp ||
    saved.record.coordinator.invocation.digest !== call.digest
  ) return false;
  const item = activeAssignment(saved.record, key);
  const action = item?.prAction;
  const handoff = item?.handoffs.at(-1);
  if (
    !item || !action || !handoff || action.launchConsumed || item.status !== "intended" ||
    !availableReviewer(action.reviewer) ||
    item.targetKind !== "pr" || item.worker.tool !== "agy" || item.worker.model !== model ||
    item.worker.effort !== "high" || handoff.id !== handoffId ||
    handoff.started || handoff.outcome || handoff.launchRefusal ||
    (handoff.coordinatorGeneration !== undefined &&
      handoff.coordinatorGeneration !== saved.record.coordinator.generation) ||
    !item.pullRequest || item.pullRequest.number !== item.number ||
    !["pr-review", "fix-pr"].includes(item.skill) ||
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
  if (uncertain) return await refuse(uncertain.message);
  try {
    if (handoff.terminalOrigin) {
      const resolved = await resolveTerminalOriginDetail(options);
      const originMatch = sameTerminalOrigin(
        handoff.terminalOrigin,
        resolved.origin,
      );
      if (originMatch !== true) {
        return await refuse(
          resolved.failureReason
            ? `Terminal origin could not be verified before Antigravity launch: ${resolved.failureReason}`
            : "Terminal origin could not be verified before Antigravity launch",
        );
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
    const confirmed = new ConfirmedSource(action.headBranch);
    const pr = await confirmed.read(source, item.repository, item.number);
    if (
      pr.repository.toLowerCase() !== item.repository.toLowerCase() || pr.number !== item.number ||
      pr.state !== "open" || pr.head !== action.head || pr.baseBranch !== action.baseBranch ||
      !confirmed.confirms(pr.headBranch) ||
      await source.baseTip(item.repository, action.baseBranch) !== action.baseTip
    ) return await refuse("Pull request references changed before Antigravity launch");
  } catch {
    return await refuse("Pull request or checkout evidence could not be verified before launch");
  }
  try {
    await consumeAgyPrLaunch(runId, key, handoffId, model, action, options, saved.record);
  } catch (error) {
    if (error instanceof UncertainAuthorship || error instanceof LaunchEvidenceRefusal) {
      return await refuse(error.message);
    }
    return await refuse("Terminal or allowance reservation could not be verified before launch");
  }
  return true;
}

/** Only the reserved wrapper receives this one-use value on its private stdin pipe. */
async function installedGuard(
  runId: string,
  key: string,
  handoffId: string,
): Promise<AgyPrGuardOptions> {
  const bytes = new Uint8Array(37);
  let used = 0;
  while (used < bytes.length) {
    const n = await Deno.stdin.read(bytes.subarray(used));
    if (n === null) break;
    used += n;
  }
  if (used !== 36) throw new Error("Missing Director launch challenge");
  const digest = await invocationDigest(new TextDecoder().decode(bytes.subarray(0, used)));
  const wrapper = Deno.ppid;
  return {
    recordRefusal: true,
    readPrLauncher: async () => {
      const saved = await readRun(runId);
      if (!("record" in saved)) return undefined;
      const item = activeAssignment(saved.record, key);
      const handoff = item?.handoffs.at(-1), route = handoff?.agyPrRoute;
      // Director rechecks this caller after saving launchConsumed. The guard checks
      // for replay before launch and requirePendingPr checks again under the lock.
      if (
        !route || handoff.id !== handoffId || !item?.prAction ||
        handoff.launchRefusal || handoff.started || handoff.outcome ||
        handoff.coordinatorGeneration !== saved.record.coordinator.generation ||
        route.challengeDigest !== digest || Deno.ppid !== wrapper
      ) return undefined;

      return { wrapper, pid: route.pid, parent: route.parent };
    },
  };
}

if (import.meta.main) {
  try {
    if (Deno.args.length !== 5 || Deno.stdin.isTerminal()) Deno.exit(1);
    const [runId, key, handoffId, model, prompt] = Deno.args;
    const options = await installedGuard(runId, key, handoffId);
    if (!await verifyAndConsumeAgyPr(runId, key, handoffId, model, prompt, Deno.cwd(), options)) {
      Deno.exit(1);
    }
  } catch (error) {
    if (error instanceof DirectorRefusal) Deno.exit(PR_CALLER_REFUSED);
    Deno.exit(1);
  }
}

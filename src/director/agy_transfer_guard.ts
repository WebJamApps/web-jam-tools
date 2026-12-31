/** Recheck a reserved transfer and use up its launch immediately before Antigravity starts. */
import { gitLine, gitText, remoteCommit } from "./git_output.ts";
import { invocationDigest } from "./invocation.ts";
import {
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  type RunRecord,
  sameCoordinator,
} from "./record.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";
import { consumeAgyTransfer, type DirectorOptions, refuseAgyTransfer } from "./run.ts";
import { requireOwnedRun } from "./authority.ts";
import {
  githubTransferSource,
  sameTransferEvidence,
  transferChecks,
  transferPrompt,
} from "./transfer.ts";
import { DirectorRefusal, type RefusalReason, verifyCoordinator } from "./identity.ts";
import { digest, githubPickup, normalized, type PickupSource, validateIssue } from "./routing.ts";
import { githubOriginMatches } from "./origin.ts";
import { agyCheckoutIdle, sameTerminalOrigin, savedTerminalFailure } from "./terminal_capacity.ts";
import { readRun } from "./store.ts";
import { verifyStoppedWorker } from "./dispatch.ts";
import { worktreeFingerprint } from "./progress.ts";

export interface AgyTransferGuardOptions extends DirectorOptions {
  fingerprint?: typeof worktreeFingerprint;
  stopped?: typeof verifyStoppedWorker;
  readIssue?: PickupSource["readIssue"];
  command?: (
    name: string,
    args: string[],
    cwd: string,
  ) => Promise<{ success: boolean; stdout: Uint8Array }>;
}

/**
 * Judge everything about a prepared transfer without using up its launch or changing its record. The
 * launch below has to pass this as well as its own checks.
 */
export async function verifyAgyTransfer(
  runId: string,
  key: string,
  transferId: string,
  model: string,
  cwd: string,
  options: AgyTransferGuardOptions = {},
): Promise<boolean> {
  if (!supportedNewLaunch("agy", model)) return false;
  const coordinator = await verifyCoordinator(options);
  const saved = await readRun(runId, options);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    !sameCoordinator(saved.record.coordinator, coordinator)
  ) return false;
  const intent = saved.record.transferIntents?.find((item) => item.id === transferId);
  const current = activeAssignment(saved.record, key);
  const handoff = current?.handoffs.at(-1);
  const previous = saved.record.assignments.find((item) =>
    item.key.toLowerCase() === key.toLowerCase() &&
    item.handoffs.at(-1)?.id === intent?.previousHandoffId
  );
  if (
    !intent || intent.status !== "launching" ||
    !availableReviewer(intent.reviewer) ||
    intent.assignment.toLowerCase() !== key.toLowerCase() || intent.workerLabel !== "Neon" ||
    !current || !handoff || current.status !== "intended" || current.worker.tool !== "agy" ||
    current.worker.model !== model || model !== "gemini-4-neon-high" ||
    handoff.id !== intent.nextHandoffId ||
    (handoff.coordinatorGeneration !== undefined &&
      handoff.coordinatorGeneration !== saved.record.coordinator.generation) ||
    !previous ||
    previous.status !== "released" ||
    previous.worker.sessionRef !== intent.previousSession || !current.worktree ||
    current.worktree !== intent.worktree ||
    current.pullRequest?.number !== intent.pullRequest ||
    !Number.isFinite(Date.parse(intent.capacityValidUntil)) ||
    Date.parse(intent.capacityValidUntil) <= (options.now?.() ?? new Date()).getTime() ||
    hasBlockingQuestion(saved.record, key, assignmentAllowances(current, intent.reviewer))
  ) return false;
  const terminalFailure = await savedTerminalFailure(handoff.terminalOrigin, options);
  if (terminalFailure) {
    options.reportTerminalFailure?.(terminalFailure);
    return false;
  }
  if (
    await Deno.realPath(cwd) !== await Deno.realPath(intent.worktree) ||
    await (options.fingerprint ?? worktreeFingerprint)(cwd) !== intent.worktreeDigest ||
    !await (options.stopped ?? verifyStoppedWorker)(previous, options, true) ||
    !await agyCheckoutIdle(cwd, handoff.started?.sessionRef, options)
  ) return false;
  const command = options.command ??
    ((name: string, args: string[], dir: string) =>
      new Deno.Command(name, { args, cwd: dir, stdin: "null", stdout: "piped", stderr: "null" })
        .output());
  const head = await command("git", ["rev-parse", "HEAD"], cwd);
  if (!head.success || new TextDecoder().decode(head.stdout).trim() !== intent.branchHead) {
    return false;
  }
  const branch = await command("git", ["branch", "--show-current"], cwd);
  if (!branch.success || gitLine(gitText(branch.stdout)) !== intent.localBranch) {
    return false;
  }
  const origin = await command("git", ["remote", "get-url", "origin"], cwd);
  if (!origin.success) return false;
  if (!githubOriginMatches(new TextDecoder().decode(origin.stdout), current.repository)) {
    return false;
  }
  if (intent.pullRequest) {
    const result = await command("gh", [
      "pr",
      "view",
      String(intent.pullRequest),
      "--repo",
      current.repository,
      "--json",
      "number,state,headRefName,headRefOid,baseRefName,headRepository,isCrossRepository",
    ], cwd);
    if (!result.success || result.stdout.length > 1024 * 1024) return false;
    const pr = JSON.parse(new TextDecoder().decode(result.stdout));
    if (
      pr.number !== intent.pullRequest || pr.state !== "OPEN" || pr.baseRefName !== "dev" ||
      pr.isCrossRepository !== false ||
      pr.headRepository?.nameWithOwner?.toLowerCase() !== current.repository.toLowerCase()
    ) return false;
    const metadata = {
      number: pr.number,
      state: pr.state,
      head: pr.headRefName,
      oid: pr.headRefOid,
      base: pr.baseRefName,
    };
    if (await digest(JSON.stringify(metadata)) !== intent.pullRequestDigest) return false;
  }
  const base = await command("git", ["ls-remote", "--exit-code", "origin", "refs/heads/dev"], cwd);
  if (
    !base.success ||
    remoteCommit(gitText(base.stdout), "refs/heads/dev") !== intent.baseCommit
  ) {
    return false;
  }
  if (current.skill === "work-issue") {
    const env = options.env ?? ((name: string) => Deno.env.get(name));
    const home = env("HOME");
    if (!home) return false;
    const pickup = githubPickup(
      home,
      () => Promise.reject(new Error("capacity is checked by the coordinator")),
    );
    const issue = await (options.readIssue ?? pickup.readIssue)(current.repository, current.number);
    validateIssue(issue, current.repository, current.number);
    if (
      issue.labels.filter((label) => label === "Neon").length !== 1 ||
      await digest(normalized(issue, [
          ...issue.labels.filter((label) => label !== "Neon"),
          intent.previousLabel,
        ])) !== intent.metadataDigest
    ) return false;
  }
  const latest = await readRun(runId, options);
  if (
    !("record" in latest) || latest.record.status !== "active" ||
    !sameCoordinator(latest.record.coordinator, coordinator)
  ) return false;
  const latestIntent = latest.record.transferIntents?.find((item) => item.id === transferId);
  const latestHandoff = activeAssignment(latest.record, key)?.handoffs.at(-1);
  if (
    !latestIntent || latestIntent.status !== "launching" || latestHandoff?.id !== handoff.id ||
    sameTerminalOrigin(latestHandoff.terminalOrigin, handoff.terminalOrigin) !== true
  ) return false;
  const finalTerminalFailure = await savedTerminalFailure(latestHandoff.terminalOrigin, options);
  if (finalTerminalFailure) {
    options.reportTerminalFailure?.(finalTerminalFailure);
    return false;
  }
  return true;
}

/** What the wrapper was asked to start, and where. */
export interface AgyTransferLaunch {
  runId: string;
  key: string;
  transferId: string;
  launchId: string;
  model: string;
  prompt: string;
  cwd: string;
}

/** The saved transfer and its two assignments, while exactly this launch may still use them. */
function pendingTransfer(
  record: RunRecord,
  { key, transferId, launchId, model, prompt }: AgyTransferLaunch,
  options: DirectorOptions,
) {
  const intent = record.transferIntents?.find((item) => item.id === transferId);
  const current = activeAssignment(record, key), handoff = current?.handoffs.at(-1);
  const previous = record.assignments.find((item) =>
    item.key.toLowerCase() === key.toLowerCase() &&
    item.handoffs.at(-1)?.id === intent?.previousHandoffId
  );
  if (
    !intent || intent.status !== "launching" ||
    !availableReviewer(intent.reviewer) ||
    intent.assignment.toLowerCase() !== key.toLowerCase() || intent.workerLabel !== "Neon" ||
    !current || !handoff || current.status !== "intended" || current.worker.tool !== "agy" ||
    current.worker.model !== model || model !== "gemini-4-neon-high" ||
    handoff.id !== intent.nextHandoffId ||
    handoff.coordinatorGeneration !== record.coordinator.generation ||
    handoff.launchId !== launchId || handoff.cliLaunch || handoff.started ||
    prompt !== transferPrompt(current, handoff.id, !!intent.repairReassignment) ||
    !previous ||
    previous.status !== "released" ||
    previous.worker.sessionRef !== intent.previousSession || !current.worktree ||
    current.worktree !== intent.worktree ||
    current.pullRequest?.number !== intent.pullRequest ||
    !((options.now?.() ?? new Date()).getTime() < Date.parse(intent.capacityValidUntil)) ||
    (intent.assessment !== undefined &&
      JSON.stringify(record.transferAssessment) !== intent.assessment) ||
    hasBlockingQuestion(record, key, assignmentAllowances(current, intent.reviewer))
  ) return;
  return { intent, current, handoff, previous };
}

/** Refuse a launch for evidence that changed after it was prepared. */
const changed = (what: string, reason: RefusalReason) =>
  new DirectorRefusal("conflict", `The ${what} of the transfer changed before the launch`, reason);

async function verifyLaunch(
  launch: AgyTransferLaunch,
  options: AgyTransferGuardOptions,
): Promise<void> {
  const { runId, key, model, cwd } = launch;
  const { record } = await requireOwnedRun(runId, options);
  const pending = supportedNewLaunch("agy", model) && pendingTransfer(record, launch, options);
  if (!pending) {
    throw new DirectorRefusal(
      "conflict",
      "The prepared transfer is stale or consumed",
      "launch-stale",
    );
  }
  const { intent, current, handoff, previous } = pending;
  const terminalFailure = await savedTerminalFailure(handoff.terminalOrigin, options);
  if (terminalFailure) {
    options.reportTerminalFailure?.(terminalFailure);
    throw changed("terminal", "launch-stale");
  }
  const git = async (...args: string[]) => {
    const { success, stdout } = await new Deno.Command("git", {
      args,
      cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    return success ? gitText(stdout) : undefined;
  };
  const folder = await Deno.realPath(cwd);
  const checks = transferChecks(intent, previous, folder, { director: options });
  await checks.idle();
  await checks.checkout();
  const home = (options.env ?? ((name: string) => Deno.env.get(name)))("HOME");
  if (!home) throw new Error("HOME is unset");
  const pickup = githubPickup(
    home,
    () => Promise.reject(new Error("capacity is checked by the coordinator")),
  );
  const { reviewer } = intent, contributors = [previous.worker.model];
  const evidence = githubTransferSource(
    pickup,
    options,
    undefined,
    () => Promise.resolve({ contributors, reviewer }),
  );
  const requireTarget = async () => {
    if (intent.pullRequest) {
      const live = await evidence.snapshot(previous, intent.evidenceForm).catch(() => undefined);
      if (live && live.baseCommit !== intent.baseCommit) {
        throw changed("base commit", "base-changed");
      }
      // The same commit can still have a new review, a changed finding or a failed check.
      if (!live || !sameTransferEvidence(live, intent)) {
        throw changed("pull request", "pull-request-changed");
      }
    } else {
      const base = await git("ls-remote", "--exit-code", "origin", "refs/heads/dev");
      if (base === undefined || remoteCommit(base, "refs/heads/dev") !== intent.baseCommit) {
        throw changed("base commit", "base-changed");
      }
    }
    if (current.skill === "work-issue") {
      const issue = await pickup.readIssue(current.repository, current.number);
      validateIssue(issue, current.repository, current.number);
      if (
        issue.labels.filter((label) => label === "Neon").length !== 1 ||
        await digest(normalized(issue, [
            ...issue.labels.filter((label) => label !== "Neon"),
            intent.previousLabel,
          ])) !== intent.metadataDigest
      ) throw changed("issue", "issue-changed");
    }
  };
  await requireTarget();
  if (!await verifyAgyTransfer(runId, key, launch.transferId, model, cwd, options)) {
    throw new DirectorRefusal(
      "conflict",
      "The transfer could not be verified before the launch",
      "launch-stale",
    );
  }
  // All of that took a while, so everything is judged again under the locks.
  await consumeAgyTransfer(
    runId,
    key,
    handoff.id,
    { promptDigest: await invocationDigest(launch.prompt), cwd: folder },
    {
      isCurrent: (record) =>
        JSON.stringify(pendingTransfer(record, launch, options)) === JSON.stringify(pending),
      target: requireTarget,
      ...checks,
    },
    options,
  );
}

/**
 * Allow exactly this launch once, or throw. A refusal is saved, so that the transfer can be checked
 * and launched again, and never touches a launch that was already used.
 */
export async function verifyAndConsumeAgyTransfer(
  launch: AgyTransferLaunch,
  options: AgyTransferGuardOptions = {},
): Promise<void> {
  try {
    await verifyLaunch(launch, options);
  } catch (error) {
    await refuseAgyTransfer(launch.runId, launch.transferId, launch.launchId, options)
      .catch(() => {});
    throw error;
  }
}

if (import.meta.main) {
  try {
    const [runId, key, transferId, launchId, model, prompt] = Deno.args;
    if (Deno.args.length !== 6) throw new Error("Six arguments are required");
    const cwd = Deno.cwd();
    await verifyAndConsumeAgyTransfer(
      { runId, key, transferId, launchId, model, prompt, cwd },
      { reportTerminalFailure: (reason) => console.error(reason) },
    );
  } catch (error) {
    // Only the kind of the refusal leaves here. Its message can name sessions and runs.
    console.log(error instanceof DirectorRefusal && error.reason || "not-verified");
    Deno.exit(1);
  }
}

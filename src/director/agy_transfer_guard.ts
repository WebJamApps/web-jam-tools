/** Recheck a reserved transfer and use up its launch immediately before Antigravity starts. */
import { gitLine, gitText, remoteCommit } from "./git_output.ts";
import { invocationDigest } from "./invocation.ts";
import {
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  type RunRecord,
} from "./record.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";
import { consumeAgyTransfer, type DirectorOptions, refuseAgyTransfer } from "./run.ts";
import { requireOwnedRun } from "./authority.ts";
import { transferPrompt } from "./transfer.ts";
import { verifyStoppedWorker } from "./dispatch.ts";
import { worktreeFingerprint } from "./progress.ts";
import { digest, githubPickup, normalized, validateIssue } from "./routing.ts";
import { githubOriginMatches } from "./origin.ts";
import { agyCheckoutIdle, resolveTerminalOrigin, sameTerminalOrigin } from "./terminal_capacity.ts";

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

async function verifyLaunch(launch: AgyTransferLaunch, options: DirectorOptions): Promise<boolean> {
  const { runId, key, model, cwd } = launch;
  if (!supportedNewLaunch("agy", model)) return false;
  const pending = pendingTransfer((await requireOwnedRun(runId, options)).record, launch, options);
  if (!pending) return false;
  const { intent, current, handoff, previous } = pending;
  if (handoff.terminalOrigin) {
    const originMatch = sameTerminalOrigin(
      handoff.terminalOrigin,
      await resolveTerminalOrigin(options),
    );
    if (originMatch !== true) return false;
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
  /**
   * Whether the folder is still what the transfer was given, with nobody at work in it. Its contents
   * are read last, so whatever an ended worker left there is noticed.
   */
  const checkoutUnchanged = async () => {
    const head = await git("rev-parse", "HEAD"), branch = await git("branch", "--show-current");
    const origin = await git("remote", "get-url", "origin");
    return await Deno.realPath(cwd) === await Deno.realPath(intent.worktree) &&
      head?.trim() === intent.branchHead && branch !== undefined &&
      gitLine(branch) === intent.localBranch && origin !== undefined &&
      githubOriginMatches(origin, current.repository) &&
      await verifyStoppedWorker(previous, options, true) &&
      await agyCheckoutIdle(cwd, undefined, options) &&
      await worktreeFingerprint(cwd) === intent.worktreeDigest;
  };
  if (!await checkoutUnchanged()) return false;
  if (intent.pullRequest) {
    const result = await new Deno.Command("gh", {
      args: [
        "pr",
        "view",
        String(intent.pullRequest),
        "--repo",
        current.repository,
        "--json",
        "number,state,headRefName,headRefOid,baseRefName,headRepository,isCrossRepository",
      ],
      cwd,
      stdout: "piped",
      stderr: "null",
    }).output();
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
  const base = await git("ls-remote", "--exit-code", "origin", "refs/heads/dev");
  if (base === undefined || remoteCommit(base, "refs/heads/dev") !== intent.baseCommit) {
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
    const issue = await pickup.readIssue(current.repository, current.number);
    validateIssue(issue, current.repository, current.number);
    if (
      issue.labels.filter((label) => label === "Neon").length !== 1 ||
      await digest(normalized(issue, [
          ...issue.labels.filter((label) => label !== "Neon"),
          intent.previousLabel,
        ])) !== intent.metadataDigest
    ) return false;
  }
  // Everything above took a while, so all of it that can change here is judged again under the locks.
  await consumeAgyTransfer(
    runId,
    key,
    handoff.id,
    { promptDigest: await invocationDigest(launch.prompt), cwd: await Deno.realPath(cwd) },
    {
      isCurrent: (record) =>
        JSON.stringify(pendingTransfer(record, launch, options)) === JSON.stringify(pending),
      confirm: async () => {
        if (!await checkoutUnchanged()) throw new Error("The checkout changed before the launch");
      },
    },
    options,
  );
  return true;
}

/**
 * Allow exactly this launch once. A refusal is saved, so that the transfer can be checked and launched
 * again, and never touches a launch that was already used.
 */
export async function verifyAndConsumeAgyTransfer(
  launch: AgyTransferLaunch,
  options: DirectorOptions = {},
): Promise<boolean> {
  let allowed = false;
  try {
    return allowed = await verifyLaunch(launch, options);
  } finally {
    if (!allowed) {
      await refuseAgyTransfer(launch.runId, launch.transferId, launch.launchId, options)
        .catch(() => {});
    }
  }
}

if (import.meta.main) {
  try {
    const [runId, key, transferId, launchId, model, prompt] = Deno.args;
    if (
      Deno.args.length !== 6 ||
      !await verifyAndConsumeAgyTransfer({
        runId,
        key,
        transferId,
        launchId,
        model,
        prompt,
        cwd: Deno.cwd(),
      })
    ) Deno.exit(1);
  } catch {
    Deno.exit(1);
  }
}

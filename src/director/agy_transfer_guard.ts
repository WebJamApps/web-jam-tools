/** Recheck a reserved transfer and use up its launch immediately before Antigravity starts. */
import { gitText, remoteCommit } from "./git_output.ts";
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
import { transferChecks, transferPrompt } from "./transfer.ts";
import { DirectorRefusal, type RefusalReason } from "./identity.ts";
import { digest, githubPickup, normalized, validateIssue } from "./routing.ts";
import { resolveTerminalOrigin, sameTerminalOrigin } from "./terminal_capacity.ts";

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

async function verifyLaunch(launch: AgyTransferLaunch, options: DirectorOptions): Promise<void> {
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
  if (
    handoff.terminalOrigin &&
    sameTerminalOrigin(handoff.terminalOrigin, await resolveTerminalOrigin(options)) !== true
  ) throw changed("terminal", "launch-stale");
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
  const requireTarget = async () => {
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
      if (!result.success || result.stdout.length > 1024 * 1024) {
        throw changed("pull request", "pull-request-changed");
      }
      const pr = JSON.parse(new TextDecoder().decode(result.stdout));
      if (
        pr.number !== intent.pullRequest || pr.state !== "OPEN" || pr.baseRefName !== "dev" ||
        pr.isCrossRepository !== false ||
        pr.headRepository?.nameWithOwner?.toLowerCase() !== current.repository.toLowerCase()
      ) throw changed("pull request", "pull-request-changed");
      const metadata = {
        number: pr.number,
        state: pr.state,
        head: pr.headRefName,
        oid: pr.headRefOid,
        base: pr.baseRefName,
      };
      if (await digest(JSON.stringify(metadata)) !== intent.pullRequestDigest) {
        throw changed("pull request", "pull-request-changed");
      }
    }
    const base = await git("ls-remote", "--exit-code", "origin", "refs/heads/dev");
    if (base === undefined || remoteCommit(base, "refs/heads/dev") !== intent.baseCommit) {
      throw changed("base commit", "base-changed");
    }
    if (current.skill === "work-issue") {
      const env = options.env ?? ((name: string) => Deno.env.get(name));
      const home = env("HOME");
      if (!home) throw new Error("HOME is unset");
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
      ) throw changed("issue", "issue-changed");
    }
  };
  await requireTarget();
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
  options: DirectorOptions = {},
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
    await verifyAndConsumeAgyTransfer({ runId, key, transferId, launchId, model, prompt, cwd });
  } catch (error) {
    // Only the kind of the refusal leaves here. Its message can name sessions and runs.
    console.log(error instanceof DirectorRefusal && error.reason || "not-verified");
    Deno.exit(1);
  }
}

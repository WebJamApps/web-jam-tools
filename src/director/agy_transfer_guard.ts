/** Recheck a reserved transfer immediately before the scrubbed Antigravity launch. */
import { gitLine, gitText, remoteCommit } from "./git_output.ts";
import { verifyCoordinator } from "./identity.ts";
import {
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  type RunRecord,
  sameCoordinator,
} from "./record.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";
import type { DirectorOptions } from "./run.ts";
import { readRun, runPaths, withFileLock } from "./store.ts";
import { verifyStoppedWorker } from "./dispatch.ts";
import { worktreeFingerprint } from "./progress.ts";
import { digest, githubPickup, normalized, validateIssue } from "./routing.ts";
import { githubOriginMatches } from "./origin.ts";
import { agyCheckoutIdle, resolveTerminalOrigin, sameTerminalOrigin } from "./terminal_capacity.ts";

/** The saved transfer and its two assignments, while this launch may still use them. */
function pendingTransfer(
  record: RunRecord,
  key: string,
  transferId: string,
  model: string,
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
    (handoff.coordinatorGeneration !== undefined &&
      handoff.coordinatorGeneration !== record.coordinator.generation) ||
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

export async function verifyAgyTransfer(
  runId: string,
  key: string,
  transferId: string,
  model: string,
  cwd: string,
  options: DirectorOptions = {},
): Promise<boolean> {
  if (!supportedNewLaunch("agy", model)) return false;
  const readPending = async () => {
    const coordinator = await verifyCoordinator(options), saved = await readRun(runId, options);
    if (
      !("record" in saved) || saved.record.status !== "active" ||
      !sameCoordinator(saved.record.coordinator, coordinator)
    ) return;
    return pendingTransfer(saved.record, key, transferId, model, options);
  };
  const pending = await readPending();
  if (!pending) return false;
  const { intent, current, handoff, previous } = pending;
  if (handoff.terminalOrigin) {
    const originMatch = sameTerminalOrigin(
      handoff.terminalOrigin,
      await resolveTerminalOrigin(options),
    );
    if (originMatch !== true) return false;
  }
  if (
    await Deno.realPath(cwd) !== await Deno.realPath(intent.worktree) ||
    await worktreeFingerprint(cwd) !== intent.worktreeDigest ||
    !await verifyStoppedWorker(previous, options, true) ||
    !await agyCheckoutIdle(cwd, handoff.started?.sessionRef, options)
  ) return false;
  const head = await new Deno.Command("git", {
    args: ["rev-parse", "HEAD"],
    cwd,
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!head.success || new TextDecoder().decode(head.stdout).trim() !== intent.branchHead) {
    return false;
  }
  const branch = await new Deno.Command("git", {
    args: ["branch", "--show-current"],
    cwd,
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!branch.success || gitLine(gitText(branch.stdout)) !== intent.localBranch) {
    return false;
  }
  const origin = await new Deno.Command("git", {
    args: ["remote", "get-url", "origin"],
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!origin.success) return false;
  if (!githubOriginMatches(new TextDecoder().decode(origin.stdout), current.repository)) {
    return false;
  }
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
  const base = await new Deno.Command("git", {
    args: ["ls-remote", "--exit-code", "origin", "refs/heads/dev"],
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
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
  // Everything above took a while, so what the run says is read again once nothing can change it.
  return await withFileLock(
    runPaths(runId, options).lock,
    async () => JSON.stringify(await readPending()) === JSON.stringify(pending),
    options,
  );
}

if (import.meta.main) {
  try {
    if (
      Deno.args.length !== 4 ||
      !await verifyAgyTransfer(Deno.args[0], Deno.args[1], Deno.args[2], Deno.args[3], Deno.cwd())
    ) Deno.exit(1);
  } catch {
    Deno.exit(1);
  }
}

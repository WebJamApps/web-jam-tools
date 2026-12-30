/** Recheck a reserved transfer immediately before the scrubbed Antigravity launch. */
import { gitLine, gitText, remoteCommit } from "./git_output.ts";
import { verifyCoordinator } from "./identity.ts";
import {
  activeAssignment,
  assignmentAllowances,
  hasBlockingQuestion,
  sameCoordinator,
} from "./record.ts";
import { availableReviewer, supportedNewLaunch } from "./launch_models.ts";
import type { DirectorOptions } from "./run.ts";
import { readRun } from "./store.ts";
import { verifyStoppedWorker } from "./dispatch.ts";
import { worktreeFingerprint } from "./progress.ts";
import { digest, githubPickup, normalized, type PickupSource, validateIssue } from "./routing.ts";
import { githubOriginMatches } from "./origin.ts";
import { agyCheckoutIdle, sameTerminalOrigin, savedTerminalFailure } from "./terminal_capacity.ts";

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
    Date.parse(intent.capacityValidUntil) <= Date.now() ||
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

if (import.meta.main) {
  try {
    if (
      Deno.args.length !== 4 ||
      !await verifyAgyTransfer(Deno.args[0], Deno.args[1], Deno.args[2], Deno.args[3], Deno.cwd(), {
        reportTerminalFailure: (reason) => console.error(reason),
      })
    ) Deno.exit(1);
  } catch {
    Deno.exit(1);
  }
}

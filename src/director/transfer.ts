/** Safely transfer stopped Opus-chain work without losing its previous owner or checkout. */
import { isBranchName } from "./branch_target.ts";
import { spelled } from "./pr_reading.ts";
import { gitLine, gitText, remoteCommit } from "./git_output.ts";
import {
  activeAssignment,
  type Assignment,
  assignmentAllowances,
  type HandoffRequest,
  hasBlockingQuestion,
  reportedTurn,
  type RunRecord,
  sameCoordinator,
  type TransferIntent,
} from "./record.ts";
import { DirectorRefusal, verifyCoordinator } from "./identity.ts";
import { listRuns, readRun } from "./store.ts";
import {
  advanceTransferIntent,
  type DirectorOptions,
  type LaunchChecks,
  type LaunchEvidence,
  recordAgyWorkerStart,
  recordTransferIntent,
  recordTransferOutcome,
  requireRecovered,
  type TransferEdit,
} from "./run.ts";
import { verifyStoppedWorker } from "./dispatch.ts";
import {
  type CapacityReport,
  digest,
  freshRoute,
  normalized,
  type PickupSource,
  recheckRoute,
  validateIssue,
} from "./routing.ts";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { githubOriginMatches } from "./origin.ts";
import { agyCheckoutIdle } from "./terminal_capacity.ts";

/** Recover the original version from this chain, never from an unrelated older assignment. */
export function opusOrigin(record: RunRecord, previous: Assignment): string | undefined {
  if (
    previous.worker.tool === "claude-code" &&
    ["claude-opus-5-5", "claude-opus-5-6"].includes(previous.worker.model)
  ) {
    return previous.worker.model;
  }
  if (previous.worker.tool !== "agy" || previous.worker.model !== "gemini-4-neon-high") {
    return undefined;
  }
  const origins = (record.transferIntents ?? []).filter((intent) =>
    intent.assignment.toLowerCase() === previous.key.toLowerCase() &&
    intent.nextHandoffId === previous.handoffs[0]?.id && intent.status === "completed" &&
    ["claude-opus-5-5", "claude-opus-5-6"].includes(intent.originalModel)
  );
  return origins.length === 1 ? origins[0].originalModel : undefined;
}

/** The separately owned repair verifier supplies fresh, read-only evidence of every artifact. */
export interface TransferSnapshot {
  repository: string;
  number: number;
  workerSession: string;
  worktree: string;
  pullRequest?: number;
  branchHead: string;
  localBranch: string;
  baseCommit: string;
  worktreeDigest: string;
  findingsDigest: string;
  checksDigest: string;
  metadataDigest: string;
  contributors: string[];
  reviewer: string;
}
export interface TransferSource {
  /** Give the digests in the form that an intent saved. One without a form has the first. */
  snapshot(
    assignment: Assignment,
    evidenceForm?: TransferIntent["evidenceForm"],
  ): Promise<TransferSnapshot>;
}

/** Read the saved checkout and current PR without storing its review text or check output. */
export function githubTransferSource(
  pickup: PickupSource,
  director?: DirectorOptions,
  fixtures?: {
    read: (command: string, args: string[], cwd: string) => Promise<string>;
    fingerprint: (cwd: string) => Promise<string>;
  },
  reviewEvidence?: (
    assignment: Assignment,
  ) => Promise<{ contributors: string[]; reviewer: string }>,
): TransferSource {
  return {
    async snapshot(assignment, evidenceForm) {
      if (!assignment.worktree || !assignment.worker.sessionRef) {
        throw new Error("Saved checkout and session are required");
      }
      const cwd = assignment.worktree;
      const output = async (command: string, args: string[]) => {
        if (fixtures) return await fixtures.read(command, args, cwd);
        const result = await new Deno.Command(command, {
          args,
          cwd,
          stdin: "null",
          stdout: "piped",
          stderr: "null",
        }).output();
        if (!result.success || result.stdout.length > 8 * 1024 * 1024) {
          throw new Error("Transfer evidence could not be read");
        }
        return gitText(result.stdout);
      };
      const read = async (command: string, args: string[]) => gitLine(await output(command, args));
      const [origin, branch, branchHead, worktreeDigest, review] = await Promise.all([
        read("git", ["remote", "get-url", "origin"]),
        read("git", ["branch", "--show-current"]),
        read("git", ["rev-parse", "HEAD"]),
        await (fixtures?.fingerprint ?? (await import("./progress.ts")).worktreeFingerprint)(cwd),
        reviewEvidence
          ? reviewEvidence(assignment)
          : freshRoute(pickup, director).then(({ route, report }) => {
            if (route.kind !== "worker") throw new Error("Reviewer evidence is unavailable");
            return { contributors: report.evidence.contributors ?? [], reviewer: route.reviewer };
          }),
      ]);
      const expected = assignment.repository.toLowerCase();
      if (
        !githubOriginMatches(origin, assignment.repository) || !branch ||
        !/^[0-9a-f]{40,64}$/i.test(branchHead)
      ) {
        throw new Error("Checkout or reviewer evidence is invalid");
      }
      const baseCommit = remoteCommit(
        await output("git", ["ls-remote", "--exit-code", "origin", "refs/heads/dev"]),
        "refs/heads/dev",
      );
      if (!baseCommit) throw new Error("The live base commit is unreadable");
      let metadata: unknown = { pullRequest: null }, findings: unknown = [], checks: unknown = [];
      if (assignment.pullRequest) {
        const raw = await read("gh", [
          "pr",
          "view",
          String(assignment.pullRequest.number),
          "--repo",
          assignment.repository,
          "--json",
          "number,state,headRefName,headRefOid,baseRefName,headRepository,isCrossRepository,reviews,comments,statusCheckRollup",
        ]);
        const pr = JSON.parse(raw);
        if (
          pr.number !== assignment.pullRequest.number || pr.state !== "OPEN" ||
          (pr.headRefName !== branch &&
            !(assignment.skill === "fix-pr" &&
              branch === `fix-pr/${assignment.pullRequest.number}`)) ||
          !/^[0-9a-f]{40,64}$/i.test(pr.headRefOid) || pr.baseRefName !== "dev" ||
          pr.isCrossRepository !== false ||
          pr.headRepository?.nameWithOwner?.toLowerCase() !== expected ||
          !Array.isArray(pr.reviews) || !Array.isArray(pr.comments) ||
          !Array.isArray(pr.statusCheckRollup)
        ) {
          throw new Error("PR evidence is incomplete or belongs to another branch");
        }
        metadata = {
          number: pr.number,
          state: pr.state,
          head: pr.headRefName,
          oid: pr.headRefOid,
          base: pr.baseRefName,
        };
        const inline = JSON.parse(
          await read("gh", [
            "api",
            "--paginate",
            "--slurp",
            `repos/${assignment.repository}/pulls/${assignment.pullRequest.number}/comments`,
          ]),
        );
        if (
          !Array.isArray(inline) || !inline.length ||
          inline.some((page: unknown) => !Array.isArray(page))
        ) throw new Error("Inline review findings are unreadable");
        const { reviews, comments, statusCheckRollup } = pr;
        if (evidenceForm === "any-order") {
          findings = {
            reviews: inAnyOrder(reviews),
            comments: inAnyOrder(comments),
            inline: inAnyOrder(inline.flat()),
          };
          checks = inAnyOrder(statusCheckRollup);
        } else {
          findings = { reviews, comments, inline };
          checks = statusCheckRollup;
        }
      } else {
        const issueBranch = /^(?:agy|gemini|claude|codex)\/([0-9]+)-[A-Za-z0-9._-]+$/i.exec(branch);
        if (assignment.skill !== "work-issue" || issueBranch?.[1] !== String(assignment.number)) {
          throw new Error("The issue checkout branch does not match the assignment");
        }
      }
      return {
        repository: assignment.repository,
        number: assignment.number,
        workerSession: assignment.worker.sessionRef,
        worktree: cwd,
        ...(assignment.pullRequest ? { pullRequest: assignment.pullRequest.number } : {}),
        branchHead,
        localBranch: branch,
        baseCommit,
        worktreeDigest,
        findingsDigest: await digest(JSON.stringify(findings)),
        checksDigest: await digest(JSON.stringify(checks)),
        metadataDigest: await digest(JSON.stringify(metadata)),
        contributors: [...review.contributors],
        reviewer: review.reviewer,
      };
    },
  };
}

/** The same entries give the same list, whatever the order of the entries or of their keys. */
const inAnyOrder = (entries: unknown[]) => entries.map(spelled).sort();

export function validSnapshot(value: TransferSnapshot, assignment: Assignment): boolean {
  const hash = (text: string) => typeof text === "string" && /^[0-9a-f]{64}$/i.test(text);
  return !!value && value.repository?.toLowerCase() === assignment.repository.toLowerCase() &&
    value.number === assignment.number && value.workerSession === assignment.worker.sessionRef &&
    value.worktree === assignment.worktree &&
    value.pullRequest === assignment.pullRequest?.number &&
    /^[0-9a-f]{40,64}$/i.test(value.branchHead) && isBranchName(value.localBranch) &&
    /^[0-9a-f]{40,64}$/i.test(value.baseCommit) &&
    hash(value.worktreeDigest) &&
    hash(value.findingsDigest) &&
    hash(value.checksDigest) && hash(value.metadataDigest) && Array.isArray(value.contributors) &&
    value.contributors.every((item) => typeof item === "string") &&
    typeof value.reviewer === "string" && !!value.reviewer.trim();
}

export function transferPrompt(
  assignment: Assignment,
  handoffId: string,
  explicitRepair = false,
): string {
  const target = assignment.skill === "fix-pr" ? assignment.pullRequest?.number : assignment.number;
  if (!target) throw new Error("The transfer target is missing");
  if (explicitRepair) {
    if (assignment.skill !== "fix-pr" || !assignment.worktree) {
      throw new Error("The reassigned repair checkout is missing");
    }
    return `Director handoff: ${handoffId}\n$fix-pr ${
      assignment.repository.split("/")[1]
    }#${target}\n\nThe reserved checkout is ${assignment.worktree}. Wait for the coordinator to observe this worker and deliver the verified Director repair target before editing. Continue in that checkout, preserving the branch and findings. Do not reuse session-bound approvals or push; report blocked actions to the coordinator.`;
  }
  return `Director handoff: ${handoffId}\n$${assignment.skill} ${
    assignment.repository.split("/")[1]
  }#${target}\n\nContinue in the existing worktree, preserving the branch, prior contributions, failed checks and findings. Never retry a refused action or reproduce it through another tool. Do not reuse session-bound approvals; use your own normal permission controls and report blocked actions.`;
}

/** Check a pending transfer before releasing its recovery hold; this performs no mutation. */
export async function transferRecoveryEvidence(
  record: import("./record.ts").RunRecord,
  key: string,
  options: {
    source: TransferSource;
    pickup: PickupSource;
    director?: DirectorOptions;
    stopped?: (assignment: Assignment) => Promise<boolean>;
    fingerprint?: (path: string) => Promise<string>;
    recheckReassignment?: (transferId: string) => Promise<void>;
  },
): Promise<boolean> {
  const intents = (record.transferIntents ?? []).filter((item) =>
    item.assignment.toLowerCase() === key.toLowerCase() &&
    ["intended", "verified"].includes(item.status)
  );
  if (intents.length !== 1) return false;
  const intent = intents[0], current = activeAssignment(record, key);
  const previous = record.assignments.find((item) =>
    item.key.toLowerCase() === key.toLowerCase() &&
    item.handoffs.at(-1)?.id === intent.previousHandoffId && item.status === "released"
  );
  if (
    !current || current.status !== "intended" ||
    current.handoffs.at(-1)?.id !== intent.nextHandoffId ||
    !previous || previous.worker.sessionRef !== intent.previousSession ||
    current.worktree !== intent.worktree ||
    current.pullRequest?.number !== intent.pullRequest ||
    hasBlockingQuestion(record, key, assignmentAllowances(current, intent.reviewer))
  ) return false;
  const runs = await listRuns(options.director);
  if (
    runs.some((item) => !("record" in item)) ||
    runs.some((item) =>
      "record" in item && item.runId !== record.runId &&
      item.record.assignments.some((other) =>
        ["intended", "dispatched", "uncertain", "identity-mismatch"].includes(other.status) &&
        other.repository.toLowerCase() === current.repository.toLowerCase() &&
        (other.key.toLowerCase() === key.toLowerCase() ||
          !!current.pullRequest && other.pullRequest?.number === current.pullRequest.number)
      )
    )
  ) return false;
  const expected = intent.workerLabel === "Neon"
    ? { tool: "agy", model: "gemini-4-neon-high", effort: "high" }
    : { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh" };
  if (
    current.worker.tool !== expected.tool || current.worker.model !== expected.model ||
    current.worker.effort !== expected.effort
  ) return false;
  if (intent.repairReassignment) {
    if (!options.recheckReassignment) return false;
    try {
      await options.recheckReassignment(intent.id);
      return true;
    } catch {
      return false;
    }
  }
  const [snapshot, route] = await Promise.all([
    options.source.snapshot(previous, intent.evidenceForm),
    freshRoute(options.pickup, options.director),
  ]);
  const fingerprint = options.fingerprint ?? (await import("./progress.ts")).worktreeFingerprint;
  if (
    !validSnapshot(snapshot, previous) || snapshot.branchHead !== intent.branchHead ||
    snapshot.worktreeDigest !== intent.worktreeDigest ||
    snapshot.localBranch !== intent.localBranch ||
    snapshot.baseCommit !== intent.baseCommit ||
    snapshot.findingsDigest !== intent.findingsDigest ||
    snapshot.checksDigest !== intent.checksDigest ||
    snapshot.metadataDigest !== intent.pullRequestDigest ||
    snapshot.reviewer !== intent.reviewer ||
    await fingerprint(intent.worktree) !== intent.worktreeDigest ||
    !await (options.stopped ?? ((item) => verifyStoppedWorker(item, options.director, true)))(
      previous,
    ) ||
    route.route.kind !== "worker" || route.route.model !== intent.workerLabel ||
    route.route.reviewer !== intent.reviewer ||
    [...route.report.evidence.contributors ?? []].sort().join("\0") !==
      [...snapshot.contributors].sort().join("\0")
  ) return false;
  if (current.skill === "work-issue") {
    const issue = await options.pickup.readIssue(current.repository, current.number);
    validateIssue(issue, current.repository, current.number);
    const labels = issue.labels.filter((item) => loadModelLabels().has(item));
    if (
      labels.length !== 1 ||
      ![intent.previousLabel, intent.workerLabel].includes(labels[0] as "Opus" | "Neon" | "Terra")
    ) return false;
    const original = labels[0] === intent.previousLabel
      ? issue.labels
      : [...issue.labels.filter((item) => item !== intent.workerLabel), intent.previousLabel];
    if (await digest(normalized(issue, original)) !== intent.metadataDigest) return false;
  }
  return true;
}

/** Give the issue the label of its new worker, unless an interrupted step already did. */
function labelEdit(intent: TransferIntent, issue: Assignment, pickup: PickupSource): TransferEdit {
  const { repository, number } = issue, { previousLabel, workerLabel } = intent;
  /** Whether the issue has the new label. Everything else must be as it was before the transfer. */
  const edited = async (): Promise<boolean> => {
    const current = await pickup.readIssue(repository, number);
    validateIssue(current, repository, number);
    const [model, ...others] = current.labels.filter((label) => loadModelLabels().has(label));
    if (others.length || ![previousLabel, workerLabel].includes(model as typeof previousLabel)) {
      throw new DirectorRefusal("conflict", "The model assignment changed during transfer");
    }
    const original = [...current.labels.filter((label) => label !== model), previousLabel];
    if (await digest(normalized(current, original)) !== intent.metadataDigest) {
      throw new DirectorRefusal("conflict", "Issue metadata changed during transfer");
    }
    return model === workerLabel;
  };
  return {
    prepare: async () =>
      await edited() ? undefined : async () => {
        await pickup.editLabels(repository, number, previousLabel, workerLabel);
        if (!await edited()) {
          throw new DirectorRefusal("unreadable", "The transfer label readback did not match");
        }
      },
  };
}

/** Reserve the replacement and verify metadata after the guarded label update; never launch here. */
export async function prepareOpusTransfer(runId: string, key: string, options: {
  source: TransferSource;
  pickup: PickupSource;
  director?: DirectorOptions;
  stopped?: (assignment: Assignment) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
}): Promise<{ transferId: string; handoffId: string; model: "Neon" | "Terra" }> {
  const coordinator = await verifyCoordinator(options.director);
  const saved = await readRun(runId, options.director);
  if (
    !("record" in saved) || !sameCoordinator(saved.record.coordinator, coordinator) ||
    saved.record.status !== "active"
  ) throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
  const previous = activeAssignment(saved.record, key);
  const origin = previous && opusOrigin(saved.record, previous);
  if (
    !previous || previous.status !== "dispatched" || !previous.worker.sessionRef ||
    !["work-issue", "fix-pr"].includes(previous.skill) ||
    !previous.worktree ||
    !origin
  ) {
    throw new DirectorRefusal("conflict", "No verified Opus-chain assignment is active");
  }
  const previousLabel = ["claude-opus-5-5", "claude-opus-5-6"].includes(previous.worker.model)
    ? "Opus"
    : previous.worker.model === "gemini-4-neon-high"
    ? "Neon"
    : undefined;
  if (
    !previousLabel ||
    !await (options.stopped ?? ((assignment) => verifyStoppedWorker(assignment, options.director)))(
      previous,
    )
  ) {
    throw new DirectorRefusal(
      "unreadable",
      "The prior worker is running or cannot be verified stopped",
    );
  }
  const snapshot = await options.source.snapshot(previous, "any-order");
  if (
    !validSnapshot(snapshot, previous) || !previous.worktreeDigest ||
    snapshot.worktreeDigest !== previous.worktreeDigest
  ) {
    throw new DirectorRefusal(
      "unreadable",
      "The branch, review or permission evidence is incomplete",
    );
  }
  const fingerprint = options.fingerprint ?? (await import("./progress.ts")).worktreeFingerprint;
  if (await fingerprint(snapshot.worktree) !== snapshot.worktreeDigest) {
    throw new DirectorRefusal("conflict", "The worktree changed during reconciliation");
  }
  const { route, report } = await freshRoute(options.pickup, options.director);
  if (
    route.kind !== "worker" || route.model === "Opus" || route.model === previousLabel ||
    route.reviewer !== snapshot.reviewer ||
    [...report.evidence.contributors ?? []].sort().join("\0") !==
      [...snapshot.contributors].sort().join("\0")
  ) {
    throw new DirectorRefusal(
      "conflict",
      "Capacity, contributors or independent reviewer are unavailable",
    );
  }
  const label: "Neon" | "Terra" = route.model;
  const worker = label === "Neon"
    ? { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" }
    : { tool: "codex" as const, model: "gpt-6.1-terra", effort: "xhigh" };
  let metadataDigest = snapshot.metadataDigest;
  let issue: Awaited<ReturnType<PickupSource["readIssue"]>> | undefined;
  if (previous.skill === "work-issue") {
    issue = await options.pickup.readIssue(previous.repository, previous.number);
    validateIssue(issue, previous.repository, previous.number);
    const labels = issue.labels.filter((item) => loadModelLabels().has(item));
    if (labels.length !== 1 || labels[0] !== previousLabel) {
      throw new DirectorRefusal("conflict", "The current issue assignment changed");
    }
    metadataDigest = await digest(normalized(issue));
  }
  const handoffId = crypto.randomUUID(), transferId = crypto.randomUUID();
  const intent: TransferIntent = {
    id: transferId,
    assignment: key,
    previousHandoffId: previous.handoffs.at(-1)!.id,
    nextHandoffId: handoffId,
    previousSession: previous.worker.sessionRef,
    originalModel: origin,
    previousLabel,
    workerLabel: label,
    worktree: snapshot.worktree,
    ...(snapshot.pullRequest ? { pullRequest: snapshot.pullRequest } : {}),
    branchHead: snapshot.branchHead,
    localBranch: snapshot.localBranch,
    baseCommit: snapshot.baseCommit,
    worktreeDigest: snapshot.worktreeDigest,
    findingsDigest: snapshot.findingsDigest,
    checksDigest: snapshot.checksDigest,
    evidenceForm: "any-order",
    pullRequestDigest: snapshot.metadataDigest,
    reviewer: snapshot.reviewer,
    metadataDigest,
    capacitySourceRef: report.sourceRef,
    capacityObservedAt: report.observedAt,
    capacityValidUntil: report.validUntil,
    status: "intended",
    recordedAt: (options.director?.now?.() ?? new Date()).toISOString(),
  };
  const request: HandoffRequest = {
    repository: previous.repository,
    number: previous.number,
    skill: previous.skill,
    worker,
    ...(previous.targetKind === "issue" ? { targetKind: "issue" as const } : {}),
    ...(previous.targetKind === "pr" && previous.prAction && previous.pullRequest
      ? {
        targetKind: "pr" as const,
        pullRequest: { number: previous.pullRequest.number },
        prAction: {
          ...previous.prAction,
          reviewer: snapshot.reviewer,
          reviewerTool: undefined,
          launchConsumed: undefined,
          worktreeDigest: snapshot.worktreeDigest,
          promptDigest: await digest(transferPrompt(previous, handoffId)),
        },
      }
      : {}),
    ...(report.minimums
      ? {
        allowanceReservation: {
          allowances: [worker.tool === "codex" ? "codex" : "agy-gemini"],
          minimums: report.minimums,
          reservedAt: intent.recordedAt,
        },
      }
      : {}),
    selectionReason: `Opus quota transfer to ${label}; independent reviewer ${route.reviewer}`,
  };
  await recordTransferIntent(runId, request, intent, options.director, undefined, report);
  const latest = await options.source.snapshot(previous, "any-order");
  if (
    !validSnapshot(latest, previous) || JSON.stringify(latest) !== JSON.stringify(snapshot) ||
    !await (options.stopped ??
      ((assignment) => verifyStoppedWorker(assignment, options.director, true)))(previous) ||
    await fingerprint(snapshot.worktree) !== snapshot.worktreeDigest
  ) {
    throw new DirectorRefusal(
      "unreadable",
      "The previous worker or branch changed during transfer",
    );
  }
  const fresh = await freshRoute(options.pickup, options.director);
  if (
    fresh.route.kind !== "worker" || fresh.route.model !== label ||
    fresh.route.reviewer !== route.reviewer
  ) {
    throw new DirectorRefusal("conflict", "Capacity or reviewer changed during transfer");
  }
  await advanceTransferIntent(
    runId,
    transferId,
    "intended",
    "verified",
    options.director,
    undefined,
    fresh.report,
    issue && labelEdit(intent, previous, options.pickup),
    transferChecks(intent, previous, await transferFolder(intent, options), options),
  );
  return { transferId, handoffId, model: label };
}

/** Stand-ins for the slow reads of a transfer. A fingerprint stands in for its whole folder. */
export interface TransferCheckoutReaders {
  director?: DirectorOptions;
  stopped?: (assignment: Assignment) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
}

/** The real folder of a transfer, unless a stand-in fingerprint replaces the whole folder. */
const transferFolder = ({ worktree }: TransferIntent, { fingerprint }: TransferCheckoutReaders) =>
  fingerprint ? Promise.resolve(worktree) : Deno.realPath(worktree);

/** Refuse a transfer whose earlier worker or checkout is no longer as it was verified. */
const requireUnchanged = async (unchanged: () => Promise<boolean>) => {
  if (await unchanged().catch(() => false)) return;
  throw new DirectorRefusal(
    "conflict",
    "The transfer's checkout or its earlier worker changed",
    "checkout-changed",
  );
};

/**
 * The checks of a transfer's earlier worker and folder, which take no lock. The processes are read
 * first, so whatever an ended worker left there is noticed. `folder` is where the replacement will
 * really run.
 */
export function transferChecks(
  intent: TransferIntent,
  previous: Assignment,
  folder: string,
  { director, stopped, fingerprint }: TransferCheckoutReaders = {},
): Required<LaunchChecks> {
  const cwd = intent.worktree;
  const git = async (...args: string[]) => {
    const { success, stdout } = await new Deno.Command("git", {
      args,
      cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!success) throw new Error("The transfer checkout cannot be read");
    return gitLine(gitText(stdout));
  };
  return {
    idle: () =>
      requireUnchanged(async () =>
        stopped ? await stopped(previous) : await verifyStoppedWorker(previous, director, true) &&
          await agyCheckoutIdle(cwd, undefined, director)
      ),
    checkout: () =>
      requireUnchanged(async () =>
        fingerprint
          ? await fingerprint(cwd) === intent.worktreeDigest
          : await Deno.realPath(cwd) === folder &&
            await git("rev-parse", "HEAD") === intent.branchHead &&
            await git("branch", "--show-current") === intent.localBranch &&
            githubOriginMatches(await git("remote", "get-url", "origin"), previous.repository) &&
            await (await import("./progress.ts")).worktreeFingerprint(cwd) === intent.worktreeDigest
      ),
  };
}

/** The assignment that a transfer took its work and its checkout from. */
export const transferredFrom = (
  record: RunRecord,
  intent: TransferIntent,
): Assignment | undefined =>
  record.assignments.find((item) =>
    item.key.toLowerCase() === intent.assignment.toLowerCase() &&
    item.handoffs.at(-1)?.id === intent.previousHandoffId
  );

/** Whether the live base, pull request, findings and checks are still what a transfer was given. */
export const sameTransferEvidence = (live: TransferSnapshot, intent: TransferIntent): boolean =>
  live.baseCommit === intent.baseCommit && live.findingsDigest === intent.findingsDigest &&
  live.checksDigest === intent.checksDigest && live.metadataDigest === intent.pullRequestDigest;

/** Where the live evidence of a transfer is read. */
export interface TransferTargetSources extends TransferCheckoutReaders {
  source: TransferSource;
  pickup: PickupSource;
  recheckReassignment?: (transferId: string) => Promise<void>;
}

/** Require that the allowances still lead to the worker and reviewer of a transfer. */
async function requireTransferRoute(
  intent: TransferIntent,
  contributors: readonly string[],
  options: Pick<TransferTargetSources, "pickup" | "director">,
): Promise<CapacityReport> {
  const { route, report } = await freshRoute(options.pickup, options.director);
  if (
    route.kind !== "worker" || route.model !== intent.workerLabel ||
    route.reviewer !== intent.reviewer ||
    [...report.evidence.contributors ?? []].sort().join("\0") !==
      [...contributors].sort().join("\0")
  ) {
    throw new DirectorRefusal(
      "conflict",
      "Capacity or independent reviewer changed before transfer",
    );
  }
  return report;
}

/**
 * Require that the live issue or pull request, its base, the earlier worker, the reviewer and the
 * route are still what a transfer was verified for. This takes no lock.
 */
async function requireTransferTarget(
  intent: TransferIntent,
  previous: Assignment,
  current: Assignment,
  options: TransferTargetSources,
): Promise<CapacityReport | undefined> {
  let sizing: CapacityReport | undefined;
  if (intent.repairReassignment) {
    if (!options.recheckReassignment) {
      throw new DirectorRefusal("conflict", "Reassignment verification is required");
    }
    await options.recheckReassignment(intent.id);
  } else {
    const snapshot = await options.source.snapshot(previous, intent.evidenceForm);
    const fingerprint = options.fingerprint ?? (await import("./progress.ts")).worktreeFingerprint;
    if (
      !validSnapshot(snapshot, previous) || snapshot.branchHead !== intent.branchHead ||
      snapshot.worktreeDigest !== intent.worktreeDigest ||
      snapshot.localBranch !== intent.localBranch || !sameTransferEvidence(snapshot, intent) ||
      snapshot.reviewer !== intent.reviewer ||
      await fingerprint(intent.worktree) !== intent.worktreeDigest ||
      !await (options.stopped ??
        ((assignment) => verifyStoppedWorker(assignment, options.director, true)))(previous)
    ) {
      throw new DirectorRefusal("unreadable", "The previous worker or reconciled evidence changed");
    }
    sizing = await requireTransferRoute(intent, snapshot.contributors, options);
  }
  if (current.skill === "work-issue") {
    const issue = await options.pickup.readIssue(current.repository, current.number);
    validateIssue(issue, current.repository, current.number);
    if (
      issue.labels.filter((label) => label === intent.workerLabel).length !== 1 ||
      await digest(normalized(issue, [
          ...issue.labels.filter((label) => label !== intent.workerLabel),
          intent.previousLabel,
        ])) !== intent.metadataDigest
    ) {
      throw new DirectorRefusal("conflict", "Issue metadata changed before transfer");
    }
  }
  return sizing;
}

/** The same check for the start of a transfer that was launched, by what is saved for it then. */
export const transferTarget =
  (options: TransferTargetSources) =>
  async (record: RunRecord, key: string): Promise<LaunchEvidence> => {
    const current = activeAssignment(record, key);
    const intent = record.transferIntents?.find((item) =>
      item.nextHandoffId === current?.handoffs.at(-1)?.id
    );
    const previous = intent && transferredFrom(record, intent);
    if (!current || !intent || !previous) {
      throw new DirectorRefusal("conflict", "The transfer is no longer available");
    }
    const report = await requireTransferTarget(intent, previous, current, options);
    const held = current.handoffs.at(-1)?.allowanceReservation;
    if (
      Object.entries(report?.minimums ?? {}).some(([name, amount]) =>
        held?.allowances.some((allowance) => allowance === name) &&
        held.minimums?.[name as keyof typeof held.minimums] !== amount
      )
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The transfer does not hold what its assessment asks for",
      );
    }
    const relied = (found: CapacityReport): LaunchEvidence => ({
      validUntil: found.validUntil,
      ...(found.endUnknown
        ? {
          again: async () =>
            relied(await requireTransferRoute(intent, found.evidence.contributors ?? [], options)),
        }
        : {}),
    });
    return report ? relied(report) : {};
  };

/** Reconcile the saved evidence again, then launch exactly the reserved replacement. */
export async function launchOpusTransfer(runId: string, transferId: string, options: {
  source: TransferSource;
  pickup: PickupSource;
  director?: DirectorOptions;
  stopped?: (assignment: Assignment) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
  launchAgy?: typeof import("./agy.ts").runAgyTransfer;
  recheckReassignment?: (transferId: string) => Promise<void>;
}): Promise<unknown> {
  const coordinator = await verifyCoordinator(options.director);
  const saved = await readRun(runId, options.director);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    !sameCoordinator(saved.record.coordinator, coordinator)
  ) {
    throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
  }
  const intent = saved.record.transferIntents?.find((item) => item.id === transferId);
  if (intent) requireRecovered(saved.record, intent.assignment);
  const current = intent && activeAssignment(saved.record, intent.assignment);
  const previous = intent &&
    saved.record.assignments.find((item) =>
      item.key.toLowerCase() === intent.assignment.toLowerCase() &&
      item.handoffs.at(-1)?.id === intent.previousHandoffId
    );
  if (
    !intent || intent.status !== "verified" || !current || current.status !== "intended" ||
    current.handoffs.at(-1)?.id !== intent.nextHandoffId || !previous ||
    previous.status !== "released" ||
    previous.worker.sessionRef !== intent.previousSession || current.worktree !== intent.worktree ||
    current.pullRequest?.number !== intent.pullRequest ||
    hasBlockingQuestion(
      saved.record,
      intent.assignment,
      assignmentAllowances(current, intent.reviewer),
    )
  ) {
    throw new DirectorRefusal("conflict", "The transfer is no longer available");
  }
  const expected = intent.workerLabel === "Neon"
    ? { tool: "agy", model: "gemini-4-neon-high", effort: "high" }
    : { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh" };
  if (
    current.worker.tool !== expected.tool || current.worker.model !== expected.model ||
    current.worker.effort !== expected.effort
  ) {
    throw new DirectorRefusal("conflict", "The reserved transfer worker changed");
  }
  const sizing = await requireTransferTarget(intent, previous, current, options);
  const target = current.skill === "fix-pr" ? current.pullRequest?.number : current.number;
  if (!target) throw new DirectorRefusal("unreadable", "The repair target is missing");
  const prompt = transferPrompt(current, intent.nextHandoffId, !!intent.repairReassignment);
  if (current.prAction && await digest(prompt) !== current.prAction.promptDigest) {
    throw new DirectorRefusal("conflict", "The transfer prompt changed");
  }
  // Everything that takes time comes before the last decision, which a native worker follows at once.
  const taskName = await (await import("./native_handoff.ts")).nativeTaskName(
    intent.nextHandoffId,
    current.repository,
    target,
    current.skill,
    expected.model,
    expected.effort,
    current.prAction?.promptDigest,
  );
  const folder = await transferFolder(intent, options);
  const launchSizing = sizing
    ? {
      ...sizing,
      ...(sizing.endUnknown
        ? {
          recheck: async (saved: RunRecord) => {
            const { route, report: latest } = await recheckRoute(
              options.pickup,
              sizing,
              saved,
              options.director,
            );
            if (
              route.kind !== "worker" || route.model !== intent.workerLabel ||
              route.reviewer !== intent.reviewer ||
              [...latest.evidence.contributors ?? []].sort().join("\0") !==
                [...sizing.evidence.contributors ?? []].sort().join("\0")
            ) {
              throw new DirectorRefusal(
                "conflict",
                "Capacity or independent reviewer changed before transfer",
              );
            }
          },
        }
        : {}),
    }
    : undefined;
  const launched = await advanceTransferIntent(
    runId,
    transferId,
    "verified",
    "launching",
    options.director,
    intent.repairReassignment ? () => options.recheckReassignment!(transferId) : undefined,
    launchSizing,
    undefined,
    transferChecks(intent, previous, folder, options),
  );
  const launchId = activeAssignment(launched, intent.assignment)?.handoffs.at(-1)?.launchId;
  if (intent.workerLabel === "Terra") {
    return {
      kind: "native-handoff",
      key: intent.assignment,
      handoffId: intent.nextHandoffId,
      launchId,
      model: expected.model,
      effort: expected.effort,
      taskName,
      prompt,
    };
  }
  let outcome: import("./agy.ts").AgyOutcome;
  try {
    const home = options.director?.env?.("HOME") ?? Deno.env.get("HOME");
    if (!home) throw new Error("HOME is unset");
    outcome = await (options.launchAgy ?? (await import("./agy.ts")).runAgyTransfer)({
      home,
      runId,
      key: intent.assignment,
      transferId,
      launchId: launchId!,
      model: expected.model,
      cwd: intent.worktree,
      prompt,
      onStart: async (started) => {
        const allowed = (await import("../../hooks/lib/check_agy_model.ts")).ALLOWED_AGY_MODELS
          .find((item) => item.slug === expected.model);
        if (
          ![expected.model, allowed?.displayName].includes(started.model) ||
          await Deno.realPath(started.cwd) !== await Deno.realPath(intent.worktree)
        ) throw new Error("The agy transfer start did not match its handoff");
        await recordAgyWorkerStart(
          runId,
          intent.assignment,
          intent.nextHandoffId,
          started.sessionRef,
          expected.model,
          started.cwd,
          options.director,
        );
      },
    });
  } catch {
    outcome = { evidence: {}, turn: "unknown" };
  }
  const allowed = (await import("../../hooks/lib/check_agy_model.ts")).ALLOWED_AGY_MODELS.find((
    item,
  ) => item.slug === expected.model);
  const matches = outcome.evidence.reportedModel === expected.model ||
    outcome.evidence.reportedModel === allowed?.displayName;
  const evidence = {
    ...outcome.evidence,
    ...(matches ? { reportedModel: expected.model } : {}),
    ...reportedTurn(outcome),
  };
  if (outcome.worktree !== intent.worktree) delete evidence.reportedModel;
  const after = await recordTransferOutcome(
    runId,
    transferId,
    intent.assignment,
    intent.nextHandoffId,
    evidence,
    undefined,
    options.director,
    launchId,
  );
  // A launch that was refused before it started leaves the transfer ready for a new one.
  return after.transferIntents?.find((item) => item.id === transferId)?.status === "verified"
    ? {
      evidence: { notStarted: true },
      turn: "failed",
      ...(outcome.refusal ? { refusal: outcome.refusal } : {}),
    }
    : outcome;
}

/** Recover an interrupted transfer by observing the guarded edit before retrying it. */
export async function reconcileOpusTransfer(runId: string, transferId: string, options: {
  source: TransferSource;
  pickup: PickupSource;
  director?: DirectorOptions;
  stopped?: (assignment: Assignment) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
}): Promise<void> {
  const coordinator = await verifyCoordinator(options.director);
  const saved = await readRun(runId, options.director);
  if (
    !("record" in saved) || saved.record.status !== "active" ||
    !sameCoordinator(saved.record.coordinator, coordinator)
  ) throw new DirectorRefusal("unreadable", "The active owned run cannot be read");
  const intent = saved.record.transferIntents?.find((item) => item.id === transferId);
  if (intent) requireRecovered(saved.record, intent.assignment);
  const current = intent && activeAssignment(saved.record, intent.assignment);
  const previous = intent &&
    saved.record.assignments.find((item) =>
      item.key.toLowerCase() === intent.assignment.toLowerCase() &&
      item.handoffs.at(-1)?.id === intent.previousHandoffId
    );
  if (
    !intent || intent.status !== "intended" || !current || current.status !== "intended" ||
    current.handoffs.at(-1)?.id !== intent.nextHandoffId ||
    !previous || previous.status !== "released" ||
    previous.worker.sessionRef !== intent.previousSession || current.worktree !== intent.worktree ||
    hasBlockingQuestion(
      saved.record,
      intent.assignment,
      assignmentAllowances(current, intent.reviewer),
    )
  ) throw new DirectorRefusal("conflict", "The interrupted transfer cannot be reconciled");
  const snapshot = await options.source.snapshot(previous, intent.evidenceForm);
  const fingerprint = options.fingerprint ?? (await import("./progress.ts")).worktreeFingerprint;
  const { route, report } = await freshRoute(options.pickup, options.director);
  if (
    !validSnapshot(snapshot, previous) || snapshot.branchHead !== intent.branchHead ||
    snapshot.worktreeDigest !== intent.worktreeDigest ||
    snapshot.localBranch !== intent.localBranch || snapshot.baseCommit !== intent.baseCommit ||
    snapshot.findingsDigest !== intent.findingsDigest ||
    snapshot.checksDigest !== intent.checksDigest ||
    snapshot.metadataDigest !== intent.pullRequestDigest ||
    snapshot.reviewer !== intent.reviewer ||
    await fingerprint(intent.worktree) !== intent.worktreeDigest ||
    !await (options.stopped ??
      ((assignment) => verifyStoppedWorker(assignment, options.director, true)))(previous) ||
    route.kind !== "worker" || route.model !== intent.workerLabel ||
    route.reviewer !== intent.reviewer ||
    [...report.evidence.contributors ?? []].sort().join("\0") !==
      [...snapshot.contributors].sort().join("\0")
  ) {
    throw new DirectorRefusal("unreadable", "Transfer evidence changed while interrupted");
  }
  await advanceTransferIntent(
    runId,
    transferId,
    "intended",
    "verified",
    options.director,
    undefined,
    report,
    current.skill === "work-issue" ? labelEdit(intent, current, options.pickup) : undefined,
    transferChecks(intent, previous, await transferFolder(intent, options), options),
  );
}

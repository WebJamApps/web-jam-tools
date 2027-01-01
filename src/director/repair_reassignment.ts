/** Read the operator's request and independently assess stopped PR repair candidates. */
import { requireOwnedRun } from "./authority.ts";
import { readCodexBalances } from "./codex_capacity.ts";
import { codexEfforts } from "./effort.ts";
import { type HumanMessage, readHumanMessages, skillCallIn } from "./human_messages.ts";
import { invocationDigest, namesResume } from "./invocation.ts";
import { modelIdentity } from "./model_identity.ts";
import { inspectOperatorCapacity } from "./operator_capacity.ts";
import { assessedPrContributors, type PrAttributionSource } from "./pr_attribution.ts";
import { ACTIVE_STATUSES, activeAssignment, type Assignment, transferBase } from "./record.ts";
import { compareBaseToTip } from "./branch_target.ts";
import {
  matchesReassignmentReference,
  reassignmentRequest,
  requestedRepairReassignment,
} from "./repair_reassignment_request.ts";
import { readReviewRanks, reviewerEligible, type ReviewRanks } from "./reviewer_eligibility.ts";
import {
  type DirectorOptions,
  recordTransferIntent,
  updateRun,
  verifyReassignmentIntent,
} from "./run.ts";
import { type StoppedRepairDependencies, verifyStoppedRepair } from "./stopped_repair.ts";
import { restrictionAllows } from "./urgent_selection.ts";
import { digest, type PickupSource } from "./routing.ts";
import {
  githubTransferSource,
  transferPrompt,
  type TransferSource,
  validSnapshot,
} from "./transfer.ts";
import type { HandoffRequest, TransferIntent } from "./record.ts";
import { verifyStoppedWorker } from "./dispatch.ts";
import { listRuns } from "./store.ts";
import { worktreeFingerprint } from "./progress.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { githubPullRequests } from "./pull_requests.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";

export interface ReassignmentSources {
  messages?: () => Promise<HumanMessage[]>;
  ranks?: () => Promise<ReviewRanks>;
  attribution?: PrAttributionSource;
  stopped?: StoppedRepairDependencies;
  codex?: () => Promise<{ status: "available" | "exhausted" | "unknown"; remaining: number[] }>;
  efforts?: () => Promise<string[]>;
  workerStopped?: (assignment: Assignment) => Promise<boolean>;
  fingerprint?: (path: string) => Promise<string>;
  /** Disposable-state seams; production reads signed PR evidence and the stopped checkout. */
  contributors?: (assignment: Assignment) => Promise<string[]>;
  verifyRepair?: typeof verifyStoppedRepair;
  pullRequests?: PullRequestSource;
}

/** Identify a message by what Josh sent. Other fields depend on which command reads it back. */
function requestDigest({ text, messageId, timestamp }: HumanMessage): Promise<string> {
  return invocationDigest(JSON.stringify({ text, messageId, timestamp }));
}

async function eligibleRepairs(
  runId: string,
  record: import("./record.ts").RunRecord,
  options: DirectorOptions,
  sources: ReassignmentSources,
  message: HumanMessage,
  prior?: Assignment,
): Promise<Array<{ assignment: Assignment; contributors: string[] }>> {
  const request = reassignmentRequest(message);
  if (!request) throw new Error("A direct operator reassignment request is required");
  const ranks = await (sources.ranks ?? (() => readReviewRanks(options.env)))();
  const potential = record.assignments.filter((item) =>
    activeAssignment(record, item.key) === item &&
    item.targetKind === "pr" && item.skill === "fix-pr" && item.worker.tool === "codex" &&
    item.worker.model === "gpt-6-luna"
  );
  if (prior) potential.push(prior);
  const eligible: Array<{ assignment: Assignment; contributors: string[] }> = [];
  for (const item of potential) {
    if (
      !matchesReassignmentReference({
        repository: item.repository,
        number: item.pullRequest?.number ?? item.number,
        key: item.key,
      }, request.reference)
    ) continue;
    if (
      item !== prior && (
        record.recoveryHolds?.some((key) => key.toLowerCase() === item.key.toLowerCase()) ||
        record.recoveryReceiptHolds?.some((hold) =>
          hold.key.toLowerCase() === item.key.toLowerCase()
        )
      )
    ) continue;
    if (!item.prAction) throw new Error("A possible repair candidate cannot be assessed");
    if (item.prAction.linkedIssues) continue;
    if (item.prAction.action !== "repair-base") continue;
    if (
      item.prAction.reviewer.toLowerCase() !== "astra" ||
      (item.prAction.reviewerTool && item.prAction.reviewerTool !== "codex")
    ) continue;
    if (
      (item !== prior && item.status !== "dispatched") || !item.pullRequest || !item.worktree ||
      !item.worker.sessionRef
    ) {
      throw new Error("A possible repair candidate cannot be assessed");
    }
    const pr = await (sources.pullRequests ?? githubPullRequests()).read(
      item.repository,
      item.pullRequest.number,
    );
    if (
      pr.repository.toLowerCase() !== item.repository.toLowerCase() ||
      pr.number !== item.pullRequest.number || !["open", "closed", "merged"].includes(pr.state)
    ) throw new Error("A possible repair target cannot be verified");
    if (pr.state !== "open") continue;
    if (
      pr.head !== item.prAction.head || pr.baseBranch !== item.prAction.baseBranch ||
      (item.prAction.headBranch && pr.headBranch !== item.prAction.headBranch) ||
      pr.headRepository?.toLowerCase() !== item.repository.toLowerCase()
    ) continue;
    const workers = record.assignments.filter((other) =>
      other.key.toLowerCase() === item.key.toLowerCase() && other.worker.sessionRef &&
      other.handoffs.some((handoff) => handoff.outcome?.status === "dispatched")
    ).map((other) => other.worker.model);
    const authors = sources.contributors
      ? await sources.contributors(item)
      : await assessedPrContributors(
        runId,
        { repo: item.repository, number: item.pullRequest.number },
        options,
        sources.attribution,
      );
    const identities = [...workers, ...authors].map(modelIdentity);
    if (!identities.length || identities.some((name) => !name)) {
      throw new Error("Repair contributor evidence is incomplete");
    }
    const contributors = [...new Set(identities as string[])].sort();
    if (reviewerEligible("Terra", "Astra", contributors, ranks)) {
      eligible.push({ assignment: item, contributors });
    }
  }
  return eligible;
}

/** No caller-supplied key establishes either the request or the set of eligible candidates. */
export async function challengeRepairReassignment(
  runId: string,
  options: DirectorOptions = {},
  sources: ReassignmentSources = {},
) {
  const { identity, record } = await requireOwnedRun(runId, options);
  if (record.scope.kind !== "prs") {
    throw new Error("Explicit repair reassignment is available only in a pull request queue");
  }
  if (!restrictionAllows(record.scope, "Terra")) throw new Error("Terra is excluded from this run");
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const codexHome = env("CODEX_HOME") ?? (env("HOME") ? `${env("HOME")}/.codex` : "");
  if (
    !codexHome ||
    !(await (sources.efforts ?? (() => codexEfforts("gpt-6.1-terra", codexHome)))()).includes(
      "xhigh",
    )
  ) {
    throw new Error("Terra xhigh is not supported by this installation");
  }
  const messages = await (sources.messages ?? (() => readHumanMessages(identity, options)))();
  const message = messages.at(-1);
  if (!message) throw new Error("A direct operator reassignment request is required");
  const eligible = await eligibleRepairs(runId, record, options, sources, message);
  const selected = requestedRepairReassignment(
    message,
    eligible.map(({ assignment }) => ({
      repository: assignment.repository,
      number: assignment.pullRequest!.number,
      key: assignment.key,
    })),
  );
  if (!selected) {
    throw new Error("The direct request does not identify exactly one eligible repair");
  }
  const found = eligible.find(({ assignment }) => assignment.key === selected.key)!;
  const stopped = await (sources.verifyRepair ?? verifyStoppedRepair)(
    runId,
    selected.key,
    options,
    sources.stopped,
  );
  if (stopped.assignment.prAction?.reviewer.toLowerCase() !== "astra") {
    throw new Error("The saved independent reviewer is not Astra");
  }
  const [balance, operator] = await Promise.all([
    (sources.codex ?? (() => readCodexBalances(options)))(),
    sources.codex ? Promise.resolve(undefined) : inspectOperatorCapacity(runId, "codex", options),
  ]);
  if (
    balance.status !== "available" || !balance.remaining.length ||
    balance.remaining.some((value) => !Number.isFinite(value) || value < 0 || value > 1) ||
    operator?.status === "exhausted" || operator?.invalid
  ) throw new Error("Current Codex capacity is unavailable");
  const request = {
    sessionId: identity.sessionId,
    messageId: message.messageId,
    digest: await requestDigest(message),
  };
  const evidence = {
    key: selected.key,
    request,
    candidates: eligible.map(({ assignment, contributors }) => ({
      key: assignment.key,
      handoff: assignment.handoffs.at(-1)?.id,
      contributors,
    })),
    target: stopped.target,
    previousSession: stopped.assignment.worker.sessionRef,
    contributors: found.contributors,
    remaining: balance.remaining,
  };
  return { ...evidence, digest: await invocationDigest(JSON.stringify({ runId, evidence })) };
}

/** Save only a bounded capacity estimate bound to the fresh request and evidence. */
export async function attestRepairReassignment(
  runId: string,
  input: unknown,
  options: DirectorOptions = {},
  sources: ReassignmentSources = {},
) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Invalid assessment");
  }
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",") !== "digest,fits,minimum" ||
    typeof value.digest !== "string" || value.fits !== true ||
    typeof value.minimum !== "number" || !Number.isFinite(value.minimum) ||
    value.minimum <= 0 || value.minimum > 1
  ) throw new Error("Invalid reassignment assessment");
  const challenge = await challengeRepairReassignment(runId, options, sources);
  if (
    challenge.digest !== value.digest ||
    challenge.remaining.some((n) => n < (value.minimum as number))
  ) {
    throw new Error("Reassignment request or capacity changed");
  }
  const observedAt = (options.now?.() ?? new Date()).toISOString();
  await updateRun(runId, (record) => ({
    ...record,
    repairReassignmentAssessment: {
      digest: challenge.digest,
      key: challenge.key,
      request: challenge.request,
      minimum: value.minimum,
      observedAt,
    },
  }), options);
}

/** Preserve the stopped worker and reserve its replacement under the shared ownership lock. */
export async function prepareRepairReassignment(
  runId: string,
  pickup: PickupSource,
  options: DirectorOptions = {},
  sources: ReassignmentSources & { snapshot?: TransferSource } = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  const assessment = record.repairReassignmentAssessment as {
    digest?: unknown;
    key?: unknown;
    request?: unknown;
    minimum?: unknown;
    observedAt?: unknown;
  } | undefined;
  const challenge = await challengeRepairReassignment(runId, options, sources);
  const now = options.now?.() ?? new Date();
  const at = typeof assessment?.observedAt === "string" ? Date.parse(assessment.observedAt) : NaN;
  if (
    !assessment || assessment.digest !== challenge.digest || assessment.key !== challenge.key ||
    JSON.stringify(assessment.request) !== JSON.stringify(challenge.request) ||
    typeof assessment.minimum !== "number" || !Number.isFinite(assessment.minimum) ||
    assessment.minimum <= 0 || assessment.minimum > 1 ||
    challenge.remaining.some((value) => value < (assessment.minimum as number)) ||
    !Number.isFinite(at) || at > now.getTime() || now.getTime() - at > 10 * 60_000
  ) throw new Error("A current reassignment assessment is required");
  const previous = activeAssignment(record, challenge.key);
  if (!previous?.prAction || !previous.pullRequest || !previous.worker.sessionRef) {
    throw new Error("The stopped repair changed");
  }
  const source = sources.snapshot ?? githubTransferSource(
    pickup,
    options,
    undefined,
    () => Promise.resolve({ contributors: challenge.contributors, reviewer: "Astra" }),
  );
  const snapshot = await source.snapshot(previous, "any-order");
  if (
    !validSnapshot(snapshot, previous) || snapshot.branchHead !== challenge.target.checkout.head ||
    snapshot.worktreeDigest !== challenge.target.checkout.digest ||
    snapshot.baseCommit !== challenge.target.tip || snapshot.reviewer !== "Astra" ||
    [...snapshot.contributors].sort().join("\0") !== challenge.contributors.join("\0")
  ) throw new Error("The stopped checkout or review evidence changed");
  const handoffId = crypto.randomUUID(), transferId = crypto.randomUUID();
  const intent: TransferIntent = {
    id: transferId,
    assignment: previous.key,
    previousHandoffId: previous.handoffs.at(-1)!.id,
    nextHandoffId: handoffId,
    previousSession: previous.worker.sessionRef,
    originalModel: "gpt-6-luna",
    previousLabel: "Luna",
    workerLabel: "Terra",
    repairReassignment: challenge.request,
    worktree: snapshot.worktree,
    pullRequest: previous.pullRequest.number,
    branchHead: snapshot.branchHead,
    localBranch: snapshot.localBranch,
    baseCommit: snapshot.baseCommit,
    worktreeDigest: snapshot.worktreeDigest,
    findingsDigest: snapshot.findingsDigest,
    checksDigest: snapshot.checksDigest,
    evidenceForm: "any-order",
    pullRequestDigest: snapshot.metadataDigest,
    reviewer: "Astra",
    metadataDigest: snapshot.metadataDigest,
    capacitySourceRef: `repair-reassignment:${challenge.digest}`,
    capacityObservedAt: now.toISOString(),
    capacityValidUntil: new Date(now.getTime() + 60_000).toISOString(),
    status: "intended",
    recordedAt: now.toISOString(),
  };
  const request: HandoffRequest = {
    repository: previous.repository,
    number: previous.number,
    targetKind: "pr",
    skill: "fix-pr",
    pullRequest: { number: previous.pullRequest.number },
    worker: { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh" },
    prAction: {
      ...previous.prAction,
      launchConsumed: undefined,
      baseTip: snapshot.baseCommit,
      worktreeDigest: snapshot.worktreeDigest,
      reviewerTool: "codex",
      promptDigest: await digest(transferPrompt(previous, handoffId, true)),
    },
    allowanceReservation: {
      allowances: ["codex"],
      minimums: { codex: assessment.minimum },
      reservedAt: now.toISOString(),
    },
    selectionReason: "Operator requested Terra xhigh with independent Astra review",
  };
  await recordTransferIntent(runId, request, intent, options, async () => {
    const refreshed = await challengeRepairReassignment(runId, options, sources);
    if (refreshed.digest !== challenge.digest) throw new Error("Reassignment evidence changed");
    const current = await source.snapshot(previous, "any-order");
    if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
      throw new Error("Repair evidence changed");
    }
  });
  await verifyReassignmentIntent(
    runId,
    transferId,
    () => checkPreparedRepairReassignment(runId, transferId, pickup, options, sources),
    options,
  );
  return { transferId, handoffId, model: "Terra" as const };
}

/** Recheck the original human request, prior owner, checkout and combined Codex capacity. */
export async function checkPreparedRepairReassignment(
  runId: string,
  transferId: string,
  pickup: PickupSource,
  options: DirectorOptions = {},
  sources: ReassignmentSources & { snapshot?: TransferSource } = {},
  allowBaseAdvance = false,
): Promise<{ baseTip?: string }> {
  const { identity, record } = await requireOwnedRun(runId, options);
  const intent = record.transferIntents?.find((item) => item.id === transferId);
  const current = intent && activeAssignment(record, intent.assignment);
  const previous = intent &&
    record.assignments.find((item) =>
      item.key.toLowerCase() === intent.assignment.toLowerCase() && item.status === "released" &&
      item.handoffs.at(-1)?.id === intent.previousHandoffId &&
      item.worker.sessionRef === intent.previousSession
    );
  const request = intent?.repairReassignment;
  if (
    record.scope.kind !== "prs" ||
    !intent || !["intended", "verified", "launching"].includes(intent.status) || !request ||
    !previous || !current || current.status !== "intended" ||
    intent.previousLabel !== "Luna" || intent.originalModel !== "gpt-6-luna" ||
    intent.workerLabel !== "Terra" || intent.reviewer.toLowerCase() !== "astra" ||
    current.handoffs.at(-1)?.id !== intent.nextHandoffId ||
    current.worker.tool !== "codex" || current.worker.model !== "gpt-6.1-terra" ||
    current.worker.effort !== "xhigh" || previous.worker.tool !== "codex" ||
    previous.worker.model !== "gpt-6-luna" || current.prAction?.action !== "repair-base" ||
    current.prAction.linkedIssues !== undefined || previous.prAction?.linkedIssues !== undefined ||
    current.prAction.reviewer.toLowerCase() !== "astra" ||
    current.prAction.reviewerTool !== "codex" ||
    current.targetKind !== "pr" || current.skill !== "fix-pr" ||
    current.pullRequest?.number !== intent.pullRequest ||
    (current.pullRequest?.baseTip !== undefined &&
      current.pullRequest.baseTip !== current.prAction.baseTip) ||
    (current.pullRequest?.baseBranch !== undefined &&
      current.pullRequest.baseBranch !== current.prAction.baseBranch) ||
    previous.pullRequest?.number !== intent.pullRequest ||
    previous.prAction?.action !== "repair-base" ||
    current.prAction.head !== previous.prAction.head ||
    current.prAction.baseBranch !== previous.prAction.baseBranch ||
    current.prAction.baseTip !== transferBase(intent) ||
    current.prAction.worktreeDigest !== intent.worktreeDigest ||
    previous.worktreeDigest !== intent.worktreeDigest ||
    current.worktree !== intent.worktree || previous.worktree !== intent.worktree ||
    consumedCheckouts(record, current, "any").length !== 1 ||
    !restrictionAllows(record.scope, "Terra")
  ) throw new Error("The reserved repair reassignment is no longer current");
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const codexHome = env("CODEX_HOME") ?? (env("HOME") ? `${env("HOME")}/.codex` : "");
  if (
    !codexHome ||
    !(await (sources.efforts ?? (() => codexEfforts("gpt-6.1-terra", codexHome)))()).includes(
      "xhigh",
    )
  ) {
    throw new Error("Terra xhigh is not supported by this installation");
  }
  const origin = [record.coordinator, ...record.previousCoordinators].filter((item) =>
    item.sessionId === request.sessionId
  );
  if (!origin.length || new Set(origin.map((item) => item.tool ?? "codex")).size !== 1) {
    throw new Error("The requesting coordinator is unverified");
  }
  const readMessages = sources.messages ?? (() =>
    readHumanMessages({
      tool: origin[0].tool ?? "codex",
      sessionId: origin[0].sessionId,
    }, options));
  const messages = await readMessages();
  const matches = messages.filter((item) => item.messageId === request.messageId);
  const resume = (message: HumanMessage) => {
    const call = skillCallIn(message);
    if (!call) return false;
    const director = call.name === "director" ||
      (call.name === "webjam-tasks:director" && call.text.trimStart().startsWith("/"));
    return director && namesResume(call, runId, true);
  };
  const position = messages.findIndex((item) => item.messageId === request.messageId);
  if (
    matches.length !== 1 || await requestDigest(matches[0]) !== request.digest
  ) throw new Error("The operator request changed or was superseded");
  const later = messages.slice(position + 1).map((message) => ({
    sessionId: request.sessionId,
    message,
  }));
  const inspected = new Set([request.sessionId]);
  for (const coordinator of [record.coordinator, ...record.previousCoordinators]) {
    if (inspected.has(coordinator.sessionId)) continue;
    inspected.add(coordinator.sessionId);
    const observed = await readHumanMessages({
      tool: coordinator.tool ?? "codex",
      sessionId: coordinator.sessionId,
    }, options);
    later.push(
      ...observed.filter((message) =>
        Date.parse(message.timestamp) >= Date.parse(matches[0].timestamp)
      )
        .map((message) => ({ sessionId: coordinator.sessionId, message })),
    );
  }
  const directions = later.filter(({ message }) => !resume(message)).sort((a, b) =>
    Date.parse(a.message.timestamp) - Date.parse(b.message.timestamp)
  );
  const newest = directions.at(-1);
  if (
    newest && new Set(
        directions.filter((entry) =>
          Date.parse(entry.message.timestamp) === Date.parse(newest.message.timestamp)
        ).map((entry) => entry.sessionId),
      ).size > 1
  ) {
    throw new Error("Later operator messages are ambiguous");
  }
  const renewed = newest && newest.sessionId === identity.sessionId &&
      reassignmentRequest(newest.message)?.reference
    ? newest.message
    : undefined;
  if (newest && !renewed) {
    throw new Error("A later operator message must be reconciled before reassignment");
  }
  const direction = renewed ?? matches[0];
  const eligible = await eligibleRepairs(runId, record, options, sources, direction, previous);
  const chosen = requestedRepairReassignment(
    direction,
    eligible.map(({ assignment }) => ({
      repository: assignment.repository,
      number: assignment.pullRequest!.number,
      key: assignment.key,
    })),
  );
  if (!chosen || chosen.key.toLowerCase() !== intent.assignment.toLowerCase()) {
    throw new Error("The operator request no longer identifies exactly one eligible repair");
  }
  const contributors = eligible.find(({ assignment }) => assignment === previous)!.contributors;
  const source = sources.snapshot ?? githubTransferSource(
    pickup,
    options,
    undefined,
    () => Promise.resolve({ contributors, reviewer: "Astra" }),
  );
  const fingerprint = sources.fingerprint ?? worktreeFingerprint;
  const workerStopped = sources.workerStopped ??
    ((worker: Assignment) => verifyStoppedWorker(worker, options, true));
  const snapshot = await source.snapshot(previous, intent.evidenceForm);
  if (
    !validSnapshot(snapshot, previous) || snapshot.branchHead !== intent.branchHead ||
    snapshot.localBranch !== intent.localBranch ||
    snapshot.worktreeDigest !== intent.worktreeDigest ||
    snapshot.findingsDigest !== intent.findingsDigest ||
    snapshot.checksDigest !== intent.checksDigest ||
    snapshot.metadataDigest !== intent.pullRequestDigest ||
    snapshot.reviewer !== "Astra" ||
    [...snapshot.contributors].sort().join("\0") !== contributors.join("\0") ||
    await fingerprint(intent.worktree) !== intent.worktreeDigest || !await workerStopped(previous)
  ) throw new Error("The stopped worker or repair checkout changed");
  let baseTip: string | undefined;
  if (snapshot.baseCommit !== transferBase(intent)) {
    if (!allowBaseAdvance) {
      throw new Error("The reassignment base advanced; reconcile it before launch");
    }
    const prs = sources.pullRequests ?? githubPullRequests();
    if (!prs.compare) throw new Error("Base ancestry evidence is unavailable");
    compareBaseToTip(
      await prs.compare(previous.repository, transferBase(intent), snapshot.baseCommit),
      transferBase(intent),
      snapshot.baseCommit,
    );
    const [tip, again] = await Promise.all([
      prs.baseTip(previous.repository, current.prAction.baseBranch),
      source.snapshot(previous, intent.evidenceForm),
    ]);
    if (
      tip !== snapshot.baseCommit || JSON.stringify(again) !== JSON.stringify(snapshot) ||
      await fingerprint(intent.worktree) !== intent.worktreeDigest || !await workerStopped(previous)
    ) {
      throw new Error("The repair evidence changed during base reconciliation");
    }
    baseTip = tip;
  }
  for (const entry of await listRuns(options)) {
    if (!("record" in entry)) throw new Error("Repair ownership is unreadable");
    if (
      entry.record.assignments.some((item) =>
        ACTIVE_STATUSES.includes(item.status) &&
        !(entry.runId === runId && item.key.toLowerCase() === intent.assignment.toLowerCase()) &&
        (item.worktree === intent.worktree ||
          item.repository.toLowerCase() === previous.repository.toLowerCase() &&
            item.pullRequest?.number === intent.pullRequest)
      ) || entry.record.repairCheckouts?.some((claim) =>
        !["consumed", "cancelled"].includes(claim.status) &&
        (claim.path === intent.worktree ||
          claim.repository.toLowerCase() === previous.repository.toLowerCase() &&
            claim.number === intent.pullRequest)
      )
    ) throw new Error("Another assignment owns this repair");
  }
  const minimum = current.handoffs.at(-1)?.allowanceReservation?.minimums?.codex;
  const [balance, operator] = await Promise.all([
    (sources.codex ?? (() => readCodexBalances(options)))(),
    sources.codex ? Promise.resolve(undefined) : inspectOperatorCapacity(runId, "codex", options),
  ]);
  if (
    typeof minimum !== "number" || !Number.isFinite(minimum) || minimum <= 0 || minimum > 1 ||
    balance.status !== "available" || !balance.remaining.length ||
    balance.remaining.some((value) => !Number.isFinite(value) || value < minimum || value > 1) ||
    operator?.status === "exhausted" || operator?.invalid
  ) throw new Error("Current Codex capacity cannot cover the repair and review");
  return baseTip ? { baseTip } : {};
}

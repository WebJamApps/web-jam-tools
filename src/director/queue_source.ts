/** Live queue reads; unavailable ownership or review facts remain unknown. */
import { gitLine, gitText } from "./git_output.ts";
import { join } from "@std/path";
import {
  type Assignment,
  assignmentAllowances,
  hasBlockingQuestion,
  hasPendingWriteForPr,
  isActive,
  workerRestriction,
} from "./record.ts";
import { BranchCheckError, isBranchName, ReportedBaseRefreshError } from "./branch_target.ts";
import { ConfirmedSource } from "./confirmed_source.ts";
import { consumedCheckouts } from "./consumed_checkout.ts";
import { openPrHistory } from "./pr_history.ts";
import { issueKey, parseIssueRef } from "./discovery.ts";
import {
  matchesLink,
  savedLink,
  savedLinksFor,
  stillSelected,
  verifyIssueLink,
} from "./issue_pr_links.ts";
import type { QueueSource } from "./queue_run.ts";
import { githubPullRequests } from "./pull_requests.ts";
import { compareReadings, readPullRequest, withSourceBranch } from "./pr_reading.ts";
import type { PullRequestSource } from "./pull_request_refresh.ts";
import type { DirectorOptions } from "./run.ts";
import { directorStateDir, listRuns, readRun, runPaths } from "./store.ts";
import { claimForBranch, readStandaloneClaim } from "../work-issue/claims.ts";
import { dependentDeliveryVerified } from "../work-issue/dependent_guard.ts";
import { githubQueueFacts } from "./queue_github.ts";
import { localRecoverySource } from "./recovery_source.ts";
import type { RecoverySources } from "./recovery.ts";
import { smallFixWorkers } from "./small_fix_assessment.ts";
import { readCodexIdentity } from "../shared/codex_running_model.ts";
import { matchesPrCheckpoint, verifyRepairCheckout } from "./repair_checkout.ts";
import { agyCheckoutIdle } from "./terminal_capacity.ts";
import { type PrAttributionSource, releasedDraftCheckout } from "./pr_attribution.ts";
import { type DraftAuthorProof, verifyDraftAuthor } from "./draft_author.ts";
import {
  DRAFT_HELD,
  type DraftHandover,
  handoverFor,
  NOT_JUDGED,
  repairsUnderWay,
  verifyDraftHandover,
  WORKER_DRAFT,
} from "./draft_handover.ts";
import { DraftHold } from "./draft_publication.ts";
import { worktreeFingerprint } from "./progress.ts";
import { independentFindings } from "./independent_findings.ts";
import { checkoutIdle } from "./checkout_publication.ts";

export interface StoppedCheckoutProof {
  path: string;
  head: string;
  digest: string;
  continuationId?: string;
}

class CheckoutHold extends Error {}

// A missing path supplies no exemption. The live Git listing still holds any
// registered checkout without a matching proof, including a prunable entry.
async function presentPath(path: string, realPath: typeof Deno.realPath) {
  try {
    return await realPath(path);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    try {
      await Deno.lstat(path);
    } catch (statError) {
      if (statError instanceof Deno.errors.NotFound) return undefined;
      throw statError;
    }
    throw new CheckoutHold("The checkout path is dangling or changed");
  }
}

function unattributedPatch(name: string) {
  return /\.patch$/i.test(name) && !/^fix-pr-[1-9]\d*(?:-[^/]+)?\.patch$/i.test(name);
}

async function verifyStoppedCheckout(
  path: string,
  expectedDigest: string,
  options: DirectorOptions,
): Promise<string> {
  if (!await agyCheckoutIdle(path, undefined, options) || !await checkoutIdle(path)) {
    throw new CheckoutHold("A worker may still be editing the checkout");
  }
  if (await worktreeFingerprint(path) !== expectedDigest) {
    throw new CheckoutHold("The saved checkout changed");
  }
  const result = await new Deno.Command("git", {
    args: ["rev-parse", "--verify", "HEAD^{commit}"],
    cwd: path,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success) throw new CheckoutHold("The checkout head is unreadable");
  return gitLine(gitText(result.stdout));
}

export function githubQueueSource(
  runId: string,
  options: DirectorOptions = {},
  pullRequests: PullRequestSource = githubPullRequests(),
  inspectWorker: NonNullable<RecoverySources["inspect"]> = localRecoverySource(options),
  /** Internal handoff reads may inspect their own guarded PR claim; other owners still hold. */
  allowOwnPrClaim = false,
  readFacts: typeof githubQueueFacts = githubQueueFacts,
  realPath: typeof Deno.realPath = Deno.realPath,
  /** Only the reconciliation command may inspect the specified stale created claim. */
  staleCheckoutId?: string,
  stoppedProof?: StoppedCheckoutProof,
  verifyCheckout: typeof verifyRepairCheckout = verifyRepairCheckout,
  attribution?: PrAttributionSource,
  verifyStopped: typeof verifyStoppedCheckout = verifyStoppedCheckout,
): QueueSource {
  return {
    pullRequests,
    issueHistory: () => openPrHistory(),
    async inspect(repository, number, issues, finish) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const [saved, allRuns, pullRequest] = await Promise.all([
          readRun(runId, options),
          listRuns(options),
          pullRequests.read(repository, number),
        ]);
        if (!("record" in saved)) throw new Error("The active run cannot be read");
        if (allRuns.some((item) => "unreadable" in item)) {
          throw new Error("A Director run is unreadable");
        }
        if (
          pullRequest.repository.toLowerCase() !== repository.toLowerCase() ||
          pullRequest.number !== number
        ) {
          throw new Error("Pull request evidence names another target");
        }
        const link = savedLink(saved.record, repository, number);
        if (link && issues === undefined) {
          await verifyIssueLink(saved.record, link, openPrHistory());
        }
        const linkedIssues = new Set((issues ?? link?.issues ?? []).map(issueKey));
        const issueOwners = allRuns.flatMap((item) =>
          "record" in item &&
            item.record.assignments.some((assignment) =>
              assignment.targetKind !== "pr" &&
              isActive(assignment) && linkedIssues.has(assignment.key.toLowerCase()) &&
              (!assignment.pullRequest || assignment.pullRequest.number !== number ||
                assignment.repository.toLowerCase() !== repository.toLowerCase())
            )
            ? [item.runId]
            : []
        );
        const owners = allRuns.flatMap((item) =>
          "record" in item
            ? item.record.assignments.filter((assignment) =>
              isActive(assignment) &&
              assignment.repository.toLowerCase() === repository.toLowerCase() &&
              ((assignment.targetKind === "pr" && assignment.number === number) ||
                assignment.pullRequest?.number === number)
            )
              .map((assignment) => ({ runId: item.runId, assignment }))
            : []
        );
        const ownClaim = allowOwnPrClaim && owners.length === 1 && owners[0].runId === runId &&
          !!owners[0].assignment.prAction &&
          (owners[0].assignment.targetKind === "pr" || owners[0].assignment.skill === "fix-pr") &&
          ["intended", "dispatched"].includes(owners[0].assignment.status);
        const action = ownClaim ? owners[0].assignment.prAction : undefined;
        // A linked handoff already passed the start gate. Its finishing inspection
        // must survive Josh changing draft state, without granting a new claim.
        const finishingLinked = ownClaim && owners[0].assignment.status === "dispatched" &&
          !!action?.linkedIssues && finish?.key === owners[0].assignment.key &&
          finish.handoffId === owners[0].assignment.handoffs.at(-1)?.id;
        const checkingStoppedRepair = !!stoppedProof && ownClaim &&
          owners[0].assignment.skill === "fix-pr" && owners[0].assignment.status === "dispatched" &&
          !!link && !!issues && !!action && stillSelected(saved.record, link) &&
          matchesLink(saved.record, repository, number, action) &&
          JSON.stringify(issues.map(issueKey).sort()) ===
            JSON.stringify(link.issues.map(issueKey).sort());
        const consumedCheckout = action &&
          consumedCheckouts(saved.record, owners[0].assignment, "transferred").find((claim) =>
            finishingLinked || checkingStoppedRepair || pullRequest.draft === (claim.draft === true)
          );
        let stoppedClaimHead: string | undefined;
        if (stoppedProof) {
          const assignment = ownClaim ? owners[0].assignment : undefined;
          const pending = assignment?.continuation;
          const digestMatches = assignment?.worktreeDigest === stoppedProof.digest ||
            (!!stoppedProof.continuationId && pending?.id === stoppedProof.continuationId &&
              pending.outcome?.status !== "observed");
          if (
            !assignment || assignment.skill !== "fix-pr" || assignment.status !== "dispatched" ||
            !assignment.worker.sessionRef || !consumedCheckout ||
            assignment.worktree !== stoppedProof.path || action?.worktree !== stoppedProof.path ||
            stoppedProof.path !== `/tmp/fix-pr-${number}` || !digestMatches ||
            !/^[0-9a-f]{40}$/i.test(stoppedProof.head) ||
            !/^[0-9a-f]{64}$/i.test(stoppedProof.digest)
          ) {
            throw new Error("The stopped repair checkout proof does not match its owner");
          }
          const worker = await inspectWorker({
            ...assignment,
            worktreeDigest: stoppedProof.digest,
          });
          const readGit = async (args: string[]) => {
            const result = await new Deno.Command("git", {
              args,
              cwd: stoppedProof.path,
              stdin: "null",
              stdout: "piped",
              stderr: "null",
            }).output();
            if (!result.success) throw new Error("The stopped repair checkout cannot be read");
            return gitLine(gitText(result.stdout));
          };
          const [head, branch, digest] = await Promise.all([
            readGit(["rev-parse", "--verify", "HEAD^{commit}"]),
            readGit(["symbolic-ref", "--quiet", "--short", "HEAD"]),
            worktreeFingerprint(stoppedProof.path),
          ]);
          if (
            worker.worker !== "stopped" || worker.worktree !== "unchanged" ||
            head !== stoppedProof.head ||
            branch !== `fix-pr/${number}` || digest !== stoppedProof.digest
          ) {
            throw new Error("The stopped repair checkout changed during queue inspection");
          }
          stoppedClaimHead = head;
        }
        const checkoutClaims = allRuns.flatMap((item) =>
          "record" in item
            ? (item.record.repairCheckouts ?? []).filter((claim) =>
              claim.repository.toLowerCase() === repository.toLowerCase() &&
              claim.number === number &&
              !["consumed", "cancelled"].includes(claim.status)
            ).map((claim) => ({ runId: item.runId, claim }))
            : []
        );
        const checkout = checkoutClaims.length === 1 ? checkoutClaims[0] : undefined;
        // The first read may leave out the source branch. The last check below then has to confirm it.
        const mayBeSource = (claim: { headBranch?: string; sourceUnknown?: true }) =>
          !claim.sourceUnknown && (!isBranchName(pullRequest.headBranch) ||
            new ConfirmedSource(claim.headBranch).confirms(pullRequest.headBranch));
        const ownCheckout = allowOwnPrClaim && !owners.length && checkout?.runId === runId &&
          checkout.claim.status === "created" && checkout.claim.head === pullRequest.head &&
          mayBeSource(checkout.claim) &&
          pullRequest.draft === (checkout.claim.draft === true) &&
          checkout.claim.baseBranch === pullRequest.baseBranch;
        const ownReservation = allowOwnPrClaim && !owners.length && checkout?.runId === runId &&
          ["reserved", "fetching"].includes(checkout.claim.status) &&
          mayBeSource(checkout.claim) &&
          pullRequest.draft === (checkout.claim.draft === true) &&
          checkout.claim.head === pullRequest.head &&
          checkout.claim.baseBranch === pullRequest.baseBranch;
        let ownCreating = false;
        if (
          allowOwnPrClaim && !owners.length && checkout?.runId === runId &&
          checkout.claim.status === "creating" && checkout.claim.head === pullRequest.head &&
          mayBeSource(checkout.claim) &&
          pullRequest.draft === (checkout.claim.draft === true) &&
          checkout.claim.baseBranch === pullRequest.baseBranch
        ) {
          try {
            ownCreating = /^[0-9a-f]{64}$/i.test(
              await verifyCheckout(
                repository,
                number,
                checkout.claim.path,
                checkout.claim.head,
                options,
              ),
            );
          } catch { /* Interrupted or foreign checkouts remain owned. */ }
        }
        let ownStaleCheckout = false;
        let staleCheckoutPath: string | undefined;
        if (
          allowOwnPrClaim && !owners.length && !!staleCheckoutId && checkout?.runId === runId &&
          checkout.claim.id === staleCheckoutId && checkout.claim.head !== pullRequest.head &&
          mayBeSource(checkout.claim) &&
          pullRequest.draft === (checkout.claim.draft === true) &&
          checkout.claim.baseBranch === pullRequest.baseBranch
        ) {
          if (["reserved", "fetching"].includes(checkout.claim.status)) {
            ownStaleCheckout = true;
          } else if (checkout.claim.status === "created" && checkout.claim.digest) {
            try {
              if (
                await verifyCheckout(
                  repository,
                  number,
                  checkout.claim.path,
                  checkout.claim.head,
                  options,
                ) === checkout.claim.digest
              ) {
                ownStaleCheckout = true;
                staleCheckoutPath = checkout.claim.path;
              }
            } catch { /* Changed or unreadable checkouts remain owned. */ }
          } else if (checkout.claim.status === "creating") {
            try {
              if (
                /^[0-9a-f]{64}$/i.test(
                  await verifyCheckout(
                    repository,
                    number,
                    checkout.claim.path,
                    checkout.claim.head,
                    options,
                  ),
                )
              ) {
                ownStaleCheckout = true;
                staleCheckoutPath = checkout.claim.path;
              }
            } catch {
              try {
                await Deno.lstat(checkout.claim.path);
              } catch (error) {
                if (error instanceof Deno.errors.NotFound) ownStaleCheckout = true;
              }
            }
          }
        }
        const owned = issueOwners.length > 0 || owners.length > 0 && !ownClaim ||
          checkoutClaims.length > 0 && !ownCheckout && !ownReservation && !ownCreating &&
            !ownStaleCheckout;
        let stoppedCheckout: string | string[] | undefined;
        let verifiedAuthorHead = false;
        const publications = new Map<Assignment, { author: string; digest: string }>();
        let publicationHold: string | undefined;
        const inspectFormer = async (a: Assignment) => {
          const observed = await inspectWorker(a);
          if (observed.publication) publications.set(a, observed.publication);
          if (
            a.worker.tool === "agy" && a.status === "completed" &&
            (observed.worker !== "stopped" || (observed.worktree !== "unchanged" &&
              (a.skill === "work-issue" || a.pullRequest?.verifiedHead === pullRequest.head)))
          ) {
            publicationHold = observed.worker === "unknown"
              ? "Recheck the saved Antigravity turn, transcript and hook log before handoff"
              : observed.worker === "running"
              ? "Recheck when the Antigravity conversation and checkout are idle"
              : "Reconcile the changed Antigravity checkout before handoff";
          }
          return observed;
        };
        const completedAuthors = allRuns.flatMap((item) =>
          "record" in item
            ? item.record.assignments.filter((assignment) =>
              assignment.status === "completed" && assignment.skill === "work-issue" &&
              assignment.repository.toLowerCase() === repository.toLowerCase() &&
              assignment.pullRequest?.number === number && !!assignment.worktree &&
              !!assignment.worktreeDigest &&
              assignment.endedReason === "Verified worker pull request is ready for review"
            )
            : []
        );
        if (pullRequest.draft && !owned && completedAuthors.length === 1) {
          const former = completedAuthors[0];
          try {
            const observed = await inspectFormer(former);
            if (observed.worker === "stopped" && observed.worktree === "unchanged") {
              stoppedCheckout = await realPath(former.worktree!);
              verifiedAuthorHead = former.pullRequest?.verifiedHead === pullRequest.head;
            }
          } catch { /* Unverifiable checkouts remain owned. */ }
        } else if (
          pullRequest.draft && completedAuthors.length > 1 &&
          completedAuthors.some((a) => a.worker.tool === "agy")
        ) {
          publicationHold = "Resolve the competing publication records before handoff";
        }
        let stoppedRepairCheckout: string | undefined;
        let verifiedRepairHead = false;
        const completedRepairs = allRuns.flatMap((item) =>
          "record" in item
            ? item.record.assignments.filter((assignment) =>
              ["completed", "failed"].includes(assignment.status) &&
              assignment.skill === "fix-pr" &&
              assignment.repository.toLowerCase() === repository.toLowerCase() &&
              assignment.pullRequest?.number === number && !!assignment.worktree &&
              !!assignment.worktreeDigest &&
              ["Verified PR action result", "Verified repair checks failed"].includes(
                assignment.endedReason ?? "",
              )
            )
            : []
        );
        const releasedUnused = allRuns.flatMap((item) =>
          "record" in item
            ? (item.record.repairCheckouts ?? []).filter((claim) =>
              claim.repository.toLowerCase() === repository.toLowerCase() &&
              claim.number === number && !!claim.digest &&
              ((claim.status === "cancelled" &&
                (claim.release?.reason === "source-head-changed" ||
                  claim.release?.reason === "repair-obsolete")) ||
                (claim.status === "consumed" &&
                  item.record.prRecoveryDecisions?.some((decision) =>
                    decision.decision === "unused-repair-released" &&
                    decision.repository.toLowerCase() === repository.toLowerCase() &&
                    decision.number === number && decision.head === claim.head &&
                    decision.baseBranch === claim.baseBranch &&
                    decision.baseTip === claim.baseTip
                  )))
            )
            : []
        );
        if (pullRequest.draft && !owned && (completedRepairs.length || releasedUnused.length)) {
          const paths = new Set<string>();
          for (const former of completedRepairs) {
            try {
              const observed = await inspectFormer(former);
              if (observed.worker === "stopped" && observed.worktree === "unchanged") {
                paths.add(await realPath(former.worktree!));
                if (former.pullRequest?.verifiedHead === pullRequest.head) {
                  verifiedRepairHead = true;
                }
              }
            } catch { /* Unverifiable checkouts remain owned. */ }
          }
          for (const unused of releasedUnused) {
            try {
              const digest = await verifyCheckout(
                repository,
                number,
                unused.path,
                unused.head,
                options,
              );
              if (digest === unused.digest) {
                paths.add(await realPath(unused.path));
              }
            } catch { /* Modified or absent preserved checkouts are not exempted. */ }
          }
          if (paths.size === 1) stoppedRepairCheckout = [...paths][0];
          else verifiedRepairHead = false;
        }
        // Publication evidence is valid only after every run's competing ownership and pending
        // writes have been checked. A preserved checkout alone is never a release receipt.
        const settledCheckouts: Array<StoppedCheckoutProof & { unused?: true }> = [];
        const observedPaths = new Map<string, string | undefined>();
        let settlementHold: string | undefined;
        if (
          !pullRequest.draft && !owned &&
          (completedAuthors.length || completedRepairs.length || releasedUnused.length)
        ) {
          try {
            for (const item of allRuns) {
              if (!("record" in item)) throw new CheckoutHold("A Director run is unreadable");
              if (hasPendingWriteForPr(item.record, repository, number, pullRequest.head)) {
                throw new CheckoutHold("A pending PR write requires reconciliation");
              }
              const ids = (item.record.repairCheckouts ?? []).filter((claim) =>
                claim.repository.toLowerCase() === repository.toLowerCase() &&
                claim.number === number
              ).map((claim) => claim.id);
              ids.push(
                ...item.record.assignments.filter((assignment) =>
                  assignment.repository.toLowerCase() === repository.toLowerCase() &&
                  (assignment.number === number && assignment.targetKind === "pr" ||
                    assignment.pullRequest?.number === number)
                ).flatMap((assignment) => assignment.handoffs.map((handoff) => handoff.id)),
              );
              try {
                for await (
                  const entry of Deno.readDir(
                    join(runPaths(item.runId, options).dir, "checkpoints"),
                  )
                ) {
                  if (
                    ids.some((id) => matchesPrCheckpoint(entry.name, id, repository, number)) ||
                    matchesPrCheckpoint(entry.name, "", repository, number) ||
                    unattributedPatch(entry.name)
                  ) {
                    throw new CheckoutHold(
                      "A separate checkpoint or patch requires reconciliation",
                    );
                  }
                }
              } catch (error) {
                if (!(error instanceof Deno.errors.NotFound)) throw error;
              }
            }
            // A repair path can outlive several workers and unused reservations.
            // Match its current contents rather than selecting by run order.
            const groups = new Map<string, {
              workers: typeof completedRepairs;
              claims: typeof releasedUnused;
            }>();
            const group = async (path: string) => {
              if (!observedPaths.has(path)) {
                observedPaths.set(path, await presentPath(path, realPath));
              }
              const canonical = observedPaths.get(path);
              if (!canonical) return;
              if (!groups.has(canonical)) groups.set(canonical, { workers: [], claims: [] });
              return groups.get(canonical);
            };
            for (const worker of [...completedAuthors, ...completedRepairs]) {
              (await group(worker.worktree!))?.workers.push(worker);
            }
            for (const claim of releasedUnused) {
              (await group(claim.path))?.claims.push(claim);
            }
            for (const [path, { workers, claims }] of groups) {
              const matches = [];
              for (const worker of workers) {
                const observed = await inspectFormer(worker);
                // A stale digest does not prove the previous worker has stopped.
                if (observed.worker !== "stopped") {
                  throw new CheckoutHold(
                    observed.worker === "running"
                      ? "A worker is still editing the checkout"
                      : "A worker has not been verified stopped",
                  );
                }
                if (observed.worktree === "changed") continue;
                if (observed.worktree !== "unchanged") {
                  throw new CheckoutHold("The checkout has not been verified unchanged");
                }
                matches.push(worker);
              }
              if (matches.length > 1) throw new CheckoutHold("Checkout ownership is ambiguous");
              const owner = matches[0];
              // Always require publication evidence for a worker's checkout, even
              // if an older unused reservation recorded the same commit.
              let digest = owner?.worktreeDigest;
              let unusedHead: string | undefined;
              if (!owner) {
                for (const claim of claims) {
                  const verified = await verifyCheckout(
                    repository,
                    number,
                    claim.path,
                    claim.head,
                    options,
                  )
                    .catch(() => undefined);
                  if (!verified || verified !== claim.digest) continue;
                  if (digest && (digest !== verified || unusedHead !== claim.head)) {
                    throw new CheckoutHold("Checkout evidence conflicts");
                  }
                  digest = verified;
                  unusedHead = claim.head;
                }
              }
              if (!digest) throw new CheckoutHold("The saved checkout changed");
              const head = await verifyStopped(path, digest, options);
              if (!/^[0-9a-f]{40}$/i.test(head) || (unusedHead && head !== unusedHead)) {
                throw new CheckoutHold("The saved checkout head changed");
              }
              settledCheckouts.push({
                path,
                head,
                digest,
                ...(unusedHead ? { unused: true as const } : {}),
              });
              if (owner?.skill === "work-issue") stoppedCheckout = path;
              else stoppedRepairCheckout = path;
            }
          } catch (error) {
            settledCheckouts.length = 0;
            settlementHold = error instanceof CheckoutHold
              ? error.message
              : "Checkout evidence is unreadable";
          }
        }
        let resumeAuthor = false;
        if (
          pullRequest.draft && owners.length === 1 && owners[0].runId === runId &&
          owners[0].assignment.skill === "work-issue"
        ) {
          const assignment = owners[0].assignment;
          const blocked = workerRestriction(assignment) ||
            hasBlockingQuestion(saved.record, assignment.key, assignmentAllowances(assignment)) ||
            saved.record.usageLimits?.some((limit) =>
              !limit.resolvedAt && limit.assignment.toLowerCase() === assignment.key.toLowerCase()
            ) ||
            saved.record.recoveryHolds?.some((key) =>
              key.toLowerCase() === assignment.key.toLowerCase()
            ) ||
            saved.record.recoveryPending !== undefined;
          if (!blocked && assignment.worktree) {
            try {
              const evidence = await inspectWorker(assignment);
              resumeAuthor = evidence.worker === "stopped" && evidence.worktree === "unchanged";
              if (resumeAuthor && assignment.worker.tool === "codex") {
                const env = options.env ?? ((name: string) => Deno.env.get(name));
                const session = await readCodexIdentity({
                  ...options,
                  env: (name) =>
                    name === "CODEX_THREAD_ID" ? assignment.worker.sessionRef : env(name),
                });
                const source = session.sessionMeta.source as {
                  subagent?: { thread_spawn?: { parent_thread_id?: unknown } };
                } | undefined;
                // A CLI worker was just verified as stopped, and it has no parent to resume it.
                resumeAuthor = session.model === assignment.worker.model &&
                  (session.sessionMeta.source === "exec" ||
                    source?.subagent?.thread_spawn?.parent_thread_id ===
                      saved.record.coordinator.sessionId);
              }
            } catch { /* Unreadable worker evidence remains owned. */ }
          }
        }
        const baseTip = pullRequest.state === "open"
          ? await pullRequests.baseTip(repository, pullRequest.baseBranch)
          : undefined;
        const reconcilingBase = ownCheckout && checkout!.claim.id === staleCheckoutId;
        if (
          (ownCheckout || ownReservation || ownCreating) && baseTip !== checkout!.claim.baseTip &&
          !reconcilingBase
        ) {
          throw new BranchCheckError("repairCheckoutBaseChanged");
        }
        if (
          link && issues === undefined && (pullRequest.state !== "open" ||
            (reconcilingBase
              ? link.unverified ||
                savedLinksFor(saved.record, repository, number).length !== 1 ||
                !matchesLink(saved.record, repository, number, {
                  head: pullRequest.head,
                  headBranch: pullRequest.headBranch,
                  baseBranch: pullRequest.baseBranch,
                  baseTip: link.baseTip,
                })
              : !matchesLink(saved.record, repository, number, {
                ...pullRequest,
                baseTip: baseTip ?? "",
              })) ||
            pullRequest.draft !== link.draft ||
            pullRequest.headRepository?.toLowerCase() !== link.headRepository?.toLowerCase())
        ) {
          throw new Error("The linked PR changed. Refresh the review queue");
        }
        // A repair may supersede the head, but the original checkout must still be at
        // the released revision. The receipt can only exempt that checkout.
        const historical = allRuns.flatMap((item) =>
          "record" in item
            ? (item.record.repairCheckouts ?? []).filter((claim) =>
              claim.draftAuthor &&
              item.record.assignments.some((a) =>
                completedRepairs.includes(a) &&
                a.pullRequest?.verifiedHead === pullRequest.head &&
                consumedCheckouts(item.record, a).includes(claim)
              )
            )
            : []
        );
        const prior = consumedCheckout?.draftAuthor
          ? consumedCheckout
          : verifiedRepairHead && historical.length === 1
          ? historical[0]
          : undefined;
        if (!owned && pullRequest.draft && verifiedRepairHead && historical.length > 1) {
          throw new Error("Ambiguous standalone draft author history");
        }
        let standaloneAuthor: DraftAuthorProof | undefined;
        let held = completedAuthors.length || completedRepairs.length ? WORKER_DRAFT : NOT_JUDGED;
        const retained = prior?.draftAuthor;
        // Josh's word needs no release, but it holds only while nothing unpublished is found.
        const checkHandover = async (handover: DraftHandover) => {
          const { proof, checkouts } = await verifyDraftHandover(
            pullRequest,
            handover,
            saved.record.coordinator,
            options,
            repairsUnderWay(saved.record, pullRequest),
          );
          stoppedCheckout = checkouts;
          return proof;
        };
        const handover = !retained && !owned && pullRequest.draft && !verifiedAuthorHead &&
            !verifiedRepairHead
          ? handoverFor(saved.record, pullRequest, issues)
          : undefined;
        const recheck = async () => {
          if (!retained) return;
          if (prior?.headBranch !== pullRequest.headBranch) throw new Error("Draft branch changed");
          if (retained.handover) return await checkHandover(retained.handover);
          const live = await verifyDraftAuthor(
            { ...pullRequest, head: retained.head },
            retained.author,
            options,
          );
          if (live.checkout !== retained.checkout || live.digest !== retained.digest) {
            throw new Error("The original standalone author checkout changed");
          }
          return live;
        };
        if (!owned && pullRequest.draft && retained) {
          try {
            standaloneAuthor = await recheck();
            stoppedCheckout = standaloneAuthor?.checkout ?? stoppedCheckout;
          } catch (error) {
            if (!retained.handover || !(error instanceof DraftHold)) throw error;
            held = error.message;
          }
        } else if (handover) {
          try {
            standaloneAuthor = await checkHandover(handover);
          } catch (error) {
            if (!(error instanceof DraftHold)) throw error;
            held = error.message;
          }
        } else if (
          !retained && !owned && pullRequest.draft && baseTip && !completedAuthors.length &&
          !completedRepairs.length &&
          Array.isArray(saved.record.prAttributions) && saved.record.prAttributions.some((entry) =>
            entry?.key === repository.toLowerCase() + "#" + number
          )
        ) {
          try {
            standaloneAuthor = await releasedDraftCheckout(
              runId,
              pullRequest,
              baseTip,
              options,
              attribution,
              issues,
            );
            stoppedCheckout = standaloneAuthor?.checkout;
          } catch (error) {
            // A missing, stale or unreadable release keeps the draft held.
            held = error instanceof DraftHold
              ? error.message
              : "the evidence for its release cannot be read";
          }
        }
        const draftVerified = retained?.handover && !owned && !standaloneAuthor
          ? false
          : (!retained && !!standaloneAuthor) || verifiedAuthorHead || verifiedRepairHead ||
            finishingLinked || !!stoppedClaimHead ||
            (ownClaim && owners[0].assignment.skill === "fix-pr" &&
              consumedCheckout?.draft === true);
        let facts: Partial<import("./review_queue.ts").QueueItemEvidence> = {};
        if (
          !owned && pullRequest.state === "open" && (!pullRequest.draft || draftVerified) &&
          pullRequest.headRepository?.toLowerCase() === repository.toLowerCase() && baseTip
        ) {
          try {
            facts = await readFacts(
              pullRequest,
              baseTip,
              saved.record,
              options.env?.("HOME") ?? Deno.env.get("HOME") ?? "",
              undefined,
              stoppedCheckout,
              ownCheckout || ownCreating
                ? checkout!.claim.path
                : ownStaleCheckout
                ? staleCheckoutPath
                : consumedCheckout?.path,
              stoppedRepairCheckout,
              ownStaleCheckout && staleCheckoutPath ? checkout!.claim.head : stoppedClaimHead,
              finishingLinked,
              settledCheckouts,
              undefined,
              publications,
            );
          } catch (error) {
            if (error instanceof ReportedBaseRefreshError && attempt === 0) {
              continue;
            }
            throw error;
          }
        }
        if (facts.review) {
          facts.review = await independentFindings(
            saved.record,
            facts.pullRequest ?? pullRequest,
            facts.review,
            options,
            attribution,
            undefined,
            undefined,
            standaloneAuthor,
          );
        }
        if (facts.review && Array.isArray(saved.record.smallFixAssessments)) {
          const workers = await smallFixWorkers(
            runId,
            { repo: repository, number },
            facts.review,
            options,
          );
          if (workers.length) {
            facts.review = { ...facts.review, onlySmallSuggestions: true };
          }
        }
        if (baseTip) {
          // The detail reads name the source branch even when the first read left it out.
          const known = facts.pullRequest ?? pullRequest;
          const latest = await pullRequests.read(repository, number, known);
          const found = compareReadings(readPullRequest(known), readPullRequest(latest));
          if (found === "changed") {
            throw new BranchCheckError("prRefsChanged");
          }
          if (found === "unreadable") {
            throw new BranchCheckError("prMetadataIncomplete");
          }
          // A claim holds its pull request only while an answer names the source branch it saved.
          const claimed = ownCheckout || ownReservation || ownCreating || ownStaleCheckout
            ? checkout!.claim
            : consumedCheckout;
          const named = known.headBranch ?? latest.headBranch;
          if (!new ConfirmedSource(claimed?.headBranch).confirms(named)) {
            throw new BranchCheckError(
              isBranchName(named) ? "prRefsChanged" : "prMetadataIncomplete",
            );
          }
          facts.pullRequest = withSourceBranch(known, readPullRequest(latest));
          if (await pullRequests.baseTip(repository, pullRequest.baseBranch) !== baseTip) {
            throw new BranchCheckError("prRefsChanged");
          }
          if (found === "base-changed") {
            if (attempt === 0) {
              continue;
            }
            throw new BranchCheckError("prReportedBaseChanged");
          }
        }
        if (
          standaloneAuthor && baseTip &&
          (retained
              ? await recheck()
              : handover
              ? await checkHandover(handover)
              : await releasedDraftCheckout(
                runId,
                pullRequest,
                baseTip,
                options,
                attribution,
                issues,
              ))
              ?.digest !== standaloneAuthor.digest
        ) {
          throw new Error("The standalone draft author changed during queue inspection");
        }
        if (
          owned && !owners.length && checkout?.runId === runId &&
          checkout.claim.status === "created"
        ) {
          for (const a of [...completedAuthors, ...completedRepairs]) {
            if (a.worker.tool === "agy" && a.status === "completed") {
              await inspectFormer(a);
            }
          }
          if (publications.size) {
            publicationHold ??= "Repair checkout reserved. Recheck the reservation before handoff";
          }
        }
        if (
          publications.size && allRuns.some((item) =>
            !("record" in item) ||
            hasPendingWriteForPr(item.record, repository, number, pullRequest.head)
          )
        ) {
          publicationHold = "Reconcile the pending PR write before handoff";
        }
        for (const [worker, proof] of publications) {
          const observed = await inspectWorker(worker);
          if (
            observed.publication?.digest !== proof.digest ||
            observed.publication.author !== proof.author
          ) {
            publicationHold =
              "The completed worker evidence changed. Recheck the original conversation and checkout";
          }
        }
        if (!settlementHold && (observedPaths.size || publications.size)) {
          // Discovery is advisory. Do not publish it even provisionally if a competing
          // coordinator, a writer or the checkout changed while reading GitHub.
          const fresh = await listRuns(options);
          if (JSON.stringify(fresh) !== JSON.stringify(allRuns)) {
            settlementHold = "Director ownership changed during checkout verification";
          } else {
            for (const [original, canonical] of observedPaths) {
              if (
                await presentPath(original, realPath).catch(() =>
                  null
                ) !== canonical
              ) {
                settlementHold = "The checkout path changed during verification";
              }
            }
            for (const { path, head, digest } of settledCheckouts) {
              if (
                await verifyStopped(path, digest, options).catch(() => undefined) !== head
              ) {
                settlementHold = "The worker or checkout changed during verification";
              }
            }
          }
        }
        let dependentCondition: "waiting" | "unknown" | undefined;
        const dependentClaims = new Map<
          string,
          import("../work-issue/claims.ts").StandaloneClaim
        >();
        try {
          for (const key of linkedIssues) {
            const claim = await readStandaloneClaim(directorStateDir(options), parseIssueRef(key));
            if (claim && claim.repository.toLowerCase() === repository.toLowerCase()) {
              dependentClaims.set(claim.issue, claim);
            }
          }
        } catch {
          dependentCondition = "unknown";
        }
        if (pullRequest.headBranch) {
          try {
            const claim = await claimForBranch(
              directorStateDir(options),
              repository,
              pullRequest.headBranch,
            );
            if (claim) dependentClaims.set(claim.issue, claim);
          } catch {
            dependentCondition = "unknown";
          }
        } else {
          try {
            await Deno.lstat(join(directorStateDir(options), "standalone-claims"));
            dependentCondition = "unknown";
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) dependentCondition = "unknown";
          }
        }
        if (dependentCondition !== "unknown") {
          try {
            for (const claim of dependentClaims.values()) {
              if (!await dependentDeliveryVerified(claim, pullRequest)) {
                dependentCondition = "waiting";
              }
            }
          } catch {
            dependentCondition = "unknown";
          }
        }
        return {
          pullRequest,
          ...(publications.size
            ? { publicationDigests: [...publications.values()].map((p) => p.digest).sort() }
            : {}),
          ...(standaloneAuthor ? { draftAuthor: standaloneAuthor } : {}),
          ...(baseTip ? { currentBaseTip: baseTip } : {}),
          ...(linkedIssues.size
            ? {
              ownerRuns: [
                ...new Set([
                  ...issueOwners,
                  ...owners.map((o) => o.runId),
                  ...checkoutClaims.map((o) => o.runId),
                ]),
              ],
            }
            : {}),
          activeAuthor: owned ? true : null,
          repairInProgress: owned ? true : null,
          repairAccess: "unknown" as const,
          ...(resumeAuthor ? { resumeAuthor: true } : {}),
          ...(!owned && pullRequest.draft && !draftVerified ? { obstacle: DRAFT_HELD + held } : {}),
          ...(!owned && pullRequest.headRepository?.toLowerCase() !== repository.toLowerCase()
            ? { obstacle: "Fork ownership or access is unverified" }
            : {}),
          ...facts,
          ...(dependentCondition ? { dependentCondition } : {}),
          ...(publicationHold
            ? {
              activeAuthor: owned ? true : null,
              repairInProgress: owned ? true : null,
              repairAccess: "unknown" as const,
              obstacle: publicationHold,
            }
            : {}),
          ...(settlementHold
            ? { activeAuthor: true, repairInProgress: true, obstacle: settlementHold }
            : {}),
        };
      }
      throw new BranchCheckError("prReportedBaseChanged");
    },
  };
}

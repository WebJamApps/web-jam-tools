/** Guarded setup for an assessed dependent issue. Ordinary setup keeps its existing path. */
import { join } from "@std/path";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { checkIssueEligibility } from "../director/eligibility.ts";
import { hasPostMergeManualStep } from "../director/readiness.ts";
import { activeAssignment, assignmentKey } from "../director/record.ts";
import {
  directorStateDir,
  listRuns,
  ownershipLockPath,
  runPaths,
  withFileLock,
} from "../director/store.ts";
import { matchingPullRequests, openPrHistory } from "../director/pr_history.ts";
import { issueKey, type IssueRef } from "../director/discovery.ts";
import { recordWorkingModel } from "../../scripts/work-issue-setup.ts";
import { consumeAssessment } from "./assessment_store.ts";
import { readStandaloneClaim, recordStandaloneCheckout, reserveStandaloneClaim } from "./claims.ts";
import { createDependentCheckout, verifyDependentDestination } from "./dependent_checkout.ts";
import { availableIndependentReviewer } from "./reviewer.ts";
import { type PrerequisiteEvidence, readPrerequisites } from "./prerequisite.ts";
import { githubPrerequisites } from "./prerequisite_github.ts";
import { verifiedWorkerAuthor } from "../director/repair_worker.ts";
import { type WorkerRef } from "../director/record.ts";

export interface SetupIdentity {
  session: string;
  surface: "codex" | "claude" | "agy";
  author: string;
  label: string;
  model: string;
}

/** Isolated fixtures inject local repositories and simulated GitHub evidence. */
export interface SetupDependencies {
  home?: string;
  stateDir?: string;
  repoDir?: string;
  worktreeRoot?: string;
  fresh?: () => Promise<PrerequisiteEvidence>;
  reviewer?: (workerLabel: string, required?: string) => Promise<string>;
  existingWork?: () => Promise<boolean>;
  recordModel?: () => Promise<unknown>;
  verifyOrigin?: (url: string, repository: string) => boolean;
  verifyDirectorWorker?: (worker: WorkerRef) => Promise<string>;
  runs?: typeof listRuns;
}

/** All untrusted data is read again while the ownership and per-issue locks are held. */
export async function setupAssessedIssue(
  ref: IssueRef,
  repository: string,
  attempt: string,
  identity: SetupIdentity,
  verifyIdentity: () => Promise<SetupIdentity>,
  verifySource: (commit: string, path: string) => Promise<boolean>,
  checkExternal: () => Promise<void>,
  deps: SetupDependencies = {},
): Promise<
  {
    path: string;
    branch: string;
    start: string;
    target: string;
    reviewer: string;
    upstream?: { number: number; title: string };
  }
> {
  const home = deps.home ?? Deno.env.get("HOME");
  if (!home) throw new Error("Home directory unavailable");
  const [owner, repo] = repository.split("/");
  if (owner?.toLowerCase() !== "webjamapps" || !repo || repository.split("/").length !== 2) {
    throw new Error("Target repository is unsupported");
  }
  if (ref.repo.split("/")[0]?.toLowerCase() !== "webjamapps") {
    throw new Error("Issue owner is unsupported");
  }
  const repoDir = deps.repoDir ?? join(home, "WebJamApps", repo);
  const store = deps.stateDir ? { stateDir: deps.stateDir } : {};
  const stateDir = directorStateDir(store);
  const key = issueKey(ref);
  const fresh = deps.fresh ?? (() => readPrerequisites(githubPrerequisites(), ref, repository));
  const reviewerFor = deps.reviewer ?? availableIndependentReviewer;
  const sameIdentity = async () => {
    if (JSON.stringify(await verifyIdentity()) !== JSON.stringify(identity)) {
      throw new Error("The working session or model changed");
    }
  };
  async function checkOwnership(): Promise<{ runId: string; reviewer: string } | undefined> {
    const claim = await readStandaloneClaim(stateDir, ref);
    if (claim) throw new Error("An existing standalone claim needs reconciliation");
    let owner: { runId: string; reviewer: string } | undefined;
    for (const run of await (deps.runs ?? listRuns)(store)) {
      if (!("record" in run)) throw new Error("Director ownership is unreadable");
      const assignment = activeAssignment(run.record, assignmentKey(ref.repo, ref.number));
      if (!assignment) continue;
      const worker = assignment.worker;
      const tool = identity.surface === "claude" ? "claude-code" : identity.surface;
      if (
        owner || run.record.status !== "active" || assignment.skill !== "work-issue" ||
        assignment.status !== "dispatched" ||
        !worker.sessionRef || worker.tool !== tool || worker.model !== identity.model ||
        !identity.session.startsWith(`${identity.surface}:${worker.sessionRef}:`) ||
        !assignment.issueReviewer ||
        await (deps.verifyDirectorWorker ?? verifiedWorkerAuthor)(worker) !== identity.author
      ) throw new Error("A Director assignment already owns this issue");
      owner = { runId: run.runId, reviewer: assignment.issueReviewer };
    }
    return owner;
  }
  async function checkExistingWork() {
    if (deps.existingWork) {
      if (await deps.existingWork()) {
        throw new Error("An open pull request for this issue needs reconciliation");
      }
      return;
    }
    const history = openPrHistory();
    const repos = [...new Set([ref.repo.toLowerCase(), repository.toLowerCase()])];
    for (const name of repos) {
      if (matchingPullRequests(await history.read(name), ref.repo, ref.number).length) {
        throw new Error("An open pull request for this issue needs reconciliation");
      }
    }
  }
  async function checkIssue(evidence: PrerequisiteEvidence) {
    if (
      issueKey(evidence.target.ref) !== key ||
      evidence.repository.toLowerCase() !== repository.toLowerCase()
    ) {
      throw new Error("Assessment target changed");
    }
    const issue = evidence.target;
    if (
      issue.labels.includes("Blocked") ||
      (issue.labels.includes("Josh") && !hasPostMergeManualStep(issue.body))
    ) {
      throw new Error("Issue requires human attention before setup");
    }
    const labels = loadModelLabels();
    const assigned = issue.labels.filter((label) => labels.has(label));
    if (assigned.length !== 1 || assigned[0] !== identity.label) {
      throw new Error("The issue is not assigned exclusively to the working model");
    }
    const eligible = checkIssueEligibility(issue.labels, labels, identity.label, false);
    if (!eligible.eligible) throw new Error(eligible.reason);
    await checkExternal();
    await checkExistingWork();
    await verifyDependentDestination(evidence, repoDir, identity.surface, {
      verifyOrigin: deps.verifyOrigin,
    });
  }
  return await withFileLock(ownershipLockPath(store), async () => {
    await sameIdentity();
    const assigned = await checkOwnership();
    const underRunLock = async () => {
      if (JSON.stringify(await checkOwnership()) !== JSON.stringify(assigned)) {
        throw new Error("Director ownership changed before setup");
      }
      const assignedReviewer = assigned?.reviewer;
      const first = await fresh();
      await checkIssue(first);
      const reviewer = await reviewerFor(identity.label, assignedReviewer);
      if (assignedReviewer && reviewer !== assignedReviewer) {
        throw new Error("The Director's independent reviewer is unavailable");
      }
      return await consumeAssessment(
        home,
        identity.session,
        attempt,
        key,
        fresh,
        verifySource,
        async (current) => {
          await sameIdentity();
          if (JSON.stringify(await checkOwnership()) !== JSON.stringify(assigned)) {
            throw new Error("Director ownership changed before setup");
          }
          await checkIssue(current);
          const recheckedReviewer = await reviewerFor(identity.label, assignedReviewer);
          if (reviewer !== recheckedReviewer) {
            throw new Error("Independent reviewer changed before setup");
          }
          await reserveStandaloneClaim(
            stateDir,
            ref,
            repository,
            identity.session,
            attempt,
            reviewer,
            identity.label,
          );
          if (deps.recordModel) await deps.recordModel();
          else {await recordWorkingModel(
              ref.repo.split("/")[1],
              String(ref.number),
              identity.author,
            );}
          const created = await createDependentCheckout(
            current,
            repoDir,
            deps.worktreeRoot ?? "/tmp/agy-worktrees",
            identity.surface,
            { verifyOrigin: deps.verifyOrigin },
          );
          await recordStandaloneCheckout(stateDir, ref, identity.session, attempt, created);
          return {
            ...created,
            reviewer,
            ...(current.candidate
              ? { upstream: { number: current.candidate.number, title: current.candidate.title } }
              : {}),
          };
        },
      );
    };
    return assigned
      ? await withFileLock(runPaths(assigned.runId, store).lock, underRunLock, store)
      : await underRunLock();
  }, store);
}

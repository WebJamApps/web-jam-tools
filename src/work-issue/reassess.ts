/** Refresh an existing owner's assessment when its exact starting commit is unchanged. */
import { issueKey, type IssueRef } from "../director/discovery.ts";
import { directorStateDir, ownershipLockPath, withFileLock } from "../director/store.ts";
import { checkIssueEligibility } from "../director/eligibility.ts";
import { hasPostMergeManualStep } from "../director/readiness.ts";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { consumeAssessment, readConsumedAssessment } from "./assessment_store.ts";
import { readStandaloneClaim, replaceStandaloneAssessment } from "./claims.ts";
import { guardDependentPublication } from "./dependent_guard.ts";
import { type PrerequisiteEvidence, readPrerequisites } from "./prerequisite.ts";
import { githubPrerequisites } from "./prerequisite_github.ts";
import { type SetupIdentity } from "./standalone_setup.ts";
import { sameChildChanges } from "./dependent_diff.ts";
import { readGitEvidence } from "../director/progress.ts";
import { runGh } from "../backlog-groom/github.ts";
import { type PrerequisitePull } from "./prerequisite.ts";

async function git(checkout: string, args: string[]): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readGitEvidence(checkout, args))
    .trimEnd();
}

/** Merge state alone is insufficient: the merge commit must be in the current target history. */
export async function mergedIntoDev(
  pull: PrerequisitePull,
  dev: string,
  read: typeof runGh = runGh,
  isAncestor: (repo: string, ancestor: string, descendant: string) => Promise<boolean> =
    githubPrerequisites().isAncestor,
): Promise<boolean> {
  const response = await read(["api", `repos/${pull.repository}/pulls/${pull.number}`]);
  if (response.code !== 0) return false;
  try {
    const row = JSON.parse(response.stdout);
    const merge = row.merge_commit_sha;
    if (
      row.number !== pull.number || row.state !== "closed" || row.merged !== true ||
      typeof row.merged_at !== "string" || !/^[0-9a-f]{40}$/.test(merge) ||
      row.user?.login !== pull.owner || row.head?.sha !== pull.head ||
      row.head?.ref !== pull.headBranch ||
      row.head?.repo?.full_name?.toLowerCase() !== pull.repository.toLowerCase() ||
      row.base?.repo?.full_name?.toLowerCase() !== pull.repository.toLowerCase() ||
      row.base?.ref !== "dev"
    ) return false;
    return await isAncestor(pull.repository, merge, dev);
  } catch {
    return false;
  }
}

/** No rebase, merge, retarget, or checkout change is performed here. */
export async function reassessClaim(
  ref: IssueRef,
  repository: string,
  attempt: string,
  identity: SetupIdentity,
  verifyIdentity: () => Promise<SetupIdentity>,
  verifySource: (commit: string, path: string) => Promise<boolean>,
  checkExternal: () => Promise<void>,
  deps: {
    home?: string;
    stateDir?: string;
    fresh?: () => Promise<PrerequisiteEvidence>;
    guard?: typeof guardDependentPublication;
    merged?: (pull: PrerequisitePull, dev: string) => Promise<boolean>;
  } = {},
): Promise<void> {
  const home = deps.home ?? Deno.env.get("HOME");
  if (!home) throw new Error("Home directory unavailable");
  const options = deps.stateDir ? { stateDir: deps.stateDir } : {};
  const state = directorStateDir(options);
  const fresh = deps.fresh ?? (() => readPrerequisites(githubPrerequisites(), ref, repository));
  await withFileLock(ownershipLockPath(options), async () => {
    if (JSON.stringify(await verifyIdentity()) !== JSON.stringify(identity)) {
      throw new Error("The working session or model changed");
    }
    const claim = await readStandaloneClaim(state, ref);
    if (
      !claim || claim.state !== "checkout" || !claim.path || !claim.branch ||
      claim.session !== identity.session || claim.worker !== identity.label ||
      claim.repository.toLowerCase() !== repository.toLowerCase()
    ) throw new Error("The dependent checkout is not owned by this session");
    const previous = await readConsumedAssessment(home, claim.session, claim.attempt);
    await checkExternal();
    await consumeAssessment(
      home,
      identity.session,
      attempt,
      issueKey(ref),
      fresh,
      verifySource,
      async (current) => {
        const labels = loadModelLabels();
        const assigned = current.target.labels.filter((label) => labels.has(label));
        if (
          assigned.length !== 1 || assigned[0] !== identity.label ||
          current.target.labels.includes("Blocked") ||
          (current.target.labels.includes("Josh") &&
            !hasPostMergeManualStep(current.target.body)) ||
          !checkIssueEligibility(current.target.labels, labels, identity.label, false).eligible
        ) throw new Error("Issue eligibility changed");
        const before = previous.evidence.candidate;
        const after = current.candidate;
        const changedPull = before?.number !== after?.number ||
          before?.headBranch !== after?.headBranch ||
          before?.repository.toLowerCase() !== after?.repository.toLowerCase();
        const uniquePulls = new Set(
          previous.evidence.pulls.map((pull) => `${pull.repository.toLowerCase()}#${pull.number}`),
        );
        const finishedParent = Boolean(
          before && !after && uniquePulls.size === 1 &&
            await (deps.merged ?? mergedIntoDev)(before, current.dev),
        );
        if (changedPull && !finishedParent) {
          throw new Error(
            "Starting commit or prerequisite identity changed; preserve work for recovery",
          );
        }
        const oldBase = before?.head ?? previous.evidence.dev;
        const newBase = after?.head ?? current.dev;
        let verifiedChild: string | undefined;
        if (oldBase !== newBase) {
          if (
            !claim.publishedHead || claim.publishedBase !== oldBase ||
            await git(claim.path!, ["symbolic-ref", "--short", "HEAD"]) !== claim.branch ||
            await git(claim.path!, ["status", "--porcelain=v1", "--untracked-files=all"]) !== "" ||
            await git(claim.path!, [
                "ls-remote",
                "--heads",
                "origin",
                `refs/heads/${claim.branch}`,
              ]) !==
              `${claim.publishedHead}\trefs/heads/${claim.branch}`
          ) {
            throw new Error(
              "Starting commit or prerequisite identity changed; preserve work for recovery",
            );
          }
          const head = await git(claim.path!, ["rev-parse", "--verify", "HEAD^{commit}"]);
          if (!await sameChildChanges(claim.path!, oldBase, claim.publishedHead, newBase, head)) {
            throw new Error("The child-only changes do not match the last published work");
          }
          verifiedChild = head;
        }
        if (JSON.stringify(await verifyIdentity()) !== JSON.stringify(identity)) {
          throw new Error("The working session or model changed");
        }
        await checkExternal();
        const checked = await (deps.guard ?? guardDependentPublication)(
          claim.path!,
          claim.branch!,
          after?.headBranch ?? "dev",
          {
            assessmentAttempt: attempt,
            ...(deps.stateDir ? { stateDir: deps.stateDir } : {}),
            home,
          },
        );
        if (!checked) throw new Error("Dependent ownership disappeared");
        if (
          verifiedChild &&
          (await git(claim.path!, ["rev-parse", "--verify", "HEAD^{commit}"]) !== verifiedChild ||
            await git(claim.path!, ["status", "--porcelain=v1", "--untracked-files=all"]) !== "" ||
            await git(claim.path!, [
                "ls-remote",
                "--heads",
                "origin",
                `refs/heads/${claim.branch}`,
              ]) !==
              `${claim.publishedHead}\trefs/heads/${claim.branch}`)
        ) throw new Error("The dependent checkout or published child changed");
        const closed = new Set(
          current.issues.filter((item) => item.state === "closed").map((item) =>
            issueKey(item.ref)
          ),
        );
        const delivered = !after && !current.issues.some((item) => item.state === "open") &&
          previous.evidence.issues.filter((item) => item.state === "open").every((item) =>
            closed.has(issueKey(item.ref))
          ) &&
          (!before || finishedParent || claim.deliveredAttempt === claim.attempt);
        await replaceStandaloneAssessment(
          state,
          ref,
          identity.session,
          claim.attempt,
          attempt,
          delivered,
        );
      },
    );
  }, options);
}

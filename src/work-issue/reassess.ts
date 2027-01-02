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
        if (
          (before?.head ?? previous.evidence.dev) !== (after?.head ?? current.dev) ||
          before?.number !== after?.number || before?.headBranch !== after?.headBranch ||
          before?.repository.toLowerCase() !== after?.repository.toLowerCase()
        ) {
          throw new Error(
            "Starting commit or prerequisite identity changed; preserve work for recovery",
          );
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
        await replaceStandaloneAssessment(state, ref, identity.session, claim.attempt, attempt);
      },
    );
  }, options);
}

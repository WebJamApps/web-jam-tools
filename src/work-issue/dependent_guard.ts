/** Recheck a claimed dependent checkout before publication. */
import { parseIssueRef } from "../director/discovery.ts";
import { directorStateDir } from "../director/store.ts";
import { readGitEvidence } from "../director/progress.ts";
import { openPrHistory, referencesIssue } from "../director/pr_history.ts";
import { githubPullRequests } from "../director/pull_requests.ts";
import {
  currentAssessmentIdentity,
  githubSourceExists,
} from "../../scripts/work-issue-prerequisites.ts";
import { validateJudgment } from "./assessment.ts";
import { readConsumedAssessment } from "./assessment_store.ts";
import { claimForBranch, claimForCheckout } from "./claims.ts";
import {
  type PrerequisiteEvidence,
  prerequisiteFingerprint,
  readPrerequisites,
} from "./prerequisite.ts";
import { githubPrerequisites } from "./prerequisite_github.ts";
import { availableIndependentReviewer } from "./reviewer.ts";
import { join } from "@std/path";
import { modelIdentity } from "../director/model_identity.ts";

async function git(cwd: string, args: string[]): Promise<string> {
  return new TextDecoder("utf-8", { fatal: true }).decode(await readGitEvidence(cwd, args))
    .trimEnd();
}

/** Verify a dependent draft's owner, refs and assessment before an independent review posts. */
export async function guardDependentReview(
  repository: string,
  number: number,
  head: string | undefined,
): Promise<boolean> {
  const stateDir = directorStateDir();
  try {
    await Deno.lstat(join(stateDir, "standalone-claims"));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw new Error("Standalone ownership is unreadable");
  }
  const source = githubPullRequests();
  const before = await source.read(repository, number);
  if (!before.headBranch) throw new Error("Review source branch is unreadable");
  const claim = await claimForBranch(stateDir, repository, before.headBranch);
  if (!claim) return false;
  if (
    !head || head !== before.head || !claim.path || before.state !== "open" || !before.draft ||
    await git(claim.path, ["rev-parse", "--verify", "HEAD^{commit}"]) !== head
  ) {
    throw new Error("Dependent review head or owner changed");
  }
  const checked = await guardDependentPublication(
    claim.path,
    before.headBranch,
    before.baseBranch,
    { mode: "review" },
  );
  if (!checked) throw new Error("Dependent ownership disappeared");
  const after = await source.read(repository, number);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error("Dependent review references changed");
  }
  return true;
}

function originRepository(url: string): string | undefined {
  const match =
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i
      .exec(url);
  return match?.[1];
}

/** Returns false for an ordinary checkout; a dependent checkout is refused on any stale fact. */
export async function guardDependentPublication(
  checkout: string,
  branch: string,
  expectedBase?: string,
  deps: {
    stateDir?: string;
    home?: string;
    origin?: (url: string) => string | undefined;
    identity?: typeof currentAssessmentIdentity;
    reviewer?: typeof availableIndependentReviewer;
    fresh?: () => Promise<PrerequisiteEvidence>;
    source?: (repository: string, commit: string, path: string) => Promise<boolean>;
    history?: ReturnType<typeof openPrHistory>;
    pulls?: ReturnType<typeof githubPullRequests>;
    mode?: "author" | "review";
    /** A freshly consumed record used only during locked reassessment. */
    assessmentAttempt?: string;
  } = {},
): Promise<
  false | {
    base: string;
    start: string;
    issue: { repository: string; number: number };
    upstreams: Array<{ repository: string; number: number; title: string }>;
    prerequisites: Array<{ repository: string; number: number; title: string }>;
  }
> {
  const stateDir = directorStateDir(deps.stateDir ? { stateDir: deps.stateDir } : {});
  try {
    await Deno.lstat(join(stateDir, "standalone-claims"));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw new Error("Standalone ownership is unreadable");
  }
  const origin = (deps.origin ?? originRepository)(
    await git(checkout, ["remote", "get-url", "origin"]).catch(() => ""),
  );
  const claim = await claimForCheckout(stateDir, origin, branch, checkout);
  if (!claim) return false;
  if (!origin || origin.toLowerCase() !== claim.repository.toLowerCase()) {
    throw new Error("Dependent checkout origin changed");
  }
  const identity = await (deps.identity ?? currentAssessmentIdentity)();
  const reviewerIdentity = modelIdentity(claim.reviewer);
  const authorized = deps.mode === "review"
    ? reviewerIdentity !== undefined && identity.model === claim.reviewer &&
      modelIdentity(identity.label) === reviewerIdentity &&
      modelIdentity(identity.label) !== modelIdentity(claim.worker)
    : identity.session === claim.session && identity.label === claim.worker;
  if (
    !authorized ||
    await (deps.reviewer ?? availableIndependentReviewer)(claim.worker) !== claim.reviewer
  ) {
    throw new Error("Dependent author or independent reviewer is no longer verified");
  }
  const home = deps.home ?? Deno.env.get("HOME");
  if (!home) throw new Error("Home directory unavailable");
  const saved = await readConsumedAssessment(
    home,
    claim.session,
    deps.assessmentAttempt ?? claim.attempt,
  );
  const ref = parseIssueRef(claim.issue);
  const fresh =
    await (deps.fresh ?? (() => readPrerequisites(githubPrerequisites(), ref, claim.repository)))();
  if (await prerequisiteFingerprint(saved.evidence) !== await prerequisiteFingerprint(fresh)) {
    throw new Error("Prerequisite evidence changed; preserve the dependent work and reassess");
  }
  await validateJudgment(
    fresh,
    saved.judgment,
    (commit, path) => (deps.source ?? githubSourceExists)(claim.repository, commit, path),
  );
  const base = fresh.candidate?.headBranch ?? "dev";
  const start = fresh.candidate?.head ?? fresh.dev;
  if (expectedBase !== undefined && expectedBase !== base) {
    throw new Error(`The dependent draft must target ${base}`);
  }
  await git(checkout, ["merge-base", "--is-ancestor", start, "HEAD"]);
  const history = (await (deps.history ?? openPrHistory()).read(claim.repository)).filter((pr) =>
    pr.headRefName === branch
  );
  if (history.length > 1) throw new Error("Dependent draft identity is ambiguous");
  if (history.length) {
    const entry = history[0];
    const pr = await (deps.pulls ?? githubPullRequests()).read(claim.repository, entry.number);
    if (
      !entry.body || !referencesIssue(entry.body, entry.repository, ref) || !pr.draft ||
      pr.state !== "open" || pr.headRepository?.toLowerCase() !== claim.repository.toLowerCase() ||
      pr.headBranch !== branch || pr.baseBranch !== base || pr.head !== entry.headSha
    ) {
      throw new Error("Dependent draft target or identity changed");
    }
  }
  const upstreams = [...new Map(fresh.pulls.map((pull) => [
    `${pull.repository.toLowerCase()}#${pull.number}`,
    { repository: pull.repository, number: pull.number, title: pull.title },
  ])).values()];
  const prerequisites = fresh.issues.filter((issue) => issue.state === "open").map((issue) => ({
    repository: issue.ref.repo,
    number: issue.ref.number,
    title: issue.title,
  }));
  return {
    base,
    start,
    issue: { repository: fresh.target.ref.repo, number: fresh.target.ref.number },
    upstreams,
    prerequisites,
  };
}

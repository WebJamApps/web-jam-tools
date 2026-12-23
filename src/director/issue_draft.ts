/** Read-only evidence for a stopped native issue worker. This never settles
 * the fate of a continuation or authorizes a new handoff. */
import { readCodexSession } from "../shared/codex_running_model.ts";
import { requireOwnedRun } from "./authority.ts";
import { codexTurnEvidence } from "./codex_turn.ts";
import { issuePublication } from "./draft_publication.ts";
import { githubIssuePrSource, type IssuePrSource, references } from "./issue_pr_progress.ts";
import {
  type IssueWorktreeSource,
  localIssueWorktreeSource,
  requireUniqueIssueOwner,
} from "./issue_worktree.ts";
import { modelIdentity } from "./model_identity.ts";
import {
  githubPrAttributionSource,
  type PrAttributionSource,
  signature,
} from "./pr_attribution.ts";
import { githubPullRequests, type PullRequest } from "./pull_requests.ts";
import { activeAssignment, type Assignment } from "./record.ts";
import type { DirectorOptions } from "./run.ts";

export interface DraftSources {
  checkout: IssueWorktreeSource;
  pr: IssuePrSource;
  attribution: PrAttributionSource;
  open(repository: string): Promise<PullRequest[]>;
  session(id: string): Promise<string>;
}

function localDraftSources(options: DirectorOptions): DraftSources {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  return {
    checkout: localIssueWorktreeSource(options),
    pr: githubIssuePrSource(options, { includeChecks: true }),
    attribution: githubPrAttributionSource(true),
    open: githubPullRequests().open,
    async session(id) {
      const record = await readCodexSession({
        env: (name) => name === "CODEX_THREAD_ID" ? id : env(name),
      });
      if (record.threadId !== id) throw new Error("Wrong issue worker");
      return record.text;
    },
  };
}

async function git(cwd: string, ...args: string[]) {
  const result = await new Deno.Command("git", {
    cwd,
    args: ["--no-optional-locks", "--no-replace-objects", ...args],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || result.stdout.length > 8 * 1024 * 1024) {
    throw new Error("Local draft evidence is missing");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout).trimEnd();
}

async function checkLocal(a: Assignment, source: DraftSources) {
  if (!a.worktree || !a.worktreeDigest || !await source.checkout.stopped(a)) {
    throw new Error("The stopped worker and saved checkout are required");
  }
  const { path, digest } = await source.checkout.inspect(a);
  if (path !== a.worktree) throw new Error("Issue checkout changed");
  // A saved inventory may include changes no longer present in Git. Never
  // assume that an older inventory was published just because HEAD matches.
  if ("inventory" in a && a.inventory !== undefined) {
    const saved = a.inventory;
    if (
      !saved || typeof saved !== "object" || !("head" in saved) ||
      saved.head !== await git(path, "rev-parse", "HEAD") ||
      !("entries" in saved) || !Array.isArray(saved.entries) || saved.entries.length ||
      !("excluded" in saved) || saved.excluded !== 0
    ) {
      throw new Error("The saved inventory needs reconciliation");
    }
  }
  const dirty = await git(
    path,
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  );
  if (dirty) throw new Error("Unpublished local changes or conflicts remain");
  if (digest !== a.worktreeDigest) throw new Error("The saved checkout does not match");
  // Do not follow links to patch contents. Even an unreadable or stale
  // registration needs reconciliation before any work can resume.
  if (
    a.handoffs.some((h) =>
      "registeredPatches" in h &&
      (!Array.isArray(h.registeredPatches) || h.registeredPatches.length)
    )
  ) throw new Error("Registered patches remain");
  try {
    const dir = path + ".patches";
    if (!(await Deno.lstat(dir)).isDirectory) throw new Error("Invalid patch directory");
    for await (const _entry of Deno.readDir(dir)) throw new Error("Separate patches remain");
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  const branch = await git(path, "symbolic-ref", "--quiet", "--short", "HEAD");
  if (!branch.startsWith("agy/" + a.number + "-")) throw new Error("Wrong issue branch");
  return { path, branch };
}

async function inspectDraft(a: Assignment, source: DraftSources) {
  const { path, branch } = await checkLocal(a, source);
  const repo = a.repository, saved = a.pullRequest;
  const candidates = (await source.open(repo)).filter((p) =>
    p.headBranch === branch && p.headRepository?.toLowerCase() === repo.toLowerCase()
  );
  if (candidates.length !== 1) throw new Error("Missing or ambiguous issue draft");
  const candidate = candidates[0];
  const { number, head, baseBranch } = candidate;
  if (
    candidate.repository !== repo || candidate.state !== "open" || !candidate.draft ||
    baseBranch !== (saved?.baseBranch ?? "dev") || (saved && saved.number !== number) ||
    (saved?.verifiedHead && saved.verifiedHead !== head)
  ) throw new Error("Unexpected issue draft or target");
  const author = await source.pr.author(a);
  const pr = await source.pr.inspect(a, number, author);
  if (
    !pr.draft || pr.head !== head || pr.headBranch !== branch || pr.baseBranch !== baseBranch ||
    pr.base !== candidate.base || !pr.baseTip || pr.worktreeDigest !== a.worktreeDigest
  ) throw new Error("Draft refs changed");
  const facts = await source.attribution.read({ repo, number });
  const label = modelIdentity(await source.attribution.label(author));
  if (
    !label || label !== modelIdentity(a.worker.model) || facts.ref.repo !== repo ||
    facts.ref.number !== number ||
    facts.baseTip !== pr.baseTip || facts.baseBranch !== baseBranch || facts.head !== head ||
    signature(facts.body, "Work") !== author || !references(facts.body, repo, a.number) ||
    facts.comments.some((c) => signature(c.body, "Fixed"))
  ) throw new Error("Draft contributor or issue changed");
  const text = await source.session(a.worker.sessionRef!);
  const turn = codexTurnEvidence(text);
  if (!turn.turnId || turn.status !== "finished") throw new Error("Missing completed worker turn");
  const receipts = issuePublication(
    text,
    a.worker.model,
    branch,
    "https://github.com/" + repo + "/pull/" + number,
  );
  if (receipts.length !== facts.commits.length) throw new Error("Incomplete worker commit history");
  for (const [i, id] of receipts.entries()) {
    if (
      !facts.commits[i].startsWith(id) ||
      await git(path, "rev-parse", "--verify", id + "^{commit}") !== facts.commits[i]
    ) throw new Error("Unexpected contributor commit");
  }
  // A moved target need not have been fetched into the worker's checkout.
  // Compare from the parent of the first recorded commit without fetching.
  const base = await git(path, "rev-parse", "--verify", facts.commits[0] + "^");
  const range = await git(path, "rev-list", "--reverse", base + "..HEAD");
  if (range !== facts.commits.join("\n") || facts.commits.at(-1) !== head) {
    throw new Error("Local commit range differs from the draft");
  }
  const changed = base !== pr.baseTip || pr.base !== pr.baseTip ||
    (saved?.baseTip ?? pr.baseTip) !== pr.baseTip;
  const status = pr.mergeable === "CONFLICTING"
    ? "conflict"
    : changed
    ? "target-changed"
    : pr.mergeable !== "MERGEABLE"
    ? "mergeability-unknown"
    : pr.checks !== "passed"
    ? "checks-pending-or-failed"
    : "verified";
  return {
    status,
    number,
    head,
    baseBranch,
    baseTip: pr.baseTip,
    targetChanged: changed,
    checks: pr.checks,
    commits: facts.commits,
    turn: turn.turnId,
  };
}

export async function checkIssueDraft(
  runId: string,
  key: string,
  options: DirectorOptions = {},
  source = localDraftSources(options),
) {
  const { record } = await requireOwnedRun(runId, options);
  const a = activeAssignment(record, key);
  const outcome = a?.handoffs.at(-1)?.outcome;
  if (
    !a || a.skill !== "work-issue" || a.targetKind === "pr" || a.worker.tool !== "codex" ||
    !a.worker.sessionRef || !["dispatched", "uncertain"].includes(a.status) ||
    outcome?.status !== "dispatched" || outcome.sessionRef !== a.worker.sessionRef ||
    outcome.reportedModel !== a.worker.model
  ) throw new Error("A native issue assignment is required");
  await requireUniqueIssueOwner(runId, key, options);
  const first = await inspectDraft(a, source);
  const second = await inspectDraft(a, source);
  await requireUniqueIssueOwner(runId, key, options);
  // Patch files can appear while the second GitHub request is in flight.
  await checkLocal(a, source);
  const final = (await requireOwnedRun(runId, options)).record;
  if (
    JSON.stringify(first) !== JSON.stringify(second) ||
    final.coordinator.generation !== record.coordinator.generation ||
    JSON.stringify(activeAssignment(final, key)) !== JSON.stringify(a) ||
    !await source.pr.stopped(a)
  ) throw new Error("Issue draft evidence changed during inspection");
  const { turn: _turn, ...result } = second;
  return result;
}

import { claudeSessionIdle, InterruptionHold } from "./claude_interruption.ts";
/** Bind a saved stop to one unchanged checkout and its publication state. */
import type { TranscriptEntry } from "../../hooks/lib/select_transcript_entry.ts";
import { checkoutIdle } from "./checkout_publication.ts";
import { invocationDigest } from "./invocation.ts";
import {
  issueDestination,
  localIssueWorktreeSource,
  requireUniqueIssueOwner,
} from "./issue_worktree.ts";
import { readGitEvidence, worktreeFingerprint } from "./progress.ts";
import { verifiedWorkerAuthor } from "./repair_worker.ts";
import { githubPullRequests } from "./pull_requests.ts";
import { githubPickup } from "./routing.ts";
import { githubTransferSource } from "./transfer.ts";
import {
  activeAssignment,
  type Assignment,
  hasPendingWriteForPr,
  type RunRecord,
} from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import { readAttemptActivity } from "./terminal_capacity.ts";

/** Compare the full recorded patch, including output from scripts and formatters.
 * Never infer content from a command name, an mtime or a list of changed paths. */
export function recordedPatch(
  rows: TranscriptEntry[],
  path: string,
  head: string,
  patch: string,
  target: string,
) {
  let setup = false, matched = false;
  const calls = new Map<string, string>();
  for (const row of rows) {
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block.type === "tool_use" && block.name === "Bash" && typeof block.id === "string") {
        const command = (block.input as { command?: unknown })?.command;
        if (typeof command === "string") calls.set(block.id, command);
      }
      if (block.type !== "tool_result" || typeof block.tool_use_id !== "string" || block.is_error) {
        continue;
      }
      const command = calls.get(block.tool_use_id);
      const result = row.toolUseResult as { stdout?: unknown; interrupted?: unknown };
      if (!command || result?.interrupted || typeof result?.stdout !== "string") continue;
      const out = result.stdout;
      if (
        !setup &&
        /^(?:bash )?(?:[~\w./-]+\/)?handle-agy-tasks\.sh --setup-only (?:--author ["']Claude Code — [\w .-]+["'] )?([\w.-]+#\d+)$/
            .exec(
              command.trim(),
            )?.[1] === target &&
        out.split(/\s+/).includes(path) &&
        out.split("\n").some((line) => {
          const sha = /^HEAD is now at ([0-9a-f]{8,40})\b/.exec(line)?.[1];
          return sha && head.startsWith(sha);
        })
      ) setup = true;
      if (
        setup &&
        /^git diff(?: --binary)?(?: --no-ext-diff)?(?: --no-textconv)?(?: HEAD)?(?: --)?$/.test(
          command.trim(),
        ) &&
        patch && out.replace(/\n$/, "") === patch.replace(/\n$/, "")
      ) {
        matched = true;
      }
    }
  }
  return setup && matched;
}

async function verifyLegacyChanges(path: string, rows: TranscriptEntry[], a: Assignment) {
  const git = async (...args: string[]) =>
    new TextDecoder("utf-8", { fatal: true }).decode(await readGitEvidence(path, args));
  const status = await git("status", "--porcelain=v1", "-z", "--untracked-files=all");
  if (
    !status || status.split("\0").filter(Boolean).some((line) => !line.startsWith(" M ")) ||
    (await git("diff", "--cached", "--name-only", "-z")) ||
    !recordedPatch(
      rows,
      path,
      (await git("rev-parse", "HEAD")).trim(),
      await git("diff", "--binary", "--no-ext-diff", "--no-textconv", "HEAD", "--"),
      a.repository.split("/")[1] + "#" + a.number,
    )
  ) {
    throw new InterruptionHold("The saved setup and patch do not account for every local edit");
  }
}

/** Called only on the original synchronous result, never when reconstructing an older run. */
export async function captureInterruptedCheckout(a: Assignment, options: DirectorOptions) {
  const h = a.handoffs.at(-1)!;
  if (
    !h.outcome || h.outcome.observedPermissionMode !== "auto" || h.outcome.exitCode !== 1 ||
    h.outcome.turnStatus !== "blocked" || a.worker.tool !== "claude-code" ||
    a.status !== "dispatched"
  ) return;
  try {
    const inspect = async () =>
      a.prAction
        ? { path: a.prAction.worktree, digest: await worktreeFingerprint(a.prAction.worktree) }
        : await localIssueWorktreeSource(options).inspect(a);
    const first = await inspect();
    if ((a.worktree && first.path !== a.worktree) || !await checkoutIdle(first.path)) return;
    const second = await inspect();
    if (second.path === first.path && second.digest === first.digest) {
      h.outcome.stoppedCheckout = second;
    }
  } catch { /* Failure to fingerprint must never erase the worker and usage evidence. */ }
}

export async function interruptedCheckout(
  run: RunRecord,
  a: Assignment,
  rows: TranscriptEntry[],
  options: DirectorOptions,
) {
  const handoff = a.handoffs.at(-1)!;
  if (
    handoff.registeredPatches?.length || !a.worker.sessionRef ||
    !await claudeSessionIdle(a.worker.sessionRef) ||
    (await readAttemptActivity(run, a, options))(a.continuation?.id)
  ) {
    throw new InterruptionHold("A separate patch or worker may still be active");
  }
  await requireUniqueIssueOwner(run.runId, a.key, options);
  const issue = a.skill === "work-issue";
  const checkout = issue ? await localIssueWorktreeSource(options).inspect(a) : {
    path: a.prAction!.worktree,
    digest: await worktreeFingerprint(a.prAction!.worktree),
  };
  if (
    (a.worktree && a.worktree !== checkout.path) ||
    (handoff.started?.worktree && handoff.started.worktree !== checkout.path) ||
    !await checkoutIdle(checkout.path)
  ) throw new InterruptionHold("Checkout moved or is busy");
  const recorded = (a.continuation ?? handoff).outcome?.stoppedCheckout;
  if (recorded && recorded.path !== checkout.path) {
    throw new InterruptionHold("A different checkout was recorded at exit");
  }
  const expected = recorded?.digest ?? a.worktreeDigest ?? a.prAction?.worktreeDigest;
  if (expected && expected !== checkout.digest) {
    throw new InterruptionHold("Checkout fingerprint changed");
  }
  if (!expected) await verifyLegacyChanges(checkout.path, rows, a);
  if (
    a.continuation?.outcome?.status === "uncertain" &&
    a.continuation.external?.worktreeDigest !== a.worktreeDigest
  ) throw new InterruptionHold("The pre-delivery fingerprint changed");
  const checked = { ...a, worktree: checkout.path, worktreeDigest: checkout.digest };
  if (issue) {
    const destination = await issueDestination(checked, options);
    const prs = await githubPullRequests().open(a.repository);
    if (
      destination.targetMoved || (!a.pullRequest && destination.remote) ||
      prs.some((pr) => pr.headBranch === destination.branch && pr.number !== a.pullRequest?.number)
    ) {
      throw new InterruptionHold("Reconcile the remote branch or pull request first");
    }
    return { ...checkout, remote: await invocationDigest(JSON.stringify(destination)) };
  }
  const home = (options.env ?? Deno.env.get)("HOME");
  if (!home || !a.prAction?.launchConsumed) throw new InterruptionHold("Unverified PR launch");
  if (
    hasPendingWriteForPr(run, a.repository, a.number, a.prAction.head) ||
    run.reviewPosts?.some((post) => post.handoffId === handoff.id)
  ) {
    throw new InterruptionHold("Reconcile the pending write or posted review first");
  }
  const prs = githubPullRequests();
  const pr = await prs.read(a.repository, a.number);
  if (
    pr.state !== "open" || pr.head !== a.prAction.head || pr.headBranch !== a.prAction.headBranch ||
    pr.baseBranch !== a.prAction.baseBranch ||
    await prs.baseTip(a.repository, pr.baseBranch) !== a.prAction.baseTip
  ) {
    throw new InterruptionHold("The PR head, branch or target changed");
  }
  if (a.skill === "pr-review") {
    // A reviewer can work from the repository checkout without switching to the PR branch.
    const { githubPrHandoffSource } = await import("./pr_handoff_source.ts");
    const review = githubPrHandoffSource(run.runId, options);
    const original = activeAssignment(run, a.key);
    if (
      !original || checkout.digest !== a.prAction.worktreeDigest ||
      await review.checkout(a.repository, checkout.path, pr.head, a.skill) !== checkout.digest ||
      !await review.terminalReviewUnposted?.(
        original,
        await verifiedWorkerAuthor(a.worker, options),
      )
    ) {
      throw new InterruptionHold("Review ownership, checkout or posting history is unresolved");
    }
    return { ...checkout, remote: await invocationDigest(JSON.stringify(pr)) };
  }
  const pickup = githubPickup(
    home,
    () => Promise.reject(new Error("No capacity decision during observation")),
  );
  const snap = await githubTransferSource(
    pickup,
    options,
    undefined,
    () => Promise.resolve({ contributors: [], reviewer: "" }),
  ).snapshot(checked, "any-order");
  if (
    snap.baseCommit !== a.prAction.baseTip ||
    snap.worktreeDigest !== checkout.digest
  ) throw new InterruptionHold("PR or reserved checkout changed");
  return { ...checkout, remote: await invocationDigest(JSON.stringify(snap)) };
}

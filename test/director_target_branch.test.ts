import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { run as postReview } from "../scripts/post-pr-review.ts";
import {
  BranchCheckError,
  compareBaseToTip,
  compareTipToHead,
  extractCompareCommits,
} from "../src/director/branch_target.ts";
import { prepareDirectReview } from "../src/director/direct_review.ts";
import { githubIssuePrSource, observeIssuePr } from "../src/director/issue_pr_progress.ts";
import { monitorWait, observeWait } from "../src/director/monitor.ts";
import {
  assessedPrDetails,
  attestPrAttribution,
  challengePrAttribution,
  githubPrAttributionSource,
} from "../src/director/pr_attribution.ts";
import { finishPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import { githubPrHandoffSource } from "../src/director/pr_handoff_source.ts";
import {
  refreshPullRequests,
  type TrackedPullRequest,
} from "../src/director/pull_request_refresh.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import { prepareRepairCheckout } from "../src/director/repair_checkout.ts";
import { captureReviewPost, saveReviewPost } from "../src/director/review_post.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import { newRunRecord, type RunScope } from "../src/director/record.ts";
import {
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { readRun, runPaths } from "../src/director/store.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

const REPO = "WebJamApps/web-jam-tools";
const APPROVED_REVIEW_BODY =
  "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: ✅ Passed.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await new Deno.Command("git", {
    args,
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    env: {
      GIT_AUTHOR_NAME: "Director Fixture",
      GIT_AUTHOR_EMAIL: "director@example.com",
      GIT_COMMITTER_NAME: "Director Fixture",
      GIT_COMMITTER_EMAIL: "director@example.com",
    },
  }).output();
  if (!result.success) {
    throw new Error(
      `git ${args.join(" ")} failed: ${new TextDecoder().decode(result.stderr)}`,
    );
  }
  return new TextDecoder().decode(result.stdout).trim();
}

interface DisposableGitRepo {
  dir: string;
  devA: string;
  devB: string;
  headBehind: string;
  headCurrent: string;
  headRepaired: string;
  relA: string;
  relB: string;
  relBehind: string;
  relCurrent: string;
  rewrittenB: string;
  compare(base: string, head: string): Promise<{
    base_commit: { sha: string };
    merge_base_commit: { sha: string };
    status: "ahead" | "identical" | "behind" | "diverged";
    total_commits: number;
    commits: Array<{ sha: string }>;
  }>;
  rangeCommits(base: string, head: string): Promise<string[]>;
}

/** Build real disposable git branches so all SHAs, merge-bases and commit ranges are authentic. */
async function createDisposableRepo(root: string): Promise<DisposableGitRepo> {
  const dir = join(root, "disposable-git");
  await Deno.mkdir(dir, { recursive: true });
  await git(dir, "init", "-b", "dev");
  const commit = async (file: string, content: string, message: string) => {
    await Deno.writeTextFile(join(dir, file), content);
    await git(dir, "add", file);
    await git(dir, "commit", "-m", message);
    return await git(dir, "rev-parse", "HEAD");
  };
  const baseRoot = await commit("root.txt", "root\n", "root");
  const devA = await commit("dev.txt", "A\n", "dev A");

  // PR branch based on A lacking B
  await git(dir, "checkout", "-b", "feature/behind", devA);
  const headBehind = await commit("behind.txt", "behind\n", "feature behind");

  // Advance dev from A to B
  await git(dir, "checkout", "dev");
  const devB = await commit("dev.txt", "A\nB\n", "dev B");

  // PR branch already containing B
  await git(dir, "checkout", "-b", "feature/current", devB);
  const headCurrent = await commit("current.txt", "current\n", "feature current");

  // Repaired PR branch rebased onto B
  await git(dir, "checkout", "-b", "feature/repaired", devB);
  const headRepaired = await commit("behind.txt", "behind on B\n", "feature repaired");

  // Another target branch at the same commit as devB
  await git(dir, "branch", "release/same-tip", devB);

  // Separate non-dev target branch advancing from relA to relB
  await git(dir, "checkout", "-b", "release/1.0", baseRoot);
  const relA = await commit("rel.txt", "rel A\n", "release A");
  await git(dir, "checkout", "-b", "feature/rel-behind", relA);
  const relBehind = await commit("rel-behind.txt", "rel behind\n", "rel feature behind");
  await git(dir, "checkout", "release/1.0");
  const relB = await commit("rel.txt", "rel A\nrel B\n", "release B");
  await git(dir, "checkout", "-b", "feature/rel-current", relB);
  const relCurrent = await commit("rel-current.txt", "rel current\n", "rel feature current");

  // Force-rewritten dev branch (off root, does NOT contain devA)
  await git(dir, "checkout", "-b", "dev-rewritten", baseRoot);
  const rewrittenB = await commit("rewritten.txt", "rewritten\n", "rewritten dev");
  await git(dir, "checkout", "dev");

  const rangeCommits = async (base: string, head: string): Promise<string[]> => {
    const out = await git(dir, "rev-list", "--reverse", `${base}..${head}`);
    return out ? out.split("\n").filter(Boolean) : [];
  };

  return {
    dir,
    devA,
    devB,
    headBehind,
    headCurrent,
    headRepaired,
    relA,
    relB,
    relBehind,
    relCurrent,
    rewrittenB,
    rangeCommits,
    async compare(base: string, head: string) {
      const mergeBase = await git(dir, "merge-base", base, head);
      const ahead = await rangeCommits(base, head);
      const behind = await rangeCommits(head, base);
      const status = ahead.length === 0 && behind.length === 0
        ? "identical" as const
        : ahead.length > 0 && behind.length === 0
        ? "ahead" as const
        : ahead.length === 0 && behind.length > 0
        ? "behind" as const
        : "diverged" as const;
      return {
        base_commit: { sha: base },
        merge_base_commit: { sha: mergeBase },
        status,
        total_commits: ahead.length,
        commits: ahead.map((sha) => ({ sha })),
      };
    },
  };
}

interface SimulatedPr {
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  headBranch: string;
  head: string;
  reportedBase: string;
  baseBranch: string;
  body: string;
  reviews: Array<{ body: string; submittedAt: string; commit?: { oid: string } }>;
  comments: Array<{ id: string; body: string; createdAt?: string }>;
  pushAllowed?: boolean;
  mergeable?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  failCompare?: boolean;
  badCompare?: boolean;
  corruptBase?: string;
}

Deno.test("branch_target helpers enforce fail-closed ancestry and commit-range invariants", () => {
  const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40), d = "d".repeat(40);
  compareBaseToTip(
    { base_commit: { sha: a }, merge_base_commit: { sha: a }, status: "ahead" },
    a,
    b,
  );
  for (
    const bad of [
      { base_commit: { sha: a }, merge_base_commit: { sha: c }, status: "diverged" },
      { base_commit: { sha: a }, merge_base_commit: { sha: b }, status: "behind" },
      { base_commit: { sha: a }, merge_base_commit: { sha: c }, status: "behind" },
      { base_commit: { sha: a }, merge_base_commit: { sha: a }, status: "diverged" },
      { base_commit: { sha: a }, merge_base_commit: { sha: b }, status: "diverged" },
      { base_commit: { sha: a }, merge_base_commit: { sha: a }, status: "identical" },
      { base_commit: { sha: c }, merge_base_commit: { sha: a }, status: "ahead" },
      { base_commit: { sha: a }, merge_base_commit: { sha: c }, status: "ahead" },
      { base_commit: { sha: a }, merge_base_commit: { sha: "bad" }, status: "ahead" },
      { base_commit: { sha: a }, merge_base_commit: { sha: a }, status: ["ahead"] },
      { base_commit: { sha: a }, merge_base_commit: { sha: a }, status: null },
      {
        base_commit: { sha: a },
        merge_base_commit: { sha: a },
        status: { toString: () => "ahead" },
      },
    ]
  ) {
    let threw = false;
    try {
      compareBaseToTip(bad, a, b);
    } catch (error) {
      threw = error instanceof BranchCheckError;
    }
    assertEquals(threw, true);
  }
  assertEquals(
    compareTipToHead(
      { base_commit: { sha: b }, merge_base_commit: { sha: b }, status: "ahead" },
      b,
      c,
    )
      .state,
    "current",
  );
  assertEquals(
    compareTipToHead(
      { base_commit: { sha: b }, merge_base_commit: { sha: b }, status: "identical" },
      b,
      b,
    ).state,
    "current",
  );
  assertEquals(
    compareTipToHead(
      { base_commit: { sha: b }, merge_base_commit: { sha: a }, status: "diverged" },
      b,
      c,
    ).state,
    "behind",
  );
  assertEquals(
    compareTipToHead(
      { base_commit: { sha: b }, merge_base_commit: { sha: a }, status: "behind" },
      b,
      a,
    ).state,
    "behind",
  );
  for (
    const { payload, head } of [
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: a }, status: "ahead" },
        head: c,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: b }, status: "ahead" },
        head: b,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: b }, status: "behind" },
        head: b,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: a }, status: "behind" },
        head: b,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: a }, status: "diverged" },
        head: b,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: a }, status: "identical" },
        head: b,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: a }, status: "behind" },
        head: c,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: c }, status: "diverged" },
        head: c,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: b }, status: "diverged" },
        head: c,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: b }, status: "behind" },
        head: c,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: a }, status: "identical" },
        head: c,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: b }, status: ["ahead"] },
        head: c,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: c }, status: ["behind"] },
        head: c,
      },
      {
        payload: {
          base_commit: { sha: b },
          merge_base_commit: { sha: a },
          status: { toString: () => "diverged" },
        },
        head: c,
      },
      {
        payload: { base_commit: { sha: b }, merge_base_commit: { sha: b }, status: null },
        head: b,
      },
    ]
  ) {
    let threw = false;
    try {
      compareTipToHead(payload, b, head);
    } catch (error) {
      threw = error instanceof BranchCheckError;
    }
    assertEquals(threw, true);
  }
  assertEquals(extractCompareCommits({ total_commits: 2, commits: [{ sha: c }, { sha: d }] }, d), [
    c,
    d,
  ]);
  for (
    const bad of [
      { total_commits: 0, commits: [] },
      { total_commits: 3, commits: [{ sha: c }, { sha: d }] },
      { commits: [{ sha: c }, { sha: c }] },
      { commits: [{ sha: c }] },
      { commits: [{ sha: "short" }] },
    ]
  ) {
    let threw = false;
    try {
      extractCompareCommits(bad, d);
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  }
});

for (const queueMode of ["prs", "urgent"] as const) {
  Deno.test(
    `Checking the target branch end-to-end (${queueMode} queue): pickup, repair, review, retarget, refresh, wait & recovery`,
    () =>
      withDirectorFixture(async (fx) => {
        const gitRepo = await createDisposableRepo(fx.root);
        await fx.session(SESSION_A);
        await fx.invocation(
          SESSION_A,
          queueMode === "prs" ? "prs web-jam-tools" : "urgent issues web-jam-tools",
        );
        const director = fx.options(SESSION_A, {
          readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
          allowanceMinimums: { codex: 0.05 },
        });
        const home = fx.env(SESSION_A).HOME;
        await Deno.mkdir(join(home, "WebJamApps/web-jam-tools"), { recursive: true });

        // Live branch tips for simulated GitHub
        const liveTips: Record<string, string> = {
          dev: gitRepo.devB,
          "release/1.0": gitRepo.relB,
          "release/same-tip": gitRepo.devB,
        };
        const prs = new Map<number, SimulatedPr>();
        prs.set(11, {
          number: 11,
          title: "Behind PR reporting stale A",
          state: "open",
          draft: false,
          headBranch: "feature/behind",
          head: gitRepo.headBehind,
          reportedBase: gitRepo.devA,
          baseBranch: "dev",
          body: "Closes #111\n\n🤖 Work by Codex — GPT-6.1 Terra",
          reviews: [],
          comments: [],
          pushAllowed: true,
        });
        prs.set(12, {
          number: 12,
          title: "Current PR reporting stale A",
          state: "open",
          draft: false,
          headBranch: "feature/current",
          head: gitRepo.headCurrent,
          reportedBase: gitRepo.devA,
          baseBranch: "dev",
          body: "Closes #112\n\n🤖 Work by Codex — GPT-6.1 Terra",
          reviews: [],
          comments: [],
          pushAllowed: true,
        });
        prs.set(13, {
          number: 13,
          title: "Non-dev behind PR reporting stale relA",
          state: "open",
          draft: false,
          headBranch: "feature/rel-behind",
          head: gitRepo.relBehind,
          reportedBase: gitRepo.relA,
          baseBranch: "release/1.0",
          body: "Closes #113\n\n🤖 Work by Codex — GPT-6.1 Terra",
          reviews: [],
          comments: [],
          pushAllowed: true,
        });
        prs.set(14, {
          number: 14,
          title: "Non-dev current PR reporting stale relA",
          state: "open",
          draft: false,
          headBranch: "feature/rel-current",
          head: gitRepo.relCurrent,
          reportedBase: gitRepo.relA,
          baseBranch: "release/1.0",
          body: "Closes #114\n\n🤖 Work by Codex — GPT-6.1 Terra",
          reviews: [],
          comments: [],
          pushAllowed: true,
        });

        // Build simulated PullRequestSource backed by our live map
        const toPullRequest = (item: SimulatedPr): PullRequest => ({
          repository: REPO,
          number: item.number,
          title: item.title,
          state: item.state,
          draft: item.draft,
          owner: "author",
          headRepository: REPO,
          headBranch: item.headBranch,
          head: item.head,
          baseBranch: item.baseBranch,
          base: item.corruptBase ?? item.reportedBase,
        });
        const pullRequestSource = {
          open: (_repo: string) =>
            Promise.resolve([...prs.values()].filter((p) => p.state === "open").map(toPullRequest)),
          read: (_repo: string, number: number) => {
            const found = prs.get(number);
            if (!found) return Promise.reject(new Error("PR not found"));
            return Promise.resolve(toPullRequest(found));
          },
          baseTip: (_repo: string, branch: string) => {
            const tip = liveTips[branch];
            if (!tip) return Promise.reject(new Error(`Missing branch ${branch}`));
            return Promise.resolve(tip);
          },
          compare: (_repo: string, base: string, head: string) => gitRepo.compare(base, head),
        };

        // Simulated gh/git command runner for queue_github + pr_handoff_source
        let checkedOutBranch = "dev";
        let checkedOutHead = gitRepo.devB;
        let failWorktreeList = false;
        const queueRead: QueueRead = async (command, args) => {
          if (command === "git") {
            if (args[0] === "remote") {
              return { code: 0, stdout: `https://github.com/${REPO}.git\n` };
            }
            if (args[0] === "worktree") {
              if (failWorktreeList) return { code: 1, stdout: "" };
              return {
                code: 0,
                stdout:
                  `worktree /tmp/repo\0HEAD ${checkedOutHead}\0branch refs/heads/${checkedOutBranch}\0\0`,
              };
            }
            if (args[0] === "status") return { code: 0, stdout: "" };
            return { code: 1, stdout: "" };
          }
          if (args[0] === "pr" && args[1] === "view") {
            const number = Number(args[2]);
            const item = prs.get(number);
            if (!item) return { code: 1, stdout: "" };
            const prCommits = await gitRepo.rangeCommits(item.reportedBase, item.head);
            return {
              code: 0,
              stdout: JSON.stringify({
                number: item.number,
                state: item.state === "open" ? "OPEN" : "CLOSED",
                isDraft: item.draft,
                headRefName: item.headBranch,
                headRefOid: item.head,
                headRepository: { nameWithOwner: REPO },
                baseRefName: item.baseBranch,
                baseRefOid: item.corruptBase ?? item.reportedBase,
                mergeable: item.mergeable ?? "MERGEABLE",
                body: item.body,
                commits: prCommits.map((oid) => ({ oid })),
                reviews: item.reviews,
                comments: item.comments,
                statusCheckRollup: [{
                  __typename: "CheckRun",
                  name: "build",
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                }],
              }),
            };
          }
          if (args[0] === "api" && args[1]?.includes("/compare/")) {
            const range = args[1].split("/compare/")[1];
            const [base, head] = range.split("...");
            const matching = [...prs.values()].find((p) =>
              p.head === head || p.reportedBase === base
            );
            if (matching?.failCompare) return { code: 1, stdout: "" };
            if (matching?.badCompare) {
              return {
                code: 0,
                stdout: JSON.stringify({
                  base_commit: { sha: base },
                  merge_base_commit: { sha: base },
                  status: "diverged",
                }),
              };
            }
            return { code: 0, stdout: JSON.stringify(await gitRepo.compare(base, head)) };
          }
          if (args[0] === "api" && args[1] === `repos/${REPO}`) {
            const number = [...prs.values()].find((p) => p.pushAllowed === false)?.number;
            const push = number === undefined;
            return { code: 0, stdout: JSON.stringify({ permissions: { push } }) };
          }
          return { code: 1, stdout: "" };
        };

        // Attribution source using real compare(baseTip...head) and compare(reportedBase...baseTip)
        const attributionSource = {
          async read(ref: { repo: string; number: number }) {
            const before = await pullRequestSource.read(ref.repo, ref.number);
            const tip = await pullRequestSource.baseTip(ref.repo, before.baseBranch);
            if (before.base !== tip) {
              const baseCmp = await gitRepo.compare(before.base, tip);
              compareBaseToTip(baseCmp, before.base, tip);
            }
            const headCmp = await gitRepo.compare(tip, before.head);
            compareTipToHead(headCmp, tip, before.head);
            const commits = extractCompareCommits(headCmp, before.head);
            const item = prs.get(ref.number)!;
            return {
              ref,
              head: before.head,
              baseBranch: before.baseBranch,
              baseTip: tip,
              body: item.body,
              commits,
              comments: item.comments,
            };
          },
          label: (author: string) => Promise.resolve(author.includes("Terra") ? "Terra" : "Luna"),
        };

        const run = await startRun(
          queueMode === "prs"
            ? { kind: "prs", repository: REPO, goal: "Work PRs" }
            : { kind: "urgent", repository: REPO, goal: "Work Urgent issues" },
          director,
        );

        // For urgent mode, link each PR through observeIssuePr using githubIssuePrSource
        if (queueMode === "urgent") {
          for (const [index, number] of [11, 12, 13, 14].entries()) {
            const issueNum = 111 + index;
            const item = prs.get(number)!;
            const claim = await claimAssignment(run.runId, {
              repository: REPO,
              number: issueNum,
              skill: "work-issue",
              worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
            }, director);
            await recordOutcome(run.runId, claim.key, claim.handoffId, {
              reportedModel: "gpt-6.1-terra",
              observedEffort: "high",
              sessionRef: `worker-${issueNum}`,
              turnStatus: "finished",
            }, director);
            const digest = "d".repeat(64);
            await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
              worktree: `/tmp/work-${issueNum}`,
              worktreeDigest: digest,
            }, director);
            const issuePrSource = githubIssuePrSource(director, {
              fingerprint: () => Promise.resolve(digest),
              command: async (name, args) => {
                if (name === "gh") {
                  if (args[0] === "pr") {
                    const res = await queueRead("gh", args);
                    if (res.code !== 0) throw new Error("gh failed");
                    return res.stdout;
                  }
                  if (args[1]?.includes("/commits/")) {
                    const branch = decodeURIComponent(args[1].split("/commits/")[1]);
                    return JSON.stringify({ sha: liveTips[branch] });
                  }
                  if (args[1]?.includes("/compare/")) {
                    const res = await queueRead("gh", args);
                    if (res.code !== 0) throw new Error("compare failed");
                    return res.stdout;
                  }
                }
                if (name === "git") {
                  if (args[0] === "remote") return `https://github.com/${REPO}.git`;
                  if (args[0] === "check-ref-format") return "";
                  if (args[0] === "symbolic-ref") return item.headBranch;
                  if (args[0] === "rev-parse") return item.head;
                  if (args[0] === "ls-remote") return `${item.head}\trefs/heads/${item.headBranch}`;
                }
                throw new Error(`unexpected command ${name} ${args.join(" ")}`);
              },
            });
            await observeIssuePr(run.runId, claim.key, number, director, {
              ...issuePrSource,
              stopped: () => Promise.resolve(true),
              author: () => Promise.resolve("Codex — GPT-6.1 Terra"),
            });
          }
          const linked = await readRun(run.runId, director);
          assert("record" in linked);
          // Verify issue_pr_progress recorded reportedBase and live baseTip separately
          const a11 = linked.record.assignments.find((a) => a.pullRequest?.number === 11);
          assertEquals(a11?.pullRequest?.baseBranch, "dev");
          assertEquals(a11?.pullRequest?.reportedBase, gitRepo.devA);
          assertEquals(a11?.pullRequest?.baseTip, gitRepo.devB);
          const a13 = linked.record.assignments.find((a) => a.pullRequest?.number === 13);
          assertEquals(a13?.pullRequest?.baseBranch, "release/1.0");
          assertEquals(a13?.pullRequest?.reportedBase, gitRepo.relA);
          assertEquals(a13?.pullRequest?.baseTip, gitRepo.relB);
        }

        const makeQueueSource = (allowOwn = false, owner = director) =>
          githubQueueSource(
            run.runId,
            owner,
            pullRequestSource,
            () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
            allowOwn,
            (pr, tip, rec, h, _run, sc, cc, src) =>
              githubQueueFacts(pr, tip, rec, h, queueRead, sc, cc, src),
            (p) => Promise.resolve(String(p)),
            undefined,
            undefined,
            undefined,
            undefined,
            (path) => {
              if (path === "/tmp/fix-pr-11") return Promise.resolve(gitRepo.headRepaired);
              const number = Number(path.split("-").at(-1)) - 100;
              return Promise.resolve(number === 11 ? gitRepo.headBehind : prs.get(number)!.head);
            },
          );

        // 1. FIRST PICKUP (dev advanced A -> B, release/1.0 advanced relA -> relB, all PRs report stale A/relA)
        const initialQueue = await refreshReviewQueue(
          run.runId,
          makeQueueSource(),
          undefined,
          director,
        );
        const byNum = new Map(initialQueue.items.map((item) => [item.number, item]));
        assertEquals(byNum.get(11)?.action, "repair-base"); // behind dev B
        assertEquals(byNum.get(12)?.action, "review"); // includes dev B despite reporting A!
        assertEquals(byNum.get(13)?.action, "repair-base"); // behind release/1.0 relB
        assertEquals(byNum.get(14)?.action, "review"); // includes release/1.0 relB despite reporting relA!

        // 2. CONTRIBUTOR CHECKS & GUARDED REVIEW COMPLETION ON PR #12 (head includes B, reports stale A!)
        const c12 = await challengePrAttribution(
          run.runId,
          { repo: REPO, number: 12 },
          director,
          attributionSource,
        );
        // Actual commit range excludes devB!
        assertEquals(c12.facts.commits, [gitRepo.headCurrent]);
        assertEquals(c12.facts.baseBranch, "dev");
        assertEquals(c12.facts.baseTip, gitRepo.devB);
        await attestPrAttribution(
          run.runId,
          { repo: REPO, number: 12 },
          {
            digest: c12.digest,
            contributors: [{ commit: gitRepo.headCurrent, source: "body", model: "Terra" }],
          },
          director,
          attributionSource,
        );

        const makeHandoffSource = (opts = director) =>
          githubPrHandoffSource(run.runId, opts, {
            attribution: attributionSource,
            pullRequests: pullRequestSource,
            queue: makeQueueSource(true),
            native: () => Promise.resolve([]),
            capacity: () => Promise.resolve(true),
            ranks: () => Promise.resolve({ luna: 1, terra: 2, astra: 3 }),
            effort: () => Promise.resolve(["high"]),
            fingerprint: () => Promise.resolve("c".repeat(64)),
            verifyClaimCheckout: () => Promise.resolve("c".repeat(64)),
            stopped: () => Promise.resolve(true),
            workerAuthor: (worker) =>
              Promise.resolve(
                worker.model === "gpt-6.3-astra" ? "Codex — GPT-6.3 Astra" : "Codex — GPT-6 Luna",
              ),
            command: async (name, args) => {
              if (name === "git") {
                if (args[0] === "rev-parse") return prs.get(11)!.head;
                return `https://github.com/${REPO}.git`;
              }
              const res = await queueRead(name, args);
              if (res.code !== 0) throw new Error("command failed");
              return res.stdout;
            },
          });

        const review12 = await preparePrHandoff(
          run.runId,
          {
            repository: REPO,
            number: 12,
            skill: "pr-review",
            worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
            worktree: "/tmp/review-12",
            instructions: "Review PR 12.",
          },
          makeHandoffSource(),
          director,
        );
        await recordOutcome(run.runId, review12.key, review12.handoffId, {
          reportedModel: "gpt-6.3-astra",
          observedEffort: "high",
          sessionRef: SESSION_A,
          turnStatus: "finished",
        }, director);
        const identity = () => Promise.resolve("Codex — GPT-6.3 Astra");
        const capture12 = await captureReviewPost(
          run.runId,
          review12.handoffId,
          REPO,
          12,
          gitRepo.headCurrent,
          APPROVED_REVIEW_BODY,
          director,
          pullRequestSource,
          identity,
        );
        prs.get(12)!.reviews.push({
          body: APPROVED_REVIEW_BODY,
          submittedAt: new Date().toISOString(),
          commit: { oid: gitRepo.headCurrent },
        });
        await saveReviewPost(capture12, director, pullRequestSource, identity);
        assertEquals(
          (await finishPrHandoff(
            run.runId,
            review12.key,
            review12.handoffId,
            makeHandoffSource(),
            director,
          )).status,
          "completed",
        );

        // PR #12 is now READY while still reporting stale A
        const qAfter12 = await refreshReviewQueue(
          run.runId,
          makeQueueSource(),
          undefined,
          director,
        );
        assertEquals(qAfter12.items.find((i) => i.number === 12)?.action, "ready");

        // 3. METADATA REFRESH: PR #12's reportedBase refreshes A -> B while head & live tip stay unchanged
        prs.get(12)!.reportedBase = gitRepo.devB;
        const qAfterMetaRefresh = await refreshReviewQueue(
          run.runId,
          makeQueueSource(),
          undefined,
          director,
        );
        assertEquals(qAfterMetaRefresh.items.find((i) => i.number === 12)?.action, "ready");
        // Pure metadata refresh of pr.base does NOT spuriously wake observeWait
        const savedBeforeMetaWait = await readRun(run.runId, director);
        assert("record" in savedBeforeMetaWait);
        prs.get(12)!.reportedBase = gitRepo.devA; // flip reportedBase back to A while live tip is still B
        const waitMeta = await observeWait(savedBeforeMetaWait.record, pullRequestSource);
        assertEquals(waitMeta.changed, false);
        prs.get(12)!.reportedBase = gitRepo.devB;

        // 4. RETARGET TO ANOTHER BRANCH AT THE SAME COMMIT (dev -> release/same-tip, both at devB!)
        prs.get(12)!.baseBranch = "release/same-tip";
        const qAfterRetarget = await refreshReviewQueue(
          run.runId,
          makeQueueSource(),
          undefined,
          director,
        );
        assertEquals(qAfterRetarget.items.find((i) => i.number === 12)?.action, "review");
        const savedAfterRetarget = await readRun(run.runId, director);
        assert("record" in savedAfterRetarget);
        assertEquals(
          savedAfterRetarget.record.reviewReceipts?.some((r) => r.number === 12) ?? false,
          false,
        );
        // Old contributor attestation digest is also invalidated on retarget!
        await assertRejects(
          () =>
            assessedPrDetails(run.runId, { repo: REPO, number: 12 }, director, attributionSource),
          Error,
          "changed",
        );
        // Restore PR #12 to dev and re-approve on dev@devB for later "After each merge" check
        prs.get(12)!.baseBranch = "dev";

        // 5. BEHIND PR #11 (reports stale A, lacks devB): contributor check -> repair checkout -> repair handoff -> repair completion -> review!
        const c11 = await challengePrAttribution(
          run.runId,
          { repo: REPO, number: 11 },
          director,
          attributionSource,
        );
        assertEquals(c11.facts.commits, [gitRepo.headBehind]);
        await attestPrAttribution(
          run.runId,
          { repo: REPO, number: 11 },
          {
            digest: c11.digest,
            contributors: [{ commit: gitRepo.headBehind, source: "body", model: "Terra" }],
          },
          director,
          attributionSource,
        );
        const repairCheckoutDeps = {
          absent: () => Promise.resolve(true),
          verify: () => Promise.resolve("c".repeat(64)),
          realPath: (p: string | URL) => Promise.resolve(String(p)),
          git: (_cwd: string, args: string[]) => {
            if (args[0] === "remote") {
              return Promise.resolve({ code: 0, stdout: `https://github.com/${REPO}.git` });
            }
            if (args[0] === "show-ref") return Promise.resolve({ code: 1, stdout: "" });
            if (args[0] === "fetch" || args[0] === "worktree") {
              return Promise.resolve({ code: 0, stdout: "" });
            }
            if (args[0] === "rev-parse") {
              return Promise.resolve({
                code: 0,
                stdout: args[1] === "--verify" ? gitRepo.headBehind : "/tmp/common-git",
              });
            }
            if (args[0] === "symbolic-ref") {
              return Promise.resolve({ code: 0, stdout: "fix-pr/11" });
            }
            return Promise.resolve({ code: 1, stdout: "" });
          },
        };
        const checkout11 = await prepareRepairCheckout(
          run.runId,
          REPO,
          11,
          makeQueueSource(true),
          director,
          repairCheckoutDeps,
        );
        assertEquals(checkout11.baseTip, gitRepo.devB);
        assertEquals(checkout11.head, gitRepo.headBehind);
        const reserved = await readRun(run.runId, director);
        assert("record" in reserved);
        const claim = reserved.record.repairCheckouts?.find((c) => c.id === checkout11.claimId);
        assert(claim);
        assertEquals(claim.assignmentOnly, queueMode === "urgent" ? true : undefined);
        assertEquals(
          claim.linkedIssues,
          queueMode === "urgent" ? [`${REPO.toLowerCase()}#111`] : undefined,
        );

        const repair11 = await preparePrHandoff(
          run.runId,
          {
            repository: REPO,
            number: 11,
            skill: "fix-pr",
            worker: { tool: "codex", model: "gpt-6-luna", effort: "high" },
            worktree: checkout11.path,
            instructions: "Rebase PR 11 onto live dev.",
          },
          makeHandoffSource(),
          director,
        );
        const consumed = await readRun(run.runId, director);
        assert("record" in consumed);
        assertEquals(
          consumed.record.repairCheckouts?.find((c) => c.id === claim.id)?.status,
          "consumed",
        );
        await recordOutcome(run.runId, repair11.key, repair11.handoffId, {
          reportedModel: "gpt-6-luna",
          observedEffort: "high",
          sessionRef: "019a0000-0000-7000-8000-000000000011",
          turnStatus: "finished",
        }, director);
        await recordAssignmentProgress(run.runId, repair11.key, repair11.handoffId, {
          worktree: checkout11.path,
          worktreeDigest: "c".repeat(64),
        }, director);
        // Repair pushes headRepaired (contains devB) while PR metadata STILL reports stale devA
        prs.get(11)!.head = gitRepo.headRepaired;
        prs.get(11)!.comments.push({
          id: "IC_fix_11",
          createdAt: new Date().toISOString(),
          body: "Rebased onto dev\n\n🤖 Fixed by Codex — GPT-6 Luna",
        });
        assertEquals(
          (await finishPrHandoff(
            run.runId,
            repair11.key,
            repair11.handoffId,
            makeHandoffSource(),
            director,
          )).status,
          "completed",
        );

        // After verified repair, PR #11 is evaluated afresh -> review -> completed -> ready!
        const qAfterRepair11 = await refreshReviewQueue(
          run.runId,
          makeQueueSource(),
          undefined,
          director,
        );
        assertEquals(qAfterRepair11.items.find((i) => i.number === 11)?.action, "review");
        const c11Repaired = await challengePrAttribution(
          run.runId,
          { repo: REPO, number: 11 },
          director,
          attributionSource,
        );
        assertEquals(c11Repaired.facts.commits, [gitRepo.headRepaired]);
        await attestPrAttribution(
          run.runId,
          { repo: REPO, number: 11 },
          {
            digest: c11Repaired.digest,
            contributors: [{
              commit: gitRepo.headRepaired,
              source: "comment:IC_fix_11",
              model: "Luna",
            }],
          },
          director,
          attributionSource,
        );
        const review11 = await preparePrHandoff(
          run.runId,
          {
            repository: REPO,
            number: 11,
            skill: "pr-review",
            worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
            worktree: "/tmp/review-11",
            instructions: "Review repaired PR 11.",
          },
          makeHandoffSource(),
          director,
        );
        await recordOutcome(run.runId, review11.key, review11.handoffId, {
          reportedModel: "gpt-6.3-astra",
          observedEffort: "high",
          sessionRef: SESSION_A,
          turnStatus: "finished",
        }, director);
        const capture11 = await captureReviewPost(
          run.runId,
          review11.handoffId,
          REPO,
          11,
          gitRepo.headRepaired,
          APPROVED_REVIEW_BODY,
          director,
          pullRequestSource,
          identity,
        );
        prs.get(11)!.reviews.push({
          body: APPROVED_REVIEW_BODY,
          submittedAt: new Date().toISOString(),
          commit: { oid: gitRepo.headRepaired },
        });
        await saveReviewPost(capture11, director, pullRequestSource, identity);
        assertEquals(
          (await finishPrHandoff(
            run.runId,
            review11.key,
            review11.handoffId,
            makeHandoffSource(),
            director,
          )).status,
          "completed",
        );
        const qReady11 = await refreshReviewQueue(
          run.runId,
          makeQueueSource(),
          undefined,
          director,
        );
        assertEquals(qReady11.items.find((i) => i.number === 11)?.action, "ready");

        // 6. REPEAT BOTH CASES WITH B REPORTED (reportedBase === liveTip)
        prs.get(13)!.reportedBase = gitRepo.relB; // behind head relBehind, but relB reported
        prs.get(14)!.reportedBase = gitRepo.relB; // current head relCurrent, relB reported
        const qEqualReported = await refreshReviewQueue(
          run.runId,
          makeQueueSource(),
          undefined,
          director,
        );
        assertEquals(qEqualReported.items.find((i) => i.number === 13)?.action, "repair-base");
        assertEquals(qEqualReported.items.find((i) => i.number === 14)?.action, "review");

        // 7. AFTER EACH MERGE: verify unchanged devB waits normally (two consecutive calls),
        //    then dev advances from devB to devC and monitor wakes in BOTH prs AND urgent modes!
        const savedBeforeMerge = await readRun(run.runId, director);
        assert("record" in savedBeforeMerge);
        for (let waitRun = 0; waitRun < 2; waitRun++) {
          let idleNow = 0, idleSleeps = 0;
          const idleResult = await monitorWait(savedBeforeMerge.record, pullRequestSource, {
            now: () => idleNow,
            sleep: (ms) => {
              idleNow += ms;
              idleSleeps++;
              return Promise.resolve();
            },
          });
          assertEquals(idleResult, "timeout");
          assertEquals(idleSleeps, 12);
          assertEquals(idleNow, 60 * 60_000);
        }
        const devC = await (async () => {
          await git(gitRepo.dir, "checkout", "dev");
          await Deno.writeTextFile(join(gitRepo.dir, "dev.txt"), "A\nB\nC\n");
          await git(gitRepo.dir, "add", "dev.txt");
          await git(gitRepo.dir, "commit", "-m", "dev C");
          return await git(gitRepo.dir, "rev-parse", "HEAD");
        })();
        let polls = 0;
        const movingMonitorSource = {
          ...pullRequestSource,
          baseTip: (_repo: string, branch: string) => {
            if (branch === "dev") {
              return Promise.resolve(++polls >= 2 ? devC : gitRepo.devB);
            }
            return pullRequestSource.baseTip(_repo, branch);
          },
        };
        let now = 0;
        const monitorResult = await monitorWait(savedBeforeMerge.record, movingMonitorSource, {
          now: () => now,
          sleep: (ms) => {
            now += ms;
            return Promise.resolve();
          },
        });
        assertEquals(monitorResult, "changed");
        assertEquals(now, 5 * 60_000);

        // Advance live dev tip to devC (PR #11 still reports stale devA)
        liveTips.dev = devC;
        // Simulate restart / recovery in SESSION_B: resumeAndReconcile reads live tips and drops stale approval!
        await fx.session(SESSION_B);
        await fx.invocation(SESSION_B, `resume ${run.runId}`);
        const resumedDirector = fx.options(SESSION_B);
        const resumedQueueSource = makeQueueSource(false, resumedDirector);
        const reconciled = await resumeAndReconcile(
          run.runId,
          {
            queue: resumedQueueSource,
            inspect: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
            ...(queueMode === "urgent"
              ? {
                discover: () =>
                  Promise.resolve({
                    selected: [],
                    issues: [],
                    children: [],
                    dependencies: [],
                    cycles: [],
                    unverified: [],
                    dependencyClear: [],
                    selectedComplete: true,
                  }),
                plan: () =>
                  Promise.resolve({
                    places: 2,
                    active: [],
                    manual: [],
                    contributors: {},
                    choices: {},
                    reviewerSlots: {},
                  }),
              }
              : {}),
          },
          resumedDirector,
        );
        assertEquals(reconciled.kind, "reconciled");
        const afterRestart = await readRun(run.runId, resumedDirector);
        assert("record" in afterRestart);
        assertEquals(
          afterRestart.record.reviewReceipts?.some((r) => r.number === 11) ?? false,
          false,
        );
        const queueAfterRestart = afterRestart.record.reviewQueue as {
          items: Array<{ number: number; action: string }>;
          ready: number;
        };
        assertEquals(queueAfterRestart.ready, 0);
        // PR #11 fell behind devC -> immediately enters repair-base after restart!
        assertEquals(queueAfterRestart.items.find((i) => i.number === 11)?.action, "repair-base");

        // Verify ownership / active worker / denied repair access / missing ownership flags
        checkedOutBranch = "feature/rel-behind";
        checkedOutHead = gitRepo.relBehind;
        const qActive = await refreshReviewQueue(
          run.runId,
          resumedQueueSource,
          undefined,
          resumedDirector,
        );
        assertEquals(qActive.items.find((i) => i.number === 13)?.action, "active");
        checkedOutBranch = "dev";
        checkedOutHead = devC;

        failWorktreeList = true;
        const qMissingOwn = await refreshReviewQueue(
          run.runId,
          resumedQueueSource,
          undefined,
          resumedDirector,
        );
        assertEquals(qMissingOwn.items.find((i) => i.number === 13)?.action, "blocked");
        assert(
          qMissingOwn.items.find((i) => i.number === 13)?.reason.includes("ownership"),
        );
        failWorktreeList = false;

        prs.get(13)!.pushAllowed = false;
        const qDenied = await refreshReviewQueue(
          run.runId,
          resumedQueueSource,
          undefined,
          resumedDirector,
        );
        assertEquals(qDenied.items.find((i) => i.number === 13)?.action, "blocked");
        await assertRejects(
          () => prepareRepairCheckout(run.runId, REPO, 13, resumedQueueSource, resumedDirector),
          Error,
          "verified unowned repair",
        );
      }),
  );
}

Deno.test("indeterminate evidence fails closed on affected PR while unrelated PR proceeds", () =>
  withDirectorFixture(async (fx) => {
    const gitRepo = await createDisposableRepo(fx.root);
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = fx.options(SESSION_A);
    const home = fx.env(SESSION_A).HOME;
    await Deno.mkdir(join(home, "WebJamApps/web-jam-tools"), { recursive: true });

    const run = await startRun({ kind: "prs", repository: REPO, goal: "PRs" }, director);
    const liveTips: Record<string, string> = {
      dev: gitRepo.devB,
      "release/1.0": gitRepo.relB,
      "dev-rewritten": gitRepo.rewrittenB,
    };
    const unrelatedPr: SimulatedPr = {
      number: 99,
      title: "Unrelated healthy PR",
      state: "open",
      draft: false,
      headBranch: "feature/rel-current",
      head: gitRepo.relCurrent,
      reportedBase: gitRepo.relA,
      baseBranch: "release/1.0",
      body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
      reviews: [],
      comments: [],
      pushAllowed: true,
    };
    let affected: SimulatedPr = {
      number: 50,
      title: "Affected PR",
      state: "open",
      draft: false,
      headBranch: "feature/behind",
      head: gitRepo.headBehind,
      reportedBase: gitRepo.devA,
      baseBranch: "dev-rewritten", // force-rewritten target: devA is NOT ancestor of rewrittenB!
      body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
      reviews: [],
      comments: [],
      pushAllowed: true,
    };

    let readCount50 = 0;
    let mutateHeadMidCheck = false;
    let mutateTipMidCheck = false;
    let tipReads50 = 0;
    let refreshBaseMidCheck = false;

    const toPr = (
      item: SimulatedPr,
      overrideHead?: string,
      overrideBase?: string,
    ): PullRequest => ({
      repository: REPO,
      number: item.number,
      title: item.title,
      state: item.state,
      draft: item.draft,
      owner: "author",
      headRepository: REPO,
      headBranch: item.headBranch,
      head: overrideHead ?? item.head,
      baseBranch: item.baseBranch,
      base: overrideBase ?? item.reportedBase,
    });

    const pullRequestSource = {
      open: () => Promise.resolve([toPr(affected), toPr(unrelatedPr)]),
      read: (_repo: string, number: number) => {
        if (number === 99) return Promise.resolve(toPr(unrelatedPr));
        if (number === 50) {
          readCount50++;
          if (mutateHeadMidCheck && readCount50 >= 2) {
            return Promise.resolve(toPr(affected, gitRepo.headCurrent));
          }
          if (refreshBaseMidCheck && readCount50 >= 2) {
            return Promise.resolve(toPr(affected, undefined, gitRepo.devB));
          }
          return Promise.resolve(toPr(affected));
        }
        return Promise.reject(new Error("missing"));
      },
      baseTip: (_repo: string, branch: string) => {
        if (mutateTipMidCheck && branch === "dev") {
          return Promise.resolve(++tipReads50 >= 2 ? gitRepo.devB : gitRepo.devA);
        }
        const tip = liveTips[branch];
        return tip ? Promise.resolve(tip) : Promise.reject(new Error("no branch"));
      },
    };

    const queueRead: QueueRead = async (command, args) => {
      if (command === "git") {
        if (args[0] === "remote") return { code: 0, stdout: `https://github.com/${REPO}.git\n` };
        if (args[0] === "worktree") {
          return {
            code: 0,
            stdout: `worktree /tmp/repo\0HEAD ${gitRepo.devB}\0branch refs/heads/dev\0\0`,
          };
        }
        return { code: 1, stdout: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        const num = Number(args[2]);
        const item = num === 99 ? unrelatedPr : affected;
        const baseForView = num === 50 && refreshBaseMidCheck && readCount50 >= 2
          ? gitRepo.devB
          : item.reportedBase;
        return {
          code: 0,
          stdout: JSON.stringify({
            number: item.number,
            state: "OPEN",
            headRefName: item.headBranch,
            headRefOid: item.head,
            headRepository: { nameWithOwner: REPO },
            baseRefName: item.baseBranch,
            baseRefOid: baseForView,
            mergeable: "MERGEABLE",
            reviews: item.reviews,
            comments: item.comments,
            statusCheckRollup: [{
              __typename: "CheckRun",
              name: "build",
              status: "COMPLETED",
              conclusion: "SUCCESS",
            }],
          }),
        };
      }
      if (args[0] === "api" && args[1]?.includes("/compare/")) {
        const [base, head] = args[1].split("/compare/")[1].split("...");
        if (
          affected.failCompare &&
          (head === affected.head ||
            base === affected.reportedBase && head === liveTips[affected.baseBranch])
        ) return { code: 1, stdout: "" };
        if (affected.badCompare && head === affected.head) {
          return {
            code: 0,
            stdout: JSON.stringify({
              base_commit: { sha: base },
              merge_base_commit: { sha: base },
              status: "diverged",
            }),
          };
        }
        return { code: 0, stdout: JSON.stringify(await gitRepo.compare(base, head)) };
      }
      if (args[0] === "api" && args[1] === `repos/${REPO}`) {
        return { code: 0, stdout: JSON.stringify({ permissions: { push: true } }) };
      }
      return { code: 1, stdout: "" };
    };

    const source = githubQueueSource(
      run.runId,
      director,
      pullRequestSource,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      (pr, tip, rec, h, _run, sc, cc, src) =>
        githubQueueFacts(pr, tip, rec, h, queueRead, sc, cc, src),
      (p) => Promise.resolve(String(p)),
    );

    // Case 1: Force-rewritten target (unrelated reported base) -> blocked with named failed check, PR #99 proceeds
    const qRewritten = await refreshReviewQueue(run.runId, source, undefined, director);
    const d50Rewritten = qRewritten.items.find((i) => i.number === 50);
    assertEquals(d50Rewritten?.action, "blocked");
    assert(d50Rewritten?.reason.includes("unrelated history"));
    assertEquals(qRewritten.items.find((i) => i.number === 99)?.action, "review");
    await assertRejects(() => prepareRepairCheckout(run.runId, REPO, 50, source, director));

    // Case 2: Failed comparison -> blocked with named failure, PR #99 proceeds
    affected = { ...affected, baseBranch: "dev", failCompare: true };
    const qFailedCompare = await refreshReviewQueue(run.runId, source, undefined, director);
    assertEquals(qFailedCompare.items.find((i) => i.number === 50)?.action, "blocked");
    assertEquals(qFailedCompare.items.find((i) => i.number === 99)?.action, "review");
    await assertRejects(() => prepareRepairCheckout(run.runId, REPO, 50, source, director));

    // Case 3: Inconsistent comparison -> blocked with named failure, PR #99 proceeds
    affected = { ...affected, failCompare: false, badCompare: true };
    const qBadCompare = await refreshReviewQueue(run.runId, source, undefined, director);
    const d50Bad = qBadCompare.items.find((i) => i.number === 50);
    assertEquals(d50Bad?.action, "blocked");
    assert(d50Bad?.reason.includes("inconsistent"));
    assertEquals(qBadCompare.items.find((i) => i.number === 99)?.action, "review");

    // Case 4: Head changes during inspection -> discarded & held, PR #99 proceeds
    affected = { ...affected, badCompare: false };
    readCount50 = 0;
    mutateHeadMidCheck = true;
    const qMovingHead = await refreshReviewQueue(run.runId, source, undefined, director);
    assertEquals(qMovingHead.items.find((i) => i.number === 50)?.action, "blocked");
    assertEquals(qMovingHead.items.find((i) => i.number === 99)?.action, "review");
    mutateHeadMidCheck = false;

    // Case 4b: Live target tip moves during inspection -> discarded & held, PR #99 proceeds
    tipReads50 = 0;
    mutateTipMidCheck = true;
    const qMovingTip = await refreshReviewQueue(run.runId, source, undefined, director);
    assertEquals(qMovingTip.items.find((i) => i.number === 50)?.action, "blocked");
    assertEquals(qMovingTip.items.find((i) => i.number === 99)?.action, "review");
    mutateTipMidCheck = false;

    // Case 5: Reported base refreshes mid-inspection (A -> B while head & tip unchanged) -> obtains consistent pair and succeeds!
    readCount50 = 0;
    refreshBaseMidCheck = true;
    const qConsistentPair = await refreshReviewQueue(run.runId, source, undefined, director);
    assertEquals(qConsistentPair.items.find((i) => i.number === 50)?.action, "repair-base");
    assertEquals(qConsistentPair.items.find((i) => i.number === 99)?.action, "review");
    refreshBaseMidCheck = false;

    // Case 6: Malformed commit in reviewQueue fails closed
    const badShaQueue = reviewQueue([{
      pullRequest: { ...toPr(affected), base: "not-a-sha" },
      currentBaseTip: gitRepo.devB,
      activeAuthor: false,
      repairInProgress: false,
      repairAccess: "allowed",
    }]);
    assertEquals(badShaQueue.items[0].action, "blocked");
    assertEquals(badShaQueue.uncertain, 1);
  }));

Deno.test("githubPrAttributionSource verifies actual commit range when reported base lags live tip", () =>
  withDirectorFixture(async (fx) => {
    const gitRepo = await createDisposableRepo(fx.root);
    const bin = join(fx.root, "bin");
    await Deno.mkdir(bin, { recursive: true });
    // PR #12 has headCurrent (rebased on devB) while reporting stale devA.
    // gh pr view reports [devB, headCurrent], while compare(devB...headCurrent) has ONLY [headCurrent]!
    const prPayload = {
      number: 12,
      title: "Rebased PR",
      state: "open",
      draft: false,
      merged_at: null,
      user: { login: "author" },
      head: { sha: gitRepo.headCurrent, ref: "feature/current", repo: { full_name: REPO } },
      base: { sha: gitRepo.devA, ref: "dev", repo: { full_name: REPO } },
    };
    const detailsPayload = {
      number: 12,
      state: "OPEN",
      headRefName: "feature/current",
      headRefOid: gitRepo.headCurrent,
      headRepository: { nameWithOwner: REPO },
      baseRefName: "dev",
      baseRefOid: gitRepo.devA,
      body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
      commits: [{ oid: gitRepo.devB }, { oid: gitRepo.headCurrent }],
      comments: [],
    };
    const baseCompare = await gitRepo.compare(gitRepo.devA, gitRepo.devB);
    const headCompare = await gitRepo.compare(gitRepo.devB, gitRepo.headCurrent);
    const rewrittenCompare = await gitRepo.compare(gitRepo.devA, gitRepo.rewrittenB);

    await Deno.writeTextFile(join(fx.root, "pr.json"), JSON.stringify(prPayload));
    await Deno.writeTextFile(join(fx.root, "tip.json"), JSON.stringify({ sha: gitRepo.devB }));
    await Deno.writeTextFile(join(fx.root, "details.json"), JSON.stringify(detailsPayload));
    await Deno.writeTextFile(join(fx.root, "base-cmp.json"), JSON.stringify(baseCompare));
    await Deno.writeTextFile(join(fx.root, "head-cmp.json"), JSON.stringify(headCompare));
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh
case "$1 $2" in
  'api repos/${REPO}/pulls/12') cat '${fx.root}/pr.json' ;;
  'api repos/${REPO}/commits/dev') cat '${fx.root}/tip.json' ;;
  'api repos/${REPO}/compare/${gitRepo.devA}...'*) cat '${fx.root}/base-cmp.json' ;;
  'api repos/${REPO}/compare/${gitRepo.devB}...'*) cat '${fx.root}/head-cmp.json' ;;
  'pr view') cat '${fx.root}/details.json' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    const oldPath = Deno.env.get("PATH");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    try {
      const source = githubPrAttributionSource();
      const facts = await source.read({ repo: REPO, number: 12 });
      assertEquals(facts.head, gitRepo.headCurrent);
      assertEquals(facts.baseBranch, "dev");
      assertEquals(facts.baseTip, gitRepo.devB);
      // Actual commit range excludes devB!
      assertEquals(facts.commits, [gitRepo.headCurrent]);

      // Force-rewritten target (unrelated reported base) must refuse!
      await Deno.writeTextFile(
        join(fx.root, "tip.json"),
        JSON.stringify({ sha: gitRepo.rewrittenB }),
      );
      await Deno.writeTextFile(join(fx.root, "base-cmp.json"), JSON.stringify(rewrittenCompare));
      await assertRejects(
        () => source.read({ repo: REPO, number: 12 }),
        Error,
        "unrelated history",
      );

      // Reported base refreshing between reads (A -> B while head and live tip stay unchanged) obtains a consistent pair!
      await Deno.writeTextFile(join(fx.root, "tip.json"), JSON.stringify({ sha: gitRepo.devB }));
      await Deno.writeTextFile(
        join(fx.root, "pr-refreshed.json"),
        JSON.stringify({ ...prPayload, base: { ...prPayload.base, sha: gitRepo.devB } }),
      );
      await Deno.writeTextFile(
        join(fx.root, "details-refreshed.json"),
        JSON.stringify({ ...detailsPayload, baseRefOid: gitRepo.devB }),
      );
      await Deno.writeTextFile(
        join(bin, "gh"),
        `#!/bin/sh
case "$1 $2" in
  'api repos/${REPO}/pulls/12')
    if [ -f '${fx.root}/pr-seen' ]; then cat '${fx.root}/pr-refreshed.json'; else touch '${fx.root}/pr-seen'; cat '${fx.root}/pr.json'; fi ;;
  'api repos/${REPO}/commits/dev') cat '${fx.root}/tip.json' ;;
  'api repos/${REPO}/compare/${gitRepo.devB}...'*) cat '${fx.root}/head-cmp.json' ;;
  'pr view') cat '${fx.root}/details-refreshed.json' ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o700 },
      );
      const refreshedFacts = await source.read({ repo: REPO, number: 12 });
      assertEquals(refreshedFacts.baseTip, gitRepo.devB);
      assertEquals(refreshedFacts.commits, [gitRepo.headCurrent]);
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));

Deno.test("pull_request_refresh drops approval on retarget at same commit and keeps approval on metadata refresh", async () => {
  const a = "a".repeat(40), b = "b".repeat(40), head = "c".repeat(40);
  const pr: PullRequest = {
    repository: REPO,
    number: 1,
    title: "PR 1",
    state: "open",
    draft: false,
    owner: "author",
    headRepository: REPO,
    head,
    base: a,
    baseBranch: "dev",
  };
  const previous: TrackedPullRequest[] = [{
    pullRequest: pr,
    baseTip: b,
    approval: { head, baseBranch: "dev", baseTip: b, reviewer: "Codex — GPT-6.3 Astra" },
  }];
  // Metadata refresh: pr.base changes from a -> b while head, baseBranch, baseTip stay unchanged -> approval SURVIVES!
  const refreshed = await refreshPullRequests(
    {
      open: () => Promise.resolve([{ ...pr, base: b }]),
      read: () => Promise.reject(new Error("unexpected")),
      baseTip: () => Promise.resolve(b),
    },
    REPO,
    previous,
  );
  assertEquals(refreshed[0].approval, {
    head,
    baseBranch: "dev",
    baseTip: b,
    reviewer: "Codex — GPT-6.3 Astra",
  });
  // Retarget to release/same-tip at the EXACT SAME commit b -> approval DROPS!
  const retargeted = await refreshPullRequests(
    {
      open: () => Promise.resolve([{ ...pr, base: b, baseBranch: "release/same-tip" }]),
      read: () => Promise.reject(new Error("unexpected")),
      baseTip: () => Promise.resolve(b),
    },
    REPO,
    refreshed,
  );
  assertEquals(retargeted[0].approval, undefined);
});

for (const kind of ["epic", "urgent"] as const) {
  Deno.test(
    `monitorWait uses verified receipt over stale ${kind} issue assignment and wakes on C`,
    async () => {
      const a = "a".repeat(40),
        b = "b".repeat(40),
        c = "c".repeat(40),
        headA = "1".repeat(40),
        headB = "2".repeat(40);
      const scope: RunScope = kind === "epic"
        ? { kind: "epic", repository: REPO, epic: 2352, goal: "Epic" }
        : { kind: "urgent", repository: REPO, goal: "Urgent" };
      const record = newRunRecord({
        runId: "20261220T120000Z-12345678",
        scope,
        coordinator: { sessionId: "session", author: "Codex — GPT-6.3 Astra" },
        now: "2026-12-20T12:00:00.000Z",
      });
      record.assignments.push(
        {
          key: `${REPO}#101`,
          repository: REPO,
          number: 101,
          skill: "work-issue",
          worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
          status: "completed",
          handoffs: [],
          pullRequest: {
            number: 11,
            verifiedHead: headA,
            baseBranch: "dev",
            reportedBase: a,
            baseTip: a,
          },
          endedReason: "Verified worker pull request is ready for review",
        },
        {
          key: `pr:${REPO}#11`,
          repository: REPO,
          number: 11,
          targetKind: "pr",
          skill: "fix-pr",
          worker: { tool: "codex", model: "gpt-6.1-luna", effort: "high" },
          status: "completed",
          handoffs: [],
          pullRequest: { number: 11, verifiedHead: headB },
          prAction: {
            head: headA,
            baseBranch: "dev",
            baseTip: b,
            promptDigest: "d".repeat(64),
            worktree: "/tmp/fix",
            worktreeDigest: "e".repeat(64),
            action: "repair-base",
            reviewer: "Astra",
          },
          endedReason: "Verified PR action result",
        },
      );
      record.reviewReceipts = [{
        repository: REPO,
        number: 11,
        head: headB,
        baseBranch: "dev",
        baseTip: b,
        reviewer: "Codex — GPT-6.3 Astra",
        approved: true,
      }];
      record.reviewQueue = {
        items: [{ repository: REPO, number: 11, action: "ready", reason: "Approved" }],
      };

      let liveTip = b;
      const pr: PullRequest = {
        repository: REPO,
        number: 11,
        title: "Repaired and approved PR",
        state: "open",
        draft: false,
        owner: "author",
        headRepository: REPO,
        headBranch: "feature/repaired",
        head: headB,
        baseBranch: "dev",
        base: a,
      };
      const source = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(liveTip),
      };

      // Two consecutive waits on unchanged B both wait the full hour instead of waking at t=0.
      for (let call = 0; call < 2; call++) {
        let now = 0, sleeps = 0;
        const result = await monitorWait(record, source, {
          now: () => now,
          sleep: (ms) => {
            now += ms;
            sleeps++;
            return Promise.resolve();
          },
        });
        assertEquals(result, "timeout");
        assertEquals(sleeps, 12);
        assertEquals(now, 60 * 60_000);
      }

      // Advancing dev from B to C on poll 2 wakes the monitor at 10 minutes.
      let tipReads = 0;
      let wakeNow = 0, wakeSleeps = 0;
      const wakeResult = await monitorWait(record, {
        ...source,
        baseTip: () => Promise.resolve(++tipReads >= 3 ? c : b),
      }, {
        now: () => wakeNow,
        sleep: (ms) => {
          wakeNow += ms;
          wakeSleeps++;
          return Promise.resolve();
        },
      });
      assertEquals(wakeResult, "changed");
      assertEquals(wakeSleeps, 2);
      assertEquals(wakeNow, 10 * 60_000);

      // Already moved to C before waiting wakes immediately.
      liveTip = c;
      assertEquals((await observeWait(record, source)).changed, true);
    },
  );
}

Deno.test("contradictory ancestry and non-string status are refused before repair checkout", () =>
  withDirectorFixture(async (fx) => {
    const gitRepo = await createDisposableRepo(fx.root);
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = fx.options(SESSION_A);
    const home = fx.env(SESSION_A).HOME;
    await Deno.mkdir(join(home, "WebJamApps/web-jam-tools"), { recursive: true });

    const run = await startRun({ kind: "prs", repository: REPO, goal: "PRs" }, director);
    const tipB = gitRepo.devB;
    const headC = gitRepo.headBehind;
    const ancestorA = gitRepo.devA;
    let currentHead = headC;
    let comparePayload: unknown = {};

    const currentPr = (): PullRequest => ({
      repository: REPO,
      number: 60,
      title: "Contradictory ancestry PR",
      state: "open",
      draft: false,
      owner: "author",
      headRepository: REPO,
      headBranch: "feature/behind",
      head: currentHead,
      baseBranch: "dev",
      base: tipB,
    });

    const pullRequestSource = {
      open: () => Promise.resolve([currentPr()]),
      read: () => Promise.resolve(currentPr()),
      baseTip: () => Promise.resolve(tipB),
    };

    const queueRead: QueueRead = (command, args) => {
      if (command === "git") {
        if (args[0] === "remote") {
          return Promise.resolve({ code: 0, stdout: `https://github.com/${REPO}.git\n` });
        }
        if (args[0] === "worktree") {
          return Promise.resolve({
            code: 0,
            stdout: `worktree /tmp/repo\0HEAD ${ancestorA}\0branch refs/heads/dev\0\0`,
          });
        }
        return Promise.resolve({ code: 1, stdout: "" });
      }
      if (args[0] === "pr" && args[1] === "view") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            number: 60,
            state: "OPEN",
            headRefName: "feature/behind",
            headRefOid: currentHead,
            headRepository: { nameWithOwner: REPO },
            baseRefName: "dev",
            baseRefOid: tipB,
            mergeable: "MERGEABLE",
            reviews: [],
            comments: [],
            statusCheckRollup: [{
              __typename: "CheckRun",
              name: "build",
              status: "COMPLETED",
              conclusion: "SUCCESS",
            }],
          }),
        });
      }
      if (args[0] === "api" && args[1]?.includes("/compare/")) {
        return Promise.resolve({ code: 0, stdout: JSON.stringify(comparePayload) });
      }
      if (args[0] === "api" && args[1] === `repos/${REPO}`) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ permissions: { push: true } }),
        });
      }
      return Promise.resolve({ code: 1, stdout: "" });
    };

    const source = githubQueueSource(
      run.runId,
      director,
      pullRequestSource,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      (pr, tip, rec, h, _run, sc, cc, src) =>
        githubQueueFacts(pr, tip, rec, h, queueRead, sc, cc, src),
      (p) => Promise.resolve(String(p)),
    );

    const cases: Array<{ label: string; head: string; payload: unknown; expectedReason: string }> =
      [
        {
          label: "behind with merge base A instead of head C",
          head: headC,
          payload: {
            base_commit: { sha: tipB },
            merge_base_commit: { sha: ancestorA },
            status: "behind",
          },
          expectedReason: "Branch ancestry is inconsistent",
        },
        {
          label: "diverged with merge base C equal to head",
          head: headC,
          payload: {
            base_commit: { sha: tipB },
            merge_base_commit: { sha: headC },
            status: "diverged",
          },
          expectedReason: "Branch ancestry is inconsistent",
        },
        {
          label: "same IDs with behind direction",
          head: tipB,
          payload: {
            base_commit: { sha: tipB },
            merge_base_commit: { sha: tipB },
            status: "behind",
          },
          expectedReason: "Branch ancestry is inconsistent",
        },
        {
          label: "non-string status array coerced previously",
          head: headC,
          payload: {
            base_commit: { sha: tipB },
            merge_base_commit: { sha: headC },
            status: ["behind"],
          },
          expectedReason: "Branch ancestry is unreadable",
        },
      ];

    for (const testCase of cases) {
      currentHead = testCase.head;
      comparePayload = testCase.payload;
      const queue = await refreshReviewQueue(run.runId, source, undefined, director);
      assertEquals(queue.items[0].action, "blocked", testCase.label);
      assertEquals(queue.items[0].reason, testCase.expectedReason, testCase.label);
      await assertRejects(
        () => prepareRepairCheckout(run.runId, REPO, 60, source, director),
      );
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.repairCheckouts, undefined, testCase.label);
    }
  }));

Deno.test("guarded review post verifies reported-base ancestry before capture and on save with zero writes on failure", () =>
  withDirectorFixture(async (fx) => {
    const gitRepo = await createDisposableRepo(fx.root);
    await fx.session(SESSION_A);
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.3-astra", effort: "high" },
      }) + "\n",
      { append: true },
    );
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9] }),
      allowanceMinimums: { codex: 0.1 },
    });
    const run = await startRun({ kind: "prs", repository: REPO, goal: "PRs" }, director);

    const head = gitRepo.headCurrent;
    const tip = gitRepo.devB;
    let reportedBase: string = gitRepo.devA;
    let includeCompare = true;
    let readCalls = 0;

    const currentPr = (): PullRequest => ({
      repository: REPO,
      number: 7,
      title: "Current PR",
      state: "open",
      draft: false,
      owner: "author",
      headRepository: REPO,
      headBranch: "feature/current",
      head,
      baseBranch: "dev",
      base: reportedBase,
    });

    const makePrs = () => ({
      open: () => Promise.resolve([currentPr()]),
      read: () => Promise.resolve(currentPr()),
      baseTip: () => Promise.resolve(tip),
      ...(includeCompare
        ? {
          compare: (_repo: string, base: string, target: string) => gitRepo.compare(base, target),
        }
        : {}),
    });

    await refreshPullRequestRun(run.runId, makePrs(), director);
    const attribution = {
      read: () =>
        Promise.resolve({
          ref: { repo: REPO, number: 7 },
          head,
          baseBranch: "dev",
          baseTip: tip,
          body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
          commits: [head],
          comments: [],
        }),
      label: () => Promise.resolve("Terra"),
    };
    const challenge = await challengePrAttribution(
      run.runId,
      { repo: REPO, number: 7 },
      director,
      attribution,
    );
    await attestPrAttribution(
      run.runId,
      { repo: REPO, number: 7 },
      {
        digest: challenge.digest,
        contributors: [{ commit: head, source: "body", model: "Terra" }],
      },
      director,
      attribution,
    );
    const queue = {
      inspect: () =>
        Promise.resolve({
          pullRequest: currentPr(),
          currentBaseTip: tip,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: {
            head,
            baseBranch: "dev",
            baseTip: tip,
            reportedBase: gitRepo.devA,
            reportedBaseState: "ancestor" as const,
            state: "current" as const,
          },
          version: { head, baseBranch: "dev", baseTip: tip, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            baseBranch: "dev",
            baseTip: tip,
            reviewedHead: "",
            reviewedBaseBranch: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
    };
    const handoffSource = githubPrHandoffSource(run.runId, director, {
      attribution,
      pullRequests: makePrs(),
      queue,
      native: () => Promise.resolve([]),
      capacity: () => Promise.resolve(true),
      ranks: () => Promise.resolve({ terra: 1, astra: 2 }),
      effort: () => Promise.resolve(["high"]),
      fingerprint: () => Promise.resolve("c".repeat(64)),
      workerAuthor: () => Promise.resolve("Codex — GPT-6.3 Astra"),
      command: () => Promise.resolve(`https://github.com/${REPO}.git`),
    });
    const prepared = await prepareDirectReview(
      run.runId,
      {
        repository: REPO,
        number: 7,
        worktree: "/tmp/fixture",
        instructions: "Review independently.",
      },
      handoffSource,
      director,
    );

    const runGuardedPost = async (onWrite?: () => void) => {
      let writes = 0;
      const prs = makePrs();
      const exitCode = await postReview([
        "--repo",
        REPO,
        "--pr",
        "7",
        "--body-file",
        "/tmp/review",
        "--head-sha",
        head,
        "--director-run",
        run.runId,
        "--director-handoff",
        prepared.handoffId,
      ], {
        signing: director,
        readFileText: () => Promise.resolve(APPROVED_REVIEW_BODY),
        runCmd: (args) => {
          if (args[2] === "review") {
            writes++;
            onWrite?.();
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          }
          if (args.includes("reviews") && !args.includes("--jq")) {
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({
                reviews: [{ body: APPROVED_REVIEW_BODY, commit: { oid: head } }],
              }),
              stderr: "",
            });
          }
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ head_sha: head, last_review_sha: head }),
            stderr: "",
          });
        },
        directorPost: {
          capture: (runId, handoff, repository, number, sha, text) =>
            captureReviewPost(runId, handoff, repository, number, sha, text, director, prs),
          save: (capture) => saveReviewPost(capture, director, prs),
        },
      });
      return { exitCode, writes };
    };

    // 1. Malformed reported base after handoff while head, baseBranch and tip stay fixed -> refused with zero writes
    reportedBase = "not-a-valid-sha";
    assertEquals(await runGuardedPost(), { exitCode: 1, writes: 0 });
    let saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.reviewPosts, undefined);

    // 2. Unrelated reported base (force-rewritten history) while head, baseBranch and tip stay fixed -> refused with zero writes
    reportedBase = gitRepo.rewrittenB;
    assertEquals(await runGuardedPost(), { exitCode: 1, writes: 0 });
    saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.reviewPosts, undefined);

    // 3. Missing compare capability when reported base differs from live tip -> fails closed with zero writes
    reportedBase = gitRepo.devA;
    includeCompare = false;
    assertEquals(await runGuardedPost(), { exitCode: 1, writes: 0 });
    includeCompare = true;

    // 4. Unrelated reported base introduced between capture and save -> save rejects and post stays "posting"
    reportedBase = gitRepo.devA;
    const failedSave = await runGuardedPost(() => {
      reportedBase = gitRepo.rewrittenB;
    });
    assertEquals(failedSave, { exitCode: 1, writes: 1 });
    saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.reviewPosts?.[0].status, "posting");
    assertEquals(saved.record.reviewReceipts, undefined);

    // 5. Consistent ancestor reported base that refreshes mid-check (devA -> devB) succeeds on PR #8 in same run
    const pr8: PullRequest = {
      ...currentPr(),
      number: 8,
      base: gitRepo.devA,
    };
    readCalls = 0;
    const prs8 = {
      open: () => Promise.resolve([currentPr(), pr8]),
      read: (_repo: string, num: number) => {
        if (num !== 8) return Promise.resolve(currentPr());
        readCalls++;
        return Promise.resolve(readCalls >= 2 ? { ...pr8, base: tip } : pr8);
      },
      baseTip: () => Promise.resolve(tip),
      compare: (_repo: string, base: string, target: string) => gitRepo.compare(base, target),
    };
    await refreshPullRequestRun(
      run.runId,
      { ...prs8, read: (_repo, num) => Promise.resolve(num === 8 ? pr8 : currentPr()) },
      director,
    );
    const attr8 = {
      read: () =>
        Promise.resolve({
          ref: { repo: REPO, number: 8 },
          head,
          baseBranch: "dev",
          baseTip: tip,
          body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
          commits: [head],
          comments: [],
        }),
      label: () => Promise.resolve("Terra"),
    };
    const ch8 = await challengePrAttribution(run.runId, { repo: REPO, number: 8 }, director, attr8);
    await attestPrAttribution(
      run.runId,
      { repo: REPO, number: 8 },
      { digest: ch8.digest, contributors: [{ commit: head, source: "body", model: "Terra" }] },
      director,
      attr8,
    );
    const hs8 = githubPrHandoffSource(run.runId, director, {
      attribution: attr8,
      pullRequests: prs8,
      queue: {
        inspect: () =>
          Promise.resolve({
            pullRequest: pr8,
            currentBaseTip: tip,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: {
              head,
              baseBranch: "dev",
              baseTip: tip,
              reportedBase: gitRepo.devA,
              reportedBaseState: "ancestor" as const,
              state: "current" as const,
            },
            version: { head, baseBranch: "dev", baseTip: tip, state: "not-applicable" as const },
            review: {
              findings: { reviews: [], comments: [] },
              head,
              baseBranch: "dev",
              baseTip: tip,
              reviewedHead: "",
              reviewedBaseBranch: "",
              reviewedBaseTip: "",
              reviewer: "",
              independent: null,
              checks: "passed" as const,
              mergeable: "clean" as const,
            },
          }),
      },
      native: () => Promise.resolve([]),
      capacity: () => Promise.resolve(true),
      ranks: () => Promise.resolve({ terra: 1, astra: 2 }),
      effort: () => Promise.resolve(["high"]),
      fingerprint: () => Promise.resolve("c".repeat(64)),
      workerAuthor: () => Promise.resolve("Codex — GPT-6.3 Astra"),
      command: () => Promise.resolve(`https://github.com/${REPO}.git`),
    });
    const prep8 = await prepareDirectReview(
      run.runId,
      {
        repository: REPO,
        number: 8,
        worktree: "/tmp/fixture",
        instructions: "Review independently.",
      },
      hs8,
      director,
    );
    let writes8 = 0;
    const okExit = await postReview([
      "--repo",
      REPO,
      "--pr",
      "8",
      "--body-file",
      "/tmp/review",
      "--head-sha",
      head,
      "--director-run",
      run.runId,
      "--director-handoff",
      prep8.handoffId,
    ], {
      signing: director,
      readFileText: () => Promise.resolve(APPROVED_REVIEW_BODY),
      runCmd: (args) => {
        if (args[2] === "review") {
          writes8++;
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        if (args.includes("reviews") && !args.includes("--jq")) {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              reviews: [{ body: APPROVED_REVIEW_BODY, commit: { oid: head } }],
            }),
            stderr: "",
          });
        }
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ head_sha: head, last_review_sha: head }),
          stderr: "",
        });
      },
      directorPost: {
        capture: (runId, handoff, repository, number, sha, text) =>
          captureReviewPost(runId, handoff, repository, number, sha, text, director, prs8),
        save: (capture) => saveReviewPost(capture, director, prs8),
      },
    });
    assertEquals([okExit, writes8], [0, 1]);
    const saved8 = await readRun(run.runId, director);
    assert("record" in saved8);
    assertEquals(
      saved8.record.reviewPosts?.find((post) => post.handoffId === prep8.handoffId)?.status,
      "posted",
    );
  }));

Deno.test("refreshReviewQueue uses controlled branch failure reasons and never leaks raw exception text", () =>
  withDirectorFixture(async (fx) => {
    const gitRepo = await createDisposableRepo(fx.root);
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const director = fx.options(SESSION_A);
    const home = fx.env(SESSION_A).HOME;
    await Deno.mkdir(join(home, "WebJamApps/web-jam-tools"), { recursive: true });
    const run = await startRun({ kind: "prs", repository: REPO, goal: "PRs" }, director);

    const jsonMarker = "HARMLESS_JSON_MARKER_9482";
    const errMarker = "HARMLESS_ERR_MARKER_7319";
    const pr70: PullRequest = {
      repository: REPO,
      number: 70,
      title: "JSON parse error PR",
      state: "open",
      draft: false,
      owner: "author",
      headRepository: REPO,
      headBranch: "feature/current",
      head: gitRepo.headCurrent,
      baseBranch: "dev",
      base: gitRepo.devB,
    };
    const pr71: PullRequest = { ...pr70, number: 71, title: "Unexpected exception PR" };
    const pr72: PullRequest = {
      ...pr70,
      number: 72,
      title: "Controlled failure PR",
      base: gitRepo.devA,
      baseBranch: "dev-rewritten",
    };

    const pullRequestSource = {
      open: () => Promise.resolve([pr70, pr71, pr72]),
      read: (_repo: string, num: number) =>
        Promise.resolve(num === 70 ? pr70 : num === 71 ? pr71 : pr72),
      baseTip: (_repo: string, branch: string) =>
        Promise.resolve(branch === "dev-rewritten" ? gitRepo.rewrittenB : gitRepo.devB),
    };

    const queueRead: QueueRead = async (command, args) => {
      if (command === "git") {
        if (args[0] === "remote") return { code: 0, stdout: `https://github.com/${REPO}.git\n` };
        if (args[0] === "worktree") {
          return {
            code: 0,
            stdout: `worktree /tmp/repo\0HEAD ${gitRepo.devB}\0branch refs/heads/dev\0\0`,
          };
        }
        return { code: 1, stdout: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        const num = Number(args[2]);
        if (num === 70) {
          // Malformed JSON carrying a short printable marker in the raw body.
          return { code: 0, stdout: jsonMarker };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            number: 72,
            state: "OPEN",
            headRefName: "feature/current",
            headRefOid: pr72.head,
            headRepository: { nameWithOwner: REPO },
            baseRefName: pr72.baseBranch,
            baseRefOid: pr72.base,
            mergeable: "MERGEABLE",
            reviews: [],
            comments: [],
            statusCheckRollup: [{
              __typename: "CheckRun",
              name: "build",
              status: "COMPLETED",
              conclusion: "SUCCESS",
            }],
          }),
        };
      }
      if (args[0] === "api" && args[1]?.includes("/compare/")) {
        const [base, head] = args[1].split("/compare/")[1].split("...");
        return { code: 0, stdout: JSON.stringify(await gitRepo.compare(base, head)) };
      }
      if (args[0] === "api" && args[1] === `repos/${REPO}`) {
        return { code: 0, stdout: JSON.stringify({ permissions: { push: true } }) };
      }
      return { code: 1, stdout: "" };
    };

    const baseSource = githubQueueSource(
      run.runId,
      director,
      pullRequestSource,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      (pr, tip, rec, h, _run, sc, cc, src) =>
        githubQueueFacts(pr, tip, rec, h, queueRead, sc, cc, src),
      (p) => Promise.resolve(String(p)),
    );

    const source = {
      pullRequests: pullRequestSource,
      inspect: (repository: string, number: number) => {
        if (number === 71) {
          return Promise.reject(new Error(`Unexpected failure containing ${errMarker}`));
        }
        return baseSource.inspect(repository, number);
      },
    };

    const result = await refreshReviewQueue(run.runId, source, undefined, director);
    const d70 = result.items.find((item) => item.number === 70);
    const d71 = result.items.find((item) => item.number === 71);
    const d72 = result.items.find((item) => item.number === 72);
    assertEquals(d70?.action, "blocked");
    assertEquals(d70?.reason, "Current PR evidence is unreadable");
    assertEquals(d71?.action, "blocked");
    assertEquals(d71?.reason, "Current PR evidence is unreadable");
    assertEquals(d72?.action, "blocked");
    assertEquals(d72?.reason, "Reported base commit has unrelated history");

    const outputText = JSON.stringify(result);
    assert(!outputText.includes(jsonMarker));
    assert(!outputText.includes(errMarker));

    const savedRaw = await Deno.readTextFile(runPaths(run.runId, director).state);
    assert(!savedRaw.includes(jsonMarker));
    assert(!savedRaw.includes(errMarker));
  }));

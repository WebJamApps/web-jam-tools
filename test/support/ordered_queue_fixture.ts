/** Pull requests awaiting review, three unless a test asks for more, listed newest first, for runs ordered oldest first. */
import type { PrSelection } from "../../src/director/pr_handoff.ts";
import type { StartCheck } from "../../src/director/queue_run.ts";
import type { QueueItemEvidence } from "../../src/director/review_queue.ts";
import { type DirectorOptions, startRun } from "../../src/director/run.ts";
import { SESSION_A, withDirectorFixture } from "./director_fixture.ts";

export const ORDERED_REPO = "WebJamApps/web-jam-tools";
export const ORDERED_BASE = "b".repeat(40);

export function orderedQueueSource(count = 3) {
  const base = ORDERED_BASE;
  const rows = Array.from({ length: count }, (_, index) => count - index).map((number) => ({
    repository: ORDERED_REPO,
    number,
    title: `PR ${number}`,
    state: "open" as const,
    draft: false,
    owner: "author",
    headRepository: ORDERED_REPO,
    headBranch: "feature",
    head: "a".repeat(40),
    base,
    baseBranch: "dev",
    createdAt: `2020-01-0${number}T00:00:00Z`,
  }));
  const row = (number: number) => rows.find((item) => item.number === number)!;
  /** Pull requests whose branch is behind, so the queue asks for a repair and not a review. */
  const behind = new Set<number>();
  /** Pull requests whose checks failed, so their implementer must repair them. */
  const failing = new Set<number>();
  /** Change what the reviewer selection answers for one pull request. */
  const selection = new Map<number, Partial<PrSelection>>();
  /** What the live start check answers for one pull request; the others can start. */
  const checks = new Map<number, StartCheck | Error>();
  const source = {
    pullRequests: {
      open: () => Promise.resolve(structuredClone(rows)),
      read: (_repo: string, number: number) => Promise.resolve(structuredClone(row(number))),
      baseTip: () => Promise.resolve(base),
    },
    inspect: (_repo: string, number: number) => {
      const { head } = row(number);
      return Promise.resolve({
        pullRequest: structuredClone(row(number)),
        currentBaseTip: base,
        activeAuthor: false,
        repairInProgress: false,
        repairAccess: "allowed" as const,
        branch: {
          head,
          baseTip: base,
          state: behind.has(number) ? "behind" as const : "current" as const,
        },
        version: { head, baseTip: base, state: "not-applicable" as const },
        review: {
          findings: { reviews: [], comments: [] },
          head,
          reviewedHead: head,
          baseTip: base,
          reviewedBaseTip: base,
          reviewer: "Astra",
          independent: true,
          checks: failing.has(number) ? "failed" as const : "passed" as const,
          mergeable: "clean" as const,
        },
      });
    },
    startCheck: ({ pullRequest }: QueueItemEvidence) => (): Promise<StartCheck> => {
      const check = checks.get(pullRequest.number) ?? { status: "startable" };
      return check instanceof Error ? Promise.reject(check) : Promise.resolve(check);
    },
    select: (_repo: string, number: number) =>
      Promise.resolve({
        eligible: true,
        workerSettingsVerified: true,
        contributors: ["Terra"],
        model: "gpt-6.3-astra",
        skill: "pr-review" as const,
        action: "review" as const,
        reviewer: "Astra",
        reason: "Independent reviewer",
        ...selection.get(number),
      }),
    checkout: () => Promise.resolve("c".repeat(64)),
    stopped: () => Promise.resolve(true),
  };
  return { source, row, behind, failing, selection, checks };
}

export const reviewTarget = (number: number) => ({
  repository: ORDERED_REPO,
  number,
  skill: "pr-review" as const,
  worker: { tool: "codex" as const, model: "gpt-6.3-astra", effort: "high" },
  worktree: "/tmp/fixture",
  instructions: "Review independently.",
});

/** Answers for a clone that can hold every new repair except those whose branch already exists. */
export const repairPlace = (taken: ReadonlySet<number>) => ({
  absent: () => Promise.resolve(true),
  verify: () => Promise.resolve("d".repeat(64)),
  realPath: (path: string | URL) => Promise.resolve(String(path)),
  git: (cwd: string, args: string[]) => {
    const answers: Record<string, string> = {
      remote: `https://github.com/${ORDERED_REPO}.git`,
      "rev-parse": args[1] === "--verify" ? "a".repeat(40) : "/tmp/common-git",
      "symbolic-ref": `fix-pr/${cwd.split("-").at(-1)}`,
    };
    const free = args[0] === "show-ref" && !taken.has(Number(args.at(-1)!.split("/").at(-1)));
    return Promise.resolve({ code: free ? 1 : 0, stdout: answers[args[0]] ?? "" });
  },
});

/** Start an oldest-first run over those pull requests. */
export const withOrderedRun = (
  test: (
    run: ReturnType<typeof orderedQueueSource> & {
      id: string;
      options: DirectorOptions;
      sessionPath: string;
      human: (text: string) => Promise<string>;
    },
  ) => Promise<void>,
): Promise<void> =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools oldest first");
    // Two workers on one allowance can run together only when their shares are sized.
    const options = fixture.options(SESSION_A, {
      allowanceMinimums: { codex: 0.1 },
      readAllowanceBalances: () => Promise.resolve({ codex: [1] }),
    });
    const { runId: id } = await startRun({
      kind: "prs",
      repository: ORDERED_REPO,
      goal: "PRs",
      order: "oldest-first",
    }, options);
    await test({
      ...orderedQueueSource(),
      id,
      options,
      sessionPath: fixture.sessionPath(SESSION_A),
      human: (text) => fixture.human(SESSION_A, text),
    });
  });

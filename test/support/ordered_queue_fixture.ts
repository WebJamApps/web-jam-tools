/** Three pull requests awaiting review, listed newest first, for runs ordered oldest first. */
import type { PrSelection } from "../../src/director/pr_handoff.ts";
import { type DirectorOptions, startRun } from "../../src/director/run.ts";
import { readRun } from "../../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./director_fixture.ts";

export const ORDERED_REPO = "WebJamApps/web-jam-tools";
export const ORDERED_BASE = "b".repeat(40);

export function orderedQueueSource() {
  const base = ORDERED_BASE;
  const rows = [3, 2, 1].map((number) => ({
    repository: ORDERED_REPO,
    number,
    title: `PR ${number}`,
    state: "open" as const,
    draft: false,
    owner: "author",
    headRepository: ORDERED_REPO,
    head: "a".repeat(40),
    base,
    baseBranch: "dev",
    createdAt: `2020-01-0${number}T00:00:00Z`,
  }));
  const row = (number: number) => rows.find((item) => item.number === number)!;
  /** Pull requests whose branch is behind, so the queue asks for a repair and not a review. */
  const behind = new Set<number>();
  /** Change what the reviewer selection or the checkout answers for one pull request. */
  const selection = new Map<number, Partial<PrSelection>>();
  const brokenCheckout = new Set<number>();
  let selected = 0;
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
          checks: "passed" as const,
          mergeable: "clean" as const,
        },
      });
    },
    select: (_repo: string, number: number) => {
      selected = number;
      return Promise.resolve({
        eligible: true,
        workerSettingsVerified: true,
        contributors: ["Terra"],
        model: "gpt-6.3-astra",
        skill: "pr-review" as const,
        action: "review" as const,
        reviewer: "Astra",
        reason: "Independent reviewer",
        ...selection.get(number),
      });
    },
    checkout: () =>
      brokenCheckout.has(selected)
        ? Promise.reject(new Error("dirty checkout"))
        : Promise.resolve("c".repeat(64)),
    stopped: () => Promise.resolve(true),
  };
  return { source, row, behind, selection, brokenCheckout };
}

export const reviewTarget = (number: number) => ({
  repository: ORDERED_REPO,
  number,
  skill: "pr-review" as const,
  worker: { tool: "codex" as const, model: "gpt-6.3-astra", effort: "high" },
  worktree: "/tmp/fixture",
  instructions: "Review independently.",
});

/** Start an oldest-first run over those pull requests. */
export const withOrderedRun = (
  test: (
    run: ReturnType<typeof orderedQueueSource> & {
      id: string;
      options: DirectorOptions;
      refusals: () => Promise<Record<string, unknown>[]>;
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
    const refusals = async () => {
      const saved = await readRun(id, options);
      if (!("record" in saved)) throw new Error("The run cannot be read");
      return saved.record.startRefusals ?? [];
    };
    await test({ ...orderedQueueSource(), id, options, refusals });
  });

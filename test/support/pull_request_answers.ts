/** GitHub's answers about the oldest pull request of an ordered run, which a test can replace. */
import { preparePrHandoff } from "../../src/director/pr_handoff.ts";
import { githubPullRequests } from "../../src/director/pull_requests.ts";
import { githubQueueFacts } from "../../src/director/queue_github.ts";
import { refreshReviewQueue } from "../../src/director/queue_run.ts";
import { githubQueueSource } from "../../src/director/queue_source.ts";
import type { RunRecord } from "../../src/director/record.ts";
import {
  prepareRepairCheckout,
  reconcileRepairCheckout,
} from "../../src/director/repair_checkout.ts";
import type { QueueItemEvidence } from "../../src/director/review_queue.ts";
import { readRun, saveRecord } from "../../src/director/store.ts";
import {
  ORDERED_BASE,
  ORDERED_REPO,
  orderedQueueSource,
  repairPlace,
  reviewTarget,
  withOrderedRun,
} from "./ordered_queue_fixture.ts";

export type Row = Record<string, unknown>;
export type Path = (string | number)[];
export const HEAD = "a".repeat(40), OTHER = "c".repeat(40), AT = "2026-12-23T10:00:00Z";
export const SIGNED =
  "## PR Review Summary\n**🛑 Changes**\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";
export const rest = (): Row => ({
  number: 1,
  title: "PR 1",
  state: "open",
  draft: false,
  merged_at: null,
  created_at: "2020-01-01T00:00:00Z",
  user: { login: "author" },
  head: { sha: HEAD, ref: "feature", repo: { full_name: ORDERED_REPO } },
  base: { sha: ORDERED_BASE, ref: "dev", repo: { full_name: ORDERED_REPO } },
});
export const details = (): Row => ({
  number: 1,
  state: "OPEN",
  headRefOid: HEAD,
  headRefName: "feature",
  headRepository: { nameWithOwner: ORDERED_REPO },
  baseRefName: "dev",
  baseRefOid: ORDERED_BASE,
  mergeable: "MERGEABLE",
  reviews: [
    { body: SIGNED, submittedAt: AT, state: "COMMENTED", commit: { oid: OTHER } },
    { body: "Fine", submittedAt: AT, state: "COMMENTED", commit: { oid: OTHER } },
  ],
  comments: [{ body: "One", createdAt: AT }, { body: "Two", createdAt: AT }],
  statusCheckRollup: [
    { __typename: "StatusContext", context: "build", state: "SUCCESS" },
    { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: "" },
  ],
});
export const compared = (): Row => ({
  base_commit: { sha: ORDERED_BASE },
  merge_base_commit: { sha: ORDERED_BASE },
  status: "ahead",
});

const at = (whole: Row, path: Path) =>
  path.reduce<unknown>((value, key) => (value as Row)[key], whole);
/** The same answer with one value replaced, or left out. */
export function broken(make: () => Row, path: Path, value: unknown): Row {
  const whole = make(), parent = at(whole, path.slice(0, -1)) as Row;
  if (value === undefined) delete parent[path.at(-1)!];
  else parent[path.at(-1)!] = value;
  return whole;
}
export function* paths(value: unknown, path: Path = []): Generator<Path> {
  if (path.length) yield path;
  if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) yield* paths(inner, [...path, key]);
  }
}

/** The ordered queue whose oldest pull request is read from answers that a test can replace. */
export const withAnswers = (
  test: (run: {
    /** An answer can also be made from the number of the inspection that asks for it. */
    answers: Partial<Record<"rest1" | "rest2" | "details1" | "details2" | "compare", unknown>>;
    inspect: () => Promise<QueueItemEvidence>;
    reason: () => Promise<string>;
    startNewer: () => Promise<unknown>;
    /** Start the oldest pull request itself, counting its inspections from one. */
    review: () => Promise<{ key: string }>;
    repair: (place?: ReturnType<typeof repairPlace>) => Promise<{ path: string }>;
    /** Look again at the one repair checkout that the run claimed. */
    reconcile: () => Promise<{ status: string }>;
    /** What the run saved. */
    saved: () => Promise<RunRecord>;
    /** Change what the run saved, as an older version could have left it. */
    resave: (change: (record: RunRecord) => void) => Promise<void>;
    row: ReturnType<typeof orderedQueueSource>["row"];
  }) => Promise<void>,
) =>
  withOrderedRun(async ({ id, options, source, row }) => {
    const answers: Parameters<typeof test>[0]["answers"] = {};
    let restReads = 0, detailReads = 0, inspections = 0;
    const given = (which: keyof typeof answers, make: () => Row) => {
      const answer = answers[which] ?? make();
      return typeof answer === "function" ? answer(inspections) : answer;
    };
    const answer = (args: string[]) => {
      if (args[0] === "pr") return given(++detailReads === 1 ? "details1" : "details2", details);
      if (args[1].includes("/pulls/")) return given(++restReads === 1 ? "rest1" : "rest2", rest);
      if (args[1].includes("/commits/")) return { sha: ORDERED_BASE };
      if (args[1].includes("/compare/")) return given("compare", compared);
      return { permissions: { push: true } };
    };
    const reply = (stdout: string) => Promise.resolve({ code: 0, stdout, stderr: "" });
    const pulls = githubPullRequests((args) => reply(JSON.stringify(answer(args))));
    const live = githubQueueSource(
      id,
      options,
      pulls,
      undefined,
      true,
      (pr, tip, record, home) =>
        githubQueueFacts(pr, tip, record, home, (command, args) =>
          reply(
            command === "gh"
              ? JSON.stringify(answer(args))
              : args[0] === "remote"
              ? `https://github.com/${ORDERED_REPO}.git`
              : `worktree /tmp/unrelated\0HEAD ${"d".repeat(40)}\0branch refs/heads/dev\0\0`,
          )),
      undefined,
      undefined,
      undefined,
      // The checkout of an interrupted claim, as the fixture's place made it.
      () => Promise.resolve("d".repeat(64)),
    );
    const inspect = () => {
      restReads = detailReads = 0;
      inspections++;
      return live.inspect(ORDERED_REPO, 1);
    };
    const mixed = {
      ...source,
      inspect: (repository: string, number: number) =>
        number === 1 ? inspect() : source.inspect(repository, number),
      pullRequests: {
        ...source.pullRequests,
        read: (repository: string, number: number) =>
          number === 1
            ? pulls.read(repository, number)
            : source.pullRequests.read(repository, number),
      },
    };
    const saved = async () => {
      const read = await readRun(id, options);
      if (!("record" in read)) throw new Error("The run is unreadable");
      return read.record;
    };
    await test({
      answers,
      inspect,
      reason: async () =>
        (await refreshReviewQueue(id, mixed, undefined, options)).items
          .find((item) => item.number === 1)!.reason,
      startNewer: () => preparePrHandoff(id, reviewTarget(2), mixed, options),
      review: () => {
        inspections = 0;
        return preparePrHandoff(id, reviewTarget(1), mixed, options);
      },
      repair: (place = repairPlace(new Set())) => {
        inspections = 0;
        const given = { ...options, allowanceMinimums: undefined };
        return prepareRepairCheckout(id, ORDERED_REPO, 1, mixed, given, place);
      },
      reconcile: async () => {
        const [claim] = (await saved()).repairCheckouts!;
        return await reconcileRepairCheckout(id, claim.id, mixed, options, repairPlace(new Set()));
      },
      saved,
      resave: async (change) => {
        const record = await saved();
        change(record);
        await saveRecord(record, options);
      },
      row,
    });
  });

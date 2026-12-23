// web-jam-tools#2400: bad data in any GitHub answer holds only its own pull request, and a real
// change always asks for a new read. Every field of every answer is broken here in turn.
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  BRANCH_CHECK_REASONS,
  type BranchCheckError,
  evidenceChanged,
  isBranchName,
} from "../src/director/branch_target.ts";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import { githubPullRequests } from "../src/director/pull_requests.ts";
import { githubQueueFacts } from "../src/director/queue_github.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { parseRunRecord } from "../src/director/record.ts";
import { refreshPullRequestRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import {
  ORDERED_BASE,
  ORDERED_REPO,
  reviewTarget,
  withOrderedRun,
} from "./support/ordered_queue_fixture.ts";

type Row = Record<string, unknown>;
type Path = (string | number)[];
const HEAD = "a".repeat(40), OTHER = "c".repeat(40), AT = "2026-12-23T10:00:00Z";
const SIGNED = "## PR Review Summary\n**🛑 Changes**\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";
const rest = (): Row => ({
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
const details = (): Row => ({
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
const compared = (): Row => ({
  base_commit: { sha: ORDERED_BASE },
  merge_base_commit: { sha: ORDERED_BASE },
  status: "ahead",
});

const at = (whole: Row, path: Path) =>
  path.reduce<unknown>((value, key) => (value as Row)[key], whole);
/** The same answer with one value replaced, or left out. */
function broken(make: () => Row, path: Path, value: unknown): Row {
  const whole = make(), parent = at(whole, path.slice(0, -1)) as Row;
  if (value === undefined) delete parent[path.at(-1)!];
  else parent[path.at(-1)!] = value;
  return whole;
}
function* paths(value: unknown, path: Path = []): Generator<Path> {
  if (path.length) yield path;
  if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) yield* paths(inner, [...path, key]);
  }
}

/** The ordered queue whose oldest pull request is read from answers that a test can replace. */
const withAnswers = (
  test: (run: {
    answers: Partial<Record<"rest1" | "rest2" | "details1" | "details2" | "compare", unknown>>;
    inspect: () => Promise<unknown>;
    reason: () => Promise<string>;
    startNewer: () => Promise<unknown>;
  }) => Promise<void>,
) =>
  withOrderedRun(async ({ id, options, source }) => {
    const answers: Parameters<typeof test>[0]["answers"] = {};
    let restReads = 0, detailReads = 0;
    const answer = (args: string[]) => {
      if (args[0] === "pr") {
        return ++detailReads === 1 ? answers.details1 ?? details() : answers.details2 ?? details();
      }
      if (args[1].includes("/pulls/")) {
        return ++restReads === 1 ? answers.rest1 ?? rest() : answers.rest2 ?? rest();
      }
      if (args[1].includes("/commits/")) return { sha: ORDERED_BASE };
      if (args[1].includes("/compare/")) return answers.compare ?? compared();
      return { permissions: { push: true } };
    };
    const reply = (stdout: string) => Promise.resolve({ code: 0, stdout, stderr: "" });
    const live = githubQueueSource(
      id,
      options,
      githubPullRequests((args) => reply(JSON.stringify(answer(args)))),
      undefined,
      false,
      (pr, tip, record, home) =>
        githubQueueFacts(pr, tip, record, home, (command, args) =>
          reply(
            command === "gh"
              ? JSON.stringify(answer(args))
              : args[0] === "remote"
              ? `https://github.com/${ORDERED_REPO}.git`
              : `worktree /tmp/unrelated\0HEAD ${"d".repeat(40)}\0branch refs/heads/dev\0\0`,
          )),
    );
    const inspect = () => {
      restReads = detailReads = 0;
      return live.inspect(ORDERED_REPO, 1);
    };
    const mixed = {
      ...source,
      inspect: (repository: string, number: number) =>
        number === 1 ? inspect() : source.inspect(repository, number),
    };
    await test({
      answers,
      inspect,
      reason: async () =>
        (await refreshReviewQueue(id, mixed, undefined, options)).items
          .find((item) => item.number === 1)!.reason,
      startNewer: () => preparePrHandoff(id, reviewTarget(2), mixed, options),
    });
  });

/** Whether a value is another one that GitHub could really send for this field. */
function names(path: Path, value: unknown): boolean {
  const field = path.join(".").replace(/\.\d+\./, ".");
  const said = typeof value === "string", shown = said && value.trim() !== "";
  if (/^(head|base)\.ref$|^(head|base)RefName$/.test(field)) return isBranchName(value);
  if (/^head\.repo$|^headRepository$/.test(field)) return value === null;
  if (/full_name$|nameWithOwner$/.test(field)) return value === "other/person";
  if (/^(reviews|comments)\.body$/.test(field)) return said;
  if (/^title$|^statusCheckRollup\.(context|name)$/.test(field)) return shown;
  if (field === "draft") return value === true;
  if (field === "user.login") return value === "7";
  return /^(reviews|comments|statusCheckRollup)$/.test(field) && Array.isArray(value) &&
    !value.length;
}

Deno.test("bad data in any field of any answer is never taken for a change", () =>
  withAnswers(async ({ answers, inspect }) => {
    await inspect();
    const values = [undefined, null, 42, true, "", " ", "\u2003", "bad name", "a..b", "7"]
      .concat("other/person", HEAD.toUpperCase(), "2026-02-30T00:00:00Z", "2026-12-23T24:00:00Z")
      .concat([{}, [], [null], ["dev"], { sha: 1 }] as never[]);
    let bad = 0, moved = 0;
    for (const where of ["rest1", "rest2", "details1", "details2", "compare"] as const) {
      const make = where === "compare" ? compared : where.startsWith("rest") ? rest : details;
      for (const path of paths(make())) {
        for (const value of values) {
          answers[where] = broken(make, path, value);
          const error = await inspect().then(() => undefined, (error) => error);
          const message = `${where} ${path.join(".")} = ${JSON.stringify(value)}`;
          // Naming another target repository is no change of this pull request.
          const real = names(path, value) && !`${path}`.startsWith("base,repo");
          assertEquals(evidenceChanged(error), real, message);
          real ? moved++ : bad++;
        }
      }
      delete answers[where];
    }
    assert(bad > 2000 && moved > 100, `${bad} ${moved}`);
  }));

Deno.test("a real change in the last answer counts beside bad data in any other field", () =>
  withAnswers(async ({ answers, inspect }) => {
    for (
      const [path, value] of [
        [["head", "sha"], OTHER],
        [["head", "ref"], "renamed"],
        [["base", "ref"], "main"],
        [["user", "login"], "dependabot[bot]"],
        [["user", "login"], "managed_name"],
      ] as [Path, string][]
    ) {
      for (const other of paths(rest())) {
        // An answer that names no pull request, or another one, shows nothing about this one.
        if (other[0] === "number" || path.join().startsWith(other.join())) continue;
        for (const bad of [undefined, 42, ""]) {
          answers.rest2 = broken(() => broken(rest, path, value), other, bad);
          const error = await assertRejects(inspect, Error);
          assert(evidenceChanged(error), `${path} with ${other} = ${JSON.stringify(bad)}`);
        }
      }
      for (const repo of ["other/project", "WebJamApps/web-jam-back"]) {
        answers.rest2 = broken(
          () => broken(rest, path, value),
          ["base", "repo", "full_name"],
          repo,
        );
        assert(!evidenceChanged(await assertRejects(inspect, Error)), `${repo} ${path}`);
      }
    }
  }));

Deno.test("a list says the same in any order, and its real changes count", () =>
  withAnswers(async ({ answers, inspect }) => {
    const second = (field: string, change: (rows: Row[]) => Row[]) => {
      answers.details2 = broken(details, [field], change(details()[field] as Row[]));
      return inspect().then(() => false, (error) => {
        assertEquals((error as BranchCheckError).code, "prEvidenceChanged", field);
        return true;
      });
    };
    for (const field of ["reviews", "comments", "statusCheckRollup"]) {
      assertEquals(await second(field, (rows) => rows.toReversed()), false, field);
      assertEquals(await second(field, (rows) => [...rows, rows[0]]), true, field);
      assertEquals(await second(field, (rows) => rows.slice(1)), true, field);
    }
    const [build, lint] = details().statusCheckRollup as Row[];
    const passed = { ...lint, status: "COMPLETED", conclusion: "SUCCESS" };
    for (
      const [checks, changed] of [
        [[lint, build], false],
        [[{ ...lint, status: "QUEUED" }, build], false],
        [[passed, build], true],
        // The two checks trade states, so the same states are listed for other checks.
        [[passed, { ...build, state: "PENDING" }], true],
        [[lint, { ...build, state: "FAILURE" }], true],
      ] as const
    ) {
      assertEquals(await second("statusCheckRollup", () => [...checks]), changed);
    }
    // The same moment in another spelling is the same time. A review not yet submitted has none.
    const [review] = details().reviews as Row[];
    const spelled = { ...review, submittedAt: "2026-12-23T05:00:00.000-05:00" };
    assertEquals(await second("reviews", ([, other]) => [spelled, other]), false);
    const draft = { ...review, body: "", submittedAt: null, state: "PENDING" };
    assertEquals(await second("reviews", (rows) => [...rows, draft]), true);
  }));

Deno.test("a branch that only the details named is still compared with the last answer", () =>
  withAnswers(async ({ answers, inspect, reason, startNewer }) => {
    const nameless = broken(rest, ["head", "ref"], undefined);
    answers.rest1 = nameless;
    await inspect();
    // A rename holds the newer pull request, also when the last answer is too malformed to use.
    const renamed = () => broken(rest, ["head", "ref"], "renamed");
    for (const last of [renamed(), broken(renamed, ["title"], null)]) {
      answers.rest2 = last;
      await assertRejects(startNewer, Error, "refresh the queue again");
    }
    for (const last of [nameless, broken(rest, ["head", "ref"], "feature..bad")]) {
      answers.rest2 = last;
      assertEquals(await reason(), BRANCH_CHECK_REASONS.prMetadataIncomplete);
    }
    await startNewer();
  }));

// The older pull request waits for its pending check, so nothing but a false change can hold the next.
Deno.test("the reported bad answers let the next pull request start", async () => {
  const reviews = (change: Row) => () => {
    const [signed, other] = details().reviews as Row[];
    return broken(details, ["reviews"], [{ ...signed, ...change }, other]);
  };
  for (
    const [where, make] of [
      ["rest2", () => broken(rest, ["user", "login"], "other/person")],
      ["rest2", () => broken(rest, ["user", "login"], "bad name")],
      ["rest2", () => ({
        ...rest(),
        base: { sha: OTHER, ref: "main", repo: { full_name: "other/project" } },
      })],
      ["details2", reviews({ commit: undefined })],
      ["details2", reviews({ submittedAt: "2026-02-30T00:00:00Z" })],
      ["details2", reviews({ submittedAt: undefined, body: "Fine" })],
      ["details2", () => {
        const checks = details().statusCheckRollup as Row[];
        return broken(details, ["statusCheckRollup"], checks.toReversed());
      }],
    ] as const
  ) {
    await withAnswers(async ({ answers, startNewer }) => {
      answers[where] = make();
      await startNewer();
    });
  }
});

Deno.test("a saved run needs target and source branches that are text", () =>
  withOrderedRun(async ({ id, options, source, row }) => {
    await refreshPullRequestRun(id, source.pullRequests, options);
    const saved = await readRun(id, options);
    assert("record" in saved);
    const parse = (field: string, value: unknown, blocked = false) => {
      const record = structuredClone(saved.record);
      const tracked = record.pullRequests![0];
      (tracked.pullRequest as unknown as Row)[field] = value;
      if (blocked) {
        delete tracked.baseTip;
        tracked.obstacle = "base-unreadable";
      }
      return () => parseRunRecord(record, id);
    };
    for (const field of ["baseBranch", "headBranch"]) {
      for (const good of ["dev", "\u2003", "a\u00a0b"]) parse(field, good)();
      for (const bad of [42, {}, ["dev"], " ", "", null, true]) {
        for (const blocked of [false, true]) {
          await assertRejects(
            () => Promise.resolve().then(parse(field, bad, blocked)),
            Error,
            undefined,
            `${field} ${JSON.stringify(bad)}`,
          );
        }
      }
    }
    await assertRejects(() => Promise.resolve().then(parse("baseBranch", "dev..bad")), Error);
    // A live name that Git refuses blocks its own pull request, and the run stays readable.
    row(1).baseBranch = "dev..bad";
    await refreshPullRequestRun(id, source.pullRequests, options);
    const again = await readRun(id, options);
    assert("record" in again);
    assertEquals(
      again.record.pullRequests!.map((item) => item.obstacle),
      ["base-unreadable", undefined, undefined],
    );
  }));

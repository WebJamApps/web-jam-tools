// web-jam-tools#2400: bad data in any GitHub answer holds only its own pull request, and a real
// change always asks for a new read. Every field of every answer is broken here in turn.
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  BRANCH_CHECK_REASONS,
  type BranchCheckError,
  evidenceChanged,
  isBranchName,
} from "../src/director/branch_target.ts";
import { parseRunRecord } from "../src/director/record.ts";
import { refreshPullRequestRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { withOrderedRun } from "./support/ordered_queue_fixture.ts";
import {
  broken,
  compared,
  details,
  HEAD,
  OTHER,
  type Path,
  paths,
  rest,
  type Row,
  withAnswers,
} from "./support/pull_request_answers.ts";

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
      // An unreadable owner is no other owner, also in an answer that is too malformed to use.
      const owner = () => broken(rest, ["user", "login"], "bad name");
      answers.rest2 = broken(owner, ["title"], null);
      assert(!evidenceChanged(await assertRejects(inspect, Error)));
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
    // A signed review needs its time, because that decides which findings are current.
    const reviews = [...details().reviews as Row[], { ...draft, body: review.body }];
    answers.details2 = broken(details, ["reviews"], reviews);
    assert(!evidenceChanged(await assertRejects(inspect, Error)));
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
          // A blocked item can have no known target, which no Git name can be taken for.
          if (field === "baseBranch" && bad === "" && blocked) {
            parse(field, bad, blocked)();
            continue;
          }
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

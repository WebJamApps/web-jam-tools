// web-jam-tools#2400: the rules for one read also hold for everything that uses it later. The same
// answers go through the start of a review, the reservation of a repair, saved runs and new lists.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { BRANCH_CHECK_REASONS, evidenceChanged } from "../src/director/branch_target.ts";
import { readPullRequest, sameInspection, withSourceBranch } from "../src/director/pr_reading.ts";
import { githubPullRequests } from "../src/director/pull_requests.ts";
import { refreshPullRequests } from "../src/director/pull_request_refresh.ts";
import { ORDERED_BASE, ORDERED_REPO, repairPlace } from "./support/ordered_queue_fixture.ts";
import {
  broken,
  details,
  HEAD,
  OTHER,
  type Path,
  rest,
  type Row,
  withAnswers,
} from "./support/pull_request_answers.ts";

/** Details whose checks all passed, so the oldest pull request can start. */
const settled = (change: Row = {}): Row => ({
  ...details(),
  statusCheckRollup: [
    { __typename: "StatusContext", context: "build", state: "SUCCESS" },
    { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
  ],
  ...change,
});
/** A comparison that asks for a repair, because the branch is behind its target. */
const behind = {
  base_commit: { sha: ORDERED_BASE },
  merge_base_commit: { sha: OTHER },
  status: "diverged",
};
const turned = (rows: unknown) => (rows as Row[]).toReversed();
const nameless = () => broken(rest, ["head", "ref"], undefined);

/** Try both kinds of start, each in its own run. */
const bothStarts = async (
  test: (
    run: Parameters<Parameters<typeof withAnswers>[0]>[0],
    start: () => Promise<unknown>,
    kind: "review" | "repair",
  ) => Promise<void>,
) => {
  for (const kind of ["review", "repair"] as const) {
    await withAnswers(async (run) => {
      if (kind === "repair") run.answers.compare = behind;
      run.answers.details1 = run.answers.details2 = settled();
      await test(run, () => run[kind](), kind);
    });
  }
};

Deno.test("lists in another order at each inspection hold neither start, and real edits do", async () => {
  const lists = ["reviews", "comments", "statusCheckRollup"];
  await bothStarts(async ({ answers }, start) => {
    // Both reads of one inspection agree, and every other inspection lists them the other way.
    answers.details1 = answers.details2 = (inspection: number) =>
      inspection % 2
        ? settled()
        : settled(Object.fromEntries(lists.map((list) => [list, turned(settled()[list])])));
    await start();
  });
  const [first, second] = details().comments as Row[], reviews = details().reviews as Row[];
  for (
    const change of [
      { comments: [{ ...first, body: "Edited" }, second] },
      { comments: [first, second, second] },
      { comments: [first] },
      { comments: [{ ...first, createdAt: "2026-12-23T10:00:01Z" }, second] },
      { reviews: [reviews[0], { ...reviews[1], commit: { oid: "e".repeat(40) } }] },
    ]
  ) {
    await bothStarts(async ({ answers, saved }, start, kind) => {
      // The refresh inspects first, then the start. Each later inspection can meet the edit.
      for (const edited of kind === "review" ? [3, 4] : [3]) {
        answers.details1 = answers.details2 = (inspection: number) =>
          settled(inspection >= edited ? change : {});
        await assertRejects(start, Error, "changed", `${kind} ${edited} ${JSON.stringify(change)}`);
      }
      const { assignments, repairCheckouts } = await saved();
      const active = [...assignments, ...repairCheckouts ?? []]
        .filter(({ status }) => !["failed", "cancelled"].includes(status));
      assertEquals(active, []);
    });
  }
});

Deno.test("a source branch that some answers leave out holds neither start", async () => {
  for (const listed of [undefined, "feature", "feature..bad"]) {
    for (const first of [nameless, rest]) {
      for (const last of [nameless, rest]) {
        await bothStarts(async ({ answers, inspect, row, saved }, start, kind) => {
          Object.assign(row(1), { headBranch: listed });
          answers.rest1 = first();
          // What finishes or resumes the work later gets the name, whichever answer gave it.
          assertEquals((await inspect()).pullRequest.headBranch, "feature");
          answers.rest2 = last();
          const message = `${kind} ${listed} ${first.name} ${last.name}`;
          // An answer that no longer names the branch after another did is unreadable.
          if (last === nameless) {
            await assertRejects(start, Error, undefined, message);
            return;
          }
          await start();
          if (kind === "repair") {
            const { pullRequests, repairCheckouts } = await saved();
            const [claim] = repairCheckouts!;
            const tracked = pullRequests!.find((item) => item.pullRequest.number === 1)!;
            assertEquals(
              [claim.status, claim.headBranch, tracked.pullRequest.headBranch],
              ["created", "feature", "feature"],
              message,
            );
          }
        });
      }
    }
  }
});

/** Both kinds of answer about a pull request whose source branch has this name, or none. */
const answered = (name?: string) => ({
  rest: broken(rest, ["head", "ref"], name),
  details: settled(name === undefined ? {} : { headRefName: name }),
});

Deno.test("no inspection and no later read of a repair start passes without its source branch", async () => {
  for (const name of ["renamed", "feature..bad", undefined]) {
    for (const by of ["inspection", "read"] as const) {
      const statuses = new Set<string>();
      for (let from = 1;; from++) {
        let started = false, reached = false, reads = 0;
        await withAnswers(async ({ answers, repair, saved }) => {
          answers.compare = behind;
          answers.details1 = answers.details2 = settled();
          if (by === "read") {
            // The reads after the first one of each inspection, those around the new checkout too.
            answers.rest2 = () => {
              if (++reads < from) return rest();
              reached = true;
              return answered(name).rest;
            };
          } else {
            const given = (which: "rest" | "details") => (inspection: number) => {
              reached ||= inspection >= from;
              return answered(inspection >= from ? name : "feature")[which];
            };
            answers.rest1 = answers.rest2 = given("rest");
            answers.details1 = answers.details2 = given("details");
          }
          started = await repair().then(() => true, () => false);
          statuses.add((await saved()).repairCheckouts?.[0].status ?? "none");
        });
        assertEquals(started, !reached, `${name} from ${by} ${from}`);
        if (started) break;
      }
      // The answers changed before, during and after the claim made its checkout.
      assertEquals(
        [...statuses],
        by === "read"
          ? ["none", "cancelled", "fetching", "creating", "created"]
          : ["none", "cancelled", "created"],
        `${name} by ${by}`,
      );
    }
  }
});

Deno.test("an interrupted checkout is taken over only while its source branch is confirmed", async () => {
  await withAnswers(async ({ answers, inspect, repair, reconcile, saved }) => {
    const status = async () => (await saved()).repairCheckouts!.map((claim) => claim.status);
    answers.compare = behind;
    answers.details1 = answers.details2 = settled();
    const place = repairPlace(new Set()), git = place.git;
    place.git = (cwd, args) =>
      args[0] === "worktree" ? Promise.reject(new Error("interrupted")) : git(cwd, args);
    await assertRejects(() => repair(place), Error, "interrupted");
    assertEquals(await status(), ["creating"]);
    for (const name of ["renamed", "feature..bad", undefined]) {
      const { rest, details } = answered(name);
      Object.assign(answers, { rest2: rest, details1: details, details2: details });
      // The first read alone can show that the claim belongs to another branch, or leave it open.
      for (answers.rest1 of [rest, nameless()]) {
        await assertRejects(reconcile, Error, undefined, name);
        assertEquals(await status(), ["creating"], name);
      }
      await assertRejects(inspect, Error, undefined, name);
    }
    Object.assign(answers, {
      rest1: nameless(),
      rest2: rest(),
      details1: settled(),
      details2: settled(),
    });
    assertEquals((await reconcile()).status, "created");
    assertEquals(await status(), ["created"]);
  });
});

Deno.test("a rename is found in whichever answer first names the branch", async () => {
  const renamed = () => broken(rest, ["head", "ref"], "renamed");
  // Every first read leaves the branch out, so only the claim remembers the old name.
  for (const listed of [undefined, "feature"]) {
    await withAnswers(async ({ answers, row, repair, saved }) => {
      Object.assign(row(1), { headBranch: listed });
      answers.compare = behind;
      answers.rest1 = nameless();
      answers.rest2 = (inspection: number) => inspection >= 3 ? renamed() : rest();
      answers.details1 = answers.details2 = (inspection: number) =>
        settled(inspection >= 3 ? { headRefName: "renamed" } : {});
      await assertRejects(repair, Error);
      assertEquals((await saved()).repairCheckouts!.map(({ status }) => status), ["cancelled"]);
    });
  }
  // The same holds for any later look at a checkout that the claim already made.
  await withAnswers(async ({ answers, repair, inspect }) => {
    answers.compare = behind;
    answers.details1 = answers.details2 = settled();
    await repair();
    await inspect();
    answers.rest1 = nameless();
    answers.rest2 = renamed();
    answers.details1 = answers.details2 = settled({ headRefName: "renamed" });
    assert(evidenceChanged(await assertRejects(inspect, Error)));
  });
  // A list that names another branch than the details is a rename, not a missing name.
  await withAnswers(async ({ answers, row, repair, saved }) => {
    Object.assign(row(1), { headBranch: "old-name" });
    answers.compare = behind;
    answers.details1 = answers.details2 = settled();
    await assertRejects(repair, Error, "changed or is outside the run");
    assertEquals((await saved()).repairCheckouts ?? [], []);
  });
  await withAnswers(async ({ answers, row, review, saved }) => {
    Object.assign(row(1), { headBranch: "old-name" });
    answers.details1 = answers.details2 = settled();
    await assertRejects(review, Error, "moved or is outside the run");
    assertEquals((await saved()).assignments, []);
  });
});

Deno.test("an interrupted checkout without a readable branch relies on its run, or stays held", async () => {
  await withAnswers(async ({ answers, repair, reconcile, resave, saved }) => {
    answers.compare = behind;
    answers.details1 = answers.details2 = settled();
    const place = repairPlace(new Set()), git = place.git;
    place.git = (cwd, args) =>
      args[0] === "worktree" ? Promise.reject(new Error("interrupted")) : git(cwd, args);
    await assertRejects(() => repair(place), Error, "interrupted");
    const answerWith = (name: string, head = HEAD) => {
      answers.rest1 = answers.rest2 = broken(
        () => broken(rest, ["head", "ref"], name),
        ["head", "sha"],
        head,
      );
      answers.details1 = answers.details2 = settled({ headRefName: name, headRefOid: head });
    };
    const UNKNOWN = "original source branch of the repair checkout cannot be established";
    for (const claimed of [undefined, "feature..bad"]) {
      for (
        const [tracked, live, reason] of [
          ["feature", "renamed", undefined],
          [undefined, "renamed", UNKNOWN],
          ["feature..bad", "feature", UNKNOWN],
        ]
      ) {
        await resave((record) => {
          record.repairCheckouts![0].headBranch = claimed;
          record.pullRequests!.find((item) => item.pullRequest.number === 1)!
            .pullRequest.headBranch = tracked;
        });
        const before = await saved();
        assertEquals(before.repairCheckouts![0].status, "creating");
        // Neither the same head nor a new one shows which branch the claim was made for.
        for (const head of [HEAD, "9".repeat(40)]) {
          answerWith(live!, head);
          await assertRejects(reconcile, Error, reason, `${claimed} ${tracked} ${live} ${head}`);
          assertEquals(await saved(), before);
        }
      }
    }
    // A claim and a list that name different branches do not establish one either.
    await resave((record) => {
      record.repairCheckouts![0].headBranch = "feature";
      record.pullRequests!.find((item) => item.pullRequest.number === 1)!
        .pullRequest.headBranch = "renamed";
    });
    answerWith("feature");
    await assertRejects(reconcile, Error, UNKNOWN);
    await resave((record) => {
      delete record.repairCheckouts![0].headBranch;
      record.pullRequests!.find((item) => item.pullRequest.number === 1)!
        .pullRequest.headBranch = "feature";
    });
    assertEquals((await reconcile()).status, "created");
  });
});

Deno.test("a name from the details takes the place that a complete answer gives it", async () => {
  const read = (row: Row) =>
    githubPullRequests(() => Promise.resolve({ code: 0, stdout: JSON.stringify(row), stderr: "" }))
      .read(ORDERED_REPO, 1);
  const whole = await read(rest()), learned = readPullRequest(whole);
  for (const pr of [await read(nameless()), whole]) {
    // Saved proofs hash the whole pull request, so its spelling must not depend on the answer.
    assertEquals(JSON.stringify(withSourceBranch(pr, learned)), JSON.stringify(whole));
  }
});

Deno.test("a pull request without a readable owner is never confirmed", async () => {
  for (
    const [first, last] of [
      ["bad name", "other/person"],
      ["bad name", "bad name"],
      ["author", "bad name"],
      ["bad name", "author"],
    ]
  ) {
    await withAnswers(async ({ answers, inspect, reason, startNewer }) => {
      const owned = (login: string) => () => broken(rest, ["user", "login"], login);
      answers.details1 = answers.details2 = settled();
      answers.rest1 = owned(first)();
      answers.rest2 = owned(last)();
      assert(!evidenceChanged(await assertRejects(inspect, Error)), `${first} ${last}`);
      assertEquals(await reason(), BRANCH_CHECK_REASONS.prMetadataIncomplete);
      // A proven change of its commits still counts beside the unreadable owner.
      answers.rest2 = broken(owned(last), ["head", "sha"], OTHER);
      assert(evidenceChanged(await assertRejects(inspect, Error)), `${first} ${last}`);
      answers.rest2 = owned(last)();
      await startNewer();
    });
  }
});

Deno.test("an unreadable target branch blocks only its own pull request", async () => {
  const at = (number: number, ref: unknown): Row =>
    broken(
      () => ({ ...rest(), number, created_at: `2020-01-0${number}T00:00:00Z` }),
      ["base", "ref"],
      ref,
    );
  const refresh = (listed: unknown, direct: unknown, state = "open") => {
    const source = githubPullRequests((args) => {
      const answer = args[1].includes("?state=open")
        ? [[at(2, "dev"), at(1, listed)]]
        : args[1].includes("/pulls/")
        ? { ...at(1, direct), state }
        : { sha: ORDERED_BASE };
      return Promise.resolve({ code: 0, stdout: JSON.stringify(answer), stderr: "" });
    });
    return refreshPullRequests(source, ORDERED_REPO, [], "oldest-first");
  };
  for (const bad of [" ", "", "\t", null, 42, undefined, ["dev"], {}, "dev..bad"]) {
    const [older, newer] = await refresh(bad, bad);
    assertEquals([older.obstacle, older.baseTip], ["base-unreadable", undefined], `${bad}`);
    assertEquals([newer.obstacle, newer.baseTip], [undefined, ORDERED_BASE]);
    // A direct read that names the target settles it at once, unless the pull request closed.
    const [settled] = await refresh(bad, "main");
    assertEquals([settled.pullRequest.baseBranch, settled.baseTip], ["main", ORDERED_BASE]);
    const [closed] = await refresh(bad, "main", "closed");
    assertEquals(closed.obstacle, "base-unreadable");
  }
  // A direct answer about another pull request, or without a readable commit, settles nothing.
  await withAnswers(async ({ row }) => {
    const listed = { ...row(1), baseBranch: "" };
    for (
      const [change, obstacle] of [
        [{}, undefined],
        [{ number: 3 }, "base-unreadable"],
        [{ head: "bad" }, "base-unreadable"],
      ] as const
    ) {
      const source = {
        open: () => Promise.resolve([listed]),
        read: () => Promise.resolve({ ...listed, baseBranch: "dev", ...change }),
        baseTip: () => Promise.resolve(ORDERED_BASE),
      };
      const [item] = await refreshPullRequests(source, ORDERED_REPO, []);
      assertEquals([item.pullRequest.number, item.obstacle], [1, obstacle]);
    }
  });
  // The saved run stays readable, and the newer pull request starts.
  for (const bad of ["", "dev..bad"]) {
    await withAnswers(async ({ answers, row, startNewer, saved }) => {
      row(1).baseBranch = bad;
      answers.rest1 = answers.rest2 = broken(rest, ["base", "ref"], bad);
      await startNewer();
      assertEquals(
        (await saved()).pullRequests!.map((item) => item.obstacle),
        ["base-unreadable", undefined, undefined],
      );
    });
  }
});

Deno.test("two inspections compare every fact, and no order or spelling of the same facts", () =>
  withAnswers(async ({ answers, inspect }) => {
    answers.details1 = answers.details2 = settled();
    const item = await inspect();
    const respelled = (value: unknown): unknown =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
          Object.entries(value).toReversed().map(([key, inner]) => [key, respelled(inner)]),
        )
        : value;
    assert(sameInspection(item, respelled(item) as typeof item));
    const changes: [Path, unknown][] = [
      [["pullRequest", "head"], OTHER],
      [["pullRequest", "title"], "Other"],
      [["pullRequest", "draft"], true],
      [["currentBaseTip"], OTHER],
      [["activeAuthor"], true],
      [["repairAccess"], "denied"],
      [["branch", "state"], "behind"],
      [["version", "state"], "needs-bump"],
      [["review", "checks"], "failed"],
      [["review", "reviewer"], "Other"],
      [["review", "onlySmallSuggestions"], true],
      [["review", "findings", "comments"], []],
      [["review"], undefined],
    ];
    for (const [path, value] of changes) {
      const other = broken(() => structuredClone(item) as unknown as Row, path, value);
      assert(!sameInspection(item, other as unknown as typeof item), path.join("."));
    }
  }));

Deno.test("a new list never renames an older interrupted checkout", async () => {
  for (const claimed of [undefined, "feature..bad"]) {
    await withAnswers(async ({ answers, reason, repair, reconcile, resave, row, saved }) => {
      answers.compare = behind;
      answers.details1 = answers.details2 = settled();
      const place = repairPlace(new Set()), git = place.git;
      place.git = (cwd, args) =>
        args[0] === "worktree" ? Promise.reject(new Error("interrupted")) : git(cwd, args);
      await assertRejects(() => repair(place), Error, "interrupted");
      await resave((record) => void (record.repairCheckouts![0].headBranch = claimed));
      /** Rename the pull request everywhere, and let the run see it in a new list. */
      const listAs = async (name: string) => {
        const { rest, details } = answered(name);
        Object.assign(answers, { rest1: rest, rest2: rest, details1: details, details2: details });
        Object.assign(row(1), { headBranch: name });
        await reason();
      };
      // A second refresh sees only the new name, and still does not make it the old one.
      for (let refresh = 0; refresh < 2; refresh++) {
        await listAs("renamed");
        await assertRejects(reconcile, Error, "cannot be established", `${claimed} ${refresh}`);
        const { status, headBranch } = (await saved()).repairCheckouts![0];
        assertEquals([status, headBranch], ["creating", "feature"]);
      }
      await listAs("feature");
      assertEquals((await reconcile()).status, "created");
    });
  }
});

Deno.test("a checkout whose branch was never known stays held through every new list", async () => {
  for (const listed of [undefined, "feature..bad"]) {
    for (const interrupted of [true, false]) {
      await withAnswers(async ({ answers, inspect, reason, repair, reconcile, resave, saved }) => {
        answers.compare = behind;
        answers.details1 = answers.details2 = settled();
        const place = repairPlace(new Set()), git = place.git;
        if (interrupted) {
          place.git = (cwd, args) =>
            args[0] === "worktree" ? Promise.reject(new Error("interrupted")) : git(cwd, args);
          await assertRejects(() => repair(place), Error, "interrupted");
        } else {
          await repair(place);
          // The run may use its own finished checkout while the claim names the branch.
          assertEquals((await inspect()).repairInProgress, false);
        }
        await resave((record) => {
          delete record.repairCheckouts![0].headBranch;
          record.pullRequests!.find((item) => item.pullRequest.number === 1)!
            .pullRequest.headBranch = listed;
        });
        // The new list names a branch, but nothing shows that the claim was made for it.
        for (let refresh = 0; refresh < 2; refresh++) {
          await reason();
          const { pullRequests, repairCheckouts: [claim] = [] } = await saved();
          const row = pullRequests!.find((item) => item.pullRequest.number === 1)!;
          assertEquals(
            [row.pullRequest.headBranch, claim.headBranch, claim.sourceUnknown],
            ["feature", undefined, true],
          );
          await assertRejects(reconcile, Error, "cannot be established");
          assertEquals((await inspect()).repairInProgress, true);
        }
      });
    }
  }
});

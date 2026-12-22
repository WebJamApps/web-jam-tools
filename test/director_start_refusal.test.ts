// web-jam-tools#2400: an ordered run shows why its oldest pull request cannot start, and moves on.
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { capacityHolders, parseRunRecord, standingRefusal } from "../src/director/record.ts";
import { prepareRepairCheckout } from "../src/director/repair_checkout.ts";
import { recordOutcome, recordQuestion } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { ORDERED_REPO, reviewTarget, withOrderedRun } from "./support/ordered_queue_fixture.ts";

const NOT_NEXT = "not the oldest eligible";

Deno.test("an oldest pull request without an eligible reviewer lets the next one start", () =>
  withOrderedRun(async ({ id, options, source, selection, refusals }) => {
    const start = (number: number) => preparePrHandoff(id, reviewTarget(number), source, options);
    await assertRejects(() => start(2), Error, NOT_NEXT);
    selection.set(1, { eligible: false, reason: "No independent reviewer is available" });
    await assertRejects(() => start(1), Error, "No independent reviewer is available");

    const queue = await refreshReviewQueue(id, source, undefined, options);
    assertEquals(queue.items.map((item) => item.number), [1, 2, 3]);
    assertEquals(queue.items[0].action, "review");
    assertStringIncludes(queue.items[0].reason, "Passed over");
    assertStringIncludes(queue.items[0].reason, "gpt-6.3-astra");
    assertStringIncludes(queue.items[0].reason, "No independent reviewer is available");
    assert(!queue.items[1].reason.includes("Passed over"));

    // Only the next one moves up, not any later one.
    await assertRejects(() => start(3), Error, NOT_NEXT);
    assertEquals((await start(2)).key, `pr:${ORDERED_REPO}#2`);

    // The one passed over can be tried again, and its refusal ends once it starts.
    selection.delete(1);
    assertEquals((await start(1)).key, `pr:${ORDERED_REPO}#1`);
    assertEquals(await refusals(), []);
  }));

Deno.test("an allowance shortfall or a broken checkout also lets the next one start", () =>
  withOrderedRun(async ({ id, options, source, brokenCheckout, refusals }) => {
    let codex = 0;
    const limited = {
      ...options,
      readAllowanceBalances: () => Promise.resolve({ codex: [codex] }),
    };
    const start = (number: number) => preparePrHandoff(id, reviewTarget(number), source, limited);
    await assertRejects(() => start(1), Error, "codex allowance is unavailable");
    brokenCheckout.add(2);
    codex = 1;
    await assertRejects(() => start(2), Error, "unreadable");
    assertEquals((await refusals()).map((item) => [item.number, item.reason]), [
      [1, "The codex allowance is unavailable"],
      [2, "PR handoff evidence is unreadable"],
    ]);
    assertEquals((await start(3)).key, `pr:${ORDERED_REPO}#3`);
  }));

Deno.test("a repair checkout refused before creation lets the next repair start", () =>
  withOrderedRun(async ({ id, options, source, behind, refusals }) => {
    behind.add(1).add(2);
    const prepare = (number: number) =>
      prepareRepairCheckout(id, ORDERED_REPO, number, source, options, {
        absent: () => Promise.resolve(true),
        verify: () => Promise.resolve("d".repeat(64)),
        realPath: (path) => Promise.resolve(String(path)),
        git: (_cwd, args) => {
          const answers: Record<string, string> = {
            remote: `https://github.com/${ORDERED_REPO}.git`,
            "rev-parse": args[1] === "--verify" ? "a".repeat(40) : "/tmp/common-git",
            "symbolic-ref": `fix-pr/${number}`,
          };
          // The first repair's local branch is already there.
          const code = args[0] === "show-ref" && number !== 1 ? 1 : 0;
          return Promise.resolve({ code, stdout: answers[args[0]] ?? "" });
        },
      });
    await assertRejects(() => prepare(2), Error, NOT_NEXT);
    assertEquals(await refusals(), []);
    await assertRejects(() => prepare(1), Error, "branch already exists");
    assertEquals((await refusals()).map((item) => [item.number, item.action, item.reason]), [
      [1, "repair-base", "The repair branch already exists or is unreadable"],
    ]);
    assertEquals((await prepare(2)).path, "/tmp/fix-pr-2");
  }));

Deno.test("a refusal ends when the pull request or what it waited on changes", () =>
  withOrderedRun(async ({ id, options, source, row, behind, selection, refusals }) => {
    const start = (number: number) => preparePrHandoff(id, reviewTarget(number), source, options);
    const refuse = async () => {
      selection.set(1, { eligible: false });
      await assertRejects(() => start(1), Error, "ineligible");
      assertEquals((await refusals()).length, 1);
    };
    await refuse();
    row(1).head = "e".repeat(40);
    await assertRejects(() => start(2), Error, NOT_NEXT);
    assertEquals(await refusals(), []);

    // A repair is a different start from the review that was refused.
    await refuse();
    behind.add(1);
    await assertRejects(() => start(2), Error, NOT_NEXT);
    behind.delete(1);

    // Work that was running at the refusal has ended, so its place is free again.
    const running = await start(2);
    await refuse();
    await recordOutcome(id, running.key, running.handoffId, { notStarted: true }, options);
    await assertRejects(() => start(3), Error, NOT_NEXT);

    // Work or a question that came later does not end it.
    await refuse();
    await recordQuestion(id, {
      id: "allowance",
      text: "Is there capacity?",
      from: "codex",
      allowance: "codex",
      askedAt: new Date().toISOString(),
    }, options);
    assertEquals((await start(2)).key, `pr:${ORDERED_REPO}#2`);
  }));

Deno.test("a request that is out of turn or itself wrong is not saved as a refusal", () =>
  withOrderedRun(async ({ id, options, source, selection, refusals }) => {
    const start = (number: number) => preparePrHandoff(id, reviewTarget(number), source, options);
    selection.set(2, { eligible: false, reason: "Out of turn" });
    await assertRejects(() => start(2), Error, "Out of turn");
    selection.set(1, { workerSettingsVerified: false });
    await assertRejects(() => start(1), Error, "ineligible");
    await assertRejects(
      () => preparePrHandoff(id, { ...reviewTarget(1), skill: "fix-pr" }, source, options),
      Error,
    );
    assertEquals(await refusals(), []);
  }));

Deno.test("a saved refusal is checked when the run is read", () =>
  withOrderedRun(async ({ id, options, source, selection }) => {
    selection.set(1, { eligible: false });
    await assertRejects(() => preparePrHandoff(id, reviewTarget(1), source, options), Error);
    const saved = await readRun(id, options);
    assert("record" in saved);
    const [refusal] = saved.record.startRefusals!;
    assertEquals(refusal.waitingOn, capacityHolders(saved.record));
    assert(standingRefusal(saved.record, { repository: ORDERED_REPO.toUpperCase(), number: 1 }));
    for (
      const startRefusals of [
        [refusal, refusal],
        [{ ...refusal, head: "short" }],
        [{ ...refusal, reason: "" }],
        [{ ...refusal, waitingOn: [7] }],
      ]
    ) {
      let refused = false;
      try {
        parseRunRecord({ ...saved.record, startRefusals }, id);
      } catch {
        refused = true;
      }
      assert(refused);
    }
  }));

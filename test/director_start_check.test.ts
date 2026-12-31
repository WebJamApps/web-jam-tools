// web-jam-tools#2400: an ordered run checks live why its oldest pull request cannot start.
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  BRANCH_CHECK_REASONS,
  BranchCheckError,
  ChangedEvidenceError,
  ReportedBaseRefreshError,
} from "../src/director/branch_target.ts";
import { attestPrAttribution, challengePrAttribution } from "../src/director/pr_attribution.ts";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import { githubPrHandoffSource, withStartCheck } from "../src/director/pr_handoff_source.ts";
import { githubQueueFacts, type QueueRead } from "../src/director/queue_github.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { parseRunRecord, type WorkerRef } from "../src/director/record.ts";
import { prepareRepairCheckout } from "../src/director/repair_checkout.ts";
import {
  type DirectorOptions,
  finishAssignment,
  recordOutcome,
  recordQuestion,
  refreshPullRequestRun,
} from "../src/director/run.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import { readRun } from "../src/director/store.ts";
import {
  ORDERED_BASE,
  ORDERED_REPO,
  repairPlace,
  reviewTarget,
  withOrderedRun,
} from "./support/ordered_queue_fixture.ts";

const HEAD = "a".repeat(40);

const NOT_NEXT = "not the oldest eligible";
const noReviewer = { status: "cannot-start" as const, reason: "No independent reviewer" };

for (const action of ["review", "checkout"]) {
  Deno.test(`refreshing the ordered queue during ${action} releases only the unstarted attempt`, () =>
    withOrderedRun(async ({ id, options, source, row, behind }) => {
      if (action === "checkout") behind.add(1);
      const racing = {
        ...source,
        inspect: async (repo: string, number: number) => {
          const saved = await readRun(id, options);
          assert("record" in saved);
          if (
            number === 1 && (saved.record.assignments[0]?.status === "intended" ||
              saved.record.repairCheckouts?.[0].status === "reserved")
          ) {
            row(1).head = "e".repeat(40);
            await refreshReviewQueue(id, source, undefined, options);
          }
          return await source.inspect(repo, number);
        },
      };
      const start = (input: typeof source) =>
        action === "review"
          ? preparePrHandoff(id, reviewTarget(1), input, options)
          : prepareRepairCheckout(id, ORDERED_REPO, 1, input, options, repairPlace(new Set()));
      await assertRejects(async () => await start(racing), Error, "changed");
      const saved = await readRun(id, options);
      assert("record" in saved);
      assertEquals(
        saved.record.pullRequests?.find((p) => p.pullRequest.number === 1)?.pullRequest.head,
        row(1).head,
      );
      if (action === "review") {
        assertEquals(saved.record.assignments[0].status, "failed");
        assert(saved.record.assignments[0].handoffs[0].allowanceReservation?.releasedAt);
      } else assertEquals(saved.record.repairCheckouts?.[0].status, "cancelled");
      row(1).head = HEAD;
      await refreshReviewQueue(id, source, undefined, options);
      await start(source);
    }));
}

Deno.test("an oldest pull request that cannot start now lets only the next one start", () =>
  withOrderedRun(async ({ id, options, source, checks }) => {
    const start = (number: number) => preparePrHandoff(id, reviewTarget(number), source, options);
    await assertRejects(() => start(2), Error, NOT_NEXT);
    checks.set(1, noReviewer);

    const queue = await refreshReviewQueue(id, source, undefined, options);
    assertEquals(queue.items.map((item) => [item.number, item.action, item.cannotStart]), [
      [1, "review", true],
      [2, "review", undefined],
      [3, "review", undefined],
    ]);
    assertEquals(queue.items[0].reason, "Cannot start now: No independent reviewer");
    await assertRejects(() => start(3), Error, `${ORDERED_REPO}#2 comes first`);
    assertEquals((await start(2)).key, `pr:${ORDERED_REPO}#2`);

    // Nothing is remembered: once the older one can start, a newer one may not pass it.
    checks.delete(1);
    await assertRejects(() => start(3), Error, `${ORDERED_REPO}#1 comes first`);
    assertEquals((await start(1)).key, `pr:${ORDERED_REPO}#1`);
    assertEquals((await start(3)).key, `pr:${ORDERED_REPO}#3`);
  }));

Deno.test("a refused start alone never lets a newer pull request pass", () =>
  withOrderedRun(async ({ id, options, source, selection }) => {
    const start = (number: number) => preparePrHandoff(id, reviewTarget(number), source, options);
    // This worker was turned down, but the live check still finds another that could start it.
    selection.set(1, { eligible: false, reason: "This worker contributed" });
    await assertRejects(() => start(1), Error, "This worker contributed");
    await assertRejects(() => start(2), Error, NOT_NEXT);

    // Evidence that changes in the last check releases the claim and keeps the turn.
    selection.delete(1);
    let reads = 0;
    const changing = {
      ...source,
      checkout: () => Promise.resolve(String(++reads).repeat(64)),
    };
    await assertRejects(
      () => preparePrHandoff(id, reviewTarget(1), changing, options),
      Error,
      "evidence changed",
    );
    await assertRejects(() => start(2), Error, NOT_NEXT);
    assertEquals((await start(1)).key, `pr:${ORDERED_REPO}#1`);
  }));

Deno.test("a step the coordinator still owes holds newer pull requests", () =>
  withOrderedRun(async ({ id, options, source, checks }) => {
    checks.set(1, { status: "needs-step", reason: "confirm its contributors" });
    const queue = await refreshReviewQueue(id, source, undefined, options);
    assertEquals(queue.items[0].cannotStart, undefined);
    await assertRejects(
      () => preparePrHandoff(id, reviewTarget(2), source, options),
      Error,
      "confirm its contributors",
    );
  }));

Deno.test("without a live check only the oldest starts, and a failed check hides its details", () =>
  withOrderedRun(async ({ id, options, source, checks }) => {
    checks.set(1, noReviewer);
    const { startCheck: _, ...unchecked } = source;
    await assertRejects(
      () => preparePrHandoff(id, reviewTarget(2), unchecked, options),
      Error,
      NOT_NEXT,
    );
    checks.set(1, new Error("token abc")).set(2, new DirectorRefusal("conflict", "No place"));
    const { items } = await refreshReviewQueue(id, source, undefined, options);
    assertEquals(items.map((item) => item.reason).slice(0, 2), [
      "Cannot start now: The evidence needed to start it is unreadable",
      "Cannot start now: No place",
    ]);
    assertEquals(
      (await preparePrHandoff(id, reviewTarget(3), source, options)).key,
      `pr:${ORDERED_REPO}#3`,
    );
  }));

Deno.test("an allowance question asked during a start does not make the queue stale", () =>
  withOrderedRun(async ({ id, options, source }) => {
    let asked = false;
    const asking = {
      ...source,
      select: async (repository: string, number: number) => {
        if (!asked) {
          asked = true;
          await recordQuestion(id, {
            id: "allowance",
            text: "Is there capacity?",
            from: "codex",
            allowance: "codex",
            askedAt: new Date().toISOString(),
          }, options);
        }
        return await source.select(repository, number);
      },
    };
    assertEquals(
      (await preparePrHandoff(id, reviewTarget(1), asking, options)).key,
      `pr:${ORDERED_REPO}#1`,
    );
  }));

type Run = Parameters<Parameters<typeof withOrderedRun>[0]>[0];
/** The production check over the ordered queue, with a chosen author, rank table and capacity. */
async function production(
  { id, source, row }: Run,
  options: DirectorOptions,
  taken: ReadonlySet<number> = new Set(),
) {
  await refreshPullRequestRun(id, source.pullRequests, options);
  const state = {
    author: "Claude Code — Claude Opus" as string | undefined,
    label: "Opus",
    ranks: { opus: 4, astra: 5 } as Record<string, number>,
    /** Codex models whose settings this installation cannot show. */
    unlisted: new Set<string>(),
    /** The contributor evidence cannot be read, for this reason. */
    unreadable: undefined as Error | undefined,
    /** The active agy models; leave unset to use the generated model list. */
    agyModels: undefined as string[] | undefined,
    /** Models with allowance; leave unset to take the real readings. */
    capacity: undefined as Set<string> | undefined,
  };
  const attribution = {
    read: (ref: { repo: string; number: number }) => {
      if (state.unreadable) return Promise.reject(state.unreadable);
      const { head } = row(ref.number);
      return Promise.resolve({
        ref,
        head,
        baseTip: ORDERED_BASE,
        body: state.author ? `Work\n\n🤖 Work by ${state.author}` : "Work",
        commits: [head],
        comments: [],
      });
    },
    label: () => Promise.resolve(state.label),
  };
  const confirm = async (number: number) => {
    const ref = { repo: ORDERED_REPO, number };
    const { digest } = await challengePrAttribution(id, ref, options, attribution);
    await attestPrAttribution(
      id,
      ref,
      {
        digest,
        contributors: [{ commit: row(number).head, source: "body", model: state.label }],
      },
      options,
      attribution,
    );
  };
  const queue = { pullRequests: source.pullRequests, inspect: source.inspect };
  const dependencies = () => ({
    attribution,
    ranks: () => Promise.resolve(state.ranks),
    effort: (model: string) =>
      state.unlisted.has(model)
        ? Promise.reject(new Error("Codex model support is ambiguous"))
        : Promise.resolve(["high"]),
    repairPlace: repairPlace(taken),
    agyModels: state.agyModels,
    ...(state.capacity
      ? {
        capacity: (worker: { model: string }) => Promise.resolve(state.capacity!.has(worker.model)),
      }
      : {}),
  });
  const checked = () => withStartCheck(id, queue, options, dependencies());
  const handoff = (given: DirectorOptions = options) => ({
    ...githubPrHandoffSource(id, given, {
      ...dependencies(),
      queue,
      pullRequests: source.pullRequests,
    }),
    checkout: () => Promise.resolve("c".repeat(64)),
  });
  const select = (number: number, model: string) =>
    handoff().select(
      ORDERED_REPO,
      number,
      { tool: "claude-code", model, effort: "high", ultracode: false },
      "fix-pr",
    );
  const check = async (number: number) =>
    await checked().startCheck!(await source.inspect(ORDERED_REPO, number))();
  return { state, attribution, confirm, check, select, handoff, source: checked };
}

Deno.test("the production check asks for contributors first and finds any worker that can start", () =>
  withOrderedRun(async (run) => {
    const { state, confirm, check, handoff } = await production(run, run.options);
    state.capacity = new Set(["gpt-6.3-astra"]);
    assertEquals((await check(1)).status, "needs-step");
    await confirm(1);
    assertEquals(await check(1), { status: "startable" });

    // One worker without allowance does not decide for the others.
    state.ranks = { opus: 4, astra: 5, neon: 5, sol: 5, carbon: 5 };
    state.capacity = new Set(["gemini-4-neon-high"]);
    assertEquals(await check(1), { status: "startable" });
    // A held model never counts. Director never picks Carbon by itself, but Josh may ask for it.
    const carbon = { tool: "agy" as const, model: "gemini-4-carbon-high", effort: "high" };
    state.capacity = new Set(["gpt-6.2-sol", carbon.model]);
    assertEquals((await check(1)).status, "cannot-start");
    assertEquals(
      (await handoff({
        ...run.options,
        readNativeListing: () => Promise.resolve({ "/root": "running" }),
      }).select(ORDERED_REPO, 1, carbon, "pr-review")).eligible,
      true,
    );
    state.ranks = { opus: 4, astra: 5 };
    state.capacity = new Set();
    assertEquals(await check(1), {
      status: "cannot-start",
      reason: "No verified codex allowance is available",
    });

    // Nobody ranks high enough to review it.
    state.ranks = { opus: 9, astra: 5, sol: 5 };
    const alone = await check(1);
    assert(alone.status === "cannot-start");
    assertStringIncludes(alone.reason, "independent");

    // A new commit needs a new judgment; an unsigned pull request can never get one.
    run.row(1).head = "e".repeat(40);
    assertEquals((await check(1)).status, "needs-step");
    state.author = undefined;
    const unsigned = await check(1);
    assert(unsigned.status === "cannot-start");
    assertStringIncludes(unsigned.reason, "No signature");
  }));

Deno.test("the production check uses the claim's own place and allowance rules, saving nothing", () =>
  withOrderedRun(async (run) => {
    let codex = 1, workers = 0;
    const options: DirectorOptions = {
      ...run.options,
      readCodexAccount: () => Promise.resolve(undefined),
      readAllowanceBalances: () => Promise.resolve({ codex: [codex] }),
      readNativeListing: () =>
        Promise.resolve({
          "/root": "running",
          ...Object.fromEntries(
            Array.from({ length: workers }, (_, index) => [`/root/w${index}`, "running"]),
          ),
        }),
    };
    const { state, confirm, check } = await production(run, options);
    await confirm(1);
    const before = await readRun(run.id, options);
    const refused = async (text: string) => {
      const result = await check(1);
      assert(result.status === "cannot-start", JSON.stringify(result));
      assertStringIncludes(result.reason, text);
    };
    // An unknown reading blocks the start, but only a real start may ask Josh about it.
    await refused("No verified codex allowance");
    assertEquals(await readRun(run.id, options), before);

    state.capacity = new Set(["gpt-6.3-astra"]);
    assertEquals(await check(1), { status: "startable" });
    codex = 0;
    await refused("codex allowance is unavailable");
    codex = 1;
    workers = 4;
    await refused("No workstream place");
    // An Astra coordinator needs no place to review it directly.
    await Deno.writeTextFile(
      run.sessionPath,
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.3-astra", effort: "high" },
      }) +
        "\n",
      { append: true },
    );
    assertEquals(await check(1), { status: "startable" });
    assertEquals(await readRun(run.id, options), before);
    // It may not review at an effort that this Codex installation does not offer.
    await Deno.writeTextFile(
      run.sessionPath,
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.3-astra", effort: "xhigh" },
      }) + "\n",
      { append: true },
    );
    await refused("No workstream place");
  }));

Deno.test("an older pull request that becomes startable during a newer start keeps its turn", () =>
  withOrderedRun(async ({ id, options, source, checks }) => {
    checks.set(1, noReviewer);
    const freed = {
      ...source,
      select: (repository: string, number: number) => {
        checks.delete(1);
        return source.select(repository, number);
      },
    };
    await assertRejects(
      () => preparePrHandoff(id, reviewTarget(2), freed, options),
      Error,
      `${ORDERED_REPO}#1 comes first: it can start now`,
    );
    checks.set(1, noReviewer);
    assertEquals(
      (await preparePrHandoff(id, reviewTarget(2), source, options)).key,
      `pr:${ORDERED_REPO}#2`,
    );
  }));

/** A run whose first pull request is under review and holds half of the Codex allowance. */
async function halfCommitted(run: Run, codex: () => number) {
  const { id, source } = run;
  const options: DirectorOptions = {
    ...run.options,
    allowanceMinimums: undefined,
    readAllowanceBalances: () => Promise.resolve({ codex: [codex()], "claude-code": [1] }),
    readNativeListing: () => Promise.resolve({ "/root": "running" }),
  };
  const first = { ...options, allowanceMinimums: { codex: 0.5 } };
  await preparePrHandoff(id, reviewTarget(1), source, first);
  const made = await production(run, options);
  made.state.capacity = new Set(["gpt-6.3-astra"]);
  await made.confirm(2);
  await made.confirm(3);
  const start = (number: number, allowanceMinimums?: DirectorOptions["allowanceMinimums"]) => {
    const given = { ...options, allowanceMinimums };
    return preparePrHandoff(id, reviewTarget(number), made.handoff(given), given);
  };
  return { ...made, options, start };
}

Deno.test("an older pull request that cannot be sized holds newer ones, whatever a start estimates", () =>
  withOrderedRun(async (run) => {
    let codex = 1;
    const { check, start, options, handoff } = await halfCommitted(run, () => codex);
    const held = async () => {
      const result = await check(2);
      assert(result.status === "needs-step", JSON.stringify(result));
      assertStringIncludes(result.reason, "--minimums that estimate codex, for example for gpt-6");
      const error = await assertRejects(() => start(3, { codex: 0.1 }), Error, "#2 comes first");
      assertStringIncludes(error.message, "start it with --minimums that estimate codex");
    };
    await held();
    // A refused start, for the wrong work, settings or amount, never lets a newer one pass.
    await assertRejects(() => start(2, { codex: 0.8 }), Error, "Insufficient codex capacity");
    await held();
    const given = { ...options, allowanceMinimums: { codex: 0.8 } };
    for (
      const wrong of [
        { ...reviewTarget(2), skill: "fix-pr" as const },
        {
          ...reviewTarget(2),
          worker: { tool: "codex" as const, model: "gpt-6.3-astra", effort: "none" },
        },
      ]
    ) await assertRejects(() => preparePrHandoff(run.id, wrong, handoff(given), given), Error);
    await assertRejects(
      () =>
        prepareRepairCheckout(
          run.id,
          ORDERED_REPO,
          2,
          handoff(given),
          given,
          repairPlace(new Set()),
        ),
      Error,
    );
    await held();
    // Once the running work has the rest of the allowance, this one clearly cannot start.
    codex = 0.5;
    assertEquals((await check(2)).status, "cannot-start");
    codex = 1;
    await start(2, { codex: 0.2 });
    const saved = await readRun(run.id, options);
    assert("record" in saved);
    assertEquals(
      saved.record.assignments.at(-1)!.handoffs.at(-1)!.allowanceReservation!.minimums,
      { codex: 0.2 },
    );
  }));

Deno.test("an allowance that others fully committed is passed without asking for an estimate", () =>
  withOrderedRun(async (run) => {
    let codex = 0.5;
    const { state, check } = await halfCommitted(run, () => codex);
    assertEquals(await check(2), {
      status: "cannot-start",
      reason: "Active reservations already commit the remaining codex allowance",
    });
    codex = 0.6;
    assertEquals((await check(2)).status, "needs-step");
    // A reviewer on another allowance needs no estimate at all.
    state.ranks.neon = 5;
    state.capacity!.add("gemini-4-neon-high");
    codex = 0.5;
    assertEquals(await check(2), { status: "startable" });
  }));

Deno.test("an older pull request's new evidence during a newer start restores its turn", () =>
  withOrderedRun(async (run) => {
    const { id, failing } = run;
    const options: DirectorOptions = {
      ...run.options,
      readNativeListing: () => Promise.resolve({ "/root": "running" }),
    };
    const { state, confirm, handoff } = await production(run, options);
    state.capacity = new Set(["gpt-6.3-astra"]);
    for (const number of [1, 2]) await confirm(number);
    // Only its implementer may repair it, and that worker has no allowance.
    failing.add(1);
    const { items } = await refreshReviewQueue(id, handoff(), undefined, options);
    assertEquals([items[0].action, items[0].cannotStart], ["fix-implementer", true]);
    const current = handoff();
    const during = (change: () => void) => ({
      ...current,
      select: async (...args: Parameters<typeof current.select>) => {
        change();
        return await current.select(...args);
      },
    });
    await assertRejects(
      () => preparePrHandoff(id, reviewTarget(2), during(() => failing.delete(1)), options),
      Error,
      `${ORDERED_REPO}#1 comes first: it can start now`,
    );
    // A new commit cannot be judged from the old evidence either.
    failing.add(1);
    const move = () => {
      run.row(1).head = "e".repeat(40);
    };
    await assertRejects(
      () => preparePrHandoff(id, reviewTarget(2), during(move), options),
      Error,
      "refresh the queue again",
    );
    run.row(1).head = HEAD;
    assertEquals(
      (await preparePrHandoff(id, reviewTarget(2), handoff(), options)).key,
      `pr:${ORDERED_REPO}#2`,
    );
  }));

Deno.test("a repair is reserved for the action it needs now, not the one the refresh saw", () =>
  withOrderedRun(async (run) => {
    const { id, failing, source } = run;
    const options = { ...run.options, allowanceMinimums: undefined };
    const { state, confirm, source: checked } = await production(run, options);
    state.capacity = new Set(["gpt-6.3-astra"]);
    await confirm(1);
    let reads = 0;
    const changing = {
      ...checked(),
      inspect: (repository: string, number: number) => {
        // The refresh finds a possible Astra review; then its checks fail.
        if (number === 1 && ++reads === 2) failing.add(1);
        return source.inspect(repository, number);
      },
    };
    await assertRejects(
      () => prepareRepairCheckout(id, ORDERED_REPO, 1, changing, options, repairPlace(new Set())),
      Error,
      "cannot be prepared now: No verified claude-code allowance",
    );
    const saved = await readRun(id, options);
    assert("record" in saved);
    assertEquals(saved.record.repairCheckouts ?? [], []);
  }));

Deno.test("a repair's checkout and handoff use only the reviewers that its estimate was made for", () =>
  withOrderedRun(async (run) => {
    run.behind.add(2).add(3);
    const { state, options, check, confirm, handoff } = await halfCommitted(run, () => 1);
    state.author = "Claude Code — Claude Haiku 5.5";
    state.label = "Haiku";
    await confirm(2);
    await confirm(3);
    const luna = "gpt-6-luna", terra = "gpt-6.1-terra", sonnet = "claude-sonnet-5-6";
    state.ranks = { luna: 1, haiku: 1, terra: 2, sonnet: 2, opus: 5, astra: 5 };
    state.capacity = new Set([luna, terra, sonnet]);
    const place = repairPlace(new Set());
    const prepare = (number: number, allowanceMinimums?: DirectorOptions["allowanceMinimums"]) => {
      const given = { ...options, allowanceMinimums };
      return prepareRepairCheckout(run.id, ORDERED_REPO, number, handoff(given), given, place);
    };
    const select = (model: string, allowanceMinimums: DirectorOptions["allowanceMinimums"]) => {
      const worker: WorkerRef = model === luna
        ? { tool: "codex", model, effort: "high" }
        : { tool: "claude-code", model, effort: "high", ultracode: false };
      return handoff({ ...options, allowanceMinimums }).select(ORDERED_REPO, 2, worker, "fix-pr");
    };
    const needs =
      `estimate codex, for example for ${luna} with a review by ${terra}; or codex and claude-code`;
    await assertRejects(() => prepare(2), Error, needs);
    // Figures that match no pair are refused with the estimates that would be useful.
    await assertRejects(() => prepare(2, { "agy-gemini": 0.1 }), Error, needs);
    // Figures that match a pair but do not fit it say so, and the newer repair still waits.
    await assertRejects(() => prepare(2, { codex: 0.8 }), Error, "Insufficient codex capacity");
    await assertRejects(() => prepare(3, { codex: 0.2 }), Error, "#2 comes first");
    assertEquals((await check(2)).status, "needs-step");

    // Luna and Terra together need too much, so the estimate is for Luna and Sonnet: the checkout
    // and the handoff both use Sonnet.
    const split = { codex: 0.2, "claude-code": 0.1 };
    assertEquals((await select(luna, { codex: 0.2 })).reviewer, "terra");
    assertEquals((await select(luna, split)).reviewer, "sonnet");
    assertEquals((await prepare(2, split)).path, "/tmp/fix-pr-2");
    await assertRejects(
      () => select(luna, { "agy-gemini": 0.1 }),
      Error,
      `${terra} would review this repair, so --minimums must estimate codex for ${luna}`,
    );
    const haiku = "claude-haiku-5-5";
    state.capacity = new Set([haiku, terra, sonnet]);
    assertEquals((await select(haiku, split)).reviewer, "terra");
    assertEquals((await select(haiku, { "claude-code": 0.3 })).reviewer, "sonnet");
  }));

Deno.test("an estimate for other work than the refresh found is not used", () =>
  withOrderedRun(async (run) => {
    run.behind.add(1);
    const { state, confirm, handoff } = await production(run, run.options);
    state.author = "Claude Code — Claude Haiku 5.5";
    state.label = "Haiku";
    state.ranks = { luna: 1, haiku: 1, terra: 2, opus: 4, astra: 5 };
    state.capacity = new Set(["gpt-6-luna", "gpt-6.1-terra", "claude-haiku-5-5"]);
    await confirm(1);
    const source = handoff();
    let reads = 0;
    const changing = {
      ...source,
      inspect: (repository: string, number: number) => {
        // The refresh finds a rebase; then its branch is current and its checks fail.
        if (number === 1 && ++reads === 2) {
          run.behind.delete(1);
          run.failing.add(1);
        }
        return source.inspect(repository, number);
      },
    };
    const place = repairPlace(new Set());
    await assertRejects(
      () => prepareRepairCheckout(run.id, ORDERED_REPO, 1, changing, run.options, place),
      Error,
      "changed during this start",
    );
    reads = 0;
    run.behind.add(1);
    run.failing.delete(1);
    const target = {
      ...reviewTarget(1),
      skill: "fix-pr" as const,
      worker: { tool: "codex" as const, model: "gpt-6-luna", effort: "high" },
    };
    await assertRejects(() => preparePrHandoff(run.id, target, changing, run.options), Error);
    const read = await readRun(run.id, run.options);
    assert("record" in read);
    assertEquals([read.record.assignments, read.record.repairCheckouts ?? []], [[], []]);
  }));

Deno.test("a repair is reserved only when its own live check can start it", () =>
  withOrderedRun(async ({ id, options: started, source, behind, checks }) => {
    const options = { ...started, allowanceMinimums: undefined };
    behind.add(1);
    const prepare = () =>
      prepareRepairCheckout(id, ORDERED_REPO, 1, source, options, repairPlace(new Set()));
    checks.set(1, { status: "needs-step", reason: "confirm its contributors" });
    await assertRejects(prepare, Error, "cannot be prepared now: confirm its contributors");
    checks.set(1, noReviewer);
    await assertRejects(prepare, Error, "cannot be prepared now: No independent reviewer");
    checks.delete(1);
    assertEquals((await prepare()).path, "/tmp/fix-pr-1");
  }));

Deno.test("a pull request nobody can start is passed without waiting for its contributors", () =>
  withOrderedRun(async (run) => {
    const taken = new Set([1]);
    run.behind.add(1);
    const { state, attribution, check } = await production(run, run.options, taken);
    state.capacity = new Set(["gpt-6-luna", "gpt-6.3-astra"]);
    state.ranks = { luna: 1, opus: 4, astra: 5 };
    await assertRejects(() => check(1), DirectorRefusal, "branch already exists");
    taken.clear();
    assertEquals((await check(1)).status, "needs-step");

    // Its body is signed, but nobody can say who wrote the current commit.
    const ref = { repo: ORDERED_REPO, number: 1 };
    const { digest } = await challengePrAttribution(run.id, ref, run.options, attribution);
    const hold = (unknownCommits: string[]) =>
      attestPrAttribution(run.id, ref, { digest, unknownCommits }, run.options, attribution);
    await assertRejects(() => hold([]), Error, "incomplete");
    await assertRejects(() => hold(["f".repeat(40)]), Error, "incomplete");
    await hold([HEAD]);
    await assertRejects(
      () => check(1),
      DirectorRefusal,
      "Nobody can verify who wrote commit aaaaaaaa",
    );
    run.row(1).head = "e".repeat(40);
    assertEquals((await check(1)).status, "needs-step");
  }));

Deno.test("a repair takes its author's usual reviewer, then the next that can run and has room", () =>
  withOrderedRun(async (run) => {
    run.behind.add(1);
    const { state, confirm, check, select } = await production(run, {
      ...run.options,
      allowanceMinimums: undefined,
      readNativeListing: () => Promise.resolve({ "/root": "running" }),
    });
    const haiku = "claude-haiku-5-5", sonnet = "claude-sonnet-5-6", opus = "claude-opus-5-6";
    const terra = "gpt-6.1-terra", astra = "gpt-6.3-astra", neon = "gemini-4-neon-high";
    const reviewer = async (...models: string[]) => {
      state.capacity = new Set([haiku, ...models]);
      const { eligible, reviewer } = await select(1, haiku);
      assertEquals((await check(1)).status, eligible ? "startable" : "cannot-start");
      return eligible ? reviewer : undefined;
    };
    state.ranks = { haiku: 1, terra: 2, sonnet: 2, opus: 5, astra: 5, neon: 5 };
    await confirm(1);
    assertEquals(await reviewer(neon), "neon");
    assertEquals(await reviewer(neon, astra), "neon");
    assertEquals(await reviewer(astra), "astra");
    assertEquals(await reviewer(terra, sonnet), undefined);

    // The order follows who wrote the pull request.
    state.author = "Claude Code — Claude Haiku 5.5";
    state.label = "Haiku";
    await confirm(1);
    assertEquals(await reviewer(terra, astra, opus, sonnet), "terra");
    assertEquals(await reviewer(opus, sonnet), "sonnet");
    // A reviewer counts only when this installation can run it.
    state.unlisted = new Set([terra, astra]);
    assertEquals(await reviewer(terra, astra), undefined);
    assertEquals(await reviewer(terra, astra, neon), "neon");
  }));

Deno.test("a repair whose local branch exists lets the next repair start until it is gone", () =>
  withOrderedRun(async (run) => {
    const { id, behind } = run;
    const options = { ...run.options, allowanceMinimums: undefined };
    behind.add(1).add(2);
    const taken = new Set([1]);
    const { state, confirm, source } = await production(run, options, taken);
    state.author = "Codex — GPT-6.1 Terra";
    state.label = "Terra";
    state.ranks = { luna: 1, terra: 2, opus: 4, astra: 5 };
    state.capacity = new Set(["gpt-6-luna", "gpt-6.3-astra"]);
    await confirm(1);
    await confirm(2);
    const prepare = (number: number) =>
      prepareRepairCheckout(id, ORDERED_REPO, number, source(), options, repairPlace(taken));
    await assertRejects(() => prepare(1), Error, "branch already exists");
    const { items } = await refreshReviewQueue(id, source(), undefined, options);
    assertEquals(
      items[0].reason,
      "Cannot start now: The repair branch already exists or is unreadable",
    );
    taken.clear();
    await assertRejects(() => prepare(2), Error, NOT_NEXT);
    taken.add(1);
    assertEquals((await prepare(2)).path, "/tmp/fix-pr-2");
    taken.clear();
    assertEquals((await prepare(1)).path, "/tmp/fix-pr-1");
  }));

Deno.test("a change seen by the check asks for a refresh, and unreadable evidence is passed", () =>
  withOrderedRun(async (run) => {
    const { id, options, source, checks } = run;
    const start = () => preparePrHandoff(id, reviewTarget(2), source, options);
    for (
      const error of [
        new BranchCheckError("prRefsChanged"),
        new BranchCheckError("prEvidenceChanged"),
        new ReportedBaseRefreshError(),
        new ChangedEvidenceError("PR refs changed during attribution"),
      ]
    ) {
      checks.set(1, error);
      await assertRejects(start, Error, "it changed during this start; refresh the queue again");
      const { items } = await refreshReviewQueue(id, source, undefined, options);
      assertEquals(items[0].cannotStart, undefined);
    }
    // The same holds when the older one moves while the newer start reads it again.
    checks.set(1, noReviewer);
    let selected = false;
    const moving = {
      ...source,
      inspect: (repository: string, number: number) =>
        selected && number === 1
          ? Promise.reject(new BranchCheckError("prRefsChanged"))
          : source.inspect(repository, number),
      select: (repository: string, number: number) => {
        selected = true;
        return source.select(repository, number);
      },
    };
    await assertRejects(
      () => preparePrHandoff(id, reviewTarget(2), moving, options),
      Error,
      "refresh the queue again",
    );
    // The production check reports it too, instead of answering that nobody can start it.
    const { state, confirm, check } = await production(run, options);
    await confirm(1);
    state.unreadable = new ChangedEvidenceError("PR refs changed during attribution");
    await assertRejects(() => check(1), ChangedEvidenceError);

    checks.set(1, new BranchCheckError("prCommitMalformed"));
    assertEquals((await start()).key, `pr:${ORDERED_REPO}#2`);
  }));

Deno.test("the queue keeps an older branch that Git allows, and passes one it cannot read twice", () =>
  withOrderedRun(async (run) => {
    const { id, options, source, row } = run;
    let name = "feature", viewed: Record<string, unknown> = {}, listed = {}, found = {}, views = 0;
    const older = () => ({ ...structuredClone(row(1)), headBranch: name });
    const pulls = {
      ...source.pullRequests,
      read: (repository: string, number: number) => {
        if (number !== 1) return source.pullRequests.read(repository, number);
        // The confirming read is the one that follows both detail reads.
        const again = views === 2 ? listed : found;
        views = 0;
        return Promise.resolve({ ...older(), ...again });
      },
    };
    const gh: QueueRead = (command, args) => {
      const pr = older();
      const answer = command === "git"
        ? args[0] === "remote"
          ? `https://github.com/${ORDERED_REPO}.git`
          : `worktree /tmp/unrelated\0HEAD ${"c".repeat(40)}\0branch refs/heads/dev\0\0`
        : args[0] === "pr"
        ? JSON.stringify({
          number: 1,
          state: "OPEN",
          headRefOid: pr.head,
          headRefName: name,
          headRepository: { nameWithOwner: ORDERED_REPO },
          baseRefName: "dev",
          baseRefOid: pr.base,
          mergeable: "MERGEABLE",
          reviews: [],
          comments: [],
          statusCheckRollup: [{
            __typename: "StatusContext",
            context: "ci/circleci: build",
            state: "SUCCESS",
          }],
          ...(++views === 2 ? viewed : {}),
        })
        : args[1].includes("/compare/")
        ? JSON.stringify({
          base_commit: { sha: pr.base },
          merge_base_commit: { sha: pr.base },
          status: "ahead",
        })
        : JSON.stringify({ permissions: { push: true } });
      return Promise.resolve({ code: 0, stdout: answer });
    };
    const live = githubQueueSource(
      id,
      options,
      pulls,
      undefined,
      false,
      (pr, base, record, home) => githubQueueFacts(pr, base, record, home, gh),
    );
    const mixed = {
      ...source,
      inspect: (repository: string, number: number) =>
        number === 1 ? live.inspect(repository, 1) : source.inspect(repository, number),
    };
    const start = () => preparePrHandoff(id, reviewTarget(2), mixed, options);
    for (name of ["feature", "@", "feat/a\u00a0b"]) {
      await assertRejects(start, Error, NOT_NEXT, name);
    }
    name = "feature";
    // A genuine rename holds the newer one, whichever read shows it.
    viewed = { headRefName: "renamed" };
    await assertRejects(start, Error, "refresh the queue again");
    viewed = {};
    listed = { headBranch: "renamed" };
    await assertRejects(start, Error, "refresh the queue again");
    listed = {};
    // It stays a change when another part of the same answer is unreadable.
    for (
      viewed of [
        { headRefName: "renamed", headRepository: undefined },
        { headRefOid: "d".repeat(40), headRepository: undefined },
        { mergeable: "CONFLICTING", statusCheckRollup: [null] },
      ]
    ) await assertRejects(start, Error, "refresh the queue again", JSON.stringify(viewed));
    // Malformed values would come back on every refresh, so they hold nothing.
    for (const bad of ["feature..bad", "feature.lock", "-bad"]) {
      for (const where of ["found", "viewed", "listed"]) {
        views = 0;
        found = where === "found" ? { headBranch: bad } : {};
        viewed = where === "viewed" ? { headRefName: bad } : {};
        listed = where === "listed" ? { headBranch: bad } : {};
        const { items } = await refreshReviewQueue(id, mixed, undefined, options);
        assertEquals(items[0].number, 1);
        assertEquals(items[0].reason, BRANCH_CHECK_REASONS.prMetadataIncomplete, `${where} ${bad}`);
      }
    }
    listed = {};
    found = {};
    for (
      viewed of [
        { reviews: [null] },
        { comments: [{ body: 42 }] },
        {
          statusCheckRollup: [{
            __typename: "StatusContext",
            context: "ci/circleci: build",
            state: "FAILURE",
          }, null],
        },
        { headRepository: { nameWithOwner: "../.." } },
      ]
    ) {
      const { items } = await refreshReviewQueue(id, mixed, undefined, options);
      assertEquals(items[0].number, 1);
      assertEquals(
        items[0].reason,
        BRANCH_CHECK_REASONS.prMetadataIncomplete,
        JSON.stringify(viewed),
      );
    }
    assertEquals((await start()).key, `pr:${ORDERED_REPO}#2`);
  }));

Deno.test("a worker that its tool cannot run is refused before anything is claimed", () =>
  withOrderedRun(async (run) => {
    run.behind.add(1);
    const { handoff } = await production(run, run.options);
    const worker = {
      tool: "claude-code" as const,
      model: "gpt-6-luna",
      effort: "high",
      ultracode: false,
    };
    await assertRejects(
      () =>
        preparePrHandoff(
          run.id,
          { ...reviewTarget(1), skill: "fix-pr", worker },
          handoff(),
          run.options,
        ),
      Error,
      "worker model or effort is unsupported",
    );
    const read = await readRun(run.id, run.options);
    assert("record" in read);
    assertEquals(read.record.assignments, []);
  }));

Deno.test("a pull request that moves during its own start is not claimed or sized again", () =>
  withOrderedRun(async (run) => {
    const { options, handoff, confirm, check } = await halfCommitted(run, () => 1);
    const given = { ...options, allowanceMinimums: { codex: 0.2 } };
    const moving = {
      ...handoff(given),
      checkout: () => {
        run.row(2).head = "e".repeat(40);
        return Promise.resolve("c".repeat(64));
      },
    };
    await assertRejects(
      () => preparePrHandoff(run.id, reviewTarget(2), moving, given),
      Error,
      "changed during this start",
    );
    await confirm(2);
    const read = await readRun(run.id, options);
    assert("record" in read);
    assertEquals(read.record.assignments.map((item) => item.number), [1]);
    assertEquals((await check(2)).status, "needs-step");
  }));

Deno.test("a repair reserves only the tool that its Sonnet reviewer runs on", () =>
  withOrderedRun(async (run) => {
    run.behind.add(1);
    const options: DirectorOptions = {
      ...run.options,
      allowanceMinimums: undefined,
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [1], "claude-code": [1], "agy-claude-gpt": [0] }),
      readNativeListing: () => Promise.resolve({ "/root": "running" }),
    };
    const { state, confirm, handoff } = await production(run, options);
    state.author = "Claude Code — Claude Haiku 5.5";
    state.label = "Haiku";
    state.ranks = { luna: 1, haiku: 1, terra: 2, sonnet: 2, opus: 5, astra: 5 };
    state.capacity = new Set(["gpt-6-luna", "claude-sonnet-5-6"]);
    await confirm(1);
    const worker = { tool: "codex" as const, model: "gpt-6-luna", effort: "high" };
    await preparePrHandoff(
      run.id,
      { ...reviewTarget(1), skill: "fix-pr", worker },
      handoff(),
      options,
    );
    const saved = await readRun(run.id, options);
    assert("record" in saved);
    const { prAction, handoffs } = saved.record.assignments[0];
    assertEquals([prAction?.reviewer, prAction?.reviewerTool], ["sonnet", "claude-code"]);
    assertEquals(handoffs[0].allowanceReservation?.allowances, ["codex", "claude-code"]);
  }));

/** Terra's own pull request with a failed check, so that Terra repairs it. */
async function terraRepair(run: Run, balances: DirectorOptions["readAllowanceBalances"]) {
  run.failing.add(1);
  const options: DirectorOptions = {
    ...run.options,
    allowanceMinimums: undefined,
    readAllowanceBalances: balances,
    readNativeListing: () => Promise.resolve({ "/root": "running" }),
  };
  const made = await production(run, options);
  made.state.author = "Codex — GPT-6.1 Terra";
  made.state.label = "Terra";
  made.state.ranks = {
    luna: 0,
    haiku: 1,
    terra: 2,
    sonnet: 2,
    hydrogen: 3,
    helium: 3,
    opus: 5,
    astra: 5,
    neon: 5,
    carbon: 5,
  };
  await made.confirm(1);
  /** The reviewer that the queue check and the final selection both allow, or nothing. */
  const reviewer = async (
    models: string[],
    allowanceMinimums?: DirectorOptions["allowanceMinimums"],
  ) => {
    made.state.capacity = new Set([TERRA.model, ...models]);
    const source = made.handoff({ ...options, allowanceMinimums });
    const item = await run.source.inspect(ORDERED_REPO, 1);
    const { status } = await source.startCheck!(item, true)();
    const chosen = await source.select(ORDERED_REPO, 1, TERRA, "fix-pr");
    assertEquals(status, chosen.eligible ? "startable" : "cannot-start");
    return chosen.eligible ? [chosen.reviewerTool, chosen.reviewer] : undefined;
  };
  return { ...made, options, reviewer };
}
const TERRA = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
const AGY_SONNET = "claude-sonnet-5-5-high", HELIUM = "gemini-helium-high";

Deno.test("a repair can be reviewed by agy Sonnet, and its reservation names that tool", () =>
  withOrderedRun(async (run) => {
    let agy = [0.5, 0.5];
    const { state, options, handoff, reviewer } = await terraRepair(
      run,
      () => Promise.resolve({ codex: [0.5], "claude-code": [0.5], "agy-claude-gpt": agy }),
    );
    assertEquals(await reviewer([AGY_SONNET]), ["agy", "sonnet"]);
    // Claude Code's newer Sonnet stands higher and comes first when both have allowance.
    assertEquals(await reviewer([AGY_SONNET, "claude-sonnet-5-6"]), ["claude-code", "sonnet"]);
    // Opus on agy is on hold, Hydrogen is retired and Carbon waits for Josh to ask.
    assertEquals(
      await reviewer(["claude-opus-5-5-high", "gemini-4-hydrogen-high", "gemini-4-carbon-high"]),
      undefined,
    );

    // The estimate for Codex and agy Claude is enough; it needs none for Claude Code.
    const minimums = { codex: 0.1, "agy-claude-gpt": 0.1 };
    assertEquals(await reviewer([AGY_SONNET, "claude-sonnet-5-6"], minimums), ["agy", "sonnet"]);
    for (const short of [[0.05, 0.5], [0.5, 0.05]]) {
      agy = short;
      state.capacity = new Set([TERRA.model, AGY_SONNET]);
      const source = handoff({ ...options, allowanceMinimums: minimums });
      const item = await run.source.inspect(ORDERED_REPO, 1);
      const result = await source.startCheck!(item, true)();
      assert(result.status === "cannot-start", JSON.stringify(result));
      assertStringIncludes(result.reason, "agy-claude-gpt");
    }
    agy = [0.5, 0.5];
    const given = { ...options, allowanceMinimums: minimums };
    await preparePrHandoff(
      run.id,
      { ...reviewTarget(1), skill: "fix-pr", worker: TERRA },
      handoff(given),
      given,
    );
    const saved = await readRun(run.id, options);
    assert("record" in saved);
    const { prAction, handoffs } = saved.record.assignments[0];
    assertEquals([prAction?.reviewer, prAction?.reviewerTool], ["sonnet", "agy"]);
    assertEquals(handoffs[0].allowanceReservation?.allowances, ["codex", "agy-claude-gpt"]);
    assertEquals(handoffs[0].allowanceReservation?.minimums, minimums);
  }));

Deno.test("Helium reviews Terra's repair first once it has replaced Hydrogen, and not before", () =>
  withOrderedRun(async (run) => {
    const { state, reviewer } = await terraRepair(
      run,
      () =>
        Promise.resolve({
          codex: [1],
          "claude-code": [1],
          "agy-gemini": [1],
          "agy-claude-gpt": [1, 1],
        }),
    );
    const others = ["gemini-4-neon-high", AGY_SONNET];
    state.agyModels = [HELIUM, "gemini-4-hydrogen-high", ...others];
    assertEquals(await reviewer([HELIUM]), undefined);
    assertEquals(await reviewer([HELIUM, "claude-sonnet-5-6"]), ["claude-code", "sonnet"]);
    state.agyModels = [HELIUM, ...others];
    assertEquals(await reviewer([HELIUM, "claude-sonnet-5-6", ...others]), ["agy", "helium"]);
    assertEquals(await reviewer(["claude-sonnet-5-6", ...others]), ["claude-code", "sonnet"]);
    assertEquals(await reviewer(others), ["agy", "sonnet"]);
    assertEquals(await reviewer(["gemini-4-neon-high"]), ["agy", "neon"]);
    // Rank still decides: agy Sonnet stands below work by a model on Helium's rung.
    state.ranks = { ...state.ranks, terra: 3 };
    assertEquals(await reviewer([AGY_SONNET]), undefined);
    assertEquals(await reviewer([HELIUM, AGY_SONNET]), ["agy", "helium"]);
  }));

Deno.test("Sonnet work is judged at the version that signed it, and Hydrogen takes no new work", () =>
  withOrderedRun(async (run) => {
    const { state, confirm, check, select, handoff } = await production(run, {
      ...run.options,
      allowanceMinimums: undefined,
      readNativeListing: () => Promise.resolve({ "/root": "running" }),
    });
    state.label = "Sonnet";
    state.ranks = { haiku: 1, terra: 2, sonnet: 2, hydrogen: 3, helium: 3, opus: 5, astra: 5 };
    state.capacity = new Set(["gpt-6.1-terra"]);
    for (const [version, status] of [["5.5", "startable"], ["5.6", "cannot-start"]]) {
      state.author = `Claude Code — Claude Sonnet ${version}`;
      run.row(1).head = version.at(-1)!.repeat(40);
      await confirm(1);
      assertEquals((await check(1)).status, status, version);
    }
    const hydrogen = { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" };
    state.author = "Codex — GPT-6.1 Terra";
    state.label = "Terra";
    run.row(1).head = "7".repeat(40);
    await confirm(1);
    state.capacity = new Set([hydrogen.model]);
    assertEquals((await check(1)).status, "cannot-start");
    const { eligible, reason } = await handoff().select(ORDERED_REPO, 1, hydrogen, "pr-review");
    assertEquals([eligible, reason], [false, "Hydrogen is retired from new work"]);
    // It takes no repair either, even though it could be reviewed.
    run.behind.add(1);
    state.capacity = new Set([hydrogen.model, "gpt-6.3-astra"]);
    assertEquals((await check(1)).status, "cannot-start");
    assertEquals(
      (await handoff().select(ORDERED_REPO, 1, hydrogen, "fix-pr")).reason,
      "Hydrogen is retired from new work",
    );
    // It is not picked to review a repair; Sonnet 5.6 stands above Terra and takes it.
    state.capacity = new Set(["claude-haiku-5-5", hydrogen.model]);
    assertEquals((await select(1, "claude-haiku-5-5")).eligible, false);
    state.capacity.add("claude-sonnet-5-6");
    assertEquals((await select(1, "claude-haiku-5-5")).reviewer, "sonnet");
  }));

Deno.test("a run that carries estimates from an earlier revision stays readable", () =>
  withOrderedRun(async (run) => {
    const read = await readRun(run.id, run.options);
    assert("record" in read);
    const old = [{ repository: ORDERED_REPO, number: -1, minimums: "bad" }];
    const saved = structuredClone({
      ...read.record,
      startEstimates: old,
      pullRequestEstimates: old,
    });
    assertEquals(parseRunRecord(saved, run.id).pullRequests, read.record.pullRequests);
  }));

Deno.test("a finished repair's review never competes with the share kept for it", () =>
  withOrderedRun(async (run) => {
    const { state, options, handoff, confirm } = await terraRepair(
      run,
      () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.15, 0.9] }),
    );
    const neon = "gemini-4-neon-high", key = `pr:${ORDERED_REPO}#1`;
    const given = { ...options, allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 } };
    state.agyModels = [neon];
    state.capacity = new Set([TERRA.model, neon]);
    await preparePrHandoff(
      run.id,
      { ...reviewTarget(1), skill: "fix-pr", worker: TERRA },
      handoff(given),
      given,
    );
    const saved = await readRun(run.id, options);
    assert("record" in saved);
    const { id } = saved.record.assignments[0].handoffs[0];
    await recordOutcome(run.id, key, id, {
      reportedModel: TERRA.model,
      observedEffort: "high",
      sessionRef: "terra-session",
      turnStatus: "finished",
    }, given);
    await finishAssignment(run.id, key, id, "completed", "Ready", given);
    // The repaired pull request now waits for the review that 10% of Gemini was kept for.
    run.failing.delete(1);
    state.capacity = new Set([neon]);
    const status = async (number: number) => {
      const item = await run.source.inspect(ORDERED_REPO, number);
      return await handoff(given).startCheck!(item, true)();
    };
    assertEquals(await status(1), { status: "startable" });
    // Another pull request's review does compete with it.
    await confirm(2);
    const other = await status(2);
    assert(other.status === "cannot-start", JSON.stringify(other));
    assertStringIncludes(other.reason, "10% reserved for other work");
  }));

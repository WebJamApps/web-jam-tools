// web-jam-tools#2400: an ordered run checks live why its oldest pull request cannot start.
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { attestPrAttribution, challengePrAttribution } from "../src/director/pr_attribution.ts";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import { githubPrHandoffSource, withStartCheck } from "../src/director/pr_handoff_source.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { prepareRepairCheckout } from "../src/director/repair_checkout.ts";
import {
  type DirectorOptions,
  recordQuestion,
  recordStartEstimate,
  refreshPullRequestRun,
} from "../src/director/run.ts";
import { DirectorRefusal } from "../src/director/identity.ts";
import { readRun } from "../src/director/store.ts";
import {
  ORDERED_BASE,
  ORDERED_REPO,
  reviewTarget,
  withOrderedRun,
} from "./support/ordered_queue_fixture.ts";

const NOT_NEXT = "not the oldest eligible";
const noReviewer = { status: "cannot-start" as const, reason: "No independent reviewer" };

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

const HEAD = "a".repeat(40);
/** Answers for a clone that can hold every new repair except those whose branch already exists. */
const repairPlace = (taken: ReadonlySet<number>) => ({
  absent: () => Promise.resolve(true),
  verify: () => Promise.resolve("d".repeat(64)),
  realPath: (path: string | URL) => Promise.resolve(String(path)),
  git: (cwd: string, args: string[]) => {
    const answers: Record<string, string> = {
      remote: `https://github.com/${ORDERED_REPO}.git`,
      "rev-parse": args[1] === "--verify" ? HEAD : "/tmp/common-git",
      "symbolic-ref": `fix-pr/${cwd.split("-").at(-1)}`,
    };
    const free = args[0] === "show-ref" && !taken.has(Number(args.at(-1)!.split("/").at(-1)));
    return Promise.resolve({ code: free ? 1 : 0, stdout: answers[args[0]] ?? "" });
  },
});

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
    /** Models with allowance; leave unset to take the real readings. */
    capacity: undefined as Set<string> | undefined,
  };
  const attribution = {
    read: (ref: { repo: string; number: number }) => {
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
    effort: () => Promise.resolve(["high"]),
    repairPlace: repairPlace(taken),
    ...(state.capacity
      ? {
        capacity: (worker: { model: string }) => Promise.resolve(state.capacity!.has(worker.model)),
      }
      : {}),
  });
  const checked = () => withStartCheck(id, queue, options, dependencies());
  const select = (number: number, model: string) =>
    githubPrHandoffSource(id, options, { ...dependencies(), queue }).select(
      ORDERED_REPO,
      number,
      { tool: "claude-code", model, effort: "high", ultracode: false },
      "fix-pr",
    );
  const check = async (number: number) =>
    await checked().startCheck!(await source.inspect(ORDERED_REPO, number))();
  return { state, attribution, confirm, check, select, source: checked };
}

Deno.test("the production check asks for contributors first and finds any worker that can start", () =>
  withOrderedRun(async (run) => {
    const { state, confirm, check } = await production(run, run.options);
    state.capacity = new Set(["gpt-6.3-astra"]);
    assertEquals((await check(1)).status, "needs-step");
    await confirm(1);
    assertEquals(await check(1), { status: "startable" });

    // One worker without allowance does not decide for the others.
    state.ranks = { opus: 4, astra: 5, neon: 5, sol: 5, carbon: 5 };
    state.capacity = new Set(["gemini-4-neon-high"]);
    assertEquals(await check(1), { status: "startable" });
    // A held model never counts, and Carbon only when Josh chooses it.
    state.capacity = new Set(["gpt-6.2-sol", "gemini-4-carbon-high"]);
    for (
      const [words, status] of [
        ["Continue.", "cannot-start"],
        ["Should we use Carbon?", "cannot-start"],
        ["Use Carbon to review it.", "startable"],
        ["Don't use Carbon after all.", "cannot-start"],
      ]
    ) {
      await run.human(words);
      assertEquals((await check(1)).status, status, words);
    }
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
    await recordStartEstimate(
      run.id,
      { repository: ORDERED_REPO, number: 1, skill: "pr-review" },
      { codex: 0.1 },
      options,
    );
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
    codex = 0.05;
    await refused("cannot fit this launch");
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

Deno.test("a newer pull request's estimate never stands in for an older one's", () =>
  withOrderedRun(async (run) => {
    const { id, source } = run;
    await preparePrHandoff(id, reviewTarget(1), source, run.options);
    const options = { ...run.options, allowanceMinimums: { "claude-code": 0.1 } };
    const { state, confirm, check, source: checked } = await production(run, options);
    state.capacity = new Set(["gpt-6.3-astra"]);
    await confirm(2);
    const result = await check(2);
    assertEquals(result.status, "needs-step");
    assertStringIncludes(JSON.stringify(result), "estimate its codex use");
    await assertRejects(
      () => preparePrHandoff(id, reviewTarget(3), { ...source, ...checked() }, options),
      Error,
      `${ORDERED_REPO}#2 comes first`,
    );
    const target = { repository: ORDERED_REPO, number: 2, skill: "pr-review" as const };
    await recordStartEstimate(id, target, { codex: 0.1 }, options);
    assertEquals(await check(2), { status: "startable" });
  }));

Deno.test("a repair is reserved only when its own live check can start it", () =>
  withOrderedRun(async ({ id, options, source, behind, checks }) => {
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

Deno.test("a repair uses the next independent reviewer when the first has no allowance", () =>
  withOrderedRun(async (run) => {
    run.behind.add(1);
    const { state, confirm, check, select } = await production(run, {
      ...run.options,
      readNativeListing: () => Promise.resolve({ "/root": "running" }),
    });
    state.ranks = { haiku: 1, sonnet: 2, opus: 4, astra: 5, neon: 5 };
    await confirm(1);
    state.capacity = new Set(["claude-haiku-5-5", "gemini-4-neon-high"]);
    assertEquals(await check(1), { status: "startable" });
    const chosen = await select(1, "claude-haiku-5-5");
    assertEquals([chosen.eligible, chosen.reviewer], [true, "neon"]);
    state.capacity.add("gpt-6.3-astra");
    assertEquals((await select(1, "claude-haiku-5-5")).reviewer, "astra");
    state.capacity = new Set(["claude-haiku-5-5", "claude-sonnet-5-6"]);
    assertEquals((await check(1)).status, "cannot-start");
    assertEquals((await select(1, "claude-haiku-5-5")).eligible, false);
  }));

Deno.test("a repair whose local branch exists lets the next repair start until it is gone", () =>
  withOrderedRun(async (run) => {
    const { id, options, behind } = run;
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

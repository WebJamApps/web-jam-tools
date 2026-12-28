import { directorCommand } from "../scripts/director.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { RunRecord } from "../src/director/record.ts";
import { type QueueSource, refreshReviewQueue } from "../src/director/queue_run.ts";
import { savedLinks, verifyLinkedAction } from "../src/director/issue_pr_links.ts";
import { openPrHistory, type PrHistoryEntry, referencesIssue } from "../src/director/pr_history.ts";
import {
  type DiscoveryProducer,
  refreshDirectorDiscovery,
} from "../src/director/discovery_seam.ts";
import {
  attestSmallFix,
  challengeSmallFix,
  smallFixWorkers,
} from "../src/director/small_fix_assessment.ts";
import { issueKey } from "../src/director/discovery.ts";
import { finishPrHandoff, launchPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import { prepareRepairCheckout } from "../src/director/repair_checkout.ts";
import { ClaudeSession, OPUS_AUTHOR, OPUS_MODEL } from "./support/claude_fixture.ts";
import { captureReviewPost, saveReviewPost } from "../src/director/review_post.ts";
import { githubPrHandoffSource } from "../src/director/pr_handoff_source.ts";
import {
  advanceRepairCheckout,
  claimAssignment,
  claimPullRequestAction,
  recordAssignmentProgress,
  recordOutcome,
  recordQuestion,
  reserveRepairCheckout,
  startRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import {
  assessedPrContributors,
  attestPrAttribution,
  challengePrAttribution,
} from "../src/director/pr_attribution.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { challengePlan, githubPlanSource } from "../src/director/plan_assessment.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";

const repo = EPIC_SCOPE.repository, other = "WebJamApps/CollegeLutheran";
const local = { repo, number: 2355 }, remote = { repo: other, number: 2355 };
const head = "a".repeat(40), base = "b".repeat(40);
const body = "Closes #2355\nPart of CollegeLutheran#2355\n\n🤖 Work by Codex — GPT-6.1 Terra";
const discover: DiscoveryProducer = async (scope) => {
  const snapshot = await discoverFixture(scope);
  const dependency = { ...snapshot.issues[1], ref: remote };
  return {
    ...snapshot,
    issues: [...snapshot.issues, dependency],
    dependencies: [{ issue: local, blockedBy: remote }],
    dependencyClear: [dependency],
  };
};
function entry(number = 11, text = body): PrHistoryEntry {
  return {
    number,
    repository: repo,
    headRepository: repo,
    state: "open",
    merged: false,
    body: text,
    headRefName: "codex/shared",
    headSha: head,
    baseRefName: "dev",
  };
}
function pull() {
  return {
    repository: repo,
    number: 11,
    title: "Existing work",
    state: "open" as "open" | "closed" | "merged",
    draft: false,
    owner: "author",
    headRepository: repo,
    headBranch: "codex/shared",
    head,
    base,
    baseBranch: "dev",
  };
}
function repairClaim() {
  return {
    id: crypto.randomUUID(),
    repository: repo,
    number: 11,
    head,
    headBranch: pull().headBranch,
    baseBranch: "dev",
    baseTip: base,
    path: "/tmp/fix-pr-11",
    status: "reserved" as const,
  };
}

function fixture() {
  const data = {
    pr: pull(),
    tip: base,
    history: [entry(), entry(12, "Closes #23550")],
    reads: 0,
    checks: 0,
  };
  const issueHistory = () => ({
    read: (repository: string) => {
      data.reads++;
      return Promise.resolve(repository === repo ? data.history : []);
    },
  });
  const queue: QueueSource = {
    issueHistory,
    inspect: (repository, number) => {
      data.checks++;
      assertEquals([repository, number], [repo, 11]);
      const { pr, tip } = data;
      return Promise.resolve({
        pullRequest: { ...pr },
        currentBaseTip: tip,
        activeAuthor: false,
        repairInProgress: false,
        repairAccess: "allowed",
        branch: {
          head: pr.head,
          baseTip: tip,
          state: "current",
          reportedBase: pr.base,
          reportedBaseState: tip === pr.base ? "current" : "ancestor",
        },
        version: { head: pr.head, baseTip: tip, state: "not-applicable" },
        review: {
          findings: { reviews: [], comments: [] },
          head: pr.head,
          baseTip: tip,
          checks: "passed",
          mergeable: "clean",
          independent: true,
          reviewer: "Astra",
          reviewedHead: pr.head,
          reviewedBaseTip: tip,
        },
      });
    },
  };
  const attribution = {
    issueHistory,
    read: () =>
      Promise.resolve({
        ref: { repo, number: 11 },
        head: data.pr.head,
        baseTip: data.tip,
        baseBranch: data.pr.baseBranch,
        body,
        commits: [data.pr.head],
        comments: [],
      }),
    label: () => Promise.resolve("Terra"),
  };
  return { data, queue, attribution };
}

Deno.test("qualified issue links respect repository boundaries and ignore examples", async () => {
  assert(referencesIssue("Closes #2355", repo, local));
  assert(!referencesIssue("Closes #2355", repo, remote));
  assert(!referencesIssue("Closes #2355suffix", repo, local));
  assert(!referencesIssue("Fixes #2355", repo, local));
  assert(!referencesIssue("Part of Another/CollegeLutheran#2355", repo, remote));
  assert(referencesIssue("Part of WebJamApps/CollegeLutheran#2355", repo, remote));
  assert(
    !referencesIssue(
      "`Closes #2355`\n> Closes #2355\n<!-- Closes #2355 -->\n```\nCloses #2355\n```",
      repo,
      local,
    ),
  );
  const source = githubPlanSource(() => "/tmp", {
    read: (r) => Promise.resolve(r === repo ? [entry()] : []),
  }, () => Promise.resolve(false));
  const graph = await discover({ kind: "epic", ref: { repo, number: EPIC_SCOPE.epic } });
  assertEquals(
    (await source.inspectWork!(graph.dependencyClear[0], [repo, other])).state,
    "active",
  );
});

Deno.test("issue graph adopts one shared PR across restart without an implementation assignment", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, options);
    const { data, queue, attribution } = fixture();
    await refreshDirectorDiscovery(runId, discover, options);
    const result = await refreshReviewQueue(runId, queue, undefined, options);
    assertEquals(result.items.map((i) => [i.number, i.action]), [[11, "review"]]);
    assertEquals([data.reads, data.checks], [2, 1]);
    const saved = await readRun(runId, options);
    assert("record" in saved);
    assertEquals(saved.record.assignments, []);
    assertEquals(savedLinks(saved.record)[0].issues, [local, remote]);
    assertEquals(saved.record.dependencies.length, 1);
    const ref = { repo, number: 11 };
    const { digest } = await challengePrAttribution(runId, ref, options, attribution);
    await attestPrAttribution(
      runId,
      ref,
      { digest, contributors: [{ commit: head, source: "body", model: "Terra" }] },
      options,
      attribution,
    );
    assertEquals(await assessedPrContributors(runId, ref, options, attribution), ["Terra"]);
    await assertRejects(() =>
      challengePrAttribution(runId, { repo: other, number: 11 }, options, attribution)
    );
    data.history.push(entry(13));
    await assertRejects(() => assessedPrContributors(runId, ref, options, attribution));
    data.history.pop();
    data.tip = "c".repeat(40);
    await assertRejects(() => assessedPrContributors(runId, ref, options, attribution));
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${runId}`);
    const next = fx.options(SESSION_B);
    const recovery = await resumeAndReconcile(runId, {
      queue,
      discover,
      plan: () =>
        Promise.resolve({
          active: [],
          manual: [],
          places: 1,
          choices: {},
          contributors: {},
          reviewerSlots: {},
        }),
      inspect: () => Promise.reject(new Error("no worker")),
    }, next);
    assert(recovery.kind === "reconciled");
    assertEquals(recovery.record.assignments, []);
    assertEquals(savedLinks(recovery.record).map((l) => l.baseTip), [data.tip]);
    data.pr.head = "d".repeat(40);
    const refresh = () => refreshReviewQueue(runId, queue, undefined, next);
    assertEquals((await refresh()).items[0].action, "blocked");
    data.history[0].headSha = data.pr.head;
    assertEquals((await refresh()).items[0].action, "review");
    data.history = [];
    data.pr.state = "closed";
    assertEquals((await refresh()).items[0].reason, "closed");
    assertEquals((await refresh()).items, []);
    const current = await readRun(runId, next);
    assert("record" in current);
    assertEquals(current.record.dependencies.length, 1);
  }));

Deno.test("ambiguous references, unreadable history, branch hints and unknown drafts cannot authorize review", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, options);
    await refreshDirectorDiscovery(runId, discoverFixture, options);
    const { data, queue } = fixture();
    const refresh = () => refreshReviewQueue(runId, queue, undefined, options);
    data.history = [entry(), entry(13)];
    assertEquals((await refresh()).issueLinkHolds?.length, 1);
    data.history = [{ ...entry(11, "Closes #23550"), headRefName: "agy/2355-work" }];
    assertEquals((await refresh()).issueLinkHolds?.length, 1);
    assertEquals(data.checks, 0);
    const failed = await refreshReviewQueue(
      runId,
      { ...queue, issueHistory: () => ({ read: () => Promise.reject(new Error("private")) }) },
      undefined,
      options,
    );
    assertEquals(failed.issueLinkHolds?.length, 1);
    assertEquals(failed.uncertain, 0);
    assert(!JSON.stringify(failed).includes("private"));
    data.history = [entry()];
    data.pr.draft = true;
    const live = githubQueueSource(runId, options, {
      read: () => Promise.resolve(data.pr),
      open: () => Promise.resolve([data.pr]),
      baseTip: () => Promise.resolve(base),
    });
    const draft = await refreshReviewQueue(
      runId,
      { ...live, issueHistory: queue.issueHistory },
      undefined,
      options,
    );
    assertEquals(draft.items[0].action, "blocked");
  }));

Deno.test("a shared PR with conflicting links stays pending even via a unique prerequisite", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, options);
    await refreshDirectorDiscovery(runId, discover, options);
    const { data, queue } = fixture();
    data.history.push(entry(13, "Closes #2355"));
    const result = await refreshReviewQueue(runId, queue, undefined, options);
    assertEquals(result.items, []);
    assertEquals(result.issueLinkHolds?.length, 1);
    assertEquals(result.uncertain, 0);
    assertEquals(data.checks, 0);
  }));

Deno.test("a draft with a linked issue worker in another run stays with that owner", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "urgent issues web-jam-tools");
    const options = fx.options(SESSION_A), outside = fx.options(SESSION_B);
    const { runId } = await startRun(EPIC_SCOPE, options);
    const owner = await startRun(
      { kind: "urgent", repository: repo, goal: "Urgent work" },
      outside,
    );
    await claimAssignment(owner.runId, {
      repository: repo,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, outside);
    await refreshDirectorDiscovery(runId, discover, options);
    const { data, queue } = fixture();
    data.pr.draft = true;
    const live = githubQueueSource(runId, options, {
      read: () => Promise.resolve(data.pr),
      open: () => Promise.resolve([data.pr]),
      baseTip: () => Promise.resolve(base),
    });
    const result = await refreshReviewQueue(
      runId,
      { ...live, issueHistory: queue.issueHistory },
      undefined,
      options,
    );
    assertEquals(result.items[0].action, "active");
    const saved = await readRun(runId, options);
    assert("record" in saved);
    assertEquals(savedLinks(saved.record)[0].owners, [owner.runId]);
    await assertRejects(() =>
      reserveRepairCheckout(runId, { ...repairClaim(), draft: true }, options)
    );
    assertEquals(saved.record.assignments, []);
  }));

async function linkedReview(fx: DirectorFixture, { claude = false, draft = false } = {}) {
  const session = new ClaudeSession(fx, SESSION_A);
  if (claude) await session.start();
  else await fx.session(SESSION_A);
  const limits = {
    allowanceMinimums: { codex: 0.1, "claude-code": 0.1 },
    readNativeListing: () => Promise.resolve({ "/root": "running" as const }),
    readAllowanceBalances: () => Promise.resolve({ "claude-code": [0.9], codex: [0.9] }),
  };
  const options = claude ? session.options(limits) : fx.options(SESSION_A, limits);
  const { runId } = await startRun(EPIC_SCOPE, options);
  await refreshDirectorDiscovery(runId, discover, options);
  const { data, queue } = fixture();
  if (draft) {
    data.pr.draft = true;
    const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
    const claim = await claimAssignment(runId, {
      repository: repo,
      number: local.number,
      skill: "work-issue",
      worker,
    }, options);
    const prior = await recordOutcome(runId, claim.key, claim.handoffId, {
      sessionRef: SESSION_C,
      reportedModel: worker.model,
      observedEffort: "high",
      turnStatus: "finished",
    }, options);
    Object.assign(prior.assignments[0], {
      status: "completed",
      endedReason: "Verified worker pull request is ready for review",
      worktree: fx.root,
      worktreeDigest: "d".repeat(64),
      pullRequest: { number: 11, verifiedHead: head },
    });
    await saveRecord(prior, options);
  }
  await refreshReviewQueue(runId, queue, undefined, options);
  const prs = {
    read: () => Promise.resolve({ ...data.pr }),
    open: () => Promise.resolve([data.pr]),
    baseTip: () => Promise.resolve(data.tip),
  };
  const stopped = () =>
    Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const });
  const live = githubQueueSource(
    runId,
    options,
    prs,
    stopped,
    true,
    async () => await queue.inspect(repo, 11),
    (path) => Promise.resolve(String(path)),
    undefined,
    undefined,
    () => Promise.resolve("c".repeat(64)),
    undefined,
    () => Promise.resolve(data.pr.head),
  );
  const source = {
    inspect: () => live.inspect(repo, 11, [local, remote]),
    select: () =>
      Promise.resolve({
        eligible: true,
        workerSettingsVerified: true,
        contributors: ["Terra"],
        model: "gpt-6.3-astra",
        skill: "pr-review" as const,
        action: "review" as const,
        reviewer: "Astra",
        reason: "Independent reviewer",
      }),
    checkout: () => Promise.resolve("c".repeat(64)),
    stopped: () => Promise.resolve(true),
  };
  const prepare = (inspect = source.inspect) =>
    preparePrHandoff(
      runId,
      {
        repository: repo,
        number: 11,
        skill: "pr-review",
        worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" },
        worktree: "/tmp/fixture",
        instructions: "Review independently.",
      },
      { ...source, inspect },
      options,
    );
  return { runId, options, data, queue, prs, prepare, inspect: source.inspect, source, stopped };
}

for (const mode of ["missing-first", "missing", "empty", "other", "extra"]) {
  Deno.test(`linked preparation rejects ${mode} ownership evidence`, () =>
    withDirectorFixture(async (fx) => {
      const { runId, options, prepare, inspect } = await linkedReview(fx);
      let reads = 0;
      await assertRejects(() =>
        prepare(async () => {
          const item = await inspect();
          if (++reads === (mode === "missing-first" ? 1 : 2)) {
            item.ownerRuns = mode === "empty"
              ? []
              : mode === "other"
              ? ["other"]
              : mode === "extra"
              ? [runId, "other"]
              : undefined;
          }
          return item;
        })
      );
      const saved = await readRun(runId, options);
      assert("record" in saved);
      assertEquals(
        saved.record.assignments.map((a) => a.status),
        mode === "missing-first" ? [] : ["failed"],
      );
    }));
}

for (const mode of ["generation", "worker", "prompt", "target", "consumed", "prompt-and-error"]) {
  Deno.test(`linked handoff preserves a changed ${mode} after inspection`, () =>
    withDirectorFixture(async (fx) => {
      const { runId, options, prepare, inspect } = await linkedReview(fx);
      let reads = 0;
      let replacement: RunRecord | undefined;
      await assertRejects(() =>
        prepare(async () => {
          const item = await inspect();
          if (++reads === 2) {
            const saved = await readRun(runId, options);
            assert("record" in saved);
            const assignment = saved.record.assignments[0];
            if (mode === "generation") saved.record.coordinator.generation++;
            else if (mode === "worker") assignment.worker.effort = "medium";
            else if (mode === "target") assignment.prAction!.baseBranch = "release";
            else if (mode === "consumed") assignment.prAction!.launchConsumed = true;
            else assignment.prAction!.promptDigest = "d".repeat(64);
            await saveRecord(saved.record, options);
            replacement = saved.record;
            if (mode === "prompt-and-error") throw new Error("read interrupted");
          }
          return item;
        })
      );
      assert(replacement);
      const after = await readRun(runId, options);
      assert("record" in after);
      assertEquals(after.record, replacement);
    }));
}

Deno.test("a competing checkout appearing after the last queue read prevents a linked launch", () =>
  withDirectorFixture(async (fx) => {
    const { runId, options, prepare, inspect } = await linkedReview(fx);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "prs web-jam-tools");
    const outside = fx.options(SESSION_B);
    const second = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, outside);
    second.repairCheckouts = [repairClaim()];
    let reads = 0;
    await assertRejects(
      () =>
        prepare(async () => {
          const item = await inspect();
          if (++reads === 2) {
            assertEquals(item.ownerRuns, [runId]);
            await saveRecord(second, outside);
          }
          return item;
        }),
      Error,
      "no longer exclusive",
    );
    const after = await readRun(second.runId, outside);
    assert("record" in after);
    assertEquals(after.record, second);
    const own = await readRun(runId, options);
    assert("record" in own);
    const attempt = own.record.assignments[0];
    assertEquals(attempt.status, "failed");
    assert(attempt.handoffs[0].allowanceReservation?.releasedAt);
  }));

for (
  const [mode, refusal] of [
    ["deselected issues", "no longer exclusive"],
    ["partial selection", "no longer exclusive"],
    ["unverified issues", "no longer exclusive"],
    ["a blocking question", "pending decisions changed"],
    ["a recovery hold", "held for restart reconciliation"],
  ]
) {
  Deno.test(`linked review releases its attempt when the last checkout read finds ${mode}`, () =>
    withDirectorFixture(async (fx) => {
      const { runId, options, prepare, source } = await linkedReview(fx);
      let reads = 0;
      source.checkout = async () => {
        if (++reads === 2) {
          const saved = await readRun(runId, options);
          assert("record" in saved);
          const assignment = saved.record.assignments[0].key;
          if (mode === "a blocking question") {
            await recordQuestion(runId, {
              id: "hold-review",
              text: "Hold this review?",
              from: `codex ${SESSION_A}`,
              assignment,
              askedAt: new Date().toISOString(),
            }, options);
          } else {
            if (mode === "a recovery hold") saved.record.recoveryHolds = [assignment];
            else if (mode === "unverified issues") savedLinks(saved.record)[0].unverified = true;
            else saved.record.selectedIssueRefs = mode === "partial selection" ? [local] : [];
            await saveRecord(saved.record, options);
          }
        }
        return "c".repeat(64);
      };
      await assertRejects(() => prepare(), Error, refusal);
      const saved = await readRun(runId, options);
      assert("record" in saved);
      assertEquals(saved.record.assignments.map((a) => a.status), ["failed"]);
      const attempt = saved.record.assignments[0];
      assert(attempt.handoffs[0].allowanceReservation?.releasedAt);
      if (mode === "a recovery hold") assertEquals(saved.record.recoveryHolds, [attempt.key]);
      if (mode === "a blocking question") {
        assertEquals(saved.record.pendingQuestions[0].id, "hold-review");
        assertEquals(saved.record.pendingQuestions[0].answer, undefined);
      }
    }));
}

for (const repositoryFirst of [false, true]) {
  Deno.test(`only the first queue launches and posts for a draft (repository first: ${repositoryFirst})`, () =>
    withDirectorFixture(async (fx) => {
      const { runId: epic, options: epicOptions, source, prs, queue, stopped, prepare, inspect } =
        await linkedReview(fx, { draft: true });
      await fx.session(SESSION_B);
      await fx.invocation(SESSION_B, "prs web-jam-tools");
      const outside = fx.options(SESSION_B, {
        readAllowanceBalances: epicOptions.readAllowanceBalances,
        allowanceMinimums: epicOptions.allowanceMinimums,
      });
      const second = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, outside);
      const ordinary = githubQueueSource(
        second.runId,
        outside,
        prs,
        stopped,
        true,
        () => queue.inspect(repo, 11),
      );
      const runId = repositoryFirst ? second.runId : epic,
        options = repositoryFirst ? outside : epicOptions;
      const worker = {
        tool: "claude-code" as const,
        model: OPUS_MODEL,
        effort: "high",
        ultracode: false,
      };
      const selected = { ...await source.select(), model: worker.model, reviewer: "Opus" };
      const live = {
        ...source,
        pullRequests: prs,
        inspect: repositoryFirst ? () => ordinary.inspect(repo, 11) : inspect,
        select: () => Promise.resolve(selected),
      };
      const handoff = await preparePrHandoff(
        runId,
        {
          repository: repo,
          number: 11,
          skill: "pr-review",
          worker,
          worktree: fx.root,
          instructions: "Review.",
        },
        live,
        options,
      );
      if (repositoryFirst) {
        const item = await inspect();
        assertEquals(item.ownerRuns, [runId]);
        assertEquals(item.activeAuthor, true);
        await assertRejects(prepare);
      } else assertEquals((await ordinary.inspect(repo, 11)).activeAuthor, true);
      let launches = 0;
      const launch = (candidate = live) =>
        launchPrHandoff(runId, handoff.key, handoff.handoffId, handoff.prompt, candidate, {
          director: options,
          launchClaude: () => {
            launches++;
            return Promise.resolve({
              turn: "finished" as const,
              evidence: {
                sessionRef: crypto.randomUUID(),
                reportedModel: worker.model,
                observedEffort: "high",
                observedUltracode: "off" as const,
              },
            });
          },
        });
      if (!repositoryFirst) {
        await assertRejects(() =>
          launch({ ...live, inspect: async () => ({ ...await live.inspect(), ownerRuns: [] }) })
        );
        await assertRejects(() =>
          launch({
            ...live,
            inspect: async () => {
              const item = await live.inspect();
              item.review!.findings = {
                reviews: [],
                comments: [{
                  body: "Additional feedback",
                  createdAt: "2026-12-24T00:00:00Z",
                }],
              };
              return item;
            },
          })
        );
        await assertRejects(() =>
          launch({
            ...live,
            select: () => Promise.resolve({ ...selected, contributors: ["Sonnet"] }),
          })
        );
      }
      assertEquals(launches, 0);
      await launch();
      await assertRejects(() => launch());
      assertEquals(launches, 1);
      const author = () => Promise.resolve(OPUS_AUTHOR);
      const capture = () =>
        captureReviewPost(
          runId,
          handoff.handoffId,
          repo,
          11,
          head,
          "## PR Review Summary\n**✅ Approved**\n🤖 Reviewed by " + OPUS_AUTHOR,
          options,
          prs,
          author,
          queue.issueHistory!(),
        );
      await saveReviewPost(await capture(), options, prs, author);
      await assertRejects(capture);
      const saved = await readRun(runId, options);
      assert("record" in saved);
      assertEquals(saved.record.reviewPosts?.map((post) => post.head), [head]);
    }));
}

for (
  const mode of [
    "create",
    "reuse",
    "missing",
    "question",
    "deselected",
    "unverified",
    "generation",
    "replaced",
    "changed",
    "during-fetch",
    "during-create",
    "during-reuse",
  ]
) {
  Deno.test(`linked behind PR checks each checkout transition (${mode})`, () =>
    withDirectorFixture(async (fx) => {
      const { runId, options, source, prs, stopped } = await linkedReview(fx, {
        claude: mode === "reuse",
        draft: mode === "create",
      });
      const digest = "c".repeat(64), path = "/tmp/fix-pr-11";
      const calls: string[] = [];
      let reuse = false, reads = 0;
      let replacement: RunRecord | undefined;
      const replace = async () => {
        const saved = await readRun(runId, options);
        assert("record" in saved);
        const claim = saved.record.repairCheckouts!.at(-1)!;
        if (mode === "generation") saved.record.coordinator.generation++;
        else if (mode === "deselected") saved.record.selectedIssueRefs = [];
        else if (mode === "unverified") savedLinks(saved.record)[0].unverified = true;
        else if (mode === "changed") claim.headBranch = "replacement";
        else claim.id = crypto.randomUUID();
        await saveRecord(saved.record, options);
        replacement = saved.record;
      };
      const inspect = async () => {
        const item = await source.inspect();
        if (item.branch) item.branch.state = "behind";
        reads++;
        if (reads === 2 && mode === "missing") delete item.ownerRuns;
        if (reads === 3 && mode === "question") {
          await recordQuestion(runId, {
            id: "hold-checkout",
            text: "Hold this repair?",
            from: `codex ${SESSION_A}`,
            assignment: `pr:${repo}#11`,
            askedAt: new Date().toISOString(),
          }, options);
        }
        if (reads === 3 && ["deselected", "unverified", "generation"].includes(mode)) {
          await replace();
        }
        if (
          reads === 2 && ["replaced", "changed"].includes(mode) ||
          reuse && reads === 3 && mode === "during-reuse"
        ) await replace();
        return item;
      };
      const prepare = () =>
        prepareRepairCheckout(runId, repo, 11, { pullRequests: prs, inspect }, options, {
          absent: () => Promise.resolve(!reuse),
          inspectWorker: stopped,
          realPath: (value) => Promise.resolve(String(value)),
          verify: () => Promise.resolve(digest),
          git: async (_cwd, args) => {
            const command = args[0];
            if (command === "remote") return { code: 0, stdout: `https://github.com/${repo}.git` };
            if (command === "show-ref") return { code: 1, stdout: "" };
            if (command === "symbolic-ref") return { code: 0, stdout: "fix-pr/11" };
            if (command === "rev-parse") {
              return { code: 0, stdout: args[1] === "--verify" ? head : "/tmp/common" };
            }
            calls.push(command);
            if (
              mode === "during-fetch" && command === "fetch" ||
              mode === "during-create" && command === "worktree"
            ) await replace();
            return { code: 0, stdout: "" };
          },
        });
      const unchanged = async () => {
        assert(replacement);
        const saved = await readRun(runId, options);
        assert("record" in saved);
        assertEquals(saved.record, replacement);
      };
      if (!["create", "reuse", "during-reuse"].includes(mode)) {
        await assertRejects(prepare);
        assertEquals(
          calls,
          mode === "during-fetch"
            ? ["fetch"]
            : mode === "during-create"
            ? ["fetch", "worktree"]
            : [],
        );
        if (["missing", "question", "deselected", "unverified"].includes(mode)) {
          const saved = await readRun(runId, options);
          assert("record" in saved);
          assertEquals(saved.record.repairCheckouts?.[0].status, "cancelled");
        } else await unchanged();
        return;
      }
      const created = await prepare();
      assertEquals(created.path, path);
      assertEquals((await inspect()).ownerRuns, [runId]);
      const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
      const task = await preparePrHandoff(runId, {
        repository: repo,
        number: 11,
        worker,
        skill: "fix-pr",
        worktree: path,
        instructions: "Repair.",
      }, {
        ...source,
        inspect,
        select: async () => ({
          ...await source.select(),
          model: worker.model,
          skill: "fix-pr",
          action: "repair-base",
        }),
      }, options);
      const saved = await readRun(runId, options);
      assert("record" in saved);
      assertEquals(saved.record.repairCheckouts?.[0].status, "consumed");
      assertEquals(calls, ["fetch", "worktree"]);
      if (mode === "create") return;
      const dispatched = await recordOutcome(runId, task.key, task.handoffId, {
        sessionRef: SESSION_B,
        reportedModel: worker.model,
        observedEffort: "high",
        turnStatus: "finished",
      }, options);
      const prior = dispatched.assignments[0];
      prior.status = "completed";
      prior.endedReason = "Verified PR action result";
      prior.worktreeDigest = digest;
      await saveRecord(dispatched, options);
      reuse = true;
      reads = 0;
      if (mode === "during-reuse") {
        await assertRejects(prepare);
        await unchanged();
      } else {
        const reused = await prepare();
        assertEquals(reused.path, path);
        assert(reused.claimId !== created.claimId);
      }
      assertEquals(calls, ["fetch", "worktree"]);
    }));
}

Deno.test("a linked review refuses a replaced handoff and leaves its replacement intact", () =>
  withDirectorFixture(async (fx) => {
    const { runId, options, prepare, inspect } = await linkedReview(fx);
    let reads = 0;
    let replacement = "";
    await assertRejects(
      () =>
        prepare(async () => {
          const evidence = await inspect();
          if (++reads === 2) {
            const saved = await readRun(runId, options);
            assert("record" in saved);
            const first = saved.record.assignments[0];
            await recordOutcome(
              runId,
              first.key,
              first.handoffs[0].id,
              { notStarted: true },
              options,
            );
            replacement = (await prepare()).handoffId;
          }
          return evidence;
        }),
      Error,
      "no longer pending",
    );
    const saved = await readRun(runId, options);
    assert("record" in saved && replacement);
    assertEquals(saved.record.assignments.map((a) => a.status), ["failed", "intended"]);
    assertEquals(saved.record.assignments[1].handoffs[0].id, replacement);
  }));

Deno.test("a linked review reserves the current head once and fails closed after a body edit", () =>
  withDirectorFixture(async (fx) => {
    const { runId, options, data, queue, prs, prepare } = await linkedReview(fx);
    await prepare();
    const ordinary = githubQueueSource(runId, options, prs);
    const outside = await ordinary.inspect(repo, 11, [local, remote]);
    assertEquals(outside.ownerRuns, [runId]);
    assertEquals(outside.activeAuthor, true);
    await assertRejects(prepare);
    const saved = await readRun(runId, options);
    assert("record" in saved);
    assertEquals(saved.record.assignments.length, 1);
    const assignment = saved.record.assignments[0];
    assertEquals(assignment.prAction?.head, head);
    assertEquals(assignment.prAction?.linkedIssues?.length, 2);
    const verify = () => verifyLinkedAction(saved.record, assignment, queue.issueHistory!());
    await verify();
    data.history = [entry(11, "Closes #123")];
    await assertRejects(verify);
    await refreshReviewQueue(runId, queue, undefined, options);
    assertEquals(
      (await refreshReviewQueue(runId, queue, undefined, options)).items[0].action,
      "active",
    );
  }));

Deno.test("the linked repair checkout must match the assessed head, target and draft state", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, options);
    await refreshDirectorDiscovery(runId, discover, options);
    await refreshReviewQueue(runId, fixture().queue, undefined, options);
    for (
      const change of [{ head: base }, { baseTip: head }, { draft: true as const }, { number: 12 }]
    ) {
      await assertRejects(() =>
        reserveRepairCheckout(runId, { ...repairClaim(), ...change }, options)
      );
    }
    const claim = repairClaim();
    const saved = await reserveRepairCheckout(runId, claim, options);
    assertEquals(saved.repairCheckouts, [claim]);
    assertEquals(saved.assignments, []);
    await assertRejects(() => reserveRepairCheckout(runId, repairClaim(), options));
  }));

Deno.test("an Urgent run binds small repair judgments to the linked issue and current refs", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
    const options = fx.options(SESSION_A);
    const { runId } = await startRun(
      { kind: "urgent", repository: repo, goal: "Urgent work" },
      options,
    );
    const graph = await discoverFixture({ kind: "epic", ref: { repo, number: EPIC_SCOPE.epic } });
    const task = { ...graph.issues[1], priority: "Urgent" };
    await refreshDirectorDiscovery(runId, () =>
      Promise.resolve({
        ...graph,
        selected: [task],
        issues: [task],
        children: [],
        dependencyClear: [task],
      }), options);
    const { queue, data } = fixture();
    const findings = {
      reviews: [{
        body:
          "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### 🟡 Suggestions\n- 🟡 Improve wording.\n\n### Checklist Verification\n- **Tests**: 🟡 Minor change.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra",
        submittedAt: "2026-12-19T00:00:00Z",
      }],
      comments: [],
    };
    const source = {
      ...queue,
      inspect: async () => {
        const item = await queue.inspect(repo, 11);
        return {
          ...item,
          review: { ...item.review!, reviewer: "Codex — GPT-6.3 Astra", findings },
        };
      },
    };
    const ref = { repo, number: 11 };
    await refreshReviewQueue(runId, source, undefined, options);
    const { digest, review } = await challengeSmallFix(runId, ref, source, options);
    await attestSmallFix(runId, ref, { digest, small: true, workers: ["Terra"] }, source, options);
    assertEquals(await smallFixWorkers(runId, ref, review, options), ["Terra"]);
    data.tip = "f".repeat(40);
    await assertRejects(() => challengeSmallFix(runId, ref, source, options));
  }));

Deno.test("link checks read only open pull requests and reuse each repository within a pass", async () => {
  const calls: string[] = [];
  const reader = openPrHistory((_command, args) => {
    calls.push(args.at(-1)!);
    return Promise.resolve({ success: true, stdout: new TextEncoder().encode("[[]]") });
  });
  await Promise.all([reader.read(repo), reader.read(repo.toLowerCase())]);
  assertEquals(calls, [`repos/${repo}/pulls?state=open&per_page=100`]);
});

Deno.test("two failed refreshes retain a cross-repository link and hold the issue in planning", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, options);
    await refreshDirectorDiscovery(runId, discover, options);
    const { queue } = fixture();
    const initial = await refreshReviewQueue(runId, queue, undefined, options);
    const history = {
      read: (name: string) =>
        name === repo ? Promise.reject(new Error("offline")) : Promise.resolve([]),
    };
    const unknown = { status: "unknown" as const, remaining: [] };
    const plan = () =>
      challengePlan(runId, discover, options, {
        ...githubPlanSource(() => "/tmp", history, () => Promise.resolve(false)),
        nativeWorkers: () => Promise.resolve([]),
        capacities: () =>
          Promise.resolve({
            codex: unknown,
            "claude-code": unknown,
            "agy-gemini": unknown,
            "agy-claude-gpt": unknown,
          }),
      });
    const remoteState = async () =>
      (await plan()).work.find((item) => item.key === issueKey(remote))?.state;
    assertEquals(await remoteState(), "unreadable");
    for (const inspect of [queue.inspect, () => Promise.reject(new Error("offline"))]) {
      const result = await refreshReviewQueue(
        runId,
        { issueHistory: () => history, inspect },
        undefined,
        options,
      );
      assertEquals(result.issueLinks, [{ ...initial.issueLinks![0], unverified: true }]);
      assertEquals(result.items.map((item) => item.action), ["blocked"]);
      assertEquals(result.uncertain, 1);
      assert(result.issueLinkHolds?.some((item) => item.issue === issueKey(remote)));
      assertEquals(await remoteState(), "unreadable");
      await assertRejects(() => reserveRepairCheckout(runId, repairClaim(), options));
    }
    const restored = await refreshReviewQueue(runId, queue, undefined, options);
    assertEquals(restored.issueLinks, initial.issueLinks);
    assertEquals(restored.items[0].action, "review");
  }));

Deno.test("four held issues without a PR do not fill the merge queue", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const { runId } = await startRun(EPIC_SCOPE, options);
    await refreshDirectorDiscovery(runId, async (scope) => {
      const graph = await discoverFixture(scope);
      const tasks = [1, 2, 3, 4].map((number) => ({ ...graph.issues[1], ref: { repo, number } }));
      const issues = [graph.issues[0], ...tasks];
      return {
        ...graph,
        issues,
        selected: issues,
        dependencyClear: tasks,
        children: tasks.map((task) => ({ parent: issues[0].ref, child: task.ref })),
      };
    }, options);
    const result = await refreshReviewQueue(
      runId,
      {
        issueHistory: () => ({ read: () => Promise.reject(new Error("unavailable")) }),
        inspect: () => Promise.reject(new Error("no PR")),
      },
      undefined,
      options,
    );
    assertEquals(result.issueLinkHolds?.length, 4);
    assertEquals([result.items, result.uncertain, result.mayAssignNewIssues], [[], 0, true]);
  }));

const emptySelection: DiscoveryProducer = async (scope) => {
  const snapshot = await discoverFixture(scope);
  const root = snapshot.issues[0];
  return { ...snapshot, issues: [root], selected: [root], children: [], dependencyClear: [] };
};

const changes = [
  { name: "one issue leaves", before: discover, after: discoverFixture, remaining: [local] },
  { name: "one issue joins", before: discoverFixture, after: discover, remaining: [local, remote] },
  { name: "the only issue leaves", before: discoverFixture, after: emptySelection, remaining: [] },
];

for (
  const change of [
    ...changes,
    undefined,
    {
      ...changes[2],
      name: "a stopped repair never pushed",
      unpushed: true,
    },
    {
      ...changes[2],
      name: "a push was attempted but its outcome is uncertain",
      unpushed: true,
      attempted: true,
    },
    ...(["closed", "merged"] as const).map((terminal) => ({
      ...changes[0],
      name: `the pull request is ${terminal}`,
      terminal,
    })),
    ...[false, true].flatMap((draft) => [{
      name: `repair draft changes from ${draft}`,
      before: discoverFixture,
      after: discoverFixture,
      remaining: [local],
      draft,
    }, {
      ...changes[2],
      name: `unpushed repair draft changes from ${draft}`,
      unpushed: true,
      draft,
    }]),
  ]
) {
  Deno.test(`finish-pr checks repair evidence when ${change?.name ?? "the queue has not refreshed"}`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const options = fx.options(SESSION_A, { allowanceMinimums: { codex: 0.1 } });
      const { runId } = await startRun(EPIC_SCOPE, options);
      await refreshDirectorDiscovery(runId, change?.before ?? discover, options);
      const { data, queue } = fixture();
      if (change && "draft" in change) data.pr.draft = change.draft === true;
      const refresh = () => refreshReviewQueue(runId, queue, undefined, options);
      const issues = (await refresh()).issueLinks![0].issues;
      const claim = { ...repairClaim(), ...(data.pr.draft ? { draft: true as const } : {}) };
      const digest = "c".repeat(64);
      await reserveRepairCheckout(runId, claim, options);
      await advanceRepairCheckout(runId, claim.id, "reserved", "created", digest, options);
      const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
      const handoffId = crypto.randomUUID();
      const { key } = await claimPullRequestAction(
        runId,
        {
          repository: repo,
          number: 11,
          targetKind: "pr",
          pullRequest: { number: 11 },
          skill: "fix-pr",
          worker,
          prAction: {
            head,
            baseBranch: "dev",
            baseTip: base,
            worktree: claim.path,
            worktreeDigest: digest,
            promptDigest: "9".repeat(64),
            action: "repair-base",
            reviewer: "Astra",
            linkedIssues: issues.map(issueKey).sort(),
          },
        },
        handoffId,
        options,
      );
      await recordOutcome(runId, key, handoffId, {
        reportedModel: worker.model,
        observedEffort: worker.effort,
        sessionRef: SESSION_B,
        turnStatus: "finished",
      }, options);
      await recordAssignmentProgress(runId, key, handoffId, {
        worktree: claim.path,
        worktreeDigest: digest,
      }, options);
      const prs = {
        read: () => Promise.resolve({ ...data.pr }),
        open: () => Promise.resolve([data.pr]),
        baseTip: () => Promise.resolve(data.tip),
      };
      const live = githubQueueSource(
        runId,
        options,
        prs,
        undefined,
        true,
        () => queue.inspect(repo, 11),
      );
      let stopped = () => true;
      const finish = () =>
        finishPrHandoff(runId, key, handoffId, {
          ...live,
          issueHistory: queue.issueHistory,
          stopped: () => Promise.resolve(stopped()),
          workerAuthor: () => Promise.resolve("Codex — GPT-6.1 Terra"),
          checkout: () => Promise.resolve(digest),
          select: () => Promise.reject(new Error("unexpected selection")),
        }, options);
      if (change && "terminal" in change) {
        data.pr.state = change.terminal === "merged" ? "merged" : "closed";
        data.history[0].state = "closed";
        const refreshed = await refresh();
        assertEquals(refreshed.items[0].action, "closed");
        assertEquals(refreshed.issueLinks?.length, 1);
        data.pr.head = "e".repeat(40);
        await assertRejects(finish);
        data.pr.head = head;
        let calls = 0;
        stopped = () => {
          if (++calls === 2) data.pr.state = "open";
          return true;
        };
        await assertRejects(finish);
        data.pr.state = change.terminal === "merged" ? "merged" : "closed";
        stopped = () => true;
        const pending = await readRun(runId, options);
        assert("record" in pending);
        const clean = structuredClone(pending.record);
        const now = new Date().toISOString();
        pending.record.approvals.push({
          id: crypto.randomUUID(),
          action: "force-push",
          scope: "force-push",
          target: `${repo}#11 codex/shared ${"d".repeat(40)} ${head} ${base}`,
          sessionId: SESSION_A,
          recordedAt: now,
          consumedAt: now,
        });
        await saveRecord(pending.record, options);
        await assertRejects(finish);
        await saveRecord(clean, options);
        assertEquals(await finish(), { status: "failed" });
        const released = await readRun(runId, options);
        assert("record" in released);
        assertEquals(released.record.assignments[0].pullRequest?.verifiedHead, undefined);
        assertEquals(released.record.reviewReceipts?.length ?? 0, 0);
        return;
      }
      if (change && "unpushed" in change) {
        await refreshDirectorDiscovery(runId, change.after, options);
        if ("draft" in change) data.pr.draft = !change.draft;
        for (let i = 0; i < 3; i++) assertEquals((await refresh()).items[0].action, "active");
        if ("attempted" in change) {
          const pending = await readRun(runId, options);
          assert("record" in pending);
          const now = new Date().toISOString();
          pending.record.approvals.push({
            id: crypto.randomUUID(),
            action: "force-push",
            scope: "force-push",
            target: `${repo}#11 codex/shared ${"d".repeat(40)} ${head} ${base}`,
            sessionId: SESSION_A,
            recordedAt: now,
            consumedAt: now,
          });
          await saveRecord(pending.record, options);
          await assertRejects(finish);
          assertEquals((await refresh()).items[0].action, "active");
          return;
        }
        assertEquals(await finish(), { status: "failed" });
        const released = await readRun(runId, options);
        assert("record" in released);
        assertEquals(released.record.assignments[0].status, "failed");
        assertEquals(released.record.assignments[0].pullRequest?.verifiedHead, undefined);
        assertEquals(released.record.reviewReceipts?.length ?? 0, 0);
        assertEquals((await refresh()).items, []);
        return;
      }
      data.pr.head = "e".repeat(40);
      await assertRejects(finish);
      data.history[0].headSha = data.pr.head;
      if (change && "draft" in change) data.pr.draft = !change.draft;
      if (change) {
        await refreshDirectorDiscovery(runId, change.after, options);
        for (let i = 0; i < 3; i++) assertEquals((await refresh()).items[0].action, "active");
      }
      data.history.push(entry(13));
      await assertRejects(finish);
      data.history.pop();
      data.history[0].body = "unrelated";
      await assertRejects(finish);
      data.history[0].body = body;
      data.tip = "f".repeat(40);
      await assertRejects(finish);
      data.tip = base;
      assertEquals(await finish(), { status: "completed" });
      const saved = await readRun(runId, options);
      assert("record" in saved);
      assertEquals(saved.record.assignments[0].pullRequest?.verifiedHead, data.pr.head);
      if (change) assertEquals((await refresh()).issueLinks?.[0].issues ?? [], change.remaining);
    }));
}

for (
  const change of [
    ...changes,
    {
      ...changes[2],
      name: "the last issue leaves before posting",
      release: true,
    },
    {
      ...changes[2],
      name: "the target advances before an unposted review ends",
      release: true,
      moved: "target",
    },
    {
      ...changes[2],
      name: "the author pushes before an unposted review ends",
      release: true,
      moved: "head",
    },
    {
      ...changes[2],
      name: "a direct review loses its only issue before posting",
      release: true,
      direct: true,
    },
    ...(["closed", "merged"] as const).flatMap((terminal) => [{
      ...changes[0],
      name: `an unposted reviewer sees ${terminal}`,
      terminal,
    }, {
      ...changes[0],
      name: `a direct unposted reviewer sees ${terminal}`,
      terminal,
      direct: true,
    }, {
      ...changes[2],
      name: `a direct reviewer loses its issue and sees ${terminal}`,
      terminal,
      direct: true,
    }]),
    ...[false, true].flatMap((draft) => [{
      ...changes[0],
      name: `posted review draft changes from ${draft}`,
      draft,
    }, {
      ...changes[2],
      name: `unposted review draft changes from ${draft}`,
      release: true,
      draft,
    }]),
  ]
) {
  Deno.test(`a linked reviewer can finish when ${change.name}`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const options = fx.options(SESSION_A, { allowanceMinimums: { codex: 0.1 } });
      const { runId } = await startRun(EPIC_SCOPE, options);
      const { data, queue, attribution } = fixture();
      if ("draft" in change) data.pr.draft = change.draft === true;
      const refresh = () => refreshReviewQueue(runId, queue, undefined, options);
      await refreshDirectorDiscovery(runId, change.before, options);
      const issues = (await refresh()).issueLinks![0].issues;
      const ref = { repo, number: 11 };
      const { digest } = await challengePrAttribution(runId, ref, options, attribution);
      await attestPrAttribution(
        runId,
        ref,
        { digest, contributors: [{ commit: head, source: "body", model: "Terra" }] },
        options,
        attribution,
      );
      const worker = { tool: "codex" as const, model: "gpt-6.3-astra", effort: "high" };
      const direct = "direct" in change;
      const handoff = crypto.randomUUID();
      const { key } = await claimPullRequestAction(
        runId,
        {
          repository: repo,
          number: 11,
          targetKind: "pr",
          pullRequest: { number: 11 },
          skill: "pr-review",
          worker,
          prAction: {
            head,
            baseBranch: "dev",
            baseTip: base,
            worktree: "/tmp/fixture",
            worktreeDigest: "c".repeat(64),
            promptDigest: "9".repeat(64),
            action: "review",
            reviewer: "Astra",
            ...(direct ? { directReview: true as const } : {}),
            linkedIssues: issues.map(issueKey).sort(),
          },
        },
        handoff,
        options,
      );
      await recordOutcome(runId, key, handoff, {
        reportedModel: worker.model,
        observedEffort: worker.effort,
        sessionRef: direct ? SESSION_A : SESSION_B,
        turnStatus: "finished",
      }, options);
      const prs = {
        read: () => Promise.resolve({ ...data.pr }),
        open: () => Promise.resolve([data.pr]),
        baseTip: () => Promise.resolve(data.tip),
      };
      if (direct) {
        // A repository run sees the same PR as active at its original creation rank.
        await fx.session(SESSION_C);
        await fx.invocation(SESSION_C, "prs web-jam-tools oldest first");
        const outside = fx.options(SESSION_C);
        const ordered = await startRun({
          kind: "prs",
          repository: repo,
          goal: "PRs",
          order: "oldest-first",
        }, outside);
        const older = { ...data.pr, createdAt: "2026-01-01T00:00:00Z" };
        const newer = { ...older, number: 12, createdAt: "2026-01-02T00:00:00Z" };
        const live = githubQueueSource(
          ordered.runId,
          outside,
          {
            ...prs,
            open: () => Promise.resolve([newer, older]),
            read: (_, n) => Promise.resolve(n === 11 ? older : newer),
          },
          undefined,
          false,
          async (pr) => ({ ...await queue.inspect(repo, 11), pullRequest: pr }),
        );
        for (let i = 0; i < 2; i++) {
          const list = await refreshReviewQueue(ordered.runId, live, undefined, outside);
          assertEquals(list.items.map((item) => item.number), [11, 12]);
          assertEquals(list.items[0].action, "active");
        }
      }
      const author = "Codex — GPT-6.3 Astra", identity = () => Promise.resolve(author);
      const review = [
        "## PR Review Summary",
        "**✅ Approved**",
        "### Must Fix Items",
        "✅ None",
        "### Checklist Verification",
        "- Tests ✅",
        "### Suggestions",
        "✅ None",
        "### Nits",
        "✅ None",
        "🤖 Reviewed by " + author,
      ].join("\n");
      const capture = () =>
        captureReviewPost(
          runId,
          handoff,
          repo,
          11,
          head,
          review,
          options,
          prs,
          identity,
          queue.issueHistory!(),
        );
      const post = async () => saveReviewPost(await capture(), options, prs, identity);
      const terminal = "terminal" in change;
      const release = "release" in change || terminal;
      if (!change.remaining.length && !release) await post();
      if ("moved" in change) {
        if (change.moved === "head") data.history[0].headSha = data.pr.head = "d".repeat(40);
        else data.tip = "e".repeat(40);
      }
      await refreshDirectorDiscovery(runId, change.after, options);
      for (let i = 0; i < 3; i++) assertEquals((await refresh()).items[0].action, "active");
      if (change.remaining.length && !terminal) {
        data.history[0].body = "unrelated";
        await assertRejects(capture);
        data.history[0].body = body;
        await post();
      }
      if ("draft" in change) data.pr.draft = !change.draft;
      if (terminal) {
        data.pr.state = change.terminal === "merged" ? "merged" : "closed";
        data.history[0].state = "closed";
        const closed = await refresh();
        assertEquals(closed.items[0].action, "closed");
        assertEquals(closed.issueLinks?.length, 1);
      }
      let stopped = true;
      let fingerprint = "c".repeat(64);
      let history: unknown = [[]], nextReviewPage: unknown = [];
      let historyCalls = 0, reopenAt = 0, workerChangesAt = 0, historyUnavailable = false;
      const liveQueue = {
        ...githubQueueSource(
          runId,
          options,
          prs,
          undefined,
          true,
          () => queue.inspect(repo, 11),
        ),
        issueHistory: queue.issueHistory,
      };
      if ("draft" in change && !change.draft) {
        assertEquals(
          (await liveQueue.inspect(repo, 11, issues)).obstacle,
          "The draft stays with its author: its contributors have not been judged",
        );
      }
      const source = githubPrHandoffSource(runId, options, {
        queue: liveQueue,
        attribution,
        pullRequests: prs,
        workerAuthor: identity,
        fingerprint: () => Promise.resolve(fingerprint),
        ...(direct ? {} : { stopped: () => Promise.resolve(stopped) }),
        ranks: () => Promise.resolve({ terra: 1, astra: 2 }),
        command: (_command, args) => {
          if (args[1]?.includes("/reviews?")) {
            if (historyUnavailable) throw new Error("review history unavailable");
            if (++historyCalls === reopenAt) data.pr.state = "open";
            if (historyCalls === workerChangesAt) {
              stopped = false;
              fingerprint = "d".repeat(64);
            }
            return Promise.resolve(
              JSON.stringify(args[1].includes("&page=") ? nextReviewPage : history),
            );
          }
          return Promise.resolve(JSON.stringify({
            number: 11,
            state: "OPEN",
            headRefName: data.pr.headBranch,
            headRefOid: head,
            headRepository: { nameWithOwner: repo },
            baseRefName: "dev",
            baseRefOid: base,
            comments: [],
            reviews: release
              ? []
              : [{ body: review, submittedAt: new Date().toISOString(), commit: { oid: head } }],
          }));
        },
      });
      const finish = () => finishPrHandoff(runId, key, handoff, source, options);
      if (terminal) {
        const current = await readRun(runId, options);
        assert("record" in current);
        const clean = structuredClone(current.record);
        const missing = structuredClone(clean);
        (missing.reviewQueue as { issueLinks: unknown[] }).issueLinks = [];
        await saveRecord(missing, options);
        await assertRejects(finish);
        await saveRecord(clean, options);
        current.record.reviewPosts = [{
          key,
          handoffId: handoff,
          sessionId: direct ? SESSION_A : SESSION_B,
          reviewer: author,
          head,
          baseBranch: "dev",
          baseTip: base,
          bodyDigest: "f".repeat(64),
          status: "posting",
        }];
        await saveRecord(current.record, options);
        await assertRejects(finish);
        current.record.reviewPosts[0].status = "posted";
        await saveRecord(current.record, options);
        await assertRejects(finish);
        await saveRecord(clean, options);
        const other = structuredClone(clean);
        other.runId = clean.runId.replace(/[a-f0-9]{8}$/, crypto.randomUUID().slice(0, 8));
        other.assignments = [];
        const now = new Date().toISOString();
        other.approvals.push({
          id: crypto.randomUUID(),
          action: "force-push",
          scope: "force-push",
          target: `${repo}#11 codex/shared ${"d".repeat(40)} ${head} ${base}`,
          sessionId: SESSION_A,
          recordedAt: now,
          consumedAt: now,
        });
        await saveRecord(other, options);
        await assertRejects(finish);
        other.approvals = [];
        other.assignments = [structuredClone(clean.assignments[0])];
        await saveRecord(other, options);
        await assertRejects(finish);
        const issueOwner = other.assignments[0];
        issueOwner.targetKind = "issue";
        issueOwner.number = local.number;
        issueOwner.key = issueKey(local);
        issueOwner.pullRequest!.number = 12;
        await saveRecord(other, options);
        await assertRejects(finish);
        other.assignments = [];
        await saveRecord(other, options);
        if (direct) {
          fingerprint = "d".repeat(64);
          await assertRejects(finish);
          fingerprint = "c".repeat(64);
        } else {
          stopped = false;
          await assertRejects(finish);
          stopped = true;
        }
        data.pr.head = "d".repeat(40);
        await assertRejects(finish);
        data.pr.head = head;
        const row = (id: number, commit_id = "d".repeat(40), body = "human review") => ({
          id,
          commit_id,
          body,
          state: "COMMENTED",
          submitted_at: "2026-12-24T00:00:00Z",
        });
        history = [[{ ...row(1, head), body: review }]];
        await assertRejects(finish);
        history = [[row(1, head)]]; // An unsigned review at this head is also ambiguous.
        await assertRejects(finish);
        history = [[{ ...row(1), state: "PENDING" }]];
        await assertRejects(finish);
        history = [[{ ...row(1), state: ["COMMENTED"] }]];
        await assertRejects(finish);
        history = [[{ ...row(1), submitted_at: "0" }]];
        await assertRejects(finish);
        history = { error: "unavailable" };
        await assertRejects(finish);
        historyUnavailable = true;
        await assertRejects(finish);
        historyUnavailable = false;
        history = [[row(1), row(1)]];
        await assertRejects(finish);
        history = [[row(1)], [row(2)]];
        await assertRejects(finish);
        const firstPage = Array.from({ length: 100 }, (_, index) => row(index + 1));
        history = [firstPage, [row(101, head, review)]];
        await assertRejects(finish);
        history = [firstPage];
        nextReviewPage = [row(101, head, review)];
        await assertRejects(finish);
        nextReviewPage = [];
        historyCalls = 0;
        workerChangesAt = 3;
        await assertRejects(finish);
        stopped = true;
        fingerprint = "c".repeat(64);
        workerChangesAt = 0;
        historyCalls = 0;
        reopenAt = 3;
        await assertRejects(finish);
        data.pr.state = change.terminal === "merged" ? "merged" : "closed";
        reopenAt = 0;
        assertEquals(await finish(), { status: "failed" });
        const saved = await readRun(runId, options);
        assert("record" in saved);
        assertEquals(saved.record.assignments[0].status, "failed");
        assertEquals(saved.record.reviewReceipts?.length ?? 0, 0);
        return;
      }
      if (release) {
        await assertRejects(capture);
        if (!direct) {
          stopped = false;
          await assertRejects(finish);
          stopped = true;
        }
      }
      data.history.push(entry(13));
      await assertRejects(finish);
      data.history.pop();
      if (!release) {
        data.tip = "e".repeat(40);
        await assertRejects(finish);
        data.tip = base;
        if ("draft" in change) {
          const reviewed = source.reviewed!;
          source.reviewed = async (...args) => {
            const result = await reviewed(...args);
            data.pr.draft = !data.pr.draft;
            return result;
          };
          await assertRejects(finish);
          data.pr.draft = !data.pr.draft;
          source.reviewed = reviewed;
        }
      }
      assertEquals(await finish(), { status: release ? "failed" : "completed" });
      const saved = await readRun(runId, options);
      assert("record" in saved);
      assertEquals(saved.record.reviewReceipts?.length ?? 0, release ? 0 : 1);
      const next = await refresh();
      assertEquals(next.issueLinks?.[0].issues ?? [], change.remaining);
      if (!change.remaining.length) assertEquals(next.items, []);
    }));
}

for (const mode of ["launch-pr", "recheck-pr", "separate signed review"]) {
  const command = mode === "launch-pr" ? mode : "recheck-pr";
  Deno.test(`${mode} retires only the unbound linked Neon review after dev advances`, () =>
    withDirectorFixture(async (fx) => {
      const { runId, options, source, prs, queue, data } = await linkedReview(fx, { draft: true });
      const worker = { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" };
      const director = {
        ...options,
        allowanceMinimums: { "agy-gemini": 0.09 },
        readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9] }),
      };
      let starts = 0, unchanged = true, idle = true, unposted = true, intervene = false;
      const advanced = "e".repeat(40);
      const external = mode === "separate signed review";
      const body = "## PR Review Summary\n\n**✅ Approved**\n\n🤖 Reviewed by agy — Gemini Neon";
      const submittedAt = "2030-01-01T00:00:00Z";
      let changedPost = false;
      const github = githubPrHandoffSource(runId, director, {
        command: (_name, args) => {
          assert(args.includes(`repos/${repo}/pulls/11/reviews?per_page=100`));
          return Promise.resolve(JSON.stringify([[{
            id: 42,
            commit_id: head,
            state: "COMMENTED",
            submitted_at: submittedAt,
            body: changedPost ? "unrelated review" : body,
          }]]));
        },
      });
      const prHandoffSource = {
        separateReview: github.separateReview,
        ...source,
        issueHistory: queue.issueHistory,
        pullRequests: prs,
        select: async () => ({ ...await source.select(), model: worker.model, reviewer: "Neon" }),
        inspect: async (_repo: string, _number: number, issues?: typeof local[]) => {
          if (!issues && data.tip !== base) throw new Error("The linked PR changed");
          const item = await source.inspect();
          if (data.tip !== base) {
            item.branch!.state = "behind";
            if (external) {
              item.review!.findings = {
                reviews: [{ body, submittedAt, commit: { oid: head } }],
                comments: [],
              };
            }
          }
          return item;
        },
        stopped: () => {
          if (intervene) data.pr.draft = false;
          return Promise.resolve(idle);
        },
        checkout: () => Promise.resolve((unchanged ? "c" : "f").repeat(64)),
        terminalReviewUnposted: () => Promise.resolve(!external && unposted),
        baseAdvanced: (_repo: string, old: string, tip: string) => {
          if (old !== base || tip !== advanced) throw new Error("Unverified ancestry");
          return Promise.resolve();
        },
      };
      const h = await preparePrHandoff(
        runId,
        {
          repository: repo,
          number: 11,
          skill: "pr-review",
          worker,
          worktree: fx.root,
          instructions: "Review independently.",
        },
        prHandoffSource,
        director,
      );
      const check = (prompt = h.prompt) =>
        directorCommand(
          [command, runId, h.key, h.handoffId, prompt],
          {
            director,
            prHandoffSource,
            launchPrAgy: () => {
              starts++;
              throw new Error("Unexpected provider start");
            },
          },
        );
      const saved = async () => {
        const value = await readRun(runId, director);
        assert("record" in value);
        return value.record;
      };
      if (command === "recheck-pr") await assertRejects(() => check());
      data.tip = advanced;
      if (command === "recheck-pr") {
        await refreshReviewQueue(runId, queue, undefined, director);
      }
      const before = await saved();
      assertEquals(!!savedLinks(before)[0].unverified, command === "recheck-pr");
      await assertRejects(() => check(h.prompt + " changed"));
      unchanged = false;
      await assertRejects(() => check());
      unchanged = true;
      idle = false;
      await assertRejects(() => check());
      idle = true;
      unposted = false;
      changedPost = true;
      await assertRejects(() => check());
      changedPost = false;
      unposted = true;
      data.tip = "f".repeat(40);
      await assertRejects(() => check());
      data.tip = advanced;
      intervene = true;
      await assertRejects(() => check());
      intervene = false;
      data.pr.draft = true;
      assertEquals(await saved(), before);
      for (const state of ["bound", "consumed", "held", "old generation"]) {
        const blocked = structuredClone(before);
        const pending = blocked.assignments.at(-1)!;
        if (state === "bound") {
          pending.handoffs[0].agyPrRoute = {
            pid: 100,
            parent: 99,
            challengeDigest: "a".repeat(64),
          };
        } else if (state === "consumed") pending.prAction!.launchConsumed = true;
        else if (state === "held") blocked.recoveryHolds = [pending.key.toLowerCase()];
        else delete pending.handoffs[0].coordinatorGeneration;
        await saveRecord(blocked, director);
        await assertRejects(() => check());
        assertEquals(await saved(), blocked);
      }
      await saveRecord(before, director);
      const outcomes = await Promise.allSettled([check(), check()]);
      assertEquals(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
      const result = outcomes.find((outcome) => outcome.status === "fulfilled")?.value;
      assert(result && typeof result === "object" && "launchRefusal" in result);
      const after = await saved();
      const attempt = after.assignments.at(-1)!;
      assertEquals(attempt.status, "failed");
      assert(attempt.handoffs[0].launchRefusal?.reason.includes(advanced));
      assert(attempt.handoffs[0].allowanceReservation?.releasedAt);
      assertEquals(attempt.prAction?.launchConsumed, undefined);
      assertEquals(after.assignments[0], before.assignments[0]);
      assertEquals(after.reviewReceipts, before.reviewReceipts);
      assertEquals(after.reviewPosts, before.reviewPosts);
      assertEquals(after.recoveryHolds, before.recoveryHolds);
      await assertRejects(() => check());
      assertEquals(starts, 0);
      const next = await refreshReviewQueue(
        runId,
        { ...queue, inspect: prHandoffSource.inspect },
        undefined,
        director,
      );
      assertEquals(next.items[0].action, "repair-base");
    }));
}

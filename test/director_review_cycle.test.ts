import { assertEquals, assertRejects } from "@std/assert";
import { finishPrHandoff, launchPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import {
  completePrRun,
  recordAnswer,
  recordAssignmentProgress,
  recordQuestion,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { observeCodexHandoff } from "../src/director/dispatch.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import type { WorkerRef } from "../src/director/record.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("review findings lead to repair, verification and independent repeat review", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const repo = "WebJamApps/web-jam-tools", original = "a".repeat(40), base = "b".repeat(40);
    let head = original, reviewedHead = original, body = "";
    let checks: "passed" | "failed" | "pending" | "unknown" = "passed";
    let baseBranch = "dev", workerStopped = true;
    let branchState: "current" | "unknown" = "current";
    let merged = false, draft = true, reviewerAuthor = "Claude Code — Sonnet 5.5";
    const pr = () => ({
      repository: repo,
      number: 7,
      title: "PR",
      state: "open" as const,
      draft,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base,
      baseBranch,
    });
    // The source branch that each next direct read names, when it differs from the inspected one.
    let named: (string | undefined)[] = [];
    const worker = {
      tool: "claude-code" as const,
      model: "claude-sonnet-5-6",
      effort: "high",
      ultracode: false,
    };
    const source = {
      pullRequests: {
        open: () => Promise.resolve(merged ? [] : [pr()]),
        read: () =>
          Promise.resolve({
            ...pr(),
            ...(named.length ? { headBranch: named.shift() } : {}),
            ...(merged ? { state: "merged" as const } : {}),
          }),
        baseTip: () => Promise.resolve(base),
      },
      inspect: () =>
        Promise.resolve({
          pullRequest: pr(),
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: branchState },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: {
              reviews: body ? [{ body, submittedAt: "2026-12-18T09:00:00Z" }] : [],
              comments: [],
            },
            head,
            reviewedHead,
            baseTip: base,
            reviewedBaseTip: base,
            reviewer: reviewerAuthor,
            independent: true,
            checks,
            mergeable: "clean" as const,
          },
        }),
      select: (
        _repo: string,
        _number: number,
        selected: WorkerRef,
        skill: "pr-review" | "fix-pr",
      ) =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: skill === "pr-review" && head === original
            ? ["Terra"]
            : ["Terra", "Sonnet"],
          model: selected.model,
          skill,
          action: skill === "pr-review" ? "review" as const : "fix-implementer" as const,
          implementer: "Sonnet",
          reviewer: skill === "pr-review" && selected.model === worker.model ? "Sonnet" : "Astra",
          reason: "Verified selection",
        }),
      checkout: () => Promise.resolve("c".repeat(64)),
      stopped: () => Promise.resolve(workerStopped),
      workerAuthor: (worker: WorkerRef) =>
        Promise.resolve(
          worker.tool === "codex" ? "Codex — GPT-6.3 Astra" : "Claude Code — Sonnet 5.5",
        ),
    };
    const launch = () =>
      Promise.resolve({
        evidence: {
          reportedModel: worker.model,
          sessionRef: "worker",
          observedEffort: "high",
          observedUltracode: "unknown" as const,
        },
        turn: "finished" as const,
      });
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const target = {
      repository: repo,
      number: 7,
      skill: "pr-review" as const,
      worker,
      worktree: "/tmp/fixture",
      instructions: "Review independently.",
    };
    const review = await preparePrHandoff(run.runId, target, source, options);
    await launchPrHandoff(run.runId, review.key, review.handoffId, review.prompt, source, {
      director: options,
      launchClaude: launch,
    });
    await assertRejects(() =>
      finishPrHandoff(run.runId, review.key, review.handoffId, source, options)
    );
    body =
      "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Fix bug\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: 🛑 Failing.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Claude Code — Sonnet 5.5";
    checks = "failed";
    baseBranch = "release";
    await assertRejects(() =>
      finishPrHandoff(run.runId, review.key, review.handoffId, source, options)
    );
    baseBranch = "dev";
    const movedTip = "f".repeat(40);
    const movedSource = {
      ...source,
      inspect: async () => {
        const item = await source.inspect();
        return {
          ...item,
          currentBaseTip: movedTip,
          branch: { ...item.branch, baseTip: movedTip },
          version: { ...item.version, baseTip: movedTip },
          review: { ...item.review, baseTip: movedTip },
        };
      },
    };
    await assertRejects(() =>
      finishPrHandoff(run.runId, review.key, review.handoffId, movedSource, options)
    );
    await finishPrHandoff(run.runId, review.key, review.handoffId, source, options);
    const withFindings = await readRun(run.runId, options);
    if (!("record" in withFindings)) throw new Error("missing run");
    assertEquals(withFindings.record.reviewReceipts?.[0].approved, false);
    assertEquals(withFindings.record.pullRequests?.[0].approval, undefined);
    const repair = await preparePrHandoff(
      run.runId,
      { ...target, skill: "fix-pr", instructions: "Fix the finding." },
      source,
      options,
    );
    await launchPrHandoff(run.runId, repair.key, repair.handoffId, repair.prompt, source, {
      director: options,
      launchClaude: launch,
    });
    await recordAssignmentProgress(run.runId, repair.key, repair.handoffId, {
      worktree: "/tmp/fixture",
      worktreeDigest: "c".repeat(64),
    }, options);
    head = "d".repeat(40);
    checks = "pending";
    await assertRejects(() =>
      finishPrHandoff(run.runId, repair.key, repair.handoffId, source, options)
    );
    checks = "unknown";
    await assertRejects(() =>
      finishPrHandoff(run.runId, repair.key, repair.handoffId, source, options)
    );
    checks = "failed";
    workerStopped = false;
    await assertRejects(() =>
      finishPrHandoff(run.runId, repair.key, repair.handoffId, source, options)
    );
    workerStopped = true;
    branchState = "unknown";
    await assertRejects(() =>
      finishPrHandoff(run.runId, repair.key, repair.handoffId, source, options)
    );
    branchState = "current";
    await recordQuestion(run.runId, {
      id: "question",
      text: "Needs a decision",
      from: "worker",
      assignment: repair.key,
      askedAt: "2026-12-18T09:00:00Z",
    }, options);
    await assertRejects(() =>
      finishPrHandoff(run.runId, repair.key, repair.handoffId, source, options)
    );
    await fixture.shown(SESSION_A, "Needs a decision");
    const reply = await fixture.human(SESSION_A, "Proceed");
    await recordAnswer(run.runId, "question", reply, options);
    baseBranch = "release";
    await assertRejects(() =>
      finishPrHandoff(run.runId, repair.key, repair.handoffId, source, options)
    );
    baseBranch = "dev";
    await assertRejects(() =>
      finishPrHandoff(run.runId, repair.key, repair.handoffId, movedSource, options)
    );
    assertEquals(await finishPrHandoff(run.runId, repair.key, repair.handoffId, source, options), {
      status: "failed",
    });
    const retry = await preparePrHandoff(
      run.runId,
      { ...target, skill: "fix-pr", instructions: "Fix the failing checks." },
      source,
      options,
    );
    // The handoff can prove completion even if the separate allowance probe cannot see the worker.
    const inspect = options.inspectAllowanceWorker;
    options.inspectAllowanceWorker = () =>
      Promise.resolve({ worker: "unknown", worktree: "unknown" } as const);
    await launchPrHandoff(run.runId, retry.key, retry.handoffId, retry.prompt, source, {
      director: options,
      launchClaude: launch,
    });
    await recordAssignmentProgress(run.runId, retry.key, retry.handoffId, {
      worktree: "/tmp/fixture",
      worktreeDigest: "c".repeat(64),
    }, options);
    head = "e".repeat(40);
    checks = "passed";
    for (
      const answers of [
        [undefined, undefined],
        [undefined, "feature..bad"],
        ["renamed"],
        ["feature", undefined, undefined],
        ["feature", "renamed"],
      ]
    ) {
      named = [...answers];
      await assertRejects(
        () => finishPrHandoff(run.runId, retry.key, retry.handoffId, source, options),
        Error,
        undefined,
        `repair ${answers}`,
      );
    }
    const reviewCount = async () => {
      const saved = await readRun(run.runId, options);
      if (!("record" in saved)) throw new Error("missing run");
      const handoff = saved.record.assignments.flatMap((item) => item.handoffs)
        .find((item) => item.id === retry.handoffId);
      assertEquals(handoff?.allowanceReservation?.activityUnverified, true);
      return activeAllowanceReservations([saved.record]).counts.codex;
    };
    assertEquals(await reviewCount(), 1);
    // One answer without the name is read again.
    named = [undefined, "feature", "feature..bad", "feature"];
    assertEquals(await finishPrHandoff(run.runId, retry.key, retry.handoffId, source, options), {
      status: "completed",
    });
    assertEquals(await reviewCount(), 1);
    options.inspectAllowanceWorker = inspect;
    const again = await preparePrHandoff(
      run.runId,
      { ...target, worker: { tool: "codex", model: "gpt-6.3-astra", effort: "high" } },
      source,
      options,
    );
    assertEquals(again.key, "pr:WebJamApps/web-jam-tools#7");
    assertEquals(again.handoffId === review.handoffId, false);
    const childPath = `/root/${again.taskName}`;
    await fixture.session(SESSION_B, {
      model: "gpt-6.3-astra",
      meta: {
        source: {
          subagent: { thread_spawn: { parent_thread_id: SESSION_A, agent_path: childPath } },
        },
      },
    });
    await Deno.writeTextFile(
      fixture.sessionPath(SESSION_B),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.3-astra", effort: "high" },
      }) + "\n",
      { append: true },
    );
    const events = [
      {
        type: "response_item",
        payload: {
          type: "function_call",
          namespace: "collaboration",
          name: "spawn_agent",
          call_id: "review-call",
          arguments: JSON.stringify({ task_name: again.taskName, message: "[opaque]" }),
        },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "review-call",
          output: JSON.stringify({ task_name: childPath }),
        },
      },
    ];
    await Deno.writeTextFile(
      fixture.sessionPath(SESSION_A),
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
      { append: true },
    );
    await observeCodexHandoff(run.runId, again.key, again.handoffId, SESSION_B, options);
    reviewerAuthor = "Codex — GPT-6.3 Astra";
    reviewedHead = head;
    body =
      "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Suggestions\n✅ None\n\n### Checklist Verification\n- **Tests**: ✅ Passed.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";
    await assertRejects(() =>
      finishPrHandoff(run.runId, again.key, again.handoffId, {
        ...source,
        pullRequests: { ...source.pullRequests, baseTip: () => Promise.resolve("f".repeat(40)) },
      }, options)
    );
    for (const answers of [[undefined, undefined], ["feature..bad", undefined], ["renamed"]]) {
      named = [...answers];
      await assertRejects(
        () => finishPrHandoff(run.runId, again.key, again.handoffId, source, options),
        Error,
        undefined,
        `review ${answers}`,
      );
    }
    const beforeReceipt = await readRun(run.runId, options);
    if (!("record" in beforeReceipt)) throw new Error("missing run");
    assertEquals(beforeReceipt.record.reviewReceipts ?? [], []);
    named = [undefined, "feature"];
    await finishPrHandoff(run.runId, again.key, again.handoffId, source, options);
    const approved = await readRun(run.runId, options);
    if (!("record" in approved)) throw new Error("missing run");
    assertEquals(approved.record.reviewReceipts?.[0], {
      repository: repo,
      number: 7,
      head,
      baseBranch: "dev",
      baseTip: base,
      reviewer: reviewerAuthor,
      approved: true,
    });
    assertEquals(approved.record.pullRequests?.[0].approval?.baseTip, base);
    const ready = await refreshReviewQueue(run.runId, source, undefined, options);
    assertEquals(ready.ready, 1);
    assertEquals(ready.items[0].reason.includes("draft awaits Josh"), true);
    assertEquals(draft, true);
    await refreshPullRequestRun(run.runId, {
      ...source.pullRequests,
      baseTip: () => Promise.resolve("f".repeat(40)),
    }, options);
    const changed = await readRun(run.runId, options);
    if (!("record" in changed)) throw new Error("missing run");
    assertEquals(changed.record.reviewReceipts, []);
    assertEquals(changed.record.pullRequests?.[0].approval, undefined);
    draft = false; // Simulate Josh's later ready decision in the offline source.
    merged = true;
    assertEquals((await completePrRun(run.runId, source, options)).status, "complete");
  }));

Deno.test("small Suggestions use a qualified cheap repair and preserve independent review", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const pr = {
      repository: repo,
      number: 7,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    const body =
      "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### 🟡 Suggestions\n- 🟡 Remove debug statement.\n\n### Checklist Verification\n- **Tests**: ✅ Passed.\n\n### Nits\n✅ None\n\n🤖 Reviewed by Codex — GPT-6.3 Astra";
    let contributors = ["Sonnet"], eligible = true, small = true;
    const source = {
      pullRequests: {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      },
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [{ body, submittedAt: "2026-12-18T09:00:00Z" }], comments: [] },
            head,
            reviewedHead: head,
            baseTip: base,
            reviewedBaseTip: base,
            reviewer: "Codex — GPT-6.3 Astra",
            independent: true,
            checks: "passed" as const,
            mergeable: "clean" as const,
            onlySmallSuggestions: small,
          },
        }),
      select: () =>
        Promise.resolve({
          eligible,
          workerSettingsVerified: true,
          contributors,
          model: "gpt-6.1-terra",
          skill: "fix-pr" as const,
          action: "fix-small" as const,
          reviewer: "Astra",
          reason: "Least expensive qualified worker",
        }),
      checkout: () => Promise.resolve("c".repeat(64)),
      stopped: () => Promise.resolve(true),
    };
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const target = {
      repository: repo,
      number: 7,
      skill: "fix-pr" as const,
      worker: { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" },
      worktree: "/tmp/fixture",
      instructions: "Resolve the small finding.",
    };
    eligible = false;
    await assertRejects(() => preparePrHandoff(run.runId, target, source, options));
    eligible = true;
    small = false;
    await assertRejects(() => preparePrHandoff(run.runId, target, source, options));
    small = true;
    contributors = ["Sonnet", "Astra"];
    await assertRejects(() => preparePrHandoff(run.runId, target, source, options));
    contributors = ["Sonnet"];
    assertEquals(
      (await preparePrHandoff(run.runId, target, source, options)).key,
      "pr:WebJamApps/web-jam-tools#7",
    );
  }));

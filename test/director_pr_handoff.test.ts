import { assert, assertEquals, assertRejects } from "@std/assert";
import { launchPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import { startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { directorCommand } from "../scripts/director.ts";

Deno.test("PR review reserves the exact run, worker, refs, checkout and skill", () =>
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
      head,
      base,
      baseBranch: "dev",
    };
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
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
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: head,
            baseTip: base,
            reviewedBaseTip: base,
            reviewer: "Codex — GPT-6.3 Astra",
            independent: true,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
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
    const target = {
      repository: repo,
      number: 7,
      skill: "pr-review" as const,
      worker: { tool: "codex" as const, model: "gpt-6.3-astra", effort: "high" },
      worktree: "/tmp/fixture",
      instructions: "Review independently.",
    };
    const handoff = await directorCommand([
      "prepare-pr",
      run.runId,
      repo,
      "7",
      "pr-review",
      "codex",
      "gpt-6.3-astra",
      "high",
      target.worktree,
      target.instructions,
      "--minimums",
      '{"codex":0.1}',
    ], { director: options, prHandoffSource: source }) as {
      key: string;
      handoffId: string;
      taskName: string;
      prompt: string;
    };
    assertEquals(handoff.key, "pr:WebJamApps/web-jam-tools#7");
    assert(handoff.prompt.startsWith("$pr-review WebJamApps/web-jam-tools#7"));
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].prAction?.head, head);
    assertEquals(saved.record.assignments[0].handoffs.at(-1)?.allowanceReservation?.minimums, {
      codex: 0.1,
    });
    await assertRejects(() => preparePrHandoff(run.runId, target, source, options));
  }));

Deno.test("Claude PR handoff rechecks a changed head and launches only once", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    let remaining = 0.9;
    const options = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "claude-code": [remaining] }),
      allowanceMinimums: { "claude-code": 0.1 },
    });
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const pr = {
      repository: repo,
      number: 8,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      head,
      base,
      baseBranch: "dev",
    };
    let currentHead = head, calls = 0;
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const source = {
      pullRequests: {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      },
      inspect: () =>
        Promise.resolve({
          pullRequest: { ...pr, head: currentHead },
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head: currentHead, baseTip: base, state: "current" as const },
          version: { head: currentHead, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head: currentHead,
            reviewedHead: currentHead,
            baseTip: base,
            reviewedBaseTip: base,
            reviewer: "Sonnet",
            independent: true,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: () =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model: "claude-sonnet-5-5",
          skill: "pr-review" as const,
          action: "review" as const,
          reviewer: "Sonnet",
          reason: "Independent",
        }),
      checkout: () => Promise.resolve("c".repeat(64)),
      stopped: () => Promise.resolve(true),
    };
    const target = {
      repository: repo,
      number: 8,
      skill: "pr-review" as const,
      worker: {
        tool: "claude-code" as const,
        model: "claude-sonnet-5-5",
        effort: "high",
        ultracode: false,
      },
      worktree: "/tmp/fixture",
      instructions: "Review independently.",
    };
    const handoff = await preparePrHandoff(run.runId, target, source, options);
    const launch = () => {
      calls++;
      return Promise.resolve({
        evidence: {
          reportedModel: target.worker.model,
          sessionRef: "worker",
          observedEffort: "high",
          observedUltracode: "unknown" as const,
        },
        turn: "finished" as const,
      });
    };
    currentHead = "d".repeat(40);
    await assertRejects(() =>
      launchPrHandoff(run.runId, handoff.key, handoff.handoffId, handoff.prompt, source, {
        director: options,
        launchClaude: launch,
      })
    );
    assertEquals(calls, 0);
    currentHead = head;
    remaining = 0;
    await assertRejects(
      () =>
        launchPrHandoff(run.runId, handoff.key, handoff.handoffId, handoff.prompt, source, {
          director: options,
          launchClaude: launch,
        }),
      Error,
      "allowance is unavailable",
    );
    assertEquals(calls, 0);
    remaining = 0.9;
    await launchPrHandoff(run.runId, handoff.key, handoff.handoffId, handoff.prompt, source, {
      director: options,
      launchClaude: launch,
    });
    assertEquals(calls, 1);
    await assertRejects(() =>
      launchPrHandoff(run.runId, handoff.key, handoff.handoffId, handoff.prompt, source, {
        director: options,
        launchClaude: launch,
      })
    );
  }));

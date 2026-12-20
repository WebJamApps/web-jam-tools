import { assert, assertEquals, assertRejects } from "@std/assert";
import { launchPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import { recordPrLaunchRefusal, startRun } from "../src/director/run.ts";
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
    await assertRejects(() => preparePrHandoff(run.runId, target, source, options));
  }));

Deno.test("Claude PR handoff rechecks a changed head and launches only once", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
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

Deno.test("Claude PR launch records pre-start busy refusal without consuming and holds post-consumption missing response", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const makePr = (number: number) => ({
      repository: repo,
      number,
      title: `PR ${number}`,
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      head,
      base,
      baseBranch: "dev",
    });
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const source = {
      pullRequests: {
        open: () => Promise.resolve([makePr(20), makePr(21)]),
        read: (_r: string, n: number) => Promise.resolve(makePr(n)),
        baseTip: () => Promise.resolve(base),
      },
      inspect: (_r: string, n: number) =>
        Promise.resolve({
          pullRequest: makePr(n),
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: "",
            baseTip: base,
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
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
    const worker = {
      tool: "claude-code" as const,
      model: "claude-sonnet-5-5",
      effort: "high",
      ultracode: false,
    };

    // Case 1: Busy Claude reviewer -> pre-start refusal, 0 launches, unconsumed, held.
    let claudeStarts = 0;
    const h20 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 20,
        skill: "pr-review",
        worker,
        worktree: "/tmp/fixture-20",
        instructions: "Review independently.",
      },
      source,
      options,
    );
    await launchPrHandoff(run.runId, h20.key, h20.handoffId, h20.prompt, source, {
      director: options,
      claudeBusy: () => Promise.resolve(true),
      launchClaude: () => {
        claudeStarts++;
        return Promise.resolve({ evidence: {}, turn: "unknown" as const });
      },
    });
    assertEquals(claudeStarts, 0);
    let saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].status, "intended");
    assertEquals(saved.record.assignments[0].prAction?.launchConsumed, undefined);
    assertEquals(saved.record.assignments[0].handoffs[0].launchRefusal?.tool, "claude-code");
    assertEquals(saved.record.recoveryHolds, [h20.key.toLowerCase()]);
    // Refused handoff cannot be launched again.
    await assertRejects(() =>
      launchPrHandoff(run.runId, h20.key, h20.handoffId, h20.prompt, source, {
        director: options,
        claudeBusy: () => Promise.resolve(false),
        launchClaude: () => {
          claudeStarts++;
          return Promise.resolve({ evidence: {}, turn: "unknown" as const });
        },
      })
    );
    assertEquals(claudeStarts, 0);

    // Case 2: Interrupted / missing response after consumption -> consumed, uncertain, held, NO refusal.
    const h21 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 21,
        skill: "pr-review",
        worker,
        worktree: "/tmp/fixture-21",
        instructions: "Review independently.",
      },
      source,
      options,
    );
    await launchPrHandoff(run.runId, h21.key, h21.handoffId, h21.prompt, source, {
      director: options,
      claudeBusy: () => Promise.resolve(false),
      launchClaude: () => {
        claudeStarts++;
        return Promise.reject(new Error("stream dropped"));
      },
    });
    assertEquals(claudeStarts, 1);
    saved = await readRun(run.runId, options);
    assert("record" in saved);
    const a21 = saved.record.assignments.find((item) => item.number === 21)!;
    assertEquals(a21.status, "uncertain");
    assertEquals(a21.prAction?.launchConsumed, true);
    assertEquals(a21.handoffs[0].launchRefusal, undefined);
    assert(saved.record.recoveryHolds?.includes(h21.key.toLowerCase()));
  }));

Deno.test("Antigravity PR launch preserves durable wrapper refusal and holds post-consumption missing response", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const makePr = (number: number) => ({
      repository: repo,
      number,
      title: `PR ${number}`,
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      head,
      base,
      baseBranch: "dev",
    });
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const model = "gemini-4-neon-high";
    const source = {
      pullRequests: {
        open: () => Promise.resolve([makePr(30), makePr(31)]),
        read: (_r: string, n: number) => Promise.resolve(makePr(n)),
        baseTip: () => Promise.resolve(base),
      },
      inspect: (_r: string, n: number) =>
        Promise.resolve({
          pullRequest: makePr(n),
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: "",
            baseTip: base,
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: () =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model,
          skill: "pr-review" as const,
          action: "review" as const,
          reviewer: "Neon",
          reason: "Independent",
        }),
      checkout: () => Promise.resolve("c".repeat(64)),
      stopped: () => Promise.resolve(true),
    };
    const worker = { tool: "agy" as const, model, effort: "high" };

    // Case 1: Wrapper recorded refusal before start -> preserved as intended + launchRefusal + hold.
    const h30 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 30,
        skill: "pr-review",
        worker,
        worktree: "/tmp/fixture-30",
        instructions: "Review independently.",
      },
      source,
      options,
    );
    await launchPrHandoff(run.runId, h30.key, h30.handoffId, h30.prompt, source, {
      director: options,
      launchAgy: async () => {
        await recordPrLaunchRefusal(
          run.runId,
          h30.key,
          h30.handoffId,
          "agy",
          "An Antigravity process is already running",
          options,
        );
        return { evidence: { exitCode: 1 }, turn: "unknown" as const };
      },
    });
    let saved = await readRun(run.runId, options);
    assert("record" in saved);
    const a30 = saved.record.assignments.find((item) => item.number === 30)!;
    assertEquals(a30.status, "intended");
    assertEquals(a30.prAction?.launchConsumed, undefined);
    assertEquals(a30.handoffs[0].launchRefusal?.tool, "agy");
    assertEquals(saved.record.recoveryHolds, [h30.key.toLowerCase()]);

    // Case 2: Wrapper returned exit 1 WITHOUT recording a refusal -> uncertain + held, no launchRefusal.
    const h31 = await preparePrHandoff(
      run.runId,
      {
        repository: repo,
        number: 31,
        skill: "pr-review",
        worker,
        worktree: "/tmp/fixture-31",
        instructions: "Review independently.",
      },
      source,
      options,
    );
    await launchPrHandoff(run.runId, h31.key, h31.handoffId, h31.prompt, source, {
      director: options,
      launchAgy: () => Promise.resolve({ evidence: { exitCode: 1 }, turn: "unknown" as const }),
    });
    saved = await readRun(run.runId, options);
    assert("record" in saved);
    const a31 = saved.record.assignments.find((item) => item.number === 31)!;
    assertEquals(a31.status, "uncertain");
    assertEquals(a31.handoffs[0].launchRefusal, undefined);
    assert(saved.record.recoveryHolds?.includes(h31.key.toLowerCase()));
  }));

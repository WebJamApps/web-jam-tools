import { readDirectorInvocation } from "../src/director/invocation.ts";
import { replay, replayRepair } from "./support/director_delivery_fixture.ts";
import { approval, checkIn, offer } from "./fixtures/agent_messages.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { assertCallerLoss } from "./support/director_caller_loss.ts";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  launchPrHandoff,
  preparePrHandoff,
  type PrHandoffSource,
  verifyPrRepairTarget,
} from "../src/director/pr_handoff.ts";
import {
  claimContinuation,
  type DirectorOptions,
  recordPrLaunchRefusal,
  recordQuestion,
  settleUnusedLaunch,
  startRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { activeAssignment, takeOver } from "../src/director/record.ts";
import { invocationDigest } from "../src/director/invocation.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
import {
  locksHeld,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import {
  type CodexExecTurn,
  readCodexExecSession,
  runCodexExecTurn,
} from "../src/director/codex_exec.ts";
import { directorCommand } from "../scripts/director.ts";
import {
  type DirectorBoundRepairTarget,
  resolveTargetCli,
} from "../scripts/resolve-fix-pr-target.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { observeExternalContinuation } from "../src/director/external_continue.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { ORDERED_REPO, orderedQueueSource, reviewTarget } from "./support/ordered_queue_fixture.ts";

Deno.test("ordered queue skips a pending decision and hands off the oldest eligible PR", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools oldest first");
    let options = fixture.options(SESSION_A);
    const repo = ORDERED_REPO;
    const { source } = orderedQueueSource();
    const run = await startRun({
      kind: "prs",
      repository: repo,
      goal: "PRs",
      order: "oldest-first",
    }, options);
    await refreshReviewQueue(run.runId, source, undefined, options);
    await fixture.session(SESSION_B);
    await fixture.invocation(SESSION_B, `resume ${run.runId}`);
    options = fixture.options(SESSION_B);
    await directorCommand(["resume", run.runId], {
      director: options,
      queueSource: source,
      recoveryInspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
    });
    const resumed = await readRun(run.runId, options);
    assert("record" in resumed);
    assertEquals(resumed.record.scope.kind === "prs" && resumed.record.scope.order, "oldest-first");
    resumed.record.recoveryHolds = [`pr:${repo}#1`];
    await saveRecord(resumed.record, options);
    const held = await refreshReviewQueue(run.runId, source, undefined, options);
    assertEquals(held.items[0].action, "blocked");
    assertStringIncludes(held.items[0].reason, "reconciliation");
    const afterHold = await readRun(run.runId, options);
    assert("record" in afterHold);
    afterHold.record.recoveryHolds = [];
    await saveRecord(afterHold.record, options);
    await recordQuestion(run.runId, {
      id: "hold-first",
      text: "Hold this PR?",
      from: `codex ${SESSION_A}`,
      holds: "pull-request",
      pullRequest: { repository: repo, number: 1 },
      askedAt: new Date().toISOString(),
    }, options);
    const queue = await refreshReviewQueue(run.runId, source, undefined, options);
    assertEquals(queue.items.map((item) => item.number), [1, 2, 3]);
    assertEquals(queue.items[0].action, "blocked");
    const target = reviewTarget(3);
    await assertRejects(
      () => preparePrHandoff(run.runId, target, source, options),
      Error,
      "oldest eligible",
    );
    const handoff = await preparePrHandoff(run.runId, { ...target, number: 2 }, source, options);
    assertEquals(handoff.key, `pr:${repo}#2`);
  }));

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
      headBranch: "feature",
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
    // This coordinator may have spawned its worker already, so no refusal gives the claim up.
    const changed = { ...source, checkout: () => Promise.resolve("9".repeat(64)) };
    await assertRejects(
      () =>
        launchPrHandoff(run.runId, handoff.key, handoff.handoffId, handoff.prompt, changed, {
          director: options,
        }),
      Error,
      "native agent tool",
    );
    // Neither does a command that owns the run in a later generation.
    const later = { ...target.worker, generation: 2 };
    await settleUnusedLaunch(run.runId, handoff.key, handoff.handoffId, later, options);
    assertEquals(await readRun(run.runId, options), saved);
    await assertRejects(() => preparePrHandoff(run.runId, target, source, options));
  }));

Deno.test("Claude PR handoff rechecks a changed head and launches only once", () =>
  claudeReview(false));
Deno.test("Claude PR handoff saves the permission notice and usage rejection together", () =>
  claudeReview(true));
function claudeReview(interrupted: boolean) {
  return withDirectorFixture(async (fixture) => {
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
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    let currentHead = head, currentBranch: string | undefined = "feature", calls = 0;
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const source = {
      pullRequests: {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      },
      inspect: () =>
        Promise.resolve({
          pullRequest: { ...pr, head: currentHead, headBranch: currentBranch },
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
          model: "claude-sonnet-5-6",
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
        model: "claude-sonnet-5-6",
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
        turn: interrupted ? "blocked" as const : "finished" as const,
        ...(interrupted ? { quota: { window: "five_hour" }, permissionBlocked: true } : {}),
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
    for (currentBranch of ["renamed", "feature..bad", undefined]) {
      await assertRejects(
        () =>
          launchPrHandoff(run.runId, handoff.key, handoff.handoffId, handoff.prompt, source, {
            director: options,
            launchClaude: launch,
          }),
        Error,
        "changed",
      );
      assertEquals(calls, 0);
      // Nor can such an answer prepare a handoff.
      if (currentBranch !== "renamed") {
        await assertRejects(
          () => preparePrHandoff(run.runId, target, source, options),
          Error,
          "source branch",
        );
      }
    }
    currentBranch = "feature";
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
    if (interrupted) {
      const saved = await readRun(run.runId, options);
      assert("record" in saved);
      assertEquals(saved.record.usageLimits?.map((l) => l.window), ["five_hour"]);
      assertEquals(saved.record.assignments[0].handoffs[0].notices?.length, 1);
    }
    await assertRejects(() =>
      launchPrHandoff(run.runId, handoff.key, handoff.handoffId, handoff.prompt, source, {
        director: options,
        launchClaude: launch,
      })
    );
  });
}

Deno.test("Claude PR launch records pre-start busy refusal without consuming and holds post-consumption missing response", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "claude-code": [0.9] }),
      allowanceMinimums: { "claude-code": 0.1 },
    });
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const makePr = (number: number) => ({
      repository: repo,
      number,
      title: `PR ${number}`,
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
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
          model: "claude-sonnet-5-6",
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
      model: "claude-sonnet-5-6",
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
    const options = fixture.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ "agy-gemini": [0.9] }),
      allowanceMinimums: { "agy-gemini": 0.1 },
    });
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const makePr = (number: number) => ({
      repository: repo,
      number,
      title: `PR ${number}`,
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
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
async function gitCmd(cwd: string, args: string[]): Promise<string> {
  const result = await new Deno.Command("git", {
    args,
    cwd,
    env: {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(result.stderr)}`);
  }
  return new TextDecoder().decode(result.stdout).trim();
}

async function createRepairCheckoutFixture(root: string, repo: string, prNumber: number): Promise<{
  origin: string;
  worktree: string;
  baseSha: string;
  headSha: string;
  digest: string;
}> {
  const origin = join(root, `origin-${prNumber}.git`);
  const seed = join(root, `seed-${prNumber}`);
  const worktree = join(root, `fix-pr-${prNumber}`);
  await Deno.mkdir(origin, { recursive: true });
  await gitCmd(origin, ["init", "--bare", "--initial-branch=dev"]);
  await Deno.mkdir(seed, { recursive: true });
  await gitCmd(seed, ["init", "--initial-branch=dev"]);
  await Deno.writeTextFile(join(seed, "base.txt"), "base\n");
  await gitCmd(seed, ["add", "base.txt"]);
  await gitCmd(seed, ["commit", "-m", "base"]);
  const baseSha = await gitCmd(seed, ["rev-parse", "HEAD"]);
  await gitCmd(seed, ["remote", "add", "origin", origin]);
  await gitCmd(seed, ["push", "origin", "dev"]);
  await gitCmd(seed, ["checkout", "-b", `feature-${prNumber}`]);
  await Deno.writeTextFile(join(seed, "pr.txt"), `pr ${prNumber}\n`);
  await gitCmd(seed, ["add", "pr.txt"]);
  await gitCmd(seed, ["commit", "-m", `pr ${prNumber}`]);
  const headSha = await gitCmd(seed, ["rev-parse", "HEAD"]);
  await gitCmd(seed, ["push", "origin", `feature-${prNumber}`]);
  await gitCmd(root, ["clone", origin, worktree]);
  await gitCmd(worktree, ["checkout", "-b", `fix-pr/${prNumber}`, `origin/feature-${prNumber}`]);
  await gitCmd(worktree, [
    "remote",
    "set-url",
    "--push",
    "origin",
    `git@github.com:${repo}.git`,
  ]);
  const digest = await worktreeFingerprint(worktree);
  return { origin, worktree, baseSha, headSha, digest };
}

for (const surface of ["codex", "claude-code", "agy"] as const) {
  Deno.test(`initial repair handoff verifies target via director:resolve-repair before edits on ${surface}`, () =>
    withDirectorFixture(async (fixture) => {
      await fixture.session(SESSION_A);
      await fixture.invocation(SESSION_A, "prs web-jam-tools");
      const repo = "WebJamApps/web-jam-tools";
      const prNumber = surface === "codex" ? 21 : surface === "claude-code" ? 22 : 23;
      const { origin, worktree, baseSha, headSha, digest } = await createRepairCheckoutFixture(
        fixture.root,
        repo,
        prNumber,
      );
      const agyRecordPath = join(fixture.root, "agy-hooks.jsonl");
      const baseOptions = fixture.options(SESSION_A);
      const options = {
        ...baseOptions,
        env: (name: string) =>
          name === "AGY_HOOK_RECORD_PATH" ? agyRecordPath : baseOptions.env?.(name),
        readRoster: () =>
          Promise.resolve([
            "GPT-6.3 Astra",
            "GPT-6.1 Terra",
            "Claude Opus",
            "Gemini Hydrogen",
          ]),
      };
      const pr = {
        repository: repo,
        number: prNumber,
        title: `Repair ${surface}`,
        state: "open" as const,
        draft: false,
        owner: "author",
        headRepository: repo,
        headBranch: `feature-${prNumber}`,
        head: headSha,
        base: baseSha,
        baseBranch: "dev",
      };
      const workerSpec = surface === "codex"
        ? { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" }
        : surface === "claude-code"
        ? {
          tool: "claude-code" as const,
          model: "claude-opus-5-6",
          effort: "high",
          ultracode: false,
        }
        : { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PR repairs" }, options);
      const source = {
        pullRequests: {
          open: () => Promise.resolve([pr]),
          read: () => Promise.resolve(pr),
          baseTip: () => Promise.resolve(baseSha),
        },
        inspect: () =>
          Promise.resolve({
            pullRequest: pr,
            currentBaseTip: baseSha,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: { head: headSha, baseTip: baseSha, state: "behind" as const },
            version: { head: headSha, baseTip: baseSha, state: "not-applicable" as const },
            review: {
              findings: { reviews: [], comments: [] },
              head: headSha,
              reviewedHead: headSha,
              baseTip: baseSha,
              reviewedBaseTip: baseSha,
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
            model: workerSpec.model,
            skill: "fix-pr" as const,
            action: "repair-base" as const,
            reviewer: "Astra",
            reason: "Rebase behind dev",
          }),
        checkout: () => Promise.resolve(digest),
        stopped: () => Promise.resolve(true),
      };

      const prepareArgs = [
        "prepare-pr",
        run.runId,
        repo,
        String(prNumber),
        "fix-pr",
        workerSpec.tool,
        workerSpec.model,
        workerSpec.effort,
        worktree,
        "Rebase onto dev.",
        ...(surface === "claude-code" ? ["off"] : []),
      ];
      const prepared = await directorCommand(prepareArgs, {
        director: options,
        prHandoffSource: source,
      }) as { key: string; handoffId: string; taskName: string; prompt: string };

      // Initial handoff prompt must include PR, reserved checkout, run, assignment, handoff, and wait rule.
      assertStringIncludes(prepared.prompt, `${repo}#${prNumber}`);
      assertStringIncludes(prepared.prompt, worktree);
      assertStringIncludes(prepared.prompt, run.runId);
      assertStringIncludes(prepared.prompt, prepared.key);
      assertStringIncludes(prepared.prompt, prepared.handoffId);
      assertStringIncludes(prepared.prompt, "director:resolve-repair");

      const ghState = {
        code: 0,
        body: {
          number: prNumber,
          state: "OPEN",
          headRefName: `feature-${prNumber}`,
          headRefOid: headSha,
          baseRefName: "dev",
          baseRefOid: baseSha,
          headRepository: { nameWithOwner: repo },
          isCrossRepository: false,
        },
      };
      const resolveDeps = {
        runGh: () =>
          Promise.resolve({
            code: ghState.code,
            stdout: ghState.code === 0 ? JSON.stringify(ghState.body) : "",
          }),
      };

      // Track which worker received the target and whether any edit started.
      const receivedBy: string[] = [];
      const editsStarted: string[] = [];

      // Step 1: Worker arrives BEFORE observation -> resolve-repair and deliver-repair-target MUST refuse; zero edits start.
      await assertRejects(() =>
        directorCommand(["resolve-repair", run.runId, prepared.key, prepared.handoffId], {
          director: options,
          resolveRepairDeps: resolveDeps,
        })
      );
      await assertRejects(() =>
        directorCommand(["deliver-repair-target", run.runId, prepared.key, prepared.handoffId], {
          director: options,
          resolveRepairDeps: resolveDeps,
          toolCapacity: () => Promise.resolve("available"),
          launch: () => {
            editsStarted.push("unexpected-claude");
            throw new Error("must not start edit before observation");
          },
          continueAgy: () => {
            editsStarted.push("unexpected-agy");
            throw new Error("must not start edit before observation");
          },
        })
      );
      assertEquals(receivedBy, []);
      assertEquals(editsStarted, []);

      // Step 2: Observe the worker on its surface.
      const workerSession = surface === "codex"
        ? SESSION_B
        : surface === "claude-code"
        ? "claude-repair-session-22"
        : "agy-repair-conv-23";
      let verifiedWhileStarted = false;

      if (surface === "codex") {
        const childPath = `/root/${prepared.taskName}`;
        await fixture.session(SESSION_B, {
          model: "gpt-6.1-terra",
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
            payload: { model: "gpt-6.1-terra", effort: "high" },
          }) + "\n",
          { append: true },
        );
        await Deno.writeTextFile(
          fixture.sessionPath(SESSION_A),
          [
            {
              type: "response_item",
              payload: {
                type: "function_call",
                namespace: "collaboration",
                name: "spawn_agent",
                call_id: "spawn-fix-21",
                arguments: JSON.stringify({ task_name: prepared.taskName, message: "[opaque]" }),
              },
            },
            {
              type: "response_item",
              payload: {
                type: "function_call_output",
                call_id: "spawn-fix-21",
                output: JSON.stringify({ task_name: childPath }),
              },
            },
          ].map((row) => JSON.stringify(row)).join("\n") + "\n",
          { append: true },
        );
        await directorCommand(
          ["observe-codex", run.runId, prepared.key, prepared.handoffId, SESSION_B],
          { director: options },
        );
      } else if (surface === "claude-code") {
        const projectDir = join(fixture.root, "home", ".claude", "projects", "fixture");
        await Deno.mkdir(projectDir, { recursive: true });
        await Deno.writeTextFile(
          join(projectDir, `${workerSession}.jsonl`),
          [
            JSON.stringify({
              type: "user",
              sessionId: workerSession,
              message: { role: "user", content: prepared.prompt },
            }),
            JSON.stringify({
              type: "assistant",
              sessionId: workerSession,
              effort: "high",
              perTurnEffort: "high",
              message: { role: "assistant", model: "claude-opus-5-6" },
            }),
          ].join("\n") + "\n",
        );
        await directorCommand(
          ["launch-pr", run.runId, prepared.key, prepared.handoffId, prepared.prompt],
          {
            director: options,
            prHandoffSource: source,
            launch: async (turn) => {
              // Before onStart -> director:resolve-repair refuses.
              const pre = await resolveTargetCli([
                "--director-run",
                run.runId,
                "--assignment",
                prepared.key,
                "--handoff",
                prepared.handoffId,
                "--target",
                `${repo}#${prNumber}`,
                "--repo-dir",
                worktree,
              ], { ...resolveDeps, directorOptions: options });
              assertEquals(pre.ok, false);
              await turn.onStart?.({ sessionRef: workerSession, model: "claude-opus-5-6" });
              // After onStart -> director:resolve-repair succeeds even while arrival turn is active.
              const live = await resolveTargetCli([
                "--director-run",
                run.runId,
                "--assignment",
                prepared.key,
                "--handoff",
                prepared.handoffId,
                "--target",
                `${repo}#${prNumber}`,
                "--repo-dir",
                worktree,
              ], { ...resolveDeps, directorOptions: options });
              assert(live.ok, live.ok ? "" : live.reason);
              verifiedWhileStarted = true;
              return {
                evidence: {
                  reportedModel: "claude-opus-5-6",
                  sessionRef: workerSession,
                  observedEffort: "high",
                  observedUltracode: "unknown" as const,
                },
                turn: "finished" as const,
              };
            },
          },
        );
        assertEquals(verifiedWhileStarted, true);
      } else {
        const transcriptPath = join(fixture.root, "agy-transcript.jsonl");
        await Deno.writeTextFile(transcriptPath, "{}\n");
        await Deno.writeTextFile(
          agyRecordPath,
          JSON.stringify({
            conversationId: workerSession,
            modelName: "Gemini 4 Hydrogen (High)",
            transcriptPath,
          }) + "\n",
        );
        await directorCommand(
          ["launch-pr", run.runId, prepared.key, prepared.handoffId, prepared.prompt],
          {
            director: options,
            prHandoffSource: source,
            launchPrAgy: async (input) => {
              // Simulate wrapper consuming the one-use handoff before starting agy.
              const savedBefore = await readRun(run.runId, options);
              assert("record" in savedBefore);
              savedBefore.record.assignments[0].prAction!.launchConsumed = true;
              await saveRecord(savedBefore.record, options);
              const pre = await resolveTargetCli([
                "--director-run",
                run.runId,
                "--assignment",
                prepared.key,
                "--handoff",
                prepared.handoffId,
                "--target",
                `${repo}#${prNumber}`,
                "--repo-dir",
                worktree,
              ], { ...resolveDeps, directorOptions: options });
              assertEquals(pre.ok, false);
              await input.onStart?.({
                sessionRef: workerSession,
                model: "Gemini 4 Hydrogen (High)",
                cwd: worktree,
              });
              const live = await resolveTargetCli([
                "--director-run",
                run.runId,
                "--assignment",
                prepared.key,
                "--handoff",
                prepared.handoffId,
                "--target",
                `${repo}#${prNumber}`,
                "--repo-dir",
                worktree,
              ], { ...resolveDeps, directorOptions: options });
              assert(live.ok, live.ok ? "" : live.reason);
              verifiedWhileStarted = true;
              return {
                evidence: {
                  reportedModel: "Gemini 4 Hydrogen (High)",
                  sessionRef: workerSession,
                  observedEffort: "high",
                  observedUltracode: "unknown" as const,
                },
                worktree,
                turn: "finished" as const,
              };
            },
          },
        );
        assertEquals(verifiedWhileStarted, true);
      }

      // Step 3: Denied (wrong handoff, unreadable GitHub) -> refused, zero edits started.
      await assertRejects(() =>
        directorCommand(["deliver-repair-target", run.runId, prepared.key, "wrong-handoff"], {
          director: options,
          resolveRepairDeps: resolveDeps,
          toolCapacity: () => Promise.resolve("available"),
          isIdle: () => Promise.resolve(true),
          isAgyIdle: () => Promise.resolve(true),
          launch: () => {
            editsStarted.push("should-not-run");
            throw new Error("must not run on wrong handoff");
          },
          continueAgy: () => {
            editsStarted.push("should-not-run");
            throw new Error("must not run on wrong handoff");
          },
        })
      );
      ghState.code = 1;
      await assertRejects(() =>
        directorCommand(["deliver-repair-target", run.runId, prepared.key, prepared.handoffId], {
          director: options,
          resolveRepairDeps: resolveDeps,
          toolCapacity: () => Promise.resolve("available"),
          isIdle: () => Promise.resolve(true),
          isAgyIdle: () => Promise.resolve(true),
          launch: () => {
            editsStarted.push("should-not-run-unreadable");
            throw new Error("must not run on unreadable gh");
          },
          continueAgy: () => {
            editsStarted.push("should-not-run-unreadable");
            throw new Error("must not run on unreadable gh");
          },
        })
      );
      ghState.code = 0;
      assertEquals(receivedBy, []);
      assertEquals(editsStarted, []);

      if (surface !== "codex") {
        await assertRejects(
          () =>
            directorCommand(
              [
                surface === "agy" ? "resume-agy" : "resume-claude",
                run.runId,
                prepared.key,
                "Verified target",
              ],
              { director: options, toolCapacity: () => Promise.resolve("available") },
            ),
          Error,
          "verified repair target is required",
        );
        const current = await verifyPrRepairTarget(run.runId, prepared.key, prepared.handoffId, {
          director: options,
          resolveDeps,
        });
        if (surface === "claude-code" && Deno.build.os === "linux") {
          await assertCallerLoss(fixture, run.runId, { kind: "repair", target: current.target });
        }
        await assertRejects(
          () =>
            claimContinuation(run.runId, prepared.key, options, {
              ...current.verifiedTarget,
              workerSession: "stale-session",
            }),
          Error,
          "verified repair target is required",
        );
        assertEquals(editsStarted, []);
      }

      if (surface === "codex") {
        await Deno.writeTextFile(join(worktree, "pr.txt"), "unauthorized edit\n");
        assertEquals(await gitCmd(worktree, ["rev-parse", "HEAD"]), headSha);
        for (const command of ["resolve-repair", "deliver-repair-target"]) {
          await assertRejects(
            () =>
              directorCommand(
                [command, run.runId, prepared.key, prepared.handoffId],
                { director: options, resolveRepairDeps: resolveDeps },
              ),
            Error,
            "checkout changed",
          );
        }
        assertEquals(receivedBy, []);
        assertEquals(editsStarted, []);
        await Deno.writeTextFile(join(worktree, "pr.txt"), `pr ${prNumber}\n`);
      }

      if (surface === "codex") {
        // The worker's session names another parent, another task of the same parent or a deeper level,
        // so nothing shows that this session started it.
        const path = fixture.sessionPath(workerSession), text = await Deno.readTextFile(path);
        /** A saved target would keep the worker from ever getting the whole first instruction. */
        const savedTarget = async () => {
          const saved = await readRun(run.runId, options);
          assert("record" in saved);
          return activeAssignment(saved.record, prepared.key)!.handoffs.at(-1)!.verifiedTarget;
        };
        const deliver = (director: DirectorOptions = options) =>
          directorCommand(
            ["deliver-repair-target", run.runId, prepared.key, prepared.handoffId],
            { director, resolveRepairDeps: resolveDeps },
          );
        for (
          const [from, to] of [
            [SESSION_A, SESSION_C],
            [prepared.taskName, "another_task"],
            ['"agent_path"', '"depth":2,"agent_path"'],
          ]
        ) {
          const changed = text.replaceAll(from, to);
          assert(changed !== text);
          await Deno.writeTextFile(path, changed);
          await assertRejects(
            deliver,
            Error,
            "Only the Codex session that started this native worker",
          );
          assertEquals(await savedTarget(), undefined);
        }
        await Deno.writeTextFile(path, text);
        // Another session is observed while the target of the first one is resolved.
        await fixture.session(SESSION_C, { model: "gpt-6.1-terra" });
        const other = text.replaceAll(workerSession, SESSION_C);
        const observe = async (sessionRef: string) => {
          const saved = await readRun(run.runId, options);
          assert("record" in saved);
          const [{ worker, handoffs }] = saved.record.assignments;
          worker.sessionRef = handoffs.at(-1)!.outcome!.sessionRef = sessionRef;
          await saveRecord(saved.record, options);
        };
        await Deno.writeTextFile(fixture.sessionPath(SESSION_C), other);
        let reads = 0;
        const between: DirectorOptions = {
          ...options,
          readInvocation: async (...given) => {
            if (++reads === 2) await observe(SESSION_C);
            return await readDirectorInvocation(...given);
          },
        };
        await assertRejects(() => deliver(between), Error, "changed during verification");
        assertEquals([reads, await savedTarget()], [2, undefined]);
        // It is the one that is observed from the start, and another parent started it.
        await Deno.writeTextFile(
          fixture.sessionPath(SESSION_C),
          other.replaceAll(SESSION_A, SESSION_B),
        );
        for (const command of ["resolve-repair", "deliver-repair-target"]) {
          await assertRejects(
            () =>
              directorCommand([command, run.runId, prepared.key, prepared.handoffId], {
                director: options,
                resolveRepairDeps: resolveDeps,
              }),
            Error,
            "Only the Codex session that started this native worker",
          );
          assertEquals(await savedTarget(), undefined);
        }
        await observe(workerSession);
      }

      // Step 4: Permitted delivery -> target is bound in run record and returned ONLY to the observed worker before edits.
      const delivered = await directorCommand(
        ["deliver-repair-target", run.runId, prepared.key, prepared.handoffId],
        {
          director: options,
          resolveRepairDeps: resolveDeps,
          toolCapacity: () => Promise.resolve("available"),
          isIdle: () => Promise.resolve(true),
          isAgyIdle: () => Promise.resolve(true),
          verifyAgySession: (session, model) =>
            Promise.resolve(session === workerSession && model === workerSpec.model),
          launch: (turn) => {
            assertEquals(turn.sessionRef, workerSession);
            assertEquals(turn.cwd, worktree);
            assertStringIncludes(turn.prompt, `"workerSession":"${workerSession}"`);
            assertStringIncludes(turn.prompt, `"head":"${headSha}"`);
            receivedBy.push(turn.sessionRef!);
            editsStarted.push(turn.sessionRef!);
            return Promise.resolve({
              evidence: {
                reportedModel: "claude-opus-5-6",
                sessionRef: workerSession,
                observedEffort: "high",
                observedUltracode: "unknown" as const,
              },
              turn: "finished" as const,
            });
          },
          continueAgy: (input) => {
            assertEquals(input.session, workerSession);
            assertEquals(input.cwd, worktree);
            assertStringIncludes(input.prompt, `"workerSession":"${workerSession}"`);
            assertStringIncludes(input.prompt, `"head":"${headSha}"`);
            receivedBy.push(input.session);
            editsStarted.push(input.session);
            return Promise.resolve({
              evidence: {
                reportedModel: "Gemini 4 Hydrogen (High)",
                sessionRef: workerSession,
                observedEffort: "high",
                observedUltracode: "unknown" as const,
              },
              worktree,
              turn: "finished" as const,
            });
          },
        },
      ) as {
        delivered: boolean;
        mode: string;
        target: DirectorBoundRepairTarget;
        workerSession: string;
        deliveryPrompt: string;
      };

      assertEquals(delivered.workerSession, workerSession);
      assertEquals(delivered.target.number, prNumber);
      assertEquals(delivered.target.director.runId, run.runId);
      assertEquals(delivered.target.director.coordinatorGeneration, 1);
      assertEquals(delivered.target.director.handoffId, prepared.handoffId);
      assertEquals(delivered.target.director.head, headSha);
      assertEquals(delivered.target.director.baseTip, baseSha);
      if (surface === "codex") {
        assertEquals(delivered.mode, "native");
        assertEquals(delivered.delivered, false);
        // Simulate coordinator handing deliveryPrompt to the verified Codex worker session.
        receivedBy.push(delivered.workerSession);
        editsStarted.push(delivered.workerSession);
      } else {
        assertEquals(delivered.delivered, true);
        assertEquals(delivered.mode, surface);
      }
      assertEquals(receivedBy, [workerSession]);
      assertEquals(editsStarted, [workerSession]);

      // Verify the run record durably bound the verifiedTarget onto this handoff.
      const saved = await readRun(run.runId, options);
      assert("record" in saved);
      const savedAssignment = activeAssignment(saved.record, prepared.key);
      assertEquals(savedAssignment?.handoffs[0].verifiedTarget?.workerSession, workerSession);
      assertEquals(savedAssignment?.handoffs[0].verifiedTarget?.head, headSha);
      assertEquals(savedAssignment?.handoffs[0].verifiedTarget?.coordinatorGeneration, 1);

      // Step 5: Moved remote branch + stale coordinator generation refuse any subsequent resolve-repair.
      const pusher = join(fixture.root, `pusher-${prNumber}`);
      await gitCmd(fixture.root, ["clone", origin, pusher]);
      await gitCmd(pusher, ["checkout", `feature-${prNumber}`]);
      await Deno.writeTextFile(join(pusher, "pr.txt"), "moved remotely\n");
      await gitCmd(pusher, ["add", "pr.txt"]);
      await gitCmd(pusher, ["commit", "-m", "move remote"]);
      await gitCmd(pusher, ["push", "origin", `feature-${prNumber}`]);
      await assertRejects(() =>
        directorCommand(["resolve-repair", run.runId, prepared.key, prepared.handoffId], {
          director: options,
          resolveRepairDeps: resolveDeps,
        })
      );

      // Stale coordinator after takeover also refuses.
      const takenOver = takeOver(
        saved.record,
        {
          sessionId: SESSION_B,
          author: "Codex — GPT-6.3 Astra",
          invocation: {
            messageId: "msg-takeover",
            timestamp: "2026-12-20T01:00:00Z",
            digest: await invocationDigest("$director resume"),
          },
        },
        "2026-12-20T01:00:00Z",
      );
      await saveRecord(takenOver, options);
      await assertRejects(() =>
        directorCommand(["resolve-repair", run.runId, prepared.key, prepared.handoffId], {
          director: options,
          resolveRepairDeps: resolveDeps,
        })
      );
    }));
}

const QUESTION = { allowance: "codex" as const, text: "Is Codex available?" };

const codexRepairDelivery = (
  deliveryMode: "finished" | "failed" | "missing" | "unverified" | "interrupted",
) =>
() =>
  withDirectorFixture(async (fixture) => {
    const repo = "WebJamApps/web-jam-tools", number = 24;
    const { worktree, baseSha, headSha, digest } = await createRepairCheckoutFixture(
      fixture.root,
      repo,
      number,
    );
    const cli = await CodexCli.install(fixture), claude = new ClaudeSession(fixture, SESSION_A);
    await claude.start("prs web-jam-tools");
    const director = claude.options({
      env: cli.env(SESSION_A, claude.env()),
      readRoster: () => Promise.resolve(["Claude Opus", "GPT-6.3 Astra", "GPT-6.1 Terra"]),
      readAllowanceBalances: () => {
        atRead();
        return Promise.resolve({ codex: [0.9] });
      },
      beforeRename: () => Promise.resolve(atSave()),
      allowanceMinimums: { codex: 0.1 },
    });
    let atRead = () => {}, atSave = () => {};
    const pr = {
      repository: repo,
      number,
      title: "Repair",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: `feature-${number}`,
      head: headSha,
      base: baseSha,
      baseBranch: "dev",
    };
    const refs = { head: headSha, baseTip: baseSha };
    let found = digest, shown = pr, contributors = ["Sonnet"], eligible = true;
    /** Which of the selections may save a question in the run. */
    const selections: boolean[] = [];
    const worker = { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" };
    const source = {
      pullRequests: {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(baseSha),
      },
      inspect: () =>
        Promise.resolve({
          pullRequest: shown,
          currentBaseTip: baseSha,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { ...refs, state: "behind" as const },
          version: { ...refs, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            ...refs,
            reviewedHead: headSha,
            reviewedBaseTip: baseSha,
            reviewer: "Codex — GPT-6.3 Astra",
            independent: true,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: (...[, , , , , readOnly = false]: Parameters<PrHandoffSource["select"]>) => {
        selections.push(!readOnly);
        return Promise.resolve({
          eligible,
          workerSettingsVerified: true,
          contributors,
          model: worker.model,
          skill: "fix-pr" as const,
          action: "repair-base" as const,
          reviewer: "Astra",
          reason: eligible ? "Behind dev" : "The Codex allowance is unknown",
          ...(readOnly && !eligible ? { question: QUESTION } : {}),
        });
      },
      checkout: () => Promise.resolve(found),
      stopped: () => Promise.resolve(true),
    };
    const { runId } = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    const prepare = () =>
      preparePrHandoff(
        runId,
        {
          repository: repo,
          number,
          skill: "fix-pr",
          worker,
          worktree,
          instructions: "Rebase onto dev.",
        },
        source,
        director,
      );
    let { key, handoffId, prompt } = await prepare();
    /** The pull request that GitHub and the remote show, from the given read on. */
    let views = 0, movedFrom = Infinity, held: boolean[] = [];
    let atView = () => Promise.resolve(),
      atLaunch = () => Promise.resolve(),
      finalDelivery = false;
    const liveHead = () => views >= movedFrom ? "9".repeat(40) : headSha;
    const options = {
      director,
      prHandoffSource: source,
      toolCapacity: () => Promise.resolve("available" as const),
      launchCodex: async (turn: CodexExecTurn) => {
        await atLaunch();
        if (finalDelivery) {
          const saved = await readRun(runId, director);
          assert("record" in saved);
          assert(activeAssignment(saved.record, key)?.continuation?.external);
          if (deliveryMode === "missing") {
            return { evidence: { notStarted: true }, turn: "failed" as const };
          }
        }
        const result = await runCodexExecTurn({
          ...turn,
          authorize: (start) =>
            turn.authorize!(() => {
              held = locksHeld(runId, director);
              start();
            }),
        }, director.env);
        if (finalDelivery && deliveryMode === "interrupted") {
          throw new Error("response lost");
        }
        return result;
      },
      resolveRepairDeps: {
        remoteRef: (_path: string, ref: string) =>
          Promise.resolve(ref === "refs/heads/dev" ? baseSha : liveHead()),
        runGh: async () => {
          if (++views === 1) await atView();
          return await Promise.resolve({
            code: 0,
            stdout: JSON.stringify({
              number,
              state: "OPEN",
              headRefName: pr.headBranch,
              headRefOid: liveHead(),
              baseRefName: "dev",
              baseRefOid: baseSha,
              headRepository: { nameWithOwner: repo },
              isCrossRepository: false,
            }),
          });
        },
      },
    };
    const deliver = () =>
      directorCommand(["deliver-repair-target", runId, key, handoffId], options);
    const launch = () => directorCommand(["launch-pr", runId, key, handoffId, prompt], options);
    await assertRejects(deliver);
    // Each of these ends the preparation unused, and the repair can be prepared again.
    let saves = 0;
    const changes: [() => void, string][] = [
      [() => found = "9".repeat(64), "checkout or worker selection changed"],
      [
        () => atLaunch = () => Promise.resolve(void (found = "9".repeat(64))),
        "checkout or worker",
      ],
      // The branch moves while the balances are read, and the checkout changes during the save.
      [() => atRead = () => shown = { ...pr, head: "9".repeat(40) }, "The PR, findings"],
      // The same commit can come from another repository, or gain a contributor.
      [() => atRead = () => shown = { ...pr, headRepository: "other/fork" }, "The PR, findings"],
      [() => atRead = () => contributors = ["Sonnet", "Luna"], "The PR, findings"],
      // The selection under the locks cannot save its question, so that is saved after them.
      [() => atRead = () => eligible = false, "changed: The Codex allowance is unknown"],
      [
        () => {
          atRead = () => eligible = false;
          atSave = () => {
            if (!eligible && ++saves === 2) throw new Error("disk full");
          };
        },
        "changed: The Codex allowance is unknown. Its question about the codex allowance could not be " +
        "saved",
      ],
      [() => atSave = () => found = "9".repeat(64), "PR checkout changed"],
    ];
    for (const [change, reason] of changes) {
      change();
      selections.length = 0;
      await assertRejects(launch, Error, reason);
      assertEquals(await cli.calls(), []);
      if (!eligible) {
        assertEquals(selections, [true, false]);
        const saved = await readRun(runId, director);
        assert("record" in saved);
        const asked = saved.record.pendingQuestions.map(({ text }) => text);
        assertEquals(asked, saves ? [] : [QUESTION.text]);
        saved.record.pendingQuestions = [];
        [atRead, atSave] = [() => {}, () => {}];
        await saveRecord(saved.record, director);
      }
      [atRead, atSave, atLaunch] = [() => {}, () => {}, () => Promise.resolve()];
      [found, shown, contributors, eligible] = [digest, pr, ["Sonnet"], true];
      ({ key, handoffId, prompt } = await prepare());
    }
    const launched = await launch() as { turn: string; evidence: { sessionRef: string } };
    assertEquals([launched.turn, held], ["finished", [true, true]]);
    const { sessionRef } = launched.evidence;
    await assertRejects(launch, Error, "unavailable");
    // Someone pushes after the target was verified, while the continuation is being prepared.
    [views, movedFrom] = [0, 3];
    await assertRejects(deliver, Error, "moved before delivery");
    assertEquals([views, (await cli.calls()).length], [3, 1]);
    // Clear verifiedTarget from the earlier movedFrom trial so we prove neither resolve nor deliver saves one.
    const beforeUnverified = await readRun(runId, director);
    assert("record" in beforeUnverified);
    delete activeAssignment(beforeUnverified.record, key)!.handoffs[0].verifiedTarget;
    await saveRecord(beforeUnverified.record, director);
    // Another turn runs in the worker's session while the target is still being resolved.
    [views, movedFrom] = [0, Infinity];
    atView = async () => {
      const other = { cwd: worktree, prompt: "Someone else's turn", sessionRef };
      await runCodexExecTurn(
        { ...other, model: worker.model, effort: worker.effort },
        director.env,
      );
    };
    const { path, text: before } = await readCodexExecSession(sessionRef, director.env);
    await assertRejects(deliver, Error, "a turn that Director did not verify");
    assertEquals((await cli.calls()).length, 2);
    const afterUnverified = await readRun(runId, director);
    assert("record" in afterUnverified);
    assertEquals(
      activeAssignment(afterUnverified.record, key)?.handoffs[0].verifiedTarget,
      undefined,
    );
    atView = () => Promise.resolve();
    // Trying again does not make that turn the worker's own, and neither resolve nor deliver saves a target.
    await assertRejects(
      () =>
        verifyPrRepairTarget(runId, key, handoffId, {
          director,
          resolveDeps: options.resolveRepairDeps,
        }),
      Error,
      "a turn that Director did not verify",
    );
    await assertRejects(deliver, Error, "a turn that Director did not verify");
    assertEquals((await cli.calls()).length, 2);
    const afterRetry = await readRun(runId, director);
    assert("record" in afterRetry);
    assertEquals(activeAssignment(afterRetry.record, key)?.handoffs[0].verifiedTarget, undefined);
    // Turns that repeat make the session unreadable, which does not make it a native child.
    await Deno.writeTextFile(path, before + before.slice(before.indexOf("\n") + 1));
    await assertRejects(deliver, Error, "session cannot be verified");
    await Deno.writeTextFile(path, before);
    finalDelivery = true;
    await cli.next(
      deliveryMode === "failed"
        ? { end: "error" }
        : deliveryMode === "unverified"
        ? { prompt: "different instruction" }
        : {},
    );
    const delivered = await deliver() as Record<string, unknown>;
    assertEquals(
      [delivered.mode, delivered.delivered, delivered.workerSession],
      ["codex-exec", deliveryMode === "finished" || deliveryMode === "failed", sessionRef],
    );
    const calls = (await cli.calls()).filter(({ args }) => args.at(-1) !== "Someone else's turn");
    assertEquals(
      calls.map(({ cwd }) => cwd),
      deliveryMode === "missing" ? [worktree] : [worktree, worktree],
    );
    assertEquals(calls[0].args.at(-1), prompt);
    if (deliveryMode !== "missing") {
      assertEquals(calls[1].args.at(-2), sessionRef);
      assertStringIncludes(calls[1].args.at(-1)!, `"workerSession":"${sessionRef}"`);
    }
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const assignment = activeAssignment(saved.record, key)!;
    assertEquals(assignment.handoffs[0].started?.sessionRef, sessionRef);
    assertEquals(assignment.handoffs[0].verifiedTarget?.workerSession, sessionRef);
    assertEquals(
      assignment.continuation?.outcome?.status,
      ["unverified", "interrupted"].includes(deliveryMode) ? "uncertain" : "observed",
    );
    if (deliveryMode === "failed") {
      assertEquals(assignment.continuation?.outcome?.turnStatus, "failed");
    }
    if (deliveryMode === "unverified" || deliveryMode === "interrupted") {
      await assertRejects(deliver);
      assertEquals((await cli.calls()).length, calls.length + 1);
    }
    if (deliveryMode === "interrupted") {
      const id = assignment.continuation!.id;
      let moved: "head" | "base" | undefined;
      const repair = {
        source: {
          ...source,
          inspect: async () => {
            const item = await source.inspect();
            return {
              ...item,
              pullRequest: moved === "head"
                ? { ...item.pullRequest, head: "9".repeat(40) }
                : item.pullRequest,
              currentBaseTip: moved === "base" ? "9".repeat(40) : item.currentBaseTip,
            };
          },
          pullRequests: {
            ...source.pullRequests,
            compare: (_repo: string, left: string, right: string) =>
              Promise.resolve({
                base_commit: { sha: left },
                merge_base_commit: { sha: right === headSha ? right : left },
                status: right === headSha ? "behind" : "identical",
              }),
          },
        },
        inspectWorker: () =>
          Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const }),
        checkout: () => Promise.resolve({ head: headSha, digest }),
        author: () => Promise.resolve("Codex — GPT-6.1 Terra"),
      };
      const observe = () =>
        observeExternalContinuation(runId, key, id, director, {
          codexStopped: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve(digest),
          repair,
        });
      for (const ref of ["head", "base"] as const) {
        moved = ref;
        await assertRejects(observe);
        assertEquals((await cli.calls()).length, calls.length + 1);
      }
      moved = undefined;
      const conflict = await readRun(runId, director);
      assert("record" in conflict);
      conflict.record.repairCheckouts = [{
        id: crypto.randomUUID(),
        repository: repo,
        number,
        head: "9".repeat(40),
        headBranch: pr.headBranch,
        baseBranch: "dev",
        baseTip: baseSha,
        path: `/tmp/fix-pr-${number}`,
        status: "consumed",
        digest,
      }];
      await saveRecord(conflict.record, director);
      await assertRejects(observe, Error, "checkout conflicts");
      conflict.record.repairCheckouts = [];
      await saveRecord(conflict.record, director);
      await observe();
      await assertRejects(observe);
      assertEquals((await cli.calls()).length, calls.length + 1);
    }
  });
for (
  const deliveryMode of ["finished", "failed", "missing", "unverified", "interrupted"] as const
) {
  Deno.test(
    `Claude Code returns the verified target to its Codex worker (${deliveryMode})`,
    codexRepairDelivery(deliveryMode),
  );
}
for (const owner of ["claude", "codex"] as const) {
  for (
    const event of [
      "uncertain",
      "under lock",
      "stop",
      "expired",
      "peer choice",
      "new invocation",
    ] as const
  ) {
    Deno.test(
      owner + " refuses " + event + " before a PR claim without creating a recovery hold",
      () =>
        withDirectorFixture(async (fx) => {
          const f = await replay(fx, owner, true);
          const { source } = orderedQueueSource();
          if (event === "peer choice") await f.deliver("1");
          else await f.authorize();
          if (event === "uncertain") await f.deliver("1", "1");
          if (event === "expired") f.at(approval + 3600000);
          if (event === "new invocation") await f.invoke("resume", offer);
          const director = {
            ...f.director,
            readAllowanceBalances: async () => {
              if (event === "under lock") await f.deliver("1", "1");
              if (event === "stop") await f.say("Do not start this worker");
              const balances = await f.director.readAllowanceBalances();
              if (["uncertain", "under lock", "stop"].includes(event)) balances.codex = [0.9];
              return balances;
            },
          };
          const message = event === "uncertain" || event === "under lock"
            ? "Cannot tell who sent"
            : event === "stop"
            ? "cancelled"
            : event === "new invocation"
            ? "invocation"
            : "Insufficient codex capacity";
          await assertRejects(
            () => preparePrHandoff(f.run.runId, reviewTarget(1), source, director),
            Error,
            message,
          );
          const active = await f.read();
          assertEquals(active.assignments, []);
          assertEquals(active.recoveryHolds ?? [], []);
          assertEquals(activeAllowanceReservations([f.priorRecord, active]).minimums.codex, 0.54);
        }),
    );
  }
  for (const provider of ["agy", "claude-code"] as const) {
    Deno.test(
      owner + " coordinator, " + provider + " launch keeps the approval and consumes only once",
      () =>
        withDirectorFixture(async (fx) => {
          const f = await replayRepair(fx, owner, provider);
          await f.deliver(checkIn, checkIn);
          await Promise.allSettled([f.launch(), f.launch()]);
          await assertRejects(() => f.launch());
          assertEquals(f.starts(), 1);
          const active = await f.read();
          assertEquals(active.codexReservationOverride, f.saved);
          assertEquals(active.assignments[0].prAction?.launchConsumed, true);
          assertEquals(activeAllowanceReservations([f.priorRecord, active]).minimums.codex, 0.64);
        }),
    );
    Deno.test(
      owner + " coordinator, " + provider + " expiration after claim leaves a specific hold",
      () =>
        withDirectorFixture(async (fx) => {
          const f = await replayRepair(fx, owner, provider);
          await f.deliver(checkIn);
          f.at(approval + 3600000);
          const launch = f.launch();
          if (provider === "agy") await launch;
          else await assertRejects(() => launch, Error, "Insufficient codex capacity");
          assertEquals(f.starts(), 0);
          const active = await f.read();
          assert(active.recoveryHolds?.includes(f.key.toLowerCase()));
          assertStringIncludes(
            active.assignments[0].handoffs[0].launchRefusal!.reason,
            "Insufficient codex capacity",
          );
          assertEquals(activeAllowanceReservations([f.priorRecord, active]).minimums.codex, 0.64);
        }),
    );
  }
}

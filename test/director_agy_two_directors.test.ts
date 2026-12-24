import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { verifyAndConsumeAgyPr } from "../src/director/agy_pr_guard.ts";
import { verifyAgyResume } from "../src/director/agy_resume_guard.ts";
import { AgyEvidence } from "../src/director/agy.ts";
import { dispatchAgy, resumeAgy, verifyStoppedWorker } from "../src/director/dispatch.ts";
import { attestPrAttribution, challengePrAttribution } from "../src/director/pr_attribution.ts";
import { launchPrHandoff, preparePrHandoff } from "../src/director/pr_handoff.ts";
import { githubPrHandoffSource } from "../src/director/pr_handoff_source.ts";
import { localRecoverySource } from "../src/director/recovery_source.ts";
import { activeAssignment } from "../src/director/record.ts";
import {
  claimAssignment,
  claimContinuation,
  recordOutcome,
  refreshPullRequestRun,
  resumeRun,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import {
  type AgyProcessInfo,
  agyWorkerIdle,
  countTerminalLiveJobs,
} from "../src/director/terminal_capacity.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const REPO = EPIC_SCOPE.repository;
const NEON = "gemini-4-neon-high";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);

function makeTerminal(pane: string, tty: string) {
  return {
    kind: "tmux" as const,
    id: `tmux:/tmp/tmux-1000/default:505:${pane}`,
    tmuxSocket: "/tmp/tmux-1000/default",
    tmuxServerPid: 505,
    tmuxPane: pane,
    tty,
  };
}

/**
 * Replay "Two Directors using Neon" in both launch orders:
 * - Order "issue-first": Terminal A launches Neon on an Epic issue; while Neon A is still running,
 *   Terminal B launches a separate Neon worker to review an unrelated PR in the same repo.
 * - Order "pr-first": Terminal B launches Neon PR review first; while Neon B is still running,
 *   Terminal A launches Neon on the Epic issue.
 */
for (const order of ["issue-first", "pr-first"] as const) {
  Deno.test(`Two Directors using Neon (${order}): overlapping conversations, distinct checkouts, idle process, restart, continuation, and isolated questions`, () =>
    withDirectorFixture(async (fx) => {
      const termA = makeTerminal("%1", "/dev/pts/1");
      const termB = makeTerminal("%2", "/dev/pts/2");
      const checkoutA = join(fx.root, "wt-epic-neon");
      const checkoutB = join(fx.root, "wt-pr-neon");
      const unrelatedIdleDir = join(fx.root, "unrelated-idle-agy");
      await Deno.mkdir(checkoutA, { recursive: true });
      await Deno.mkdir(checkoutB, { recursive: true });
      await Deno.mkdir(unrelatedIdleDir, { recursive: true });

      const transcriptA = join(fx.root, "transcript-a.jsonl");
      const transcriptB = join(fx.root, "transcript-b.jsonl");
      const hookRecords = join(fx.root, "agy-hooks.jsonl");
      await Deno.writeTextFile(transcriptA, "{}\n");
      await Deno.writeTextFile(transcriptB, "{}\n");
      await Deno.writeTextFile(
        hookRecords,
        [
          {
            conversationId: "conv-neon-a",
            modelName: NEON,
            transcriptPath: transcriptA,
            cwd: checkoutA,
          },
          {
            conversationId: "conv-neon-b",
            modelName: NEON,
            transcriptPath: transcriptB,
            cwd: checkoutB,
          },
        ].map((e) => JSON.stringify(e)).join("\n") + "\n",
      );

      // Simulate an unrelated idle Antigravity process always running in another directory!
      const liveProcs: AgyProcessInfo[] = [
        { pid: 10001, cwd: unrelatedIdleDir },
      ];
      const addProc = (proc: AgyProcessInfo) => liveProcs.push(proc);
      const removeProc = (pid: number) => {
        const idx = liveProcs.findIndex((p) => p.pid === pid);
        if (idx >= 0) liveProcs.splice(idx, 1);
      };

      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "work on the Director epic");
      await fx.session(SESSION_B);
      await fx.invocation(SESSION_B, "prs web-jam-tools");
      fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = hookRecords;
      fx.env(SESSION_B).AGY_HOOK_RECORD_PATH = hookRecords;

      const optsA = fx.options(SESSION_A, {
        readTerminalOrigin: () => Promise.resolve(termA),
        readAgyProcesses: () => Promise.resolve([...liveProcs]),
        readAllowanceBalances: () =>
          Promise.resolve({ "agy-gemini": [0.9, 0.9], codex: [0.9, 0.9] }),
        allowanceMinimums: { "agy-gemini": 0.2, codex: 0.1 },
      });
      const optsB = fx.options(SESSION_B, {
        readTerminalOrigin: () => Promise.resolve(termB),
        readAgyProcesses: () => Promise.resolve([...liveProcs]),
        readAllowanceBalances: () =>
          Promise.resolve({ "agy-gemini": [0.9, 0.9], codex: [0.9, 0.9] }),
        allowanceMinimums: { "agy-gemini": 0.2 },
      });

      const epicRun = await startRun(EPIC_SCOPE, optsA);
      const prRun = await startRun({ kind: "prs", repository: REPO, goal: "PR queue" }, optsB);
      const pr = {
        repository: REPO,
        number: 42,
        title: "Unrelated Terra PR",
        state: "open" as const,
        draft: false,
        owner: "author",
        headRepository: REPO,
        headBranch: "feature",
        head: HEAD,
        base: BASE,
        baseBranch: "dev",
      };
      const prs = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(BASE),
      };
      await refreshPullRequestRun(prRun.runId, prs, optsB);
      const attribution = {
        read: () =>
          Promise.resolve({
            ref: { repo: REPO, number: 42 },
            head: HEAD,
            baseTip: BASE,
            body: "Work\n\n🤖 Work by Codex — GPT-6.1 Terra",
            commits: [HEAD],
            comments: [],
          }),
        label: () => Promise.resolve("Terra"),
      };
      const chAttr = await challengePrAttribution(
        prRun.runId,
        { repo: REPO, number: 42 },
        optsB,
        attribution,
      );
      await attestPrAttribution(
        prRun.runId,
        { repo: REPO, number: 42 },
        { digest: chAttr.digest, contributors: [{ commit: HEAD, source: "body", model: "Terra" }] },
        optsB,
        attribution,
      );

      const prDigest = "c".repeat(64);
      const prSource = githubPrHandoffSource(prRun.runId, optsB, {
        attribution,
        pullRequests: prs,
        queue: {
          inspect: () =>
            Promise.resolve({
              pullRequest: pr,
              currentBaseTip: BASE,
              activeAuthor: false,
              repairInProgress: false,
              repairAccess: "allowed" as const,
              branch: { head: HEAD, baseTip: BASE, state: "current" as const },
              version: { head: HEAD, baseTip: BASE, state: "not-applicable" as const },
              review: {
                findings: { reviews: [], comments: [] },
                head: HEAD,
                baseTip: BASE,
                reviewedHead: "",
                reviewedBaseTip: "",
                reviewer: "",
                independent: null,
                checks: "passed" as const,
                mergeable: "clean" as const,
              },
            }),
        },
        native: () => Promise.resolve([]),
        capacity: () => Promise.resolve(true),
        ranks: () => Promise.resolve({ terra: 1, neon: 3, astra: 5 }),
        effort: () => Promise.resolve(["high"]),
        fingerprint: () => Promise.resolve(prDigest),
        command: () => Promise.resolve(`https://github.com/${REPO}.git`),
      });

      // Deferrers so the two Neon workers genuinely overlap mid-turn!
      let startedFirst!: () => void;
      const firstStarted = new Promise<void>((resolve) => {
        startedFirst = resolve;
      });
      let startedSecond!: () => void;
      const secondStarted = new Promise<void>((resolve) => {
        startedSecond = resolve;
      });
      let releaseFirst!: () => void;
      const firstCanFinish = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let releaseSecond!: () => void;
      const secondCanFinish = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });

      const timeline: string[] = [];

      const startEpicNeon = () =>
        dispatchAgy(
          epicRun.runId,
          {
            repository: REPO,
            number: 2355,
            skill: "work-issue",
            worker: { tool: "agy", model: NEON, effort: "high" },
          },
          {
            readiness: {
              issue: () =>
                Promise.resolve({
                  state: "OPEN",
                  labels: ["Neon"],
                  body: "",
                  totalBlockedBy: 0,
                  openBlockedBy: 0,
                }),
              blockers: () => Promise.resolve([]),
              existingWork: () => Promise.resolve(false),
              modelLabels: loadModelLabels,
            },
            discover: discoverWithLabels(["Neon"]),
            beforeLaunch: () => Promise.resolve(),
            capacity: () => Promise.resolve("available"),
            reviewerCapacity: () => Promise.resolve("available"),
            verifyWorktree: () => Promise.resolve(true),
            fingerprint: () => Promise.resolve("e".repeat(64)),
            director: optsA,
            launch: async (_repo, _num, _model, _home, onStart) => {
              addProc({ pid: 20001, cwd: checkoutA, conversationId: "conv-neon-a" });
              await onStart?.({ sessionRef: "conv-neon-a", model: NEON, cwd: checkoutA });
              timeline.push("epic-started");
              if (order === "issue-first") {
                startedFirst();
                await secondStarted;
                await firstCanFinish;
              } else {
                startedSecond();
                await secondCanFinish;
              }
              removeProc(20001);
              timeline.push("epic-finished");
              return {
                evidence: { reportedModel: NEON, sessionRef: "conv-neon-a", exitCode: 0 },
                turn: "finished" as const,
                worktree: checkoutA,
              };
            },
          },
        );

      const startPrNeon = async () => {
        const prepared = await preparePrHandoff(
          prRun.runId,
          {
            repository: REPO,
            number: 42,
            skill: "pr-review",
            worker: { tool: "agy", model: NEON, effort: "high" },
            worktree: checkoutB,
            instructions: "Review independently with Neon.",
          },
          prSource,
          optsB,
        );
        // Verify PR guard passes even with unrelated idle agy AND (in issue-first order) Neon A running in checkoutA!
        const consumed = await verifyAndConsumeAgyPr(
          prRun.runId,
          prepared.key,
          prepared.handoffId,
          NEON,
          prepared.prompt,
          checkoutB,
          {
            ...optsB,
            source: prs,
            realPath: (p) => Promise.resolve(p),
            fingerprint: () => Promise.resolve(prDigest),
            isolated: () => Promise.resolve(true),
            head: () => Promise.resolve(HEAD),
            clean: () => Promise.resolve(true),
            origin: () => Promise.resolve(`https://github.com/${REPO}.git`),
          },
        );
        assertEquals(consumed, true);
        // Launch PR Neon worker (note launchPrHandoff checks !launchConsumed, so we simulate the wrapper stream directly via onStart + recordOutcome).
        addProc({ pid: 20002, cwd: checkoutB, conversationId: "conv-neon-b" });
        const { recordAgyPrStart } = await import("../src/director/run.ts");
        await recordAgyPrStart(
          prRun.runId,
          prepared.key,
          prepared.handoffId,
          "conv-neon-b",
          NEON,
          optsB,
          checkoutB,
        );
        timeline.push("pr-started");
        if (order === "pr-first") {
          startedFirst();
          await secondStarted;
          await firstCanFinish;
        } else {
          startedSecond();
          await secondCanFinish;
        }
        removeProc(20002);
        timeline.push("pr-finished");
        // Simulate a blocked tool question on the PR review -> must appear ONLY in prRun!
        const { recordOutcomeAndQuestion } = await import("../src/director/run.ts");
        await recordOutcomeAndQuestion(
          prRun.runId,
          prepared.key,
          prepared.handoffId,
          {
            reportedModel: NEON,
            observedEffort: "high",
            sessionRef: "conv-neon-b",
            turnStatus: "blocked",
          },
          {
            id: crypto.randomUUID(),
            text: "PR review worker blocked on permission",
            from: "agy conv-neon-b",
            assignment: prepared.key,
            askedAt: new Date().toISOString(),
          },
          undefined,
          optsB,
        );
        return prepared;
      };

      let epicPromise: ReturnType<typeof startEpicNeon>;
      let prPromise: ReturnType<typeof startPrNeon>;
      if (order === "issue-first") {
        epicPromise = startEpicNeon();
        await firstStarted;
        prPromise = startPrNeon();
        await secondStarted;
      } else {
        prPromise = startPrNeon();
        await firstStarted;
        epicPromise = startEpicNeon();
        await secondStarted;
      }

      // Both Neon workers are genuinely overlapping right now with distinct conversations & checkouts!
      assertEquals(
        timeline.slice(0, 2),
        order === "issue-first" ? ["epic-started", "pr-started"] : ["pr-started", "epic-started"],
      );
      assertEquals(await agyWorkerIdle("conv-neon-a", checkoutA, optsA), false);
      assertEquals(await agyWorkerIdle("conv-neon-b", checkoutB, optsB), false);

      // Finish the FIRST worker while the SECOND is still running!
      releaseFirst();
      if (order === "issue-first") {
        const epicResult = await epicPromise;
        // Epic Neon finished while PR Neon is STILL running!
        assertEquals(await agyWorkerIdle("conv-neon-a", checkoutA, optsA), true);
        assertEquals(await agyWorkerIdle("conv-neon-b", checkoutB, optsB), false);

        const savedEpic = await readRun(epicRun.runId, optsA);
        const savedPr = await readRun(prRun.runId, optsB);
        if (!("record" in savedEpic) || !("record" in savedPr)) throw new Error("missing runs");
        const epicAssign = activeAssignment(savedEpic.record, epicResult.key)!;
        assertEquals(await verifyStoppedWorker(epicAssign, optsA), true);
        // Recovery source also sees Epic Neon as stopped while PR Neon is still running!
        const recoveryEvidence = await localRecoverySource(optsA, {
          author: () => Promise.resolve("agy — Gemini Neon"),
          fingerprint: () => Promise.resolve("e".repeat(64)),
        })(epicAssign);
        assertEquals(recoveryEvidence, { worker: "stopped", worktree: "unchanged" });

        // Epic Neon released its place in Terminal A while keeping its claim!
        const capA = await countTerminalLiveJobs({
          currentTerminal: termA,
          coordinatorSessionId: SESSION_A,
          runs: [savedEpic.record, savedPr.record],
          nativeListing: { "/root": "running" },
        });
        assertEquals(capA.occupied, 0);
        assertEquals(capA.finishedClaimCount, 1);
        assertEquals(capA.elsewhereCount, 1);

        // Restart Terminal A into SESSION_C and continue ONLY conv-neon-a while conv-neon-b stays running!
        await fx.session(SESSION_C);
        await fx.invocation(SESSION_C, `resume ${epicRun.runId}`);
        fx.env(SESSION_C).AGY_HOOK_RECORD_PATH = hookRecords;
        const optsC = fx.options(SESSION_C, {
          readTerminalOrigin: () => Promise.resolve(termA),
          readAgyProcesses: () => Promise.resolve([...liveProcs]),
          readAllowanceBalances: () =>
            Promise.resolve({ "agy-gemini": [0.9, 0.9], codex: [0.9, 0.9] }),
          allowanceMinimums: { "agy-gemini": 0.2, codex: 0.1 },
        });
        await resumeRun(epicRun.runId, optsC);

        let continuedSession = "";
        await resumeAgy(epicRun.runId, epicResult.key, "Finish tests", {
          director: optsC,
          capacity: () => Promise.resolve("available"),
          verifyWorktree: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve("e".repeat(64)),
          launch: async (input) => {
            continuedSession = input.session;
            // Verify resume guard passes with conv-neon-b + unrelated idle agy still running!
            assertEquals(
              await verifyAgyResume(
                epicRun.runId,
                epicResult.key,
                input.continuationId,
                input.session,
                NEON,
                checkoutA,
                optsC,
              ),
              true,
            );
            // Mismatched conversation is refused by resume guard!
            assertEquals(
              await verifyAgyResume(
                epicRun.runId,
                epicResult.key,
                input.continuationId,
                "conv-neon-b",
                NEON,
                checkoutA,
                optsC,
              ),
              false,
            );
            return {
              evidence: { reportedModel: NEON, sessionRef: input.session, exitCode: 0 },
              turn: "finished" as const,
              worktree: checkoutA,
            };
          },
        });
        assertEquals(continuedSession, "conv-neon-a");

        // Now let PR Neon finish too.
        releaseSecond();
        await prPromise;
      } else {
        await prPromise;
        // PR Neon finished while Epic Neon is still running!
        assertEquals(await agyWorkerIdle("conv-neon-b", checkoutB, optsB), true);
        assertEquals(await agyWorkerIdle("conv-neon-a", checkoutA, optsA), false);
        releaseSecond();
        await epicPromise;
      }

      // Verify each Director received ONLY its own results and questions!
      const finalEpic = await readRun(
        epicRun.runId,
        order === "issue-first" ? fx.options(SESSION_C) : optsA,
      );
      const finalPr = await readRun(prRun.runId, optsB);
      if (!("record" in finalEpic) || !("record" in finalPr)) throw new Error("missing final runs");
      assertEquals(finalEpic.record.pendingQuestions.length, 0);
      assertEquals(finalPr.record.pendingQuestions.length, 1);
      assertEquals(finalPr.record.pendingQuestions[0].from, "agy conv-neon-b");
    }));
}

Deno.test("Two Directors using Neon: refuses duplicate pickup, mismatched conversation, ambiguous process, Neon self-review, and constrained allowance double-booking", () =>
  withDirectorFixture(async (fx) => {
    const termA = makeTerminal("%1", "/dev/pts/1");
    const termB = makeTerminal("%2", "/dev/pts/2");
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "work on the Director epic");
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "prs web-jam-tools");

    // 1) Mismatched conversation in AgyEvidence stream fails closed as unknown.
    const stream = new AgyEvidence();
    stream.accept(JSON.stringify({
      event: "init",
      conversation_id: "conv-neon-1",
      init: { cwd: "/tmp/wt-1", model: NEON, permission_mode: "request-review" },
    }));
    stream.accept(JSON.stringify({
      event: "result",
      result: { conversation_id: "conv-neon-2", status: "SUCCESS" },
    }));
    assertEquals(stream.outcome(0, "conv-neon-1").turn, "unknown");

    // 2) Ambiguous agy process (unreadable cwd & no conversationId) fails closed!
    await assertRejects(
      () =>
        agyWorkerIdle("conv-neon-1", "/tmp/wt-1", {
          readAgyProcesses: () => Promise.resolve([{ pid: 55555 }]),
        }),
      Error,
      "ambiguous",
    );

    // 3) Constrained allowance: agy-gemini remaining is 0.5; both Neon launches require 0.3 ->
    //    race under ownership lock -> exactly ONE wins, the other is held until first finishes!
    const sharedBalances = () => Promise.resolve({ "agy-gemini": [0.5, 0.5], codex: [0.9, 0.9] });
    const optsA = fx.options(SESSION_A, {
      readTerminalOrigin: () => Promise.resolve(termA),
      readAllowanceBalances: sharedBalances,
      allowanceMinimums: { "agy-gemini": 0.3, codex: 0.1 },
    });
    const optsB = fx.options(SESSION_B, {
      readTerminalOrigin: () => Promise.resolve(termB),
      readAllowanceBalances: sharedBalances,
      allowanceMinimums: { "agy-gemini": 0.3 },
    });
    const epicRun = await startRun(EPIC_SCOPE, optsA);
    const prRun = await startRun({ kind: "prs", repository: REPO, goal: "PRs" }, optsB);
    const pr42 = {
      repository: REPO,
      number: 42,
      title: "Terra PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: REPO,
      headBranch: "feature",
      head: HEAD,
      base: BASE,
      baseBranch: "dev",
    };
    const pr43Neon = {
      ...pr42,
      number: 43,
      title: "Neon PR",
    };
    const prs = {
      open: () => Promise.resolve([pr42, pr43Neon]),
      read: (_r: string, n: number) => Promise.resolve(n === 42 ? pr42 : pr43Neon),
      baseTip: () => Promise.resolve(BASE),
    };
    await refreshPullRequestRun(prRun.runId, prs, optsB);

    const makeAttr = (authorBody: string, label: string) => ({
      read: (ref: { repo: string; number: number }) =>
        Promise.resolve({
          ref,
          head: HEAD,
          baseTip: BASE,
          body: authorBody,
          commits: [HEAD],
          comments: [],
        }),
      label: () => Promise.resolve(label),
    });
    const attr42 = makeAttr("Work\n\n🤖 Work by Codex — GPT-6.1 Terra", "Terra");
    const c42 = await challengePrAttribution(
      prRun.runId,
      { repo: REPO, number: 42 },
      optsB,
      attr42,
    );
    await attestPrAttribution(
      prRun.runId,
      { repo: REPO, number: 42 },
      { digest: c42.digest, contributors: [{ commit: HEAD, source: "body", model: "Terra" }] },
      optsB,
      attr42,
    );
    const attr43 = makeAttr("Work\n\n🤖 Work by agy — Gemini Neon", "Neon");
    const c43 = await challengePrAttribution(
      prRun.runId,
      { repo: REPO, number: 43 },
      optsB,
      attr43,
    );
    await attestPrAttribution(
      prRun.runId,
      { repo: REPO, number: 43 },
      { digest: c43.digest, contributors: [{ commit: HEAD, source: "body", model: "Neon" }] },
      optsB,
      attr43,
    );

    const makePrSource = (num: number, attr: typeof attr42) =>
      githubPrHandoffSource(prRun.runId, optsB, {
        attribution: attr,
        pullRequests: prs,
        queue: {
          inspect: () =>
            Promise.resolve({
              pullRequest: num === 42 ? pr42 : pr43Neon,
              currentBaseTip: BASE,
              activeAuthor: false,
              repairInProgress: false,
              repairAccess: "allowed" as const,
              branch: { head: HEAD, baseTip: BASE, state: "current" as const },
              version: { head: HEAD, baseTip: BASE, state: "not-applicable" as const },
              review: {
                findings: { reviews: [], comments: [] },
                head: HEAD,
                baseTip: BASE,
                reviewedHead: "",
                reviewedBaseTip: "",
                reviewer: "",
                independent: null,
                checks: "passed" as const,
                mergeable: "clean" as const,
              },
            }),
        },
        native: () => Promise.resolve([]),
        capacity: () => Promise.resolve(true),
        ranks: () => Promise.resolve({ terra: 1, neon: 3, astra: 5 }),
        effort: () => Promise.resolve(["high"]),
        fingerprint: () => Promise.resolve("d".repeat(64)),
        command: () => Promise.resolve(`https://github.com/${REPO}.git`),
      });

    // 4) Neon self-review across two separate conversations MUST be refused!
    await assertRejects(
      () =>
        preparePrHandoff(
          prRun.runId,
          {
            repository: REPO,
            number: 43,
            skill: "pr-review",
            worker: { tool: "agy", model: NEON, effort: "high" },
            worktree: "/tmp/wt-neon-self-review",
            instructions: "Self review must fail.",
          },
          makePrSource(43, attr43),
          optsB,
        ),
      Error,
      "ineligible",
    );

    // 5) Race constrained agy-gemini allowance (0.5 remaining, each needs 0.3) -> exactly ONE wins!
    const [raceA, raceB] = await Promise.allSettled([
      claimAssignment(epicRun.runId, {
        repository: REPO,
        number: 2355,
        skill: "work-issue",
        worker: { tool: "agy", model: NEON, effort: "high" },
      }, optsA),
      preparePrHandoff(
        prRun.runId,
        {
          repository: REPO,
          number: 42,
          skill: "pr-review",
          worker: { tool: "agy", model: NEON, effort: "high" },
          worktree: "/tmp/wt-pr42",
          instructions: "Review PR 42 with Neon.",
        },
        makePrSource(42, attr42),
        optsB,
      ),
    ]);
    assertEquals([raceA, raceB].filter((r) => r.status === "fulfilled").length, 1);
    assertEquals([raceA, raceB].filter((r) => r.status === "rejected").length, 1);

    // 6) Duplicate pickup of the same issue by another Director is refused!
    if (raceA.status === "fulfilled") {
      await fx.session(SESSION_C);
      await fx.invocation(SESSION_C, "urgent issues web-jam-tools");
      const optsC = fx.options(SESSION_C, {
        readTerminalOrigin: () => Promise.resolve(termB),
        readAllowanceBalances: sharedBalances,
        allowanceMinimums: { "agy-gemini": 0.3 },
      });
      const otherEpic = await startRun(
        { kind: "urgent", repository: REPO, goal: "Competing" },
        optsC,
      );
      await assertRejects(
        () =>
          claimAssignment(otherEpic.runId, {
            repository: REPO,
            number: 2355,
            skill: "work-issue",
            worker: { tool: "agy", model: NEON, effort: "high" },
          }, optsC),
        Error,
        "owned by run",
      );
      // Finish winner's turn -> releases allowance reservation -> PR 42 can now proceed!
      await recordOutcome(epicRun.runId, raceA.value.key, raceA.value.handoffId, {
        reportedModel: NEON,
        observedEffort: "high",
        sessionRef: "conv-winner-a",
        turnStatus: "finished",
      }, optsA);
      const prPrepared = await preparePrHandoff(
        prRun.runId,
        {
          repository: REPO,
          number: 42,
          skill: "pr-review",
          worker: { tool: "agy", model: NEON, effort: "high" },
          worktree: "/tmp/wt-pr42",
          instructions: "Review PR 42 after reservation release.",
        },
        makePrSource(42, attr42),
        optsB,
      );
      assertEquals(prPrepared.key, `pr:${REPO}#42`);
      // Verify launchPrHandoff rejects duplicate conversation ID across runs!
      await assertRejects(
        async () => {
          const outcome = await launchPrHandoff(
            prRun.runId,
            prPrepared.key,
            prPrepared.handoffId,
            prPrepared.prompt,
            makePrSource(42, attr42),
            {
              director: optsB,
              launchAgy: async (input) => {
                await input.onStart?.({
                  sessionRef: "conv-winner-a", // Duplicate conversation ID already owned by epicRun!
                  model: NEON,
                  cwd: "/tmp/wt-pr42",
                });
                return {
                  evidence: { reportedModel: NEON, sessionRef: "conv-winner-a", exitCode: 0 },
                  turn: "finished" as const,
                  worktree: "/tmp/wt-pr42",
                };
              },
            },
          );
          if (outcome.turn === "unknown") throw new Error("duplicate conversation blocked");
        },
        Error,
        "duplicate conversation blocked",
      );
    } else if (raceB.status === "fulfilled") {
      // Finish PR winner -> releases reservation -> Epic #2355 can now proceed!
      await recordOutcome(prRun.runId, raceB.value.key, raceB.value.handoffId, {
        reportedModel: NEON,
        observedEffort: "high",
        sessionRef: "conv-winner-b",
        turnStatus: "finished",
      }, optsB);
      const epicClaimed = await claimAssignment(epicRun.runId, {
        repository: REPO,
        number: 2355,
        skill: "work-issue",
        worker: { tool: "agy", model: NEON, effort: "high" },
      }, optsA);
      assertEquals(epicClaimed.key, `${REPO}#2355`);
    }
    assert(claimContinuation);
  }));

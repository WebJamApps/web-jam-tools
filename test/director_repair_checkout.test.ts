import { publicationQueue } from "./support/completed_agy.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { localRecoverySource } from "../src/director/recovery_source.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { repairDestination } from "../src/director/pr_worktree_progress.ts";
import {
  idleRepairCheckout,
  initRealRepairFixtureRepo,
  runRealGit,
} from "./support/director_repair_git.ts";
import { directorCommand } from "../scripts/director.ts";
import type { PrHandoffSource } from "../src/director/pr_handoff.ts";
import type { RunRecord } from "../src/director/record.ts";
import {
  liveUnusedRepairRelease,
  prepareRepairCheckout,
  reconcileRepairCheckout,
} from "../src/director/repair_checkout.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import { githubQueueFacts } from "../src/director/queue_github.ts";
import {
  advanceRepairCheckout,
  claimPullRequestAction,
  completePrRun,
  recordOutcome,
  refreshPullRequestRun,
  releaseUnusedRepairCheckout,
  reserveRepairCheckout,
  resumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

for (
  const mode of [
    "advance",
    "head",
    "branch",
    "missing",
    "unnamed",
    "malformed",
    "base-branch",
    "diverged",
    "unreadable",
    "digest",
    "moving",
  ] as const
) {
  Deno.test(`created checkout refresh checks live and saved evidence (${mode})`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "prs web-jam-tools");
      let director = fx.options(SESSION_A);
      const repo = "WebJamApps/web-jam-tools";
      const head = "a".repeat(40), oldTip = "b".repeat(40), newTip = "c".repeat(40);
      const digest = "d".repeat(64);
      let advanced = false, inspections = 0;
      const original = {
        repository: repo,
        number: 7,
        title: "PR",
        state: "open" as const,
        draft: false,
        owner: "author",
        headRepository: repo,
        headBranch: "feature",
        head,
        base: "f".repeat(40),
        baseBranch: "dev",
      };
      const pullRequests = {
        open: () => Promise.resolve([original]),
        read: () => Promise.resolve(original),
        baseTip: () => Promise.resolve(advanced ? newTip : oldTip),
        compare: () =>
          mode === "unreadable" ? Promise.reject(new Error("unreadable")) : Promise.resolve({
            base_commit: { sha: oldTip },
            merge_base_commit: { sha: mode === "diverged" ? head : oldTip },
            status: mode === "diverged" ? "diverged" : "ahead",
          }),
      };
      const source = {
        pullRequests,
        inspect: () => {
          const tip = advanced ? newTip : oldTip;
          const pr = {
            ...original,
            head: advanced && mode === "head" ? "e".repeat(40) : head,
            headBranch: !advanced
              ? original.headBranch
              : mode === "branch"
              ? "different"
              : mode === "unnamed"
              ? undefined
              : mode === "malformed"
              ? "feature..bad"
              : "feature",
            baseBranch: advanced && mode === "base-branch" ? "main" : "dev",
            title: advanced && mode === "moving" && ++inspections > 1 ? "changed" : "PR",
          };
          return Promise.resolve({
            pullRequest: pr,
            currentBaseTip: tip,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: {
              head: pr.head,
              baseBranch: "dev",
              baseTip: tip,
              reportedBase: original.base,
              reportedBaseState: "ancestor" as const,
              state: "behind" as const,
            },
            version: {
              head: pr.head,
              baseBranch: "dev",
              baseTip: tip,
              state: "not-applicable" as const,
            },
          });
        },
      };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
      const dependencies = {
        absent: () => Promise.resolve(true),
        checkoutIdle: () => Promise.resolve(true),
        verify: () => Promise.resolve(advanced && mode === "digest" ? "e".repeat(64) : digest),
        realPath: (path: string | URL) => Promise.resolve(String(path)),
        git: (_cwd: string, args: string[]) =>
          Promise.resolve(
            args[0] === "remote"
              ? { code: 0, stdout: `https://github.com/${repo}.git` }
              : args[0] === "show-ref"
              ? { code: 1, stdout: "" }
              : args[0] === "rev-parse"
              ? { code: 0, stdout: args[1] === "--verify" ? head : "/tmp/common-git" }
              : args[0] === "symbolic-ref"
              ? { code: 0, stdout: "fix-pr/7" }
              : { code: 0, stdout: "" },
          ),
      };
      await directorCommand(["prepare-repair-checkout", run.runId, repo, "7"], {
        director,
        queueSource: source,
        repairCheckoutDependencies: dependencies,
      });
      if (mode === "missing") {
        // Neither the claim nor its run knows the original branch any more.
        const nameless = await readRun(run.runId, director);
        assert("record" in nameless);
        delete nameless.record.repairCheckouts![0].headBranch;
        delete nameless.record.pullRequests![0].pullRequest.headBranch;
        await saveRecord(nameless.record, director);
      }
      if (mode === "advance") {
        const legacy = await readRun(run.runId, director);
        assert("record" in legacy);
        delete legacy.record.repairCheckouts![0].headBranch;
        await saveRecord(legacy.record, director);
        await fx.session(SESSION_B);
        await fx.invocation(SESSION_B, `resume ${run.runId}`);
        director = fx.options(SESSION_B);
        await directorCommand(["resume", run.runId], {
          director,
          queueSource: source,
          recoveryInspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
        });
      }
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      if (mode === "advance") {
        assertEquals(saved.record.recoveryHolds, [`pr:${repo.toLowerCase()}#7`]);
      }
      const claim = saved.record.repairCheckouts![0];
      advanced = true;
      const reconcile = () =>
        directorCommand(["reconcile-repair-checkout", run.runId, claim.id], {
          director,
          queueSource: source,
          repairCheckoutDependencies: dependencies,
        });
      if (mode !== "advance") {
        await assertRejects(reconcile);
        const after = await readRun(run.runId, director);
        assert("record" in after);
        assertEquals(after.record.repairCheckouts, saved.record.repairCheckouts);
        return;
      }
      const result = await reconcile() as { claimId: string; baseTip: string };
      const after = await readRun(run.runId, director);
      assert("record" in after);
      assertEquals(result.baseTip, newTip);
      assertEquals(after.record.repairCheckouts?.map((item) => item.status), [
        "cancelled",
        "created",
      ]);
      assertEquals(after.record.repairCheckouts?.[1].id, result.claimId);
      assertEquals(after.record.repairCheckouts?.[1].headBranch, "feature");
      // Repository queues have no issue selection to rebuild.
      assertEquals(after.record.repairCheckouts?.map((item) => item.linkedIssues), [
        undefined,
        undefined,
      ]);
      assertEquals(after.record.repairCheckouts?.[1].digest, digest);
      assertEquals(after.record.recoveryHolds, []);
      await assertRejects(reconcile);
      const swapped = { ...original, headBranch: "other-feature" };
      await refreshPullRequestRun(run.runId, {
        ...pullRequests,
        open: () => Promise.resolve([swapped]),
        read: () => Promise.resolve(swapped),
      }, director);
      await assertRejects(
        () =>
          claimPullRequestAction(
            run.runId,
            {
              repository: repo,
              number: 7,
              targetKind: "pr",
              pullRequest: { number: 7 },
              skill: "fix-pr",
              worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
              prAction: {
                head,
                baseBranch: "dev",
                baseTip: newTip,
                promptDigest: "f".repeat(64),
                worktree: claim.path,
                worktreeDigest: digest,
                action: "repair-base",
                reviewer: "Astra",
              },
            },
            crypto.randomUUID(),
            director,
          ),
        Error,
        "moved",
      );
    }));
}

Deno.test("an unused repair is released only for an answer that names its claimed branch", () =>
  withDirectorFixture(async (fx) => {
    const repository = "WebJamApps/web-jam-tools", number = 7, path = "/tmp/fixture";
    const head = "a".repeat(40), baseTip = "b".repeat(40), digest = "d".repeat(64);
    const key = `pr:${repository}#${number}`;
    const live = {
      repository,
      number,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      head: "e".repeat(40),
      base: baseTip,
      baseBranch: "dev",
    };
    const release = async (
      claimed: string | undefined,
      names: (string | undefined)[],
      firstHead = live.head,
    ) => {
      let reads = 0;
      const source = {
        pullRequests: {
          open: () => Promise.reject(new Error("unused")),
          read: () =>
            Promise.resolve({
              ...live,
              ...(reads ? {} : { head: firstHead }),
              headBranch: names[reads++],
            }),
          baseTip: () => Promise.resolve(baseTip),
        },
        checkout: () => Promise.resolve(digest),
      } as unknown as PrHandoffSource;
      const record = {
        runId: "run",
        assignments: [{
          key,
          repository,
          number,
          skill: "fix-pr",
          worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
          handoffs: [],
          prAction: { head, baseBranch: "dev", baseTip, worktree: path, worktreeDigest: digest },
        }],
        pendingQuestions: [],
        repairCheckouts: [{
          id: "claim",
          repository,
          number,
          head,
          headBranch: claimed,
          baseBranch: "dev",
          baseTip,
          path,
          digest,
          status: "consumed",
        }],
      } as unknown as RunRecord;
      const check = liveUnusedRepairRelease(
        source,
        fx.options(SESSION_A, { readAgyProcesses: () => Promise.resolve([]) }),
        {
          inspectLocalWork: () =>
            Promise.resolve({ indexClean: true, pendingWrites: [], separatePatches: [] }),
        },
      );
      return !!await check(record, key);
    };
    assertEquals(await release("feature", ["feature"]), true);
    assertEquals(await release("feature", [undefined, "feature"]), true);
    // The answer without a name still shows that the head moved between the two reads.
    await assertRejects(
      () => release("feature", [undefined, "feature"], "9".repeat(40)),
      Error,
      "changed",
    );
    for (
      const [claimed, ...names] of [
        ["feature", undefined, undefined],
        ["feature", "feature..bad", undefined],
        ["feature", "renamed"],
        ["feature", undefined, "renamed"],
        [undefined, "feature"],
        ["feature..bad", "feature..bad", "feature..bad"],
      ]
    ) assertEquals(await release(claimed, names), false, `${claimed} ${names}`);
  }));

for (
  const mode of ["success", "draft", "changed", "fetch-failed", "checkout-interrupted"] as const
) {
  Deno.test(`repair checkout claims before local creation (${mode})`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "prs web-jam-tools");
      const director = fx.options(SESSION_A), repo = "WebJamApps/web-jam-tools";
      const head = "a".repeat(40), base = "b".repeat(40), digest = "d".repeat(64);
      const pr = {
        repository: repo,
        number: 7,
        title: "PR",
        state: "open" as const,
        draft: mode === "draft",
        owner: "author",
        headRepository: repo,
        headBranch: "feature",
        head,
        base: "c".repeat(40),
        baseBranch: "dev",
      };
      const pullRequests = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      };
      const item = {
        pullRequest: pr,
        currentBaseTip: base,
        activeAuthor: false,
        repairInProgress: false,
        repairAccess: "allowed" as const,
        branch: {
          head,
          baseBranch: "dev",
          baseTip: base,
          reportedBase: pr.base,
          reportedBaseState: "ancestor" as const,
          state: "behind" as const,
        },
        version: {
          head,
          baseBranch: "dev",
          baseTip: base,
          state: "not-applicable" as const,
        },
      };
      let inspections = 0, inspected: Partial<typeof pr> = {};
      const source = {
        pullRequests,
        inspect: () =>
          Promise.resolve(
            mode === "changed" && ++inspections > 1
              ? { ...item, pullRequest: { ...pr, head: "9".repeat(40) } }
              : { ...item, pullRequest: { ...pr, ...inspected } },
          ),
      };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
      const calls: string[] = [];
      let verifyFails = mode === "checkout-interrupted";
      const dependencies = {
        checkoutIdle: () => Promise.resolve(true),
        absent: () => Promise.resolve(true),
        verify: () =>
          verifyFails ? Promise.reject(new Error("checkout interrupted")) : Promise.resolve(digest),
        realPath: (path: string | URL) => Promise.resolve(String(path)),
        git: async (_cwd: string, args: string[]) => {
          calls.push(args[0]);
          if (args[0] === "remote") return { code: 0, stdout: `https://github.com/${repo}.git` };
          if (args[0] === "show-ref") return { code: 1, stdout: "" };
          if (args[0] === "fetch" || args[0] === "worktree") {
            const saved = await readRun(run.runId, director);
            assert("record" in saved);
            assertEquals(
              saved.record.repairCheckouts?.[0].status,
              args[0] === "fetch" ? "fetching" : "creating",
            );
            return { code: mode === "fetch-failed" && args[0] === "fetch" ? 1 : 0, stdout: "" };
          }
          if (args[0] === "rev-parse") {
            return { code: 0, stdout: args[1] === "--verify" ? head : "/tmp/common-git" };
          }
          if (args[0] === "symbolic-ref") return { code: 0, stdout: "fix-pr/7" };
          throw new Error("unexpected git command");
        },
      };
      const invoke = () =>
        directorCommand(["prepare-repair-checkout", run.runId, repo, "7"], {
          director,
          queueSource: source,
          repairCheckoutDependencies: dependencies,
        });
      if (mode === "changed") {
        await assertRejects(invoke, Error, "changed");
        const saved = await readRun(run.runId, director);
        assert("record" in saved);
        assertEquals(saved.record.repairCheckouts?.[0].status, "cancelled");
        assertEquals(calls, []);
        return;
      }
      if (mode === "fetch-failed") {
        await assertRejects(invoke, Error, "fetched");
        const saved = await readRun(run.runId, director);
        assert("record" in saved);
        assertEquals(saved.record.repairCheckouts?.[0].status, "fetching");
        await assertRejects(invoke, Error, "active work");
        await assertRejects(
          () =>
            completePrRun(run.runId, {
              pullRequests: {
                ...pullRequests,
                open: () => Promise.resolve([]),
                read: () => Promise.resolve({ ...pr, state: "closed" as const }),
              },
              inspect: () => Promise.reject(new Error("closed PR must not be inspected")),
            }, director),
          Error,
          "active work",
        );
        const reconciled = await directorCommand([
          "reconcile-repair-checkout",
          run.runId,
          saved.record.repairCheckouts![0].id,
        ], {
          director,
          queueSource: source,
          repairCheckoutDependencies: dependencies,
        });
        assertEquals((reconciled as { status: string }).status, "cancelled");
        return;
      }
      if (mode === "checkout-interrupted") {
        await assertRejects(invoke, Error, "interrupted");
        let saved = await readRun(run.runId, director);
        assert("record" in saved);
        assertEquals(saved.record.repairCheckouts?.[0].status, "creating");
        const claimId = saved.record.repairCheckouts![0].id;
        await fx.session(SESSION_B);
        await fx.invocation(SESSION_B, `resume ${run.runId}`);
        const next = fx.options(SESSION_B);
        const resumed = await directorCommand(["resume", run.runId], {
          director: next,
          queueSource: source,
          recoveryInspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
        }) as { kind: string; record: { recoveryHolds: string[] } };
        assertEquals(resumed.kind, "reconciled");
        assertEquals(resumed.record.recoveryHolds, [`pr:${repo.toLowerCase()}#7`]);
        verifyFails = false;
        const reconcile = () =>
          directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
            director: next,
            queueSource: source,
            repairCheckoutDependencies: dependencies,
          }) as Promise<{ status: string }>;
        for (const headBranch of ["renamed", "feature..bad", undefined]) {
          inspected = { headBranch };
          await assertRejects(reconcile, Error, "The PR repair evidence changed");
        }
        inspected = {};
        assertEquals((await reconcile()).status, "created");
        saved = await readRun(run.runId, next);
        assert("record" in saved);
        assertEquals(saved.record.recoveryHolds, []);
        assertEquals(saved.record.repairCheckouts?.[0].status, "created");
        return;
      }
      const checkout = await invoke() as { path: string };
      assertEquals(checkout.path, "/tmp/fix-pr-7");
      const initial = await readRun(run.runId, director);
      assert("record" in initial);
      const otherClaim = {
        ...initial.record.repairCheckouts![0],
        id: crypto.randomUUID(),
        repository: "WebJamApps/another-repo",
        status: "reserved" as const,
        digest: undefined,
      };
      await assertRejects(
        () => reserveRepairCheckout(run.runId, otherClaim, director),
        Error,
        "active work",
      );
      await assertRejects(
        () => updateRun(run.runId, (record) => ({ ...record, repairCheckouts: [] }), director),
        Error,
        "Protected state",
      );
      assertEquals(calls, [
        "remote",
        "show-ref",
        "fetch",
        "rev-parse",
        "worktree",
        "symbolic-ref",
        "rev-parse",
        "rev-parse",
      ]);
      const claimAware = githubQueueSource(
        run.runId,
        director,
        pullRequests,
        () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
        true,
        (_pr, _base, _record, _home, _run, _stopped, claimed) => {
          assertEquals(claimed, checkout.path);
          return Promise.resolve({
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed",
          });
        },
      );
      assertEquals(
        (await claimAware.inspect(repo, 7)).activeAuthor,
        mode === "draft" ? null : false,
      );
      const advancedSource = { ...pullRequests, baseTip: () => Promise.resolve("8".repeat(40)) };
      const queueFacts = () =>
        Promise.resolve({
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
        });
      const ordinary = githubQueueSource(
        run.runId,
        director,
        advancedSource,
        () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
        true,
        queueFacts,
      );
      await assertRejects(() => ordinary.inspect(repo, 7), Error, "checkout base changed");
      const reconcileSource = githubQueueSource(
        run.runId,
        director,
        advancedSource,
        () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
        true,
        queueFacts,
        undefined,
        initial.record.repairCheckouts![0].id,
      );
      assertEquals((await reconcileSource.inspect(repo, 7)).currentBaseTip, "8".repeat(40));
      const handoffSource = {
        ...source,
        select: () =>
          Promise.resolve({
            eligible: true,
            workerSettingsVerified: true,
            contributors: ["Terra"],
            model: "gpt-6.1-terra",
            skill: "fix-pr" as const,
            action: "repair-base" as const,
            reviewer: "Astra",
            reason: "Independent review",
          }),
        checkout: () => Promise.resolve(digest),
        stopped: () => Promise.resolve(true),
      };
      const handoff = await directorCommand([
        "prepare-pr",
        run.runId,
        repo,
        "7",
        "fix-pr",
        "codex",
        "gpt-6.1-terra",
        "high",
        checkout.path,
        "Repair the branch.",
      ], { director, prHandoffSource: handoffSource }) as { key: string; handoffId: string };
      let saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.repairCheckouts?.[0].status, "consumed");
      assertEquals(saved.record.assignments[0].prAction?.worktreeDigest, digest);
      await assertRejects(
        () => reserveRepairCheckout(run.runId, otherClaim, director),
        Error,
        "active work",
      );
      assertEquals((await claimAware.inspect(repo, 7)).activeAuthor, false);
      await recordOutcome(run.runId, handoff.key, handoff.handoffId, {
        reportedModel: "gpt-6.1-terra",
        sessionRef: "worker",
        observedEffort: "high",
        turnStatus: "finished",
      }, director);
      const updated = "e".repeat(40), updatedDigest = "f".repeat(64);
      let stopped = false, remote = head;
      const progress = {
        pullRequests: { ...pullRequests, read: () => Promise.resolve({ ...pr, head: remote }) },
        stopped: () => Promise.resolve(stopped),
        head: () => Promise.resolve(updated),
        verify: () => Promise.resolve(updatedDigest),
      };
      const observe = () =>
        directorCommand(["observe-pr-worktree", run.runId, handoff.key], {
          director,
          prWorktreeSource: progress,
        });
      await assertRejects(observe, Error, "stopped");
      stopped = true;
      remote = "9".repeat(40);
      await assertRejects(observe, Error, "changed");
      remote = head;
      await observe();
      saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.assignments[0].worktreeDigest, updatedDigest);
      const record = structuredClone(saved.record);
      const worker = record.assignments[0];
      const inspectDestination = () =>
        repairDestination(record, worker, {
          ...progress,
          pullRequests: {
            ...progress.pullRequests,
            read: () => Promise.resolve({ ...pr, head: remote, headBranch: "feature" }),
          },
        });
      const savedHeadBranch = record.repairCheckouts![0].headBranch;
      delete record.repairCheckouts![0].headBranch;
      await assertRejects(inspectDestination, Error, "Unverified repair destination");
      record.repairCheckouts![0].headBranch = savedHeadBranch ?? "feature";
      assertEquals(await inspectDestination(), {
        repository: repo,
        branch: "feature",
        target: "dev",
        targetTip: base,
        remote: head,
        pr: 7,
      });
      // When dev advances on GitHub during a repair, repairDestination still succeeds
      // and records targetMoved + recordedTargetTip instead of blocking inventory.
      const advancedBase = "c".repeat(40);
      assertEquals(
        await repairDestination(record, worker, {
          ...progress,
          pullRequests: {
            ...progress.pullRequests,
            read: () => Promise.resolve({ ...pr, head: remote, headBranch: "feature" }),
            baseTip: () => Promise.resolve(advancedBase),
          },
        }),
        {
          repository: repo,
          branch: "feature",
          target: "dev",
          targetTip: advancedBase,
          recordedTargetTip: base,
          targetMoved: true,
          remote: head,
          pr: 7,
        },
      );
      remote = "8".repeat(40);
      await assertRejects(inspectDestination, Error, "destination changed");
      remote = updated;
      const repaired = { ...pr, head: updated, base };
      const finalSource = {
        ...handoffSource,
        pullRequests: progress.pullRequests,
        checkout: () => Promise.resolve(updatedDigest),
        stopped: () => Promise.resolve(true),
        workerAuthor: () => Promise.resolve("Codex — GPT-6.1 Terra"),
        inspect: () =>
          Promise.resolve({
            pullRequest: repaired,
            currentBaseTip: base,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: { head: updated, baseTip: base, state: "current" as const },
            version: { head: updated, baseTip: base, state: "not-applicable" as const },
            review: {
              head: updated,
              reviewedHead: head,
              baseTip: base,
              reviewedBaseTip: base,
              reviewer: "Codex — GPT-6.3 Astra",
              independent: true,
              checks: "passed" as const,
              mergeable: "clean" as const,
              findings: { reviews: [], comments: [] },
            },
          }),
      };
      const finished = await directorCommand([
        "finish-pr",
        run.runId,
        handoff.key,
        handoff.handoffId,
      ], { director, prHandoffSource: finalSource });
      assertEquals((finished as { status: string }).status, "completed");
      const verified = await readRun(run.runId, director);
      assert("record" in verified);
      assertEquals(verified.record.assignments[0].pullRequest?.verifiedHead, updated);
      const nextItem = {
        ...item,
        pullRequest: repaired,
        branch: { head: updated, baseTip: base, state: "behind" as const },
        version: { head: updated, baseTip: base, state: "not-applicable" as const },
      };
      const nextPullRequests = {
        open: () => Promise.resolve([repaired]),
        read: () => Promise.resolve(repaired),
        baseTip: () => Promise.resolve(base),
      };
      const nextSource = {
        pullRequests: nextPullRequests,
        inspect: () => Promise.resolve(nextItem),
      };
      if (mode === "draft") {
        let currentHead = updated;
        const evidence = githubQueueSource(
          run.runId,
          director,
          {
            ...nextPullRequests,
            read: () => Promise.resolve({ ...repaired, head: currentHead }),
          },
          () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
          false,
          (_pr, _base, _record, _home, _run, _author, _claimed, repairPath) => {
            assertEquals(repairPath, checkout.path);
            return Promise.resolve({ activeAuthor: false, repairInProgress: false });
          },
          (path) => Promise.resolve(String(path)),
        );
        assertEquals((await evidence.inspect(repo, 7)).activeAuthor, false);
        currentHead = "9".repeat(40);
        assertEquals((await evidence.inspect(repo, 7)).activeAuthor, null);
      }
      calls.length = 0;
      const reused = await directorCommand(["prepare-repair-checkout", run.runId, repo, "7"], {
        director,
        queueSource: nextSource,
        repairCheckoutDependencies: {
          ...dependencies,
          absent: () => Promise.resolve(false),
          verify: () => Promise.resolve(updatedDigest),
          inspectWorker: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
        },
      }) as { path: string };
      assertEquals(reused.path, checkout.path);
      assertEquals(calls.includes("fetch"), false);
      assertEquals(calls.includes("worktree"), false);
      const nextHandoff = {
        ...handoffSource,
        ...nextSource,
        checkout: () => Promise.resolve(updatedDigest),
      };
      await directorCommand([
        "prepare-pr",
        run.runId,
        repo,
        "7",
        "fix-pr",
        "codex",
        "gpt-6.1-terra",
        "high",
        reused.path,
        "Repair the new finding.",
      ], { director, prHandoffSource: nextHandoff });
      saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.repairCheckouts?.map((claim) => claim.status), [
        "consumed",
        "consumed",
      ]);
    }));
}

Deno.test("unused repair checkout releases exactly once when source advances, preserves checkout and queue order, and recovers at save boundary", () =>
  withDirectorFixture(async (fx) => {
    const number = 1_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0];
    const olderNumber = number - 1;
    const newerNumber = number + 1;
    const checkoutPath = `/tmp/fix-pr-${number}`;
    const repo = "WebJamApps/web-jam-tools";
    await Deno.mkdir(checkoutPath); // Exclusive: never collide with an existing checkout.
    await using _cleanup = {
      async [Symbol.asyncDispose]() {
        await Deno.remove(checkoutPath, { recursive: true }).catch(() => {});
      },
    };
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const clock = new Date("2026-12-21T15:00:00.000Z");
    const director = fx.options(SESSION_A, {
      now: () => clock,
      readAgyProcesses: () => Promise.resolve([]),
    });
    const repoPath = await initRealRepairFixtureRepo(fx.env(SESSION_A).HOME, repo);
    await Deno.writeTextFile(join(repoPath, "README.md"), "base\n");
    await runRealGit(repoPath, ["add", "README.md"]);
    await runRealGit(repoPath, ["commit", "-m", "base"]);
    const oldTip = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
    await runRealGit(repoPath, ["checkout", "-b", "feature-source"]);
    await Deno.writeTextFile(join(repoPath, "feature.ts"), "export const v = 1;\n");
    await runRealGit(repoPath, ["add", "feature.ts"]);
    await runRealGit(repoPath, ["commit", "-m", "feature v1"]);
    const oldHead = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
    await runRealGit(repoPath, ["checkout", "dev"]);
    await Deno.writeTextFile(join(repoPath, "dev.txt"), "dev advance\n");
    await runRealGit(repoPath, ["add", "dev.txt"]);
    await runRealGit(repoPath, ["commit", "-m", "advance dev"]);
    const newTip = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
    await runRealGit(repoPath, ["checkout", "-b", "feature-rebased", "dev"]);
    await Deno.writeTextFile(join(repoPath, "feature.ts"), "export const v = 2;\n");
    await runRealGit(repoPath, ["add", "feature.ts"]);
    await runRealGit(repoPath, ["commit", "-m", "rebased feature v2"]);
    const newHead = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
    await runRealGit(repoPath, ["checkout", "dev"]);
    await runRealGit(repoPath, ["branch", "-D", "feature-source", "feature-rebased"]);
    // Create the real isolated repair worktree at checkoutPath on fix-pr/<number> at oldHead.
    await Deno.remove(checkoutPath);
    await runRealGit(repoPath, [
      "worktree",
      "add",
      "-b",
      `fix-pr/${number}`,
      checkoutPath,
      oldHead,
    ]);

    const mkPr = (num: number, headSha: string, baseSha: string, branch: string) => ({
      repository: repo,
      number: num,
      title: `PR ${num}`,
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: branch,
      head: headSha,
      base: baseSha,
      baseBranch: "dev",
    });
    let currentHead = oldHead;
    let currentTip = oldTip;
    let currentBranch = "feature";
    const allPrs = () => [
      mkPr(olderNumber, newHead, newTip, "older-feature"),
      mkPr(number, currentHead, oldTip, currentBranch),
      mkPr(newerNumber, newHead, newTip, "newer-feature"),
    ];
    const pullRequests = {
      open: () => Promise.resolve(allPrs()),
      read: (_r: string, n: number) => Promise.resolve(allPrs().find((p) => p.number === n)!),
      baseTip: () => Promise.resolve(currentTip),
      compare: (_r: string, left: string, right: string) =>
        Promise.resolve({
          base_commit: { sha: left },
          merge_base_commit: { sha: left === oldTip || right === newHead ? left : oldTip },
          status: left === right ? "identical" : "ahead",
        }),
    };
    const run = await startRun({ kind: "prs", repository: repo, goal: "PR queue" }, director);
    await refreshPullRequestRun(run.runId, pullRequests, director);

    // Reserve clean checkout via real git + verifiedPrCheckout (no worker launched).
    const initialSource = {
      pullRequests,
      inspect: (_r: string, n: number) => {
        const pr = allPrs().find((p) => p.number === n)!;
        return Promise.resolve({
          pullRequest: pr,
          currentBaseTip: currentTip,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: {
            head: pr.head,
            baseBranch: "dev",
            baseTip: currentTip,
            reportedBase: pr.base,
            reportedBaseState: pr.base === currentTip ? "current" as const : "ancestor" as const,
            state: pr.head === oldHead ? "behind" as const : "current" as const,
          },
          version: {
            head: pr.head,
            baseBranch: "dev",
            baseTip: currentTip,
            state: "not-applicable" as const,
          },
          review: {
            findings: { reviews: [], comments: [] },
            head: pr.head,
            baseBranch: "dev",
            baseTip: currentTip,
            reviewedHead: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        });
      },
    };
    const claimId = crypto.randomUUID();
    await reserveRepairCheckout(run.runId, {
      id: claimId,
      repository: repo,
      number,
      head: oldHead,
      headBranch: "feature",
      baseBranch: "dev",
      baseTip: oldTip,
      path: checkoutPath,
      status: "reserved",
    }, director);
    const { verifyRepairCheckout } = await import("../src/director/repair_checkout.ts");
    const savedDigest = await verifyRepairCheckout(repo, number, checkoutPath, oldHead, director);
    await advanceRepairCheckout(run.runId, claimId, "reserved", "created", savedDigest, director);

    // Simulate restart hold plus an unrelated PR hold that MUST stay intact.
    const unrelatedHold = `pr:${repo.toLowerCase()}#999999999`;
    const beforeAdvance = await readRun(run.runId, director);
    assert("record" in beforeAdvance);
    beforeAdvance.record.recoveryHolds = [`pr:${repo.toLowerCase()}#${number}`, unrelatedHold];
    await saveRecord(beforeAdvance.record, director);

    // Advance source head (rebased onto newTip -> now current with dev).
    currentHead = newHead;
    currentTip = newTip;

    const fakeGhFacts = (
      pr: Parameters<typeof githubQueueFacts>[0],
      baseTip: string,
      record: Parameters<typeof githubQueueFacts>[2],
      home: string,
      _run?: Parameters<typeof githubQueueFacts>[4],
      stoppedCheckout?: string | string[],
      claimedCheckout?: string,
      stoppedRepairCheckout?: string,
      claimedCheckoutHead?: string,
      finishingLinked?: boolean,
      settled?: Parameters<typeof githubQueueFacts>[10],
    ) =>
      githubQueueFacts(
        pr,
        baseTip,
        record,
        home,
        async (command, args, cwd) => {
          if (command === "git") {
            const result = await new Deno.Command("git", {
              args,
              cwd,
              stdin: "null",
              stdout: "piped",
              stderr: "null",
            }).output();
            return { code: result.code, stdout: new TextDecoder().decode(result.stdout) };
          }
          if (args[0] === "pr" && args[1] === "view") {
            return {
              code: 0,
              stdout: JSON.stringify({
                number: pr.number,
                state: "OPEN",
                headRefOid: pr.head,
                headRefName: pr.headBranch,
                headRepository: { nameWithOwner: pr.headRepository },
                baseRefName: pr.baseBranch,
                baseRefOid: pr.base,
                mergeable: "MERGEABLE",
                statusCheckRollup: [{
                  __typename: "CheckRun",
                  name: "build",
                  status: "COMPLETED",
                  conclusion: "SUCCESS",
                }],
                reviews: [],
                comments: [],
              }),
            };
          }
          if (args[0] === "api" && args[1].includes("/compare/")) {
            const pair = args[1].split("/compare/")[1];
            const [left] = pair.split("...");
            return {
              code: 0,
              stdout: JSON.stringify({
                base_commit: { sha: left },
                merge_base_commit: { sha: left },
                status: "ahead",
              }),
            };
          }
          if (args[0] === "api" && args[1] === `repos/${repo}`) {
            return { code: 0, stdout: JSON.stringify({ permissions: { push: true } }) };
          }
          throw new Error(`unexpected command ${command} ${args.join(" ")}`);
        },
        stoppedCheckout,
        claimedCheckout,
        stoppedRepairCheckout,
        claimedCheckoutHead,
        finishingLinked,
        settled,
      );

    // 1. Interruption BEFORE save rename leaves reservation intact and releases 0 times.
    let crashedBeforeRename = false;
    const interruptDirector = fx.options(SESSION_A, {
      now: () => clock,
      readAgyProcesses: () => Promise.resolve([]),
      beforeRename: () => {
        if (!crashedBeforeRename) {
          crashedBeforeRename = true;
          return Promise.reject(new Error("simulated crash before rename"));
        }
        return Promise.resolve();
      },
    });
    const reconcileSource = githubQueueSource(
      run.runId,
      director,
      pullRequests,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      true,
      fakeGhFacts,
      Deno.realPath,
      claimId,
    );
    // Exercise the installed process reader with a harmless local stand-in.
    const stub = join(fx.root, "agy");
    await Deno.writeTextFile(stub, "#!/bin/bash\nread -r -t 60 line\n", { mode: 0o700 });
    const child = new Deno.Command(stub, { cwd: checkoutPath, stdin: "piped" }).spawn();
    try {
      await assertRejects(
        () =>
          directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
            director: fx.options(SESSION_A, { now: () => clock }),
            queueSource: reconcileSource,
          }),
        Error,
        "worker process is active",
      );
    } finally {
      await child.stdin.close();
      await child.status;
    }
    const reconcileUnused = () =>
      directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
        director,
        queueSource: reconcileSource,
      });
    const tracked = join(checkoutPath, "feature.ts");
    const heldState = await Deno.readTextFile(runPaths(run.runId, director).state);
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      await runRealGit(checkoutPath, ["update-index", `--${flag}`, "feature.ts"]);
      await Deno.writeTextFile(tracked, `hidden ${flag}\n`);
      await assertRejects(reconcileUnused);
      assertEquals(await Deno.readTextFile(runPaths(run.runId, director).state), heldState);
      assertEquals(await Deno.readTextFile(tracked), `hidden ${flag}\n`);
      await runRealGit(checkoutPath, ["update-index", `--no-${flag}`, "feature.ts"]);
      await Deno.writeTextFile(tracked, "export const v = 1;\n");
    }
    const openFile = await Deno.open(tracked);
    try {
      await assertRejects(reconcileUnused, Error, "active writer");
      assertEquals(await Deno.readTextFile(runPaths(run.runId, director).state), heldState);
    } finally {
      openFile.close();
    }
    const approved = await readRun(run.runId, director);
    assert("record" in approved);
    approved.record.approvals.push({
      id: crypto.randomUUID(),
      action: "force-push",
      scope: "force-push",
      target: [repo + "#" + number, "feature", oldHead, "f".repeat(40), oldTip].join(" "),
      sessionId: SESSION_A,
      recordedAt: clock.toISOString(),
      consumedAt: clock.toISOString(),
    });
    await saveRecord(approved.record, director);
    await assertRejects(
      () =>
        directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
          director: interruptDirector,
          queueSource: reconcileSource,
        }),
      Error,
      "simulated crash before rename",
    );
    const afterCrash = await readRun(run.runId, director);
    assert("record" in afterCrash);
    assertEquals(afterCrash.record.repairCheckouts?.[0].status, "created");
    assertEquals(afterCrash.record.repairCheckouts?.[0].release, undefined);
    assertEquals(afterCrash.record.recoveryHolds, [
      `pr:${repo.toLowerCase()}#${number}`,
      unrelatedHold,
    ]);

    // The save itself refuses an answer that does not name the claimed branch.
    for (const headBranch of ["renamed", "feature..bad", undefined]) {
      const live = { ...mkPr(number, newHead, newTip, "feature"), headBranch };
      await assertRejects(
        () =>
          releaseUnusedRepairCheckout(
            run.runId,
            afterCrash.record,
            claimId,
            live,
            newTip,
            () => Promise.resolve(),
            director,
          ),
        Error,
        "cannot be released",
      );
    }
    // Without a readable name in the claim, only the tracked one shows what it was made for.
    for (const claimed of [undefined, "feature..bad"]) {
      for (const [tracked, named] of [["feature", "renamed"], [undefined, "feature"]]) {
        const older = structuredClone(afterCrash.record);
        older.repairCheckouts![0].headBranch = claimed;
        older.pullRequests!.find((item) => item.pullRequest.number === number)!
          .pullRequest.headBranch = tracked;
        await assertRejects(
          () =>
            releaseUnusedRepairCheckout(
              run.runId,
              older,
              claimId,
              mkPr(number, newHead, newTip, named!),
              newTip,
              () => Promise.resolve(),
              director,
            ),
          Error,
          "cannot be released",
        );
      }
    }

    // A new list never gives an older claim another branch, however often it is read.
    const legacy = structuredClone(afterCrash.record);
    delete legacy.repairCheckouts![0].headBranch;
    await saveRecord(legacy, director);
    for (currentBranch of ["renamed", "renamed", "feature"]) {
      await refreshPullRequestRun(run.runId, pullRequests, director);
      const listed = await readRun(run.runId, director);
      assert("record" in listed);
      const [{ status, headBranch }] = listed.record.repairCheckouts!;
      assertEquals([status, headBranch], ["created", "feature"]);
      if (currentBranch === "feature") break;
      await assertRejects(
        () =>
          directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
            director,
            queueSource: reconcileSource,
          }),
        Error,
        "cannot be established",
      );
    }

    // 2. Reconcile twice -> exactly 1 release; second call finds saved result without rewriting.
    let releases = 0;
    const first = await directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
      director,
      queueSource: reconcileSource,
    }) as { status: string; released: boolean; head: string; baseTip: string; claimId: string };
    if (first.released) releases++;
    assertEquals(first.status, "released");
    assertEquals(first.released, true);
    assertEquals(first.head, newHead);
    assertEquals(first.baseTip, newTip);
    const stateAfterFirst = await Deno.readTextFile(runPaths(run.runId, director).state);

    const second = await directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
      director,
      queueSource: reconcileSource,
    }) as { status: string; released: boolean; head: string; baseTip: string; claimId: string };
    if (second.released) releases++;
    assertEquals(second.status, "released");
    assertEquals(second.released, false);
    assertEquals(second.head, newHead);
    assertEquals(second.baseTip, newTip);
    assertEquals(releases, 1);
    const stateAfterSecond = await Deno.readTextFile(runPaths(run.runId, director).state);
    assertEquals(stateAfterSecond, stateAfterFirst);

    // Inspect saved record: outcome on original attempt, unrelated hold preserved, queue order kept.
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.repairCheckouts?.length, 1);
    assertEquals(saved.record.repairCheckouts?.[0].status, "cancelled");
    assertEquals(saved.record.repairCheckouts?.[0].release?.reason, "source-head-changed");
    assertEquals(saved.record.repairCheckouts?.[0].release?.observedHead, newHead);
    assertEquals(saved.record.repairCheckouts?.[0].release?.observedBaseTip, newTip);
    assertEquals(saved.record.recoveryHolds, [unrelatedHold]);
    assertEquals(
      saved.record.pullRequests?.map((item) => item.pullRequest.number),
      [olderNumber, number, newerNumber],
    );

    // Original checkout on disk is preserved unchanged at oldHead.
    assertEquals(await runRealGit(checkoutPath, ["rev-parse", "HEAD"]), oldHead);
    assertEquals(
      await runRealGit(checkoutPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      `fix-pr/${number}`,
    );
    assertEquals(
      await Deno.readTextFile(join(checkoutPath, "feature.ts")),
      "export const v = 1;\n",
    );

    // Queue reassessment returns the updated PR straight to "review" in queue order!
    const normalQueueSource = githubQueueSource(
      run.runId,
      director,
      pullRequests,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      fakeGhFacts,
      Deno.realPath,
      undefined,
      undefined,
      verifyRepairCheckout,
      undefined,
      idleRepairCheckout(repo, number, oldHead),
    );
    const queue = await refreshReviewQueue(run.runId, normalQueueSource, undefined, director);
    assertEquals(
      queue.items.map((item) => [item.number, item.action]),
      [[olderNumber, "review"], [number, "review"], [newerNumber, "review"]],
      queue.items.find((item) => item.number === number)?.reason,
    );
    // Keep unused helper reference clear.
    void initialSource;
  }));

for (
  const deniedCase of [
    "second-owner-assignment",
    "second-owner-checkout",
    "wrong-coordinator",
    "possible-launch-codex",
    "possible-launch-claude",
    "possible-launch-agy",
    "possible-launch-process",
    "consumed-claim",
    "changed-index",
    "separate-patch-sibling",
    "separate-patch-checkpoint",
    "local-edits-unstaged",
    "local-edits-untracked",
    "local-edits-commit",
    "pending-write-review-post",
    "pending-write-force-push",
    "pending-write-comment-file",
    "unreadable-checkout",
    "unreadable-remote-read",
    "unreadable-remote-basetip",
    "unreadable-remote-inspect",
    "remote-blocked-assessment",
  ] as const
) {
  Deno.test(`unused repair checkout release denies or fails closed (${deniedCase})`, () =>
    withDirectorFixture(async (fx) => {
      const number = 1_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0];
      const checkoutPath = `/tmp/fix-pr-${number}`;
      const siblingPatch = `/tmp/fix-pr-${number}-review.patch`;
      const siblingComment = `/tmp/fix-pr-${number}-comment.md`;
      const repo = "WebJamApps/web-jam-tools";
      await Deno.mkdir(checkoutPath);
      await using _cleanup = {
        async [Symbol.asyncDispose]() {
          await Deno.remove(checkoutPath, { recursive: true }).catch(() => {});
          await Deno.remove(siblingPatch).catch(() => {});
          await Deno.remove(siblingComment).catch(() => {});
        },
      };
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "prs web-jam-tools");
      let agyProcs: Array<{ pid: number; cwd?: string }> = [];
      const director = fx.options(SESSION_A, {
        readAgyProcesses: () => Promise.resolve(agyProcs),
      });
      const repoPath = await initRealRepairFixtureRepo(fx.env(SESSION_A).HOME, repo);
      await Deno.writeTextFile(join(repoPath, "a.ts"), "export const a = 1;\n");
      await runRealGit(repoPath, ["add", "a.ts"]);
      await runRealGit(repoPath, ["commit", "-m", "init"]);
      const oldTip = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
      await runRealGit(repoPath, ["checkout", "-b", "src"]);
      await Deno.writeTextFile(join(repoPath, "b.ts"), "export const b = 1;\n");
      await runRealGit(repoPath, ["add", "b.ts"]);
      await runRealGit(repoPath, ["commit", "-m", "head1"]);
      const oldHead = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
      await Deno.writeTextFile(join(repoPath, "b.ts"), "export const b = 2;\n");
      await runRealGit(repoPath, ["add", "b.ts"]);
      await runRealGit(repoPath, ["commit", "-m", "head2"]);
      const newHead = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
      await runRealGit(repoPath, ["checkout", "dev"]);
      await runRealGit(repoPath, ["branch", "-D", "src"]);
      await Deno.remove(checkoutPath);
      await runRealGit(
        repoPath,
        ["worktree", "add", "-b", `fix-pr/${number}`, checkoutPath, oldHead],
      );

      const oldPr = {
        repository: repo,
        number,
        title: "PR",
        state: "open" as const,
        draft: false,
        owner: "author",
        headRepository: repo,
        headBranch: "feature",
        head: oldHead,
        base: oldTip,
        baseBranch: "dev",
      };
      const newPr = { ...oldPr, head: newHead };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
      await refreshPullRequestRun(run.runId, {
        open: () => Promise.resolve([oldPr]),
        read: () => Promise.resolve(oldPr),
        baseTip: () => Promise.resolve(oldTip),
      }, director);
      const claimId = crypto.randomUUID();
      await reserveRepairCheckout(run.runId, {
        id: claimId,
        repository: repo,
        number,
        head: oldHead,
        headBranch: "feature",
        baseBranch: "dev",
        baseTip: oldTip,
        path: checkoutPath,
        status: "reserved",
      }, director);
      const { verifyRepairCheckout } = await import("../src/director/repair_checkout.ts");
      const digest = await verifyRepairCheckout(repo, number, checkoutPath, oldHead, director);
      await advanceRepairCheckout(run.runId, claimId, "reserved", "created", digest, director);

      let caller = director;
      const stored = await readRun(run.runId, director);
      assert("record" in stored);
      if (deniedCase === "second-owner-assignment" || deniedCase === "second-owner-checkout") {
        await fx.session(SESSION_B);
        await fx.invocation(SESSION_B, "urgent issues web-jam-tools");
        const otherDir = fx.options(SESSION_B);
        const otherRun = await startRun(
          { kind: "urgent", repository: repo, goal: "Other" },
          otherDir,
        );
        const otherSaved = await readRun(otherRun.runId, otherDir);
        assert("record" in otherSaved);
        if (deniedCase === "second-owner-assignment") {
          otherSaved.record.assignments.push({
            key: `pr:${repo}#${number}`,
            repository: repo,
            number,
            targetKind: "pr",
            skill: "fix-pr",
            worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
            status: "intended",
            handoffs: [{ id: crypto.randomUUID(), intendedAt: new Date().toISOString() }],
            pullRequest: { number },
            worktree: checkoutPath,
            prAction: {
              head: oldHead,
              baseBranch: "dev",
              baseTip: oldTip,
              promptDigest: "f".repeat(64),
              worktree: checkoutPath,
              worktreeDigest: digest,
              action: "repair-base",
              reviewer: "Astra",
            },
          });
        } else {
          otherSaved.record.repairCheckouts = [{
            id: crypto.randomUUID(),
            repository: repo,
            number,
            head: oldHead,
            baseBranch: "dev",
            baseTip: oldTip,
            path: checkoutPath,
            status: "reserved",
          }];
        }
        await saveRecord(otherSaved.record, otherDir);
      } else if (deniedCase === "wrong-coordinator") {
        await fx.session(SESSION_B);
        await fx.invocation(SESSION_B, "prs web-jam-tools");
        caller = fx.options(SESSION_B, { readAgyProcesses: () => Promise.resolve([]) });
      } else if (
        deniedCase === "possible-launch-codex" ||
        deniedCase === "possible-launch-claude" ||
        deniedCase === "possible-launch-agy"
      ) {
        const worker = deniedCase === "possible-launch-codex"
          ? { tool: "codex" as const, model: "gpt-6.1-terra", effort: "high" }
          : deniedCase === "possible-launch-claude"
          ? {
            tool: "claude-code" as const,
            model: "claude-sonnet-5-5",
            effort: "high",
            ultracode: false,
          }
          : { tool: "agy" as const, model: "gemini-4-hydrogen-high", effort: "high" };
        stored.record.assignments.push({
          key: `pr:${repo}#${number}`,
          repository: repo,
          number,
          targetKind: "pr",
          skill: "fix-pr",
          worker,
          status: "intended",
          handoffs: [{ id: crypto.randomUUID(), intendedAt: new Date().toISOString() }],
          pullRequest: { number },
          worktree: checkoutPath,
          prAction: {
            head: oldHead,
            baseBranch: "dev",
            baseTip: oldTip,
            promptDigest: "f".repeat(64),
            worktree: checkoutPath,
            worktreeDigest: digest,
            action: "repair-base",
            reviewer: "Astra",
          },
        });
        await saveRecord(stored.record, director);
      } else if (deniedCase === "possible-launch-process") {
        agyProcs = [{ pid: 999999, cwd: checkoutPath }];
      } else if (deniedCase === "consumed-claim") {
        stored.record.repairCheckouts![0].status = "consumed";
        await saveRecord(stored.record, director);
      } else if (deniedCase === "changed-index") {
        // Stage a change in index then restore working tree so ONLY the index differs from HEAD.
        await Deno.writeTextFile(join(checkoutPath, "b.ts"), "export const b = 99;\n");
        await runRealGit(checkoutPath, ["add", "b.ts"]);
        await Deno.writeTextFile(join(checkoutPath, "b.ts"), "export const b = 1;\n");
      } else if (deniedCase === "separate-patch-sibling") {
        await Deno.writeTextFile(siblingPatch, "diff --git a/b.ts b/b.ts\n");
      } else if (deniedCase === "separate-patch-checkpoint") {
        const cpDir = join(runPaths(run.runId, director).dir, "checkpoints", `fix-pr-${number}`);
        await Deno.mkdir(cpDir, { recursive: true });
        await Deno.writeTextFile(join(cpDir, "review.patch"), "diff --git a/b.ts b/b.ts\n");
      } else if (deniedCase === "local-edits-unstaged") {
        await Deno.writeTextFile(join(checkoutPath, "b.ts"), "export const b = 42;\n");
      } else if (deniedCase === "local-edits-untracked") {
        await Deno.writeTextFile(join(checkoutPath, "notes.ts"), "export const n = 1;\n");
      } else if (deniedCase === "local-edits-commit") {
        await Deno.writeTextFile(join(checkoutPath, "c.ts"), "export const c = 1;\n");
        await runRealGit(checkoutPath, ["add", "c.ts"]);
        await runRealGit(checkoutPath, ["commit", "-m", "local unpublished commit"]);
      } else if (deniedCase === "pending-write-review-post") {
        stored.record.reviewPosts = [{
          key: `pr:${repo}#${number}`,
          handoffId: crypto.randomUUID(),
          sessionId: SESSION_A,
          reviewer: "Codex — GPT-6.3 Astra",
          head: oldHead,
          baseBranch: "dev",
          baseTip: oldTip,
          bodyDigest: "e".repeat(64),
          status: "posting",
        }];
        await saveRecord(stored.record, director);
      } else if (deniedCase === "pending-write-force-push") {
        stored.record.approvals.push({
          id: crypto.randomUUID(),
          action: "force-push",
          target: `${repo}#${number} feature ${oldHead}`,
          scope: "force-push",
          sessionId: SESSION_A,
          recordedAt: new Date().toISOString(),
        });
        await saveRecord(stored.record, director);
      } else if (deniedCase === "pending-write-comment-file") {
        await Deno.writeTextFile(siblingComment, "Prepared comment\n");
      } else if (deniedCase === "unreadable-checkout") {
        await Deno.remove(checkoutPath, { recursive: true });
      }

      const stateBefore = await Deno.readTextFile(runPaths(run.runId, director).state);
      const source = {
        pullRequests: {
          open: () => Promise.resolve([newPr]),
          read: () =>
            deniedCase === "unreadable-remote-read"
              ? Promise.reject(new Error("GitHub 503"))
              : Promise.resolve(newPr),
          baseTip: () =>
            deniedCase === "unreadable-remote-basetip"
              ? Promise.reject(new Error("base tip unreadable"))
              : Promise.resolve(oldTip),
        },
        inspect: () => {
          if (deniedCase === "unreadable-remote-inspect") {
            return Promise.reject(new Error("inspect failed"));
          }
          return Promise.resolve({
            pullRequest: newPr,
            currentBaseTip: oldTip,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: {
              head: newHead,
              baseBranch: "dev",
              baseTip: oldTip,
              reportedBase: oldTip,
              reportedBaseState: "current" as const,
              state: deniedCase === "remote-blocked-assessment"
                ? "unknown" as const
                : "current" as const,
            },
            version: {
              head: newHead,
              baseBranch: "dev",
              baseTip: oldTip,
              state: "not-applicable" as const,
            },
            review: {
              findings: { reviews: [], comments: [] },
              head: newHead,
              baseBranch: "dev",
              baseTip: oldTip,
              reviewedHead: "",
              reviewedBaseTip: "",
              reviewer: "",
              independent: null,
              checks: "passed" as const,
              mergeable: "clean" as const,
            },
          });
        },
      };

      await assertRejects(() =>
        directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
          director: caller,
          queueSource: source,
        })
      );
      const stateAfter = await Deno.readTextFile(runPaths(run.runId, director).state);
      assertEquals(stateAfter, stateBefore);
    }));
}

Deno.test("two restarts and a coordinator takeover reuse the created checkout after hook rotation", () =>
  withDirectorFixture(async (fx) => {
    const { reserve, queue, runId, id, options, digest, log, pr, path, write } =
      await publicationQueue(fx);
    await reserve();
    const reconcile = (owner = options, source = queue()) =>
      reconcileRepairCheckout(runId, id, source, owner, {
        checkoutIdle: () => Promise.resolve(true),
        verify: () => Promise.resolve(digest),
        git: (_cwd, args) =>
          Promise.resolve({ code: 0, stdout: args[0] === "symbolic-ref" ? "fix-pr/7" : fx.root }),
      });
    for (let i = 0; i < 2; i++) {
      assertEquals((await reconcile()).status, "created");
      assertEquals((await queue().inspect(pr.repository, 7)).branch?.state, "behind");
      assertEquals(await Deno.readTextFile(log), '{"conversationId":"other"}');
    }
    const claude = new ClaudeSession(fx, crypto.randomUUID());
    await claude.start(`resume ${runId}`);
    const next = claude.options({ readAgyProcesses: () => Promise.resolve([]) }, {
      AGY_HOOK_RECORD_PATH: log,
    });
    const resumed = await resumeRun(runId, next);
    assert(resumed.kind === "resumed");
    assertEquals(resumed.previousCoordinator?.sessionId, SESSION_B);
    assertEquals(resumed.record.coordinator.sessionId, claude.id);
    assertEquals(resumed.record.repairCheckouts?.[0].id, id);
    await assertRejects(() => reconcile(), Error, "does not own the active run");
    const inspect = localRecoverySource(next, { checkoutIdle: () => Promise.resolve(true) });
    const successor = () => reconcile(next, queue(true, inspect, next));
    assertEquals((await successor()).status, "created");
    await Deno.writeTextFile(path, "{bad");
    await assertRejects(successor);
    await write();
    assertEquals((await successor()).status, "created");
    await Deno.writeTextFile(log, "{bad");
    await assertRejects(successor);
    assert(
      (await queue(false, inspect, next).inspect(pr.repository, 7)).obstacle?.includes(
        "Antigravity",
      ),
    );
    const saved = await readRun(runId, next);
    assert("record" in saved);
    assertEquals(saved.record.repairCheckouts?.map((c) => [c.id, c.status]), [[id, "created"]]);
    assertEquals(saved.record.assignments, []);
    assertEquals(saved.record.approvals, []);
  }));

Deno.test("a changed publication cannot reserve a repair even if both inspections find a finished turn", () =>
  withDirectorFixture(async (fx) => {
    const { queue, options, runId, pr, steps, write } = await publicationQueue(fx);
    const source = queue();
    let reads = 0;
    await assertRejects(
      () =>
        prepareRepairCheckout(runId, pr.repository, 7, {
          ...source,
          inspect: async (...args) => {
            const item = await source.inspect(...args);
            if (++reads === 1) {
              steps[4].content = "Replaced response";
              await write();
            }
            return item;
          },
        }, options),
      Error,
      "before reserving",
    );
    const saved = await readRun(runId, options);
    assert("record" in saved);
    assertEquals(saved.record.repairCheckouts ?? [], []);
    assertEquals(reads, 2);
  }));

Deno.test("repository PR queue forward base advance clears only its hold and stale receipt, and refuses cross-substitution, obsolete repairs, pending writes and possible launches", () =>
  withDirectorFixture(async (fx) => {
    const number = 1_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0];
    const checkoutPath = `/tmp/fix-pr-${number}`;
    const siblingPatch = `/tmp/fix-pr-${number}.patch`;
    const siblingComment = `/tmp/fix-pr-${number}-comment.md`;
    const repo = "WebJamApps/web-jam-tools";
    await Deno.mkdir(checkoutPath);
    await using _cleanup = {
      async [Symbol.asyncDispose]() {
        await Deno.remove(checkoutPath, { recursive: true }).catch(() => {});
        await Deno.remove(siblingPatch).catch(() => {});
        await Deno.remove(siblingComment).catch(() => {});
      },
    };
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    let agyProcs: Array<{ pid: number; cwd?: string }> = [];
    const directorA = fx.options(SESSION_A, {
      readAgyProcesses: () => Promise.resolve(agyProcs),
    });
    const repoPath = await initRealRepairFixtureRepo(fx.env(SESSION_A).HOME, repo);
    await Deno.writeTextFile(join(repoPath, "README.md"), "base\n");
    await runRealGit(repoPath, ["add", "README.md"]);
    await runRealGit(repoPath, ["commit", "-m", "base"]);
    const oldTip = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
    await runRealGit(repoPath, ["checkout", "-b", "feature-src"]);
    await Deno.writeTextFile(join(repoPath, "work.ts"), "export const x = 1;\n");
    await runRealGit(repoPath, ["add", "work.ts"]);
    await runRealGit(repoPath, ["commit", "-m", "feature"]);
    const head = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
    await runRealGit(repoPath, ["checkout", "dev"]);
    await Deno.writeTextFile(join(repoPath, "dev.txt"), "advance\n");
    await runRealGit(repoPath, ["add", "dev.txt"]);
    await runRealGit(repoPath, ["commit", "-m", "advance dev"]);
    const newTip = await runRealGit(repoPath, ["rev-parse", "HEAD"]);
    await runRealGit(repoPath, ["branch", "-D", "feature-src"]);
    await Deno.remove(checkoutPath);
    await runRealGit(repoPath, [
      "worktree",
      "add",
      "-b",
      `fix-pr/${number}`,
      checkoutPath,
      head,
    ]);

    const pr = {
      repository: repo,
      number,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base: oldTip,
      baseBranch: "dev",
    };
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, directorA);
    let currentTip = oldTip;
    let branchState: "behind" | "current" = "behind";
    const pullRequests = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(currentTip),
      compare: (_r: string, left: string, right: string) =>
        Promise.resolve({
          base_commit: { sha: left },
          merge_base_commit: { sha: left === oldTip && right === newTip ? oldTip : head },
          status: left === oldTip && right === newTip ? "ahead" : "diverged",
        }),
    };
    await refreshPullRequestRun(run.runId, pullRequests, directorA);
    const claimId = crypto.randomUUID();
    await reserveRepairCheckout(run.runId, {
      id: claimId,
      repository: repo,
      number,
      head,
      headBranch: "feature",
      baseBranch: "dev",
      baseTip: oldTip,
      path: checkoutPath,
      status: "reserved",
    }, directorA);
    const { verifyRepairCheckout } = await import("../src/director/repair_checkout.ts");
    const savedDigest = await verifyRepairCheckout(repo, number, checkoutPath, head, directorA);
    await advanceRepairCheckout(run.runId, claimId, "reserved", "created", savedDigest, directorA);

    // Add holds and review receipts (one stale for this PR, one for another PR).
    const prHold = `pr:${repo.toLowerCase()}#${number}`;
    const unrelatedHold = `pr:${repo.toLowerCase()}#888`;
    const seeded = await readRun(run.runId, directorA);
    assert("record" in seeded);
    seeded.record.recoveryHolds = [prHold, unrelatedHold];
    seeded.record.reviewReceipts = [
      {
        repository: repo,
        number,
        head,
        baseBranch: "dev",
        baseTip: oldTip,
        reviewer: "Codex — GPT-6.3 Astra",
        approved: false,
      },
      {
        repository: repo,
        number: 888,
        head,
        baseBranch: "dev",
        baseTip: oldTip,
        reviewer: "Codex — GPT-6.3 Astra",
        approved: true,
      },
    ];
    await saveRecord(seeded.record, directorA);
    const cleanSnapshot = structuredClone(seeded.record);

    currentTip = newTip;
    const source = {
      pullRequests,
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: currentTip,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: {
            head,
            baseBranch: "dev",
            baseTip: currentTip,
            reportedBase: oldTip,
            reportedBaseState: "ancestor" as const,
            state: branchState,
          },
          version: {
            head,
            baseBranch: "dev",
            baseTip: currentTip,
            state: "not-applicable" as const,
          },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            baseBranch: "dev",
            baseTip: currentTip,
            reviewedHead: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
    };

    // 1. PR queue NEVER substitutes reviewQueue.issueLinks when record.pullRequests lacks this PR.
    const noTracked = structuredClone(cleanSnapshot);
    noTracked.pullRequests = [];
    noTracked.reviewQueue = {
      limit: 4,
      items: [],
      issueLinks: [{
        issues: [{ repo, number: 1 }],
        repository: repo,
        number,
        head,
        headBranch: "feature",
        headRepository: repo,
        baseBranch: "dev",
        reportedBase: oldTip,
        baseTip: oldTip,
        draft: false,
        owners: [run.runId],
      }],
    };
    await saveRecord(noTracked, directorA);
    await assertRejects(
      () =>
        directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
          director: directorA,
          queueSource: source,
        }),
      Error,
      "original repair references cannot be verified",
    );
    await saveRecord(cleanSnapshot, directorA);

    // 2. An obsolete repair is released once, preserving unrelated holds.
    branchState = "current";
    const obsolete = await directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
      director: directorA,
      queueSource: source,
    }) as { status: string };
    assertEquals(obsolete.status, "released");
    const afterObsolete = await readRun(run.runId, directorA);
    assert("record" in afterObsolete);
    assertEquals(afterObsolete.record.repairCheckouts?.[0].status, "cancelled");
    assertEquals(afterObsolete.record.recoveryHolds, [unrelatedHold]);
    await saveRecord(cleanSnapshot, directorA);
    branchState = "behind";

    agyProcs = [{ pid: 999999, cwd: checkoutPath }];
    await assertRejects(
      () =>
        directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
          director: directorA,
          queueSource: source,
        }),
      Error,
      "worker process is active",
    );
    agyProcs = [];

    await Deno.writeTextFile(siblingPatch, "diff --git a/work.ts b/work.ts\n");
    await assertRejects(
      () =>
        directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
          director: directorA,
          queueSource: source,
        }),
      Error,
      "Separate repair patches",
    );
    await Deno.remove(siblingPatch);

    await Deno.writeTextFile(siblingComment, "Prepared comment\n");
    await assertRejects(
      () =>
        directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
          director: directorA,
          queueSource: source,
        }),
      Error,
      "Pending local repair artifacts",
    );
    await Deno.remove(siblingComment);

    await Deno.writeTextFile(join(checkoutPath, "work.ts"), "export const x = 2;\n");
    await runRealGit(checkoutPath, ["add", "work.ts"]);
    await Deno.writeTextFile(join(checkoutPath, "work.ts"), "export const x = 1;\n");
    await assertRejects(
      () =>
        directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
          director: directorA,
          queueSource: source,
        }),
      Error,
      "PR checkout cannot be verified",
    );
    await runRealGit(checkoutPath, ["reset", "HEAD", "--", "work.ts"]);

    // 3. Claude Code coordinator takes over and refreshes cleanly on the same Deno command.
    const claude = new ClaudeSession(fx, crypto.randomUUID());
    await claude.start(`resume ${run.runId}`);
    const directorClaude = claude.options({ readAgyProcesses: () => Promise.resolve([]) });
    const resumed = await resumeRun(run.runId, directorClaude);
    assert(resumed.kind === "resumed");

    const refreshed = await directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
      director: directorClaude,
      queueSource: source,
    }) as { status: string; claimId: string; baseTip: string };
    assertEquals(refreshed.status, "created");
    assertEquals(refreshed.baseTip, newTip);
    const after = await readRun(run.runId, directorClaude);
    assert("record" in after);
    assertEquals(after.record.recoveryHolds, [unrelatedHold]);
    assertEquals(after.record.reviewReceipts?.map((r) => r.number), [888]);
    assertEquals(after.record.repairCheckouts?.map((c) => [c.status, c.baseTip]), [
      ["cancelled", oldTip],
      ["created", newTip],
    ]);
    assertEquals(await runRealGit(checkoutPath, ["rev-parse", "HEAD"]), head);
  }));

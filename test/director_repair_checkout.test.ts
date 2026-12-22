import { assert, assertEquals, assertRejects } from "@std/assert";
import { repairDestination } from "../src/director/pr_worktree_progress.ts";
import { directorCommand } from "../scripts/director.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import {
  claimPullRequestAction,
  completePrRun,
  recordOutcome,
  refreshPullRequestRun,
  reserveRepairCheckout,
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
        headBranch: mode === "missing" ? undefined : "feature",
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
      let inspections = 0;
      const source = {
        pullRequests,
        inspect: () =>
          Promise.resolve(
            mode === "changed" && ++inspections > 1
              ? { ...item, pullRequest: { ...pr, head: "9".repeat(40) } }
              : item,
          ),
      };
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
      const calls: string[] = [];
      let verifyFails = mode === "checkout-interrupted";
      const dependencies = {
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
        const result = await directorCommand(["reconcile-repair-checkout", run.runId, claimId], {
          director: next,
          queueSource: source,
          repairCheckoutDependencies: dependencies,
        }) as { status: string };
        assertEquals(result.status, "created");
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
      await assertRejects(inspectDestination, Error, "Unverified repair destination");
      record.repairCheckouts![0].headBranch = "feature";
      assertEquals(await inspectDestination(), {
        repository: repo,
        branch: "feature",
        target: "dev",
        targetTip: base,
        remote: head,
        pr: 7,
      });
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

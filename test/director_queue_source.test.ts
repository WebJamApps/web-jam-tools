import { publicationQueue } from "./support/completed_agy.ts";
import { localRecoverySource } from "../src/director/recovery_source.ts";
import { reviewQueue } from "../src/director/review_queue.ts";
import { assert, assertEquals } from "@std/assert";
import { githubQueueSource } from "../src/director/queue_source.ts";
import { directorCommand } from "../scripts/director.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import {
  advanceRepairCheckout,
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  refreshPullRequestRun,
  reserveRepairCheckout,
  startRun,
} from "../src/director/run.ts";
import type { SavedQueue } from "../src/director/review_queue.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { join } from "@std/path";
import {
  SESSION_A,
  SESSION_B,
  SESSION_C,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("a finished author's verified draft can be reviewed while unknown drafts remain held", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
    const options = fx.options(SESSION_A), repository = "WebJamApps/web-jam-tools";
    const run = await startRun({ kind: "urgent", repository, goal: "Urgent work" }, options);
    const claim = await claimAssignment(run.runId, {
      repository,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
    }, options);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      sessionRef: "worker",
      reportedModel: "gemini-4-hydrogen-high",
      observedEffort: "high",
      turnStatus: "finished",
    }, options);
    const digest = "d".repeat(64), head = "a".repeat(40), base = "b".repeat(40);
    await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
      worktree: fx.root,
      worktreeDigest: digest,
    }, options);
    await directorCommand(["observe-issue-pr", run.runId, claim.key, "7"], {
      director: options,
      issuePrSource: {
        stopped: () => Promise.resolve(true),
        author: () => Promise.resolve("agy — Gemini Hydrogen"),
        inspect: () => Promise.resolve({ head, base, draft: true, worktreeDigest: digest }),
      },
    });
    const pr = {
      repository,
      number: 7,
      title: "Draft",
      state: "open" as const,
      draft: true,
      owner: "author",
      headRepository: repository,
      headBranch: "feature",
      head,
      base,
      baseBranch: "dev",
    };
    const pulls = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    };
    let checked = false;
    const source = githubQueueSource(
      run.runId,
      options,
      pulls,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      (_pr, _base, _record, _home, _run, checkout) => {
        assertEquals(checkout, fx.root);
        checked = true;
        return Promise.resolve({
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            head,
            baseTip: base,
            reviewedHead: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
            findings: { reviews: [], comments: [] },
          },
        });
      },
    );
    assertEquals((await source.inspect(repository, 7)).activeAuthor, false);
    assertEquals(checked, true);
    assertEquals(
      (await refreshReviewQueue(run.runId, source, undefined, options)).items[0].action,
      "review",
    );
    pr.head = "e".repeat(40);
    checked = false;
    assertEquals((await source.inspect(repository, 7)).activeAuthor, null);
    assertEquals(checked, false);
    pr.head = head;
    const unknown = githubQueueSource(
      run.runId,
      options,
      pulls,
      () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
    );
    assertEquals((await unknown.inspect(repository, 7)).activeAuthor, null);
    assertEquals(
      (await refreshReviewQueue(run.runId, unknown, undefined, options)).items[0].action,
      "blocked",
    );
    assertEquals(pr.draft, true);
  }));

for (const tool of ["agy", "codex"] as const) {
  Deno.test(`a draft with a stopped ${tool} owner preserves its worker for continuation`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
      const options = fx.options(SESSION_A);
      const repository = "WebJamApps/web-jam-tools";
      if (tool === "codex") {
        await fx.session(SESSION_B, {
          model: "gpt-6.1-terra",
          meta: {
            source: {
              subagent: {
                thread_spawn: { parent_thread_id: SESSION_A, agent_path: "/root/worker" },
              },
            },
          },
        });
      }
      const run = await startRun({ kind: "urgent", repository, goal: "Urgent work" }, options);
      const claim = await claimAssignment(run.runId, {
        repository,
        number: 2355,
        skill: "work-issue",
        worker: {
          tool,
          model: tool === "agy" ? "gemini-4-hydrogen-high" : "gpt-6.1-terra",
          effort: "high",
        },
      }, options);
      await recordOutcome(run.runId, claim.key, claim.handoffId, {
        sessionRef: tool === "agy" ? "session" : SESSION_B,
        reportedModel: tool === "agy" ? "gemini-4-hydrogen-high" : "gpt-6.1-terra",
        observedEffort: "high",
        turnStatus: "finished",
      }, options);
      await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
        worktree: "/tmp/example",
        worktreeDigest: "d".repeat(64),
        pullRequest: { number: 7 },
      }, options);
      const pr = {
        repository,
        number: 7,
        title: "Draft",
        state: "open" as const,
        draft: true,
        owner: "author",
        headRepository: repository,
        headBranch: "feature",
        head: "a".repeat(40),
        base: "b".repeat(40),
        baseBranch: "dev",
      };
      const pullRequests = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(pr.base),
      };
      const source = githubQueueSource(
        run.runId,
        options,
        pullRequests,
        () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      );
      assertEquals(
        (await refreshReviewQueue(run.runId, source, undefined, options)).items[0].action,
        "resume-author",
      );
      if (tool === "codex") {
        await fx.session(SESSION_B, {
          model: "gpt-6.1-terra",
          meta: {
            source: {
              subagent: {
                thread_spawn: { parent_thread_id: SESSION_C, agent_path: "/root/worker" },
              },
            },
          },
        });
        assertEquals(
          (await refreshReviewQueue(run.runId, source, undefined, options)).items[0].action,
          "active",
        );
      }
      const unknown = githubQueueSource(
        run.runId,
        options,
        pullRequests,
        () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
      );
      assertEquals(
        (await refreshReviewQueue(run.runId, unknown, undefined, options)).items[0].action,
        "active",
      );
    }));
}

Deno.test("queue source scopes stale-head checkout inspection to reconciliation and reassesses released checkouts in queue order", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const options = fx.options(SESSION_A), repository = "WebJamApps/web-jam-tools";
    const oldHead = "a".repeat(40), newHead = "e".repeat(40);
    const oldTip = "b".repeat(40), newTip = "c".repeat(40);
    const digest = "d".repeat(64);
    const pr6 = {
      repository,
      number: 6,
      title: "Older PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "older",
      head: newHead,
      base: newTip,
      baseBranch: "dev",
    };
    const pr7 = {
      repository,
      number: 7,
      title: "Target PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "feature",
      head: oldHead,
      base: oldTip,
      baseBranch: "dev",
    };
    const pr8 = {
      repository,
      number: 8,
      title: "Newer PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "newer",
      head: newHead,
      base: newTip,
      baseBranch: "dev",
    };
    let livePr7 = pr7;
    let liveTip = oldTip;
    const pulls = {
      open: () => Promise.resolve([pr6, livePr7, pr8]),
      read: (_r: string, n: number) => Promise.resolve(n === 6 ? pr6 : n === 7 ? livePr7 : pr8),
      baseTip: () => Promise.resolve(liveTip),
    };
    const run = await startRun({ kind: "prs", repository, goal: "PR queue" }, options);
    await refreshPullRequestRun(run.runId, pulls, options);
    const claimId = crypto.randomUUID();
    await reserveRepairCheckout(run.runId, {
      id: claimId,
      repository,
      number: 7,
      head: oldHead,
      headBranch: "feature",
      baseBranch: "dev",
      baseTip: oldTip,
      path: "/tmp/fix-pr-7",
      status: "reserved",
    }, options);
    await advanceRepairCheckout(run.runId, claimId, "reserved", "created", digest, options);

    // The target moves after the list of an ordered start was read and before the inspection.
    let listed = false;
    const facts = () => Promise.resolve({ activeAuthor: false, repairInProgress: false });
    const moving = githubQueueSource(
      run.runId,
      options,
      {
        ...pulls,
        read: (r: string, n: number) => {
          listed = true;
          return pulls.read(r, n);
        },
        baseTip: () => Promise.resolve(listed ? newTip : oldTip),
      },
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      true,
      facts,
      (p) => Promise.resolve(String(p)),
      undefined,
      undefined,
      () => Promise.resolve(digest),
    );
    const { items } = await refreshReviewQueue(run.runId, moving, undefined, options);
    assertEquals(
      items.find(({ number }) => number === 7)?.reason,
      "The repair checkout base changed",
    );
    const during = await readRun(run.runId, options);
    assert("record" in during);
    const { readings } = during.record.reviewQueue as SavedQueue;
    const { state, head, baseTip } = readings!.find(({ number }) => number === 7)!;
    assertEquals([state, head, baseTip], ["open", undefined, undefined]);

    // Advance source head and target tip.
    livePr7 = { ...pr7, head: newHead, base: newTip };
    liveTip = newTip;

    // 1. Without staleCheckoutId, normal queue inspection keeps the PR owned (fails closed).
    let factCalls = 0;
    const normalBeforeRelease = githubQueueSource(
      run.runId,
      options,
      pulls,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      () => {
        factCalls++;
        return Promise.resolve({ activeAuthor: false, repairInProgress: false });
      },
      (p) => Promise.resolve(String(p)),
      undefined,
      undefined,
      () => Promise.resolve(digest),
    );
    const held = await normalBeforeRelease.inspect(repository, 7);
    assertEquals(held.activeAuthor, true);
    assertEquals(held.repairInProgress, true);
    assertEquals(factCalls, 0);

    // 2. With staleCheckoutId and clean verified checkout, reconciliation inspects newHead while
    //    exempting only the reserved checkout at oldHead.
    let observedClaimed: string | undefined;
    let observedClaimedHead: string | undefined;
    const reconcileClean = githubQueueSource(
      run.runId,
      options,
      pulls,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      true,
      (_pr, _base, _record, _home, _run, _stopped, claimed, _stoppedRepair, claimedHead) => {
        observedClaimed = claimed;
        observedClaimedHead = claimedHead;
        return Promise.resolve({
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
        });
      },
      (p) => Promise.resolve(String(p)),
      claimId,
      undefined,
      () => Promise.resolve(digest),
    );
    const inspectedClean = await reconcileClean.inspect(repository, 7);
    assertEquals(inspectedClean.activeAuthor, false);
    assertEquals(observedClaimed, "/tmp/fix-pr-7");
    assertEquals(observedClaimedHead, oldHead);

    // 3. With staleCheckoutId and dirty/unreadable checkout, fails closed (stays owned).
    const reconcileDirty = githubQueueSource(
      run.runId,
      options,
      pulls,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      true,
      () => Promise.reject(new Error("readFacts must not run for dirty checkout")),
      (p) => Promise.resolve(String(p)),
      claimId,
      undefined,
      () => Promise.reject(new Error("checkout dirty")),
    );
    assertEquals((await reconcileDirty.inspect(repository, 7)).activeAuthor, true);

    // 4. After release (claim cancelled with source-head-changed release record), preserved clean
    //    checkout is passed as stoppedRepairCheckout and PR returns to assessment in queue order.
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    saved.record.repairCheckouts![0].status = "cancelled";
    saved.record.repairCheckouts![0].release = {
      reason: "source-head-changed",
      observedHead: newHead,
      observedBaseTip: newTip,
      coordinatorSessionId: SESSION_A,
      coordinatorGeneration: 1,
      releasedAt: new Date("2026-12-21T16:00:00.000Z").toISOString(),
    };
    await saveRecord(saved.record, options);

    let checkoutDigestValid = true;
    let stoppedValid = true;
    let settled:
      | ReadonlyArray<{ path: string; head: string; digest?: string; unused?: true }>
      | undefined;
    const observedStoppedRepairs: Record<number, string | undefined> = {};
    const postRelease = githubQueueSource(
      run.runId,
      options,
      pulls,
      () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      false,
      (
        pr,
        base,
        _record,
        _home,
        _run,
        _stopped,
        _claimed,
        stoppedRepair,
        _head,
        _finish,
        proofs,
      ) => {
        observedStoppedRepairs[pr.number] = stoppedRepair;
        if (pr.number === 7) settled = proofs;
        return Promise.resolve({
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head: pr.head, baseBranch: "dev", baseTip: base, state: "current" as const },
          version: {
            head: pr.head,
            baseBranch: "dev",
            baseTip: base,
            state: "not-applicable" as const,
          },
          review: {
            findings: { reviews: [], comments: [] },
            head: pr.head,
            baseBranch: "dev",
            baseTip: base,
            reviewedHead: "",
            reviewedBaseTip: "",
            reviewer: "",
            independent: null,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        });
      },
      (p) => Promise.resolve(String(p)),
      undefined,
      undefined,
      () =>
        checkoutDigestValid
          ? Promise.resolve(digest)
          : Promise.reject(new Error("preserved checkout modified")),
      undefined,
      () =>
        stoppedValid ? Promise.resolve(oldHead) : Promise.reject(new Error("worker still active")),
    );
    const queue = await refreshReviewQueue(run.runId, postRelease, undefined, options);
    assertEquals(observedStoppedRepairs[7], "/tmp/fix-pr-7");
    assertEquals(settled, [{ path: "/tmp/fix-pr-7", head: oldHead, digest, unused: true }]);
    assertEquals(
      queue.items.map((item) => [item.number, item.action]),
      [[6, "review"], [7, "review"], [8, "review"]],
    );

    // 5. If the preserved checkout is later modified on disk, stoppedRepairCheckout is NOT set.
    checkoutDigestValid = false;
    observedStoppedRepairs[7] = "sentinel";
    await postRelease.inspect(repository, 7);
    assertEquals(observedStoppedRepairs[7], undefined);

    checkoutDigestValid = true;
    stoppedValid = false;
    const liveWorker = await postRelease.inspect(repository, 7);
    assertEquals(liveWorker.activeAuthor, true);
    assertEquals(liveWorker.obstacle, "Checkout evidence is unreadable");
    stoppedValid = true;
    const checkpoints = join(runPaths(run.runId, options).dir, "checkpoints");
    await Deno.mkdir(checkpoints, { recursive: true });
    await Deno.writeTextFile(join(checkpoints, "fix-pr-70.patch"), "other PR\n");
    assertEquals((await postRelease.inspect(repository, 7)).activeAuthor, false);
    await Deno.writeTextFile(join(checkpoints, "fix-pr-7-copy.patch"), "this PR\n");
    assertEquals((await postRelease.inspect(repository, 7)).activeAuthor, true);
    await Deno.remove(join(checkpoints, "fix-pr-7-copy.patch"));
    await Deno.writeTextFile(join(checkpoints, "unregistered.patch"), "pending\n");
    const patchHold = await postRelease.inspect(repository, 7);
    assertEquals(patchHold.activeAuthor, true);
    assertEquals(patchHold.obstacle, "A separate checkpoint or patch requires reconciliation");
    await Deno.remove(join(checkpoints, "unregistered.patch"));
    const pending = await readRun(run.runId, options);
    assert("record" in pending);
    pending.record.reviewPosts = [{
      key: `pr:${repository}#7`,
      handoffId: "pending-review",
      sessionId: "reviewer",
      reviewer: "Reviewer",
      head: newHead,
      baseTip: newTip,
      bodyDigest: digest,
      status: "posting",
    }];
    await saveRecord(pending.record, options);
    const writeHold = await postRelease.inspect(repository, 7);
    assertEquals(writeHold.activeAuthor, true);
    assertEquals(writeHold.obstacle, "A pending PR write requires reconciliation");
    pending.record.reviewPosts = [];
    await saveRecord(pending.record, options);

    // 6. A draft PR with a new head after release stays held (never auto-verifies the draft head).
    checkoutDigestValid = true;
    livePr7 = { ...livePr7, draft: true };
    const draftAfterRelease = await postRelease.inspect(repository, 7);
    assertEquals(draftAfterRelease.activeAuthor, null);
    assertEquals(
      draftAfterRelease.obstacle,
      "The draft stays with its author: its contributors have not been judged",
    );
  }));

Deno.test("rotated log recovery checks the signed draft, remote branch and ownership again", () =>
  withDirectorFixture(async (fx) => {
    const { queue, pr, live, log, options, record } = await publicationQueue(fx);
    const read = () => queue().inspect(pr.repository, pr.number);
    assertEquals((await read()).branch?.state, "behind");
    const original = { ...live };
    for (
      const body of [
        "Closes #23",
        "Closes #24\n\n🤖 Work by agy — Gemini Neon",
        live.body.replace("Neon", "Hydrogen"),
      ]
    ) {
      live.body = body;
      assertEquals((await read()).repairAccess, "unknown");
    }
    Object.assign(live, original);
    live.remote = "e".repeat(40);
    assert((await read()).activeAuthor !== false);
    Object.assign(live, original);
    pr.headBranch = "different";
    assert((await read()).activeAuthor !== false);
    pr.headBranch = "feature";
    pr.head = "e".repeat(40);
    assertEquals((await read()).activeAuthor, null);
    pr.head = live.remote;
    live.onRead = () => Deno.writeTextFile(log, "{bad");
    assertEquals((await read()).repairAccess, "unknown");
    await Deno.remove(log);
    live.onRead = async () => {
      record.repairCheckouts = [{
        id: crypto.randomUUID(),
        repository: pr.repository,
        number: 7,
        head: pr.head,
        headBranch: "feature",
        baseBranch: "dev",
        baseTip: pr.base,
        path: "/tmp/fix-pr-7",
        status: "reserved",
        draft: true,
      }];
      await saveRecord(record, options);
    };
    assertEquals((await read()).activeAuthor, true);
    assertEquals((await read()).activeAuthor, true);
  }));

Deno.test("a signed repair publication can go to independent review only at its own head", () =>
  withDirectorFixture(async (fx) => {
    const {
      queue,
      record,
      a,
      h,
      steps,
      write,
      path,
      options,
      pr,
      live,
      author,
      digest,
      log,
      pathToRepair: worktree,
    } = await publicationQueue(fx);
    assertEquals(options.env?.("AGY_HOOK_RECORD_PATH"), log);
    const { repository, number, head, headBranch, baseBranch, base: baseTip } = pr;
    const key = "pr:" + repository + "#7", updated = "f".repeat(40);
    record.assignments.push(structuredClone(a));
    h.id = crypto.randomUUID();
    a.worktreeObservedTurn = "handoff:" + h.id;
    a.worker.sessionRef = h.outcome!.sessionRef = h.started!.sessionRef = "worker-b";
    const firstText = await Deno.readTextFile(path);
    record.repairCheckouts = [{
      id: crypto.randomUUID(),
      repository,
      number,
      head,
      headBranch,
      baseBranch,
      baseTip,
      path: worktree,
      status: "consumed",
      draft: true,
      digest,
    }];
    Object.assign(a, {
      key,
      number,
      skill: "fix-pr",
      targetKind: "pr",
      worktree,
      endedReason: "Verified PR action result",
    });
    a.pullRequest!.verifiedHead = updated;
    a.prAction = {
      head,
      headBranch,
      baseBranch,
      baseTip,
      worktree,
      worktreeDigest: digest,
      promptDigest: digest,
      action: "repair-base",
      reviewer: "Astra",
      launchConsumed: true,
    };
    h.started!.worktree = worktree;
    h.verifiedTarget = {
      runId: record.runId,
      assignment: key,
      handoffId: h.id,
      coordinatorSessionId: record.coordinator.sessionId,
      coordinatorGeneration: 1,
      workerTool: "agy",
      workerAuthor: author,
      workerModel: a.worker.model,
      workerSession: a.worker.sessionRef!,
      repository,
      number,
      head,
      baseBranch,
      baseTip,
      branch: headBranch,
      worktree,
      checkoutBranch: "fix-pr/7",
      localHead: head,
      reportedBase: baseTip,
      verifiedAt: h.intendedAt,
    };
    steps[0].content =
      `/fix-pr ${repository}#7\n\nDirector run ${record.runId}, assignment ${key}, handoff ${h.id}, PR ${repository}#7`;
    await write();
    const nextPath = path.replace("worker-a", "worker-b");
    await Deno.mkdir(join(nextPath, ".."), { recursive: true });
    await Deno.writeTextFile(
      nextPath,
      (await Deno.readTextFile(path)).replaceAll("worker-a", "worker-b"),
    );
    await Deno.writeTextFile(path, firstText);
    await saveRecord(record, options);
    pr.head = live.remote = updated;
    live.behind = false;
    live.comments = [{ body: updated + "\n\n🤖 Fixed by " + author }];
    const inspect = localRecoverySource(
      { ...options, readAgyProcesses: () => Promise.resolve([]) },
      {
        checkoutIdle: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(a.worktreeDigest!),
      },
    );
    const decision = async () =>
      reviewQueue([await queue(true, inspect).inspect(repository, 7)]).items[0].action;
    assertEquals(await decision(), "review");
    live.comments[0].body = head + "\n\n🤖 Fixed by " + author;
    assertEquals(await decision(), "blocked");
    live.comments[0].body = updated + "\n\n🤖 Fixed by " + author;
    record.approvals.push({
      id: crypto.randomUUID(),
      sessionId: record.coordinator.sessionId,
      action: "force-push",
      scope: "force-push",
      recordedAt: h.intendedAt,
      target: repository + "#7",
    });
    await saveRecord(record, options);
    assertEquals(await decision(), "blocked");
  }));

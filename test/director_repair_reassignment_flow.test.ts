import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { readHumanMessages } from "../src/director/human_messages.ts";
import { activeAssignment, type Assignment } from "../src/director/record.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import {
  claimPullRequestAction,
  recordAssignmentProgress,
  recordOutcome,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { observeCodexHandoff } from "../src/director/dispatch.ts";
import { verifyBoundRepairTarget } from "../src/director/repair_authority.ts";
import { resolveTargetCli } from "../scripts/resolve-fix-pr-target.ts";
import { observePrWorktree } from "../src/director/pr_worktree_progress.ts";
import { verifyStoppedRepair } from "../src/director/stopped_repair.ts";
import { resumeAndReconcile } from "../src/director/recovery.ts";
import { SESSION_A, SESSION_B, withDirectorFixture } from "./support/director_fixture.ts";

const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), local = "b".repeat(40);
const base = "c".repeat(40),
  original = "d".repeat(64),
  changed = "e".repeat(64),
  oldBase = "5".repeat(40);

Deno.test("installed reassignment commands preserve a stopped rebased repair and refuse a second launch", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    let guardBalance = 0.8, terminalFull = false;
    const terminal = { kind: "tty" as const, id: "tty:/dev/pts/81", tty: "/dev/pts/81" };
    const director = fx.options(SESSION_A, {
        readAllowanceBalances: () => Promise.resolve({ codex: [guardBalance, guardBalance] }),
        allowanceMinimums: { codex: 0.1 },
        readTerminalOrigin: () => Promise.resolve(terminal),
        readExternalJobs: () =>
          Promise.resolve(
            terminalFull
              ? [1, 2, 3].map((id) => ({
                id: `pid:${id}`,
                tool: "helper" as const,
                terminalOrigin: terminal,
              }))
              : [],
          ),
      }),
      run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
    const pr = {
      repository: repo,
      number: 50,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      headBranch: "feature",
      head,
      base: oldBase,
      baseBranch: "dev",
    };
    await refreshPullRequestRun(run.runId, {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(oldBase),
    }, director);
    const worktree = "/tmp/fix-pr-50", handoff = crypto.randomUUID();
    const action = {
      head,
      headBranch: "feature",
      baseTip: oldBase,
      baseBranch: "dev",
      promptDigest: "f".repeat(64),
      worktree,
      worktreeDigest: original,
      action: "repair-base" as const,
      reviewer: "Astra",
    };
    const claim = await claimPullRequestAction(
      run.runId,
      {
        repository: repo,
        number: 50,
        targetKind: "pr",
        pullRequest: { number: 50 },
        prAction: action,
        skill: "fix-pr",
        worker: { tool: "codex", model: "gpt-6-luna", effort: "high" },
      },
      handoff,
      director,
    );
    await recordOutcome(run.runId, claim.key, handoff, {
      reportedModel: "gpt-6-luna",
      sessionRef: "luna-session",
      observedEffort: "high",
      turnStatus: "finished",
    }, director);
    await recordAssignmentProgress(run.runId, claim.key, handoff, {
      worktree,
      worktreeDigest: changed,
    }, director);
    const seeded = await readRun(run.runId, director);
    assert("record" in seeded);
    const other = structuredClone(activeAssignment(seeded.record, claim.key)!);
    other.key = `pr:${repo}#51`;
    other.number = 51;
    other.worker.sessionRef = "other-luna-session";
    other.worktree = "/tmp/fix-pr-51";
    other.pullRequest = { number: 51 };
    other.prAction = { ...other.prAction!, worktree: other.worktree };
    other.handoffs.at(-1)!.id = crypto.randomUUID();
    other.handoffs.at(-1)!.outcome!.sessionRef = "other-luna-session";
    other.worktreeObservedTurn = `handoff:${other.handoffs.at(-1)!.id}`;
    seeded.record.assignments.push(other);
    seeded.record.repairCheckouts = [{
      id: crypto.randomUUID(),
      repository: repo,
      number: 50,
      head,
      headBranch: "feature",
      baseBranch: "dev",
      baseTip: oldBase,
      path: worktree,
      status: "consumed",
      digest: original,
    }];
    await saveRecord(seeded.record, director);
    await fx.human(SESSION_A, "please use terra xhigh for work and astra to review it");
    let stopped = false, fingerprint = changed, otherEligible = false, remaining = 0.8;
    let metadataDrift = false, checkoutHead = local;
    const pickup = {
      capacity: () => Promise.reject(new Error("Opus capacity must not be read")),
      readIssue: () => Promise.reject(new Error("PR label must not be read")),
      editLabels: () => Promise.reject(new Error("PR label must not be edited")),
    };
    const transferSource = {
      snapshot: (assignment: Assignment) =>
        Promise.resolve({
          repository: repo,
          number: 50,
          workerSession: assignment.worker.sessionRef!,
          worktree,
          pullRequest: 50,
          branchHead: checkoutHead,
          localBranch: "fix-pr/50",
          baseCommit: liveBase,
          worktreeDigest: fingerprint,
          findingsDigest: "1".repeat(64),
          checksDigest: "2".repeat(64),
          metadataDigest: (metadataDrift ? "8" : "3").repeat(64),
          contributors: ["luna", "opus"],
          reviewer: "Astra",
        }),
    };
    const laterBase = "6".repeat(40), latestBase = "7".repeat(40);
    let liveBase = base, divergent = false, failOtherAttribution = false, otherMerged = false;
    const pulls = {
      open: () => Promise.resolve([pr]),
      read: (_repo: string, number: number) =>
        Promise.resolve({
          ...pr,
          number,
          state: number === 51 && otherMerged ? "merged" as const : "open" as const,
        }),
      baseTip: () => Promise.resolve(liveBase),
      compare: (_repo: string, left: string, right: string) =>
        Promise.resolve({
          base_commit: { sha: left },
          merge_base_commit: { sha: right === head || divergent ? "4".repeat(40) : left },
          status: right === head || divergent ? "diverged" : "ahead",
        }),
    };
    const sources = {
      efforts: () => Promise.resolve(["xhigh"]),
      ranks: () => Promise.resolve({ luna: 1, terra: 2, opus: 1, astra: 3 }),
      contributors: (assignment: Assignment) => {
        if (assignment.number === 51 && failOtherAttribution) {
          return Promise.reject(new Error("stale unrelated attribution"));
        }
        return Promise.resolve(assignment.number === 51 && !otherEligible ? ["Astra"] : ["Opus"]);
      },
      codex: () =>
        Promise.resolve({ status: "available" as const, remaining: [remaining, remaining] }),
      workerStopped: () => Promise.resolve(stopped),
      fingerprint: () => Promise.resolve(fingerprint),
      pullRequests: pulls,
      stopped: {
        source: {
          pullRequests: pulls,
          inspect: () =>
            Promise.resolve({
              pullRequest: pr,
              currentBaseTip: base,
              activeAuthor: false,
              repairInProgress: false,
              repairAccess: "allowed" as const,
              branch: {
                head,
                baseBranch: "dev",
                baseTip: base,
                reportedBase: oldBase,
                reportedBaseState: "ancestor" as const,
                state: "behind" as const,
              },
              version: { head, baseBranch: "dev", baseTip: base, state: "not-applicable" as const },
            }),
        },
        inspectWorker: () =>
          Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const }),
        checkout: () => Promise.resolve({ head: local, digest: changed }),
        author: () => Promise.resolve("Codex — Luna"),
      },
    };
    const cli = { director, pickup, transferSource, reassignmentSources: sources };
    const genericSession = await Deno.readTextFile(fx.sessionPath(SESSION_A));
    await fx.human(SESSION_A, "Transfer web-jam-tools#50 to Terra xhigh with Astra to review");
    failOtherAttribution = true;
    await directorCommand(["challenge-repair-reassignment", run.runId], cli);
    await Deno.writeTextFile(fx.sessionPath(SESSION_A), genericSession);
    await assertRejects(
      () => directorCommand(["challenge-repair-reassignment", run.runId], cli),
      Error,
      "stale unrelated attribution",
    );
    otherMerged = true;
    await directorCommand(["challenge-repair-reassignment", run.runId], cli);
    otherMerged = false;
    const held = await readRun(run.runId, director);
    assert("record" in held);
    held.record.recoveryHolds = [other.key];
    await saveRecord(held.record, director);
    await directorCommand(["challenge-repair-reassignment", run.runId], cli);
    const clearHold = await readRun(run.runId, director);
    assert("record" in clearHold);
    delete clearHold.record.recoveryHolds;
    await saveRecord(clearHold.record, director);
    failOtherAttribution = false;
    const beforeScope = await readRun(run.runId, director);
    assert("record" in beforeScope);
    const issueRun = structuredClone(beforeScope.record);
    issueRun.scope = { kind: "urgent", repository: repo, goal: "issues" };
    delete issueRun.pullRequests;
    await saveRecord(issueRun, director);
    await assertRejects(
      () => directorCommand(["challenge-repair-reassignment", run.runId], cli),
      Error,
      "only in a pull request queue",
    );
    const linked = structuredClone(beforeScope.record);
    activeAssignment(linked, claim.key)!.prAction!.linkedIssues = ["webjamapps/web-jam-tools#12"];
    await saveRecord(linked, director);
    await assertRejects(
      () => directorCommand(["challenge-repair-reassignment", run.runId], cli),
      Error,
      "exactly one eligible repair",
    );
    await saveRecord(beforeScope.record, director);
    divergent = true;
    await assertRejects(
      () => directorCommand(["challenge-repair-reassignment", run.runId], cli),
      Error,
    );
    divergent = false;
    otherEligible = true;
    await assertRejects(
      () => directorCommand(["challenge-repair-reassignment", run.runId], cli),
      Error,
      "exactly one eligible repair",
    );
    otherEligible = false;
    const challenge = await directorCommand(["challenge-repair-reassignment", run.runId], cli) as {
      digest: string;
    };
    await directorCommand(["attest-repair-reassignment", run.runId], {
      ...cli,
      assessmentInput: { digest: challenge.digest, fits: true, minimum: 0.1 },
    });
    await assertRejects(
      () => directorCommand(["prepare-repair-reassignment", run.runId], cli),
      Error,
    );
    let saved = await readRun(run.runId, director);
    assert("record" in saved);
    const pending = saved.record.transferIntents![0];
    assertEquals(pending.status, "intended");
    const prepared = { transferId: pending.id, handoffId: pending.nextHandoffId };
    pending.capacityObservedAt = "2020-01-01T00:00:00.000Z";
    pending.capacityValidUntil = "2020-01-01T00:01:00.000Z";
    await saveRecord(saved.record, director);
    stopped = true;
    liveBase = laterBase;
    const changedLink = structuredClone(saved.record);
    activeAssignment(changedLink, claim.key)!.prAction!.linkedIssues = [
      "webjamapps/web-jam-tools#12",
    ];
    await saveRecord(changedLink, director);
    await assertRejects(
      () => directorCommand(["reconcile-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
      "no longer current",
    );
    await saveRecord(saved.record, director);
    const draft = { ...pr, number: 99, draft: true, title: "Unrelated draft" };
    const queuePulls = {
      ...pulls,
      open: () => Promise.resolve([pr, { ...pr, number: 51 }, draft]),
      read: (_repo: string, number: number) =>
        Promise.resolve(number === 99 ? draft : { ...pr, number }),
    };
    const queueSource = {
      pullRequests: queuePulls,
      inspect: (_repo: string, number: number) =>
        Promise.resolve({
          pullRequest: number === 99 ? draft : { ...pr, number },
          currentBaseTip: liveBase,
          activeAuthor: number === 99 ? null : false,
          repairInProgress: number === 99 ? null : true,
          repairAccess: "allowed" as const,
          ...(number === 99 ? { obstacle: "Draft has no verified stopped author" } : {}),
        }),
    };
    const recoveryInspect = () =>
      Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const });
    await fx.invocation(SESSION_A, `resume ${run.runId}`);
    await resumeAndReconcile(run.runId, { queue: queueSource, inspect: recoveryInspect }, director);
    metadataDrift = true;
    await assertRejects(() =>
      directorCommand(["reconcile-held", run.runId, claim.key], {
        ...cli,
        queueSource,
        recoveryInspect,
      }), Error);
    metadataDrift = false;
    checkoutHead = "9".repeat(40);
    await assertRejects(() =>
      directorCommand(["reconcile-held", run.runId, claim.key], {
        ...cli,
        queueSource,
        recoveryInspect,
      }), Error);
    checkoutHead = local;
    divergent = true;
    await assertRejects(() =>
      directorCommand(["reconcile-held", run.runId, claim.key], {
        ...cli,
        queueSource,
        recoveryInspect,
      }), Error);
    const divergentRead = await readRun(run.runId, director);
    assert("record" in divergentRead);
    assertEquals(divergentRead.record.transferIntents?.[0].baseHistory, undefined);
    divergent = false;
    await directorCommand(["reconcile-held", run.runId, claim.key], {
      ...cli,
      queueSource,
      recoveryInspect,
    });
    await directorCommand(["reconcile-repair-reassignment", run.runId, prepared.transferId], cli);
    liveBase = latestBase;
    await fx.invocation(SESSION_A, `resume ${run.runId}`);
    await resumeAndReconcile(run.runId, { queue: queueSource, inspect: recoveryInspect }, director);
    await directorCommand(["reconcile-held", run.runId, claim.key], {
      ...cli,
      queueSource,
      recoveryInspect,
    });
    await directorCommand(["reconcile-repair-reassignment", run.runId, prepared.transferId], cli);
    saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.transferIntents?.[0].status, "verified");
    assertEquals(saved.record.assignments.filter((item) => item.status === "released").length, 1);
    assertEquals(
      saved.record.assignments.find((item) => item.status === "released")?.prAction?.baseTip,
      oldBase,
    );
    assertEquals(activeAssignment(saved.record, claim.key)?.prAction?.baseTip, latestBase);
    assertEquals(saved.record.transferIntents?.[0].baseCommit, base);
    assertEquals(saved.record.transferIntents?.[0].baseHistory, [base, laterBase, latestBase]);
    assertEquals(
      saved.record.repairCheckouts?.map((item) => item.baseTip).sort(),
      [base, laterBase, latestBase, oldBase].sort(),
    );
    assertEquals(
      saved.record.pullRequests?.find((item) => item.pullRequest.number === 50)?.baseTip,
      latestBase,
    );
    const history = await readHumanMessages({ tool: "codex", sessionId: SESSION_A }, director);
    const reconcileAfter = (text: string) => {
      const later = { text, messageId: crypto.randomUUID(), timestamp: new Date().toISOString() };
      return directorCommand(["reconcile-repair-reassignment", run.runId, prepared.transferId], {
        ...cli,
        reassignmentSources: { ...sources, messages: () => Promise.resolve([...history, later]) },
      });
    };
    await reconcileAfter("/webjam-tasks:director resume");
    await reconcileAfter(`/webjam-tasks:director resume ${run.runId}`);
    for (
      const text of [
        "/webjam-tasks:director resume another-run",
        "/webjam-tasks:director resume and stop the repair",
        "/other:director resume",
      ]
    ) {
      await assertRejects(() => reconcileAfter(text), Error, "A later operator message");
    }
    const priorMessages = await Deno.readTextFile(fx.sessionPath(SESSION_A));
    await fx.human(SESSION_A, "Do not reassign that repair");
    await assertRejects(
      () => directorCommand(["launch-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    await fx.human(SESSION_A, "Transfer web-jam-tools#51 to Terra xhigh with Astra to review");
    await assertRejects(
      () => directorCommand(["reconcile-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    await fx.human(SESSION_A, "Transfer web-jam-tools#50 to Terra xhigh with Astra to review");
    await directorCommand(["reconcile-repair-reassignment", run.runId, prepared.transferId], cli);
    const renewed = await readRun(run.runId, director);
    assert("record" in renewed);
    assertEquals(
      renewed.record.transferIntents?.[0].repairReassignment,
      pending.repairReassignment,
    );
    await fx.human(SESSION_A, "Do not reassign that repair");
    await assertRejects(
      () => directorCommand(["launch-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    await Deno.writeTextFile(fx.sessionPath(SESSION_A), priorMessages);
    stopped = false;
    await assertRejects(
      () => directorCommand(["launch-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    stopped = true;
    fingerprint = "9".repeat(64);
    await assertRejects(
      () => directorCommand(["launch-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    fingerprint = changed;
    remaining = 0.01;
    await assertRejects(
      () => directorCommand(["launch-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    remaining = 0.8;
    guardBalance = 0.01;
    await assertRejects(
      () => directorCommand(["launch-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    guardBalance = 0.8;
    terminalFull = true;
    await assertRejects(
      () => directorCommand(["launch-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    terminalFull = false;
    const launch = await directorCommand([
      "launch-repair-reassignment",
      run.runId,
      prepared.transferId,
    ], cli) as { kind: string; handoffId: string; taskName: string; key: string; prompt: string };
    assertEquals(launch.kind, "native-handoff");
    assertEquals(launch.handoffId, prepared.handoffId);
    assertStringIncludes(launch.prompt, `reserved checkout is ${worktree}`);
    assertStringIncludes(
      launch.prompt,
      "deliver the verified Director repair target before editing",
    );
    await assertRejects(
      () => directorCommand(["reconcile-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    await assertRejects(
      () => directorCommand(["launch-repair-reassignment", run.runId, prepared.transferId], cli),
      Error,
    );
    saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.transferIntents?.[0].status, "launching");
    assertEquals(activeAssignment(saved.record, claim.key)?.prAction?.head, head);
    assertEquals(activeAssignment(saved.record, claim.key)?.prAction?.worktreeDigest, changed);
    const child = `/root/${launch.taskName}`;
    await fx.session(SESSION_B, {
      model: "gpt-6.1-terra",
      meta: {
        source: { subagent: { thread_spawn: { parent_thread_id: SESSION_A, agent_path: child } } },
      },
    });
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.1-terra", effort: "xhigh" },
      }) + "\n",
      { append: true },
    );
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      [
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "spawn_agent",
            call_id: "transfer",
            arguments: JSON.stringify({ task_name: launch.taskName }),
          },
        },
        {
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "transfer",
            output: JSON.stringify({ task_name: child }),
          },
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
      { append: true },
    );
    await observeCodexHandoff(run.runId, launch.key, launch.handoffId, SESSION_B, director);
    saved = await readRun(run.runId, director);
    assert("record" in saved);
    const record = saved.record, replacement = activeAssignment(record, claim.key)!;
    assertEquals(record.transferIntents?.[0].status, "completed");
    const args = [
      "--director-run",
      run.runId,
      "--assignment",
      claim.key,
      "--handoff",
      launch.handoffId,
      "--target",
      `${repo}#50`,
      "--repo-dir",
      worktree,
    ];
    const deps = {
      verifyDirector: () =>
        Promise.resolve({
          run: record,
          assignment: replacement,
          workerAuthor: "Codex — GPT-6.1 Terra",
          workerSession: SESSION_B,
          worktree,
        }),
      checkoutRepo: () => Promise.resolve(repo),
      checkoutBranch: () => Promise.resolve("fix-pr/50"),
      checkoutHead: () => Promise.resolve(local),
      remoteRef: (_dir: string, ref: string) =>
        Promise.resolve(ref === "refs/heads/dev" ? liveBase : head),
      runGh: () =>
        Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            number: 50,
            state: "OPEN",
            headRefName: "feature",
            headRefOid: head,
            baseRefName: "dev",
            baseRefOid: liveBase,
            headRepository: { nameWithOwner: repo },
            isCrossRepository: false,
          }),
        }),
    };
    const resolved = await resolveTargetCli(args, deps);
    assert(
      resolved.ok && "director" in resolved.target,
      resolved.ok ? "missing Director target" : resolved.reason,
    );
    const binding = resolved.target.director;
    const target = {
      repository: repo,
      assignmentNumber: 50,
      assignmentKind: "pr" as const,
      pullRequest: 50,
      handoffId: launch.handoffId,
    };
    const identity = {
      coordinatorSession: SESSION_A,
      coordinatorSkill: "director",
      workerTool: "codex" as const,
      workerSession: SESSION_B,
    };
    const bound = {
      runId: binding.runId,
      coordinatorSessionId: binding.coordinatorSession,
      coordinatorGeneration: binding.coordinatorGeneration,
      assignment: binding.assignment,
      handoffId: binding.handoffId,
      workerTool: binding.workerTool,
      workerModel: binding.workerModel,
      workerSession: binding.workerSession,
      workerAuthor: binding.workerAuthor,
      repository: repo,
      number: 50,
      branch: "feature",
      head,
      baseBranch: "dev",
      reportedBase: latestBase,
      baseTip: latestBase,
      worktree,
      checkoutBranch: "fix-pr/50",
      localHead: local,
      verifiedAt: new Date().toISOString(),
    };
    const live = {
      worktree,
      originRepository: repo,
      branch: "feature",
      checkoutBranch: "fix-pr/50",
      pullRequest: 50,
      head,
      baseBranch: "dev",
      reportedBase: latestBase,
      baseTip: latestBase,
      localHead: local,
    };
    verifyBoundRepairTarget(record, target, identity, bound, live);
    const untransferred = { ...record, transferIntents: [] };
    assertThrows(() => {
      verifyBoundRepairTarget(untransferred, target, identity, bound, live);
    }, Error);
    const denied = await resolveTargetCli(args, {
      ...deps,
      verifyDirector: () =>
        Promise.resolve({
          run: untransferred,
          assignment: replacement,
          workerAuthor: bound.workerAuthor,
          workerSession: SESSION_B,
          worktree,
        }),
    });
    assertEquals(denied.ok, false);
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_B),
      [
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
        { type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
      { append: true },
    );
    await observeCodexHandoff(run.runId, launch.key, launch.handoffId, SESSION_B, director);
    await observePrWorktree(run.runId, claim.key, director, {
      pullRequests: {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(liveBase),
      },
      stopped: () => Promise.resolve(true),
      head: () => Promise.resolve(local),
      verify: () => Promise.resolve(changed),
    });
    const observed = await readRun(run.runId, director);
    assert("record" in observed);
    assertEquals(activeAssignment(observed.record, claim.key)?.worktreeDigest, changed);
    const repair = await verifyStoppedRepair(run.runId, claim.key, director, {
      source: {
        pullRequests: pulls,
        inspect: () =>
          Promise.resolve({
            pullRequest: pr,
            currentBaseTip: liveBase,
            activeAuthor: false,
            repairInProgress: false,
            repairAccess: "allowed" as const,
            branch: {
              head,
              baseBranch: "dev",
              baseTip: liveBase,
              reportedBase: oldBase,
              reportedBaseState: "ancestor" as const,
              state: "behind" as const,
            },
            version: {
              head,
              baseBranch: "dev",
              baseTip: liveBase,
              state: "not-applicable" as const,
            },
          }),
      },
      inspectWorker: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      checkout: () => Promise.resolve({ head: local, digest: changed }),
      author: () => Promise.resolve("Codex — GPT-6.1 Terra"),
    });
    assertEquals(repair.target.checkout, { head: local, digest: changed });
  }));

import { assert, assertEquals, assertRejects } from "@std/assert";
import { verifyAgyTransfer } from "../src/director/agy_transfer_guard.ts";
import {
  dispatchClaude,
  matchesNativeSpawn,
  observeCodexHandoff,
} from "../src/director/dispatch.ts";
import { nativeTaskName } from "../src/director/native_handoff.ts";
import {
  githubTransferSource,
  launchOpusTransfer,
  prepareOpusTransfer,
  reconcileOpusTransfer,
  type TransferSnapshot,
  type TransferSource,
} from "../src/director/transfer.ts";
import {
  type CapacityReport,
  digest,
  type IssueMetadata,
  type PickupSource,
} from "../src/director/routing.ts";
import {
  activeAssignment,
  type Assignment,
  type HandoffRequest,
  type TransferIntent,
} from "../src/director/record.ts";
import { directorCommand } from "../scripts/director.ts";
import { assessedTransferCapacity } from "../src/director/transfer_capacity.ts";
import {
  advanceTransferIntent,
  claimPullRequestAction,
  consumeCodexLaunch,
  recordAssignmentProgress,
  recordOutcome,
  recordQuestion,
  refreshPullRequestRun,
  resumeRun,
  startRun,
  updateRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { reconcileHeldAssignment, resumeAndReconcile } from "../src/director/recovery.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const repo = "WebJamApps/web-jam-tools";
const request: HandoffRequest = {
  repository: repo,
  number: 2355,
  skill: "work-issue",
  worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
};
const readiness = {
  issue: () =>
    Promise.resolve({
      state: "OPEN",
      labels: ["Opus"],
      body: "",
      totalBlockedBy: 0,
      openBlockedBy: 0,
    }),
  blockers: () => Promise.resolve([]),
  existingWork: () => Promise.resolve(false),
  modelLabels: loadModelLabels,
};
const capacity = () => ({
  evidence: {
    opus: "exhausted" as const,
    neon: "available" as const,
    codex: "available" as const,
    reviewer: { model: "Astra", capacity: "available" as const, eligible: true },
    contributors: ["Opus"],
    allowedModels: ["Opus", "Neon", "Terra"],
  },
  sourceRef: "fixture-report",
  observedAt: new Date(Date.now() - 1000).toISOString(),
  validUntil: new Date(Date.now() + 60000).toISOString(),
});

Deno.test("live transfer assessment follows stopped ownership and fresh independent capacity", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    let late = 0;
    const director = fx.options(SESSION_A, {
      now: () => new Date(Date.now() + late),
      lockWaitMs: 300,
    });
    const run = await startRun(EPIC_SCOPE, director);
    const prior = await dispatchClaude(run.runId, request, {
      cwd: fx.root,
      prompt: "work",
      model: request.worker.model,
      effort: "high",
      ultracode: false,
    }, {
      readiness,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: request.worker.model,
            observedEffort: "high",
            observedUltracode: "unknown" as const,
            sessionRef: "opus-session",
            exitCode: 0,
          },
          turn: "blocked" as const,
          quota: {},
        }),
    });
    const hash = "b".repeat(64);
    await recordAssignmentProgress(run.runId, prior.key, prior.handoffId, {
      worktree: fx.root,
      worktreeDigest: hash,
    }, director);
    let issue: IssueMetadata = {
      number: 2355,
      repository: repo,
      state: "OPEN",
      title: "Task",
      body: "Spec",
      author: "owner",
      labels: ["Opus"],
      assignees: [],
    };
    let neon = "available" as "available" | "exhausted", launches = 0, balance = 0.8;
    let snapshotDigest = hash, form: TransferIntent["evidenceForm"];
    const capacities = () =>
      Promise.resolve({
        codex: { status: "available" as const, remaining: [0.9, 0.9] },
        "claude-code": { status: "exhausted" as const, remaining: [0, 0.8] },
        "agy-gemini": { status: neon, remaining: [balance, 0.8] },
        "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
      });
    const snapshot: TransferSource = {
      snapshot: (assignment, evidenceForm) => {
        form = evidenceForm;
        return Promise.resolve({
          repository: repo,
          number: 2355,
          workerSession: assignment.worker.sessionRef!,
          worktree: fx.root,
          branchHead: "a".repeat(40),
          localBranch: "agy/2355-test",
          baseCommit: "c".repeat(40),
          worktreeDigest: snapshotDigest,
          findingsDigest: "d".repeat(64),
          checksDigest: "e".repeat(64),
          metadataDigest: "f".repeat(64),
          contributors: ["opus"],
          reviewer: "Astra",
        });
      },
    };
    const sources = {
      snapshot,
      stopped: () => Promise.resolve(true),
      capacities,
      ranks: () => Promise.resolve({ opus: 1, neon: 2, terra: 2, astra: 3 }),
    };
    /** Runs once, during the first issue read that comes after the newest capacity check. */
    let duringRead: (() => Promise<unknown>) | undefined, checked = 0;
    /** Runs once, at the end of a capacity check, before the transfer takes any lock. */
    let afterCheck: (() => Promise<unknown>) | undefined;
    const pickup: PickupSource = {
      readIssue: async () => {
        const during = duringRead;
        if (during && checked < 0) {
          duringRead = undefined;
          await during();
        }
        return structuredClone(issue);
      },
      editLabels: (_repo, _number, remove, add) => {
        issue = { ...issue, labels: issue.labels.filter((label) => label !== remove).concat(add) };
        return Promise.resolve();
      },
      capacity: async () => {
        const report = await assessedTransferCapacity(
          run.runId,
          prior.key,
          pickup,
          director,
          sources,
        );
        if (duringRead && --checked === 0) checked = -1;
        const after = afterCheck;
        afterCheck = undefined;
        await after?.();
        return report;
      },
    };
    const options = {
      director,
      pickup,
      transferSource: snapshot,
      transferStopped: sources.stopped,
      fingerprint: () => Promise.resolve(hash),
      planSource: { inspect: () => Promise.resolve("active" as const), capacities },
      reviewRanks: sources.ranks,
      launchTransfer: () => {
        launches++;
        return Promise.resolve({
          evidence: {
            reportedModel: "gemini-4-neon-high",
            sessionRef: "neon-session",
            exitCode: 0,
          },
          turn: "finished" as const,
          worktree: fx.root,
        });
      },
    };
    const challenged = await directorCommand(
      ["challenge-transfer", run.runId, prior.key],
      options,
    ) as { digest: string };
    const judgment = {
      digest: challenged.digest,
      neon: true,
      terra: true,
      fitsNeon: true,
      fitsTerra: true,
      fitsReview: true,
      minimums: { codex: 0.1, "agy-gemini": 0.1 },
    };
    const attest = (amount: number) =>
      directorCommand(["attest-transfer", run.runId, prior.key], {
        ...options,
        assessmentInput: { ...judgment, minimums: { codex: amount, "agy-gemini": amount } },
      });
    await attest(0.1);
    neon = "exhausted";
    await assertRejects(
      () => directorCommand(["prepare-opus-transfer", run.runId, prior.key], options),
      Error,
      "changed",
    );
    neon = "available";
    snapshotDigest = "0".repeat(64);
    await assertRejects(
      () => directorCommand(["prepare-opus-transfer", run.runId, prior.key], options),
      Error,
      "evidence is incomplete",
    );
    snapshotDigest = hash;
    issue.title = "changed";
    await assertRejects(
      () => directorCommand(["prepare-opus-transfer", run.runId, prior.key], options),
      Error,
      "changed",
    );
    issue.title = "Task";
    balance = 0.01;
    await assertRejects(
      () => directorCommand(["prepare-opus-transfer", run.runId, prior.key], options),
      Error,
      "unavailable",
    );
    balance = 0.8;
    // The run's plan was sized for other work. This transfer reserves what it was assessed to need.
    await updateRun(run.runId, (record) => ({
      ...record,
      planJudgments: { minimums: { codex: 0.05, "agy-gemini": 0.05 } },
    }), director);
    const reserved = async () => {
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      const { handoffs } = activeAssignment(saved.record, prior.key)!;
      return handoffs.at(-1)!.allowanceReservation?.minimums;
    };
    /** The route relies on balances for a minute, which can end while the issue is read. */
    const expire = () => Promise.resolve(void (late += 65_000));
    [checked, duringRead] = [2, expire];
    await assertRejects(
      () => directorCommand(["prepare-opus-transfer", run.runId, prior.key], options),
      Error,
      "assessment changed or expired",
    );
    assertEquals([issue.labels, await reserved()], [["Opus"], { codex: 0.1, "agy-gemini": 0.1 }]);
    const interrupted = await readRun(run.runId, director);
    assert("record" in interrupted);
    const prepared = { transferId: interrupted.record.transferIntents![0].id };
    const reconcile = () =>
      directorCommand(["reconcile-opus-transfer", run.runId, prepared.transferId], options);
    // A question or a new assessment that comes after the checks and before the lock also stops it.
    const ask = () =>
      recordQuestion(run.runId, {
        id: "late",
        text: "Which way?",
        from: "coordinator",
        assignment: prior.key,
        askedAt: new Date().toISOString(),
      }, director);
    const answered = async () => {
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.pendingQuestions.map(({ id }) => id), ["late"]);
      await saveRecord({ ...saved.record, pendingQuestions: [] }, director);
    };
    afterCheck = ask;
    await assertRejects(reconcile, Error, "pending question");
    await answered();
    afterCheck = () => attest(0.2);
    await assertRejects(reconcile, Error, "assessment changed or expired");
    assertEquals([issue.labels, await reserved()], [["Opus"], { codex: 0.1, "agy-gemini": 0.1 }]);
    // While the label is edited, the run is locked: an assessment or a takeover has to wait.
    await fx.session(SESSION_B, { at: new Date(Date.now() + 1000) });
    let refused = 0;
    [checked, duringRead] = [1, async () => {
      const second = { ...director, env: fx.options(SESSION_B).env };
      for (const change of [() => attest(0.3), () => resumeRun(run.runId, second)]) {
        await assertRejects(change, Error, "held by another Director process");
        refused++;
      }
    }];
    await reconcile();
    // The label follows a reservation of what the newest assessment asks for.
    assertEquals([issue.labels, refused], [["Neon"], 2]);
    assertEquals(await reserved(), { codex: 0.2, "agy-gemini": 0.2 });
    // A saved transfer is compared in the form that it saved, which an older one did not name.
    const pending = await readRun(run.runId, director);
    assert("record" in pending);
    const older = structuredClone(pending.record);
    delete older.transferIntents![0].evidenceForm;
    for (const [record, saved] of [[older, undefined], [pending.record, "any-order"]] as const) {
      await saveRecord(record, director);
      await directorCommand(["challenge-transfer", run.runId, prior.key], options);
      assertEquals(form, saved);
    }
    // Nothing starts on amounts that a newer assessment replaced during the last issue read, on a
    // balance that grew old in the meantime, or next to a question that came up.
    for (
      const [during, reason] of [
        [() => attest(0.15), "assessment changed or expired"],
        [expire, "assessment changed or expired"],
        [ask, "pending question"],
      ] as const
    ) {
      [checked, duringRead] = [1, during];
      await assertRejects(
        () => directorCommand(["launch-opus-transfer", run.runId, prepared.transferId], options),
        Error,
        reason,
      );
      assertEquals([launches, await reserved()], [0, { codex: 0.2, "agy-gemini": 0.2 }]);
    }
    await answered();
    await directorCommand(["launch-opus-transfer", run.runId, prepared.transferId], options);
    assertEquals(launches, 1);
    assertEquals(await reserved(), { codex: 0.15, "agy-gemini": 0.15 });
  }));

Deno.test("transfer requires freshly attributed PR contributors as well as the stopped worker", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
    const prior = await dispatchClaude(run.runId, request, {
      cwd: fx.root,
      prompt: "work",
      model: request.worker.model,
      effort: "high",
      ultracode: false,
    }, {
      readiness,
      discover: discoverFixture,
      beforeLaunch: () => Promise.resolve(),
      director,
      fableChosen: false,
      launch: () =>
        Promise.resolve({
          evidence: {
            reportedModel: request.worker.model,
            observedEffort: "high",
            observedUltracode: "unknown" as const,
            sessionRef: "opus-session",
            exitCode: 0,
          },
          turn: "blocked" as const,
          quota: {},
        }),
    });
    const hash = "b".repeat(64);
    await recordAssignmentProgress(run.runId, prior.key, prior.handoffId, {
      worktree: fx.root,
      worktreeDigest: hash,
      pullRequest: { number: 50 },
    }, director);
    const head = "a".repeat(40);
    let body = "Work\n\n🤖 Work by Codex — GPT-6.1 Terra";
    const attribution = {
      read: () =>
        Promise.resolve({
          ref: { repo, number: 50 },
          head,
          baseTip: "c".repeat(40),
          body,
          commits: [head],
          comments: [],
        }),
      label: () => Promise.resolve("Terra"),
    };
    const snapshot: TransferSource = {
      snapshot: (assignment) =>
        Promise.resolve({
          repository: repo,
          number: 2355,
          workerSession: assignment.worker.sessionRef!,
          worktree: fx.root,
          pullRequest: 50,
          branchHead: "a".repeat(40),
          localBranch: "agy/2355-test",
          baseCommit: "c".repeat(40),
          worktreeDigest: hash,
          findingsDigest: "d".repeat(64),
          checksDigest: "e".repeat(64),
          metadataDigest: "f".repeat(64),
          contributors: ["opus", "terra"],
          reviewer: "Astra",
        }),
    };
    const pickup: PickupSource = {
      capacity: () => Promise.reject(new Error("unused")),
      readIssue: () =>
        Promise.resolve({
          repository: repo,
          number: 2355,
          state: "OPEN",
          title: "Task",
          body: "Spec",
          author: "owner",
          labels: ["Opus"],
          assignees: [],
        }),
      editLabels: () => Promise.reject(new Error("unused")),
    };
    const options = {
      director,
      pickup,
      transferSource: snapshot,
      transferStopped: () => Promise.resolve(true),
      prAttributionSource: attribution,
      planSource: {
        inspect: () => Promise.resolve("active" as const),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": { status: "exhausted" as const, remaining: [0, 0.9] },
            "agy-gemini": { status: "available" as const, remaining: [0.9, 0.9] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      reviewRanks: () => Promise.resolve({ opus: 1, terra: 2, neon: 2, astra: 3 }),
    };
    await assertRejects(() =>
      directorCommand(["challenge-transfer", run.runId, prior.key], options)
    );
    const challenge = await directorCommand(
      ["challenge-pr-authors", run.runId, repo, "50"],
      options,
    ) as { digest: string };
    await directorCommand(["attest-pr-authors", run.runId, repo, "50"], {
      ...options,
      assessmentInput: {
        digest: challenge.digest,
        contributors: [{ commit: head, source: "body", model: "Terra" }],
      },
    });
    const result = await directorCommand(["challenge-transfer", run.runId, prior.key], options) as {
      contributors: string[];
    };
    assertEquals(result.contributors, ["opus", "terra"]);
    // The real reader gives one digest for the same entries, however GitHub orders them.
    const entry = (id: number, turned: boolean) =>
      turned ? { by: { type: "User", login: "a" }, id } : { id, by: { login: "a", type: "User" } };
    let turned = false, extra = false;
    const entries = () => {
      const ids = turned ? [2, 1] : [1, 2];
      return [...ids, ...(extra ? [2] : [])].map((id) => entry(id, turned));
    };
    const live = githubTransferSource(pickup, director, {
      fingerprint: () => Promise.resolve(hash),
      read: (_command, args) =>
        Promise.resolve(
          args[0] === "remote"
            ? `https://github.com/${repo}.git`
            : args[0] === "branch"
            ? "agy/2355-test"
            : args[0] === "rev-parse"
            ? head
            : args[0] === "ls-remote"
            ? `${"c".repeat(40)}\trefs/heads/dev`
            : args[0] === "api"
            ? JSON.stringify([entries()])
            : JSON.stringify({
              number: 50,
              state: "OPEN",
              headRefName: "agy/2355-test",
              headRefOid: head,
              baseRefName: "dev",
              isCrossRepository: false,
              headRepository: { nameWithOwner: repo },
              reviews: entries(),
              comments: entries(),
              statusCheckRollup: entries(),
            }),
        ),
    }, () => Promise.resolve({ contributors: ["opus", "terra"], reviewer: "Astra" }));
    const ordered = { ...options, transferSource: live };
    const asked = await directorCommand(
      ["challenge-transfer", run.runId, prior.key],
      ordered,
    ) as { digest: string };
    const attest = () =>
      directorCommand(["attest-transfer", run.runId, prior.key], {
        ...ordered,
        assessmentInput: {
          digest: asked.digest,
          neon: true,
          terra: true,
          fitsNeon: true,
          fitsTerra: true,
          fitsReview: true,
          minimums: { codex: 0.1, "agy-gemini": 0.1 },
        },
      });
    const recheck = () =>
      assessedTransferCapacity(run.runId, prior.key, pickup, director, {
        snapshot: live,
        stopped: options.transferStopped,
        capacities: options.planSource.capacities,
        ranks: options.reviewRanks,
        attribution,
      });
    turned = true;
    await attest();
    for (turned of [false, true]) {
      assertEquals((await recheck()).evidence.contributors, ["opus", "terra"]);
    }
    // A repeated entry is new evidence.
    extra = true;
    await assertRejects(attest, Error, "evidence changed");
    await assertRejects(recheck, Error, "evidence changed");
    body = "Changed\n\n🤖 Work by Codex — GPT-6.1 Terra";
    await assertRejects(
      () => directorCommand(["challenge-transfer", run.runId, prior.key], options),
      Error,
      "changed",
    );
  }));

Deno.test("live transfer snapshot binds origin, branch, PR, findings and checks and refuses missing evidence", async () => {
  const assignment = {
    ...request,
    key: `${repo}#2355`,
    status: "dispatched",
    handoffs: [],
    worker: { ...request.worker, sessionRef: "session" },
    worktree: "/tmp/checkout",
    pullRequest: { number: 50 },
  } as Assignment;
  const pickup: PickupSource = {
    capacity: () => Promise.resolve(capacity()),
    readIssue: () => Promise.reject(new Error("unused")),
    editLabels: () => Promise.reject(new Error("unused")),
  };
  let head = "branch", branch = "branch", base = "d".repeat(40), remoteReadable = true;
  let origin = `https://github.com/${repo}.git`, remoteCalls = 0;
  let inline: unknown = [[]];
  let lists: Record<"reviews" | "comments" | "statusCheckRollup", unknown[]> = {
    reviews: [],
    comments: [],
    statusCheckRollup: [],
  };
  const source = githubTransferSource(pickup, undefined, {
    fingerprint: () => Promise.resolve("b".repeat(64)),
    read: (_command, args) => {
      if (args[0] === "ls-remote") remoteCalls++;
      return Promise.resolve(
        args[0] === "remote"
          ? origin
          : args[0] === "branch"
          ? branch
          : args[0] === "rev-parse"
          ? "a".repeat(40)
          : args[0] === "ls-remote"
          ? (remoteReadable ? `${base}\trefs/heads/dev` : "")
          : args[0] === "api"
          ? JSON.stringify(inline)
          : JSON.stringify({
            number: 50,
            state: "OPEN",
            headRefName: head,
            headRefOid: "c".repeat(40),
            baseRefName: "dev",
            baseRefOid: "0".repeat(40),
            isCrossRepository: false,
            headRepository: { nameWithOwner: repo },
            ...lists,
          }),
      );
    },
  });
  origin = "https://github.com/Other/other.git";
  await assertRejects(() => source.snapshot(assignment));
  assertEquals(remoteCalls, 0);
  origin = repo;
  await assertRejects(() => source.snapshot(assignment));
  assertEquals(remoteCalls, 0);
  origin = `ssh://github.com/${repo}`;
  await assertRejects(() => source.snapshot(assignment));
  assertEquals(remoteCalls, 0);
  origin = `https://github.com/${repo}.git`;
  const snapshot = await source.snapshot(assignment);
  origin = `git@github.com:${repo}.git`;
  assertEquals((await source.snapshot(assignment)).branchHead, snapshot.branchHead);
  origin = `https://github.com/${repo}.git`;
  assertEquals(snapshot.branchHead, "a".repeat(40));
  assertEquals(snapshot.findingsDigest.length, 64);
  // The digests stay the same for the same entries and keys in any order, and count each entry.
  const read = () => source.snapshot(assignment, "any-order");
  const two = [{ id: 1, by: { login: "a", type: "User" } }, { id: 2, by: null }], empty = lists;
  lists = { reviews: two, comments: two, statusCheckRollup: two };
  inline = [two, [{ body: "Three" }]];
  const listed = await read();
  // An intent without a form saved the digests of GitHub's own text, and has to find them again.
  const digest = async (value: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  };
  const older = await source.snapshot(assignment);
  assertEquals(
    [older.findingsDigest, older.checksDigest],
    [await digest({ reviews: two, comments: two, inline }), await digest(two)],
  );
  const turned = [{ by: null, id: 2 }, { by: { type: "User", login: "a" }, id: 1 }];
  lists = { reviews: turned, comments: turned, statusCheckRollup: turned };
  inline = [[{ body: "Three" }], turned];
  assertEquals(await read(), listed);
  assert((await source.snapshot(assignment)).checksDigest !== older.checksDigest);
  for (const list of ["reviews", "comments", "statusCheckRollup"] as const) {
    lists = { reviews: two, comments: two, statusCheckRollup: two, [list]: [...two, two[0]] };
    const { findingsDigest, checksDigest } = await read();
    assertEquals(
      [findingsDigest === listed.findingsDigest, checksDigest === listed.checksDigest],
      [list === "statusCheckRollup", list !== "statusCheckRollup"],
    );
  }
  lists = empty;
  inline = [[]];
  const repair = { ...assignment, skill: "fix-pr" as const };
  branch = "fix-pr/50";
  head = "feature";
  const repaired = await source.snapshot(repair);
  assertEquals(repaired.localBranch, "fix-pr/50");
  assertEquals(repaired.baseCommit, base);
  base = "e".repeat(40);
  const movedBase = await source.snapshot(repair);
  assertEquals(movedBase.metadataDigest, repaired.metadataDigest);
  assert(movedBase.baseCommit !== repaired.baseCommit);
  remoteReadable = false;
  await assertRejects(() => source.snapshot(repair));
  remoteReadable = true;
  branch = "unrelated";
  await assertRejects(() => source.snapshot(repair));
  const noPr = { ...assignment, pullRequest: undefined };
  branch = "agy/2355-task";
  assertEquals((await source.snapshot(noPr)).localBranch, branch);
  branch = "claude/2355-task";
  assertEquals((await source.snapshot(noPr)).localBranch, branch);
  branch = "codex/2355-task";
  assertEquals((await source.snapshot(noPr)).localBranch, branch);
  const oldBase = (await source.snapshot(noPr)).baseCommit;
  base = "9".repeat(40);
  assert((await source.snapshot(noPr)).baseCommit !== oldBase);
  branch = "agy/9999-other";
  await assertRejects(() => source.snapshot(noPr));
  branch = "agy/23550-other";
  await assertRejects(() => source.snapshot(noPr));
  branch = "agy/02355-other";
  await assertRejects(() => source.snapshot(noPr));
  branch = "agy/2355-";
  await assertRejects(() => source.snapshot(noPr));
  branch = "branch";
  base = "d".repeat(40);
  head = "another-branch";
  await assertRejects(() => source.snapshot(assignment));
  head = "branch";
  inline = [];
  await assertRejects(() => source.snapshot(assignment));
});

for (const interrupt of [false, true]) {
  Deno.test(`stopped Opus transfer preserves history${interrupt ? " after interrupted readback" : ""}`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const director = fx.options(SESSION_A);
      const run = await startRun(EPIC_SCOPE, director);
      const prior = await dispatchClaude(run.runId, request, {
        cwd: fx.root,
        prompt: "work",
        model: request.worker.model,
        effort: "high",
        ultracode: false,
      }, {
        readiness,
        discover: discoverFixture,
        beforeLaunch: () => Promise.resolve(),
        director,
        fableChosen: false,
        launch: () =>
          Promise.resolve({
            evidence: {
              reportedModel: request.worker.model,
              observedEffort: "high",
              observedUltracode: "unknown" as const,
              sessionRef: "opus-session",
              exitCode: 0,
            },
            turn: "blocked",
            quota: {},
          }),
      });
      await recordAssignmentProgress(run.runId, prior.key, prior.handoffId, {
        worktree: fx.root,
        worktreeDigest: "b".repeat(64),
        pullRequest: { number: 50, review: "findings", merge: "open" },
      }, director);
      let issue: IssueMetadata = {
        repository: repo,
        number: 2355,
        state: "OPEN",
        title: "Task",
        body: "Spec",
        author: "author",
        labels: ["Opus", "Urgent"],
        assignees: ["josh"],
      };
      let failReadback = false;
      let edits = 0;
      let currentCapacity: CapacityReport = capacity();
      const pickup: PickupSource = {
        capacity: () => Promise.resolve(currentCapacity),
        readIssue: () => {
          if (failReadback) {
            failReadback = false;
            return Promise.reject(new Error("unreadable"));
          }
          return Promise.resolve(structuredClone(issue));
        },
        editLabels: (_repo, _number, remove, add) => {
          issue = { ...issue, labels: [...issue.labels.filter((label) => label !== remove), add] };
          edits++;
          failReadback = interrupt && edits === 1;
          return Promise.resolve();
        },
      };
      const snapshot: TransferSnapshot = {
        repository: repo,
        number: 2355,
        workerSession: "opus-session",
        worktree: fx.root,
        pullRequest: 50,
        branchHead: "a".repeat(40),
        localBranch: "agy/2355-test",
        baseCommit: "f".repeat(40),
        worktreeDigest: "b".repeat(64),
        findingsDigest: "c".repeat(64),
        checksDigest: "d".repeat(64),
        metadataDigest: await digest(
          JSON.stringify({
            number: 50,
            state: "OPEN",
            head: "feature",
            oid: "a".repeat(40),
            base: "dev",
          }),
        ),
        contributors: ["Opus"],
        reviewer: "Astra",
      };
      const source: TransferSource = { snapshot: () => Promise.resolve(structuredClone(snapshot)) };
      const settings = {
        source,
        pickup,
        director,
        stopped: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
      };
      let prepared: { transferId: string; handoffId: string; model: "Neon" | "Terra" };
      if (interrupt) {
        await assertRejects(() => prepareOpusTransfer(run.runId, prior.key, settings));
        const interrupted = await readRun(run.runId, director);
        assert("record" in interrupted);
        const intent = interrupted.record.transferIntents![0];
        assertEquals(intent.status, "intended");
        await fx.invocation(SESSION_A, `resume ${run.runId}`);
        const recovered = await resumeAndReconcile(run.runId, {
          discover: discoverFixture,
          plan: () =>
            Promise.resolve({
              places: 1,
              active: [],
              manual: [],
              choices: {},
              contributors: {},
              reviewerSlots: {},
            }),
          queue: { inspect: () => Promise.reject(new Error("PR evidence unavailable")) },
          inspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
        }, director);
        assertEquals(recovered.kind, "reconciled");
        await assertRejects(
          () => reconcileOpusTransfer(run.runId, intent.id, settings),
          Error,
          "held",
        );
        assertEquals(edits, 1);
        let inspectedSession = "";
        await assertRejects(
          () =>
            reconcileHeldAssignment(run.runId, prior.key, {
              inspect: (assignment) => {
                inspectedSession = assignment.worker.sessionRef ?? "missing";
                return Promise.resolve({ worker: "unknown", worktree: "unknown" });
              },
              checkPlan: () => Promise.resolve(true),
            }, director),
          Error,
          "not safe",
        );
        assertEquals(inspectedSession, "opus-session");
        for (
          const evidence of [
            { worker: "running" as const, worktree: "unchanged" as const },
            { worker: "stopped" as const, worktree: "changed" as const },
          ]
        ) {
          await assertRejects(() =>
            reconcileHeldAssignment(run.runId, prior.key, {
              inspect: () => Promise.resolve(evidence),
              checkPlan: () => Promise.resolve(true),
            }, director)
          );
        }
        await assertRejects(() =>
          reconcileHeldAssignment(run.runId, prior.key, {
            inspect: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
            checkPlan: () => Promise.resolve(false),
          }, director)
        );
        const recoveryOptions = {
          director,
          pickup,
          transferSource: source,
          transferStopped: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
          recoveryInspect: () =>
            Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const }),
          queueSource: {
            inspect: () =>
              Promise.resolve({
                pullRequest: {
                  repository: repo,
                  number: 50,
                  title: "PR",
                  state: "open" as const,
                  draft: false,
                  owner: "author",
                  headRepository: repo,
                  headBranch: "feature",
                  head: snapshot.branchHead,
                  base: snapshot.baseCommit,
                  baseBranch: "dev",
                },
                currentBaseTip: snapshot.baseCommit,
                activeAuthor: true,
                repairInProgress: true,
                repairAccess: "allowed" as const,
              }),
          },
        };
        currentCapacity = {
          ...capacity(),
          evidence: { ...capacity().evidence, neon: "exhausted" },
        };
        await assertRejects(() =>
          directorCommand(["reconcile-held", run.runId, prior.key], recoveryOptions)
        );
        currentCapacity = capacity();
        await directorCommand(["reconcile-held", run.runId, prior.key], recoveryOptions);
        currentCapacity = {
          ...capacity(),
          evidence: { ...capacity().evidence, neon: "exhausted" },
        };
        await assertRejects(() => reconcileOpusTransfer(run.runId, intent.id, settings));
        currentCapacity = capacity();
        await assertRejects(() =>
          reconcileOpusTransfer(run.runId, intent.id, {
            ...settings,
            source: {
              snapshot: () => Promise.resolve({ ...snapshot, baseCommit: "9".repeat(40) }),
            },
          })
        );
        await assertRejects(() =>
          reconcileOpusTransfer(run.runId, intent.id, {
            ...settings,
            source: { snapshot: () => Promise.reject(new Error("unreadable live base")) },
          })
        );
        await reconcileOpusTransfer(run.runId, intent.id, settings);
        assertEquals(edits, 1);
        prepared = {
          transferId: intent.id,
          handoffId: intent.nextHandoffId,
          model: intent.workerLabel,
        };
      } else prepared = await prepareOpusTransfer(run.runId, prior.key, settings);
      assertEquals(prepared.model, "Neon");
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(saved.record.assignments.map((item) => item.status), ["released", "intended"]);
      assertEquals(saved.record.assignments[0].worker.sessionRef, "opus-session");
      assertEquals(activeAssignment(saved.record, prior.key)?.worktree, fx.root);
      assertEquals(activeAssignment(saved.record, prior.key)?.pullRequest?.number, 50);
      assertEquals(saved.record.transferIntents?.[0].status, "verified");
      assertEquals(saved.record.transferIntents?.[0].originalModel, "claude-opus-5-6");
      assertEquals(issue.labels.sort(), ["Neon", "Urgent"]);
      await assertRejects(() =>
        launchOpusTransfer(run.runId, prepared.transferId, {
          ...settings,
          source: { snapshot: () => Promise.resolve({ ...snapshot, baseCommit: "9".repeat(40) }) },
        })
      );
      await assertRejects(() =>
        launchOpusTransfer(run.runId, prepared.transferId, {
          source: {
            snapshot: () => Promise.resolve({ ...snapshot, findingsDigest: "f".repeat(64) }),
          },
          pickup,
          director,
          stopped: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
        })
      );
      const guardResults: Array<{ ok: boolean; unchanged: boolean }> = [];
      await launchOpusTransfer(run.runId, prepared.transferId, {
        source,
        pickup,
        director,
        stopped: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
        launchAgy: async (input) => {
          assertEquals(input.cwd, fx.root);
          assert(input.prompt.includes(prepared.handoffId));
          const before = await readRun(run.runId, director);
          for (const mode of ["changed", "unreadable", "stable"] as const) {
            let late = false;
            const output = (text: string) => ({
              success: true,
              stdout: new TextEncoder().encode(text),
            });
            const ok = await verifyAgyTransfer(
              run.runId,
              prior.key,
              prepared.transferId,
              input.model,
              fx.root,
              {
                ...director,
                readTerminalOrigin: () =>
                  late && mode === "unreadable"
                    ? Promise.reject(new Error("private fixture"))
                    : Promise.resolve({
                      kind: "session",
                      id: late && mode === "changed" ? "session:other" : "session:fixture",
                    }),
                readAgyProcesses: () => Promise.resolve([]),
                fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
                stopped: () => Promise.resolve(true),
                command: (name, args) =>
                  Promise.resolve(output(
                    name === "gh"
                      ? JSON.stringify({
                        number: 50,
                        state: "OPEN",
                        headRefName: "feature",
                        headRefOid: snapshot.branchHead,
                        baseRefName: "dev",
                        headRepository: { nameWithOwner: repo },
                        isCrossRepository: false,
                      })
                      : args[0] === "rev-parse"
                      ? snapshot.branchHead
                      : args[0] === "branch"
                      ? snapshot.localBranch
                      : args[0] === "remote"
                      ? `https://github.com/${repo}.git`
                      : `${snapshot.baseCommit}\trefs/heads/dev\n`,
                  )),
                readIssue: () => {
                  late = true;
                  return Promise.resolve(structuredClone(issue));
                },
              },
            );
            guardResults.push({
              ok,
              unchanged:
                JSON.stringify(await readRun(run.runId, director)) === JSON.stringify(before),
            });
          }
          return {
            evidence: { reportedModel: input.model, sessionRef: "neon-session", exitCode: 0 },
            turn: "finished",
            worktree: fx.root,
          };
        },
      });
      assertEquals(guardResults, [{ ok: false, unchanged: true }, { ok: false, unchanged: true }, {
        ok: true,
        unchanged: true,
      }]);
      const launched = await readRun(run.runId, director);
      assert("record" in launched);
      assertEquals(launched.record.transferIntents?.[0].status, "completed");
      assertEquals(activeAssignment(launched.record, prior.key)?.worker.sessionRef, "neon-session");
      assertEquals(activeAssignment(launched.record, prior.key)?.pullRequest?.number, 50);
      await recordAssignmentProgress(run.runId, prior.key, prepared.handoffId, {
        worktree: fx.root,
        worktreeDigest: snapshot.worktreeDigest,
      }, director);
      currentCapacity = {
        ...capacity(),
        evidence: {
          ...capacity().evidence,
          neon: "exhausted" as const,
          contributors: ["Opus", "Neon"],
        },
      };
      const nextSnapshot = {
        ...snapshot,
        workerSession: "neon-session",
        contributors: ["Opus", "Neon"],
      };
      const nextSource: TransferSource = {
        snapshot: () => Promise.resolve(structuredClone(nextSnapshot)),
      };
      const terra = await prepareOpusTransfer(run.runId, prior.key, {
        ...settings,
        source: nextSource,
      });
      assertEquals(terra.model, "Terra");
      const native = await launchOpusTransfer(run.runId, terra.transferId, {
        ...settings,
        source: nextSource,
      }) as { kind: string; effort: string; prompt: string; taskName: string; launchId: string };
      assertEquals(native.kind, "native-handoff");
      assertEquals(native.effort, "xhigh");
      assert(native.prompt.includes(terra.handoffId));
      const pending = await readRun(run.runId, director);
      assert("record" in pending);
      assertEquals(pending.record.transferIntents?.at(-1)?.status, "launching");
      const codexHolds = async () => {
        const saved = await readRun(run.runId, director);
        assert("record" in saved);
        return activeAllowanceReservations([saved.record]).counts.codex;
      };
      const reserved = await codexHolds();
      const relaunch = () =>
        launchOpusTransfer(run.runId, terra.transferId, {
          ...settings,
          source: nextSource,
        }) as Promise<typeof native>;
      // A CLI launch refused for its allowance gives it up and leaves the transfer ready to launch.
      const consume = (
        codex: number,
        launchId = native.launchId,
        late = 0,
        extra: Partial<typeof director> = {},
      ) =>
        consumeCodexLaunch(
          run.runId,
          prior.key,
          terra.handoffId,
          { model: "gpt-6.1-terra", effort: "xhigh", launchId },
          { promptDigest: "a".repeat(64), cwd: "/tmp" },
          {
            ...director,
            now: () => new Date(Date.now() + late),
            readAllowanceBalances: () => Promise.resolve({ codex: [codex] }),
            ...extra,
          },
        );
      await assertRejects(() => consume(0), Error, "codex allowance is unavailable");
      const refused = await readRun(run.runId, director);
      assert("record" in refused);
      assertEquals(refused.record.transferIntents?.at(-1)?.status, "verified");
      assertEquals(activeAssignment(refused.record, prior.key)?.status, "intended");
      assertEquals(await codexHolds(), reserved - 1);
      // The refused preparation cannot run, even with allowance to spare. It must launch again.
      await assertRejects(() => consume(0.9), Error, "checked and launched again");
      assertEquals(await codexHolds(), reserved - 1);
      // A launch keeps to the route and the assessment that prepared it, until the CLI starts.
      const { launchId: aged } = await relaunch();
      await assertRejects(() => consume(0.9, aged, 65_000), Error, "changed or expired");
      assertEquals(await codexHolds(), reserved - 1);
      // Saving that the launch is used takes time too.
      const { launchId: slow } = await relaunch();
      let passed = 0;
      await assertRejects(
        () =>
          consume(0.9, slow, 0, {
            now: () => new Date(Date.now() + passed),
            beforeRename: () => {
              passed = 65_000;
              return Promise.resolve();
            },
          }),
        Error,
        "changed or expired",
      );
      assertEquals(await codexHolds(), reserved - 1);
      const { launchId: replaced } = await relaunch();
      const reassessed = await readRun(run.runId, director);
      assert("record" in reassessed);
      reassessed.record.transferIntents!.at(-1)!.assessment = "{}";
      await saveRecord(reassessed.record, director);
      await assertRejects(() => consume(0.9, replaced), Error, "changed or expired");
      const second = await relaunch();
      // The transfer and its checkout stay the same, but this is another launch.
      assertEquals({ ...second, launchId: native.launchId }, native);
      assert(second.launchId && second.launchId !== native.launchId);
      assertEquals(await codexHolds(), reserved);
      // The refused preparation stays refused, and trying it leaves the new one as it was.
      await assertRejects(() => consume(0.9), Error, "stale or consumed");
      assertEquals(await codexHolds(), reserved);
      const ready = await readRun(run.runId, director);
      assert("record" in ready);
      assertEquals(ready.record.transferIntents?.at(-1)?.status, "launching");
      assertEquals(
        activeAssignment(ready.record, prior.key)?.handoffs.at(-1)?.launchId,
        second.launchId,
      );
      assertEquals(pending.record.transferIntents?.at(-1)?.originalModel, "claude-opus-5-6");
      assertEquals(activeAssignment(pending.record, prior.key)?.worker.sessionRef, undefined);
      const childPath = `/root/${native.taskName}`;
      assertEquals(
        native.taskName,
        await nativeTaskName(terra.handoffId, repo, 2355, "work-issue", "gpt-6.1-terra", "xhigh"),
      );
      await fx.session(SESSION_B, {
        model: "gpt-6.1-terra",
        meta: {
          source: {
            subagent: { thread_spawn: { parent_thread_id: SESSION_A, agent_path: childPath } },
          },
        },
      });
      const { readCodexIdentity } = await import("../src/shared/codex_running_model.ts");
      const baseEnv = director.env!;
      const identity = await readCodexIdentity({
        ...director,
        env: (name) => name === "CODEX_THREAD_ID" ? SESSION_B : baseEnv(name),
      });
      assertEquals(identity.model, "gpt-6.1-terra");
      await Deno.writeTextFile(
        fx.sessionPath(SESSION_B),
        JSON.stringify({
          type: "turn_context",
          payload: { model: "gpt-6.1-terra", effort: "xhigh" },
        }) + "\n",
        { append: true },
      );
      const call = {
        type: "response_item",
        payload: {
          type: "function_call",
          namespace: "collaboration",
          name: "spawn_agent",
          call_id: "transfer-call",
          arguments: JSON.stringify({ task_name: native.taskName, message: "[opaque]" }),
        },
      };
      const result = {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "transfer-call",
          output: JSON.stringify({ task_name: childPath }),
        },
      };
      assert(
        matchesNativeSpawn(
          [call, result].map((row) => JSON.stringify(row)).join("\n"),
          childPath,
          native.taskName,
        ),
      );
      await Deno.writeTextFile(
        fx.sessionPath(SESSION_A),
        [call, result].map((row) => JSON.stringify(row)).join("\n") + "\n",
        { append: true },
      );
      await observeCodexHandoff(run.runId, prior.key, terra.handoffId, SESSION_B, director);
      const complete = await readRun(run.runId, director);
      assert("record" in complete);
      assertEquals(complete.record.transferIntents?.at(-1)?.status, "completed");
      await assertRejects(() =>
        prepareOpusTransfer(run.runId, prior.key, {
          source,
          pickup,
          director,
          stopped: () => Promise.resolve(true),
          fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
        })
      );
    }));
}

for (const form of ["any-order", undefined] as const) {
  Deno.test(`PR-shaped repair transfer reconciles its original worker and preserves the action (${form ?? "saved before the forms"})`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, "prs web-jam-tools");
      const director = fx.options(SESSION_A),
        run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
      const head = "a".repeat(40), base = "f".repeat(40), fingerprint = "b".repeat(64);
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
        base,
        baseBranch: "dev",
      };
      const pulls = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      };
      await refreshPullRequestRun(run.runId, pulls, director);
      const action = {
        head,
        baseTip: base,
        baseBranch: "dev",
        promptDigest: "c".repeat(64),
        worktree: fx.root,
        worktreeDigest: fingerprint,
        action: "fix-implementer" as const,
        reviewer: "Neon",
      };
      const handoffId = crypto.randomUUID();
      const claim = await claimPullRequestAction(
        run.runId,
        {
          repository: repo,
          number: 50,
          targetKind: "pr",
          pullRequest: { number: 50 },
          prAction: action,
          skill: "fix-pr",
          worker: request.worker,
        },
        handoffId,
        director,
      );
      await recordOutcome(run.runId, claim.key, handoffId, {
        reportedModel: request.worker.model,
        sessionRef: "repair-opus",
        observedEffort: "high",
        observedUltracode: "unknown",
        turnStatus: "blocked",
      }, director);
      await recordAssignmentProgress(run.runId, claim.key, handoffId, {
        worktree: fx.root,
        worktreeDigest: fingerprint,
      }, director);
      let capacityReport: CapacityReport = capacity();
      let contributors = ["Opus"];
      const pickup: PickupSource = {
        capacity: () => Promise.resolve(capacityReport),
        readIssue: () => Promise.reject(new Error("PR transfer must not read issue")),
        editLabels: () => Promise.reject(new Error("PR transfer must not edit labels")),
      };
      const snapshot: TransferSnapshot = {
        repository: repo,
        number: 50,
        workerSession: "repair-opus",
        worktree: fx.root,
        pullRequest: 50,
        branchHead: head,
        localBranch: "fix-pr/50",
        baseCommit: base,
        worktreeDigest: fingerprint,
        findingsDigest: "d".repeat(64),
        checksDigest: "e".repeat(64),
        metadataDigest: "f".repeat(64),
        contributors: ["Opus"],
        reviewer: "Astra",
      };
      const older = { findingsDigest: "1".repeat(64), checksDigest: "2".repeat(64) };
      let reads = 0, interrupt = true;
      const source = {
        snapshot: (assignment: Assignment, evidenceForm?: TransferIntent["evidenceForm"]) => {
          reads++;
          if (interrupt && reads === 2) return Promise.reject(new Error("interrupted"));
          return Promise.resolve({
            ...snapshot,
            ...(evidenceForm ? {} : older),
            workerSession: assignment.worker.sessionRef!,
            contributors,
          });
        },
      };
      const settings = {
        source,
        pickup,
        director,
        stopped: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(fingerprint),
      };
      // A name that Git refuses is no branch, and Git allows one made of Unicode spaces.
      for (snapshot.localBranch of ["", " ", "bad name", "a..b"]) {
        await assertRejects(
          () => prepareOpusTransfer(run.runId, claim.key, settings),
          Error,
          "evidence is incomplete",
        );
        reads = 0;
      }
      snapshot.localBranch = "\u2003";
      await assertRejects(
        () => prepareOpusTransfer(run.runId, claim.key, settings),
        Error,
        "interrupted",
      );
      interrupt = false;
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      const transfer = saved.record.transferIntents![0];
      assertEquals(transfer.evidenceForm, "any-order");
      if (!form) {
        delete transfer.evidenceForm;
        Object.assign(transfer, older);
        await saveRecord(saved.record, director);
      }
      await fx.invocation(SESSION_A, `resume ${run.runId}`);
      const queueSource = {
        pullRequests: pulls,
        inspect: () =>
          Promise.resolve({
            pullRequest: pr,
            currentBaseTip: base,
            activeAuthor: true,
            repairInProgress: true,
            repairAccess: "allowed" as const,
          }),
      };
      await resumeAndReconcile(run.runId, {
        queue: queueSource,
        inspect: () => Promise.resolve({ worker: "unknown", worktree: "unknown" }),
      }, director);
      const cli = {
        director,
        pickup,
        transferSource: source,
        transferStopped: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(fingerprint),
        queueSource,
        recoveryInspect: (assignment: Assignment) => {
          assertEquals(assignment.worker.sessionRef, "repair-opus");
          return Promise.resolve({ worker: "stopped" as const, worktree: "unchanged" as const });
        },
      };
      await directorCommand(["reconcile-held", run.runId, claim.key], cli);
      await directorCommand(["reconcile-opus-transfer", run.runId, transfer.id], cli);
      const before = await readRun(run.runId, director);
      assert("record" in before);
      const replacement = activeAssignment(before.record, claim.key)!;
      assertEquals(replacement.targetKind, "pr");
      assertEquals(replacement.prAction?.head, head);
      assertEquals(replacement.prAction?.worktreeDigest, fingerprint);
      // Astra reviews the transferred repair. The earlier choice stays with the worker that stopped.
      assertEquals(replacement.prAction?.reviewer, "Astra");
      assertEquals(
        before.record.assignments.find((item) => item.status === "released")?.prAction?.reviewer,
        "Neon",
      );
      await launchOpusTransfer(run.runId, transfer.id, {
        ...settings,
        launchAgy: (input) =>
          Promise.resolve({
            evidence: { reportedModel: input.model, sessionRef: "repair-neon" },
            turn: "finished",
            worktree: fx.root,
          }),
      });
      const after = await readRun(run.runId, director);
      assert("record" in after);
      assertEquals(activeAssignment(after.record, claim.key)?.worker.sessionRef, "repair-neon");
      assertEquals(activeAssignment(after.record, claim.key)?.prAction?.head, head);
      await recordAssignmentProgress(run.runId, claim.key, transfer.nextHandoffId, {
        worktree: fx.root,
        worktreeDigest: fingerprint,
      }, director);
      contributors = ["Opus", "Neon"];
      capacityReport = {
        ...capacity(),
        evidence: { ...capacity().evidence, neon: "exhausted" as const, contributors },
      };
      const next = await prepareOpusTransfer(run.runId, claim.key, settings);
      assertEquals(next.model, "Terra");
      const native = await launchOpusTransfer(run.runId, next.transferId, settings) as {
        kind: string;
        key: string;
        handoffId: string;
        taskName: string;
        prompt: string;
      };
      assertEquals(native.kind, "native-handoff");
      const pending = await readRun(run.runId, director);
      assert("record" in pending);
      const nativeAction = activeAssignment(pending.record, claim.key)!.prAction!;
      assertEquals(
        native.taskName,
        await nativeTaskName(
          native.handoffId,
          repo,
          50,
          "fix-pr",
          "gpt-6.1-terra",
          "xhigh",
          nativeAction.promptDigest,
        ),
      );
      const childPath = `/root/${native.taskName}`;
      await fx.session(SESSION_B, {
        model: "gpt-6.1-terra",
        meta: {
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: SESSION_A,
                agent_path: childPath,
              },
            },
          },
        },
      });
      await Deno.writeTextFile(
        fx.sessionPath(SESSION_B),
        JSON.stringify({
          type: "turn_context",
          payload: {
            model: "gpt-6.1-terra",
            effort: "xhigh",
          },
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
              call_id: "pr-transfer",
              arguments: JSON.stringify({ task_name: native.taskName }),
            },
          },
          {
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: "pr-transfer",
              output: JSON.stringify({ task_name: childPath }),
            },
          },
        ].map((event) => JSON.stringify(event)).join("\n") + "\n",
        { append: true },
      );
      await observeCodexHandoff(run.runId, native.key, native.handoffId, SESSION_B, director);
      const observed = await readRun(run.runId, director);
      assert("record" in observed);
      assertEquals(activeAssignment(observed.record, claim.key)?.worker.sessionRef, SESSION_B);
    }));
}

Deno.test("paused repair preserves its issue label and verified PR checkout", () =>
  withDirectorFixture(async (fx) => {
    const { claimAssignment, recordOutcome } = await import("../src/director/run.ts");
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
    const repair = { ...request, skill: "fix-pr" as const };
    const claim = await claimAssignment(run.runId, repair, director);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      reportedModel: repair.worker.model,
      sessionRef: "repair-opus",
      observedEffort: "high",
      observedUltracode: "unknown",
      turnStatus: "blocked",
    }, director);
    await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
      worktree: fx.root,
      worktreeDigest: "b".repeat(64),
      pullRequest: { number: 50 },
    }, director);
    let edits = 0;
    const pickup: PickupSource = {
      capacity: () => Promise.resolve(capacity()),
      readIssue: () => Promise.reject(new Error("repair must not read issue")),
      editLabels: () => {
        edits++;
        return Promise.resolve();
      },
    };
    const snapshot: TransferSnapshot = {
      repository: repo,
      number: 2355,
      workerSession: "repair-opus",
      worktree: fx.root,
      pullRequest: 50,
      branchHead: "a".repeat(40),
      localBranch: "fix-pr/50",
      baseCommit: "f".repeat(40),
      worktreeDigest: "b".repeat(64),
      findingsDigest: "c".repeat(64),
      checksDigest: "d".repeat(64),
      metadataDigest: "e".repeat(64),
      contributors: ["Opus"],
      reviewer: "Astra",
    };
    const options = {
      director,
      pickup,
      source: { snapshot: () => Promise.resolve(structuredClone(snapshot)) },
      stopped: () => Promise.resolve(true),
      fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
    };
    const transfer = await prepareOpusTransfer(run.runId, claim.key, options);
    await launchOpusTransfer(run.runId, transfer.transferId, {
      ...options,
      launchAgy: (input) =>
        Promise.resolve({
          evidence: { reportedModel: input.model, sessionRef: "repair-neon" },
          turn: "finished",
          worktree: fx.root,
        }),
    });
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(edits, 0);
    assertEquals(activeAssignment(saved.record, claim.key)?.pullRequest?.number, 50);
    assertEquals(activeAssignment(saved.record, claim.key)?.worker.sessionRef, "repair-neon");
  }));

for (const worker of ["Neon", "Terra"] as const) {
  Deno.test(`transfer requires reservation+claim and rechecks unknown reset (${worker})`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const director = fx.options(SESSION_A, {
        readAllowanceBalances: () =>
          Promise.resolve({ "agy-gemini": [0.9, 0.9], codex: [0.9, 0.9] }),
      });
      await fx.invocation(SESSION_A, "prs web-jam-tools");
      const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, director);
      const head = "a".repeat(40), baseSha = "f".repeat(40), fingerprint = "b".repeat(64);
      const pr = {
        repository: repo,
        number: 50,
        title: "PR",
        state: "open" as const,
        draft: false,
        owner: "author",
        headRepository: repo,
        headBranch: "fix-pr/50",
        head,
        base: baseSha,
        baseBranch: "dev",
      };
      await refreshPullRequestRun(
        run.runId,
        {
          open: () => Promise.resolve([pr]),
          read: () => Promise.resolve(pr),
          baseTip: () => Promise.resolve(baseSha),
        },
        director,
      );
      const handoffId = crypto.randomUUID();
      const claim = await claimPullRequestAction(
        run.runId,
        {
          repository: repo,
          number: 50,
          targetKind: "pr",
          pullRequest: { number: 50 },
          skill: "fix-pr",
          worker: {
            tool: "claude-code",
            model: "claude-opus-5-6",
            effort: "high",
            ultracode: false,
          },
          prAction: {
            head,
            baseTip: baseSha,
            baseBranch: "dev",
            worktree: fx.root,
            worktreeDigest: fingerprint,
            action: "fix-implementer",
            reviewer: "Astra",
            promptDigest: "2".repeat(64),
          },
        },
        handoffId,
        director,
      );
      await recordOutcome(run.runId, claim.key, handoffId, {
        sessionRef: "repair-opus",
        reportedModel: "claude-opus-5-6",
        observedEffort: "high",
        observedUltracode: "unknown",
        turnStatus: "blocked",
      }, director);
      await recordAssignmentProgress(run.runId, claim.key, handoffId, {
        worktree: fx.root,
        worktreeDigest: "b".repeat(64),
      }, director);
      let opusStatus: "exhausted" | "available" = "exhausted";
      const report = (): CapacityReport => ({
        evidence: {
          opus: opusStatus,
          neon: worker === "Neon" ? "available" : "exhausted",
          codex: "available",
          reviewer: { model: "Astra", capacity: "available", eligible: true },
          contributors: ["Opus"],
          allowedModels: ["Opus", "Neon", "Terra"],
        },
        sourceRef: "transfer-report",
        observedAt: new Date(Date.now() - 1_000).toISOString(),
        validUntil: new Date(Date.now() + 60_000).toISOString(),
        endUnknown: true,
      });
      const pickup: PickupSource = {
        capacity: () => Promise.resolve(report()),
        recheck: () => Promise.resolve(report()),
        readIssue: () => Promise.reject(new Error("unused")),
        editLabels: () => Promise.resolve(),
      };
      const snapshot: TransferSnapshot = {
        repository: repo,
        number: 50,
        workerSession: "repair-opus",
        worktree: fx.root,
        pullRequest: 50,
        branchHead: "a".repeat(40),
        localBranch: "fix-pr/50",
        baseCommit: "f".repeat(40),
        worktreeDigest: "b".repeat(64),
        findingsDigest: "c".repeat(64),
        checksDigest: "d".repeat(64),
        metadataDigest: "e".repeat(64),
        contributors: ["Opus"],
        reviewer: "Astra",
      };
      const base = {
        director,
        pickup,
        source: { snapshot: () => Promise.resolve(structuredClone(snapshot)) },
        stopped: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
      };
      const transfer = await prepareOpusTransfer(run.runId, claim.key, base);
      // 1) Removing both reservation and claim stops transfer launch renewal.
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      const handoff = activeAssignment(saved.record, claim.key)!.handoffs.at(-1)!;
      const origRes = structuredClone(handoff.allowanceReservation);
      const origClaim = handoff.allowanceClaim;
      delete handoff.allowanceReservation;
      delete handoff.allowanceClaim;
      await saveRecord(saved.record, director);
      await assertRejects(
        () =>
          advanceTransferIntent(run.runId, transfer.transferId, "verified", "launching", director),
        Error,
        "no longer holds its allowance",
      );
      // Released reservation without matching launchRetiredAt is also rejected.
      handoff.allowanceReservation = { ...origRes!, releasedAt: new Date().toISOString() };
      handoff.allowanceClaim = origClaim;
      await saveRecord(saved.record, director);
      await assertRejects(
        () =>
          advanceTransferIntent(run.runId, transfer.transferId, "verified", "launching", director),
        Error,
        "no longer holds its allowance",
      );
      // Restore valid active claim.
      handoff.allowanceReservation = origRes;
      await saveRecord(saved.record, director);

      // 2) Unannounced Opus reset during save stops both Neon wrapper and Terra native transfer launch.
      let agyCalls = 0;
      const racingPickup: PickupSource = {
        ...pickup,
        recheck: () => {
          opusStatus = "available";
          return Promise.resolve(report());
        },
      };
      await assertRejects(
        () =>
          launchOpusTransfer(run.runId, transfer.transferId, {
            ...base,
            pickup: racingPickup,
            launchAgy: () => {
              agyCalls++;
              return Promise.resolve({ evidence: {}, turn: "finished" });
            },
          }),
        Error,
        "Capacity or independent reviewer changed before transfer",
      );
      assertEquals(agyCalls, 0);
      const after = await readRun(run.runId, director);
      assert("record" in after);
      assertEquals(
        after.record.transferIntents!.find((item) => item.id === transfer.transferId)?.status,
        "verified",
      );
      // After the refused launch released the pair with matching launchRetiredAt, retrying succeeds once Opus is exhausted again.
      opusStatus = "exhausted";
      const retried = await launchOpusTransfer(run.runId, transfer.transferId, {
        ...base,
        launchAgy: (input) =>
          Promise.resolve({
            evidence: { reportedModel: input.model, sessionRef: "repair-neon-retry" },
            turn: "finished",
            worktree: fx.root,
          }),
      });
      assert(retried);
    }));
}

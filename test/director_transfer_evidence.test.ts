/** What a transfer relies on has to hold until its issue is edited and its replacement starts. */
import { chooseOpusRoute } from "../src/director/quota.ts";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  type AgyTransferLaunch,
  verifyAndConsumeAgyTransfer,
} from "../src/director/agy_transfer_guard.ts";
import { readDirectorInvocation } from "../src/director/invocation.ts";
import {
  attestOperatorAvailability,
  attestOperatorLimit,
  challengeOperatorLimit,
} from "../src/director/operator_capacity.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import {
  activeAssignment,
  type Assignment,
  bindClaim,
  type RunRecord,
} from "../src/director/record.ts";
import type { PlanningCapacities } from "../src/director/plan_assessment.ts";
import { reconcileHeldAssignment } from "../src/director/recovery.ts";
import type { CapacityReport, IssueMetadata, PickupSource } from "../src/director/routing.ts";
import {
  claimAssignment,
  type DirectorOptions,
  recordAssignmentProgress,
  recordOutcome,
  recordQuestion,
  resumeRun,
  startRun,
} from "../src/director/run.ts";
import { readRun, runPaths, saveRecord, withFileLock } from "../src/director/store.ts";
import { runCodexExecTurn } from "../src/director/codex_exec.ts";
import { startReturnedHandoff } from "../src/director/codex_worker.ts";
import {
  activeAllowanceReservations,
  countTerminalLiveJobs,
  type ExternalLocalJob,
} from "../src/director/terminal_capacity.ts";
import {
  assessedTransferCapacity,
  attestTransfer,
  challengeTransfer,
  currentTransferCapacity,
} from "../src/director/transfer_capacity.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
import {
  githubTransferSource,
  launchOpusTransfer,
  prepareOpusTransfer,
  reconcileOpusTransfer,
  type TransferSnapshot,
  transferTarget,
} from "../src/director/transfer.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
  locksHeld,
  SESSION_A,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const REPO = EPIC_SCOPE.repository, MODEL = "claude-opus-5-6", MINUTE = 60_000;
const [HEAD, BASE] = ["a".repeat(40), "f".repeat(40)];

/** A stopped Opus worker whose work moves to Neon, at a time that the test controls. */
async function stoppedOpus(
  fx: DirectorFixture,
  given: {
    /** How long each capacity report stays valid. */
    minutes: number;
    extra?: Partial<DirectorOptions>;
    evidence?: Partial<TransferSnapshot>;
    /** The Claude Code session that coordinates in place of a Codex one. Its work moves to Terra. */
    claude?: ClaudeSession;
  },
) {
  await fx.session(SESSION_A);
  const clock = { start: Date.now(), late: 0 };
  const now = () => new Date(clock.start + clock.late);
  const extra: Partial<DirectorOptions> = {
    now,
    readAllowanceBalances: () =>
      Promise.resolve({ codex: [0.9], "agy-gemini": [0.9, 0.9], "claude-code": [0.9, 0.9] }),
    ...given.extra,
  };
  const director = given.claude ? given.claude.options(extra) : fx.options(SESSION_A, extra);
  const { runId } = await startRun(EPIC_SCOPE, director);
  const { key, handoffId } = await claimAssignment(runId, {
    repository: REPO,
    number: 2355,
    skill: "work-issue",
    worker: { tool: "claude-code", model: MODEL, effort: "high", ultracode: false },
  }, director);
  await recordOutcome(runId, key, handoffId, {
    reportedModel: MODEL,
    sessionRef: "opus-session",
    observedEffort: "high",
    observedUltracode: "unknown",
    turnStatus: "blocked",
  }, director);
  const snapshot: TransferSnapshot = {
    repository: REPO,
    number: 2355,
    workerSession: "opus-session",
    worktree: fx.root,
    branchHead: HEAD,
    localBranch: "agy/2355-test",
    baseCommit: BASE,
    worktreeDigest: "b".repeat(64),
    findingsDigest: "c".repeat(64),
    checksDigest: "d".repeat(64),
    metadataDigest: "e".repeat(64),
    contributors: ["Opus"],
    reviewer: "Astra",
    ...given.evidence,
  };
  const { worktree, worktreeDigest, pullRequest: number } = snapshot;
  await recordAssignmentProgress(runId, key, handoffId, {
    worktree,
    worktreeDigest,
    ...(number ? { pullRequest: { number, review: "findings", merge: "open" } } : {}),
  }, director);
  const issue: IssueMetadata = {
    repository: REPO,
    number: 2355,
    state: "OPEN",
    title: "Task",
    body: "Spec",
    author: "author",
    labels: ["Opus", "Urgent"],
    assignees: [],
  };
  let reports = 0;
  const steps = { reports: () => reports, beforeRead: () => {}, edit: () => Promise.resolve() };
  const pickup: PickupSource = {
    // The first report asks for more than the later ones.
    capacity: (): Promise<CapacityReport> =>
      Promise.resolve({
        evidence: {
          opus: "exhausted",
          neon: given.claude ? "exhausted" : "available",
          codex: "available",
          reviewer: { model: "Astra", capacity: "available", eligible: true },
          contributors: ["Opus"],
          allowedModels: ["Opus", "Neon", "Terra"],
        },
        sourceRef: `report-${++reports}`,
        observedAt: now().toISOString(),
        validUntil: new Date(now().getTime() + given.minutes * MINUTE).toISOString(),
        minimums: { "agy-gemini": reports === 1 ? 0.2 : 0.05, codex: 0.05 },
      }),
    readIssue: () => {
      steps.beforeRead();
      return Promise.resolve(structuredClone(issue));
    },
    editLabels: async (_repository, _number, remove, add) => {
      await steps.edit();
      issue.labels = [...issue.labels.filter((label) => label !== remove), add];
    },
  };
  const settings = {
    source: { snapshot: () => Promise.resolve(structuredClone(snapshot)) },
    pickup,
    director,
    stopped: () => Promise.resolve(true),
    fingerprint: () => Promise.resolve(worktreeDigest),
  };
  /** The amount that the replacement holds, and the evidence that it was judged by. */
  const saved = async () => {
    const read = await readRun(runId, director);
    assert("record" in read);
    const { record } = read, intent = record.transferIntents!.at(-1)!;
    const { allowanceReservation } = activeAssignment(record, key)!.handoffs.at(-1)!;
    return {
      record,
      amount: allowanceReservation?.minimums?.["agy-gemini"],
      released: !!allowanceReservation?.releasedAt,
      report: intent.capacitySourceRef,
      status: intent.status,
      minutes: (Date.parse(intent.capacityValidUntil) - clock.start) / MINUTE,
    };
  };
  return { clock, director, issue, runId, saved, settings, steps };
}

Deno.test("evidence that ends before the issue is edited changes neither the issue nor the claim", () =>
  withDirectorFixture(async (fx) => {
    const { clock, issue, runId, saved, settings, steps } = await stoppedOpus(fx, { minutes: 1 });
    // The later report ends at exactly the moment when the issue has been read again.
    steps.beforeRead = () => {
      if (steps.reports() === 2) clock.late = MINUTE;
    };
    await assertRejects(
      () => prepareOpusTransfer(runId, `${REPO}#2355`, settings),
      Error,
      "changed or expired",
    );
    assertEquals(steps.reports(), 2);
    assertEquals(issue.labels, ["Opus", "Urgent"]);
    const { amount, report, status } = await saved();
    assertEquals([amount, report, status], [0.2, "report-1", "intended"]);
  }));

Deno.test("an earlier worker that runs again keeps the issue's label as it is", () =>
  withDirectorFixture(async (fx) => {
    const { issue, runId, saved, settings, steps } = await stoppedOpus(fx, { minutes: 1 });
    let running = false, from = 2;
    // It starts when the issue is read for the last time before the edit.
    steps.beforeRead = () => running ||= steps.reports() === from;
    const sources = { ...settings, stopped: () => Promise.resolve(!running) };
    const refused = async (step: () => Promise<unknown>) => {
      await assertRejects(step, Error, "its earlier worker changed");
      assertEquals([steps.reports(), running], [from, true]);
      assertEquals(issue.labels, ["Opus", "Urgent"]);
      const { amount, status, record } = await saved();
      assertEquals([amount, status], [0.2, "intended"]);
      return record.transferIntents![0].id;
    };
    const id = await refused(() => prepareOpusTransfer(runId, `${REPO}#2355`, sources));
    [running, from] = [false, 3];
    await refused(() => reconcileOpusTransfer(runId, id, sources));
    [running, from] = [false, 0];
    await reconcileOpusTransfer(runId, id, sources);
    assertEquals([issue.labels, (await saved()).status], [["Urgent", "Neon"], "verified"]);
  }));

Deno.test("an interrupted edit leaves the claim with the evidence that it was judged by", () =>
  withDirectorFixture(async (fx) => {
    const { runId, saved, settings, steps } = await stoppedOpus(fx, { minutes: 1 });
    steps.edit = () => Promise.reject(new Error("interrupted"));
    await assertRejects(
      () => prepareOpusTransfer(runId, `${REPO}#2355`, settings),
      Error,
      "interrupted",
    );
    const { amount, report, status } = await saved();
    assertEquals([amount, report, status], [0.05, "report-2", "intended"]);
  }));

Deno.test("evidence that ends while the claim is saved leaves the earlier claim in place", () =>
  withDirectorFixture(async (fx) => {
    let late = () => {};
    const { clock, issue, runId, saved, settings, steps } = await stoppedOpus(fx, {
      minutes: 1,
      extra: {
        beforeRename: () => Promise.resolve(late()),
      },
    });
    // The first save after the second report is the claim that comes before the edit.
    late = () => {
      if (steps.reports() === 2) clock.late = MINUTE;
    };
    await assertRejects(
      () => prepareOpusTransfer(runId, `${REPO}#2355`, settings),
      Error,
      "changed or expired",
    );
    assertEquals(steps.reports(), 2);
    assertEquals(issue.labels, ["Opus", "Urgent"]);
    const { amount, report, status } = await saved();
    assertEquals([amount, report, status], [0.2, "report-1", "intended"]);
  }));

Deno.test("a transfer whose evidence ends while its launch is saved starts nothing and can be launched again", () =>
  withDirectorFixture(async (fx) => {
    let late = () => {};
    const { clock, runId, saved, settings } = await stoppedOpus(fx, {
      minutes: 1,
      extra: { beforeRename: () => Promise.resolve(late()) },
    });
    const { transferId } = await prepareOpusTransfer(runId, `${REPO}#2355`, settings);
    let starts = 0;
    const launch = () =>
      launchOpusTransfer(runId, transferId, {
        ...settings,
        launchAgy: ({ model, cwd }) => {
          starts++;
          return Promise.resolve({
            evidence: { reportedModel: model, sessionRef: "neon-session" },
            turn: "finished",
            worktree: cwd,
          });
        },
      });
    late = () => clock.late = MINUTE;
    await assertRejects(launch, Error, "changed or expired");
    const refused = await saved();
    assertEquals([starts, refused.status, refused.released], [0, "verified", true]);
    late = () => {};
    await launch();
    assertEquals([starts, (await saved()).status], [1, "completed"]);
  }));

/** A verified transfer to Neon in a real checkout, with the wrapper's remote reads answered locally. */
async function verifiedTransfer(
  fx: DirectorFixture,
  extra: Partial<DirectorOptions> = {},
  claude?: ClaudeSession,
  /** The number of its pull request, which `show` then changes on GitHub. */
  pullRequest?: number,
) {
  const checkout = `${fx.root}/checkout`, bin = `${fx.root}/bin`, asked = `${fx.root}/asked`;
  const path = Deno.env.get("PATH") ?? "";
  const git = async (...args: string[]) => {
    const { success, stdout } = await new Deno.Command("git", { args, cwd: checkout }).output();
    assert(success, args.join(" "));
    return new TextDecoder().decode(stdout).trim();
  };
  await Deno.mkdir(checkout);
  await git("init", "-q", "-b", "agy/2355-test");
  await git("remote", "add", "origin", `git@github.com:${REPO}.git`);
  const author = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  await git(...author, "commit", "-q", "--allow-empty", "-m", "Work");
  const env: Record<string, string> = { ...fx.env(SESSION_A), HOME: `${fx.root}/home` };
  const project = `${env.HOME}/.claude/projects/test`, sessionId = "opus-session";
  await Deno.mkdir(project, { recursive: true });
  await Deno.writeTextFile(
    `${project}/${sessionId}.jsonl`,
    [
      { type: "user", sessionId, message: { role: "user", content: "Work" } },
      {
        type: "assistant",
        sessionId,
        effort: "high",
        perTurnEffort: "high",
        message: { role: "assistant", model: MODEL, content: [{ type: "text", text: "Done" }] },
      },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n",
  );
  const oid = await git("rev-parse", "HEAD");
  const show = async (change: Record<string, unknown> = {}, inline: unknown[] = []) => {
    const pr = {
      number: pullRequest,
      state: "OPEN",
      headRefName: "agy/2355-test",
      headRefOid: oid,
      baseRefName: "dev",
      headRepository: { nameWithOwner: REPO },
      isCrossRepository: false,
      reviews: [{ id: "R1", body: "Fix this", state: "COMMENTED" }],
      comments: [],
      statusCheckRollup: [{ context: "gate", state: "SUCCESS" }],
      ...change,
    };
    await Deno.writeTextFile(`${fx.root}/pr`, JSON.stringify(pr));
    await Deno.writeTextFile(`${fx.root}/inline`, JSON.stringify([inline]));
  };
  await show();
  /** What the coordinator's own reader finds there, with the remote answered from the same files. */
  const evidence = pullRequest
    ? await githubTransferSource(
      { capacity: () => Promise.reject(new Error("unused")) } as unknown as PickupSource,
      undefined,
      {
        read: async (command, args) =>
          command === "gh"
            ? await Deno.readTextFile(`${fx.root}/${args[0] === "pr" ? "pr" : "inline"}`)
            : args[0] === "ls-remote"
            ? `${BASE}\trefs/heads/dev\n`
            : await git(...args),
        fingerprint: worktreeFingerprint,
      },
      () => Promise.resolve({ contributors: ["Opus"], reviewer: "Astra" }),
    ).snapshot({
      repository: REPO,
      number: 2355,
      skill: "work-issue",
      worktree: checkout,
      worker: { sessionRef: "opus-session" },
      pullRequest: { number: pullRequest },
    } as Assignment, "any-order")
    : {};
  const at = await stoppedOpus(fx, {
    minutes: 10,
    extra: { env: (name) => env[name], readAgyProcesses: () => Promise.resolve([]), ...extra },
    evidence: {
      ...evidence,
      worktree: checkout,
      branchHead: oid,
      worktreeDigest: await worktreeFingerprint(checkout),
    },
    claude,
  });
  await Deno.mkdir(bin);
  const scripts = {
    pgrep: "exit 1",
    git: `if [ "$1" = ls-remote ]; then printf '${BASE}\\trefs/heads/dev\\n'
else PATH='${path}' exec git "$@"; fi`,
    gh: `case "$*" in
"pr view"*) cat '${fx.root}/pr' ;;
*/pulls/*) cat '${fx.root}/inline' ;;
*) touch '${asked}'; cat '${fx.root}/issue' ;;
esac`,
  };
  for (const [name, body] of Object.entries(scripts)) {
    await Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const { runId, issue, director, settings } = at;
  const { transferId } = await prepareOpusTransfer(runId, `${REPO}#2355`, settings);
  await Deno.writeTextFile(
    `${fx.root}/issue`,
    JSON.stringify({
      ...issue,
      repository_url: `https://api.github.com/repos/${REPO}`,
      state: "open",
      labels: issue.labels.map((name) => ({ name })),
      user: { login: issue.author },
    }),
  );
  /** Whether the wrapper's guard has read the issue, which is its last remote step. */
  const issueRead = () => {
    try {
      return Deno.statSync(asked).isFile;
    } catch {
      return false;
    }
  };
  /** What the guard says, when `change` happens after its last remote read and before its locks. */
  const verify = async (
    launch: AgyTransferLaunch,
    change: () => unknown = () => {},
    options: DirectorOptions = director,
  ): Promise<boolean | string> => {
    await Deno.remove(asked).catch(() => {});
    let changed = false;
    try {
      await verifyAndConsumeAgyTransfer(launch, {
        ...options,
        readInvocation: async (...given) => {
          if (issueRead() && !changed) {
            changed = true;
            await change();
          }
          return await readDirectorInvocation(...given);
        },
      });
      return true;
    } catch (error) {
      return String(error);
    }
  };
  /**
   * Launch the transfer with `run` in place of the wrapper. The launch keeps an error of its worker to
   * itself, so whatever `run` finds has to be judged after it.
   */
  const launch = async (run: (launch: AgyTransferLaunch) => Promise<unknown>) => {
    let found: unknown;
    const outcome = await launchOpusTransfer(runId, transferId, {
      ...settings,
      launchAgy: async ({ home: _home, onStart: _start, ...input }) => {
        Deno.env.set("PATH", `${bin}:${path}`);
        try {
          found = await run(input);
        } finally {
          Deno.env.set("PATH", path);
        }
        return { evidence: { exitCode: 1 }, turn: "unknown", refusal: "launch-stale" };
      },
    });
    return { found, outcome };
  };
  return { ...at, bin, checkout, env, git, launch, show, transferId, verify };
}

const KEY = `${REPO}#2355`;
const NOT_STARTED = {
  evidence: { notStarted: true },
  turn: "failed",
  refusal: "launch-stale",
};

Deno.test("a launch of a transfer to Antigravity is refused for anything that changes up to its start", () =>
  withDirectorFixture(async (fx) => {
    const balances: Record<string, number[]> = {
      codex: [0.9],
      "agy-gemini": [0.9, 0.9],
      "claude-code": [0.9, 0.9],
    };
    const jobs: ExternalLocalJob[] = [];
    /** What happens at the next look for processes, and at the next save. */
    const next: { look?: () => unknown; save?: () => unknown } = {};
    const once = async (step: keyof typeof next) => {
      const run = next[step];
      delete next[step];
      await run?.();
    };
    const at = await verifiedTransfer(fx, {
      readAllowanceBalances: () => Promise.resolve(balances),
      readExternalJobs: () => Promise.resolve(jobs),
      readAgyProcesses: async () => {
        await once("look");
        return [];
      },
      beforeRename: () => once("save"),
    });
    const { checkout, clock, director, git, launch, runId, saved, verify } = at;
    // The report is valid for longer than the balances that were read for the reservation.
    assertEquals((await saved()).minutes, 5);
    const paths = runPaths(runId, director);
    const change = async (edit: (record: Awaited<ReturnType<typeof saved>>["record"]) => void) => {
      const { record } = await saved();
      edit(record);
      await saveRecord(record, director);
    };
    /** Report an outage of `allowance` whose message can no longer be found afterwards. */
    const lostReport = async (allowance: "agy-gemini" | "codex", words: string) => {
      const messages = await Deno.readTextFile(fx.sessionPath(SESSION_A));
      await fx.human(SESSION_A, words, new Date(clock.start));
      const { digest } = await challengeOperatorLimit(runId, allowance, director);
      await attestOperatorLimit(runId, allowance, digest, true, director);
      await Deno.writeTextFile(fx.sessionPath(SESSION_A), messages);
    };
    const noReports = () =>
      change((record) => {
        delete record.operatorLimits;
        delete record.operatorLimitWatermarks;
      });
    const changes: Record<string, [() => unknown, () => unknown, string?]> = {
      "the balances end": [() => clock.late = 5 * MINUTE, () => clock.late = 0],
      "the report about its worker is lost": [
        () => lostReport("agy-gemini", "The Gemini allowance is exhausted."),
        noReports,
        "agy-gemini allowance cannot be verified",
      ],
      "the report about its reviewer is lost": [
        () => lostReport("codex", "The Codex allowance is exhausted."),
        noReports,
        "codex allowance cannot be verified",
      ],
      "the balance of its worker is unknown": [
        () => delete balances["agy-gemini"],
        () => balances["agy-gemini"] = [0.9, 0.9],
        "Missing current agy-gemini capacity",
      ],
      "the balance of its reviewer is unknown": [
        () => delete balances.codex,
        () => balances.codex = [0.9],
        "Missing current codex capacity",
      ],
      "a helper takes the only planned place while processes are read": [
        async () => {
          await change((record) => record.planJudgments = { places: 1 });
          next.look = () => jobs.push({ id: "pid:1", tool: "codex" });
        },
        async () => {
          jobs.length = 0;
          await change((record) => delete record.planJudgments);
        },
        "No workstream place is available",
      ],
      "a helper takes the only planned place": [
        async () => {
          await change((record) => record.planJudgments = { places: 1 });
          jobs.push({ id: "pid:1", tool: "codex" });
        },
        async () => {
          jobs.length = 0;
          await change((record) => delete record.planJudgments);
        },
        "No workstream place is available",
      ],
      "its origin changes while processes are read": [
        () => next.look = () => git("remote", "set-url", "origin", "git@github.com:other/repo.git"),
        () => git("remote", "set-url", "origin", `git@github.com:${REPO}.git`),
        "checkout",
      ],
      "a file appears while its launch is saved": [
        () => next.save = () => Deno.writeTextFile(`${checkout}/new`, "new"),
        () => Deno.remove(`${checkout}/new`),
        "checkout",
      ],
      "a question is asked": [
        () =>
          recordQuestion(runId, {
            id: "which",
            text: "Which way?",
            from: "coordinator",
            assignment: KEY,
            askedAt: new Date().toISOString(),
          }, director),
        () => change((record) => record.pendingQuestions = []),
      ],
      "its work is held": [
        () => change((record) => record.recoveryHolds = [KEY]),
        () => change((record) => delete record.recoveryHolds),
      ],
      "a file appears": [
        () => Deno.writeTextFile(`${checkout}/new`, "new"),
        () => Deno.remove(`${checkout}/new`),
      ],
      "other work takes the allowance": [
        () => balances["agy-gemini"] = [0.01, 0.01],
        () => balances["agy-gemini"] = [0.9, 0.9],
      ],
    };
    for (const [name, [make, undo, reason = ""]] of Object.entries(changes)) {
      const { found, outcome } = await launch((input) => verify(input, make));
      assert(found !== true, name);
      assertStringIncludes(`${found}`, reason, name);
      await undo();
      // The refusal is saved: nothing is held, the work stays owned, and it can be launched again.
      const { amount, released, status, record } = await saved();
      assertEquals([amount, released, status], [0.05, true, "verified"], name);
      assertEquals(activeAssignment(record, KEY)?.status, "intended", name);
      assertEquals(outcome as unknown, NOT_STARTED, name);
    }
    // Nothing can change the run while it is judged for the last time.
    const { found: locked } = await launch((input) =>
      withFileLock(
        paths.lock,
        () => verify(input, undefined, { ...director, lockWaitMs: 50 }),
        director,
      )
    );
    assertStringIncludes(`${locked}`, "held by another Director process");
    const { found } = await launch((input) => verify(input));
    assertEquals(found, true);
    const { status } = await saved();
    assertEquals(status, "launching");
  }));

Deno.test("an outage that is reported while a transfer to Antigravity is checked stops it", () =>
  withDirectorFixture(async (fx) => {
    const { clock, director, launch, runId, saved, verify } = await verifiedTransfer(fx);
    const { found } = await launch((input) =>
      verify(input, async () => {
        await fx.human(SESSION_A, "The Gemini allowance is exhausted.", new Date(clock.start));
        const { digest } = await challengeOperatorLimit(runId, "agy-gemini", director);
        await attestOperatorLimit(runId, "agy-gemini", digest, true, director);
      })
    );
    assertStringIncludes(`${found}`, "agy-gemini allowance is reported unavailable");
    const { released, status } = await saved();
    assertEquals([released, status], [true, "verified"]);
  }));

Deno.test("a new Director request ends a launch that its earlier request prepared", () =>
  withDirectorFixture(async (fx) => {
    const { clock, director, launch, runId, saved, verify } = await verifiedTransfer(fx);
    let found: unknown;
    await assertRejects(
      () =>
        launch(async (input) => {
          found = await verify(input, () => {
            clock.late = 1000;
            return fx.invocation(SESSION_A, "resume", new Date(clock.start + clock.late));
          });
        }),
      Error,
      "invocation",
    );
    assert(found !== true);
    const { record, status } = await saved();
    assertEquals(status, "launching");
    assertEquals(activeAssignment(record, KEY)?.handoffs.at(-1)?.cliLaunch, undefined);
    // Recovery ends the unused launch, and then the transfer can be launched again.
    await resumeRun(runId, director);
    const resumed = (await saved()).record;
    resumed.recoveryHolds = [KEY];
    await saveRecord(resumed, director);
    await reconcileHeldAssignment(runId, KEY, {
      inspect: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
      checkPlan: () => Promise.resolve(true),
    }, director);
    assertEquals((await saved()).status, "verified");
    assertEquals((await launch((input) => verify(input))).found, true);
  }));

Deno.test("a new Director request during the last checks of a launch ends it for good", () =>
  withDirectorFixture(async (fx) => {
    let during = () => Promise.resolve();
    const { clock, launch, saved, verify } = await verifiedTransfer(fx, {
      readAllowanceBalances: async () => {
        await during();
        return { codex: [0.9], "agy-gemini": [0.9, 0.9], "claude-code": [0.9, 0.9] };
      },
    });
    let found: unknown;
    await assertRejects(() =>
      launch(async (input) => {
        during = async () => {
          during = () => Promise.resolve();
          clock.late = 1000;
          await fx.invocation(SESSION_A, "resume", new Date(clock.start + clock.late));
        };
        found = await verify(input);
      })
    );
    assertStringIncludes(`${found}`, "invocation changed");
    // The run was still owned when the checks began, so the unused launch is freed at once.
    const { record, released, status } = await saved();
    assertEquals([released, status], [true, "verified"]);
    assertEquals(activeAssignment(record, KEY)?.handoffs.at(-1)?.cliLaunch, undefined);
  }));

for (const then of ["before a newer launch", "during one", "during one that is held"]) {
  Deno.test(`a recovery that was overtaken ends nothing ${then}`, () =>
    withDirectorFixture(async (fx) => {
      const { director, launch, runId, saved } = await verifiedTransfer(fx);
      const hold = async () => {
        const { record } = await saved();
        record.recoveryHolds = [KEY];
        await saveRecord(record, director);
      };
      const recover = (options: DirectorOptions) =>
        reconcileHeldAssignment(runId, KEY, {
          inspect: () => Promise.resolve({ worker: "stopped", worktree: "unchanged" }),
          checkPlan: () => Promise.resolve(true),
        }, options);
      const read = Promise.withResolvers<void>(), overtaken = Promise.withResolvers<void>();
      let late: Promise<unknown> | undefined, first = "";
      await launch(async ({ launchId }) => {
        first = launchId;
        await hold();
        // This recovery has read the first launch when another one ends that launch and the hold.
        late = recover({
          ...director,
          readInvocation: async (...given) => {
            read.resolve();
            await overtaken.promise;
            return await readDirectorInvocation(...given);
          },
        }).catch(String);
        await read.promise;
        await recover(director);
        if (then.startsWith("before")) overtaken.resolve();
      });
      if (then.startsWith("before")) {
        assertStringIncludes(`${await late}`, "hold or its launch changed");
        return;
      }
      const { found } = await launch(async ({ launchId }) => {
        assert(launchId !== first);
        if (then.endsWith("held")) await hold();
        const before = (await saved()).record;
        overtaken.resolve();
        const reason = await late;
        return [reason, JSON.stringify((await saved()).record) === JSON.stringify(before)];
      });
      const [reason, untouched] = found as [string, boolean];
      assertStringIncludes(reason, "hold or its launch changed");
      assertEquals(untouched, true);
    }));
}

Deno.test("a transfer to Terra starts only in the checkout that it was given, under both locks", () =>
  withDirectorFixture(async (fx) => {
    const cli = await CodexCli.install(fx), claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const env = cli.env(SESSION_A, claude.env());
    let saving: () => unknown = () => {};
    const beforeRename = async () => {
      await saving();
    };
    const at = await verifiedTransfer(fx, { env, beforeRename }, claude);
    const { checkout, director, git, runId, saved, settings, steps, transferId } = at;
    const { source, pickup } = settings, file = `${checkout}/new`;
    const appear = () => Deno.writeTextFileSync(file, "new");
    const prepare = () => launchOpusTransfer(runId, transferId, { source, pickup, director });
    const state = async () => {
      const { released, status } = await saved();
      return [released, status];
    };
    // The issue is read last, after the evidence of the checkout was compared.
    steps.beforeRead = appear;
    await assertRejects(prepare, Error, "checkout or its earlier worker changed");
    steps.beforeRead = () => {};
    // Nothing was prepared, so its share is still held.
    assertEquals(await state(), [false, "verified"]);
    await Deno.remove(file);
    const start = async (before: () => unknown, inside: () => void = () => {}) => {
      const native = await prepare();
      return await startReturnedHandoff(runId, native, "", {
        director,
        target: transferTarget({ source, pickup, director }),
        launch: async (turn) => {
          await before();
          return await runCodexExecTurn({
            ...turn,
            authorize: (go) =>
              turn.authorize!(() => {
                inside();
                go();
              }),
          }, env);
        },
      });
    };
    const origin = (repository: string) =>
      git("remote", "set-url", "origin", `git@github.com:${repository}.git`);
    const changed = "checkout or its earlier worker changed";
    const changes: [() => unknown, () => unknown, string?][] = [
      [appear, () => Deno.remove(file), "reconciled evidence changed"],
      // Everything was compared, and the file appears while the used launch is saved.
      [() =>
        saving = () => {
          saving = () => {};
          appear();
        }, () => Deno.remove(file)],
      [() => git("checkout", "-q", "-b", "other"), () => git("checkout", "-q", "agy/2355-test")],
      [() => origin("other/repo"), () => origin(REPO)],
    ];
    for (const [make, undo, reason = changed] of changes) {
      await assertRejects(() => start(make), Error, reason);
      assertEquals(await state(), [true, "verified"]);
      await undo();
    }
    // Its issue is closed after the launch, before the worker starts.
    await assertRejects(() => start(() => at.issue.state = "CLOSED"), Error, "Issue metadata");
    assertEquals(await state(), [true, "verified"]);
    at.issue.state = "OPEN";
    assertEquals(await cli.calls(), []);
    let held: boolean[] = [];
    await start(() => {}, () => {
      held = locksHeld(runId, director);
    });
    assertEquals(held, [true, true]);
    assertEquals([(await cli.calls()).length, (await saved()).status], [1, "completed"]);
  }));

Deno.test("a transfer to Terra passes its whole assessment again when it starts", () =>
  withDirectorFixture(async (fx) => {
    const cli = await CodexCli.install(fx), claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const env = cli.env(SESSION_A, claude.env());
    let saving = () => {};
    const beforeRename = () => {
      const happen = saving;
      saving = () => {};
      return Promise.resolve(happen());
    };
    const at = await verifiedTransfer(fx, { env, beforeRename }, claude);
    const { director, runId, saved, transferId } = at;
    const source = {
      snapshot: async () => ({ ...(await at.settings.source.snapshot()), contributors: ["opus"] }),
    };
    let codex: "available" | "exhausted" = "available";
    const exhausted = { status: "exhausted" as const, remaining: [0, 0.5] };
    /** Claude Code now: exhausted for an unknown time, until a known one, or available again. */
    let claudeCode: PlanningCapacities["claude-code"] = exhausted;
    const sources = {
      snapshot: source,
      capacities: () =>
        Promise.resolve({
          codex: { status: codex, remaining: [0.9] },
          "claude-code": claudeCode,
          "agy-gemini": { ...exhausted, exhaustedUntil: "2100-01-01T00:00:00.000Z" },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
      ranks: () => Promise.resolve({ opus: 1, neon: 2, terra: 2, astra: 3 }),
    };
    // Nothing here stands in for the reader of the assessment.
    const pickup: PickupSource = {
      ...at.settings.pickup,
      capacity: () => assessedTransferCapacity(runId, KEY, pickup, director, sources),
    };
    const { digest } = await challengeTransfer(runId, KEY, pickup, director, sources);
    const terra = { neon: false, fitsNeon: false, terra: true, fitsTerra: true, fitsReview: true };
    const attest = (codex: number) =>
      attestTransfer(
        runId,
        KEY,
        { ...terra, digest, minimums: { codex } },
        pickup,
        director,
        sources,
      );
    await attest(0.05);
    const start = async (before: () => unknown = () => {}) => {
      const native = await launchOpusTransfer(runId, transferId, { source, pickup, director });
      const { launchId } = native as { launchId: string };
      await before();
      const target = transferTarget({ source, pickup, director });
      await startReturnedHandoff(runId, native, "", { director, target });
      return launchId;
    };
    await assertRejects(() => start(() => codex = "exhausted"), Error, "Transfer evidence changed");
    codex = "available";
    assertEquals([await cli.calls(), (await saved()).status], [[], "verified"]);
    // Its reservation is lost, so nothing is left to release. It still gives up its place and share,
    // and cannot renew a transfer while the reservation is missing.
    const { record: beforeLose } = await saved();
    let earlier: string | undefined;
    const lose = async () => {
      const { record } = await saved();
      const [handoff] = activeAssignment(record, KEY)!.handoffs.slice(-1);
      earlier = handoff.launchId;
      delete handoff.allowanceReservation;
      await saveRecord(record, director);
    };
    await assertRejects(() => start(lose), Error, "no longer holds its allowance");
    const { record, status } = await saved();
    assertEquals([await cli.calls(), status], [[], "verified"]);
    assertEquals(activeAllowanceReservations([record]).counts.codex, 0);
    const { jobs } = await countTerminalLiveJobs({
      coordinatorSessionId: SESSION_A,
      runs: [record],
      nativeListing: { "/root": "running" },
      externalJobs: [],
    });
    assertEquals(jobs, []);
    await assertRejects(() => start(), Error, "no longer holds its allowance");
    await saveRecord(beforeLose, director);
    // A refused launch keeps its handoff, but what an earlier one claimed for less does not serve the
    // next one, and neither does less than its own assessment asks for.
    type Handoff = Assignment["handoffs"][number];
    const change = async (edit: (handoff: Handoff, run: RunRecord) => void) => {
      const { record } = await saved();
      edit(activeAssignment(record, KEY)!.handoffs.at(-1)!, record);
      await saveRecord(record, director);
    };
    let small: Pick<Handoff, "allowanceReservation" | "allowanceClaim"> = {};
    const keep = async () => {
      await change(({ allowanceReservation, allowanceClaim }) =>
        small = structuredClone({ allowanceReservation, allowanceClaim })
      );
      codex = "exhausted";
    };
    await assertRejects(() => start(keep), Error, "Transfer evidence changed");
    codex = "available";
    await attest(0.2);
    const { record: refused } = await saved();
    await assertRejects(
      () => start(() => change((handoff) => Object.assign(handoff, small))),
      Error,
      "no longer holds its allowance",
    );
    await saveRecord(refused, director);
    await assertRejects(
      () =>
        start(() =>
          change((handoff, run) => {
            handoff.allowanceReservation!.minimums = { codex: 0.05 };
            bindClaim(run, KEY);
          })
        ),
      Error,
      "does not hold what its assessment asks for",
    );
    // Nor does a claim that was lost before the next launch renews it.
    const { record: whole } = await saved();
    await change((handoff) => delete handoff.allowanceClaim);
    await assertRejects(() => start(), Error, "no longer holds its allowance");
    await saveRecord(whole, director);
    // Opus comes back at a time that nothing tells, or at a known one, while the launch is saved.
    const late = (happen: () => void) => () => {
      saving = happen;
    };
    await assertRejects(
      () => start(late(() => claudeCode = { status: "available", remaining: [0.9, 0.9] })),
      Error,
      "Transfer evidence changed",
    );
    claudeCode = {
      ...exhausted,
      exhaustedUntil: new Date(at.clock.start + 20_000).toISOString(),
    };
    await assertRejects(
      () => start(late(() => at.clock.late = 30_000)),
      Error,
      "The transfer assessment changed or expired",
    );
    [claudeCode, at.clock.late] = [exhausted, 0];
    assertEquals([await cli.calls(), (await saved()).status], [[], "verified"]);
    // The new launch holds its share again before it starts.
    const relaunched = await start(async () => {
      const { record } = await saved();
      assertEquals(activeAllowanceReservations([record]).counts.codex, 1);
    });
    assert(relaunched !== earlier);
    assertEquals([(await cli.calls()).length, (await saved()).status], [1, "completed"]);
  }));

Deno.test("a transfer to Antigravity is refused when its pull request changes at the same commit", () =>
  withDirectorFixture(async (fx) => {
    const { launch, saved, show, verify } = await verifiedTransfer(fx, {}, undefined, 77);
    const changes: [Record<string, unknown>, unknown[]?][] = [
      [{ reviews: [{ id: "R2", body: "Another finding", state: "CHANGES_REQUESTED" }] }],
      [{}, [{ id: 1, body: "A finding on a line" }]],
      [{ statusCheckRollup: [{ context: "gate", state: "FAILURE" }] }],
    ];
    for (const [change, inline] of changes) {
      // It happens before the guard starts, or after its first reading and before its locks.
      const early = await launch(async (input) => {
        await show(change, inline);
        return await verify(input);
      });
      await show();
      const late = await launch((input) => verify(input, () => show(change, inline)));
      await show();
      for (const { found } of [early, late]) {
        assertStringIncludes(`${found}`, "pull request of the transfer changed");
      }
      assertEquals((await saved()).status, "verified");
    }
    assertEquals((await launch((input) => verify(input))).found, true);
  }));

Deno.test("a transfer to Antigravity starts once, with exactly its own instruction", () =>
  withDirectorFixture(async (fx) => {
    const { launch, saved, verify } = await verifiedTransfer(fx);
    const other = await launch((input) => verify({ ...input, prompt: `${input.prompt} Push.` }));
    assertStringIncludes(`${other.found}`, "stale or consumed");
    assertEquals((await saved()).status, "verified");
    let earlier = "";
    const refused = await launch(async (input) => {
      earlier = input.launchId;
      return await verify({ ...input, launchId: crypto.randomUUID() });
    });
    // A launch that was never prepared ends nothing, but the wrapper ended without a start.
    assertStringIncludes(`${refused.found}`, "stale or consumed");
    assertEquals((await saved()).status, "verified");
    const { found, outcome } = await launch(async (input) => {
      const both = await Promise.all([verify(input), verify(input)]);
      const kept = await saved();
      const late = [await verify({ ...input, launchId: earlier }), await verify(input)];
      return {
        both: both.filter((result) => result === true).length,
        late: late.filter((result) => result === true).length,
        kept: kept.status,
      };
    });
    assertEquals(found, { both: 1, late: 0, kept: "launching" });
    assertEquals(outcome as unknown, {
      evidence: { exitCode: 1 },
      turn: "unknown",
      refusal: "launch-stale",
    });
    // It may have worked, so its place and allowance are kept until its session is read.
    const { record, released } = await saved();
    assertEquals([activeAssignment(record, KEY)?.status, released], ["uncertain", false]);
  }));

Deno.test("the wrapper starts Antigravity once for a valid transfer, and never for a refused one", () =>
  withDirectorFixture(async (fx) => {
    const stateDir = `${fx.root}/home/.local/state/web-jam-tools/director`;
    const at = await verifiedTransfer(fx, { stateDir }, undefined, 77);
    const { bin, checkout, clock, director, env, launch, runId, saved, show } = at;
    const started = `${fx.root}/started`, repo = new URL("..", import.meta.url).pathname;
    const starts = async () => (await Deno.readTextFile(started).catch(() => "")).length;
    // Only a turn that it starts counts. The question for its balances gets no answer.
    await Deno.writeTextFile(
      `${bin}/agy`,
      `#!/bin/bash\nfor arg; do [ "$arg" = -p ] && printf x >> '${started}' && exit 0; done; exit 1\n`,
      { mode: 0o755 },
    );
    for (const name of ["codex", "tmux", "claude"]) {
      await Deno.writeTextFile(`${bin}/${name}`, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    // The wrapper and its guard are the real ones. Only the configuration that both read differs: it
    // replaces the module that would count the workers that run elsewhere on this machine.
    const tree = `${fx.root}/tree`, real = "./src/director/terminal_capacity.ts";
    await Deno.mkdir(`${tree}/scripts`, { recursive: true });
    for (const name of ["hooks", "skills", "src"]) {
      await Deno.symlink(repo + name, `${tree}/${name}`);
    }
    await Deno.writeTextFile(
      `${tree}/no_local_jobs.ts`,
      `export * from "${real}?real";\nexport const readExternalLocalJobs = () => Promise.resolve([]);\n`,
    );
    const config = JSON.parse(await Deno.readTextFile(`${repo}deno.json`));
    config.imports[real] = "./no_local_jobs.ts";
    await Deno.writeTextFile(`${tree}/deno.json`, JSON.stringify(config));
    await Deno.copyFile(`${repo}deno.lock`, `${tree}/deno.lock`);
    for await (const { name } of Deno.readDir(`${repo}scripts`)) {
      const [from, to] = [`${repo}scripts/${name}`, `${tree}/scripts/${name}`];
      if (name === "handle-agy-tasks.sh") await Deno.copyFile(from, to);
      else await Deno.symlink(from, to);
    }
    // The coordinator's session shows its native workers, and its process is a Codex one.
    const timestamp = new Date(clock.start).toISOString();
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      [
        {
          type: "function_call",
          namespace: "collaboration",
          name: "list_agents",
          status: "completed",
          call_id: "list",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          call_id: "list",
          output: JSON.stringify({ agents: [{ agent_name: "/root", agent_status: "running" }] }),
        },
      ].map((payload) => JSON.stringify({ type: "response_item", timestamp, payload }) + "\n")
        .join(""),
      { append: true },
    );
    const parent = `${fx.root}/parent`, runner = `${parent}/run.ts`, ended = `${parent}/ended`;
    await Deno.mkdir(parent);
    await Deno.symlink(await Deno.realPath(Deno.execPath()), `${parent}/codex`);
    await Deno.writeTextFile(
      runner,
      `// The guard reads its ancestors, so wait until this process has its final parent.
let previous = 0, stable = 0;
while (stable < 20) {
  stable = Deno.ppid === previous ? stable + 1 : 0;
  previous = Deno.ppid;
  await new Promise((done) => setTimeout(done, 10));
}
const [ended, ...args] = Deno.args;
const { code, stderr } = await new Deno.Command("bash", { args, stdin: "null" }).output();
await Deno.writeTextFile(ended + ".new", code + " " + new TextDecoder().decode(stderr));
await Deno.rename(ended + ".new", ended);
`,
    );
    const wrapper = async (input: AgyTransferLaunch) => {
      await Deno.remove(ended).catch(() => {});
      const { runId, key, transferId, launchId, model, prompt } = input;
      const { success } = await new Deno.Command("setsid", {
        args: [
          "-f",
          `${parent}/codex`,
          "run",
          "-A",
          runner,
          ended,
          `${tree}/scripts/handle-agy-tasks.sh`,
          "--director-transfer",
          runId,
          key,
          transferId,
          launchId,
          model,
          prompt,
        ],
        cwd: checkout,
        clearEnv: true,
        env: {
          ...env,
          USER: "fixture",
          PATH: Deno.env.get("PATH")!,
          DENO_DIR: Deno.env.get("DENO_DIR") ?? `${Deno.env.get("HOME")}/.cache/deno`,
          AGY_HOOK_RECORD_PATH: "off",
        },
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      assert(success);
      for (let tries = 0; tries < 300; tries++) {
        const text = await Deno.readTextFile(ended).catch(() => "");
        if (text) return text;
        await new Promise((done) => setTimeout(done, 100));
      }
      return "The wrapper did not end";
    };
    await Deno.writeTextFile(`${checkout}/new`, "new");
    const refused = await launch(wrapper);
    assertStringIncludes(`${refused.found}`, "could not be verified (checkout-changed).");
    assertEquals([await starts(), (await saved()).status], [0, "verified"]);
    await Deno.remove(`${checkout}/new`);
    // No balance can be read here, so nothing starts until Josh reports usable capacity.
    const unknown = await launch(wrapper);
    assertStringIncludes(`${unknown.found}`, "could not be verified (allowance).");
    assertEquals([await starts(), (await saved()).status], [0, "verified"]);
    for (const [allowance, name] of [["codex", "Codex"], ["agy-gemini", "Gemini"]] as const) {
      await fx.human(
        SESSION_A,
        `${name} currently has usable capacity for this run.`,
        new Date(clock.start),
      );
      const { digest } = await challengeOperatorLimit(runId, allowance, director);
      const provider = () => Promise.resolve({ status: "unknown" as const });
      await attestOperatorAvailability(runId, allowance, digest, true, director, provider);
    }
    // Its pull request changes at the same commit: a review, a comment on a line, or a check.
    for (
      const [change, inline] of [
        [{ reviews: [{ id: "R2", body: "Another finding", state: "CHANGES_REQUESTED" }] }],
        [{}, [{ id: 1, body: "A finding on a line" }]],
        [{ statusCheckRollup: [{ context: "gate", state: "FAILURE" }] }],
      ] as [Record<string, unknown>, unknown[]?][]
    ) {
      await show(change, inline);
      const changed = await launch(wrapper);
      assertStringIncludes(`${changed.found}`, "could not be verified (pull-request-changed).");
      assertEquals([await starts(), (await saved()).status], [0, "verified"]);
    }
    await show();
    const { found } = await launch(async (input) => [await wrapper(input), await wrapper(input)]);
    const [first, second] = found as string[];
    assertEquals(first, "0 ");
    assertStringIncludes(second, "could not be verified (launch-stale).");
    assertEquals(await starts(), 1);
  }));

Deno.test("a verified Gemini exclusion permits one stopped Opus handoff to Terra with Astra review", () =>
  withDirectorFixture(async (fx) => {
    const { runId, issue, settings, director, saved } = await stoppedOpus(fx, {
      minutes: 1,
      evidence: { contributors: ["opus"] },
    });
    await fx.human(SESSION_A, "Exclude Gemini for this run.");
    let budget = 0.9, geminiReads = 0;
    const sources = {
      snapshot: settings.source,
      stopped: settings.stopped,
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [budget, 0.9] },
          "claude-code": {
            status: "exhausted" as const,
            remaining: [0],
            exhaustedUntil: "2100-01-01T00:00:00.000Z",
          },
          get "agy-gemini"() {
            ++geminiReads;
            return { status: "available" as const, remaining: [1] };
          },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
      ranks: () => Promise.resolve({ opus: 1, neon: 2, terra: 2, astra: 3 }),
    };
    const pickup: PickupSource = {
      ...settings.pickup,
      capacity: () => assessedTransferCapacity(runId, KEY, pickup, director, sources),
    };
    const challenge = await challengeTransfer(runId, KEY, pickup, director, sources);
    assert(challenge.neonExclusion);
    assertEquals(challenge.capacities["agy-gemini"], { status: "unknown", remaining: [] });
    const attest = (fitsReview: boolean) =>
      attestTransfer(
        runId,
        KEY,
        {
          neon: false,
          fitsNeon: false,
          terra: true,
          fitsTerra: true,
          fitsReview,
          minimums: { codex: 0.1 },
          digest: challenge.digest,
        },
        pickup,
        director,
        sources,
      );
    await attest(false);
    const prepare = () => prepareOpusTransfer(runId, KEY, { ...settings, pickup });
    await assertRejects(prepare, Error, "independent reviewer");
    await attest(true);
    budget = 0.09;
    await assertRejects(prepare, Error, "independent reviewer");
    assertEquals(issue.labels, ["Opus", "Urgent"]);
    budget = 0.5;
    const prepared = await prepare();
    assertEquals(prepared.model, "Terra");
    const { record } = await saved();
    const report = await pickup.capacity();
    assert(report.endUnknown);
    const refresh = () =>
      currentTransferCapacity(report, record, (name) => {
        assert(name !== "agy-gemini");
        return Promise.resolve({
          status: name === "codex" ? "available" as const : "exhausted" as const,
        });
      }, director);
    assertEquals(chooseOpusRoute((await refresh()).evidence), {
      kind: "worker",
      model: "Terra",
      effort: "xhigh",
      reviewer: "Astra",
    });
    assertEquals(geminiReads, 0);
    await fx.human(SESSION_A, "Allow Gemini again");
    await assertRejects(refresh, Error, "restriction changed");
    await assertRejects(() => pickup.capacity(), Error, "Transfer evidence changed");
  }));

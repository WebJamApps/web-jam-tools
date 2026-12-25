/** What a transfer relies on has to hold until its issue is edited and its replacement starts. */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  type AgyTransferLaunch,
  verifyAndConsumeAgyTransfer,
} from "../src/director/agy_transfer_guard.ts";
import { readDirectorInvocation } from "../src/director/invocation.ts";
import { attestOperatorLimit, challengeOperatorLimit } from "../src/director/operator_capacity.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { activeAssignment } from "../src/director/record.ts";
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
import {
  launchOpusTransfer,
  prepareOpusTransfer,
  type TransferSnapshot,
} from "../src/director/transfer.ts";
import {
  type DirectorFixture,
  EPIC_SCOPE,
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
  },
) {
  await fx.session(SESSION_A);
  const clock = { start: Date.now(), late: 0 };
  const now = () => new Date(clock.start + clock.late);
  const director = fx.options(SESSION_A, {
    now,
    readAllowanceBalances: () =>
      Promise.resolve({ codex: [0.9], "agy-gemini": [0.9, 0.9], "claude-code": [0.9, 0.9] }),
    ...given.extra,
  });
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
  const { worktree, worktreeDigest } = snapshot;
  await recordAssignmentProgress(runId, key, handoffId, { worktree, worktreeDigest }, director);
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
          neon: "available",
          codex: "available",
          reviewer: { model: "Astra", capacity: "available", eligible: true },
          contributors: ["Opus"],
          allowedModels: ["Opus", "Neon", "Terra"],
        },
        sourceRef: `report-${++reports}`,
        observedAt: now().toISOString(),
        validUntil: new Date(now().getTime() + given.minutes * MINUTE).toISOString(),
        minimums: { "agy-gemini": reports === 1 ? 0.2 : 0.05 },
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
async function verifiedTransfer(fx: DirectorFixture, extra: Partial<DirectorOptions> = {}) {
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
  const at = await stoppedOpus(fx, {
    minutes: 10,
    extra: { env: (name) => env[name], readAgyProcesses: () => Promise.resolve([]), ...extra },
    evidence: {
      worktree: checkout,
      branchHead: await git("rev-parse", "HEAD"),
      worktreeDigest: await worktreeFingerprint(checkout),
    },
  });
  await Deno.mkdir(bin);
  const scripts = {
    pgrep: "exit 1",
    git: `if [ "$1" = ls-remote ]; then printf '${BASE}\\trefs/heads/dev\\n'
else PATH='${path}' exec git "$@"; fi`,
    gh: `touch '${asked}'; cat '${fx.root}/issue'`,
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
      return await verifyAndConsumeAgyTransfer(launch, {
        ...options,
        readInvocation: async (...given) => {
          if (issueRead() && !changed) {
            changed = true;
            await change();
          }
          return await readDirectorInvocation(...given);
        },
      });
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
        return { evidence: { exitCode: 1 }, turn: "unknown" };
      },
    });
    return { found, outcome };
  };
  return { ...at, bin, checkout, env, launch, transferId, verify };
}

const KEY = `${REPO}#2355`;
const NOT_STARTED = { evidence: { notStarted: true }, turn: "failed" };

Deno.test("a launch of a transfer to Antigravity is refused for anything that changes up to its start", () =>
  withDirectorFixture(async (fx) => {
    const balances = { codex: [0.9], "agy-gemini": [0.9, 0.9], "claude-code": [0.9, 0.9] };
    const { checkout, clock, director, launch, runId, saved, verify } = await verifiedTransfer(fx, {
      readAllowanceBalances: () => Promise.resolve(balances),
    });
    // The report is valid for longer than the balances that were read for the reservation.
    assertEquals((await saved()).minutes, 5);
    const paths = runPaths(runId, director);
    const change = async (edit: (record: Awaited<ReturnType<typeof saved>>["record"]) => void) => {
      const { record } = await saved();
      edit(record);
      await saveRecord(record, director);
    };
    const changes: Record<string, [() => unknown, () => unknown]> = {
      "the balances end": [() => clock.late = 5 * MINUTE, () => clock.late = 0],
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
    for (const [name, [make, undo]] of Object.entries(changes)) {
      const { found, outcome } = await launch((input) => verify(input, make));
      assert(found !== true, name);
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

Deno.test("a transfer to Antigravity starts once, with exactly its own instruction", () =>
  withDirectorFixture(async (fx) => {
    const { launch, saved, verify } = await verifiedTransfer(fx);
    const other = await launch((input) => verify({ ...input, prompt: `${input.prompt} Push.` }));
    assertEquals([other.found, (await saved()).status], [false, "verified"]);
    let earlier = "";
    const refused = await launch(async (input) => {
      earlier = input.launchId;
      return await verify({ ...input, launchId: crypto.randomUUID() });
    });
    // A launch that was never prepared ends nothing, but the wrapper ended without a start.
    assertEquals([refused.found, (await saved()).status], [false, "verified"]);
    const { found, outcome } = await launch(async (input) => {
      const both = await Promise.all([verify(input), verify(input)]);
      const kept = await saved();
      const late = [await verify({ ...input, launchId: earlier }), await verify(input)];
      return { both: both.filter((result) => result === true).length, late, kept: kept.status };
    });
    assertEquals(found, { both: 1, late: [false, false], kept: "launching" });
    assertEquals(outcome as unknown, { evidence: { exitCode: 1 }, turn: "unknown" });
    // It may have worked, so its place and allowance are kept until its session is read.
    const { record, released } = await saved();
    assertEquals([activeAssignment(record, KEY)?.status, released], ["uncertain", false]);
  }));

Deno.test("the wrapper starts Antigravity once for a valid transfer, and never for a refused one", () =>
  withDirectorFixture(async (fx) => {
    const stateDir = `${fx.root}/home/.local/state/web-jam-tools/director`;
    const { bin, checkout, clock, env, launch, saved } = await verifiedTransfer(fx, { stateDir });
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
    // The wrapper is the real one. Its guard ignores the workers that run elsewhere on this machine.
    const tree = `${fx.root}/tree`, guard = "agy_transfer_guard.ts";
    await Deno.mkdir(`${tree}/src/director`, { recursive: true });
    await Deno.mkdir(`${tree}/scripts`);
    for (const name of ["deno.json", "deno.lock", "hooks", "skills", "src/shared"]) {
      await Deno.symlink(repo + name, `${tree}/${name}`);
    }
    for await (const { name } of Deno.readDir(`${repo}scripts`)) {
      const [from, to] = [`${repo}scripts/${name}`, `${tree}/scripts/${name}`];
      if (name === "handle-agy-tasks.sh") await Deno.copyFile(from, to);
      else await Deno.symlink(from, to);
    }
    const source = await Deno.readTextFile(`${repo}src/director/${guard}`);
    const call = "        cwd: Deno.cwd(),\n      })";
    assert(source.includes(call));
    await Deno.writeTextFile(
      `${tree}/src/director/${guard}`,
      source.replaceAll('from "./', `from "${repo}src/director/`)
        .replace(call, call.replace("})", "}, { readExternalJobs: () => Promise.resolve([]) })")),
    );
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
    assertStringIncludes(`${refused.found}`, "transfer evidence could not be verified");
    assertEquals([await starts(), (await saved()).status], [0, "verified"]);
    await Deno.remove(`${checkout}/new`);
    const { found } = await launch(async (input) => [await wrapper(input), await wrapper(input)]);
    const [first, second] = found as string[];
    assertEquals(first, "0 ");
    assertStringIncludes(second, "transfer evidence could not be verified");
    assertEquals(await starts(), 1);
  }));

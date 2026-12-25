/** What a transfer relies on has to hold until its issue is edited and its replacement starts. */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { verifyAgyTransfer } from "../src/director/agy_transfer_guard.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { activeAssignment } from "../src/director/record.ts";
import type { CapacityReport, IssueMetadata, PickupSource } from "../src/director/routing.ts";
import {
  claimAssignment,
  type DirectorOptions,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { readRun, runPaths, withFileLock } from "../src/director/store.ts";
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

Deno.test("a transfer ends with the balances that it was judged by, up to the start of its worker", () =>
  withDirectorFixture(async (fx) => {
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
    const project = `${fx.root}/.claude/projects/test`;
    await Deno.mkdir(project, { recursive: true });
    const sessionId = "opus-session";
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
    const base = fx.env(SESSION_A);
    /** Whether the wrapper has read the issue, which is its last remote step. */
    const issueRead = () => {
      try {
        return Deno.statSync(asked).isFile;
      } catch {
        return false;
      }
    };
    const { clock, director, issue, runId, saved, settings } = await stoppedOpus(fx, {
      minutes: 10,
      extra: {
        env: (name) => name === "HOME" ? fx.root : base[name],
        readAgyProcesses: () => Promise.resolve([]),
      },
      evidence: {
        worktree: checkout,
        branchHead: await git("rev-parse", "HEAD"),
        worktreeDigest: await worktreeFingerprint(checkout),
      },
    });
    const paths = runPaths(runId, director);
    // Whatever `next` holds is saved while the issue is read.
    await Deno.mkdir(bin);
    const scripts = {
      pgrep: "exit 1",
      git: `if [ "$1" = ls-remote ]; then printf '${BASE}\\trefs/heads/dev\\n'
else PATH='${path}' exec git "$@"; fi`,
      gh: `touch '${asked}'
if [ -f '${fx.root}/next' ]; then cp '${fx.root}/next' '${paths.state}'; fi
cat '${fx.root}/issue'`,
    };
    for (const [name, body] of Object.entries(scripts)) {
      await Deno.writeTextFile(`${bin}/${name}`, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const { transferId } = await prepareOpusTransfer(runId, `${REPO}#2355`, settings);
    // The report is valid for longer than the balances that were read for the reservation.
    assertEquals((await saved()).minutes, 5);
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
    // The launch keeps an error of its worker to itself, so what the checks said is judged after it.
    const results: Record<string, unknown> = {};
    await launchOpusTransfer(runId, transferId, {
      ...settings,
      launchAgy: async ({ key, model, cwd }) => {
        /** What the check says, and whether it got as far as its last remote read. */
        const verify = async (options = director) => {
          await Deno.remove(asked).catch(() => {});
          try {
            const allowed = await verifyAgyTransfer(runId, key, transferId, model, cwd, options);
            return [allowed, issueRead()];
          } catch (error) {
            return [String(error), issueRead()];
          }
        };
        Deno.env.set("PATH", `${bin}:${path}`);
        try {
          results.unchanged = await verify();
          // The balances end during the last remote read.
          const late = {
            ...director,
            now: () => new Date(clock.start + (issueRead() ? 5 * MINUTE : 0)),
          };
          results.ended = await verify(late);
          // Nothing can change the run while it is read for the last time.
          await withFileLock(paths.lock, async () => {
            const held = verifyAgyTransfer(runId, key, transferId, model, cwd, {
              ...director,
              lockWaitMs: 50,
            });
            results.locked = await held.catch((error) => String(error));
          }, director);
          // A question about this work is saved during the last remote read.
          const { record } = await saved();
          record.pendingQuestions.push({
            id: "which",
            text: "Which way?",
            from: "worker",
            assignment: key,
            askedAt: record.updatedAt,
            savedAt: record.updatedAt,
          });
          await Deno.writeTextFile(`${fx.root}/next`, JSON.stringify(record));
          results.asked = await verify();
        } finally {
          Deno.env.set("PATH", path);
        }
        return { evidence: { notStarted: true }, turn: "failed" };
      },
    });
    const { locked, ...answers } = results;
    assertStringIncludes(`${locked}`, "held by another Director process");
    assertEquals(answers, {
      unchanged: [true, true],
      ended: [false, true],
      asked: [false, true],
    });
  }));

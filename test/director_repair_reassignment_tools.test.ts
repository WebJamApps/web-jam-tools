/** A repair reassignment that Josh requests from Claude Code or Antigravity, read from its records. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import type { Assignment } from "../src/director/record.ts";
import { activeAssignment } from "../src/director/record.ts";
import type { ReassignmentSources } from "../src/director/repair_reassignment.ts";
import {
  claimPullRequestAction,
  type DirectorOptions,
  recordAssignmentProgress,
  recordOutcome,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { AgyCoordinator } from "./support/agy_coordinator_fixture.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import {
  type DirectorFixture,
  SESSION_A,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const repo = "WebJamApps/web-jam-tools", worktree = "/tmp/fix-pr-50";
const head = "a".repeat(40), local = "b".repeat(40), base = "c".repeat(40);
const original = "d".repeat(64), changed = "e".repeat(64);
const request = "Transfer web-jam-tools#50 to Terra xhigh with Astra to review";

interface Host {
  tool: "claude-code" | "agy";
  ask(args: string): Promise<void>;
  say(text: string): Promise<void>;
  transcript: string;
  options(extra: Partial<DirectorOptions>): DirectorOptions;
}

function claude(fx: DirectorFixture): Host {
  const session = new ClaudeSession(fx, SESSION_A);
  return {
    tool: "claude-code",
    ask: async (args) => {
      await session.start(args);
    },
    say: async (text) => {
      await session.say(text);
      await session.call();
    },
    transcript: session.path,
    options: (extra) => session.options(extra),
  };
}

function neon(fx: DirectorFixture): Host {
  const session = new AgyCoordinator(fx, "conv-neon-reassign");
  return {
    tool: "agy",
    ask: (args) => session.say(`/director ${args}`),
    say: (text) => session.say(text),
    transcript: session.transcriptPath,
    options: (extra) => session.options(extra),
  };
}

/** Move the time of the request by one second. Its ID, words and everything else stay the same. */
async function retime(path: string): Promise<() => Promise<void>> {
  const original = await Deno.readTextFile(path);
  let moved = 0;
  const rows = original.split("\n").map((line) => {
    if (!line.includes(request)) return line;
    const row = JSON.parse(line);
    const field = "created_at" in row ? "created_at" : "timestamp";
    row[field] = new Date(Date.parse(row[field]) + 1_000).toISOString();
    moved++;
    return JSON.stringify(row);
  });
  assertEquals(moved, 1);
  await Deno.writeTextFile(path, rows.join("\n"));
  return () => Deno.writeTextFile(path, original);
}

/** Save a Luna repair that stopped with unpublished work. */
async function stoppedRepair(runId: string, director: DirectorOptions): Promise<string> {
  const handoff = crypto.randomUUID();
  const { key } = await claimPullRequestAction(
    runId,
    {
      repository: repo,
      number: 50,
      targetKind: "pr",
      pullRequest: { number: 50 },
      prAction: {
        head,
        headBranch: "feature",
        baseTip: base,
        baseBranch: "dev",
        promptDigest: "f".repeat(64),
        worktree,
        worktreeDigest: original,
        action: "repair-base",
        reviewer: "Astra",
      },
      skill: "fix-pr",
      worker: { tool: "codex", model: "gpt-6-luna", effort: "high" },
    },
    handoff,
    director,
  );
  await recordOutcome(runId, key, handoff, {
    reportedModel: "gpt-6-luna",
    sessionRef: "luna-session",
    observedEffort: "high",
    turnStatus: "finished",
  }, director);
  await recordAssignmentProgress(
    runId,
    key,
    handoff,
    { worktree, worktreeDigest: changed },
    director,
  );
  const saved = await readRun(runId, director);
  assert("record" in saved);
  saved.record.repairCheckouts = [{
    id: crypto.randomUUID(),
    repository: repo,
    number: 50,
    head,
    headBranch: "feature",
    baseBranch: "dev",
    baseTip: base,
    path: worktree,
    status: "consumed",
    digest: original,
  }];
  await saveRecord(saved.record, director);
  return key;
}

for (const [name, open] of [["Claude Code", claude], ["Antigravity", neon]] as const) {
  Deno.test(`${name}: a requested repair reassignment is prepared and reconciled from its own records`, () =>
    withDirectorFixture(async (fx) => {
      const host = open(fx);
      await host.ask("prs web-jam-tools");
      const director = host.options({
        readAllowanceBalances: () => Promise.resolve({ codex: [0.8, 0.8] }),
        allowanceMinimums: { codex: 0.1 },
      });
      const { runId, coordinator } = await startRun(
        { kind: "prs", repository: repo, goal: "PRs" },
        director,
      );
      assertEquals(coordinator.tool, host.tool);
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
      const pullRequests = {
        open: () => Promise.resolve([pr]),
        read: () => Promise.resolve(pr),
        baseTip: () => Promise.resolve(base),
      };
      await refreshPullRequestRun(runId, pullRequests, director);
      const key = await stoppedRepair(runId, director);
      // No `messages` source: every step reads the request back from the session's own records.
      const reassignmentSources: ReassignmentSources = {
        efforts: () => Promise.resolve(["xhigh"]),
        ranks: () => Promise.resolve({ luna: 1, terra: 2, opus: 1, astra: 3 }),
        contributors: () => Promise.resolve(["Opus"]),
        codex: () => Promise.resolve({ status: "available", remaining: [0.8, 0.8] }),
        workerStopped: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(changed),
        pullRequests,
        verifyRepair: async () => {
          const saved = await readRun(runId, director);
          assert("record" in saved);
          return {
            assignment: activeAssignment(saved.record, key)!,
            target: { tip: base, checkout: { head: local, digest: changed } },
          } as Awaited<ReturnType<NonNullable<ReassignmentSources["verifyRepair"]>>>;
        },
      };
      const unused = () => Promise.reject(new Error("Not used by a repair reassignment"));
      const cli = {
        director,
        reassignmentSources,
        pickup: { capacity: unused, readIssue: unused, editLabels: unused },
        transferSource: {
          snapshot: (assignment: Assignment) =>
            Promise.resolve({
              repository: repo,
              number: 50,
              workerSession: assignment.worker.sessionRef!,
              worktree,
              pullRequest: 50,
              branchHead: local,
              localBranch: "fix-pr/50",
              baseCommit: base,
              worktreeDigest: changed,
              findingsDigest: "1".repeat(64),
              checksDigest: "2".repeat(64),
              metadataDigest: "3".repeat(64),
              contributors: ["luna", "opus"],
              reviewer: "Astra",
            }),
        },
      };
      const run = (command: string, ...rest: string[]) =>
        directorCommand([command, runId, ...rest], cli);

      await host.say(request);
      const challenge = await run("challenge-repair-reassignment") as { digest: string };
      await directorCommand(["attest-repair-reassignment", runId], {
        ...cli,
        assessmentInput: { digest: challenge.digest, fits: true, minimum: 0.1 },
      });
      const prepared = await run("prepare-repair-reassignment") as { transferId: string };
      const saved = await readRun(runId, director);
      assert("record" in saved);
      assertEquals(saved.record.transferIntents?.[0].status, "verified");
      assertEquals(activeAssignment(saved.record, key)?.worker.model, "gpt-6.1-terra");
      await run("reconcile-repair-reassignment", prepared.transferId);

      // The saved request is bound to its original time, not only to its ID and words.
      const restore = await retime(host.transcript);
      await assertRejects(
        () => run("reconcile-repair-reassignment", prepared.transferId),
        Error,
        "The operator request changed or was superseded",
      );
      await restore();
      await run("reconcile-repair-reassignment", prepared.transferId);

      // A later instruction still has to be settled first.
      await host.say("Do not reassign that repair");
      await assertRejects(
        () => run("reconcile-repair-reassignment", prepared.transferId),
        Error,
        "A later operator message",
      );
    }));
}

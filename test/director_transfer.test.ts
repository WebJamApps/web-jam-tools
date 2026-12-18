import { assert, assertEquals, assertRejects } from "@std/assert";
import { dispatchClaude } from "../src/director/dispatch.ts";
import {
  githubTransferSource,
  launchOpusTransfer,
  prepareOpusTransfer,
  reconcileOpusTransfer,
  type TransferSnapshot,
  type TransferSource,
} from "../src/director/transfer.ts";
import type { CapacityReport, IssueMetadata, PickupSource } from "../src/director/routing.ts";
import { activeAssignment, type Assignment, type HandoffRequest } from "../src/director/record.ts";
import { recordAssignmentProgress, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

const repo = "WebJamApps/web-jam-tools";
const request: HandoffRequest = {
  repository: repo,
  number: 2355,
  skill: "work-issue",
  worker: { tool: "claude-code", model: "claude-opus-5-5", effort: "high", ultracode: false },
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
  let head = "branch";
  let inline: unknown = [[]];
  const source = githubTransferSource(pickup, undefined, {
    fingerprint: () => Promise.resolve("b".repeat(64)),
    read: (_command, args) =>
      Promise.resolve(
        args[0] === "remote"
          ? `https://github.com/${repo}.git`
          : args[0] === "branch"
          ? "branch"
          : args[0] === "rev-parse"
          ? "a".repeat(40)
          : args[0] === "api"
          ? JSON.stringify(inline)
          : JSON.stringify({
            number: 50,
            state: "OPEN",
            headRefName: head,
            headRefOid: "c".repeat(40),
            baseRefName: "dev",
            isCrossRepository: false,
            headRepository: { nameWithOwner: repo },
            reviews: [],
            comments: [],
            statusCheckRollup: [],
          }),
      ),
  });
  const snapshot = await source.snapshot(assignment);
  assertEquals(snapshot.branchHead, "a".repeat(40));
  assertEquals(snapshot.findingsDigest.length, 64);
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
        director,
        fableChosen: false,
        launch: () =>
          Promise.resolve({
            evidence: {
              reportedModel: request.worker.model,
              sessionRef: "opus-session",
              exitCode: 0,
            },
            turn: "blocked",
            quota: {},
          }),
      });
      await recordAssignmentProgress(run.runId, prior.key, prior.handoffId, {
        worktree: fx.root,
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
        worktreeDigest: "b".repeat(64),
        findingsDigest: "c".repeat(64),
        checksDigest: "d".repeat(64),
        metadataDigest: "e".repeat(64),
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
      assertEquals(issue.labels.sort(), ["Neon", "Urgent"]);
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
      await launchOpusTransfer(run.runId, prepared.transferId, {
        source,
        pickup,
        director,
        stopped: () => Promise.resolve(true),
        fingerprint: () => Promise.resolve(snapshot.worktreeDigest),
        launchAgy: (input) => {
          assertEquals(input.cwd, fx.root);
          assert(input.prompt.includes(prepared.handoffId));
          return Promise.resolve({
            evidence: { reportedModel: input.model, sessionRef: "neon-session", exitCode: 0 },
            turn: "finished",
            worktree: fx.root,
          });
        },
      });
      const launched = await readRun(run.runId, director);
      assert("record" in launched);
      assertEquals(launched.record.transferIntents?.[0].status, "completed");
      assertEquals(activeAssignment(launched.record, prior.key)?.worker.sessionRef, "neon-session");
      assertEquals(activeAssignment(launched.record, prior.key)?.pullRequest?.number, 50);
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
      }) as { kind: string; effort: string; prompt: string };
      assertEquals(native.kind, "native-handoff");
      assertEquals(native.effort, "xhigh");
      assert(native.prompt.includes(terra.handoffId));
      const pending = await readRun(run.runId, director);
      assert("record" in pending);
      assertEquals(pending.record.transferIntents?.at(-1)?.status, "launching");
      assertEquals(activeAssignment(pending.record, prior.key)?.worker.sessionRef, undefined);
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

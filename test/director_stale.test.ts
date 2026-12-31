import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  launchStaleCorrection,
  prepareStaleCorrection,
  reconcileStaleCorrection,
  type StaleAssessment,
} from "../src/director/stale.ts";
import type { IssueMetadata, PickupSource } from "../src/director/routing.ts";
import { activeAssignment } from "../src/director/record.ts";
import { startRun } from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import type { DiscoveryProducer } from "../src/director/discovery_seam.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { directorCommand } from "../scripts/director.ts";
import { reconcileHeldAssignment, resumeAndReconcile } from "../src/director/recovery.ts";

for (const resume of ["none", "after", "before"] as const) {
  Deno.test(`live triage binds one guarded correction (resume: ${resume})`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      let director = fx.options(SESSION_A);
      const run = await startRun(EPIC_SCOPE, director);
      const repo = "WebJamApps/web-jam-tools";
      let issue: IssueMetadata = {
        repository: repo,
        number: 2355,
        state: "OPEN",
        title: "Task",
        body: "",
        author: "owner",
        labels: ["Terra"],
        assignees: [],
      };
      let failReadback = false, edits = 0;
      const pickup: PickupSource = {
        capacity: () => Promise.reject(new Error("unused")),
        readIssue: () => {
          if (failReadback) {
            failReadback = false;
            return Promise.reject(new Error("interrupted"));
          }
          return Promise.resolve(structuredClone(issue));
        },
        editLabels: (_repo, _number, remove, add) => {
          edits++;
          if (resume === "before" && edits === 1) return Promise.reject(new Error("interrupted"));
          failReadback = resume === "after" && edits === 1;
          issue = { ...issue, labels: [...issue.labels.filter((label) => label !== remove), add] };
          return Promise.resolve();
        },
      };
      const discover: DiscoveryProducer = (scope) => discoverWithLabels(issue.labels)(scope);
      const planSource = {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": { status: "available" as const, remaining: [] },
            "agy-gemini": { status: "unknown" as const, remaining: [] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      };
      let launches = 0;
      let options = {
        director,
        pickup,
        discover,
        planSource,
        readiness: {
          issue: () =>
            Promise.resolve({
              state: "OPEN",
              labels: issue.labels,
              body: issue.body,
              totalBlockedBy: 0,
              openBlockedBy: 0,
            }),
          blockers: () => Promise.resolve([]),
          existingWork: () => Promise.resolve(false),
          modelLabels: loadModelLabels,
        },
        queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
        toolCapacity: () => Promise.resolve("available" as const),
        reviewRanks: () => Promise.resolve({ opus: 1, astra: 2 }),
        launch: () => {
          launches++;
          return Promise.resolve({ evidence: {}, turn: "unknown" as const });
        },
      };
      const challenge = await directorCommand(
        ["challenge-stale", run.runId, repo, "2355"],
        options,
      ) as { digest: string };
      const triage = {
        digest: challenge.digest,
        worker: "claude-opus-5-6",
        tool: "claude-code",
        effort: "high",
        reviewer: "Astra",
        reason: "The verified task requires the higher tier",
        clearMismatch: true,
        noConflictingChoice: true,
      };
      await assertRejects(
        () =>
          directorCommand(["attest-stale", run.runId, repo, "2355"], {
            ...options,
            assessmentInput: { ...triage, digest: "0".repeat(64) },
          }),
        Error,
        "changed",
      );
      await directorCommand(["attest-stale", run.runId, repo, "2355"], {
        ...options,
        assessmentInput: triage,
      });
      const plan = await directorCommand(["challenge-plan", run.runId], options) as {
        digest: string;
      };
      await directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest: plan.digest,
          places: 2,
          minimums: { codex: 0.1 },
          choices: [{
            key: `${repo.toLowerCase()}#2355`,
            worker: triage.worker,
            tool: triage.tool,
            effort: triage.effort,
            reviewer: triage.reviewer,
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
      });
      let prepared: { id: string };
      if (resume !== "none") {
        await assertRejects(
          () => directorCommand(["prepare-stale", run.runId, repo, "2355", "/tmp"], options),
          Error,
          "interrupted",
        );
        const saved = await readRun(run.runId, director);
        assert("record" in saved);
        prepared = { id: saved.record.staleIntents![0].id };
        await fx.session(SESSION_B);
        await fx.invocation(SESSION_B, `resume ${run.runId}`);
        director = fx.options(SESSION_B);
        options = { ...options, director };
        await assertRejects(
          () => directorCommand(["resume", run.runId], options),
          Error,
          "planning judgments",
        );
        const fresh = await directorCommand(
          ["challenge-stale", run.runId, repo, "2355"],
          options,
        ) as { digest: string };
        await directorCommand(["attest-stale", run.runId, repo, "2355"], {
          ...options,
          assessmentInput: { ...triage, digest: fresh.digest },
        });
        const next = await directorCommand(["challenge-plan", run.runId], options) as {
          digest: string;
        };
        await directorCommand(["attest-plan", run.runId], {
          ...options,
          assessmentInput: {
            digest: next.digest,
            places: 2,
            minimums: { codex: 0.1 },
            choices: [{
              key: `${repo.toLowerCase()}#2355`,
              worker: triage.worker,
              tool: triage.tool,
              effort: triage.effort,
              reviewer: triage.reviewer,
              minutes: 30,
              uncertain: true,
              fitsCapacity: true,
            }],
          },
        });
        await directorCommand(["resume", run.runId], options);
        await directorCommand(["reconcile-held", run.runId, `${repo.toLowerCase()}#2355`], options);
        await directorCommand(["reconcile-stale", run.runId, prepared.id, "/tmp"], options);
        assertEquals(edits, resume === "before" ? 2 : 1);
      } else {
        prepared = await directorCommand(
          ["prepare-stale", run.runId, repo, "2355", "/tmp"],
          options,
        ) as { id: string };
      }
      assertEquals(issue.labels, ["Opus"]);
      issue.title = "changed";
      await assertRejects(
        () => directorCommand(["launch-stale", run.runId, prepared.id, "/tmp", "Work"], options),
        Error,
        "corrected issue changed",
      );
      issue.title = "Task";
      await directorCommand(["launch-stale", run.runId, prepared.id, "/tmp", "Work"], options);
      assertEquals(launches, 1);
    }));
}

for (const variant of ["normal", "interrupted", "ultracode"] as const) {
  const interrupt = variant === "interrupted", ultracode = variant === "ultracode";
  Deno.test(`stale correction launches reserved worker (${variant})`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      const director = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
      const repo = "WebJamApps/web-jam-tools";
      let issue: IssueMetadata = {
        repository: repo,
        number: 2355,
        state: "OPEN",
        title: "Guard",
        body: "Guard",
        author: "author",
        labels: ["Terra", "Urgent"],
        assignees: ["josh"],
      };
      let edits = 0, launched = 0, failReadback = false;
      const pickup: PickupSource = {
        capacity: () => Promise.reject(new Error("unused")),
        readIssue: () => {
          if (failReadback) {
            failReadback = false;
            return Promise.reject(new Error("unreadable"));
          }
          return Promise.resolve(structuredClone(issue));
        },
        editLabels: (_repo, _number, oldLabel, newLabel) => {
          edits++;
          failReadback = interrupt && edits === 1;
          issue = {
            ...issue,
            labels: [...issue.labels.filter((label) => label !== oldLabel), newLabel],
          };
          return Promise.resolve();
        },
      };
      let existing = false;
      const readiness = {
        issue: () =>
          Promise.resolve({
            state: "OPEN",
            labels: issue.labels,
            body: "",
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
        blockers: () => Promise.resolve([]),
        existingWork: () => Promise.resolve(existing),
        modelLabels: loadModelLabels,
      };
      const assessment: StaleAssessment = {
        oldLabel: "Terra",
        workerLabel: "Opus",
        reason: "The guard change requires complex multi-file judgment",
        evidenceRef: "design-and-issue",
        observedAt: new Date(Date.now() - 1000).toISOString(),
        validUntil: new Date(Date.now() + 60000).toISOString(),
        clearMismatch: true,
        conflictingHumanChoice: false,
        reviewerAvailable: true,
        independentReviewer: true,
        request: {
          repository: repo,
          number: 2355,
          skill: "work-issue",
          worker: {
            tool: "claude-code",
            model: "claude-opus-5-6",
            effort: "high",
            ultracode,
          },
        },
      };
      let current = assessment;
      const discover: DiscoveryProducer = (scope) => discoverWithLabels(issue.labels)(scope);
      const options = {
        director,
        codexCapacity: () => Promise.resolve({ status: "available" as const }),
        reviewRanks: () => Promise.resolve({ opus: 4, astra: 5 }),
        pickup,
        readiness,
        readPlanEvidence: () =>
          Promise.resolve({
            places: 2,
            active: [],
            manual: [],
            contributors: { "webjamapps/web-jam-tools#2355": [] },
            reviewerSlots: { Astra: 1 },
            choices: {
              "webjamapps/web-jam-tools#2355": [{
                worker: "claude-opus-5-6",
                tool: "claude-code" as const,
                effort: "high",
                allowance: "claude-code" as const,
                reviewer: "Astra",
                eligible: true,
                reviewerEligible: true,
                workerAvailable: true,
                reviewerAvailable: true,
                minutes: 30,
                uncertain: true,
              }],
            },
          }),
        queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
        triage: { assess: () => Promise.resolve(current) },
        discover,
        beforeLaunch: () => Promise.resolve(),
        ultracodeEvidence: () =>
          Promise.resolve({
            selectedBy: "operator" as const,
            independentChecks: false,
            helperPlacesAvailable: true,
          }),
      };
      current = { ...assessment, conflictingHumanChoice: true };
      await assertRejects(() => prepareStaleCorrection(run.runId, repo, 2355, options));
      current = { ...assessment, clearMismatch: false };
      await assertRejects(() => prepareStaleCorrection(run.runId, repo, 2355, options));
      current = { ...assessment, reviewerAvailable: false };
      await assertRejects(() => prepareStaleCorrection(run.runId, repo, 2355, options));
      current = { ...assessment, validUntil: new Date(Date.now() - 1).toISOString() };
      await assertRejects(() => prepareStaleCorrection(run.runId, repo, 2355, options));
      current = { ...assessment, evidenceRef: "" };
      await assertRejects(() => prepareStaleCorrection(run.runId, repo, 2355, options));
      for (
        const worker of [
          {
            tool: "claude-code" as const,
            model: "claude-opus-5-5",
            effort: "high",
            ultracode: false,
          },
          { tool: "agy" as const, model: "claude-opus-5-5-high", effort: "high" },
          { tool: "codex" as const, model: "gpt-6.2-sol", effort: "high" },
        ]
      ) {
        current = {
          ...assessment,
          workerLabel: worker.tool === "codex" ? "Sol" : "Opus",
          request: { ...assessment.request, worker },
        };
        await assertRejects(() => prepareStaleCorrection(run.runId, repo, 2355, options));
        assertEquals(edits, 0);
      }
      current = assessment;
      existing = true;
      await assertRejects(() => prepareStaleCorrection(run.runId, repo, 2355, options));
      existing = false;
      await assertRejects(() => prepareStaleCorrection(run.runId, repo, 9999, options));
      assertEquals(edits, 0);
      current = assessment;
      if (ultracode) {
        await assertRejects(() =>
          prepareStaleCorrection(run.runId, repo, 2355, {
            ...options,
            ultracodeEvidence: undefined,
          })
        );
      }
      let correction: { id: string; key: string; handoffId: string };
      if (interrupt) {
        await assertRejects(() => prepareStaleCorrection(run.runId, repo, 2355, options));
        const interrupted = await readRun(run.runId, director);
        assert("record" in interrupted);
        const intent = interrupted.record.staleIntents![0];
        await fx.invocation(SESSION_A, `resume ${run.runId}`);
        const sources = {
          discover,
          plan: options.readPlanEvidence,
          queue: options.queueSource,
          inspect: () => Promise.resolve({ worker: "stopped" as const, worktree: "none" as const }),
        };
        await resumeAndReconcile(run.runId, sources, director);
        await assertRejects(
          () => reconcileStaleCorrection(run.runId, intent.id, options),
          Error,
          "held",
        );
        await reconcileHeldAssignment(run.runId, intent.assignment, {
          inspect: sources.inspect,
          checkPlan: () => Promise.resolve(true),
        }, director);
        const held = await readRun(run.runId, director);
        assert("record" in held);
        const legacy = structuredClone(held.record);
        const oldAssignment = activeAssignment(legacy, intent.assignment)!;
        oldAssignment.worker.model = "claude-opus-5-5";
        await saveRecord(legacy, director);
        current = {
          ...assessment,
          request: {
            ...assessment.request,
            worker: { ...assessment.request.worker, model: "claude-opus-5-5" },
          },
        };
        await assertRejects(() => reconcileStaleCorrection(run.runId, intent.id, options));
        assertEquals(edits, 1);
        await saveRecord(held.record, director);
        current = assessment;
        await reconcileStaleCorrection(run.runId, intent.id, options);
        correction = { id: intent.id, key: intent.assignment, handoffId: intent.handoffId };
      } else {correction = await directorCommand([
          "prepare-stale",
          run.runId,
          repo,
          "2355",
          fx.root,
        ], options) as typeof correction;}
      assertEquals(edits, 1);
      assertEquals(issue.labels.sort(), ["Opus", "Urgent"]);
      assertEquals(issue.assignees, ["josh"]);
      const launchClaude = (input: import("../src/director/claude.ts").ClaudeTurn) => {
        assertEquals(input.ultracode, ultracode);
        assertEquals(input.prompt.split("\n")[0], "/work-issue web-jam-tools#2355");
        launched++;
        return Promise.resolve({
          evidence: {
            reportedModel: "claude-opus-5-6",
            observedEffort: "high",
            observedUltracode: "unknown" as const,
            sessionRef: "session",
          },
          turn: "finished" as const,
        });
      };
      if (interrupt) {
        await launchStaleCorrection(run.runId, correction.id, {
          ...options,
          cwd: fx.root,
          prompt: "work",
          launchClaude,
        });
      } else {await directorCommand(["launch-stale", run.runId, correction.id, fx.root, "work"], {
          ...options,
          launch: launchClaude,
        });}
      assertEquals(launched, 1);
      const saved = await readRun(run.runId, director);
      assert("record" in saved);
      assertEquals(activeAssignment(saved.record, correction.key)?.worker.sessionRef, "session");
      await assertRejects(() =>
        launchStaleCorrection(run.runId, correction.id, {
          ...options,
          cwd: fx.root,
          prompt: "duplicate",
        })
      );
    }));
}

Deno.test("an exact-ID stale correction reviewer reserves that reviewer's allowance", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await Deno.writeTextFile(
      `${fx.codexHome}/models_cache.json`,
      JSON.stringify({
        models: [{ slug: "gpt-6.1-terra", supported_reasoning_levels: [{ effort: "high" }] }],
      }),
    );
    const director = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "claude-code": [0.9, 0.9] }),
    });
    const run = await startRun(EPIC_SCOPE, director);
    const repo = "WebJamApps/web-jam-tools";
    let issue: IssueMetadata = {
      repository: repo,
      number: 2355,
      state: "OPEN",
      title: "Task",
      body: "",
      author: "owner",
      labels: ["Luna"],
      assignees: [],
    };
    let edits = 0;
    const pickup: PickupSource = {
      capacity: () => Promise.reject(new Error("unused")),
      readIssue: () => Promise.resolve(structuredClone(issue)),
      editLabels: (_repo, _number, remove, add) => {
        edits++;
        issue = { ...issue, labels: [...issue.labels.filter((label) => label !== remove), add] };
        return Promise.resolve();
      },
    };
    const options = {
      director,
      pickup,
      discover: ((scope) => discoverWithLabels(issue.labels)(scope)) as DiscoveryProducer,
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [0.9, 0.9] },
            "claude-code": { status: "available" as const, remaining: [0.9, 0.9] },
            "agy-gemini": { status: "unknown" as const, remaining: [] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      readiness: {
        issue: () =>
          Promise.resolve({
            state: "OPEN",
            labels: issue.labels,
            body: issue.body,
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
        blockers: () => Promise.resolve([]),
        existingWork: () => Promise.resolve(false),
        modelLabels: loadModelLabels,
      },
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      toolCapacity: () => Promise.resolve("available" as const),
      reviewRanks: () => Promise.resolve({ terra: 1, opus: 2 }),
    };
    const challenge = await directorCommand(
      ["challenge-stale", run.runId, repo, "2355"],
      options,
    ) as { digest: string };
    const triage = {
      digest: challenge.digest,
      worker: "gpt-6.1-terra",
      tool: "codex",
      effort: "high",
      reviewer: "claude-opus-5-6",
      reason: "The verified task requires the higher tier",
      clearMismatch: true,
      noConflictingChoice: true,
    };
    await directorCommand(["attest-stale", run.runId, repo, "2355"], {
      ...options,
      assessmentInput: triage,
    });
    const plan = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    await directorCommand(["attest-plan", run.runId], {
      ...options,
      assessmentInput: {
        digest: plan.digest,
        places: 2,
        minimums: { codex: 0.1, "claude-code": 0.1 },
        choices: [{
          key: `${repo.toLowerCase()}#2355`,
          worker: triage.worker,
          tool: triage.tool,
          effort: triage.effort,
          reviewer: triage.reviewer,
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
    });
    const prepared = await directorCommand(
      ["prepare-stale", run.runId, repo, "2355", "/tmp"],
      options,
    ) as { id: string };
    assertEquals(edits, 1);
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    const assignment = activeAssignment(saved.record, `${repo}#2355`)!;
    assertEquals(
      [...assignment.handoffs.at(-1)!.allowanceReservation!.allowances].sort(),
      ["claude-code", "codex"],
    );
    // Launch derives the allowances again and refuses a reservation that differs.
    await directorCommand(["launch-stale", run.runId, prepared.id, "/tmp", "Work"], options);
  }));

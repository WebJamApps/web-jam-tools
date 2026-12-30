/** A corrected assignment launches and recovers only with the reviewer and room it reserved. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { IssueMetadata, PickupSource } from "../src/director/routing.ts";
import { activeAssignment } from "../src/director/record.ts";
import { startRun } from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import type { DiscoveryProducer } from "../src/director/discovery_seam.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { directorCommand } from "../scripts/director.ts";
import { readClaudeCapacity } from "../src/director/claude_capacity.ts";
import type { PlanningCapacities } from "../src/director/plan_assessment.ts";
import { availableUsage, fullWeek, installClaudeUsage } from "./support/claude_usage.ts";

for (const scenario of ["unchanged", "different reviewer", "short window", "full week"] as const) {
  Deno.test(
    "verified correction guards the reserved review - " + scenario,
    () =>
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
            issue = {
              ...issue,
              labels: [...issue.labels.filter((label) => label !== remove), add],
            };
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
            capacities: (): Promise<PlanningCapacities> =>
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
          reviewRanks: () => Promise.resolve({ terra: 1, opus: 2, astra: 3 }),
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

        if (scenario === "unchanged") {
          const result = await directorCommand([
            "launch-stale",
            run.runId,
            prepared.id,
            "/tmp",
            "Work",
          ], options);
          assertEquals((result as { kind: string }).kind, "native-handoff");
          return;
        }
        const enough = options.planSource.capacities;
        const shortage = scenario === "short window" || scenario === "full week";
        const refresh = async (screen: string) => {
          await installClaudeUsage(fx.env(SESSION_A), screen);
          const claude = await readClaudeCapacity(director);
          options.planSource.capacities = async () => ({
            ...await enough(),
            "claude-code": claude,
          });
          return claude.status;
        };
        if (scenario === "full week") {
          assertEquals(await refresh(fullWeek), "exhausted");
        } else if (scenario === "short window") {
          options.planSource.capacities = async () => ({
            ...await enough(),
            "claude-code": { status: "available", remaining: [0.01, 0.9] },
          });
        }
        const reassess = async () => {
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
                reviewer: shortage ? triage.reviewer : "gpt-6.3-astra",
                minutes: 30,
                uncertain: true,
                fitsCapacity: true,
              }],
            },
          });
        };
        await reassess();
        if (shortage) {
          const fresh = await readRun(run.runId, director);
          assert("record" in fresh);
          fresh.record.recoveryHolds = [assignment.key];
          await saveRecord(fresh.record, director);
          await assertRejects(() =>
            directorCommand(["reconcile-held", run.runId, assignment.key], options)
          );
          const after = await readRun(run.runId, director);
          assert("record" in after);
          assertEquals(after.record.recoveryHolds, [assignment.key]);
          // The balance is back, so the same pair fits again and the hold ends.
          if (scenario === "full week") {
            assertEquals(await refresh(availableUsage), "available");
            await assertRejects(
              () => directorCommand(["reconcile-held", run.runId, assignment.key], options),
              Error,
              "Planning evidence changed",
            );
            await reassess();
          } else options.planSource.capacities = enough;
          await directorCommand(["reconcile-held", run.runId, assignment.key], options);
          const restored = await readRun(run.runId, director);
          assert("record" in restored);
          assertEquals(restored.record.recoveryHolds ?? [], []);
        } else {
          await assertRejects(() =>
            directorCommand(["launch-stale", run.runId, prepared.id, "/tmp", "Work"], options)
          );
          const after = await readRun(run.runId, director);
          assert("record" in after);
          assertEquals(
            after.record.staleIntents?.find((item) => item.id === prepared.id)?.status,
            "verified",
          );
        }
      }),
  );
}

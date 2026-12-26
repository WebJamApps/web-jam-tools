/** Codex workers that a Claude Code coordinator starts for a corrected or rerouted issue. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import type { DiscoveryProducer } from "../src/director/discovery_seam.ts";
import { activeAssignment } from "../src/director/record.ts";
import type { IssueMetadata, PickupSource } from "../src/director/routing.ts";
import { startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

const REPO = EPIC_SCOPE.repository, KEY = `${REPO}#2355`;

for (const route of ["stale", "fallback"] as const) {
  for (const change of ["closed", "title", "existing work"] as const) {
    Deno.test(`a ${route} launch from Claude Code starts nothing after a late change (${change})`, () =>
      withDirectorFixture(async (fx) => {
        const cli = await CodexCli.install(fx), claude = new ClaudeSession(fx, SESSION_A);
        await claude.start("epic 2352");
        const stale = route === "stale", effort = stale ? "high" : "xhigh";
        await Deno.writeTextFile(
          `${fx.codexHome}/models_cache.json`,
          JSON.stringify({
            models: [{ slug: "gpt-6.1-terra", supported_reasoning_levels: [{ effort }] }],
          }),
        );
        let atRead = () => Promise.resolve();
        const director = claude.options({
          env: cli.env(SESSION_A, claude.env()),
          readAllowanceBalances: async () => {
            await atRead();
            return { codex: [0.9], "claude-code": stale ? [0.9, 0.9] : [0, 0.5] };
          },
        });
        const { runId } = await startRun(EPIC_SCOPE, director);
        const original: IssueMetadata = {
          repository: REPO,
          number: 2355,
          state: "OPEN",
          title: "Task",
          body: "",
          author: "owner",
          labels: [stale ? "Luna" : "Opus"],
          assignees: [],
        };
        let issue = original, exists = false;
        const pickup: PickupSource = {
          capacity: () =>
            Promise.resolve({
              evidence: {
                opus: "exhausted",
                neon: "exhausted",
                codex: "available",
                reviewer: { model: "Astra", capacity: "available", eligible: true },
                contributors: [],
                allowedModels: ["Opus", "Neon", "Terra"],
              },
              sourceRef: "report",
              observedAt: new Date(Date.now() - 1_000).toISOString(),
              validUntil: new Date(Date.now() + 60_000).toISOString(),
            }),
          readIssue: () => Promise.resolve(structuredClone(issue)),
          editLabels: (_repo, _number, remove, add) => {
            issue = {
              ...issue,
              labels: [...issue.labels.filter((label) => label !== remove), add],
            };
            return Promise.resolve();
          },
        };
        const claudeCode = stale
          ? { status: "available" as const, remaining: [0.9, 0.9] }
          : { status: "exhausted" as const, remaining: [0, 0.5] };
        const options = {
          director,
          pickup,
          discover: ((scope) => discoverWithLabels(issue.labels)(scope)) as DiscoveryProducer,
          planSource: {
            inspect: () => Promise.resolve("clean" as const),
            nativeWorkers: () => Promise.resolve([]),
            capacities: () =>
              Promise.resolve({
                codex: { status: "available" as const, remaining: [0.9] },
                "claude-code": claudeCode,
                "agy-gemini": { status: "exhausted" as const, remaining: [0, 0.5] },
                "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
              }),
          },
          readiness: {
            issue: () =>
              Promise.resolve({
                state: issue.state,
                labels: issue.labels,
                body: issue.body,
                totalBlockedBy: 0,
                openBlockedBy: 0,
              }),
            blockers: () => Promise.resolve([]),
            existingWork: () => Promise.resolve(exists),
            modelLabels: loadModelLabels,
          },
          queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
          toolCapacity: (name: string) =>
            Promise.resolve(
              !stale && name !== "codex" ? "exhausted" as const : "available" as const,
            ),
          reviewRanks: () => Promise.resolve({ terra: 1, opus: 2, astra: 3 }),
        };
        const reviewer = stale ? "claude-opus-5-6" : "Astra";
        const choice = { worker: "gpt-6.1-terra", tool: "codex", effort, reviewer };
        const plan = async () => {
          const { digest } = await directorCommand(["challenge-plan", runId], options) as {
            digest: string;
          };
          await directorCommand(["attest-plan", runId], {
            ...options,
            assessmentInput: {
              digest,
              places: 2,
              minimums: { codex: 0.1, "claude-code": 0.1 },
              choices: [{
                ...choice,
                key: KEY.toLowerCase(),
                minutes: 30,
                uncertain: true,
                fitsCapacity: true,
              }],
            },
          });
        };
        if (stale) {
          const { digest } = await directorCommand(
            ["challenge-stale", runId, REPO, "2355"],
            options,
          ) as { digest: string };
          await directorCommand(["attest-stale", runId, REPO, "2355"], {
            ...options,
            assessmentInput: {
              ...choice,
              digest,
              reason: "The verified task requires the higher tier",
              clearMismatch: true,
              noConflictingChoice: true,
            },
          });
        }
        await plan();
        const command = stale ? "stale" : "opus-fallback";
        const { id, routeId } = await directorCommand(
          [`prepare-${command}`, runId, REPO, "2355", fx.root],
          options,
        ) as { id?: string; routeId?: string };
        const launch = () =>
          directorCommand(
            [`launch-${command}`, runId, (id ?? routeId)!, fx.root, ...(stale ? ["Work"] : [])],
            options,
          );
        const assignment = async () => {
          const saved = await readRun(runId, director);
          assert("record" in saved);
          const { record } = saved, item = activeAssignment(record, KEY);
          const intent = [...record.staleIntents ?? [], ...record.routingIntents ?? []][0];
          return { record, item, launching: intent.status === "launching" };
        };
        const corrected = issue;
        // It changes while the launch reads its balances, after the route was used up.
        atRead = async () => {
          if (!(await assignment()).launching) return;
          if (change === "closed") issue = { ...corrected, state: "CLOSED" };
          if (change === "title") issue = { ...corrected, title: "Another task" };
          exists = change === "existing work";
        };
        const reasons = {
          closed: "Issue is not open",
          title: "The issue changed after it was selected",
          "existing work": "Existing work must be reconciled",
        };
        await assertRejects(launch, Error, reasons[change]);
        const refused = await assignment();
        assertEquals([await cli.calls(), refused.item, refused.launching], [[], undefined, true]);
        assertEquals(activeAllowanceReservations([refused.record]).counts.codex, 0);
        // The issue keeps its new label, so it is started again as an ordinary Terra issue.
        [issue, exists, atRead] = [corrected, false, () => Promise.resolve()];
        await plan();
        await directorCommand(
          ["handoff-codex", runId, REPO, "2355", fx.root, choice.worker, effort, "Work"],
          options,
        );
        const { item } = await assignment();
        assertEquals(item?.handoffs[0].outcome?.turnStatus, "finished");
        assertEquals((await cli.calls()).length, 1);
      }));
  }
}

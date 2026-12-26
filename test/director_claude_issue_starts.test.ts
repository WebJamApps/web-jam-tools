/** Codex workers that a Claude Code coordinator starts for a corrected or rerouted issue. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import type { DiscoveryProducer } from "../src/director/discovery_seam.ts";
import { type CodexExecTurn, runCodexExecTurn } from "../src/director/codex_exec.ts";
import { activeAssignment, type Assignment } from "../src/director/record.ts";
import type { IssueMetadata, PickupSource } from "../src/director/routing.ts";
import { claimAssignment, startRun } from "../src/director/run.ts";
import { issueTarget, selectedReadiness } from "../src/director/dispatch.ts";
import { githubExistingWork } from "../src/director/readiness.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import type { QueueItemEvidence } from "../src/director/review_queue.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

const REPO = EPIC_SCOPE.repository, KEY = `${REPO}#2355`, BASE = "a".repeat(40);
const tracked = (number: number): PullRequest => ({
  repository: REPO,
  number,
  title: `PR ${number}`,
  state: "open",
  draft: false,
  owner: "worker",
  headRepository: REPO,
  headBranch: `feature-${number}`,
  head: "b".repeat(40),
  base: BASE,
  baseBranch: "dev",
});
/** Finished work on another issue, whose pull request is still in the queue. */
const delivered = (number: number): Assignment => {
  const id = `delivered-${number}`, at = new Date().toISOString(), model = "gpt-6.1-terra";
  return {
    key: `${REPO}#${number}`,
    repository: REPO,
    number,
    skill: "work-issue",
    worker: { tool: "codex", model, effort: "high", sessionRef: id },
    status: "completed",
    pullRequest: { number },
    handoffs: [{
      id,
      intendedAt: at,
      outcome: {
        status: "dispatched",
        recordedAt: at,
        reason: "Delivered",
        reportedModel: model,
        sessionRef: id,
        turnStatus: "finished",
      },
    }],
  };
};

for (const route of ["stale", "fallback"] as const) {
  for (
    const change of [
      "closed",
      "title",
      "existing work",
      "label",
      "expired",
      "queue",
      route === "fallback" ? "Opus again" : "triaged again",
    ] as const
  ) {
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
        let atRead = () => Promise.resolve(), late = 0;
        const director = claude.options({
          env: cli.env(SESSION_A, claude.env()),
          now: () => new Date(Date.now() + late),
          readAllowanceBalances: async () => {
            await atRead();
            return { codex: [0.9], "claude-code": stale ? [0.9, 0.9] : [0, 0.5] };
          },
        });
        const { runId } = await startRun(EPIC_SCOPE, director);
        // As many delivered pull requests as the queue may hold. All show as closed until they cannot
        // be read.
        const started = await readRun(runId, director);
        assert("record" in started);
        started.record.assignments = [1, 2, 3, 4].map(delivered);
        await saveRecord(started.record, director);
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
        let issue = original, exists = false, opus: "exhausted" | "available" = "exhausted";
        /** What the last read of the issue leaves out, though the other reads show it. */
        let hidden: string[] = [], unreadable = false, triaged = false;
        const pickup: PickupSource = {
          capacity: () =>
            Promise.resolve({
              evidence: {
                opus,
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
          readIssue: () =>
            Promise.resolve({
              ...structuredClone(issue),
              labels: issue.labels.filter((label) => !hidden.includes(label)),
            }),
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
          queueSource: {
            inspect: (repository: string, number: number) => {
              if (unreadable) return Promise.reject(new Error("unreadable"));
              return Promise.resolve({
                pullRequest: { ...tracked(number), repository, state: "closed" as const },
              } as QueueItemEvidence);
            },
          },
          toolCapacity: (name: string) =>
            Promise.resolve(
              !stale && name !== "codex" ? "exhausted" as const : "available" as const,
            ),
          reviewRanks: () => Promise.resolve({ terra: 1, opus: 2, astra: 3 }),
          launchCodex: async (turn: CodexExecTurn) => {
            if (change === "triaged again" && !triaged) {
              triaged = true;
              const saved = await readRun(runId, director);
              assert("record" in saved);
              Object.assign(saved.record.staleAssessment as object, { evidenceRef: "newer" });
              await saveRecord(saved.record, director);
            }
            return await runCodexExecTurn(turn, director.env);
          },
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
          if (change === "label") hidden = ["Terra"];
          if (change === "expired") late += 66_000;
          unreadable = change === "queue";
          if (change === "Opus again") opus = "available";
        };
        const reasons = {
          closed: "Issue is not open",
          title: "The issue changed after it was selected",
          "existing work": "Existing work must be reconciled",
          label: "The issue changed after it was selected",
          expired: "The decision that chose this worker expired",
          queue: "The review queue is at its limit",
          "Opus again": "The allowances no longer lead to this fallback worker",
          "triaged again": "The issue was triaged again after its correction",
        };
        // The report of a fallback lasts a minute, and the triage of a correction ten.
        if (change === "expired" && stale) late = 9.5 * 60_000;
        await assertRejects(launch, Error, reasons[change]);
        const refused = await assignment();
        assertEquals([await cli.calls(), refused.item, refused.launching], [[], undefined, true]);
        assertEquals(activeAllowanceReservations([refused.record]).counts.codex, 0);
        // The issue keeps its new label, so it is started again as an ordinary Terra issue.
        [issue, exists, atRead] = [corrected, false, () => Promise.resolve()];
        [hidden, unreadable, late] = [[], false, 0];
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

Deno.test("the last look at an issue searches every repository of its plan for other work", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const director = claude.options({});
    const { runId } = await startRun(EPIC_SCOPE, director);
    await claimAssignment(runId, {
      repository: REPO,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
    }, director);
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const { record } = saved, other = "WebJamApps/web-jam-back";
    record.issues = [
      { key: `${other}#9`, status: "outstanding" },
      { key: "WebJamApps/JaMmusic#8", status: "completed" },
    ] as typeof record.issues;
    // The pull request that competes is open in the other repository only.
    let found = false;
    const pull = (repository: string) => ({
      number: 5,
      state: "open",
      merged_at: null,
      body: `Closes ${KEY}`,
      head: { ref: "other", sha: BASE, repo: { full_name: repository } },
      base: { ref: "dev", repo: { full_name: repository } },
    });
    const read: string[] = [];
    const readiness = selectedReadiness({
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Terra"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: githubExistingWork("/repo", (_command, args) => {
        const path = args.find((arg) => arg.includes("/pulls")) ?? "";
        if (path) read.push(path.includes(other) ? other : REPO);
        const output = args[0] === "remote"
          ? `https://github.com/${REPO}.git`
          : path
          ? JSON.stringify([found && path.includes(other) ? [pull(other)] : []])
          : "";
        return Promise.resolve({ success: true, stdout: new TextEncoder().encode(output) });
      }),
      modelLabels: loadModelLabels,
    });
    await readiness.issue(REPO, 2355);
    const look = () => issueTarget(readiness)(record, KEY);
    await look();
    assertEquals(read.toSorted(), [other, REPO].toSorted());
    found = true;
    await assertRejects(look, Error, "Existing work must be reconciled");
  }));

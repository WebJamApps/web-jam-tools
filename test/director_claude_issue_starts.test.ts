/** Codex workers that a Claude Code coordinator starts for a corrected or rerouted issue. */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import {
  discover,
  type DiscoverySource,
  rememberDiscovery,
  verifiedOperationalLinks,
} from "../src/director/discovery.ts";
import { refreshDirectorDiscovery } from "../src/director/discovery_seam.ts";
import { type CodexExecTurn, runCodexExecTurn } from "../src/director/codex_exec.ts";
import { activeAssignment, type Assignment } from "../src/director/record.ts";
import type { IssueMetadata, PickupSource } from "../src/director/routing.ts";
import { claimAssignment, startRun } from "../src/director/run.ts";
import { issueTarget, selectedReadiness } from "../src/director/dispatch.ts";
import { githubExistingWork } from "../src/director/readiness.ts";
import type { PullRequest } from "../src/director/pull_requests.ts";
import { judgeIssueStart, refreshReviewQueue } from "../src/director/queue_run.ts";
import type { QueueItemEvidence } from "../src/director/review_queue.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { activeAllowanceReservations } from "../src/director/terminal_capacity.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { CodexCli } from "./support/codex_exec_fixture.ts";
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
      "plan",
      "left the run",
      "leaves the Epic",
      "linked",
      "linked, unreadable",
      "reopened",
      "reopened, label",
      "reopened, existing work",
      "reopened, read failure",
      "reopened, linked",
      "reopened, full queue",
      "claim",
      ...(route === "fallback"
        ? ["Opus again", "Opus soon", "Opus unannounced"] as const
        : ["triaged again"] as const),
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
        const hasReopening = change.startsWith("reopened");
        const codex = hasReopening ? 0.25 : 0.9;
        let atRead = () => Promise.resolve(), late = 0;
        /** Happens while the run is saved next. */
        let saving = () => {};
        const director = claude.options({
          env: cli.env(SESSION_A, claude.env()),
          now: () => new Date(Date.now() + late),
          beforeRename: () => {
            const happen = saving;
            saving = () => {};
            return Promise.resolve(happen());
          },
          readAllowanceBalances: async () => {
            await atRead();
            return { codex: [codex], "claude-code": stale ? [0.9, 0.9] : [0, 0.5] };
          },
        });
        const { runId } = await startRun(EPIC_SCOPE, director);
        // As many delivered pull requests as the queue may hold. All show as closed until they cannot
        // be read.
        const started = await readRun(runId, director);
        assert("record" in started);
        started.record.assignments = [1, 2, 3, 4].map(delivered);
        if (hasReopening) {
          const [work] = started.record.assignments, { recordedAt } = work.handoffs[0].outcome!;
          work.issueReviewer = "Astra";
          work.handoffs[0].allowanceReservation = {
            allowances: ["codex"],
            minimums: { codex: 0.2 },
            reservedAt: recordedAt,
            releasedAt: recordedAt,
          };
        }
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
        let hidden: string[] = [], unreadable = false, changed = false, gone = false;
        let linked = false, reopened = false, ends: { seconds?: number; endUnknown?: true } = {};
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
              validUntil: new Date(Date.now() + late + (ends.seconds ?? 60) * 1_000).toISOString(),
              ...(ends.endUnknown ? { endUnknown: true as const } : {}),
            }),
          readIssue: () =>
            reopened && change === "reopened, read failure"
              ? Promise.reject(new Error("Issue read failed"))
              : Promise.resolve({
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
        const discoverySource: DiscoverySource = {
          issue: (ref) =>
            Promise.resolve({
              ref,
              title: "Task",
              body: "",
              state: "open",
              epic: ref.number === EPIC_SCOPE.epic,
              priority: null,
              labels: ref.number === 2355 ? issue.labels : ["Terra"],
            }),
          // The delivered work may be on an open issue of the run too, so that its review is still due.
          children: () =>
            Promise.resolve(
              [...(gone ? [] : [2355]), ...(hasReopening ? [1] : [])]
                .map((number) => ({ repo: REPO, number })),
            ),
          blockers: () => Promise.resolve([]),
          openIssues: () => Promise.reject(new Error("unused")),
          openEpics: () => Promise.reject(new Error("unused")),
        };
        const options = {
          director,
          pickup,
          discoverySource,
          verifyEpic: () => Promise.resolve(true),
          verifyClosed: () => Promise.resolve(true),
          planSource: {
            inspect: () => Promise.resolve("clean" as const),
            nativeWorkers: () => Promise.resolve([]),
            capacities: () =>
              Promise.resolve({
                codex: { status: "available" as const, remaining: [codex] },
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
              if (unreadable || (number === 77 && change === "linked, unreadable")) {
                return Promise.reject(new Error("unreadable"));
              }
              const open = number === 77 || (number === 1 && reopened) ||
                (reopened && change === "reopened, full queue");
              return Promise.resolve({
                pullRequest: { ...tracked(number), repository, state: open ? "open" : "closed" },
                currentBaseTip: BASE,
                activeAuthor: null,
                repairInProgress: null,
                repairAccess: "unknown",
              } as QueueItemEvidence);
            },
            // Readiness has its own history, which does not show this pull request.
            issueHistory: () => ({
              read: () =>
                Promise.resolve(
                  linked
                    ? [{
                      repository: REPO,
                      number: 77,
                      state: "open" as const,
                      merged: false,
                      body: `Closes ${KEY}`,
                      headRefName: "feature-77",
                      headSha: "b".repeat(40),
                      headRepository: REPO,
                      baseRefName: "dev",
                    }]
                    : [],
                ),
            }),
          },
          toolCapacity: (name: string) =>
            Promise.resolve(
              !stale && name !== "codex" ? "exhausted" as const : "available" as const,
            ),
          reviewRanks: () => Promise.resolve({ terra: 1, opus: 2, astra: 3 }),
          launchCodex: async (turn: CodexExecTurn) => {
            // The worker is about to start, and nothing holds the locks yet.
            if (!changed) {
              changed = true;
              if (change === "triaged again") {
                const { record } = await assignment();
                Object.assign(record.staleAssessment as object, { evidenceRef: "newer" });
                await saveRecord(record, director);
              }
              if (change === "plan") await plan(0.5);
              if (change === "left the run") {
                gone = true;
                await refreshDirectorDiscovery(
                  runId,
                  (scope) =>
                    discover(discoverySource, scope, options.verifyEpic, options.verifyClosed),
                  director,
                );
                gone = false;
              }
            }
            return await runCodexExecTurn(turn, director.env);
          },
        };
        const reviewer = stale ? "claude-opus-5-6" : "Astra";
        const choice = { worker: "gpt-6.1-terra", tool: "codex", effort, reviewer };
        const plan = async (codex = 0.1) => {
          const { digest } = await directorCommand(["challenge-plan", runId], options) as {
            digest: string;
          };
          await directorCommand(["attest-plan", runId], {
            ...options,
            assessmentInput: {
              digest,
              places: 2,
              minimums: { codex, "claude-code": 0.1 },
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
        // The first look at the queue finds the delivered pull request closed, so it holds nothing.
        if (hasReopening) {
          await refreshReviewQueue(runId, options.queueSource, 4, director);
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
        if (change === "claim") {
          // The reservation is still whole, but nothing says any more that it was claimed for this.
          const { record, item } = await assignment(), [handoff] = item!.handoffs;
          const { allowanceClaim } = handoff;
          assert(allowanceClaim);
          delete handoff.allowanceClaim;
          await saveRecord(record, director);
          await assertRejects(launch, Error, "no longer holds its allowance");
          const kept = await assignment();
          assertEquals([await cli.calls(), kept.item, kept.launching], [[], item, false]);
          kept.item!.handoffs[0].allowanceClaim = allowanceClaim;
          await saveRecord(kept.record, director);
          await launch();
          assertEquals((await cli.calls()).length, 1);
          return;
        }
        // It changes while the launch reads its balances, after the route was used up.
        atRead = async () => {
          if (!(await assignment()).launching) return;
          if (change === "closed") issue = { ...corrected, state: "CLOSED" };
          if (change === "title") issue = { ...corrected, title: "Another task" };
          exists = change === "existing work" || change === "reopened, existing work";
          if (change === "label" || change === "reopened, label") hidden = ["Terra"];
          if (change === "expired") late += 66_000;
          unreadable = change === "queue";
          if (change === "Opus again") opus = "available";
          gone = change === "leaves the Epic";
          linked = change.startsWith("linked") || change === "reopened, linked";
          reopened = hasReopening;
          // Opus is known to come back soon, or comes back at a time that nothing tells, while the used
          // launch is saved.
          if (change === "Opus soon") [ends, saving] = [{ seconds: 20 }, () => late += 30_000];
          if (change === "Opus unannounced") {
            [ends, saving] = [{ endUnknown: true }, () => opus = "available"];
          }
        };
        const reasons = {
          closed: "Issue is not open",
          title: "The issue changed after it was selected",
          "existing work": "Existing work must be reconciled",
          label: "The issue changed after it was selected",
          expired: "The decision that chose this worker expired",
          queue: "The review queue is at its limit",
          plan: "The plan that approved this start changed",
          "left the run": "not an outstanding candidate in this run",
          "leaves the Epic": "not an outstanding candidate in this run",
          linked: "An open pull request may already do this work",
          "linked, unreadable": "An open pull request may already do this work",
          reopened: "20% reserved for other work",
          "reopened, label": "The issue changed after it was selected",
          "reopened, existing work": "Existing work must be reconciled",
          "reopened, read failure": "Issue read failed",
          "reopened, linked": "An open pull request may already do this work",
          "reopened, full queue": "The review queue is at its limit",
          "Opus again": "The allowances no longer lead to this fallback worker",
          "Opus soon": "The capacity evidence expired",
          "Opus unannounced": "The allowances no longer lead to this fallback worker",
          "triaged again": "The issue was triaged again after its correction",
        };
        // The report of a fallback lasts a minute, and the triage of a correction ten.
        if (change === "expired" && stale) late = 9.5 * 60_000;
        await assertRejects(launch, Error, reasons[change]);
        const refused = await assignment();
        assertEquals([await cli.calls(), refused.item, refused.launching], [[], undefined, true]);
        if (hasReopening) {
          // The verified reopened PR reading survives rollback and still holds its 20% share.
          assertEquals(activeAllowanceReservations([refused.record]).counts.codex, 1);
          assertEquals(activeAllowanceReservations([refused.record]).minimums.codex, 0.2);
          const queue = refused.record.reviewQueue as {
            readings: { number: number; state: string }[];
          };
          assertEquals(queue.readings.find((reading) => reading.number === 1)?.state, "open");
          // Claim directly, before any queue refresh could repair the stored reading.
          await assertRejects(
            () =>
              claimAssignment(runId, {
                repository: REPO,
                number: 2356,
                skill: "work-issue",
                worker: { tool: "codex", model: choice.worker, effort },
              }, director),
            Error,
            "20% reserved for other work",
          );
          [issue, exists, atRead] = [corrected, false, () => Promise.resolve()];
          [hidden, unreadable, late] = [[], false, 0];
          [gone, linked, ends, opus] = [false, false, {}, "exhausted"];
          await assertRejects(
            () =>
              directorCommand(
                ["handoff-codex", runId, REPO, "2355", fx.root, choice.worker, effort, "Work"],
                options,
              ),
            Error,
            "20% reserved for other work",
          );
          assertEquals(await cli.calls(), []);
          return;
        }
        assertEquals(activeAllowanceReservations([refused.record]).counts.codex, 0);
        // The issue keeps its new label, so it is started again as an ordinary Terra issue.
        [issue, exists, atRead] = [corrected, false, () => Promise.resolve()];
        [hidden, unreadable, late] = [[], false, 0];
        [gone, linked, reopened, ends, opus] = [false, false, false, {}, "exhausted"];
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
    record.readyCandidates = [KEY.toLowerCase()];
    record.selectedIssueRefs = [{ repo: REPO, number: 2355 }];
    record.issues = [
      { key: KEY, status: "outstanding" },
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
    found = false;
    // The run itself has to hold the issue once, outstanding, selected and ready.
    const whole = structuredClone(record);
    const changes: ((run: typeof record) => void)[] = [
      (run) => run.issues[0].status = "completed",
      (run) => run.issues.push({ ...run.issues[0] }),
      (run) => run.readyCandidates = [],
      (run) => run.selectedIssueRefs = [],
      (run) => delete run.selectedIssueRefs,
    ];
    for (const change of changes) {
      Object.assign(record, structuredClone(whole));
      change(record);
      await assertRejects(look, Error, "not an outstanding candidate");
    }
    // Discovery read disagreeing with final readiness (Josh-only, Blocked, or changed body) must refuse.
    Object.assign(record, structuredClone(whole));
    for (
      const bad of [
        { labels: ["Josh"], body: "" },
        { labels: ["Terra", "Blocked"], body: "" },
        { labels: ["Terra"], body: "changed body" },
      ]
    ) {
      const target = issueTarget(readiness, {
        discover: () =>
          Promise.resolve({
            selected: [
              {
                ref: { repo: REPO, number: 2352 },
                title: "Epic",
                body: "",
                state: "open",
                epic: true,
                priority: null,
                labels: [],
              },
              {
                ref: { repo: REPO, number: 2355 },
                title: "Task",
                body: bad.body,
                state: "open",
                epic: false,
                priority: null,
                labels: bad.labels,
              },
            ],
            issues: [
              {
                ref: { repo: REPO, number: 2352 },
                title: "Epic",
                body: "",
                state: "open",
                epic: true,
                priority: null,
                labels: [],
              },
              {
                ref: { repo: REPO, number: 2355 },
                title: "Task",
                body: bad.body,
                state: "open",
                epic: false,
                priority: null,
                labels: bad.labels,
              },
            ],
            children: [{
              parent: { repo: REPO, number: 2352 },
              child: { repo: REPO, number: 2355 },
            }],
            dependencies: [],
            dependencyClear: [
              {
                ref: { repo: REPO, number: 2355 },
                title: "Task",
                body: bad.body,
                state: "open",
                epic: false,
                priority: null,
                labels: bad.labels,
              },
            ],
            cycles: [],
            unverified: [],
            selectedComplete: false,
          }),
      });
      await assertRejects(
        () => target(record, KEY),
        Error,
        "The issue changed after it was selected",
      );
    }
  }));

Deno.test("judgeIssueStart holds a saved link missed by empty history and treats an unreadable reopened candidate as open", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const director = claude.options({});
    const { runId } = await startRun(EPIC_SCOPE, director);
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const { record } = saved;
    record.selectedIssueRefs = [{ repo: REPO, number: 2355 }, { repo: REPO, number: 1 }];
    record.issues = [
      { key: KEY, status: "outstanding" },
      { key: `${REPO}#1`, status: "outstanding" },
    ] as typeof record.issues;
    const savedLink = {
      repository: REPO,
      number: 77,
      head: "b".repeat(40),
      headBranch: "feature-77",
      headRepository: REPO,
      baseBranch: "dev",
      baseTip: BASE,
      draft: false,
      issues: [{ repo: REPO, number: 2355 }],
    };
    record.reviewQueue = {
      limit: 4,
      refreshedAt: new Date().toISOString(),
      issueLinks: [savedLink],
      readings: [{
        repository: REPO,
        number: 1,
        state: "closed",
        readAt: new Date().toISOString(),
        refreshedAt: new Date().toISOString(),
      }],
    };
    // 1) Empty history misses open PR 77, direct inspect confirms it open -> still holds KEY despite 1 < 4 uncertain.
    const missed = await judgeIssueStart(
      record,
      { repo: REPO, number: 2355 },
      {
        inspect: (repository, number) =>
          Promise.resolve({
            pullRequest: { ...tracked(number), repository, state: "open" },
            currentBaseTip: BASE,
            activeAuthor: null,
            repairInProgress: null,
            repairAccess: "unknown",
          } as QueueItemEvidence),
        issueHistory: () => ({ read: () => Promise.resolve([]) }),
      },
      director,
    );
    assertEquals(
      missed.refusal,
      "An open pull request may already do this work; reconcile it first",
    );

    // 2) Previously closed PR 1 appears in open history for sibling #1, inspect throws -> reading becomes open (unresolved refs), not closed.
    record.reviewQueue = {
      limit: 4,
      refreshedAt: new Date().toISOString(),
      readings: [{
        repository: REPO,
        number: 1,
        state: "closed",
        readAt: new Date().toISOString(),
        refreshedAt: new Date().toISOString(),
      }],
    };
    const reopenedUnreadable = await judgeIssueStart(
      record,
      { repo: REPO, number: 2355 },
      {
        inspect: () => Promise.reject(new Error("read error")),
        issueHistory: () => ({
          read: () =>
            Promise.resolve([{
              repository: REPO,
              number: 1,
              state: "open",
              merged: false,
              body: `Closes ${REPO}#1`,
              headRefName: "feature-1",
              headSha: "b".repeat(40),
              headRepository: REPO,
              baseRefName: "dev",
            }]),
        }),
      },
      director,
    );
    assertEquals(reopenedUnreadable.refusal, undefined);
    const reading = reopenedUnreadable.readings?.find((r) => r.number === 1);
    assertEquals(reading?.state, "open");
    assertEquals(reading?.head, undefined);
    assertEquals(reading?.baseTip, undefined);
  }));

Deno.test("production startTarget shares one fresh paginated PR history traversal per repository between readiness and queue", () =>
  withDirectorFixture(async (fx) => {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start("epic 2352");
    const cli = await CodexCli.install(fx);
    await Deno.writeTextFile(
      `${fx.codexHome}/models_cache.json`,
      JSON.stringify({
        models: [{ slug: "gpt-6.1-terra", supported_reasoning_levels: [{ effort: "high" }] }],
      }),
    );
    const otherRepo = "WebJamApps/web-jam-back";
    const logFile = `${fx.root}/gh-pulls.log`;
    const binDir = `${fx.root}/fake-bin`;
    await Deno.mkdir(binDir, { recursive: true });
    // Pre-write two-page (100 + 1) PR history fixtures in TypeScript so the fake gh needs only POSIX sh + cat.
    const makePages = (repo: string) => [
      Array.from({ length: 100 }, (_, idx) => ({
        number: idx + 10,
        state: "open",
        merged_at: null,
        body: "unrelated",
        head: { ref: `feat-${idx + 10}`, sha: "b".repeat(40), repo: { full_name: repo } },
        base: { ref: "dev", repo: { full_name: repo } },
      })),
      [{
        number: 110,
        state: "open",
        merged_at: null,
        body: "unrelated",
        head: { ref: "feat-110", sha: "b".repeat(40), repo: { full_name: repo } },
        base: { ref: "dev", repo: { full_name: repo } },
      }],
    ];
    const mainPagesFile = `${fx.root}/pulls-main.json`;
    const otherPagesFile = `${fx.root}/pulls-other.json`;
    const issueFile = `${fx.root}/issue-2355.json`;
    await Deno.writeTextFile(mainPagesFile, JSON.stringify(makePages(REPO)));
    await Deno.writeTextFile(otherPagesFile, JSON.stringify(makePages(otherRepo)));
    await Deno.writeTextFile(
      issueFile,
      JSON.stringify({
        number: 2355,
        repository_url: `https://api.github.com/repos/${REPO}`,
        state: "open",
        title: "Task",
        body: "",
        user: { login: "owner" },
        labels: [{ name: "Terra" }],
        assignees: [],
        issue_dependencies_summary: { blocked_by: 0, total_blocked_by: 0 },
      }),
    );
    const ghScript = `#!/bin/sh
set -eu
args="$*"
case "$args" in
  *"repos/${REPO}/pulls"*)
    printf '%s\n' "$args" >> "${logFile}"
    cat "${mainPagesFile}"
    exit 0
    ;;
  *"repos/${otherRepo}/pulls"*)
    printf '%s\n' "$args" >> "${logFile}"
    cat "${otherPagesFile}"
    exit 0
    ;;
  *"repos/${REPO}/issues/2355/dependencies/blocked_by"*)
    printf '%s\n' '[[]]'
    exit 0
    ;;
  *"repos/${REPO}/issues/2355"*)
    cat "${issueFile}"
    exit 0
    ;;
esac
exit 1
`;
    await Deno.writeTextFile(`${binDir}/gh`, ghScript);
    await Deno.chmod(`${binDir}/gh`, 0o755);
    const origPath = Deno.env.get("PATH") ?? "";
    const realGit = new TextDecoder().decode(
      (await new Deno.Command("/bin/sh", {
        args: ["-c", "command -v git"],
        stdout: "piped",
      }).output()).stdout,
    ).trim();
    const gitScript = `#!/bin/sh
set -eu
if [ "\${1:-}" = "ls-remote" ]; then
  exit 0
fi
# Keep the fixture's origin literal even if the build host rewrites GitHub URLs.
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
exec "${realGit}" "$@"
`;
    await Deno.writeTextFile(`${binDir}/git`, gitScript);
    await Deno.chmod(`${binDir}/git`, 0o755);
    const repoDir = `${fx.root}/repo`;
    await Deno.mkdir(repoDir, { recursive: true });
    const git = (args: string[]) =>
      new Deno.Command(realGit, {
        args: ["-c", "core.hooksPath=/dev/null", ...args],
        cwd: repoDir,
        stdout: "null",
        stderr: "null",
      }).output();
    assert((await git(["init", "-b", "dev"])).success);
    assert((await git(["remote", "add", "origin", `https://github.com/${REPO}.git`])).success);

    Deno.env.set("PATH", `${binDir}:${origPath}`);
    try {
      const director = claude.options({
        env: cli.env(SESSION_A, claude.env()),
        readAllowanceBalances: () =>
          Promise.resolve({ codex: [0.9, 0.9], "claude-code": [0.9, 0.9] }),
      });
      const { runId } = await startRun(EPIC_SCOPE, director);
      const discoverySource: DiscoverySource = {
        issue: (ref) =>
          Promise.resolve({
            ref,
            title: "Task",
            body: "",
            state: "open",
            epic: ref.number === EPIC_SCOPE.epic,
            priority: null,
            labels: ["Terra"],
          }),
        children: () =>
          Promise.resolve([{ repo: REPO, number: 2355 }, { repo: otherRepo, number: 9 }]),
        blockers: () => Promise.resolve([]),
        openIssues: () => Promise.reject(new Error("unused")),
        openEpics: () => Promise.reject(new Error("unused")),
      };
      const options = {
        director,
        discoverySource,
        verifyEpic: () => Promise.resolve(true),
        verifyClosed: () => Promise.resolve(true),
        planSource: {
          inspect: () => Promise.resolve("clean" as const),
          nativeWorkers: () => Promise.resolve([]),
          capacities: () =>
            Promise.resolve({
              codex: { status: "available" as const, remaining: [0.9, 0.9] },
              "claude-code": { status: "available" as const, remaining: [0.9, 0.9] },
              "agy-gemini": { status: "exhausted" as const, remaining: [0, 0.5] },
              "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
            }),
        },
        toolCapacity: () => Promise.resolve("available" as const),
        reviewRanks: () => Promise.resolve({ terra: 1, opus: 2, astra: 3 }),
        launchCodex: (turn: CodexExecTurn) => runCodexExecTurn(turn, director.env),
      };
      await directorCommand(["discover", runId], options);
      await directorCommand(["queue", runId], options);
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
            key: KEY.toLowerCase(),
            worker: "gpt-6.1-terra",
            tool: "codex",
            effort: "high",
            reviewer: "claude-opus-5-6",
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          }],
        },
      });
      // Reset log right before handoff-codex so we count only the final start pass + setup.
      await Deno.writeTextFile(logFile, "");
      await directorCommand(
        ["handoff-codex", runId, REPO, "2355", repoDir, "gpt-6.1-terra", "high", "Work"],
        options,
      );
      assertEquals((await cli.calls()).length, 1);
      const calls = (await Deno.readTextFile(logFile)).trim().split("\n").filter(Boolean);
      // Production handoff runs two claimIssue preflight passes (state=all) and one final
      // startTarget pass (state=open) shared by readiness + queue (1 open-history call per repo).
      const openCalls = calls.filter((line) => line.includes("state=open"));
      const openRepoCalls = openCalls.filter((line) => line.includes(`repos/${REPO}/pulls`));
      const openOtherCalls = openCalls.filter((line) => line.includes(`repos/${otherRepo}/pulls`));
      assertEquals(
        openRepoCalls.length,
        1,
        `expected 1 shared state=open traversal of ${REPO}, got ${openRepoCalls.length}`,
      );
      assertEquals(
        openOtherCalls.length,
        1,
        `expected 1 shared state=open traversal of ${otherRepo}, got ${openOtherCalls.length}`,
      );
    } finally {
      Deno.env.set("PATH", origPath);
    }
  }));

Deno.test("the last look holds an issue that a verified tool failure now blocks", () =>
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
    const upstream = { repo: "WebJamApps/web-jam-back", number: 17 };
    const items = [
      { ref: { repo: REPO, number: 2352 }, title: "Epic", epic: true, labels: [] },
      { ref: { repo: REPO, number: 2355 }, title: "Task", epic: false, labels: ["Terra"] },
      { ref: upstream, title: "Upstream fix", epic: false, labels: ["Neon"] },
    ].map((item) => ({ ...item, body: "", state: "open" as const, priority: null }));
    const asked: number[] = [];
    const source: DiscoverySource = {
      issue: (ref) => {
        asked.push(ref.number);
        return Promise.resolve(items.find((item) => item.ref.number === ref.number)!);
      },
      children: () => Promise.resolve([items[1].ref]),
      blockers: () => Promise.resolve([]),
      openIssues: () => Promise.resolve([]),
      openEpics: () => Promise.resolve([]),
    };
    const own = rememberDiscovery(
      source,
      () => Promise.resolve(true),
      () => Promise.resolve(true),
    );
    const saved = await readRun(runId, director);
    assert("record" in saved);
    const { record } = saved;
    record.readyCandidates = [KEY.toLowerCase()];
    record.selectedIssueRefs = [{ repo: REPO, number: 2355 }];
    record.issues = [{ key: KEY, status: "outstanding" }] as typeof record.issues;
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
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    });
    await readiness.issue(REPO, 2355);
    const look = () => issueTarget(readiness, { discover: own.recheck })(record, KEY);
    await look();
    // A tool failure verified after selection holds the start, though GitHub shows no blocker.
    record.operationalBlockers = [
      {
        id: "ob-active",
        issue: KEY,
        operation: "repair",
        blockerIssue: `${upstream.repo}#${upstream.number}`,
        reason: "verified tool failure",
        nextStep: "follow-upstream",
      } as NonNullable<typeof record.operationalBlockers>[number],
    ];
    await assertRejects(look, Error, "not an outstanding candidate");
    // The recheck keeps what the refreshed discovery read under the same verified links.
    await own.discover({
      kind: "epic",
      ref: items[0].ref,
      operationalBlockers: verifiedOperationalLinks(record.operationalBlockers),
    });
    asked.length = 0;
    await assertRejects(look, Error, "not an outstanding candidate");
    assertEquals(asked.toSorted((a, b) => a - b), [2352, 2355]);
    // A retired link no longer holds it.
    record.operationalBlockers[0].nextStep = "retired";
    await look();
  }));

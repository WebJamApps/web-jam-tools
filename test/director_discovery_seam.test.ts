import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import {
  discover,
  type DiscoverySource,
  issueKey,
  type IssueRef,
} from "../src/director/discovery.ts";
import {
  type DiscoveryProducer,
  refreshDirectorDiscovery,
} from "../src/director/discovery_seam.ts";
import type { OperationalBlocker } from "../src/director/record.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { ClaudeSession } from "./support/claude_fixture.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { resumeRun, startRun } from "../src/director/run.ts";

Deno.test("fresh discovery stores all open work and a separate ready subset", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const producer: DiscoveryProducer = async (scope) => {
      const snapshot = await discoverFixture(scope);
      const blocker = {
        ...snapshot.issues[1],
        ref: { repo: "WebJamApps/web-jam-back", number: 20 },
      };
      return {
        ...snapshot,
        issues: [...snapshot.issues, blocker],
        dependencies: [{ issue: snapshot.issues[1].ref, blockedBy: blocker.ref }],
        dependencyClear: [blocker],
      };
    };
    await refreshDirectorDiscovery(run.runId, producer, director);
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.issues.map((issue) => issue.key).sort(), [
      "WebJamApps/web-jam-back#20",
      "WebJamApps/web-jam-tools#2355",
    ]);
    assertEquals(saved.record.readyCandidates, ["webjamapps/web-jam-back#20"]);
  }));

Deno.test("missing, ambiguous, stale and outside-scope evidence cannot authorize work", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    await assertRejects(() => refreshDirectorDiscovery(run.runId, undefined, director));
    const ambiguous: DiscoveryProducer = async (scope) => {
      const snapshot = await discoverFixture(scope);
      return { ...snapshot, selected: [...snapshot.selected, snapshot.selected[1]] };
    };
    await assertRejects(() => refreshDirectorDiscovery(run.runId, ambiguous, director));
    const invalid: DiscoveryProducer = async (scope) => {
      const snapshot = await discoverFixture(scope);
      return {
        ...snapshot,
        dependencyClear: [{ ...snapshot.dependencyClear[0], state: "closed" }],
      };
    };
    await assertRejects(() => refreshDirectorDiscovery(run.runId, invalid, director));
    const unrelated: DiscoveryProducer = async (scope) => {
      const snapshot = await discoverFixture(scope);
      return { ...snapshot, children: [] };
    };
    await assertRejects(() => refreshDirectorDiscovery(run.runId, unrelated, director));
    const ready = {
      issue: () =>
        Promise.resolve({
          state: "CLOSED",
          labels: ["Opus"],
          body: "",
          totalBlockedBy: 0,
          openBlockedBy: 0,
        }),
      blockers: () => Promise.resolve([]),
      existingWork: () => Promise.resolve(false),
      modelLabels: loadModelLabels,
    };
    let launches = 0;
    await assertRejects(() =>
      directorCommand([
        "dispatch-claude",
        run.runId,
        "WebJamApps/web-jam-tools",
        "2355",
        fx.root,
        "claude-opus-5-5",
        "high",
        "Continue",
      ], {
        director,
        readiness: ready,
        discover: discoverFixture,
        launch: () => {
          launches++;
          throw new Error("unexpected launch");
        },
      })
    );
    assertEquals(launches, 0);
  }));

Deno.test("urgent Epic admits lower-priority, closed and cross-repository descendants but not orphans", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
    const director = fx.options(SESSION_A);
    const run = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-tools",
      goal: "Urgent",
    }, director);
    const root = {
      ref: { repo: "WebJamApps/web-jam-tools", number: 1 },
      title: "Epic",
      body: "",
      state: "open" as const,
      epic: true,
      priority: "Urgent",
      labels: [],
    };
    const child = {
      ref: { repo: "WebJamApps/web-jam-tools", number: 2 },
      title: "Low",
      body: "",
      state: "open" as const,
      epic: false,
      priority: "Low",
      labels: ["Terra"],
    };
    const other = {
      ...child,
      ref: { repo: "WebJamApps/web-jam-back", number: 3 },
      state: "closed" as const,
    };
    const snapshot = {
      selected: [root, child, other],
      issues: [root, child, other],
      children: [{ parent: root.ref, child: child.ref }, { parent: root.ref, child: other.ref }],
      dependencies: [],
      dependencyClear: [child],
      cycles: [],
      unverified: [],
      selectedComplete: false,
    };
    await refreshDirectorDiscovery(run.runId, () => Promise.resolve(snapshot), director);
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.readyCandidates, ["webjamapps/web-jam-tools#2"]);
    await assertRejects(() =>
      refreshDirectorDiscovery(
        run.runId,
        () => Promise.resolve({ ...snapshot, children: [snapshot.children[0]] }),
        director,
      )
    );
  }));

Deno.test("refreshDirectorDiscovery threads active operational blockers, ignores retired ones, and fails closed on omission or forgery", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const now = "2026-12-31T05:00:00Z";
    const mkBlocker = (
      id: string,
      issueRef: string,
      blockerIssue: string,
      digestChar: string,
      nextStep: OperationalBlocker["nextStep"] = "follow-upstream",
    ): OperationalBlocker => ({
      id,
      issue: issueRef,
      operation: "repair",
      observation: {
        ref: `check:${id}`,
        check: "pr_worktree_progress.baseTip",
        target: issueRef,
        observedAt: now,
        digest: digestChar.repeat(64),
      },
      toolRevision: "a".repeat(40),
      blockerIssue,
      reason: `verified blocker ${id}`,
      judgmentDigest: digestChar.repeat(64),
      coordinatorSessionId: SESSION_A,
      coordinatorGeneration: 1,
      lastCheckedAt: now,
      nextStep,
      ...(nextStep === "retired"
        ? {
          returnOutcome: {
            status: "retired" as const,
            checkedAt: now,
            toolRevision: "a".repeat(40),
            reason: "verified fix no longer blocks",
          },
        }
        : {}),
    });

    // Initial discovery tracks WebJamApps/web-jam-tools#2355 before an operational blocker is recorded against it.
    await refreshDirectorDiscovery(run.runId, discoverFixture, director);

    const loaded = await readRun(run.runId, director);
    assert("record" in loaded);
    loaded.record.operationalBlockers = [
      mkBlocker("ob-active", "WebJamApps/web-jam-tools#2355", "WebJamApps/web-jam-back#17", "2"),
      mkBlocker(
        "ob-retired",
        "WebJamApps/web-jam-tools#2355",
        "WebJamApps/web-jam-back#99",
        "3",
        "retired",
      ),
    ];
    await saveRecord(loaded.record, director);

    const items = [
      {
        ref: { repo: "WebJamApps/web-jam-tools", number: 2352 },
        title: "Epic",
        body: "",
        state: "open" as const,
        epic: true,
        priority: null,
        labels: [],
      },
      {
        ref: { repo: "WebJamApps/web-jam-tools", number: 2355 },
        title: "Task",
        body: "",
        state: "open" as const,
        epic: false,
        priority: null,
        labels: ["Opus"],
      },
      {
        ref: { repo: "WebJamApps/web-jam-back", number: 17 },
        title: "Upstream Fix",
        body: "",
        state: "open" as const,
        epic: false,
        priority: null,
        labels: ["Neon"],
      },
      {
        ref: { repo: "WebJamApps/web-jam-back", number: 18 },
        title: "Manual Step",
        body: "",
        state: "open" as const,
        epic: false,
        priority: null,
        labels: ["Josh"],
      },
    ];
    const source: DiscoverySource = {
      issue: (ref: IssueRef) => {
        const found = items.find((item) => issueKey(item.ref) === issueKey(ref));
        return found ? Promise.resolve(found) : Promise.reject(new Error("missing"));
      },
      children: (ref: IssueRef) =>
        Promise.resolve(
          ref.number === 2352 ? [{ repo: "WebJamApps/web-jam-tools", number: 2355 }] : [],
        ),
      blockers: (ref: IssueRef) =>
        Promise.resolve(
          ref.number === 17 ? [{ repo: "WebJamApps/web-jam-back", number: 18 }] : [],
        ),
      openIssues: () => Promise.resolve([]),
      openEpics: () => Promise.resolve([]),
    };

    const producer: DiscoveryProducer = (scope) =>
      discover(source, scope, () => Promise.resolve(true), () => Promise.resolve(true));

    // Omitting the operational blocker (stale producer ignoring scope.operationalBlockers) fails closed.
    await assertRejects(() => refreshDirectorDiscovery(run.runId, discoverFixture, director));

    // Forging an undeclared operational blocker fails closed.
    await assertRejects(() =>
      refreshDirectorDiscovery(
        run.runId,
        async (scope) => {
          const snap = await producer(scope);
          return {
            ...snap,
            operationalDependencies: [
              ...(snap.operationalDependencies ?? []),
              {
                id: "forged",
                issue: items[1].ref,
                blockedBy: items[2].ref,
                reason: "forged link",
              },
            ],
          };
        },
        director,
      )
    );

    // Duplicate dependency edge in snapshot fails closed.
    await assertRejects(() =>
      refreshDirectorDiscovery(
        run.runId,
        async (scope) => {
          const snap = await producer(scope);
          return { ...snap, dependencies: [...snap.dependencies, snap.dependencies[0]] };
        },
        director,
      )
    );

    // Valid discovery includes active upstream tasks, excludes retired ones, and keeps Josh manual task out of selectedIssueRefs.
    const snapshot = await refreshDirectorDiscovery(run.runId, producer, director);
    assertEquals(snapshot.operationalDependencies?.map((item) => item.id), ["ob-active"]);
    assertEquals(
      snapshot.issues.some((item) => item.ref.number === 99),
      false,
    );
    const saved = await readRun(run.runId, director);
    assert("record" in saved);
    assertEquals(saved.record.issues.map((item) => item.key).sort(), [
      "WebJamApps/web-jam-back#17",
      "WebJamApps/web-jam-back#18",
      "WebJamApps/web-jam-tools#2355",
    ]);
    assertEquals(
      saved.record.selectedIssueRefs?.map((ref) => issueKey(ref)).sort(),
      ["webjamapps/web-jam-back#17", "webjamapps/web-jam-tools#2355"],
    );
    assertEquals(saved.record.readyCandidates, ["webjamapps/web-jam-back#18"]);
    assertEquals(saved.record.dependencies, [
      { issue: "WebJamApps/web-jam-tools#2355", blockedBy: "WebJamApps/web-jam-back#17" },
      { issue: "WebJamApps/web-jam-back#17", blockedBy: "WebJamApps/web-jam-back#18" },
    ]);

    // Concurrent modification of operationalBlockers during discovery fails closed with conflict.
    await assertRejects(
      () =>
        refreshDirectorDiscovery(
          run.runId,
          async (scope) => {
            const snap = await producer(scope);
            const current = await readRun(run.runId, director);
            assert("record" in current);
            current.record.operationalBlockers = [];
            await saveRecord(current.record, director);
            return snap;
          },
          director,
        ),
      Error,
      "Verified operational blockers changed",
    );

    // Restore operationalBlockers, hand over to a Claude Code coordinator, and confirm identical discovery.
    const restored = await readRun(run.runId, director);
    assert("record" in restored);
    restored.record.operationalBlockers = [
      mkBlocker("ob-active", "WebJamApps/web-jam-tools#2355", "WebJamApps/web-jam-back#17", "2"),
    ];
    await saveRecord(restored.record, director);
    const claude = new ClaudeSession(fx, SESSION_B);
    await claude.start(`resume ${run.runId}`);
    const claudeOptions = claude.options();
    await resumeRun(run.runId, claudeOptions);
    const claudeSnapshot = await refreshDirectorDiscovery(run.runId, producer, claudeOptions);
    assertEquals(claudeSnapshot, snapshot);
  }));

import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import {
  type DiscoveryProducer,
  refreshDirectorDiscovery,
} from "../src/director/discovery_seam.ts";
import { readRun } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { startRun } from "../src/director/run.ts";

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

import { assertEquals, assertRejects } from "@std/assert";
import { discover, type DiscoverySource } from "../src/director/discovery.ts";
import { approveUrgentEpic } from "../src/director/urgent_epic_approval.ts";
import { refreshDirectorDiscovery } from "../src/director/discovery_seam.ts";
import { startRun } from "../src/director/run.ts";
import { urgentScopeFor } from "../src/director/urgent_selection.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("only a direct, run-specific human approval expands the matching Epic", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const repo = "WebJamApps/web-jam-tools";
    const url =
      `https://github.com/${repo}/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra`;
    await fx.invocation(SESSION_A, url);
    const options = fx.options(SESSION_A);
    const run = await startRun(urgentScopeFor(repo, "filtered", url), options);
    const root = {
      ref: { repo, number: 1 },
      title: "Epic",
      body: "",
      state: "open" as const,
      epic: true,
      priority: "Urgent",
      labels: ["Terra"],
    };
    const child = {
      ...root,
      ref: { repo, number: 2 },
      epic: false,
      priority: "Low",
      labels: ["Neon"],
    };
    const source: DiscoverySource = {
      issue: (ref) => Promise.resolve(ref.number === 1 ? root : child),
      openIssues: () => Promise.resolve([root, child]),
      openEpics: () => Promise.resolve([root]),
      children: () => Promise.resolve([child.ref]),
      blockers: () => Promise.resolve([]),
    };
    const producer = (scope: Parameters<typeof discover>[1]) =>
      discover(source, scope, () => Promise.resolve(true), () => Promise.resolve(true));
    assertEquals(
      (await refreshDirectorDiscovery(run.runId, producer, options)).heldEpics?.length,
      1,
    );
    await assertRejects(() => approveUrgentEpic(run.runId, repo, 1, producer, options));
    await fx.human(SESSION_A, `expand epic ${repo}#2 for run ${run.runId}`);
    await assertRejects(() => approveUrgentEpic(run.runId, repo, 1, producer, options));
    await fx.human(SESSION_A, `expand epic ${repo}#1 for run ${run.runId}`);
    await approveUrgentEpic(run.runId, repo, 1, producer, options);
    const expanded = await refreshDirectorDiscovery(run.runId, producer, options);
    assertEquals(expanded.heldEpics, undefined);
    assertEquals(expanded.dependencyClear.map((item) => item.ref.number), [2]);
  }));

Deno.test("nested matching Epics require separate approval regardless of listing order", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const repo = "WebJamApps/web-jam-tools";
    const url =
      `https://github.com/${repo}/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra`;
    await fx.invocation(SESSION_A, url);
    const options = fx.options(SESSION_A);
    const run = await startRun(urgentScopeFor(repo, "filtered", url), options);
    const root = {
      ref: { repo, number: 1 },
      title: "Parent",
      body: "",
      state: "open" as const,
      epic: true,
      priority: "Urgent",
      labels: ["Terra"],
    };
    const nested = { ...root, ref: { repo, number: 2 }, title: "Nested" };
    const child = {
      ...root,
      ref: { repo, number: 3 },
      epic: false,
      priority: "Low",
      labels: ["Neon"],
    };
    let items = [root, nested, child];
    const source: DiscoverySource = {
      issue: (ref) => Promise.resolve(items.find((item) => item.ref.number === ref.number)!),
      openIssues: () => Promise.resolve(items),
      openEpics: () => Promise.resolve([root, nested]),
      children: (ref) => Promise.resolve(ref.number === 1 ? [nested.ref] : [child.ref]),
      blockers: () => Promise.resolve([]),
    };
    const producer = (scope: Parameters<typeof discover>[1]) =>
      discover(source, scope, () => Promise.resolve(true), () => Promise.resolve(true));
    await fx.human(SESSION_A, `expand epic ${repo}#1 for run ${run.runId}`);
    await approveUrgentEpic(run.runId, repo, 1, producer, options);
    for (const order of [[root, nested, child], [nested, root, child]]) {
      items = order;
      const result = await refreshDirectorDiscovery(run.runId, producer, options);
      assertEquals(result.heldEpics?.map((item) => item.ref.number), [2]);
      assertEquals(result.dependencyClear, []);
      assertEquals(result.issues.some((item) => item.ref.number === 3), false);
    }
    await assertRejects(() =>
      refreshDirectorDiscovery(run.runId, (scope) => {
        if (scope.kind !== "urgent") throw new Error("unexpected scope");
        return producer({
          ...scope,
          expandedEpics: [`${repo.toLowerCase()}#1`, `${repo.toLowerCase()}#2`],
        });
      }, options)
    );
    await fx.human(SESSION_A, `expand epic ${repo}#2 for run ${run.runId}`);
    await approveUrgentEpic(run.runId, repo, 2, producer, options);
    assertEquals(
      (await refreshDirectorDiscovery(run.runId, producer, options)).dependencyClear.map((item) =>
        item.ref.number
      ),
      [3],
    );
  }));

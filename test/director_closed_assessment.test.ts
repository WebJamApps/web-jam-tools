import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { githubClosedSource } from "../src/director/closed_assessment.ts";
import { resumeRun, startRun } from "../src/director/run.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("a closed child is verified only against its current merged evidence", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const root = {
      ref: { repo: EPIC_SCOPE.repository, number: 2352 },
      title: "Epic",
      body: "",
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    };
    let child = {
      ref: { repo: EPIC_SCOPE.repository, number: 2353 },
      title: "Child",
      body: "Acceptance criteria",
      state: "closed" as const,
      epic: false,
      priority: null,
      labels: ["Terra"],
    };
    const prRef = { repo: EPIC_SCOPE.repository, number: 2400 };
    let mergeCommit = "a".repeat(40);
    const closedSource = {
      issue: () => Promise.resolve(child),
      merged: () =>
        Promise.resolve({ ref: prRef, baseBranch: "dev", mergeCommit, body: "Closes #2353" }),
    };
    const discoverySource = {
      issue: (ref: { number: number }) => Promise.resolve(ref.number === 2352 ? root : child),
      children: () => Promise.resolve([child.ref]),
      blockers: () => Promise.resolve([]),
      openIssues: () => Promise.resolve([]),
      openEpics: () => Promise.resolve([root]),
    };
    const args = [run.runId, child.ref.repo, "2353", prRef.repo, "2400"];
    const challenge = await directorCommand(["challenge-closed", ...args], {
      director,
      closedSource,
    }) as { digest: string };
    await assertRejects(() =>
      directorCommand(["attest-closed", ...args], {
        director,
        closedSource,
        assessmentInput: { digest: challenge.digest, complete: false },
      })
    );
    await directorCommand(["attest-closed", ...args], {
      director,
      closedSource,
      assessmentInput: { digest: challenge.digest, complete: true },
    });
    const inspect = () =>
      directorCommand(["discover", run.runId], {
        director,
        closedSource,
        discoverySource,
        verifyEpic: () => Promise.resolve(true),
      }) as Promise<{ unverified: unknown[] }>;
    assertEquals((await inspect()).unverified.length, 0);
    child = { ...child, body: "Changed acceptance criteria" };
    assertEquals((await inspect()).unverified.length, 1);
    child = { ...child, body: "Acceptance criteria" };
    mergeCommit = "b".repeat(40);
    assertEquals((await inspect()).unverified.length, 1);
    mergeCommit = "a".repeat(40);
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`);
    const next = fx.options(SESSION_B);
    await resumeRun(run.runId, next);
    const resumed = await directorCommand(["discover", run.runId], {
      director: next,
      closedSource,
      discoverySource,
      verifyEpic: () => Promise.resolve(true),
    }) as { unverified: unknown[] };
    assertEquals(resumed.unverified.length, 0);
  }));

Deno.test("merged PR evidence requires the merge commit to remain on its base branch", async () => {
  const ref = { repo: "WebJamApps/example", number: 9 },
    merge = "a".repeat(40),
    tip = "b".repeat(40);
  let ancestor = true;
  const source = githubClosedSource((args) => {
    let value: unknown;
    if (args[1]?.includes("/pulls/")) {
      value = {
        number: 9,
        state: "closed",
        merged: true,
        merged_at: "2026-12-19T00:00:00Z",
        merge_commit_sha: merge,
        body: "Closes #7",
        base: { ref: "dev", repo: { full_name: ref.repo } },
      };
    } else if (args[1]?.includes("/commits/")) value = { sha: tip };
    else {value = {
        base_commit: { sha: merge },
        merge_base_commit: { sha: ancestor ? merge : "c".repeat(40) },
        status: "ahead",
      };}
    return Promise.resolve({ code: 0, stdout: JSON.stringify(value), stderr: "" });
  });
  assertEquals((await source.merged(ref)).mergeCommit, merge);
  ancestor = false;
  await assertRejects(() => source.merged(ref));
});

Deno.test("manual completion requires current owner evidence and a scoped judgment", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    const issue = {
      ref: { repo: EPIC_SCOPE.repository, number: 2361 },
      title: "Manual trial",
      body: "Complete the trial",
      state: "closed" as const,
      epic: false,
      priority: null,
      labels: ["Josh"],
    };
    let body = "Trial completed and results checked";
    const source = {
      issue: () => Promise.resolve(issue),
      merged: () => Promise.reject(new Error("none")),
      human: () =>
        Promise.resolve({ id: 42, author: "owner", body, updatedAt: "2026-12-19T00:00:00Z" }),
    };
    const args = [run.runId, issue.ref.repo, "2361", "42"];
    const challenge = await directorCommand(["challenge-human-closed", ...args], {
      director,
      closedSource: source,
    }) as { digest: string };
    await directorCommand(["attest-human-closed", ...args], {
      director,
      closedSource: source,
      assessmentInput: { digest: challenge.digest, complete: true },
    });
    const { closedVerified } = await import("../src/director/closed_assessment.ts");
    assertEquals(await closedVerified(run.runId, issue, director, source), true);
    body = "Edited evidence";
    assertEquals(await closedVerified(run.runId, issue, director, source), false);
    await assertRejects(() =>
      directorCommand(["attest-human-closed", ...args], {
        director,
        closedSource: source,
        assessmentInput: { digest: challenge.digest, complete: true },
      })
    );
    await assertRejects(() =>
      directorCommand(["challenge-human-closed", ...args], {
        director,
        closedSource: { ...source, issue: () => Promise.resolve({ ...issue, labels: [] }) },
      })
    );
  }));

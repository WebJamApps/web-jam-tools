import { assert, assertEquals } from "@std/assert";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import { verifyAndConsumeAgyPr } from "../src/director/agy_pr_guard.ts";
import { startRun } from "../src/director/run.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("Antigravity PR launch binds the exact handoff, target, prompt and refs once", () =>
  withDirectorFixture(async (fixture) => {
    await fixture.session(SESSION_A);
    await fixture.invocation(SESSION_A, "prs web-jam-tools");
    const options = fixture.options(SESSION_A);
    const repo = "WebJamApps/web-jam-tools", head = "a".repeat(40), base = "b".repeat(40);
    const pr = {
      repository: repo,
      number: 7,
      title: "PR",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repo,
      head,
      base,
      baseBranch: "dev",
    };
    const run = await startRun({ kind: "prs", repository: repo, goal: "PRs" }, options);
    const model = "gemini-4-hydrogen-high", digest = "c".repeat(64);
    const pullRequests = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    };
    const source = {
      pullRequests,
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "current" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: head,
            baseTip: base,
            reviewedBaseTip: base,
            reviewer: "agy — Gemini 4 Hydrogen",
            independent: true,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: () =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model,
          skill: "pr-review" as const,
          action: "review" as const,
          reviewer: "Hydrogen",
          reason: "Independent reviewer",
        }),
      checkout: () => Promise.resolve(digest),
      stopped: () => Promise.resolve(true),
    };
    const target = {
      repository: repo,
      number: 7,
      skill: "pr-review" as const,
      worker: { tool: "agy" as const, model, effort: "high" },
      worktree: "/tmp/fixture",
      instructions: "Review independently.",
    };
    const handoff = await preparePrHandoff(run.runId, target, source, options);
    const guard = {
      ...options,
      source: pullRequests,
      realPath: (path: string) => Promise.resolve(path),
      fingerprint: () => Promise.resolve(digest),
      isolated: () => Promise.resolve(true),
      head: () => Promise.resolve(head),
      clean: () => Promise.resolve(true),
      origin: () => Promise.resolve("https://github.com/WebJamApps/web-jam-tools.git"),
    };
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        `${handoff.prompt} changed`,
        target.worktree,
        guard,
      ),
      false,
    );
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        { ...guard, source: { ...pullRequests, baseTip: () => Promise.resolve("d".repeat(40)) } },
      ),
      false,
    );
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        { ...guard, isolated: () => Promise.resolve(false) },
      ),
      false,
    );
    assert(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        guard,
      ),
    );
    assertEquals(
      await verifyAndConsumeAgyPr(
        run.runId,
        handoff.key,
        handoff.handoffId,
        model,
        handoff.prompt,
        target.worktree,
        guard,
      ),
      false,
    );
  }));

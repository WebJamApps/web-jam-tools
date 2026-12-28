import { assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { issueDestination, localIssueWorktreeSource } from "../src/director/issue_worktree.ts";
import type { Assignment } from "../src/director/record.ts";
import {
  claimAssignment,
  claimContinuation,
  recordContinuation,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("checkout discovery requires one verified issue worktree from the target clone", async () => {
  const path = "/tmp/agy-worktrees/web-jam-tools-agy-2355-task", digest = "a".repeat(64);
  const row = `worktree ${path}\0HEAD ${"b".repeat(40)}\0branch refs/heads/agy/2355-task\0\0`;
  let list = row, valid = true;
  const source = localIssueWorktreeSource({
    env: (key) => key === "HOME" ? "/tmp/test-home" : undefined,
  }, {
    list: () => Promise.resolve(list),
    realPath: (input) => Promise.resolve(String(input)),
    verify: () => Promise.resolve(valid),
    fingerprint: () => Promise.resolve(digest),
  });
  const assignment = { repository: EPIC_SCOPE.repository, number: 2355 } as Assignment;
  assertEquals(await source.inspect(assignment), { path, digest });
  list = row + row;
  await assertRejects(() => source.inspect(assignment), Error, "unique");
  list = row.slice(0, -1);
  await assertRejects(() => source.inspect(assignment), Error, "incomplete");
  list = row;
  valid = false;
  await assertRejects(() => source.inspect(assignment), Error, "unverified");
});

Deno.test("only a stable stopped guarded worker can associate its checkout", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A), run = await startRun(EPIC_SCOPE, director);
    const claim = await claimAssignment(run.runId, {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      skill: "work-issue",
      worker: { tool: "claude-code", model: "claude-opus-5-6", effort: "high", ultracode: false },
    }, director);
    await recordOutcome(run.runId, claim.key, claim.handoffId, {
      reportedModel: "claude-opus-5-6",
      observedEffort: "high",
      observedUltracode: "unknown",
      sessionRef: "worker",
      turnStatus: "finished",
    }, director);
    let stopped = false, reads = 0;
    const digest = "a".repeat(64);
    const source = {
      stopped: () => Promise.resolve(stopped),
      inspect: () => Promise.resolve({ path: "/tmp/agy-worktrees/fixture", digest }),
    };
    const args = ["observe-issue-worktree", run.runId, claim.key];
    await assertRejects(
      () => directorCommand(args, { director, issueWorktreeSource: source }),
      Error,
      "stopped",
    );
    stopped = true;
    const moving = {
      ...source,
      inspect: () =>
        Promise.resolve({
          path: "/tmp/agy-worktrees/fixture",
          digest: ++reads === 1 ? digest : "b".repeat(64),
        }),
    };
    await assertRejects(
      () => directorCommand(args, { director, issueWorktreeSource: moving }),
      Error,
      "changed",
    );
    await directorCommand(args, { director, issueWorktreeSource: source });
    const saved = await readRun(run.runId, director);
    if (!("record" in saved)) throw new Error("missing run");
    assertEquals(
      [saved.record.assignments[0].worktree, saved.record.assignments[0].worktreeDigest],
      ["/tmp/agy-worktrees/fixture", digest],
    );
    const updated = {
      ...source,
      inspect: () =>
        Promise.resolve({ path: "/tmp/agy-worktrees/fixture", digest: "c".repeat(64) }),
    };
    await directorCommand(args, { director, issueWorktreeSource: source });
    await assertRejects(
      () => directorCommand(args, { director, issueWorktreeSource: updated }),
      Error,
      "worker changed",
    );
    const continuation = await claimContinuation(run.runId, claim.key, director);
    await recordContinuation(
      run.runId,
      claim.key,
      continuation.continuationId,
      {
        reportedModel: "claude-opus-5-6",
        observedEffort: "high",
        observedUltracode: "unknown",
        sessionRef: "worker",
        turnStatus: "finished",
      },
      true,
      true,
      undefined,
      undefined,
      director,
    );
    await directorCommand(args, { director, issueWorktreeSource: updated });
    const reread = await readRun(run.runId, director);
    if (!("record" in reread)) throw new Error("missing run");
    assertEquals(reread.record.assignments[0].worktreeDigest, "c".repeat(64));
    await assertRejects(
      () =>
        directorCommand(args, {
          director,
          issueWorktreeSource: {
            ...source,
            inspect: () => Promise.resolve({ path: "/tmp/agy-worktrees/other", digest }),
          },
        }),
      Error,
      "changed",
    );
  }));

Deno.test("the issue destination distinguishes a new feature branch from incomplete GitHub evidence", async () => {
  const repository = EPIC_SCOPE.repository,
    branch = "agy/2355-work",
    target = "dev",
    head = "a".repeat(40),
    tip = "b".repeat(40);
  const checkout = { path: "/tmp/agy-worktrees/example", digest: "d".repeat(64) };
  const a = {
    repository,
    number: 2355,
    worktree: checkout.path,
    worktreeDigest: checkout.digest,
  } as Assignment;
  const baseRow = tip + "\trefs/heads/dev";
  const featureRow = head + "\trefs/heads/" + branch;
  let refs = baseRow;
  const read = () =>
    issueDestination(a, {}, {
      inspect: () => Promise.resolve(checkout),
      git: (_cwd, args) =>
        Promise.resolve(new TextEncoder().encode(args[0] === "ls-remote" ? refs : branch)),
      read: () =>
        Promise.resolve({
          number: 19,
          title: "Example",
          state: "open",
          owner: "fixture",
          draft: true,
          repository,
          headRepository: repository,
          headBranch: branch,
          head,
          base: tip,
          baseBranch: target,
        }),
    });
  assertEquals(await read(), { repository, branch, target, targetTip: tip, remote: null });
  for (const invalid of ["", featureRow, baseRow + "\n" + baseRow, baseRow + "\ninvalid"]) {
    refs = invalid;
    await assertRejects(read);
  }
  refs = baseRow + "\n" + featureRow;
  a.pullRequest = { number: 19, verifiedHead: head, baseBranch: target };
  assertEquals((await read()).remote, head);
  a.pullRequest.baseTip = "c".repeat(40);
  assertEquals(await read(), {
    repository,
    branch,
    target,
    targetTip: tip,
    remote: head,
    pr: 19,
    recordedTargetTip: "c".repeat(40),
    targetMoved: true,
  });
  refs = baseRow;
  await assertRejects(read, Error, "destination");
  a.pullRequest.verifiedHead = tip;
  await assertRejects(read, Error, "PR changed");
  a.worktreeDigest = "b".repeat(64);
  await assertRejects(read, Error, "checkout changed");
});

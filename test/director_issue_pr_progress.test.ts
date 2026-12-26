import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { githubIssuePrSource } from "../src/director/issue_pr_progress.ts";
import type { Assignment } from "../src/director/record.ts";
import {
  claimAssignment,
  recordAssignmentProgress,
  recordOutcome,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("production PR inspection requires the linked signed PR and exact branch", async () => {
  const repo = EPIC_SCOPE.repository,
    head = "a".repeat(40),
    base = "b".repeat(40),
    digest = "c".repeat(64);
  const author = "Claude Code — Opus";
  const pr = {
    number: 7,
    state: "OPEN",
    isDraft: false,
    headRefName: "claude/2355-test",
    headRefOid: head,
    headRepository: { nameWithOwner: repo },
    baseRefName: "dev",
    baseRefOid: base,
    body: `Closes #2355\n\n🤖 Work by ${author}`,
  };
  let remoteHead = head;
  const command = (name: string, args: string[]) => {
    if (name === "gh") {
      if (args[0] === "pr") return Promise.resolve(JSON.stringify(pr));
      if (args[1]?.includes("/commits/")) return Promise.resolve(JSON.stringify({ sha: base }));
      return Promise.reject(new Error("unexpected gh command"));
    }
    if (args[0] === "remote") return Promise.resolve(`https://github.com/${repo}.git`);
    if (args[0] === "check-ref-format") return Promise.resolve("");
    if (args[0] === "symbolic-ref") return Promise.resolve(pr.headRefName);
    if (args[0] === "rev-parse") return Promise.resolve(head);
    if (args[0] === "ls-remote") {
      return Promise.resolve(`${remoteHead}\trefs/heads/${pr.headRefName}`);
    }
    return Promise.reject(new Error("unexpected command"));
  };
  const assignment = {
    repository: repo,
    number: 2355,
    worktree: "/tmp/fixture",
    worktreeDigest: digest,
  } as Assignment;
  const source = githubIssuePrSource({}, { command, fingerprint: () => Promise.resolve(digest) });
  assertEquals((await source.inspect(assignment, 7, author)).head, head);
  remoteHead = "d".repeat(40);
  await assertRejects(() => source.inspect(assignment, 7, author), Error, "remote");
  remoteHead = head;
  pr.body = `Part of #99\n\n🤖 Work by ${author}`;
  await assertRejects(() => source.inspect(assignment, 7, author), Error, "target or signature");
});

for (
  const { turn, draft } of [
    { turn: "finished", draft: true },
    { turn: "blocked", draft: true },
    { turn: "finished", draft: false },
    { turn: "blocked", draft: false },
  ] as const
) {
  Deno.test(`a verified ${turn} worker handles PR draft=${draft} without changing its flag`, () =>
    withDirectorFixture(async (fixture) => {
      await fixture.session(SESSION_A);
      const director = fixture.options(SESSION_A);
      const run = await startRun(EPIC_SCOPE, director);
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
        turnStatus: turn,
      }, director);
      const digest = "c".repeat(64);
      await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
        worktree: "/tmp/fixture",
        worktreeDigest: digest,
      }, director);
      let stopped = false, head = "a".repeat(40);
      const source = {
        stopped: () => Promise.resolve(stopped),
        author: () => Promise.resolve("Claude Code — Opus"),
        inspect: () =>
          Promise.resolve({ head, base: "b".repeat(40), draft, worktreeDigest: digest }),
      };
      const args = ["observe-issue-pr", run.runId, claim.key, "7"];
      await assertRejects(
        () => directorCommand(args, { director, issuePrSource: source }),
        Error,
        "stopped",
      );
      stopped = true;
      const moving = {
        ...source,
        inspect: () => {
          head = head === "a".repeat(40) ? "d".repeat(40) : "a".repeat(40);
          return Promise.resolve({ head, base: "b".repeat(40), draft, worktreeDigest: digest });
        },
      };
      await assertRejects(
        () => directorCommand(args, { director, issuePrSource: moving }),
        Error,
        "changed",
      );
      const started = new Date().toISOString();
      await directorCommand(args, { director, issuePrSource: source });
      const saved = await readRun(run.runId, director);
      if (!("record" in saved)) throw new Error("missing run");
      assertEquals([
        saved.record.assignments[0].status,
        saved.record.assignments[0].pullRequest?.number,
      ], [turn === "finished" ? "completed" : "dispatched", 7]);
      const { verifiedHead, readAt, refreshedAt } = saved.record.assignments[0].pullRequest!;
      assertEquals(verifiedHead, head);
      assert(started <= readAt! && readAt! <= refreshedAt!, `${readAt} to ${refreshedAt}`);
    }));
}

import { assertEquals } from "@std/assert";
import type { Assignment, RunRecord } from "../src/director/record.ts";
import { reassignedRepairHead } from "../src/director/reassigned_repair_target.ts";

Deno.test("only a completed and claimed Luna-to-Terra repair can preserve a rebased HEAD", () => {
  const head = "a".repeat(40), rebased = "b".repeat(40), base = "c".repeat(40);
  const digest = "d".repeat(64), repo = "WebJamApps/web-jam-tools", key = `pr:${repo}#2330`;
  const action = {
    head,
    baseTip: base,
    baseBranch: "dev",
    action: "repair-base",
    reviewer: "Astra",
    reviewerTool: "codex",
    worktree: "/tmp/fix-pr-2330",
    worktreeDigest: digest,
  };
  const current = {
    key,
    repository: repo,
    number: 2330,
    targetKind: "pr",
    skill: "fix-pr",
    worker: { tool: "codex", model: "gpt-6.1-terra", effort: "xhigh" },
    pullRequest: { number: 2330 },
    worktree: action.worktree,
    prAction: action,
    handoffs: [{ id: "new" }],
  } as unknown as Assignment;
  const old = {
    ...current,
    status: "released",
    worktreeDigest: digest,
    worker: { tool: "codex", model: "gpt-6-luna", sessionRef: "old-session" },
    handoffs: [{ id: "old" }],
  } as unknown as Assignment;
  const transfer = {
    assignment: key,
    status: "completed",
    repairReassignment: { sessionId: "coordinator", messageId: "message", digest },
    previousLabel: "Luna",
    originalModel: "gpt-6-luna",
    workerLabel: "Terra",
    previousSession: "old-session",
    previousHandoffId: "old",
    nextHandoffId: "new",
    pullRequest: 2330,
    worktree: action.worktree,
    localBranch: "fix-pr/2330",
    baseCommit: base,
    worktreeDigest: digest,
    reviewer: "Astra",
    branchHead: rebased,
  };
  const claim = {
    status: "consumed",
    repository: repo,
    number: 2330,
    path: action.worktree,
    head,
    baseBranch: "dev",
    baseTip: base,
    digest: "e".repeat(64),
  };
  const record = {
    scope: { kind: "prs", repository: repo, goal: "PR queue" },
    assignments: [old, current],
    transferIntents: [transfer],
    repairCheckouts: [claim],
  } as unknown as RunRecord;
  assertEquals(reassignedRepairHead(record, current), rebased);
  for (
    const bad of [
      { ...transfer, status: "verified" },
      { ...transfer, repairReassignment: undefined },
      { ...transfer, branchHead: "bad" },
      { ...transfer, nextHandoffId: "other" },
      { ...transfer, worktreeDigest: "f".repeat(64) },
      { ...transfer, baseCommit: head },
      { ...transfer, reviewer: "Luna" },
    ]
  ) {
    assertEquals(
      reassignedRepairHead({ ...record, transferIntents: [bad] } as RunRecord, current),
      undefined,
    );
  }
  assertEquals(reassignedRepairHead({ ...record, repairCheckouts: [] }, current), undefined);
  assertEquals(reassignedRepairHead({ ...record, assignments: [current] }, current), undefined);
  assertEquals(
    reassignedRepairHead(
      { ...record, scope: { kind: "urgent", repository: repo, goal: "issues" } },
      current,
    ),
    undefined,
  );
  assertEquals(
    reassignedRepairHead(record, {
      ...current,
      prAction: { ...current.prAction!, linkedIssues: ["webjamapps/web-jam-tools#12"] },
    }),
    undefined,
  );
  assertEquals(
    reassignedRepairHead(
      { ...record, transferIntents: [transfer, transfer] } as RunRecord,
      current,
    ),
    undefined,
  );
  assertEquals(
    reassignedRepairHead(record, { ...current, worker: { ...current.worker, effort: "high" } }),
    undefined,
  );
});

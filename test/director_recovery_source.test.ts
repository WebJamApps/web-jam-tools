import { assertEquals } from "@std/assert";
import { localRecoverySource } from "../src/director/recovery_source.ts";
import type { Assignment } from "../src/director/record.ts";

Deno.test("restart inspection holds unknown workers and verifies saved PR checkouts", async () => {
  const assignment: Assignment = {
    key: "WebJamApps/example#12",
    repository: "WebJamApps/example",
    number: 12,
    skill: "work-issue",
    worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high", sessionRef: "worker" },
    status: "dispatched",
    worktree: "/tmp/fixture",
    handoffs: [{
      id: "handoff",
      intendedAt: "2026-12-19T00:00:00.000Z",
      outcome: {
        status: "dispatched",
        recordedAt: "2026-12-19T00:01:00.000Z",
        reason: "observed",
        turnStatus: "finished",
      },
    }],
  };
  const unknown = localRecoverySource({}, {
    author: () => Promise.reject(new Error("unreadable")),
  });
  assertEquals(await unknown(assignment), { worker: "unknown", worktree: "unknown" });
  assignment.worktreeDigest = "d".repeat(64);
  const ordinary = localRecoverySource({}, {
    author: () => Promise.resolve("agy — Gemini 4 Hydrogen"),
    idle: () => Promise.resolve(true),
    fingerprint: () => Promise.resolve("d".repeat(64)),
  });
  assertEquals(await ordinary(assignment), { worker: "stopped", worktree: "unchanged" });
  assignment.prAction = {
    head: "a".repeat(40),
    baseBranch: "dev",
    baseTip: "b".repeat(40),
    promptDigest: "c".repeat(64),
    worktree: assignment.worktree!,
    worktreeDigest: "d".repeat(64),
    action: "review",
    reviewer: "Astra",
  };
  const inspect = localRecoverySource({}, {
    author: () => Promise.resolve("agy — Gemini 4 Hydrogen"),
    idle: () => Promise.resolve(true),
    fingerprint: () => Promise.resolve("d".repeat(64)),
  });
  assertEquals(await inspect(assignment), { worker: "stopped", worktree: "unchanged" });
  const changed = localRecoverySource({}, {
    author: () => Promise.resolve("agy — Gemini 4 Hydrogen"),
    idle: () => Promise.resolve(false),
    fingerprint: () => Promise.resolve("e".repeat(64)),
  });
  assertEquals(await changed(assignment), { worker: "running", worktree: "changed" });
});

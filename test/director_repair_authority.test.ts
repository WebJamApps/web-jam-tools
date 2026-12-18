import { assertThrows } from "@std/assert";
import {
  addHandoffIntent,
  newRunRecord,
  recordHandoffOutcome,
  setAssignmentProgress,
} from "../src/director/record.ts";
import { verifyRepairAssignment } from "../src/director/repair_authority.ts";

const now = "2026-12-18T00:00:00Z";
const identity = {
  coordinatorSession: "coordinator",
  coordinatorSkill: "director",
  workerTool: "codex" as const,
  workerSession: "worker",
};
const target = { repository: "WebJamApps/tools", pullRequest: 123, handoffId: "handoff" };

Deno.test("repair authority binds the coordinator, exact PR, handoff and verified worker", () => {
  const record = newRunRecord({
    runId: "20261218T000000Z-12345678",
    scope: { kind: "urgent", repository: target.repository, goal: "repair" },
    coordinator: { sessionId: identity.coordinatorSession, author: "Codex — GPT-6.3 Astra" },
    now,
  });
  const intended = addHandoffIntent(
    record,
    {
      repository: target.repository,
      number: 123,
      skill: "fix-pr",
      worker: { tool: "codex", model: "gpt-6.1-terra" },
    },
    target.handoffId,
    now,
  );
  const dispatched = recordHandoffOutcome(intended, "WebJamApps/tools#123", target.handoffId, {
    reportedModel: "gpt-6.1-terra",
    sessionRef: identity.workerSession,
  }, now);
  const ready = setAssignmentProgress(dispatched, "WebJamApps/tools#123", target.handoffId, {
    pullRequest: { number: 123 },
  });
  verifyRepairAssignment(ready, target, identity);
  for (
    const bad of [
      { ...identity, coordinatorSession: "other" },
      { ...identity, coordinatorSkill: "fix-pr" },
      { ...identity, workerSession: "other" },
      { ...identity, workerTool: "agy" as const },
    ]
  ) {
    assertThrows(() => verifyRepairAssignment(ready, target, bad));
  }
  for (
    const bad of [{ ...target, repository: "WebJamApps/other" }, { ...target, pullRequest: 124 }, {
      ...target,
      handoffId: "other",
    }]
  ) {
    assertThrows(() => verifyRepairAssignment(ready, bad, identity));
  }
  assertThrows(() => verifyRepairAssignment(intended, target, identity));
  assertThrows(() => verifyRepairAssignment(dispatched, target, identity));
  assertThrows(() => verifyRepairAssignment({ ...ready, status: "paused" }, target, identity));
});

/** An explicit, run-specific human decision to expand one held matching Epic. */
import { requireOwnedRun } from "./authority.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { DirectorRefusal } from "./identity.ts";
import { readHumanMessages } from "./human_messages.ts";
import { type DirectorOptions, recordApproval } from "./run.ts";
import { discoveryScopeFor } from "./urgent_selection.ts";

export async function approveUrgentEpic(
  runId: string,
  repository: string,
  number: number,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
) {
  const { identity, record } = await requireOwnedRun(runId, options);
  if (
    record.scope.kind !== "urgent" || !record.scope.selection?.label ||
    record.scope.repository.toLowerCase() !== repository.toLowerCase() ||
    !Number.isSafeInteger(number) || number < 1
  ) {
    throw new DirectorRefusal("conflict", "The target is not a filtered Urgent run's Epic");
  }
  const target = `${repository.toLowerCase()}#${number}`;
  const snapshot = await discover(discoveryScopeFor(record.scope, record.approvals));
  if (
    !snapshot.heldEpics?.some((item) =>
      `${item.ref.repo.toLowerCase()}#${item.ref.number}` === target
    )
  ) {
    throw new DirectorRefusal("conflict", "The Epic is not currently held for approval");
  }
  const message = (await readHumanMessages(identity, options)).at(-1);
  if (
    !message ||
    message.text.trim().toLowerCase() !== `expand epic ${target} for run ${runId}`.toLowerCase() ||
    message.messageId === record.coordinator.invocation!.messageId ||
    Date.parse(message.timestamp) < Date.parse(record.coordinator.invocation!.timestamp)
  ) {
    throw new DirectorRefusal(
      "conflict",
      "A direct human approval naming this Epic and run is required",
    );
  }
  return await recordApproval(runId, {
    id: `expand-epic:${message.messageId}`,
    action: "expand-urgent-epic",
    target,
    scope: "run",
    sessionId: identity.sessionId,
    recordedAt: message.timestamp,
  }, options);
}

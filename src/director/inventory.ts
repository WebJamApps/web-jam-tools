import { requireOwnedRun } from "./authority.ts";
import {
  validPatchPathSyntax,
  type WorkDestination,
  type WorkInventory,
} from "./inventory_record.ts";
import { issueDestination } from "./issue_worktree.ts";
import { localPrWorktreeSource, repairDestination } from "./pr_worktree_progress.ts";
import { activeAssignment, type Assignment, verifiedWorktreeTurn } from "./record.ts";
import { localRecoverySource } from "./recovery_source.ts";
import {
  checkInventoryOwnership,
  type DirectorOptions,
  recordWorkInventory,
  requireRecovered,
} from "./run.ts";
import { parseWorkReport, readWorkSnapshot } from "./work_inventory.ts";

export interface InventorySource {
  stopped(a: Assignment): Promise<boolean>;
  destination(a: Assignment): Promise<WorkDestination>;
}

/** Record paths as the worker reports them, even while the worker is running
 * or before its checkout/session has been observed. No file is opened. */
export async function registerPatch(
  runId: string,
  key: string,
  handoffId: string,
  path: string,
  options: DirectorOptions = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  await recordWorkInventory(record, key, { handoffId, register: path }, options);
  return { registered: true };
}

/** Record that a previously registered patch has been applied or discarded so
 * future inventories stop expecting the file on disk. */
export async function retirePatch(
  runId: string,
  key: string,
  handoffId: string,
  path: string,
  disposition: "applied" | "discarded",
  options: DirectorOptions = {},
) {
  const { record } = await requireOwnedRun(runId, options);
  await recordWorkInventory(record, key, { handoffId, retire: path, disposition }, options);
  return { retired: true, disposition };
}

/** Only a verified coordinator can register a worker's report. No worker
 * receives write access to the private run record. */
export async function inventoryWork(
  runId: string,
  key: string,
  handoffId: string,
  input: unknown,
  options: DirectorOptions = {},
  source?: InventorySource,
) {
  const { record } = await requireOwnedRun(runId, options);
  requireRecovered(record, key);
  const a = activeAssignment(record, key);
  if (
    !a || a.status !== "dispatched" || !a.worker.sessionRef || !a.worktree || !a.worktreeDigest ||
    a.skill === "pr-review" || a.handoffs.at(-1)?.id !== handoffId ||
    !a.worktreeObservedTurn || verifiedWorktreeTurn(a) !== a.worktreeObservedTurn
  ) {
    throw new Error("Inventory requires the observed worktree of the assigned worker turn");
  }
  const cwd = a.worktree, turn = a.worktreeObservedTurn;
  await checkInventoryOwnership(record, key, options);
  const report = parseWorkReport(input, cwd);
  const retired = new Set<string>();
  for (const h of a.handoffs) {
    for (const item of h.retiredPatches ?? []) retired.add(item.path);
  }
  for (const h of a.handoffs) {
    for (const path of h.registeredPatches ?? []) {
      if (retired.has(path)) continue;
      if (!validPatchPathSyntax(path, cwd)) {
        throw new Error("Registered patch path is outside the observed checkout");
      }
      if (!report.patches.includes(path)) report.patches.push(path);
    }
  }
  // An incomplete subsequent report must not silently retire earlier patches.
  for (const entry of a.inventory?.entries ?? []) {
    if (
      entry.layer === "patch" && !retired.has(entry.path) && !report.patches.includes(entry.path)
    ) {
      report.patches.push(entry.path);
    }
  }
  for (const omitted of a.inventory?.omitted ?? []) {
    if (
      omitted.layer === "patch" && !retired.has(omitted.path) &&
      !report.patches.includes(omitted.path)
    ) {
      report.patches.push(omitted.path);
    }
  }
  report.patches.sort();
  const recovery = localRecoverySource(options);
  const evidence: InventorySource = source ?? {
    stopped: async (item) => {
      const observation = await recovery(item);
      return observation.worker === "stopped" && observation.worktree === "unchanged";
    },
    destination: (item) =>
      item.skill === "fix-pr"
        ? repairDestination(record, item, localPrWorktreeSource(options))
        : issueDestination(item, options),
  };
  const inspect = async (): Promise<WorkInventory> => {
    if (!await evidence.stopped(a)) throw new Error("Worker or checkout is not stable");
    const destination = await evidence.destination(a);
    const branch = a.skill === "fix-pr" ? "fix-pr/" + a.number : destination.branch;
    const snapshot = await readWorkSnapshot(cwd, branch, destination, report);
    return { handoffId, turn, destination, ...snapshot };
  };
  const first = await inspect(), second = await inspect();
  if (JSON.stringify(first) !== JSON.stringify(second) || !await evidence.stopped(a)) {
    throw new Error("Work changed during inventory");
  }
  await recordWorkInventory(record, key, second, options);
  return second;
}

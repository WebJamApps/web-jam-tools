/** Director's own record of a repair that its coordinator pushed. */
import { join } from "@std/path";
import type { RepairPushSnapshot } from "./repair_gate.ts";
import { runPaths, type StoreOptions } from "./store.ts";

const TEXT = [
  "runId",
  "coordinatorSession",
  "assignmentKey",
  "handoffId",
  "workerSession",
  "workerAuthor",
  "repository",
  "targetBranch",
  "localCommit",
  "remoteCommit",
  "baseCommit",
] as const;
const STATUSES = ["pending", "posting", "complete"] as const;

export interface PushReceipt {
  request: string;
  /** The digest of the exact fix comment that this push was given to post. */
  commentDigest: string;
  snapshot: Pick<
    RepairPushSnapshot,
    typeof TEXT[number] | "coordinatorGeneration" | "pullRequest"
  >;
  /** `pending` until both the branch and the pull request are seen at the pushed commit. */
  status: typeof STATUSES[number];
}

export const receiptPath = (runId: string, key: string, options?: StoreOptions): string =>
  join(runPaths(runId, options).dir, `personal-push-${key}.json`);

/** Every push that this run recorded. A record that cannot be understood is an error. */
export async function pushReceipts(
  runId: string,
  options?: StoreOptions,
): Promise<PushReceipt[]> {
  const { dir } = runPaths(runId, options), found: PushReceipt[] = [];
  for await (const { name } of Deno.readDir(dir)) {
    if (!/^personal-push-.*\.json$/.test(name)) continue;
    const receipt = JSON.parse(await Deno.readTextFile(join(dir, name)));
    const snapshot = receipt?.snapshot;
    if (
      !STATUSES.includes(receipt?.status) || typeof receipt.commentDigest !== "string" ||
      !TEXT.every((field) => typeof snapshot?.[field] === "string" && snapshot[field]) ||
      !["coordinatorGeneration", "pullRequest"].every((field) =>
        Number.isSafeInteger(snapshot[field])
      )
    ) throw new Error("The push receipt is unreadable");
    found.push(receipt);
  }
  return found;
}

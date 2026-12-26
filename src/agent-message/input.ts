import { privateLock } from "./record.ts";

/** Shared by agents and both authenticated phone routes. The inode must survive release. */
export function inputLock(dir: string, { server, pane }: { server: number; pane: number }) {
  if (!Number.isSafeInteger(server) || server < 1 || !Number.isSafeInteger(pane) || pane < 0) {
    throw new Error("Invalid input target");
  }
  Deno.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = privateLock(dir + "/input-" + server + "-" + pane + ".lock");
  try {
    if (!lock.tryLockSync(true)) throw new Error("Input is busy");
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

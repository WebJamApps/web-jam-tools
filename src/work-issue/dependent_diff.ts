/** Compare the dependent worker's original patch to a refreshed isolated checkout. */
import { readGitEvidence } from "../director/progress.ts";

const sha = (value: string) => /^[0-9a-f]{40}$/.test(value);

async function git(cwd: string, args: string[]): Promise<Uint8Array> {
  try {
    return await readGitEvidence(cwd, args);
  } catch {
    throw new Error("Dependent comparison could not be verified");
  }
}

/**
 * A matching tree is insufficient: both original and refreshed child commits must descend from
 * their respective exact bases, and their nonempty patches must match byte-for-byte. A difference
 * is held for inspection, even when it might be a harmless context change.
 */
export async function sameChildChanges(
  checkout: string,
  originalBase: string,
  originalHead: string,
  currentBase: string,
  currentHead: string,
): Promise<boolean> {
  if (![originalBase, originalHead, currentBase, currentHead].every(sha)) {
    throw new Error("Dependent comparison needs full commit IDs");
  }
  await git(checkout, ["merge-base", "--is-ancestor", originalBase, originalHead]);
  await git(checkout, ["merge-base", "--is-ancestor", currentBase, currentHead]);
  const diff = (base: string, head: string) =>
    git(checkout, [
      "diff",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      base,
      head,
      "--",
    ]);
  const [original, current] = await Promise.all([
    diff(originalBase, originalHead),
    diff(currentBase, currentHead),
  ]);
  return original.length > 0 && original.length === current.length &&
    original.every((byte, index) => byte === current[index]);
}

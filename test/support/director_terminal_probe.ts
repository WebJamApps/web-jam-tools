/** Helpers for the real shared-server fixture, not production authorization. */
export async function holdsFixtureWriterLock(pid: number, path: string): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    const result = await new Deno.Command("/bin/bash", {
      args: [
        "-c",
        `
pid=$1
target=$(stat -Lc '%d:%i' -- "$2") || exit 1
for fd in /proc/"$pid"/fd/*; do
  [[ "$(stat -Lc '%d:%i' -- "$fd" 2>/dev/null)" == "$target" ]] || continue
  while read -r label index type class mode owner rest; do
    [[ "$label" == lock: && "$type" == FLOCK && "$mode" == WRITE && "$owner" == "$pid" ]] && exit 0
  done < "/proc/$pid/fdinfo/\${fd##*/}" || exit 1
done
exit 1
`,
        "fixture-lock",
        String(pid),
        path,
      ],
      stdin: "null",
      stdout: "null",
      stderr: "null",
      signal: AbortSignal.timeout(2_000),
    }).output();
    return result.success;
  } catch {
    return false;
  }
}

/** Test-only process state check; emit no procfs contents. */
export async function fixtureProcessExited(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    const result = await new Deno.Command("/bin/bash", {
      args: [
        "-c",
        `
pid=$1
[[ -d /proc/$pid ]] || exit 0
IFS= read -r stat < "/proc/$pid/stat" || exit 1
rest=\${stat##*) }
[[ "\${rest:0:2}" == "Z " ]]
`,
        "fixture-process",
        String(pid),
      ],
      stdin: "null",
      stdout: "null",
      stderr: "null",
      signal: AbortSignal.timeout(2_000),
    }).output();
    return result.success;
  } catch {
    return false;
  }
}

/** One fresh positive probe after a safe refusal and independent proof of live lock ownership. */
export async function recheckHeldPositive<
  T extends { origin?: unknown; failureReason?: string; capacityBlocked?: boolean },
>(
  probe: () => Promise<T>,
  assertHeld: (result: T) => Promise<void>,
  ownsLock: () => Promise<boolean>,
): Promise<T> {
  const first = await probe();
  const missingLock = first.failureReason ===
    "caller Codex app server does not hold the exclusive writer lock for this thread";
  const changed = first.failureReason ===
      "interactive Codex client verification changed during check" &&
    first.capacityBlocked === true;
  if (first.origin || !(missingLock || changed)) return first;
  await assertHeld(first);
  return await ownsLock() ? await probe() : first;
}

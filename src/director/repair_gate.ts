/** Exact immutable evidence checked before and after an interactive Director force push. */
export interface RepairPushSnapshot {
  runId: string;
  coordinatorSession: string;
  coordinatorGeneration: number;
  coordinatorSince: string;
  assignmentKey: string;
  handoffId: string;
  workerTool: string;
  workerSession: string;
  workerModel: string;
  workerAuthor: string;
  repository: string;
  pullRequest: number;
  title: string;
  localBranch: string;
  targetBranch: string;
  localCommit: string;
  remoteCommit: string;
  baseCommit: string;
  historyRewritten: boolean;
  checkSummary: string;
  /**
   * When a prepared-repair force-push question was recorded for this attempt, the push must
   * match that exact recorded reply's session, message ID and timestamp.
   */
  recordedAnswer?: { sessionId: string; messageId: string; timestamp: string };
}

export interface PreparedRepair {
  localCommit: string;
  remoteCommit: string;
  baseCommit: string;
}

export interface RepairPushGateDeps {
  snapshot: () => Promise<RepairPushSnapshot>;
  /** Read a direct human imperative from the verified coordinator's current session. */
  humanRequest: () => Promise<{ sessionId: string; messageId: string; timestamp: string }>;
  consume: (event: { sessionId: string; messageId: string; timestamp: string }) => Promise<void>;
  isTerminal: () => boolean;
  confirm: (message: string) => boolean;
  push: (args: string[]) => Promise<number>;
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function hasUnsafeControls(text: string, allowLines: boolean): boolean {
  return [...text].some((character) => {
    const code = character.charCodeAt(0);
    return code === 127 || (code < 32 && !(allowLines && (code === 9 || code === 10)));
  });
}
function validateSnapshot(snapshot: RepairPushSnapshot, prepared: PreparedRepair): void {
  if (
    ![
      snapshot.localCommit,
      snapshot.remoteCommit,
      snapshot.baseCommit,
      prepared.localCommit,
      prepared.remoteCommit,
      prepared.baseCommit,
    ].every((id) => OID.test(id))
  ) {
    throw new Error("A commit identifier is missing or invalid");
  }
  if (
    snapshot.localCommit !== prepared.localCommit ||
    snapshot.remoteCommit !== prepared.remoteCommit ||
    snapshot.baseCommit !== prepared.baseCommit
  ) throw new Error("The prepared local, remote or base commit changed");
  if (
    !snapshot.title.trim() || !snapshot.checkSummary.trim() ||
    hasUnsafeControls(snapshot.title, false) || hasUnsafeControls(snapshot.checkSummary, true)
  ) {
    throw new Error("The PR title or check results cannot be safely displayed");
  }
}

/** Caller must hold the run lock and independently verify every snapshot field. */
export async function guardedDirectorPush(
  prepared: PreparedRepair,
  forceWithLease: boolean,
  deps: RepairPushGateDeps,
): Promise<number> {
  const before = await deps.snapshot();
  validateSnapshot(before, prepared);
  if (forceWithLease !== before.historyRewritten) {
    throw new Error(
      before.historyRewritten
        ? "The prepared update requires a force push"
        : "The prepared update does not require a force push",
    );
  }
  let request: { sessionId: string; messageId: string; timestamp: string } | undefined;
  if (forceWithLease) {
    request = await deps.humanRequest();
    if (request.sessionId !== before.coordinatorSession) {
      throw new Error("The human request belongs to another session");
    }
    if (
      !Number.isFinite(Date.parse(request.timestamp)) ||
      !Number.isFinite(Date.parse(before.coordinatorSince)) ||
      Date.parse(request.timestamp) < Date.parse(before.coordinatorSince)
    ) {
      throw new Error("The human request predates the current coordinator");
    }
    if (
      before.recordedAnswer && (
        request.sessionId !== before.recordedAnswer.sessionId ||
        request.messageId !== before.recordedAnswer.messageId ||
        request.timestamp !== before.recordedAnswer.timestamp
      )
    ) {
      throw new Error(
        "The human request does not match the recorded answer for this repair attempt",
      );
    }
    if (!deps.isTerminal()) throw new Error("Force push requires a direct interactive terminal");
    const question =
      `The prepared update rewrites the branch history, so it requires a force push.\nForce push ${before.repository} PR ${before.pullRequest}, "${before.title}", branch ${before.targetBranch}?\n` +
      `Local commit: ${before.localCommit}\nExpected remote commit: ${before.remoteCommit}\nBase commit: ${before.baseCommit}\n` +
      `Recorded local checks:\n${before.checkSummary}\nAuthorize this force push?`;
    if (!deps.confirm(question)) throw new Error("The force push was not personally confirmed");
  }
  const after = await deps.snapshot();
  validateSnapshot(after, prepared);
  if (JSON.stringify(after) !== JSON.stringify(before)) {
    throw new Error("The repair evidence changed; recheck and request fresh approval");
  }
  if (request) {
    const current = await deps.humanRequest();
    if (JSON.stringify(current) !== JSON.stringify(request)) {
      throw new Error("The human request changed; recheck and request fresh approval");
    }
    await deps.consume(request);
  }
  const destination = `refs/heads/${after.targetBranch}`;
  const args = ["push", "origin"];
  if (forceWithLease) args.push(`--force-with-lease=${destination}:${after.remoteCommit}`);
  args.push(`${after.localCommit}:${destination}`);
  return await deps.push(args);
}

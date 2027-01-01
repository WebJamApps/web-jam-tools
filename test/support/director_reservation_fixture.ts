/** Another Director's saved run in each reservation state, shared by every reader's test. */
import {
  addHandoffIntent,
  type AllowanceReservation,
  attemptReservation,
  beginContinuation,
  newRunRecord,
  observeContinuation,
  recordHandoffOutcome,
  releaseAllowanceShares,
  type ReservationAllowance,
  reservationRoles,
  type RunRecord,
  type WorkerRef,
} from "../../src/director/record.ts";
import type { ReservedAllowances } from "../../src/director/terminal_capacity.ts";
import { ASTRA_AUTHOR, EPIC_SCOPE, SESSION_B } from "./director_fixture.ts";

export const OTHER_RUN = "20261220T090000Z-0123abcd";
const REPO = EPIC_SCOPE.repository;
export const OTHER_KEY = `${REPO}#9001`;
const AT = "2026-12-20T09:00:00.000Z";
export const RELEASED = "2026-12-20T09:10:00.000Z";
/** After {@link RELEASED}: anything recorded here is newer than the release decision. */
export const AFTER = "2026-12-20T09:20:00.000Z";
export const NEON: WorkerRef = { tool: "agy", model: "gemini-4-neon-high", effort: "high" };
export const TERRA: WorkerRef = { tool: "codex", model: "gpt-6.1-terra", effort: "high" };

export const reservation = (
  minimums: AllowanceReservation["minimums"],
  allowances = Object.keys(minimums ?? {}) as ReservationAllowance[],
): AllowanceReservation => ({ allowances, minimums, reservedAt: AT });

/** An unknown launch result: the attempt stays held and nothing shows whether it can still spend. */
export function heldRun(
  saved: AllowanceReservation | undefined,
  worker = NEON,
  skill: "work-issue" | "pr-review" = "work-issue",
): RunRecord {
  const run = newRunRecord({
    runId: OTHER_RUN,
    scope: { ...EPIC_SCOPE, epic: 9000 },
    coordinator: { sessionId: SESSION_B, author: ASTRA_AUTHOR },
    now: AT,
  });
  const intended = addHandoffIntent(
    run,
    {
      repository: REPO,
      number: 9001,
      skill,
      worker,
      ...(saved ? { allowanceReservation: saved } : {}),
    },
    "handoff-1",
    AT,
  );
  return recordHandoffOutcome(intended, OTHER_KEY, "handoff-1", { exitCode: 1 }, AT);
}

/** The original turn's verified end. */
export const endOriginal = (run: RunRecord, at = AT): RunRecord =>
  recordHandoffOutcome(run, OTHER_KEY, "handoff-1", {
    reportedModel: run.assignments[0].worker.model,
    sessionRef: "conversation-1",
    turnStatus: "finished",
  }, at);

export const proceed = (
  run: RunRecord,
  id: string,
  saved: AllowanceReservation | undefined,
  at = AT,
): RunRecord =>
  beginContinuation(run, OTHER_KEY, id, at, saved ? { allowanceReservation: saved } : undefined);

/** The original turn finished and a follow-up in the same conversation may be running. */
export const continuedRun = (
  original: AllowanceReservation,
  continuation: AllowanceReservation | undefined,
  worker = NEON,
): RunRecord => {
  // This fixture represents the older whole-reservation release, including its reviewer.
  const ended = endOriginal(heldRun(original, worker));
  ended.assignments[0].handoffs[0].allowanceReservation!.releasedAt = AT;
  return proceed(ended, "continuation-1", continuation);
};

/** The first follow-up released its worker share and never started; a second one is pending. */
export function replacedContinuation(): RunRecord {
  const refused = observeContinuation(
    release(
      continuedRun(both(), reservation({ "agy-gemini": 0.1, codex: 0.12 })),
      ["agy-gemini"],
      "continuation",
    ),
    OTHER_KEY,
    "continuation-1",
    { notStarted: true },
    true,
    undefined,
    AFTER,
  );
  return proceed(refused, "continuation-2", followUp(), AFTER);
}

/** Release the named allowances through the real record operation. */
export function release(
  record: RunRecord,
  allowances: ReservationAllowance[],
  attempt: "original" | "continuation" = "original",
): RunRecord {
  const assignment = record.assignments[0];
  const saved = attemptReservation(assignment, attempt);
  return releaseAllowanceShares(record, {
    runId: record.runId,
    coordinatorSessionId: record.coordinator.sessionId,
    coordinatorGeneration: record.coordinator.generation,
    key: assignment.key,
    handoffId: "handoff-1",
    ...(attempt === "continuation" ? { continuationId: "continuation-1" } : {}),
    worker: assignment.worker,
    shares: allowances.map((allowance) => ({
      allowance,
      roles: reservationRoles(record, assignment, "handoff-1", saved, allowance),
      ...(saved.minimums?.[allowance] !== undefined ? { amount: saved.minimums[allowance] } : {}),
    })),
    basis: "operator-accepted",
    reason: "The launch never produced a worker",
    evidence: "preview:fixture",
    authorization: "approval:fixture",
  }, RELEASED);
}

/** A live original beside a released follow-up, which only an interrupted save can leave. */
function releasedContinuation(): RunRecord {
  const run = release(
    continuedRun(
      reservation({ "agy-gemini": 0.15, codex: 0.12 }),
      reservation({ "agy-gemini": 0.1, codex: 0.05 }),
    ),
    ["agy-gemini", "codex"],
    "continuation",
  );
  const handoff = run.assignments[0].handoffs[0];
  delete handoff.outcome!.turnStatus;
  delete handoff.allowanceReservation!.releasedAt;
  return run;
}

type Totals = Partial<Record<ReservationAllowance, number>>;

export interface ReservationCase {
  name: string;
  run: () => RunRecord;
  counts: Totals;
  minimums: Totals;
  unsized: Totals;
}

const both = () => reservation({ "agy-gemini": 0.15, codex: 0.12 });
const followUp = () => reservation({ "agy-gemini": 0.1, codex: 0.05 });

export const RESERVATION_CASES: ReservationCase[] = [
  {
    name: "an unresolved attempt",
    run: () => heldRun(both()),
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { "agy-gemini": 0.15, codex: 0.12 },
    unsized: {},
  },
  {
    name: "a fully released record",
    run: () => release(heldRun(both()), ["agy-gemini", "codex"]),
    counts: {},
    minimums: {},
    unsized: {},
  },
  {
    name: "a released worker with its reviewer still pending",
    run: () => release(heldRun(both()), ["agy-gemini"]),
    counts: { codex: 1 },
    minimums: { codex: 0.12 },
    unsized: {},
  },
  {
    name: "a released original with a live continuation",
    run: () => continuedRun(both(), reservation({ "agy-gemini": 0.1, codex: 0.05 })),
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { "agy-gemini": 0.1, codex: 0.05 },
    unsized: {},
  },
  {
    name: "a live original with a released continuation",
    run: releasedContinuation,
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { "agy-gemini": 0.15, codex: 0.12 },
    unsized: {},
  },
  {
    name: "a pending review that a smaller continuation estimate follows",
    run: () =>
      proceed(
        endOriginal(release(heldRun(both()), ["agy-gemini"]), AFTER),
        "continuation-1",
        followUp(),
        AFTER,
      ),
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { "agy-gemini": 0.1, codex: 0.12 },
    unsized: {},
  },
  {
    name: "a pending review of unknown cost that a continuation follows",
    run: () =>
      proceed(
        endOriginal(release(heldRun(undefined), ["agy-gemini"]), AFTER),
        "continuation-1",
        followUp(),
        AFTER,
      ),
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { "agy-gemini": 0.1 },
    unsized: { codex: 1 },
  },
  {
    name: "a pending review from a continuation that was replaced",
    run: replacedContinuation,
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { "agy-gemini": 0.1, codex: 0.12 },
    unsized: {},
  },
  {
    name: "a released original that later reports a session without its model",
    run: () =>
      recordHandoffOutcome(
        release(heldRun(both()), ["agy-gemini"]),
        OTHER_KEY,
        "handoff-1",
        { sessionRef: "conversation-1", turnStatus: "finished" },
        AFTER,
      ),
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { "agy-gemini": 0.15, codex: 0.12 },
    unsized: {},
  },
  {
    name: "a released continuation that may have started after all",
    run: () =>
      observeContinuation(
        release(continuedRun(both(), followUp()), ["agy-gemini"], "continuation"),
        OTHER_KEY,
        "continuation-1",
        { exitCode: 1 },
        false,
        undefined,
        AFTER,
      ),
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { "agy-gemini": 0.1, codex: 0.05 },
    unsized: {},
  },
  {
    name: "an older record with only a Codex share",
    run: () => heldRun(undefined, TERRA, "pr-review"),
    counts: { codex: 1 },
    minimums: {},
    unsized: { codex: 1 },
  },
  {
    name: "an older record whose worker share was released",
    run: () => release(heldRun(undefined), ["agy-gemini"]),
    counts: { codex: 1 },
    minimums: {},
    unsized: { codex: 1 },
  },
  {
    name: "a missing estimate",
    run: () => heldRun(reservation({ codex: 0.12 }, ["agy-gemini", "codex"])),
    counts: { "agy-gemini": 1, codex: 1 },
    minimums: { codex: 0.12 },
    unsized: { "agy-gemini": 1 },
  },
  {
    name: "a reviewer cost that shares the worker's allowance",
    run: () => heldRun(reservation({ codex: 0.27 }), TERRA),
    counts: { codex: 1 },
    minimums: { codex: 0.27 },
    unsized: {},
  },
];

/** Every allowance, so an unexpected commitment on another one is also caught. */
export function expectedTotals(item: ReservationCase): ReservedAllowances {
  const all = (values: Totals) => ({
    codex: 0,
    "claude-code": 0,
    "agy-gemini": 0,
    "agy-claude-gpt": 0,
    ...values,
  });
  return { counts: all(item.counts), minimums: all(item.minimums), unsized: all(item.unsized) };
}

/** What a 10% request should get from a balance of exactly the reserved total plus `spare`. */
export const REQUEST = 0.1;
export function balance(
  item: ReservationCase,
  allowance: ReservationAllowance,
  spare: number,
): number {
  return Number(((item.minimums[allowance] ?? 0) + spare).toFixed(6));
}
export const sized = (item: ReservationCase, allowance: ReservationAllowance): boolean =>
  !item.unsized[allowance];

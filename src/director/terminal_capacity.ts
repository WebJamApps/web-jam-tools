/**
 * Single authoritative per-terminal live-job limit, terminal origin verification,
 * per-conversation Antigravity liveness, and cross-run allowance reservation accounting
 * ("Counting live work in a terminal", "When another Director owns the work", and
 * "Two Directors using Neon" in `astra-epic-urgent-issues-design.md`).
 */
import { type NativeListing, readNativeListing } from "./native_capacity.ts";
import { nativeTaskName } from "./native_handoff.ts";
import { readClaudeCapacity } from "./claude_capacity.ts";
import { readCodexBalances } from "./codex_capacity.ts";
import { readAgyBalances } from "./quota.ts";
import { DirectorRefusal } from "./identity.ts";
import {
  activeAssignment,
  type AllowanceReservation,
  type Assignment,
  assignmentAllowances,
  attemptReservation,
  isActive,
  reservationReleased,
  reservationRoles,
  type RunRecord,
  type TerminalOrigin,
  type WorkerTool,
} from "./record.ts";
import type { PlanChoice } from "./plan.ts";
import type { DirectorOptions } from "./run.ts";

/** Maximum simultaneous live background jobs Director may run in one terminal. */
export const DIRECTOR_TERMINAL_LIMIT = 3;

export type { AllowanceReservation, TerminalOrigin };

export type DirectorAllowance = NonNullable<Assignment["allowance"]>;

export interface TmuxPaneInfo {
  socketPath: string;
  serverPid: number;
  paneId: string;
  paneTty: string;
  panePid?: number;
}

export interface AgyProcessInfo {
  pid: number;
  cwd?: string;
  conversationId?: string;
}

export interface ExternalLocalJob {
  id: string;
  tool?: WorkerTool | "helper";
  sessionRef?: string;
  handoffId?: string;
  continuationId?: string;
  nativePath?: string;
  worktree?: string;
  terminalOrigin?: TerminalOrigin;
}

/** Read only headless print-mode local agent processes; never return their prompts. */
export async function readExternalLocalJobs(
  origin: TerminalOrigin | undefined,
  options: DirectorOptions = {},
): Promise<ExternalLocalJob[]> {
  if (options.readExternalJobs) return await options.readExternalJobs(origin);
  const script = `for dir in /proc/[0-9]*; do
  pid=\${dir##*/}; [ -r "$dir/cmdline" ] || continue
  tool=; print=0; next=; session=; index=0
  while IFS= read -r -d '' arg; do
    index=$((index+1))
    if [ "$index" -le 2 ]; then
      case "\${arg##*/}" in agy) tool=agy;; claude) tool=claude-code;; esac
    fi
    if [ "$next" = session ]; then
      [[ "$arg" =~ ^[A-Za-z0-9_-]{1,128}$ ]] && session="$arg"
      next=; continue
    fi
    if [ "$next" = prompt ]; then next=; continue; fi
    case "$arg" in -p|--print) print=1; next=prompt;; --conversation|--resume) next=session;; esac
  done < "$dir/cmdline"
  [ -n "$tool" ] && [ "$print" = 1 ] || continue
  cwd=$(readlink -f "$dir/cwd" 2>/dev/null) || cwd=
  ancestor=$pid; tty=; count=0
  while [ "$ancestor" -gt 1 ] && [ "$count" -lt 65 ]; do
    path=$(readlink -f "/proc/$ancestor/fd/0" 2>/dev/null) || path=
    if [[ "$path" =~ ^/dev/(pts/[0-9]+|tty[A-Za-z0-9_.-]+)$ ]]; then tty=$path; break; fi
    parent=
    while IFS= read -r line; do case "$line" in PPid:*) parent=\${line#PPid:};; esac; done < "/proc/$ancestor/status" 2>/dev/null || break
    [[ "$parent" =~ ^[[:space:]]*[0-9]+$ ]] || break
    ancestor=$((parent)); count=$((count+1))
  done
  printf '%s\\t%s\\t%s\\t%s\\t%s\\n' "$pid" "$tool" "$session" "$tty" "$cwd"
done`;
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", script],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success) throw new Error("External worker activity cannot be verified");
  return new TextDecoder().decode(result.stdout).split("\n").filter(Boolean).map((line) => {
    const [pid, tool, sessionRef, tty, worktree] = line.split("\t");
    if (!/^\d+$/.test(pid) || (tool !== "agy" && tool !== "claude-code")) {
      throw new Error("External worker activity is malformed");
    }
    const terminalOrigin = tty && TTY_PATH_RE.test(tty)
      ? origin?.tty === tty ? origin : { kind: "tty" as const, id: `tty:${tty}`, tty }
      : undefined;
    return {
      id: `pid:${pid}`,
      tool,
      ...(sessionRef ? { sessionRef } : {}),
      ...(terminalOrigin ? { terminalOrigin } : {}),
      ...(worktree?.startsWith("/") ? { worktree } : {}),
    };
  });
}

export interface CountedLiveJob {
  id: string;
  source: "handoff" | "native" | "external";
  kind: "running" | "pending-launch" | "uncertain" | "unattributed-origin";
  runId?: string;
  assignmentKey?: string;
  summary: string;
}

export interface TerminalCapacityReport {
  limit: number;
  origin?: TerminalOrigin;
  occupied: number;
  remaining: number;
  jobs: CountedLiveJob[];
  elsewhereCount: number;
  finishedClaimCount: number;
  waitReason?: string;
}

const TTY_PATH_RE = /^\/dev\/(?:pts\/[0-9]+|tty[A-Za-z0-9_.-]+)$/;
const TMUX_PANE_RE = /^%[0-9]+$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function parseTmuxEnv(raw: string): { socketPath: string; serverPid: number } | undefined {
  const parts = raw.split(",");
  if (parts.length < 3) return undefined;
  const socketPath = parts[0];
  const serverPid = Number(parts[1]);
  if (!socketPath.startsWith("/") || !Number.isSafeInteger(serverPid) || serverPid <= 0) {
    return undefined;
  }
  return { socketPath, serverPid };
}

async function defaultReadTmuxPane(
  tmux: string,
  pane: string,
  env: (name: string) => string | undefined,
): Promise<TmuxPaneInfo | undefined> {
  const safeEnv: Record<string, string> = { TMUX: tmux, TMUX_PANE: pane };
  for (const name of ["HOME", "PATH", "USER", "TMPDIR"]) {
    const value = env(name);
    if (value !== undefined) safeEnv[name] = value;
  }
  try {
    const result = await new Deno.Command("tmux", {
      args: [
        "display-message",
        "-p",
        "-t",
        pane,
        "#{socket_path}\t#{pid}\t#{pane_id}\t#{pane_tty}\t#{pane_pid}",
      ],
      clearEnv: true,
      env: safeEnv,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!result.success) return undefined;
    const fields = new TextDecoder().decode(result.stdout).trim().split("\t");
    if (fields.length < 4) return undefined;
    const serverPid = Number(fields[1]);
    const panePid = fields[4] !== undefined && /^\d+$/.test(fields[4])
      ? Number(fields[4])
      : undefined;
    if (
      !fields[0].startsWith("/") || !Number.isSafeInteger(serverPid) || serverPid <= 0 ||
      !TMUX_PANE_RE.test(fields[2]) || !TTY_PATH_RE.test(fields[3])
    ) {
      return undefined;
    }
    return {
      socketPath: fields[0],
      serverPid,
      paneId: fields[2],
      paneTty: fields[3],
      ...(panePid !== undefined && Number.isSafeInteger(panePid) && panePid > 0 ? { panePid } : {}),
    };
  } catch {
    return undefined;
  }
}

async function defaultReadCallerPids(): Promise<number[] | undefined> {
  const script = `pid=$PPID; count=0
while (( pid > 1 )); do
  (( count += 1 )); (( count <= 65 )) || exit 1
  parent=
  while IFS= read -r line; do
    case "$line" in PPid:*) parent=\${line#PPid:};; esac
  done < "/proc/$pid/status" || exit 1
  [[ "$parent" =~ ^[[:space:]]*[0-9]+[[:space:]]*$ ]] || exit 1
  printf '%s\\n' "$pid"
  pid=$((parent))
done`;
  try {
    const result = await new Deno.Command("/bin/bash", {
      args: ["-c", script],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!result.success) return undefined;
    return new TextDecoder().decode(result.stdout).trim().split("\n").filter(Boolean).map(Number)
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  } catch {
    return undefined;
  }
}

async function readCodexAncestorTty(): Promise<string | undefined> {
  const script = `pid=$PPID; count=0
while (( pid > 1 )); do
  (( count += 1 )); (( count <= 65 )) || exit 1
  name=; parent=
  while IFS= read -r line; do
    case "$line" in Name:*) name=\${line#Name:};; PPid:*) parent=\${line#PPid:};; esac
  done < "/proc/$pid/status" || exit 1
  name=\${name#"${"${name%%[![:space:]]*}"}"}
  if [ "$name" = "codex" ]; then
    tty_path=$(readlink -f "/proc/$pid/fd/0" 2>/dev/null || true)
    if [[ "$tty_path" =~ ^/dev/(pts/[0-9]+|tty[A-Za-z0-9_.-]+)$ ]]; then
      printf '%s\\n' "$tty_path"
      exit 0
    fi
  fi
  pid=$((parent))
done
exit 1`;
  try {
    const result = await new Deno.Command("/bin/bash", {
      args: ["-c", script],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!result.success) return undefined;
    const tty = new TextDecoder().decode(result.stdout).trim();
    return TTY_PATH_RE.test(tty) ? tty : undefined;
  } catch {
    return undefined;
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await Deno.realPath(path);
  } catch {
    return path;
  }
}

function validOrigin(origin: TerminalOrigin | undefined): TerminalOrigin | undefined {
  if (!origin || typeof origin !== "object") return undefined;
  if (!["tmux", "tty", "session"].includes(origin.kind)) return undefined;
  if (typeof origin.id !== "string" || !origin.id.trim() || /[\r\n\0]/.test(origin.id)) {
    return undefined;
  }
  if (origin.kind === "tmux") {
    if (
      !origin.tmuxSocket?.startsWith("/") ||
      !Number.isSafeInteger(origin.tmuxServerPid) || (origin.tmuxServerPid ?? 0) <= 0 ||
      !origin.tmuxPane || !TMUX_PANE_RE.test(origin.tmuxPane)
    ) return undefined;
  }
  return origin;
}

/**
 * Identify and verify the originating terminal for the current coordinator invocation.
 * In tmux, verifies server socket, server pid, and pane against the live tmux server (and
 * caller ancestry in production). Outside tmux, uses the verified local tty or terminal session.
 * A tab title, tab number, or run ID alone never identifies a terminal.
 */
export async function resolveTerminalOrigin(
  options: DirectorOptions = {},
): Promise<TerminalOrigin | undefined> {
  if (options.readTerminalOrigin) {
    return validOrigin(await options.readTerminalOrigin());
  }
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const tmux = env("TMUX");
  const pane = env("TMUX_PANE");
  if (tmux || pane) {
    if (!tmux || !pane || !TMUX_PANE_RE.test(pane)) return undefined;
    const parsed = parseTmuxEnv(tmux);
    if (!parsed) return undefined;
    const info = await (options.readTmuxPane
      ? options.readTmuxPane(tmux, pane)
      : defaultReadTmuxPane(tmux, pane, env));
    if (!info) {
      return undefined;
    }
    const [expectedSocket, observedSocket] = await Promise.all([
      canonicalPath(parsed.socketPath),
      canonicalPath(info.socketPath),
    ]);
    if (
      expectedSocket !== observedSocket || info.serverPid !== parsed.serverPid ||
      info.paneId !== pane || !TTY_PATH_RE.test(info.paneTty)
    ) {
      return undefined;
    }
    if (options.readCallerPids) {
      const pids = await options.readCallerPids();
      if (
        !pids ||
        !info.panePid || !pids.includes(info.panePid)
      ) {
        return undefined;
      }
    } else if (!options.readCallerAncestry && !options.readTmuxPane) {
      const pids = await defaultReadCallerPids();
      if (
        !pids ||
        !info.panePid || !pids.includes(info.panePid)
      ) {
        return undefined;
      }
    }
    return {
      kind: "tmux",
      id: `tmux:${observedSocket}:${info.serverPid}:${info.paneId}`,
      tmuxSocket: observedSocket,
      tmuxServerPid: info.serverPid,
      tmuxPane: info.paneId,
      tty: info.paneTty,
    };
  }
  const tty = env("TTY");
  if (tty && TTY_PATH_RE.test(tty.trim())) {
    const clean = tty.trim();
    return { kind: "tty", id: `tty:${clean}`, tty: clean };
  }
  const termSession = env("TERM_SESSION_ID");
  if (termSession && termSession.trim() && !/[\r\n\0]/.test(termSession)) {
    const clean = termSession.trim();
    return { kind: "session", id: `session:${clean}` };
  }
  if (!options.env && !options.readCallerAncestry) {
    const detected = await readCodexAncestorTty();
    if (detected) return { kind: "tty", id: `tty:${detected}`, tty: detected };
  }
  return undefined;
}

export function sameTerminalOrigin(
  a: TerminalOrigin | undefined,
  b: TerminalOrigin | undefined,
): boolean | "unknown" {
  if (!a || !b) return "unknown";
  return a.id === b.id;
}

/** Direct coordinator reviews happen inside Astra's own session and take 0 background places. */
export function isDirectCoordinatorReview(run: RunRecord, assignment: Assignment): boolean {
  if (assignment.skill !== "pr-review" || assignment.worker.tool !== "codex") return false;
  if (assignment.prAction?.directReview === true) return true;
  const session = assignment.worker.sessionRef ?? assignment.handoffs.at(-1)?.outcome?.sessionRef;
  return !!session && session === run.coordinator.sessionId;
}

/** Return the verified terminal turn status of a dispatched assignment, or undefined if still live/uncertain. */
export function latestVerifiedTurnStatus(
  assignment: Assignment,
): "finished" | "blocked" | "failed" | undefined {
  if (assignment.status !== "dispatched") return undefined;
  if (assignment.continuation) {
    const outcome = assignment.continuation.outcome;
    if (outcome?.status !== "observed") return undefined;
    if (outcome.attempted) return outcome.turnStatus;
    return assignment.handoffs.at(-1)?.outcome?.turnStatus;
  }
  return assignment.handoffs.at(-1)?.outcome?.turnStatus;
}

/** Terminal origin where the current handoff or active continuation is running. */
export function assignmentOrigin(assignment: Assignment): TerminalOrigin | undefined {
  if (assignment.continuation && !assignment.continuation.outcome) {
    return assignment.continuation.terminalOrigin ?? assignment.handoffs.at(-1)?.terminalOrigin;
  }
  return assignment.handoffs.at(-1)?.terminalOrigin;
}

/** Read running `agy` processes with only their PID, canonical CWD, and `--conversation` token. */
async function defaultReadAgyProcesses(): Promise<AgyProcessInfo[]> {
  const script = `pids=$(pgrep -x agy 2>/dev/null)
status=$?
if [ "$status" -eq 1 ]; then
  exit 0
fi
if [ "$status" -ne 0 ]; then
  exit 2
fi
if [ -z "\${pids//[[:space:]]/}" ]; then
  exit 2
fi
for pid in $pids; do
  [ -d "/proc/$pid" ] || continue
  cwd=$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)
  conv=
  if [ -r "/proc/$pid/cmdline" ]; then
    expect=0
    while IFS= read -r -d '' arg; do
      if [ "$expect" -eq 1 ]; then
        if [[ "$arg" =~ ^[A-Za-z0-9_-]{1,128}$ ]]; then
          conv="$arg"
        fi
        break
      fi
      if [ "$arg" = "--conversation" ]; then
        expect=1
      fi
    done < "/proc/$pid/cmdline"
  fi
  printf '%s\\t%s\\t%s\\n' "$pid" "$cwd" "$conv"
done`;
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", script],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success) {
    throw new Error("Cannot check Antigravity process state");
  }
  const text = new TextDecoder().decode(result.stdout);
  const processes: AgyProcessInfo[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const [pidText, cwd, conv] = line.split("\t");
    const pid = Number(pidText);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    processes.push({
      pid,
      ...(cwd && cwd.startsWith("/") ? { cwd } : {}),
      ...(conv && SESSION_ID_RE.test(conv) ? { conversationId: conv } : {}),
    });
  }
  return processes;
}

export async function readAgyProcesses(
  options: DirectorOptions = {},
): Promise<AgyProcessInfo[]> {
  return await (options.readAgyProcesses ?? defaultReadAgyProcesses)();
}

/**
 * Verify that one specific Antigravity worker (by conversation ID and isolated checkout) is idle.
 * Another Neon conversation or an unrelated idle `agy` process in a different checkout never
 * blocks this worker; an ambiguous process whose checkout/conversation cannot be read fails closed.
 */
export async function agyWorkerIdle(
  session: string,
  worktree: string | undefined,
  options: DirectorOptions = {},
): Promise<boolean> {
  if (!SESSION_ID_RE.test(session)) {
    throw new Error("Invalid Antigravity conversation id");
  }
  const processes = await readAgyProcesses(options);
  if (processes.length === 0) return true;
  const expectedCwd = worktree ? await canonicalPath(worktree) : undefined;
  for (const proc of processes) {
    if (proc.conversationId === session) return false;
    if (expectedCwd && proc.cwd) {
      if (await canonicalPath(proc.cwd) === expectedCwd) return false;
      continue;
    }
    if (!proc.cwd && !proc.conversationId) {
      throw new Error("Antigravity process ownership is ambiguous");
    }
    if (!expectedCwd && !proc.conversationId) {
      throw new Error("Antigravity process could belong to this worker without a saved checkout");
    }
  }
  return true;
}

/**
 * Verify that no Antigravity process is currently running inside `worktree` (or for `session`).
 * Unrelated `agy` processes in other checkouts are permitted.
 */
export async function agyCheckoutIdle(
  worktree: string,
  session: string | undefined,
  options: DirectorOptions = {},
): Promise<boolean> {
  const processes = await readAgyProcesses(options);
  if (processes.length === 0) return true;
  const expectedCwd = await canonicalPath(worktree);
  for (const proc of processes) {
    if (session && proc.conversationId === session) return false;
    if (proc.cwd) {
      if (await canonicalPath(proc.cwd) === expectedCwd) return false;
      continue;
    }
    if (!proc.conversationId) {
      throw new Error("Antigravity process ownership is ambiguous");
    }
  }
  return true;
}

/**
 * Read the coordinator's native listing for launch/capacity checks.
 * Always fails closed on stale, filtered, malformed, or post-mutation listings.
 * In production (no mocked caller ancestry) or when `requireFreshNativeListing` is true,
 * also fails closed when no `list_agents` call is present in the session.
 */
export async function readCoordinatorNativeListing(
  sessionId: string,
  options: DirectorOptions = {},
): Promise<NativeListing> {
  if (options.readNativeListing) {
    return await options.readNativeListing(sessionId, options);
  }
  try {
    return await readNativeListing(sessionId, options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      !options.requireFreshNativeListing &&
      options.readCallerAncestry !== undefined &&
      message === "A fresh native agent listing is required"
    ) {
      return {};
    }
    throw error;
  }
}

/** Convert a legacy string[] native worker list into a NativeListing where each entry is "running". */
export function nativeWorkersToListing(workers: readonly string[]): NativeListing {
  const listing: NativeListing = { "/root": "running" };
  for (const name of workers) {
    if (name !== "/root") listing[name] = "running";
  }
  return listing;
}

function summarizeWaitReason(jobs: CountedLiveJob[]): string | undefined {
  if (!jobs.length) return undefined;
  const counts = {
    running: 0,
    pending: 0,
    uncertain: 0,
    unattributed: 0,
  };
  for (const job of jobs) {
    if (job.kind === "running") counts.running++;
    else if (job.kind === "pending-launch") counts.pending++;
    else if (job.kind === "uncertain") counts.uncertain++;
    else counts.unattributed++;
  }
  const parts: string[] = [];
  if (counts.running) {
    parts.push(`${counts.running} live local ${counts.running === 1 ? "job" : "jobs"}`);
  }
  if (counts.pending) {
    parts.push(`${counts.pending} pending ${counts.pending === 1 ? "launch" : "launches"}`);
  }
  if (counts.uncertain) {
    parts.push(`${counts.uncertain} uncertain ${counts.uncertain === 1 ? "launch" : "launches"}`);
  }
  if (counts.unattributed) {
    parts.push(
      `${counts.unattributed} unattributed ${
        counts.unattributed === 1 ? "record" : "records"
      } without origin`,
    );
  }
  return parts.length ? `Blocked by ${parts.join(", ")} in this terminal` : undefined;
}

export interface CountTerminalJobsInput {
  currentTerminal?: TerminalOrigin;
  coordinatorSessionId: string;
  runs: RunRecord[];
  nativeListing: NativeListing;
  externalJobs?: ExternalLocalJob[];
  /** Optional budget override (e.g. a lower saved plan budget); capped at DIRECTOR_TERMINAL_LIMIT. */
  budget?: number;
  /** Exclude the caller's own already-intended reservation during post-claim verification. */
  exclude?: ReservationExclusion;
}

/**
 * Count live background jobs occupying places in the current terminal across all runs,
 * the coordinator's unfiltered native worker listing, and any external local jobs.
 *
 * Guarantees:
 * - Each job is matched to its handoff and counted at most once even when multiple sources report it.
 * - Direct coordinator reviews take 0 background places.
 * - Assignments with verified finished turns release their place while preserving ownership claims.
 * - Idle native workers whose recorded Director turn is verified finished release their place.
 * - Known live jobs in another terminal do not fill this terminal.
 * - Pending launches, uncertain launches, and live jobs without an origin fail closed and count here.
 */
export async function countTerminalLiveJobs(
  input: CountTerminalJobsInput,
): Promise<TerminalCapacityReport> {
  return (await surveyTerminalJobs(input)).report;
}

/**
 * Attempts seen running, by `runId\0key`. An attempt is {@link ORIGINAL_ATTEMPT}, a continuation's
 * id, or {@link UNATTRIBUTED} for activity that belongs to the assignment without naming one.
 */
type ObservedAttempts = Map<string, Set<string>>;
const ORIGINAL_ATTEMPT = "original turn";
const UNATTRIBUTED = "unattributed activity";
const activityKey = (run: RunRecord, assignment: Assignment) =>
  `${run.runId}\0${assignment.key.toLowerCase()}`;

async function surveyTerminalJobs(
  input: CountTerminalJobsInput,
): Promise<{ report: TerminalCapacityReport; observed: ObservedAttempts }> {
  const observed: ObservedAttempts = new Map();
  const limit = Math.max(
    0,
    Math.min(DIRECTOR_TERMINAL_LIMIT, input.budget ?? DIRECTOR_TERMINAL_LIMIT),
  );
  const counted = new Map<string, CountedLiveJob>();
  const representedNative = new Set<string>();
  const matchedExternalIndices = new Set<number>();
  const externalJobs = input.externalJobs ?? [];
  const anonymousMatches = new Map<number, Assignment>();
  for (let i = 0; i < externalJobs.length; i++) {
    const ext = externalJobs[i];
    if (ext.sessionRef || !ext.worktree || !ext.tool || !ext.terminalOrigin) continue;
    const path = await canonicalPath(ext.worktree);
    const peers = await Promise.all(
      externalJobs.map(async (other) =>
        !other.sessionRef && other.tool === ext.tool && !!other.worktree &&
        sameTerminalOrigin(other.terminalOrigin, ext.terminalOrigin) === true &&
        await canonicalPath(other.worktree) === path
      ),
    );
    if (peers.filter(Boolean).length !== 1) continue;
    const candidates: Assignment[] = [];
    for (const run of input.runs) {
      for (const assignment of run.assignments.filter(isActive)) {
        const handoff = assignment.handoffs.at(-1);
        const checkout = assignment.worktree ?? handoff?.started?.worktree ??
          assignment.prAction?.worktree;
        if (
          handoff && checkout && assignment.worker.tool === ext.tool &&
          sameTerminalOrigin(assignmentOrigin(assignment), ext.terminalOrigin) === true &&
          await canonicalPath(checkout) === path
        ) candidates.push(assignment);
      }
    }
    if (candidates.length === 1) anonymousMatches.set(i, candidates[0]);
  }
  let elsewhereCount = 0;
  let finishedClaimCount = 0;

  for (const run of input.runs) {
    for (const assignment of run.assignments.filter(isActive)) {
      const handoff = assignment.handoffs.at(-1);
      if (!handoff) continue;

      if (excludedReservation(run, assignment, input.exclude)) {
        // Still mark its native path as represented if present so it isn't double-counted as an orphan.
        if (
          assignment.worker.tool === "codex" &&
          run.coordinator.sessionId === input.coordinatorSessionId
        ) {
          const targetNumber = assignment.skill === "fix-pr"
            ? (assignment.pullRequest?.number ?? assignment.number)
            : assignment.number;
          const task = await nativeTaskName(
            handoff.id,
            assignment.repository,
            targetNumber,
            assignment.skill,
            assignment.worker.model,
            assignment.worker.effort,
            assignment.prAction?.promptDigest,
          );
          for (const path of Object.keys(input.nativeListing)) {
            if (path !== "/root" && path.split("/").at(-1) === task) {
              representedNative.add(path);
            }
          }
        }
        continue;
      }

      if (isDirectCoordinatorReview(run, assignment)) {
        continue;
      }

      // Match native Codex worker path if this handoff belongs to the current coordinator session.
      let nativePath: string | undefined;
      let nativeStatus: NativeListing[string] | undefined;
      if (
        assignment.worker.tool === "codex" &&
        (run.coordinator.sessionId === input.coordinatorSessionId ||
          run.previousCoordinators.some((prev) => prev.sessionId === input.coordinatorSessionId))
      ) {
        const targetNumber = assignment.skill === "fix-pr"
          ? (assignment.pullRequest?.number ?? assignment.number)
          : assignment.number;
        const task = await nativeTaskName(
          handoff.id,
          assignment.repository,
          targetNumber,
          assignment.skill,
          assignment.worker.model,
          assignment.worker.effort,
          assignment.prAction?.promptDigest,
        );
        const matchingPaths = Object.keys(input.nativeListing).filter((path) =>
          path !== "/root" && path.split("/").at(-1) === task
        );
        if (matchingPaths.length > 1) {
          throw new Error("Native worker ownership is ambiguous");
        }
        nativePath = matchingPaths[0];
        if (nativePath) {
          nativeStatus = input.nativeListing[nativePath];
          representedNative.add(nativePath);
        }
      }

      // Match any external job records referring to this exact assignment/handoff/session/worktree.
      const sessions = new Set<string>(
        [
          assignment.worker.sessionRef,
          handoff.started?.sessionRef,
          handoff.outcome?.sessionRef,
        ].filter((s): s is string => typeof s === "string" && s.length > 0),
      );
      const continuations = new Set(
        [assignment.continuation, ...(assignment.settledContinuations ?? [])]
          .flatMap((item) => item ? [item.id] : []),
      );
      const checkout = assignment.worktree ?? handoff.started?.worktree ??
        assignment.prAction?.worktree;
      const seen = new Set<string>(nativeStatus === "running" ? [UNATTRIBUTED] : []);
      let externalMatchesRunning = false;
      for (let i = 0; i < externalJobs.length; i++) {
        const ext = externalJobs[i];
        const matches = (!!ext.handoffId && ext.handoffId === handoff.id) ||
          (!!ext.continuationId && continuations.has(ext.continuationId)) ||
          (!!ext.nativePath && !!nativePath && ext.nativePath === nativePath) ||
          (!!ext.sessionRef && ext.tool === assignment.worker.tool &&
            sessions.has(ext.sessionRef) &&
            externalJobs.filter((other) =>
                other.tool === ext.tool && other.sessionRef === ext.sessionRef
              ).length === 1) ||
          anonymousMatches.get(i) === assignment;
        if (matches) {
          matchedExternalIndices.add(i);
          externalMatchesRunning = true;
          seen.add(
            ext.continuationId && continuations.has(ext.continuationId)
              ? ext.continuationId
              : !ext.continuationId && ext.handoffId === handoff.id
              ? ORIGINAL_ATTEMPT
              : UNATTRIBUTED,
          );
        } else if (
          ext.tool === assignment.worker.tool && !ext.handoffId && !ext.continuationId &&
          (ext.sessionRef ? sessions.has(ext.sessionRef) : !!ext.worktree && !!checkout &&
            sameTerminalOrigin(assignmentOrigin(assignment), ext.terminalOrigin) !== false &&
            await canonicalPath(ext.worktree) === await canonicalPath(checkout))
        ) {
          // Too ambiguous to stand for this one job, but it could still be spending the allowance.
          seen.add(UNATTRIBUTED);
        }
      }
      if (seen.size) observed.set(activityKey(run, assignment), seen);

      // Determine whether this assignment's worker turn is verified finished vs still live/uncertain.
      const verifiedTurn = latestVerifiedTurnStatus(assignment);
      const pendingLaunch = assignment.status === "intended" ||
        (assignment.continuation !== undefined && assignment.continuation.outcome === undefined);
      const uncertain = assignment.status === "uncertain" ||
        assignment.status === "identity-mismatch" ||
        assignment.continuation?.outcome?.status === "uncertain";

      const contradictedByLiveProcess = nativeStatus === "running" || externalMatchesRunning;
      const verifiedFinished = !pendingLaunch && !uncertain && verifiedTurn !== undefined &&
        !contradictedByLiveProcess;

      if (verifiedFinished) {
        finishedClaimCount++;
        continue;
      }

      // This job is live, pending launch, or uncertain. Check terminal origin.
      const origin = assignmentOrigin(assignment);
      const relation = sameTerminalOrigin(origin, input.currentTerminal);
      if (relation === false && !nativePath) {
        // Known live job in a different terminal: does not fill this terminal.
        elsewhereCount++;
        continue;
      }

      const jobKind: CountedLiveJob["kind"] = pendingLaunch
        ? "pending-launch"
        : uncertain
        ? "uncertain"
        : !origin
        ? "unattributed-origin"
        : "running";

      const jobId = `handoff:${run.runId}:${assignment.key.toLowerCase()}:${handoff.id}`;
      counted.set(jobId, {
        id: jobId,
        source: "handoff",
        kind: jobKind,
        runId: run.runId,
        assignmentKey: assignment.key,
        summary:
          `${assignment.key} (${assignment.worker.tool} ${assignment.worker.model}, ${jobKind})`,
      });
    }
  }

  // Count any unrepresented live native workers in this coordinator session (e.g. standalone helpers).
  for (const [path, status] of Object.entries(input.nativeListing)) {
    if (path === "/root" || representedNative.has(path)) continue;
    if (status !== "running" && status !== "idle") continue;
    // Also mark any external job reporting the exact same nativePath so it is counted once.
    for (let i = 0; i < externalJobs.length; i++) {
      if (externalJobs[i].nativePath === path) matchedExternalIndices.add(i);
    }
    const jobId = `native:${path}`;
    counted.set(jobId, {
      id: jobId,
      source: "native",
      kind: "running",
      summary: `Native worker ${path} (${status})`,
    });
  }

  // Count any unmatched external local jobs in this terminal (or with unknown origin), deduplicated.
  const seenExternalKeys = new Set<string>();
  for (let i = 0; i < externalJobs.length; i++) {
    if (matchedExternalIndices.has(i)) continue;
    const ext = externalJobs[i];
    const relation = sameTerminalOrigin(ext.terminalOrigin, input.currentTerminal);
    if (relation === false) {
      elsewhereCount++;
      continue;
    }
    const dedupKey = /^pid:\d+$/.test(ext.id)
      ? `external:${ext.id}`
      : ext.handoffId
      ? `handoff-ref:${ext.handoffId}`
      : ext.sessionRef
      ? `session-ref:${ext.tool ?? "any"}:${ext.sessionRef}`
      : ext.nativePath
      ? `native:${ext.nativePath}`
      : `external:${ext.id}`;
    if (seenExternalKeys.has(dedupKey) || counted.has(dedupKey)) continue;
    seenExternalKeys.add(dedupKey);
    const kind: CountedLiveJob["kind"] = !ext.terminalOrigin && input.currentTerminal
      ? "unattributed-origin"
      : "running";
    counted.set(dedupKey, {
      id: dedupKey,
      source: "external",
      kind,
      summary: `External local job ${ext.id}${ext.tool ? ` (${ext.tool})` : ""}`,
    });
  }

  const jobs = [...counted.values()];
  const occupied = jobs.length;
  const remaining = Math.max(0, limit - occupied);
  const report = {
    limit,
    ...(input.currentTerminal ? { origin: input.currentTerminal } : {}),
    occupied,
    remaining,
    jobs,
    elsewhereCount,
    finishedClaimCount,
    ...(remaining === 0 ? { waitReason: summarizeWaitReason(jobs) } : {}),
  };
  return { report, observed };
}

/** The caller's own pending handoff, so a recheck does not count its saved reservation again. */
export interface PendingReservationRef {
  runId: string;
  key: string;
  handoffId: string;
}

export interface ReservationExclusion {
  runId: string;
  key: string;
  handoffId?: string;
  continuationId?: string;
  onlyIntended?: boolean;
}

/** Everything one reading of the reservations and current activity depends on. */
export interface ReservationReading {
  coordinatorSessionId: string;
  runs: RunRecord[];
  nativeListing: NativeListing;
  externalJobs: ExternalLocalJob[];
  exclude?: ReservationExclusion;
}

export interface ReservedAllowances {
  /** Outstanding commitments per allowance. */
  counts: Record<DirectorAllowance, number>;
  /** Sum of their known amounts. */
  minimums: Record<DirectorAllowance, number>;
  /** Commitments whose amount is unknown, so the total cannot be established. */
  unsized: Record<DirectorAllowance, number>;
}

function excludedReservation(
  run: RunRecord,
  assignment: Assignment,
  exclude: ReservationExclusion | undefined,
): boolean {
  return !!exclude && run.runId === exclude.runId &&
    assignment.key.toLowerCase() === exclude.key.toLowerCase() &&
    (!exclude.handoffId || assignment.handoffs.at(-1)?.id === exclude.handoffId) &&
    (!exclude.continuationId || assignment.continuation?.id === exclude.continuationId) &&
    (!exclude.onlyIntended || assignment.status === "intended");
}

interface Commitment {
  allowance: DirectorAllowance;
  amount?: number;
  reviewerOnly: boolean;
}

/** One turn that reserved an allowance, with what its record says about whether it can still run. */
interface Attempt {
  id: string;
  reservation: AllowanceReservation;
  /** A verified end: nothing of the worker's share can still be spent. */
  ended: boolean;
  /** When an unresolved result was recorded; after a release it shows the worker may have started. */
  unresolvedAt?: string;
}

function assignmentAttempts(assignment: Assignment): Attempt[] {
  const handoff = assignment.handoffs.at(-1);
  if (!handoff) return [];
  const originalEnded = assignment.status === "dispatched" &&
    handoff.outcome?.turnStatus !== undefined;
  const attempts: Attempt[] = [{
    id: ORIGINAL_ATTEMPT,
    reservation: attemptReservation(assignment, "original"),
    ended: originalEnded,
    ...(originalEnded ? {} : { unresolvedAt: handoff.outcome?.recordedAt }),
  }];
  for (const item of assignment.settledContinuations ?? []) {
    attempts.push({ id: item.id, reservation: item.allowanceReservation, ended: true });
  }
  if (assignment.continuation) {
    const outcome = assignment.continuation.outcome;
    const ended = outcome?.status === "observed" && (!outcome.attempted || !!outcome.turnStatus);
    attempts.push({
      id: assignment.continuation.id,
      reservation: attemptReservation(assignment, "continuation"),
      ended,
      ...(!ended && outcome?.attempted ? { unresolvedAt: outcome.recordedAt } : {}),
    });
  }
  return attempts;
}

/**
 * What one attempt can still spend. A released share contributes nothing unless the attempt is seen
 * running or a later unresolved result shows it may have started. A verified end settles the
 * worker's own share; a reviewer share that a separate release decision left reserved stays until
 * that is settled too.
 */
function attemptCommitments(
  run: RunRecord,
  assignment: Assignment,
  attempt: Attempt,
  running: boolean,
): Commitment[] {
  const handoffId = assignment.handoffs.at(-1)!.id;
  const { reservation, ended, unresolvedAt } = attempt;
  const contradicts = (releasedAt: string) =>
    running ||
    (unresolvedAt !== undefined && Date.parse(unresolvedAt) > Date.parse(releasedAt));
  const result: Commitment[] = [];
  for (const allowance of new Set(reservation.allowances)) {
    const release = reservation.releases?.find((item) => item.allowance === allowance);
    // The decision saved whose cost it covered; a reviewer chosen later does not change that.
    const roles = release?.roles ??
      reservationRoles(run, assignment, handoffId, reservation, allowance);
    let outstanding: boolean;
    if (reservation.releasedAt !== undefined) outstanding = contradicts(reservation.releasedAt);
    else if (release) outstanding = roles.includes("worker") && contradicts(release.releasedAt);
    else if (ended && !running) {
      outstanding = reservationReleased(reservation) && roles.includes("reviewer");
    } else outstanding = true;
    if (!outstanding) continue;
    const amount = reservation.minimums?.[allowance];
    result.push({
      allowance,
      ...(typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? { amount } : {}),
      reviewerOnly: !roles.includes("worker"),
    });
  }
  return result;
}

/** One commitment per allowance: the largest amount, or an unknown one if any is unknown. */
function largestPerAllowance(items: Commitment[]): Commitment[] {
  const result = new Map<DirectorAllowance, Commitment>();
  for (const item of items) {
    const held = result.get(item.allowance);
    if (
      !held || (held.amount !== undefined &&
        (item.amount === undefined || item.amount > held.amount))
    ) result.set(item.allowance, item);
  }
  return [...result.values()];
}

/** Each attempt's outstanding commitments, before the shared review is counted once. */
function attemptsCommitments(
  run: RunRecord,
  assignment: Assignment,
  observed: ReadonlySet<string> = new Set(),
): Commitment[] {
  const attempts = assignmentAttempts(assignment);
  const all = attempts.flatMap((attempt) =>
    attemptCommitments(run, assignment, attempt, observed.has(attempt.id))
  );
  // Activity that names no attempt belongs to one that still holds its worker's amount. When none
  // does, it keeps the largest amount it could be spending.
  if (observed.has(UNATTRIBUTED) && all.every((item) => item.reviewerOnly)) {
    all.push(...largestPerAllowance(
      attempts.flatMap((attempt) => attemptCommitments(run, assignment, attempt, true)),
    ));
  }
  return all;
}

/** One review follows every turn, so its share is counted once and never shrinks. */
const withOneReview = (items: Commitment[]): Commitment[] => [
  ...items.filter((item) => !item.reviewerOnly),
  ...largestPerAllowance(items.filter((item) => item.reviewerOnly)),
];

/**
 * What a continuation needs from each allowance it reserves: its own estimate together with
 * anything the assignment already holds there, such as a review that is still pending or an earlier
 * attempt that is seen running. `unknown` means that held part has no established total.
 */
export async function continuationNeeds(
  input: ReservationReading,
  run: RunRecord,
  assignment: Assignment,
  reservation: AllowanceReservation,
): Promise<Map<DirectorAllowance, number | "unknown" | undefined>> {
  const { observed } = await surveyTerminalJobs({ ...input, exclude: undefined });
  const held = attemptsCommitments(run, assignment, observed.get(activityKey(run, assignment)));
  const next = withOneReview([
    ...held,
    ...attemptCommitments(
      run,
      assignment,
      { id: "proposed continuation", reservation, ended: false },
      false,
    ),
  ]);
  return new Map(reservation.allowances.map((allowance) => {
    const amounts = next.filter((item) => item.allowance === allowance).map((item) => item.amount);
    const total = amounts.reduce<number | undefined>(
      (sum, amount) => sum === undefined || amount === undefined ? undefined : sum + amount,
      0,
    );
    return [
      allowance,
      total ?? (held.some((item) => item.allowance === allowance) ? "unknown" : undefined),
    ];
  }));
}

const allowanceTotals = (): Record<DirectorAllowance, number> => ({
  codex: 0,
  "claude-code": 0,
  "agy-gemini": 0,
  "agy-claude-gpt": 0,
});

/**
 * Sum the outstanding allowance commitments across all runs. `observed` holds the attempts seen
 * running now; {@link readReservedAllowances} supplies it.
 */
export function activeAllowanceReservations(
  runs: RunRecord[],
  exclude?: ReservationExclusion,
  observed: ObservedAttempts = new Map(),
): ReservedAllowances {
  const counts = allowanceTotals(), minimums = allowanceTotals(), unsized = allowanceTotals();
  for (const run of runs) {
    for (const assignment of run.assignments.filter(isActive)) {
      if (excludedReservation(run, assignment, exclude)) continue;
      const seen = observed.get(activityKey(run, assignment));
      for (
        const { allowance, amount } of withOneReview(attemptsCommitments(run, assignment, seen))
      ) {
        counts[allowance]++;
        if (amount === undefined) unsized[allowance]++;
        else minimums[allowance] += amount;
      }
    }
  }
  return { counts, minimums, unsized };
}

/**
 * The one reservation reading used by planning, review selection, fallback, continuation and the
 * final locked launch check. Activity in any terminal can keep a released amount in use. `total`
 * sums the outstanding commitments; a launch check passes one that honors operator consent.
 */
export async function readReservedAllowances(
  input: ReservationReading,
  total: (
    ...args: Parameters<typeof activeAllowanceReservations>
  ) => ReservedAllowances | Promise<ReservedAllowances> = activeAllowanceReservations,
): Promise<ReservedAllowances> {
  const { observed } = await surveyTerminalJobs(input);
  return await total(input.runs, input.exclude, observed);
}

/** Current balances for `allowances`; an empty list means the provider reports no fraction. */
export async function readLaunchBalances(
  allowances: readonly DirectorAllowance[],
  options: DirectorOptions = {},
): Promise<Partial<Record<DirectorAllowance, number[]>>> {
  if (options.readAllowanceBalances) return await options.readAllowanceBalances();
  const [claude, codex, agy] = await Promise.all([
    allowances.includes("claude-code") ? readClaudeCapacity({ env: options.env }) : undefined,
    allowances.includes("codex")
      ? readCodexBalances({ ...options, codexCapacityCache: undefined })
      : undefined,
    allowances.some((name) => name === "agy-gemini" || name === "agy-claude-gpt")
      ? readAgyBalances(options.now?.(), options.env)
      : undefined,
  ]);
  const windows = (value: { status: string; weekly?: number; fiveHour?: number }) =>
    value.status === "exhausted"
      ? [0]
      : value.weekly === undefined || value.fiveHour === undefined
      ? []
      : [value.weekly, value.fiveHour];
  return {
    ...(claude ? { "claude-code": claude.remaining } : {}),
    ...(codex ? { codex: codex.status === "exhausted" ? [0] : codex.remaining } : {}),
    ...(agy ? { "agy-gemini": windows(agy.gemini), "agy-claude-gpt": windows(agy.claude) } : {}),
  };
}

/**
 * Compare a proposed cost with what is left after every other commitment. `unknown` means the
 * total cannot be established, which refuses a launch just as a shortfall does. An estimate for
 * Claude Code always needs its windows, since an operator report alone gives nothing to compare.
 */
export function allowanceFit(input: {
  allowance: DirectorAllowance;
  reserved: ReservedAllowances;
  remaining: readonly number[] | undefined;
  required?: number;
}): "fits" | "short" | "unknown" {
  const { allowance, reserved, required } = input;
  const remaining = input.remaining ?? [];
  if (
    reserved.counts[allowance] > 0 &&
    (!required || reserved.unsized[allowance] > 0 || remaining.length === 0)
  ) return "unknown";
  if (allowance === "claude-code" && required && remaining.length === 0) return "unknown";
  const eps = 1e-9;
  return remaining.every((amount) =>
      amount > 0 && amount - reserved.minimums[allowance] + eps >= (required ?? 0)
    )
    ? "fits"
    : "short";
}

/** The provider's name for one window, in the order each balance reader returns them. */
function windowName(allowance: DirectorAllowance, index: number, count: number): string {
  if (count === 1 && allowance === "codex") return "weekly ";
  if (count !== 2) return "";
  if (allowance === "codex") return ["primary ", "secondary "][index];
  const names = ["weekly ", "five-hour "];
  return (allowance === "claude-code" ? names.reverse() : names)[index];
}

const percent = (amount: number) => `${Number((amount * 100).toFixed(2))}%`;

/** Why {@link allowanceFit} refuses this cost, or `undefined` when it fits. */
export function allowanceWait(input: Parameters<typeof allowanceFit>[0]): string | undefined {
  const fit = allowanceFit(input);
  if (fit === "fits") return undefined;
  const { allowance, reserved, required } = input, remaining = input.remaining ?? [];
  if (fit === "unknown") {
    const missing = !required
      ? "this work has no saved estimate"
      : remaining.length === 0
      ? "its current balance cannot be read"
      : "other reserved work has no saved estimate";
    return `The ${allowance} allowance cannot be checked: ${missing}`;
  }
  const lowest = Math.min(...remaining);
  const window = windowName(allowance, remaining.indexOf(lowest), remaining.length);
  return `The ${allowance} allowance is short: its ${window}window has ${percent(lowest)} left, ` +
    `${percent(reserved.minimums[allowance])} is reserved for other work and this needs ${
      percent(required ?? 0)
    }`;
}

/** Build an AllowanceReservation for a handoff or continuation from its allowances and optional minimums. */
export function buildAllowanceReservation(
  assignment: Pick<Assignment, "skill" | "worker" | "allowance" | "prAction">,
  now: string,
  minimums?: Partial<Record<DirectorAllowance, number>>,
  reviewerOverride?: string,
): AllowanceReservation | undefined {
  const allowances = assignmentAllowances(assignment, reviewerOverride);
  if (!allowances || allowances.length === 0) return undefined;
  const filteredMinimums: Partial<Record<DirectorAllowance, number>> = {};
  if (minimums) {
    for (const allowance of allowances) {
      const value = minimums[allowance];
      if (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1) {
        filteredMinimums[allowance] = value;
      }
    }
  }
  return {
    allowances: [...allowances],
    ...(Object.keys(filteredMinimums).length ? { minimums: filteredMinimums } : {}),
    reservedAt: now,
  };
}

/**
 * Refuse to recheck a claimed handoff unless its saved reservation is exactly what the current plan
 * approves for that worker and reviewer. Only then may a check count the claim's own cost once; a
 * claim that was changed, released or used stays as it is and needs a fresh assessment. `choices` are
 * the plan's approved pairs, for a claim that was selected from them.
 */
export async function requirePendingReservation(
  record: RunRecord,
  pending: Pick<ReservationExclusion, "runId" | "key" | "handoffId">,
  minimums: Partial<Record<DirectorAllowance, number>> | undefined,
  reviewer?: string,
  choices?: unknown,
): Promise<void> {
  const refuse = (reason: string) =>
    new DirectorRefusal("conflict", `The pending claim on ${pending.key} cannot launch: ${reason}`);
  const assignment = activeAssignment(record, pending.key);
  const handoff = assignment?.handoffs.at(-1);
  if (
    record.runId !== pending.runId || !assignment || !handoff ||
    handoff.id !== pending.handoffId || assignment.status !== "intended" || handoff.outcome ||
    handoff.started || handoff.launchRefusal
  ) throw refuse("another assignment or attempt has replaced it, or it was already used");
  const saved = handoff.allowanceReservation;
  if (!saved || saved.inferred) throw refuse("its allowance reservation is missing");
  if (reservationReleased(saved)) throw refuse("its allowance reservation was already released");
  const approved = buildAllowanceReservation(assignment, saved.reservedAt, minimums, reviewer);
  const shares = (item: AllowanceReservation | undefined) =>
    [...new Set(item?.allowances)].sort().map((allowance) => {
      const amount = item!.minimums?.[allowance];
      return `${allowance} ${amount === undefined ? "without an estimate" : percent(amount)}`;
    }).join(" and ") || "nothing";
  const amounts = (item: AllowanceReservation | undefined) =>
    JSON.stringify(
      [...new Set(item?.allowances)].sort().map((name) => [name, item!.minimums?.[name]]),
    );
  if (amounts(saved) !== amounts(approved)) {
    throw refuse(`it reserved ${shares(saved)}, but the current plan approves ${shares(approved)}`);
  }
  const { tool, model, effort } = assignment.worker;
  // Loaded here because the launch modules it reads depend on this one.
  const { modelIdentity } = await import("./model_identity.ts");
  if (
    choices !== undefined &&
    !(Array.isArray(choices) &&
      choices.some((choice: Partial<PlanChoice> & { key?: string }) =>
        choice?.key === assignment.key.toLowerCase() && choice.tool === tool &&
        choice.effort === effort && typeof choice.worker === "string" &&
        modelIdentity(choice.worker) === modelIdentity(model) &&
        typeof choice.reviewer === "string" &&
        (!reviewer || modelIdentity(choice.reviewer) === modelIdentity(reviewer))
      ))
  ) throw refuse("the current plan no longer approves its worker and reviewer");
}

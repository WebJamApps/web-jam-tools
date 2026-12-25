/**
 * Single authoritative per-terminal live-job limit, terminal origin verification,
 * per-conversation Antigravity liveness, and cross-run allowance reservation accounting
 * ("Counting live work in a terminal", "When another Director owns the work", and
 * "Two Directors using Neon" in `astra-epic-urgent-issues-design.md`).
 */
import { CLAUDE_WINDOWS_REQUIRED } from "./claude_capacity.ts";
import { type NativeListing, readNativeListing } from "./native_capacity.ts";
import { nativeTaskName } from "./native_handoff.ts";
import { DirectorRefusal } from "./identity.ts";
import {
  allowanceForWorker,
  type AllowanceReservation,
  type Assignment,
  assignmentAllowances,
  assignmentKey,
  isActive,
  reviewerAllowances,
  routedReviewer,
  type RunRecord,
  sameCoordinator,
  type TerminalOrigin,
  type WorkerRef,
  type WorkerTool,
} from "./record.ts";
import { type PullRequestReading, type SavedQueue, savedReading } from "./review_queue.ts";
import type { Capacity } from "./quota.ts";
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

/** How an instruction that Director gave a worker begins, up to the end of its handoff. */
const HANDOFF_MARKER =
  `^([/$][a-z-]+ [A-Za-z0-9_./-]+#[0-9]+\n\n)?Director (handoff: |run [^ ,]+, assignment [^ ,]+, handoff )([0-9a-f]{8}-[0-9a-f-]{27})([^0-9a-f-]|$)`;

/**
 * Read only headless local agent processes. Never return their prompts, only the handoff that a
 * Director instruction begins with. A handoff that a prompt merely quotes is not its own.
 */
export async function readExternalLocalJobs(
  origin: TerminalOrigin | undefined,
  options: DirectorOptions = {},
): Promise<ExternalLocalJob[]> {
  if (options.readExternalJobs) return await options.readExternalJobs(origin);
  const script = `marker=$1; for dir in /proc/[0-9]*; do
  pid=\${dir##*/}; [ -r "$dir/cmdline" ] || continue
  tool=; print=0; next=; session=; handoff=; last=; index=0
  while IFS= read -r -d '' arg; do
    index=$((index+1))
    if [ "$index" -le 2 ]; then
      case "\${arg##*/}" in agy) tool=agy;; claude) tool=claude-code;; codex) tool=codex;; esac
    fi
    if [ "$next" = session ]; then
      [[ "$arg" =~ ^[A-Za-z0-9_-]{1,128}$ ]] && session="$arg"
      next=; [ "$tool" = codex ] && next=prompt
      continue
    fi
    if [ "$next" = prompt ]; then
      [[ "$arg" =~ $marker ]] && handoff=\${BASH_REMATCH[3]}
      next=; [ "$tool" = codex ] && next=done
      continue
    fi
    if [ "$tool" = codex ]; then
      case "$next:$last:$arg" in
        :*:exec|:*:e) print=1; next=exec;;
        exec:exec:resume|exec:e:resume) next=resume;;
        exec:*:--) next=prompt;;
        resume:*:--) next=session;;
      esac
      last="$arg"
    else
      case "$arg" in -p|--print) print=1; next=prompt;; --conversation|--resume) next=session;; esac
    fi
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
  printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$pid" "$tool" "$session" "$handoff" "$tty" "$cwd"
done`;
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", script, "external-jobs", HANDOFF_MARKER],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success) throw new Error("External worker activity cannot be verified");
  return new TextDecoder().decode(result.stdout).split("\n").filter(Boolean).map((line) => {
    const [pid, tool, sessionRef, handoffId, tty, worktree] = line.split("\t");
    if (!/^\d+$/.test(pid) || (tool !== "agy" && tool !== "claude-code" && tool !== "codex")) {
      throw new Error("External worker activity is malformed");
    }
    const terminalOrigin = tty && TTY_PATH_RE.test(tty)
      ? origin?.tty === tty ? origin : { kind: "tty" as const, id: `tty:${tty}`, tty }
      : undefined;
    return {
      id: `pid:${pid}`,
      tool,
      ...(sessionRef ? { sessionRef } : {}),
      ...(handoffId ? { handoffId } : {}),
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

/** Direct reviews happen inside a coordinator's own session and take 0 background places. */
export function isDirectCoordinatorReview(run: RunRecord, assignment: Assignment): boolean {
  if (assignment.skill !== "pr-review") return false;
  if (assignment.prAction?.directReview === true) return true;
  const session = assignment.worker.sessionRef ?? assignment.handoffs.at(-1)?.outcome?.sessionRef;
  const { tool } = assignment.worker;
  return !!session && tool !== "agy" &&
    sameCoordinator(run.coordinator, { tool, sessionId: session });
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
  exclude?: {
    runId: string;
    key: string;
    handoffId?: string;
    continuationId?: string;
    onlyIntended?: boolean;
  };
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

      if (
        input.exclude &&
        run.runId === input.exclude.runId &&
        assignment.key.toLowerCase() === input.exclude.key.toLowerCase() &&
        (!input.exclude.handoffId || handoff.id === input.exclude.handoffId) &&
        (!input.exclude.continuationId ||
          assignment.continuation?.id === input.exclude.continuationId) &&
        (!input.exclude.onlyIntended || assignment.status === "intended")
      ) {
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
      const named = externalJobs.flatMap((ext, i) =>
        !matchedExternalIndices.has(i) &&
          ((!!ext.handoffId && ext.handoffId === handoff.id &&
            ext.tool === assignment.worker.tool) ||
            (!!ext.continuationId && ext.continuationId === assignment.continuation?.id) ||
            (!!ext.nativePath && !!nativePath && ext.nativePath === nativePath) ||
            (!!ext.sessionRef && ext.tool === assignment.worker.tool &&
              sessions.has(ext.sessionRef)) ||
            anonymousMatches.get(i) === assignment)
          ? [i]
          : []
      );
      // One assignment is one job. When several processes name it, in any way, which one is the
      // worker is unknown, so each of them counts.
      const externalMatchesRunning = named.length === 1;
      if (externalMatchesRunning) matchedExternalIndices.add(named[0]);

      // Determine whether this assignment's worker turn is verified finished vs still live/uncertain.
      const verifiedTurn = latestVerifiedTurnStatus(assignment);
      const pendingLaunch = assignment.status === "intended" ||
        (assignment.continuation !== undefined && assignment.continuation.outcome === undefined);
      const uncertain = assignment.status === "uncertain" ||
        assignment.status === "identity-mismatch" ||
        assignment.continuation?.outcome?.status === "uncertain";

      const contradictedByLiveProcess = nativeStatus === "running" || externalMatchesRunning;
      const verifiedFinished = !contradictedByLiveProcess && (launchRetired(assignment) ||
        (!pendingLaunch && !uncertain && verifiedTurn !== undefined));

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
  return {
    limit,
    ...(input.currentTerminal ? { origin: input.currentTerminal } : {}),
    occupied,
    remaining,
    jobs,
    elsewhereCount,
    finishedClaimCount,
    ...(remaining === 0 ? { waitReason: summarizeWaitReason(jobs) } : {}),
  };
}

const lower = (key: string) => key.toLowerCase();

/** The `pr:` key of the pull request that an assignment works on, once it has one. */
function pullRequestKey(item: Assignment): string | undefined {
  if (item.targetKind === "pr") return lower(item.key);
  const number = item.pullRequest?.number;
  return number === undefined ? undefined : lower(assignmentKey(item.repository, number, "pr"));
}

/** The allowance held by an assignment's latest turn. */
export const latestReservation = ({ continuation, handoffs }: Assignment) =>
  continuation?.allowanceReservation ?? handoffs.at(-1)?.allowanceReservation;

/**
 * Whether a prepared launch was refused and gave up its place and allowance. Its work stays owned,
 * and only a newly checked launch may start it.
 */
const launchRetired = (assignment: Assignment): boolean =>
  assignment.status === "intended" && !!latestReservation(assignment)?.releasedAt;

/** A reading with the moments between which it was made. */
interface TimedReading extends PullRequestReading {
  from: number;
  to: number;
}

/**
 * The newest verified readings of the pull request `pr` across all runs, or one that saw it merged. A
 * read takes time, and a closed pull request can reopen. So a closed answer counts from when its read
 * began and an open one from when it ended, and an overlap of the two keeps it open.
 */
function newestReadings(runs: RunRecord[], pr: string): { at: number; seen: TimedReading[] } {
  const all: TimedReading[] = [];
  const add = (run: RunRecord, reading: PullRequestReading | undefined) => {
    if (!reading) return;
    // No read can end after its run was saved. An unknown or impossible time makes a closed answer
    // useless, because it may be older than a reopening, and leaves an open one possible throughout.
    const saved = Date.parse(run.updatedAt);
    let [from, to] = [reading.readAt, reading.refreshedAt].map((time) => Date.parse(time ?? ""));
    if (!(to <= saved)) to = NaN;
    if (!(from <= (Number.isNaN(to) ? saved : to))) from = NaN;
    if (reading.state === "closed" && Number.isNaN(from + to)) return;
    all.push({
      ...reading,
      from: Number.isNaN(from) ? -Infinity : from,
      to: Number.isNaN(to) ? saved : to,
    });
  };
  for (const run of runs) {
    for (const { pullRequest, baseTip } of run.pullRequests ?? []) {
      const { repository, number, state, head, baseBranch } = pullRequest;
      if (lower(assignmentKey(repository, number, "pr")) !== pr) continue;
      const { pullRequestsReadAt: readAt, pullRequestsRefreshedAt: refreshedAt } = run;
      add(run, { repository, number, state, head, baseBranch, baseTip, readAt, refreshedAt });
    }
    const queue = run.reviewQueue as SavedQueue | undefined;
    for (const item of queue?.readings ?? queue?.items ?? []) {
      if (lower(assignmentKey(item.repository, item.number, "pr")) === pr) {
        add(run, savedReading(queue, item));
      }
    }
  }
  const merged = all.find(({ state }) => state === "merged");
  if (merged) return { at: Infinity, seen: [merged] };
  const counts = (item: TimedReading) => item.state === "open" ? item.to : item.from;
  const at = Math.max(...all.map(counts));
  const began = Math.min(...all.flatMap((item) => counts(item) === at ? [item.from] : []));
  // An open read that ended after the newest one began may have seen the later refs, so both count.
  const seen = all.filter((item) =>
    counts(item) === at || (item.state === "open" && item.to >= began)
  );
  return { at, seen };
}

/** Whether an assignment's worker is running, or about to, and so holds its own reservation. */
function holdsTurn(assignment: Assignment): boolean {
  const { continuation } = assignment;
  return isActive(assignment) && !launchRetired(assignment) &&
    ((!!continuation && continuation.outcome?.status !== "observed") ||
      latestVerifiedTurnStatus(assignment) === undefined);
}

/** Whether saved evidence shows that the finished work needs no further review. */
function reviewSettled(runs: RunRecord[], assignment: Assignment, since: number): boolean {
  const { pullRequest, prAction } = assignment, pr = pullRequestKey(assignment);
  if (pullRequest?.merge === "merged") return true;
  const { at, seen } = pr ? newestReadings(runs, pr) : { at: -Infinity, seen: [] };
  // Director may read the worker's own refs after the work ended. Only a read that began after that
  // one replaces them, and one that ended before it began shows nothing newer.
  const [began, confirmed] = [pullRequest?.readAt, pullRequest?.refreshedAt].map((time) =>
    Math.max(since, Date.parse(time ?? "") || since)
  );
  if (at >= confirmed && seen.every(({ state }) => state !== "open")) return true;
  const worked: Partial<PullRequestReading> = {
    head: pullRequest?.verifiedHead,
    baseBranch: pullRequest?.baseBranch ?? prAction?.baseBranch,
    baseTip: pullRequest?.baseTip ?? prAction?.baseTip,
  };
  // The queue asks for a review of what it read last, so a review of older refs settles nothing. A
  // read that began too early may have missed the worker's result, so that needs a review too.
  const missed = seen.some(({ from }) => from < confirmed);
  const targets = at < began ? [worked] : missed ? [...seen, worked] : seen;
  const covers = (review: { head: string; baseBranch?: string; baseTip: string }) =>
    targets.every(({ head, baseBranch, baseTip }) =>
      !!head && !!baseBranch && !!baseTip && review.head === head &&
      review.baseBranch === baseBranch && review.baseTip === baseTip
    );
  const samePr = (item: { repository: string; number: number }) =>
    lower(assignmentKey(item.repository, item.number, "pr")) === pr;
  return runs.some((run) =>
    run.pullRequests?.some(({ pullRequest: { baseBranch, ...item }, approval }) =>
      samePr(item) && !!approval && covers({ baseBranch, ...approval })
    ) ||
    run.reviewReceipts?.some((receipt) => samePr(receipt) && covers(receipt))
  );
}

/**
 * The later assignments that took over finished work, oldest first. A review that has ended is not
 * one of them: only its result, which has to cover the current refs, settles anything.
 */
function successors(runs: RunRecord[], assignment: Assignment, since: number): Assignment[] {
  const pr = pullRequestKey(assignment);
  const intended = (item: Assignment) => Date.parse(item.handoffs.at(-1)?.intendedAt ?? "");
  return runs.flatMap((run) => run.assignments).filter((item) =>
    item !== assignment && !["failed", "released"].includes(item.status) &&
    !launchRetired(item) && (item.skill !== "pr-review" || holdsTurn(item)) &&
    (lower(item.key) === lower(assignment.key) || (!!pr && pullRequestKey(item) === pr)) &&
    intended(item) >= since
  ).sort((a, b) => intended(a) - intended(b));
}

/** What work holds: allowances, and the estimated amount of each when there is one. */
type Commitment = Pick<AllowanceReservation, "allowances" | "minimums">;

/** The larger of two commitments for each allowance. One that has no estimate stays unknown. */
function larger(own: Commitment, other: Commitment): Commitment {
  const minimums = { ...own.minimums };
  for (const name of other.allowances) {
    const amount = other.minimums?.[name], held = minimums[name];
    if (!own.allowances.includes(name)) minimums[name] = amount;
    else if (amount === undefined) delete minimums[name];
    else if (held !== undefined) minimums[name] = Math.max(held, amount);
  }
  return { allowances: [...new Set([...own.allowances, ...other.allowances])], minimums };
}

/**
 * The allowance that finished work still holds for its independent review, until saved evidence or
 * completed later work settles the review or the work leaves its run. A later assignment that is not
 * completed can still give the share back, so it is named as the `heir` that has to cover it.
 */
function pendingReviewShare(
  runs: RunRecord[],
  run: RunRecord,
  assignment: Assignment,
  reservation = latestReservation(assignment),
): Commitment & { heir?: Assignment } | undefined {
  const { skill, worker, prAction } = assignment;
  if (
    skill === "pr-review" || run.status === "complete" || !reservation?.releasedAt ||
    (assignment.status === "completed" && !pullRequestKey(assignment))
  ) return;
  // Discovery keeps only open, selected issues here, and Director reviews nothing outside them.
  const issues = skill === "fix-pr" ? prAction?.linkedIssues ?? [] : [assignment.key];
  const selected = run.selectedIssueRefs?.map(({ repo, number }) =>
    lower(assignmentKey(repo, number))
  );
  if (selected && issues.length && !issues.some((key) => selected.includes(lower(key)))) return;
  const since = Date.parse(reservation.releasedAt);
  if (reviewSettled(runs, assignment, since)) return;
  const later = successors(runs, assignment, since);
  if (later.some(({ status }) => status === "completed")) return;
  const share = { minimums: reservation.minimums, heir: later.at(-1) };
  const own = assignment.allowance ?? allowanceForWorker(worker);
  const routed = routedReviewer(run, assignment);
  const named = routed
    ? reviewerAllowances(routed)
    : skill === "fix-pr"
    ? reviewerAllowances(prAction?.reviewer, prAction?.reviewerTool)
    : reviewerAllowances(assignment.issueReviewer);
  if (named.length) return { ...share, allowances: named };
  // Work without a recorded reviewer is reviewed on Codex, as `assignmentAllowances` assumes too.
  const others = reservation.allowances.filter((name) => name !== own);
  return { ...share, allowances: others.length ? others : ["codex"] };
}

/**
 * Sum the allowance that live work and pending reviews hold across all runs. A finished turn gives
 * back its worker's share and keeps its reviewer's until the review is settled. While a review or a
 * repair runs in its place, the larger of the two amounts is held for each allowance. A claim for a
 * pull request, named by `exclude`, replaces what that pull request holds and nothing else.
 */
export function activeAllowanceReservations(
  runs: RunRecord[],
  exclude?: {
    runId: string;
    key: string;
    handoffId?: string;
    continuationId?: string;
    onlyIntended?: boolean;
  },
  observedLive = new Set<string>(),
): {
  counts: Record<DirectorAllowance, number>;
  minimums: Record<DirectorAllowance, number>;
  unsized: Record<DirectorAllowance, number>;
} {
  const counts: Record<DirectorAllowance, number> = {
    codex: 0,
    "claude-code": 0,
    "agy-gemini": 0,
    "agy-claude-gpt": 0,
  };
  const minimums: Record<DirectorAllowance, number> = {
    codex: 0,
    "claude-code": 0,
    "agy-gemini": 0,
    "agy-claude-gpt": 0,
  };
  const unsized = { ...minimums };
  const held = new Map<Assignment, Commitment>(), handedOver: [Assignment, Commitment][] = [];
  const isExcluded = (run: RunRecord, assignment: Assignment) =>
    !!exclude &&
    run.runId === exclude.runId &&
    lower(assignment.key) === lower(exclude.key) &&
    (!exclude.handoffId || assignment.handoffs.at(-1)?.id === exclude.handoffId) &&
    (!exclude.continuationId || assignment.continuation?.id === exclude.continuationId) &&
    (!exclude.onlyIntended || assignment.status === "intended");
  const finished = (run: RunRecord, assignment: Assignment) => {
    if (exclude && pullRequestKey(assignment) === lower(exclude.key)) return;
    const share = pendingReviewShare(runs, run, assignment);
    if (share?.heir) handedOver.push([share.heir, share]);
    else if (share) held.set(assignment, share);
  };
  for (const run of runs) {
    for (const assignment of run.assignments) {
      const handoff = assignment.handoffs.at(-1);
      if (!handoff || isExcluded(run, assignment)) continue;
      if (assignment.status === "completed") finished(run, assignment);
      if (!isActive(assignment) || launchRetired(assignment)) continue;
      const verifiedTurn = latestVerifiedTurnStatus(assignment);
      const pendingCont = assignment.continuation && !assignment.continuation.outcome;
      const uncertainCont = assignment.continuation?.outcome?.status === "uncertain";
      if (
        assignment.status === "dispatched" && verifiedTurn !== undefined && !pendingCont &&
        !uncertainCont && !observedLive.has(`${run.runId}\0${assignment.key.toLowerCase()}`)
      ) {
        finished(run, assignment);
        continue;
      }
      const continuation = pendingCont || uncertainCont ? assignment.continuation : undefined;
      const reservation = continuation?.allowanceReservation ?? handoff.allowanceReservation;
      if (reservation && !reservation.releasedAt) {
        // Refusing a continuation gives back the review share from before it, so until the turn is
        // known to have run, the larger of the two amounts is held for each allowance.
        const before = continuation?.heldReservation &&
          pendingReviewShare(runs, run, assignment, continuation.heldReservation);
        held.set(assignment, before ? larger(reservation, before) : reservation);
        continue;
      }
      // Fallback for older records without an explicit allowanceReservation.
      held.set(assignment, { allowances: assignmentAllowances(assignment) ?? ["codex"] });
    }
  }
  for (const [heir, share] of handedOver) {
    // One that holds nothing was excluded, or its own review is settled and so is the earlier one.
    const own = held.get(heir);
    if (own) held.set(heir, larger(own, share));
  }
  for (const { allowances, minimums: amounts } of held.values()) {
    for (const allowance of allowances) {
      counts[allowance]++;
      const amount = amounts?.[allowance];
      if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) {
        minimums[allowance] += amount;
      } else {
        unsized[allowance]++;
      }
    }
  }
  return { counts, minimums, unsized };
}

/** Check whether a proposed allowance usage fits within remaining balance after existing reservations. */
export function allowanceFitsWithReservations(input: {
  remaining: number[];
  activeReserved: number;
  required?: number;
}): boolean {
  if (input.remaining.length === 0) return true;
  const eps = 1e-9;
  const need = input.required !== undefined ? input.required : (input.activeReserved > 0 ? eps : 0);
  return input.remaining.every((amount) => amount - input.activeReserved + eps >= need);
}

/** Identifies one pending handoff whose own reservation is being rechecked before launch. */
export interface PendingReservationRef {
  runId: string;
  key: string;
  handoffId: string;
  worker?: WorkerRef;
  reviewer?: string;
  routeId?: string;
}

export interface VerifiedReservationExclusion {
  runId: string;
  key: string;
  handoffId: string;
  onlyIntended: true;
}

export interface AllowanceFitEvaluation {
  fits: boolean;
  reason?: "exhausted" | "shortfall" | "missing-evidence" | "unsized-reservation";
  allowance: DirectorAllowance;
  limitingWindow?: string;
  balance?: number;
  otherReserved?: number;
  required?: number;
  detail?: string;
}

function formatPercent(fraction: number): string {
  return `${Number((fraction * 100).toFixed(2))}%`;
}

export function codexWindowLabel(durationMinutes: number): string {
  if (durationMinutes === 10_080) return "weekly";
  if (durationMinutes === 300) return "5h";
  return `${durationMinutes}m`;
}

function defaultWindowLabel(
  allowance: DirectorAllowance,
  index: number,
  total: number,
): string {
  // parseClaudeUsage returns the session first, then the all-models week.
  if (allowance === "claude-code" && total === 2) return index === 0 ? "5h" : "weekly";
  if ((allowance === "agy-gemini" || allowance === "agy-claude-gpt") && total === 2) {
    return index === 0 ? "weekly" : "5h";
  }
  if (allowance === "codex" && total === 1) return "weekly";
  return total === 1 ? "current" : index === 0 ? "primary" : "secondary";
}

/**
 * Verify that `claim` identifies the caller's own still-pending reservation in an active owned run
 * before excluding it from a single capacity or terminal recheck. Fails closed on any mismatch.
 */
export function verifyPendingReservation(input: {
  runs: RunRecord[];
  runId: string;
  coordinatorSessionId: string;
  claim: PendingReservationRef;
  expectedMinimums?: Partial<Record<DirectorAllowance, number>>;
}): VerifiedReservationExclusion {
  const { runs, runId, coordinatorSessionId, claim, expectedMinimums } = input;
  if (
    !claim || typeof claim.runId !== "string" || !claim.runId.trim() ||
    typeof claim.key !== "string" || !claim.key.trim() ||
    typeof claim.handoffId !== "string" || !claim.handoffId.trim()
  ) {
    throw new DirectorRefusal("conflict", "The pending reservation identity is incomplete");
  }
  if (claim.runId !== runId) {
    throw new DirectorRefusal(
      "conflict",
      "The pending reservation belongs to a different Director run",
    );
  }
  const matchingRuns = runs.filter((item) => item.runId === runId);
  if (matchingRuns.length !== 1) {
    throw new DirectorRefusal("unreadable", "The owned Director run cannot be uniquely verified");
  }
  const run = matchingRuns[0];
  if (run.status !== "active" || run.coordinator.sessionId !== coordinatorSessionId) {
    throw new DirectorRefusal(
      "conflict",
      "The coordinator owner changed for this pending reservation",
    );
  }
  const keyLower = claim.key.toLowerCase();
  for (const other of runs) {
    if (other.runId === runId) continue;
    if (
      other.assignments.some((item) => isActive(item) && item.key.toLowerCase() === keyLower)
    ) {
      throw new DirectorRefusal(
        "conflict",
        `Another Director run (${other.runId}) actively owns ${claim.key}`,
      );
    }
  }
  const matchingAssignments = run.assignments.filter((item) =>
    isActive(item) && item.key.toLowerCase() === keyLower
  );
  if (matchingAssignments.length === 0) {
    throw new DirectorRefusal("conflict", "The pending reservation is missing or no longer active");
  }
  if (matchingAssignments.length > 1) {
    throw new DirectorRefusal("conflict", "Multiple active assignments match this reservation");
  }
  const assignment = matchingAssignments[0];
  if (assignment.status !== "intended") {
    throw new DirectorRefusal(
      "conflict",
      `The reservation is no longer pending launch (assignment status is ${assignment.status})`,
    );
  }
  if (assignment.continuation) {
    throw new DirectorRefusal("conflict", "The reservation already has an active continuation");
  }
  const handoff = assignment.handoffs.at(-1);
  if (!handoff || handoff.id !== claim.handoffId) {
    throw new DirectorRefusal(
      "conflict",
      "The pending handoff was replaced and no longer matches the saved reservation",
    );
  }
  if (
    handoff.outcome || handoff.started || handoff.launchRefusal || assignment.worker.sessionRef
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The pending reservation has already been used, started, or resolved",
    );
  }
  if (claim.routeId !== undefined) {
    const intents = run.routingIntents?.filter((item) => item.id === claim.routeId) ?? [];
    const byHandoff = run.routingIntents?.filter((item) => item.handoffId === handoff.id) ?? [];
    const intent = intents[0];
    if (
      intents.length !== 1 || byHandoff.length !== 1 ||
      intent.assignment.toLowerCase() !== keyLower || intent.handoffId !== handoff.id
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The fallback route does not match the saved pending handoff",
      );
    }
    if (intent.status === "launching") {
      throw new DirectorRefusal(
        "conflict",
        "The fallback route reservation has already been consumed for launch",
      );
    }
    if (claim.reviewer !== undefined && intent.reviewer !== claim.reviewer) {
      throw new DirectorRefusal(
        "conflict",
        "The fallback reviewer does not match the saved reservation",
      );
    }
  }
  if (claim.worker) {
    if (
      assignment.worker.tool !== claim.worker.tool ||
      assignment.worker.model !== claim.worker.model ||
      assignment.worker.effort !== claim.worker.effort ||
      assignment.worker.ultracode !== claim.worker.ultracode
    ) {
      throw new DirectorRefusal(
        "conflict",
        "The saved reservation does not match the worker, tool, or effort",
      );
    }
  }
  const reservation = handoff.allowanceReservation;
  if (!reservation) {
    throw new DirectorRefusal("conflict", "The pending handoff has no saved allowance reservation");
  }
  if (reservation.releasedAt) {
    throw new DirectorRefusal("conflict", "The saved allowance reservation was already released");
  }
  const expectedAllowances = assignmentAllowances(assignment, claim.reviewer);
  if (!expectedAllowances || expectedAllowances.length === 0) {
    throw new DirectorRefusal("unreadable", "The reserved allowances cannot be determined");
  }
  const savedSorted = [...new Set(reservation.allowances)].sort();
  const expectedSorted = [...new Set(expectedAllowances)].sort();
  if (
    savedSorted.length !== expectedSorted.length ||
    savedSorted.some((item, index) => item !== expectedSorted[index])
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The saved allowance reservation does not match the current worker and reviewer",
    );
  }
  if (expectedMinimums !== undefined) {
    for (const allowance of expectedSorted) {
      const savedAmount = reservation.minimums?.[allowance];
      const expectedAmount = expectedMinimums[allowance];
      if (
        (savedAmount === undefined) !== (expectedAmount === undefined) ||
        (savedAmount !== undefined && expectedAmount !== undefined &&
          Math.abs(savedAmount - expectedAmount) > 1e-9)
      ) {
        throw new DirectorRefusal(
          "conflict",
          `The saved ${allowance} reservation amount disagrees with the current plan`,
        );
      }
    }
  }
  return {
    runId,
    key: assignment.key,
    handoffId: handoff.id,
    onlyIntended: true,
  };
}

/** Evaluate whether one allowance fits after other reservations, with a clear wait explanation. */
export function evaluateAllowanceFit(input: {
  allowance: DirectorAllowance;
  status?: Capacity;
  remaining: number[];
  windowLabels?: string[];
  activeReserved: number;
  activeCount: number;
  unsized: number;
  required?: number;
}): AllowanceFitEvaluation {
  const { allowance, status = "available", remaining, activeReserved, activeCount, unsized } =
    input;
  const required = input.required;
  if (status === "exhausted") {
    return {
      fits: false,
      reason: "exhausted",
      allowance,
      detail: `The ${allowance} allowance is exhausted`,
    };
  }
  if (status === "unknown" || (allowance === "agy-claude-gpt" && remaining.length !== 2)) {
    return {
      fits: false,
      reason: "missing-evidence",
      allowance,
      detail: `Missing current ${allowance} capacity evidence`,
    };
  }
  if (remaining.some((amount) => !Number.isFinite(amount) || amount <= 0 || amount > 1)) {
    return {
      fits: false,
      reason: "exhausted",
      allowance,
      detail: `The ${allowance} allowance is unavailable`,
    };
  }
  if (unsized > 0) {
    return {
      fits: false,
      reason: "unsized-reservation",
      allowance,
      otherReserved: activeReserved,
      ...(required !== undefined ? { required } : {}),
      detail:
        `Missing estimate for competing ${allowance} reservations; cannot verify remaining balance`,
    };
  }
  if (allowance === "claude-code" && required && !remaining.length) {
    return {
      fits: false,
      reason: "missing-evidence",
      allowance,
      required,
      detail: CLAUDE_WINDOWS_REQUIRED,
    };
  }
  if (activeCount > 0 && (required === undefined || remaining.length === 0)) {
    return {
      fits: false,
      reason: "missing-evidence",
      allowance,
      otherReserved: activeReserved,
      ...(required !== undefined ? { required } : {}),
      detail: `Cannot size overlapping ${allowance} reservations against a current balance`,
    };
  }
  if (remaining.length === 0) {
    return {
      fits: true,
      allowance,
      otherReserved: activeReserved,
      ...(required !== undefined ? { required } : {}),
    };
  }
  if (required === undefined) {
    return {
      fits: false,
      reason: "missing-evidence",
      allowance,
      otherReserved: activeReserved,
      detail: `Missing ${allowance} allowance estimate in the current plan`,
    };
  }
  const eps = 1e-9;
  let worstIndex = -1;
  let worstHeadroom = Infinity;
  for (let i = 0; i < remaining.length; i++) {
    const headroom = remaining[i] - activeReserved;
    if (headroom + eps < required && headroom < worstHeadroom) {
      worstHeadroom = headroom;
      worstIndex = i;
    }
  }
  if (worstIndex !== -1) {
    const limitingWindow = input.windowLabels?.[worstIndex] ??
      defaultWindowLabel(allowance, worstIndex, remaining.length);
    const balance = remaining[worstIndex];
    return {
      fits: false,
      reason: "shortfall",
      allowance,
      limitingWindow,
      balance,
      otherReserved: activeReserved,
      required,
      detail: `Insufficient ${allowance} capacity in the ${limitingWindow} window: ${
        formatPercent(balance)
      } remaining, ${formatPercent(activeReserved)} reserved for other work, ${
        formatPercent(required)
      } needed`,
    };
  }
  return {
    fits: true,
    allowance,
    balance: Math.min(...remaining),
    otherReserved: activeReserved,
    required,
  };
}

/** Build an AllowanceReservation for a handoff or continuation from its allowances and optional minimums. */
export function buildAllowanceReservation(
  assignment: Pick<Assignment, "skill" | "worker" | "allowance" | "prAction" | "issueReviewer">,
  now: string,
  minimums?: Partial<Record<DirectorAllowance, number>>,
  reviewerOverride?: string,
  reviewerTool?: Assignment["worker"]["tool"],
): AllowanceReservation | undefined {
  const allowances = assignmentAllowances(assignment, reviewerOverride, reviewerTool);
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

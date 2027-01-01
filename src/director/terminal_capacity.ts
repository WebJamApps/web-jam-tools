/**
 * Single authoritative per-terminal live-job limit, terminal origin verification,
 * per-conversation Antigravity liveness, and cross-run allowance reservation accounting
 * ("Counting live work in a terminal", "When another Director owns the work", and
 * "Two Directors using Neon" in `skills/director/design.md`).
 */
import { CLAUDE_WINDOWS_REQUIRED, readClaudeCapacity } from "./claude_capacity.ts";
import { readCodexBalances } from "./codex_capacity.ts";
import { type NativeListing, readNativeListing } from "./native_capacity.ts";
import { nativeTaskName } from "./native_handoff.ts";
import { DirectorRefusal } from "./identity.ts";
import { isAgySession } from "../shared/codex_running_model.ts";
import {
  activeAssignment,
  allowanceForWorker,
  type AllowanceReservation,
  type Assignment,
  assignmentAllowances,
  assignmentKey,
  attemptReservation,
  isActive,
  latestAttemptedContinuation,
  priorContinuationReservations,
  reservationReleased,
  reservationRoles,
  reviewerAllowances,
  routedReviewer,
  type RunRecord,
  sameCoordinator,
  type TerminalOrigin,
  type WorkerRef,
  type WorkerTool,
} from "./record.ts";
import { type Capacity, readAgyBalances } from "./quota.ts";
import { type PullRequestReading, type SavedQueue, savedReading } from "./review_queue.ts";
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

export interface SharedCodexTerminalCheck {
  ok: boolean;
  /** Internal verifier outcome code, never displayed. */
  failureCode?: string;
  /** Safe, static failure reason when verification fails; never contains process args, env, or session IDs. */
  failureReason?: string;
  /** In-memory process pairing key for two-pass verification; never logged or persisted. */
  pairingKey?: string;
  /** Verified live sibling thread IDs, kept only in memory. */
  siblingThreads?: string[];
}

export type TerminalProofPurpose = "unique" | "capacity";

export interface TerminalOriginResolution {
  origin?: TerminalOrigin;
  /** Safe, static explanation of which verification failed (never contains process args, env, or session IDs). */
  failureReason?: string;
  /** The shared-pane membership could not be established for capacity accounting. */
  capacityBlocked?: boolean;
  /** Ephemeral native evidence, never persisted or shown to the operator. */
  siblingListings?: Map<string, NativeListing>;
}

export interface AgyProcessInfo {
  pid: number;
  cwd?: string;
  conversationId?: string;
}

export interface ExternalLocalJob {
  id: string;
  /** An independently verified sibling listing entry, not the caller's native worker. */
  siblingNative?: boolean;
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
  holdReason?: string;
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
  originFailure?: string;
  occupied: number;
  remaining: number;
  /** Jobs proven to belong to the current terminal. */
  jobs: CountedLiveJob[];
  /** Jobs that could belong here but whose origin is not proven. */
  uncertainJobs: CountedLiveJob[];
  elsewhereCount: number;
  finishedClaimCount: number;
  /** The assignments that may still spend, wherever they run and however their places are counted. */
  observed: ReadonlySet<string>;
  waitReason?: string;
}

const TTY_PATH_RE = /^\/dev\/(?:pts\/[0-9]+|tty[A-Za-z0-9_.-]+)$/;
const TMUX_PANE_RE = /^%[0-9]+$/;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** Terminal session IDs are not worker conversation IDs; existing clean IDs may contain colons. */
function validTerminalSessionId(value: string): boolean {
  return value.length > 0 && value === value.trim() && !/[\r\n\0]/.test(value);
}
const CODEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PAIRING_KEY_RE =
  /^\d+:\d+:\d+:\d+:\d+-\d+(?:,\d+-\d+)*:\d+-\d+-\d+:\d+-\d+-\d+:[a-f0-9]{64}$/;
const DEFAULT_TERMINAL_PROBE_TIMEOUT_MS = 5_000;

const SHARED_TERMINAL_FAILURE_REASONS: Record<string, string> = {
  caller_not_codex_server: "caller process does not descend from the installed Codex app server",
  nested_tool_caller: "caller ancestry contains another tool above the Codex app server",
  installation_layout:
    "installed Codex client and app-server executables are missing or not distinct",
  server_binary_mismatch: "caller Codex process does not match the installed app-server executable",
  thread_lock_missing: "Codex thread writer lock is missing or not owned by this user",
  thread_lock_unreadable:
    "file lock table could not be read to verify the Codex thread writer lock",
  thread_lock_competing: "another process holds a competing lock on the Codex thread writer lock",
  sibling_lock_unreadable: "a sibling Codex writer lock could not be verified",
  sibling_lock_competing: "a sibling Codex writer has a competing lock",
  thread_lock_not_held:
    "caller Codex app server does not hold the exclusive writer lock for this thread",
  thread_binding_missing: "Codex thread has no verified terminal snapshot binding",
  thread_binding_ambiguous: "Codex thread terminal snapshot binding is ambiguous",
  thread_binding_mismatch:
    "Codex thread terminal snapshot binding does not match the claimed tmux pane",
  thread_binding_stale:
    "Codex thread terminal snapshot predates the live interactive client in the claimed tmux pane",
  control_socket_missing: "Codex app-server control socket is missing or not owned by this user",
  socket_lookup_unreadable:
    "Unix socket state could not be read to verify the Codex app-server connection",
  server_fd_unreadable: "Codex app-server file descriptors could not be read",
  server_not_listening: "caller Codex app server is not listening on the installed control socket",
  pane_process_missing: "claimed tmux pane process is not running",
  no_connected_pane_client:
    "Director cannot link this conversation to a live Codex client in the recorded pane.",
  ambiguous_pane_clients: "multiple live interactive Codex clients matched the claimed tmux pane",
  verification_changed: "interactive Codex client verification changed during check",
};

/**
 * End a command that leads its own session, and everything it started. A member that lost its parent
 * is still in that session, and one that left the session is found through its parent. Once the
 * command has `exited`, its number alone names nothing, because another process may have it.
 */
async function killSession(rootPid: number, exited: boolean): Promise<void> {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 1) return;
  const script = `root=$1
exited=$2
read_start_ticks() {
  local stat_snap rest
  local -a fields
  stat_snap=$(<"/proc/$1/stat") 2>/dev/null || return 1
  rest=\${stat_snap##*)}
  read -ra fields <<< "$rest"
  [[ "\${fields[19]:-}" =~ ^[0-9]+$ ]] || return 1
  proc_start_ticks=\${fields[19]}
}
collect_members() {
  local -A children=() seen=()
  local dir pid snapshot
  local -a fields
  members=()
  for dir in /proc/[0-9]*; do
    pid=\${dir##*/}
    snapshot=$(<"$dir/stat") 2>/dev/null || continue
    read -ra fields <<< "\${snapshot##*)}"
    [[ "\${fields[1]:-}" =~ ^[0-9]+$ ]] || continue
    children[\${fields[1]}]+=" $pid"
    if [[ "\${fields[3]:-}" == "$root" || "$pid" == "$root" && -z "$exited" ]]; then
      members+=("$pid")
      seen[$pid]=1
    fi
  done
  local idx=0 child
  while (( idx < \${#members[@]} )); do
    for child in \${children[\${members[$idx]}]:-}; do
      [[ -z "\${seen[$child]:-}" ]] || continue
      seen[$child]=1
      members+=("$child")
    done
    (( idx += 1 ))
  done
}
# A stopped process starts nothing, so stop each one before its children are listed. Otherwise one
# that starts between the listing and the kill loses its parent and is never found again.
declare -A recorded_start=()
stop_once() {
  [[ -z "\${recorded_start[$1]:-}" ]] && read_start_ticks "$1" || return 1
  recorded_start["$1"]=$proc_start_ticks
  kill -STOP "$1" 2>/dev/null
}
if [[ -z "$exited" ]]; then stop_once "$root" || true; fi
found=1
while (( found )); do
  found=0
  collect_members
  for p in "\${members[@]}"; do
    if stop_once "$p"; then found=1; fi
  done
done
for p in "\${!recorded_start[@]}"; do
  if read_start_ticks "$p" && [[ "$proc_start_ticks" == "\${recorded_start[$p]}" ]]; then
    kill -KILL "$p" 2>/dev/null || true
  fi
done
`;
  try {
    await new Deno.Command("/bin/bash", {
      args: ["-c", script, "kill-probe-session", String(rootPid), exited ? "1" : ""],
      stdin: "null",
      stdout: "null",
      stderr: "null",
    }).output();
  } catch { /* best-effort cleanup */ }
}

async function runBoundedCommand(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ success: boolean; stdout: string; timedOut: boolean }> {
  const boundMs = Math.max(50, Math.min(30_000, Math.floor(timeoutMs)));
  const child = new Deno.Command(command, {
    args,
    clearEnv: true,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
    // Leading its own session keeps everything it starts findable, whatever ends first.
    detached: true,
  }).spawn();
  let exited = false;
  const status = child.status.finally(() => exited = true);
  const reader = child.stdout.getReader();
  const chunks: Uint8Array[] = [];
  let timerId: ReturnType<typeof setTimeout> | undefined;

  const readAll = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
    } catch {
      // Cancelled on timeout or process termination.
    } finally {
      reader.releaseLock();
    }
  })();

  const timeoutPromise = new Promise<"timeout">((resolve) => {
    timerId = setTimeout(() => {
      resolve("timeout");
    }, boundMs);
  });

  try {
    const outcome = await Promise.race([
      Promise.all([status, readAll]).then(([ended]) => ended),
      timeoutPromise,
    ]);
    if (outcome === "timeout") {
      await killSession(child.pid, exited);
      try {
        child.kill("SIGKILL");
      } catch { /* already exited */ }
      await reader.cancel().catch(() => {});
      await status.catch(() => {});
      await readAll.catch(() => {});
      return { success: false, stdout: "", timedOut: true };
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      success: outcome.success,
      stdout: new TextDecoder().decode(merged),
      timedOut: false,
    };
  } finally {
    if (timerId !== undefined) clearTimeout(timerId);
  }
}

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

async function defaultReadTmuxPaneDetailed(
  tmux: string,
  pane: string,
  env: (name: string) => string | undefined,
  timeoutMs: number,
): Promise<{ ok: true; info: TmuxPaneInfo } | { ok: false; failureReason: string }> {
  const safeEnv: Record<string, string> = { TMUX: tmux, TMUX_PANE: pane };
  for (const name of ["HOME", "PATH", "USER", "TMPDIR"]) {
    const value = env(name);
    if (value !== undefined) safeEnv[name] = value;
  }
  try {
    const result = await runBoundedCommand(
      "tmux",
      [
        "display-message",
        "-p",
        "-t",
        pane,
        "#{socket_path}\t#{pid}\t#{pane_id}\t#{pane_tty}\t#{pane_pid}",
      ],
      safeEnv,
      timeoutMs,
    );
    if (result.timedOut) return { ok: false, failureReason: "tmux pane lookup timed out" };
    if (!result.success) return { ok: false, failureReason: "tmux pane lookup failed" };
    const fields = result.stdout.trim().split("\t");
    if (fields.length < 4) {
      return { ok: false, failureReason: "tmux pane lookup returned malformed data" };
    }
    const serverPid = Number(fields[1]);
    const panePid = fields[4] !== undefined && /^\d+$/.test(fields[4])
      ? Number(fields[4])
      : undefined;
    if (
      !fields[0].startsWith("/") || !Number.isSafeInteger(serverPid) || serverPid <= 0 ||
      !TMUX_PANE_RE.test(fields[2]) || !TTY_PATH_RE.test(fields[3])
    ) {
      return { ok: false, failureReason: "tmux pane lookup returned malformed data" };
    }
    return {
      ok: true,
      info: {
        socketPath: fields[0],
        serverPid,
        paneId: fields[2],
        paneTty: fields[3],
        ...(panePid !== undefined && Number.isSafeInteger(panePid) && panePid > 0
          ? { panePid }
          : {}),
      },
    };
  } catch {
    return { ok: false, failureReason: "tmux pane lookup failed" };
  }
}

/**
 * Bash check that the shared server owns a thread's writer lock. The caller sets `server_pid` and
 * `locks_file`. Interpolated into the live Linux verifier and exported for deterministic tests.
 */
export const WRITER_LOCK_CHECK_BASH =
  `# The caller must own a writer lock. For siblings only, record a verified absence
# separately from an existing unlocked inode. Neither result retires a job.
# A read of the kernel's lock list can skip an entry while other processes lock and
# unlock, so a lock counts as free only when three reads in a row do not show it.
check_writer_lock() {
  local fail_not_held=$1 fail_competing=$2 thread_lock=$3 role=$4
  if [[ "$role" == sibling && ! -e "$thread_lock" && ! -L "$thread_lock" ]]; then
    lock_devino_key=absent
    return 0
  fi
  local lstat lmaj lmin lino locks_snap line _idx ltype _lcls lmode lpid ldevino _start _end
  local dmaj dmin dino
  local fail_unreadable=thread_lock_unreadable
  [[ "$role" == sibling ]] && fail_unreadable=sibling_lock_unreadable
  if [[ ! -f "$thread_lock" || -L "$thread_lock" || ! -O "$thread_lock" ]]; then
    printf 'FAIL:%s\\n' "$fail_not_held"
    exit 0
  fi
  lstat=$(stat -c '%Hd:%Ld:%i' "$thread_lock" 2>/dev/null || true)
  IFS=: read -r lmaj lmin lino <<< "$lstat"
  if [[ ! "$lmaj" =~ ^[0-9]+$ || ! "$lmin" =~ ^[0-9]+$ || ! "$lino" =~ ^[0-9]+$ ]]; then
    printf 'FAIL:%s\\n' "$fail_unreadable"
    exit 0
  fi
  lock_devino_key="$lmaj-$lmin-$lino"
  local server_ex=0 competing=0 attempt
  for attempt in 1 2 3; do
    locks_snap=$(<"$locks_file") 2>/dev/null || {
      printf 'FAIL:%s\\n' "$fail_unreadable"
      exit 0
    }
    while IFS= read -r line; do
      [[ -n "$line" ]] || continue
      read -r _idx ltype _lcls lmode lpid ldevino _start _end <<< "$line"
      [[ "$ltype" == "->" ]] && continue
      IFS=: read -r dmaj dmin dino <<< "$ldevino"
      [[ "$dmaj" =~ ^[0-9a-fA-F]+$ && "$dmin" =~ ^[0-9a-fA-F]+$ && "$dino" =~ ^[0-9]+$ ]] || continue
      if (( 16#$dmaj == lmaj && 16#$dmin == lmin )) && [[ "$dino" == "$lino" ]]; then
        if [[ "$lpid" == "$server_pid" && "$ltype" == FLOCK && "$lmode" == WRITE ]]; then
          server_ex=1
        else
          competing=1
        fi
      fi
    done <<< "$locks_snap"
    if (( competing == 1 )); then
      printf 'FAIL:%s\\n' "$fail_competing"
      exit 0
    fi
    (( server_ex == 0 )) || break
  done
  if (( server_ex == 0 )); then
    if [[ "$role" == sibling ]]; then
      lock_devino_key="unlocked-$lock_devino_key"
      return 0
    fi
    printf 'FAIL:%s\\n' "$fail_not_held"
    exit 0
  fi
}`;

/**
 * Shared Bash helpers for timestamp normalization and conservative client-start bounds.
 * Interpolated into the live Linux verifier and exported for deterministic clock/tick boundary tests.
 */
export const CODEX_CLIENT_START_BOUNDS_BASH = `normalize_ts_ns() {
  local raw=$1
  if [[ ! "$raw" =~ ^[0-9]+$ ]]; then return 1; fi
  case \${#raw} in
    19) norm_ns=$(( 10#$raw )); norm_unit_ns=1 ;;
    16) norm_ns=$(( 10#$raw * 1000 )); norm_unit_ns=1000 ;;
    13) norm_ns=$(( 10#$raw * 1000000 )); norm_unit_ns=1000000 ;;
    10) norm_ns=$(( 10#$raw * 1000000000 )); norm_unit_ns=1000000000 ;;
    *) return 1 ;;
  esac
}

# Derive conservative lower/upper bounds on the verified client's true wall-clock start time T_c:
#   client_start_lower_ns <= T_c <= client_start_upper_ns
# Sets client_start_lower_ns, client_start_upper_ns, or bound_fail_code on invalid/out-of-order inputs.
compute_client_start_bounds() {
  local clk_tck=$1 t_before_ns=$2 t_after_ns=$3 now_ticks=$4 start_ticks=$5
  local tick_ns_floor tick_ns_ceil tick_delta min_client_age_ns max_client_age_ns
  bound_fail_code=
  client_start_lower_ns=
  client_start_upper_ns=
  if [[ ! "$t_before_ns" =~ ^[0-9]{19}$ || ! "$t_after_ns" =~ ^[0-9]{19}$ || ! "$clk_tck" =~ ^[0-9]+$ || "$clk_tck" -le 0 ]]; then
    bound_fail_code=thread_binding_missing
    return 1
  fi
  if (( 10#$t_after_ns < 10#$t_before_ns )); then
    bound_fail_code=thread_binding_missing
    return 1
  fi
  if [[ ! "$now_ticks" =~ ^[0-9]+$ || ! "$start_ticks" =~ ^[0-9]+$ ]]; then
    bound_fail_code=thread_binding_missing
    return 1
  fi
  if (( 10#$start_ticks > 10#$now_ticks )); then
    bound_fail_code=verification_changed
    return 1
  fi
  tick_ns_floor=$(( 1000000000 / clk_tck ))
  tick_ns_ceil=$(( (1000000000 + clk_tck - 1) / clk_tck ))
  tick_delta=$(( 10#$now_ticks - 10#$start_ticks ))
  if (( tick_delta > 0 )); then
    min_client_age_ns=$(( (tick_delta - 1) * tick_ns_floor ))
  else
    min_client_age_ns=0
  fi
  max_client_age_ns=$(( (tick_delta + 1) * tick_ns_ceil ))
  client_start_upper_ns=$(( 10#$t_after_ns - min_client_age_ns ))
  client_start_lower_ns=$(( 10#$t_before_ns - max_client_age_ns ))
  return 0
}

# Fail closed: accept this snapshot ONLY when both filename timestamp and mtime are provably
# at or after client_start_upper_ns (never accepting pre-startup or uncertain snapshots).
is_snapshot_fresh_for_client() {
  local snap_ts_ns=$1 snap_mtime_ns=$2 upper_ns=$3
  [[ "$snap_ts_ns" =~ ^[0-9]+$ && "$snap_mtime_ns" =~ ^[0-9]+$ && "$upper_ns" =~ ^[0-9]+$ ]] &&
    (( 10#$snap_ts_ns >= 10#$upper_ns && 10#$snap_mtime_ns >= 10#$upper_ns ))
}

# Skip a competing thread's snapshot ONLY when its latest possible instant is strictly older than
# both client_start_lower_ns and the verified thread's own snapshot timestamp.
is_competing_snapshot_predating() {
  local other_ts_ns=$1 other_unit_ns=$2 lower_ns=$3 snap_ts_ns=$4
  local other_ts_upper_ns=$(( 10#$other_ts_ns + 10#$other_unit_ns - 1 ))
  (( other_ts_upper_ns < 10#$lower_ns && other_ts_upper_ns < 10#$snap_ts_ns ))
}`;

/**
 * Verify on Linux that:
 * 1. This command descends from the installed Codex shared app-server daemon.
 * 2. That daemon holds the active thread-writer lock for `threadId` and the thread's newest
 *    Codex shell snapshot binds `threadId` to the claimed tmux server and pane.
 * 3. The daemon is listening on the installed control socket, and a unique live standalone
 *    Codex client inside the claimed tmux pane (attached to the pane tty) holds an established
 *    bidirectional Unix domain socket pair to that daemon.
 * 4. Across both verification passes, the server PID/PPID, client PID/PPID, and exact kernel
 *    socket connection inode pair remain unchanged. Only job accounting can group stable
 *    sibling conversations. A unique session is still required by default.
 *
 * Reads only `/proc/<pid>/status` (`Name`, `PPid`), `/proc/<pid>/exe`, `/proc/<pid>/fd/*`,
 * `TMUX`/`TMUX_PANE` lines from the thread's shell snapshot, and kernel Unix socket pairs from
 * `ss -xnH`. Never reads process arguments, arbitrary environment contents, or logs session IDs.
 */
async function defaultVerifySharedCodexTerminal(
  home: string,
  observedSocket: string,
  pane: TmuxPaneInfo,
  threadId: string,
  env: (name: string) => string | undefined,
  timeoutMs: number,
  purpose: TerminalProofPurpose,
  expectedPairingKey?: string,
): Promise<SharedCodexTerminalCheck> {
  if (
    !pane.panePid || !Number.isSafeInteger(pane.panePid) || pane.panePid <= 0 ||
    !TTY_PATH_RE.test(pane.paneTty)
  ) {
    return { ok: false, failureReason: "tmux pane process ID is missing" };
  }
  if (!CODEX_UUID_RE.test(threadId)) {
    return { ok: false, failureReason: "Codex thread identifier is malformed" };
  }
  if (expectedPairingKey !== undefined && !PAIRING_KEY_RE.test(expectedPairingKey)) {
    return { ok: false, failureReason: SHARED_TERMINAL_FAILURE_REASONS.verification_changed };
  }
  const safeEnv: Record<string, string> = {};
  for (const name of ["HOME", "PATH", "USER", "TMPDIR"]) {
    const value = env(name);
    if (value !== undefined) safeEnv[name] = value;
  }
  const script = `shopt -s nullglob
home=$1
pane_pid=$2
pane_tty=$3
expected=$4
thread_id=$5
expected_tmux_sock=$6
expected_tmux_srv_pid=$7
expected_tmux_pane=$8
purpose=$9
server_bin="$home/.codex/packages/app-server-daemon/current/bin/codex"
client_bin="$home/.codex/packages/standalone/current/bin/codex"
control_link="$home/.codex/app-server-control/app-server-control.sock"
thread_lock="$home/.codex/thread-writer-locks/$thread_id.lock"
snap_dir="$home/.codex/shell_snapshots"

read_status() {
  local snapshot line
  st_name=; st_ppid=
  snapshot=$(<"/proc/$1/status") 2>/dev/null || return 1
  while IFS= read -r line; do
    case "$line" in
      Name:*) st_name=\${line#Name:};;
      PPid:*) st_ppid=\${line#PPid:};;
    esac
  done <<< "$snapshot"
  st_name=\${st_name#"\${st_name%%[![:space:]]*}"}
  st_name=\${st_name%"\${st_name##*[![:space:]]}"}
  [[ -n "$st_name" && "$st_ppid" =~ ^[[:space:]]*[0-9]+[[:space:]]*$ ]] || return 1
  st_ppid=$((st_ppid))
}

${CODEX_CLIENT_START_BOUNDS_BASH}

# Return codes: 0=valid single TMUX+TMUX_PANE, 3=clean non-tmux snapshot (neither present),
# 2=ambiguous conflicting assignments, 1=unreadable or partial/malformed.
parse_snapshot_tmux() {
  local file=$1 line val
  parsed_tmux=; parsed_tmux_count=0
  parsed_pane=; parsed_pane_count=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ ^(declare[[:space:]]+-x|export)[[:space:]]+TMUX=(.*)$ ]]; then
      val=\${BASH_REMATCH[2]}
      if [[ "$val" =~ ^\\"([^\\"]*)\\"$ ]]; then val=\${BASH_REMATCH[1]}
      elif [[ "$val" =~ ^\\'([^\\']*)\\'$ ]]; then val=\${BASH_REMATCH[1]}
      fi
      if (( parsed_tmux_count > 0 )) && [[ "$val" != "$parsed_tmux" ]]; then
        return 2
      fi
      parsed_tmux=$val
      (( parsed_tmux_count += 1 ))
    elif [[ "$line" =~ ^(declare[[:space:]]+-x|export)[[:space:]]+TMUX_PANE=(.*)$ ]]; then
      val=\${BASH_REMATCH[2]}
      if [[ "$val" =~ ^\\"([^\\"]*)\\"$ ]]; then val=\${BASH_REMATCH[1]}
      elif [[ "$val" =~ ^\\'([^\\']*)\\'$ ]]; then val=\${BASH_REMATCH[1]}
      fi
      if (( parsed_pane_count > 0 )) && [[ "$val" != "$parsed_pane" ]]; then
        return 2
      fi
      parsed_pane=$val
      (( parsed_pane_count += 1 ))
    fi
  done < "$file" || return 1
  if (( parsed_tmux_count == 0 && parsed_pane_count == 0 )); then
    return 3
  fi
  (( parsed_tmux_count > 0 && parsed_pane_count > 0 )) || return 1
  return 0
}

${WRITER_LOCK_CHECK_BASH}
locks_file=/proc/locks

pid=$PPID; hops=0; intermediaries=0; server_pid=; server_ppid=
while (( pid > 1 )); do
  (( hops += 1 )); (( hops <= 65 )) || { printf 'FAIL:caller_not_codex_server\\n'; exit 0; }
  read_status "$pid" || { printf 'FAIL:caller_not_codex_server\\n'; exit 0; }
  if [[ -z "$server_pid" ]]; then
    if [[ "$st_name" == codex ]]; then
      server_pid=$pid
      server_ppid=$st_ppid
    else
      case "$st_name" in
        deno|bash|sh)
          (( intermediaries += 1 ))
          if (( intermediaries > 5 )); then
            printf 'FAIL:caller_not_codex_server\\n'
            exit 0
          fi
          ;;
        *)
          printf 'FAIL:caller_not_codex_server\\n'
          exit 0
          ;;
      esac
    fi
  else
    case "$st_name" in
      codex|claude|agy)
        printf 'FAIL:nested_tool_caller\\n'
        exit 0
        ;;
    esac
  fi
  pid=$st_ppid
done
if [[ -z "$server_pid" ]]; then
  printf 'FAIL:caller_not_codex_server\\n'
  exit 0
fi

if [[ ! -e "$server_bin" || ! -e "$client_bin" || "$server_bin" -ef "$client_bin" ]]; then
  printf 'FAIL:installation_layout\\n'
  exit 0
fi
if [[ ! "/proc/$server_pid/exe" -ef "$server_bin" ]]; then
  printf 'FAIL:server_binary_mismatch\\n'
  exit 0
fi

if [[ ! -f "$thread_lock" || -L "$thread_lock" || ! -O "$thread_lock" ]]; then
  printf 'FAIL:thread_lock_missing\\n'
  exit 0
fi
check_writer_lock thread_lock_not_held thread_lock_competing "$thread_lock" caller
first_lock_key=$lock_devino_key

newest_snap=; snap_ts_ns=0; snap_tie=0
for cand_snap in "$snap_dir/$thread_id."*.sh; do
  base=\${cand_snap##*/}
  if [[ ! "$base" =~ ^$thread_id\\.([0-9]+)\\.sh$ ]]; then
    continue
  fi
  ts=\${BASH_REMATCH[1]}
  if [[ ! -f "$cand_snap" || -L "$cand_snap" || ! -O "$cand_snap" || ! -r "$cand_snap" ]]; then
    printf 'FAIL:thread_binding_missing\\n'
    exit 0
  fi
  normalize_ts_ns "$ts" || { printf 'FAIL:thread_binding_missing\\n'; exit 0; }
  cand_ns=$norm_ns
  if [[ -z "$newest_snap" ]]; then
    newest_snap=$cand_snap
    snap_ts_ns=$cand_ns
    snap_tie=0
  elif (( cand_ns > snap_ts_ns )); then
    newest_snap=$cand_snap
    snap_ts_ns=$cand_ns
    snap_tie=0
  elif (( cand_ns == snap_ts_ns )); then
    snap_tie=1
  fi
done
if [[ -z "$newest_snap" ]]; then
  printf 'FAIL:thread_binding_missing\\n'
  exit 0
fi
if (( snap_tie == 1 )); then
  printf 'FAIL:thread_binding_ambiguous\\n'
  exit 0
fi
snap_mtime_ns=$(date -r "$newest_snap" +%s%N 2>/dev/null || true)
if [[ ! "$snap_mtime_ns" =~ ^[0-9]{19}$ ]]; then
  printf 'FAIL:thread_binding_missing\\n'
  exit 0
fi
snap_stat=$(stat -c '%Hd:%Ld:%i' "$newest_snap" 2>/dev/null || true)
IFS=: read -r snap_maj snap_min snap_ino <<< "$snap_stat"
if [[ ! "$snap_maj" =~ ^[0-9]+$ || ! "$snap_min" =~ ^[0-9]+$ || ! "$snap_ino" =~ ^[0-9]+$ ]]; then
  printf 'FAIL:thread_binding_missing\\n'
  exit 0
fi
snap_devino_key="$snap_maj-$snap_min-$snap_ino"

parse_snapshot_tmux "$newest_snap"
parse_rc=$?
if (( parse_rc == 2 )); then
  printf 'FAIL:thread_binding_ambiguous\\n'
  exit 0
elif (( parse_rc != 0 )); then
  printf 'FAIL:thread_binding_missing\\n'
  exit 0
fi
IFS=, read -r snap_sock snap_srv_pid snap_rest <<< "$parsed_tmux"
if [[ -z "$snap_sock" || "$snap_sock" != /* || ! "$snap_srv_pid" =~ ^[0-9]+$ || -z "$snap_rest" ]]; then
  printf 'FAIL:thread_binding_mismatch\\n'
  exit 0
fi
snap_sock_real=$(readlink -f "$snap_sock" 2>/dev/null || printf '%s' "$snap_sock")
if [[ "$snap_sock_real" != "$expected_tmux_sock" || "$snap_srv_pid" != "$expected_tmux_srv_pid" || "$parsed_pane" != "$expected_tmux_pane" ]]; then
  printf 'FAIL:thread_binding_mismatch\\n'
  exit 0
fi

control_sock=$(readlink -f "$control_link" 2>/dev/null || true)
if [[ -z "$control_sock" || ! -S "$control_sock" || ! -O "$control_sock" ]]; then
  printf 'FAIL:control_socket_missing\\n'
  exit 0
fi

if [[ ! -r "/proc/$server_pid/fd" ]]; then
  printf 'FAIL:server_fd_unreadable\\n'
  exit 0
fi
declare -A srv_inodes=()
server_holds_lock=0
for fd in "/proc/$server_pid/fd/"*; do
  if [[ "$fd" -ef "$thread_lock" ]]; then
    server_holds_lock=1
  fi
  target=$(readlink "$fd" 2>/dev/null || true)
  if [[ "$target" =~ ^socket:\\[([0-9]+)\\]$ ]]; then
    srv_inodes["\${BASH_REMATCH[1]}"]=1
  fi
done
if (( server_holds_lock == 0 )); then
  printf 'FAIL:thread_lock_not_held\\n'
  exit 0
fi

ss_bin=$(command -v ss 2>/dev/null || true)
if [[ -z "$ss_bin" ]]; then
  printf 'FAIL:socket_lookup_unreadable\\n'
  exit 0
fi
listening=$("$ss_bin" -xnH state listening 2>/dev/null) || {
  printf 'FAIL:socket_lookup_unreadable\\n'
  exit 0
}
server_listening=0
while IFS= read -r line; do
  [[ -n "$line" ]] || continue
  read -r netid _recvq _sendq laddr lport _paddr _pport _rest <<< "$line"
  [[ "$netid" == u_str && "$lport" =~ ^[0-9]+$ ]] || continue
  if [[ -n "\${srv_inodes[$lport]:-}" ]] &&
     { [[ "$laddr" == "$control_sock" ]] || [[ "$laddr" == /* && "$laddr" -ef "$control_sock" ]]; }; then
    server_listening=1
    break
  fi
done <<< "$listening"
if (( server_listening == 0 )); then
  printf 'FAIL:server_not_listening\\n'
  exit 0
fi

established=$("$ss_bin" -xnH state established 2>/dev/null) || {
  printf 'FAIL:socket_lookup_unreadable\\n'
  exit 0
}
declare -A srv_peer_inodes=()
while IFS= read -r line; do
  [[ -n "$line" ]] || continue
  read -r netid _recvq _sendq laddr lport _paddr pport _rest <<< "$line"
  [[ "$netid" == u_str && "$lport" =~ ^[0-9]+$ && "$pport" =~ ^[0-9]+$ ]] || continue
  if [[ -n "\${srv_inodes[$lport]:-}" ]] &&
     { [[ "$laddr" == "$control_sock" ]] || [[ "$laddr" == /* && "$laddr" -ef "$control_sock" ]]; }; then
    srv_peer_inodes["$pport"]="$lport"
  fi
done <<< "$established"
declare -A reciprocal_ok=()
while IFS= read -r line; do
  [[ -n "$line" ]] || continue
  read -r netid _recvq _sendq _laddr lport _paddr pport _rest <<< "$line"
  [[ "$netid" == u_str && "$lport" =~ ^[0-9]+$ && "$pport" =~ ^[0-9]+$ ]] || continue
  if [[ "\${srv_peer_inodes[$lport]:-}" == "$pport" ]]; then
    reciprocal_ok["$lport"]="$pport"
  fi
done <<< "$established"

read_status "$pane_pid" || { printf 'FAIL:pane_process_missing\\n'; exit 0; }
pane_tty_real=$(readlink -f "$pane_tty" 2>/dev/null || printf '%s' "$pane_tty")

matched_count=0
verified_client=
verified_client_ppid=
verified_conn_sig=
for dir in /proc/[0-9]*; do
  cand=\${dir##*/}
  (( cand == server_pid )) && continue
  read_status "$cand" || continue
  [[ "$st_name" == codex ]] || continue
  cand_ppid=$st_ppid
  [[ "/proc/$cand/exe" -ef "$client_bin" ]] || continue
  in_pane=0
  if (( cand == pane_pid )); then
    in_pane=1
  else
    cur=$cand_ppid; depth=0
    while (( cur > 1 && depth < 65 )); do
      (( depth += 1 ))
      if (( cur == pane_pid )); then
        in_pane=1
        break
      fi
      read_status "$cur" || break
      case "$st_name" in
        codex|claude|agy) break ;;
      esac
      cur=$st_ppid
    done
  fi
  (( in_pane == 1 )) || continue
  cand_tty=$(readlink -f "/proc/$cand/fd/0" 2>/dev/null || true)
  [[ "$cand_tty" == "$pane_tty_real" ]] || continue
  unset seen_conn
  declare -A seen_conn=()
  conn_list=()
  for fd in "/proc/$cand/fd/"*; do
    target=$(readlink "$fd" 2>/dev/null || true)
    if [[ "$target" =~ ^socket:\\[([0-9]+)\\]$ ]]; then
      cli_ino=\${BASH_REMATCH[1]}
      srv_ino=\${reciprocal_ok[$cli_ino]:-}
      if [[ -n "$srv_ino" && -z "\${seen_conn[$srv_ino-$cli_ino]:-}" ]]; then
        seen_conn["$srv_ino-$cli_ino"]=1
        conn_list+=("$srv_ino-$cli_ino")
      fi
    fi
  done
  (( \${#conn_list[@]} > 0 )) || continue
  if (( \${#conn_list[@]} > 1 )); then
    IFS=$'\\n' conn_list=($(printf '%s\\n' "\${conn_list[@]}" | LC_ALL=C sort))
    unset IFS
  fi
  conn_sig=$(IFS=,; printf '%s' "\${conn_list[*]}")
  (( matched_count += 1 ))
  verified_client=$cand
  verified_client_ppid=$cand_ppid
  verified_conn_sig=$conn_sig
done

if (( matched_count == 0 )); then
  printf 'FAIL:no_connected_pane_client\\n'
  exit 0
fi
if (( matched_count > 1 )); then
  printf 'FAIL:ambiguous_pane_clients\\n'
  exit 0
fi

# Verify the thread's snapshot was created for this live client session (not left by an earlier client in the same pane).
# Bracket a freshly forked /proc/self/stat read between two wall-clock timestamps and derive
# conservative lower/upper bounds on the client's true wall-clock start time T_c strictly from
# same-clock kernel tick deltas (immune to containerized /proc/uptime virtualization).
clk_tck=$(getconf CLK_TCK 2>/dev/null || printf '100')
t_before_ns=$(date +%s%N 2>/dev/null || true)
now_stat=$(cat /proc/self/stat 2>/dev/null || true)
t_after_ns=$(date +%s%N 2>/dev/null || true)
[[ -n "$now_stat" ]] || {
  printf 'FAIL:thread_binding_missing\\n'
  exit 0
}
nrest=\${now_stat##*)}
read -ra nfields <<< "$nrest"
now_ticks=\${nfields[19]:-}
cstat=$(<"/proc/$verified_client/stat") 2>/dev/null || { printf 'FAIL:verification_changed\\n'; exit 0; }
crest=\${cstat##*)}
read -ra cfields <<< "$crest"
start_ticks=\${cfields[19]:-}
if ! compute_client_start_bounds "$clk_tck" "$t_before_ns" "$t_after_ns" "$now_ticks" "$start_ticks"; then
  printf 'FAIL:%s\\n' "$bound_fail_code"
  exit 0
fi
if ! is_snapshot_fresh_for_client "$snap_ts_ns" "$snap_mtime_ns" "$client_start_upper_ns"; then
  printf 'FAIL:thread_binding_stale\\n'
  exit 0
fi

# Compare only validated UUID keys. A conversation claiming this client cannot
# also claim another location, even if the conflicting record sorts first.
ambiguous_binding() { printf 'FAIL:thread_binding_ambiguous\\n'; exit 0; }
lock_dir="$home/.codex/thread-writer-locks"
[[ -d "$lock_dir" && ! -L "$lock_dir" && -O "$lock_dir" && -r "$lock_dir" && -x "$lock_dir" ]] || {
  printf 'FAIL:thread_lock_unreadable\\n'
  exit 0
}
[[ -d "$snap_dir" && -r "$snap_dir" && -x "$snap_dir" ]] || ambiguous_binding
declare -A locations latest ties live_siblings
evidence="$start_ticks"

for other_snap in "$snap_dir/"*.sh; do
  obase=\${other_snap##*/}
  if [[ ! "$obase" =~ ^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.([0-9]+)\\.sh$ ]]; then
    continue
  fi
  other_thread=\${BASH_REMATCH[1]}
  other_ts=\${BASH_REMATCH[2]}
  [[ "$other_thread" == "$thread_id" && "$purpose" != capacity ]] && continue
  normalize_ts_ns "$other_ts" || ambiguous_binding
  other_ts_ns=$norm_ns
  if is_competing_snapshot_predating "$other_ts_ns" "$norm_unit_ns" "$client_start_lower_ns" "$snap_ts_ns"; then
    continue
  fi
  [[ -f "$other_snap" && ! -L "$other_snap" && -O "$other_snap" && -r "$other_snap" ]] || ambiguous_binding
  parse_snapshot_tmux "$other_snap"
  other_rc=$?
  location=elsewhere
  if (( other_rc == 0 )); then
    IFS=, read -r osock osrv orest <<< "$parsed_tmux"
    [[ "$osock" == /* && "$osrv" =~ ^[0-9]+$ && -n "$orest" && "$parsed_pane" =~ ^%[0-9]+$ ]] || ambiguous_binding
    osock_real=$(readlink -f "$osock" 2>/dev/null || printf '%s' "$osock")
    if [[ "$osock_real" == "$expected_tmux_sock" && "$osrv" == "$expected_tmux_srv_pid" && "$parsed_pane" == "$expected_tmux_pane" ]]; then
      [[ "$purpose" == capacity ]] || ambiguous_binding
      location=here
    fi
  elif (( other_rc != 3 )); then
    ambiguous_binding
  fi
  [[ "\${locations[$other_thread]:-$location}" == "$location" ]] || ambiguous_binding
  locations[$other_thread]=$location
  [[ "$location" == here ]] || continue

  other_mtime_ns=$(date -r "$other_snap" +%s%N 2>/dev/null) || ambiguous_binding
  is_snapshot_fresh_for_client "$other_ts_ns" "$other_mtime_ns" "$client_start_upper_ns" || ambiguous_binding
  if (( other_ts_ns > \${latest[$other_thread]:-0} )); then
    latest[$other_thread]=$other_ts_ns
    ties[$other_thread]=0
  elif (( other_ts_ns == \${latest[$other_thread]:-0} )); then
    ties[$other_thread]=1
  fi
  if [[ "$other_thread" == "$thread_id" ]]; then
    lock_devino_key=$first_lock_key
  else
    check_writer_lock sibling_lock_unreadable sibling_lock_competing "$lock_dir/$other_thread.lock" sibling
    if [[ "$lock_devino_key" != absent && "$lock_devino_key" != unlocked-* ]]; then
      live_siblings[$other_thread]=1
    fi
  fi
  # Bind membership, inode, parsed location and lock state across the two probes.
  # Only the digest leaves the verifier, never paths, shell contents or thread IDs.
  identity=$(stat -c '%Hd:%Ld:%i:%s:%y:%z' "$other_snap" 2>/dev/null) || ambiguous_binding
  printf -v row '%q ' "$obase" "$identity" "$parsed_tmux" "$parsed_pane" "$lock_devino_key"
  evidence+=" $row"
done
if [[ "$purpose" == capacity ]]; then
  [[ "\${latest[$thread_id]}" == "$snap_ts_ns" ]] || ambiguous_binding
  for tie in "\${ties[@]}"; do
    (( tie == 0 )) || ambiguous_binding
  done
fi
digest=$(printf '%s' "$evidence" | sha256sum) || ambiguous_binding

read_status "$server_pid" && [[ "$st_name" == codex && "$st_ppid" == "$server_ppid" && "/proc/$server_pid/exe" -ef "$server_bin" ]] || {
  printf 'FAIL:verification_changed\\n'
  exit 0
}
read_status "$verified_client" && [[ "$st_name" == codex && "$st_ppid" == "$verified_client_ppid" && "/proc/$verified_client/exe" -ef "$client_bin" ]] || {
  printf 'FAIL:verification_changed\\n'
  exit 0
}
still_holds_lock=0
for fd in "/proc/$server_pid/fd/"*; do
  if [[ "$fd" -ef "$thread_lock" ]]; then
    still_holds_lock=1
    break
  fi
done
if (( still_holds_lock == 0 )); then
  printf 'FAIL:verification_changed\\n'
  exit 0
fi
check_writer_lock verification_changed verification_changed "$thread_lock" caller
if [[ "$lock_devino_key" != "$first_lock_key" ]]; then
  printf 'FAIL:verification_changed\\n'
  exit 0
fi
pair="$server_pid:$server_ppid:$verified_client:$verified_client_ppid:$verified_conn_sig:$first_lock_key:$snap_devino_key:\${digest%% *}"
if [[ -n "$expected" && "$pair" != "$expected" ]]; then
  printf 'FAIL:verification_changed\\n'
  exit 0
fi
sibling_csv=$(printf '%s\\n' "\${!live_siblings[@]}" | LC_ALL=C sort | paste -sd, -)
printf 'OK:%s|%s\\n' "$pair" "$sibling_csv"`;
  try {
    const result = await runBoundedCommand(
      "/bin/bash",
      [
        "-c",
        script,
        "verify-shared-codex-terminal",
        home,
        String(pane.panePid),
        pane.paneTty,
        expectedPairingKey ?? "",
        threadId,
        observedSocket,
        String(pane.serverPid),
        pane.paneId,
        purpose,
      ],
      safeEnv,
      timeoutMs,
    );
    if (result.timedOut) {
      return {
        ok: false,
        failureReason: "shared Codex server terminal verification timed out",
      };
    }
    if (!result.success) {
      return {
        ok: false,
        failureReason: "shared Codex server terminal verification could not be read",
      };
    }
    const output = result.stdout.trim();
    if (output.startsWith("OK:")) {
      const [pairingKey, siblingCsv, extra] = output.slice(3).split("|");
      const siblingThreads = siblingCsv ? siblingCsv.split(",") : [];
      if (
        PAIRING_KEY_RE.test(pairingKey) && extra === undefined &&
        siblingCsv !== undefined && siblingThreads.every((id) => CODEX_UUID_RE.test(id)) &&
        new Set(siblingThreads).size === siblingThreads.length
      ) {
        return { ok: true, pairingKey, siblingThreads };
      }
    }
    if (output.startsWith("FAIL:")) {
      const code = output.slice(5);
      return {
        ok: false,
        failureCode: code,
        failureReason: SHARED_TERMINAL_FAILURE_REASONS[code] ??
          "shared Codex server terminal verification failed",
      };
    }
    return {
      ok: false,
      failureReason: "shared Codex server terminal verification could not be read",
    };
  } catch {
    return {
      ok: false,
      failureReason: "shared Codex server terminal verification could not be read",
    };
  }
}

async function defaultReadCallerPids(
  timeoutMs = DEFAULT_TERMINAL_PROBE_TIMEOUT_MS,
): Promise<number[] | undefined> {
  const script = `pid=$PPID; count=0
while (( pid > 1 )); do
  (( count += 1 )); (( count <= 65 )) || exit 1
  parent=
  snapshot=$(<"/proc/$pid/status") 2>/dev/null || exit 1
  while IFS= read -r line; do
    case "$line" in PPid:*) parent=\${line#PPid:}; break;; esac
  done <<< "$snapshot"
  [[ "$parent" =~ ^[[:space:]]*[0-9]+[[:space:]]*$ ]] || exit 1
  printf '%s\\n' "$pid"
  pid=$((parent))
done`;
  try {
    const result = await runBoundedCommand("/bin/bash", ["-c", script], {}, timeoutMs);
    if (!result.success || result.timedOut) return undefined;
    return result.stdout.trim().split("\n").filter(Boolean).map(Number)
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
      !origin.tmuxPane || !TMUX_PANE_RE.test(origin.tmuxPane) ||
      origin.id !== `tmux:${origin.tmuxSocket}:${origin.tmuxServerPid}:${origin.tmuxPane}`
    ) return undefined;
  }
  if (
    origin.kind === "tty" &&
    (!origin.tty || !TTY_PATH_RE.test(origin.tty) || origin.id !== `tty:${origin.tty}`)
  ) return undefined;
  if (
    origin.kind === "session" &&
    (!origin.id.startsWith("session:") || !validTerminalSessionId(origin.id.slice(8)))
  ) return undefined;
  return origin;
}

/**
 * Identify and verify the originating terminal for the current coordinator invocation, returning
 * either the verified origin or a safe static reason explaining which verification failed.
 *
 * In tmux, verifies server socket, server pid, and pane against the live tmux server, and proves
 * ownership either via direct caller ancestry (`panePid`) or, for Codex's shared background app
 * server on Linux, via a two-pass check linking the caller's installed app-server daemon over the
 * installed control socket to a unique live standalone Codex client inside the claimed pane.
 * Outside tmux, uses the verified local tty or terminal session.
 * A tab title, tab number, inherited `TMUX_PANE`, shared server identity, or run ID alone never
 * identifies a terminal.
 */
export async function resolveTerminalOriginDetail(
  options: DirectorOptions = {},
  purpose: TerminalProofPurpose = "unique",
): Promise<TerminalOriginResolution> {
  if (options.readTerminalOrigin) {
    let origin: TerminalOrigin | undefined;
    try {
      origin = validOrigin(await options.readTerminalOrigin());
    } catch {
      return { failureReason: "supplied terminal origin could not be read" };
    }
    return origin
      ? { origin }
      : { failureReason: "supplied terminal origin is missing or invalid" };
  }
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const tmux = env("TMUX");
  const pane = env("TMUX_PANE");
  if (tmux || pane) {
    if (!tmux || !pane || !TMUX_PANE_RE.test(pane)) {
      return { failureReason: "tmux environment is incomplete or malformed" };
    }
    const parsed = parseTmuxEnv(tmux);
    if (!parsed) {
      return { failureReason: "tmux server environment is malformed" };
    }
    const probeTimeoutMs = options.terminalProbeTimeoutMs ?? DEFAULT_TERMINAL_PROBE_TIMEOUT_MS;
    const readPane = async (): Promise<
      { ok: true; info: TmuxPaneInfo } | { ok: false; failureReason: string }
    > => {
      if (options.readTmuxPane) {
        try {
          const info = await options.readTmuxPane(tmux, pane);
          return info
            ? { ok: true, info }
            : { ok: false, failureReason: "tmux pane lookup failed" };
        } catch {
          return { ok: false, failureReason: "tmux pane lookup failed" };
        }
      }
      return await defaultReadTmuxPaneDetailed(tmux, pane, env, probeTimeoutMs);
    };
    const firstPane = await readPane();
    if (!firstPane.ok) {
      return { failureReason: firstPane.failureReason };
    }
    const info = firstPane.info;
    const [expectedSocket, observedSocket] = await Promise.all([
      canonicalPath(parsed.socketPath),
      canonicalPath(info.socketPath),
    ]);
    if (
      expectedSocket !== observedSocket || info.serverPid !== parsed.serverPid ||
      info.paneId !== pane || !TTY_PATH_RE.test(info.paneTty)
    ) {
      return { failureReason: "tmux pane does not match the claimed tmux server or tty" };
    }
    const origin: TerminalOrigin = {
      kind: "tmux",
      id: `tmux:${observedSocket}:${info.serverPid}:${info.paneId}`,
      tmuxSocket: observedSocket,
      tmuxServerPid: info.serverPid,
      tmuxPane: info.paneId,
      tty: info.paneTty,
    };
    let siblingListings: Map<string, NativeListing> | undefined;
    const requireOwnershipCheck = Boolean(
      options.readCallerPids || options.verifySharedCodexTerminal ||
        (!options.readCallerAncestry && !options.readTmuxPane),
    );
    if (requireOwnershipCheck) {
      let pids: number[] | undefined;
      try {
        pids = options.readCallerPids
          ? await options.readCallerPids()
          : await defaultReadCallerPids(probeTimeoutMs);
      } catch {
        pids = undefined;
      }
      if (!pids) {
        return { failureReason: "caller process ancestry could not be read" };
      }
      if (!info.panePid || !Number.isSafeInteger(info.panePid) || info.panePid <= 0) {
        return { failureReason: "tmux pane process ID is missing" };
      }
      if (pids.includes(info.panePid)) {
        return { origin };
      }
      const threadId = env("CODEX_THREAD_ID");
      const isCodexOnlyCaller = Boolean(threadId) &&
        !env("CLAUDECODE") &&
        !env("CLAUDE_CODE_SESSION_ID") &&
        !isAgySession({ ...options, env });
      if (!isCodexOnlyCaller) {
        return { failureReason: "caller process is outside the claimed tmux pane" };
      }
      if (!CODEX_UUID_RE.test(threadId!)) {
        return { failureReason: "Codex thread identifier is malformed" };
      }
      const canUseProductionSharedVerifier = !options.readCallerAncestry &&
        !options.readTmuxPane && !options.readCallerPids;
      if (!options.verifySharedCodexTerminal && !canUseProductionSharedVerifier) {
        return { failureReason: "caller process is outside the claimed tmux pane" };
      }
      const home = env("HOME");
      if (
        !options.verifySharedCodexTerminal &&
        (!home || !home.startsWith("/") || /[\r\n\0]/.test(home))
      ) {
        return { failureReason: "Codex installation directory cannot be determined" };
      }
      const verifyShared = (
        targetPane: TmuxPaneInfo,
        expectedPairingKey?: string,
      ): Promise<SharedCodexTerminalCheck> =>
        options.verifySharedCodexTerminal
          ? options.verifySharedCodexTerminal(targetPane, expectedPairingKey, threadId!, purpose)
          : defaultVerifySharedCodexTerminal(
            home!,
            observedSocket,
            targetPane,
            threadId!,
            env,
            probeTimeoutMs,
            purpose,
            expectedPairingKey,
          );
      const siblingFailureCodes = new Set([
        "thread_binding_ambiguous",
        "sibling_lock_unreadable",
        "sibling_lock_competing",
        "verification_changed",
      ]);
      const failedShared = (failureReason: string, siblingUncertain: boolean) => ({
        failureReason,
        ...(purpose === "capacity" && siblingUncertain ? { capacityBlocked: true } : {}),
      });
      let firstCheck: SharedCodexTerminalCheck;
      try {
        firstCheck = await verifyShared(info);
      } catch {
        return { failureReason: "shared Codex server terminal verification could not be read" };
      }
      if (!firstCheck.ok) {
        return failedShared(
          firstCheck.failureReason ?? "shared Codex server terminal verification failed",
          siblingFailureCodes.has(firstCheck.failureCode ?? ""),
        );
      }
      const sawSiblings = (firstCheck.siblingThreads?.length ?? 0) > 0;
      if (!firstCheck.pairingKey) {
        return failedShared(SHARED_TERMINAL_FAILURE_REASONS.verification_changed, sawSiblings);
      }
      const secondPane = await readPane();
      if (!secondPane.ok) {
        return failedShared("tmux pane state changed during verification", sawSiblings);
      }
      const secondSocket = await canonicalPath(secondPane.info.socketPath);
      if (
        secondSocket !== observedSocket ||
        secondPane.info.serverPid !== info.serverPid ||
        secondPane.info.paneId !== info.paneId ||
        secondPane.info.paneTty !== info.paneTty ||
        secondPane.info.panePid !== info.panePid
      ) {
        return failedShared("tmux pane state changed during verification", sawSiblings);
      }
      let secondCheck: SharedCodexTerminalCheck;
      try {
        secondCheck = await verifyShared(secondPane.info, firstCheck.pairingKey);
      } catch {
        return failedShared(
          "shared Codex server terminal verification could not be read",
          sawSiblings,
        );
      }
      if (
        !secondCheck.ok || !secondCheck.pairingKey ||
        secondCheck.pairingKey !== firstCheck.pairingKey ||
        JSON.stringify(secondCheck.siblingThreads ?? []) !==
          JSON.stringify(firstCheck.siblingThreads ?? [])
      ) {
        return failedShared(
          secondCheck.failureReason ?? SHARED_TERMINAL_FAILURE_REASONS.verification_changed,
          sawSiblings || JSON.stringify(secondCheck.siblingThreads ?? []) !==
              JSON.stringify(firstCheck.siblingThreads ?? []) ||
            siblingFailureCodes.has(secondCheck.failureCode ?? ""),
        );
      }
      if (purpose === "capacity" && (secondCheck.siblingThreads?.length ?? 0) > 0) {
        siblingListings = new Map();
        try {
          for (const id of secondCheck.siblingThreads!) {
            if (!CODEX_UUID_RE.test(id) || id === threadId || siblingListings.has(id)) {
              throw new Error("invalid sibling evidence");
            }
            const siblingOptions = {
              ...options,
              env: (name: string) => name === "CODEX_THREAD_ID" ? id : env(name),
            };
            const listing = options.readNativeListing
              ? await options.readNativeListing(id, siblingOptions)
              : await readNativeListing(id, siblingOptions);
            siblingListings.set(id, listing);
          }
          const finalCheck = await verifyShared(secondPane.info, firstCheck.pairingKey);
          if (
            !finalCheck.ok || finalCheck.pairingKey !== firstCheck.pairingKey ||
            JSON.stringify(finalCheck.siblingThreads ?? []) !==
              JSON.stringify(secondCheck.siblingThreads ?? [])
          ) {
            throw new Error("sibling evidence changed");
          }
        } catch {
          throw new DirectorRefusal(
            "unreadable",
            "Sibling native worker activity cannot be verified",
          );
        }
      }
    }
    return { origin, ...(siblingListings ? { siblingListings } : {}) };
  }
  const tty = env("TTY");
  if (tty && TTY_PATH_RE.test(tty.trim())) {
    const clean = tty.trim();
    return { origin: { kind: "tty", id: `tty:${clean}`, tty: clean } };
  }
  const termSession = env("TERM_SESSION_ID");
  if (termSession !== undefined) {
    if (!/[\r\n\0]/.test(termSession) && validTerminalSessionId(termSession.trim())) {
      const clean = termSession.trim();
      return { origin: { kind: "session", id: `session:${clean}` } };
    }
    return { failureReason: "terminal session identifier is malformed" };
  }
  if (!options.env && !options.readCallerAncestry) {
    const detected = await readCodexAncestorTty();
    if (detected) return { origin: { kind: "tty", id: `tty:${detected}`, tty: detected } };
  }
  return { failureReason: "terminal environment is missing" };
}

/**
 * Identify and verify the originating terminal for the current coordinator invocation.
 * In tmux, verifies server socket, server pid, and pane against the live tmux server (and
 * caller ancestry or Codex shared-server ownership in production). Outside tmux, uses the
 * verified local tty or terminal session.
 * A tab title, tab number, or run ID alone never identifies a terminal.
 */
export async function resolveTerminalOrigin(
  options: DirectorOptions = {},
  purpose: TerminalProofPurpose = "unique",
): Promise<TerminalOrigin | undefined> {
  return (await resolveTerminalOriginDetail(options, purpose)).origin;
}

export function sameTerminalOrigin(
  a: TerminalOrigin | undefined,
  b: TerminalOrigin | undefined,
): boolean | "unknown" {
  if (!validOrigin(a) || !validOrigin(b) || !a || !b) return "unknown";
  if (a.kind !== b.kind || a.id !== b.id) return false;
  if (a.kind === "tmux") {
    return a.tmuxSocket === b.tmuxSocket && a.tmuxServerPid === b.tmuxServerPid &&
      a.tmuxPane === b.tmuxPane;
  }
  if (a.kind === "tty") return !!a.tty && a.tty === b.tty;
  return true;
}

/** Recheck a saved reservation without replacing or releasing it on uncertain evidence. */
export async function savedTerminalFailure(
  saved: TerminalOrigin | undefined,
  options: DirectorOptions,
): Promise<string | undefined> {
  if (!validOrigin(saved)) return "The saved terminal is missing or invalid";
  const current = await resolveTerminalOriginDetail(options, "capacity");
  if (!current.origin) return `Terminal origin could not be verified: ${current.failureReason}`;
  if (sameTerminalOrigin(saved, current.origin) !== true) return "The reserved terminal changed";
  return undefined;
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
  if (
    assignment.continuation &&
    (assignment.continuation.outcome?.status !== "observed" ||
      assignment.continuation.outcome.attempted)
  ) {
    return assignment.continuation.terminalOrigin;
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

export type AgyWorkerRunningState = "idle" | "running-self" | "other-busy";

/**
 * Classify live Antigravity processes for one saved worker (conversation ID + isolated checkout).
 * Returns "running-self" only when the exact saved conversation is running without conflicting
 * checkout activity, "other-busy" when another process or mismatched checkout owns the worktree,
 * and "idle" when neither the worker nor its checkout is busy. Fails closed on ambiguous processes.
 */
export async function agyWorkerRunningState(
  session: string,
  worktree: string | undefined,
  options: DirectorOptions = {},
): Promise<AgyWorkerRunningState> {
  if (!SESSION_ID_RE.test(session)) {
    throw new Error("Invalid Antigravity conversation id");
  }
  const processes = await readAgyProcesses(options);
  if (processes.length === 0) return "idle";
  const expectedCwd = worktree ? await canonicalPath(worktree) : undefined;
  let selfRunning = false;
  let otherBusy = false;
  for (const proc of processes) {
    if (expectedCwd && !proc.cwd) {
      throw new Error("Antigravity process ownership is ambiguous");
    }
    if (proc.conversationId === session) {
      if (expectedCwd && proc.cwd && await canonicalPath(proc.cwd) !== expectedCwd) {
        otherBusy = true;
      } else {
        selfRunning = true;
      }
      continue;
    }
    if (expectedCwd && proc.cwd) {
      if (await canonicalPath(proc.cwd) === expectedCwd) {
        otherBusy = true;
      }
      continue;
    }
    if (!proc.cwd && !proc.conversationId) {
      throw new Error("Antigravity process ownership is ambiguous");
    }
    if (!expectedCwd && !proc.conversationId) {
      throw new Error("Antigravity process could belong to this worker without a saved checkout");
    }
  }
  if (otherBusy) return "other-busy";
  return selfRunning ? "running-self" : "idle";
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
  return (await agyWorkerRunningState(session, worktree, options)) === "idle";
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
    if (!proc.cwd) {
      throw new Error("Antigravity process ownership is ambiguous");
    }
    if (session && proc.conversationId === session) return false;
    if (await canonicalPath(proc.cwd) === expectedCwd) return false;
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

/** Turn verified sibling listings into anonymous activity, matching a Director handoff once. */
export async function siblingNativeJobs(
  resolution: TerminalOriginResolution,
  runs: RunRecord[],
): Promise<ExternalLocalJob[]> {
  const jobs: ExternalLocalJob[] = [];
  const matchedHandoffs = new Set<string>();
  for (const [sessionId, listing] of resolution.siblingListings ?? []) {
    for (const [path, status] of Object.entries(listing)) {
      if (path === "/root" || (status !== "running" && status !== "idle")) continue;
      const matches: string[] = [];
      for (const run of runs) {
        if (
          run.coordinator.sessionId !== sessionId &&
          !run.previousCoordinators.some((prev) => prev.sessionId === sessionId)
        ) continue;
        for (const assignment of run.assignments.filter(isActive)) {
          const handoff = assignment.handoffs.at(-1);
          if (!handoff || assignment.worker.tool !== "codex") continue;
          const target = assignment.skill === "fix-pr"
            ? (assignment.pullRequest?.number ?? assignment.number)
            : assignment.number;
          const task = await nativeTaskName(
            handoff.id,
            assignment.repository,
            target,
            assignment.skill,
            assignment.worker.model,
            assignment.worker.effort,
            assignment.prAction?.promptDigest,
          );
          if (path.split("/").at(-1) === task) matches.push(handoff.id);
        }
      }
      if (matches.length > 1) throw new Error("Sibling native worker ownership is ambiguous");
      const handoffId = matches[0];
      const firstMatch = handoffId && !matchedHandoffs.has(handoffId);
      if (handoffId) matchedHandoffs.add(handoffId);
      jobs.push({
        id: `sibling-native-${jobs.length}`,
        tool: "helper",
        siblingNative: true,
        ...(firstMatch ? { handoffId } : {}),
        terminalOrigin: resolution.origin,
      });
    }
  }
  return jobs;
}

/** Convert a legacy string[] native worker list into a NativeListing where each entry is "running". */
export function nativeWorkersToListing(workers: readonly string[]): NativeListing {
  const listing: NativeListing = { "/root": "running" };
  for (const name of workers) {
    if (name !== "/root") listing[name] = "running";
  }
  return listing;
}

function summarizeJobKinds(jobs: CountedLiveJob[]): string[] {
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
  return parts;
}

function summarizeWaitReason(
  jobs: CountedLiveJob[],
  uncertainJobs: CountedLiveJob[],
  originFailure?: string,
): string | undefined {
  const details: string[] = [];
  const local = summarizeJobKinds(jobs);
  const possible = summarizeJobKinds(uncertainJobs).map((part) =>
    part.replace("live local", "live")
  );
  if (local.length) details.push(`Blocked by ${local.join(", ")} in this terminal`);
  if (possible.length) details.push(`${possible.join(", ")} could belong here`);
  for (const job of [...jobs, ...uncertainJobs]) {
    if (job.holdReason) details.push(job.summary);
  }
  if (originFailure) details.push(`Terminal origin could not be verified (${originFailure})`);
  return details.length ? details.join("; ") : undefined;
}

export interface CountTerminalJobsInput {
  options?: DirectorOptions;
  currentTerminal?: TerminalOrigin;
  /** Safe static reason explaining why `currentTerminal` could not be verified. */
  terminalOriginFailure?: string;
  /** Shared sibling membership is uncertain, so a place cannot be granted. */
  capacityBlocked?: boolean;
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
  return (await surveyTerminalJobs(input, true)).report;
}

/**
 * Attempts seen running, by `runId\0key`. An attempt is {@link ORIGINAL_ATTEMPT}, a continuation's
 * id, or {@link UNATTRIBUTED} for activity that belongs to the assignment without naming one.
 */
export type ObservedAttempts = Map<string, Set<string>>;
const ORIGINAL_ATTEMPT = "original turn";
const UNATTRIBUTED = "unattributed activity";
const activityKey = (run: RunRecord, assignment: Assignment) =>
  `${run.runId}\0${assignment.key.toLowerCase()}`;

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

/**
 * Refuse to exclude or re-launch a pending handoff if unfiltered native or external activity
 * already shows that exact handoff running. Holds the existing reservation and issues no launch.
 */
export async function verifyPendingClaimNotRunning(input: {
  runs: RunRecord[];
  exclude: ReservationExclusion;
  coordinatorSessionId: string;
  nativeListing: NativeListing;
  externalJobs: ExternalLocalJob[];
}): Promise<void> {
  if (!input.exclude.onlyIntended) return;
  const run = input.runs.find((item) => item.runId === input.exclude.runId);
  if (!run) return;
  const assignment = activeAssignment(run, input.exclude.key);
  const handoff = assignment?.handoffs.at(-1);
  if (
    !assignment || !handoff || assignment.status !== "intended" ||
    (input.exclude.handoffId && handoff.id !== input.exclude.handoffId)
  ) return;

  let task: string | undefined;
  if (assignment.worker.tool === "codex") {
    const targetNumber = assignment.skill === "fix-pr"
      ? (assignment.pullRequest?.number ?? assignment.number)
      : assignment.number;
    task = await nativeTaskName(
      handoff.id,
      assignment.repository,
      targetNumber,
      assignment.skill,
      assignment.worker.model,
      assignment.worker.effort,
      assignment.prAction?.promptDigest,
    );
    const matchesNative = Object.entries(input.nativeListing).some(([path, status]) =>
      path !== "/root" && path.split("/").at(-1) === task &&
      (status === "running" || status === "idle")
    );
    if (matchesNative) {
      throw new DirectorRefusal(
        "conflict",
        `Pending handoff ${handoff.id} on ${assignment.key} is already running as a native worker; holding the existing reservation`,
      );
    }
  }

  const checkout = assignment.worktree ?? handoff.started?.worktree ??
    assignment.prAction?.worktree;
  const canonicalCheckout = checkout ? await canonicalPath(checkout) : undefined;
  for (const ext of input.externalJobs) {
    const matchesHandoff = !!ext.handoffId && ext.handoffId === handoff.id;
    const matchesNativePath = !!task && !!ext.nativePath &&
      ext.nativePath.split("/").at(-1) === task;
    const matchesCheckout = !!canonicalCheckout && !!ext.worktree &&
      ext.tool === assignment.worker.tool &&
      sameTerminalOrigin(assignmentOrigin(assignment), ext.terminalOrigin) !== false &&
      await canonicalPath(ext.worktree) === canonicalCheckout;
    if (matchesHandoff || matchesNativePath || matchesCheckout) {
      throw new DirectorRefusal(
        "conflict",
        `Pending handoff ${handoff.id} on ${assignment.key} already has live external worker activity; holding the existing reservation`,
      );
    }
  }
}

async function surveyTerminalJobs(
  input: CountTerminalJobsInput,
  recover = false,
): Promise<{ report: TerminalCapacityReport; observed: ObservedAttempts }> {
  input = { ...input, currentTerminal: validOrigin(input.currentTerminal) };
  const observed: ObservedAttempts = new Map();
  const limit = Math.max(
    0,
    Math.min(DIRECTOR_TERMINAL_LIMIT, input.budget ?? DIRECTOR_TERMINAL_LIMIT),
  );
  const counted = new Map<string, CountedLiveJob>();
  const uncertainCounted = new Map<string, CountedLiveJob>();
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
  const observedAssignments = new Set<string>();
  let finishedClaimCount = 0;

  for (const run of input.runs) {
    for (const assignment of run.assignments.filter(isActive)) {
      const handoff = assignment.handoffs.at(-1);
      if (!handoff) continue;

      if (excludedReservation(run, assignment, input.exclude)) {
        // Only suppress a non-intended excluded handoff's already-known native path; a pending
        // intended handoff with a running native worker is never hidden as represented.
        if (
          !input.exclude?.onlyIntended &&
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
        [assignment.continuation, ...priorContinuationReservations(assignment)]
          .flatMap((item) => item ? [item.id] : []),
      );
      const checkout = assignment.worktree ?? handoff.started?.worktree ??
        assignment.prAction?.worktree;
      const seen = new Set<string>(nativeStatus === "running" ? [UNATTRIBUTED] : []);
      const matchingIndices: number[] = [];
      let localNativeWorker = nativeStatus === "running" || nativeStatus === "idle";
      let observedHere = false;
      for (let i = 0; i < externalJobs.length; i++) {
        const ext = externalJobs[i];
        // A sibling listing entry names no tool. It stands for a handoff that has no native path here.
        const matches = (!!ext.handoffId && ext.handoffId === handoff.id &&
          (ext.siblingNative ? !nativePath : ext.tool === assignment.worker.tool)) ||
          (!!ext.continuationId && continuations.has(ext.continuationId)) ||
          (!!ext.nativePath && !!nativePath && ext.nativePath === nativePath) ||
          (!!ext.sessionRef && ext.tool === assignment.worker.tool &&
            sessions.has(ext.sessionRef) &&
            externalJobs.filter((other) =>
                other.tool === ext.tool && other.sessionRef === ext.sessionRef
              ).length === 1) ||
          anonymousMatches.get(i) === assignment;
        if (matches) {
          matchingIndices.push(i);
          if (sameTerminalOrigin(ext.terminalOrigin, input.currentTerminal) === true) {
            observedHere = true;
            if (ext.siblingNative) localNativeWorker = true;
          }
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
      const externalMatchesRunning = matchingIndices.length > 0;
      if (matchingIndices.length === 1) matchedExternalIndices.add(matchingIndices[0]);

      // Determine whether this assignment's worker turn is verified finished vs still live/uncertain.
      const verifiedTurn = latestVerifiedTurnStatus(assignment);
      const pendingLaunch = assignment.status === "intended" ||
        (assignment.continuation !== undefined && assignment.continuation.outcome === undefined);
      const uncertain = assignment.status === "uncertain" ||
        assignment.status === "identity-mismatch" ||
        assignment.continuation?.outcome?.status === "uncertain";

      // Whichever of several processes is the worker, one of them says that it still spends.
      if (nativeStatus === "running" || matchingIndices.length) {
        observedAssignments.add(attemptKey(run, assignment));
      }
      const contradictedByLiveProcess = nativeStatus === "running" || externalMatchesRunning;
      const verifiedFinished = !contradictedByLiveProcess && (launchRetired(assignment) ||
        (!pendingLaunch && !uncertain && verifiedTurn !== undefined));

      let holdReason: string | undefined;
      const followup = recover && assignment.skill === "fix-pr" && assignment.continuation &&
        (pendingLaunch || uncertain);
      if (followup) {
        const sharedSession = input.runs.some((r) =>
          r.assignments.some((a) =>
            a !== assignment &&
            a.worker.tool === assignment.worker.tool &&
            a.worker.sessionRef === assignment.worker.sessionRef
          )
        );
        holdReason = seen.size
          ? "matching worker activity"
          : sharedSession
          ? "worker session is ambiguous"
          : await (await import("./terminal_recovery.ts")).terminalHold(
            run,
            assignment,
            input.options ?? {},
          );
      }
      if (verifiedFinished || (followup && !holdReason)) {
        finishedClaimCount++;
        continue;
      }

      observedAssignments.add(attemptKey(run, assignment));
      // This job is live, pending launch, or uncertain. Check terminal origin.
      const origin = assignmentOrigin(assignment);
      const relation = sameTerminalOrigin(origin, input.currentTerminal);
      // A live local match still consumes a slot when the saved terminal disagrees.
      // Its listing has already been deduplicated against this handoff.
      if (relation === false && !localNativeWorker && !observedHere) {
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
      const target = input.currentTerminal &&
          (relation === true || (relation === "unknown" && localNativeWorker))
        ? counted
        : uncertainCounted;
      const title = run.pullRequests?.find((item) =>
        item.pullRequest.number === assignment.pullRequest?.number &&
        item.pullRequest.repository === assignment.repository
      )?.pullRequest.title ?? assignment.prAction?.title;
      target.set(jobId, {
        id: jobId,
        source: "handoff",
        kind: jobKind,
        runId: run.runId,
        assignmentKey: assignment.key,
        ...(holdReason ? { holdReason } : {}),
        summary: holdReason
          ? `${title ?? "Repair follow-up"} (${assignment.key}) — ${holdReason}`
          : `${assignment.key} (${assignment.worker.tool} ${assignment.worker.model}, ${jobKind})`,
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
    (input.currentTerminal ? counted : uncertainCounted).set(jobId, {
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
    if (seenExternalKeys.has(dedupKey) || counted.has(dedupKey) || uncertainCounted.has(dedupKey)) {
      continue;
    }
    seenExternalKeys.add(dedupKey);
    const kind: CountedLiveJob["kind"] = !ext.terminalOrigin && input.currentTerminal
      ? "unattributed-origin"
      : "running";
    (relation === true ? counted : uncertainCounted).set(dedupKey, {
      id: dedupKey,
      source: "external",
      kind,
      summary: `External local job ${ext.id}${ext.tool ? ` (${ext.tool})` : ""}`,
    });
  }

  const jobs = [...counted.values()];
  const uncertainJobs = [...uncertainCounted.values()];
  const occupied = jobs.length + uncertainJobs.length;
  const remaining = input.currentTerminal && !input.capacityBlocked
    ? Math.max(0, limit - occupied)
    : 0;
  const originFailure = !input.currentTerminal
    ? input.terminalOriginFailure ?? "terminal origin is missing"
    : undefined;
  const waitReason = remaining === 0
    ? summarizeWaitReason(jobs, uncertainJobs, originFailure)
    : undefined;
  const report = {
    limit,
    ...(input.currentTerminal ? { origin: input.currentTerminal } : {}),
    ...(originFailure ? { originFailure } : {}),
    occupied,
    remaining,
    jobs,
    uncertainJobs,
    elsewhereCount,
    finishedClaimCount,
    observed: observedAssignments,
    ...(waitReason ? { waitReason } : {}),
  };
  return { report, observed };
}

/** Check the same identities used by the final capacity decision, including ambiguous jobs. */
export async function readAttemptActivity(
  run: RunRecord,
  assignment: Assignment,
  options: DirectorOptions,
) {
  const coordinatorSessionId = run.coordinator.sessionId;
  const native = assignment.worker.tool === "codex";
  const resolution = await resolveTerminalOriginDetail(options, native ? "capacity" : "unique");
  if (resolution.capacityBlocked) return () => true;
  const currentTerminal = resolution.origin;
  if (native && resolution.siblingListings) {
    // After takeover the previous coordinator may still see this worker.
    // Its native task name identifies the handoff but cannot distinguish turns.
    const handoffId = assignment.handoffs.at(-1)?.id;
    const siblings = await siblingNativeJobs(resolution, [run]);
    if (handoffId && siblings.some((job) => job.handoffId === handoffId)) return () => true;
  }
  const { observed } = await surveyTerminalJobs({
    runs: [run],
    coordinatorSessionId,
    currentTerminal,
    externalJobs: await readExternalLocalJobs(currentTerminal, options),
    nativeListing: native ? await readCoordinatorNativeListing(coordinatorSessionId, options) : {},
  });
  const seen = observed.get(activityKey(run, assignment));
  return (id?: string) => seen?.has(UNATTRIBUTED) || seen?.has(id ?? ORIGINAL_ATTEMPT);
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
  for (const item of priorContinuationReservations(assignment)) {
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

const lower = (key: string) => key.toLowerCase();

/** Names one run's assignment in the set of those that were observed to be live. */
const attemptKey = ({ runId }: RunRecord, { key }: Assignment) => `${runId}\0${lower(key)}`;

/** A refused launch no longer occupies a terminal place. */
const launchRetired = (assignment: Assignment): boolean =>
  assignment.status === "intended" &&
  !!(latestReservation(assignment)?.releasedAt ?? assignment.handoffs.at(-1)?.launchRetiredAt);

/** The allowance held by an assignment's latest turn. */
export const latestReservation = ({ continuation, handoffs }: Assignment) =>
  continuation?.allowanceReservation ?? handoffs.at(-1)?.allowanceReservation;

/** The `pr:` key of the pull request that an assignment works on, once it has one. */
function pullRequestKey(item: Assignment): string | undefined {
  if (item.targetKind === "pr") return lower(item.key);
  const number = item.pullRequest?.number;
  return number === undefined ? undefined : lower(assignmentKey(item.repository, number, "pr"));
}

/** A reading with the moments between which it was made. */
interface TimedReading extends PullRequestReading {
  from: number;
  to: number;
}

/**
 * The verified readings of the pull request `pr` that no later one replaced, across all runs, or one
 * that saw it merged. A read takes time, so only one that began after another ended replaces it.
 */
function currentReadings(runs: RunRecord[], pr: string): TimedReading[] {
  const all: TimedReading[] = [];
  const add = (run: RunRecord, reading: PullRequestReading | undefined) => {
    if (!reading) return;
    // No read can end after its run was saved. An unknown or impossible time makes a closed answer
    // useless, because it may be older than a reopening, and leaves an open one possible throughout.
    const saved = Date.parse(run.updatedAt);
    let [from, to] = [reading.readAt, reading.refreshedAt].map((time) => Date.parse(time ?? ""));
    if (!(to <= saved)) to = NaN;
    // Only a complete interval can show that a read came after another one.
    if (!(from <= to)) from = NaN;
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
  if (merged) return [merged];
  const latest = all.reduce((start, { from }) => Math.max(start, from), -Infinity);
  return all.filter(({ to }) => !(to < latest));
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
  const readings = pr ? currentReadings(runs, pr) : [];
  if (readings.some(({ state }) => state === "merged")) return true;
  // Director may read the worker's own refs after the work ended. That read replaces one that ended
  // before it began, and is replaced by one that began after it ended.
  const [began, confirmed] = [pullRequest?.readAt, pullRequest?.refreshedAt].map((time) =>
    Math.max(since, Date.parse(time ?? "") || since)
  );
  const worked: Partial<PullRequestReading> = {
    head: pullRequest?.verifiedHead,
    baseBranch: pullRequest?.baseBranch ?? prAction?.baseBranch,
    baseTip: pullRequest?.baseTip ?? prAction?.baseTip,
  };
  // Everything that may still be true of an open pull request needs its review.
  const targets = [
    ...readings.filter(({ state, to }) => state === "open" && to >= began),
    ...(readings.some(({ from }) => from > confirmed) ? [] : [worked]),
  ];
  if (!targets.length) return true;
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
type ReviewCommitment = Pick<AllowanceReservation, "allowances" | "minimums">;

/** Shared worker/reviewer allowances have no worker-only release timestamp. */
function reviewTurnEnd(assignment: Assignment, attemptId: string): string | undefined {
  if (attemptId === ORIGINAL_ATTEMPT) {
    const outcome = assignment.handoffs.at(-1)?.outcome;
    return outcome?.status === "dispatched" && outcome.turnStatus ? outcome.recordedAt : undefined;
  }
  const turn = assignment.continuation?.id === attemptId
    ? assignment.continuation
    : assignment.previousContinuations?.find(({ id }) => id === attemptId);
  const outcome = turn?.outcome;
  return outcome?.status === "observed" && outcome.attempted && outcome.turnStatus
    ? outcome.recordedAt
    : undefined;
}

function hasNamedReviewer(run: RunRecord, assignment: Assignment): boolean {
  return !!(routedReviewer(run, assignment) ?? assignment.prAction?.reviewer ??
    assignment.issueReviewer);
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
): ReviewCommitment & { heir?: Assignment } | undefined {
  const { skill, worker, prAction } = assignment;
  const pr = pullRequestKey(assignment);
  // An unstarted continuation cannot replace the previous turn's review estimate or end time.
  const { continuation } = assignment;
  const turn = latestAttemptedContinuation(assignment);
  const attempted = !!turn && turn === continuation;
  // After consecutive refusals the last snapshot belongs to a refused launch.
  // Use the estimate from the same turn as the verified end.
  const previous = assignment.previousContinuations?.at(-1);
  let saved = latestReservation(assignment);
  if (continuation && !attempted) {
    const delivered = previous && previous !== turn
      ? (turn ?? assignment.handoffs.at(-1))?.allowanceReservation
      : undefined;
    saved = delivered ?? continuation.heldReservation ?? saved;
  }
  // Older records can have a verified turn but only an inferred reservation.
  const reservation = saved ??
    (pr && latestVerifiedTurnStatus(assignment)
      ? attemptReservation(assignment, attempted ? "continuation" : "original")
      : undefined);
  if (!reservation) return;
  const attemptId = turn?.id ?? ORIGINAL_ATTEMPT;
  const releasedWorker = reservation.releases?.findLast((item) => item.roles.includes("worker"));
  // Only active assignments still count the whole attempt when activity is unknown.
  const heldInFull = reservation.activityUnverified && isActive(assignment);
  const endedAt = reservation.releasedAt ?? releasedWorker?.releasedAt ??
    (pr && !heldInFull ? reviewTurnEnd(assignment, attemptId) : undefined);
  const outcome = assignment.handoffs.at(-1)?.outcome;
  const finishedCodex = worker.tool === "codex" && assignment.status === "dispatched" &&
    !!worker.sessionRef && outcome?.sessionRef === worker.sessionRef &&
    outcome.reportedModel === worker.model && outcome.turnStatus !== undefined &&
    hasNamedReviewer(run, assignment);
  if (
    skill === "pr-review" || run.status === "complete" || !endedAt ||
    (!pr && !finishedCodex) ||
    ["intended", "failed", "released"].includes(assignment.status)
  ) return;
  // Discovery keeps only open, selected issues here, and Director reviews nothing outside them.
  const issues = skill === "fix-pr" ? prAction?.linkedIssues ?? [] : [assignment.key];
  const selected = run.selectedIssueRefs?.map(({ repo, number }) =>
    lower(assignmentKey(repo, number))
  );
  if (selected && issues.length && !issues.some((key) => selected.includes(lower(key)))) return;
  const since = Date.parse(endedAt);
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
  // An explicit release of a reviewer share is authoritative. A worker-only release leaves it held.
  const releasedReviewer = new Set(
    reservation.releases?.filter((item) => item.roles.includes("reviewer")).map((item) =>
      item.allowance
    ),
  );
  const others = reservation.allowances.filter((name) => name !== own);
  const allowances = (named.length ? named : others.length ? others : ["codex" as const])
    .filter((name) => !releasedReviewer.has(name));
  return allowances.length ? { ...share, allowances } : undefined;
}

/**
 * What one attempt can still spend. A released share contributes nothing unless the attempt is seen
 * running or a later unresolved result shows it may have started. A verified end settles the
 * worker's own share. Once there is a PR, pendingReviewShare alone accounts for its review,
 * including settlement, a claim for that PR and a review already in progress.
 */
function attemptCommitments(
  run: RunRecord,
  assignment: Assignment,
  attempt: Attempt,
  running: boolean,
): Commitment[] {
  const handoffId = assignment.handoffs.at(-1)!.id;
  const { reservation, ended, unresolvedAt } = attempt;
  const stopped = ended && !running && !reservation.activityUnverified;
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
    else if (stopped) {
      outstanding = !pullRequestKey(assignment) && roles.includes("reviewer");
    } else outstanding = true;
    if (!outstanding) continue;
    const amount = reservation.minimums?.[allowance];
    result.push({
      allowance,
      ...(typeof amount === "number" && Number.isFinite(amount) && amount > 0 ? { amount } : {}),
      reviewerOnly: stopped || !roles.includes("worker"),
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
  // A delivered turn replaces a named review estimate. Without a named reviewer,
  // keep the largest prior estimate. Refusals after delivery never resize it.
  const reviewId = latestAttemptedContinuation(assignment)?.id ?? ORIGINAL_ATTEMPT;
  const reviewIndex = attempts.findIndex((attempt) => attempt.id === reviewId);
  const review = attempts[reviewIndex];
  const named = hasNamedReviewer(run, assignment);
  const all = attempts.flatMap((attempt, index) => {
    const running = observed.has(attempt.id);
    // A legacy whole-reservation release can leave the follow-up as the only evidence.
    if (
      review?.ended && !review.reservation.releasedAt &&
      (index > reviewIndex || (named && index < reviewIndex)) &&
      attempt.ended && !running && !attempt.reservation.activityUnverified
    ) return [];
    return attemptCommitments(run, assignment, attempt, running);
  });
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
  const review = pendingReviewShare(input.runs, run, assignment);
  const heldReview = review?.heir ? undefined : review;
  if (heldReview) ensureReviewShare(next, heldReview);
  return new Map(reservation.allowances.map((allowance) => {
    const commitments = next.filter((item) => item.allowance === allowance);
    // A continuation with the very same unsized review adds no second demand on that
    // allowance. Keep it unsized for every competing assignment. An unknown worker or
    // a proposed estimate that would hide the unknown cost still blocks the launch.
    if (
      commitments.length === 1 && commitments[0].reviewerOnly &&
      reservation.minimums?.[allowance] === undefined && commitments[0].amount === undefined
    ) {
      return [allowance, undefined];
    }
    const amounts = commitments.map((item) => item.amount);
    const total = amounts.reduce<number | undefined>(
      (sum, amount) => sum === undefined || amount === undefined ? undefined : sum + amount,
      0,
    );
    return [
      allowance,
      total ?? (held.some((item) => item.allowance === allowance) ||
          (heldReview?.allowances.includes(allowance) &&
            reservation.minimums?.[allowance] !== undefined)
        ? "unknown"
        : undefined),
    ];
  }));
}

const allowanceTotals = (): Record<DirectorAllowance, number> => ({
  codex: 0,
  "claude-code": 0,
  "agy-gemini": 0,
  "agy-claude-gpt": 0,
});

function normalizeObserved(
  observed: ObservedAttempts | ReadonlySet<string>,
): ObservedAttempts {
  if (observed instanceof Map) return observed;
  const map: ObservedAttempts = new Map();
  for (const key of observed) {
    map.set(key, new Set([UNATTRIBUTED]));
  }
  return map;
}

/** A pending review may overlap a successor, but never reduce an earlier live attempt. */
function ensureReviewShare(items: Commitment[], share: ReviewCommitment): void {
  for (const allowance of share.allowances) {
    const existing = items.filter((item) => item.allowance === allowance);
    const required = share.minimums?.[allowance];
    if (existing.some((item) => item.amount === undefined)) continue;
    if (!existing.length) {
      items.push({
        allowance,
        ...(required === undefined ? {} : { amount: required }),
        reviewerOnly: true,
      });
      continue;
    }
    const covered = existing.reduce((sum, item) => sum + (item.amount ?? 0), 0);
    const target = existing.find((item) => item.reviewerOnly) ?? existing[0];
    if (required === undefined) delete target.amount;
    else if (required > covered) {
      const others = existing.filter((item) => item !== target).reduce(
        (sum, item) => sum + (item.amount ?? 0),
        0,
      );
      target.amount = required - others;
    }
  }
}

/**
 * Sum the outstanding allowance commitments across all runs. `observed` holds the attempts seen
 * running now; {@link readReservedAllowances} supplies it.
 */
export function activeAllowanceReservations(
  runs: RunRecord[],
  exclude?: ReservationExclusion,
  observed: ObservedAttempts | ReadonlySet<string> = new Map(),
): ReservedAllowances {
  const seenMap = normalizeObserved(observed);
  const counts = allowanceTotals(), minimums = allowanceTotals(), unsized = allowanceTotals();
  const held = new Map<Assignment, Commitment[]>();
  const handedOver: [Assignment, Assignment, ReviewCommitment][] = [];
  for (const run of runs) {
    for (const assignment of run.assignments) {
      if (excludedReservation(run, assignment, exclude)) continue;
      const seen = seenMap.get(activityKey(run, assignment));
      const commitments = isActive(assignment) && (!launchRetired(assignment) || !!seen?.size)
        ? withOneReview(attemptsCommitments(run, assignment, seen))
        : [];
      if (commitments.length) held.set(assignment, commitments);
      const pr = pullRequestKey(assignment);
      if (exclude && pr === lower(exclude.key)) continue;
      const share = pendingReviewShare(runs, run, assignment);
      if (!share) continue;
      if (share.heir) handedOver.push([assignment, share.heir, share]);
      else {
        const own = held.get(assignment) ?? [];
        ensureReviewShare(own, share);
        held.set(assignment, own);
      }
    }
  }
  for (const [prior, heir, share] of handedOver) {
    const own = held.get(heir);
    if (!own) continue;
    ensureReviewShare(own, share);
    const previous = held.get(prior);
    if (previous) {
      held.set(
        prior,
        previous.filter((item) => !item.reviewerOnly || !share.allowances.includes(item.allowance)),
      );
    }
  }
  for (const commitments of held.values()) {
    for (const { allowance, amount } of commitments) {
      counts[allowance]++;
      if (amount === undefined) unsized[allowance]++;
      else minimums[allowance] += amount;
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

/** Read current remaining balance fractions for `allowances`, using injected overrides when present. */
export async function readLaunchBalances(
  allowances: readonly DirectorAllowance[],
  options: DirectorOptions = {},
): Promise<Partial<Record<DirectorAllowance, number[]>>> {
  if (options.readAllowanceBalances) return await options.readAllowanceBalances();
  const [claude, codex, agy] = await Promise.all([
    allowances.includes("claude-code") ? readClaudeCapacity(options) : undefined,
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
  /** True only while `reconcile-held` checks a held pre-launch claim against a fresh plan. */
  reconcilingHold?: true;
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
  const holdingRecovery = claim.reconcilingHold === true &&
    (run.recoveryHolds?.some((item) => item.toLowerCase() === keyLower) ?? false) &&
    handoff.coordinatorGeneration !== undefined &&
    run.previousCoordinators.some((prev) => prev.generation === handoff.coordinatorGeneration);
  if (
    handoff.coordinatorGeneration === undefined ||
    (handoff.coordinatorGeneration !== run.coordinator.generation && !holdingRecovery)
  ) {
    throw new DirectorRefusal(
      "conflict",
      "The pending reservation belongs to an earlier or unverified coordinator generation",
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
  if (!reservation || reservation.inferred) {
    throw new DirectorRefusal("conflict", "The pending handoff has no saved allowance reservation");
  }
  if (reservationReleased(reservation)) {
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

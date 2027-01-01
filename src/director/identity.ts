/**
 * src/director/identity.ts — the coordinator check in "Both surfaces"
 * (`skills/director/design.md`).
 *
 * Before a run is started, resumed or changed, the running model is read from the current turn in
 * Codex or Claude Code, matched to the author roster and checked against the permitted coordinators.
 * A missing, ambiguous or ineligible identity refuses before anything is read or written, so the
 * queue and GitHub stay untouched. Worker sessions — anything not started by a person in the tool's
 * terminal — cannot coordinate.
 */
import { basename } from "@std/path";
import {
  type CodexIdentity,
  isAgySession,
  readAuthorRoster,
  readCodexIdentity,
  readCodexWorkerTurnIdentity,
  type RunningModelOptions,
} from "../shared/codex_running_model.ts";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";
import { verifyAgyIdentity } from "../../hooks/lib/agy_identity.ts";
import { resolveAntigravityTokenOwnerSync } from "../../hooks/lib/agy_session_reader.ts";
import { agyModelLabel } from "../../hooks/lib/check_agy_model.ts";
import { matchesClaudeModel } from "../../scripts/running-model.ts";
import {
  agyCallByShell,
  agyCallShells,
  type AgyListedCall,
  agyUnreadableCheck,
  newestAgyModel,
  readAgyRecord,
} from "./agy_session.ts";
import {
  callByShell,
  callingReply,
  type CallShell,
  callShells,
  currentBranch,
  type ListedCall,
  newestReply,
  readClaudeRecord,
} from "./claude_session.ts";

import { CodexTurns } from "./codex_turns.ts";
import type { CoordinatorTool, RunRecord } from "./record.ts";
import { listRuns } from "./store.ts";

/** Roster entries that may coordinate a Director run. A later model is added here, by name. */
export const PERMITTED_COORDINATORS: readonly string[] = ["GPT-6.3 Astra"];

/**
 * Exact Claude Code models that may coordinate. The roster names Opus without a version, so the
 * recorded version is checked here before it is reduced to a roster name.
 */
export const PERMITTED_CLAUDE_MODELS: readonly string[] = ["claude-opus-5-6"];

/** Model labels permitted to coordinate a Director run in Antigravity (any effort Josh chose). */
export const PERMITTED_AGY_LABELS: readonly string[] = ["Neon"];

export type { CoordinatorTool };

const CODEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKER_AGENT_PATH_RE = /^\/root\/director_[a-f0-9]{32}$/;

export type RefusalKind = "missing" | "ambiguous" | "ineligible" | "conflict" | "unreadable";

/** Why a launch was refused, in words that are safe to print outside the Director. */
export const REFUSAL_REASONS = [
  "allowance",
  "allowance-reported-out",
  "base-changed",
  "checkout-changed",
  "evidence-expired",
  "issue-changed",
  "launch-stale",
  "outage-report-unverified",
  "pull-request-changed",
  "request-changed",
  "terminal-busy",
] as const;
export type RefusalReason = typeof REFUSAL_REASONS[number];

/** A refused Director action. Nothing was written when one is thrown. */
export class DirectorRefusal extends Error {
  constructor(readonly kind: RefusalKind, message: string, readonly reason?: RefusalReason) {
    super(message);
    this.name = "DirectorRefusal";
  }
}

/** The verified coordinator: its tool, session id and the roster name of its newest turn. */
export interface CoordinatorIdentity {
  tool: CoordinatorTool;
  sessionId: string;
  author: string;
  rosterName: string;
  /** Claude Code only: the main conversation's call that is running this command. */
  call?: ListedCall;
  /** Antigravity only: the main conversation's `run_command` call that is running this command. */
  agyCall?: AgyListedCall;
  /** Antigravity only: verified transcript path from the private conversation identity record. */
  transcriptPath?: string;
}

/** The verified Codex native worker: session, parent, agent path, model, effort and active turn. */
export interface CodexWorkerIdentity {
  sessionId: string;
  parentSessionId: string;
  agentPath: string;
  model: string;
  rosterName: string;
  author: string;
  effort: string;
  turnId: string;
  completedTurns: string[];
  sessionPath: string;
  sessionText: string;
}

// Caller observations are local to one operation and never become part of a saved run.
type CallerIdentity = CoordinatorIdentity | CodexWorkerIdentity;
const callerPairs = new WeakMap<CallerIdentity, string>();

function rememberCaller<T extends CallerIdentity>(identity: T, pair?: string): T {
  if (pair) callerPairs.set(identity, pair);
  return identity;
}

/** The live caller must still match the observation made before waiting for a lock. */
export function sameCallerPair(first: CallerIdentity, second: CallerIdentity): boolean {
  return callerPairs.get(first) === callerPairs.get(second);
}

export function sameCoordinatorIdentity(a: CoordinatorIdentity, b: CoordinatorIdentity): boolean {
  return a.tool === b.tool && a.sessionId === b.sessionId && a.author === b.author &&
    sameCallerPair(a, b);
}

export function sameWorkerTurn(a: CodexWorkerIdentity, b: CodexWorkerIdentity): boolean {
  return a.sessionId === b.sessionId && a.parentSessionId === b.parentSessionId &&
    a.agentPath === b.agentPath && a.model === b.model && a.effort === b.effort &&
    a.turnId === b.turnId && sameCallerPair(a, b);
}

export interface NestedProcessInfo {
  pid: number;
  parent: number;
  name: string;
  startTime?: string;
  exe?: string;
  scriptPath?: string;
  denoCommand?: "run" | "task";
  denoTaskConfig?: string;
  denoTaskName?: string;
  wrapperMode?: string;
  wrapperBinding?: { runId: string; key: string; continuationId: string };
  directorSubcommand?: string;
}

export interface NestedProcessChain {
  chain: NestedProcessInfo[];
  verifiedPair?: string;
}

export interface NestedRouteExpectation {
  kind: "agy-resume";
  wrapperScript: string;
  directorScript: string;
  denoConfig: string;
  launcherPid: number;
  launcherStartTime: string;
  runId: string;
  key: string;
  continuationId: string;
  /** Optional fixture seam returning the structured process chain (nearest first). */
  readProcessChain?: () => Promise<NestedProcessInfo[] | NestedProcessChain>;
}

export interface CoordinatorCheckOptions extends RunningModelOptions {
  permitted?: readonly string[];
  /** Supplies process names nearest first; used by isolated process fixtures. */
  readCallerAncestry?: () => Promise<string[]>;
  /** Only the installed PR guard sets this, after reading the private launch pipe. */
  readPrLauncher?: () => Promise<PrLauncher | undefined>;
  /** Supplies this command's Claude Code shell, then others launched with it; used by fixtures. */
  readCallShells?: () => Promise<CallShell[]>;
  /** Supplies this command's Antigravity shell, then others launched with it; used by fixtures. */
  readAgyCallShells?: () => Promise<CallShell[]>;
  /** Private Antigravity identity directory override; used by isolated fixtures. */
  identityDir?: string;
  /** Diagnostic log path override whose sibling `.identities` holds private identity records. */
  recordPath?: string;
  /** Expected UID for private Antigravity identity directory verification in fixtures. */
  expectedUid?: number;
  /** Clock source for identity freshness verification in fixtures. */
  now?: () => Date;
  /** Director state directory for checking whether an Antigravity conversation is an assigned worker. */
  stateDir?: string;
  /** Verifies the exact nested installed launch route instead of direct caller names. */
  nestedRoute?: NestedRouteExpectation;
}

export function parseCallerStatus(status: string): { name: string; parent: number } {
  const name = /^Name:[ \t]*(.+)$/m.exec(status)?.[1].trim();
  const parent = /^PPid:[ \t]*(\d+)[ \t]*$/m.exec(status)?.[1];
  if (!name || !parent) throw new Error("Incomplete process ancestry");
  return { name, parent: Number(parent) };
}

interface PrLauncher {
  wrapper: number;
  pid: number;
  parent: number;
}

export function parseProcStatStartTime(stat: string): string {
  const close = stat.lastIndexOf(")");
  if (close < 0) throw new Error("Incomplete process stat");
  const fields = stat.slice(close + 1).trim().split(/\s+/);
  // Field 3 (state) is index 0; field 22 (starttime) is index 19.
  const startTime = fields[19];
  if (!startTime || !/^[0-9]+$/.test(startTime)) {
    throw new Error("Incomplete process start time");
  }
  return startTime;
}

/** Read this live Deno process's PID and procfs start time to bind a reserved nested launch. */
export async function readSelfProcessIdentity(): Promise<{ pid: number; startTime: string }> {
  const script = `cat "/proc/$PPID/stat"`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await new Deno.Command("/bin/bash", {
      args: ["-c", script],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (result.success) {
      const stat = new TextDecoder().decode(result.stdout).trim();
      return { pid: Deno.pid, startTime: parseProcStatStartTime(stat) };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Current process identity cannot be read");
}

const READ_STATUS_SH = `read_status() {
  local snapshot
  name=; parent=
  snapshot=$(<"/proc/$1/status") || return 1
  while IFS= read -r line; do
    case "$line" in Name:*) name=\${line#Name:};; PPid:*) parent=\${line#PPid:};; esac
  done <<< "$snapshot"
  name=\${name#"\${name%%[![:space:]]*}"}
  name=\${name%"\${name##*[![:space:]]}"}
  parent=\${parent#"\${parent%%[![:space:]]*}"}
  parent=\${parent%"\${parent##*[![:space:]]}"}
  [[ -n "$name" && "$parent" =~ ^[0-9]+$ ]] || return 1
}`;

const CODEX_PAIR_CHECK_SH = `if (( codex_count == 2 )); then
  near=\${codex_pids[1]}; far=\${codex_pids[2]}
  server="$HOME/.codex/packages/app-server-daemon/current/bin/codex"
  client="$HOME/.codex/packages/standalone/current/bin/codex"
  check_pair() {
    local name= parent= line
    [[ \${codex_parents[1]} == "$far" ]] || return 1
    read_status "$near" && [[ "$name" == codex && $((parent)) == "$far" ]] || return 1
    read_status "$far" && [[ "$name" == codex && $((parent)) == \${codex_parents[2]} ]] || return 1
    [[ -e "$server" && -e "$client" && ! "$server" -ef "$client" &&
       "/proc/$near/exe" -ef "$server" && "/proc/$far/exe" -ef "$client" ]]
  }
  if check_pair && check_pair; then printf 'VERIFIED_PAIR:%s:%s\\n' "$near" "$far"; fi
fi`;

/** Read structured ancestor program metadata for the nested route without emitting prompts or env. */
export async function readNestedProcessChain(): Promise<NestedProcessChain> {
  const script = `${READ_STATUS_SH}
resolve_for_pid() {
  local target="$1" p="$2"
  [ -n "$target" ] || return 1
  if [[ "$target" != /* ]]; then
    local pcwd
    pcwd=$(readlink -f "/proc/$p/cwd" 2>/dev/null || true)
    [ -n "$pcwd" ] || return 1
    target="$pcwd/$target"
  fi
  readlink -f "$target" 2>/dev/null || true
}
clean_field() {
  local v="$1"
  [[ "$v" != *$'\\t'* && "$v" != *$'\\n'* && "$v" != *$'\\r'* ]] && printf '%s' "$v"
}
pid=$PPID; skip=1; count=0; codex_count=0
while (( pid > 1 )); do
  (( count += 1 )); (( count <= 65 )) || exit 1
  read_status "$pid" || exit 1
  if (( skip )); then
    skip=0
    pid=$((parent))
    continue
  fi
  if [[ "$name" == codex ]]; then
    (( codex_count += 1 )); codex_pids[$codex_count]=$pid; codex_parents[$codex_count]=$((parent))
  fi
  stat_line=$(< "/proc/$pid/stat") || exit 1
  after=\${stat_line##*') '}
  read -r -a stat_fields <<< "$after"
  start_time="\${stat_fields[19]:-}"
  exe=$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)
  script_path=; deno_cmd=; task_cfg=; task_name=; wrap_mode=; wrap_run=; wrap_key=; wrap_cont=; dir_sub=
  if [ -r "/proc/$pid/cmdline" ]; then
    argv=()
    while IFS= read -r -d '' a; do argv+=("$a"); done < "/proc/$pid/cmdline" || true
    if [ "$name" = "bash" ] || [ "$name" = "sh" ]; then
      if [ "\${#argv[@]}" -ge 2 ] && [[ "\${argv[1]}" != -* ]]; then
        cand=$(resolve_for_pid "\${argv[1]}" "$pid")
        [ -f "$cand" ] && script_path="$cand"
        if [ "\${argv[2]:-}" = "--director-resume" ] && [ "\${#argv[@]}" -ge 6 ]; then
          wrap_mode="--director-resume"
          wrap_run=$(clean_field "\${argv[3]}")
          wrap_key=$(clean_field "\${argv[4]}")
          wrap_cont=$(clean_field "\${argv[5]}")
        fi
      fi
    elif [ "$name" = "deno" ]; then
      if [ "\${argv[1]:-}" = "run" ]; then
        deno_cmd="run"
        idx=2
        while [ "$idx" -lt "\${#argv[@]}" ]; do
          arg="\${argv[$idx]}"
          case "$arg" in
            --) idx=$((idx + 1)); break ;;
            --config|-c|--import-map|--lock|--env-file|--preload|--location|--cert|--ext|--seed|--permission-set|-P|--v8-flags)
              idx=$((idx + 2)); continue ;;
            -*)
              idx=$((idx + 1)); continue ;;
            *)
              break ;;
          esac
        done
        if [ "$idx" -lt "\${#argv[@]}" ]; then
          cand=$(resolve_for_pid "\${argv[$idx]}" "$pid")
          [ -f "$cand" ] && script_path="$cand"
          next_idx=$((idx + 1))
          if [ "$next_idx" -lt "\${#argv[@]}" ] && [[ "\${argv[$next_idx]}" =~ ^[a-z0-9-]+$ ]]; then
            dir_sub="\${argv[$next_idx]}"
          fi
        fi
      elif [ "\${argv[1]:-}" = "task" ]; then
        deno_cmd="task"
        idx=2
        task_cwd=
        while [ "$idx" -lt "\${#argv[@]}" ]; do
          arg="\${argv[$idx]}"
          case "$arg" in
            --) idx=$((idx + 1)); break ;;
            --config|-c)
              next_idx=$((idx + 1))
              [ "$next_idx" -lt "\${#argv[@]}" ] && task_cfg=$(resolve_for_pid "\${argv[$next_idx]}" "$pid")
              idx=$((idx + 2)); continue ;;
            --config=*)
              task_cfg=$(resolve_for_pid "\${arg#--config=}" "$pid")
              idx=$((idx + 1)); continue ;;
            -c=*)
              task_cfg=$(resolve_for_pid "\${arg#-c=}" "$pid")
              idx=$((idx + 1)); continue ;;
            --cwd)
              next_idx=$((idx + 1))
              [ "$next_idx" -lt "\${#argv[@]}" ] && task_cwd=$(resolve_for_pid "\${argv[$next_idx]}" "$pid")
              idx=$((idx + 2)); continue ;;
            --cwd=*)
              task_cwd=$(resolve_for_pid "\${arg#--cwd=}" "$pid")
              idx=$((idx + 1)); continue ;;
            -*)
              idx=$((idx + 1)); continue ;;
            *)
              if [[ "$arg" =~ ^[A-Za-z0-9:_-]+$ ]]; then task_name="$arg"; fi
              break ;;
          esac
        done
        if [ -z "$task_cfg" ]; then
          base_dir="\${task_cwd:-}"
          if [ -z "$base_dir" ]; then
            base_dir=$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)
          fi
          if [ -n "$base_dir" ] && [ -f "$base_dir/deno.json" ]; then
            task_cfg=$(readlink -f "$base_dir/deno.json" 2>/dev/null || true)
          fi
        fi
      fi
    fi
  fi
  printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' \
    "$pid" "$parent" "$name" "$start_time" "$(clean_field "$exe")" "$(clean_field "$script_path")" \
    "$deno_cmd" "$(clean_field "$task_cfg")" "$task_name" "$wrap_mode" "$wrap_run" "$wrap_key" \
    "$wrap_cont" "$dir_sub"
  pid=$((parent))
done
${CODEX_PAIR_CHECK_SH}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await new Deno.Command("/bin/bash", {
      args: ["-c", script],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (result.success) {
      const lines = new TextDecoder().decode(result.stdout).split("\n").filter(Boolean);
      let verifiedPair: string | undefined;
      const last = lines.at(-1);
      if (last && /^VERIFIED_PAIR:(\d+):(\d+)$/.test(last)) {
        verifiedPair = lines.pop();
      }
      const chain: NestedProcessInfo[] = lines.map((line) => {
        const [
          pidText,
          parentText,
          name,
          startTime,
          exe,
          scriptPath,
          denoCmd,
          taskCfg,
          taskName,
          wrapMode,
          wrapRun,
          wrapKey,
          wrapCont,
          dirSub,
        ] = line.split("\t");
        const pid = Number(pidText);
        const parent = Number(parentText);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parent) || !name) {
          throw new Error("Malformed process ancestry entry");
        }
        return {
          pid,
          parent,
          name,
          ...(startTime ? { startTime } : {}),
          ...(exe ? { exe } : {}),
          ...(scriptPath ? { scriptPath } : {}),
          ...(denoCmd === "run" || denoCmd === "task" ? { denoCommand: denoCmd } : {}),
          ...(taskCfg ? { denoTaskConfig: taskCfg } : {}),
          ...(taskName ? { denoTaskName: taskName } : {}),
          ...(wrapMode ? { wrapperMode: wrapMode } : {}),
          ...(wrapRun && wrapKey && wrapCont
            ? { wrapperBinding: { runId: wrapRun, key: wrapKey, continuationId: wrapCont } }
            : {}),
          ...(dirSub ? { directorSubcommand: dirSub } : {}),
        };
      });
      return { chain, ...(verifiedPair ? { verifiedPair } : {}) };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The nested calling ancestry cannot be read");
}

/** Verify the exact installed nested launch route (wrapper -> Director -> Deno task -> Codex). */
export function verifyNestedRouteChain(
  chain: NestedProcessInfo[],
  route: NestedRouteExpectation,
  verifiedPair?: string,
): string | undefined {
  const reject = (): never => {
    throw new DirectorRefusal(
      "ineligible",
      "The nested Director launch route could not be verified",
    );
  };
  if (chain.length < 3) reject();
  const codexIndices = chain.flatMap((entry, index) => entry.name === "codex" ? [index] : []);
  let paired = false;
  if (codexIndices.length === 1) {
    if (verifiedPair !== undefined) reject();
  } else if (codexIndices.length === 2) {
    const match = verifiedPair ? /^VERIFIED_PAIR:(\d+):(\d+)$/.exec(verifiedPair) : null;
    if (!match || codexIndices[1] !== codexIndices[0] + 1) reject();
    const near = chain[codexIndices[0]];
    const far = chain[codexIndices[1]];
    if (
      near.pid !== Number(match![1]) || far.pid !== Number(match![2]) ||
      near.parent !== far.pid
    ) reject();
    paired = true;
  } else {
    reject();
  }
  const codexIndex = codexIndices[0];
  if (codexIndex < 2) reject();
  for (let i = 0; i < codexIndex; i++) {
    if (chain[i].parent !== chain[i + 1].pid) reject();
  }
  // Hop 0: the installed handle-agy-tasks.sh wrapper invoked for this exact reserved continuation.
  const wrapper = chain[0];
  if (
    wrapper.name !== "bash" ||
    (wrapper.exe !== undefined && basename(wrapper.exe) !== "bash") ||
    wrapper.scriptPath !== route.wrapperScript ||
    wrapper.wrapperMode !== "--director-resume" ||
    wrapper.wrapperBinding?.runId !== route.runId ||
    wrapper.wrapperBinding?.key !== route.key ||
    wrapper.wrapperBinding?.continuationId !== route.continuationId
  ) reject();
  // Hop 1: the exact live Director process bound to this reserved attempt.
  const director = chain[1];
  if (
    director.name !== "deno" ||
    (director.exe !== undefined && basename(director.exe) !== "deno") ||
    director.pid !== route.launcherPid ||
    director.startTime !== route.launcherStartTime ||
    director.denoCommand !== "run" ||
    director.scriptPath !== route.directorScript ||
    !director.directorSubcommand ||
    !["resume-agy", "deliver-repair-target", "recover-issue-continuation"].includes(
      director.directorSubcommand,
    )
  ) reject();
  // Hops 2..codex: optional installed `deno task director` plus direct Codex shell(s) only.
  const above = chain.slice(2, codexIndex);
  let shells = above;
  if (above[0]?.name === "deno") {
    const task = above[0];
    if (
      (task.exe !== undefined && basename(task.exe) !== "deno") ||
      task.denoCommand !== "task" ||
      task.denoTaskName !== "director" ||
      task.denoTaskConfig !== route.denoConfig
    ) reject();
    shells = above.slice(1);
  }
  if (
    shells.length > 2 ||
    shells.some((entry) =>
      !["bash", "sh"].includes(entry.name) ||
      (entry.exe !== undefined && !["bash", "sh", "dash"].includes(basename(entry.exe)))
    ) ||
    shells.some((entry, i) => i > 0 && entry.name === shells[i - 1].name)
  ) reject();
  return paired ? verifiedPair : undefined;
}

/** Verify the wrapper, launcher and possible Codex pair in the same ancestry walk. */
async function callerAncestry(
  launcher?: PrLauncher,
): Promise<{ names: string[]; verifiedPair?: string }> {
  // Deno prohibits reading procfs without --allow-all, even with --allow-read=/proc. This
  // fixed script reads Name/PPid and compares file identities using Bash builtins; it never
  // reads process arguments or environments.
  const script = `${READ_STATUS_SH}
pid=$PPID; skip=1; count=0; codex_count=0
while (( pid > 1 )); do
  (( count += 1 )); (( count <= 65 )) || exit 1
  read_status "$pid" || exit 1
  if (( $# )); then
    case "$count" in
      1) [[ $((parent)) == "$1" ]] || exit 1 ;;
      2) [[ "$pid" == "$1" && $((parent)) == "$2" && "$name" == bash &&
            "/proc/$pid/exe" -ef /bin/bash && "/proc/$pid/cwd" -ef . &&
            "/proc/$pid/fd/255" -ef "$HOME/WebJamApps/web-jam-tools/scripts/handle-agy-tasks.sh" ]] || exit 1 ;;
      3) [[ "$pid" == "$2" && $((parent)) == "$3" && "$name" == deno &&
            "/proc/$pid/exe" -ef "/proc/$PPID/exe" ]] || exit 1 ;;
      4) [[ "$pid" == "$3" && "/proc/$pid/exe" -ef "/proc/$PPID/exe" ]] || exit 1 ;;
    esac
  fi
  if (( skip )); then skip=0; else
    printf 'Name:%s\\nPPid:%s\\n\\n' "$name" "$parent"
    if [[ "$name" == codex ]]; then
      (( codex_count += 1 )); codex_pids[$codex_count]=$pid; codex_parents[$codex_count]=$((parent))
    fi
  fi
  pid=$((parent))
done
(( $# == 0 || count >= 4 )) || exit 1
${CODEX_PAIR_CHECK_SH}`;
  // A vanished process is a refusal, never a retry that could accept a different chain.
  const result = await new Deno.Command("/bin/bash", {
    args: [
      "-c",
      script,
      "director-ancestry",
      ...launcher
        ? [
          String(launcher.wrapper),
          String(launcher.pid),
          String(launcher.parent),
        ]
        : [],
    ],
    stdout: "piped",
    stderr: "null",
  }).output();
  if (result.success) {
    const output = new TextDecoder().decode(result.stdout).trim();
    const marker = /VERIFIED_PAIR:(\d+):(\d+)$/.exec(output);
    const verifiedPair = marker?.[0];
    const statuses = marker ? output.slice(0, marker.index) : output;
    return {
      names: statuses.trim().split(/\n\s*\n/).filter(Boolean).map((status) =>
        parseCallerStatus(status).name
      ),
      verifiedPair,
    };
  }
  throw new Error("The calling ancestry cannot be read");
}

/** Normal shell/Deno task launch chains only. This detects accidental inherited context, not
 * hostile code running as the same user, which can also alter the session evidence. */
async function verifyCaller(
  tool: CoordinatorTool,
  options: CoordinatorCheckOptions,
  scripted = false,
): Promise<string | undefined> {
  if (options.nestedRoute) {
    let chain: NestedProcessInfo[];
    let verifiedPair: string | undefined;
    try {
      const read = await (options.nestedRoute.readProcessChain ?? readNestedProcessChain)();
      if (Array.isArray(read)) {
        chain = read;
      } else {
        chain = read.chain;
        verifiedPair = read.verifiedPair;
      }
    } catch {
      throw new DirectorRefusal("missing", "The nested calling process ancestry cannot be read");
    }
    return verifyNestedRouteChain(chain, options.nestedRoute, verifiedPair);
  }
  let names: string[];
  let verifiedPair: string | undefined;
  try {
    if (options.readPrLauncher) {
      const launcher = await options.readPrLauncher();
      if (!launcher) throw new Error("Missing launch binding");
      ({ names, verifiedPair } = await callerAncestry(launcher));
      // Keep the direct caller checks above the two verified wrapper and launcher processes.
      names = names.slice(2);
    } else if (options.readCallerAncestry) names = await options.readCallerAncestry();
    else ({ names, verifiedPair } = await callerAncestry());
  } catch {
    throw new DirectorRefusal("missing", "The calling process ancestry cannot be read");
  }
  const host = tool === "codex" ? "codex" : tool === "agy" ? "agy" : "claude";
  // A Claude Code or Antigravity worker keeps no record of the tool that launched it, so none may stand above it.
  const refusedAbove = tool === "codex" ? ["codex"] : ["claude", "codex", "agy"];
  const caller = names.indexOf(host);
  const intermediaries = names.slice(0, caller);
  const paired = tool === "codex" && verifiedPair && names[caller + 1] === "codex";
  const above = names.slice(caller + (paired ? 2 : 1));
  // Antigravity's agy-skill-run.sh runs `exec bash -c` inside agy's shell, so two adjacent bash hops are normal.
  const maxIntermediaries = tool === "agy" ? 5 : 4;
  const duplicateShellForbidden = !scripted && tool !== "agy";
  if (
    caller < 0 || above.some((name) => refusedAbove.includes(name)) ||
    intermediaries.length > maxIntermediaries ||
    intermediaries.some((name) => !["deno", "bash", "sh"].includes(name)) ||
    (duplicateShellForbidden &&
      intermediaries.some((name, i) => i > 0 && name === intermediaries[i - 1]))
  ) {
    throw new DirectorRefusal(
      "ineligible",
      `The caller is not a direct ${
        tool === "codex" ? "Codex" : tool === "agy" ? "Antigravity" : "Claude Code"
      } invocation`,
    );
  }
  return paired ? verifiedPair : undefined;
}

/** How long a command waits for its own call to reach the record. Changed only by tests. */
const CLAUDE_RECORD_WAIT_MS = 5_000;
const CLAUDE_REREAD_MS = 200;

/**
 * Return this command's call in the main conversation, and the model of the reply that made it. A
 * command with no entry of its own there, such as a helper's, is refused.
 */
async function claudeCaller(
  sessionId: string,
  shells: readonly CallShell[],
  env: (name: string) => string | undefined,
  wait: number,
): Promise<{ model: unknown; call: ListedCall }> {
  const began = performance.now();
  for (;;) {
    const record = await readClaudeRecord(sessionId, env);
    const call = callByShell(record, shells);
    if (call === "ambiguous") {
      throw new DirectorRefusal(
        "ambiguous",
        "The same command was started twice at the same moment; run it again",
      );
    }
    const branch = currentBranch(record.rows);
    const caller = call && callingReply(record, branch, call);
    if (call && caller) {
      const newest = newestReply(branch);
      if ([caller.reply, newest].some((reply) => reply?.entrypoint !== "cli")) {
        throw new DirectorRefusal(
          "ineligible",
          "The Claude Code session is not running in Josh's terminal",
        );
      }
      const model = caller.reply.message?.model;
      if (model !== newest?.message?.model) {
        throw new DirectorRefusal(
          "conflict",
          "The model changed after this command started; run it again",
        );
      }
      return { model, call };
    }
    // The call is listed at once, but the reply that names its model follows when it is complete.
    if (performance.now() - began >= (call ? 6 * wait : wait)) {
      throw new DirectorRefusal(
        "missing",
        call
          ? "The reply that ran this command is not recorded yet; run it again"
          : "The main Claude Code conversation did not run this command; helpers cannot coordinate or release a draft",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, CLAUDE_REREAD_MS));
  }
}

async function verifyClaudeCoordinator(
  sessionId: string,
  options: CoordinatorCheckOptions,
  env: (name: string) => string | undefined,
): Promise<CoordinatorIdentity> {
  await verifyCaller("claude-code", options);
  let model: unknown, call: ListedCall;
  try {
    ({ model, call } = await claudeCaller(
      sessionId,
      await (options.readCallShells ?? callShells)(),
      env,
      options.recordWaitMs ?? CLAUDE_RECORD_WAIT_MS,
    ));
  } catch (error) {
    if (error instanceof DirectorRefusal) throw error;
    const message = error instanceof Error ? error.message : String(error);
    const duplicated = /; found (?!0$)\d+$/.test(message);
    throw new DirectorRefusal(
      duplicated ? "ambiguous" : "missing",
      `The coordinator's identity ${duplicated ? "is ambiguous" : "cannot be read"}: ${message}`,
    );
  }
  if (typeof model !== "string" || !PERMITTED_CLAUDE_MODELS.includes(model)) {
    throw new DirectorRefusal(
      "ineligible",
      `${
        model ?? "An unnamed model"
      } may not coordinate a Director run in Claude Code; permitted: ${
        PERMITTED_CLAUDE_MODELS.join(", ")
      }`,
    );
  }
  let entries: string[];
  try {
    entries = (await (options.readRoster ?? readAuthorRoster)()).filter((entry) =>
      matchesClaudeModel(model, entry)
    );
  } catch (error) {
    throw classify(error);
  }
  if (entries.length !== 1) {
    throw new DirectorRefusal(
      entries.length ? "ambiguous" : "ineligible",
      `${entries.length} author roster entries stand for ${model}; exactly one is required`,
    );
  }
  return {
    tool: "claude-code",
    sessionId,
    author: `Claude Code — ${entries[0]}`,
    rosterName: entries[0],
    call,
  };
}

function classify(
  error: unknown,
  role: "coordinator" | "worker" | "author" = "coordinator",
): DirectorRefusal {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /Two author roster entries|Multiple session files|Multiple active turns|Duplicate turn_id|Conflicting turn_context/
      .test(message)
  ) {
    return new DirectorRefusal("ambiguous", `The ${role}'s identity is ambiguous: ${message}`);
  }
  if (/has no author roster entry/.test(message)) {
    return new DirectorRefusal("ineligible", `The ${role} is not on the roster: ${message}`);
  }
  return new DirectorRefusal("missing", `The ${role}'s identity cannot be read: ${message}`);
}

async function verifyCodexSurface(
  options: CoordinatorCheckOptions,
  otherToolSuffix: string,
  scripted = false,
): Promise<{ env: (name: string) => string | undefined; callerPair?: string }> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (!env("CODEX_THREAD_ID")) {
    throw new DirectorRefusal(
      "missing",
      "Director runs only in a Codex session; CODEX_THREAD_ID is unset",
    );
  }
  // A worker started from the coordinator's shell inherits CODEX_THREAD_ID, so another tool's
  // own markers mean the Codex id is not this session's.
  const otherTools = [
    env("CLAUDECODE") || env("CLAUDE_CODE_SESSION_ID") ? "Claude Code" : "",
    isAgySession({ ...options, env }) ? "Antigravity" : "",
  ].filter(Boolean);
  if (otherTools.length > 0) {
    throw new DirectorRefusal(
      "ambiguous",
      `Codex and ${otherTools.join(" and ")} both claim this session; ${otherToolSuffix}`,
    );
  }
  const callerPair = await verifyCaller("codex", options, scripted);
  return { env, callerPair };
}

function isDirectorAssignedAgyWorker(
  runs: readonly RunRecord[],
  conversationId: string,
): boolean {
  return runs.some((run) =>
    run.assignments.some((assignment) => {
      if (assignment.worker.tool !== "agy") return false;
      if (assignment.worker.sessionRef === conversationId) return true;
      if (
        assignment.handoffs.some((h) =>
          h.started?.sessionRef === conversationId ||
          h.outcome?.sessionRef === conversationId ||
          h.verifiedTarget?.workerSession === conversationId ||
          h.previousVerifiedTargets?.some((t) => t.workerSession === conversationId)
        )
      ) {
        return true;
      }
      if (assignment.continuation?.external?.sessionId === conversationId) return true;
      if (
        assignment.previousContinuations?.some((c) => c.external?.sessionId === conversationId)
      ) {
        return true;
      }
      return false;
    })
  );
}

async function verifyAgyCoordinator(
  options: CoordinatorCheckOptions,
  env: (name: string) => string | undefined,
): Promise<CoordinatorIdentity> {
  if (env("CLAUDECODE") || env("CLAUDE_CODE_SESSION_ID") || env("CODEX_THREAD_ID")) {
    throw new DirectorRefusal(
      "ambiguous",
      "Antigravity and another tool both claim this session; a worker cannot coordinate",
    );
  }
  if (env("WJT_UNATTENDED") === "1") {
    throw new DirectorRefusal(
      "ineligible",
      "Check 5 (exclude workers and helpers) failed: an unattended Antigravity session cannot coordinate a Director run; type the request again as its own message",
    );
  }
  if (env("DIRECTOR_WORK_REPORT")) {
    throw new DirectorRefusal(
      "ineligible",
      "Check 5 (exclude workers and helpers) failed: an Antigravity worker conversation cannot coordinate a Director run; type the request again as its own message",
    );
  }
  // Check 1a: launched directly by the Antigravity process in Josh's terminal.
  try {
    await verifyCaller("agy", options);
  } catch (error) {
    if (!(error instanceof DirectorRefusal)) throw error;
    throw new DirectorRefusal(
      error.kind,
      error.kind === "missing"
        ? agyUnreadableCheck("1 (match the command)", error.message)
        : `Check 1 (match the command) failed: ${error.message}; type the request again as its own message`,
    );
  }
  // Check 2: verify the private conversation identity record (never the shared temp log) and Neon model.
  const identityResult = await verifyAgyIdentity({
    env,
    conversationId: options.invocationContext?.conversationId,
    modelName: options.invocationContext?.modelName,
    transcriptPath: options.invocationContext?.transcriptPath,
    identityDir: options.identityDir,
    recordPath: options.recordPath,
    expectedUid: options.expectedUid,
    now: options.now,
  });
  if (!identityResult.ok) {
    throw new DirectorRefusal(
      "missing",
      `Check 2 (model and private identity record) failed: ${identityResult.reason}; type the request again as its own message`,
    );
  }
  const { conversationId, modelName, transcriptPath } = identityResult.record;
  const label = agyModelLabel(modelName);
  if (!label || !PERMITTED_AGY_LABELS.includes(label)) {
    throw new DirectorRefusal(
      "ineligible",
      `Check 2 (model) failed: ${modelName} may not coordinate a Director run in Antigravity; only Neon is permitted`,
    );
  }
  let entries: string[];
  try {
    entries = (await (options.readRoster ?? readAuthorRoster)()).filter((entry) =>
      entry === `Gemini ${label}`
    );
  } catch (error) {
    const { kind, message } = classify(error);
    throw new DirectorRefusal(kind, agyUnreadableCheck("2 (model)", message));
  }
  if (entries.length !== 1) {
    throw new DirectorRefusal(
      entries.length ? "ambiguous" : "ineligible",
      `Check 2 (model) failed: ${entries.length} author roster entries stand for ${modelName}; exactly one is required; once the roster is corrected, type the request again as its own message`,
    );
  }
  // Check 5: exclude conversations with a parent conversation (helpers/subagents).
  let tokenOwner: string;
  try {
    tokenOwner = resolveAntigravityTokenOwnerSync({
      conversationId,
      transcriptPath,
      env,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DirectorRefusal(
      /Ambiguous/.test(message) ? "ambiguous" : "missing",
      `Check 5 (exclude workers and helpers) failed: ${message}; type the request again as its own message`,
    );
  }
  if (tokenOwner !== conversationId) {
    throw new DirectorRefusal(
      "ineligible",
      "Check 5 (exclude workers and helpers) failed: an Antigravity helper conversation with a parent conversation cannot coordinate a Director run",
    );
  }
  // Check 5: exclude conversations belonging to any Director assignment.
  const unreadableRuns = (cause: string) =>
    new DirectorRefusal(
      "unreadable",
      agyUnreadableCheck(
        "5 (exclude workers and helpers)",
        `saved Director runs cannot be read to verify this conversation is not an assigned worker: ${cause}`,
      ),
    );
  let stored: Awaited<ReturnType<typeof listRuns>>;
  try {
    stored = await listRuns({ env, stateDir: options.stateDir });
  } catch (error) {
    throw unreadableRuns(error instanceof Error ? error.message : String(error));
  }
  for (const item of stored) {
    if ("unreadable" in item) throw unreadableRuns(item.unreadable);
  }
  const runs = stored.flatMap((item) => "record" in item ? [item.record] : []);
  if (isDirectorAssignedAgyWorker(runs, conversationId)) {
    throw new DirectorRefusal(
      "ineligible",
      "Check 5 (exclude workers and helpers) failed: this Antigravity conversation belongs to a Director assignment and cannot coordinate",
    );
  }
  // Check 1b: match the running command's text and start time to one command in the main conversation.
  let record;
  try {
    record = await readAgyRecord(conversationId, env, transcriptPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DirectorRefusal(
      "missing",
      `Check 1 (match the command) failed: ${message}; type the request again as its own message`,
    );
  }
  let shells: CallShell[];
  try {
    shells = await (options.readAgyCallShells ?? agyCallShells)();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new DirectorRefusal(
      "missing",
      `Check 1 (match the command) failed: ${message}; type the request again as its own message`,
    );
  }
  const call = agyCallByShell(record, shells);
  if (call === "ambiguous") {
    throw new DirectorRefusal(
      "ambiguous",
      "Check 1 (match the command) failed: the same command was started twice at the same moment; type the request again as its own message",
    );
  }
  if (!call) {
    throw new DirectorRefusal(
      "missing",
      "Check 1 (match the command) failed: the main Antigravity conversation did not run this command; helpers and scripts cannot coordinate; type the request again as its own message",
    );
  }
  if (call.model !== undefined && agyModelLabel(call.model) !== label) {
    throw new DirectorRefusal(
      "ineligible",
      `Check 2 (model) failed: the recorded command turn used ${call.model}, not Neon`,
    );
  }
  const newest = newestAgyModel(record);
  if (newest !== undefined && agyModelLabel(newest) !== label) {
    throw new DirectorRefusal(
      "conflict",
      "Check 2 (model) failed: the Antigravity model changed away from Neon; type the request again as its own message",
    );
  }
  return {
    tool: "agy",
    sessionId: conversationId,
    author: `agy — ${entries[0]}`,
    rosterName: entries[0],
    agyCall: call,
    transcriptPath,
  };
}

/**
 * Verify that this session may coordinate a Director run. Throws a {@link DirectorRefusal} for a
 * missing, ambiguous or ineligible identity, including a session another tool also claims.
 */
export async function verifyCoordinator(
  options: CoordinatorCheckOptions = {},
): Promise<CoordinatorIdentity> {
  const read = options.env ?? ((name: string) => Deno.env.get(name));
  if (!read("CODEX_THREAD_ID")) {
    const claudeSession = read("CLAUDE_CODE_SESSION_ID");
    if (claudeSession) {
      if (isAgySession({ ...options, env: read })) {
        throw new DirectorRefusal(
          "ambiguous",
          "Claude Code and Antigravity both claim this session; a worker cannot coordinate",
        );
      }
      return await verifyClaudeCoordinator(claudeSession, options, read);
    }
    if (isAgySession({ ...options, env: read })) {
      return await verifyAgyCoordinator(options, read);
    }
    throw new DirectorRefusal(
      "missing",
      "Director runs only in a Codex, Claude Code or Antigravity session; CODEX_THREAD_ID, CLAUDE_CODE_SESSION_ID and AGY_CONVERSATION_ID are unset",
    );
  }
  const { env, callerPair } = await verifyCodexSurface(options, "a worker cannot coordinate");
  let identity;
  try {
    identity = await readCodexIdentity({ ...options, env });
  } catch (error) {
    throw classify(error, "coordinator");
  }
  if (!isHumanStartedCodexMeta(identity.sessionMeta)) {
    throw new DirectorRefusal(
      "ineligible",
      `Session ${identity.threadId} was not started by Josh in Codex; worker and helper sessions cannot coordinate a Director run`,
    );
  }
  const permitted = options.permitted ?? PERMITTED_COORDINATORS;
  if (!permitted.includes(identity.rosterName)) {
    throw new DirectorRefusal(
      "ineligible",
      `${identity.author} may not coordinate a Director run; permitted: ${permitted.join(", ")}`,
    );
  }
  const turns = new CodexTurns();
  for (const line of identity.sessionText.split("\n")) {
    if (line.trim()) turns.observe(JSON.parse(line));
  }
  // The newest model in the record is this turn's only when the turn itself shows that.
  if (!turns.legacy && turns.modelOf(turns.open) !== identity.model) {
    throw new DirectorRefusal(
      "ambiguous",
      "The Codex record does not show one model for the turn in progress; send the request again, and start a new session if that is refused too",
    );
  }
  return rememberCaller<CoordinatorIdentity>({
    tool: "codex",
    sessionId: identity.threadId,
    author: identity.author,
    rosterName: identity.rosterName,
  }, callerPair);
}

/**
 * Verify that a session Josh started is running this command in its main conversation, and name its
 * model. Any roster model may release its own draft, so this grants nothing else. The draft helper
 * runs the command for the author, so a script may stand between the two.
 */
export async function verifyDraftCaller(
  options: CoordinatorCheckOptions = {},
): Promise<{ tool: CoordinatorTool; sessionId: string; model: string }> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  const refuse = (message: string) => new DirectorRefusal("ineligible", message);
  if (env("WJT_UNATTENDED")) throw refuse("An unattended session cannot release a draft");
  if (isAgySession({ ...options, env })) {
    throw refuse("An Antigravity session cannot release a draft; only Josh can hand it over");
  }
  const claude = env("CLAUDE_CODE_SESSION_ID");
  try {
    if (claude && !env("CODEX_THREAD_ID")) {
      await verifyCaller("claude-code", options, true);
      const { model } = await claudeCaller(
        claude,
        await (options.readCallShells ?? callShells)(),
        env,
        options.recordWaitMs ?? CLAUDE_RECORD_WAIT_MS,
      );
      if (typeof model !== "string") throw refuse("The session record names no model");
      return { tool: "claude-code", sessionId: claude, model };
    }
    await verifyCodexSurface(options, "the author is ambiguous", true);
    const { sessionMeta, threadId, model } = await readCodexIdentity({ ...options, env });
    if (!isHumanStartedCodexMeta(sessionMeta)) {
      throw refuse("Only a session that Josh started can release a draft, not a helper or worker");
    }
    return { tool: "codex", sessionId: threadId, model };
  } catch (error) {
    throw error instanceof DirectorRefusal ? error : classify(error, "author");
  }
}

/**
 * Verify that this session is a depth-1 Codex native subagent worker in an active turn.
 * Grants no coordinator privileges; human-started sessions and non-Codex surfaces are refused.
 */
export async function verifyCodexWorker(
  options: CoordinatorCheckOptions = {},
): Promise<CodexWorkerIdentity> {
  const { env, callerPair } = await verifyCodexSurface(options, "worker identity is ambiguous");
  let identity;
  try {
    identity = await readCodexWorkerTurnIdentity({ ...options, env });
  } catch (error) {
    throw classify(error, "worker");
  }
  return rememberCaller({
    ...codexWorkerSpawn(identity),
    sessionId: identity.threadId,
    model: identity.model,
    rosterName: identity.rosterName,
    author: identity.author,
    effort: identity.effort,
    turnId: identity.turnId,
    completedTurns: identity.completedTurns,
    sessionPath: identity.sessionPath,
    sessionText: identity.sessionText,
  }, callerPair);
}

/** Validate historical worker metadata without treating the observer as that worker. */
export function codexWorkerSpawn(identity: CodexIdentity) {
  const meta = identity.sessionMeta;
  if (isHumanStartedCodexMeta(meta)) {
    throw new DirectorRefusal(
      "ineligible",
      `Session ${identity.threadId} is a human-started coordinator session; only a Codex worker may read worker instructions`,
    );
  }
  if (
    (meta.originator !== undefined && meta.originator !== "codex-tui") ||
    (meta.thread_source !== undefined && meta.thread_source !== "subagent")
  ) {
    throw new DirectorRefusal(
      "ineligible",
      `Session ${identity.threadId} is not a supported Codex subagent worker`,
    );
  }
  const source = meta.source as {
    subagent?: {
      thread_spawn?: {
        parent_thread_id?: unknown;
        agent_path?: unknown;
        depth?: unknown;
      };
    };
  } | undefined;
  const spawn = source?.subagent?.thread_spawn;
  const parentSessionId = spawn?.parent_thread_id;
  const agentPath = spawn?.agent_path;
  if (
    !spawn || typeof parentSessionId !== "string" || !CODEX_UUID_RE.test(parentSessionId) ||
    parentSessionId === identity.threadId ||
    typeof agentPath !== "string" || !WORKER_AGENT_PATH_RE.test(agentPath) ||
    (spawn.depth !== undefined && spawn.depth !== 1) ||
    (meta.parent_thread_id !== undefined && meta.parent_thread_id !== null &&
      meta.parent_thread_id !== parentSessionId)
  ) {
    throw new DirectorRefusal(
      "ineligible",
      `Session ${identity.threadId} lacks valid Codex worker spawn metadata`,
    );
  }
  return { parentSessionId, agentPath };
}

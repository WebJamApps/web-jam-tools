/**
 * src/director/identity.ts — the coordinator check in "Both surfaces"
 * (`~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Before a run is started, resumed or changed, the running model is read from the current turn in
 * Codex or Claude Code, matched to the author roster and checked against the permitted coordinators.
 * A missing, ambiguous or ineligible identity refuses before anything is read or written, so the
 * queue and GitHub stay untouched. Worker sessions — anything not started by a person in the tool's
 * terminal — cannot coordinate.
 */
import {
  type CodexIdentity,
  isAgySession,
  readAuthorRoster,
  readCodexIdentity,
  readCodexWorkerTurnIdentity,
  type RunningModelOptions,
} from "../shared/codex_running_model.ts";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";
import { matchesClaudeModel } from "../../scripts/running-model.ts";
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
import type { CoordinatorTool } from "./record.ts";

/** Roster entries that may coordinate a Director run. A later model is added here, by name. */
export const PERMITTED_COORDINATORS: readonly string[] = ["GPT-6.3 Astra"];

/**
 * Exact Claude Code models that may coordinate. The roster names Opus without a version, so the
 * recorded version is checked here before it is reduced to a roster name.
 */
export const PERMITTED_CLAUDE_MODELS: readonly string[] = ["claude-opus-5-6"];

export type { CoordinatorTool };

const CODEX_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKER_AGENT_PATH_RE = /^\/root\/director_[a-f0-9]{32}$/;

export type RefusalKind = "missing" | "ambiguous" | "ineligible" | "conflict" | "unreadable";

/** A refused Director action. Nothing was written when one is thrown. */
export class DirectorRefusal extends Error {
  constructor(readonly kind: RefusalKind, message: string) {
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

export interface CoordinatorCheckOptions extends RunningModelOptions {
  permitted?: readonly string[];
  /** Supplies process names nearest first; used by isolated process fixtures. */
  readCallerAncestry?: () => Promise<string[]>;
  /** Only the installed PR guard sets this, after reading the private launch pipe. */
  readPrLauncher?: () => Promise<PrLauncher | undefined>;
  /** Supplies this command's Claude Code shell, then others launched with it; used by fixtures. */
  readCallShells?: () => Promise<CallShell[]>;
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

/** Verify the wrapper, launcher and possible Codex pair in the same ancestry walk. */
async function callerAncestry(
  launcher?: PrLauncher,
): Promise<{ names: string[]; verifiedPair?: string }> {
  // Deno prohibits reading procfs without --allow-all, even with --allow-read=/proc. This
  // fixed script reads Name/PPid and compares file identities using Bash builtins; it never
  // reads process arguments or environments.
  const script = `read_status() {
  local snapshot
  name=; parent=
  snapshot=$(<"/proc/$1/status") || return 1
  while IFS= read -r line; do
    case "$line" in Name:*) name=\${line#Name:};; PPid:*) parent=\${line#PPid:};; esac
  done <<< "$snapshot"
  [[ -n "$name" && "$parent" =~ ^[[:space:]]*[0-9]+[[:space:]]*$ ]] || return 1
  name=\${name#"\${name%%[![:space:]]*}"}
}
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
if (( codex_count == 2 )); then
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
  const host = tool === "codex" ? "codex" : "claude";
  // A Claude Code worker keeps no record of the tool that launched it, so none may stand above it.
  const refusedAbove = tool === "codex" ? ["codex"] : ["claude", "codex", "agy"];
  const caller = names.indexOf(host);
  const intermediaries = names.slice(0, caller);
  const paired = tool === "codex" && verifiedPair && names[caller + 1] === "codex";
  const above = names.slice(caller + (paired ? 2 : 1));
  if (
    caller < 0 || above.some((name) => refusedAbove.includes(name)) ||
    intermediaries.length > 4 ||
    intermediaries.some((name) => !["deno", "bash", "sh"].includes(name)) ||
    (!scripted && intermediaries.some((name, i) => i > 0 && name === intermediaries[i - 1]))
  ) {
    throw new DirectorRefusal(
      "ineligible",
      `The caller is not a direct ${tool === "codex" ? "Codex" : "Claude Code"} invocation`,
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
    if (!claudeSession) {
      throw new DirectorRefusal(
        "missing",
        "Director runs only in a Codex or Claude Code session; CODEX_THREAD_ID and CLAUDE_CODE_SESSION_ID are unset",
      );
    }
    if (isAgySession({ ...options, env: read })) {
      throw new DirectorRefusal(
        "ambiguous",
        "Claude Code and Antigravity both claim this session; a worker cannot coordinate",
      );
    }
    return await verifyClaudeCoordinator(claudeSession, options, read);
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

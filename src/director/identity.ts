/**
 * src/director/identity.ts — the coordinator check in "Both surfaces"
 * (`~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Before a run is started, resumed or changed, the running model is read from the current Codex
 * turn, matched to the author roster and checked against the permitted coordinators. A missing,
 * ambiguous or ineligible identity refuses before anything is read or written, so the queue and
 * GitHub stay untouched. Worker sessions — anything not started by a person in the Codex TUI —
 * cannot coordinate.
 */
import {
  isAgySession,
  readCodexIdentity,
  readCodexWorkerTurnIdentity,
  type RunningModelOptions,
} from "../shared/codex_running_model.ts";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";

/** Roster entries that may coordinate a Director run. A later model is added here, by name. */
export const PERMITTED_COORDINATORS: readonly string[] = ["GPT-6.3 Astra"];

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

/** The verified coordinator: the Codex session id and the roster name of its newest turn. */
export interface CoordinatorIdentity {
  sessionId: string;
  author: string;
  rosterName: string;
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

export interface CoordinatorCheckOptions extends RunningModelOptions {
  permitted?: readonly string[];
  /** Supplies process names nearest first; used by isolated process fixtures. */
  readCallerAncestry?: () => Promise<string[]>;
}

export function parseCallerStatus(status: string): { name: string; parent: number } {
  const name = /^Name:[ \t]*(.+)$/m.exec(status)?.[1].trim();
  const parent = /^PPid:[ \t]*(\d+)[ \t]*$/m.exec(status)?.[1];
  if (!name || !parent) throw new Error("Incomplete process ancestry");
  return { name, parent: Number(parent) };
}

/** Read process names only, without command arguments or environment values. */
async function callerAncestry(): Promise<string[]> {
  // Deno prohibits reading procfs without --allow-all, even with --allow-read=/proc. This
  // fixed script reads only Name/PPid using Bash builtins; it never reads args or environments.
  const script = `pid=$PPID; skip=1; count=0
while (( pid > 1 )); do
  (( count += 1 )); (( count <= 65 )) || exit 1
  name=; parent=
  while IFS= read -r line; do
    case "$line" in Name:*) name=\${line#Name:};; PPid:*) parent=\${line#PPid:};; esac
  done < "/proc/$pid/status" || exit 1
  [[ -n "$name" && "$parent" =~ ^[[:space:]]*[0-9]+[[:space:]]*$ ]] || exit 1
  if (( skip )); then skip=0; else printf 'Name:%s\\nPPid:%s\\n\\n' "$name" "$parent"; fi
  pid=$((parent))
done`;
  // A process in the chain can exit while procfs is being traversed. Retry only a failed
  // complete read; each successful attempt must still pass the full ancestry validation.
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await new Deno.Command("/bin/bash", {
      args: ["-c", script],
      stdout: "piped",
      stderr: "null",
    }).output();
    if (result.success) {
      return new TextDecoder().decode(result.stdout).trim().split(/\n\s*\n/)
        .filter(Boolean).map((status) => parseCallerStatus(status).name);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The calling ancestry cannot be read");
}

/** Normal shell/Deno task launch chains only. This detects accidental inherited context, not
 * hostile code running as the same user, which can also alter the session evidence. */
async function verifyCaller(options: CoordinatorCheckOptions): Promise<void> {
  let names: string[];
  try {
    names = await (options.readCallerAncestry ?? callerAncestry)();
  } catch {
    throw new DirectorRefusal("missing", "The calling process ancestry cannot be read");
  }
  const codex = names.indexOf("codex");
  const intermediaries = names.slice(0, codex);
  if (
    codex < 0 || names.slice(codex + 1).includes("codex") || intermediaries.length > 4 ||
    intermediaries.some((name) => !["deno", "bash", "sh"].includes(name)) ||
    intermediaries.some((name, i) => i > 0 && name === intermediaries[i - 1])
  ) {
    throw new DirectorRefusal("ineligible", "The caller is not a direct Codex invocation");
  }
}

function classify(error: unknown, role: "coordinator" | "worker" = "coordinator"): DirectorRefusal {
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
): Promise<(name: string) => string | undefined> {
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
  await verifyCaller(options);
  return env;
}

/**
 * Verify that this session may coordinate a Director run. Throws a {@link DirectorRefusal} for a
 * missing, ambiguous or ineligible identity, including a session another tool also claims.
 */
export async function verifyCoordinator(
  options: CoordinatorCheckOptions = {},
): Promise<CoordinatorIdentity> {
  const env = await verifyCodexSurface(options, "a worker cannot coordinate");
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
  return { sessionId: identity.threadId, author: identity.author, rosterName: identity.rosterName };
}

/**
 * Verify that this session is a depth-1 Codex native subagent worker in an active turn.
 * Grants no coordinator privileges; human-started sessions and non-Codex surfaces are refused.
 */
export async function verifyCodexWorker(
  options: CoordinatorCheckOptions = {},
): Promise<CodexWorkerIdentity> {
  const env = await verifyCodexSurface(options, "worker identity is ambiguous");
  let identity;
  try {
    identity = await readCodexWorkerTurnIdentity({ ...options, env });
  } catch (error) {
    throw classify(error, "worker");
  }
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
  return {
    sessionId: identity.threadId,
    parentSessionId,
    agentPath,
    model: identity.model,
    rosterName: identity.rosterName,
    author: identity.author,
    effort: identity.effort,
    turnId: identity.turnId,
    completedTurns: identity.completedTurns,
    sessionPath: identity.sessionPath,
    sessionText: identity.sessionText,
  };
}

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
  type RunningModelOptions,
} from "../shared/codex_running_model.ts";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";
import { isAbsolute, resolve } from "@std/path";
import { invocationDigest } from "./invocation.ts";

/** Roster entries that may coordinate a Director run. A later model is added here, by name. */
export const PERMITTED_COORDINATORS: readonly string[] = ["GPT-6.3 Astra"];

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

export interface CoordinatorCheckOptions extends RunningModelOptions {
  permitted?: readonly string[];
  /** Supplies process names nearest first; used by isolated process fixtures. */
  readCallerAncestry?: () => Promise<string[]>;
  /** Internal guard callback: rechecks a saved, one-use nested route before each locked change. */
  verifyNestedCaller?: () => Promise<boolean>;
}

export function parseCallerStatus(status: string): { name: string; parent: number } {
  const name = /^Name:[ \t]*(.+)$/m.exec(status)?.[1].trim();
  const parent = /^PPid:[ \t]*(\d+)[ \t]*$/m.exec(status)?.[1];
  if (!name || !parent) throw new Error("Incomplete process ancestry");
  return { name, parent: Number(parent) };
}

/** Linux process identity includes the kernel start tick, so a reused PID is not the same caller. */
export interface DirectorProcessIdentity {
  pid: number;
  parent: number;
  startTick: string;
}

/** Read only process identity fields; never return command arguments or environment values. */
export async function readDirectorProcessIdentity(pid: number): Promise<DirectorProcessIdentity> {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid process identity");
  // Deno restricts procfs even with scoped read permission. Bash reads only stat fields 4 and 22.
  const script = `IFS= read -r line < "/proc/$1/stat" || exit 1
line=\${line##*) }
set -- $line
[ "$#" -ge 20 ] || exit 1
printf '%s %s\\n' "$2" "\${20}"`;
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", script, "director-process", String(pid)],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || result.stdout.length > 128) {
    throw new Error("Process identity cannot be read");
  }
  const match = /^(\d+) (\d+)\n$/.exec(new TextDecoder().decode(result.stdout));
  const parent = match ? Number(match[1]) : NaN;
  if (!match || !Number.isSafeInteger(parent) || parent < 0) {
    throw new Error("Process identity is malformed");
  }
  return { pid, parent, startTick: match[2] };
}

export interface DirectorProcessSnapshot extends DirectorProcessIdentity {
  executable: string;
  cwd: string;
  arguments: string[];
}

/** Capture one live process without exposing its arguments in errors or logs. */
export async function readDirectorProcessSnapshot(pid: number): Promise<DirectorProcessSnapshot> {
  const before = await readDirectorProcessIdentity(pid);
  const read = async (script: string, max: number): Promise<Uint8Array> => {
    const result = await new Deno.Command("/bin/bash", {
      args: ["-c", script, "director-process", String(pid)],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!result.success || result.stdout.length > max) {
      throw new Error("Process evidence cannot be read");
    }
    return result.stdout;
  };
  const [paths, command] = await Promise.all([
    read('readlink -f "/proc/$1/exe" && readlink -f "/proc/$1/cwd"', 8192),
    read('cat "/proc/$1/cmdline"', 1024 * 1024),
  ]);
  const after = await readDirectorProcessIdentity(pid);
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error("Process identity changed");
  const fields = new TextDecoder().decode(paths).split("\n");
  if (fields.length !== 3 || !fields[0].startsWith("/") || !fields[1].startsWith("/")) {
    throw new Error("Process paths are malformed");
  }
  if (!command.length || command.at(-1) !== 0) throw new Error("Process arguments are incomplete");
  const args = new TextDecoder().decode(command.subarray(0, -1)).split("\0");
  if (!args[0]) throw new Error("Process arguments are incomplete");
  return { ...before, executable: fields[0], cwd: fields[1], arguments: args };
}

/** The already-verified Director process and the exact PR handoff it launched. */
export interface DirectorPrRoute {
  launcher: DirectorProcessIdentity;
  runId: string;
  key: string;
  handoffId: string;
  model: string;
  prompt: string;
  worktree: string;
}

async function scriptMatches(
  process: DirectorProcessSnapshot,
  script: URL,
  suffix: string,
  argumentsAfterScript: string[],
): Promise<boolean> {
  const candidates = process.arguments.map((arg, index) => ({ arg, index })).filter(({ arg }) =>
    arg.endsWith(suffix)
  );
  if (candidates.length !== 1) return false;
  const { arg, index } = candidates[0];
  if (JSON.stringify(process.arguments.slice(index + 1)) !== JSON.stringify(argumentsAfterScript)) {
    return false;
  }
  try {
    return await Deno.realPath(isAbsolute(arg) ? arg : resolve(process.cwd, arg)) ===
      await Deno.realPath(script);
  } catch {
    return false;
  }
}

async function scriptArguments(
  process: DirectorProcessSnapshot,
  script: URL,
  suffix: string,
): Promise<string[] | undefined> {
  const candidates = process.arguments.map((arg, index) => ({ arg, index })).filter(({ arg }) =>
    arg.endsWith(suffix)
  );
  if (candidates.length !== 1) return undefined;
  const { arg, index } = candidates[0];
  try {
    if (
      await Deno.realPath(isAbsolute(arg) ? arg : resolve(process.cwd, arg)) !==
        await Deno.realPath(script)
    ) return undefined;
    return process.arguments.slice(index + 1);
  } catch {
    return undefined;
  }
}

export interface DirectorRepairRoute {
  launcher: DirectorProcessIdentity;
  runId: string;
  key: string;
  handoffId: string;
  continuationId: string;
  session: string;
  model: string;
  promptDigest: string;
  outerArgsDigest: string;
  worktree: string;
}

/** Bind a repair delivery to the reserved conversation and the original Director command. */
export async function verifyDirectorRepairProcessChain(
  route: DirectorRepairRoute,
  read: typeof readDirectorProcessSnapshot = readDirectorProcessSnapshot,
): Promise<boolean> {
  try {
    const guard = await read(Deno.pid), wrapper = await read(guard.parent);
    const launcher = await read(wrapper.parent);
    const deno = await Deno.realPath(Deno.execPath()), bash = await Deno.realPath("/bin/bash");
    if (
      guard.executable !== deno || wrapper.executable !== bash || launcher.executable !== deno ||
      launcher.pid !== route.launcher.pid || launcher.parent !== route.launcher.parent ||
      launcher.startTick !== route.launcher.startTick ||
      guard.cwd !== await Deno.realPath(route.worktree) || wrapper.cwd !== guard.cwd
    ) return false;
    const args = [route.runId, route.key, route.continuationId, route.session, route.model];
    if (
      !await scriptMatches(
        guard,
        new URL("./agy_resume_guard.ts", import.meta.url),
        "/agy_resume_guard.ts",
        args,
      )
    ) return false;
    const wrapperArgs = await scriptArguments(
      wrapper,
      new URL("../../scripts/handle-agy-tasks.sh", import.meta.url),
      "/handle-agy-tasks.sh",
    );
    if (
      !wrapperArgs || wrapperArgs.length !== 7 ||
      JSON.stringify(wrapperArgs.slice(0, 6)) !== JSON.stringify(["--director-resume", ...args]) ||
      await invocationDigest(wrapperArgs[6]) !== route.promptDigest
    ) return false;
    const outer = await scriptArguments(
      launcher,
      new URL("../../scripts/director.ts", import.meta.url),
      "/director.ts",
    );
    if (
      !outer || await invocationDigest(JSON.stringify(outer)) !== route.outerArgsDigest ||
      outer[1] !== route.runId || outer[2] !== route.key
    ) return false;
    return outer[0] === "resume-agy" ||
      (outer[0] === "deliver-repair-target" && outer[3] === route.handoffId);
  } catch {
    return false;
  }
}

/** Verify the exact live PR launch route, including the original launcher's PID and start tick. */
export async function verifyDirectorPrProcessChain(
  route: DirectorPrRoute,
  read: typeof readDirectorProcessSnapshot = readDirectorProcessSnapshot,
): Promise<boolean> {
  try {
    const guard = await read(Deno.pid);
    const wrapper = await read(guard.parent);
    const launcher = await read(wrapper.parent);
    const deno = await Deno.realPath(Deno.execPath());
    const bash = await Deno.realPath("/bin/bash");
    const handoff = [route.runId, route.key, route.handoffId, route.model, route.prompt];
    if (
      guard.executable !== deno || wrapper.executable !== bash || launcher.executable !== deno ||
      launcher.pid !== route.launcher.pid || launcher.startTick !== route.launcher.startTick ||
      launcher.parent !== route.launcher.parent ||
      guard.cwd !== await Deno.realPath(route.worktree) || wrapper.cwd !== guard.cwd
    ) return false;
    return await scriptMatches(
      guard,
      new URL("./agy_pr_guard.ts", import.meta.url),
      "/agy_pr_guard.ts",
      handoff,
    ) && await scriptMatches(
      wrapper,
      new URL("../../scripts/handle-agy-tasks.sh", import.meta.url),
      "/handle-agy-tasks.sh",
      ["--director-pr-action", ...handoff],
    ) && await scriptMatches(
      launcher,
      new URL("../../scripts/director.ts", import.meta.url),
      "/director.ts",
      ["launch-pr", route.runId, route.key, route.handoffId, route.prompt],
    );
  } catch {
    return false;
  }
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

function classify(error: unknown): DirectorRefusal {
  const message = error instanceof Error ? error.message : String(error);
  if (/Two author roster entries|Multiple session files/.test(message)) {
    return new DirectorRefusal("ambiguous", `The coordinator's identity is ambiguous: ${message}`);
  }
  if (/has no author roster entry/.test(message)) {
    return new DirectorRefusal("ineligible", `The coordinator is not on the roster: ${message}`);
  }
  return new DirectorRefusal("missing", `The coordinator's identity cannot be read: ${message}`);
}

/**
 * Verify that this session may coordinate a Director run. Throws a {@link DirectorRefusal} for a
 * missing, ambiguous or ineligible identity, including a session another tool also claims.
 */
export async function verifyCoordinator(
  options: CoordinatorCheckOptions = {},
): Promise<CoordinatorIdentity> {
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
      `Codex and ${otherTools.join(" and ")} both claim this session; a worker cannot coordinate`,
    );
  }
  if (options.verifyNestedCaller) {
    if (!await options.verifyNestedCaller()) {
      throw new DirectorRefusal("ineligible", "The reserved nested caller cannot be verified");
    }
  } else {
    await verifyCaller(options);
  }
  let identity;
  try {
    identity = await readCodexIdentity({ ...options, env });
  } catch (error) {
    throw classify(error);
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

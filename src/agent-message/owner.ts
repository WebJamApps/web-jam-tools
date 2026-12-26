import {
  CODEX_UUID_RE,
  findSessionFiles,
  isHumanStartedCodexMeta,
} from "../../hooks/lib/codex_session_reader.ts";
import { resolveAntigravityTokenOwnerSync } from "../../hooks/lib/agy_session_reader.ts";
import { claudeSessionRecord } from "../../scripts/running-model.ts";
import { callByShell, callShells, readClaudeRecord } from "../director/claude_session.ts";
import { resolveTerminalOriginDetail } from "../director/terminal_capacity.ts";
import type { Endpoint, Tool } from "./record.ts";
import { transcript } from "./transcript.ts";

export interface Pane {
  server: number;
  pane: number;
  tab: number;
  tty: string;
  root: number;
}

// Discover the single live agent binary (claude, codex or agy) owning this
// pane's foreground tty, emitting only tool name, PID and kernel start ticks.
// Never inspect a shell's environment or rely on a tmux window name.
const FOREGROUND = `set -eu
for tool in claude codex agy; do
  for pid in $(pgrep -x "$tool" || true); do
    [[ -O /proc/$pid && /proc/$pid/fd/0 -ef $1 ]] || continue
    read -r comm < "/proc/$pid/comm"
    [[ $comm == "$tool" ]] || continue
    IFS= read -r stat < "/proc/$pid/stat"
    read -ra fields <<< "\${stat##*) }"
    [[ \${fields[2]} == "\${fields[5]}" ]] || continue
    start=\${fields[19]}
    current=$pid
    while (( current > 1 && current != $2 )); do
      IFS= read -r stat < "/proc/$current/stat"
      read -ra f <<< "\${stat##*) }"
      current=\${f[1]}
      if (( current > 1 )); then
        read -r parent < "/proc/$current/comm"
        case $parent in claude|codex|agy) exit 1;; esac
      fi
    done
    if (( current == $2 )); then
      echo "$tool $pid $start"
    fi
  done
done`;

async function foreground(p: Pane) {
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", FOREGROUND, "owner", p.tty, String(p.root)],
    stderr: "null",
  }).output();
  const match = result.success &&
    /^(claude|codex|agy) (\d+) (\d+)\n$/.exec(new TextDecoder().decode(result.stdout));
  if (!match) throw new Error("No unique foreground owner");
  return { tool: match[1] as Tool, pid: Number(match[2]), start: match[3] };
}

function single(ids: string[]) {
  if (ids.length !== 1 || !/^[A-Za-z0-9_-]+$/.test(ids[0])) {
    throw new Error("No unique conversation");
  }
  return ids[0];
}

// Inspect exclusive advisory FLOCK locks held directly by the foreground
// process under a lock directory. Checks kernel holder PID and start ticks
// before and after scanning, and verifies each descriptor still names its
// owned non-symlink file.
const PRESENCE = `set -eu
check_start() {
  IFS= read -r stat < "/proc/$1/stat"
  read -ra fields <<< "\${stat##*) }"
  [[ \${fields[19]} == "$2" ]]
}
check_start "$1" "$2"
for info in /proc/"$1"/fdinfo/*; do
  fd="/proc/$1/fd/\${info##*/}"
  [[ -f $fd ]] || continue
  while read -r key number type mode access holder rest; do
    [[ $key == lock: && $type == FLOCK && $mode == ADVISORY &&
       $access == WRITE && $holder == "$1" ]] || continue
    path=$(readlink -- "$fd")
    [[ $path == "$3/"* ]] || continue
    [[ $path == "$3/"*.lock && -O $path && ! -L $path && $path -ef $fd ]] || exit 1
    name=\${path#"$3/"}
    [[ $name =~ ^[a-zA-Z0-9_-]+\\.lock$ ]] || exit 1
    printf '%s\\n' "\${name%.lock}"
  done < "$info"
done
check_start "$1" "$2"`;

async function heldLocks(dir: string, pid: number, start: string): Promise<string[]> {
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", PRESENCE, "presence", String(pid), start, dir],
    stderr: "null",
  }).output();
  if (!result.success) throw new Error("Unverified lock presence");
  const out = new TextDecoder().decode(result.stdout).trimEnd();
  return out ? out.split("\n") : [];
}

export async function agyId(home: string, pid: number, start: string) {
  return single(await heldLocks(home + "/.gemini/antigravity-cli/presence", pid, start));
}

export async function claudeId(home: string, pid: number, start: string) {
  const ids: string[] = [];
  const root = home + "/.claude/sessions";
  for await (const file of Deno.readDir(root)) {
    if (!file.isFile || !file.name.endsWith(".json")) continue;
    const record = JSON.parse(await Deno.readTextFile(root + "/" + file.name));
    if (
      record.pid === pid && String(record.procStart) === start &&
      typeof record.sessionId === "string"
    ) ids.push(record.sessionId);
  }
  return single(ids);
}

function assignment(snapshot: string, key: "TMUX" | "TMUX_PANE") {
  const prefix = /^(?:declare\s+-x|export)\s+(TMUX|TMUX_PANE)=(.+)$/gm;
  const values = [...snapshot.matchAll(prefix)].filter((match) => match[1] === key)
    .map((match) => match[2].replace(/^['"]|['"]$/g, ""));
  if (new Set(values).size > 1) throw new Error("Ambiguous snapshot");
  return values[0];
}

const RECOGNIZED_CODEX_SUBAGENT_KINDS = new Set([
  "collab",
  "review",
  "compact",
  "memory_consolidation",
]);

function isHelperCodexMeta(meta: Record<string, unknown>, id: string): boolean {
  if (
    (meta.originator !== undefined && meta.originator !== "codex-tui") ||
    (meta.thread_source !== undefined && meta.thread_source !== "subagent")
  ) return false;
  const source = meta.source;
  if (!source || typeof source !== "object" || Array.isArray(source)) return false;
  const sourceObj = source as Record<string, unknown>;
  const sourceKeys = Object.keys(sourceObj);
  if (sourceKeys.length !== 1 || sourceKeys[0] !== "subagent") return false;
  const topParent = meta.parent_thread_id;
  if (topParent !== undefined && topParent !== null) {
    if (typeof topParent !== "string" || !CODEX_UUID_RE.test(topParent) || topParent === id) {
      return false;
    }
  }
  const subagent = sourceObj.subagent;
  if (typeof subagent === "string") {
    return RECOGNIZED_CODEX_SUBAGENT_KINDS.has(subagent);
  }
  if (!subagent || typeof subagent !== "object" || Array.isArray(subagent)) return false;
  const subObj = subagent as Record<string, unknown>;
  const subKeys = Object.keys(subObj);
  if (subKeys.length !== 1 || subKeys[0] !== "thread_spawn") return false;
  const spawn = subObj.thread_spawn;
  if (!spawn || typeof spawn !== "object" || Array.isArray(spawn)) return false;
  const spawnObj = spawn as Record<string, unknown>;
  const spawnParent = spawnObj.parent_thread_id;
  if (typeof spawnParent !== "string" || !CODEX_UUID_RE.test(spawnParent) || spawnParent === id) {
    return false;
  }
  if (typeof topParent === "string" && topParent !== spawnParent) return false;
  if (
    spawnObj.depth !== undefined &&
    (!Number.isInteger(spawnObj.depth) || (spawnObj.depth as number) < 1)
  ) {
    return false;
  }
  return true;
}

function classifyCodexLock(raw: string, id: string): "human" | "helper" {
  const metas: Record<string, unknown>[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error("Unreadable Codex rollout");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Invalid Codex rollout");
    }
    const row = parsed as Record<string, unknown>;
    if (row.type === "session_meta") {
      if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload)) {
        throw new Error("Invalid Codex session metadata");
      }
      metas.push(row.payload as Record<string, unknown>);
    }
  }
  if (metas.length !== 1 || metas[0].id !== id) {
    throw new Error("Ambiguous Codex session metadata");
  }
  const meta = metas[0];
  if (isHumanStartedCodexMeta(meta)) return "human";
  if (isHelperCodexMeta(meta, id)) return "helper";
  throw new Error("Unclassified Codex writer lock");
}

async function humanCodexSessions(root: string, ids: string[]): Promise<string[]> {
  const human: string[] = [];
  for (const id of ids) {
    const paths = await findSessionFiles(root + "/sessions", "-" + id + ".jsonl");
    if (paths.length !== 1) throw new Error("Unclassified Codex writer lock");
    if (!(await Deno.lstat(paths[0])).isFile) throw new Error("Invalid Codex rollout path");
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(await Deno.readFile(paths[0]));
    if (classifyCodexLock(raw, id) === "human") human.push(id);
  }
  return human;
}

/** Identify a live Codex thread: first by exclusive writer lock(s) held
 * directly by the foreground process (in-process TUI, which may not write
 * shell snapshots), and otherwise by a post-launch shell snapshot naming this
 * tmux server and pane whose writer lock is held (daemon-backed TUI). */
export async function codexId(
  home: string,
  tmux: string,
  pane: number,
  start: string,
  pid?: number,
) {
  const root = home + "/.codex";
  if (pid !== undefined) {
    const held = await heldLocks(root + "/thread-writer-locks", pid, start);
    if (held.length > 0) {
      if (held.some((id) => !CODEX_UUID_RE.test(id))) throw new Error("Invalid Codex lock");
      if (held.length === 1) return single(held);
      return single(await humanCodexSessions(root, held));
    }
  }
  const latest = new Map<string, string>();
  for await (const file of Deno.readDir(root + "/shell_snapshots")) {
    const m = /^([a-f0-9-]{36})\.(\d+)\.sh$/.exec(file.name);
    if (!m || !CODEX_UUID_RE.test(m[1])) continue;
    if (!file.isFile || ![10, 13, 16, 19].includes(m[2].length)) {
      throw new Error("Unreadable snapshot");
    }
    const prior = latest.get(m[1]);
    if (!prior || m[2].padEnd(19, "0") > prior.padEnd(19, "0")) latest.set(m[1], m[2]);
  }
  const uptime = await new Deno.Command("/bin/bash", {
    args: ["-c", 'read -r secs rest < /proc/uptime && echo "$secs"'],
  }).output();
  const launched = Date.now() - Number(new TextDecoder().decode(uptime.stdout)) * 1000 +
    Number(start) * 10;
  if (!uptime.success || !Number.isFinite(launched)) throw new Error("Missing process start");
  const ids: string[] = [];
  for (const [id, stamp] of latest) {
    const path = root + "/shell_snapshots/" + id + "." + stamp + ".sh";
    if (
      Number(stamp.padEnd(13, "0").slice(0, 13)) <= launched ||
      ((await Deno.stat(path)).mtime?.getTime() ?? 0) <= launched
    ) continue;
    const snapshot = await Deno.readTextFile(path);
    if (assignment(snapshot, "TMUX") !== tmux || assignment(snapshot, "TMUX_PANE") !== "%" + pane) {
      continue;
    }
    const lock = root + "/thread-writer-locks/" + id + ".lock";
    if (!(await Deno.lstat(lock)).isFile) throw new Error("Missing writer lock");
    using file = await Deno.open(lock);
    if (!file.tryLockSync(false)) ids.push(id);
  }
  return single(ids);
}

export class Owners {
  constructor(readonly home: string, readonly tmux: string) {}

  async identify(p: Pane, caller: boolean): Promise<Endpoint> {
    const { tool, pid, start } = await foreground(p);
    const session = tool === "claude"
      ? await claudeId(this.home, pid, start)
      : tool === "codex"
      ? await codexId(this.home, this.tmux, p.pane, start, pid)
      : await agyId(this.home, pid, start);
    const owner: Endpoint = { ...p, tool, pid, start, session };
    if (caller) {
      const names = {
        claude: "CLAUDE_CODE_SESSION_ID",
        codex: "CODEX_THREAD_ID",
        agy: "AGY_CONVERSATION_ID",
      };
      const env = (key: string) => Deno.env.get(key);
      const source = (await resolveTerminalOriginDetail({ env })).origin;
      if (
        source?.kind !== "tmux" || source.tmuxPane !== "%" + p.pane ||
        source.tmuxServerPid !== p.server ||
        env(names[tool]) !== session || Object.values(names).filter((name) =>
            env(name)
          ).length !== 1
      ) throw new Error("Unverified caller");
      if (tool === "claude") {
        const call = callByShell(await readClaudeRecord(session, env), await callShells());
        if (!call || call === "ambiguous") throw new Error("Cannot verify top-level call");
      }
    }
    await this.read(owner);
    return owner;
  }

  async read(owner: Endpoint) {
    const { tool, session } = owner;
    let path: string;
    if (tool === "claude") path = await claudeSessionRecord(session, this.home);
    else if (tool === "codex") {
      const paths = await findSessionFiles(
        this.home + "/.codex/sessions",
        "-" + session + ".jsonl",
      );
      if (paths.length !== 1) throw new Error("Ambiguous Codex thread");
      path = paths[0];
    } else {
      path = this.home + "/.gemini/antigravity-cli/brain/" + session +
        "/.system_generated/logs/transcript.jsonl";
      if (
        resolveAntigravityTokenOwnerSync({ conversationId: session, transcriptPath: path }) !==
          session
      ) throw new Error("Not top-level");
    }
    if (!(await Deno.lstat(path)).isFile) throw new Error("No original transcript");
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(await Deno.readFile(path));
    return transcript(owner, raw);
  }
}

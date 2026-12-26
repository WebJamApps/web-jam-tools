import { findSessionFiles } from "../../hooks/lib/codex_session_reader.ts";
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
  tool: Tool;
  tty: string;
  root: number;
}

// Only emit a foreground process number and kernel start ticks. Never inspect
// a shell's environment or use a tmux window name as evidence of ownership.
const FOREGROUND = `set -eu
for pid in $(pgrep -x "$1"); do
  [[ -O /proc/$pid && /proc/$pid/fd/0 -ef $2 ]] || continue
  IFS= read -r stat < "/proc/$pid/stat"
  read -ra fields <<< "\${stat##*) }"
  [[ \${fields[2]} == "\${fields[5]}" ]] || continue
  start=\${fields[19]}
  current=$pid
  while (( current > 1 && current != $3 )); do
    IFS= read -r stat < "/proc/$current/stat"
    read -ra f <<< "\${stat##*) }"
    current=\${f[1]}
    if (( current > 1 )); then
      read -r parent < "/proc/$current/comm"
      case $parent in claude|codex|agy) exit 1;; esac
    fi
  done
  if (( current == $3 )); then
    echo "$pid $start"
  fi
done`;

async function foreground(p: Pane) {
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", FOREGROUND, "owner", p.tool, p.tty, String(p.root)],
    stderr: "null",
  }).output();
  const match = result.success && /^(\d+) (\d+)\n$/.exec(new TextDecoder().decode(result.stdout));
  if (!match) throw new Error("No unique foreground owner");
  return { pid: Number(match[1]), start: match[2] };
}

function single(ids: string[]) {
  if (ids.length !== 1 || !/^[A-Za-z0-9_-]+$/.test(ids[0])) {
    throw new Error("No unique conversation");
  }
  return ids[0];
}

// Interactive agy has no --conversation argument. Its live conversation
// owns an exclusive presence lock. Check the kernel's holder PID and start
// ticks, and verify that the descriptor still names the original file.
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

export async function agyId(home: string, pid: number, start: string) {
  const dir = home + "/.gemini/antigravity-cli/presence";
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", PRESENCE, "presence", String(pid), start, dir],
    stderr: "null",
  }).output();
  if (!result.success) throw new Error("Unverified agy presence");
  return single(new TextDecoder().decode(result.stdout).trimEnd().split("\n"));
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

/** The latest shell snapshot of a live thread must name this server and pane
 * and must have been taken after the foreground client started. */
export async function codexId(home: string, tmux: string, pane: number, start: string) {
  const root = home + "/.codex";
  const latest = new Map<string, string>();
  for await (const file of Deno.readDir(root + "/shell_snapshots")) {
    const m = /^([a-f0-9-]{36})\.(\d+)\.sh$/.exec(file.name);
    if (!m) continue;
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
    const { pid, start } = await foreground(p);
    const session = p.tool === "claude"
      ? await claudeId(this.home, pid, start)
      : p.tool === "codex"
      ? await codexId(this.home, this.tmux, p.pane, start)
      : await agyId(this.home, pid, start);
    const owner = { ...p, pid, start, session };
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
        env(names[p.tool]) !== session || Object.values(names).filter((name) =>
            env(name)
          ).length !== 1
      ) throw new Error("Unverified caller");
      if (p.tool === "claude") {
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

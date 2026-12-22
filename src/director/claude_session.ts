/**
 * src/director/claude_session.ts — what a Claude Code session records about a Director caller
 * ("Starting Director with Astra or Opus" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * A helper runs its commands under the main session's process and session ID, so neither one shows
 * who called. Claude Code lists each command of the main conversation in its record just before it
 * starts the command's shell, and never lists a helper's. So a command is the main conversation's
 * only when its own shell matches one of those entries by launch time and text.
 */
import {
  parseTranscriptJsonl,
  type TranscriptEntry,
} from "../../hooks/lib/select_transcript_entry.ts";
import { claudeSessionRecord } from "../../scripts/running-model.ts";

/** A record being appended to can end in part of a line, so it is read again a few times. */
const READS = 5;
const REREAD_MS = 50;

/** Measured on 2.1.356: a shell starts 11–22 ms after its entry. The clocks are read in 10 ms steps. */
const LAUNCH_EARLY_MS = 30;
const LAUNCH_LATE_MS = 250;

type Env = (name: string) => string | undefined;

export interface ClaudeRecord {
  sessionId: string;
  path: string;
  rows: TranscriptEntry[];
}

/** A shell that Claude Code started for one command. */
export interface CallShell {
  launchedAt: number;
  /** Its full argument text, used only for comparison and never printed. */
  args: string;
}

// Deno cannot read procfs without --allow-all, so this fixed script does. It prints this command's
// shell first, then only the shells that the same Claude Code process started within a second of
// it. Linux always reports start times in hundredths of a second.
const SHELLS = `pid=$PPID; shell=; count=0
fields() { IFS= read -r stat < "/proc/$1/stat" && read -r -a f <<< "\${stat##*) }"; }
while (( pid > 1 )); do
  (( count += 1 )); (( count <= 65 )) || exit 1
  fields "$pid" || exit 1
  name=\${stat#*(}; name=\${name%)*}
  [[ $name == claude ]] && break
  shell=$pid; pid=\${f[1]}
done
(( pid > 1 )) && [[ -n $shell ]] && fields "$shell" || exit 1
own=\${f[19]}
read -r up _ < /proc/uptime; now=\${EPOCHREALTIME//[!0-9]/}
show() {
  fields "$1" || return
  (( f[1] == pid && f[19] - own <= 100 && own - f[19] <= 100 )) || return
  args=; while IFS= read -r -d '' arg; do args+="$arg "; done < "/proc/$1/cmdline" || return
  printf '%s\\0%s\\0' "$(( now / 1000 - (10#\${up/./} - f[19]) * 10 ))" "$args"
}
show "$shell"
for path in /proc/[0-9]*; do
  [[ \${path#/proc/} == "$shell" ]] || show "\${path#/proc/}"
done
exit 0`;

let shells: Promise<CallShell[]> | undefined;

/**
 * This command's shell, then others launched at about the same time. Read once per process, so a
 * later clock correction cannot separate a long-running watcher from its entry.
 */
export function callShells(): Promise<CallShell[]> {
  return shells ??= (async () => {
    const result = await new Deno.Command("/bin/bash", {
      args: ["-c", SHELLS],
      stdout: "piped",
      stderr: "null",
    }).output();
    const parts = new TextDecoder().decode(result.stdout).split("\0").slice(0, -1);
    const found: CallShell[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      found.push({ launchedAt: Number(parts[i]), args: parts[i + 1] });
    }
    if (!result.success || !found.length || !Number.isFinite(found[0].launchedAt)) {
      shells = undefined;
      throw new Error("The calling shell cannot be read");
    }
    return found;
  })();
}

async function readRows(path: string): Promise<TranscriptEntry[]> {
  for (let read = 1;; read++) {
    const text = await Deno.readTextFile(path);
    try {
      return parseTranscriptJsonl(text, true);
    } catch (error) {
      if (read === READS) throw new Error(`${(error as Error).message}: ${path}`);
      await new Promise((done) => setTimeout(done, REREAD_MS));
    }
  }
}

/** Read one session's main conversation. A missing, duplicated or damaged record throws. */
export async function readClaudeRecord(sessionId: string, env: Env): Promise<ClaudeRecord> {
  const path = await claudeSessionRecord(sessionId, env("HOME"));
  return { sessionId, path, rows: await readRows(path) };
}

/**
 * The main conversation's rows on its current branch, oldest first. Rewinding leaves the withdrawn
 * messages in the file. Compaction starts a new chain and names the row that it continues from. That
 * row is not always saved. The last preserved message, which was on the branch too, then stands in.
 */
export function currentBranch(rows: readonly TranscriptEntry[]): TranscriptEntry[] {
  const position = new Map<string, number>();
  rows.forEach((row, index) => {
    if (typeof row.uuid !== "string") return;
    if (position.has(row.uuid)) throw new Error("The session record repeats a row");
    position.set(row.uuid, index);
  });
  const continuedFrom = (boundary: TranscriptEntry): number | undefined => {
    const metadata = boundary.compactMetadata as
      | { preservedSegment?: { tailUuid?: unknown } }
      | undefined;
    const known = [boundary.logicalParentUuid, metadata?.preservedSegment?.tailUuid]
      .flatMap((uuid) => typeof uuid === "string" ? position.get(uuid) ?? [] : []);
    return known.every((index) => index === known[0]) ? known[0] : undefined;
  };
  const branch: TranscriptEntry[] = [];
  let index = rows.findLastIndex((row) => typeof row.uuid === "string" && row.isSidechain !== true);
  while (index >= 0) {
    const row = rows[index];
    branch.push(row);
    if (typeof row.parentUuid !== "string" && row.subtype !== "compact_boundary") break;
    const parent = typeof row.parentUuid === "string"
      ? position.get(row.parentUuid)
      : continuedFrom(row);
    if (parent === undefined || parent >= index || rows[parent].isSidechain === true) {
      throw new Error("The session record's message order cannot be read");
    }
    index = parent;
  }
  return branch.reverse();
}

/** The newest reply a model really gave on one branch. */
export function newestReply(branch: readonly TranscriptEntry[]): TranscriptEntry | undefined {
  return branch.findLast((row) =>
    row.type === "assistant" && row.isApiErrorMessage !== true &&
    row.message?.model !== "<synthetic>"
  );
}

/** Whether a shell was started for exactly `command`, in the form that Claude Code gives it. */
function runsExactly(shell: CallShell, command: string): boolean {
  const given = ` && eval '${command.replaceAll("'", `'"'"'`)}'`;
  const at = shell.args.lastIndexOf(given);
  return at >= 0 &&
    /^(?: < \/dev\/null)? && pwd -P >\| \S+ $/.test(shell.args.slice(at + given.length));
}

/**
 * The calls of the main conversation that the first of `shells` can belong to. More shells than
 * entries for one command means that a helper started the same command at the same moment.
 */
export function callsByShell(
  record: ClaudeRecord,
  shells: readonly CallShell[],
): { ids: string[]; ambiguous: boolean } {
  const [own, ...others] = shells;
  const runs = (shell: CallShell, row: TranscriptEntry) => {
    const command = (row.input as { command?: unknown } | undefined)?.command;
    const delay = shell.launchedAt - Date.parse(String(row.timestamp));
    return typeof command === "string" && delay >= -LAUNCH_EARLY_MS && delay <= LAUNCH_LATE_MS &&
      runsExactly(shell, command);
  };
  const calls = record.rows.filter((row) =>
    row.type === "call-started" && row.sessionId === record.sessionId &&
    typeof row.toolUseId === "string" && runs(own, row)
  );
  const rivals = others.filter((shell) => calls.some((row) => runs(shell, row)));
  return {
    ids: calls.map((row) => row.toolUseId as string),
    ambiguous: calls.length > 0 && rivals.length >= calls.length,
  };
}

/** The reply that made a call, once it is recorded. One outside the current branch throws. */
export function callingReply(
  record: ClaudeRecord,
  branch: readonly TranscriptEntry[],
  id: string,
): TranscriptEntry | undefined {
  const replies = record.rows.filter((row) =>
    row.type === "assistant" && Array.isArray(row.message?.content) &&
    row.message.content.some((block) => block.type === "tool_use" && block.id === id)
  );
  if (replies.length === 0) return undefined;
  const [reply] = replies;
  const message = (row: TranscriptEntry) => (row.message as { id?: unknown } | undefined)?.id;
  // Parallel calls are saved as separate rows of one message, and each result continues from its
  // own call. Until the last result arrives, the branch can pass by the other calls.
  const current = branch.includes(reply) ||
    (typeof message(reply) === "string" && branch.some((row) => message(row) === message(reply)));
  if (
    replies.length > 1 || !current || reply.isSidechain === true ||
    reply.sessionId !== record.sessionId || reply.forkedFrom !== undefined
  ) throw new Error("The reply that ran this command is not in the current conversation");
  return reply;
}

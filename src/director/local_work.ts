/**
 * src/director/local_work.ts — what this computer still holds of a draft that Josh hands over
 * ("Handing over a standalone draft" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Nothing here changes a checkout or a session. A check that cannot be read holds the draft.
 */
import { fromFileUrl, join } from "@std/path";
import { findSessionFiles } from "../shared/codex_running_model.ts";
import { checkOrigin, git, readEnv, receiptDirectory } from "./draft_author.ts";
import { DraftHold } from "./draft_publication.ts";
import type { PullRequest } from "./pull_requests.ts";
import { type CoordinatorRecord, sameCoordinator, type WorkerTool } from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import { readAgyProcesses } from "./terminal_capacity.ts";

/** Read one fact. Any failure names the check, never what was in it. */
async function reading<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    throw new DraftHold(`${what} cannot be read`);
  }
}

const absent = (error: unknown): undefined => {
  if (error instanceof Deno.errors.NotFound) return undefined;
  throw error;
};

interface Checkout {
  path: string;
  fields: string[];
  exists: boolean;
}

async function checkouts(root: string): Promise<Checkout[]> {
  const listing = await git(root, "worktree", "list", "--porcelain", "-z");
  const rows = listing.split("\0\0").filter(Boolean).map((row) => row.split("\0"));
  if (!listing.endsWith("\0\0") || rows.some(([first]) => !first.startsWith("worktree /"))) {
    throw new Error("The list of checkouts is incomplete");
  }
  return await Promise.all(rows.map(async (fields) => {
    const path = fields[0].slice("worktree ".length);
    return { path, fields, exists: await Deno.lstat(path).catch(absent) !== undefined };
  }));
}

/** Git detaches a checkout while it rebases, so its branch is then only in the rebase's records. */
async function rebases(checkout: Checkout, branches: string[]): Promise<boolean> {
  if (!checkout.exists || !checkout.fields.includes("detached")) return false;
  const directory = await receiptDirectory(checkout.path);
  const names = await Promise.all(
    ["rebase-merge", "rebase-apply"].map((kind) =>
      Deno.readTextFile(join(directory, kind, "head-name")).catch(absent)
    ),
  );
  return names.some((name) => name !== undefined && branches.includes(name.trim()));
}

/** Commits in a checkout that GitHub never had. `published` names the commits known to be there. */
async function unpublishedCommits(path: string, published: string[]): Promise<number> {
  const known: string[] = [];
  for (const commit of new Set(published)) {
    if (await git(path, "cat-file", "-e", `${commit}^{commit}`).catch(() => null) !== null) {
      known.push(commit);
    }
  }
  const count = await git(
    path,
    "rev-list",
    "--count",
    "HEAD",
    "--not",
    "--remotes=origin",
    ...known,
  );
  if (!/^\d+\n$/.test(count)) throw new Error("The commits cannot be counted");
  return Number(count);
}

const TOOL_NAMES: Record<WorkerTool, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
};

interface LiveSession {
  id: string;
  tool: WorkerTool;
  /** Where the session last recorded itself working, or nothing when it has no record. */
  folder?: string;
}

/** The folder that one line of a session record names. A command says more than its turn does. */
function recordedFolder(line: string): { folder: string; command: boolean } | undefined {
  if (!line.includes('"cwd"')) return undefined;
  const row = JSON.parse(line), item = row.payload?.item;
  const command = item?.type === "CommandExecution";
  const cwd = command ? item.cwd : row.payload ? row.payload.cwd : row.cwd;
  if (typeof cwd !== "string") return undefined;
  const folder = cwd.startsWith("file://") ? fromFileUrl(cwd) : cwd;
  return folder.startsWith("/") ? { folder, command: command || !row.payload } : undefined;
}

/** Read a long record from its end, until it names the folder of its latest command. */
export async function latestFolder(path: string): Promise<string | undefined> {
  using file = await Deno.open(path);
  const { size } = await file.stat();
  for (let length = 1 << 20;; length *= 8) {
    const start = Math.max(0, size - length), bytes = new Uint8Array(size - start);
    await file.seek(start, Deno.SeekMode.Start);
    for (let at = 0; at < bytes.length;) {
      const count = await file.read(bytes.subarray(at));
      if (count === null) throw new Error("The session record became shorter");
      at += count;
    }
    // The first line can be cut off, and a running session can be part way through the last.
    const lines = new TextDecoder().decode(bytes).split("\n").slice(start ? 1 : 0, -1);
    let turn: string | undefined;
    for (const line of lines.reverse()) {
      const found = recordedFolder(line);
      if (found?.command) return found.folder;
      turn ??= found?.folder;
    }
    if (!start) return turn;
  }
}

async function recordOf(directory: string, id: string, suffix: string) {
  const files = await findSessionFiles(directory, suffix);
  if (files.length > 1) throw new Error("Two records name one session");
  if (!files.length) return undefined;
  const folder = await latestFolder(files[0]);
  if (!folder) throw new Error(`Session ${id} records no folder`);
  return folder;
}

async function bash(script: string, args: string[]): Promise<string[]> {
  const result = await new Deno.Command("/bin/bash", {
    args: ["-c", script, "bash", ...args],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success) throw new Error("The processes cannot be read");
  return new TextDecoder().decode(result.stdout).split("\n").filter(Boolean);
}

/** The files in a tool's list of live sessions, or none when the tool was never used here. */
async function listed(tool: string, list: string, suffix: string): Promise<string[]> {
  if (await Deno.stat(tool).catch(absent) === undefined) return [];
  const names: string[] = [];
  for await (const entry of Deno.readDir(join(tool, list))) {
    if (entry.isFile && entry.name.endsWith(suffix)) names.push(entry.name);
  }
  return names;
}

// Linux reuses process numbers, so a session is live only while its process has the same start.
const STARTS = `for pid; do
  [[ -d /proc/$pid ]] || continue
  if ! { IFS= read -r stat < "/proc/$pid/stat"; } 2>/dev/null; then
    [[ -d /proc/$pid ]] && exit 1
    continue
  fi
  read -r -a f <<< "\${stat##*) }"
  echo "$pid \${f[19]}"
done
exit 0`;

async function claudeSessions(home: string): Promise<LiveSession[]> {
  const tool = join(home, ".claude"), directory = join(tool, "sessions");
  const entries: Array<{ process: string; id: string; cwd: string }> = [];
  for (const name of await listed(tool, "sessions", ".json")) {
    const text = await Deno.readTextFile(join(directory, name)).catch(absent);
    if (text === undefined) continue;
    const { pid, procStart, sessionId, cwd } = JSON.parse(text);
    if (
      !Number.isSafeInteger(pid) || pid < 1 || !/^\d+$/.test(procStart) ||
      !/^[a-zA-Z0-9_-]+$/.test(sessionId) || typeof cwd !== "string"
    ) throw new Error("A live session cannot be identified");
    entries.push({ process: `${pid} ${procStart}`, id: sessionId, cwd });
  }
  const running = await bash(STARTS, entries.map(({ process }) => process.split(" ")[0]));
  return await Promise.all(
    entries.filter(({ process }) => running.includes(process)).map(async ({ id, cwd }) => ({
      id,
      tool: "claude-code" as const,
      // A session that has done nothing yet has no record beyond where it started.
      folder: await recordOf(join(tool, "projects"), id, `${id}.jsonl`) ?? cwd,
    })),
  );
}

// Codex holds a lock on each conversation that is open. Asking for a shared one changes nothing.
const LOCKED = `for path; do
  [[ -e $path ]] || continue
  exec 9< "$path" || exit 1
  flock --shared --nonblock --conflict-exit-code 9 9
  case $? in 0) ;; 9) echo "$path" ;; *) exit 1 ;; esac
  exec 9<&-
done
exit 0`;

async function codexSessions(tool: string): Promise<LiveSession[]> {
  const directory = join(tool, "thread-writer-locks");
  const names = await listed(tool, "thread-writer-locks", ".lock");
  const live = await bash(LOCKED, names.map((name) => join(directory, name)));
  const found = await Promise.all(live.map(async (path) => {
    const id = path.slice(directory.length + 1, -".lock".length);
    const folder = await recordOf(join(tool, "sessions"), id, `-${id}.jsonl`);
    // Without a record it could be working anywhere, unless it has ended in the meantime.
    if (!folder && !(await bash(LOCKED, [path])).length) return [];
    return [{ id, tool: "codex" as const, folder }];
  }));
  return found.flat();
}

async function agySessions(options: DirectorOptions): Promise<LiveSession[]> {
  return (await readAgyProcesses(options)).map(({ cwd, conversationId }) => {
    if (!cwd) throw new Error("An Antigravity process shows no folder");
    return { id: conversationId ?? "", tool: "agy", folder: cwd };
  });
}

/**
 * Refuse a draft whose unpublished work, or a session still working on it, is on this computer.
 * Otherwise give every registered checkout of its branch, and whether one still exists.
 * `coordinator` is Director's own session, whose folder says nothing about the author.
 * A repair started outside Director works in its own checkout, on its own branch. With `repairs`
 * that checkout counts like the draft's own. Without it, the caller judges a listed one, and only an
 * unfinished rebase, which no list shows, is found here. `working` names the checkouts where
 * Director's own repair is under way.
 */
export async function checkLocalWork(
  pr: PullRequest,
  published: string[],
  coordinator: Pick<CoordinatorRecord, "tool" | "sessionId">,
  options: DirectorOptions,
  { repairs = false, working = [] }: { repairs?: boolean; working?: string[] } = {},
): Promise<{ checkouts: string[]; remains: boolean }> {
  const env = readEnv(options), home = env("HOME") ?? "", branch = `refs/heads/${pr.headBranch}`;
  const repair = `refs/heads/fix-pr/${pr.number}`;
  const root = join(home, "WebJamApps", pr.repository.split("/")[1]);
  await checkOrigin(root, pr);
  const all = await reading("Git's list of checkouts", () => checkouts(root));
  const own: Checkout[] = [];
  for (const checkout of all) {
    if (
      [branch, ...(repairs ? [repair] : [])]
        .some((name) => checkout.fields.includes(`branch ${name}`))
    ) own.push(checkout);
    else if (
      await reading(
        `the checkout ${checkout.path}`,
        () => rebases(checkout, working.includes(checkout.path) ? [branch] : [branch, repair]),
      )
    ) throw new DraftHold(`an unfinished rebase of its branch is in ${checkout.path}`);
  }
  for (const { path, fields, exists } of own) {
    if (!exists) {
      // Git marks a checkout whose folder is gone, unless something locked it for a missing drive.
      if (fields.some((field) => field.startsWith("prunable"))) continue;
      throw new DraftHold(`the checkout ${path} cannot be read`);
    }
    const edits = await reading(
      `the checkout ${path}`,
      () => git(path, "status", "--porcelain=v1", "-z", "--untracked-files=all"),
    );
    if (edits) throw new DraftHold(`its checkout ${path} holds unpublished edits`);
    const commits = await reading(
      `the checkout ${path}`,
      () => unpublishedCommits(path, published),
    );
    if (commits) {
      throw new DraftHold(
        `its checkout ${path} holds ${commits} unpublished commit${commits > 1 ? "s" : ""}`,
      );
    }
  }
  if (own.length) {
    const live = (await Promise.all([
      reading("the list of live Claude Code sessions", () => claudeSessions(home)),
      reading(
        "the list of live Codex sessions",
        () => codexSessions(env("CODEX_HOME") || join(home, ".codex")),
      ),
      reading("the list of live Antigravity sessions", () => agySessions(options)),
    ])).flat().filter(({ tool, id }) =>
      // Two tools can give their sessions the same ID.
      tool === "agy" || !sameCoordinator(coordinator, { tool, sessionId: id })
    );
    // One checkout can be inside another, so a session belongs to the innermost one.
    const paths = all.map(({ path }) => path).sort((a, b) => b.length - a.length);
    for (const { tool, folder } of live) {
      if (!folder) {
        throw new DraftHold(
          `a live ${TOOL_NAMES[tool]} session does not show which folder it is in`,
        );
      }
      const real = await Deno.realPath(folder).catch(() => folder);
      const inside = paths.find((path) => real === path || real.startsWith(`${path}/`));
      if (own.some(({ path }) => path === inside)) {
        throw new DraftHold(`a live ${TOOL_NAMES[tool]} session is in its checkout ${inside}`);
      }
    }
  }
  return { checkouts: own.map(({ path }) => path), remains: own.some(({ exists }) => exists) };
}

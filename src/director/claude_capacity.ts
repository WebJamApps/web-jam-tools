/** Claude Code exposes subscription windows through its interactive, local /usage command. */
import type { Capacity } from "./quota.ts";

export interface ClaudeCapacity {
  status: Capacity;
  remaining: number[];
}

const unavailable = (): ClaudeCapacity => ({ status: "unknown", remaining: [] });

/** Limit output and time even if a failed client leaves a pipe open. */
async function tmux(socket: string, env: Record<string, string>, args: string[]): Promise<string> {
  const client = new Deno.Command("tmux", {
    args: ["-S", socket, "-f", "/dev/null", ...args],
    clearEnv: true,
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const reader = client.stdout.getReader();
  const abort = () => {
    void reader.cancel().catch(() => {});
    try {
      client.kill("SIGKILL");
    } catch { /* already exited */ }
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort();
  }, 1500);
  try {
    let screen = "";
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      screen += decoder.decode(value, { stream: true });
      if (screen.length > 32768) throw new Error("Unexpected terminal size");
    }
    if (!(await client.status).success || timedOut) throw new Error("Usage display unavailable");
    return screen + decoder.decode();
  } finally {
    clearTimeout(timer);
    abort();
    await client.status;
  }
}

const percentUsed = /^[\s\u2500-\u259f]*(100|[1-9]?\d)% used$/;
const resetLine = /^Resets [^(]*\d[^\d(]*\([^)]+\)/;

/** Compare only the usage windows and completion marker across private captures. */
function usageReading(screen: string): { capacity: ClaudeCapacity; evidence: string } | undefined {
  if (
    /refreshing|failed to|unable to|could not|error loading|cached|last updated|trust this folder|sign in/i
      .test(screen)
  ) return;
  const lines = screen.split("\n").map((line) => line.trim()).filter(Boolean);
  const headings = lines.filter((line) => /^Current (session|week)\b/.test(line));
  if (
    headings.length !== 2 || !/^Current session(?: · .+)?$/.test(headings[0]) ||
    !/^Current week \(all models\)(?: · .+)?$/.test(headings[1])
  ) return;
  const [session, week] = headings.map((heading) => lines.indexOf(heading));
  const sessionUsed = percentUsed.exec(lines[session + 1])?.[1];
  const weekUsed = percentUsed.exec(lines[week + 1])?.[1];
  const weekReset = lines[week + 2];
  const marker = lines.slice(week + 3).find((line) => /\besc to close\b/i.test(line));
  if (!sessionUsed || !weekUsed || !resetLine.test(weekReset) || !marker) return;

  // An omitted session reset can only establish exhaustion, never available capacity.
  const sessionReset = session + 2 === week ? undefined : lines[session + 2];
  if (sessionReset === undefined) {
    if (sessionUsed !== "0" || weekUsed !== "100") return;
  } else if (!resetLine.test(sessionReset)) return;

  const remaining = [sessionUsed, weekUsed].map((used) => (100 - Number(used)) / 100);
  return {
    capacity: { status: remaining.includes(0) ? "exhausted" : "available", remaining },
    evidence: JSON.stringify([headings, remaining, sessionReset, weekReset, marker]),
  };
}

/** Parse the rendered pane, never the escape sequence history or local activity percentages. */
export function parseClaudeUsage(screen: string): ClaudeCapacity {
  return usageReading(screen)?.capacity ?? unavailable();
}

type Env = (name: string) => string | undefined;
async function probe(env: Env): Promise<ClaudeCapacity> {
  const HOME = env("HOME"), PATH = env("PATH");
  if (!HOME || !PATH) return unavailable();
  const safe = { HOME, PATH, LANG: "C.UTF-8" };
  let dir: string | undefined;
  try {
    dir = await Deno.makeTempDir({ dir: "/tmp", prefix: "director-usage-" });
    const socket = dir + "/tmux";
    const call = (...args: string[]) => tmux(socket, safe, args);
    try {
      // Private server, no user tmux config, no input or trust answers. Only the built-in
      // display runs in safe mode. Worker launches retain their normal hooks and settings.
      await call(
        "new-session",
        "-d",
        "-x",
        "140",
        "-y",
        "50",
        "-c",
        HOME + "/WebJamApps/web-jam-tools",
        "--",
        // Bound the detached display even if the coordinator disappears mid-read.
        "/usr/bin/timeout",
        "--kill-after=1s",
        "15s",
        "claude",
        "--safe-mode",
        "/usage",
      );
      const deadline = performance.now() + 6500;
      let previous: string | undefined;
      while (performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 350));
        const screen = await call("capture-pane", "-p");
        if (performance.now() >= deadline || /trust this folder|sign in to claude/i.test(screen)) {
          break;
        }
        const current = usageReading(screen);
        if (current && current.evidence === previous) return current.capacity;
        previous = current?.evidence;
      }
    } finally {
      await call("kill-server");
    }
  } catch {
    /* Unsupported, interrupted or unauthenticated. */
  } finally {
    if (dir) await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
  return unavailable();
}

/** One reading per short planning pass. Never reuse one for the locked reservation. */
export interface ClaudeCapacityCache {
  reading?: { started: number; result: Promise<ClaudeCapacity> };
}

/** Planning and the locked launch check hold an estimated Claude Code assignment for one reason. */
export const CLAUDE_WINDOWS_REQUIRED = "Fresh Claude Code windows are required for the estimate";

export function readClaudeCapacity(
  options: { env?: Env; claudeCapacityCache?: ClaudeCapacityCache } = {},
): Promise<ClaudeCapacity> {
  const cache = options.claudeCapacityCache;
  const started = performance.now();
  if (cache?.reading && started - cache.reading.started < 10000) return cache.reading.result;
  const result = probe(options.env ?? Deno.env.get);
  if (cache) cache.reading = { started, result };
  return result;
}

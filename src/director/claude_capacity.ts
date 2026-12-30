/** Claude Code exposes subscription windows through its interactive, local /usage command. */
import type { Capacity } from "./quota.ts";

export interface ClaudeCapacity {
  status: Capacity;
  remaining: number[];
  /** The first window reset that the display shows in the known form. */
  resetAt?: string;
  /** A window may reset at another time, because its line is unreadable or ambiguous. */
  resetUnknown?: true;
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

const MINUTE_MS = 60_000, HOUR_MS = 60 * MINUTE_MS;
const RESET =
  /^Resets (?:([A-Z][a-z]{2}) (\d{1,2})(?:,| at) )?(\d{1,2})(?::(\d\d))?(am|pm) \(([^)]+)\)/;

/**
 * The earliest time that a "Resets 2:30am (America/New_York)" or "Resets Dec 22, 7pm (…)" line can
 * mean, or undefined when it cannot be the next reset of a window that lasts `hours`. It is
 * ambiguous when the clocks show that time twice and either could be the reset.
 */
function resetTime(
  line: string,
  hours: number,
  now: Date,
): { time: number; ambiguous: boolean } | undefined {
  const match = RESET.exec(line);
  if (!match) return;
  const [, month, day, hour, minute, half, timeZone] = match;
  const monthIndex = "JanFebMarAprMayJunJulAugSepOctNovDec".indexOf(month ?? "") / 3;
  if (monthIndex < 0 || !(Number(hour) >= 1 && Number(hour) <= 12)) return;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    return;
  }
  /** The clock of that time zone, written as if it were UTC. */
  const clock = (time: number) => {
    const part = Object.fromEntries(
      format.formatToParts(time).map(({ type, value }) => [type, Number(value)]),
    );
    return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute);
  };
  const today = new Date(clock(now.getTime()));
  /** The moments of that time in `year`, earliest first. The calendar or clock may have none. */
  const at = (year: number, later: number) => {
    const shown = Date.UTC(
      year,
      month ? monthIndex : today.getUTCMonth(),
      day ? Number(day) : today.getUTCDate() + later,
      Number(hour) % 12 + (half === "pm" ? 12 : 0),
      Number(minute ?? 0),
    );
    if (Number(minute ?? 0) >= 60 || (day && new Date(shown).getUTCDate() !== Number(day))) {
      return [];
    }
    // A change of the clocks leaves one offset before that time and another one after it.
    const moments = [-24, 24].map((hours) => {
      const near = shown + hours * HOUR_MS;
      return shown - (clock(near) - near);
    });
    return [...new Set(moments)].filter((time) => clock(time) === shown).sort((a, b) => a - b);
  };
  const year = today.getUTCFullYear();
  // The display rounds to the minute, so the window may already reset in the minute before.
  const latest = now.getTime() + hours * HOUR_MS + MINUTE_MS;
  const upcoming = [at(year, 0), at(month ? year + 1 : year, 1)]
    .map((times) => times.filter((time) => time > now.getTime() && time <= latest))
    .find((times) => times.length);
  return upcoming && { time: upcoming[0], ambiguous: upcoming.length > 1 };
}

/** Parse the rendered pane, never the escape sequence history or local activity percentages. */
const percentUsed = /^[\s\u2500-\u259f]*(100|[1-9]?\d)% used$/;
const resetLine = /^Resets [^(]*\d[^\d(]*\([^)]+\)/;

function usageReading(
  screen: string,
  now = new Date(),
): { capacity: ClaudeCapacity; evidence: string } | undefined {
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
  const resets = [
    sessionReset === undefined ? undefined : resetTime(sessionReset, 5, now),
    resetTime(weekReset, 7 * 24, now),
  ];
  const known = resets.filter((reset) => reset !== undefined);
  return {
    capacity: {
      status: remaining.includes(0) ? "exhausted" : "available",
      remaining,
      ...(known.length
        ? {
          resetAt: new Date(Math.min(...known.map(({ time }) => time)) - MINUTE_MS).toISOString(),
        }
        : {}),
      ...(known.length < headings.length || known.some(({ ambiguous }) => ambiguous)
        ? { resetUnknown: true as const }
        : {}),
    },
    evidence: JSON.stringify([headings, remaining, sessionReset, weekReset, marker]),
  };
}

/** Parse the rendered pane, never the escape sequence history or local activity percentages. */
export function parseClaudeUsage(screen: string, now = new Date()): ClaudeCapacity {
  return usageReading(screen, now)?.capacity ?? unavailable();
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

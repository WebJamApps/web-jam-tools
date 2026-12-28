/** Shared report budget. All inputs are already sanitized, one physical line per string. */
export const EXCERPT_LINES = 30;
const BLOCK_LINES = 15;
const ACTION_LINES = 200 - 2; // Reserve the build header and final counts.

export interface DiagnosticBlock {
  /** Zero-based heading position in the sanitized action. */
  line: number;
  result: "failed" | "unclassified" | "flaky";
  heading: string;
  error: string;
  location?: string;
  details?: string[];
}

export interface Diagnostics {
  excerpt: string[];
  setup?: string;
  blocks?: DiagnosticBlock[];
  withheldReason?: string;
}

function workerCounts(line: string): string | undefined {
  const match = /^Running (\d+) tests? using (\d+) workers?$/.exec(line.trim());
  if (!match) return;
  const [tests, workers] = match.slice(1).map(Number);
  if (![tests, workers].every((n) => Number.isSafeInteger(n) && n > 0)) return;
  return `Running ${tests} test${tests === 1 ? "" : "s"} using ${workers} worker${
    workers === 1 ? "" : "s"
  }`;
}

/** Attach changing setup figures at the source position, before reordering by result. */
export function prepareDiagnostics(lines: string[], blocks: DiagnosticBlock[]): Diagnostics {
  const setups = new Set<string>();
  let latest: string | undefined;
  const ordered = blocks.toSorted((a, b) => a.line - b.line);
  const pairs: (string | undefined)[] = [];
  for (const [i, line] of lines.entries()) {
    const pair = workerCounts(line);
    if (pair) {
      latest = pair;
      setups.add(pair);
    }
    while (ordered[pairs.length]?.line === i) pairs.push(latest);
  }
  if (!ordered.length) return { excerpt: lines.slice(-EXCERPT_LINES), setup: latest };
  if (pairs.length !== ordered.length) throw new Error("Invalid diagnostic position");
  if (setups.size < 2) return { excerpt: [], blocks: ordered, setup: latest };
  return {
    excerpt: [],
    blocks: ordered.map((b, i) => pairs[i] ? { ...b, heading: `${b.heading} — ${pairs[i]}` } : b),
  };
}

interface Item {
  action: number;
  lines: string[];
  priority: number;
  count: number;
}

/** Allocate across the whole build, preserving source order within each priority. */
export function allocate(actions: Diagnostics[]) {
  const failures: Item[] = [], flaky: Item[] = [], tails: Item[] = [];
  actions.forEach(({ blocks, excerpt, withheldReason }, index) => {
    if (withheldReason) return;
    const action = index + 1;
    if (!blocks?.length) {
      tails.push({ action, lines: excerpt.slice(-EXCERPT_LINES), priority: 1, count: 0 });
      return;
    }
    for (const b of blocks) {
      const lines = [`[action ${action}] ${b.result}: ${b.heading}`, b.error];
      if (b.location) lines.push(b.location);
      const group = b.result === "flaky" ? flaky : failures;
      group.push({
        action,
        lines: lines.concat(b.details ?? []),
        priority: lines.length,
        count: 0,
      });
    }
  });

  let remaining = Math.max(0, ACTION_LINES - actions.length);
  function round(items: Item[], limit?: number) {
    for (const item of items) {
      if (!remaining) return;
      if (item.count < (limit ?? item.priority) && item.count < item.lines.length) {
        item.count++;
        remaining--;
      }
    }
  }
  // Headings, then errors, then any missing locations. Reserve one tail line before flakes.
  for (let i = 0; i < 3; i++) round(failures);
  round(tails);
  for (let i = 0; i < 3; i++) round(flaky);
  while (remaining) {
    const before = remaining;
    round(failures, BLOCK_LINES);
    round(tails, EXCERPT_LINES);
    round(flaky, BLOCK_LINES);
    if (before === remaining) break;
  }

  const selected: { action: number; lines: string[] }[] = [];
  const shown = new Map<number, number>();
  let shortened = 0, omitted = 0, skipped = 0;
  for (const group of [failures, tails, flaky]) {
    for (const { action, lines, count } of group) {
      if (group === tails) {
        shown.set(action, count);
        skipped += lines.length - count;
        const tail = lines.slice(lines.length - count).map((line) => `[action ${action}] ${line}`);
        selected.push({ action, lines: tail });
      } else if (!count) omitted++;
      else {
        if (count < lines.length) shortened++;
        selected.push({ action, lines: lines.slice(0, count) });
      }
    }
  }
  const visible = actions.slice(0, ACTION_LINES);
  const summary = `Actions omitted: ${
    actions.length - visible.length
  }, blocks shortened: ${shortened}, blocks omitted: ${omitted}, fallback lines omitted: ${skipped}`;
  return { visible, selected, shown, summary };
}

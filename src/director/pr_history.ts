/** Read complete repository pull request history with local field selection and page checks. */
import { stripFencedCodeBlocks } from "../fix-pr/review_findings.ts";
import { issueKey } from "./discovery.ts";

export interface PrHistoryEntry {
  repository: string;
  number: number;
  state: "open" | "closed";
  merged: boolean;
  body: string | null;
  headRefName: string;
  headSha: string;
  headRepository: string | null;
  baseRefName: string;
}

export interface PrHistorySummary {
  repository: string;
  number: number;
  state: "open" | "closed";
  merged: boolean;
  headRefName: string;
  headSha: string;
  baseRefName: string;
}

export interface PrHistoryReader {
  read(repo: string): Promise<PrHistoryEntry[]>;
}

export type HistoryCommandResult = {
  success: boolean;
  stdout: Uint8Array;
};

export type HistoryCommandRunner = (
  command: string,
  args: string[],
) => Promise<HistoryCommandResult>;

const MAX_HISTORY_BYTES = 128 * 1024 * 1024;
const ISSUE_REFERENCE =
  /\b(?:closes|fixes|resolves|part of)\s+((?:[a-z0-9_.-]+\/)?[a-z0-9_.-]+)?#([1-9][0-9]*)(?!\w)/gi;
const DISPATCH_BRANCH = /^(?:agy|gemini|claude|codex)\/([1-9][0-9]*)(?:-|$)/i;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function validRepo(repo: string): boolean {
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) &&
    repo.split("/").every((part) => part !== "." && part !== "..");
}

function asObject(value: unknown, repo: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`PR history is malformed for ${repo}`);
  }
  return value as Record<string, unknown>;
}

function nonEmptyBranch(value: unknown, repo: string): string {
  if (
    typeof value !== "string" || !value ||
    [...value].some((char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)
  ) {
    throw new Error(`PR history is malformed for ${repo}`);
  }
  return value;
}

function nonEmptyRepo(value: unknown, repo: string): string {
  if (typeof value !== "string" || !validRepo(value)) {
    throw new Error(`PR history is malformed for ${repo}`);
  }
  return value;
}

/** Validate page boundaries and select repository, number, state, body and branch fields locally. */
export function parsePrHistoryPages(
  repo: string,
  pages: unknown,
  expectedState: "all" | "open" = "all",
): PrHistoryEntry[] {
  if (!validRepo(repo)) throw new Error("Repository is unavailable");
  if (
    !Array.isArray(pages) || pages.length === 0 ||
    pages.some((page) => !Array.isArray(page) || page.length > 100) ||
    pages.slice(0, -1).some((page) => (page as unknown[]).length !== 100)
  ) {
    throw new Error(`PR history is incomplete for ${repo}`);
  }
  const seen = new Set<number>();
  const entries: PrHistoryEntry[] = [];
  for (const page of pages as unknown[][]) {
    for (const raw of page) {
      const row = asObject(raw, repo);
      if (!Number.isSafeInteger(row.number) || (row.number as number) < 1) {
        throw new Error(`PR history is malformed for ${repo}`);
      }
      const number = row.number as number;
      if (seen.has(number)) {
        throw new Error(`PR history is incomplete for ${repo}`);
      }
      seen.add(number);
      if (row.state !== "open" && row.state !== "closed") {
        throw new Error(`PR history is malformed for ${repo}`);
      }
      if (expectedState === "open" && row.state !== "open") {
        throw new Error(`PR history is malformed for ${repo}`);
      }
      if (row.body !== null && typeof row.body !== "string") {
        throw new Error(`PR history is malformed for ${repo}`);
      }
      if (
        row.merged_at !== null &&
        (typeof row.merged_at !== "string" || !ISO_UTC.test(row.merged_at) ||
          !Number.isFinite(Date.parse(row.merged_at)))
      ) {
        throw new Error(`PR history is malformed for ${repo}`);
      }
      if (row.state === "open" && row.merged_at !== null) {
        throw new Error(`PR history is malformed for ${repo}`);
      }
      const head = asObject(row.head, repo);
      const base = asObject(row.base, repo);
      const headRefName = nonEmptyBranch(head.ref, repo);
      const baseRefName = nonEmptyBranch(base.ref, repo);
      if (typeof head.sha !== "string" || !COMMIT_SHA.test(head.sha)) {
        throw new Error(`PR history is malformed for ${repo}`);
      }
      const baseRepo = nonEmptyRepo(asObject(base.repo, repo).full_name, repo);
      if (baseRepo.toLowerCase() !== repo.toLowerCase()) {
        throw new Error(`PR history is malformed for ${repo}`);
      }
      const headRepository = head.repo === null
        ? null
        : nonEmptyRepo(asObject(head.repo, repo).full_name, repo);
      issueKey({ repo: baseRepo, number });
      entries.push({
        repository: baseRepo,
        number,
        state: row.state,
        merged: row.merged_at !== null,
        body: row.body,
        headRefName,
        headSha: head.sha,
        headRepository,
        baseRefName,
      });
    }
  }
  return entries;
}

async function runGhHistory(command: string, args: string[]): Promise<HistoryCommandResult> {
  const child = new Deno.Command(command, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).spawn();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of child.stdout) {
      total += chunk.byteLength;
      if (total > MAX_HISTORY_BYTES) {
        try {
          child.kill("SIGKILL");
        } catch { /* already stopped */ }
        await child.status;
        return { success: false, stdout: new Uint8Array() };
      }
      chunks.push(chunk);
    }
  } catch {
    try {
      child.kill("SIGKILL");
    } catch { /* already stopped */ }
    await child.status;
    return { success: false, stdout: new Uint8Array() };
  }
  const status = await child.status;
  if (!status.success) return { success: false, stdout: new Uint8Array() };
  const stdout = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    stdout.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { success: true, stdout };
}

/** Fetch all pages via `gh api --paginate --slurp` without `--jq`, discarding stderr and bodies on error. */
export async function fetchPrHistoryPages(
  repo: string,
  state: "all" | "open" = "all",
  run: HistoryCommandRunner = runGhHistory,
): Promise<unknown> {
  if (!validRepo(repo)) throw new Error("Repository is unavailable");
  const result = await run("gh", [
    "api",
    "--paginate",
    "--slurp",
    "--method",
    "GET",
    `repos/${repo}/pulls?state=${state}&per_page=100`,
  ]);
  if (!result.success || result.stdout.length > MAX_HISTORY_BYTES) {
    throw new Error(`PR history is unavailable for ${repo}`);
  }
  try {
    return JSON.parse(new TextDecoder().decode(result.stdout));
  } catch {
    throw new Error(`PR history is malformed for ${repo}`);
  }
}

/** Link verification needs open PRs only. Planning still checks full contributor history. */
export function openPrHistory(run: HistoryCommandRunner = runGhHistory): PrHistoryReader {
  return createPrHistoryReader((repo) => fetchPrHistoryPages(repo, "open", run), "open");
}

/** Read and validate each repository's pull request history at most once per reader lifetime. */
export function createPrHistoryReader(
  fetchPages: (repo: string) => Promise<unknown> = (repo) => fetchPrHistoryPages(repo, "all"),
  expectedState: "all" | "open" = "all",
): PrHistoryReader {
  const cache = new Map<string, Promise<PrHistoryEntry[]>>();
  return {
    read(repo: string): Promise<PrHistoryEntry[]> {
      if (!validRepo(repo)) return Promise.reject(new Error("Repository is unavailable"));
      const key = repo.toLowerCase();
      let pending = cache.get(key);
      if (!pending) {
        pending = (async () => {
          let raw: unknown;
          try {
            raw = await fetchPages(repo);
          } catch (error) {
            throw new Error(safeHistoryError(repo, error));
          }
          return parsePrHistoryPages(repo, raw, expectedState);
        })();
        cache.set(key, pending);
      }
      return pending;
    },
  };
}

/** Identify a failed PR history read without ever echoing response bodies or private contents. */
export function safeHistoryError(repo: string, error: unknown): string {
  const safeRepo = validRepo(repo) ? repo : "repository";
  if (error instanceof Error) {
    const allowed = [
      "Repository is unavailable",
      `PR history is unavailable for ${safeRepo}`,
      `PR history is incomplete for ${safeRepo}`,
      `PR history is malformed for ${safeRepo}`,
      "Repository origin unreadable",
      "Repository origin does not match the target",
      "Local branch read failed",
      "Remote branch read failed",
    ];
    if (allowed.includes(error.message)) return error.message;
  }
  return `PR history is unavailable for ${safeRepo}`;
}

/** Each repository participates only once, even with inconsistent casing. */
export function historyRepositories(root: string, refs: { repo: string }[]): string[] {
  const unique = new Map<string, string>();
  for (const repo of [root, ...refs.map((ref) => ref.repo)]) {
    if (!unique.has(repo.toLowerCase())) unique.set(repo.toLowerCase(), repo);
  }
  return [...unique.values()];
}

/** Branch names are hints for existing work, never proof that a PR belongs in a queue. */
export function referencesIssue(
  body: string | null,
  target: string,
  ref: import("./discovery.ts").IssueRef,
  includeHints = false,
): boolean {
  if (!body) return false;
  const text = stripFencedCodeBlocks(body).replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/^\s*>.*$/gm, "").replace(/`[^`\n]*`/g, "");
  const expected = issueKey(ref);
  for (const match of text.matchAll(ISSUE_REFERENCE)) {
    // Legacy Fixes and Resolves are existing-work hints, not canonical PR links.
    if (!includeHints && !/^(?:closes|part of)\b/i.test(match[0])) continue;
    const repo = match[1]
      ? (match[1].includes("/") ? match[1] : target.split("/")[0] + "/" + match[1])
      : target;
    if (repo.toLowerCase() + "#" + match[2] === expected) return true;
  }
  return false;
}

/** Find all PRs (preserving reused branches across merges) referencing the given issue. */
export function matchingPullRequests(
  entries: readonly PrHistoryEntry[],
  repo: string,
  number: number,
): PrHistoryEntry[] {
  const expected = repo.toLowerCase();
  const matched = entries.filter((entry) =>
    (entry.repository.toLowerCase() === expected &&
      DISPATCH_BRANCH.exec(entry.headRefName)?.[1] === String(number)) ||
    referencesIssue(entry.body, entry.repository, { repo, number }, true)
  );
  matched.sort((a, b) => a.number - b.number);
  return matched;
}

export function summarizePullRequest(entry: PrHistoryEntry): PrHistorySummary {
  return {
    repository: entry.repository,
    number: entry.number,
    state: entry.state,
    merged: entry.merged,
    headRefName: entry.headRefName,
    headSha: entry.headSha,
    baseRefName: entry.baseRefName,
  };
}

export function hasOpenPullRequestForIssue(
  entries: readonly PrHistoryEntry[],
  repo: string,
  number: number,
): boolean {
  return matchingPullRequests(entries, repo, number).some((entry) => entry.state === "open");
}

export function classifyIssuePullRequests(
  entries: readonly PrHistoryEntry[],
  repo: string,
  number: number,
): { state: "clean" | "active" | "history"; pulls: PrHistorySummary[] } {
  const matched = matchingPullRequests(entries, repo, number);
  const pulls = matched.map(summarizePullRequest);
  if (matched.some((entry) => entry.state === "open")) return { state: "active", pulls };
  if (matched.length > 0) return { state: "history", pulls };
  return { state: "clean", pulls };
}

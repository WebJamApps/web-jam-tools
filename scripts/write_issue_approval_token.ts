/**
 * Writes the issue-approval token when the /design-issue plan gate passes (web-jam-tools#595).
 *
 * Writes an approval token in the shape parsed by hooks/lib/check_issue_approval_token.ts. One token
 * covers the whole approved plan, every repository in it (web-jam-tools#1858
 * "scripts/write_issue_approval_token: one approval token covers every repository of an approved
 * plan"):
 *   {
 *     "session_id": "<the session that got approval>",
 *     "approvals": [
 *       { "repo": "<owner>/<repo>", "titles": ["exact title 1", ...] },
 *       { "repo": "<owner>/<other>", "titles": ["exact title 2", ...] }
 *     ],
 *     "expires_at": "<ISO 8601 timestamp>"
 *   }
 *
 * On the command line the approvals are grouped: each --title belongs to the --repo written before
 * it. A --title before any --repo, or a --repo with no --title, refuses. A later write in the same
 * session replaces the whole token, never one repository of it.
 *
 * Default token path: $HOME/.claude/state/issue-approval-tokens/<session-id>.json — one file per
 * session (web-jam-tools#1158), so two sessions writing approval at the same time never overwrite
 * each other. Refuses to write, and exits non-zero, when the session id is empty or unsafe to use as
 * a filename (contains "/", "\", or "..").
 * Supports path override via ISSUE_APPROVAL_TOKEN_PATH env var or --token-path flag — either one
 * keeps its pre-existing meaning: a single fixed file, ignoring the session id entirely.
 * Each write also deletes any EXPIRED token file left behind by another session in the same default
 * directory; unexpired files from other sessions are never touched. This cleanup only runs when
 * writing to the default per-session directory (not under a --token-path/ISSUE_APPROVAL_TOKEN_PATH
 * override, which names a single file rather than a directory of sessions).
 *
 * web-jam-tools#808: the CLI invocation below refuses to write at all unless
 * hooks/lib/check_token_write_authorization.ts's decision 21 check passes — the most recent
 * own-session, non-sidechain user turn must have invoked /design-issue or /file-issue, and the
 * invocation must not itself be a dispatched subagent's own turn. web-jam-tools#1054 (D-35) adds a
 * second way in: Josh's latest reply follows the agent showing every exact --title and does not open
 * with a refusal word, with no slash command needed. See resolveWriteContext() below
 * for how the transcript to check is located on each surface. The exported buildApprovalToken/
 * writeApprovalToken/writeApprovalTokenSync functions themselves stay unchanged and unauthorized —
 * they are the mechanical "write this already-authorized token" primitives the CLI block calls
 * only after authorizeWrite() passes; nothing else in this repo imports them directly.
 *
 * CLI usage:
 *   deno run --allow-env --allow-read --allow-write scripts/write_issue_approval_token.ts \
 *     --session-id "<session-id>" \
 *     --repo "WebJamApps/JaMmusic" \
 *     --title "Title 1" \
 *     --repo "WebJamApps/web-jam-back" \
 *     --title "Title 2" \
 *     --title "Title 3"
 */

import {authorizationEntries,UncertainAuthorship} from "../hooks/lib/agent_messages.ts";
import { dirname } from "@std/path";
import { parseArgs } from "@std/cli/parse-args";
import { readCodexTypedSession } from "../hooks/lib/codex_session_reader.ts";
import {
  type ApprovalToken,
  defaultTokenPath,
  isExpired,
  isSafeSessionId,
  loadToken,
  type RepoApproval,
} from "../hooks/lib/check_issue_approval_token.ts";
import {
  conversationIdFromTranscriptPath,
  loadTranscript,
  parseTranscriptJsonl, tagAntigravityEntries,
  type TranscriptEntry,
} from "../hooks/lib/select_transcript_entry.ts";
import {
  checkTokenWriteAuthorization,
  tailIsCurrentlySidechain,
  type TokenWriteAuthorizationResult,
} from "../hooks/lib/check_token_write_authorization.ts";

export interface WriteApprovalTokenOptions {
  sessionId: string;
  /** Every repository of the approved plan with its titles. Takes precedence over repo/titles. */
  approvals?: RepoApproval[];
  /** A one-repository plan: shorthand for `approvals: [{ repo, titles }]`. */
  repo?: string;
  titles?: string[];
  expiresAt?: string;
  ttlHours?: number;
  tokenPath?: string;
}

/** "name" becomes "WebJamApps/name"; "owner/name" is kept. Empty stays empty. */
function qualifyRepo(raw: string): string {
  const repo = raw.trim();
  if (!repo) return "";
  return repo.includes("/") ? repo : `WebJamApps/${repo}`;
}

/**
 * Normalizes the plan's approvals: qualified repository names, trimmed non-empty titles, and one
 * entry per repository (a repository written twice has its titles merged in order). Throws when the
 * plan names no repository or a repository with no title.
 */
function normalizeApprovals(raw: RepoApproval[]): RepoApproval[] {
  if (raw.length === 0) throw new Error("repo is required and cannot be empty");
  const merged = new Map<string, string[]>();
  for (const approval of raw) {
    const repo = qualifyRepo(approval.repo ?? "");
    if (!repo) throw new Error("repo is required and cannot be empty");
    const titles = (approval.titles ?? []).map((t) => t.trim()).filter((t) => t.length > 0);
    if (titles.length === 0) {
      throw new Error(`titles must contain at least one non-empty title for ${repo}`);
    }
    const existing = merged.get(repo) ?? [];
    for (const title of titles) if (!existing.includes(title)) existing.push(title);
    merged.set(repo, existing);
  }
  return [...merged].map(([repo, titles]) => ({ repo, titles }));
}

/** The writer's command-line options; the main block and `groupApprovalArgs` both parse with it. */
const WRITER_ARGS_OPTIONS = {
  string: [
    "session-id",
    "repo",
    "title",
    "titles",
    "titles-file",
    "expires-at",
    "ttl-hours",
    "token-path",
  ],
  boolean: ["json", "help"],
  collect: ["title", "repo"],
  alias: {
    s: "session-id",
    r: "repo",
    t: "title",
    p: "token-path",
    h: "help",
  },
} as const;

/** How many --repo and --title values `parseArgs` collects from `argv`. */
function countRepoAndTitle(argv: string[]): { repo: number; title: number } {
  const parsed = parseArgs(argv, WRITER_ARGS_OPTIONS);
  return {
    repo: [parsed.repo ?? []].flat().length,
    title: [parsed.title ?? []].flat().length,
  };
}

/**
 * Reads the command line's --repo/-r and --title/-t flags IN ORDER, so each title belongs to the
 * repository written before it. The values and their argument boundaries come from `parseArgs`
 * itself, so every form it accepts reads the same here (`--`, `--x=V`, `-x=V`, `-xV`, `-x -`,
 * grouped short flags such as `-jr V`). Only the interleaving is added: `parseArgs` is run on each
 * growing prefix of `argv`, and the argument at which a repository or title count rises is where
 * that flag sits. A flag counts the moment its own argument appears, before its value does, so the
 * order never depends on a later argument. When one grouped argument such as `-tr` raises both
 * counts, its letters give their order. If the placed flags ever disagree with `parseArgs`'s own
 * counts the call refuses, so an approved title is never dropped or attached to the wrong
 * repository. `extraTitles` (from --titles, --titles-file or bare arguments, which carry no
 * position) join the only repository when exactly one is named. Returns an error string for a
 * title before any repository, a repository with no title, or extra titles that cannot say which
 * of several repositories they belong to.
 */
export function groupApprovalArgs(
  argv: string[],
  extraTitles: string[] = [],
): { approvals: RepoApproval[] } | { error: string } {
  const order: Array<"repo" | "title"> = [];
  let before = { repo: 0, title: 0 };
  for (let i = 0; i < argv.length; i++) {
    const after = countRepoAndTitle(argv.slice(0, i + 1));
    const rise = { repo: after.repo - before.repo, title: after.title - before.title };
    if (rise.repo > 0 && rise.title > 0) {
      for (const letter of argv[i].slice(1)) {
        const kind = letter === "r" ? "repo" : letter === "t" ? "title" : undefined;
        if (kind && rise[kind] > 0) {
          order.push(kind);
          rise[kind]--;
        }
      }
    }
    for (const kind of ["repo", "title"] as const) {
      for (let k = 0; k < rise[kind]; k++) order.push(kind);
    }
    before = after;
  }
  const parsed = parseArgs(argv, WRITER_ARGS_OPTIONS);
  const values = {
    repo: [parsed.repo ?? []].flat().map(String),
    title: [parsed.title ?? []].flat().map(String),
  };
  const placed = (kind: "repo" | "title") => order.filter((k) => k === kind).length;
  if (placed("repo") !== values.repo.length || placed("title") !== values.title.length) {
    return {
      error:
        "could not read which --repo each --title belongs to; write each one as --repo <owner/repo> --title <title>",
    };
  }
  const groups: RepoApproval[] = [];
  const next = { repo: 0, title: 0 };
  for (const kind of order) {
    const value = values[kind][next[kind]++];
    if (kind === "repo") groups.push({ repo: value, titles: [] });
    else if (groups.length === 0) return { error: `--title "${value}" comes before any --repo` };
    else groups[groups.length - 1].titles.push(value);
  }
  const extras = extraTitles.map((t) => t.trim()).filter((t) => t.length > 0);
  if (extras.length > 0) {
    if (groups.length > 1) {
      return {
        error:
          "--titles, --titles-file and bare titles cannot say which --repo they belong to; write --title after each --repo instead",
      };
    }
    if (groups.length === 1) groups[0].titles.push(...extras);
    else return { error: "titles were given with no --repo" };
  }
  for (const group of groups) {
    if (!group.titles.some((t) => t.trim().length > 0)) {
      return { error: `--repo ${group.repo || '""'} has no --title` };
    }
  }
  return { approvals: groups };
}

/**
 * Builds and validates an ApprovalToken object.
 * Throws an Error if required fields are missing or invalid.
 */
export function buildApprovalToken(options: WriteApprovalTokenOptions): ApprovalToken {
  const sessionId = options.sessionId?.trim();
  if (!sessionId) {
    throw new Error("sessionId is required and cannot be empty");
  }
  if (!isSafeSessionId(sessionId)) {
    throw new Error(
      `sessionId is not safe to use as a filename (must not contain "/", "\\", or ".."): ${
        JSON.stringify(sessionId)
      }`,
    );
  }

  const approvals = normalizeApprovals(
    options.approvals && options.approvals.length > 0
      ? options.approvals
      : options.repo?.trim()
      ? [{ repo: options.repo, titles: options.titles ?? [] }]
      : [],
  );

  let expiresAt = options.expiresAt?.trim();
  if (!expiresAt) {
    const ttlHours = options.ttlHours ?? 4;
    expiresAt = new Date(Date.now() + ttlHours * 3600_000).toISOString();
  } else {
    const parsed = Date.parse(expiresAt);
    if (Number.isNaN(parsed)) {
      throw new Error(`Invalid expiresAt timestamp: ${expiresAt}`);
    }
  }

  return {
    session_id: sessionId,
    approvals,
    expires_at: expiresAt,
  };
}

/**
 * Deletes every EXPIRED `*.json` file in `dir` other than `keepPath` (web-jam-tools#1158). Unexpired
 * files — including another session's live approval — are never touched. Best-effort: an unreadable
 * or malformed file is left alone (not deleted, not treated as an error), and a missing/unlistable
 * directory is a silent no-op — this sweep piggybacks on a successful write, it never blocks one.
 */
async function sweepExpiredTokenFiles(
  dir: string,
  keepPath: string,
  nowMs: number,
): Promise<void> {
  let entries: Deno.DirEntry[];
  try {
    entries = [];
    for await (const entry of Deno.readDir(dir)) entries.push(entry);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile || !entry.name.endsWith(".json")) continue;
    const filePath = `${dir}/${entry.name}`;
    if (filePath === keepPath) continue;
    const otherToken = loadToken(filePath);
    if (!otherToken) continue;
    if (isExpired(otherToken, nowMs)) {
      try {
        await Deno.remove(filePath);
      } catch {
        // best-effort cleanup — a failed delete never blocks the write that triggered it
      }
    }
  }
}

/** Synchronous counterpart of sweepExpiredTokenFiles(), same contract. */
function sweepExpiredTokenFilesSync(dir: string, keepPath: string, nowMs: number): void {
  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(dir)];
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile || !entry.name.endsWith(".json")) continue;
    const filePath = `${dir}/${entry.name}`;
    if (filePath === keepPath) continue;
    const otherToken = loadToken(filePath);
    if (!otherToken) continue;
    if (isExpired(otherToken, nowMs)) {
      try {
        Deno.removeSync(filePath);
      } catch {
        // best-effort cleanup — a failed delete never blocks the write that triggered it
      }
    }
  }
}

/**
 * Writes the approval token to disk asynchronously.
 */
export async function writeApprovalToken(
  options: WriteApprovalTokenOptions,
): Promise<{ token: ApprovalToken; path: string }> {
  const token = buildApprovalToken(options);
  const path = options.tokenPath || defaultTokenPath(token.session_id);
  const dir = dirname(path);
  if (dir && dir !== ".") {
    await Deno.mkdir(dir, { recursive: true });
  }
  await Deno.writeTextFile(path, JSON.stringify(token, null, 2) + "\n");
  const usingSessionDir = !options.tokenPath && !Deno.env.get("ISSUE_APPROVAL_TOKEN_PATH");
  if (usingSessionDir) {
    await sweepExpiredTokenFiles(dir, path, Date.now());
  }
  return { token, path };
}

/**
 * Writes the approval token to disk synchronously.
 */
export function writeApprovalTokenSync(
  options: WriteApprovalTokenOptions,
): { token: ApprovalToken; path: string } {
  const token = buildApprovalToken(options);
  const path = options.tokenPath || defaultTokenPath(token.session_id);
  const dir = dirname(path);
  if (dir && dir !== ".") {
    Deno.mkdirSync(dir, { recursive: true });
  }
  Deno.writeTextFileSync(path, JSON.stringify(token, null, 2) + "\n");
  const usingSessionDir = !options.tokenPath && !Deno.env.get("ISSUE_APPROVAL_TOKEN_PATH");
  if (usingSessionDir) {
    sweepExpiredTokenFilesSync(dir, path, Date.now());
  }
  return { token, path };
}

/**
 * Resolved authorization-check inputs for one CLI invocation: the transcript entries to scan,
 * whose conversation counts as "own", and whether this call is itself a subagent's turn.
 */
export interface ResolvedWriteContext {
  source?: {raw:string;tool:"claude"|"agy"};
  entries: TranscriptEntry[];
  ownConversationId: string | null;
  isSubagentInvocation: boolean;
}

/**
 * Claude Code discovery: finds THIS session's own transcript file purely from its session id, with
 * no hook-delivered payload to read it from (this script is a plain CLI, not a hook). Transcripts
 * live at ~/.claude/projects/<project-slug>/<session-id>.jsonl, but the slug is derived from
 * wherever the Claude Code process was originally launched — NOT the script's current working
 * directory, which a prior `cd` (e.g. into a /work-issue worktree) may have moved — so the slug
 * cannot be reconstructed from Deno.cwd(). Session ids are UUIDs, so searching every project
 * directory for a file named exactly "<session-id>.jsonl" is unambiguous and avoids needing the
 * slug algorithm at all.
 */
export async function resolveClaudeCodeWriteContext(
  sessionId: string,
  strict = false,
  home = Deno.env.get("HOME") || Deno.env.get("USERPROFILE") || "",
): Promise<ResolvedWriteContext | null> {
  if (!sessionId) return null;
  if (strict && !isSafeSessionId(sessionId)) return null;

  const projectsDir = `${home}/.claude/projects`;
  let matchPath: string | null = null;
  try {
    for await (const projectEntry of Deno.readDir(projectsDir)) {
      if (!projectEntry.isDirectory) continue;
      const candidate = `${projectsDir}/${projectEntry.name}/${sessionId}.jsonl`;
      try {
        await Deno.stat(candidate);
        if (strict && matchPath) return null;
        matchPath = candidate;
        if (!strict) break;
      } catch (error) {
        if (strict && !(error instanceof Deno.errors.NotFound)) return null;
        continue;
      }
    }
  } catch {
    return null;
  }
  if (!matchPath) return null;
  const raw=await Deno.readTextFile(matchPath);
  const entries=parseTranscriptJsonl(raw,strict);
  return {
    entries,source:{tool:"claude",raw},
    ownConversationId:sessionId,
    isSubagentInvocation: tailIsCurrentlySidechain(entries),
  };
}

export interface AntigravityWriteTarget {
  conversationId?: string;
  transcriptPath?: string;
  recordPath?: string;
}

/**
 * Antigravity discovery uses two sources with separate roles. The conversation id and transcript
 * path come from the caller, which receives them from the skill-run hook (AGY_CONVERSATION_ID,
 * AGY_TRANSCRIPT_PATH); unlike Claude Code, agy's transcript cannot be located from a session id,
 * because Antigravity keys transcripts by conversationId. The shared record written by
 * hooks/lib/agy_hook_shim.ts's recordInvocation() — every agy tool call's payload (conversationId,
 * transcriptPath) appended to AGY_HOOK_RECORD_PATH (default /tmp/agy-hook-invocations.jsonl,
 * web-jam-tools#816) — only corroborates that pair: it never supplies the conversation in strict
 * mode.
 *
 * Both commands that read what Josh typed on agy, fix-pr push and this token writer, use strict
 * mode (web-jam-tools#1845, web-jam-tools#1846): the caller supplies the conversation id and
 * transcript path handed to it by the skill-run hook; strict mode refuses any damaged record, passes
 * over rows of other conversations or rows naming no conversation, and reads the transcript only
 * when one of that conversation's rows names the exact same transcript path. Non-strict mode, which
 * takes the newest valid row naming any conversation, has no production caller.
 *
 * Antigravity's transcript carries no in-band signal distinguishing a subagent's turn from a
 * person's: a subagent's opening prompt, composed by its parent, is filed as USER_INPUT /
 * USER_EXPLICIT inside the same `<USER_REQUEST>` wrapper as a person's turn, so a prompt opening
 * "File an issue for …" would otherwise authorize a token the subagent wrote for itself.
 * isSubagentInvocation is therefore decided from outside the transcript, by
 * isAntigravitySubagentConversation().
 */
export async function resolveAntigravityWriteContext(
  strict = false,
  target?: AntigravityWriteTarget,
): Promise<ResolvedWriteContext | null> {
  const targetConversationId = target?.conversationId?.trim() ? target.conversationId : "";
  const targetTranscriptPath = target?.transcriptPath?.trim() ? target.transcriptPath : "";
  if (strict && (!targetConversationId || !targetTranscriptPath)) {
    return null;
  }

  const recordPath =
    (target?.recordPath !== undefined ? target.recordPath : Deno.env.get("AGY_HOOK_RECORD_PATH")) ||
    "/tmp/agy-hook-invocations.jsonl";
  let text: string;
  try {
    text = await Deno.readTextFile(recordPath);
  } catch {
    return null;
  }
  const lines = text.split("\n").filter((l) => l.trim().length > 0);

  if (strict) {
    const conversationRows: Record<string, unknown>[] = [];
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return null;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return null;
      }
      const rec = parsed as Record<string, unknown>;
      if (rec.conversationId === targetConversationId) {
        conversationRows.push(rec);
      }
    }
    if (conversationRows.length === 0) return null;
    if (
      conversationRows.some(
        (rec) => typeof rec.transcriptPath !== "string" || !rec.transcriptPath.trim(),
      )
    ) {
      return null;
    }
    if (!conversationRows.some((rec) => rec.transcriptPath === targetTranscriptPath)) {
      return null;
    }
    let entries: TranscriptEntry[];
    let raw:string;
    try {
      raw=await Deno.readTextFile(targetTranscriptPath);
      entries=tagAntigravityEntries(parseTranscriptJsonl(raw,true),{conversationId:conversationIdFromTranscriptPath(targetTranscriptPath)});
    } catch {
      return null;
    }
    return {
      entries,
      source:{tool:"agy",raw},ownConversationId: targetConversationId,
      isSubagentInvocation: await antigravityTranscriptIsSubagent(
        targetTranscriptPath,
        targetConversationId,
      ),
    };
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      continue;
    }
    const rec = parsed as Record<string, unknown>;
    const conversationId = typeof rec.conversationId === "string" ? rec.conversationId : "";
    const transcriptPath = typeof rec.transcriptPath === "string" ? rec.transcriptPath : "";
    if (!conversationId || !transcriptPath) {
      continue;
    }
    let entries: TranscriptEntry[];
    try {
      entries = await loadTranscript(transcriptPath);
    } catch {
      return null;
    }
    return {
      entries,
      ownConversationId: conversationId,
      isSubagentInvocation: await antigravityTranscriptIsSubagent(transcriptPath, conversationId),
    };
  }
  return null;
}

/**
 * Antigravity records every subagent it starts at
 * `<brain>/<parent conversationId>/.system_generated/subagents/<child conversationId>.json`. The
 * surface writes that file itself when it spawns the subagent, before the subagent's first tool
 * call, so a conversation is a subagent exactly when another conversation's subagents directory
 * names it.
 *
 * Returns null when the brain directory cannot be read, which callers treat as a subagent: "could
 * not look" must never pass as "not a subagent".
 */
export async function isAntigravitySubagentConversation(
  brainRoot: string,
  conversationId: string,
): Promise<boolean | null> {
  if (!conversationId) return null;
  try {
    for await (const entry of Deno.readDir(brainRoot)) {
      if (!entry.isDirectory || entry.name === conversationId) continue;
      try {
        await Deno.stat(
          `${brainRoot}/${entry.name}/.system_generated/subagents/${conversationId}.json`,
        );
        return true;
      } catch (err) {
        if (err instanceof Deno.errors.NotFound) continue;
        return null;
      }
    }
  } catch {
    return null;
  }
  return false;
}

/** The brain directory an Antigravity transcript path sits under, or null when it is not one. */
export function antigravityBrainRoot(transcriptPath: string): string | null {
  const match = transcriptPath.match(/^(.*\/brain)\/[^/]+\//);
  return match ? match[1] : null;
}

/**
 * True when the Antigravity conversation behind this transcript is a subagent, or when that cannot
 * be established — a path outside the brain layout, or an unreadable brain directory, fails closed.
 */
async function antigravityTranscriptIsSubagent(
  transcriptPath: string,
  conversationId: string,
): Promise<boolean> {
  const brainRoot = antigravityBrainRoot(transcriptPath);
  if (!brainRoot) return true;
  const ids = new Set([conversationId, conversationIdFromTranscriptPath(transcriptPath)]);
  for (const id of ids) {
    if (!id) continue;
    if ((await isAntigravitySubagentConversation(brainRoot, id)) !== false) return true;
  }
  return false;
}

/**
 * Resolves the authorization context for one real CLI invocation: explicit flags first (also how
 * tests exercise the full path without needing real Claude Code/agy state on disk), then Claude
 * Code discovery, then Antigravity discovery. Undetermined (no session id, no explicit transcript,
 * neither surface's discovery finds anything) resolves to null conversation identity, which
 * checkTokenWriteAuthorization refuses rather than guesses at.
 */
export async function resolveWriteContext(
  options: { sessionId: string; transcriptPath?: string; conversationId?: string },
): Promise<ResolvedWriteContext> {
  if (options.transcriptPath) {
    let entries: TranscriptEntry[];
    let raw:string|undefined;
    try {
      raw=await Deno.readTextFile(options.transcriptPath);
      entries=tagAntigravityEntries(parseTranscriptJsonl(raw,true),{conversationId:conversationIdFromTranscriptPath(options.transcriptPath)});
    } catch {
      entries = [];
    }
    const ownConversationId = options.conversationId || options.sessionId || null;
    const isAntigravityTranscript = antigravityBrainRoot(options.transcriptPath) !== null;
    return {
      entries,
      ownConversationId, source:raw?{raw, tool:isAntigravityTranscript?"agy":"claude"}:undefined,
      isSubagentInvocation: tailIsCurrentlySidechain(entries) ||
        (isAntigravityTranscript &&
          await antigravityTranscriptIsSubagent(options.transcriptPath, ownConversationId || "")),
    };
  }

  if (Deno.env.get("CODEX_THREAD_ID")) {
    const session = await readCodexTypedSession();
    if (options.sessionId !== session.threadId) {
      throw new Error("Approval token session id does not match CODEX_THREAD_ID");
    }
    const call = session.latestSkillCall;
    return {
      // Only a real typed skill is adapted; plain prose never becomes a filing invocation.
      entries: call
        ? [{ type: "user", message: { role: "user", content: `/${call.name} ${call.arguments}` } }]
        : [],
      ownConversationId: session.threadId,
      isSubagentInvocation: false,
    };
  }

  const claudeCode = await resolveClaudeCodeWriteContext(options.sessionId,true);
  if (claudeCode) return claudeCode;

  // The conversation the skill-run hook handed this command, read in strict mode: never the newest
  // row of the shared record, which can be another conversation's (web-jam-tools#1846).
  const antigravity = await resolveAntigravityWriteContext(true, {
    conversationId: Deno.env.get("AGY_CONVERSATION_ID"),
    transcriptPath: Deno.env.get("AGY_TRANSCRIPT_PATH"),
    recordPath: Deno.env.get("AGY_HOOK_RECORD_PATH"),
  });
  if (antigravity && antigravity.ownConversationId === options.sessionId) return antigravity;

  return { entries: [], ownConversationId: null, isSubagentInvocation: false };
}

/** Serve token and fix-pr checks from the same original transcript snapshot. */
export function attributedContext(context:ResolvedWriteContext,home?:string) {
  const {source,ownConversationId:session}=context;
  if (!source||!session||context.isSubagentInvocation) return context;
  return {...context,entries:authorizationEntries({tool:source.tool,session},source.raw,context.entries,home)};
}

/** Runs the decision 21 authorization check for one CLI invocation. Exported for testing. */
export async function authorizeWrite(
  options: {
    sessionId: string;
    transcriptPath?: string;
    conversationId?: string;
    titles?: readonly string[];
    home?:string;
  },
): Promise<TokenWriteAuthorizationResult> {
  try{
    const context = attributedContext(await resolveWriteContext(options),options.home);
    return checkTokenWriteAuthorization({ ...context, titles: options.titles });
  }catch(error){
    if(error instanceof UncertainAuthorship)return {ok:false,reason:error.message};
    throw error;
  }
}

if (import.meta.main) {
  try {
    const args = parseArgs(Deno.args, WRITER_ARGS_OPTIONS);

    if (args.help) {
      console.log(
        `Usage: deno run --allow-env --allow-read --allow-write scripts/write_issue_approval_token.ts [options]

Options:
  -s, --session-id <id>     Session ID that received plan-gate approval (defaults to
                            $CODEX_THREAD_ID, $CLAUDE_CODE_SESSION_ID, $CLAUDE_SESSION_ID, or $SESSION_ID)
  -r, --repo <owner/repo>   A repository of the approved plan (e.g. WebJamApps/web-jam-tools);
                            repeat it once per repository
  -t, --title <title>       An approved issue title; it belongs to the --repo written before it
                            (repeat it for every title in that repository)
  --titles <list|json>      Approved titles as JSON array or comma-separated list (one --repo only)
  --titles-file <path>      Path to file with titles, one per line or a JSON array (one --repo only)

One token covers the whole plan: run the writer once with every repository and its titles, e.g.
  --repo WebJamApps/JaMmusic --title "A" --repo WebJamApps/web-jam-back --title "B" --title "C"
A later write in the same session replaces the whole token.
  --ttl-hours <hours>       Token TTL in hours (default: 4)
  --expires-at <iso>        Explicit expiration ISO 8601 timestamp
  -p, --token-path <path>   Override token output path (defaults to $ISSUE_APPROVAL_TOKEN_PATH or ~/.claude/state/issue-approval-tokens/<session-id>.json)
  --json                    Output written token as JSON to stdout
  -h, --help                Show this help message
`,
      );
      Deno.exit(0);
    }

    const sessionId = args["session-id"] ||
      Deno.env.get("CODEX_THREAD_ID") ||
      Deno.env.get("CLAUDE_CODE_SESSION_ID") ||
      Deno.env.get("CLAUDE_SESSION_ID") ||
      Deno.env.get("SESSION_ID") ||
      "";
    // --title values are read in order alongside --repo by groupApprovalArgs() below; these are the
    // positionless title sources, which can only join a plan that names exactly one repository.
    const titles: string[] = [];
    const hasTitleFlag = (args.title as unknown[]).length > 0;

    if (args.titles) {
      try {
        const parsed = JSON.parse(args.titles);
        if (Array.isArray(parsed)) {
          titles.push(...parsed.map(String));
        } else {
          titles.push(...args.titles.split(","));
        }
      } catch {
        titles.push(...args.titles.split(","));
      }
    }

    if (args["titles-file"]) {
      const content = await Deno.readTextFile(args["titles-file"]);
      try {
        const parsed = JSON.parse(content);
        if (Array.isArray(parsed)) {
          titles.push(...parsed.map(String));
        } else {
          titles.push(...content.split("\n"));
        }
      } catch {
        titles.push(...content.split("\n"));
      }
    }

    if (!hasTitleFlag && titles.length === 0 && args._.length > 0) {
      titles.push(...args._.map(String));
    }

    const grouped = groupApprovalArgs(Deno.args, titles);
    if ("error" in grouped) {
      console.error(`Refused to write approval token: ${grouped.error}.`);
      Deno.exit(1);
    }
    const approvals = grouped.approvals;
    const allTitles = approvals.flatMap((a) => a.titles);

    const ttlHours = args["ttl-hours"] ? Number(args["ttl-hours"]) : undefined;
    const expiresAt = args["expires-at"];
    const tokenPath = args["token-path"];

    // web-jam-tools#808: refuse unless the most recent own-session, non-sidechain user turn
    // invoked /design-issue or /file-issue, and never for a dispatched subagent's own turn — see
    // hooks/lib/check_token_write_authorization.ts for the decision and this file's
    // resolveWriteContext() for how each surface's transcript is located.
    //
    // web-jam-tools#866: transcript/conversation-identity override is a test-only seam, never a
    // CLI flag — a documented, supported flag that lets the caller hand-pick the exact evidence
    // Gate 2 judges it against reopens the bypass this file exists to close (the PR's own tests
    // were a working proof-of-concept of that). These env vars are never read from --help, never
    // documented for normal use, and a real invocation never sets them — same seam convention as
    // STATUSLINE_DOWNSTREAM_CMD in docs/scripts.md. Real invocations always go through
    // the surface-specific auto-discovery in resolveWriteContext above.
    const testTranscriptPath = Deno.env.get(
      "WRITE_ISSUE_APPROVAL_TOKEN_TEST_TRANSCRIPT_PATH",
    );
    const testConversationId = Deno.env.get(
      "WRITE_ISSUE_APPROVAL_TOKEN_TEST_CONVERSATION_ID",
    );
    const authorization = await authorizeWrite({
      sessionId,
      transcriptPath: testTranscriptPath || undefined,
      conversationId: testConversationId || undefined,
      titles: allTitles,
    });
    if (!authorization.ok) {
      console.error(`Refused to write approval token: ${authorization.reason}`);
      Deno.exit(1);
    }

    const { token, path } = await writeApprovalToken({
      sessionId,
      approvals,
      ttlHours,
      expiresAt,
      tokenPath,
    });

    if (args.json) {
      console.log(JSON.stringify(token, null, 2));
    } else {
      console.log(`Approval token successfully written to ${path}`);
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    Deno.exit(1);
  }
}

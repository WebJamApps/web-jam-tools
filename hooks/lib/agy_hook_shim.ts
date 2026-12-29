/**
 * agy-hook-shim — the translation shim (web-jam-tools#432).
 *
 * Antigravity (agy/Flash) speaks a different PreToolUse/PostToolUse hook
 * protocol than Claude Code, and neither Claude veto mechanism (`exit 2`,
 * `hookSpecificOutput.permissionDecision`) is honoured there — so every hook
 * registered directly into `~/.gemini/config/hooks.json` fires but is a
 * no-op (measured 2026-08-07, see the issue for the full write-up). Rather
 * than teach all twelve existing hooks to speak both protocols, this single
 * shim sits in front of an UNMODIFIED hook and does the translation:
 *
 *   1. normalize agy's camelCase payload into the Claude shape the hook
 *      already parses (`toolCall.name` -> `tool_name`, `toolCall.args` ->
 *      `tool_input`, `transcriptPath` -> `transcript_path`, and known agy
 *      tool/arg names -> their Claude equivalents),
 *   2. enforce the REAL matcher itself, and skip running the underlying
 *      hook at all when it doesn't match. This is NOT because agy ignores
 *      its own `matcher` field — agy filters which `hooks.json` entries it
 *      calls AT ALL by testing the registered matcher against agy's OWN
 *      native tool names (e.g. `run_command`, not `Bash`), so a matcher
 *      registered as a Claude-shaped value never matches and the entry is
 *      silently never invoked (web-jam-tools#1036, measured 2026-09-16 —
 *      corrects the "agy ignores that field entirely" claim this comment
 *      carried before). `scripts/install-hooks.sh` therefore registers
 *      every agy-side entry under matcher `.*` so agy always calls this
 *      shim, and passes the REAL matcher separately, base64-encoded, as
 *      this shim's second CLI argument — enforced here, unchanged,
 *   3. run the existing hook, unmodified, feeding it the normalized JSON,
 *   4. convert its verdict (`exit 2`, or
 *      `hookSpecificOutput.permissionDecision`) into agy's own reply shape —
 *      for `PreToolUse`, `{"decision":"deny"|"allow"|"ask","reason":"..."}`
 *      (confirmed working 2026-08-07 — see finding 6 in web-jam-tools#432);
 *      for `PostToolUse`, a DIFFERENT contract — `{}` for allow, or
 *      `{"overwrite_result":"..."}` for deny/ask, since `PostToolHookResult`
 *      has no `decision` field at all (verified by decoding the shipped agy
 *      binary — see `toAgyReply()` below and the issue that fixed this).
 *
 * Field-name evidence: `run_command` (`CommandLine`/`Cwd`) was verified by
 * finding 3. The 2026-10-31 live probe recorded `edit_file`
 * (`Path`/`Target`/`Replacement`) and `write_file` (`Path`/`Content`), as
 * documented in the hooks design's "agy's file tools" section. Earlier
 * `TargetFile`/`CodeContent`/`ReplacementContent`/`ReplacementChunks` names
 * remain supported. Unmapped names and arguments pass through unchanged;
 * recognition after a tool rename is separate work.
 */

import {
  isPlaceholderValue,
  looksSynthetic,
  SPECIFIC_PATTERNS,
} from "./detect_credential_literal.ts";
import { publishAgyIdentity, type PublishAgyIdentityOptions } from "./agy_identity.ts";

export interface AgyToolCall {
  name?: string;
  args?: Record<string, unknown>;
}

export interface AgyPayload {
  toolCall?: AgyToolCall;
  transcriptPath?: string;
  conversationId?: string;
  stepIdx?: number;
  artifactDirectoryPath?: string;
  workspacePaths?: string[];
  modelName?: string;
  cwd?: string;
  error?: unknown;
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p);
}

export const DEFAULT_RECORD_PATH = "/tmp/agy-hook-invocations.jsonl";
export const MAX_RECORD_BYTES = 5 * 1024 * 1024; // 5 MB file size limit
export const RETAINED_RECORD_BYTES = 2 * 1024 * 1024; // Retain 2 MB on rotation

export function getRecordPath(): string | undefined {
  try {
    const custom = Deno.env.get("AGY_HOOK_RECORD_PATH");
    if (custom !== undefined) {
      const lower = custom.trim().toLowerCase();
      if (
        lower === "off" || lower === "false" || lower === "0" || lower === "none" || lower === ""
      ) {
        return undefined;
      }
      return custom;
    }
    return DEFAULT_RECORD_PATH;
  } catch {
    return DEFAULT_RECORD_PATH;
  }
}

export interface RecordedInvocation {
  timestamp: string;
  event: "PreToolUse" | "PostToolUse";
  matcher: string;
  targetHookPath: string;
  toolCall?: AgyToolCall;
  transcriptPath?: string;
  conversationId?: string;
  stepIdx?: number;
  artifactDirectoryPath?: string;
  workspacePaths?: string[];
  modelName?: string;
  error?: unknown;
  rawInput?: string;
  [key: string]: unknown;
}

/**
 * Redacts credential-shaped literals from recorded lines to prevent persisting plaintext secrets (web-jam-tools#821 review suggestion).
 */
export function redactSensitiveText(text: string): string {
  let redacted = text;
  for (const [, pattern] of SPECIFIC_PATTERNS) {
    const globalPattern = new RegExp(
      pattern.source,
      pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g",
    );
    redacted = redacted.replace(globalPattern, (match) => {
      if (isPlaceholderValue(match) || looksSynthetic(match)) return match;
      return "[REDACTED_CREDENTIAL]";
    });
  }
  return redacted;
}

/**
 * Appends a recorded invocation entry to the target JSONL file on disk (web-jam-tools#816).
 * Automatically redacts credential literals, bounds file size to MAX_RECORD_BYTES with rotation,
 * applies user-only (0o600) file permissions, and fails safely on any I/O error so hook execution is never interrupted.
 */
export async function recordInvocation(
  entry: Record<string, unknown>,
  recordPath?: string,
): Promise<void> {
  const targetPath = recordPath ?? getRecordPath();
  if (!targetPath) return;

  try {
    const rawLine = JSON.stringify(entry) + "\n";
    const line = redactSensitiveText(rawLine);

    try {
      const stat = await Deno.stat(targetPath);
      if (stat.size > MAX_RECORD_BYTES) {
        const text = await Deno.readTextFile(targetPath);
        const sliced = text.slice(Math.max(0, text.length - RETAINED_RECORD_BYTES));
        const firstNewline = sliced.indexOf("\n");
        const retained = firstNewline !== -1 ? sliced.slice(firstNewline + 1) : sliced;
        await Deno.writeTextFile(targetPath, retained, { mode: 0o600 });
      }
    } catch {
      // File may not exist yet; proceed to write
    }

    await Deno.writeTextFile(targetPath, line, { append: true, create: true, mode: 0o600 });
  } catch {
    // Fail-safe: recording must never crash or change allow/deny verdicts.
  }
}

// VERIFIED (web-jam-tools#432 finding 3, measured 2026-08-07): agy's shell
// tool is `run_command`; Claude Code's equivalent tool name is `Bash`.
// VERIFIED (web-jam-tools#1055 / web-jam-tools#1057, measured 2026-10-12): agy
// native file-edit and GitHub MCP issue-write tools.
const TOOL_NAME_MAP: Record<string, string> = {
  run_command: "Bash",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  write_file: "Write",
  write_to_file: "Write",
  issue_write: "mcp__github__issue_write",
  sub_issue_write: "mcp__github__sub_issue_write",
  mcp_github_issue_write: "mcp__github__issue_write",
  mcp_github_sub_issue_write: "mcp__github__sub_issue_write",
};

export function mapAgyToolName(name: string, args?: Record<string, unknown>): string {
  // Own-property checks only: an inherited name such as `toString` is not a
  // translation, so such a tool stays untranslated and reaches both guards.
  if (name === "call_mcp_tool" && args && typeof args.ToolName === "string") {
    if (Object.hasOwn(TOOL_NAME_MAP, args.ToolName)) {
      return TOOL_NAME_MAP[args.ToolName];
    }
  }
  return Object.hasOwn(TOOL_NAME_MAP, name) ? TOOL_NAME_MAP[name] : name;
}

/**
 * The name an agy tool the shim does not translate reaches a guard under, when
 * that guard's matcher names `AgyUntranslated` rather than the tool's own name
 * (dropbox-guards-design.md, "agy tools the shim does not translate"). A guard
 * whose matcher already names the tool's own agy name (the Gmail fence, the
 * personal-numbers read guard on `view_file|read_file`) keeps receiving that
 * name, so those registrations are unaffected.
 */
export const AGY_UNTRANSLATED = "AgyUntranslated";

/** True when the shim has no Claude Code name for this agy tool call. */
export function isUntranslatedAgyTool(name: unknown, args?: Record<string, unknown>): boolean {
  if (typeof name !== "string") return true;
  return mapAgyToolName(name, args) === name;
}

/**
 * The tool name a call reaches the target hook under, or `undefined` when the
 * matcher does not select it. The translated (or own) name wins; an
 * untranslated tool falls back to `AgyUntranslated`.
 */
export function selectToolName(
  matcher: string,
  rawName: unknown,
  args?: Record<string, unknown>,
): string | undefined {
  const name = typeof rawName === "string" ? rawName : "";
  const toolName = mapAgyToolName(name, args);
  if (typeof rawName === "string" && matcherMatches(matcher, toolName)) return toolName;
  if (isUntranslatedAgyTool(rawName, args) && matcherMatches(matcher, AGY_UNTRANSLATED)) {
    return AGY_UNTRANSLATED;
  }
  return undefined;
}

/**
 * Claude's PreToolUse `matcher` is a regex tested against the tool name
 * (a bare name, an `A|B` alternation, or a real regex like
 * `mcp__.*__issue_write` are all valid matcher strings already in use in
 * this repo). Anchored full-match, same semantics either engine would apply
 * to a matcher this specific.
 */
export function matcherMatches(matcher: string, toolName: string): boolean {
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName);
  } catch {
    // An unparseable matcher must never silently match everything.
    return false;
  }
}

export function buildToolInput(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args };
  if (
    args.Arguments !== null &&
    typeof args.Arguments === "object" &&
    !Array.isArray(args.Arguments)
  ) {
    Object.assign(out, args.Arguments);
  } else if (typeof args.Arguments === "string") {
    try {
      const parsed = JSON.parse(args.Arguments);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        Object.assign(out, parsed);
      }
    } catch {
      // Unparseable JSON string in Arguments: leave out untouched
    }
  }
  if (out.command === undefined && args.CommandLine !== undefined) {
    out.command = args.CommandLine;
  }
  if (out.cwd === undefined && args.Cwd !== undefined) {
    out.cwd = args.Cwd;
  }
  const filePath = args.TargetFile ?? args.Path;
  if (out.file_path === undefined && filePath !== undefined) {
    out.file_path = filePath;
  }
  const oldString = args.TargetContent ?? args.Target;
  if (out.old_string === undefined && oldString !== undefined) {
    out.old_string = oldString;
  }
  const newString = args.ReplacementContent ?? args.Replacement;
  if (out.new_string === undefined && newString !== undefined) {
    out.new_string = newString;
  }
  const content = args.CodeContent ?? args.Content ?? newString;
  if (out.content === undefined && content !== undefined) {
    out.content = content;
  }
  return out;
}

/**
 * Fallback recovery of a PostToolUse step's tool OUTPUT from agy's transcript
 * file, used only when the step's live `output.txt` cannot be read (see
 * `resolvePostToolStdout`). agy writes the current step to the transcript only
 * after PostToolUse completes, so this scans the line-delimited JSON for
 * entries whose `step_index` (agy's live key) or `stepIdx` (legacy key) equals
 * the step, and falls back to the whole file's text so a detector never goes
 * blind — over-inclusion only risks an extra false positive on unrelated older
 * transcript content, never a missed real leak.
 */
export function recoverPostToolOutput(
  transcriptText: string,
  stepIdx: number | undefined,
): string {
  const lines = transcriptText.split("\n").filter((l) => l.trim().length > 0);
  const candidates: string[] = [];
  for (const line of lines) {
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (stepIdx === undefined || !obj || typeof obj !== "object") continue;
    const rec = obj as Record<string, unknown>;
    if (rec.step_index === stepIdx || rec.stepIdx === stepIdx) {
      const out = rec.output ?? rec.result ?? rec.toolResult ?? rec.stdout ?? rec.content;
      if (typeof out === "string") {
        candidates.push(out);
      } else if (out !== undefined) {
        candidates.push(JSON.stringify(out));
      }
    }
  }
  if (candidates.length > 0) return candidates.join("\n");
  return transcriptText;
}

/**
 * The path of agy's live, untruncated stdout+stderr for one step,
 * `<artifactDirectoryPath>/.system_generated/steps/<stepIdx>/output.txt`, or
 * undefined when `artifactDirectoryPath` is not a non-empty absolute path or
 * `stepIdx` is not a non-negative integer.
 */
export function stepOutputPath(
  artifactDirectoryPath: unknown,
  stepIdx: unknown,
): string | undefined {
  if (typeof artifactDirectoryPath !== "string" || !isAbsolutePath(artifactDirectoryPath)) {
    return undefined;
  }
  if (typeof stepIdx !== "number" || !Number.isInteger(stepIdx) || stepIdx < 0) {
    return undefined;
  }
  const dir = artifactDirectoryPath.replace(/[\\/]+$/, "");
  return `${dir}/.system_generated/steps/${stepIdx}/output.txt`;
}

export type ReadTextFile = (path: string) => Promise<string>;

/**
 * Resolves `tool_response.stdout` for an agy PostToolUse call, in the order
 * the hooks design's "agy's PostToolUse output recovery" sets: the step's
 * live `output.txt` first (used exactly, even when empty, without reading
 * `transcriptPath`); otherwise the `transcriptPath` entries for the step; and
 * otherwise the whole transcript.
 */
export async function resolvePostToolStdout(
  payload: AgyPayload,
  readTextFile: ReadTextFile = Deno.readTextFile,
): Promise<string> {
  const stepPath = stepOutputPath(payload.artifactDirectoryPath, payload.stepIdx);
  if (stepPath !== undefined) {
    try {
      return await readTextFile(stepPath);
    } catch {
      // Unreadable or absent: fall back to the transcript below.
    }
  }
  let transcriptText = "";
  if (payload.transcriptPath) {
    try {
      transcriptText = await readTextFile(payload.transcriptPath);
    } catch {
      transcriptText = "";
    }
  }
  return recoverPostToolOutput(transcriptText, payload.stepIdx);
}

export interface NormalizedPayload {
  tool_name: string;
  tool_input: Record<string, unknown>;
  cwd?: string;
  transcript_path?: string;
  tool_response?: { stdout: string };
  // Extra, non-Claude fields preserved verbatim so agy-native hooks (e.g.
  // hooks/agy-model-guard.sh) can use them. Existing Claude-shape hooks
  // simply never look for these keys, so their behaviour is unaffected.
  modelName?: string;
  stepIdx?: number;
  conversationId?: string;
  session_id?: string;
  artifactDirectoryPath?: string;
  workspacePaths?: string[];
  // An untranslated tool's own agy name, carried beside its unchanged
  // arguments so a guard applies the MCP `Arguments` contract only to
  // `call_mcp_tool`.
  agy_tool_name?: string;
}

/**
 * Resolves the authoritative working directory context for file guards (such
 * as block-out-of-tree-write.sh). Uses explicit cwd if given, otherwise falls
 * back to workspacePaths. When multiple workspaces are present, matches against
 * the target file path, defaulting to the primary workspace root if ambiguous.
 */
export function resolveCwd(
  payload: AgyPayload,
  toolInput: Record<string, unknown>,
): string | undefined {
  if (typeof payload.cwd === "string" && isAbsolutePath(payload.cwd)) {
    return payload.cwd;
  }
  if (typeof toolInput.cwd === "string" && isAbsolutePath(toolInput.cwd)) {
    return toolInput.cwd;
  }
  const rawCwd = payload.toolCall?.args?.Cwd ?? payload.toolCall?.args?.cwd;
  if (typeof rawCwd === "string" && isAbsolutePath(rawCwd)) {
    return rawCwd;
  }
  const wsPaths = Array.isArray(payload.workspacePaths)
    ? payload.workspacePaths.filter((p): p is string => typeof p === "string" && isAbsolutePath(p))
    : [];
  if (wsPaths.length === 1) {
    return wsPaths[0];
  }
  if (wsPaths.length > 1) {
    const targetFile = typeof toolInput.file_path === "string"
      ? toolInput.file_path
      : typeof toolInput.path === "string"
      ? toolInput.path
      : typeof toolInput.TargetFile === "string"
      ? toolInput.TargetFile
      : undefined;
    if (targetFile && isAbsolutePath(targetFile)) {
      const matching = wsPaths.filter((wp) =>
        targetFile === wp || targetFile.startsWith(wp.endsWith("/") ? wp : wp + "/")
      );
      if (matching.length === 1) {
        return matching[0];
      }
      if (matching.length > 1) {
        return matching.sort((a, b) => b.length - a.length)[0];
      }
    }
    return wsPaths[0];
  }
  return undefined;
}

export function normalize(
  payload: AgyPayload,
  event: "PreToolUse" | "PostToolUse",
  transcriptText?: string,
  selectedName?: string,
  postToolStdout?: string,
): { toolName: string; normalized: NormalizedPayload } {
  const rawName = payload.toolCall?.name ?? "";
  const args = payload.toolCall?.args ?? {};
  const untranslated = selectedName === AGY_UNTRANSLATED;
  const toolName = untranslated ? AGY_UNTRANSLATED : mapAgyToolName(rawName, args);
  const toolInput = buildToolInput(args);
  const resolvedCwd = resolveCwd(payload, toolInput);
  if (resolvedCwd && toolInput.cwd === undefined) {
    toolInput.cwd = resolvedCwd;
  }
  const normalized: NormalizedPayload = {
    tool_name: toolName,
    // An untranslated tool's arguments pass unchanged: no copied Claude Code
    // fields and no injected cwd, since the guards read every whole-string
    // path argument and an injected cwd would read as one.
    tool_input: untranslated ? payload.toolCall?.args as Record<string, unknown> : toolInput,
    cwd: resolvedCwd,
    transcript_path: payload.transcriptPath,
    modelName: payload.modelName,
    stepIdx: payload.stepIdx,
    conversationId: payload.conversationId,
    session_id: payload.conversationId,
    artifactDirectoryPath: payload.artifactDirectoryPath,
    workspacePaths: payload.workspacePaths,
  };
  if (untranslated) normalized.agy_tool_name = rawName;
  if (event === "PostToolUse") {
    normalized.tool_response = {
      stdout: postToolStdout ?? recoverPostToolOutput(transcriptText ?? "", payload.stepIdx),
    };
  }
  return { toolName, normalized };
}

export type AgyDecision = "allow" | "deny" | "ask";

export interface AgyVerdict {
  decision: AgyDecision;
  reason?: string;
}

/**
 * Converts an underlying Claude-shape hook's exit code + stdout/stderr into
 * agy's own veto contract (finding 6): `{"decision":"deny","reason":"..."}`
 * hard-blocks; `{"decision":"allow"}` (or nothing) lets the call proceed.
 * agy's decision enum also includes `ask` and two grant-scoped variants
 * (`force_ask`, `deny_unless_prior_grant`) that no hook in this repo emits
 * today, so only `allow`/`deny`/`ask` are produced here.
 */
export function translateVerdict(exitCode: number, stdout: string, stderr: string): AgyVerdict {
  if (exitCode === 0) {
    const trimmed = stdout.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        const hso = parsed?.hookSpecificOutput;
        if (hso && typeof hso.permissionDecision === "string") {
          const d = hso.permissionDecision as string;
          if (d === "allow" || d === "deny" || d === "ask") {
            const reason = typeof hso.permissionDecisionReason === "string"
              ? hso.permissionDecisionReason
              : undefined;
            return reason !== undefined ? { decision: d, reason } : { decision: d };
          }
        }
        if (typeof hso?.additionalContext === "string" && hso.additionalContext) {
          return { decision: "allow", reason: hso.additionalContext };
        }
      } catch {
        // Not JSON (e.g. a reminder hook's plain stdout) — not a veto.
      }
    }
    return { decision: "allow" };
  }
  if (exitCode === 2) {
    return { decision: "deny", reason: stderr.trim() || "blocked by hook (exit 2)" };
  }
  // Any other nonzero exit is unexpected for a well-behaved PreToolUse hook.
  // Fail CLOSED: a crashed/unparseable guard must never silently allow.
  return { decision: "deny", reason: stderr.trim() || `hook exited ${exitCode} unexpectedly` };
}

export interface AgyPostToolReply {
  overwrite_result?: string;
}

/**
 * agy's PostToolUse reply is NOT the same contract as PreToolUse — printing
 * `{"decision":"allow"}` for this event is the root cause of
 * web-jam-tools#1038: agy rejects it as "unknown field \"decision\"" and
 * replaces the tool's real output with that unmarshal error.
 *
 * Evidence (measured 2026-09-16, agy is closed-source so this is decoded
 * directly from the shipped binary, not documentation): `strings
 * "$(readlink -f "$(command -v agy)")"` shows agy's Go proto struct for this
 * event carries exactly ONE field —
 *   `OverwriteResult *string "protobuf:\"bytes,1,opt,name=overwrite_result,
 *   json=overwriteResult,proto3,oneof\""`
 * — with the jsonschema description "Optional. Replaces the result of the
 * tool call that just ran with this string. The model is told that the
 * result was replaced. Omit to leave the result untouched." No `decision`
 * field exists on `PostToolHookResult` at all (that field only exists on
 * `PreToolHookResult`/`StopHookResult`) — see docs/agy-hooks.md §2 finding 8
 * and the issue for the full string dump.
 *
 * Translation, event-aware:
 *   - PreToolUse: unchanged — `{decision, reason?}`, as before.
 *   - PostToolUse "allow" (nothing to report): the empty object `{}` — valid
 *     protojson for a message with its one optional field unset, matching
 *     the proto's own "omit to leave untouched" semantics.
 *   - PostToolUse "deny"/"ask": the tool call already ran and cannot be
 *     un-run post-hoc, so there is no true veto available here. The closest
 *     substitute is `overwrite_result`: it replaces what the model sees as
 *     the tool's output with a warning, and (per the same jsonschema
 *     description) agy tells the model the result was replaced — the model
 *     never sees the original (possibly sensitive) output.
 */
export function toAgyReply(
  event: "PreToolUse" | "PostToolUse",
  verdict: AgyVerdict,
): AgyVerdict | AgyPostToolReply {
  if (event === "PreToolUse") return verdict;
  if (verdict.decision === "allow") return {};
  const reason = verdict.reason?.trim();
  return {
    overwrite_result: `[BLOCKED BY HOOK]${
      reason ? ` ${reason}` : ""
    } — original tool output withheld by a PostToolUse guard.`,
  };
}

async function readAllStdin(): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  const buf = new Uint8Array(65536);
  while (true) {
    const n = await Deno.stdin.read(buf);
    if (n === null) break;
    text += decoder.decode(buf.subarray(0, n), { stream: true });
  }
  text += decoder.decode();
  return text;
}

export function isAgyModelGuardHook(targetHookPath: string): boolean {
  return targetHookPath === "agy-model-guard.sh" || targetHookPath.endsWith("/agy-model-guard.sh");
}

export async function runShim(
  event: "PreToolUse" | "PostToolUse",
  matcher: string,
  targetHookPath: string,
  rawInput: string,
  recordPath?: string,
  identityOptions?: Omit<PublishAgyIdentityOptions, "recordPath">,
): Promise<AgyVerdict> {
  const gmailFence = targetHookPath.endsWith("/block-agy-gmail-send-delete.sh");
  const modelGuard = event === "PreToolUse" && isAgyModelGuardHook(targetHookPath);
  let payload: AgyPayload = {};
  let parsedRaw: unknown = undefined;
  try {
    parsedRaw = JSON.parse(rawInput);
    if (parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)) {
      payload = parsedRaw as AgyPayload;
    }
  } catch {
    // Unparseable payload: nothing to match or normalize. Allow — matches
    // the fail-open convention of the other cost/reminder guards when their
    // input can't be evaluated at all (see hooks/block-agy-non-flash-model.sh).
  }

  // web-jam-tools#2325: Publish private per-conversation identity only on the
  // existing PreToolUse agy-model-guard.sh registration using original top-level
  // payload fields. Kept outside diagnostic logging so neither can block the other
  // or change the model guard's verdict.
  if (modelGuard && parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)) {
    const rawObj = parsedRaw as Record<string, unknown>;
    try {
      await publishAgyIdentity(
        {
          conversationId: rawObj.conversationId,
          modelName: rawObj.modelName,
          transcriptPath: rawObj.transcriptPath,
        },
        {
          ...identityOptions,
          ...(recordPath !== undefined ? { recordPath } : {}),
        },
      );
    } catch {
      // Fail-safe: identity publication must never change the hook verdict.
    }
  }

  // web-jam-tools#816: Record all invocation fields sent by the surface before evaluating matchers
  const recordEntry: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    event,
    matcher,
    targetHookPath,
    rawInput,
    ...(parsedRaw && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)
      ? (parsedRaw as Record<string, unknown>)
      : { raw: parsedRaw }),
  };

  // Gmail probe records contain tool identity only, never mailbox data or draft copy.
  await recordInvocation(
    gmailFence
      ? {
        timestamp: recordEntry.timestamp,
        event,
        matcher,
        targetHookPath,
        toolCall: { name: payload.toolCall?.name },
      }
      : recordEntry,
    recordPath,
  );

  if (
    targetHookPath.endsWith("/block-irreversible-operations.sh") &&
    (typeof payload.toolCall?.name !== "string" || !payload.toolCall.name ||
      /\s/.test(payload.toolCall.name))
  ) {
    // An unreadable name cannot establish a matcher non-match. Let the safety
    // hook emit its own refusal and remedy, without trusting a conflicting
    // Claude-shaped tool_name that may also be present in the agy payload.
    return await invokeTargetHook(targetHookPath, { tool_name: "" });
  }

  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    return gmailFence
      ? { decision: "deny", reason: "Gmail safety fence could not read the tool payload." }
      : { decision: "allow" };
  }

  const rawName = payload.toolCall?.name ?? "";
  const rawArgs = payload.toolCall?.args;
  if (gmailFence && (typeof rawName !== "string" || !rawName)) {
    return { decision: "deny", reason: "Gmail safety fence could not identify the tool." };
  }
  const toolName = selectToolName(matcher, rawName, rawArgs);
  if (toolName === undefined) {
    return { decision: "allow" };
  }
  if (gmailFence) {
    const rawArgs = payload.toolCall?.args;
    const baseName = toolName.startsWith("mcp__gmail__")
      ? toolName.slice("mcp__gmail__".length)
      : toolName;
    const isParameterless = baseName === "list_email_labels" || baseName === "list_filters";
    if (rawArgs === undefined) {
      if (!isParameterless) {
        return { decision: "deny", reason: "Gmail safety fence could not read safety arguments." };
      }
    } else if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
      return { decision: "deny", reason: "Gmail safety fence could not read safety arguments." };
    }
  }

  const postToolStdout = event === "PostToolUse" ? await resolvePostToolStdout(payload) : undefined;

  const { normalized } = normalize(payload, event, undefined, toolName, postToolStdout);

  return await invokeTargetHook(targetHookPath, normalized);
}

async function invokeTargetHook(
  targetHookPath: string,
  payload: NormalizedPayload | { tool_name: string },
): Promise<AgyVerdict> {
  const cmd = new Deno.Command("bash", {
    args: [targetHookPath],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  return translateVerdict(
    code,
    new TextDecoder().decode(stdout),
    new TextDecoder().decode(stderr),
  );
}

if (import.meta.main) {
  const [event, matcherB64, targetHookPath] = Deno.args;
  if (event !== "PreToolUse" && event !== "PostToolUse") {
    console.error(`agy-hook-shim: unknown event "${event}" (expected PreToolUse or PostToolUse)`);
    Deno.exit(1);
  }
  if (!matcherB64 || !targetHookPath) {
    console.error(
      "usage: agy_hook_shim.ts <PreToolUse|PostToolUse> <base64-matcher> <target-hook-path>",
    );
    Deno.exit(1);
  }
  let matcher: string;
  try {
    matcher = atob(matcherB64);
  } catch {
    console.error("agy-hook-shim: matcher argument is not valid base64");
    Deno.exit(1);
  }
  const rawInput = await readAllStdin();
  const verdict = await runShim(event, matcher, targetHookPath, rawInput);
  console.log(JSON.stringify(toAgyReply(event, verdict)));
}

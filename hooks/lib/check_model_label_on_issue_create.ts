/**
 * Helper logic for require-model-label-on-issue-create.sh (web-jam-tools#382)
 *
 * Command segmentation (splitting a Bash command into `&&`/`||`/`;`/`|`/
 * newline/bare-`&`-separated simple commands) reuses splitOnOperators() from
 * normalize_command.ts rather than a hand-rolled operator set — a
 * hand-rolled set that doesn't understand newline or bare `&` let a
 * multi-line or `&`-separated `gh issue create` walk straight past this
 * guard (web-jam-tools#788 review Must Fix #1).
 */
import { splitOnOperators, splitShellTokens, stripHeredocs } from "./normalize_command.ts";
import {
  checkAuthorOnRoster,
  defaultProbeScriptPath,
  findFooter,
  type ProbeRunner,
  realProbeRunner,
} from "./authored_by_footer.ts";
import { findUnresolvableIssuePointers } from "./detect_unresolvable_issue_pointers.ts";
import { findDeferredVerifications } from "./detect_deferred_verifications.ts";
import {
  checkDuplicateTitle,
  type CommandRunner,
  formatCandidates,
  runGhCommand,
} from "./detect_duplicate_issue.ts";

const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;
const MCP_ISSUE_WRITE_RE = /^mcp__.*__issue_write$/;
const INVALID_MCP_BODY_DENY =
  "DENY:the issue_write body is not a string (invalid body payload), so it can't be checked. Pass the body as a string.";

export function loadModelLabels(modelLabelsPath: string): Set<string> {
  const text = Deno.readTextFileSync(modelLabelsPath);
  const data = JSON.parse(text);
  const names = data.modelLabels;
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error("modelLabels field is missing or empty");
  }
  if (!names.every((n: unknown) => typeof n === "string" && n)) {
    throw new Error("modelLabels field contains a non-string/empty entry");
  }
  return new Set(names as string[]);
}

export function findGhIssueCreateArgs(tokens: string[]): string[] | null {
  if (!tokens || tokens.length === 0) return null;
  const cmdBase = tokens[0].split("/").pop();
  if (cmdBase !== "gh") return null;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === "issue" && tokens[i + 1] === "create") {
      return tokens.slice(i + 2);
    }
  }
  return null;
}

export function findGhIssueEditArgs(tokens: string[]): string[] | null {
  if (!tokens || tokens.length === 0) return null;
  const cmdBase = tokens[0].split("/").pop();
  if (cmdBase !== "gh") return null;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (tokens[i] === "issue" && tokens[i + 1] === "edit") {
      return tokens.slice(i + 2);
    }
  }
  return null;
}

export function findCreateIssueScriptArgs(tokens: string[]): string[] | null {
  if (!tokens || tokens.length === 0) return null;
  const cmdBase = tokens[0].split("/").pop();

  // Form 1 & 2: deno task create-issue ... OR deno task issue:create ... OR deno run ... create-issue.ts ...
  if (cmdBase === "deno") {
    if (
      tokens.length >= 3 &&
      tokens[1] === "task" &&
      (tokens[2] === "create-issue" || tokens[2] === "issue:create")
    ) {
      return tokens.slice(3);
    }
    if (tokens.length >= 2 && tokens[1] === "run") {
      for (let i = 2; i < tokens.length; i++) {
        const tok = tokens[i];
        if (
          tok.endsWith("/create-issue.ts") ||
          tok === "create-issue.ts" ||
          tok.endsWith("/create-issue") ||
          tok === "create-issue"
        ) {
          return tokens.slice(i + 1);
        }
      }
    }
    return null;
  }

  // Form 3: scripts/create-issue.ts ... (or ./scripts/create-issue.ts)
  if (cmdBase === "create-issue.ts" || cmdBase === "create-issue") {
    return tokens.slice(1);
  }

  return null;
}

export function stripLeadingAssignments(tokens: string[]): string[] {
  let i = 0;
  while (i < tokens.length && ASSIGN_RE.test(tokens[i])) {
    i++;
  }
  return tokens.slice(i);
}

export const VALID_NATIVE_TYPES = new Set(["Task", "Bug", "Feature", "Epic"]);
const VALID_NATIVE_TYPES_LOWER = new Set(["task", "bug", "feature", "epic"]);

export function extractTypeValue(args: string[]): string | null {
  let j = 0;
  while (j < args.length) {
    const a = args[j];
    if (a === "--type" || a === "-t") {
      if (j + 1 < args.length) {
        const val = args[j + 1].trim();
        if (val && !val.startsWith("-")) {
          return val;
        }
      }
      return null;
    }
    if (a.startsWith("--type=")) {
      const val = a.slice("--type=".length).trim();
      return val || null;
    }
    if (a.startsWith("-t=")) {
      const val = a.slice("-t=".length).trim();
      return val || null;
    }
    j += 1;
  }
  return null;
}

export function extractLabelValues(args: string[]): [string[], boolean] {
  const labels: string[] = [];
  let j = 0;
  while (j < args.length) {
    const a = args[j];
    if (a === "--label" || a === "-l") {
      if (j + 1 >= args.length) {
        return [labels, false];
      }
      labels.push(...args[j + 1].split(",").map((v) => v.trim()).filter(Boolean));
      j += 2;
      continue;
    }
    if (a.startsWith("--label=")) {
      labels.push(...a.slice("--label=".length).split(",").map((v) => v.trim()).filter(Boolean));
      j += 1;
      continue;
    }
    if (a.startsWith("-l=")) {
      labels.push(...a.slice("-l=".length).split(",").map((v) => v.trim()).filter(Boolean));
      j += 1;
      continue;
    }
    j += 1;
  }
  return [labels, true];
}

export function extractEscalationReason(args: string[]): string | null {
  let reason: string | null = null;
  let j = 0;
  while (j < args.length) {
    const a = args[j];
    if (a === "--escalation-reason") {
      if (j + 1 < args.length) {
        const val = args[j + 1].trim();
        if (val && !val.startsWith("--")) {
          reason = val;
          j += 2;
          continue;
        }
      }
      j += 1;
      continue;
    }
    if (a.startsWith("--escalation-reason=")) {
      const val = a.slice("--escalation-reason=".length).trim();
      if (val) {
        reason = val;
      }
      j += 1;
      continue;
    }
    j += 1;
  }
  return reason;
}

/**
 * `--title`/`--title=` only — deliberately no `-t` alias, since `-t` is
 * already claimed by `extractTypeValue` above for this codebase's create
 * paths (raw `gh issue create -t` has no native-type support at all per
 * `skills/file-issue/SKILL.md`, so that path is always denied before this
 * would matter; `deno task create-issue` never gave `--title` a `-t` alias).
 */
export function extractTitleValue(args: string[]): string | null {
  let j = 0;
  while (j < args.length) {
    const a = args[j];
    if (a === "--title") {
      if (j + 1 < args.length) {
        const val = args[j + 1];
        if (val && !val.startsWith("--")) return val;
      }
      return null;
    }
    if (a.startsWith("--title=")) {
      const val = a.slice("--title=".length);
      return val || null;
    }
    j += 1;
  }
  return null;
}

/**
 * `--repo`/`--repo=` (matching `src/create-issue/lib.ts`'s parseArgs) plus `-R`/`-R=` — real `gh`
 * CLI accepts `-R` as a repo shorthand on `gh issue create`, and without it a raw `gh issue create
 * -R WebJamApps/<repo> --title "..."` call resolved to no repo, silently skipping the dedup search
 * (web-jam-tools#904 review).
 */
export function extractRepoValue(args: string[]): string | null {
  let j = 0;
  while (j < args.length) {
    const a = args[j];
    if (a === "--repo" || a === "-R") {
      if (j + 1 < args.length) {
        const val = args[j + 1];
        if (val && !val.startsWith("--")) return val;
      }
      return null;
    }
    if (a.startsWith("--repo=")) {
      const val = a.slice("--repo=".length);
      return val || null;
    }
    if (a.startsWith("-R=")) {
      const val = a.slice("-R=".length);
      return val || null;
    }
    j += 1;
  }
  return null;
}

/**
 * `--dedup-override <repo#number>` (the candidate considered, recorded for
 * the human record — not verified against the actual search results) and
 * `--dedup-override-reason "<why not a duplicate>"` (the only field that
 * actually clears a duplicate-search deny — see
 * `hooks/lib/detect_duplicate_issue.ts`'s `hasOverrideReason`).
 */
export function extractDedupOverride(
  args: string[],
): { candidate: string | null; reason: string | null } {
  let candidate: string | null = null;
  let reason: string | null = null;
  let j = 0;
  while (j < args.length) {
    const a = args[j];
    if (a === "--dedup-override") {
      if (j + 1 < args.length) {
        const val = args[j + 1].trim();
        if (val && !val.startsWith("--")) {
          candidate = val;
          j += 2;
          continue;
        }
      }
      j += 1;
      continue;
    }
    if (a.startsWith("--dedup-override=")) {
      const val = a.slice("--dedup-override=".length).trim();
      if (val) candidate = val;
      j += 1;
      continue;
    }
    if (a === "--dedup-override-reason") {
      if (j + 1 < args.length) {
        const val = args[j + 1].trim();
        if (val && !val.startsWith("--")) {
          reason = val;
          j += 2;
          continue;
        }
      }
      j += 1;
      continue;
    }
    if (a.startsWith("--dedup-override-reason=")) {
      const val = a.slice("--dedup-override-reason=".length).trim();
      if (val) reason = val;
      j += 1;
      continue;
    }
    j += 1;
  }
  return { candidate, reason };
}

export interface ExtractedBody {
  body: string | null;
  readError?: string;
}

/**
 * A relative `--body-file` path is resolved against the hook payload's `cwd`
 * (web-jam-tools#1167). Paths the shell would expand (`$VAR`, `$(…)`, `~`)
 * are left as typed, so they stay unreadable here.
 */
function resolveBodyFilePath(filepath: string, cwd?: string): string {
  if (!cwd || filepath.startsWith("/") || filepath.startsWith("~") || filepath.includes("$")) {
    return filepath;
  }
  return `${cwd.replace(/\/+$/, "")}/${filepath}`;
}

export function extractBodyDetails(args: string[], cwd?: string): ExtractedBody {
  const bodyParts: string[] = [];
  let readError: string | undefined;
  const readBodyFile = (filepath: string) => {
    try {
      bodyParts.push(Deno.readTextFileSync(resolveBodyFilePath(filepath, cwd)));
    } catch {
      readError = `could not read body file '${filepath}'`;
    }
  };
  let j = 0;
  while (j < args.length) {
    const a = args[j];
    if (a === "--body" || a === "-b") {
      if (j + 1 < args.length) {
        bodyParts.push(args[j + 1]);
        j += 2;
        continue;
      }
    } else if (a.startsWith("--body=")) {
      bodyParts.push(a.slice("--body=".length));
      j += 1;
      continue;
    } else if (a.startsWith("-b=")) {
      bodyParts.push(a.slice("-b=".length));
      j += 1;
      continue;
    } else if (a === "--body-file" || a === "-F") {
      if (j + 1 < args.length) {
        readBodyFile(args[j + 1]);
        j += 2;
        continue;
      }
    } else if (a.startsWith("--body-file=")) {
      readBodyFile(a.slice("--body-file=".length));
      j += 1;
      continue;
    } else if (a.startsWith("-F=")) {
      readBodyFile(a.slice("-F=".length));
      j += 1;
      continue;
    }
    j += 1;
  }
  return {
    body: bodyParts.length ? bodyParts.join("\n") : null,
    readError,
  };
}

export function extractBodyValue(args: string[]): string | null {
  return extractBodyDetails(args).body;
}

export function isEpicType(toolInput: Record<string, unknown>, tokens?: string[]): boolean {
  if (!toolInput || typeof toolInput !== "object") toolInput = {};
  for (const key of ["type", "issue_type", "type_name"]) {
    const val = toolInput[key];
    if (typeof val === "string" && val.replace(/^['"]|['"]$/g, "").toLowerCase() === "epic") {
      return true;
    }
  }
  const labels = toolInput.labels;
  if (Array.isArray(labels)) {
    if (
      labels.some((lbl) =>
        typeof lbl === "string" && lbl.replace(/^['"]|['"]$/g, "").toLowerCase() === "epic"
      )
    ) {
      return true;
    }
  }

  if (tokens) {
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (["--type", "-t", "--label", "-l", "--add-label"].includes(tok)) {
        if (
          i + 1 < tokens.length &&
          tokens[i + 1].replace(/^['"]|['"]$/g, "").toLowerCase() === "epic"
        ) {
          return true;
        }
      }
      for (const flag of ["--type=", "-t=", "--label=", "-l=", "--add-label="]) {
        if (tok.startsWith(flag)) {
          const val = tok.slice(flag.length).replace(/^['"]|['"]$/g, "");
          const parts = val.split(",").map((p) =>
            p.replace(/^['"]|['"]$/g, "").trim().toLowerCase()
          );
          if (parts.includes("epic")) return true;
        }
      }
    }
  }
  return false;
}

export function hasNeedsDesignLabel(
  toolInput: Record<string, unknown>,
  tokens?: string[],
): boolean {
  if (!toolInput || typeof toolInput !== "object") toolInput = {};
  const labels = toolInput.labels;
  if (Array.isArray(labels)) {
    if (
      labels.some((lbl) =>
        typeof lbl === "string" &&
        lbl.replace(/^['"]|['"]$/g, "").trim().toLowerCase() === "needs design"
      )
    ) {
      return true;
    }
  }

  if (tokens) {
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (["--label", "-l", "--add-label"].includes(tok)) {
        if (i + 1 < tokens.length) {
          const val = tokens[i + 1].replace(/^['"]|['"]$/g, "");
          const parts = val.split(",").map((p) =>
            p.replace(/^['"]|['"]$/g, "").trim().toLowerCase()
          );
          if (parts.includes("needs design")) return true;
        }
      }
      for (const flag of ["--label=", "-l=", "--add-label="]) {
        if (tok.startsWith(flag)) {
          const val = tok.slice(flag.length).replace(/^['"]|['"]$/g, "");
          const parts = val.split(",").map((p) =>
            p.replace(/^['"]|['"]$/g, "").trim().toLowerCase()
          );
          if (parts.includes("needs design")) return true;
        }
      }
    }
  }
  return false;
}

const STEP_AFTER_MERGE_PHRASE_RE =
  /\b(?:after the merge|after merge|after it merges|once merged|post-merge|once installed|after installing|one-shot sessions?|on the laptop)\b/i;

const STEP_AFTER_MERGE_COMMAND_WORDS = new Set([
  "deno",
  "claude",
  "agy",
  "codex",
  "gh",
  "git",
  "bash",
  "sh",
  "sudo",
  "apt-get",
]);

export function isStepAfterMergeCommandWord(firstWord: string): boolean {
  if (!firstWord) return false;
  if (STEP_AFTER_MERGE_COMMAND_WORDS.has(firstWord)) return true;
  if (firstWord.startsWith("./") && firstWord.length > 2) return true;
  if (firstWord.startsWith("~/") && firstWord.length > 2) return true;
  if (firstWord.startsWith("/") && firstWord.length > 1) return true;
  if (firstWord.startsWith("scripts/") && firstWord.length > "scripts/".length) return true;
  return false;
}

export function describesStepAfterMerge(text: string): boolean {
  const withoutSpansAndQuotes = text.replace(/`[^`\n]*`|"[^"\n]*"/g, " ").replace(/\s+/g, " ");
  return STEP_AFTER_MERGE_PHRASE_RE.test(withoutSpansAndQuotes);
}

export function hasStepAfterMergeCommand(text: string): boolean {
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const trimmed = match[1].trim();
    if (!trimmed) continue;
    const firstWord = trimmed.split(/\s+/)[0] ?? "";
    if (isStepAfterMergeCommandWord(firstWord)) {
      return true;
    }
  }
  return false;
}

export type StepAfterMergeViolationReason =
  | "step-after-merge-missing-command"
  | "step-after-merge-missing-josh";

export interface IssueBodyCheckOptions {
  hasModelLabel?: boolean;
  hasJoshLabel?: boolean;
  labels?: readonly string[];
  modelLabels?: ReadonlySet<string>;
}

export function resolveStepAfterMergeLabelFlags(
  options?: IssueBodyCheckOptions,
): { hasModelLabel: boolean; hasJoshLabel: boolean } {
  if (!options) {
    return { hasModelLabel: true, hasJoshLabel: true };
  }
  if (options.labels !== undefined) {
    const normalized = options.labels.map((l) => l.trim()).filter(Boolean);
    const hasJoshLabel = options.hasJoshLabel ??
      normalized.some((l) => l.toLowerCase() === "josh");
    let hasModelLabel: boolean;
    if (options.hasModelLabel !== undefined) {
      hasModelLabel = options.hasModelLabel;
    } else if (options.modelLabels) {
      hasModelLabel = normalized.some((l) => options.modelLabels!.has(l));
    } else {
      hasModelLabel = normalized.some((l) => {
        const lower = l.toLowerCase();
        return lower !== "josh" && lower !== "needs design" && lower !== "blocked" &&
          lower !== "epic";
      });
    }
    return { hasModelLabel, hasJoshLabel };
  }
  return {
    hasModelLabel: options.hasModelLabel ?? true,
    hasJoshLabel: options.hasJoshLabel ?? true,
  };
}

export function checkStepAfterMergeCriterion(
  text: string,
  options?: IssueBodyCheckOptions,
): StepAfterMergeViolationReason | null {
  const { hasModelLabel, hasJoshLabel } = resolveStepAfterMergeLabelFlags(options);
  if (!hasModelLabel) return null;
  if (!describesStepAfterMerge(text)) return null;
  if (!hasStepAfterMergeCommand(text)) {
    return "step-after-merge-missing-command";
  }
  if (!hasJoshLabel) {
    return "step-after-merge-missing-josh";
  }
  return null;
}

export function extractIssueBodyAcceptanceCriteria(body: string): string[] {
  const lines = body.split(/\r?\n/);
  let inFence = false;
  let fenceMarker = "";
  let inCriteria = false;
  let foundCriteriaHeading = false;
  let criteriaLevel = 2;
  let hasAnyHeading = false;

  const sectionCriteria: string[] = [];
  let currentSectionItem: string | null = null;
  const flushSectionItem = () => {
    if (currentSectionItem !== null) {
      const trimmed = currentSectionItem.trim();
      if (trimmed.length > 0) sectionCriteria.push(trimmed);
      currentSectionItem = null;
    }
  };

  const checkboxCriteria: string[] = [];
  let currentCheckboxItem: string | null = null;
  const flushCheckboxItem = () => {
    if (currentCheckboxItem !== null) {
      const trimmed = currentCheckboxItem.trim();
      if (trimmed.length > 0) checkboxCriteria.push(trimmed);
      currentCheckboxItem = null;
    }
  };

  const bareLines: string[] = [];
  let currentBareItem: string | null = null;
  const flushBareItem = () => {
    if (currentBareItem !== null) {
      const trimmed = currentBareItem.trim();
      if (trimmed.length > 0) bareLines.push(trimmed);
      currentBareItem = null;
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      flushSectionItem();
      flushCheckboxItem();
      flushBareItem();
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }
    if (inFence) continue;
    if (trimmed.startsWith("🤖 Authored by ")) {
      flushSectionItem();
      flushCheckboxItem();
      flushBareItem();
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headingMatch) {
      hasAnyHeading = true;
      flushCheckboxItem();
      flushBareItem();
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      if (/^Acceptance\s+criteria\b/i.test(headingText)) {
        flushSectionItem();
        inCriteria = true;
        foundCriteriaHeading = true;
        criteriaLevel = level;
        continue;
      }
      if (inCriteria) {
        flushSectionItem();
        if (level <= criteriaLevel) {
          inCriteria = false;
        }
      }
      continue;
    }

    if (trimmed === "" || trimmed.startsWith("<!--") || trimmed.startsWith(">")) {
      flushSectionItem();
      flushCheckboxItem();
      flushBareItem();
      continue;
    }

    const isListItem = /^\s*(?:[-*+]|\d+[.)])\s+/.test(rawLine);
    const isCheckboxItem = /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+/.test(rawLine);

    if (inCriteria) {
      if (isListItem) {
        flushSectionItem();
        currentSectionItem = trimmed;
      } else if (currentSectionItem !== null) {
        currentSectionItem += " " + trimmed;
      } else {
        currentSectionItem = trimmed;
      }
    }

    if (isCheckboxItem) {
      flushCheckboxItem();
      currentCheckboxItem = trimmed;
    } else if (currentCheckboxItem !== null && !isListItem) {
      currentCheckboxItem += " " + trimmed;
    } else {
      flushCheckboxItem();
    }

    if (isListItem) {
      flushBareItem();
      currentBareItem = trimmed;
    } else if (currentBareItem !== null) {
      currentBareItem += " " + trimmed;
    } else {
      currentBareItem = trimmed;
    }
  }

  flushSectionItem();
  flushCheckboxItem();
  flushBareItem();

  if (foundCriteriaHeading) return sectionCriteria;
  if (checkboxCriteria.length > 0) return checkboxCriteria;
  if (!hasAnyHeading) return bareLines;
  return [];
}

/**
 * The body checks a non-Epic issue create must pass: no unresolvable pointer
 * phrase, — unless it carries `Needs Design` — no deferred verification, and
 * no acceptance criterion describing a step after the merge without its
 * starting command or without the `Josh` label alongside a model label.
 * Returns the refusal reason, or null when the body is clean. Shared with
 * `src/create-issue/lib.ts` so `deno task create-issue` refuses with the same
 * wording (web-jam-tools#1167, web-jam-tools#1724).
 */
export function findIssueCreateBodyViolation(
  body: string,
  needsDesign: boolean,
  options?: IssueBodyCheckOptions,
): string | null {
  const pointers = findUnresolvableIssuePointers(body);
  if (pointers.length) {
    return `unresolvable pointer phrase '${
      pointers[0]
    }' in issue body. Every non-Epic issue body must stand alone without pointer phrases referring to comments or epics.`;
  }
  if (!needsDesign) {
    const deferred = findDeferredVerifications(body);
    if (deferred.length) {
      return `deferred verification phrase '${
        deferred[0]
      }' in issue body. Resolve the verification before filing: rewrite the sentence as the settled fact, or present the question to Josh as a numbered decision.`;
    }
  }
  for (const criterion of extractIssueBodyAcceptanceCriteria(body)) {
    const stepViolation = checkStepAfterMergeCriterion(criterion, options);
    if (stepViolation === "step-after-merge-missing-command") {
      return `criterion "${criterion}" describes a step after the merge, but the command that starts the step is missing.`;
    }
    if (stepViolation === "step-after-merge-missing-josh") {
      return `criterion "${criterion}" describes a step after the merge, but the issue is missing the "Josh" label.`;
    }
  }
  return null;
}

/**
 * Authored-by footer check (web-jam-tools#1205) for a raw `gh issue create` and
 * a connector `issue_write` create, Epics and `Josh`-labeled issues included.
 * Returns the DENY line, or null when the body's last non-empty line is a
 * footer naming a model on the roster. A probe that cannot run is its own
 * denial, never reported as "not on the roster" and never allowed through.
 */
export async function findIssueCreateFooterDenial(
  body: string,
  probe: ProbeRunner,
  probeScriptPath: string = defaultProbeScriptPath(),
): Promise<string | null> {
  const footer = findFooter(body);
  if (footer === null) {
    return 'DENY:the issue body does not end with a `🤖 Authored by <tool> — <model>` footer as its last non-empty line. File the issue through deno task create-issue --author "<tool — model>", which writes it.';
  }
  const check = await checkAuthorOnRoster(footer.author, probe, probeScriptPath);
  if (check.ok) return null;
  if (check.reason === "could-not-run") {
    return `DENY:the author check could not run, so the footer '${footer.line}' can't be verified. ${check.message}`;
  }
  return `DENY:the footer '${footer.line}' names a model that is not on the author roster. File the issue through deno task create-issue --author "<tool — model>". ${check.message}`;
}

// Frozen copy of the tier-order policy. The parity suite checks the shared reader.
const ALLOWED_MULTI_LABEL_LANES: readonly (readonly string[])[] = [
  ["Helium"],
  ["Terra", "Sonnet"],
  ["Sol", "Opus"],
];

// Frozen copy of the retired model labels: a set holding one is refused, even beside a known label.
// An outdated generated list cannot bring one back. Only Hydrogen retires when that list drops it.
const RETIRED_MODEL_LABELS: readonly string[] = ["Argon", "Flash"];
const RETIRING_MODEL_LABEL = "Hydrogen";

export function decide(
  labels: string[],
  modelLabels: Set<string>,
  escalationReason?: string | null,
  cmd?: string,
  mode: "cli" | "mcp" = "cli",
): string {
  const validStr = Array.from(modelLabels).filter((label) => !RETIRED_MODEL_LABELS.includes(label))
    .sort().join(", ");
  const retired = Array.from(
    new Set(
      labels.filter((label) =>
        RETIRED_MODEL_LABELS.includes(label) ||
        label === RETIRING_MODEL_LABEL && !modelLabels.has(label)
      ),
    ),
  );
  if (retired.length > 0) {
    return `DENY:retired model label (${
      retired.join(", ")
    }) is not a known model label; remove it. Valid model labels: ${validStr}.`;
  }
  const matched = Array.from(new Set(labels.filter((label) => modelLabels.has(label)))).sort();

  if (matched.length === 0) {
    if (labels.includes("Josh")) {
      return "PASS";
    }
    const present = labels.length ? labels.join(", ") : "(none)";
    return `DENY:no model label (labels present: ${present}). Valid model labels: ${validStr}.`;
  }
  const hasFable = matched.includes("Fable");
  const inSingleLane = matched.length === 1 ||
    ALLOWED_MULTI_LABEL_LANES.some((lane) => matched.every((label) => lane.includes(label)));
  if (!hasFable && !inSingleLane) {
    const joined = matched.join(", ");
    const lanes = ALLOWED_MULTI_LABEL_LANES.map((lane) => lane.join(" / ")).join(", ");
    return `DENY:${matched.length} model labels given (${joined}) — choose a single coding lane: ${lanes}. Valid model labels: ${validStr}.`;
  }

  if (hasFable && !escalationReason?.trim()) {
    const denial =
      "DENY:Creating an issue labeled 'Fable' requires an explicit escalation justification.";
    const reason = "<why Fable is genuinely the right tier>";
    if (mode === "mcp") {
      return `${denial}\nTo proceed with Fable, supply an 'escalation_reason' property (e.g. escalation_reason: "${reason}") in the tool input.`;
    }
    const commandToRun = cmd?.trim() || "gh issue create ... --label Fable";
    return `${denial}\nTo proceed with Fable, re-run with an escalation reason:\n${commandToRun} --escalation-reason "${reason}"`;
  }

  return "PASS";
}

/**
 * Cheap, deliberately approximate "does this raw command plausibly
 * create/edit a gh issue" test, used only on the ambiguous-parse (unbalanced
 * quoting) path — a real, parseable command is always evaluated by the full
 * segment scan in `scanIssueCommandSegments()` instead. Must cover every
 * form the parseable scan below treats as issue-creating, or the
 * ambiguous-parse path fails OPEN on the form it misses.
 */
function looksLikeIssueCreatingOrEditingCommand(cmd: string): boolean {
  return (
    (/\bgh\b/.test(cmd) && /\bissue\b/.test(cmd) &&
      (/\bcreate\b/.test(cmd) || /\bedit\b/.test(cmd))) ||
    /\bcreate-issue\b/.test(cmd) ||
    /\bissue:create\b/.test(cmd)
  );
}

/**
 * Duplicate-search enforcement (web-jam-tools#901) shared by both the CLI
 * (`gh issue create` / `deno task create-issue`) and MCP `issue_write`
 * create paths. Only runs when both `--repo` and `--title` are present —
 * see `hooks/lib/detect_duplicate_issue.ts`'s `checkDuplicateTitle` for why
 * a short/generic title or a missing repo short-circuits to "skip" rather
 * than searching.
 */
async function runDuplicateCheck(createArgs: string[], runner: CommandRunner): Promise<string> {
  const title = extractTitleValue(createArgs);
  const repo = extractRepoValue(createArgs);
  if (!title || !repo) return "PASS";
  const override = extractDedupOverride(createArgs);
  const res = await checkDuplicateTitle(title, repo, override, runner);
  if (res.outcome === "deny_duplicate") {
    return `DENY:possible duplicate issue(s) found in ${res.repoFull}: ${
      formatCandidates(res.repoFull, res.candidates)
    }. Reuse the existing issue, or re-run with --dedup-override <repo#number> --dedup-override-reason "<why this is not a duplicate>".`;
  }
  if (res.outcome === "deny_search_failed") {
    return `DENY:couldn't search ${res.repoFull} for duplicate open issues (the search failed — not a duplicate finding). Re-run with --dedup-override-reason "<why it's safe to proceed>" to override.`;
  }
  return "PASS";
}

/**
 * Scans already-segmented simple commands for a `gh issue create` /
 * `create-issue` script call or a `gh issue edit` call, and applies the
 * model-label / native-type / unresolvable-pointer checks to whichever it
 * finds. `cmdForMessage` is the raw command text used only to build the
 * human-facing "re-run with an escalation reason" suggestion — see
 * `decide()` — and is deliberately independent of what was scanned (it
 * should reflect what the user actually typed, not a heredoc-stripped
 * rewrite of it).
 */
async function scanIssueCommandSegments(
  segments: string[],
  toolInput: Record<string, unknown>,
  modelLabelsPath: string,
  cmdForMessage: string,
  runner: CommandRunner,
  cwd?: string,
  probe: ProbeRunner = realProbeRunner,
): Promise<string> {
  for (const segment of segments) {
    const scTokens = stripLeadingAssignments(splitShellTokens(segment));
    const rawCreateArgs = findGhIssueCreateArgs(scTokens);
    const createArgs = rawCreateArgs ?? findCreateIssueScriptArgs(scTokens);
    if (createArgs !== null) {
      const typeVal = extractTypeValue(createArgs);
      if (!typeVal || !VALID_NATIVE_TYPES_LOWER.has(typeVal.toLowerCase())) {
        return "DENY:missing native issue type (--type/-t). Valid native types: Task, Bug, Feature, Epic.";
      }
      let modelLabels: Set<string>;
      try {
        modelLabels = loadModelLabels(modelLabelsPath);
      } catch (e) {
        return `PASS: could not determine valid model labels from model-labels.json (${e}); proceeding. Verify the issue has a valid model-label set before creating it.`;
      }
      const [labels, ok] = extractLabelValues(createArgs);
      if (!ok) {
        return "DENY:a --label/-l flag was given with no value";
      }
      const escalationReason = extractEscalationReason(createArgs);
      const res = decide(labels, modelLabels, escalationReason, cmdForMessage, "cli");
      if (res !== "PASS") return res;
      const { body, readError } = extractBodyDetails(createArgs, cwd);
      // An unreadable body fails closed on raw `gh issue create`. On the
      // create-issue script path the task reads the expanded path and runs
      // the same body checks itself (web-jam-tools#1167), so only the body
      // checks are skipped here; the duplicate search below still runs.
      if (readError && rawCreateArgs !== null) {
        return `DENY:couldn't read the issue body (${readError}), so it can't be checked, and the author check could not run. Pass a literal path to --body-file, or use deno task create-issue.`;
      }
      const bodyNote = readError ? "PASS: body checked by create-issue itself" : "PASS";
      if (!readError && body && !isEpicType(toolInput, createArgs)) {
        const violation = findIssueCreateBodyViolation(
          body,
          hasNeedsDesignLabel(toolInput, createArgs),
          { labels, modelLabels },
        );
        if (violation) return `DENY:${violation}`;
      }
      const dedupRes = await runDuplicateCheck(createArgs, runner);
      if (dedupRes !== "PASS") return dedupRes;
      if (!readError && rawCreateArgs !== null) {
        const footerDenial = await findIssueCreateFooterDenial(body ?? "", probe);
        if (footerDenial) return footerDenial;
      }
      return bodyNote;
    }

    const editArgs = findGhIssueEditArgs(scTokens);
    if (editArgs !== null) {
      if (isEpicType(toolInput, scTokens)) {
        return "PASS";
      }
      const { body, readError } = extractBodyDetails(editArgs, cwd);
      if (readError) {
        return `DENY:couldn't read the issue body (${readError}), so it can't be checked. Pass a literal path to --body-file, or use deno task edit-issue.`;
      }
      if (body) {
        const pointers = findUnresolvableIssuePointers(body);
        if (pointers.length) {
          return `DENY:unresolvable pointer phrase '${
            pointers[0]
          }' in issue body. Every non-Epic issue body must stand alone without pointer phrases referring to comments or epics.`;
        }
      }
      return "PASS";
    }
  }

  return "PASS";
}

export async function checkModelLabelOnIssueCreate(
  inputJson: string,
  modelLabelsPath: string,
  runner: CommandRunner = runGhCommand,
  probe: ProbeRunner = realProbeRunner,
): Promise<string> {
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(inputJson);
  } catch {
    return "PASS: could not determine the issue call from the JSON payload; proceeding. Verify the model label, native type, and body before creating or editing an issue.";
  }

  const toolName = String(payload.tool_name || "");
  const toolInputRaw = payload.tool_input || {};
  const toolInput = typeof toolInputRaw === "object" && toolInputRaw !== null
    ? (toolInputRaw as Record<string, unknown>)
    : {};

  if (
    toolName === "Bash" || toolName === "bash" || toolName === "" || toolInput.command ||
    toolInput.CommandLine
  ) {
    const cmd = String(toolInput.command || "").trim();
    if (!cmd) return "PASS";
    const cwd = typeof payload.cwd === "string" && payload.cwd ? payload.cwd : undefined;

    const { segments, unterminated } = splitOnOperators(cmd);
    if (!unterminated) {
      return await scanIssueCommandSegments(
        segments,
        toolInput,
        modelLabelsPath,
        cmd,
        runner,
        cwd,
        probe,
      );
    }

    // Ambiguous parse (web-jam-tools#813): a heredoc body redirected into a
    // FILE (`cat > f <<'EOF' ... EOF`, a review body, a design document) is
    // prose, not code — a stray apostrophe in it is exactly what leaves the
    // quote state above unbalanced. Retry once with stripHeredocs(), which
    // drops a data-redirected heredoc body but keeps one fed to a
    // RECOGNIZED interpreter or source form (`bash <<EOF ... EOF`, `/bin/sh
    // <<EOF ... EOF`, `source /dev/stdin <<EOF ... EOF` — see the
    // INTERPRETER matcher in normalize_command.ts) in scope, since that body
    // genuinely executes. It also already handles every case this fix must cover: all
    // four delimiter spellings, multiple heredocs in one command, an
    // unterminated heredoc (kept in scope rather than crashing), and a
    // delimiter word appearing mid-body rather than as its own line.
    const stripped = stripHeredocs(cmd);
    const reparsed = splitOnOperators(stripped);
    if (!reparsed.unterminated) {
      // The stripped data body was the sole source of the ambiguity — no
      // longer ambiguous at all. Fall through to the normal segment scan
      // over the heredoc-stripped text: an issue-creating mention that
      // lived only in the removed data body is gone, while a real call
      // elsewhere (outside any heredoc, or inside an executed one) is still
      // found and evaluated on its own.
      return await scanIssueCommandSegments(
        reparsed.segments,
        toolInput,
        modelLabelsPath,
        cmd,
        runner,
        cwd,
        probe,
      );
    }

    // Still ambiguous after stripping data heredoc bodies (an executed
    // heredoc's body itself has unbalanced quoting, or the command is
    // malformed for an unrelated reason) — fall back to the blunt
    // whole-string test, scored against the heredoc-stripped text so a
    // stripped data body can never contribute a false match.
    if (looksLikeIssueCreatingOrEditingCommand(stripped)) {
      return "PASS: could not determine the issue command (unbalanced quoting); proceeding. Verify the model label, native type, and body before creating or editing an issue.";
    }
    return "PASS";
  }

  if (MCP_ISSUE_WRITE_RE.test(toolName)) {
    const method = toolInput.method;
    if (method === "update" || method === "edit") {
      if (isEpicType(toolInput)) return "PASS";
      const rawBody = toolInput.body;
      if (rawBody !== undefined && typeof rawBody !== "string") {
        return INVALID_MCP_BODY_DENY;
      }
      const body = typeof rawBody === "string" ? rawBody : "";
      if (body) {
        const pointers = findUnresolvableIssuePointers(body);
        if (pointers.length) {
          return `DENY:unresolvable pointer phrase '${
            pointers[0]
          }' in issue body. Every non-Epic issue body must stand alone without pointer phrases referring to comments or epics.`;
        }
      }
      return "PASS";
    }
    if (method !== "create") {
      return `PASS: could not determine this issue_write call is a create/update (method=${
        JSON.stringify(method)
      }); proceeding. Verify the model label, native type, and body before creating or editing an issue.`;
    }
    const typeVal = typeof toolInput.type === "string" ? toolInput.type.trim() : "";
    if (!typeVal || !VALID_NATIVE_TYPES_LOWER.has(typeVal.toLowerCase())) {
      return "DENY:missing native issue type (--type/-t). Valid native types: Task, Bug, Feature, Epic.";
    }
    let modelLabels: Set<string>;
    try {
      modelLabels = loadModelLabels(modelLabelsPath);
    } catch (e) {
      return `PASS: could not determine valid model labels from model-labels.json (${e}); proceeding. Verify the issue has a valid model-label set before creating it.`;
    }
    const rawLabels = toolInput.labels;
    if (!Array.isArray(rawLabels) || !rawLabels.every((x) => typeof x === "string")) {
      return "DENY:the labels field is missing or not a JSON array of strings";
    }
    const rawEscalation = typeof toolInput.escalation_reason === "string"
      ? toolInput.escalation_reason
      : (typeof toolInput.escalationReason === "string"
        ? toolInput.escalationReason
        : (typeof toolInput.escalation_justification === "string"
          ? toolInput.escalation_justification
          : (typeof toolInput.justification === "string"
            ? toolInput.justification
            : (typeof toolInput.reason === "string" ? toolInput.reason : null))));
    const escalationReason = rawEscalation ? rawEscalation.trim() : null;
    const res = decide(rawLabels as string[], modelLabels, escalationReason, undefined, "mcp");
    if (res !== "PASS") return res;
    const rawBody = toolInput.body;
    if (rawBody !== undefined && typeof rawBody !== "string") {
      return `${INVALID_MCP_BODY_DENY} The author check could not run.`;
    }
    const body = typeof rawBody === "string" ? rawBody : "";
    if (body && !isEpicType(toolInput)) {
      const violation = findIssueCreateBodyViolation(body, hasNeedsDesignLabel(toolInput), {
        labels: rawLabels as string[],
        modelLabels,
      });
      if (violation) return `DENY:${violation}`;
    }
    const mcpTitle = typeof toolInput.title === "string" ? toolInput.title : null;
    const mcpOwner = typeof toolInput.owner === "string" ? toolInput.owner : null;
    const mcpRepoField = typeof toolInput.repo === "string" ? toolInput.repo : null;
    const mcpRepoFull = mcpRepoField
      ? (mcpRepoField.includes("/")
        ? mcpRepoField
        : (mcpOwner ? `${mcpOwner}/${mcpRepoField}` : null))
      : null;
    if (mcpTitle && mcpRepoFull) {
      const mcpOverride = {
        candidate: typeof toolInput.dedup_override === "string" ? toolInput.dedup_override : null,
        reason: typeof toolInput.dedup_override_reason === "string"
          ? toolInput.dedup_override_reason
          : null,
      };
      const dedupRes = await checkDuplicateTitle(mcpTitle, mcpRepoFull, mcpOverride, runner);
      if (dedupRes.outcome === "deny_duplicate") {
        return `DENY:possible duplicate issue(s) found in ${dedupRes.repoFull}: ${
          formatCandidates(dedupRes.repoFull, dedupRes.candidates)
        }. Reuse the existing issue, or re-run with a 'dedup_override' property naming the candidate and a non-empty 'dedup_override_reason' saying why it is not a duplicate.`;
      }
      if (dedupRes.outcome === "deny_search_failed") {
        return `DENY:couldn't search ${dedupRes.repoFull} for duplicate open issues (the search failed — not a duplicate finding). Supply a non-empty 'dedup_override_reason' property to override.`;
      }
    }
    const mcpFooterDenial = await findIssueCreateFooterDenial(body, probe);
    if (mcpFooterDenial) return mcpFooterDenial;
    return "PASS";
  }

  return "PASS";
}

if (import.meta.main) {
  let inputJson = Deno.env.get("INPUT_JSON") || "";
  if (!inputJson) {
    try {
      inputJson = await new Response(Deno.stdin.readable).text();
    } catch {
      // ignore
    }
  }
  const modelLabelsPath = Deno.env.get("MODEL_LABELS_JSON_PATH") || "";
  console.log(await checkModelLabelOnIssueCreate(inputJson, modelLabelsPath));
}

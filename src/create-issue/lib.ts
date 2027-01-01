/**
 * Helper library for scripts/create-issue.ts (web-jam-tools#514)
 */

import {
  type ApprovalToken,
  checkTitleInRepo,
  defaultTokenDir,
  isExpired,
  loadToken,
  type RepoApproval,
} from "../../hooks/lib/check_issue_approval_token.ts";
import { resolveAntigravityTokenOwnerSync } from "../../hooks/lib/agy_session_reader.ts";
import { resolveCodexTokenOwnerSync } from "../../hooks/lib/codex_session_reader.ts";
import {
  checkDuplicateTitle,
  type CommandRunner as DedupCommandRunner,
  formatCandidates,
} from "../../hooks/lib/detect_duplicate_issue.ts";
import {
  checkAuthorOnRoster,
  stripFooter,
  withFooter,
} from "../../hooks/lib/authored_by_footer.ts";
import {
  findIssueCreateBodyViolation,
  resolveStepAfterMergeLabelFlags,
} from "../../hooks/lib/check_model_label_on_issue_create.ts";
import { resolveSigningAuthor, type RunningModelOptions } from "../shared/codex_running_model.ts";
import { loadModelLabels, modelLabelViolation } from "../shared/model_label_rule.ts";
import { checkDesignBody, designPathsInBody } from "../shared/design_body.ts";
import { extractDesignHeadings, validateIssueBodyCriteria } from "../design-issue/lint_plan.ts";
import { checkIssueCitations } from "../../scripts/gh-write/guard.ts";
import { datedRunbookMessage, findDatedRunbookNames } from "../shared/dated_runbook_names.ts";
import { checkIssueTestCommands } from "../shared/test_commands.ts";
import { checkNewUrgentEpic } from "../shared/priority_chain.ts";
import {
  countsTowardEpicLimit,
  PRIORITY_FIELD_ID,
  PRIORITY_MAP,
  urgentEpicLimit,
} from "../shared/priority_settings.ts";
import {
  checkJoshBodyRunbookHtmlPages,
  parseRunbookBlockerView,
  type RunbookBlocker,
  type RunbookStatResult,
} from "../shared/runbook_html_page.ts";

export { PRIORITY_FIELD_ID, PRIORITY_MAP };

export interface CreateIssueOptions {
  /** Supplies the blockers the runbook HTML page check reads in place of `blockedBy`, for a caller
   * that links them only after filing (`design:file-plan`). Not a command-line option. */
  runbookBlockers?: () => Promise<RunbookBlocker[]>;
  repo?: string;
  title: string;
  bodyFile: string;
  type?: string;
  labels?: string[];
  milestone?: string;
  priority?: string;
  parent?: number | string;
  blockedBy?: string[];
  escalationReason?: string;
  dryRun?: boolean;
  /** `<tool> — <model>` that wrote the content; checked against the author roster and written as the body's footer (web-jam-tools#1205). */
  author?: string;
  /** The candidate issue considered for the duplicate-search override (e.g. "web-jam-tools#885"), recorded for the record — not verified against search results. */
  dedupOverride?: string;
  /** Why the filer judges this is not a duplicate. Non-empty text is what actually clears the dedup gate (web-jam-tools#901). */
  dedupOverrideReason?: string;
}

export interface VerificationResult {
  ok: boolean;
  errors: string[];
}

export interface IssueData {
  number: number;
  title: string;
  body?: string;
  labels?: Array<{ name: string }>;
  milestone?: { title: string; number?: number };
  type?: { name: string };
  parent?: {
    number: number;
    id?: string;
    repository?: { name?: string; owner?: { login?: string } };
  };
  parent_issue_url?: string;
  blocked_by?: Array<{
    id?: number;
    number: number;
    repository?: { name?: string; full_name?: string; owner?: { login?: string } };
  }>;
  issue_field_values?: Array<{
    issue_field_id?: number;
    issue_field_name?: string;
    value?: number | string;
    single_select_option?: { id?: number; name: string };
  }>;
}

export interface ExecDeps {
  urgentEpicLimit?: () => number;
  signing?: RunningModelOptions;
  /** Optional env lookup for approval-token checks (tests only; defaults to `Deno.env.get`). */
  approvalEnv?: (name: string) => string | undefined;
  runCmd: (
    cmd: string[],
    stdin?: string,
  ) => Promise<{ code: number; stdout: string; stderr: string }>;
  readFileText: (path: string) => Promise<string>;
  /** Optional stat override for runbook HTML existence/readability checks (tests only). */
  statPath?: (path: string) => Promise<RunbookStatResult>;
  /** Overrides the roster probe script path (tests only). */
  probeScriptPath?: string;
}

export const VALID_ISSUE_TYPES = ["Task", "Bug", "Feature", "Epic"] as const;
export type IssueTypeName = (typeof VALID_ISSUE_TYPES)[number];

const NEW_ISSUE_NODE_ID_RE = /^I_[A-Za-z0-9_-]+$/;
const LEGACY_ISSUE_NODE_ID_RE =
  /^MDU6(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;

/** Validate next-gen (`I_...`) or structurally valid Base64 legacy (`MDU6...`) issue node IDs. */
export function isValidIssueNodeId(nodeId: string): boolean {
  if (NEW_ISSUE_NODE_ID_RE.test(nodeId)) return true;
  if (!LEGACY_ISSUE_NODE_ID_RE.test(nodeId)) return false;
  try {
    return atob(nodeId).length > 3;
  } catch {
    return false;
  }
}

export const PRIORITY_FIELD_NODE_ID = "IFSS_kgDOADumRA";

/** Shared native Priority mutation used by creation and guarded edits. */
export function priorityMutation(issueNodeId: string, optionNodeId: string): string {
  return `
      mutation SetPriority {
        updateIssueFieldValue(input: {
          issueId: ${JSON.stringify(issueNodeId)},
          issueField: {
            fieldId: "${PRIORITY_FIELD_NODE_ID}",
            singleSelectOptionId: ${JSON.stringify(optionNodeId)}
          }
        }) {
          clientMutationId
        }
      }
    `;
}

/** Shared native issue-type mutation used by creation and guarded edits. */
export function issueTypeMutation(issueNodeId: string, issueTypeId: string): string {
  return `
      mutation SetIssueType {
        updateIssue(input: {
          id: ${JSON.stringify(issueNodeId)},
          issueTypeId: ${JSON.stringify(issueTypeId)}
        }) {
          clientMutationId
        }
      }
    `;
}

/** Shared native sub-issue linking mutation used by creation and guarded edits. */
export function addSubIssueMutation(
  parentNodeId: string,
  childNodeId: string,
  replaceParent = false,
): string {
  const replaceField = replaceParent ? ", replaceParent: true" : "";
  return `
      mutation AddSubIssue {
        addSubIssue(input: { issueId: ${JSON.stringify(parentNodeId)}, subIssueId: ${
    JSON.stringify(childNodeId)
  }${replaceField} }) {
          issue { id }
          subIssue { id }
        }
      }
    `;
}

/** Shared native sub-issue detachment mutation used by guarded edits. */
export function removeSubIssueMutation(parentNodeId: string, childNodeId: string): string {
  return `
      mutation RemoveSubIssue {
        removeSubIssue(input: { issueId: ${JSON.stringify(parentNodeId)}, subIssueId: ${
    JSON.stringify(childNodeId)
  } }) {
          issue { id }
          subIssue { id }
        }
      }
    `;
}

export function parseArgs(args: string[]): CreateIssueOptions {
  const options: CreateIssueOptions = {
    title: "",
    bodyFile: "",
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--repo" && i + 1 < args.length) {
      options.repo = args[++i];
    } else if (arg.startsWith("--repo=")) {
      options.repo = arg.slice("--repo=".length);
    } else if (arg === "--title" && i + 1 < args.length) {
      options.title = args[++i];
    } else if (arg.startsWith("--title=")) {
      options.title = arg.slice("--title=".length);
    } else if ((arg === "--body-file" || arg === "-F") && i + 1 < args.length) {
      options.bodyFile = args[++i];
    } else if (arg.startsWith("--body-file=")) {
      options.bodyFile = arg.slice("--body-file=".length);
    } else if ((arg === "--type" || arg === "-t") && i + 1 < args.length) {
      options.type = args[++i];
    } else if (arg.startsWith("--type=")) {
      options.type = arg.slice("--type=".length);
    } else if ((arg === "--label" || arg === "--labels" || arg === "-l") && i + 1 < args.length) {
      const val = args[++i];
      const items = val.split(",").map((s) => s.trim()).filter(Boolean);
      options.labels = [...(options.labels || []), ...items];
    } else if (arg.startsWith("--label=") || arg.startsWith("--labels=")) {
      const val = arg.includes("--labels=")
        ? arg.slice("--labels=".length)
        : arg.slice("--label=".length);
      const items = val.split(",").map((s) => s.trim()).filter(Boolean);
      options.labels = [...(options.labels || []), ...items];
    } else if ((arg === "--milestone" || arg === "-m") && i + 1 < args.length) {
      options.milestone = args[++i];
    } else if (arg.startsWith("--milestone=")) {
      options.milestone = arg.slice("--milestone=".length);
    } else if (arg === "--priority" && i + 1 < args.length) {
      options.priority = args[++i];
    } else if (arg.startsWith("--priority=")) {
      options.priority = arg.slice("--priority=".length);
    } else if (arg === "--parent" && i + 1 < args.length) {
      const val = args[++i];
      options.parent = /^\d+$/.test(val) ? parseInt(val, 10) : val;
    } else if (arg.startsWith("--parent=")) {
      const val = arg.slice("--parent=".length);
      options.parent = /^\d+$/.test(val) ? parseInt(val, 10) : val;
    } else if (arg === "--blocked-by" && i + 1 < args.length) {
      const val = args[++i];
      const items = val.split(",").map((s) => s.trim()).filter(Boolean);
      options.blockedBy = [...(options.blockedBy || []), ...items];
    } else if (arg.startsWith("--blocked-by=")) {
      const val = arg.slice("--blocked-by=".length);
      const items = val.split(",").map((s) => s.trim()).filter(Boolean);
      options.blockedBy = [...(options.blockedBy || []), ...items];
    } else if (arg === "--escalation-reason" && i + 1 < args.length) {
      options.escalationReason = args[++i];
    } else if (arg.startsWith("--escalation-reason=")) {
      options.escalationReason = arg.slice("--escalation-reason=".length);
    } else if (arg === "--dedup-override" && i + 1 < args.length) {
      options.dedupOverride = args[++i];
    } else if (arg.startsWith("--dedup-override=")) {
      options.dedupOverride = arg.slice("--dedup-override=".length);
    } else if (arg === "--dedup-override-reason" && i + 1 < args.length) {
      options.dedupOverrideReason = args[++i];
    } else if (arg.startsWith("--dedup-override-reason=")) {
      options.dedupOverrideReason = arg.slice("--dedup-override-reason=".length);
    } else if (arg === "--author" && i + 1 < args.length) {
      options.author = args[++i];
    } else if (arg.startsWith("--author=")) {
      options.author = arg.slice("--author=".length);
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    }
    i++;
  }

  return options;
}

export interface ApprovalCheckResult {
  ok: boolean;
  reason?: string;
}

/**
 * Gate 2 approval-token check (web-jam-tools#747). Refuses to file an issue
 * unless a live, unexpired token — written by the plan gate via
 * scripts/write_issue_approval_token.ts once Josh approves a filing plan —
 * covers this exact repository and title.
 *
 * This is the ONLY enforcement point on agy/Antigravity: agy has no hook
 * mechanism at all, but both surfaces run this same `deno task create-issue`
 * path, so the check placed here travels to both. On Claude Code it backs up
 * hooks/require-approval-token-on-issue-write.sh, which denies the same Bash
 * `gh issue create` / `deno task create-issue` call before it would even
 * reach this function — this check is the fallback for a session that
 * somehow bypasses that hook (or for agy, which has none).
 *
 * Deliberately does NOT check `session_id` the way
 * hooks/lib/check_issue_approval_token.ts's `decide()` does for the MCP/Bash
 * hook path: a bare CLI invocation carries no session context to compare
 * against.
 *
 * web-jam-tools#1158: with no session context, this can't read one session's
 * own token file — instead it scans every `*.json` file in the per-session
 * token directory and proceeds on any unexpired one that names this repo and
 * title. `ISSUE_APPROVAL_TOKEN_PATH` (or an explicit `tokenPath` argument, the
 * same override mechanism) keeps its pre-existing single-file meaning: when
 * set, that exact file is read exactly as before, with no directory scan —
 * the existing tests below depend on this.
 */
export function checkApprovalToken(
  repoFull: string,
  title: string,
  tokenPath?: string,
  nowMs: number = Date.now(),
  options?: { env?: (name: string) => string | undefined },
): ApprovalCheckResult {
  if (tokenPath) {
    return checkApprovalTokenSingleFile(repoFull, title, tokenPath, nowMs);
  }
  const env = options?.env ?? ((name: string) => Deno.env.get(name));
  const override = env("ISSUE_APPROVAL_TOKEN_PATH");
  const codexThreadId = env("CODEX_THREAD_ID");
  const isAgy = env("WJT_SURFACE") === "agy" ||
    Boolean(env("AGY_CONVERSATION_ID") || env("AGY_TRANSCRIPT_PATH") || env("AGY_MODEL_NAME"));
  if (codexThreadId && isAgy) {
    return {
      ok: false,
      reason: "Refusing: both CODEX_THREAD_ID and Antigravity session env vars are set.",
    };
  }
  if (codexThreadId) {
    let codexOwnerId: string;
    try {
      codexOwnerId = resolveCodexTokenOwnerSync({
        threadId: codexThreadId,
        env,
      });
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    const codexTokenPath = override || `${defaultTokenDir(env)}/${codexOwnerId}.json`;
    return checkApprovalTokenSingleFileForSession(
      repoFull,
      title,
      codexTokenPath,
      codexOwnerId,
      nowMs,
    );
  }
  if (isAgy) {
    let agyOwnerId: string;
    try {
      agyOwnerId = resolveAntigravityTokenOwnerSync({ env });
    } catch (error) {
      return {
        ok: false,
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    const agyTokenPath = override || `${defaultTokenDir(env)}/${agyOwnerId}.json`;
    return checkApprovalTokenSingleFileForSession(
      repoFull,
      title,
      agyTokenPath,
      agyOwnerId,
      nowMs,
    );
  }
  if (override) {
    return checkApprovalTokenSingleFile(repoFull, title, override, nowMs);
  }
  return checkApprovalTokenDirectory(repoFull, title, defaultTokenDir(env), nowMs);
}

function checkApprovalTokenSingleFile(
  repoFull: string,
  title: string,
  tokenPath: string,
  nowMs: number,
): ApprovalCheckResult {
  const token = loadToken(tokenPath);
  if (!token) {
    return {
      ok: false,
      reason:
        `No approval token found at ${tokenPath}. Get Josh's explicit approval for this plan first (via /design-issue's plan gate), or ask him directly.`,
    };
  }
  return checkLoadedToken(token, repoFull, title, nowMs);
}

function checkApprovalTokenSingleFileForSession(
  repoFull: string,
  title: string,
  tokenPath: string,
  expectedSessionId: string,
  nowMs: number,
): ApprovalCheckResult {
  const token = loadToken(tokenPath);
  if (!token) {
    return {
      ok: false,
      reason:
        `No approval token found at ${tokenPath}. Get Josh's explicit approval for this plan first (via /design-issue's plan gate), or ask him directly.`,
    };
  }
  if (token.session_id !== expectedSessionId) {
    return {
      ok: false,
      reason: isExpired(token, nowMs)
        ? `Approval token belongs to a different session and does not apply here. It is also already expired (expires_at: ${token.expires_at}).`
        : "Approval token belongs to a different session and does not apply here.",
    };
  }
  return checkLoadedToken(token, repoFull, title, nowMs);
}

/**
 * Scans every `*.json` file directly in `dir` (no recursion) for one that is unexpired and names
 * `repoFull` + `title`. A single malformed or unrelated file is skipped, not treated as a refusal —
 * only "no matching file at all" or "every matching file expired" refuses. A missing or unlistable
 * directory fails closed (web-jam-tools#1158 acceptance criteria).
 *
 * When no live file matches, the refusal keeps the same distinct reasons as `checkTitleInRepo`,
 * judged over the approvals of every unexpired file: no live approval in `repoFull` at all (naming
 * the repositories the live tokens do cover), the title approved only in another repository, or the
 * title not approved anywhere. An expired match still wins over all of these.
 */
function checkApprovalTokenDirectory(
  repoFull: string,
  title: string,
  dir: string,
  nowMs: number,
): ApprovalCheckResult {
  let entries: Deno.DirEntry[];
  try {
    entries = [...Deno.readDirSync(dir)];
  } catch {
    return {
      ok: false,
      reason:
        `No approval token directory found at ${dir}. Get Josh's explicit approval for this plan first (via /design-issue's plan gate), or ask him directly.`,
    };
  }

  let sawExpiredMatch = false;
  const liveApprovals: RepoApproval[] = [];
  for (const entry of entries) {
    if (!entry.isFile || !entry.name.endsWith(".json")) continue;
    const token = loadToken(`${dir}/${entry.name}`);
    if (!token) continue; // unreadable or malformed — skip, don't refuse the whole check on it
    const expired = isExpired(token, nowMs);
    if (!expired) liveApprovals.push(...token.approvals);
    // web-jam-tools#1858 "scripts/write_issue_approval_token: one approval token covers every
    // repository of an approved plan": the token matches only when this repository is paired with
    // this exact title in one of its approvals.
    if (!checkTitleInRepo(token, repoFull, title).ok) continue;
    if (!expired) return { ok: true };
    sawExpiredMatch = true;
  }

  if (sawExpiredMatch) {
    return {
      ok: false,
      reason: `Every approval token in ${dir} matching ${repoFull} / "${title}" has expired.`,
    };
  }
  const notApproved = `"${title}" is not among the titles approved by any live token in ${dir}.`;
  if (liveApprovals.length === 0) return { ok: false, reason: notApproved };
  if (!liveApprovals.some((a) => a.repo === repoFull)) {
    const covered = [...new Set(liveApprovals.map((a) => a.repo))];
    return {
      ok: false,
      reason: `No approval in ${repoFull}: the live approval tokens in ${dir} cover ${
        covered.join(", ")
      }.`,
    };
  }
  const elsewhere = [
    ...new Set(
      liveApprovals.filter((a) => a.repo !== repoFull && a.titles.includes(title)).map((a) =>
        a.repo
      ),
    ),
  ];
  if (elsewhere.length > 0) {
    return {
      ok: false,
      reason: `"${title}" is approved in ${elsewhere.join(", ")} only, not in ${repoFull}.`,
    };
  }
  return { ok: false, reason: notApproved };
}

function checkLoadedToken(
  token: ApprovalToken,
  repoFull: string,
  title: string,
  nowMs: number,
): ApprovalCheckResult {
  if (isExpired(token, nowMs)) {
    return { ok: false, reason: `Approval token expired at ${token.expires_at}.` };
  }
  const titleCheck = checkTitleInRepo(token, repoFull, title);
  if (!titleCheck.ok) return { ok: false, reason: titleCheck.reason };
  return { ok: true };
}

export function normalizeRepo(rawRepo?: string): { owner: string; name: string; full: string } {
  if (!rawRepo) {
    return { owner: "WebJamApps", name: "web-jam-tools", full: "WebJamApps/web-jam-tools" };
  }
  if (rawRepo.includes("/")) {
    const parts = rawRepo.split("/");
    return { owner: parts[0], name: parts[1], full: `${parts[0]}/${parts[1]}` };
  }
  return { owner: "WebJamApps", name: rawRepo, full: `WebJamApps/${rawRepo}` };
}

export interface ParsedIssueRef {
  owner: string;
  repo: string;
  number: number;
  raw: string;
}

export function parseIssueRef(
  raw: string | number,
  defaultRepo: { owner: string; name: string } = { owner: "WebJamApps", name: "web-jam-tools" },
): ParsedIssueRef {
  const str = String(raw).trim();
  if (!str) {
    throw new Error(`Empty issue reference: "${raw}"`);
  }

  // Case 1: "owner/repo#123"
  const fullMatch = str.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/);
  if (fullMatch) {
    return {
      owner: fullMatch[1],
      repo: fullMatch[2],
      number: parseInt(fullMatch[3], 10),
      raw: str,
    };
  }

  // Case 2: "repo#123"
  const repoMatch = str.match(/^([A-Za-z0-9_.-]+)#(\d+)$/);
  if (repoMatch) {
    return {
      owner: defaultRepo.owner,
      repo: repoMatch[1],
      number: parseInt(repoMatch[2], 10),
      raw: str,
    };
  }

  // Case 3: "#123" or "123"
  const numMatch = str.match(/^#?(\d+)$/);
  if (numMatch) {
    return {
      owner: defaultRepo.owner,
      repo: defaultRepo.name,
      number: parseInt(numMatch[1], 10),
      raw: str,
    };
  }

  throw new Error(
    `Invalid issue reference format: "${str}". Expected 123, #123, repo#123, or owner/repo#123`,
  );
}

/** The `--blocked-by` issues requested for a new issue, resolved against its repository. */
function parseRequestedBlockers(options: CreateIssueOptions): ParsedIssueRef[] {
  const repoInfo = normalizeRepo(options.repo);
  return (options.blockedBy || []).map((b) =>
    parseIssueRef(b, { owner: repoInfo.owner, name: repoInfo.name })
  );
}

export async function getIssueAncestors(
  repoInfo: { owner: string; name: string; full?: string },
  startIssueNumber: number,
  runCmd: ExecDeps["runCmd"] = defaultExecDeps.runCmd,
): Promise<Array<{ owner: string; name: string; number: number }>> {
  const ancestors: Array<{ owner: string; name: string; number: number }> = [];
  const visited = new Set<string>();

  let currOwner = repoInfo.owner;
  let currName = repoInfo.name;
  let currNumber = startIssueNumber;

  while (true) {
    const key = `${currOwner}/${currName}#${currNumber}`.toLowerCase();
    if (visited.has(key)) break;
    visited.add(key);

    const query = `
      query GetParent {
        repository(owner: "${currOwner}", name: "${currName}") {
          issue(number: ${currNumber}) {
            parent {
              number
              repository {
                name
                owner { login }
              }
            }
          }
        }
      }
    `;

    const res = await runCmd(["gh", "api", "graphql", "-f", `query=${query}`]);
    if (res.code !== 0) {
      break;
    }

    let data;
    try {
      data = JSON.parse(res.stdout);
    } catch {
      break;
    }

    const parent = data?.data?.repository?.issue?.parent;
    if (!parent || !parent.number) {
      break;
    }

    const pOwner = parent.repository?.owner?.login || currOwner;
    const pName = parent.repository?.name || currName;
    const pNumber = parent.number;

    ancestors.push({ owner: pOwner, name: pName, number: pNumber });

    currOwner = pOwner;
    currName = pName;
    currNumber = pNumber;
  }

  return ancestors;
}

export function verifyIssueAttributes(
  actual: IssueData,
  requested: CreateIssueOptions,
): VerificationResult {
  const errors: string[] = [];

  if (requested.title && actual.title !== requested.title) {
    errors.push(`Title mismatch: expected "${requested.title}", got "${actual.title}"`);
  }

  if (requested.labels && requested.labels.length > 0) {
    const actualLabelNames = new Set(
      (actual.labels || []).map((l: { name: string }) => l.name.toLowerCase()),
    );
    for (const reqLabel of requested.labels) {
      if (!actualLabelNames.has(reqLabel.toLowerCase())) {
        errors.push(`Label "${reqLabel}" did not stick`);
      }
    }
  }

  if (requested.type) {
    const actualType = actual.type?.name;
    if (!actualType || actualType.toLowerCase() !== requested.type.toLowerCase()) {
      errors.push(`Type mismatch: expected "${requested.type}", got "${actualType || "none"}"`);
    }
  }

  if (requested.milestone) {
    const actualMsTitle = actual.milestone?.title;
    const actualMsNum = actual.milestone?.number?.toString();
    const reqMs = requested.milestone.toString().toLowerCase();
    if (
      (!actualMsTitle || actualMsTitle.toLowerCase() !== reqMs) &&
      (!actualMsNum || actualMsNum.toLowerCase() !== reqMs)
    ) {
      errors.push(
        `Milestone mismatch: expected "${requested.milestone}", got "${
          actualMsTitle || actualMsNum || "none"
        }"`,
      );
    }
  }

  if (requested.priority) {
    const priorityField = (actual.issue_field_values || []).find(
      (fv) =>
        fv.issue_field_id === PRIORITY_FIELD_ID ||
        fv.issue_field_name?.toLowerCase() === "priority",
    );
    const actualPriority = priorityField?.single_select_option?.name;
    if (!actualPriority || actualPriority.toLowerCase() !== requested.priority.toLowerCase()) {
      errors.push(
        `Priority mismatch: expected "${requested.priority}", got "${actualPriority || "none"}"`,
      );
    }
  }

  if (requested.parent !== undefined) {
    const parentRef = parseIssueRef(requested.parent, normalizeRepo(requested.repo));
    const actualParentNum = actual.parent?.number ??
      (actual.parent_issue_url
        ? parseInt(actual.parent_issue_url.split("/").pop() || "0", 10)
        : undefined);
    const actualParentRepo = actual.parent?.repository?.name ??
      (actual.parent_issue_url
        ? actual.parent_issue_url.match(/repos\/[^/]+\/([^/]+)\/issues\/\d+/)?.[1] ??
          actual.parent_issue_url.match(/github\.com\/[^/]+\/([^/]+)\/issues\/\d+/)?.[1]
        : undefined);

    if (actualParentNum !== parentRef.number) {
      errors.push(
        `Parent issue mismatch: expected #${parentRef.number}, got ${
          actualParentNum ? `#${actualParentNum}` : "none"
        }`,
      );
    }
    if (
      actualParentNum !== undefined &&
      actualParentRepo &&
      actualParentRepo.toLowerCase() !== parentRef.repo.toLowerCase()
    ) {
      errors.push(
        `Parent repository mismatch: expected ${parentRef.repo}#${parentRef.number}, got ${actualParentRepo}#${actualParentNum}`,
      );
    }
  }

  if (requested.blockedBy && requested.blockedBy.length > 0) {
    const actualDeps = actual.blocked_by || [];
    const defaultRepoInfo = normalizeRepo(requested.repo);
    for (const reqBlocker of requested.blockedBy) {
      const parsed = parseIssueRef(reqBlocker, {
        owner: defaultRepoInfo.owner,
        name: defaultRepoInfo.name,
      });
      const found = actualDeps.some(
        (d) =>
          d.number === parsed.number &&
          (!d.repository?.name || d.repository.name.toLowerCase() === parsed.repo.toLowerCase()),
      );
      if (!found) {
        errors.push(`Blocked-by dependency "${reqBlocker}" did not stick`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export const defaultExecDeps: ExecDeps = {
  async runCmd(cmd: string[], stdin?: string) {
    const command = new Deno.Command(cmd[0], {
      args: cmd.slice(1),
      stdin: stdin !== undefined ? "piped" : "inherit",
      stdout: "piped",
      stderr: "piped",
    });
    const child = command.spawn();
    if (stdin !== undefined) {
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(stdin));
      await writer.close();
    }
    const { code, stdout, stderr } = await child.output();
    return {
      code,
      stdout: new TextDecoder().decode(stdout),
      stderr: new TextDecoder().decode(stderr),
    };
  },
  async readFileText(path: string) {
    return await Deno.readTextFile(path);
  },
};

export async function createIssueAndVerify(
  options: CreateIssueOptions,
  deps: ExecDeps = defaultExecDeps,
  approvalCheck: (repoFull: string, title: string) => ApprovalCheckResult = (repoFull, title) =>
    checkApprovalToken(repoFull, title, undefined, Date.now(), { env: deps.approvalEnv }),
): Promise<string> {
  if (!options.title) {
    throw new Error("Missing required argument --title");
  }
  if (!options.bodyFile) {
    throw new Error("Missing required argument --body-file");
  }
  const modelLabels = loadModelLabels();
  const labelViolation = modelLabelViolation(
    options.labels ?? [],
    modelLabels,
    options.escalationReason,
  );
  if (labelViolation) throw new Error(`Refused to file issue — ${labelViolation}`);
  options = { ...options, author: await resolveSigningAuthor(options.author, deps.signing) };

  // Body checks (web-jam-tools#1167) — the hook can't read a body file whose
  // path the shell has yet to expand, and agy has no hooks at all, so this
  // task checks the file it actually reads, before any GitHub call. Same
  // exemptions as the hook: an Epic skips them, `Needs Design` skips the
  // deferred-verification check.
  let fileBody: string;
  try {
    fileBody = await deps.readFileText(options.bodyFile);
  } catch (err) {
    throw new Error(
      `Refused to file issue — cannot read body file "${options.bodyFile}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const datedNames = findDatedRunbookNames(fileBody, "issue");
  if (datedNames.length) {
    throw new Error(
      `Refused to file issue — ${datedRunbookMessage(`issue "${options.title}"`, datedNames)}`,
    );
  }
  const citations = checkIssueCitations(fileBody);
  if (!citations.ok) throw new Error(citations.error);
  await checkDesignBody(fileBody);
  const lowerLabels = (options.labels || []).map((l) => l.trim().toLowerCase());
  const isEpic = options.type?.trim().toLowerCase() === "epic" || lowerLabels.includes("epic");
  if (!isEpic) {
    const violation = findIssueCreateBodyViolation(
      fileBody,
      lowerLabels.includes("needs design"),
      { labels: options.labels ?? [], modelLabels },
    );
    if (violation) {
      throw new Error(`Refused to file issue — ${violation}`);
    }
    const { hasModelLabel, hasJoshLabel } = resolveStepAfterMergeLabelFlags({
      labels: options.labels ?? [],
      modelLabels,
    });
    if (hasJoshLabel) {
      const blockerRefs = parseRequestedBlockers(options);
      await checkJoshBodyRunbookHtmlPages(fileBody, {
        commandPrefix: "Refused to file issue",
        issueTitle: options.title,
        env: deps.approvalEnv,
        statPath: deps.statPath,
        loadBlockers: options.runbookBlockers ?? (() =>
          Promise.all(blockerRefs.map(async (ref) => {
            const label = `${ref.owner}/${ref.repo}#${ref.number}`;
            const result = await deps.runCmd([
              "gh",
              "issue",
              "view",
              String(ref.number),
              "--repo",
              `${ref.owner}/${ref.repo}`,
              "--json",
              "state,body",
            ]);
            return parseRunbookBlockerView(label, result);
          }))),
      });
    }
    const isJoshOnly = !hasModelLabel && hasJoshLabel;
    if (!isJoshOnly) {
      const designPaths = designPathsInBody(fileBody);
      if (designPaths.length === 1) {
        const designPath = designPaths[0];
        let designDocContent: string;
        try {
          designDocContent = await deps.readFileText(designPath);
        } catch (err) {
          throw new Error(
            `Refused to file issue — design document at "${designPath}" cannot be read: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
        const designHeadings = extractDesignHeadings(designDocContent);
        validateIssueBodyCriteria(options.title, fileBody, designHeadings, {
          labels: options.labels ?? [],
          modelLabels,
          checkOutcomeWording: true,
          requireAcceptanceCriteriaSection: false,
          commandPrefix: "Refused to file issue",
        });
      }
      // "Test commands an issue names": every test command the body names is one its
      // repository provides on dev, or one the issue itself adds.
      const refusal = await checkIssueTestCommands({
        repo: normalizeRepo(options.repo).full,
        title: options.title,
        body: fileBody,
        runGh: (args) => deps.runCmd(["gh", ...args]),
      });
      if (refusal) throw new Error(`Refused to file issue — ${refusal}`);
    }
  }

  const repoInfo = normalizeRepo(options.repo);

  // Parse requested blockers (if any)
  const parsedBlockers = parseRequestedBlockers(options);

  // Parse requested parent if any
  let parentRef: ParsedIssueRef | undefined;
  if (options.parent !== undefined) {
    parentRef = parseIssueRef(options.parent, { owner: repoInfo.owner, name: repoInfo.name });
  }

  // Self-blocking / parent-equals-blocker and ancestor refusal checks
  if (parentRef && parsedBlockers.length > 0) {
    for (const blocker of parsedBlockers) {
      if (
        blocker.owner.toLowerCase() === parentRef.owner.toLowerCase() &&
        blocker.repo.toLowerCase() === parentRef.repo.toLowerCase() &&
        blocker.number === parentRef.number
      ) {
        throw new Error(
          `Refused: requested blocker #${blocker.number} is the parent #${parentRef.number} of this issue (an issue cannot be blocked by its parent).`,
        );
      }
    }

    const parentRepoInfo = {
      owner: parentRef.owner,
      name: parentRef.repo,
      full: `${parentRef.owner}/${parentRef.repo}`,
    };
    const ancestors = await getIssueAncestors(parentRepoInfo, parentRef.number, deps.runCmd);
    for (const blocker of parsedBlockers) {
      const isAncestor = ancestors.some(
        (a) =>
          a.owner.toLowerCase() === blocker.owner.toLowerCase() &&
          a.name.toLowerCase() === blocker.repo.toLowerCase() &&
          a.number === blocker.number,
      );
      if (isAncestor) {
        throw new Error(
          `Refused: requested blocker #${blocker.number} is an ancestor of parent #${parentRef.number} of this issue.`,
        );
      }
    }
  }

  // Authored-by footer (web-jam-tools#1205) — checked before the dry-run
  // branch so a dry run refuses exactly as a real run does.
  const authorCheck = await checkAuthorOnRoster(options.author, deps.runCmd, deps.probeScriptPath);
  if (!authorCheck.ok) {
    throw new Error(`Refused to file issue — ${authorCheck.message}`);
  }

  // A footer the given body already ends with is removed first, so it cannot
  // be left mid-body once a section is appended below it.
  let bodyText = stripFooter(fileBody);
  if (options.escalationReason?.trim()) {
    bodyText += `\n\n## Escalation reason\n\n${options.escalationReason.trim()}\n`;
  }
  if (options.dedupOverrideReason && options.dedupOverrideReason.trim()) {
    const candidateNote = options.dedupOverride ? ` (considered ${options.dedupOverride})` : "";
    bodyText +=
      `\n\n## Duplicate check\n\nDuplicate search overridden${candidateNote}: ${options.dedupOverrideReason.trim()}\n`;
  }
  // The footer goes after every section this task adds.
  bodyText = withFooter(bodyText, options.author!);
  await checkDesignBody(bodyText);

  const checkCapacity = async () => {
    if (
      options.type?.toLowerCase() === "epic" && options.priority?.toLowerCase() === "urgent" &&
      countsTowardEpicLimit(options.labels ?? [])
    ) {
      await checkNewUrgentEpic(
        deps.runCmd,
        repoInfo.full,
        (deps.urgentEpicLimit ?? urgentEpicLimit)(),
      );
    }
  };
  if (options.dryRun) {
    await checkCapacity();
    return `dry run: would create issue "${options.title}" in ${repoInfo.full} with body:\n${bodyText}`;
  }

  // 0. Gate 2 approval-token check (web-jam-tools#747) — refuses to file
  // unless Josh's plan gate already approved this exact repo + title.
  const approval = approvalCheck(repoInfo.full, options.title);
  if (!approval.ok) {
    throw new Error(`Refused to file issue — Gate 2 approval required: ${approval.reason}`);
  }

  // 0b. Duplicate search (web-jam-tools#901) — this is the enforcement point
  // for agy/Antigravity, which has no hook mechanism of its own; on Claude
  // Code the same search already ran inside
  // hooks/lib/check_model_label_on_issue_create.ts before this Bash call was
  // even allowed to run, mirroring the Gate 2 approval-token split above.
  const dedupGhRunner: DedupCommandRunner = (args) => deps.runCmd(["gh", ...args]);
  const dedup = await checkDuplicateTitle(
    options.title,
    repoInfo.full,
    { candidate: options.dedupOverride, reason: options.dedupOverrideReason },
    dedupGhRunner,
  );
  if (dedup.outcome === "deny_duplicate") {
    throw new Error(
      `Refused to file issue — possible duplicate(s) found in ${dedup.repoFull}: ${
        formatCandidates(dedup.repoFull, dedup.candidates)
      }. Reuse the existing issue, or re-run with --dedup-override <repo#number> --dedup-override-reason "<why this is not a duplicate>".`,
    );
  }
  if (dedup.outcome === "deny_search_failed") {
    throw new Error(
      `Refused to file issue — could not search ${dedup.repoFull} for duplicate open issues (the search failed, not a duplicate finding). Re-run with --dedup-override-reason "<why it's safe to proceed>" to override.`,
    );
  }

  // 0c. Validate parent up front before creating the issue (web-jam-tools#1398)
  let parentNodeId: string | undefined;
  if (parentRef) {
    const parentLookupQuery = `
      query GetParentIssue {
        repository(owner: "${parentRef.owner}", name: "${parentRef.repo}") {
          issue(number: ${parentRef.number}) { id }
        }
      }
    `;
    const pRes = await deps.runCmd(["gh", "api", "graphql", "-f", `query=${parentLookupQuery}`]);
    if (pRes.code !== 0) {
      throw new Error(
        `Refused: parent issue ${parentRef.raw} lookup failed: ${pRes.stderr || pRes.stdout}`,
      );
    }
    let pData;
    try {
      pData = JSON.parse(pRes.stdout);
    } catch {
      throw new Error(`Refused: failed to parse parent issue ${parentRef.raw} lookup response`);
    }
    parentNodeId = pData?.data?.repository?.issue?.id ?? pData?.data?.parent?.issue?.id;
    if (!parentNodeId) {
      throw new Error(`Refused: parent issue ${parentRef.raw} not found`);
    }
  }

  // 1. Create base issue via gh issue create
  const ghArgs = [
    "gh",
    "issue",
    "create",
    "--repo",
    repoInfo.full,
    "--title",
    options.title,
    "--body",
    bodyText,
  ];

  if (options.milestone) {
    ghArgs.push("--milestone", options.milestone);
  }

  if (options.labels && options.labels.length > 0) {
    for (const label of options.labels) {
      ghArgs.push("--label", label);
    }
  }

  await checkCapacity();
  const createRes = await deps.runCmd(ghArgs);
  if (createRes.code !== 0) {
    throw new Error(`Failed to create issue: ${createRes.stderr || createRes.stdout}`);
  }

  const outputUrl = createRes.stdout.trim();
  const issueNumMatch = outputUrl.match(/\/issues\/(\d+)/);
  if (!issueNumMatch) {
    throw new Error(`Could not parse issue number from gh output: ${outputUrl}`);
  }
  const childNumber = parseInt(issueNumMatch[1], 10);

  // 2. Set native Type field via GraphQL mutation if requested
  if (options.type) {
    const typeQuery = `
      query GetChildAndTypes {
        repository(owner: "${repoInfo.owner}", name: "${repoInfo.name}") {
          issue(number: ${childNumber}) { id }
          issueTypes(first: 25) {
            nodes { id name }
          }
        }
      }
    `;

    const tRes = await deps.runCmd(["gh", "api", "graphql", "-f", `query=${typeQuery}`]);
    if (tRes.code !== 0) {
      throw new Error(`Failed to resolve issue type info: ${tRes.stderr || tRes.stdout}`);
    }

    const tData = JSON.parse(tRes.stdout);
    const childNodeId = tData?.data?.repository?.issue?.id;
    const typeNodes: Array<{ id: string; name: string }> =
      tData?.data?.repository?.issueTypes?.nodes || [];
    const matchedType = typeNodes.find(
      (tn) => tn.name.toLowerCase() === options.type!.toLowerCase(),
    );

    if (!matchedType) {
      throw new Error(
        `Invalid issue type "${options.type}". Available types: ${
          typeNodes.map((t) => t.name).join(", ")
        }`,
      );
    }

    if (!childNodeId) {
      throw new Error(`Could not resolve child issue node ID for #${childNumber}`);
    }

    const typeMutation = issueTypeMutation(childNodeId, matchedType.id);

    const tmRes = await deps.runCmd(["gh", "api", "graphql", "-f", `query=${typeMutation}`]);
    if (tmRes.code !== 0) {
      throw new Error(`Failed to set issue Type via GraphQL: ${tmRes.stderr || tmRes.stdout}`);
    }
  }

  // 3. Set Priority field via GraphQL mutation if requested
  if (options.priority) {
    const normPriorityKey = options.priority.toLowerCase();
    const spec = PRIORITY_MAP[normPriorityKey];

    if (!spec) {
      throw new Error(
        `Invalid priority level "${options.priority}". Expected Urgent, High, Medium, or Low.`,
      );
    }

    const childNodeQuery = `
      query GetChildNodeId {
        repository(owner: "${repoInfo.owner}", name: "${repoInfo.name}") {
          issue(number: ${childNumber}) { id }
        }
      }
    `;

    const cRes = await deps.runCmd(["gh", "api", "graphql", "-f", `query=${childNodeQuery}`]);
    if (cRes.code !== 0) {
      throw new Error(
        `Failed to resolve child issue node ID for Priority: ${cRes.stderr || cRes.stdout}`,
      );
    }

    const cData = JSON.parse(cRes.stdout);
    const childNodeId = cData?.data?.repository?.issue?.id;
    if (!childNodeId) {
      throw new Error(`Could not resolve child issue node ID for #${childNumber}`);
    }

    const prioMutation = priorityMutation(childNodeId, spec.node_id);

    try {
      await checkCapacity();
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Created ${outputUrl} and set its type to Epic. Priority and remaining links were not set. ` +
          `Update the existing issue instead of filing it again. ${reason}`,
        { cause },
      );
    }
    const pRes = await deps.runCmd(["gh", "api", "graphql", "-f", `query=${prioMutation}`]);
    if (pRes.code !== 0) {
      throw new Error(`Failed to set Priority field via GraphQL: ${pRes.stderr || pRes.stdout}`);
    }
  }

  // 4. Attach parent sub-issue via GraphQL addSubIssue if requested
  if (parentRef) {
    const parentQuery = `
      query GetIssueNodeIds {
        parent: repository(owner: "${parentRef.owner}", name: "${parentRef.repo}") {
          issue(number: ${parentRef.number}) { id }
        }
        child: repository(owner: "${repoInfo.owner}", name: "${repoInfo.name}") {
          issue(number: ${childNumber}) { id }
        }
      }
    `;

    const queryRes = await deps.runCmd([
      "gh",
      "api",
      "graphql",
      "-f",
      `query=${parentQuery}`,
    ]);
    if (queryRes.code !== 0) {
      throw new Error(
        `Failed to resolve node IDs for parent attach: ${queryRes.stderr || queryRes.stdout}`,
      );
    }

    const queryData = JSON.parse(queryRes.stdout);
    const resolvedParentId = parentNodeId ?? queryData?.data?.parent?.issue?.id;
    const childId = queryData?.data?.child?.issue?.id;

    if (!resolvedParentId || !childId) {
      throw new Error(
        `Could not resolve GraphQL node IDs: parentId=${resolvedParentId}, childId=${childId}`,
      );
    }

    const subIssueQuery = addSubIssueMutation(resolvedParentId, childId);

    const mutRes = await deps.runCmd([
      "gh",
      "api",
      "graphql",
      "-f",
      `query=${subIssueQuery}`,
    ]);
    if (mutRes.code !== 0) {
      let errMsg = (mutRes.stderr || mutRes.stdout).trim();
      try {
        const parsed = JSON.parse(mutRes.stdout || mutRes.stderr);
        if (parsed.errors && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
          errMsg = parsed.errors.map((e: { message?: string }) => e.message || String(e)).join(
            ", ",
          );
        }
      } catch {
        // ignore
      }
      throw new Error(`Failed to attach parent sub-issue via addSubIssue: ${errMsg}`);
    }

    try {
      const parsed = JSON.parse(mutRes.stdout);
      if (parsed.errors && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        const errMsg = parsed.errors.map((e: { message?: string }) => e.message || String(e)).join(
          ", ",
        );
        throw new Error(`Failed to attach parent sub-issue via addSubIssue: ${errMsg}`);
      }
    } catch (e) {
      if (
        e instanceof Error &&
        e.message.startsWith("Failed to attach parent sub-issue via addSubIssue:")
      ) {
        throw e;
      }
    }
  }

  // 4b. Register blocked_by dependencies if requested
  if (parsedBlockers.length > 0) {
    for (const blocker of parsedBlockers) {
      const blockerIdQuery = `
        query GetBlockerId {
          repository(owner: "${blocker.owner}", name: "${blocker.repo}") {
            issue(number: ${blocker.number}) {
              databaseId
              id
            }
          }
        }
      `;
      const bRes = await deps.runCmd(["gh", "api", "graphql", "-f", `query=${blockerIdQuery}`]);
      let blockerDbId: number | undefined;
      if (bRes.code === 0) {
        try {
          const bData = JSON.parse(bRes.stdout);
          blockerDbId = bData?.data?.repository?.issue?.databaseId;
        } catch {
          // ignore
        }
      }

      if (!blockerDbId) {
        const rRes = await deps.runCmd([
          "gh",
          "api",
          `repos/${blocker.owner}/${blocker.repo}/issues/${blocker.number}`,
        ]);
        if (rRes.code !== 0) {
          throw new Error(
            `Failed to resolve database ID for blocker ${blocker.repo}#${blocker.number}: ${
              rRes.stderr || rRes.stdout
            }`,
          );
        }
        const rData = JSON.parse(rRes.stdout);
        blockerDbId = rData.id;
      }

      if (!blockerDbId) {
        throw new Error(
          `Could not resolve database ID for blocker ${blocker.repo}#${blocker.number}`,
        );
      }

      const addDepRes = await deps.runCmd([
        "gh",
        "api",
        "-X",
        "POST",
        `repos/${repoInfo.full}/issues/${childNumber}/dependencies/blocked_by`,
        "-F",
        `issue_id=${blockerDbId}`,
      ]);

      if (addDepRes.code !== 0) {
        throw new Error(
          `Failed to register blocked_by dependency on ${blocker.repo}#${blocker.number}: ${
            addDepRes.stderr || addDepRes.stdout
          }`,
        );
      }
    }
  }

  // 5. Re-read issue to verify attributes
  const readRes = await deps.runCmd(["gh", "api", `repos/${repoInfo.full}/issues/${childNumber}`]);
  if (readRes.code !== 0) {
    throw new Error(
      `Failed to re-read created issue for verification: ${readRes.stderr || readRes.stdout}`,
    );
  }

  const actual: IssueData = JSON.parse(readRes.stdout);

  // If parent requested, also query parent in GraphQL to be 100% thorough if REST parent field is missing
  if (parentRef && !actual.parent && !actual.parent_issue_url) {
    const parentCheckQuery = `
      query CheckParent {
        repository(owner: "${repoInfo.owner}", name: "${repoInfo.name}") {
          issue(number: ${childNumber}) {
            parent {
              number
              repository {
                name
                owner { login }
              }
            }
          }
        }
      }
    `;
    const pCheckRes = await deps.runCmd([
      "gh",
      "api",
      "graphql",
      "-f",
      `query=${parentCheckQuery}`,
    ]);
    if (pCheckRes.code === 0) {
      const pData = JSON.parse(pCheckRes.stdout);
      const parentObj = pData?.data?.repository?.issue?.parent;
      if (parentObj?.number) {
        actual.parent = parentObj;
      }
    }
  }

  // If blockedBy requested, fetch dependencies list
  if (options.blockedBy && options.blockedBy.length > 0) {
    const depReadRes = await deps.runCmd([
      "gh",
      "api",
      `repos/${repoInfo.full}/issues/${childNumber}/dependencies/blocked_by`,
    ]);
    if (depReadRes.code === 0) {
      try {
        actual.blocked_by = JSON.parse(depReadRes.stdout);
      } catch {
        // ignore
      }
    }
  }

  const verification = verifyIssueAttributes(actual, options);
  if (!verification.ok) {
    throw new Error(
      `Issue verification failed for #${childNumber}:\n` +
        verification.errors.map((e) => `  - ${e}`).join("\n"),
    );
  }

  return `${repoInfo.name}#${childNumber} "${options.title}"`;
}

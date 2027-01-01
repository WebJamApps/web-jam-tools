#!/usr/bin/env -S deno run --allow-read --allow-run --allow-env
/**
 * scripts/edit-issue.ts — web-jam-tools#685
 *
 * Guarded CLI over `gh issue edit`. hooks/block-raw-gh-write.sh denies the
 * raw form on both agent surfaces; this is the only route to it.
 *
 * Every `gh issue edit` flag (`--add-label`, `--remove-label`, `--body`,
 * `--milestone`, ...) passes through verbatim after `--repo`/`--issue`/
 * `--dry-run` are pulled out — this CLI does not re-invent that flag surface.
 * The empty-body and credential-literal guards bind all four verbs (§4 of
 * the design document): every remaining argument value is scanned for a
 * credential-shaped literal, and a `--body`/`--body-file` value specifically
 * is also checked for emptiness.
 *
 * `--author "<tool — model>"` is consumed here and never passed to gh
 * (web-jam-tools#1205). When the edit replaces the body it is required,
 * roster-checked, and the new body ends with one `🤖 Authored by` footer
 * naming the editing model in place of any earlier one.
 *
 * `--priority`, `--type`, `--parent`, `--replace-parent`, and `--remove-parent` are
 * consumed here too: they use the issue-creation library's native-field
 * mutations, check live parent state where needed, and read each value back
 * before reporting success.
 */
import { checkAuthorOnRoster, withFooter } from "../hooks/lib/authored_by_footer.ts";
import { checkDesignBody } from "../src/shared/design_body.ts";
import {
  addSubIssueMutation,
  issueTypeMutation,
  isValidIssueNodeId,
  normalizeRepo,
  type ParsedIssueRef,
  parseIssueRef,
  PRIORITY_MAP,
  priorityMutation,
  removeSubIssueMutation,
  VALID_ISSUE_TYPES,
} from "../src/create-issue/lib.ts";
import {
  resolveSigningAuthor,
  type RunningModelOptions,
} from "../src/shared/codex_running_model.ts";
import { verifyReadBack } from "../src/shared/github_readback.ts";
import {
  checkPriorityChain,
  nativePriority,
  type ParentIssueInfo,
  parseParentIssueUrl,
  type PriorityChange,
  readPriorityFacts,
} from "../src/shared/priority_chain.ts";
import { urgentEpicLimit } from "../src/shared/priority_settings.ts";
import { checkIssueCitations, checkNoCredentialLiteral, checkNotEmpty } from "./gh-write/guard.ts";
import { type RunCmd, runWithRetry } from "./gh-write/gh_runner.ts";
import { resolveStepAfterMergeLabelFlags } from "../hooks/lib/check_model_label_on_issue_create.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { datedRunbookMessage, newDatedRunbookNames } from "../src/shared/dated_runbook_names.ts";
import { checkIssueTestCommands, testCommandsChecked } from "../src/shared/test_commands.ts";

export interface Options {
  repo?: string;
  issue?: number;
  dryRun: boolean;
  author?: string;
  priority?: string;
  priorityError?: string;
  type?: string;
  typeError?: string;
  parent?: string;
  parentError?: string;
  replaceParent: boolean;
  replaceParentError?: string;
  removeParent: boolean;
  removeParentError?: string;
  rest: string[];
}

function consumeFlagValue(
  args: string[],
  index: number,
  flag: string,
): { matched: boolean; value?: string; nextIndex: number } {
  const arg = args[index];
  if (arg === flag) return { matched: true, value: args[index + 1] ?? "", nextIndex: index + 1 };
  if (arg.startsWith(`${flag}=`)) {
    return { matched: true, value: arg.slice(flag.length + 1), nextIndex: index };
  }
  return { matched: false, nextIndex: index };
}

export function parseArgs(args: string[]): Options {
  const opts: Options = { dryRun: false, replaceParent: false, removeParent: false, rest: [] };
  const bodyValues = new Set(
    findBodyFlags(args).filter((flag) => flag.span === 2)
      .map((flag) => flag.index + 1),
  );
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--repo") opts.repo = args[++i];
    else if (arg === "--issue") opts.issue = Number(args[++i]);
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (!bodyValues.has(i) && (arg === "--priority" || arg.startsWith("--priority="))) {
      const parsed = consumeFlagValue(args, i, "--priority");
      i = parsed.nextIndex;
      if (opts.priority !== undefined) opts.priorityError = "--priority is given more than once.";
      else opts.priority = parsed.value;
    } else if (!bodyValues.has(i) && (arg === "--type" || arg.startsWith("--type="))) {
      const parsed = consumeFlagValue(args, i, "--type");
      i = parsed.nextIndex;
      if (opts.type !== undefined) opts.typeError = "--type is given more than once.";
      else opts.type = parsed.value;
    } else if (!bodyValues.has(i) && (arg === "--parent" || arg.startsWith("--parent="))) {
      const parsed = consumeFlagValue(args, i, "--parent");
      i = parsed.nextIndex;
      if (opts.parent !== undefined) opts.parentError = "--parent is given more than once.";
      else opts.parent = parsed.value;
    } else if (
      !bodyValues.has(i) && (arg === "--replace-parent" || arg.startsWith("--replace-parent="))
    ) {
      if (arg.startsWith("--replace-parent=")) {
        opts.replaceParentError = "--replace-parent takes no value.";
      } else if (opts.replaceParent) {
        opts.replaceParentError = "--replace-parent is given more than once.";
      } else {
        opts.replaceParent = true;
      }
    } else if (
      !bodyValues.has(i) && (arg === "--remove-parent" || arg.startsWith("--remove-parent="))
    ) {
      if (arg.startsWith("--remove-parent=")) {
        opts.removeParentError = "--remove-parent takes no value.";
      } else if (opts.removeParent) {
        opts.removeParentError = "--remove-parent is given more than once.";
      } else {
        opts.removeParent = true;
      }
    } else if (arg === "--author") opts.author = args[++i] ?? "";
    else if (arg.startsWith("--author=")) opts.author = arg.slice("--author=".length);
    else opts.rest.push(arg);
  }
  return opts;
}

export interface BodyFlag {
  kind: "text" | "file";
  /** Position of the flag in the argument list. */
  index: number;
  /** How many arguments the flag and its value take up (1 or 2). */
  span: number;
  /** The body text or the file path; undefined when the flag is last with no value. */
  value: string | undefined;
}

/**
 * Every body-replacing flag in `rest`, in every form `gh issue edit` accepts:
 * `--body <t>`, `--body=<t>`, `-b <t>`, `-b=<t>`, `-b<t>`, and the same five
 * for `--body-file` / `-F`. A value that follows a spaced flag is skipped, so
 * a body whose text is itself `-b` is not read as a second flag.
 */
export function findBodyFlags(rest: string[]): BodyFlag[] {
  const found: BodyFlag[] = [];
  const attached = (arg: string, short: string) =>
    arg.startsWith(`${short}=`) ? arg.slice(short.length + 1) : arg.slice(short.length);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--body" || arg === "-b") {
      found.push({ kind: "text", index: i, span: 2, value: rest[i + 1] });
      i++;
    } else if (arg === "--body-file" || arg === "-F") {
      found.push({ kind: "file", index: i, span: 2, value: rest[i + 1] });
      i++;
    } else if (arg.startsWith("--body=")) {
      found.push({ kind: "text", index: i, span: 1, value: arg.slice("--body=".length) });
    } else if (arg.startsWith("--body-file=")) {
      found.push({ kind: "file", index: i, span: 1, value: arg.slice("--body-file=".length) });
    } else if (arg.startsWith("-b") && !arg.startsWith("--")) {
      found.push({ kind: "text", index: i, span: 1, value: attached(arg, "-b") });
    } else if (arg.startsWith("-F") && !arg.startsWith("--")) {
      found.push({ kind: "file", index: i, span: 1, value: attached(arg, "-F") });
    }
  }
  return found;
}

export interface Deps {
  urgentEpicLimit?: () => number;
  signing?: RunningModelOptions;
  readFileText: (path: string) => Promise<string>;
  runCmd: RunCmd;
  sleep?: (ms: number) => Promise<void>;
  /** Overrides the roster probe script path (tests only). */
  probeScriptPath?: string;
}

const USAGE =
  "usage: edit-issue --repo <owner/repo> --issue <n> [--priority Urgent|High|Medium|Low] [--type Task|Bug|Feature|Epic] [--parent <n|owner/repo#n> [--replace-parent] | --remove-parent] [--author <tool — model>] [gh issue edit flags...] [--dry-run]\n  Outside Codex, --author is required whenever the body is replaced (--body, -b, --body-file or -F, in any form). Codex looks up the running model.";

type CmdCall = (cmd: string[]) => ReturnType<typeof runWithRetry>;

/** Resolve an issue's GraphQL node ID via REST and enforce the shared ID check. */
async function resolveIssueNodeId(
  call: CmdCall,
  repoFull: string,
  issueNum: number,
): Promise<string> {
  const node = await call([
    "gh",
    "api",
    `repos/${repoFull}/issues/${issueNum}`,
    "--jq",
    ".node_id",
  ]);
  const nodeId = node.stdout.trim();
  if (node.code !== 0 || !isValidIssueNodeId(nodeId)) {
    throw new Error("could not resolve the issue node ID");
  }
  return nodeId;
}

/** Execute a GraphQL query/mutation and verify exit code, JSON response, and requested data key. */
async function runGraphql(
  call: CmdCall,
  query: string,
  dataKey: string,
  label: string,
): Promise<Record<string, unknown>> {
  const res = await call(["gh", "api", "graphql", "-f", `query=${query}`]);
  if (res.code !== 0) throw new Error(`${label} call failed`);
  const parsed = JSON.parse(res.stdout);
  if (parsed?.errors?.length || !parsed?.data?.[dataKey]) {
    throw new Error(`${label} call did not confirm success`);
  }
  return parsed.data as Record<string, unknown>;
}

/** Set the native Priority field and refuse success until REST confirms the requested level. */
async function setPriority(opts: Options, deps: Deps): Promise<void> {
  const target = `${opts.repo}#${opts.issue}`;
  const context = `Priority ${opts.priority} for ${target}`;
  const endpoint = `repos/${opts.repo}/issues/${opts.issue}`;
  const call: CmdCall = (cmd) => runWithRetry(deps.runCmd, cmd, { sleep: deps.sleep });
  try {
    const nodeId = await resolveIssueNodeId(call, opts.repo!, opts.issue!);
    const spec = PRIORITY_MAP[opts.priority!.toLowerCase()];
    await runGraphql(
      call,
      priorityMutation(nodeId, spec.node_id),
      "updateIssueFieldValue",
      "field",
    );
  } catch (error) {
    throw new Error(
      `Failed to set ${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const { value: actual } = await verifyReadBack({
    read: async () => {
      const read = await call(["gh", "api", endpoint, "--jq", ".issue_field_values"]);
      if (read.code !== 0) throw new Error("read-back failed");
      return nativePriority(JSON.parse(read.stdout)) ?? "none";
    },
    matches: (observed) => observed === opts.priority,
    unreadableMessage: `${context} is unverified: could not read back the native Priority.`,
    mismatchMessage: (observed, attempts) =>
      `${target}: Priority mismatch: expected "${opts.priority}", got "${observed}" after ${attempts} read-back attempts.`,
    sleep: deps.sleep,
  });
  console.log(`set ${target} Priority to ${actual}; read-back verified`);
}

/** Set the native issue type via `updateIssue` and refuse success until REST confirms it. */
async function setType(opts: Options, deps: Deps): Promise<void> {
  const target = `${opts.repo}#${opts.issue}`;
  const context = `Type ${opts.type} for ${target}`;
  const endpoint = `repos/${opts.repo}/issues/${opts.issue}`;
  const call: CmdCall = (cmd) => runWithRetry(deps.runCmd, cmd, { sleep: deps.sleep });
  const [owner, repoName] = opts.repo!.split("/");
  try {
    const nodeId = await resolveIssueNodeId(call, opts.repo!, opts.issue!);
    const typeQuery = `
      query GetIssueTypes {
        repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repoName)}) {
          issueTypes(first: 25) {
            nodes { id name }
          }
        }
      }
    `;
    const data = await runGraphql(call, typeQuery, "repository", "issue types");
    const repository = data.repository as {
      issueTypes?: { nodes?: Array<{ id?: string; name?: string }> };
    };
    const nodes = repository?.issueTypes?.nodes;
    const matched = Array.isArray(nodes)
      ? nodes.find((tn) => tn?.name === opts.type && typeof tn?.id === "string" && tn.id.length > 0)
      : undefined;
    if (!matched?.id) {
      throw new Error(`issue type "${opts.type}" is not available in ${opts.repo}`);
    }
    await runGraphql(call, issueTypeMutation(nodeId, matched.id), "updateIssue", "type");
  } catch (error) {
    throw new Error(
      `Failed to set ${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const { value: actual } = await verifyReadBack({
    read: async () => {
      const read = await call(["gh", "api", endpoint, "--jq", ".type"]);
      if (read.code !== 0) throw new Error("read-back failed");
      const parsedType = JSON.parse(read.stdout);
      if (parsedType !== null && (typeof parsedType !== "object" || Array.isArray(parsedType))) {
        throw new Error("unexpected type payload");
      }
      const name = parsedType?.name;
      if (name !== undefined && name !== null && typeof name !== "string") {
        throw new Error("unexpected type name");
      }
      return name ?? "none";
    },
    matches: (observed) => observed === opts.type,
    unreadableMessage: `${context} is unverified: could not read back the native Type.`,
    mismatchMessage: (observed, attempts) =>
      `${target}: Type mismatch: expected "${opts.type}", got "${observed}" after ${attempts} read-back attempts.`,
    sleep: deps.sleep,
  });
  console.log(`set ${target} Type to ${actual}; read-back verified`);
}

/** Resolve an issue's GraphQL node ID and live `parent_issue_url` on one REST fetch. */
async function resolveIssueNodeAndParent(
  call: CmdCall,
  repoFull: string,
  issueNum: number,
  expected: string | null,
): Promise<{ nodeId: string; parent: ParentIssueInfo | null }> {
  const res = await call([
    "gh",
    "api",
    `repos/${repoFull}/issues/${issueNum}`,
    "--jq",
    "{node_id, parent_issue_url}",
  ]);
  if (res.code !== 0) {
    throw new Error("could not read the issue node ID and parent");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new Error("malformed issue REST payload");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("malformed issue REST payload");
  }
  const record = parsed as Record<string, unknown>;
  const nodeId = typeof record.node_id === "string" ? record.node_id.trim() : "";
  if (!isValidIssueNodeId(nodeId) || !("parent_issue_url" in record)) {
    throw new Error("could not resolve the issue node ID and parent");
  }
  const parent = parseParentIssueUrl(record.parent_issue_url);
  if (parent?.display.toLowerCase() !== expected?.toLowerCase()) {
    throw new Error(`parent changed since validation to ${parent?.display ?? "none"}`);
  }
  return { nodeId, parent };
}

/** Read `.parent_issue_url` once as JSON and parse it, throwing on non-zero exit or invalid payload. */
async function readParentOnce(call: CmdCall, endpoint: string): Promise<ParentIssueInfo | null> {
  const read = await call(["gh", "api", endpoint, "--jq", ".parent_issue_url | tojson"]);
  if (read.code !== 0) throw new Error("read-back failed");
  return parseParentIssueUrl(JSON.parse(read.stdout) as unknown);
}

/** Link `opts.issue` under `parentRef` via `addSubIssue` and refuse success until REST confirms it. */
async function setParent(
  opts: Options,
  parentRef: ParsedIssueRef,
  deps: Deps,
  expected: string | null,
): Promise<void> {
  const target = `${opts.repo}#${opts.issue}`;
  const parentFull = `${parentRef.owner}/${parentRef.repo}`;
  const parentDisplay = `${parentFull}#${parentRef.number}`;
  const context = `Parent ${parentDisplay} for ${target}`;
  const endpoint = `repos/${opts.repo}/issues/${opts.issue}`;
  const call: CmdCall = (cmd) => runWithRetry(deps.runCmd, cmd, { sleep: deps.sleep });

  let childNodeId: string;
  let existingParent: ParentIssueInfo | null;
  try {
    ({ nodeId: childNodeId, parent: existingParent } = await resolveIssueNodeAndParent(
      call,
      opts.repo!,
      opts.issue!,
      expected,
    ));
  } catch (error) {
    throw new Error(
      `Failed to set ${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (existingParent !== null) {
    const sameParent = existingParent.repo.toLowerCase() === parentFull.toLowerCase() &&
      existingParent.number === parentRef.number;
    if (sameParent) {
      console.log(`${target}: Parent is already linked to ${parentDisplay}; no change`);
      return;
    }
    if (!opts.replaceParent) {
      throw new Error(
        `refusing to edit: ${target} already has parent ${existingParent.display}; pass --replace-parent to move it to ${parentDisplay}.`,
      );
    }
  }

  const useReplaceParent = existingParent !== null && opts.replaceParent;
  try {
    const parentNodeId = await resolveIssueNodeId(call, parentFull, parentRef.number);
    await runGraphql(
      call,
      addSubIssueMutation(parentNodeId, childNodeId, useReplaceParent),
      "addSubIssue",
      "sub-issue",
    );
  } catch (error) {
    throw new Error(
      `Failed to set ${context}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  await verifyReadBack({
    read: () => readParentOnce(call, endpoint),
    matches: (observed) =>
      observed !== null &&
      observed.repo.toLowerCase() === parentFull.toLowerCase() &&
      observed.number === parentRef.number,
    unreadableMessage: `${context} is unverified: could not read back the native Parent.`,
    mismatchMessage: (observed, attempts) =>
      observed === null
        ? `${target}: Parent mismatch: expected ${parentDisplay}, got none after ${attempts} read-back attempts.`
        : `${target}: Parent mismatch: expected ${parentDisplay}, got ${observed.display} after ${attempts} read-back attempts.`,
    sleep: deps.sleep,
  });
  if (existingParent !== null) {
    console.log(
      `replaced ${target} Parent from ${existingParent.display} to ${parentDisplay}; read-back verified`,
    );
  } else {
    console.log(`set ${target} Parent to ${parentDisplay}; read-back verified`);
  }
}

/** Detach `opts.issue` from its current parent via `removeSubIssue` and verify read-back `null`. */
async function removeParent(opts: Options, deps: Deps, expected: string | null): Promise<void> {
  const target = `${opts.repo}#${opts.issue}`;
  const context = `Parent removal for ${target}`;
  const endpoint = `repos/${opts.repo}/issues/${opts.issue}`;
  const call: CmdCall = (cmd) => runWithRetry(deps.runCmd, cmd, { sleep: deps.sleep });

  let childNodeId: string;
  let existingParent: ParentIssueInfo | null;
  try {
    ({ nodeId: childNodeId, parent: existingParent } = await resolveIssueNodeAndParent(
      call,
      opts.repo!,
      opts.issue!,
      expected,
    ));
  } catch (error) {
    throw new Error(
      `Failed to remove Parent for ${target}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (existingParent === null) {
    console.log(`${target}: issue has no parent; no change`);
    return;
  }

  try {
    const parentNodeId = await resolveIssueNodeId(
      call,
      existingParent.repo,
      existingParent.number,
    );
    await runGraphql(
      call,
      removeSubIssueMutation(parentNodeId, childNodeId),
      "removeSubIssue",
      "sub-issue removal",
    );
  } catch (error) {
    throw new Error(
      `Failed to remove Parent for ${target}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  await verifyReadBack({
    read: () => readParentOnce(call, endpoint),
    matches: (observed) => observed === null,
    unreadableMessage: `${context} is unverified: could not read back the native Parent.`,
    mismatchMessage: (observed, attempts) =>
      `${target}: Parent removal mismatch: expected none, still linked to ${
        observed?.display ?? "unknown"
      } after ${attempts} read-back attempts.`,
    sleep: deps.sleep,
  });
  console.log(`removed ${target} Parent ${existingParent.display}; read-back verified`);
}

function validateAndParseParent(parent: string, targetRepoFull?: string, targetIssue?: number): {
  ok: true;
  ref: ParsedIssueRef;
} | {
  ok: false;
  error: string;
} {
  let ref: ParsedIssueRef;
  try {
    const defaultRepo = targetRepoFull && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetRepoFull)
      ? normalizeRepo(targetRepoFull)
      : { owner: "WebJamApps", name: "web-jam-tools" };
    ref = parseIssueRef(parent, defaultRepo);
  } catch {
    return {
      ok: false,
      error: "refusing to edit: --parent requires a positive issue number or repo#n reference.",
    };
  }
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) {
    return {
      ok: false,
      error: "refusing to edit: --parent requires a positive issue number or repo#n reference.",
    };
  }
  if (
    targetRepoFull &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetRepoFull) &&
    Number.isSafeInteger(targetIssue) &&
    (targetIssue ?? 0) > 0
  ) {
    const targetRepo = normalizeRepo(targetRepoFull);
    if (
      ref.owner.toLowerCase() === targetRepo.owner.toLowerCase() &&
      ref.repo.toLowerCase() === targetRepo.name.toLowerCase() &&
      ref.number === targetIssue
    ) {
      return {
        ok: false,
        error: `refusing to edit: issue ${targetRepoFull}#${targetIssue} cannot be its own parent.`,
      };
    }
  }
  return { ok: true, ref };
}

/** Edit flags that take a value, so the value is never read as a flag. */
const EDIT_VALUE_FLAGS = new Set([
  "--title",
  "-t",
  "--add-label",
  "--remove-label",
  "--body",
  "-b",
  "--body-file",
  "-F",
  "--milestone",
  "-m",
  "--add-assignee",
  "--remove-assignee",
  "--add-project",
  "--remove-project",
]);

/** Each edit flag in `rest` with its value, in order. A flag in EDIT_VALUE_FLAGS consumes the next
 * argument, so a value is never read as a flag. `-t` also takes its value attached, as `-tValue`
 * or `-t=Value`, the way GitHub CLI's flag parser reads it. */
function editFlags(rest: string[]): Array<{ flag: string; value: string; args: string[] }> {
  const out: Array<{ flag: string; value: string; args: string[] }> = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("-t") && arg.length > 2) {
      out.push({ flag: "-t", value: arg.slice(2).replace(/^=/, ""), args: [arg] });
      continue;
    }
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (!EDIT_VALUE_FLAGS.has(flag)) {
      out.push({ flag: arg, value: "", args: [arg] });
      continue;
    }
    if (eq !== -1) out.push({ flag, value: arg.slice(eq + 1), args: [arg] });
    else {
      const value = rest[i + 1];
      out.push({ flag, value: value ?? "", args: value === undefined ? [arg] : [arg, value] });
      i++;
    }
  }
  return out;
}

const isLabelFlag = (flag: string) => flag === "--add-label" || flag === "--remove-label";

/** The label flags in `rest`, apart from every other argument, each keeping its order. */
export function splitLabelArgs(rest: string[]): { labelArgs: string[]; otherArgs: string[] } {
  const labelArgs: string[] = [];
  const otherArgs: string[] = [];
  for (const { flag, args } of editFlags(rest)) {
    (isLabelFlag(flag) ? labelArgs : otherArgs).push(...args);
  }
  return { labelArgs, otherArgs };
}

/** The label names in one `--add-label` / `--remove-label` value, read the way GitHub CLI reads
 * it: as a single CSV record (pflag's string slice, Go's encoding/csv). Commas separate names, a
 * field wrapped in double quotes may hold commas, and `""` inside one is a literal quote. Throws
 * on a value GitHub CLI refuses: an unterminated quote, a quote inside an unquoted field, or text
 * after a closing quote. */
export function csvLabelNames(value: string): string[] {
  const bad = (why: string) => new Error(`label value ${JSON.stringify(value)} ${why}`);
  const fields: string[] = [];
  let i = 0;
  while (true) {
    let field = "";
    if (value[i] === '"') {
      for (i++;; i++) {
        if (i >= value.length) throw bad("has an unterminated quote");
        if (value[i] !== '"') field += value[i];
        else if (value[i + 1] === '"') field += value[i++];
        else break;
      }
      i++;
      if (i < value.length && value[i] !== "," && value[i] !== "\n") {
        throw bad("has text after a closing quote");
      }
    } else {
      for (; i < value.length && value[i] !== "," && value[i] !== "\n"; i++) {
        if (value[i] === '"') throw bad("has a quote inside an unquoted name");
        field += value[i];
      }
    }
    fields.push(field.trim());
    // GitHub CLI reads only the first CSV record, so a line break ends the value.
    if (i >= value.length || value[i] === "\n") break;
    i++;
  }
  return fields.filter(Boolean);
}

/** The title and labels the issue has once the edit flags in `rest` apply to `current`, and each
 * label the same call both adds and removes. GitHub CLI sends label additions and removals at the
 * same time, so the labels are the current ones plus every addition, less every removal, whatever
 * the flag order; a label both added and removed has no known end state. */
export function editedTitleAndLabels(
  rest: string[],
  current: { title: string; labels: string[] },
): { title: string; labels: string[]; addedAndRemoved: string[] } {
  let title = current.title;
  const added: string[] = [];
  const removed = new Set<string>();
  for (const { flag, value } of editFlags(rest)) {
    if (flag === "--title" || flag === "-t") title = value;
    else if (flag === "--add-label") added.push(...csvLabelNames(value));
    else if (flag === "--remove-label") {
      for (const n of csvLabelNames(value)) removed.add(n.toLowerCase());
    }
  }
  const labels: string[] = [];
  for (const name of [...current.labels, ...added]) {
    const key = name.toLowerCase();
    if (!removed.has(key) && !labels.some((l) => l.toLowerCase() === key)) labels.push(name);
  }
  const addedAndRemoved = [...new Set(added.filter((n) => removed.has(n.toLowerCase())))];
  return { title, labels, addedAndRemoved };
}

/** "Test commands an issue names" (web-jam-tools#2001): a replacement body may add only test
 * commands the issue's repository provides on dev. Commands the current body already holds pass,
 * and an Epic or an issue labeled only `Josh` is not checked. The title, type and labels it
 * checks against are the ones the issue has after this edit. Throws the refusal. Resolves true
 * when the body goes unchecked under labels or a type this same call sets: those must then be in
 * place before the body is written. */
async function checkEditedTestCommands(
  opts: Options,
  bodyText: string,
  current: { body: string; title?: unknown; labels?: unknown },
  deps: Deps,
): Promise<boolean> {
  const currentLabels = Array.isArray(current.labels)
    ? current.labels.map((l) => typeof l?.name === "string" ? l.name : "").filter(Boolean)
    : [];
  const currentTitle = typeof current.title === "string" ? current.title : "";
  const edited = editedTitleAndLabels(opts.rest, { title: currentTitle, labels: currentLabels });
  if (edited.addedAndRemoved.length) {
    throw new Error(
      `this call both adds and removes the label ${
        edited.addedAndRemoved.join(", ")
      }. GitHub CLI applies label additions and removals at the same time, so the labels the issue ends with cannot be known when the body is checked. Change that label in a separate call.`,
    );
  }
  // GitHub CLI matches label names case-insensitively, so `sol` adds the `Sol` label.
  const modelLabels = loadModelLabels();
  const canonical = (name: string) =>
    [...modelLabels].find((m) => m.toLowerCase() === name.toLowerCase()) ?? name;
  const { hasModelLabel, hasJoshLabel } = resolveStepAfterMergeLabelFlags({
    labels: edited.labels.map(canonical),
    modelLabels,
  });
  if (!testCommandsChecked({ isEpic: opts.type === "Epic", hasModelLabel, hasJoshLabel })) {
    return opts.type !== undefined || splitLabelArgs(opts.rest).labelArgs.length > 0;
  }
  const title = edited.title || `issue ${opts.issue} in ${opts.repo}`;
  const refusal = await checkIssueTestCommands({
    repo: opts.repo!,
    title,
    body: bodyText,
    previousBody: current.body,
    runGh: (args) => runWithRetry(deps.runCmd, ["gh", ...args], { sleep: deps.sleep }),
  });
  if (!refusal) return false;
  // A --type in this call sets the type the issue ends with; without one, only a refusal needs
  // the current native type, since an Epic is not checked.
  if (opts.type !== undefined) throw new Error(refusal);
  const type = await runWithRetry(deps.runCmd, [
    "gh",
    "api",
    `repos/${opts.repo}/issues/${opts.issue}`,
    "--jq",
    '.type.name // ""',
  ], { sleep: deps.sleep });
  if (type.code === 0 && type.stdout.trim() === "Epic") return false;
  throw new Error(refusal);
}

export async function run(args: string[], deps: Deps): Promise<number> {
  const opts = parseArgs(args);
  if (opts.priorityError) {
    console.error(`refusing to edit: ${opts.priorityError}`);
    return 1;
  }
  if (opts.typeError) {
    console.error(`refusing to edit: ${opts.typeError}`);
    return 1;
  }
  if (opts.parentError) {
    console.error(`refusing to edit: ${opts.parentError}`);
    return 1;
  }
  if (opts.replaceParentError) {
    console.error(`refusing to edit: ${opts.replaceParentError}`);
    return 1;
  }
  if (opts.removeParentError) {
    console.error(`refusing to edit: ${opts.removeParentError}`);
    return 1;
  }
  if (opts.removeParent && (opts.parent !== undefined || opts.replaceParent)) {
    console.error(
      "refusing to edit: --remove-parent cannot be combined with --parent or --replace-parent.",
    );
    return 1;
  }
  if (opts.replaceParent && opts.parent === undefined) {
    console.error("refusing to edit: --replace-parent requires --parent.");
    return 1;
  }
  if (
    opts.priority !== undefined &&
    !Object.values(PRIORITY_MAP).some((level) => level.name === opts.priority)
  ) {
    console.error(
      "refusing to edit: --priority requires Urgent, High, Medium or Low (case-sensitive).",
    );
    return 1;
  }
  if (
    opts.type !== undefined &&
    !(VALID_ISSUE_TYPES as readonly string[]).includes(opts.type)
  ) {
    console.error(
      "refusing to edit: --type requires Task, Bug, Feature or Epic (case-sensitive).",
    );
    return 1;
  }
  let parentRef: ParsedIssueRef | undefined;
  if (opts.parent !== undefined) {
    const validated = validateAndParseParent(opts.parent, opts.repo, opts.issue);
    if (!validated.ok) {
      console.error(validated.error);
      return 1;
    }
    parentRef = validated.ref;
  }
  if (
    (opts.priority !== undefined || opts.type !== undefined || opts.parent !== undefined ||
      opts.removeParent) &&
    (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo ?? "") ||
      !Number.isSafeInteger(opts.issue) || (opts.issue ?? 0) <= 0)
  ) {
    console.error(
      "refusing to edit native fields: give an owner/repo and a positive integer issue number.",
    );
    return 1;
  }
  if (
    !opts.repo || !opts.issue ||
    (opts.rest.length === 0 && opts.priority === undefined && opts.type === undefined &&
      opts.parent === undefined && !opts.removeParent)
  ) {
    console.error(USAGE);
    return 1;
  }

  const bodyFlags = findBodyFlags(opts.rest);
  if (bodyFlags.length > 1) {
    console.error(
      "refusing to edit: the body is given more than once (--body / -b / --body-file / -F); give it exactly once.",
    );
    return 1;
  }
  const bodyFlag = bodyFlags[0];
  let bodyText: string | undefined;
  if (bodyFlag !== undefined) {
    if (bodyFlag.value === undefined) {
      console.error(`refusing to edit: ${opts.rest[bodyFlag.index]} is given with no value.`);
      return 1;
    }
    bodyText = bodyFlag.kind === "file" ? await deps.readFileText(bodyFlag.value) : bodyFlag.value;
  }
  if (bodyText !== undefined && bodyFlag !== undefined) {
    const notEmpty = checkNotEmpty(bodyText);
    if (!notEmpty.ok) {
      console.error(notEmpty.error);
      return 1;
    }
    const citations = checkIssueCitations(bodyText);
    if (!citations.ok) {
      console.error(citations.error);
      return 1;
    }
    // Authored-by footer (web-jam-tools#1205): the replacement body names the editing model.
    try {
      opts.author = await resolveSigningAuthor(opts.author, deps.signing);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
    const authorCheck = await checkAuthorOnRoster(opts.author, deps.runCmd, deps.probeScriptPath);
    if (!authorCheck.ok) {
      console.error(`refusing to edit: ${authorCheck.message}`);
      return 1;
    }
    bodyText = withFooter(bodyText, opts.author!);
    // Whatever form the body arrived in, gh receives it as `--body <text>`.
    opts.rest.splice(bodyFlag.index, bodyFlag.span, "--body", bodyText);
  }

  const credResult = checkNoCredentialLiteral(opts.rest.join(" "));
  if (!credResult.ok) {
    console.error(credResult.error);
    return 1;
  }

  // Set when the body goes unchecked under labels or a type this call sets: those go first.
  let exemptionFirst = false;
  if (bodyText !== undefined) {
    try {
      const current = await runWithRetry(deps.runCmd, [
        "gh",
        "issue",
        "view",
        String(opts.issue),
        "--repo",
        opts.repo,
        "--json",
        "body,labels,title",
      ], { sleep: deps.sleep });
      if (current.code !== 0) throw new Error("could not read the current issue body");
      const parsed = JSON.parse(current.stdout);
      if (typeof parsed?.body !== "string") {
        throw new Error("could not read the current issue body");
      }
      const datedNames = newDatedRunbookNames(bodyText, parsed.body);
      if (datedNames.length) {
        throw new Error(datedRunbookMessage(`issue ${opts.repo}#${opts.issue}`, datedNames));
      }
      await checkDesignBody(bodyText, parsed.body);
      exemptionFirst = await checkEditedTestCommands(opts, bodyText, parsed, deps);
    } catch (error) {
      console.error(`refusing to edit: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  const id = `${opts.repo}#${opts.issue}`;
  const request: PriorityChange = { id };
  if (opts.priority) request.priority = opts.priority;
  if (opts.type) request.type = opts.type;
  if (opts.removeParent) request.parent = null;
  if (parentRef) request.parent = `${parentRef.owner}/${parentRef.repo}#${parentRef.number}`;
  const call: CmdCall = (cmd) => runWithRetry(deps.runCmd, cmd, { sleep: deps.sleep });
  const confirmed: string[] = [];
  const steps: { description: string; write: () => Promise<void>; change?: PriorityChange }[] = [];
  const addEdit = (args: string[], change?: PriorityChange) => {
    if (!args.length) return;
    const cmd = ["gh", "issue", "edit", String(opts.issue), "--repo", opts.repo!, ...args];
    steps.push({
      description: change ? `edit labels on ${id}` : `edit issue ${id}`,
      change,
      write: async () => {
        if (opts.dryRun) return console.log(`dry run: would edit issue via: ${cmd.join(" ")}`);
        const result = await call(cmd);
        if (result.code !== 0) {
          throw new Error(
            `gh issue edit failed after ${result.attempts} attempt(s): ${result.stderr}`,
          );
        }
        if (!change) console.log(`edited ${id} via gh issue edit`);
      },
    });
  };
  try {
    const { labelArgs, otherArgs } = splitLabelArgs(opts.rest);
    const checkLabels = editFlags(labelArgs).some(({ value }) =>
      csvLabelNames(value).some((l) => ["blocked", "needs design"].includes(l.toLowerCase()))
    );
    const guard = checkLabels || opts.type || opts.priority || parentRef || opts.removeParent;
    const readPlan = async () => {
      const facts = await readPriorityFacts(call, [request]);
      const target = facts[0];
      if (checkLabels) {
        const { labels, addedAndRemoved } = editedTitleAndLabels(labelArgs, {
          title: "",
          labels: target.labels,
        });
        if (addedAndRemoved.length) {
          throw new Error(`Ambiguous label edit on ${id}: ${addedAndRemoved}`);
        }
        request.labels = labels;
      }
      if (request.parent) {
        request.parent = facts.find((i) =>
          i.id.toLowerCase() === request.parent!.toLowerCase()
        )!.id;
      }
      if (request.parent && target.parent) {
        if (request.parent.toLowerCase() === target.parent.toLowerCase()) {
          request.parent = target.parent;
        } else if (!opts.replaceParent) {
          throw new Error(
            `${id} already has parent ${target.parent}, pass --replace-parent to move it`,
          );
        }
      }
      const plan = checkPriorityChain(
        facts,
        [request],
        true,
        (deps.urgentEpicLimit ?? urgentEpicLimit)(),
      );
      if (plan.conflicts.length) throw new Error(plan.conflicts.join("\n"));
      return { facts, pending: plan.steps };
    };
    const plan = guard ? await readPlan() : undefined;
    if (exemptionFirst && opts.dryRun) {
      console.log("dry run: set the labels or type that exempt the body before writing it");
    }
    if (!checkLabels && exemptionFirst) addEdit(labelArgs);
    const rest = exemptionFirst || checkLabels ? otherArgs : opts.rest;
    if (!exemptionFirst) addEdit(rest);
    for (const change of plan?.pending ?? []) {
      if (change.labels) {
        addEdit(labelArgs, change);
        continue;
      }
      const [repo, number] = change.id.split("#");
      let description: string;
      let apply: () => Promise<void>;
      if (change.priority) {
        const update = { ...opts, repo, issue: Number(number), priority: change.priority };
        description = `set ${change.id} Priority to ${change.priority}`;
        apply = () => setPriority(update, deps);
      } else if (change.type) {
        description = `set ${id} Type to ${change.type}`;
        apply = () => setType(opts, deps);
      } else if (parentRef) {
        const ref = parentRef;
        description = `link ${id} under parent ${request.parent}`;
        apply = () => setParent(opts, ref, deps, plan!.facts[0].parent);
      } else {
        description = `detach ${id} from its parent`;
        apply = () => removeParent(opts, deps, plan!.facts[0].parent);
      }
      steps.push({
        description,
        change,
        write: opts.dryRun
          ? () => Promise.resolve(console.log(`dry run: would ${description} and read it back`))
          : apply,
      });
    }
    if (exemptionFirst) addEdit(rest);
    if (!steps.length) {
      const reason = opts.removeParent
        ? "issue has no parent"
        : request.parent
        ? `Parent is already linked to ${request.parent}`
        : "requested values already set";
      console.log(`${id}: ${reason}, no change`);
    }
    // A fresh plan must still authorize exactly the remaining writes. Limit the
    // staleness check to the target, the just-written issue, and remaining steps
    // so an unrelated concurrent edit elsewhere in the graph cannot abort the run.
    const refresh = async (justChangedId?: string) => {
      if (!plan || opts.dryRun) return;
      const fresh = await readPlan();
      const relevant = new Set<string>([
        plan.facts[0].id,
        ...plan.pending.map((p) => p.id),
        ...(justChangedId ? [justChangedId] : []),
      ]);
      for (const actual of fresh.facts) {
        if (!relevant.has(actual.id)) continue;
        const expected = plan.facts.find((i) => i.id === actual.id);
        if (
          expected && (actual.priority !== expected.priority || actual.open !== expected.open ||
            actual.type !== expected.type || actual.parent !== expected.parent ||
            checkLabels && actual.id === plan.facts[0].id &&
              JSON.stringify(actual.labels.map((l) => l.toLowerCase()).sort()) !==
                JSON.stringify(expected.labels.map((l) => l.toLowerCase()).sort()))
        ) {
          throw new Error(`Stale or unverified Priority facts for ${actual.id}`);
        }
      }
      if (JSON.stringify(fresh.pending) !== JSON.stringify(plan.pending)) {
        throw new Error(`Priority plan changed for ${id}, retry from fresh facts`);
      }
    };
    if (steps.length) await refresh();
    while (steps.length) {
      const step = steps[0];
      await step.write();
      if (step.change && plan) {
        const expected = plan.facts.find((i) => i.id === step.change!.id)!;
        Object.assign(expected, step.change);
        plan.pending.shift();
      }
      if (step.change || steps[1]?.change) await refresh(step.change?.id);
      if (step.change?.labels && !opts.dryRun) {
        console.log(`edited labels for ${id}, read-back verified`);
      }
      confirmed.push(step.description);
      steps.shift();
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`refusing to edit ${id}: ${message}`);
    if (steps.length) {
      console.error(
        `Confirmed: ${confirmed.join(", ") || "none"}. Failed or unverified: ${
          steps[0].description
        }. Untouched: ${steps.slice(1).map((s) => s.description).join(", ") || "none"}.`,
      );
    }
    return 1;
  }
}

async function realRunCmd(cmd: string[]) {
  const command = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    stdout: "piped",
    stderr: "piped",
  });
  const { code, stdout, stderr } = await command.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

if (import.meta.main) {
  const deps: Deps = { readFileText: (p) => Deno.readTextFile(p), runCmd: realRunCmd };
  Deno.exit(await run(Deno.args, deps));
}

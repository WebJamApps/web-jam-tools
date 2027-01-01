// migrate.ts — web-jam-tools#2396
//
// Resumable repository-label migration CLI implementing "Replacing the
// Hydrogen label" from publications/model-tier-order-1.32.0.md.
//
// Separates four distinct stages:
//   - preview:  read-only inventory of --from / --to labels and paginated open issues
//   - create:   create or align the canonical --to label without touching --from
//   - transfer: recheck each open issue live, guard active owners and mixed models,
//               apply a single guarded edit-issue call, and verify full-set readback
//   - retire:   rescan all open issues and delete --from only when zero remain,
//               then verify absence via readback
//
// Run: deno task fix-labels:migrate <preview|create|transfer|retire> [options]

import {
  type ActualLabel,
  allRepos,
  type CanonicalLabel,
  type CommandRunner,
  DEFAULT_SCHEMA_PATH,
  fetchActualLabels,
  findCanonicalLabel,
  loadSchema,
  resolveRepos,
  runGhCommand,
  type Schema,
} from "./diff.ts";
import { computeModelLabels } from "./diff.ts";
import { run as runEditIssue } from "../../scripts/edit-issue.ts";
import { type RunCmd, runWithRetry } from "../../scripts/gh-write/gh_runner.ts";
import { ReadBackError, verifyReadBack } from "../shared/github_readback.ts";

export type Subcommand = "preview" | "create" | "transfer" | "retire";

const SUBCOMMANDS: ReadonlySet<string> = new Set(["preview", "create", "transfer", "retire"]);
const DEFAULT_FROM_LABEL = "Hydrogen";
const DEFAULT_TO_LABEL = "Helium";
const MAX_PAGES = 200;
const MAX_CONVERGENCE_PASSES = 6;

export interface MigrateOptions {
  subcommand?: Subcommand;
  help: boolean;
  from: string;
  to: string;
  repos: string[];
  statePath?: string;
  coordinated: Set<string>;
  schemaPath: string;
  json: boolean;
}

export interface MigrateDeps {
  runner?: CommandRunner;
  sleep?: (ms: number) => Promise<void>;
  pageSize?: number;
  now?: () => Date;
  readTextFile?: (path: string) => Promise<string>;
  writeTextFile?: (path: string, content: string) => Promise<void>;
}

export interface LiveIssue {
  number: number;
  state: string;
  isPullRequest: boolean;
  labels: string[];
  assignees: string[];
  workflowStatus?: string;
}

export type IssueMigrationStatus =
  | "in-progress"
  | "verified"
  | "skipped-closed"
  | "skipped-pr"
  | "skipped-changed"
  | "held-active-owner"
  | "held-mixed-model"
  | "failed-write"
  | "failed-readback";

export interface IssueMigrationRecord {
  repo: string;
  number: number;
  status: IssueMigrationStatus;
  beforeLabels: string[];
  expectedLabels?: string[];
  observedLabels?: string[];
  reason?: string;
  updatedAt: string;
}

export interface MigrationState {
  version: 1;
  from: string;
  to: string;
  issues: Record<string, IssueMigrationRecord>;
  retiredRepos: Record<string, string>;
}

export interface RepoPreview {
  repo: string;
  fromPresent: boolean;
  toStatus: "missing" | "canonical" | "drift";
  openIssueCount: number;
  openIssues: Array<{
    number: number;
    labels: string[];
    activeOwners: string[];
    conflictingModelLabels: string[];
  }>;
  ignoredPrNumbers: number[];
  stateSummary?: Record<string, number>;
}

export interface RepoCreateResult {
  repo: string;
  status: "already-canonical" | "created" | "updated" | "failed";
  fromPresent: boolean;
  error?: string;
}

export interface RepoTransferResult {
  repo: string;
  status: "ok" | "blocked" | "failed";
  verified: number[];
  alreadyMigrated: number[];
  skippedClosed: number[];
  skippedPr: number[];
  skippedChanged: number[];
  heldActiveOwner: Array<{ number: number; owners: string[] }>;
  heldMixedModel: Array<{ number: number; conflicting: string[] }>;
  failed: Array<{ number: number; status: "failed-write" | "failed-readback"; error: string }>;
  remainingOpenCount: number;
  error?: string;
}

export interface RepoRetireResult {
  repo: string;
  status:
    | "retired"
    | "already-retired"
    | "blocked-open-issues"
    | "blocked-missing-target"
    | "blocked-unreconciled"
    | "failed";
  remainingOpenIssues: number[];
  error?: string;
}

export const USAGE = `Usage: deno task fix-labels:migrate <preview|create|transfer|retire> [options]

Subcommands:
  preview   Read-only inventory of --from / --to labels and paginated open issues
  create    Create or align the canonical --to label without touching --from
  transfer  Resumably replace --from with --to on open issues via guarded edit-issue + readback
  retire    Rescan all open issues and delete --from only when zero remain, then verify absence

Options:
  --from <label>             Source label to replace (default: Hydrogen)
  --to <label>               Target canonical label in labels.yaml (default: Helium)
  --repo <name>              Restrict to one schema repo (repeatable; default: all 8 schema repos)
  --state <path>             Progress file for resumable transfer, required for retire
  --coordinate <repo#num>    Allow transferring a specific active-owner or mixed-model issue (repeatable)
  --schema <path>            Path to labels.yaml (default: skills/fix-labels/labels.yaml)
  --json                     Print machine-readable JSON output
  -h, --help                 Show this help message`;

const SUBCOMMAND_HELP: Record<Subcommand, string> = {
  preview:
    `Usage: deno task fix-labels:migrate preview [--from <label>] [--to <label>] [--repo <name>] [--state <path>] [--schema <path>] [--json]

Read-only inventory across schema repositories. Paginates every page of open issues
carrying --from (excluding PRs), checks --to against labels.yaml, and reports active
owners, mixed labels, and any ignored PRs without mutating GitHub or the state file.`,
  create:
    `Usage: deno task fix-labels:migrate create [--from <label>] [--to <label>] [--repo <name>] [--schema <path>] [--json]

Creates or aligns the canonical --to label in each target repository using labels.yaml
and verifies the result via readback. Keeps --from intact so closed issues and PRs are
never relabeled by an in-place rename.`,
  transfer:
    `Usage: deno task fix-labels:migrate transfer [--from <label>] [--to <label>] [--repo <name>] [--state <path>] [--coordinate <repo#num>] [--schema <path>] [--json]

Resumably transfers open issues from --from to --to using guarded edit-issue calls and
complete-set readback verification. Rechecks state, labels, and active owners immediately
before each edit, preserves unrelated labels including Josh, skips closed issues and
already-verified changes on restart, and rescans moving queues.`,
  retire:
    `Usage: deno task fix-labels:migrate retire --state <path> [--from <label>] [--to <label>] [--repo <name>] [--schema <path>] [--json]

Performs a fresh paginated rescan of every target repository and deletes --from only when
zero open issues remain and all tracked records are reconciled. Verifies --from absence
and --to presence via readback without editing closed issue bodies, comments, or states.`,
};

function consumeValue(
  args: string[],
  index: number,
  flag: string,
): { value: string; nextIndex: number } {
  const arg = args[index];
  if (arg.startsWith(`${flag}=`)) {
    const value = arg.slice(flag.length + 1);
    if (!value.trim()) throw new Error(`${flag} requires a non-empty value`);
    return { value, nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined || next.startsWith("-") || !next.trim()) {
    throw new Error(`${flag} requires a non-empty value`);
  }
  return { value: next, nextIndex: index + 1 };
}

export function parseMigrateArgs(args: string[]): MigrateOptions {
  const opts: MigrateOptions = {
    help: false,
    from: DEFAULT_FROM_LABEL,
    to: DEFAULT_TO_LABEL,
    repos: [],
    coordinated: new Set(),
    schemaPath: DEFAULT_SCHEMA_PATH,
    json: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--from" || arg.startsWith("--from=")) {
      const parsed = consumeValue(args, i, "--from");
      opts.from = parsed.value.trim();
      i = parsed.nextIndex;
    } else if (arg === "--to" || arg.startsWith("--to=")) {
      const parsed = consumeValue(args, i, "--to");
      opts.to = parsed.value.trim();
      i = parsed.nextIndex;
    } else if (arg === "--repo" || arg.startsWith("--repo=")) {
      const parsed = consumeValue(args, i, "--repo");
      opts.repos.push(parsed.value.trim());
      i = parsed.nextIndex;
    } else if (arg === "--state" || arg.startsWith("--state=")) {
      const parsed = consumeValue(args, i, "--state");
      opts.statePath = parsed.value.trim();
      i = parsed.nextIndex;
    } else if (arg === "--coordinate" || arg.startsWith("--coordinate=")) {
      const parsed = consumeValue(args, i, "--coordinate");
      const match = parsed.value.trim().match(/^([A-Za-z0-9_.-]+)#(\d+)$/);
      if (!match || Number(match[2]) <= 0) {
        throw new Error(
          `invalid --coordinate "${parsed.value}": expected <Repo>#<positive-number>`,
        );
      }
      opts.coordinated.add(`${match[1]}#${Number(match[2])}`);
      i = parsed.nextIndex;
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      const parsed = consumeValue(args, i, "--schema");
      opts.schemaPath = parsed.value.trim();
      i = parsed.nextIndex;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option: ${arg}`);
    } else if (!opts.subcommand) {
      if (!SUBCOMMANDS.has(arg)) {
        throw new Error(
          `unknown subcommand "${arg}" (expected preview, create, transfer, or retire)`,
        );
      }
      opts.subcommand = arg as Subcommand;
    } else {
      throw new Error(`unexpected extra argument: ${arg}`);
    }
  }

  return opts;
}

function issueKey(repo: string, number: number): string {
  return `${repo}#${number}`;
}

export function sameLabelSet(a: readonly string[], b: readonly string[]): boolean {
  const normA = new Set(a.map((label) => label.toLowerCase()));
  const normB = new Set(b.map((label) => label.toLowerCase()));
  if (normA.size !== normB.size) return false;
  for (const item of normA) {
    if (!normB.has(item)) return false;
  }
  return true;
}

export function computeExpectedLabels(
  currentLabels: readonly string[],
  fromLabel: string,
  toLabel: string,
): string[] {
  const fromKey = fromLabel.toLowerCase();
  const toKey = toLabel.toLowerCase();
  const remaining = currentLabels.filter((label) => label.toLowerCase() !== fromKey);
  if (!remaining.some((label) => label.toLowerCase() === toKey)) {
    remaining.push(toLabel);
  }
  return remaining;
}

function hasLabel(labels: readonly string[], target: string): boolean {
  const key = target.toLowerCase();
  return labels.some((label) => label.toLowerCase() === key);
}

/** True when no required label was lost. Labels added since are allowed. */
function hasEveryLabel(labels: readonly string[], required: readonly string[]): boolean {
  return required.every((label) => hasLabel(labels, label));
}

function extractLabelNames(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) throw new Error("malformed labels array");
  const out: string[] = [];
  for (const item of rawLabels) {
    if (typeof item === "string") {
      if (item.trim()) out.push(item);
    } else if (
      item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
    ) {
      out.push((item as { name: string }).name);
    } else {
      throw new Error("malformed label entry");
    }
  }
  return out;
}

function parseLiveIssue(raw: unknown): LiveIssue {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("malformed GitHub issue payload");
  }
  const rec = raw as Record<string, unknown>;
  const number = Number(rec.number);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error("malformed issue number");
  }
  if (typeof rec.state !== "string" || !rec.state.trim()) {
    throw new Error(`issue #${number}: missing state`);
  }
  const labels = extractLabelNames(rec.labels);
  const assignees: string[] = [];
  if (Array.isArray(rec.assignees)) {
    for (const entry of rec.assignees) {
      if (
        entry && typeof entry === "object" &&
        typeof (entry as { login?: unknown }).login === "string"
      ) {
        assignees.push((entry as { login: string }).login);
      }
    }
  }
  let workflowStatus: string | undefined;
  if (Array.isArray(rec.issue_field_values)) {
    const field = rec.issue_field_values.find((value) =>
      value && typeof value === "object" &&
      (value as { issue_field_name?: unknown }).issue_field_name === "Workflow Status"
    ) as { single_select_option?: { name?: unknown } } | undefined;
    if (typeof field?.single_select_option?.name === "string") {
      workflowStatus = field.single_select_option.name;
    }
  }
  return {
    number,
    state: rec.state.toLowerCase(),
    isPullRequest: rec.pull_request !== undefined && rec.pull_request !== null,
    labels,
    assignees,
    workflowStatus,
  };
}

export function detectActiveOwners(issue: LiveIssue): string[] {
  const owners: string[] = [];
  if (issue.assignees.length > 0) {
    owners.push(`assignees:${issue.assignees.join(",")}`);
  }
  if (issue.workflowStatus === "In progress" || issue.workflowStatus === "In review") {
    owners.push(`Workflow Status:${issue.workflowStatus}`);
  }
  return owners;
}

export function detectConflictingModelLabels(
  labels: readonly string[],
  schema: Schema,
  fromLabel: string,
  toLabel: string,
): string[] {
  const excluded = new Set([fromLabel.toLowerCase(), toLabel.toLowerCase(), "fable"]);
  const activeModels = new Set(
    computeModelLabels(schema)
      .map((name) => name.toLowerCase())
      .filter((name) => !excluded.has(name)),
  );
  return labels.filter((label) => activeModels.has(label.toLowerCase()));
}

function asRunCmd(runner: CommandRunner): RunCmd {
  return (cmd: string[]) => {
    if (cmd[0] !== "gh") {
      return Promise.resolve({
        code: 1,
        stdout: "",
        stderr: `unexpected command "${cmd[0]}" (only gh is permitted)`,
      });
    }
    return runner(cmd.slice(1));
  };
}

async function runGhChecked(args: string[], deps: MigrateDeps): Promise<string> {
  const runner = deps.runner ?? runGhCommand;
  const result = await runWithRetry(asRunCmd(runner), ["gh", ...args], { sleep: deps.sleep });
  if (result.code !== 0) {
    throw new Error(`gh ${args.join(" ")} failed (exit ${result.code}): ${result.stderr.trim()}`);
  }
  return result.stdout;
}

export async function listOpenLabeledIssues(
  repo: string,
  label: string,
  deps: MigrateDeps,
): Promise<{ issues: LiveIssue[]; ignoredPrNumbers: number[] }> {
  const perPage = deps.pageSize ?? 100;
  if (!Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100) {
    throw new Error("pageSize must be an integer between 1 and 100");
  }
  if (!label.trim()) {
    throw new Error("refusing unfiltered query: label must be non-empty");
  }
  const encodedLabel = encodeURIComponent(label);
  const issues: LiveIssue[] = [];
  const ignoredPrNumbers: number[] = [];
  const seenIssues = new Set<number>();
  const seenPrs = new Set<number>();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const endpoint =
      `repos/WebJamApps/${repo}/issues?state=open&labels=${encodedLabel}&sort=created&direction=asc&per_page=${perPage}&page=${page}`;
    const stdout = await runGhChecked(["api", endpoint], deps);
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error(`malformed JSON listing ${repo} page ${page}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error(`unexpected non-array listing ${repo} page ${page}`);
    }

    for (const raw of parsed) {
      const item = parseLiveIssue(raw);
      if (item.isPullRequest) {
        if (!seenPrs.has(item.number)) {
          seenPrs.add(item.number);
          ignoredPrNumbers.push(item.number);
        }
        continue;
      }
      if (item.state !== "open") continue;
      if (!hasLabel(item.labels, label)) {
        throw new Error(
          `refusing broadened queue in ${repo}: issue #${item.number} does not carry requested label "${label}"`,
        );
      }
      if (!seenIssues.has(item.number)) {
        seenIssues.add(item.number);
        issues.push(item);
      }
    }

    if (parsed.length < perPage) break;
    if (page === MAX_PAGES) {
      throw new Error(`pagination limit (${MAX_PAGES} pages) exceeded for ${repo}`);
    }
  }

  return { issues, ignoredPrNumbers };
}

export async function fetchLiveIssue(
  repo: string,
  number: number,
  deps: MigrateDeps,
): Promise<LiveIssue> {
  const stdout = await runGhChecked(["api", `repos/WebJamApps/${repo}/issues/${number}`], deps);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`malformed JSON reading ${repo}#${number}`);
  }
  return parseLiveIssue(parsed);
}

function emptyState(from: string, to: string): MigrationState {
  return { version: 1, from, to, issues: {}, retiredRepos: {} };
}

export async function loadMigrationState(
  statePath: string | undefined,
  from: string,
  to: string,
  deps: MigrateDeps,
  requireExisting = false,
): Promise<MigrationState> {
  if (requireExisting && !statePath) {
    throw new Error("retire requires --state with an existing transfer ledger");
  }
  if (!statePath) return emptyState(from, to);
  const readTextFile = deps.readTextFile ?? Deno.readTextFile;
  let raw: string;
  try {
    raw = await readTextFile(statePath);
  } catch (err) {
    if (!requireExisting && err instanceof Deno.errors.NotFound) {
      return emptyState(from, to);
    }
    throw new Error(
      `cannot read state file ${statePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`state file ${statePath} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`state file ${statePath} must contain a JSON object`);
  }
  const state = parsed as Partial<MigrationState>;
  if (state.version !== 1 || typeof state.from !== "string" || typeof state.to !== "string") {
    throw new Error(`state file ${statePath} has unsupported format`);
  }
  if (
    requireExisting &&
    (!state.issues || typeof state.issues !== "object" || Array.isArray(state.issues))
  ) {
    throw new Error("retire requires an intact issue ledger");
  }
  if (state.from !== from || state.to !== to) {
    throw new Error(
      `state file ${statePath} tracks ${state.from} -> ${state.to}, not ${from} -> ${to}`,
    );
  }
  return {
    version: 1,
    from: state.from,
    to: state.to,
    issues: state.issues && typeof state.issues === "object" ? { ...state.issues } : {},
    retiredRepos: state.retiredRepos && typeof state.retiredRepos === "object"
      ? { ...state.retiredRepos }
      : {},
  };
}

async function saveMigrationState(
  statePath: string | undefined,
  state: MigrationState,
  deps: MigrateDeps,
): Promise<void> {
  if (!statePath) return;
  const writeTextFile = deps.writeTextFile ?? Deno.writeTextFile;
  await writeTextFile(statePath, JSON.stringify(state, null, 2) + "\n");
}

function labelMatchesCanonical(actual: ActualLabel, canonical: CanonicalLabel): boolean {
  return actual.name === canonical.name &&
    actual.color.toUpperCase() === canonical.hex.toUpperCase() &&
    (actual.description ?? "") === (canonical.description ?? "");
}

function resolveTargetRepos(schema: Schema, requested: string[]): string[] {
  const known = allRepos(schema);
  if (requested.length === 0) return known;
  const knownSet = new Set(known);
  const out: string[] = [];
  for (const repo of requested) {
    if (!knownSet.has(repo)) {
      throw new Error(`unknown repository "${repo}" (expected one of: ${known.join(", ")})`);
    }
    if (!out.includes(repo)) out.push(repo);
  }
  return out;
}

function resolveTargetCanonicalLabel(
  schema: Schema,
  opts: MigrateOptions,
  targetRepos: string[],
): CanonicalLabel {
  if (!opts.from.trim() || !opts.to.trim()) {
    throw new Error("--from and --to must be non-empty label names");
  }
  if (opts.from.toLowerCase() === opts.to.toLowerCase()) {
    throw new Error("--from and --to must name different labels");
  }
  const canonical = findCanonicalLabel(schema, opts.to);
  if (!canonical) {
    throw new Error(`target label "${opts.to}" is not defined in ${opts.schemaPath}`);
  }
  if ((canonical.aliases ?? []).some((a) => a.toLowerCase() === opts.from.toLowerCase())) {
    throw new Error(
      `refusing migration: "${opts.to}" lists "${opts.from}" as an alias; never rename in place`,
    );
  }
  const canonicalRepos = new Set(resolveRepos(schema, canonical.repos));
  for (const repo of targetRepos) {
    if (!canonicalRepos.has(repo)) {
      throw new Error(`target label "${opts.to}" is not canonical for repository "${repo}"`);
    }
  }
  return canonical;
}

/** Run `scripts/edit-issue.ts` without polluting stdout when JSON output is requested. */
async function invokeGuardedEdit(
  editArgs: string[],
  deps: MigrateDeps,
): Promise<{ code: number; output: string; error: string }> {
  const runner = deps.runner ?? runGhCommand;
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...parts: unknown[]) => logs.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) => errors.push(parts.map(String).join(" "));
  try {
    const code = await runEditIssue(editArgs, {
      runCmd: asRunCmd(runner),
      readFileText: deps.readTextFile ?? Deno.readTextFile,
      sleep: deps.sleep,
    });
    return { code, output: logs.join("\n"), error: errors.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origError;
  }
}

export async function runPreview(
  schema: Schema,
  opts: MigrateOptions,
  deps: MigrateDeps = {},
): Promise<{ ok: boolean; repos: RepoPreview[] }> {
  const targetRepos = resolveTargetRepos(schema, opts.repos);
  const toCanonical = resolveTargetCanonicalLabel(schema, opts, targetRepos);
  const runner = deps.runner ?? runGhCommand;
  const state = opts.statePath
    ? await loadMigrationState(opts.statePath, opts.from, opts.to, deps)
    : undefined;

  const previews: RepoPreview[] = [];
  for (const repo of targetRepos) {
    const labels = await fetchActualLabels(repo, runner);
    const fromPresent = labels.some((l) => l.name.toLowerCase() === opts.from.toLowerCase());
    const toActual = labels.find((l) => l.name === toCanonical.name);
    const toStatus: RepoPreview["toStatus"] = !toActual
      ? "missing"
      : labelMatchesCanonical(toActual, toCanonical)
      ? "canonical"
      : "drift";
    const { issues, ignoredPrNumbers } = await listOpenLabeledIssues(repo, opts.from, deps);
    let stateSummary: Record<string, number> | undefined;
    if (state) {
      stateSummary = {};
      for (const rec of Object.values(state.issues)) {
        if (rec.repo !== repo) continue;
        stateSummary[rec.status] = (stateSummary[rec.status] ?? 0) + 1;
      }
    }
    previews.push({
      repo,
      fromPresent,
      toStatus,
      openIssueCount: issues.length,
      openIssues: issues.map((issue) => ({
        number: issue.number,
        labels: issue.labels,
        activeOwners: detectActiveOwners(issue),
        conflictingModelLabels: detectConflictingModelLabels(
          issue.labels,
          schema,
          opts.from,
          opts.to,
        ),
      })),
      ignoredPrNumbers,
      ...(stateSummary ? { stateSummary } : {}),
    });
  }
  return { ok: true, repos: previews };
}

export async function runCreate(
  schema: Schema,
  opts: MigrateOptions,
  deps: MigrateDeps = {},
): Promise<{ ok: boolean; repos: RepoCreateResult[] }> {
  const targetRepos = resolveTargetRepos(schema, opts.repos);
  const toCanonical = resolveTargetCanonicalLabel(schema, opts, targetRepos);
  const runner = deps.runner ?? runGhCommand;
  const results: RepoCreateResult[] = [];
  let ok = true;

  for (const repo of targetRepos) {
    try {
      const actual = await fetchActualLabels(repo, runner);
      const fromPresent = actual.some((l) => l.name.toLowerCase() === opts.from.toLowerCase());
      const existingTo = actual.find((l) => l.name === toCanonical.name);
      if (existingTo && labelMatchesCanonical(existingTo, toCanonical)) {
        results.push({ repo, status: "already-canonical", fromPresent });
        continue;
      }

      const desc = toCanonical.description ?? "";
      if (!existingTo) {
        await runGhChecked([
          "label",
          "create",
          "--repo",
          `WebJamApps/${repo}`,
          toCanonical.name,
          "--color",
          toCanonical.hex,
          "--description",
          desc,
        ], deps);
      } else {
        await runGhChecked([
          "label",
          "edit",
          "--repo",
          `WebJamApps/${repo}`,
          toCanonical.name,
          "--color",
          toCanonical.hex,
          "--description",
          desc,
        ], deps);
      }

      await verifyReadBack({
        read: () => fetchActualLabels(repo, runner),
        matches: (observed) => {
          const found = observed.find((l) => l.name === toCanonical.name);
          return found !== undefined && labelMatchesCanonical(found, toCanonical);
        },
        unreadableMessage: `${repo}: could not read back label "${toCanonical.name}" after write`,
        mismatchMessage: (_observed, attempts) =>
          `${repo}: label "${toCanonical.name}" did not match canonical hex/description after ${attempts} read-back attempts`,
        sleep: deps.sleep,
      });

      results.push({ repo, status: existingTo ? "updated" : "created", fromPresent });
    } catch (err) {
      ok = false;
      results.push({
        repo,
        status: "failed",
        fromPresent: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { ok, repos: results };
}

function isNonTerminalStatus(status: IssueMigrationStatus): boolean {
  return status === "in-progress" ||
    status === "failed-write" ||
    status === "failed-readback" ||
    status === "held-active-owner" ||
    status === "held-mixed-model";
}

export async function runTransfer(
  schema: Schema,
  opts: MigrateOptions,
  deps: MigrateDeps = {},
): Promise<{ ok: boolean; repos: RepoTransferResult[] }> {
  const targetRepos = resolveTargetRepos(schema, opts.repos);
  const toCanonical = resolveTargetCanonicalLabel(schema, opts, targetRepos);
  const runner = deps.runner ?? runGhCommand;
  const now = deps.now ?? (() => new Date());
  const state = await loadMigrationState(opts.statePath, opts.from, opts.to, deps);
  const results: RepoTransferResult[] = [];
  let ok = true;

  for (const repo of targetRepos) {
    const repoResult: RepoTransferResult = {
      repo,
      status: "ok",
      verified: [],
      alreadyMigrated: [],
      skippedClosed: [],
      skippedPr: [],
      skippedChanged: [],
      heldActiveOwner: [],
      heldMixedModel: [],
      failed: [],
      remainingOpenCount: 0,
    };

    try {
      const actualLabels = await fetchActualLabels(repo, runner);
      if (!actualLabels.some((l) => l.name === toCanonical.name)) {
        repoResult.status = "blocked";
        repoResult.error =
          `target label "${toCanonical.name}" is missing in ${repo}; run create first`;
        ok = false;
        results.push(repoResult);
        continue;
      }

      const terminalThisRun = new Set<number>();

      const processIssue = async (issueNum: number): Promise<void> => {
        const key = issueKey(repo, issueNum);
        const prior = state.issues[key];
        let live: LiveIssue;
        try {
          live = await fetchLiveIssue(repo, issueNum, deps);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          state.issues[key] = {
            repo,
            number: issueNum,
            status: "failed-readback",
            beforeLabels: prior?.beforeLabels ?? [],
            expectedLabels: prior?.expectedLabels,
            reason: `pre-edit read failed: ${message}`,
            updatedAt: now().toISOString(),
          };
          await saveMigrationState(opts.statePath, state, deps);
          repoResult.failed.push({ number: issueNum, status: "failed-readback", error: message });
          terminalThisRun.add(issueNum);
          return;
        }

        if (live.isPullRequest) {
          state.issues[key] = {
            repo,
            number: issueNum,
            status: "skipped-pr",
            beforeLabels: live.labels,
            observedLabels: live.labels,
            updatedAt: now().toISOString(),
          };
          await saveMigrationState(opts.statePath, state, deps);
          repoResult.skippedPr.push(issueNum);
          terminalThisRun.add(issueNum);
          return;
        }

        if (live.state !== "open") {
          state.issues[key] = {
            repo,
            number: issueNum,
            status: "skipped-closed",
            beforeLabels: prior?.beforeLabels ?? live.labels,
            observedLabels: live.labels,
            reason: `issue state is "${live.state}"`,
            updatedAt: now().toISOString(),
          };
          await saveMigrationState(opts.statePath, state, deps);
          repoResult.skippedClosed.push(issueNum);
          terminalThisRun.add(issueNum);
          return;
        }

        // Never silently adopt a partial write as the baseline for the next transfer.
        // An independent reassignment is safe only when the other labels survived.
        if (prior?.expectedLabels && isNonTerminalStatus(prior.status)) {
          const sourcePresent = hasLabel(live.labels, opts.from);
          const replacements = detectConflictingModelLabels(
            live.labels,
            schema,
            opts.from,
            opts.to,
          );
          const reassigned = !sourcePresent && !hasLabel(live.labels, opts.to) &&
            replacements.length === 1 &&
            hasEveryLabel(
              computeExpectedLabels(live.labels, replacements[0], opts.to),
              prior.expectedLabels,
            );
          // A retry may include new labels, but must never overlook a lost label.
          const intact = hasEveryLabel(
            live.labels,
            sourcePresent ? prior.beforeLabels : prior.expectedLabels,
          );
          if (!reassigned && !intact) {
            const reason =
              "Live labels do not match the pending transfer. Reconcile the full label set before retrying.";
            state.issues[key] = {
              ...prior,
              status: "failed-readback",
              observedLabels: live.labels,
              reason,
              updatedAt: now().toISOString(),
            };
            await saveMigrationState(opts.statePath, state, deps);
            repoResult.failed.push({ number: issueNum, status: "failed-readback", error: reason });
            terminalThisRun.add(issueNum);
            return;
          }
        }

        if (!hasLabel(live.labels, opts.from)) {
          const matchesPriorExpected = prior?.expectedLabels
            ? hasEveryLabel(live.labels, prior.expectedLabels)
            : hasLabel(live.labels, opts.to);
          if (matchesPriorExpected && hasLabel(live.labels, opts.to)) {
            state.issues[key] = {
              repo,
              number: issueNum,
              status: "verified",
              beforeLabels: prior?.beforeLabels ?? live.labels,
              expectedLabels: prior?.expectedLabels ?? live.labels,
              observedLabels: live.labels,
              reason: "already migrated on live issue",
              updatedAt: now().toISOString(),
            };
            await saveMigrationState(opts.statePath, state, deps);
            repoResult.alreadyMigrated.push(issueNum);
          } else {
            state.issues[key] = {
              repo,
              number: issueNum,
              status: "skipped-changed",
              beforeLabels: prior?.beforeLabels ?? live.labels,
              expectedLabels: prior?.expectedLabels,
              observedLabels: live.labels,
              reason: `live labels no longer carry "${opts.from}"`,
              updatedAt: now().toISOString(),
            };
            await saveMigrationState(opts.statePath, state, deps);
            repoResult.skippedChanged.push(issueNum);
          }
          terminalThisRun.add(issueNum);
          return;
        }

        const owners = detectActiveOwners(live);
        if (owners.length > 0 && !opts.coordinated.has(key)) {
          state.issues[key] = {
            repo,
            number: issueNum,
            status: "held-active-owner",
            beforeLabels: live.labels,
            observedLabels: live.labels,
            reason: `active owner detected (${
              owners.join("; ")
            }); coordinate and pass --coordinate ${key}`,
            updatedAt: now().toISOString(),
          };
          await saveMigrationState(opts.statePath, state, deps);
          repoResult.heldActiveOwner.push({ number: issueNum, owners });
          terminalThisRun.add(issueNum);
          return;
        }

        const conflicting = detectConflictingModelLabels(live.labels, schema, opts.from, opts.to);
        if (conflicting.length > 0 && !opts.coordinated.has(key)) {
          state.issues[key] = {
            repo,
            number: issueNum,
            status: "held-mixed-model",
            beforeLabels: live.labels,
            observedLabels: live.labels,
            reason: `conflicting model labels (${
              conflicting.join(", ")
            }); reconcile or pass --coordinate ${key}`,
            updatedAt: now().toISOString(),
          };
          await saveMigrationState(opts.statePath, state, deps);
          repoResult.heldMixedModel.push({ number: issueNum, conflicting });
          terminalThisRun.add(issueNum);
          return;
        }

        const expectedLabels = computeExpectedLabels(live.labels, opts.from, opts.to);
        state.issues[key] = {
          repo,
          number: issueNum,
          status: "in-progress",
          beforeLabels: live.labels,
          expectedLabels,
          updatedAt: now().toISOString(),
        };
        await saveMigrationState(opts.statePath, state, deps);

        const editArgs = [
          "--repo",
          `WebJamApps/${repo}`,
          "--issue",
          String(issueNum),
          "--remove-label",
          opts.from,
        ];
        if (!hasLabel(live.labels, opts.to)) {
          editArgs.push("--add-label", opts.to);
        }

        const editRes = await invokeGuardedEdit(editArgs, deps);
        if (editRes.code !== 0) {
          const message = editRes.error.trim() || `edit-issue exited with code ${editRes.code}`;
          state.issues[key] = {
            repo,
            number: issueNum,
            status: "failed-write",
            beforeLabels: live.labels,
            expectedLabels,
            reason: message,
            updatedAt: now().toISOString(),
          };
          await saveMigrationState(opts.statePath, state, deps);
          repoResult.failed.push({ number: issueNum, status: "failed-write", error: message });
          terminalThisRun.add(issueNum);
          return;
        }

        try {
          const verified = await verifyReadBack({
            read: () => fetchLiveIssue(repo, issueNum, deps),
            matches: (observed) =>
              !observed.isPullRequest && sameLabelSet(observed.labels, expectedLabels),
            unreadableMessage: (err) =>
              `${key}: read-back unreadable after edit: ${
                err instanceof Error ? err.message : String(err)
              }`,
            mismatchMessage: (observed, attempts) =>
              `${key}: label set mismatch after ${attempts} read-back attempts (expected [${
                expectedLabels.join(", ")
              }], got [${observed.labels.join(", ")}])`,
            sleep: deps.sleep,
          });
          state.issues[key] = {
            repo,
            number: issueNum,
            status: "verified",
            beforeLabels: live.labels,
            expectedLabels,
            observedLabels: verified.value.labels,
            updatedAt: now().toISOString(),
          };
          await saveMigrationState(opts.statePath, state, deps);
          repoResult.verified.push(issueNum);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          state.issues[key] = {
            repo,
            number: issueNum,
            status: "failed-readback",
            beforeLabels: live.labels,
            expectedLabels,
            reason: message,
            updatedAt: now().toISOString(),
          };
          await saveMigrationState(opts.statePath, state, deps);
          repoResult.failed.push({ number: issueNum, status: "failed-readback", error: message });
        }
        terminalThisRun.add(issueNum);
      };

      // Step 1: Reconcile any non-terminal records persisted from an earlier run.
      const trackedNonTerminal = Object.values(state.issues)
        .filter((rec) => rec.repo === repo && isNonTerminalStatus(rec.status))
        .map((rec) => rec.number)
        .sort((a, b) => a - b);
      for (const issueNum of trackedNonTerminal) {
        await processIssue(issueNum);
      }

      // Step 2: Converge across moving queues and new/reopened issues between pages.
      let remainingOpenCount = 0;
      let converged = false;
      for (let pass = 1; pass <= MAX_CONVERGENCE_PASSES; pass++) {
        const listed = await listOpenLabeledIssues(repo, opts.from, deps);
        remainingOpenCount = listed.issues.length;
        const actionable = listed.issues.filter((issue) => !terminalThisRun.has(issue.number));
        if (actionable.length === 0) {
          converged = true;
          break;
        }
        for (const issue of actionable) {
          await processIssue(issue.number);
        }
      }

      if (!converged) {
        const finalScan = await listOpenLabeledIssues(repo, opts.from, deps);
        remainingOpenCount = finalScan.issues.length;
      }
      repoResult.remainingOpenCount = remainingOpenCount;
      if (repoResult.failed.length > 0) {
        repoResult.status = "failed";
        ok = false;
      } else if (
        repoResult.heldActiveOwner.length > 0 ||
        repoResult.heldMixedModel.length > 0 ||
        repoResult.remainingOpenCount > 0
      ) {
        repoResult.status = "blocked";
        ok = false;
      }
    } catch (err) {
      repoResult.status = "failed";
      repoResult.error = err instanceof Error ? err.message : String(err);
      ok = false;
    }

    results.push(repoResult);
  }

  // retire requires the ledger, so write it even when no issue needed moving.
  if (ok) await saveMigrationState(opts.statePath, state, deps);

  return { ok, repos: results };
}

export async function runRetire(
  schema: Schema,
  opts: MigrateOptions,
  deps: MigrateDeps = {},
): Promise<{ ok: boolean; repos: RepoRetireResult[] }> {
  const targetRepos = resolveTargetRepos(schema, opts.repos);
  const toCanonical = resolveTargetCanonicalLabel(schema, opts, targetRepos);
  const runner = deps.runner ?? runGhCommand;
  const now = deps.now ?? (() => new Date());
  const state = await loadMigrationState(opts.statePath, opts.from, opts.to, deps, true);
  const results: RepoRetireResult[] = [];
  let ok = true;

  for (const repo of targetRepos) {
    try {
      const actualLabels = await fetchActualLabels(repo, runner);
      const toPresent = actualLabels.some((l) => l.name === toCanonical.name);
      const fromPresent = actualLabels.some((l) =>
        l.name.toLowerCase() === opts.from.toLowerCase()
      );

      if (!toPresent) {
        ok = false;
        results.push({
          repo,
          status: "blocked-missing-target",
          remainingOpenIssues: [],
          error:
            `refusing to retire "${opts.from}" in ${repo}: target label "${toCanonical.name}" is missing`,
        });
        continue;
      }

      // Always perform a fresh full paginated rescan before retiring.
      const { issues: openRemaining } = await listOpenLabeledIssues(repo, opts.from, deps);
      if (openRemaining.length > 0) {
        ok = false;
        results.push({
          repo,
          status: "blocked-open-issues",
          remainingOpenIssues: openRemaining.map((i) => i.number),
          error:
            `refusing to delete "${opts.from}" in ${repo}: ${openRemaining.length} open issue(s) still carry it (${
              openRemaining.map((i) => `#${i.number}`).join(", ")
            })`,
        });
        continue;
      }

      // Verify any non-terminal tracked records for this repo are reconciled before deletion.
      const unreconciled: string[] = [];
      for (const rec of Object.values(state.issues)) {
        if (rec.repo !== repo || !isNonTerminalStatus(rec.status)) continue;
        try {
          const live = await fetchLiveIssue(repo, rec.number, deps);
          if (live.state !== "open") {
            rec.status = "skipped-closed";
            rec.observedLabels = live.labels;
            rec.updatedAt = now().toISOString();
          } else if (hasLabel(live.labels, opts.from)) {
            unreconciled.push(`#${rec.number} still carries "${opts.from}"`);
          } else if (rec.expectedLabels && hasEveryLabel(live.labels, rec.expectedLabels)) {
            rec.status = "verified";
            rec.observedLabels = live.labels;
            rec.updatedAt = now().toISOString();
          } else {
            unreconciled.push(
              `#${rec.number} has unverified labels [${live.labels.join(", ")}]`,
            );
          }
        } catch (err) {
          unreconciled.push(
            `#${rec.number} unreadable: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      await saveMigrationState(opts.statePath, state, deps);

      if (unreconciled.length > 0) {
        ok = false;
        results.push({
          repo,
          status: "blocked-unreconciled",
          remainingOpenIssues: [],
          error: `refusing to delete "${opts.from}" in ${repo}: unreconciled issue(s): ${
            unreconciled.join("; ")
          }`,
        });
        continue;
      }

      if (!fromPresent) {
        state.retiredRepos[repo] = state.retiredRepos[repo] ?? now().toISOString();
        await saveMigrationState(opts.statePath, state, deps);
        results.push({ repo, status: "already-retired", remainingOpenIssues: [] });
        continue;
      }

      await runGhChecked([
        "label",
        "delete",
        "--repo",
        `WebJamApps/${repo}`,
        opts.from,
        "--yes",
      ], deps);

      await verifyReadBack({
        read: () => fetchActualLabels(repo, runner),
        matches: (observed) =>
          !observed.some((l) => l.name.toLowerCase() === opts.from.toLowerCase()) &&
          observed.some((l) => l.name === toCanonical.name),
        unreadableMessage: `${repo}: could not verify deletion of "${opts.from}" via read-back`,
        mismatchMessage: (_observed, attempts) =>
          `${repo}: "${opts.from}" still present or "${toCanonical.name}" missing after ${attempts} read-back attempts`,
        sleep: deps.sleep,
      });

      state.retiredRepos[repo] = now().toISOString();
      await saveMigrationState(opts.statePath, state, deps);
      results.push({ repo, status: "retired", remainingOpenIssues: [] });
    } catch (err) {
      ok = false;
      results.push({
        repo,
        status: "failed",
        remainingOpenIssues: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { ok, repos: results };
}

function formatPreviewReport(from: string, to: string, repos: RepoPreview[]): string {
  const lines = [`## fix-labels:migrate preview (${from} -> ${to})`, ""];
  let totalOpen = 0;
  for (const r of repos) {
    totalOpen += r.openIssueCount;
    lines.push(
      `### ${r.repo} — ${from}: ${
        r.fromPresent ? "present" : "absent"
      }, ${to}: ${r.toStatus}, open issues: ${r.openIssueCount}`,
    );
    for (const issue of r.openIssues) {
      const notes: string[] = [];
      if (issue.activeOwners.length) notes.push(`active-owner(${issue.activeOwners.join("; ")})`);
      if (issue.conflictingModelLabels.length) {
        notes.push(`mixed-model(${issue.conflictingModelLabels.join(", ")})`);
      }
      const suffix = notes.length ? ` — ${notes.join("; ")}` : "";
      lines.push(`- #${issue.number} [${issue.labels.join(", ")}]${suffix}`);
    }
    if (r.ignoredPrNumbers.length > 0) {
      lines.push(
        `- ignored PRs (never modified): ${r.ignoredPrNumbers.map((n) => `#${n}`).join(", ")}`,
      );
    }
    lines.push("");
  }
  lines.push(`Total open issues carrying ${from}: ${totalOpen}`);
  return lines.join("\n");
}

function formatCreateReport(from: string, to: string, repos: RepoCreateResult[]): string {
  const lines = [`## fix-labels:migrate create (${to}, keeping ${from})`, ""];
  for (const r of repos) {
    const err = r.error ? ` — ${r.error}` : "";
    lines.push(
      `- ${r.repo}: ${r.status} (${from}: ${r.fromPresent ? "kept" : "absent"})${err}`,
    );
  }
  return lines.join("\n");
}

function formatTransferReport(from: string, to: string, repos: RepoTransferResult[]): string {
  const lines = [`## fix-labels:migrate transfer (${from} -> ${to})`, ""];
  for (const r of repos) {
    lines.push(
      `- ${r.repo}: ${r.status} (verified=${r.verified.length}, already=${r.alreadyMigrated.length}, closed=${r.skippedClosed.length}, changed=${r.skippedChanged.length}, held-owner=${r.heldActiveOwner.length}, held-mixed=${r.heldMixedModel.length}, failed=${r.failed.length}, remaining-open=${r.remainingOpenCount})`,
    );
    if (r.error) lines.push(`  error: ${r.error}`);
    for (const h of r.heldActiveOwner) {
      lines.push(`  held #${h.number}: active owner (${h.owners.join("; ")})`);
    }
    for (const h of r.heldMixedModel) {
      lines.push(`  held #${h.number}: conflicting model labels (${h.conflicting.join(", ")})`);
    }
    for (const f of r.failed) {
      lines.push(`  failed #${f.number} (${f.status}): ${f.error}`);
    }
  }
  return lines.join("\n");
}

function formatRetireReport(from: string, to: string, repos: RepoRetireResult[]): string {
  const lines = [`## fix-labels:migrate retire (${from}, verified ${to})`, ""];
  for (const r of repos) {
    const err = r.error ? ` — ${r.error}` : "";
    lines.push(`- ${r.repo}: ${r.status}${err}`);
  }
  return lines.join("\n");
}

export async function main(args: string[] = Deno.args, deps: MigrateDeps = {}): Promise<number> {
  let opts: MigrateOptions;
  try {
    opts = parseMigrateArgs(args);
  } catch (err) {
    console.error(`fix-labels:migrate: ${err instanceof Error ? err.message : String(err)}`);
    console.error(USAGE);
    return 1;
  }

  if (opts.help) {
    console.log(opts.subcommand ? SUBCOMMAND_HELP[opts.subcommand] : USAGE);
    return 0;
  }

  if (!opts.subcommand) {
    console.error("fix-labels:migrate: missing required subcommand.");
    console.error(USAGE);
    return 1;
  }

  let schema: Schema;
  try {
    schema = await loadSchema(opts.schemaPath);
  } catch (err) {
    console.error(
      `fix-labels:migrate: failed to load schema: ${err instanceof Error ? err.message : err}`,
    );
    return 1;
  }

  try {
    if (opts.subcommand === "preview") {
      const res = await runPreview(schema, opts, deps);
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(formatPreviewReport(opts.from, opts.to, res.repos));
      return res.ok ? 0 : 1;
    }
    if (opts.subcommand === "create") {
      const res = await runCreate(schema, opts, deps);
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(formatCreateReport(opts.from, opts.to, res.repos));
      return res.ok ? 0 : 1;
    }
    if (opts.subcommand === "transfer") {
      const res = await runTransfer(schema, opts, deps);
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      else console.log(formatTransferReport(opts.from, opts.to, res.repos));
      return res.ok ? 0 : 1;
    }
    const res = await runRetire(schema, opts, deps);
    if (opts.json) console.log(JSON.stringify(res, null, 2));
    else console.log(formatRetireReport(opts.from, opts.to, res.repos));
    return res.ok ? 0 : 1;
  } catch (err) {
    console.error(
      `fix-labels:migrate: ${
        err instanceof ReadBackError || err instanceof Error ? err.message : String(err)
      }`,
    );
    return 1;
  }
}

if (import.meta.main) {
  Deno.exit(await main());
}

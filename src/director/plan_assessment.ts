/** Bind planning judgments to freshly inspected issue and existing-work evidence. */
import { join } from "@std/path";
import { AGY_MODEL_FAMILIES } from "../../hooks/lib/check_agy_model.ts";
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { assessmentProvenance, requireOwnedRun } from "./authority.ts";
import { type DirectorIssue, issueKey } from "./discovery.ts";
import type { DiscoveryProducer } from "./discovery_seam.ts";
import { CLAUDE_LABELS, CODEX_LABELS } from "./dispatch.ts";
import { checkIssueEligibility } from "./eligibility.ts";
import { invocationDigest, readDirectorInvocation } from "./invocation.ts";
import { modelIdentity } from "./model_identity.ts";
import { readNativeWorkers } from "./native_capacity.ts";
import { nativeTaskName } from "./native_handoff.ts";
import type { PlanChoice, PlanEvidence } from "./plan.ts";
import { githubExistingBranches, hasPostMergeManualStep } from "./readiness.ts";
import { allowanceForWorker, isActive, type WorkerTool } from "./record.ts";
import { type DirectorOptions, updateRun } from "./run.ts";
import { listRuns } from "./store.ts";

interface Judgment {
  key: string;
  worker: string;
  tool: WorkerTool;
  effort: string;
  reviewer: string;
  minutes: number;
  uncertain: boolean;
}
interface PlanJudgments {
  digest: string;
  places: number;
  choices: Judgment[];
}
interface SavedJudgments extends PlanJudgments {
  sessionId: string;
}
export interface PlanSource {
  /** A positive clean result means no existing branch, open work or historical related PR. */
  inspect(issue: DirectorIssue): Promise<"clean" | "active" | "history">;
  nativeWorkers?(sessionId: string, options: DirectorOptions): Promise<string[]>;
}

const reference =
  /\b(?:closes|fixes|resolves|part of)\s+((?:[a-z0-9_.-]+\/)?[a-z0-9_.-]+)?#([1-9][0-9]*)(?![0-9])/gi;

/** Check historical PRs as well as existing branches: unknown prior contributors must hold. */
export function githubPlanSource(
  env: (name: string) => string | undefined = (name) => Deno.env.get(name),
  history: (repo: string) => Promise<unknown> = readHistory,
  existing: (directory: string, repo: string, number: number) => Promise<boolean> = (
    directory,
    repo,
    number,
  ) => githubExistingBranches(directory)(repo, number),
): PlanSource {
  // This source is made once per inspection, so all issues in a repository share one fresh read.
  const histories = new Map<string, Promise<unknown[]>>();
  function repositoryHistory(repo: string): Promise<unknown[]> {
    const key = repo.toLowerCase();
    let pending = histories.get(key);
    if (!pending) {
      pending = (async () => {
        const pages = await history(repo);
        if (
          !Array.isArray(pages) || !pages.length || pages.some((page) =>
            !Array.isArray(page) || page.length > 100
          ) ||
          pages.slice(0, -1).some((page) => page.length !== 100)
        ) throw new Error("PR history is incomplete");
        return pages.flat();
      })();
      histories.set(key, pending);
    }
    return pending;
  }
  return {
    async inspect(issue) {
      const home = env("HOME");
      if (!home || issue.ref.repo.split("/")[0].toLowerCase() !== "webjamapps") {
        throw new Error("Repository is unavailable");
      }
      const repoDir = join(home, "WebJamApps", issue.ref.repo.split("/")[1]);
      if (await existing(repoDir, issue.ref.repo, issue.ref.number)) return "active";
      const entries = await repositoryHistory(issue.ref.repo);
      const expected = issue.ref.repo.toLowerCase(), short = expected.split("/")[1];
      let foundHistory = false;
      for (const value of entries) {
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("PR history is malformed");
        }
        const entry = value as Record<string, unknown>;
        if (
          typeof entry.headRefName !== "string" ||
          (entry.body !== null && typeof entry.body !== "string") ||
          !["open", "closed"].includes(String(entry.state))
        ) throw new Error("PR history is malformed");
        if (
          /^(?:agy|gemini|claude|codex)\//i.test(entry.headRefName) &&
          new RegExp(`^[^/]+/${issue.ref.number}(?:-|$)`).test(entry.headRefName)
        ) {
          if (entry.state === "open") return "active";
          foundHistory = true;
        }
        for (const match of ((entry.body as string | null) ?? "").matchAll(reference)) {
          if (
            Number(match[2]) === issue.ref.number &&
            (!match[1] || [expected, short].includes(match[1].toLowerCase()))
          ) {
            if (entry.state === "open") return "active";
            foundHistory = true;
          }
        }
      }
      return foundHistory ? "history" : "clean";
    },
  };
}

async function readHistory(repo: string): Promise<unknown> {
  const result = await new Deno.Command("gh", {
    args: [
      "api",
      "--paginate",
      "--slurp",
      `repos/${repo}/pulls?state=all&per_page=100`,
      "--jq",
      "map(map({body,state,headRefName:.head.ref}))",
    ],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!result.success || result.stdout.length > 64 * 1024 * 1024) {
    throw new Error("PR history is unavailable");
  }
  return JSON.parse(new TextDecoder().decode(result.stdout));
}

function modelLabel(choice: Judgment): string | undefined {
  return choice.tool === "codex"
    ? CODEX_LABELS[choice.worker]
    : choice.tool === "claude-code"
    ? CLAUDE_LABELS[choice.worker]
    : choice.tool === "agy"
    ? AGY_MODEL_FAMILIES.find((family) =>
      `${family.slugStem}-high` === choice.worker && choice.effort === "high"
    )?.label
    : undefined;
}

function validInput(input: unknown): input is PlanJudgments {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",") !== "choices,digest,places" ||
    typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest) ||
    !Number.isSafeInteger(value.places) || (value.places as number) < 0 ||
    (value.places as number) > 2 || !Array.isArray(value.choices) || value.choices.length > 1000
  ) return false;
  return value.choices.every((raw: unknown) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const choice = raw as Record<string, unknown>;
    return Object.keys(choice).sort().join(",") ===
        "effort,key,minutes,reviewer,tool,uncertain,worker" &&
      typeof choice.key === "string" && typeof choice.worker === "string" &&
      typeof choice.tool === "string" &&
      typeof choice.effort === "string" && typeof choice.reviewer === "string" &&
      typeof choice.minutes === "number" && Number.isFinite(choice.minutes) && choice.minutes > 0 &&
      choice.minutes <= 100000 &&
      typeof choice.uncertain === "boolean";
  });
}

export async function challengePlan(
  runId: string,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source: PlanSource = githubPlanSource(options.env),
) {
  const { identity, record } = await requireOwnedRun(runId, options);
  if (record.scope.kind === "prs") throw new Error("PR runs do not have an issue plan");
  const scope = record.scope.kind === "epic"
    ? { kind: "epic" as const, ref: { repo: record.scope.repository, number: record.scope.epic } }
    : { kind: "urgent" as const, repo: record.scope.repository };
  const snapshot = await discover(scope);
  const relevant = snapshot.issues.filter((issue) =>
    issue.state === "open" && !issue.epic &&
    !(issue.labels.some((label) => label.toLowerCase() === "josh") &&
      !hasPostMergeManualStep(issue.body))
  );
  const work: Array<{ key: string; state: "clean" | "active" | "history" }> = [];
  for (let index = 0; index < relevant.length; index += 4) {
    work.push(
      ...await Promise.all(
        relevant.slice(index, index + 4).map(async (issue) => ({
          key: issueKey(issue.ref),
          state: await source.inspect(issue),
        })),
      ),
    );
  }
  if (work.some((item) => !["clean", "active", "history"].includes(item.state))) {
    throw new Error("Work evidence is incomplete");
  }
  const provenance = assessmentProvenance(record);
  const call = await (options.readInvocation ?? readDirectorInvocation)(identity, options);
  const native = await (source.nativeWorkers ?? readNativeWorkers)(identity.sessionId, options);
  const nativeDigest = await invocationDigest(JSON.stringify(native));
  const digest = await invocationDigest(
    JSON.stringify({
      runId,
      provenance,
      scope,
      snapshot,
      work,
      nativeDigest,
      arguments: call.arguments,
    }),
  );
  return {
    runId,
    provenance,
    scope,
    snapshot,
    work,
    nativeWorkers: native.length,
    nativeDigest,
    invocation: call.arguments,
    digest,
  };
}

export async function attestPlan(
  runId: string,
  input: unknown,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source: PlanSource = githubPlanSource(options.env),
): Promise<void> {
  if (!validInput(input)) throw new Error("Planning judgments are malformed");
  const current = await challengePlan(runId, discover, options, source);
  if (input.digest !== current.digest) throw new Error("Planning evidence changed");
  const issues = new Map(current.snapshot.issues.map((issue) => [issueKey(issue.ref), issue]));
  const seen = new Set<string>();
  for (const choice of input.choices) {
    const issue = issues.get(choice.key);
    const label = modelLabel(choice);
    const id =
      `${choice.key}\0${choice.tool}\0${choice.worker}\0${choice.effort}\0${choice.reviewer}`;
    if (
      !issue || issue.state !== "open" || issue.epic || !label || !modelIdentity(choice.reviewer) ||
      !choice.effort ||
      !checkIssueEligibility(issue.labels, loadModelLabels(), label, false).eligible || seen.has(id)
    ) {
      throw new Error("A planning choice is outside the live issue or model lane");
    }
    seen.add(id);
  }
  const saved: SavedJudgments = { ...input, sessionId: current.provenance.sessionId };
  await updateRun(runId, (record) => ({ ...record, planJudgments: saved }), options);
}

export async function readAssessedPlan(
  runId: string,
  discover: DiscoveryProducer,
  options: DirectorOptions = {},
  source: PlanSource = githubPlanSource(options.env),
): Promise<PlanEvidence> {
  const { record } = await requireOwnedRun(runId, options);
  const saved = record.planJudgments as SavedJudgments | undefined;
  if (
    !saved || !validInput({ digest: saved.digest, places: saved.places, choices: saved.choices }) ||
    saved.sessionId !== record.coordinator.sessionId
  ) throw new Error("Current planning judgments are required");
  const current = await challengePlan(runId, discover, options, source);
  if (saved.digest !== current.digest) {
    throw new Error("Planning evidence changed; reassess the plan");
  }
  const issues = new Map(current.snapshot.issues.map((issue) => [issueKey(issue.ref), issue]));
  const work = new Map(current.work.map((item) => [item.key, item.state]));
  const runs = await listRuns(options);
  if (runs.some((item) => "unreadable" in item)) throw new Error("A Director run is unreadable");
  const elsewhere = runs.flatMap((item) =>
    "record" in item && item.runId !== runId ? item.record.assignments.filter(isActive) : []
  );
  const active = elsewhere.filter((assignment) => assignment.targetKind !== "pr").map((
    assignment,
  ) => assignment.key.toLowerCase()).filter((key) => issues.has(key));
  const allAssignments = runs.flatMap((item) =>
    "record" in item
      ? item.record.assignments.filter(isActive).map((assignment) => ({
        runId: item.runId,
        assignment,
      }))
      : []
  );
  const native = await (source.nativeWorkers ?? readNativeWorkers)(
    record.coordinator.sessionId,
    options,
  );
  if (await invocationDigest(JSON.stringify(native)) !== current.nativeDigest) {
    throw new Error("Native worker evidence changed");
  }
  const represented = new Set<string>(), occupied = new Set<string>();
  for (const item of allAssignments) {
    const assignment = item.assignment;
    const inPlan = assignment.targetKind !== "pr" && issues.has(assignment.key.toLowerCase());
    let path: string | undefined;
    if (assignment.worker.tool === "codex" && assignment.handoffs.at(-1)) {
      const task = await nativeTaskName(
        assignment.handoffs.at(-1)!.id,
        assignment.repository,
        assignment.number,
        assignment.skill,
        assignment.worker.model,
        assignment.worker.effort,
        assignment.prAction?.promptDigest,
      );
      const matching = native.filter((name) => name.split("/").at(-1) === task);
      if (matching.length > 1) throw new Error("Native worker ownership is ambiguous");
      path = matching[0];
      if (path) represented.add(path);
    }
    if (!inPlan) occupied.add(path ?? `${item.runId}:${assignment.key}`);
  }
  for (const name of native) if (!represented.has(name)) occupied.add(name);
  const outsidePlaces = occupied.size;
  for (const [key, state] of work) if (state === "active") active.push(key);
  const choices: Record<string, PlanChoice[]> = {},
    contributors: Record<string, string[]> = {},
    reviewerSlots: Record<string, number> = {};
  const codex = new Set(Object.values(CODEX_LABELS).map((label) => label.toLowerCase()));
  for (const choice of saved.choices) {
    const issue = issues.get(choice.key), label = modelLabel(choice);
    if (
      !issue || !label || work.get(choice.key) !== "clean" ||
      !checkIssueEligibility(issue.labels, loadModelLabels(), label, false).eligible
    ) continue;
    const allowance = allowanceForWorker({
      model: choice.worker,
      tool: choice.tool,
      effort: choice.effort,
    });
    if (!allowance) continue;
    const reviewer = modelIdentity(choice.reviewer);
    const knownReviewer = !!reviewer && codex.has(reviewer);
    const verifiedWorkerCapacity = allowance === "codex" || allowance === "agy-claude-gpt";
    contributors[choice.key] = [];
    reviewerSlots[choice.reviewer] = 1;
    (choices[choice.key] ??= []).push({
      ...choice,
      allowance,
      eligible: true,
      reviewerEligible: true,
      workerAvailable: verifiedWorkerCapacity,
      reviewerAvailable: knownReviewer,
    });
  }
  return {
    places: Math.max(0, saved.places - outsidePlaces),
    active: [...new Set(active)],
    manual: [],
    contributors,
    choices,
    reviewerSlots,
  };
}

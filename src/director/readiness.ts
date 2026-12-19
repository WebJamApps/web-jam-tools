/** Read-only, fail-closed checks immediately before a work-issue handoff. */
import { loadModelLabels } from "../shared/model_label_rule.ts";
import { checkIssueEligibility } from "./eligibility.ts";

export interface ReadinessSource {
  issue(repo: string, number: number): Promise<{
    state: string;
    labels: string[];
    body: string;
    totalBlockedBy: number;
    openBlockedBy: number;
  }>;
  blockers(repo: string, number: number): Promise<Array<{ state: string }>>;
  existingWork(repo: string, number: number): Promise<boolean>;
  modelLabels(): ReadonlySet<string>;
}

function validRepo(repo: string): boolean {
  return /^[\w.-]+\/[\w.-]+$/.test(repo) &&
    repo.split("/").every((part) => part !== "." && part !== "..");
}

export function hasPostMergeManualStep(body: string): boolean {
  const section = /^## Acceptance criteria[ \t]*\r?$([\s\S]*?)(?=^##[ \t]+|(?![\s\S]))/im.exec(body)
    ?.[1];
  if (!section) return false;
  const checks = [...section.matchAll(/^- \[[ xX]\] (.+)$/gm)];
  const manual = checks.find((match) => /^after (?:the )?merge\b/i.test(match[1]));
  if (
    !manual ||
    !checks.some((match) => match !== manual && !/^after (?:the )?merge\b/i.test(match[1]))
  ) return false;
  const rest = section.slice(manual.index! + manual[0].length).split(/^- \[[ xX]\] /m)[0];
  return /^\s+1\.\s+\S/m.test(rest);
}

export async function checkReadiness(
  source: ReadinessSource,
  target: { repo: string; number: number; workerLabel: string; fableChosen: boolean },
): Promise<{ eligible: true; labels: string[] } | { eligible: false; reason: string }> {
  if (
    !validRepo(target.repo) || !Number.isSafeInteger(target.number) ||
    target.number <= 0
  ) {
    return { eligible: false, reason: "Invalid target" };
  }
  try {
    const [issue, blockers, existing] = await Promise.all([
      source.issue(target.repo, target.number),
      source.blockers(target.repo, target.number),
      source.existingWork(target.repo, target.number),
    ]);
    if (
      !issue || !Array.isArray(issue.labels) ||
      issue.labels.some((label) => typeof label !== "string") || !Array.isArray(blockers) ||
      blockers.some((item) => !item || !["open", "closed"].includes(item.state)) ||
      typeof existing !== "boolean" || typeof issue.body !== "string" ||
      !Number.isSafeInteger(issue.totalBlockedBy) || !Number.isSafeInteger(issue.openBlockedBy) ||
      issue.totalBlockedBy < 0 || issue.openBlockedBy < 0 ||
      issue.totalBlockedBy !== blockers.length ||
      issue.openBlockedBy !== blockers.filter((item) => item.state === "open").length
    ) return { eligible: false, reason: "Readiness evidence is missing or unreadable" };
    if (issue.state !== "OPEN") return { eligible: false, reason: "Issue is not open" };
    if (
      issue.labels.includes("Blocked") ||
      (issue.labels.includes("Josh") && !hasPostMergeManualStep(issue.body))
    ) {
      return { eligible: false, reason: "Issue requires human attention" };
    }
    if (blockers.some((item) => item.state !== "closed")) {
      return { eligible: false, reason: "An open or unreadable blocker remains" };
    }
    if (existing) {
      return { eligible: false, reason: "Existing work must be reconciled before dispatch" };
    }
    const eligibility = checkIssueEligibility(
      issue.labels,
      source.modelLabels(),
      target.workerLabel,
      target.fableChosen,
    );
    return eligibility.eligible ? { eligible: true, labels: [...issue.labels] } : eligibility;
  } catch {
    return { eligible: false, reason: "Readiness evidence is missing or unreadable" };
  }
}

/** gh JSON parsing belongs to the source; no write, setup, or worker launch occurs here. */
export function githubReadiness(
  existingWork: ReadinessSource["existingWork"],
  run: ReadCommand = runRead,
): ReadinessSource {
  async function json(args: string[]): Promise<unknown> {
    const result = await run("gh", args);
    if (!result.success) throw new Error("GitHub read failed");
    return JSON.parse(new TextDecoder().decode(result.stdout));
  }
  return {
    async issue(repo, number) {
      const value = await json(["api", `repos/${repo}/issues/${number}`]);
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("issue");
      const data = value as Record<string, unknown>;
      if (
        data.number !== number || typeof data.repository_url !== "string" ||
        data.repository_url.toLowerCase() !== `https://api.github.com/repos/${repo}`.toLowerCase()
      ) throw new Error("issue target");
      if (
        typeof data.state !== "string" || !Array.isArray(data.labels) ||
        typeof data.body !== "string" ||
        !data.issue_dependencies_summary || typeof data.issue_dependencies_summary !== "object"
      ) throw new Error("issue");
      const summary = data.issue_dependencies_summary as Record<string, unknown>;
      if (
        !Number.isSafeInteger(summary.total_blocked_by) || !Number.isSafeInteger(summary.blocked_by)
      ) throw new Error("issue");
      const labels = data.labels.map((item: unknown) => {
        if (
          !item || typeof item !== "object" || typeof (item as { name?: unknown }).name !== "string"
        ) throw new Error("label");
        return (item as { name: string }).name;
      });
      return {
        state: data.state.toUpperCase(),
        labels,
        body: data.body,
        totalBlockedBy: summary.total_blocked_by as number,
        openBlockedBy: summary.blocked_by as number,
      };
    },
    async blockers(repo, number) {
      const value = await json([
        "api",
        "--paginate",
        "--slurp",
        `repos/${repo}/issues/${number}/dependencies/blocked_by`,
      ]);
      if (
        !Array.isArray(value) || value.length === 0 || value.some((page) => !Array.isArray(page))
      ) {
        throw new Error("blockers");
      }
      const blockers: unknown[] = value.flat();
      if (
        blockers.some((item) =>
          !item || typeof item !== "object" ||
          !["open", "closed"].includes((item as { state: string }).state)
        )
      ) throw new Error("blockers");
      return blockers as Array<{ state: string }>;
    },
    existingWork,
    modelLabels: loadModelLabels,
  };
}

type ReadCommand = (command: string, args: string[], cwd?: string) => Promise<{
  success: boolean;
  stdout: Uint8Array;
}>;

const runRead: ReadCommand = (command, args, cwd) =>
  new Deno.Command(command, { args, cwd, stdout: "piped", stderr: "null" }).output();

/** Check open PR references and dispatch branches without creating or changing a checkout. */
export function githubExistingWork(
  repoDir: string,
  run: ReadCommand = runRead,
): ReadinessSource["existingWork"] {
  return async (repo, number) => {
    if (!validRepo(repo) || !Number.isSafeInteger(number) || number <= 0) {
      throw new Error("Invalid target");
    }
    await verifyOrigin(repoDir, repo, run);
    const pr = await run("gh", [
      "pr",
      "list",
      "--repo",
      repo,
      "--state",
      "open",
      "--limit",
      "1000",
      "--json",
      "body,headRefName",
    ]);
    if (!pr.success) throw new Error("PR read failed");
    const prs: unknown = JSON.parse(new TextDecoder().decode(pr.stdout));
    if (!Array.isArray(prs) || prs.length >= 1000) throw new Error("PR evidence incomplete");
    const issueLink =
      /\b(?:closes|fixes|resolves|part of)\s+((?:[a-z0-9_.-]+\/)?[a-z0-9_.-]+)?#([0-9]+)(?![0-9])/gi;
    const branch = /^(?:agy|gemini|claude|codex)\/([0-9]+)(?:-|$)/i;
    const expectedRepos = new Set([repo.toLowerCase(), repo.split("/")[1].toLowerCase()]);
    for (const item of prs) {
      if (
        !item || typeof item !== "object" || typeof item.headRefName !== "string" ||
        (item.body !== null && typeof item.body !== "string")
      ) throw new Error("PR evidence malformed");
      const branchNumber = branch.exec(item.headRefName)?.[1];
      if (branchNumber === String(number)) return true;
      for (const match of (item.body ?? "").matchAll(issueLink)) {
        if (
          match[2] === String(number) && (!match[1] || expectedRepos.has(match[1].toLowerCase()))
        ) return true;
      }
    }
    return await branchExists(repoDir, number, run);
  };
}

async function verifyOrigin(repoDir: string, repo: string, run: ReadCommand): Promise<void> {
  const origin = await run("git", ["remote", "get-url", "origin"], repoDir);
  if (!origin.success) throw new Error("Repository origin unreadable");
  const url = new TextDecoder().decode(origin.stdout).trim();
  const expected = [
    `https://github.com/${repo}`,
    `https://github.com/${repo}.git`,
    `git@github.com:${repo}`,
    `git@github.com:${repo}.git`,
  ];
  if (!expected.some((value) => value.toLowerCase() === url.toLowerCase())) {
    throw new Error("Repository origin does not match the target");
  }
}

async function branchExists(repoDir: string, number: number, run: ReadCommand): Promise<boolean> {
  const patterns = ["agy", "gemini", "claude", "codex"].flatMap((prefix) => [
    `${prefix}/${number}`,
    `${prefix}/${number}-*`,
  ]);
  const local = await run("git", [
    "for-each-ref",
    "--format=%(refname:short)",
    ...patterns.map((name) => `refs/heads/${name}`),
  ], repoDir);
  if (!local.success) throw new Error("Local branch read failed");
  if (new TextDecoder().decode(local.stdout).trim()) return true;
  const remote = await run("git", ["ls-remote", "--heads", "origin", ...patterns], repoDir);
  if (!remote.success) throw new Error("Remote branch read failed");
  return !!new TextDecoder().decode(remote.stdout).trim();
}

/** Branch-only check for callers that already read a complete repository PR list. */
export function githubExistingBranches(
  repoDir: string,
  run: ReadCommand = runRead,
): ReadinessSource["existingWork"] {
  return async (repo, number) => {
    if (!validRepo(repo) || !Number.isSafeInteger(number) || number <= 0) {
      throw new Error("Invalid target");
    }
    await verifyOrigin(repoDir, repo, run);
    return await branchExists(repoDir, number, run);
  };
}

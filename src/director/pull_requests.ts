/** Read-only evidence for a repository pull request run. */
import { object, runGh } from "../backlog-groom/github.ts";
import type { CommandRunner } from "../shared/repos.ts";
import { isCommitSha } from "./branch_target.ts";
import { issueKey } from "./discovery.ts";

export interface PullRequest {
  repository: string;
  number: number;
  title: string;
  /** GitHub's original creation time, including after a pull request is reopened. */
  createdAt?: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  owner: string;
  /** Null means the source repository is unavailable, so repairs cannot be assumed possible. */
  headRepository: string | null;
  headBranch?: string;
  head: string;
  baseBranch: string;
  base: string;
}

function nonempty(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Missing pull request field");
  return value;
}

function parse(value: unknown, repository: string): PullRequest {
  const row = object(value);
  if (!Number.isSafeInteger(row.number) || (row.number as number) < 1) {
    throw new Error("Invalid pull request number");
  }
  if ((row.state !== "open" && row.state !== "closed") || typeof row.draft !== "boolean") {
    throw new Error("Invalid pull request state");
  }
  if (
    row.merged_at !== null &&
    (typeof row.merged_at !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(row.merged_at) ||
      !Number.isFinite(Date.parse(row.merged_at)))
  ) {
    throw new Error("Missing merge evidence");
  }
  if (row.state === "open" && row.merged_at !== null) throw new Error("Inconsistent merge state");
  const head = object(row.head), base = object(row.base);
  const baseRepo = nonempty(object(base.repo).full_name);
  if (baseRepo.toLowerCase() !== repository.toLowerCase()) throw new Error("Wrong repository");
  const result: PullRequest = {
    repository,
    number: row.number as number,
    title: nonempty(row.title),
    ...(typeof row.created_at === "string" ? { createdAt: row.created_at } : {}),
    state: row.merged_at !== null ? "merged" : row.state,
    draft: row.draft,
    owner: nonempty(object(row.user).login),
    headRepository: head.repo === null ? null : nonempty(object(head.repo).full_name),
    ...(head.ref !== undefined ? { headBranch: nonempty(head.ref) } : {}),
    head: nonempty(head.sha),
    baseBranch: nonempty(base.ref),
    base: nonempty(base.sha),
  };
  issueKey({ repo: repository, number: result.number });
  if (!/^[0-9a-f]{40}$/i.test(result.head) || !/^[0-9a-f]{40}$/i.test(result.base)) {
    throw new Error("Invalid pull request commit evidence");
  }
  return result;
}

/** Refuse failed reads, malformed pages and duplicated or out-of-scope rows. */
export function githubPullRequests(runner: CommandRunner = runGh) {
  return {
    async open(repository: string): Promise<PullRequest[]> {
      issueKey({ repo: repository, number: 1 });
      const response = await runner([
        "api",
        `repos/${repository}/pulls?state=open&per_page=100`,
        "--method",
        "GET",
        "--paginate",
        "--slurp",
      ]);
      if (response.code !== 0) throw new Error("Cannot read open pull requests");
      const pages: unknown = JSON.parse(response.stdout);
      if (!Array.isArray(pages) || !pages.length || pages.some((page) => !Array.isArray(page))) {
        throw new Error("Incomplete pull request pages");
      }
      const result = pages.flat().map((item) => parse(item, repository));
      if (
        result.some((item) => item.state !== "open") ||
        new Set(result.map((item) => item.number)).size !== result.length
      ) {
        throw new Error("Inconsistent pull request list");
      }
      return result;
    },
    async read(repository: string, number: number): Promise<PullRequest> {
      issueKey({ repo: repository, number });
      const response = await runner([
        "api",
        `repos/${repository}/pulls/${number}`,
        "--method",
        "GET",
      ]);
      if (response.code !== 0) throw new Error("Cannot read pull request");
      const result = parse(JSON.parse(response.stdout), repository);
      if (result.number !== number) throw new Error("Wrong pull request");
      return result;
    },
    /** PR base metadata can lag the target branch, so always read the current tip separately. */
    async baseTip(repository: string, branch: string): Promise<string> {
      issueKey({ repo: repository, number: 1 });
      if (!branch.trim()) throw new Error("Missing base branch");
      const response = await runner([
        "api",
        `repos/${repository}/commits/${encodeURIComponent(branch)}`,
        "--method",
        "GET",
      ]);
      if (response.code !== 0) throw new Error("Cannot read base branch tip");
      const sha = nonempty(object(JSON.parse(response.stdout)).sha);
      if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error("Invalid base branch tip");
      return sha;
    },
    async compare(repository: string, base: string, head: string): Promise<unknown> {
      issueKey({ repo: repository, number: 1 });
      if (!isCommitSha(base) || !isCommitSha(head)) {
        throw new Error("Invalid comparison commit evidence");
      }
      const response = await runner([
        "api",
        `repos/${repository}/compare/${base}...${head}`,
        "--method",
        "GET",
      ]);
      if (response.code !== 0) throw new Error("Cannot compare commits");
      return object(JSON.parse(response.stdout));
    },
  };
}

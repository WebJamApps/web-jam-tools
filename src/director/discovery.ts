/** Read-only discovery of a Director scope. All evidence must be freshly read on each call. */
export interface IssueRef {
  /** Full Owner/Repo name. */
  repo: string;
  number: number;
}

export interface DirectorIssue {
  ref: IssueRef;
  title: string;
  body: string;
  state: "open" | "closed";
  epic: boolean;
  priority: string | null;
  labels: string[];
}

/** Implementations must reject unreadable, incomplete, or malformed evidence. */
export interface DiscoverySource {
  issue(ref: IssueRef): Promise<DirectorIssue>;
  children(ref: IssueRef): Promise<IssueRef[]>;
  blockers(ref: IssueRef): Promise<IssueRef[]>;
  openIssues(repo: string): Promise<DirectorIssue[]>;
  openEpics(): Promise<DirectorIssue[]>;
}

export function issueKey(ref: IssueRef): string {
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(ref.repo) ||
    !Number.isSafeInteger(ref.number) || ref.number < 1
  ) {
    throw new Error("Invalid issue reference");
  }
  return `${ref.repo.toLowerCase()}#${ref.number}`;
}

/** The caller evaluates descriptions and linked designs; do not guess when several match. */
export async function resolveEpic(
  source: DiscoverySource,
  matches: (issue: DirectorIssue) => Promise<boolean>,
): Promise<
  { kind: "none" | "ambiguous"; candidates: DirectorIssue[] } | {
    kind: "one";
    issue: DirectorIssue;
  }
> {
  const candidates: DirectorIssue[] = [];
  for (const issue of await source.openEpics()) {
    if (issue.state !== "open" || !issue.epic) throw new Error("Invalid Epic search evidence");
    if (await matches(issue)) candidates.push(issue);
  }
  if (candidates.length === 1) return { kind: "one", issue: candidates[0] };
  return { kind: candidates.length ? "ambiguous" : "none", candidates };
}

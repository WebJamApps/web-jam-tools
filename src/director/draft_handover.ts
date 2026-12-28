/**
 * src/director/draft_handover.ts — a standalone draft that Josh hands to Director himself, for
 * example when its author's session is gone ("Handing over a standalone draft" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * The coordinator judges which draft Josh's words name. Everything else is checked here.
 */
import { runGh } from "../backlog-groom/github.ts";
import { requireOwnedRun } from "./authority.ts";
import { issueKey, type IssueRef } from "./discovery.ts";
import { linkedDraft, savedLinks, verifyIssueLink } from "./issue_pr_links.ts";
import { openPrHistory, type PrHistoryReader, referencesIssue } from "./pr_history.ts";
import { type DraftAuthorProof, isOwnDraft } from "./draft_author.ts";
import { DraftHold } from "./draft_publication.ts";
import { type HumanMessage, readHumanMessages } from "./human_messages.ts";
import { DirectorRefusal } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import { checkLocalWork } from "./local_work.ts";
import { JUDGE_AGAIN, signature } from "./pr_attribution.ts";
import { githubPullRequests, type PullRequest } from "./pull_requests.ts";
import { isActive, type RunRecord } from "./record.ts";
import type { QueueItemDecision } from "./review_queue.ts";
import { type DirectorOptions, type ReadUnder, updateRun } from "./run.ts";
import { listRuns, ownershipLockPath, withFileLock } from "./store.ts";

/** Josh's word for one commit. His message stays in the session that he sent it to. */
export interface DraftHandover {
  repository: string;
  number: number;
  headBranch: string;
  head: string;
  author: string;
  sessionId: string;
  messageId: string;
  timestamp: string;
  linkedIssues?: string[];
}

export interface HandoverSource {
  issueHistory?: () => PrHistoryReader;
  open(repository: string): Promise<PullRequest[]>;
  /** The description of each open pull request, by number. */
  bodies(repository: string): Promise<Map<number, string>>;
  /** When GitHub received the commit now on a branch, in milliseconds. */
  receivedAt(repository: string, branch: string, head: string): Promise<number>;
}

async function ghJson(args: string[]): Promise<unknown> {
  const { code, stdout } = await runGh(args);
  if (code !== 0) throw new Error("GitHub cannot be read");
  return JSON.parse(stdout);
}

export function githubHandoverSource(
  open: HandoverSource["open"] = githubPullRequests().open,
): HandoverSource {
  return {
    open,
    async bodies(repository) {
      const args = ["--repo", repository, "--state", "open", "--limit", "1000"];
      const rows = await ghJson(["pr", "list", ...args, "--json", "number,body"]);
      return new Map((rows as Array<{ number: number; body: string }>).map(
        ({ number, body }) => [number, body],
      ));
    },
    async receivedAt(repository, branch, head) {
      const ref = encodeURIComponent(`refs/heads/${branch}`);
      const [latest] = await ghJson(
        ["api", "--method", "GET", `repos/${repository}/activity?ref=${ref}&per_page=1`],
      ) as Array<{ after?: unknown; timestamp?: unknown }>;
      const at = Date.parse(String(latest?.timestamp));
      if (latest?.after !== head || !Number.isFinite(at)) throw new Error("The push is unknown");
      return at;
    },
  };
}

const UNSIGNED = "an author who did not sign it";
const isFor =
  (repository: string, number: number) => (item: Pick<DraftHandover, "repository" | "number">) =>
    item.number === number && item.repository.toLowerCase() === repository.toLowerCase();

/** The handover that covers this draft's commit, if Josh gave one in this run. */
export function handoverFor(
  record: RunRecord,
  pr: PullRequest,
  issues?: IssueRef[],
): DraftHandover | undefined {
  const handover = record.draftHandovers?.filter(isFor(pr.repository, pr.number))
    .find(({ head, headBranch }) => head === pr.head && headBranch === pr.headBranch);
  if (!handover || record.scope.kind === "prs") return handover;
  const link = linkedDraft(record, pr, issues);
  if (
    link &&
    JSON.stringify(handover.linkedIssues) === JSON.stringify(link.issues.map(issueKey).sort())
  ) {
    return handover;
  }
}

/** Repository queues see the whole repository. Issue runs see only their verified drafts. */
async function handoverDrafts(record: RunRecord, source: HandoverSource) {
  const linked = record.scope.kind !== "prs";
  const repos = linked
    ? new Set(savedLinks(record).filter((l) => l.draft && !l.unverified).map((l) => l.repository))
    : [record.scope.repository];
  const history = linked ? (source.issueHistory ?? openPrHistory)() : undefined;
  const drafts = [];
  for (const repo of repos) {
    const [open, bodies] = await Promise.all([source.open(repo), source.bodies(repo)]);
    for (const pr of open) {
      if (!isOwnDraft(pr) || pr.repository.toLowerCase() !== repo.toLowerCase()) continue;
      const body = bodies.get(pr.number) ?? "";
      const link = linked ? linkedDraft(record, pr) : undefined;
      if (history) {
        if (
          !link || link.owners.length ||
          !link.issues.every((ref) => referencesIssue(body, repo, ref))
        ) continue;
        await verifyIssueLink(record, link, history);
      }
      drafts.push({
        pullRequest: pr,
        author: signature(body, "Work") ?? UNSIGNED,
        ...(link ? { link } : {}),
      });
    }
  }
  return drafts;
}

export async function challengeDraftHandover(
  runId: string,
  options: DirectorOptions = {},
  source: HandoverSource = githubHandoverSource(),
) {
  const { identity, record } = await requireOwnedRun(runId, options);
  // Josh's word can come before he resumes the run in the same conversation.
  const since = Math.min(
    ...[record.coordinator, ...record.previousCoordinators].flatMap(({ invocation }) =>
      invocation ? [Date.parse(invocation.timestamp)] : []
    ),
  );
  const messages = (await readHumanMessages(identity, options)).filter((message: HumanMessage) =>
    message.beforeCall !== false && Date.parse(message.timestamp) >= since
  ).slice(-20).map(({ messageId, timestamp, text }) => ({ messageId, timestamp, text }));
  const drafts = await handoverDrafts(record, source);
  const digest = await invocationDigest(
    JSON.stringify([runId, identity.sessionId, messages, drafts]),
  );
  const { tool, sessionId } = identity;
  return { runId, tool, sessionId, messages, drafts, digest };
}

/** Save Josh's handover of the one draft that his message names. */
export async function attestDraftHandover(
  runId: string,
  input: unknown,
  options: DirectorOptions = {},
  source: HandoverSource = githubHandoverSource(),
) {
  const { digest, messageId, fits, ...extra } = (input ?? {}) as Record<string, unknown>;
  if (
    typeof digest !== "string" || typeof messageId !== "string" || !Array.isArray(fits) ||
    Object.keys(extra).length
  ) throw new Error("Name Josh's message and every open draft that fits it");
  const { record: { coordinator: owner } } = await requireOwnedRun(runId, options);
  const current = await challengeDraftHandover(runId, options, source);
  if (current.digest !== digest) {
    throw new DirectorRefusal("conflict", "Josh's messages or the drafts changed; read them again");
  }
  const message = current.messages.find((item) => item.messageId === messageId);
  const matches = (fit: unknown) =>
    current.drafts.filter(({ pullRequest: pr }) =>
      fit === pr.number || fit === `${pr.repository}#${pr.number}`
    );
  const choices = [...new Set(fits)].map(matches);
  if (!message || choices.some((choice) => !choice.length)) {
    throw new Error("The message or a draft is not in the current list");
  }
  const named = [...new Set(choices.flat())];
  if (named.length !== 1) {
    const crossRepo = new Set(named.map(({ pullRequest }) => pullRequest.repository)).size > 1;
    const names = named.map(({ pullRequest }) =>
      `${crossRepo ? pullRequest.repository + "#" : ""}${pullRequest.number} "${pullRequest.title}"`
    );
    throw new DirectorRefusal(
      "conflict",
      `${names.length ? "Several drafts fit" : "No open draft fits"}; ask Josh which one he means${
        names.length ? `: ${names.join(", ")}` : ""
      }`,
    );
  }
  const [{ pullRequest: pr, author, link }] = named;
  // The branch can have carried an earlier draft, so Josh's words cannot be about a newer one.
  const sentAt = Date.parse(message.timestamp), openedAt = Date.parse(pr.createdAt ?? "");
  if (!Number.isFinite(openedAt)) {
    throw new DraftHold("GitHub's record of when it was opened cannot be read");
  }
  // GitHub gives whole seconds, so an event in the same second could be the later of the two.
  if (openedAt + 1000 > sentAt) {
    throw new DraftHold("it was opened after Josh's message; ask him again");
  }
  const received = await source.receivedAt(pr.repository, pr.headBranch!, pr.head).catch(() => {
    throw new DraftHold("GitHub's record of when this commit arrived cannot be read");
  });
  if (received + 1000 > sentAt) {
    throw new DraftHold("its latest commit arrived after Josh's message; ask him again");
  }
  const { remains } = await checkLocalWork(pr, [pr.head], current, options, {
    repairs: true,
  });
  const handover: DraftHandover = {
    repository: pr.repository,
    number: pr.number,
    headBranch: pr.headBranch!,
    head: pr.head,
    author,
    sessionId: current.sessionId,
    messageId,
    timestamp: message.timestamp,
    ...(link ? { linkedIssues: link.issues.map(issueKey).sort() } : {}),
  };
  // No new issue or PR claim may slip between the live ownership check and the save.
  await withFileLock(ownershipLockPath(options), async () => {
    await requireUnclaimedDraft(handover, options);
    await updateRun(
      runId,
      (record) => {
        if (link && JSON.stringify(linkedDraft(record, pr)) !== JSON.stringify(link)) {
          throw new DraftHold("The linked draft changed during handover");
        }
        return {
          ...record,
          draftHandovers: [
            ...(record.draftHandovers ?? []).filter((item) =>
              !isFor(pr.repository, pr.number)(item)
            ),
            handover,
          ],
        };
      },
      options,
      owner,
    );
  }, options);
  return {
    handedOver: { number: pr.number, title: pr.title, author, head: pr.head },
    unpublishedWork: remains
      ? "None was found in its checkout"
      : "Unknown, because no checkout of its branch remains on this computer",
  };
}

async function requireUnclaimedDraft(handover: DraftHandover, options: DirectorOptions) {
  const same = isFor(handover.repository, handover.number);
  const issues = new Set(handover.linkedIssues);
  for (const run of await listRuns(options)) {
    if (!("record" in run)) throw new DraftHold("a saved Director run cannot be read");
    const { assignments, repairCheckouts = [] } = run.record;
    if (
      assignments.some((item) => {
        if (!isActive(item)) return false;
        if (item.targetKind === "pr") return same(item);
        return issues.has(item.key.toLowerCase()) ||
          (item.pullRequest &&
            same({ repository: item.repository, number: item.pullRequest.number }));
      }) ||
      repairCheckouts.some((item) => same(item) && !["consumed", "cancelled"].includes(item.status))
    ) throw new DraftHold("Director is already working on it");
  }
}

/** The checkouts where Director's own repair of this pull request is still under way. */
export function repairsUnderWay(record: RunRecord, pr: PullRequest): string[] {
  const same = isFor(pr.repository, pr.number);
  const active = record.assignments.filter((item) =>
    isActive(item) && item.targetKind === "pr" && same(item)
  ).map((item) => item.prAction?.worktree);
  return (record.repairCheckouts ?? []).filter((item) =>
    same(item) && item.status !== "cancelled" &&
    (item.status !== "consumed" || active.includes(item.path))
  ).map(({ path }) => path);
}

/** Repeat the local checks on a saved handover, whether or not Director has repaired it since. */
export async function verifyDraftHandover(
  pr: PullRequest,
  handover: DraftHandover,
  coordinator: Pick<RunRecord["coordinator"], "tool" | "sessionId">,
  options: DirectorOptions,
  working: string[] = [],
): Promise<{ proof: DraftAuthorProof; checkouts: string[] }> {
  if (handover.headBranch !== pr.headBranch || !isOwnDraft(pr)) {
    throw new DraftHold("its branch changed after Josh handed it over");
  }
  const { checkouts } = await checkLocalWork(pr, [pr.head, handover.head], coordinator, options, {
    working,
  });
  const digest = await invocationDigest(JSON.stringify(handover));
  return {
    proof: { author: handover.author, head: handover.head, digest, handover },
    checkouts,
  };
}

/** How the queue begins the reason for each draft that stays with its author. */
export const DRAFT_HELD = "The draft stays with its author: ";
/** Reasons that the coordinator settles, or that are not about a standalone draft. */
export const NOT_JUDGED = "its contributors have not been judged";
export const WORKER_DRAFT = "Director cannot confirm that its worker published the latest commit";

/**
 * Name each held standalone draft and its author once in a run, for Josh. The queue stands without
 * this, so an unreadable description only puts the notice off until the next check. `owner` held
 * the run before the queue was read.
 */
export async function heldDraftNotices(
  runId: string,
  owner: ReadUnder,
  items: readonly QueueItemDecision[],
  options: DirectorOptions = {},
  source: HandoverSource = githubHandoverSource(),
): Promise<string[]> {
  const held = items.filter(({ action, reason }) =>
    action === "blocked" && reason.startsWith(DRAFT_HELD) &&
    ![NOT_JUDGED, JUDGE_AGAIN, WORKER_DRAFT].includes(reason.slice(DRAFT_HELD.length))
  );
  if (!held.length) return [];
  const { record } = await requireOwnedRun(runId, options);
  const key = (item: QueueItemDecision) => `${item.repository.toLowerCase()}#${item.number}`;
  const fresh = held.filter((item) => !record.draftNotices?.includes(key(item)));
  const notices: string[] = [], sent: string[] = [];
  for (const repo of new Set(fresh.map((item) => item.repository))) {
    const tracked = record.scope.kind === "prs"
      ? record.pullRequests?.map(({ pullRequest }) => pullRequest)
      : await source.open(repo).catch(() => undefined);
    if (!tracked) continue;
    const bodies = await source.bodies(repo).catch(() => undefined);
    for (const item of fresh.filter((item) => item.repository === repo)) {
      const pr = tracked.find(isFor(repo, item.number));
      if (
        !pr || !isOwnDraft(pr) || handoverFor(record, pr) ||
        (record.scope.kind !== "prs" && !linkedDraft(record, pr))
      ) continue;
      const name = `${repo.split("/")[1]}#${pr.number} "${pr.title}"`;
      if (!bodies) {
        notices.push(
          `GitHub did not show who wrote the held draft ${name}. The next queue check tries again.`,
        );
        continue;
      }
      const author = signature(bodies.get(item.number) ?? "", "Work") ?? UNSIGNED;
      notices.push(
        `${name} stays with ${author}: ${
          item.reason.slice(DRAFT_HELD.length)
        }. Josh can hand it over by naming it here.`,
      );
      sent.push(key(item));
    }
  }
  if (!sent.length) return notices;
  await updateRun(
    runId,
    (current) => ({
      ...current,
      draftNotices: [...new Set([...current.draftNotices ?? [], ...sent])],
    }),
    options,
    owner,
  );
  return notices;
}

/**
 * src/director/draft_handover.ts — a standalone draft that Josh hands to Director himself, for
 * example when its author's session is gone ("Handing over a standalone draft" in
 * `skills/director/design.md`).
 *
 * The coordinator judges which draft Josh's words name. Everything else is checked here.
 */
import { runGh } from "../backlog-groom/github.ts";
import { requireOwnedRun } from "./authority.ts";
import { issueKey, type IssueRef } from "./discovery.ts";
import {
  type IssuePrLink,
  linkedDraft,
  savedLink,
  savedLinks,
  stillSelected,
  verifyIssueLink,
} from "./issue_pr_links.ts";
import { openPrHistory, type PrHistoryReader, referencesIssue } from "./pr_history.ts";
import { type DraftAuthorProof, isOwnDraft } from "./draft_author.ts";
import { DraftHold } from "./draft_publication.ts";
import {
  type HumanMessage,
  readConversation,
  type ShownText,
  stopsEverything,
} from "./human_messages.ts";
import { DirectorRefusal } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import { checkLocalWork } from "./local_work.ts";
import { JUDGE_AGAIN, signature } from "./pr_attribution.ts";
import { githubPullRequests, type PullRequest } from "./pull_requests.ts";
import { isActive, type RunRecord } from "./record.ts";
import type { QueueItemDecision } from "./review_queue.ts";
import { type DirectorOptions, type ReadUnder, updateRun } from "./run.ts";
import { listRuns, ownershipLockPath, withFileLock } from "./store.ts";

/** Reference to a coordinator question that Josh answered, without saving its text. */
export interface DraftHandoverQuestionRef {
  digest: string;
  timestamp: string;
}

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
  question?: DraftHandoverQuestionRef;
  linkedIssues?: string[];
}

export interface HandoverQuestion {
  digest: string;
  timestamp: string;
  text: string;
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

interface HandoverCandidate {
  pullRequest: PullRequest;
  author: string;
  link?: IssuePrLink;
}

interface DraftRef {
  repository: string;
  number: number;
  title?: string;
}

interface DraftProblem extends DraftRef {
  reason: string;
}

interface TurnQuestions {
  allCoordinator: boolean;
  validTimes: boolean;
  questions: HandoverQuestion[];
}

interface ParsedFit {
  repository?: string;
  number: number;
  raw: number | string;
}

const bareReply = (reply: string) =>
  reply.toLowerCase().replace(/['’]/g, "").replace(/[\s.,!?]+/g, " ")
    .replace(/\b(?:please|thanks|thank you|ok|okay)\b/g, "").replace(/ +/g, " ").trim();

const WHOLE_REFUSAL =
  /^(?:(?:no|nope|nah)(?: |$))*(?:(?:no|nope|nah)|none(?: of them)?|neither(?: of them)?|not yet|hold off|wait|cancel|stop|never ?mind|forget (?:it|that)|scratch that|(?:dont|do not) (?:do it|proceed|hand(?: them| it)? over|take(?: them| it)? over)|leave (?:it|them|that|those)(?: alone| with (?:its|their) authors?)?|skip (?:it|them|that|those))(?: for now)?$/;

const POSITIVE_NO_PHRASE =
  /^(?:no\s+(?:problem|worries|issue|issues|trouble|objection|objections)|not\s+a\s+problem)\b/i;

function isHandoverRefusal(text: string): boolean {
  const answer = bareReply(text);
  return answer.length > 0 && (WHOLE_REFUSAL.test(answer) || stopsEverything(answer));
}

// A negative reply replaces the offer. Only an affirmative instruction in a
// separate clause can select drafts; references inside a refusal grant nothing.
function affirmativeSelection(text: string): string | undefined {
  const reply = text.trim().replace(
    /^(?:(?:ok(?:ay)?|well|actually|sorry|thanks?|thank you|please)[ ,]+)+/i,
    "",
  ).replace(POSITIVE_NO_PHRASE, "");
  const exclusion =
    /\b(?:no|nope|nah|not|never|don['’]?t|skip|leave|wait|except|exclude|keep|hold)\b/i;
  if (!exclusion.test(reply) && !/\b(?:only|just)\b/i.test(reply)) return undefined;
  const clauses = reply.split(
    /(?:[,;.!?\n]|\b(?:but|and|instead)\b)\s*(?=(?:please\s+)?(?:only|just|hand|take|skip|leave|wait|except|exclude|keep|hold|not|no|don['’]?t|do\s+not)\b)/i,
  );
  return clauses.filter((clause) =>
    !exclusion.test(clause) &&
    /^(?:please\s+)?(?:only|just|(?:hand|take)\s+over)\b/i.test(clause.trim())
  ).join("\n");
}

const isWordChar = (ch: string | undefined) => !!ch && /[A-Za-z0-9_]/.test(ch);

const COMMON_TITLE_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "onto",
  "over",
  "under",
  "about",
  "after",
  "before",
  "when",
  "where",
  "while",
  "only",
  "just",
  "also",
  "then",
  "than",
  "more",
  "most",
  "some",
  "each",
  "every",
  "both",
  "all",
  "any",
  "one",
  "two",
  "three",
  "four",
  "five",
  "first",
  "second",
  "third",
  "last",
  "next",
  "new",
  "old",
  "own",
  "its",
  "their",
  "them",
  "they",
  "these",
  "those",
  "you",
  "your",
  "our",
  "his",
  "her",
  "are",
  "was",
  "were",
  "been",
  "being",
  "have",
  "has",
  "had",
  "does",
  "did",
  "will",
  "would",
  "should",
  "could",
  "can",
  "may",
  "might",
  "must",
  "not",
  "now",
  "yet",
  "still",
  "too",
  "out",
  "off",
  "back",
  "here",
  "there",
  "same",
  "other",
  "such",
  "good",
  "fine",
  "sure",
  "yes",
  "yeah",
  "yep",
  "okay",
  "please",
  "thanks",
  "thank",
  "sounds",
  "correct",
  "right",
  "great",
  "looks",
  "seems",
  "draft",
  "drafts",
  "pull",
  "request",
  "requests",
  "issue",
  "issues",
  "branch",
  "commit",
  "commits",
  "change",
  "changes",
  "update",
  "updates",
  "fix",
  "fixes",
  "fixed",
  "add",
  "adds",
  "added",
  "make",
  "makes",
  "use",
  "uses",
  "using",
  "keep",
  "keeps",
  "work",
  "works",
  "working",
  "hand",
  "hands",
  "take",
  "takes",
  "pick",
  "move",
  "run",
  "runs",
  "director",
  "repo",
  "repository",
  "option",
  "choice",
  "listed",
  "list",
  "check",
  "checks",
  "test",
  "tests",
  "ready",
  "open",
  "closed",
  "approve",
  "approved",
  "proceed",
  "ahead",
  "continue",
  "finish",
  "finished",
  "done",
  "allow",
  "accept",
  "refuse",
  "stop",
  "wait",
  "skip",
  "leave",
  "alone",
]);

const AUTHOR_GENERIC_WORDS = new Set(["code", "gpt", "pro", "high", "low", "medium", "xhigh"]);

const URL_OR_REPO_REF =
  /(?:https?:\/\/|github\.com\/)\S+|[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?#\d+/gi;
// Bare numbers need a draft context or a direct list. Carry that context
// only across list separators, never across a progress report or a sentence.
function namesNumber(text: string, num: string): boolean {
  for (const raw of text.split("\n")) {
    const line = raw.replace(/^\s*\d+[.)]\s+/, "").replace(URL_OR_REPO_REF, " ");
    let previousEnd: number | undefined;
    for (const match of line.matchAll(/(?<![\w.])((?:pr|draft)|#)?(\d+)(?!\w|\.\d)/gi)) {
      const before = line.slice(0, match.index);
      const end = match.index + match[0].length;
      const inList = previousEnd !== undefined &&
        /^(?:[,/&]|(?:,\s*)?(?:and|or|plus|&))$/i.test(before.slice(previousEnd).trim());
      const introduced =
        /\b(?:(?:prs?|drafts?)(?:\s+numbers?)?|(?:hand|take)\s+over|only|just|yes,?\s+and)\s*:?\s*$/i
          .test(before);
      const direct = !before.trim();
      const after = line.slice(end);
      const reference = !!match[1] || ((introduced || inList || direct) &&
        /^\s*(?:$|[,/&?!;:"']|\.(?:\s|$)|\b(?:and|or|plus|too|please|only|as well)\b)/i.test(
          after,
        ));
      if (reference && match[2] === num) return true;
      previousEnd = reference ? end : undefined;
    }
  }
  return false;
}

/** Match a draft title case-insensitively on non-word boundaries without building a RegExp. */
function containsTitle(haystack: string, title: string): boolean {
  const needle = title.trim().toLowerCase();
  if (needle.length < 4) return false;
  const lower = haystack.toLowerCase();
  let from = 0;
  while (from <= lower.length - needle.length) {
    const at = lower.indexOf(needle, from);
    if (at < 0) return false;
    const before = at > 0 ? lower[at - 1] : undefined;
    const after = at + needle.length < lower.length ? lower[at + needle.length] : undefined;
    if (!isWordChar(before) && !isWordChar(after)) return true;
    from = at + 1;
  }
  return false;
}

/** Whether a coordinator question or operator message explicitly names this draft. */
function textNamesNumber(
  text: string,
  ref: DraftRef,
  crossRepo: boolean,
): boolean {
  const repoFull = ref.repository.toLowerCase();
  const repoShort = repoFull.split("/").at(-1) ?? repoFull;
  const num = String(ref.number);

  // 1. Explicit #N or repo#N references. Never match numbered list bullets like "1.".
  const hashRefs = /(?:^|[^\w/.-])((?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+)?#(\d+)(?!\d)/g;
  for (const match of text.matchAll(hashRefs)) {
    if (match[2] !== num) continue;
    const prefix = match[1]?.toLowerCase();
    if (prefix) {
      if (prefix === repoFull || prefix === repoShort) return true;
    } else if (!crossRepo) {
      return true;
    }
  }

  // 2. GitHub pull request URLs: github.com/owner/repo/pull/N
  const urlRefs = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?!\d)/gi;
  for (const match of text.matchAll(urlRefs)) {
    if (match[2] === num && match[1].toLowerCase() === repoFull) return true;
  }

  // 3. Attached PR numbers and context-bound plain lists.
  return !crossRepo && namesNumber(text, num);
}

function textNamesDraft(text: string, ref: DraftRef, crossRepo: boolean): boolean {
  return textNamesNumber(text, ref, crossRepo) || !!ref.title && containsTitle(text, ref.title);
}

function matchesDescription(text: string, pr: DraftRef, author?: string): boolean {
  const lower = text.toLowerCase();
  const words = new Set(lower.split(/[^a-z0-9]+/).filter(Boolean));
  if (author && author !== UNSIGNED) {
    const authorTokens = author.toLowerCase().split(/[^a-z0-9]+/).filter((token) =>
      token.length >= 3 && !/^\d+$/.test(token) &&
      !AUTHOR_GENERIC_WORDS.has(token) && !COMMON_TITLE_WORDS.has(token)
    );
    if (authorTokens.some((token) => words.has(token))) return true;
  }
  if (pr.title) {
    const titleWords = pr.title.toLowerCase().split(/[^a-z0-9]+/).filter((token) =>
      token.length >= 3 && !/^\d+$/.test(token) && !COMMON_TITLE_WORDS.has(token)
    );
    if (titleWords.some((token) => words.has(token))) return true;
  }
  return false;
}

function parseFit(fit: unknown): ParsedFit | null {
  if (typeof fit === "number" && Number.isInteger(fit) && fit >= 1) {
    return { number: fit, raw: fit };
  }
  if (typeof fit === "string") {
    const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(fit);
    if (match) return { repository: match[1], number: Number(match[2]), raw: fit };
  }
  return null;
}

function sameSavedReply(
  existing: DraftHandover | undefined,
  messageId: string,
  sessionId: string,
  question?: DraftHandoverQuestionRef,
): boolean {
  return !!existing && existing.messageId === messageId && existing.sessionId === sessionId &&
    (existing.question?.digest ?? undefined) === (question?.digest ?? undefined);
}

/** Repository queues see the whole repository. Issue runs see only their verified drafts. */
async function handoverDrafts(
  record: RunRecord,
  source: HandoverSource,
): Promise<{ drafts: HandoverCandidate[]; problems: DraftProblem[] }> {
  const linked = record.scope.kind !== "prs";
  const repos = linked
    ? new Set(savedLinks(record).filter((l) => l.draft).map((l) => l.repository))
    : [record.scope.repository];
  const history = linked ? (source.issueHistory ?? openPrHistory)() : undefined;
  const drafts: HandoverCandidate[] = [];
  const problems: DraftProblem[] = [];
  for (const repo of repos) {
    const [open, bodies] = await Promise.all([source.open(repo), source.bodies(repo)]);
    for (const pr of open) {
      if (!isOwnDraft(pr) || pr.repository.toLowerCase() !== repo.toLowerCase()) continue;
      const body = bodies.get(pr.number) ?? "";
      const link = linked ? linkedDraft(record, pr) : undefined;
      if (history) {
        if (!link) {
          const saved = savedLink(record, repo, pr.number);
          if (saved && saved.draft && stillSelected(record, saved)) {
            if (saved.owners.length) {
              problems.push({
                repository: repo,
                number: pr.number,
                title: pr.title,
                reason: "Director is already working on it",
              });
              continue;
            }
            let reason: string | undefined;
            try {
              await verifyIssueLink(record, saved, history);
            } catch (error) {
              reason = error instanceof Error ? error.message : String(error);
            }
            if (!reason && saved.unverified) {
              const queueItems =
                (record.reviewQueue as { items?: QueueItemDecision[] } | undefined)?.items ?? [];
              reason = queueItems.find((item) =>
                item.number === pr.number &&
                item.repository.toLowerCase() === repo.toLowerCase() &&
                item.action === "blocked" && item.reason
              )?.reason ?? "The issue link is unverified. Refresh the review queue";
            }
            problems.push({
              repository: repo,
              number: pr.number,
              title: pr.title,
              reason: reason ?? "The issue link changed or is ambiguous. Refresh the review queue",
            });
          }
          continue;
        }
        if (link.owners.length) {
          problems.push({
            repository: repo,
            number: pr.number,
            title: pr.title,
            reason: "Director is already working on it",
          });
          continue;
        }
        if (!link.issues.every((ref) => referencesIssue(body, repo, ref))) {
          problems.push({
            repository: repo,
            number: pr.number,
            title: pr.title,
            reason: "The issue link changed or is ambiguous. Refresh the review queue",
          });
          continue;
        }
        try {
          await verifyIssueLink(record, link, history);
        } catch (error) {
          problems.push({
            repository: repo,
            number: pr.number,
            title: pr.title,
            reason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
      }
      drafts.push({
        pullRequest: pr,
        author: signature(body, "Work") ?? UNSIGNED,
        ...(link ? { link } : {}),
      });
    }
  }
  return { drafts, problems };
}

async function readHandoverConversation(
  identity: Awaited<ReturnType<typeof requireOwnedRun>>["identity"],
  since: number,
  options: DirectorOptions,
) {
  const conversation = await (options.readConversation ?? readConversation)(identity, options);
  const messages: Array<{ messageId: string; timestamp: string; text: string }> = [];
  const questions: HandoverQuestion[] = [];
  const turnQuestions = new Map<string, TurnQuestions>();
  let previous: HumanMessage | undefined;
  let shownSincePrevious: ShownText[] = [];
  for (const item of conversation) {
    if ("shown" in item) {
      if (!item.shown.trim()) continue;
      shownSincePrevious.push(item);
      continue;
    }
    const msg = item.josh;
    const sentAt = Date.parse(msg.timestamp);
    const prevAt = previous ? Date.parse(previous.timestamp) : undefined;
    if (msg.beforeCall !== false && Number.isFinite(sentAt) && sentAt >= since) {
      const allCoordinator = shownSincePrevious.length > 0 &&
        shownSincePrevious.every((entry) => entry.coordinator);
      const validTimes = shownSincePrevious.every((entry) =>
        Number.isFinite(entry.sentAt) && entry.sentAt >= since && entry.sentAt <= sentAt &&
        (prevAt === undefined || entry.sentAt >= prevAt)
      );
      const turnList: HandoverQuestion[] = [];
      if (allCoordinator && validTimes) {
        for (const entry of shownSincePrevious) {
          const timestamp = new Date(entry.sentAt).toISOString();
          const digest = await invocationDigest(
            JSON.stringify([identity.sessionId, timestamp, entry.shown]),
          );
          const q = { digest, timestamp, text: entry.shown };
          turnList.push(q);
          // Only coordinator messages that preceded a verified human message enter `questions`
          // and the challenge digest, so status lines shown between challenge and attest never
          // invalidate the handover.
          questions.push(q);
        }
      }
      turnQuestions.set(msg.messageId, { allCoordinator, validTimes, questions: turnList });
      messages.push({ messageId: msg.messageId, timestamp: msg.timestamp, text: msg.text });
    }
    previous = msg;
    shownSincePrevious = [];
  }
  return {
    messages: messages.slice(-20),
    questions: questions.slice(-20),
    turnQuestions,
  };
}

async function readChallengeState(
  runId: string,
  options: DirectorOptions,
  source: HandoverSource,
) {
  const { identity, record } = await requireOwnedRun(runId, options);
  // Josh's word can come before he resumes the run in the same conversation.
  const since = Math.min(
    ...[record.coordinator, ...record.previousCoordinators].flatMap(({ invocation }) =>
      invocation ? [Date.parse(invocation.timestamp)] : []
    ),
  );
  const { messages, questions, turnQuestions } = await readHandoverConversation(
    identity,
    since,
    options,
  );
  const { drafts, problems } = await handoverDrafts(record, source);
  // Hash Josh's verified messages, the coordinator questions that preceded them, and the current
  // drafts and problems. Coordinator text shown after Josh's latest message is omitted so status
  // lines written between challenge and attest never invalidate the handover.
  const digest = await invocationDigest(
    JSON.stringify([runId, identity.sessionId, messages, questions, drafts, problems]),
  );
  const { tool, sessionId } = identity;
  return {
    record,
    runId,
    tool,
    sessionId,
    messages,
    questions,
    drafts,
    problems,
    turnQuestions,
    digest,
  };
}

export async function challengeDraftHandover(
  runId: string,
  options: DirectorOptions = {},
  source: HandoverSource = githubHandoverSource(),
) {
  const { runId: id, tool, sessionId, messages, questions, drafts, problems, digest } =
    await readChallengeState(runId, options, source);
  return { runId: id, tool, sessionId, messages, questions, drafts, problems, digest };
}

/** Save Josh's handover of one or more drafts that his message names or answers a question for. */
export async function attestDraftHandover(
  runId: string,
  input: unknown,
  options: DirectorOptions = {},
  source: HandoverSource = githubHandoverSource(),
) {
  const { digest, messageId, fits, several, question, ...extra } = (input ?? {}) as Record<
    string,
    unknown
  >;
  if (
    typeof digest !== "string" || typeof messageId !== "string" || !Array.isArray(fits) ||
    (several !== undefined && typeof several !== "boolean") ||
    (question !== undefined && (typeof question !== "string" || !question.trim())) ||
    Object.keys(extra).length
  ) throw new Error("Name Josh's message and every open draft that fits it");
  const allowSeveral = several === true;
  const { record: { coordinator: owner } } = await requireOwnedRun(runId, options);
  const current = await readChallengeState(runId, options, source);
  if (current.digest !== digest) {
    throw new DirectorRefusal("conflict", "Josh's messages or the drafts changed; read them again");
  }
  const message = current.messages.find((item) => item.messageId === messageId);
  if (!message) {
    throw new Error("The message or a draft is not in the current list");
  }

  let verifiedQuestion: HandoverQuestion | undefined;
  let questionRef: DraftHandoverQuestionRef | undefined;
  if (question !== undefined) {
    const turn = current.turnQuestions.get(messageId);
    verifiedQuestion = turn?.allCoordinator && turn.validTimes
      ? turn.questions.find((item) => item.digest === question)
      : undefined;
    if (!verifiedQuestion) {
      throw new DraftHold(
        "The coordinator question Josh answered cannot be verified in this session",
      );
    }
    if (isHandoverRefusal(message.text)) {
      throw new DraftHold("Josh's reply declined the handover");
    }
    questionRef = { digest: verifiedQuestion.digest, timestamp: verifiedQuestion.timestamp };
  } else if (isHandoverRefusal(message.text)) {
    throw new DraftHold("Josh's reply declined the handover");
  }

  if (fits.length === 0) {
    throw new DirectorRefusal("conflict", "No open draft fits; ask Josh which one he means");
  }

  const parsedFits = fits.map(parseFit);
  if (parsedFits.some((item) => !item)) {
    throw new Error("The message or a draft is not in the current list");
  }

  type ResolvedTarget =
    | { key: string; parsed: ParsedFit; candidate: HandoverCandidate }
    | { key: string; parsed: ParsedFit; candidate?: undefined; problem?: DraftProblem };

  const formatTargets = (
    list: Array<{ repository: string; number: number; title?: string }>,
  ) => {
    const crossRepo = new Set(list.map((item) => item.repository.toLowerCase())).size > 1;
    return list.map((item) =>
      `${crossRepo ? item.repository + "#" : ""}${item.number}${
        item.title ? ` "${item.title}"` : ""
      }`
    );
  };

  const resolved: ResolvedTarget[] = [];
  const seenKeys = new Set<string>();
  const defaultRepo = current.record.scope.repository;
  for (const parsed of parsedFits as ParsedFit[]) {
    const matchingDrafts = current.drafts.filter(({ pullRequest: pr }) =>
      parsed.repository
        ? pr.number === parsed.number &&
          pr.repository.toLowerCase() === parsed.repository.toLowerCase()
        : pr.number === parsed.number
    );
    const matchingProblems = current.problems.filter((item) =>
      parsed.repository
        ? item.number === parsed.number &&
          item.repository.toLowerCase() === parsed.repository.toLowerCase()
        : item.number === parsed.number
    );
    const combined = [
      ...matchingDrafts.map(({ pullRequest }) => ({
        repository: pullRequest.repository,
        number: pullRequest.number,
        title: pullRequest.title,
      })),
      ...matchingProblems.map((p) => ({
        repository: p.repository,
        number: p.number,
        title: p.title,
      })),
    ];
    if (combined.length > 1) {
      const names = formatTargets(combined);
      throw new DirectorRefusal(
        "conflict",
        `Several drafts fit; ask Josh which one he means: ${names.join(", ")}`,
      );
    }
    if (matchingDrafts.length === 1) {
      const candidate = matchingDrafts[0];
      const key =
        `${candidate.pullRequest.repository.toLowerCase()}#${candidate.pullRequest.number}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        resolved.push({ key, parsed, candidate });
      }
      continue;
    }
    if (matchingProblems.length === 1) {
      const problem = matchingProblems[0];
      const key = `${problem.repository.toLowerCase()}#${problem.number}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        resolved.push({ key, parsed, problem });
      }
      continue;
    }
    if (!allowSeveral) {
      throw new Error("The message or a draft is not in the current list");
    }
    const repoKey = (parsed.repository ?? defaultRepo).toLowerCase();
    const key = `${repoKey}#${parsed.number}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      resolved.push({ key, parsed });
    }
  }

  if (!allowSeveral && resolved.length !== 1) {
    const named = resolved.map((item) =>
      item.candidate
        ? {
          repository: item.candidate.pullRequest.repository,
          number: item.candidate.pullRequest.number,
          title: item.candidate.pullRequest.title,
        }
        : {
          repository: item.problem?.repository ?? item.parsed.repository ?? defaultRepo,
          number: item.parsed.number,
          title: item.problem?.title,
        }
    );
    const names = formatTargets(named);
    throw new DirectorRefusal(
      "conflict",
      `${names.length ? "Several drafts fit" : "No open draft fits"}; ask Josh which one he means${
        names.length ? `: ${names.join(", ")}` : ""
      }`,
    );
  }
  if (!allowSeveral && !resolved[0].candidate) {
    if (resolved[0].problem) throw new DraftHold(resolved[0].problem.reason);
    throw new Error("The message or a draft is not in the current list");
  }

  const reposForNumber = (num: number) => {
    const repos = new Set<string>();
    for (const { pullRequest } of current.drafts) {
      if (pullRequest.number === num) repos.add(pullRequest.repository.toLowerCase());
    }
    for (const problem of current.problems) {
      if (problem.number === num) repos.add(problem.repository.toLowerCase());
    }
    for (const link of savedLinks(current.record)) {
      if (link.number === num) repos.add(link.repository.toLowerCase());
    }
    return repos.size > 1;
  };

  const selection = affirmativeSelection(message.text);
  const reply = selection ?? message.text;
  const restricted = selection !== undefined;
  const names = (ref: DraftRef) => textNamesDraft(reply, ref, reposForNumber(ref.number));
  if (restricted || (!verifiedQuestion && allowSeveral)) {
    const anyNamed = resolved.some((item) =>
      names(
        item.candidate ? item.candidate.pullRequest : item.problem ?? {
          repository: item.parsed.repository ?? defaultRepo,
          number: item.parsed.number,
        },
      )
    );
    if (!anyNamed) {
      throw new DraftHold(
        restricted
          ? "Josh's reply declined the handover"
          : "Name the question that Josh answered so Director can verify which drafts were shown",
      );
    }
  }

  if (!verifiedQuestion && !allowSeveral) {
    // The coordinator's fits are a claim, not the set of possible matches.
    // Include held drafts so a missing issue link cannot make a word unique.
    const all: Array<{ ref: DraftRef; author?: string }> = [
      ...current.drafts.map(({ pullRequest, author }) => ({ ref: pullRequest, author })),
      ...current.problems.map((ref) => ({ ref })),
    ];
    let matches = all.filter(({ ref }) => textNamesNumber(reply, ref, reposForNumber(ref.number)));
    if (!matches.length) {
      matches = all.filter(({ ref }) => ref.title && containsTitle(reply, ref.title));
    }
    if (!matches.length) {
      matches = all.filter(({ ref, author }) => matchesDescription(reply, ref, author));
    }
    if (matches.length > 1) {
      throw new DirectorRefusal(
        "conflict",
        "Several drafts fit; ask Josh which one he means: " +
          formatTargets(matches.map(({ ref }) => ref)).join(", "),
      );
    }
    const selected = resolved[0].candidate!.pullRequest;
    if (matches.length && !isFor(selected.repository, selected.number)(matches[0].ref)) {
      throw new DraftHold(
        "The selected draft does not match Josh's message; ask him which one he means",
      );
    }
    if (!matches.length) {
      throw new DraftHold(
        "Name the question that Josh answered so Director can verify which drafts were shown",
      );
    }
  }

  const sentAt = Date.parse(message.timestamp);

  const handedOver: Array<{
    repository: string;
    number: number;
    title: string;
    author: string;
    head: string;
    unpublishedWork: string;
  }> = [];
  const alreadyHandedOver: Array<{
    repository: string;
    number: number;
    title: string;
    author: string;
    head: string;
  }> = [];
  const held: Array<{
    draft: number | string;
    repository?: string;
    number: number;
    title?: string;
    reason: string;
  }> = [];

  for (const target of resolved) {
    if (!target.candidate) {
      const repo = target.parsed.repository ?? target.problem?.repository ?? defaultRepo;
      const crossRepo = reposForNumber(target.parsed.number);
      const ref = { repository: repo, number: target.parsed.number, title: target.problem?.title };
      const namedByQuestion = verifiedQuestion
        ? textNamesDraft(verifiedQuestion.text, ref, crossRepo)
        : false;
      const namedByMessage = names(ref);
      if (restricted && !namedByMessage) {
        held.push({
          draft: target.parsed.raw,
          ...(target.parsed.repository ? { repository: target.parsed.repository } : {}),
          number: target.parsed.number,
          ...(target.problem?.title ? { title: target.problem.title } : {}),
          reason: "Josh's reply did not name it",
        });
        continue;
      }
      if (verifiedQuestion && !namedByQuestion && !namedByMessage) {
        held.push({
          draft: target.parsed.raw,
          ...(target.parsed.repository ? { repository: target.parsed.repository } : {}),
          number: target.parsed.number,
          ...(target.problem?.title ? { title: target.problem.title } : {}),
          reason: "the question did not name it",
        });
        continue;
      }
      if (!verifiedQuestion && allowSeveral && !namedByMessage) {
        held.push({
          draft: target.parsed.raw,
          ...(target.parsed.repository ? { repository: target.parsed.repository } : {}),
          number: target.parsed.number,
          ...(target.problem?.title ? { title: target.problem.title } : {}),
          reason: "Josh's message did not name it",
        });
        continue;
      }
      held.push({
        draft: target.parsed.raw,
        ...(target.problem?.repository
          ? { repository: target.problem.repository }
          : target.parsed.repository
          ? { repository: target.parsed.repository }
          : {}),
        number: target.parsed.number,
        ...(target.problem?.title ? { title: target.problem.title } : {}),
        reason: target.problem?.reason ?? "it is closed or no longer an eligible open draft",
      });
      continue;
    }

    const { pullRequest: pr, author, link } = target.candidate;
    try {
      const crossRepo = reposForNumber(pr.number);
      const namedByQuestion = verifiedQuestion
        ? textNamesDraft(verifiedQuestion.text, pr, crossRepo)
        : false;
      const namedByMessage = names(pr);

      let effectiveQuestion: DraftHandoverQuestionRef | undefined;
      let cutoff = sentAt;
      let what = "Josh's message";
      if (restricted && !namedByMessage) {
        throw new DraftHold("Josh's reply declined the handover");
      }
      if (verifiedQuestion) {
        if (namedByQuestion) {
          effectiveQuestion = questionRef;
          cutoff = Date.parse(verifiedQuestion.timestamp);
          what = "the question";
        } else if (namedByMessage) {
          // Reply explicitly added a draft alongside answering the question (e.g. "yes, and #14 too").
          effectiveQuestion = undefined;
          cutoff = sentAt;
          what = "Josh's message";
        } else {
          throw new DraftHold("the question did not name it");
        }
      } else if (allowSeveral && !namedByMessage) {
        throw new DraftHold("Josh's message did not name it");
      }

      const latestOwned = await requireOwnedRun(runId, options);
      const existingBefore = handoverFor(latestOwned.record, pr, link?.issues);
      if (sameSavedReply(existingBefore, messageId, current.sessionId, effectiveQuestion)) {
        alreadyHandedOver.push({
          repository: pr.repository,
          number: pr.number,
          title: pr.title,
          author: existingBefore!.author,
          head: existingBefore!.head,
        });
        continue;
      }

      // The branch can have carried an earlier draft, so Josh's words cannot be about a newer one.
      const openedAt = Date.parse(pr.createdAt ?? "");
      if (!Number.isFinite(openedAt)) {
        throw new DraftHold("GitHub's record of when it was opened cannot be read");
      }
      // GitHub gives whole seconds, so an event in the same second could be the later of the two.
      if (openedAt + 1000 > cutoff) {
        throw new DraftHold(`it was opened after ${what}; ask him again`);
      }
      const received = await source.receivedAt(pr.repository, pr.headBranch!, pr.head).catch(() => {
        throw new DraftHold("GitHub's record of when this commit arrived cannot be read");
      });
      if (received + 1000 > cutoff) {
        throw new DraftHold(`its latest commit arrived after ${what}; ask him again`);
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
        ...(effectiveQuestion ? { question: effectiveQuestion } : {}),
        ...(link ? { linkedIssues: link.issues.map(issueKey).sort() } : {}),
      };
      // No new issue or PR claim may slip between the live ownership check and the save.
      let alreadySaved = false;
      let existingLocked: DraftHandover | undefined;
      await withFileLock(ownershipLockPath(options), async () => {
        const fresh = await requireOwnedRun(runId, options);
        existingLocked = handoverFor(fresh.record, pr, link?.issues);
        if (sameSavedReply(existingLocked, messageId, current.sessionId, effectiveQuestion)) {
          alreadySaved = true;
          return;
        }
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
      if (alreadySaved && existingLocked) {
        alreadyHandedOver.push({
          repository: pr.repository,
          number: pr.number,
          title: pr.title,
          author: existingLocked.author,
          head: existingLocked.head,
        });
      } else {
        handedOver.push({
          repository: pr.repository,
          number: pr.number,
          title: pr.title,
          author,
          head: pr.head,
          unpublishedWork: remains
            ? "None was found in its checkout"
            : "Unknown, because no checkout of its branch remains on this computer",
        });
      }
    } catch (error) {
      if (allowSeveral && error instanceof DraftHold) {
        held.push({
          draft: target.parsed.raw,
          repository: pr.repository,
          number: pr.number,
          title: pr.title,
          reason: error.message,
        });
        continue;
      }
      throw error;
    }
  }

  if (!allowSeveral) {
    if (handedOver.length === 1) {
      const [{ number, title, author, head, unpublishedWork }] = handedOver;
      return {
        handedOver: { number, title, author, head },
        unpublishedWork,
      };
    }
    const [{ number, title, author, head }] = alreadyHandedOver;
    return {
      handedOver: { number, title, author, head },
      alreadyHandedOver: true,
    };
  }

  return {
    handedOver,
    ...(alreadyHandedOver.length ? { alreadyHandedOver } : {}),
    held,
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

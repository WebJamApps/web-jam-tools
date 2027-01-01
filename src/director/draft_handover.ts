/**
 * src/director/draft_handover.ts — a standalone draft that Josh hands to Director himself, for
 * example when its author's session is gone ("Handing over a standalone draft" in
 * `skills/director/design.md`).
 *
 * The coordinator judges which drafts Josh's words approve. Everything else is checked here:
 * Josh's verified message, any coordinator question shown just before it, that each draft was
 * named in one of them, plain whole-reply refusals, and unchanged commits, timing and local work.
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
  author: string;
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

/** Plain whole-reply refusals that never authorize a handover. */
const WHOLE_REFUSAL =
  /^(?:(?:no|nope|nah)(?: |$))*(?:(?:no|nope|nah)(?: way| not now| not yet| not those| not these| not that)?|none(?: of them)?|neither(?: of them)?|not yet|not now|hold(?: off| on)?|wait|cancel|stop|never ?mind|forget (?:it|that)|scratch that|dont|do not|(?:dont|do not) (?:do it|proceed|hand(?: them| it| that| those)? over|take(?: them| it| that| those)? over)|(?:leave|keep) (?:it|them|that|those)(?: alone| with (?:its|their) authors?)?|(?:skip|hold) (?:it|them|that|those))(?: for now| yet)?$/;

function isHandoverRefusal(text: string): boolean {
  const answer = bareReply(text);
  return answer.length > 0 && (WHOLE_REFUSAL.test(answer) || stopsEverything(answer));
}

const BARE_ANSWER_WORDS = new Set([
  "1",
  "2",
  "3",
  "4",
  "5",
  "y",
  "yes",
  "yeah",
  "yep",
  "yup",
  "ok",
  "okay",
  "sure",
  "fine",
  "good",
  "great",
  "correct",
  "right",
  "approve",
  "approved",
  "go",
  "ahead",
  "proceed",
  "continue",
  "do",
  "it",
  "that",
  "this",
  "them",
  "those",
  "these",
  "one",
  "ones",
  "all",
  "both",
  "every",
  "everything",
  "first",
  "second",
  "third",
  "option",
  "choice",
  "to",
  "of",
  "the",
  "you",
  "listed",
  "list",
  "showed",
  "named",
  "above",
  "sounds",
  "me",
  "now",
  "please",
  "thanks",
  "thank",
  "hand",
  "take",
  "over",
  "director",
  "i",
  "two",
  "three",
  "four",
  "five",
  "and",
  "with",
  "for",
  "my",
]);

/** True when a reply contains only generic question-answer words and no draft description. */
function isBareQuestionAnswer(text: string): boolean {
  const words = text.toLowerCase().replace(/['’]/g, "").match(/[a-z0-9]+/g) ?? [];
  return words.length > 0 && words.every((word) => BARE_ANSWER_WORDS.has(word));
}

/** A numbered choice refers to the offered drafts. It cannot add a draft with the same number. */
function selectsListItem(reply: string, question: HandoverQuestion): boolean {
  const choice = /^([1-9]\d*)[.)]?$/.exec(reply.trim());
  if (!choice) return false;
  return question.text.split("\n").some((line) =>
    /^\s*([1-9]\d*)[.)]\s/.exec(line)?.[1] === choice[1]
  );
}

const isWordChar = (ch: string | undefined) => !!ch && /[A-Za-z0-9_]/.test(ch);
const draftKey = (ref: DraftRef) => ref.repository.toLowerCase() + "#" + ref.number;

const PURE_DRAFT_REF =
  /^(?:((?:https?:\/\/|github\.com\/)\S+)|((?:[\w.-]+\/)?[\w.-]+#\d+)(?:\s+["“][^"”\n]+["”])?|((?:pr|draft)\s*#?\d+|#\d+|\d+))$/i;

/**
 * Match known draft titles longest-first so numbers inside a quoted title (such as "Fix #12")
 * identify that draft without leaking as another draft's number.
 */
function protectTitles(message: string, refs: DraftRef[]) {
  const titles = new Map<string, string[]>();
  for (const ref of refs) {
    const title = ref.title?.trim().toLowerCase();
    if (!title || title.length < 4 || title.includes("\uFFFC")) continue;
    const keys = titles.get(title) ?? [];
    keys.push(draftKey(ref));
    titles.set(title, keys);
  }
  const labels: string[][] = [];
  const token = (keys: string[]) => "\uFFFC" + (labels.push(keys) - 1) + "\uFFFC";
  let text = message.toLowerCase().replaceAll("\uFFFC", " ")
    .replace(/\*\*([^*\n]+?)\*\*/g, "$1")
    .replace(/__([^_\n]+?)__/g, "$1")
    .replace(/(?<!\w)\*([^*\s\n][^*\n]*?)\*(?!\w)/g, "$1")
    .replace(
      /"([^"\n]*)"|“([^”\n]*)”|(?<!\w)'([^'\n]*)'(?!\w)|‘([^’\n]*)’|\x60([^\x60\n]*)\x60/g,
      (quote) => {
        const inner = quote.slice(1, -1).trim();
        const keys = titles.get(inner);
        if (keys) return token(keys);
        const ref = PURE_DRAFT_REF.exec(inner);
        if (ref) return ref[1] ?? ref[2] ?? ref[3];
        return " ";
      },
    );
  for (const [title, keys] of [...titles].sort(([a], [b]) => b.length - a.length)) {
    let start = 0;
    while (start < text.length) {
      const at = text.indexOf(title, start);
      if (at < 0) break;
      const end = at + title.length;
      if (isWordChar(text[at - 1]) || isWordChar(text[end])) {
        start = at + 1;
        continue;
      }
      const mark = token(keys);
      text = text.slice(0, at) + mark + text.slice(end);
      start = at + mark.length;
    }
  }
  return { text, labels };
}

const COUNT_UNIT =
  /^\s+(?:tests?|commits?|files?|lines?|items?|times?|minutes?|mins?|seconds?|secs?|hours?|hrs?|days?|weeks?|months?|years?|bytes?|kb|mb|gb|errors?|warnings?|failures?|bugs?|rounds?|passes?|percent|%|drafts?|prs?|pull\s+requests?|issues?|repos?|repositories|sessions?|checkouts?|runs?)\b/;
// A draft word after the last number of a list ("the 11 and 12 drafts") is not a count.
const DRAFT_UNIT = /^\s+(?:drafts?|prs?|pull\s+requests?)\b/;
const LISTED_BEFORE = /\d\s*(?:,|&|,?\s*\band\b)\s*$/;
const OPTION_PREFIX = /\b(?:option|choice|step|round|item|gate|build|phase|line|version|v)\s+$/;

/**
 * Find which drafts in `refs` are explicitly named in `text` (by URL, repo#N, #N, PR/draft N,
 * plain number, or exact title), without interpreting English intent.
 */
function draftsNamedIn(
  message: string,
  refs: DraftRef[],
  isCrossRepo: (num: number) => boolean,
): { named: Set<string>; ambiguousNumbers: Set<number> } {
  const named = new Set<string>();
  const ambiguousNumbers = new Set<number>();
  const { text, labels } = protectTitles(message, refs);

  for (const match of text.matchAll(/\uFFFC(\d+)\uFFFC/g)) {
    for (const key of labels[Number(match[1])] ?? []) named.add(key);
  }

  const addByNumber = (num: number) => {
    if (isCrossRepo(num)) {
      ambiguousNumbers.add(num);
      return;
    }
    for (const ref of refs) {
      if (ref.number === num) named.add(draftKey(ref));
    }
  };
  const addByRepo = (repoOrSlug: string, num: number, hasOwner: boolean) => {
    for (const ref of refs) {
      if (ref.number !== num) continue;
      const lower = ref.repository.toLowerCase();
      if (hasOwner ? lower === repoOrSlug : lower.endsWith("/" + repoOrSlug)) {
        named.add(draftKey(ref));
      }
    }
  };

  let scan = text.replace(/\uFFFC\d+\uFFFC/g, (m) => " ".repeat(m.length));
  scan = scan.replace(
    /(?:https?:\/\/|github\.com\/)([a-z0-9_.-]+\/[a-z0-9_.-]+)\/pull\/([1-9]\d*)(?![a-z0-9_])/g,
    (m, repo, num) => {
      addByRepo(repo, Number(num), true);
      return " ".repeat(m.length);
    },
  );
  scan = scan.replace(
    /(?<![a-z0-9_./-])(?:([a-z0-9_.-]+)\/)?([a-z0-9_.-]+)#([1-9]\d*)(?![a-z0-9_])/g,
    (m, owner, repo, num) => {
      addByRepo(owner ? `${owner}/${repo}` : repo, Number(num), Boolean(owner));
      return " ".repeat(m.length);
    },
  );
  // "drafts 11 to 13" names every known draft in the range.
  for (
    const [, from, to] of scan.matchAll(
      /(?<![a-z0-9_])(?:prs|drafts|pull[ \t]+requests)[ \t]*#?[ \t]*([1-9]\d*)[ \t]*(?:to|through|thru|-|–)[ \t]*#?([1-9]\d*)(?![a-z0-9_:]|\.\d|-\d)/g,
    )
  ) {
    for (const { number } of refs) {
      if (number >= Number(from) && number <= Number(to)) addByNumber(number);
    }
  }
  scan = scan.replace(
    /(?<![a-z0-9_./-])(?:(?:prs?|drafts?|pull[ \t]+requests?)[ \t]*#?|\#)[ \t]*([1-9]\d*)(?![a-z0-9_]|\.\d)/g,
    (m, num) => {
      addByNumber(Number(num));
      return " ".repeat(m.length);
    },
  );
  // Mask non-draft numeric tokens (remaining URLs, dates, times, semvers) before plain numbers.
  scan = scan
    .replace(/https?:\/\/\S+/g, (m) => " ".repeat(m.length))
    .replace(
      /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b|\b\d+\.\d+\.\d+\b/g,
      (m) => " ".repeat(m.length),
    );

  for (const match of scan.matchAll(/(?<![a-z0-9_.:-])([1-9]\d*)(?![a-z0-9_-]|:\d|\.\d)/g)) {
    const start = match.index!;
    const end = start + match[0].length;
    const lineStart = scan.lastIndexOf("\n", start - 1) + 1;
    const beforeOnLine = scan.slice(lineStart, start);
    const after = scan.slice(end);
    // Numbered list bullets ("1. #11") and option/count numbers do not name a draft.
    if (/^\s*$/.test(beforeOnLine) && /^[.)]\s/.test(after)) continue;
    if (OPTION_PREFIX.test(beforeOnLine)) continue;
    if (COUNT_UNIT.test(after) && !(DRAFT_UNIT.test(after) && LISTED_BEFORE.test(beforeOnLine))) {
      continue;
    }
    addByNumber(Number(match[1]));
  }

  return { named, ambiguousNumbers };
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
      const author = signature(body, "Work") ?? UNSIGNED;
      const problem = { repository: repo, number: pr.number, title: pr.title, author };
      const link = linked ? linkedDraft(record, pr) : undefined;
      if (history) {
        if (!link) {
          const saved = savedLink(record, repo, pr.number);
          if (saved && saved.draft && stillSelected(record, saved)) {
            if (saved.owners.length) {
              problems.push({ ...problem, reason: "Director is already working on it" });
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
              ...problem,
              reason: reason ?? "The issue link changed or is ambiguous. Refresh the review queue",
            });
          }
          continue;
        }
        if (link.owners.length) {
          problems.push({ ...problem, reason: "Director is already working on it" });
          continue;
        }
        if (!link.issues.every((ref) => referencesIssue(body, repo, ref))) {
          problems.push({
            ...problem,
            reason: "The issue link changed or is ambiguous. Refresh the review queue",
          });
          continue;
        }
        try {
          await verifyIssueLink(record, link, history);
        } catch (error) {
          problems.push({
            ...problem,
            reason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
      }
      drafts.push({
        pullRequest: pr,
        author,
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
  const messages: Array<Pick<HumanMessage, "messageId" | "timestamp" | "typedAt" | "text">> = [];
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
    // Antigravity may deliver a message well after Josh typed it, so he had not seen what came between.
    const typedAt = msg.typedAt ?? sentAt;
    const prevAt = previous ? Date.parse(previous.timestamp) : undefined;
    if (msg.beforeCall !== false && Number.isFinite(sentAt) && sentAt >= since) {
      const allCoordinator = shownSincePrevious.length > 0 &&
        shownSincePrevious.every((entry) => entry.coordinator);
      const validTimes = shownSincePrevious.every((entry) =>
        Number.isFinite(entry.sentAt) && entry.sentAt >= since && entry.sentAt <= typedAt &&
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
      messages.push({
        messageId: msg.messageId,
        timestamp: msg.timestamp,
        ...(msg.typedAt === undefined ? {} : { typedAt: msg.typedAt }),
        text: msg.text,
      });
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
    questionRef = { digest: verifiedQuestion.digest, timestamp: verifiedQuestion.timestamp };
  }
  if (isHandoverRefusal(message.text)) {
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
      const key = draftKey(candidate.pullRequest);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        resolved.push({ key, parsed, candidate });
      }
      continue;
    }
    if (matchingProblems.length === 1) {
      const problem = matchingProblems[0];
      const key = draftKey(problem);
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

  const refs: DraftRef[] = [
    ...current.drafts.map(({ pullRequest }) => pullRequest),
    ...current.problems,
  ];
  for (const target of resolved) {
    if (!target.candidate && !target.problem) {
      refs.push({
        repository: target.parsed.repository ?? defaultRepo,
        number: target.parsed.number,
      });
    }
  }
  const menuChoice = current.turnQuestions.get(messageId)?.questions.some((item) =>
    selectsListItem(message.text, item)
  );
  if (menuChoice && (!verifiedQuestion || !selectsListItem(message.text, verifiedQuestion))) {
    throw new DraftHold("Name the numbered question Josh answered");
  }
  const reply = draftsNamedIn(menuChoice ? "" : message.text, refs, reposForNumber);
  const questionMentions = verifiedQuestion
    ? draftsNamedIn(verifiedQuestion.text, refs, reposForNumber)
    : undefined;

  if (!verifiedQuestion && allowSeveral && !resolved.some((item) => reply.named.has(item.key))) {
    throw new DraftHold(
      isBareQuestionAnswer(message.text)
        ? "Name the question that Josh answered so Director can verify which drafts were shown"
        : "Josh's message gives no number or exact title for these drafts. List them, ask him " +
          "once and send that question's digest",
    );
  }
  if (!verifiedQuestion && !allowSeveral) {
    const selected = resolved[0].candidate!.pullRequest;
    if (reply.ambiguousNumbers.has(selected.number) && !reply.named.has(resolved[0].key)) {
      throw new DraftHold(
        `The repository for draft ${selected.number} is ambiguous; name the repository or the question Josh answered`,
      );
    }
    if (reply.named.size > 1) {
      const matched = refs.filter((ref) => reply.named.has(draftKey(ref)));
      const retry = reply.named.has(resolved[0].key)
        ? `. If his message already says which to take, send "several":true instead of asking`
        : "";
      throw new DirectorRefusal(
        "conflict",
        `Several drafts fit; ask Josh which one he means: ${
          formatTargets(matched).join(", ")
        }${retry}`,
      );
    }
    if (reply.named.size === 1 && !reply.named.has(resolved[0].key)) {
      throw new DraftHold(
        "The selected draft does not match Josh's message; ask him which one he means",
      );
    }
    if (reply.named.size === 0 && isBareQuestionAnswer(message.text)) {
      throw new DraftHold(
        "Name the question that Josh answered so Director can verify which drafts were shown",
      );
    }
  }

  // Antigravity may deliver the message well after Josh typed it.
  const sentAt = message.typedAt ?? Date.parse(message.timestamp);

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
    const { key } = target;
    const namedByQuestion = questionMentions?.named.has(key) ?? false;
    const namedByMessage = reply.named.has(key);
    let reason: string | undefined;
    if (verifiedQuestion && !namedByQuestion && !namedByMessage) {
      reason = "the question did not name it";
    } else if (!verifiedQuestion && allowSeveral && !namedByMessage) {
      reason = "Josh's message did not name it by number or exact title. List the drafts and " +
        "ask him once";
    }
    if (!target.candidate || reason) {
      const ref = target.candidate ? target.candidate.pullRequest : target.problem;
      const repository = ref?.repository ?? target.parsed.repository;
      const problem = target.candidate ? undefined : target.problem;
      const why = reason ?? problem?.reason ?? "it is closed or no longer an eligible open draft";
      if (!allowSeveral) throw new DraftHold(why);
      held.push({
        draft: target.parsed.raw,
        ...(repository ? { repository } : {}),
        number: target.parsed.number,
        ...(ref?.title ? { title: ref.title } : {}),
        reason: why,
      });
      continue;
    }

    const { pullRequest: pr, author, link } = target.candidate;
    try {
      // The original offer fixes its drafts' cutoff. Only an addition gets the reply time.
      const effectiveQuestion = namedByQuestion ? questionRef : undefined;
      const cutoff = effectiveQuestion ? Date.parse(effectiveQuestion.timestamp) : sentAt;
      const what = effectiveQuestion ? "the question" : "Josh's message";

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

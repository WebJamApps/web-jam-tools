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

const WHOLE_REFUSAL =
  /^(?:(?:no|nope|nah)(?: |$))*(?:(?:no|nope|nah)|none(?: of them)?|neither(?: of them)?|not yet|hold off|wait|cancel|stop|never ?mind|forget (?:it|that)|scratch that|(?:dont|do not) (?:do it|proceed|hand(?: them| it)? over|take(?: them| it)? over)|leave (?:it|them|that|those)(?: alone| with (?:its|their) authors?)?|skip (?:it|them|that|those))(?: for now)?$/;

const POSITIVE_NO_PHRASE =
  /^(?:no\s+(?:problem|worries|issue|issues|trouble|objection|objections)|not\s+a\s+problem)\b/i;

function isHandoverRefusal(text: string): boolean {
  const answer = bareReply(text);
  return answer.length > 0 && (WHOLE_REFUSAL.test(answer) || stopsEverything(answer));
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

const draftKey = (ref: DraftRef) => ref.repository.toLowerCase() + "#" + ref.number;

const PURE_DRAFT_REF =
  /^(?:((?:https?:\/\/|github\.com\/)\S+)|((?:[\w.-]+\/)?[\w.-]+#\d+)(?:\s+["“][^"”\n]+["”])?|((?:pr|draft)\s*#?\d+|#\d+|\d+))$/i;

// Match the longest complete title first. Keep its identity, but never interpret
// instructions, numbers or exclusions inside a title or quotation as the operator's.
// Preserve draft references written in code, quotation marks or bold emphasis.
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

const LIST_JOIN = /^(?:[,/&]|(?:,\s*)?(?:and|or|plus|&))$/;
const QUESTION_INTRO =
  /\b(?:(?:prs?|drafts?)(?:\s+(?:numbers?|on hold))?|hand\s+over|take(?:\s+over)?|only|just|yes,?\s+(?:to|and|also|plus|add))\s*:?\s*$/;
const EXCLUSION =
  /\b(?:except(?:\s+for)?|all\s+but|everything\s+but|apart\s+from|other\s+than|without|not|skip|exclude|drop|leave(?:\s+out)?|keep|(?<!\bon\s)hold|wait\s+on|(?:don['’]?t|do\s+not|never)\s+(?:hand|take|do|touch|pick\s+up)(?:\s+over)?)\s*(?:the\s+)?(?:drafts?|prs?)?\s*:?\s*$/;
const EXCLUDED_INTRO =
  /(?:\b(?:but|and)\s+)?(?:\b(?:i|we)(?:['’]?m|['’]?ve|\s+am|\s+have)?\s+)?(?:still\s+(?:working\s+on|need(?:ing)?|editing|fixing|using)|have\s+(?:unpushed|local|pending|more)\s+(?:changes|work|edits|commits)\s+(?:in|on))\s*(?:the\s+)?(?:drafts?|prs?)?\s*:?\s*$/;
const EXCLUDED_AFTER =
  /^(?:(?:is|are|stays?|remains?)\s+)?(?:(?:still\s+)?(?:mine|with\s+(?:me|its\s+author|their\s+authors?)|on\s+hold)|(?:is|are)\s*(?:not|n['’]t)\s+(?:ready|done|finished)|(?:isn['’]t|aren['’]t)\s+(?:ready|done|finished)|needs?\s+(?:more\s+)?work(?:\s+first)?|has\s+(?:unpushed|local|pending)\s+(?:changes|work|edits|commits))\b/;
const QUESTION_EXCLUDED_AFTER =
  /^(?:stays?|remains?)\s+(?:still\s+)?(?:mine|with\s+(?:me|its\s+author|their\s+authors?)|on\s+hold)\b/;
const MAYBE_INTRO =
  /\b(?:maybe|perhaps|unsure\s+about|what\s+about)\s*(?:the\s+)?(?:drafts?|prs?)?\s*$/;
const MAYBE_AFTER = /^(?:(?:is|are)\s+)?(?:unclear|maybe|perhaps|not\s+sure|can\s+wait)\b/;
const COUNT_UNIT =
  /^(?:tests?|commits?|files?|lines?|items?|minutes?|mins?|seconds?|secs?|hours?|hrs?|days?|weeks?|months?|years?|bytes?|kb|mb|gb|errors?|warnings?|failures?|bugs?|rounds?|passes?|percent|%)\b/;
const NEGATIVE_REPLY = /^(?:no|nope|nah|not|don['’]?t|do not|never)\b/;
const ADDITION =
  /^(?:yes|yeah|yep|yup|ok(?:ay)?|sure|all(?: of them)?|everything)\s*,?\s*(?:and|plus|also|add)\b/;
const POSITIVE_ACTION_INTRO =
  /(?:^|[,;.!?\n]|\b(?:and|but)\b)\s*(?:(?:yes|yeah|yep|yup|ok(?:ay)?|sure|no|nope|nah)[, ]+)?(?:(?:please|just|only)\s+)*(?:(?:hand|take)\s+over|take|pick\s+up|go\s+ahead\s+with|proceed\s+with|do|approve|allow|include|add|give\s+director|(?:director|you)\s+can\s+(?:have|take(?:\s+over)?)|(?:i\s+want\s+(?:director|you)\s+to|let\s+director)\s+(?:take(?:\s+over)?|hand\s+over|have|pick\s+up))(?:\s+(?:the|for|of|on|hold|numbers?|drafts?|prs?)|(?:\s+the)?(?:\s+(?!look\b|care\b|time\b|note\b|a\b|not\b|except\b|without\b|but\b|skip\b|drop\b|keep\b|leave\b|maybe\b|unsure\b)[\w'-]+){1,3}\s+(?:drafts?|prs?)(?:\s+(?:for|of|the|on|hold|numbers?))*)*\s*:?\s*$/;
const DIRECT_SELECTION_INTRO =
  /^(?:(?:yes|yeah|yep|yup|ok(?:ay)?|sure)(?:,\s*|\s+)(?:to|and|plus|also|add|only|just|but\s+(?:only|just))|(?:yes|yeah|yep|yup|ok(?:ay)?|sure),|(?:no|nope|nah),?\s+(?:only|just)|,\s*(?:only|just)|(?:only|just)|(?:the\s+)?(?:drafts?|prs?)(?:\s+numbers?)?|)\s*(?:(?:the\s+)?(?:drafts?|prs?)(?:\s+numbers?)?)?\s*:?\s*$/;
const POSITIVE_PREDICATE_INTRO =
  /^(?:(?:yes|yeah|yep|yup|ok(?:ay)?|sure)[, ]+)?(?:the\s+)?(?:drafts?|prs?)?\s*$/;
const POSITIVE_PREDICATE_AFTER =
  /^(?:(?:is|are)\s+(?:ready|done|finished|complete|good(?:\s+to\s+go)?|all\s+set|fine)|can\s+(?:go|be\s+(?:handed|taken)\s+over)|(?:is|are)\s+ready\s+for\s+director)(?:\s+(?:now|please|too|as\s+well))?\s*(?:$|[.,;!?])/;
const CONDITIONAL_TAIL =
  /(?:^|[,;.!?\n])\s*(?:but\b|only\s+(?:after|once|when|if)\b|(?:after|once|until|unless|before)\s+(?:i|we|it|they|you)\b|tomorrow\b|later\b|not\s+yet\b|let\s+me\s+finish\b)/;
const SIMPLE_TAIL_WORD = String
  .raw`(?:draft|pr|(?:to|for)\s+director|now|please|too|as\s+well|only|thanks?|thank\s+you)`;
const FINAL_BENIGN_TAIL = new RegExp(
  String.raw`^(?:${SIMPLE_TAIL_WORD}(?:\s+${SIMPLE_TAIL_WORD})*)?` +
    String.raw`(?:\s*[.!?]*$` +
    String.raw`|\s*and\s+(?:finish|handle|work\s+on|merge|run)\s+(?:them|it)(?:\s+please)?[.!?]*$` +
    String
      .raw`|\s*,?\s*(?:since|because)\s+[^.!?;]*\b(?:done|finished|gone|idle|closed|stopped|away)\b[^.!?;]*[.!?]*$` +
    String
      .raw`|\s*[,;]\s*(?:its|their)\s+(?:sessions?|authors?)\s+(?:is|are)\s+(?:gone|done|not\s+coming\s+back)[.!?]*$` +
    String
      .raw`|\s*[,;]\s*(?:i\s+am|i['’]m)\s+not\s+(?:using|working\s+on)\s+(?:them|it|those)(?:\s+anymore)?[.!?]*$)`,
);
const NEXT_GROUP_TAIL = new RegExp(
  String.raw`^(?:${SIMPLE_TAIL_WORD}(?:\s+${SIMPLE_TAIL_WORD})*\s*)?` +
    String.raw`(?:$|[.,;!?]|\b(?:but|except|without|apart\s+from|other\s+than)\b|` +
    String
      .raw`\band\s+(?:skip|drop|leave|keep|hold|exclude|not|don['’]?t|do\s+not|hand|take|go\s+ahead)\b)`,
);
const CORE_APPROVAL_PIECE = new RegExp(
  "^(?:" +
    String.raw`yes|yeah|yep|yup|sure|ok(?:ay)?|approved?|please\s+do|that['’]?s\s+fine|fine|` +
    String.raw`sounds\s+good(?:\s+to\s+me)?|looks\s+good|good|great|go\s+ahead|go\s+for\s+it|` +
    String.raw`let['’]?s\s+do\s+it|(?:just\s+)?do\s+it(?:\s+now)?|` +
    String.raw`do\s+all(?:\s+of\s+them|\s+(?:two|three|four|five|\d+))?|` +
    String
      .raw`all(?:\s+of\s+them|\s+(?:two|three|four|five|\d+))?|everything|both(?:\s+of\s+them)?|` +
    String
      .raw`(?:(?:just|please)\s+)*(?:hand|take)\s+(?:them|it|that|those|that\s+one|all(?:\s+of\s+them)?|both(?:\s+of\s+them)?)\s+over(?:\s+(?:to\s+director|now))?|` +
    String
      .raw`(?:(?:just|please)\s+)*take\s+(?:them|it|that|those|that\s+one|all(?:\s+of\s+them)?|both(?:\s+of\s+them)?)|` +
    String
      .raw`(?:you|director)\s+can\s+(?:have|take(?:\s+over)?)\s+(?:them|it|that|those|all(?:\s+of\s+them)?|both(?:\s+of\s+them)?)` +
    ")$",
);
const SUPPORTING_APPROVAL_PIECE = new RegExp(
  "^(?:" +
    String.raw`please|thanks?|thank\s+you|now|too|as\s+well|` +
    String.raw`(?:don['’]?t|do\s+not)\s+wait\s+for\s+me|` +
    String
      .raw`(?:i\s+am|i['’]m)\s+not\s+(?:working\s+on|using)\s+(?:them|it|those)(?:\s+anymore)?|` +
    String.raw`ignore\s+the\s+words` +
    ")$",
);
const CHOICE_REPLY =
  /^(?:(?:please|ok(?:ay)?|yes|yeah|sure|go\s+ahead(?:\s+with)?|take|hand\s+over|do)[, ]+)*(?:(?:option|choice)\s+(\d+)|(?:the\s+)?(first|second|third|fourth|fifth|last)\s+one)(?:\s*(?:please|thanks?|thank\s+you))?[.!?]*$/;
const ORDINAL_INDEX: Record<string, number> = {
  first: 0,
  second: 1,
  third: 2,
  fourth: 3,
  fifth: 4,
  last: -1,
};

interface RefItem {
  start: number;
  end: number;
  keys: string[];
  numbered: boolean;
}

interface RefGroup {
  start: number;
  end: number;
  before: string;
  after: string;
  items: RefItem[];
}

function isWholeApprovalText(text: string): boolean {
  const cleaned = text.replace(/^[.,;!?:\s]+|[.,;!?:\s]+$/g, "");
  if (!cleaned || NEGATIVE_REPLY.test(cleaned)) return false;
  const parts = cleaned.split(/\s*[,;.!?]\s*/).filter(Boolean);
  let hasCore = false;
  for (const part of parts) {
    if (CORE_APPROVAL_PIECE.test(part)) {
      hasCore = true;
      continue;
    }
    if (SUPPORTING_APPROVAL_PIECE.test(part)) continue;
    // Allow "yes hand that one over now" or "yes just do it" without a comma.
    const two = /^(yes|yeah|yep|yup|sure|ok(?:ay)?)\s+(.+)$/.exec(part);
    if (two && (CORE_APPROVAL_PIECE.test(two[2]) || SUPPORTING_APPROVAL_PIECE.test(two[2]))) {
      hasCore = true;
      continue;
    }
    return false;
  }
  return hasCore;
}

/**
 * Strip the exclusion / maybe / addition clauses around classified groups so
 * whole-reply approval checks only the affirmative lead-in that covers unmentioned drafts.
 */
function approvalLeadBeforeGroups(text: string, firstGroupStart: number): string {
  const prefix = text.slice(0, firstGroupStart).trim();
  if (/^(?:all|everything)\s+but\b/.test(prefix)) return "all";
  const stripped = prefix
    .replace(EXCLUSION, "")
    .replace(EXCLUDED_INTRO, "")
    .replace(MAYBE_INTRO, "")
    .replace(/(?:^|[,;\s])\b(?:but|and|plus|also|add|to)\s*$/, "")
    .trim();
  return stripped;
}

// Parse draft references from either a coordinator question (honoring question
// exclusions while ignoring plain status prose) or an operator reply (where
// approval must cover the whole reply and unclear mentions hold instead of guessing).
function draftSelection(
  message: string,
  refs: DraftRef[],
  crossRepo: (n: number) => boolean,
  mode: "reply" | "question" = "reply",
) {
  const { text: protectedText, labels } = protectTitles(message, refs);
  const rawNormalized = protectedText.replace(/^[ \t]*\d+[.)][ \t]+/gm, "").trim()
    .replace(POSITIVE_NO_PHRASE, "yes");
  const text = rawNormalized
    .replace(/^(?:(?:well|actually|sorry)[ ,]+)+/, "");
  const negative = mode === "reply" && NEGATIVE_REPLY.test(text);
  const included = new Set<string>(),
    excluded = new Set<string>(),
    maybe = new Set<string>(),
    unclear = new Set<string>();
  const ordered: string[] = [];
  const numbers = new Set<string>();
  const references =
    /\uFFFC(\d+)\uFFFC|(?:https?:\/\/|github\.com\/)\S+|(?:[\w.-]+\/)?[\w.-]+#\d+\b|(?<![\w.])(?:pr|draft)\s*#?\d+(?!\w|\.\d)|(?<![\w.])#?\d+(?!\w|\.\d)/g;

  const items: RefItem[] = [];
  for (const match of text.matchAll(references)) {
    const raw = match[0];
    const prevEnd = items.length ? items.at(-1)!.end : 0;
    const before = text.slice(prevEnd, match.index).trim();
    const after = text.slice(match.index + raw.length).trimStart();
    const joined = items.length > 0 && LIST_JOIN.test(before);
    let keys: string[];
    let numbered = false;
    if (match[1] !== undefined) {
      keys = labels[Number(match[1])];
    } else {
      const link = /^(?:https?:\/\/)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/.exec(raw);
      if (!link && raw.includes("/") && !raw.includes("#")) continue;
      const ref = link ?? /^(?:(?:([\w./-]+)?#)|(?:pr|draft)\s*#?)?(\d+)$/.exec(raw);
      if (!ref) continue;
      const [, repo, digits] = ref;
      const number = Number(digits);
      keys = refs.filter((item) => {
        const full = item.repository.toLowerCase();
        return item.number === number &&
          (repo ? repo === full || repo === full.split("/").at(-1) : !crossRepo(number));
      }).map(draftKey);
      if (raw === digits) {
        if (mode === "question") {
          const direct = !before &&
            (!after || /^(?:[,/&.!?;]|\b(?:and|or|plus|too|please|only|as well)\b)/.test(after));
          if (!joined && !QUESTION_INTRO.test(before) && !EXCLUSION.test(before) && !direct) {
            continue;
          }
        } else {
          if (!keys.length) continue;
          if (
            COUNT_UNIT.test(after) && !joined && !QUESTION_INTRO.test(before) &&
            !EXCLUSION.test(before)
          ) continue;
        }
      }
      numbered = true;
    }
    const prev = items.at(-1);
    if (
      prev && !before && keys.length === 1 && prev.keys.length === 1 &&
      prev.keys[0] === keys[0]
    ) {
      prev.end = match.index + raw.length;
      prev.numbered ||= numbered;
      continue;
    }
    items.push({ start: match.index, end: match.index + raw.length, keys, numbered });
  }

  const groups: RefGroup[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const prev = groups.at(-1);
    const between = prev ? text.slice(prev.end, item.start).trim() : "";
    if (prev && LIST_JOIN.test(between)) {
      prev.items.push(item);
      prev.end = item.end;
    } else {
      groups.push({ start: item.start, end: item.end, before: "", after: "", items: [item] });
    }
  }
  for (let i = 0; i < groups.length; i++) {
    const prevEnd = i > 0 ? groups[i - 1].end : 0;
    const nextStart = i + 1 < groups.length ? groups[i + 1].start : text.length;
    groups[i].before = text.slice(prevEnd, groups[i].start).trim();
    groups[i].after = text.slice(groups[i].end, nextStart).trim();
  }

  let explicit = false;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const isLast = i + 1 === groups.length;
    for (const item of group.items) {
      if (item.numbered) {
        for (const key of item.keys) numbers.add(key);
      }
    }
    if (mode === "question") {
      const qExcluded = EXCLUSION.test(group.before) || QUESTION_EXCLUDED_AFTER.test(group.after);
      for (const item of group.items) {
        for (const key of item.keys) {
          if (qExcluded) excluded.add(key);
          else {
            included.add(key);
            if (!ordered.includes(key)) ordered.push(key);
          }
        }
      }
      continue;
    }
    const isExcluded = EXCLUSION.test(group.before) || EXCLUDED_INTRO.test(group.before) ||
      EXCLUDED_AFTER.test(group.after);
    const isMaybe = !isExcluded &&
      (MAYBE_INTRO.test(group.before) || MAYBE_AFTER.test(group.after));
    const hasPositivePredicate = POSITIVE_PREDICATE_AFTER.test(group.after) &&
      POSITIVE_PREDICATE_INTRO.test(group.before);
    const hasPositiveAction = POSITIVE_ACTION_INTRO.test(group.before);
    const hasDirectIntro = DIRECT_SELECTION_INTRO.test(group.before);
    const hasPositiveAfterNegative =
      /(?:^|[,;.!?\n]|\bbut\b)\s*(?:please\s+)?(?:only|just|hand\s+over|take(?:\s+over)?|go\s+ahead\s+with|do|approve|director\s+can\s+(?:have|take))\b/
        .test(group.before);
    const tailOk = isLast
      ? FINAL_BENIGN_TAIL.test(group.after) && !CONDITIONAL_TAIL.test(group.after)
      : NEXT_GROUP_TAIL.test(group.after);
    const isPositive = !isExcluded && !isMaybe &&
      (!negative || hasPositiveAfterNegative) &&
      (hasPositivePredicate || ((hasPositiveAction || hasDirectIntro) && tailOk));

    let target: Set<string>;
    if (isExcluded || (negative && !isPositive)) {
      target = excluded;
    } else if (isMaybe) {
      target = maybe;
    } else if (isPositive) {
      target = included;
    } else {
      target = unclear;
    }

    for (const item of group.items) {
      const dest = item.keys.length > 1 ? unclear : target;
      if (dest === included) explicit = true;
      for (const key of item.keys) dest.add(key);
    }
  }

  let acceptsOffer = false;
  if (mode === "reply") {
    if (!groups.length) {
      acceptsOffer = isWholeApprovalText(text);
    } else if (excluded.size || maybe.size || (explicit && ADDITION.test(text))) {
      acceptsOffer = isWholeApprovalText(approvalLeadBeforeGroups(text, groups[0].start));
    }
  }

  const declined = !explicit &&
    (negative ||
      !excluded.size &&
        /\b(?:don't|don’t|do not|never) (?:hand|take) (?:them |it )?over\b/.test(text));
  return {
    text,
    rawNormalized,
    included,
    excluded,
    maybe,
    unclear,
    ordered,
    numbers,
    declined,
    explicit,
    acceptsOffer,
    addition: ADDITION.test(text),
  };
}

function resolveChoiceReply(
  replyText: string,
  questionText: string,
  offeredOrdered: string[],
  refs: DraftRef[],
  crossRepo: (n: number) => boolean,
):
  | { kind: "none" }
  | { kind: "select"; keys: string[] }
  | { kind: "approveAll" }
  | { kind: "declined" }
  | { kind: "ambiguous" } {
  const match = CHOICE_REPLY.exec(replyText);
  if (!match) return { kind: "none" };
  const numbered = new Map<number, string>();
  const orderedOptions: string[] = [];
  for (const line of questionText.matchAll(/^[ \t]*(\d+)[.)][ \t]+(.+)$/gm)) {
    const num = Number(line[1]);
    const body = line[2].trim();
    numbered.set(num, body);
    orderedOptions.push(body);
  }
  const inspectOption = (optText: string) => {
    const sel = draftSelection(optText, refs, crossRepo, "question");
    const keys = [...sel.included].filter((k) => !sel.excluded.has(k));
    if (keys.length) return { kind: "select" as const, keys };
    if (
      isHandoverRefusal(optText) ||
      /\b(?:none|neither|nothing|no\b|leave|skip|hold|keep|wait|cancel|don['’]?t|do\s+not)\b/i
        .test(optText)
    ) {
      return { kind: "declined" as const };
    }
    if (
      /\b(?:all|both|everything|hand\s+(?:them|it|all)\s+over|take\s+(?:them|it|all)\s+over|yes)\b/i
        .test(optText)
    ) {
      return { kind: "approveAll" as const };
    }
    return { kind: "ambiguous" as const };
  };
  if (match[1] !== undefined) {
    const optText = numbered.get(Number(match[1]));
    if (!optText) return { kind: "ambiguous" };
    return inspectOption(optText);
  }
  const ordIdx = ORDINAL_INDEX[match[2]];
  if (orderedOptions.length) {
    const idx = ordIdx < 0 ? orderedOptions.length - 1 : ordIdx;
    const optText = orderedOptions[idx];
    if (!optText) return { kind: "ambiguous" };
    return inspectOption(optText);
  }
  const idx = ordIdx < 0 ? offeredOrdered.length - 1 : ordIdx;
  if (idx >= 0 && idx < offeredOrdered.length) {
    return { kind: "select", keys: [offeredOrdered[idx]] };
  }
  return { kind: "ambiguous" };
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

  // The coordinator's fits are a claim, not the set of possible matches.
  const all = [
    ...current.drafts.map(({ pullRequest: ref, author }) => ({ ref, author })),
    ...current.problems.map((ref) => ({ ref, author: ref.author })),
  ];
  const refs: DraftRef[] = all.map(({ ref }) => ref);
  for (const target of resolved) {
    if (!target.candidate && !target.problem) {
      refs.push({
        repository: target.parsed.repository ?? defaultRepo,
        number: target.parsed.number,
      });
    }
  }
  const reply = draftSelection(message.text, refs, reposForNumber, "reply");
  const offered = verifiedQuestion &&
    draftSelection(verifiedQuestion.text, refs, reposForNumber, "question");
  let acceptsOffer = reply.acceptsOffer;
  let choiceAmbiguous = false;
  if (verifiedQuestion && offered && !reply.explicit && !reply.excluded.size && !reply.maybe.size) {
    const choice = resolveChoiceReply(
      reply.rawNormalized,
      verifiedQuestion.text,
      offered.ordered,
      refs,
      reposForNumber,
    );
    if (choice.kind === "select") {
      for (const key of choice.keys) reply.included.add(key);
      reply.explicit = true;
    } else if (choice.kind === "approveAll") {
      acceptsOffer = true;
    } else if (choice.kind === "declined") {
      reply.declined = true;
    } else if (choice.kind === "ambiguous") {
      choiceAmbiguous = true;
    }
  }
  if (reply.declined) throw new DraftHold("Josh's reply declined the handover");
  if (
    !verifiedQuestion && allowSeveral &&
    !resolved.some((item) =>
      reply.included.has(item.key) || reply.unclear.has(item.key) ||
      reply.maybe.has(item.key) || reply.excluded.has(item.key)
    )
  ) {
    throw new DraftHold(
      "Name the question that Josh answered so Director can verify which drafts were shown",
    );
  }

  if (!verifiedQuestion && !allowSeveral) {
    let matches = all.filter(({ ref }) =>
      reply.numbers.has(draftKey(ref)) && reply.included.has(draftKey(ref))
    );
    if (!matches.length) {
      matches = all.filter(({ ref }) =>
        reply.included.has(draftKey(ref)) || reply.unclear.has(draftKey(ref))
      );
    }
    if (!matches.length && !reply.explicit && !reply.excluded.size) {
      matches = all.filter(({ ref, author }) => matchesDescription(reply.text, ref, author));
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
    const { key } = target;
    const namedByQuestion = offered?.included.has(key) && !offered.excluded.has(key);
    const namedByMessage = reply.included.has(key);
    // A subset replaces the offer. An addition extends it. An explicit exclusion
    // always wins, even if the coordinator supplied the full list.
    let reason: string | undefined;
    if (
      choiceAmbiguous || reply.unclear.has(key) || reply.maybe.has(key) ||
      (namedByMessage && reply.excluded.has(key)) ||
      (!reply.explicit && reply.unclear.size > 0)
    ) {
      reason =
        `The reply is ambiguous for draft ${target.parsed.number}; ask Josh which drafts he means`;
    } else if (reply.excluded.has(key)) {
      reason = "Josh's reply set this draft aside";
    } else if (verifiedQuestion && !namedByMessage) {
      if (!namedByQuestion) reason = "the question did not name it";
      else if (reply.explicit && !reply.addition) reason = "Josh's reply did not select it";
      else if (!acceptsOffer) {
        reason = "Josh's reply did not approve the handover; ask him to confirm";
      }
    } else if (!verifiedQuestion && allowSeveral && !namedByMessage) {
      reason = "Josh's message did not name it";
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

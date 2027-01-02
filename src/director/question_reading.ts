/**
 * Read a reply that picks none of a question's choices
 * (`skills/director/design.md#when-no-listed-choice-fits`).
 *
 * The coordinator judges what Josh's words mean. Which messages are his, when he sent them and
 * which question they can settle are checked here.
 */
import {
  type ConversationMessage,
  type HumanMessage,
  type readConversation,
  type ShownText,
  skillCallIn,
} from "./human_messages.ts";
import { DirectorRefusal } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import { plainQuestion, typedTime } from "./question_reply.ts";
import { choices, repeatsQuestion, showsNames } from "./question_wording.ts";
import { withoutAmounts } from "./reply_amounts.ts";
import { WORKER_LABELS } from "./urgent_selection.ts";
import {
  clarifying,
  type CoordinatorRecord,
  type PendingQuestion,
  questionHold,
  repliedElsewhere,
  type ReplyRef,
  type RunRecord,
  unclearUntil,
} from "./record.ts";

/** One message from Josh, with the questions he was shown just before he sent it. */
interface JoshMessage {
  /** Names the session as well, because two sessions can number their messages alike. */
  ref: string;
  timestamp: string;
  /** When he typed it, if the tool delivered it later. Nothing shown after this can prompt it. */
  typedAt?: number;
  text: string;
  /** The questions shown since his previous message in that session. */
  asked: string[];
  /** He started or resumed work with it, so it is never a reply. */
  command?: true;
  /** Another question that it already settled, in any run. */
  settled?: string;
  /** Other questions that it already left unclear. */
  unclear?: string[];
  /** The end of what he was shown last, for a message sent since the question was asked. */
  shown?: string;
}

export interface ReplyEvidence {
  runId: string;
  question: PendingQuestion;
  holds: string;
  /** Every unanswered question in an unfinished run, for judging which one his words fit. */
  open: {
    id: string;
    runId: string;
    text: string;
    /** The pull request or issue that it is about, when it names one. */
    target?: string;
    /** He has already had the one follow-up about it. */
    clarified?: true;
  }[];
  /** Everything Josh sent to this run's coordinators, oldest first. */
  messages: JoshMessage[];
  /** Sessions that may hold his reply but cannot be read, or whose time with the run is unknown. */
  unreadable: string[];
  /** When the last of those lost the run. Absent when that is unknown. */
  unreadableUntil?: string;
  /** Every follow-up about this question, including one saved under another question. */
  clarifications: Pick<PendingQuestion, "followUp" | "missing">[];
  /** He was asked to clear this up, so only a message sent after this time can settle it. */
  unclearUntil?: string;
  digest: string;
}

/** A question or a choice that asks for a force push. A mention of one in passing is not enough. */
const ASKS_FORCE_PUSH = /^[\s\d.)*_-]*force(?:\s+|-)push|\bforce(?:\s+|-)push[^.?!\n]*\?/im;
const FORCE_PUSH_REPLY =
  /^\s*(?:(?:yes|please|could you|can you|go ahead and)[,:]?\s+)*force(?:\s+|-)push\s/i;

const refOf = ({ tool, sessionId, messageId }: Omit<ReplyRef, "timestamp">) =>
  `${tool}/${sessionId}/${messageId}`;

/** What one question is about, such as `pr:owner/repo#1`, or an issue without the `pr:`. */
const targetOf = ({ pullRequest, assignment }: PendingQuestion): string | undefined =>
  pullRequest
    ? `pr:${pullRequest.repository}#${pullRequest.number}`.toLowerCase()
    : assignment?.toLowerCase();

/**
 * Pull requests and issues that a text names, with any more numbers listed after one. A link counts
 * whole, from any label or scheme in front of it to the page or comment at its end.
 */
const NAMED = new RegExp(
  String
    .raw`(?:\b(?:PR|pull request|issue)\s+)?(?:<|\[(?<label>[^[\]\n]{0,300})\]\()?(?:https?://)?(?:www\.)?github\.com/(?<url>[\w.-]+/[\w.-]+)/(?<path>pull|issues)/(?<a>\d+)(?:/[\w/-]+)?(?:\?[\w=&%-]+)?(?:#[\w-]+)?(?:\s+"[^"\n]*"(?=\)))?[>)]?|(?:\b(?<kind>PRs?|pull requests?|issues?)(?:\s*|(?<=(?:^|[^\w./-])(?:PRs?|issues?))-)(?:numbers?\s*)?#?|(?<![\w.-])#)(?<c>\d+)(?<more>(?:\s*(?:,|and|or|&|to|through|-)+\s*#?\d+)*)|(?<repo>\w[\w.-]*(?:/[\w.-]+)?)#(?<b>\d+)`,
  "gi",
);

/** His words without the marks that only change how they look, such as bold or code. */
const unformatted = (text: string): string =>
  text.replace(/[*`\u200B-\u200D\u2060\uFEFF]/g, "")
    .replace(/(?<![\w./#-])_+(?=\S)|(?<=\S)_+(?![\w/#-]|\.\w)/g, "");

/** One place where a text names work. A number and the link right after it are one place. */
interface Span {
  start: number;
  end: number;
  /** Where the words that lead up to it end. */
  lead: number;
  numbers: number[];
  repo?: string;
  kind?: "pr" | "issue";
  link: boolean;
  /** Its number and its link name different work. */
  conflict: boolean;
  /** It leaves a choice between its numbers, as in "PRs 1 or 2". */
  choice: boolean;
}

interface Mention extends Span {
  /** The words rule it out, as in "not PR 1". */
  excluded: boolean;
  /** It only compares or sets a time, as in "same as PR 1" or "once PR 1 is merged". */
  aside: boolean;
  /** Neither of those, and not part of a condition or a report such as "PR 1 is merged". */
  direct: boolean;
  /** It is certainly no order of his: a report, or only part of a condition. */
  background: boolean;
  /** The words just before it tell Director to do something with it. */
  ordered: boolean;
  /** It leaves a choice, between its own numbers or with the mention before it. */
  choice: boolean;
  /** The first mention in the same list, as in "PR 1, PR 2 and PR 3". */
  list: number;
}

const WORKERS = WORKER_LABELS.join("|");

/** What leaves a choice between two numbers or mentions. */
const OR = /\b(?:n?or|vs|versus|else|otherwise|alternatively)\b/i;
/** What can stand between one of the words below and the work that it is about. */
const LINK = String.raw`(?:\s+(?:for|on|about|in))?(?:\s+the)?[\s*_"'` + "`(]*$";
const EXCLUDED = new RegExp(
  String.raw`(?:\b(?:not|nor|except|excluding|besides|instead of|(?:other|rather) than)|n['’]t)` +
    LINK,
  "i",
);
// "Look after PR 1" and "I'd like PR 1 to wait" are about that work itself.
const CONDITION = `\\b(?:${
  [
    "once|until|till|before|when|while|if|unless|because|since|provided|assuming|pending|following",
    "as soon as|the moment|depending on|whoever",
    String.raw`same(?: \w+)? as|as (?:with|in|on)`,
    String.raw`(?<!\blook(?:s|ing)? )after|(?<!(?:\bwould|\bi|\bwe|['’]d) )like`,
  ].join("|")
})\\b`;
/** As in "after merging PR 1" or "once you have closed PR 1". */
const COMPLETING = String.raw`(?:\s+(?:(?:you|we|i|they)(?:['’]ve|['’]re| have| are)?\s+)?` +
  String.raw`(?:done with|(?:merg|clos)(?:e|ed|ing)|(?:finish|land)(?:ed|ing)?))?`;
const ASIDE = new RegExp(CONDITION + COMPLETING + LINK, "i");
/** What follows work that is only reported on or ordered. "PR 1 is done by Terra" says what to do. */
const REPORT =
  /^[\s*_"'`(]*(?:(?:is|was|are|were|has|have|had|gets?|got)\s+(?:(?:been|be|already|now|just|finally|almost|still|not|all)\s+)*)?(?:merge[ds]|close[ds]|done|finishe[ds]|land(?:s|ed)|approved|ready|green|pass(?:es|ed|ing)|(?:goes |comes )?first)\b(?!\s+by\b)/i;
/** What ends a list that shares one of the words above, as in "once PR 1 and PR 3 merge". */
const LIST_END = /^\s*(?:(?:merge|close|finish|land|pass)\b|[.,;:!?)]|$)/i;
/** One of his orders, as in "use Terra for", "hold" or "Terra for", up to the work it is about. */
const ORDER = new RegExp(
  String
    .raw`(?<!\b(?:you|we|i|they|he|she|it|to|on)\s+)\b(?:hold|pause|keep|leave|skip|stop|` +
    String.raw`use|assign|give|send|put|pick|choose|try|go with|(?:have|let)\s+(?:${WORKERS})|` +
    String.raw`(?:${WORKERS})(?=\s+(?:for|on)(?:\s+the)?[\s*_"'(]*$))\b`,
  "gi",
);
const ANY_ORDER = `(?:${ORDER.source})`;
/** A polite opening that sets no condition, as in "if possible" or "when you can, use Terra". */
const COURTESY = new RegExp(
  String.raw`\b(?:if (?:(?:it|that)(?:['’]?s| is) )?(?:at all )?possible|` +
    String
      .raw`(?:(?:if|when|whenever|once|as soon as) you (?:can|could)|if so|when ready|if (?:needed|necessary))` +
    String.raw`(?=\s*(?:$|and\b|but\b|(?:then |please )*${ANY_ORDER}))|` +
    String
      .raw`(?:if|when|whenever|once|as soon as) you (?:(?:get|have) (?:a|the) (?:chance|moment|minute|second)|have time)|` +
    String
      .raw`if you (?:don['’]?t|do not) mind|if (?:that|it)(?:['’]?s| is) (?:ok|okay|fine|all right)|` +
    String
      .raw`while you(?:['’]?re| are) at it|(?:like|as) i (?:said|asked)(?: before| earlier)?)(?!\w)`,
  "gi",
);
/** A condition that is complete before the order after it, as in "if Luna is busy". */
const COMPLETE =
  /(?:\b(?:is|are|was|were)\s+(?:(?:not|still|too|already|now|all|finally|been)\s+)*\w+(?:\s+of\s+\w+)?|_\s+(?:merges|closes|lands|passes))\s+(?:(?:then|please)\s+)*$/i;
/** Another order or model after a condition, as in "since Luna quit run Terra on PR 1". */
const MORE_THAN_CONDITION = new RegExp(
  String.raw`\b(?:and|but|then)\b|\w\W.*\b(?:${WORKERS})\b`,
  "i",
);
/** What follows a condition that ends with the work it is about. */
const CONDITION_END = new RegExp(String.raw`^[\s*_"')]*(?:$|[.,;:!?]|${ANY_ORDER})`, "i");

type Work = Pick<Span, "numbers" | "repo" | "kind">;

/** Whether two ways to name work can mean the same. A name without its owner fits any owner. */
const sameRepo = (one?: string, two?: string) =>
  !one || !two || one === two || one.endsWith(`/${two}`) || two.endsWith(`/${one}`);
const sameWork = (one: Work, two: Work) =>
  two.numbers.every((number) => one.numbers.includes(number)) && sameRepo(one.repo, two.repo) &&
  (!one.kind || !two.kind || one.kind === two.kind);

/** What joins a number to its own link, as in "PR 2 (https://...)" or "PR 2: https://...". */
const APPOSED = new RegExp(
  String
    .raw`^[\s*_\x60]*(?:(?:[(<:=–—-]|(?:at|see|link|url|aka|namely|that is|that['’]?s)\b[:,]?|` +
    String.raw`i\.e\.,?)[\s*_\x60]*)*$`,
  "i",
);
/** A few words first, as in "PR 2 (see https://...)", or a comma. These can also add other work. */
const LOOSELY_APPOSED = /^[\s*_`]*(?:,\s*|\([^()\n]{0,40})$/;
/** A plain number right before a link, unless it picks a choice. */
const BARE_LABEL =
  /(?<![\w.#/-])(?<!\b(?:option|choice)\s+(?:number\s+)?)(\d+)\s*(?:[(<:–—-]\s*)*$/i;

/** Every place where a text names work, with a number and its own link read as one. */
function spans(text: string): Span[] {
  const found: Span[] = [];
  for (const match of text.matchAll(NAMED)) {
    const { url, path, a, repo, b, kind, c, more } = match.groups!;
    const word = (path ?? kind)?.toLowerCase(), name = (url ?? repo)?.toLowerCase();
    const item: Span = {
      start: match.index,
      lead: match.index,
      end: match.index + match[0].length,
      numbers: [a ?? b ?? c, ...more?.match(/\d+/g) ?? []].map(Number),
      ...(name ? { repo: name } : {}),
      ...(word ? { kind: word.startsWith("issue") ? "issue" as const : "pr" as const } : {}),
      link: !!url,
      conflict: false,
      choice: OR.test(more ?? ""),
    };
    const last = found.at(-1), gap = text.slice(last?.end ?? 0, item.start);
    const bare = item.link && BARE_LABEL.exec(gap);
    if (bare) {
      item.start = item.lead = (last?.end ?? 0) + bare.index;
      item.conflict ||= Number(bare[1]) !== item.numbers[0];
    }
    // "(the link)" ends with its own bracket, and "([label](link))" has one more after it.
    const open = /<|\]\(/.test(match[0]) || match[0].at(-1) !== ")";
    const closing = open ? /^[\s*_`]*\)/.exec(text.slice(item.end))?.[0] : "";
    const closes = closing !== undefined;
    const inside = /^[\s*_`]*\(/.test(gap), same = !!last && sameWork(last, item);
    const joins = !!last && !bare &&
      ((item.link || inside && closes) && !(last.link && item.link && !same) && APPOSED.test(gap) ||
        (item.link || inside) && same && LOOSELY_APPOSED.test(gap));
    if (!joins) {
      found.push(item);
      continue;
    }
    // "Issue 5 (the link to its pull request)" names two things, and the same words lead up to both.
    if (
      !same && last.kind && item.kind && last.kind !== item.kind &&
      last.numbers[0] !== item.numbers[0]
    ) {
      found.push({ ...item, lead: last.lead });
      continue;
    }
    last.conflict ||= item.conflict || !same;
    last.end = item.end + (inside ? closing ?? "" : "").length;
    last.link ||= item.link;
    last.kind ??= item.kind;
    if (item.repo?.includes("/")) last.repo = item.repo;
  }
  return found;
}

const blank = (words: string): string => "_".repeat(words.length);
/** His words with every mention blanked out, so that nothing inside a link is read as a word. */
const masked = (text: string): string =>
  spans(text).reduce(
    (words, { start, end }) => words.slice(0, start) + "_".repeat(end - start) + words.slice(end),
    text,
  );
/** The words of the clause that a text ends in. */
const lastClause = (before: string): string => masked(before).split(/[.,;:!?()\n–—]/).at(-1)!;

/** How his words lead up to a mention, and whether they give an order about it. */
function leadUp(
  before: string,
  after: string,
): Pick<Mention, "ordered" | "direct" | "background"> {
  const clause = lastClause(before);
  const condition = [...clause.matchAll(new RegExp(CONDITION, "gi"))].at(-1);
  const since = clause.slice(condition ? condition.index + condition[0].length : 0);
  const orders = [...since.matchAll(ORDER)], report = REPORT.test(after);
  // "If Luna is busy use Terra for PR 1" is an order. "If the others use Terra for PR 1" is not.
  const complete = orders.length > 0 && COMPLETE.test(since.slice(0, orders[0].index));
  return {
    direct: !report && (!condition || complete),
    background: !orders.length && (report ||
      !!condition && !MORE_THAN_CONDITION.test(since) && CONDITION_END.test(after)),
    ordered: orders.length > 0,
  };
}

/** The work that he was just shown, without its number. */
const SHOWN_WORK = /\bthis (?:PR|pull request|issue|one)\b|(?<=\w )here\b(?!['’])/gi;

function mentions(text: string): Mention[] {
  const found: Mention[] = [];
  for (const span of spans(text)) {
    const before = text.slice(0, span.lead), after = text.slice(span.end);
    const gap = text.slice(found.at(-1)?.end ?? 0, span.start).replace(/[*_`]/g, "").trim();
    // "(or)", "— or —" and "or else" leave the same choice as a plain "or".
    const choice = OR.test(gap) && gap.match(/[\p{L}\d]+/gu)!.length <= 3;
    const earlier = choice || /^,?\s*(?:and|&)$/i.test(gap) ? found.at(-1) : undefined;
    const shared = REPORT.test(after) || LIST_END.test(after) ? earlier : undefined;
    const words = before.replace(COURTESY, " "), lead = leadUp(words, after);
    // "After this fix (a link)" still sets a time, although the link stands in brackets.
    const outside = words.replace(span.link ? /[(:–—-]\s*$/ : /\(\s*$/, " ");
    const excluded = EXCLUDED.test(words) || !!shared?.excluded;
    const aside = !excluded && (ASIDE.test(words) || !!shared?.aside);
    found.push({
      ...span,
      excluded,
      aside,
      ...lead,
      direct: lead.direct && leadUp(outside, after).direct && !excluded && !aside &&
        !earlier?.aside,
      choice: span.choice || !!earlier && choice,
      list: found.length && (earlier || gap === ",") ? found.at(-1)!.list : found.length,
    });
  }
  return found;
}

const WORKER_NAMED = new RegExp(String.raw`\b(?:${WORKERS})\b`, "gi");
/** Nothing more about the work just named. */
const NO_MORE = /^[\s*_"'`)]*(?:$|[.,;!?\n])/;
/** "PR 1 can wait" beside an order for other work changes nothing in that order. */
const CAN_WAIT =
  /^[\s*_"'`)]*(?:(?:can|could|should|will|must|has to)\s+wait|waits|(?:can |will )?comes? later|later)\s*(?:$|[.,;!?])/i;

/** Words for one part of a list, as in "use Terra for the first". */
const PART_OF_LIST =
  /\bthe (?:first|second|third|last|former|latter|others?|rest|(?:small|bigg|larg|easi|hard)er)\b/i;
/** The few whole replies that give one direction for everything in a list, here written as "=". */
const ONE_DIRECTION = (() => {
  const worker = `(?:${WORKERS})(?: (?:at )?(?:low|medium|high|xhigh|max)(?: effort)?)?`;
  const all = "(?:both|them|these|those|both of them|all of them)";
  const task = `(?: (?:to )?(?:fix|handle|do|take|finish|repair|work on)(?: ${all})?)?`;
  const pick = `(?:use|choose|pick|try|go with|assign|have|let) ${worker}${task}`;
  const may = "(?:(?:can|could|should|must|will) )?(?:both )?";
  const before = [
    `${pick}(?: (?:for|on|to))?(?: both)? =`,
    `${worker}(?: (?:for|on|takes?|fix(?:es)?|handles?|does|gets?))(?: both)? =`,
    `(?:give|assign|send) (?:both )?= to ${worker}`,
    "(?:put|keep|leave) (?:both )?= on hold",
    "(?:hold|pause|stop|skip)(?: off)?(?: on)?(?: both)? =",
  ];
  const after = [
    `${pick}(?: (?:for|on) ${all})?`,
    `${worker}(?: for ${all})?`,
    `${may}go to ${worker}`,
    `${may}(?:wait|(?:stay|go|be) on hold)`,
    `(?:hold|pause|stop|skip)(?: off)?(?: on)?(?: ${all})?`,
  ];
  // A short condition, as in "once PR 3 is merged", with no room for a part of the list or an order.
  const part =
    "first|second|third|last|former|latter|others?|one|ones|either|each|whichever|rest|" +
    `only|order|and|but|or|then|not|=|${WORKERS}`;
  const word = `(?!(?:${part})\\b|${ANY_ORDER})[\\w'’]+`;
  const condition = "(?:once|until|when|while|if|after|before|because|since|as soon as) " +
    `(?:merging )?${word}(?: (?!(?:is|are)\\b)${word})?(?: (?:is|are|has|have|gets?)` +
    `(?: (?:still|already|too|all|both|finally|been|now))*(?: ${word})?)?`;
  const polite = "(?:please|thanks?|thank you|yes|yeah|yep|ok|okay|sure|i think|so|then|and|just)";
  const end = "(?:please|thanks?|thank you|now|for now|today|too|as well|instead|both)";
  return new RegExp(
    `^(?:${polite},? )*(?:${condition}, )?(?:${polite},? )*` +
      `(?:${before.join("|")}|(?:(?:(?:for|on|as for) )?(?:both )?=(?:[,:]| -)? )?(?:please )?(?:${
        after.join("|")
      }))` +
      `(?:,? (?:but )?not _)?(?:,? ${condition})?(?:[,.!]? ${end})*[.!]?$`,
    "i",
  );
})();

/**
 * Whether the whole reply is one direction that certainly covers the list with this mention. For a
 * list in a condition, it is one direction for the work he was shown.
 */
function sharedOrder(text: string, all: Mention[], { list, aside }: Mention): boolean {
  const lists = all.reduce<Mention[][]>((found, item) => {
    if (found.at(-1)?.[0].list === item.list) found.at(-1)!.push(item);
    else found.push([item]);
    return found;
  }, []);
  let words = "", from = 0;
  for (const items of lists) {
    const [{ start }] = items, { end } = items.at(-1)!, own = !aside && items[0].list === list;
    if (own && items.some(({ choice }) => choice)) return false;
    words += text.slice(from, start).replace(/[=_]/g, " ") + (own ? "=" : "_");
    from = end;
  }
  words += text.slice(from).replace(/[=_]/g, " ");
  const plain = words.replace(COURTESY, " ").replace(/[*`"]/g, "").replace(/\s*\n\s*/g, ". ")
    .replace(/\s+/g, " ").replace(/ (?=[,.!])/g, "").replace(/^[\s,.]+|\s+$/g, "");
  const shown = / (?:for|on) this(?: (?:PR|pull request|one))?\b/i;
  return ONE_DIRECTION.test(aside ? plain.replace(shown, "") : plain);
}

/** Words that only compare or describe, as in "it's easier than PR 1". */
const DESCRIBES = /^[\s*_"'`]*$|\b(?:it|its|it['’]s|which|that|that['’]s)\b|\bthan(?:\s+the)?\s*$/i;
/** Whether his words could say what to do with this work, apart from a list that it is in. */
function directed(text: string, { start, end, ordered }: Mention): boolean {
  const clause = lastClause(text.slice(0, start));
  return ordered || !NO_MORE.test(text.slice(end)) || clause.search(WORKER_NAMED) >= 0 ||
    !DESCRIBES.test(clause);
}

/** Whether his words point at the work that he was just shown, such as "this PR". */
const pointsAtShown = (text: string): boolean =>
  [...masked(text).matchAll(SHOWN_WORK)].some(({ index }) => {
    const before = text.slice(0, index);
    return !EXCLUDED.test(before) && !ASIDE.test(before);
  });

/** Whether a mention names exactly this target. */
function names({ numbers, repo, kind }: Work, target: string): boolean {
  const [name, number] = target.replace(/^pr:/, "").split("#");
  return numbers.every((item) => item === Number(number)) &&
    (!repo || repo === name || repo === name.split("/")[1]) &&
    (!kind || (kind === "pr") === target.startsWith("pr:"));
}

/** Whether a mention includes this target. Pull requests and issues share their numbers. */
const about = ({ numbers, repo }: Work, target: string): boolean =>
  numbers.some((number) => names({ numbers: [number], repo }, target));

/** One labeled choice, as in "option 2". A list of numbers after the label can name other work. */
const OPTION =
  /\b(?:option|choice)\s*(?:number\s*)?#?(\d+)\b(?!(?:\s*(?:,|and|or|&|to|through|-))+\s*#?\d)/gi;

/** The numbers of the choices that a question lists. */
const listedIn = (question: string): number[] =>
  [...question.matchAll(/^\s*(\d+)[.)]\s/gm)].map(([, number]) => Number(number));
/** His words without the labeled choices that the question lists, which are no other target. */
const withoutChoices = (text: string, question: string): string =>
  text.replace(OPTION, (label, number) => listedIn(question).includes(Number(number)) ? "" : label);

/** A plain number that is no clock time, percentage, version or list marker, as in "hold 2". */
const PLAIN_NUMBER = /(?<![\w.:#$]|\w-)(?<!^\s*(?=\d+[.)]\s))\d+\b(?!\s*(?:[%:]\s*\d|%)|\.\d)/gim;

/** The numbers that can name work on their own, and where they stand. */
function plainNumbers(text: string): { number: number; start: number; end: number }[] {
  const words = text.replace(NAMED, blank);
  const named = spans(text).map(({ start }) => start);
  return [...words.matchAll(PLAIN_NUMBER)].filter(({ index }) => {
    const before = words.slice(0, index);
    return !named.includes(index) && !EXCLUDED.test(before) && !ASIDE.test(before);
  }).map(({ 0: digits, index }) => ({
    number: Number(digits),
    start: index,
    end: index + digits.length,
  }));
}

/**
 * A reply as its checks read it: without formatting, the question's own choices or amounts. A link whose
 * label names more or other work than the link becomes plain text, with the link after its own
 * number. Its label then means what the same words mean anywhere else.
 */
function wordsOf({ text }: JoshMessage, { question, open }: ReplyEvidence): string {
  const targets = [targetOf(question), ...open.map(({ target }) => target)];
  const words = withoutAmounts(withoutChoices(unformatted(text), question.text));
  return words.replace(NAMED, (...match) => {
    const [name] = match, { label, url } = match.at(-1) as Record<string, string | undefined>;
    if (!label || !url) return name;
    const at = name.indexOf("["), [link] = /[^\s)]+/.exec(name.slice(at + label.length + 3))!;
    const [work] = spans(link), named = spans(label), numbers = plainNumbers(label);
    const same = (item: Work) => item.numbers.length === 1 && sameWork(item, work);
    const others = numbers.filter(({ number }) => !same({ numbers: [number] }));
    const more = named.some((item) => !same(item)) || /^\W*\d+\W*$/.test(label) && others.length ||
      others.some(({ number }) =>
        targets.some((target) => target && about({ numbers: [number] }, target))
      );
    if (!more) return name;
    const own = named.find((item) => sameWork(item, work)) ??
      numbers.find(({ number }) => same({ numbers: [number] }));
    const end = own?.end ?? label.length;
    return `${name.slice(0, at)}${label.slice(0, end)} (${link})${label.slice(end)}`;
  });
}

/** The pull requests and issues that the other open questions are about. */
const otherTargets = ({ question, open }: ReplyEvidence): string[] =>
  open.flatMap(({ id, target }) => id !== question.id && target ? [target] : []);

/** Whether a plain number that is no choice here is another open question's work. */
function numbersOther(text: string, evidence: ReplyEvidence): boolean {
  const choices = listedIn(evidence.question.text), others = otherTargets(evidence);
  return plainNumbers(text).some(({ number }) =>
    !choices.includes(number) && others.some((target) => about({ numbers: [number] }, target))
  );
}

/** What leads up to a number that an order is about, as in "For 3 use Terra" or "hold 3". */
const LEADS_TO_WORK =
  /(?:^|[.,;:!?(\n–—]|\b(?:and|but|then|so|also|please))\s*(?:as\s+)?(?:for|on|in)\s+$/i;
const FOR_WORK = /\b(?:for|on|about|regarding)\s+(?:the\s+)?(?:numbers?\s+)?$/i;
/** An order, or what a worker does, as in "Terra should fix 2681". */
const ACTS_ON_WORK = new RegExp(
  `(?:${ANY_ORDER}|\\b(?:let|have|start|finish|complete|merge|close|review|fix|repair|handle|` +
    `take|do|own|update|address|resolve|rebase|push|move|switch|land|retry|rerun|recheck|check|` +
    `test|build|run|work\\s+on|pick\\s+up|take\\s+over|look\\s+at)|` +
    `\\b(?:${WORKERS})\\s+(?:(?:can|could|should|must|will)\\s+)?(?:takes?|do|does|fix(?:es)?|` +
    String.raw`handles?|gets?|owns?|finish(?:es)?|repairs?|reviews?|runs?))\s+(?:numbers?\s+)?$`,
  "i",
);
/** As in "the 2681 fix", but not "the 3 review comments". */
const THE = /\bthe\s+$/i;
const ITS_WORK =
  /^\s+(?:fix|work|change|branch|build|review|repair|update|task|job|one)\b(?!\s+[a-z]*[^s]s\b)/i;
/** Words that end or break a counted plural noun phrase, never acting as its adjective. */
const STOP_COUNT = new RegExp(
  `^(?:${
    [
      "and|or|nor|but|yet|so|then|because|since|unless|until|till|while|when|whenever|where|once",
      "if|though|although|whether|than|as|for|on|in|at|to|with|without|from|by|via|of|about",
      "around|before|after|during|through|into|onto|over|under|between|against|across|toward",
      "towards|near|off|out|up|down|not|no|never|except|excluding|besides|instead|rather|right",
      "now|today|tonight|tomorrow|soon|later|asap|immediately|already|still|again|always|often",
      "sometimes|perhaps|maybe|just|only|even|also|too|very|really|please|thanks|thank|yes|yeah",
      "yep|ok|okay|sure|fine|well|here|there|first|next|back|away|alone|anyway|however|otherwise",
      "actually|basically|probably|definitely|certainly|directly|separately|locally|manually",
      "automatically|i|we|you|they|he|she|it|me|us|him|her|them|my|our|your|their|his|its|this",
      "that|these|those|the|a|an|both|all|each|every|either|neither|some|any|none|who|which|what",
      "whose|is|are|was|were|be|been|being|am|do|does|did|have|has|had|can|could|will|would",
      "shall|should|may|might|must|use|try|hold|pause|keep|leave|skip|stop|assign|give|send|put",
      "pick|choose|go|let|make|finish|rebase|wait|stay|get|take|verify|confirm|ensure|add|remove",
      "delete|drop|tell|ask|want|need|handle|prs|issues",
      WORKERS,
    ].join("|")
  })$`,
  "i",
);
/** Words ending in -s that are verbs, adverbs or pronouns rather than counted plural objects. */
const NOT_PLURAL_NOUN = new RegExp(
  `^(?:${
    [
      "afterwards|nowadays|meanwhile|whereas|regardless|nonetheless|nevertheless|hers|ours|yours",
      "theirs|goes|runs|waits|stays|uses|gets|moves|fixes|takes|handles|owns|finishes|repairs",
      "reviews|passes|merges|closes|lands|changes|belongs|needs|wants|keeps|starts|stops|works",
      "fails|breaks|builds|checks|pushes|tries|retries|tests|makes|gives|sends|puts|sets|cuts|caps",
      "lets|helps|looks|seems|comes|means|says|tells|shows|leaves|opens|posts|picks|skips|holds",
      "pauses|assigns|includes|adds|removes|applies|commits|updates|deletes|writes|reads|calls",
      "blocks|allows|grants|permits|requires",
    ].join("|")
  })$`,
  "i",
);
const PLURAL_OBJECT = /^[a-z][a-z-]*(?:[^sui]s|es)$/i;

/** Whether a small number right before these words counts plural objects, as in "3 new endpoints". */
function countsObjects(number: number, after: string): boolean {
  if (number < 2 || number >= 100) return false;
  let offset = 0;
  for (let words = 0; words < 4; words++) {
    const match = /^(\s+)([a-z][a-z-]*)(?=$|[\s.,;:!?()[\]"'–—])/i.exec(after.slice(offset));
    if (!match) return false;
    const word = match[2].toLowerCase();
    if (STOP_COUNT.test(word)) return false;
    if (PLURAL_OBJECT.test(word) && !NOT_PLURAL_NOUN.test(word)) return true;
    if (/ly$/i.test(word)) return false;
    offset += match[0].length;
  }
  return false;
}

/** "For 3 switch to Terra" goes on with an order, and "for 3 new endpoints" with what is counted. */
const ORDER_FOLLOWS = new RegExp(
  String
    .raw`^\s+(?:${ANY_ORDER}|(?:let|have|the|${WORKERS})\b|(?![a-z]*[^s]s\b)[a-z]+(?:\s*(?:$|[.,;:!?])|` +
    String.raw`\s+(?:the|an?|it|its|this|to|on|for|with|${WORKERS})\b))`,
  "i",
);
/** As in "3 goes to Terra", "3 should wait" or "3: Terra". */
const WORK_ACTS = new RegExp(
  String
    .raw`^\s+(?:(?:can|could|should|must|will|has\s+to|needs\s+to)\s+)?(?:goes|go|waits?|stays?|` +
    String.raw`runs?|uses?|gets?|moves?|switch(?:es)?|belongs|is\s+for)\b|` +
    String.raw`^\s*[:–—-]\s*(?:${ANY_ORDER}|(?:${WORKERS})\b)`,
  "i",
);
const STARTS_ORDER =
  /(?:^|[.,;:!?(\n–—]|\b(?:and|but|then|so|also|please|sure|ensure|that|let|have))\s*$/i;
/** Phrases that immediately turn a preceding small number into a quantity, as in "start 3 at a time". */
const QUANTITY_NEXT = /^\s+(?:at\s+(?:a\s+time|most|least)|in\s+total|each)\b/i;
/** "In parallel" and "at once" count only after a concurrency verb, not after "for 2681". */
const CONCURRENT_NEXT = /^\s+(?:in\s+parallel|at\s+once)\b/i;
const CONCURRENT_VERB =
  /\b(?:start|run|do|keep|allow|launch|queue|schedule|execute|process|try|limit|cap)\s+$/i;

function countsTogether(number: number, before: string, after: string): boolean {
  if (number < 1 || number >= 100 || FOR_WORK.test(before) || LEADS_TO_WORK.test(before)) {
    return false;
  }
  return QUANTITY_NEXT.test(after) ||
    number >= 2 && CONCURRENT_VERB.test(before) && CONCURRENT_NEXT.test(after);
}

/** Whether his words rule out this question's own work by its bare number, as in "not 2692". */
function excludesOwnNumber(text: string, own: string[], choices: number[]): boolean {
  const words = text.replace(NAMED, blank);
  const named = spans(text).map(({ start }) => start);
  return [...words.matchAll(PLAIN_NUMBER)].some(({ 0: digits, index }) => {
    const number = Number(digits);
    return !named.includes(index) && !choices.includes(number) &&
      EXCLUDED.test(words.slice(0, index)) &&
      own.some((target) => about({ numbers: [number] }, target));
  });
}

/** Whether `before` leaves an open parenthesis, as in "for 2681 (2692 is unrelated)". */
function inParens(before: string): boolean {
  let depth = 0;
  for (const ch of before) {
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
  }
  return depth > 0;
}

const AND_JOIN = /^\s*(?:,\s*)?(?:and|&)\s*$/i;
const CHOICE_JOIN = new RegExp(`^[^.;!?\\n]*(?:${OR.source}|(?<!\\S)/(?!\\S))[^.;!?\\n]*$`, "i");
/** Negation governing an instruction before or immediately after a target number or mention. */
const NEGATED_BEFORE =
  /\b(?:do\s+not|don['’]t|does\s+not|doesn['’]t|did\s+not|didn['’]t|never|cannot|can['’]t|won['’]t|will\s+not|should\s+not|shouldn['’]t|must\s+not|mustn['’]t|not\s+to|no\s+longer|avoid|refrain\s+from)\b|^\s*(?:no|not)\b/i;
const NEGATED_AFTER =
  /^\s*(?:[:–—-]\s*|\s+)(?:(?:should|must|will|can|could|does|do|did|is|are)\s+(?:not|never)\b|(?:shouldn|mustn|won|can|couldn|doesn|don|didn|isn|aren)['’]t\b|never\s+\w+)/i;

function governingClause(text: string, start: number): string {
  const before = masked(text.slice(0, start)).replace(COURTESY, " ");
  return before.split(/[.,;:!?(\n–—]|\b(?:and|but|then|so|while|whereas)\b/i).at(-1)!;
}

function isNegated(text: string, start: number, end: number): boolean {
  const before = text.slice(0, start), after = text.slice(end);
  return NEGATED_BEFORE.test(governingClause(text, start)) ||
    NEGATED_AFTER.test(after) ||
    LEADS_TO_WORK.test(before) && NEGATED_AFTER.test(after.replace(/^\s*,\s*/, " "));
}

const LIST_WORK_ACTS = new RegExp(
  String.raw`^\s+(?:(?:can|could|should|must|will|has\s+to|needs\s+to)\s+)?(?:both\s+)?` +
    String.raw`(?:goes|go|waits?|stays?|runs?|uses?|gets?|moves?|switch(?:es)?|belongs|` +
    String.raw`is\s+(?:for|done\s+by)|to\s+go\s+to)\b|` +
    String.raw`^\s*[:–—-]\s*(?:${ANY_ORDER}|(?:${WORKERS})\b)`,
  "i",
);

/** Whether a named mention of this question's own work carries a positive direction, not a side note or prohibition. */
function activeOwnMention(text: string, item: Mention, all: Mention[]): boolean {
  if (item.background) return false;
  const listItems = all.filter((other) =>
    other.list === item.list && !other.excluded && !other.aside
  );
  const head = listItems[0] ?? item, tail = listItems.at(-1) ?? item;
  const before = text.slice(0, item.start), after = text.slice(item.end);
  const headBefore = text.slice(0, head.start), tailAfter = text.slice(tail.end);
  if (
    inParens(before) || REPORT.test(after) || CAN_WAIT.test(after) ||
    isNegated(text, item.start, item.end) ||
    head !== item && isNegated(text, head.start, tail.end)
  ) {
    return false;
  }
  return item.ordered || head.ordered ||
    FOR_WORK.test(before) || FOR_WORK.test(headBefore) ||
    ACTS_ON_WORK.test(before) || ACTS_ON_WORK.test(headBefore) ||
    THE.test(before) && ITS_WORK.test(after) ||
    LEADS_TO_WORK.test(headBefore) && ORDER_FOLLOWS.test(tailAfter) ||
    STARTS_ORDER.test(headBefore) && LIST_WORK_ACTS.test(tailAfter) ||
    LIST_WORK_ACTS.test(after);
}

/**
 * Whether his words leave an `or`-alternative between this work and another target across bare and
 * named references alike, as in "2681 or PR 2692" or "PR 2692 or PR 2681".
 */
function hasAlternativeTarget(
  text: string,
  all: Mention[],
  own: string[],
  choices: number[],
  known: (number: number) => boolean,
  asked: (item: Mention) => boolean,
  broughtUp: string[],
): boolean {
  const isOwnNumber = (number: number) =>
    own.some((target) => about({ numbers: [number] }, target));
  const active = all.filter((item) =>
    !item.excluded && !item.aside &&
    (item.repo || item.kind || !item.numbers.every((number) => choices.includes(number)))
  );
  const isOtherMention = (item: Mention) =>
    asked(item) ||
    !own.some((target) => about(item, target)) && !broughtUp.some((target) => about(item, target));
  if (
    active.some((item) =>
      item.choice && (
        active.some((other) =>
          other.list === item.list && own.some((target) => about(other, target))
        ) ||
        item.numbers.some((number) => !isOwnNumber(number) && !known(number))
      )
    )
  ) {
    return true;
  }
  type RefToken = {
    start: number;
    end: number;
    numbers: number[];
    mention?: Mention;
  };
  const plain: RefToken[] = plainNumbers(text).filter(({ number, start, end }) =>
    !countsTogether(number, text.slice(0, start), text.slice(end)) &&
    !countsObjects(number, text.slice(end))
  ).map(({ number, start, end }) => ({ start, end, numbers: [number] }));
  const tokens: RefToken[] = [
    ...plain,
    ...active.map((mention) => ({
      start: mention.start,
      end: mention.end,
      numbers: mention.numbers,
      mention,
    })),
  ].sort((a, b) => a.start - b.start);
  const isOther = (tok: RefToken) =>
    tok.mention
      ? isOtherMention(tok.mention)
      : tok.numbers.some((number) => !isOwnNumber(number) && !known(number));
  for (let i = 1; i < tokens.length; i++) {
    const prev = tokens[i - 1], curr = tokens[i];
    if (prev.end > curr.start) continue;
    if (CHOICE_JOIN.test(text.slice(prev.end, curr.start)) && (isOther(prev) || isOther(curr))) {
      return true;
    }
  }
  return false;
}

/**
 * Whether his words direct other work by its number alone, as in "use Terra for 2681", without
 * directly assigning this question's own. Background mentions, prohibitions, or alternatives
 * ("2681 or 2692") never cancel another direct target.
 */
function numbersElsewhere(
  text: string,
  all: Mention[],
  own: string[],
  known: (number: number) => boolean,
): boolean {
  const isOwn = (number: number) => own.some((target) => about({ numbers: [number] }, target));
  const bareMentions = all.filter(({ repo, kind, excluded, aside }) =>
    !repo && !kind && !excluded && !aside
  );
  const bare = bareMentions.flatMap(({ numbers, start, end }) =>
    numbers.map((number) => ({ number, start, end }))
  );
  const sorted = [...plainNumbers(text), ...bare].sort((a, b) => a.start - b.start);
  const listHead = (index: number): number => {
    let head = index;
    while (
      head > 0 && sorted[head - 1].end <= sorted[head].start &&
      AND_JOIN.test(text.slice(sorted[head - 1].end, sorted[head].start))
    ) {
      head--;
    }
    return head;
  };
  const directedAt = (index: number): boolean => {
    const { number, start, end } = sorted[index];
    const before = text.slice(0, start), after = text.slice(end);
    if (countsTogether(number, before, after) || countsObjects(number, after)) return false;
    if (
      LEADS_TO_WORK.test(before) && ORDER_FOLLOWS.test(after) ||
      FOR_WORK.test(before) || ACTS_ON_WORK.test(before) ||
      THE.test(before) && ITS_WORK.test(after) ||
      STARTS_ORDER.test(before) && WORK_ACTS.test(after)
    ) {
      return true;
    }
    if (index > 0) {
      const prev = sorted[index - 1];
      if (prev.end <= start && AND_JOIN.test(text.slice(prev.end, start))) {
        const prevBefore = text.slice(0, prev.start);
        return LEADS_TO_WORK.test(prevBefore) && ORDER_FOLLOWS.test(after) || directedAt(index - 1);
      }
    }
    return false;
  };
  const hasOther = sorted.some((item, index) =>
    !isOwn(item.number) && !known(item.number) && directedAt(index)
  );
  if (!hasOther) return false;
  const assignsOwn = sorted.some((item, index) => {
    if (!isOwn(item.number)) return false;
    const before = text.slice(0, item.start), after = text.slice(item.end);
    const head = sorted[listHead(index)];
    if (
      inParens(before) || REPORT.test(after) || CAN_WAIT.test(after) ||
      isNegated(text, item.start, item.end) ||
      head !== item && isNegated(text, head.start, item.end)
    ) {
      return false;
    }
    return directedAt(index);
  });
  return !assignsOwn;
}

/**
 * Whether his words also say what to do with other work that an open question is about. One reading
 * cannot cover two orders, even when both start work or both hold it. Words that leave this unclear
 * settle neither question.
 */
function directsOther(text: string, mine: Mention[], all: Mention[], evidence: ReplyEvidence) {
  const choices = listedIn(evidence.question.text), others = otherTargets(evidence);
  return all.some((item) => {
    if (item.background || !others.some((target) => about(item, target))) return false;
    // "#1" can be one of the choices.
    if (!item.repo && !item.kind && item.numbers.every((number) => choices.includes(number))) {
      return false;
    }
    const waits = CAN_WAIT.test(text.slice(item.end)) && !item.ordered &&
      mine.some(({ ordered }) => ordered);
    if (waits) return false;
    // "Not PR 1 and PR 2" leaves it open whether he rules out both, and so does "use Terra, not
    // PR 1, PR 2". "Not PR 2, PR 1 goes to Terra" does not.
    const apart = item.excluded || item.aside, words = masked(text);
    const opens = !new RegExp(ANY_ORDER, "i").test(
      words.slice(0, item.start).split(/[.;!?\n]/).at(-1)!,
    );
    const listed = mine.some((own) =>
      own.list === item.list &&
      (!apart || !opens || /\b(?:and|n?or)\b|&/i.test(words.slice(item.end, own.start)))
    );
    return listed ? !sharedOrder(text, all, item) : !apart && directed(text, item);
  });
}

/**
 * Whether his words name other work and not this question's own, so that they never settle it, even
 * when it was the last question he was shown. Work that the question itself brings up is no other.
 */
function namesOtherWork(reply: JoshMessage, evidence: ReplyEvidence): boolean {
  const { question } = evidence;
  const text = wordsOf(reply, evidence), all = mentions(text);
  // A number and a link that disagree leave it open which work he means.
  if (all.some(({ conflict }) => conflict) || numbersOther(text, evidence)) return true;
  const own = [targetOf(question), question.assignment?.toLowerCase()].filter((target) =>
    target !== undefined
  );
  // Beside "this PR", a mention that is only background is no other work. An unclear one still is.
  const here = reply.asked.includes(question.id) && pointsAtShown(text);
  const others = otherTargets(evidence), choices = listedIn(question.text);
  const asked = (item: Mention) => others.some((target) => about(item, target));
  // "#1" alone names work only when it is no choice here and a question is open about it.
  const named = (item: Mention) =>
    item.repo || item.kind ||
    !item.numbers.every((number) => choices.includes(number)) &&
      (asked(item) || own.some((target) => about(item, target)));
  const said = all.filter((item) =>
    named(item) && !item.aside && (item.excluded || !item.background || !here)
  );
  // "Once PR 1 and PR 2 are ready, use Terra for the first" gives an order for a part of that list.
  const inCondition = all.filter(({ aside }) => aside);
  const unclear = inCondition.some((item) => {
    if (!asked(item)) return false;
    const list = inCondition.filter((other) => other.list === item.list);
    return list.some((other) => own.some((target) => about(other, target)))
      ? !sharedOrder(text, all, item)
      : list.flatMap(({ numbers }) => numbers).length > 1 && PART_OF_LIST.test(masked(text));
  });
  if (unclear || own.length > 0 && excludesOwnNumber(text, own, choices)) return true;
  // A question about the whole run has no work of its own. His words can still be for one other.
  if (!own.length) return said.length > 0 && said.every((item) => !item.excluded && asked(item));
  const [owner, name] = own[0].replace(/^pr:|#.*$/g, "").split("/");
  const broughtUp = mentions(question.text).flatMap(({ repo = name, numbers }) =>
    numbers.map((number) => `${repo.includes("/") ? repo : `${owner}/${repo}`}#${number}`)
  );
  const known = (number: number) =>
    choices.includes(number) ||
    [...broughtUp, ...plainNumbers(question.text).map((item) => `${owner}/${name}#${item.number}`)]
      .some((target) => about({ numbers: [number] }, target));
  if (hasAlternativeTarget(text, all, own, choices, known, asked, broughtUp)) return true;
  const rawMine = said.filter((item) =>
    !item.excluded && own.some((target) => about(item, target))
  );
  if (rawMine.length && directsOther(text, rawMine, all, evidence)) return true;
  const mine = rawMine.filter((item) => activeOwnMention(text, item, all));
  if (mine.length) return false;
  if (numbersElsewhere(text, all, own, known)) return true;
  return said.some((item) => {
    if (item.excluded) return own.some((target) => about(item, target));
    if (
      item.numbers.every((number) =>
        own.some((target) => about({ numbers: [number], repo: item.repo }, target)) ||
        broughtUp.some((target) => about({ numbers: [number], repo: item.repo }, target))
      )
    ) {
      return false;
    }
    // An issue and its pull request can be the same work, and only the saved question links them.
    const comparable = !item.kind ||
      own.some((target) => target.startsWith("pr:") === (item.kind === "pr"));
    return comparable || asked(item);
  });
}

/**
 * Whether Josh names this question's pull request or issue directly, so that his words fit it even
 * though he was shown another question since. A comparison or a condition is not enough. Anything
 * that could also fit another open question leaves doubt, and work that he rules out does not.
 */
function namesTarget(reply: JoshMessage, evidence: ReplyEvidence): boolean {
  const { question, open, messages } = evidence, text = wordsOf(reply, evidence);
  const target = targetOf(question), all = mentions(text);
  const said = all.filter(({ excluded, aside }) => !excluded && !aside);
  if (
    !target || pointsAtShown(text) || all.some(({ conflict }) => conflict) ||
    !said.some(({ repo, kind, direct }) => direct && (repo || kind)) ||
    !said.every((item) => names(item, target)) ||
    all.some((item) => item.excluded && about(item, target)) ||
    // "Use Terra after PR 1", with its link alone on the next line, still only sets a time.
    all.some((item) => item.aside && about(item, target)) &&
      !said.some((item) => directed(text, item))
  ) return false;
  const number = Number(target.split("#")[1]);
  // Numbers on their own, as in "hold 2", can name the other work too.
  const mentioned = plainNumbers(text).map((one) => one.number);
  const doubt = open.some((other) => {
    if (other.id === question.id) return false;
    if (mentions(other.text).some(({ numbers }) => numbers.includes(number))) return true;
    if (!other.target) return false;
    const also = other.target.split("#")[1];
    return said.every((item) => names(item, other.target!)) ||
      (Number(also) !== number && mentioned.includes(Number(also)));
  });
  return !doubt && messages.slice(0, messages.indexOf(reply))
    .some(({ asked }) => asked.includes(question.id));
}

const refuse = (message: string) => new DirectorRefusal("conflict", message);
const OTHER_WORK =
  "That message names other work; save it only for a question about that, or ask him what he wants here";

/** Refuse the questions that only their own exact reply or a verified reading can settle. */
function requireReadable(question: PendingQuestion): void {
  if (question.allowance) {
    throw refuse(
      `This question is about ${question.allowance} capacity; only a verified reading settles it`,
    );
  }
  if (question.repairPush || ASKS_FORCE_PUSH.test(question.text)) {
    throw refuse("A force push keeps its own exact reply; use answer");
  }
}

const sessionName = (
  { tool = "codex", sessionId }: Pick<CoordinatorRecord, "tool" | "sessionId">,
) => `${tool} ${sessionId}`;

/** One coordinator's time with the run, in milliseconds. An unknown time is NaN. */
interface Term {
  session: string;
  from: number;
  until: number;
}

/**
 * When each coordinator held the run. Only the current one has no end yet. A former one without a
 * saved end lost the run when the very next one took it over.
 */
function termsOf({ previousCoordinators, coordinator }: RunRecord): Term[] {
  const owners = [...previousCoordinators, coordinator];
  return owners.map((owner, index) => {
    const next = owners.at(index + 1), ended = Date.parse(owner.endedAt ?? "");
    const until = !next
      ? Infinity
      : Number.isNaN(ended) && next.generation === owner.generation + 1
      ? Date.parse(next.since)
      : ended;
    const from = Date.parse(owner.invocation?.timestamp ?? owner.since);
    return { session: sessionName(owner), from, until };
  });
}

/** Collect what Josh sent to every coordinator session recorded for the run. Changes nothing. */
export async function replyEvidence(
  record: RunRecord,
  others: readonly RunRecord[],
  questionId: string,
  read: typeof readConversation,
  env?: (name: string) => string | undefined,
): Promise<ReplyEvidence> {
  const matches = record.pendingQuestions.filter(({ id }) => id === questionId);
  if (matches.length !== 1) throw refuse(`No single question ${questionId} is saved in this run`);
  const [question] = matches;
  requireReadable(question);
  // Saving an older record stamps its questions with a later time, so count from the asking.
  const asked = Date.parse(question.askedAt);
  if (!Number.isFinite(asked)) throw refuse("When this question was asked is unknown");

  const owners = [...record.previousCoordinators, record.coordinator];
  const current = sessionName(record.coordinator);
  const sessions = [...new Map(owners.map((owner) => [sessionName(owner), owner])).values()];
  // A finished run has no open question, but Josh was still shown what it asked.
  const questions = [record, ...others].flatMap((run) =>
    run.pendingQuestions.map((item) => ({
      ...item,
      runId: run.runId,
      open: !item.answer && run.status !== "complete",
    }))
  );
  // Remove a longer wording first, so that a shorter one inside it is not counted as shown.
  const wordings = questions.flatMap(({ id, text, followUp }) => [
    { id, text, words: plainQuestion(text) },
    ...(followUp?.about.map((about) => ({
      id: about,
      text: followUp.text,
      words: plainQuestion(followUp.text),
    })) ?? []),
  ]).filter(({ words }) => words);
  const unique = [...new Set(wordings.map(({ words }) => words))]
    .sort((a, b) => b.length - a.length);
  const questionsIn = (texts: string[]): string[] => {
    const typed = texts.join("\n");
    let shown = plainQuestion(typed);
    const found = new Set<string>();
    for (const words of unique) {
      if (!shown.includes(words)) continue;
      shown = shown.replaceAll(words, " ");
      wordings.filter((item) => item.words === words && showsNames(typed, item.text))
        .forEach(({ id }) => found.add(id));
    }
    return [...found];
  };

  const clarifications = clarifying(questions, questionId)
    .map(({ followUp, missing }) => ({ followUp, ...(missing ? { missing } : {}) }));
  const unclear = unclearUntil(questions, questionId);

  const terms = termsOf(record);
  const gaps: { session: string; until: number }[] = [];
  const messages: (JoshMessage & { at: number })[] = [];
  const conversations = await Promise.all(sessions.map(async (owner) => {
    const acting = sessionName(owner) === current;
    const session = { tool: owner.tool ?? "codex" as const, sessionId: owner.sessionId };
    return { owner, acting, rows: await read(session, { env, acting }).catch(() => undefined) };
  }));
  for (const { owner, acting, rows } of conversations) {
    if (!rows && acting) {
      throw new DirectorRefusal("unreadable", "The coordinator's own session cannot be read");
    }
    const session = sessionName(owner), held = terms.filter((term) => term.session === session);
    // A term that ended before the question was asked cannot hold a reply to it.
    const lost = held.filter(({ from, until }) => !rows || Number.isNaN(from + until))
      .map(({ until }) => Number.isNaN(until) ? Infinity : until)
      .filter((until) => until >= asked);
    if (lost.length) gaps.push({ session, until: Math.max(...lost) });
    if (rows) {
      const { tool = "codex", sessionId } = owner;
      const { sent, uncertain } = sentIn(rows, owner, questionsIn, held, asked);
      if (uncertain) {
        const ends = held.map(({ until }) => Number.isNaN(until) ? Infinity : until)
          .filter((until) => until >= asked);
        if (ends.length) {
          const until = Math.max(...ends);
          const existing = gaps.find((gap) => gap.session === session);
          if (existing) existing.until = Math.max(existing.until, until);
          else gaps.push({ session, until });
        }
      }
      for (const message of sent) {
        const { messageId } = saved(message);
        const { settled: [settled], unclear } = repliedElsewhere(questions, questionId, {
          tool,
          sessionId,
          messageId,
        });
        messages.push({
          ...message,
          ...(settled ? { settled: settled.id } : {}),
          ...(unclear.length ? { unclear: unclear.map(({ id }) => id) } : {}),
        });
      }
    }
  }
  messages.sort((a, b) => a.at - b.at);
  const gapEnd = Math.max(...gaps.map(({ until }) => until));
  const evidence = {
    runId: record.runId,
    question,
    holds: questionHold(question),
    open: questions.filter(({ open }) => open).map((item) => {
      const { id, runId, text } = item, target = targetOf(item);
      return {
        id,
        runId,
        text,
        ...(target ? { target } : {}),
        ...(clarifying(questions, id).length ? { clarified: true as const } : {}),
      };
    }),
    messages: messages.map(({ at: _, ...message }) => message),
    unreadable: gaps.map(({ session }) => session),
    ...(Number.isFinite(gapEnd) ? { unreadableUntil: new Date(gapEnd).toISOString() } : {}),
    clarifications,
    ...(unclear ? { unclearUntil: unclear } : {}),
  };
  return { ...evidence, digest: await invocationDigest(JSON.stringify(evidence)) };
}

/** Whether a session coordinated the run at that time. It can lose the run and take it back. */
const coordinated = (held: readonly Term[], at: number): boolean =>
  held.some(({ from, until }) => at >= from && at <= until);

function sentIn(
  rows: readonly ConversationMessage[],
  { tool = "codex", sessionId }: CoordinatorRecord,
  questionsIn: (texts: string[]) => string[],
  held: readonly Term[],
  asked: number,
): { sent: (JoshMessage & { at: number })[]; uncertain: boolean } {
  const sent: (JoshMessage & { at: number })[] = [];
  let uncertain = false;
  let texts: ShownText[] = [];
  for (const row of rows) {
    if ("shown" in row) {
      if (row.shown.trim()) texts.push(row);
      continue;
    }
    const { messageId, timestamp, typedAt, text }: HumanMessage = row.josh;
    const delivered = Date.parse(timestamp);
    const at = typedTime(row.josh);
    // He had not seen what was shown while his message waited. His next message can be about it.
    const waited = typedAt === undefined ? [] : texts.filter(({ sentAt }) => sentAt > typedAt);
    const seen = texts.filter((item) => !waited.includes(item)).map(({ shown }) => shown);
    if (
      !Number.isFinite(at) ||
      typedAt !== undefined && Number.isFinite(delivered) && typedAt > delivered
    ) {
      uncertain = true;
    } else if (coordinated(held, at)) {
      const shown = at >= asked ? seen.at(-1)?.slice(-500) : undefined;
      sent.push({
        ref: refOf({ tool, sessionId, messageId }),
        timestamp,
        ...(typedAt === undefined ? {} : { typedAt }),
        text,
        asked: questionsIn(seen),
        ...(skillCallIn(row.josh) ? { command: true as const } : {}),
        ...(shown ? { shown } : {}),
        at,
      });
    }
    texts = waited;
  }
  return { sent, uncertain };
}

/** The coordinator's judgment. It gives exactly one of `reading`, `followUp` and `missing`. */
interface Judgment {
  digest: string;
  /** Josh's reply. Only a follow-up about an unreadable session can leave it out. */
  reply?: string;
  /** Every open question that his words could be about. */
  fits: string[];
  /** He turned down every choice without naming another. */
  rejects?: boolean;
  /** What his words tell Director to do. */
  reading?: string;
  /** An earlier message with the direction that the reading follows. */
  direction?: string;
  /** One short question about what is still open, in different words. */
  followUp?: string;
  /** What is still unknown after an unclear reply to the follow-up. */
  missing?: string;
  /** Required when he sent anything after the reply. */
  noLaterCorrection?: boolean;
}

const filled = (value: unknown): value is string => typeof value === "string" && !!value.trim();

function judgment(input: unknown): Judgment {
  const value = (input ?? {}) as Record<string, unknown>;
  const { digest, reply, fits, rejects, reading, direction, followUp, missing, noLaterCorrection } =
    value;
  const known = [
    ...["digest", "reply", "fits", "rejects", "reading", "direction", "followUp", "missing"],
    "noLaterCorrection",
  ];
  const outcomes = [reading, followUp, missing].filter((item) => item !== undefined);
  if (
    typeof input !== "object" || Array.isArray(input) ||
    Object.keys(value).some((key) => !known.includes(key)) || !filled(digest) ||
    !Array.isArray(fits) || !fits.length || !fits.every(filled) ||
    outcomes.length !== 1 || !filled(outcomes[0]) ||
    [reply, direction].some((item) => item !== undefined && !filled(item)) ||
    [rejects, noLaterCorrection].some((item) => item !== undefined && typeof item !== "boolean") ||
    (direction !== undefined && reading === undefined)
  ) {
    throw new Error(
      "Give the digest, Josh's reply, every open question it fits and one of reading, followUp or missing",
    );
  }
  return value as unknown as Judgment;
}

/** A follow-up asks about the difference. It never shows the question or his rejected choices. */
function checkFollowUp(text: string, evidence: ReplyEvidence, rejects?: boolean): void {
  const { question, open } = evidence, plain = plainQuestion(text).toLowerCase();
  const opening = plainQuestion(question.text.trim().split("\n")[0]).toLowerCase();
  if (!text.includes("?") || text.length > 300) {
    throw refuse("Ask one short question about what is still open");
  }
  if (/save this answer/i.test(text)) {
    throw refuse("Never offer to save Josh's words as his answer");
  }
  if (ASKS_FORCE_PUSH.test(text)) {
    throw refuse("A force push keeps its own exact reply; use answer");
  }
  if (plain.includes(opening) || open.some((item) => repeatsQuestion(item.text, text))) {
    throw refuse("Josh has already seen that question; ask about the difference in other words");
  }
  const offered = rejects
    ? choices(question.text).find((choice) =>
      ` ${plain.replace(/[^\w]+/g, " ")} `.includes(
        ` ${plainQuestion(choice).toLowerCase().replace(/[^\w]+/g, " ").trim()} `,
      )
    )
    : undefined;
  if (offered) throw refuse(`Josh turned down "${offered}"; leave it out of the follow-up`);
}

/** The reference to save for one message. */
function saved({ ref, timestamp }: JoshMessage): ReplyRef {
  const [tool, sessionId, ...messageId] = ref.split("/");
  return { tool: tool as ReplyRef["tool"], sessionId, messageId: messageId.join("/"), timestamp };
}

/**
 * Apply one judgment to the question and return what changes in it, or undefined when the same
 * judgment is already saved. The caller holds the run lock and has just read the evidence.
 */
export function judgeReply(
  evidence: ReplyEvidence,
  input: unknown,
  now: string,
): Pick<PendingQuestion, "answer" | "followUp" | "missing"> | undefined {
  const given = judgment(input), { question, clarifications } = evidence;
  const { reading, followUp, missing } = given;
  const find = (ref: string) => {
    const [message, ...copies] = evidence.messages.filter((item) => item.ref === ref);
    if (!message || copies.length) {
      throw refuse("That message is not one of Josh's in this run's coordinator sessions");
    }
    return message;
  };
  const same = (ref?: ReplyRef) => given.reply === (ref && refOf(ref));
  if (question.answer) {
    const { reply, direction } = question.answer;
    if (
      reading !== undefined && question.answer.reading === reading && same(reply) &&
      (direction?.reply && refOf(direction.reply)) === given.direction
    ) return undefined;
    throw refuse("This question is already answered; follow the saved answer");
  }
  if (followUp !== undefined && clarifications.length) {
    const fits = [...new Set(given.fits)].sort().join();
    const saved = clarifications.some(({ followUp: asked }) =>
      asked!.text === followUp && same(asked!.reply) && [...asked!.about].sort().join() === fits
    );
    if (saved) return undefined;
    throw refuse("Josh has already had one follow-up; hold this work and save what is missing");
  }
  if (
    missing !== undefined &&
    clarifications.some((item) => item.missing?.text === missing && same(item.missing.reply))
  ) return undefined;
  if (evidence.digest !== given.digest) {
    throw refuse("Josh's messages or the questions changed; read them again");
  }
  const { fits } = given;
  if (
    !fits.includes(question.id) ||
    fits.some((id) => !evidence.open.some((item) => item.id === id))
  ) {
    throw refuse("Name this question and every other open question that his words fit");
  }
  const clarified = evidence.open.find((item) => item.clarified && fits.includes(item.id));
  if (followUp !== undefined && clarified) {
    throw refuse(
      `Josh has already had one follow-up about question ${clarified.id}; save what is missing there and ask only about the others`,
    );
  }
  const several = new Set(fits).size > 1;
  if (reading !== undefined && several) {
    throw refuse("His words fit more than one question; ask him which one he means");
  }

  const reply = given.reply === undefined ? undefined : find(given.reply);
  const unclear = evidence.unclearUntil;
  if (unclear && !(reply && typedTime(reply) > Date.parse(unclear))) {
    throw refuse("Josh was asked to clear this up; wait for what he sends after that");
  }
  if (!reply) {
    if (followUp === undefined || !evidence.unreadable.length) {
      throw refuse("Name the message that replies to this question");
    }
  } else {
    if (typedTime(reply) < Date.parse(question.askedAt)) {
      throw refuse("That message was sent before this question was asked");
    }
    if (reply.command) {
      throw refuse("A command to start or resume work is not a reply to this question");
    }
    if (FORCE_PUSH_REPLY.test(reply.text)) {
      throw refuse("A force push keeps its own exact reply; use answer");
    }
    // Words that left the question he was shown unclear can still need a follow-up about this one.
    const about = followUp === undefined ? fits : [...fits, ...reply.unclear ?? []];
    if (
      reply.asked.length && !about.some((id) => reply.asked.includes(id)) &&
      !(!several && namesTarget(reply, evidence))
    ) {
      throw refuse("That message answered another question");
    }
    // An unclear message can still need a follow-up about another question, but it settles none.
    const used = reply.settled ?? (reading === undefined ? undefined : reply.unclear?.at(0));
    if (used) {
      throw refuse(
        `That message already replied to question ${used}; wait for what Josh sends about this one`,
      );
    }
    if (reading !== undefined && namesOtherWork(reply, evidence)) throw refuse(OTHER_WORK);
    const later = evidence.messages.slice(evidence.messages.indexOf(reply) + 1);
    if (later.length && given.noLaterCorrection !== true) {
      throw refuse("Josh sent more after that reply; read it and use his latest words");
    }
  }

  if (missing !== undefined) {
    const asked = question.followUp ?? clarifications.at(0)?.followUp;
    if (!asked) {
      throw refuse("Ask Josh one follow-up before holding this work for a clearer reply");
    }
    // A shared follow-up can be saved in another run, so keep it here with what is still missing.
    return { followUp: asked, missing: { text: missing, reply: saved(reply!) } };
  }
  if (followUp !== undefined) {
    checkFollowUp(followUp, evidence, given.rejects);
    return {
      followUp: {
        text: followUp,
        askedAt: now,
        about: [...new Set(fits)],
        ...(reply ? { reply: saved(reply) } : {}),
      },
    };
  }
  // A reply to the follow-up counts once nothing in a lost session can be later than it.
  if (evidence.unreadable.length) {
    const lost = evidence.unreadable.join(", ");
    if (!unclear) {
      throw new DirectorRefusal(
        "unreadable",
        `Josh's reply may be in a session that cannot be read (${lost}); say so and ask him once with a follow-up`,
      );
    }
    if (!(typedTime(reply!) > Date.parse(evidence.unreadableUntil ?? ""))) {
      throw new DirectorRefusal(
        "unreadable",
        `A session that cannot be read (${lost}) may hold a later correction; say so and hold this work`,
      );
    }
  }
  const direction = given.direction === undefined ? undefined : find(given.direction);
  if (
    direction && evidence.messages.indexOf(direction) >= evidence.messages.indexOf(reply!)
  ) {
    throw refuse("Name a direction that Josh gave before the reply; a reply cannot be its own");
  }
  if (direction && !direction.command && namesOtherWork(direction, evidence)) {
    throw refuse(OTHER_WORK);
  }
  if (given.rejects && !direction) {
    throw refuse("Josh turned the choices down; name his earlier direction or ask what he wants");
  }
  return {
    answer: {
      text: reply!.text,
      answeredAt: now,
      reply: saved(reply!),
      reading: reading!,
      ...(direction ? { direction: { text: direction.text, reply: saved(direction) } } : {}),
    },
  };
}

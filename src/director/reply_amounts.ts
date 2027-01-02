/**
 * Tells an amount, a time or a numbered thing in a reply, as in "1 retry", "1 to 2 hours" or "tab 1",
 * from a number that names a pull request or an issue, as in "for 2681 change the fixer".
 *
 * Grammar decides, because many words both count something and give an order. Where it leaves a
 * doubt the number stays, and the reply can then be about that work
 * (`skills/director/design.md#when-no-listed-choice-fits`).
 */
import { WORKER_LABELS } from "./urgent_selection.ts";

/** Words for these are only ever counted. */
const TIME = /^(?:minute|hour|day|night|week|weekend|month|year|dollar)$/;
/** Short forms that look the same for one and for many. */
const SHORT = /^(?:h|hrs?|mins?|secs?|percent|usd)$/;
const CLOCK = /^(?:am|pm|a\.m|p\.m|o['’]clock)$/;
/** What a number can count and work can do, as in "with 1 retry" and "let 1 retry". */
const ACT = /^(?:run|test|review|fix|build|check|push|pass|merge|attempt|retry|try)$/;
/** What a number can count, although many of these also give an order, as in "change the fixer". */
const THING = new RegExp(
  `^(?:${
    [
      "commit|file|line|change|comment|question|thing|reason|step|round|turn|token",
      "worker|helper|agent|model|reviewer|person|session|terminal|tab",
      "error|failure|warning|bug|conflict|finding|suggestion",
    ].join("|")
  })$`,
);

/** Plurals that also say what work does, as in "2681 runs on Luna" and "2681 changes the file". */
const DOES =
  /^(?:run|test|review|fix|build|check|push|pass|merge|attempt|retry|try|commit|file|line|change|comment|question|reason|step|round|turn|model|bug|conflict)$/;
/** Which kind of thing is counted, as in "1 unit test" and "3 test runs". */
const KIND =
  /^(?:unit|code|integration|regression|security|accessibility|smoke|design|peer|browser|lint|type|syntax|style|end-to-end|e2e|manual|automated|live|ui|api|ci|test|review|build|fix|retry)$/i;
/** After "1 more" any other word can be the kind, unless it starts or joins the rest of an order. */
const NO_KIND =
  /^(?:after|before|for|on|in|at|to|with|without|and|or|but|then|the|an?|this|that|it|its|is|as|of|by|from|until|till|if|when|while|once|per|so|not|should|must|may|might|can|could|will|would|also|now|first|PR|pull|request|issue|time)$|(?:ly|ed|ing|[^s]s)$/i;

/** A number or a range, what describes it, and the word after that. */
const COUNTED = new RegExp(
  String.raw`^(\d+)((?:\s*(?:to|or|through|and|[-–—/])\s*(?:\d+|two|three|four|five|more|so)\b)*)` +
    String.raw`(\s+and\s+a\s+half\b)?(\s*-\s*|\s+)((?:(?:more|extra|additional|full|whole|single|` +
    String.raw`small|short|quick|new|last|final|clean|fresh|business|working|failed|separate|` +
    String.raw`different)[\s-]+){0,2})([a-z]+(?:\.m\b|['’]clock\b)?)`,
  "i",
);
const MONTHS = "(?:(?:jan|febr?)(?:uary)?|mar(?:ch)?|apr(?:il)?|june?|july?|aug(?:ust)?|" +
  "(?:sept?|octo?|nov|dec)(?:(?:em)?ber)?)";
const DATE = new RegExp(String.raw`^(?:\d{1,2}\s+${MONTHS}|\d{1,2}/\d{1,2}/\d{2,4})\b`, "i");
/** A number after one of these names that thing. */
const NUMBERED = new RegExp(
  String.raw`\b(?:tab|window|pane|step|phase|part|round|version|tier|level|priority|effort|line|` +
    String.raw`section|may|${MONTHS})\.?\s+$`,
  "i",
);

/** The number right after one of these names work. */
const WORK = /\b(?:PRs?|pull requests?|issues?)\s*(?:numbers?\s*)?$/i;
const CLAUSE = String.raw`(?:^|[.,;:!?()[\]|\n–—]|\b(?:and|but|or|then|so|also|please))\s*`;
const STARTS_CLAUSE = new RegExp(CLAUSE + "$", "i");
/** As in "For 1 change the fixer" or "In 1 comment on the review", which are about that work. */
const LEADS = new RegExp(CLAUSE + String.raw`(?:as\s+)?(?:for|in|on)\s+$`, "i");
const FOR = /\b(?:for|on)\s+$/i;
/** The work after one of these acts, as in "let 1 run". */
const LETS = /\b(?:let|have|make|does|did|can|could|should|will|would|must|may|help)\s+$/i;
/** The work after one of these gets something, as in "give 2681 more hours". */
const GIVES = /\b(?:give|assign|send|hand)\s+$/i;
const ALLOWS = /\b(?:allow|grant)\s+$/i;
/** In "move 1 to 2 days from now" and "limit 2681 to 2 hours" the first number is the work. */
const SETS = /\b(?:move|delay|shift|push|bump|limit|cut|keep|cap|reduce|extend|set|restrict)\s+$/i;

/** Words that can stand right before the number, as in "do only 3 tests". */
const ALSO = String.raw`(?:(?:only|just|exactly|about|around|roughly|another)\s+)*$`;
const WORKER = `(?:it|them|him|her|${WORKER_LABELS.join("|")})`;
/** What comes before a count of any size, as in "with up to 3 runs" or "give it 3 tries". */
const COUNTS = new RegExp(
  String.raw`\b(?:(?<!\b(?:start|begin|continue|proceed|go|help|deal|on|along|done)\s+)with|` +
    String.raw`without|within|under|over|than|between|least|most|max|maximum|up\s+to|` +
    String
      .raw`(?:total|max|maximum)\s+of|does|allow|grant|permit|gets|needs?|requires?|makes|has|` +
    String.raw`takes?|wait|spend|(?:do|give|allow|grant|get|make|have)\s+${WORKER})\s+` + ALSO,
  "i",
);
/**
 * After these a small number is a count, as in "do 3 tests". A large one can be the work that the
 * tests belong to, as in "do 2681 tests on Luna".
 */
const HANDLES = new RegExp(
  String.raw`\b(?:with|for|on|in|of|by|to|the|its|these|those|his|her|my|our|your|their|all|any|` +
    String
      .raw`next|last|first|do|doing|perform|execute|schedule|plan|queue|launch|` +
    String.raw`add|write|make|have|get|give|request|run|rerun|push|` +
    String.raw`fix|review|merge|test|use|try|start|finish|complete|keep|open|post|send|include|` +
    String.raw`leave|skip|want|commit|apply|remove|change|limit|set)\s+` + ALSO,
  "i",
);

/** Words that no order starts with, or that a whole statement follows, as in "ensure 3 runs". */
const NO_ORDER = new RegExp(
  `^(?:${
    [
      "ensure|confirm|verify|check|see|hope|expect|assume|suppose|presume|say|tell|guess|think",
      "believe|know|note|notice|remember|recall|pretend|imagine|bet|trust|understand|decide",
      "insist|suggest|recommend|propose|prefer|wish|ask|pray|figure|find|feel|hear|learn|mean",
      "mention|promise|prove|realize|realise|report|show|state|swear|warn|wonder|worry|agree",
      "admit|explain|predict|doubt|fear|guarantee|watch|help|let|said|told|thought|knew|saw",
      "found|felt|heard|meant|only|just|even|maybe|perhaps|again|still|later|otherwise|instead",
      "no|ok|okay|sure|fine|great|right|next|last|here|there|where|because|since|though|although",
      "unless|whether|what|who|how|why|like|both|all|each|either|neither|I|we|you|they|he|she",
      "task|job|number|item|ticket|branch|work|one|about|around|another",
      WORKER_LABELS.join("|"),
    ].join("|")
  })$`,
  "i",
);
/** One word where an order has its verb, as in "and execute 3 tests" or "have Luna line up 3". */
const VERB = new RegExp(
  `(?:${CLAUSE}|\\b(?:to|can|could|should|will|would|must|may|might|let['’]?s|you|we|${WORKER})\\s+)` +
    String.raw`(?:[a-z]+ly\s+)?([a-z]+)\s+(?:(?:out|off|up|in|through)\s+)?` + ALSO,
  "i",
);
/** Who does it, as in "3 runs on Luna", which can also say where that work runs. */
const BY_WORKER = new RegExp(String.raw`^\s+(?:on|to|with|by|via|using)\s+${WORKER}\b`, "i");

/** Whether any other verb makes this a count, as in "schedule 3 reviews". */
function ordersCount(before: string, rest: string): boolean {
  const verb = VERB.exec(before)?.[1];
  return !!verb && !NO_ORDER.test(verb) && !NO_KIND.test(verb) && !BY_WORKER.test(rest);
}

/** What can follow an amount. Any other word can be the rest of an order. */
const ENDS =
  /^\s*(?:$|[^\s\w'’]|(?:and|or|but|then|max|maximum|total|only|each|per|if|when|before|after|at|with|for|in|run|limit)\b)/i;
/** What an order is about, as in "change the fixer". */
const OBJECT = new RegExp(
  String.raw`^\s+(?:the|an?|its?|his|her|their|my|our|your|all|both|every|everything|` +
    `${WORKER_LABELS.join("|")})\\b`,
  "i",
);

/** The singular of a word, and whether it was written as a plural. */
function singular(word: string): { one: string; plural: boolean } {
  if (word === "people") return { one: "person", plural: true };
  const one = word.replace(/(?<=tr)ies$/, "y").replace(/(?<=ss|sh|x)es$|(?<!s)s$/, "");
  return { one, plural: one !== word };
}

/** The thing counted after the words for its kind, as in "1 more unit test". */
function kindOf(text: string, more: boolean, many: boolean) {
  let length = 0;
  for (let words = 0; words < 4; words++) {
    const match = /^(\s*)([a-z][a-z\d]*(?:-[a-z\d]+)*)(?![\w'’])/i.exec(text.slice(length));
    if (!match || words && !match[1]) return undefined;
    const word = match[2], { one, plural } = singular(word.toLowerCase());
    length += match[0].length;
    if (words && plural === many && (ACT.test(one) || THING.test(one))) return { one, length };
    if (!KIND.test(word) && (!more || NO_KIND.test(word))) return undefined;
  }
  return undefined;
}

/** Whether the numbers can be one range, as in "1 to 2". "2681 to 2" cannot. */
function isRange(first: number, range: string, before: string): boolean {
  if (/\band\b/i.test(range) && !/\bbetween\s+$/i.test(before)) return false;
  if (/^\s*to\b/i.test(range) && SETS.test(before)) return false;
  const numbers = [first, ...(range.match(/\d+/g) ?? []).map(Number)];
  return numbers.every((number, at) => at === 0 || number > numbers[at - 1]);
}

/** The length of the amount that starts right after `before`, or 0 when the number can name work. */
function amountAt(before: string, text: string): number {
  if (/[\w.:#/-]$/.test(before) || WORK.test(before)) return 0;
  const date = DATE.exec(text)?.[0].length;
  if (date) return date;
  const digits = /^\d+/.exec(text)![0];
  if (digits.length < 3 && NUMBERED.test(before)) return digits.length;
  const lets = LETS.test(before),
    gives = GIVES.test(before),
    allows = ALLOWS.test(before),
    does = /\bdo\s+$/i.test(before);
  // "1 of them" and "1 more" count something that is not named, which can be a pull request in
  // "PR 2 and 1 more".
  const open = /^\d+\s+(?:of\b|more\b(?=\s*(?:$|[^\s\w]|(?:and|or|but|then)\b)))/i.exec(text)?.[0];
  if (open) return lets || gives || does || STARTS_CLAUSE.test(before) ? 0 : open.length;

  const match = COUNTED.exec(text);
  if (!match) return 0;
  const [found, number, range, half, gap, described, last] = match, word = last.toLowerCase();
  if (range && !isRange(Number(number), range, before)) return 0;
  const many = !!range || !!half || Number(number) !== 1, more = /\bmore\b/i.test(described);
  const starts = STARTS_CLAUSE.test(before), named = singular(word);
  const from = found.length - last.length;
  // Without "more", or where "1 more" can start an order, only a known kind is part of the count.
  const kind = named.plural === many && (ACT.test(named.one) || THING.test(named.one))
    ? undefined
    : kindOf(text.slice(from), more && !starts, many);
  const whole = text.slice(0, kind ? from + kind.length : found.length);
  const one = kind?.one ?? named.one, plural = kind ? many : named.plural;
  const rest = text.slice(whole.length);
  if (SHORT.test(word)) return whole.length;
  if (CLOCK.test(word)) return Number(number) <= 12 ? whole.length : 0;
  // One thing takes the singular and several take the plural. "2-hour" describes something else.
  if (plural !== many && !gap.includes("-")) return 0;
  // "Give 2681 more hours" and "for 2681 more tests are needed" are about that work.
  if (more && many && (gives || allows || LEADS.test(before))) return 0;

  const counts = (): boolean => {
    if (TIME.test(one)) return true;
    if (one === "second") {
      return many || !!described || /\b(?:in|within|wait|another)\s+$/i.test(before);
    }
    // "Do 1 more time" repeats that work.
    if (one === "time") {
      return !(lets || gives || does || allows && more) && !/^\s+out\b/i.test(rest) &&
        !(many && starts);
    }
    if (one === "go") return !many && /\b(?:in|within)\s+$/i.test(before);
    if (!ACT.test(one) && !THING.test(one)) {
      // Any other word after "more" is counted too, unless it says how, as in "more carefully".
      return more && !starts && (many || !/(?:ly|er|ing|than)$/.test(word)) && ENDS.test(rest);
    }
    if (kind && ACT.test(one) && (lets || gives)) return false;
    // "More review" can also be something that the work gets.
    if (described && !many) {
      return !(more && /^(?:test|review)$/.test(one) && (gives || lets)) &&
        (!LEADS.test(before) || ENDS.test(rest));
    }
    if (OBJECT.test(rest)) return false;
    // "2681 runs on Terra" says what that work does, and so does "make sure 2681 runs on Terra".
    if (
      many && !COUNTS.test(before) &&
      (digits.length > 2 || !HANDLES.test(before) && !ordersCount(before, rest)) &&
      (HANDLES.test(before) || DOES.test(one))
    ) return false;
    if (many) return !starts && !LEADS.test(before) && (!FOR.test(before) || ENDS.test(rest));
    if (ACT.test(one) && (lets || gives)) return false;
    if (LEADS.test(before)) return !/\bfor\s+$/i.test(before) && /^\s*(?:$|[^\s\w])/.test(rest);
    return !(starts || FOR.test(before)) || ENDS.test(rest);
  };
  return counts() ? whole.length : 0;
}

/** The text with the numbers in every amount, time and numbered thing taken out. */
export function withoutAmounts(text: string): string {
  let words = "", from = 0;
  for (const { index } of text.matchAll(/\d+/g)) {
    if (index < from) continue;
    const length = amountAt(text.slice(0, index), text.slice(index));
    words += text.slice(from, index) +
      text.slice(index, index + length).replace(/\d+/g, "n");
    from = index + length;
  }
  return words + text.slice(from);
}

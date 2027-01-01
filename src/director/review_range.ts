/** Read which commits a posted review says that it covered. */
import { reviewSection } from "../../scripts/gh-write/guard.ts";

export interface StatedRange {
  /** The commit, or the start of its ID, that the range starts after. */
  start: string;
  /** Set when the review says that it read one model's work in the range. */
  author?: string;
  /** Set when the start came from an informal whole-PR sentence rather than a formal range. */
  whole?: boolean;
}

/** How a review states its range (pull request review design, follow-up step 4). */
const RANGE =
  /`([0-9a-f]{7,40})`\s+\(?exclusive\)?\s+(?:through|to)\s+`([0-9a-f]{7,40})`\s+\(?inclusive\)?/g;

const COUNT = String.raw`(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|\d+|single|new) )*`;
const WORK = String.raw`(?:fix )?(?:commits?|changes?|fix(?:es)?|corrections?|work)`;
const WHOLE = String.raw`(?:full|whole|entire) (?:PR|pull request)(?: diff)?`;
/** Everything that a sentence may say before the range. Nothing else counts as a plain claim. */
const CLAIM = new RegExp(
  String.raw`^(?:range: ?)?(?:(?:(?:I|we) )?(?:reviewed|checked|read)|this review covers|` +
    String.raw`(?:(?:first|full|incremental|PR|pull request) )*review(?: range)?:?)?` +
    String.raw`(?: (?:the ${WHOLE}|(?:all|the) ${COUNT}${WORK}|` +
    String.raw`(?:[A-Z][\w-]* ){0,3}?(?<author>[A-Z][a-z]+)['’]s ${COUNT}${WORK}))?,?` +
    String.raw`(?: (?:after|following) review ` + "`[\\w-]+`" + String.raw`,?)?` +
    String.raw`(?: (?:from|after|of))?(?: merge base)?$`,
  "iu",
);
/** Words that take part of a claim back, or put it off. */
const LIMIT =
  /\b(?:not|never|no|none|nothing|only|but|without|cannot|except|apart|aside|partly|partial|later|next|pending|await\w*|will|would|should|if|un(?:read|checked|reviewed)|skip\w*|exclud(?:e[sd]?|ing)|omit\w*|miss\w*)\b|n['’]t\b/iu;
const READ = String.raw`(?:review|read|check|inspect|look|cover|open|examin|audit)`;
/** Words that say, on their own, that some of the work was left out. */
const LEFT_OUT = new RegExp(
  String.raw`(?:\b(?:not|never|without|cannot)|n['’]t)\s+(?:\w+\s+){0,2}${READ}|` +
    String.raw`\bun(?:read|checked|reviewed)\b|\bleft out\b|\bpartial(?:ly)?\s+${READ}|` +
    String.raw`\bonly\b.{0,60}\b(?:was|were) ${READ}|\b${READ}\w*\s+(?:only|just|solely)\b`,
  "iu",
);
/** Words that narrow what a sentence about the review, or about one commit, says was read. */
const NARROWED = new RegExp(
  String.raw`(?<![\w-])(?:only|just|solely|merely|exclusively|alone|but|except\w*|without|apart|` +
    String.raw`aside|other than|outside|rest|remain\w*|left|leav\w*|skip\w*|exclud\w*|omit\w*|` +
    String.raw`miss\w*|defer\w*|ignor\w*|stop\w*|pending|await\w*|later|next|needs?|partly|` +
    String.raw`partial(?:ly)?|mostly|mainly|primarily|largely|chiefly|nearly|almost|briefly|` +
    String.raw`quickly|some|several|most|half|so far|for now)(?![\w-])`,
  "iu",
);

const COMMIT = /`[0-9a-f]{7,40}`/;
const REVIEWER = /\b(?:I|[Ww]e|[Mm]y|[Oo]ur|[Tt]his review)\b/u;
const ABOUT_REVIEW = new RegExp(`${REVIEWER.source}|${COMMIT.source}`, "u");
/** A fixed finding describes the code. Only words about the review itself can limit it. */
const FIXED = /^[-*+]\s+(?:✅\s*)?(?:\*\*|__|\*|_)?(?:Fixed|Resolved|Addressed)\b/iu;
/**
 * Reviewers often leave out the "I", so a verb that opens a clause is their own act as well. A
 * sentence with any other subject ("Only the guard changed") describes the code.
 */
const ADVERBS = String.raw`(?:(?:have|just|also|then|\w+ly) )*`;
const ACT = String
  .raw`(?:^|\b(?:I|we) |[;:(—–] ?(?:(?:and|but|so|then) )?|, (?:and|but|so|then|only|just) )` +
  ADVERBS;
const DONE = String.raw`\b(?:was|were|been) ` + ADVERBS;
const WAS_READ = String.raw`(?:reviewed|checked|read|inspected|examined|audited|covered|` +
  String.raw`opened|looked (?:at|over|through|into)|went (?:over|through)|skimmed|sampled|` +
  String.raw`spot-checked|focused on|concentrated on)(?![\w-])`;
const THIS_REVIEW = String.raw`(?:^(?:(?:first|initial|full|partial|incremental|quick|final) )*` +
  String.raw`review,? (?:of|covering)|\bthis review cover(?:s|ed))\b`;
/** The reviewer says what they read. */
const READS = new RegExp(`(?:${ACT}|${DONE})${WAS_READ}|${THIS_REVIEW}`, "iu");
/** The reviewer says what else they did, which can also be narrowed. */
const DID = new RegExp(
  `${ACT}(?:verified|tested|traced|compared|ran|confirmed|validated|assessed|analy[sz]ed)\\b`,
  "iu",
);
/** The reviewer says what they passed over. "Skipped pages now count" is about the code. */
const PASSED_OVER = new RegExp(
  `(?:${ACT}|${DONE})(?:skipped|left|omitted|excluded|ignored|missed|deferred)\\b` +
    String.raw`(?! \w+ (?:now|no longer|is|are|was|were|can|still|stay|keep|get|remain)\b)`,
  "iu",
);
/** All of the work, with nothing after it that could pick out a part. */
const ALL_WORK = String.raw`(?:(?:all|every|both) ${COUNT}(?:commits?|changes?|work)|` +
  String
    .raw`the (?:${WHOLE}|(?:(?:full|whole|entire) )?(?:change|diff)|commits|changes)|everything)\b`;
const ALL_TAIL = String.raw`(?=$|[.,;:)]|` +
  String.raw` (?:(?:through|up to|at|from|after|since) \x60|against\b|(?:in|on) this\b|again\b))`;
const READS_ALL = new RegExp(
  String.raw`(?:${ACT}${WAS_READ}|${THIS_REVIEW}) (?:against\b|${ALL_WORK}${ALL_TAIL})|` +
    String.raw`^${ALL_WORK} (?:was|were|has been|have been) ${ADVERBS}${WAS_READ}${ALL_TAIL}`,
  "iu",
);
const INFORMAL_RANGE =
  /\b(?:from|after|since)\s+`([0-9a-f]{7,40})`\s+(?:through|up to|to)\s+`([0-9a-f]{7,40})`/iu;
const INFORMAL_END = /\b(?:through|up to|at)\s+`([0-9a-f]{7,40})`/iu;
const INFORMAL_AFTER =
  /^(?:$|[.;:)]|(?:\s+|,\s+)(?:because|plus|against|(?:in|on) this|again)\b)/iu;
/** Words that set where the reading started or stopped, whatever they name. */
const BOUND = String.raw`(?:after|since|from|following|starting|beginning|past|beyond|between|` +
  String.raw`through|up to|until|till|before|prior to)`;
/** A bound before the reason for the review, or one anywhere that names something in code. */
const UNPROVEN_BOUND = new RegExp(
  String.raw`^(?:(?!\bbecause\b).)*\b${BOUND}\b|\b(?:${BOUND}|to|at)\s+(?:[\w-]+\s+){0,2}\x60`,
  "iu",
);

/** The bullets and paragraphs of one section, each on one line. */
function sectionBlocks(body: string, heading: string): string[] {
  const blocks: string[] = [];
  for (const line of reviewSection(body, heading)) {
    if (!blocks.length || /^[-*+]\s/.test(line)) blocks.push(line);
    else blocks.push(`${blocks.pop()} ${line}`);
  }
  return blocks;
}

/** Strip Markdown emphasis (* and boundary _) outside inline code spans, preserving identifiers. */
function stripEmphasis(text: string): string {
  let out = text.replace(/(`[^`]*`)|\*+/g, (_match, code) => code ?? "");
  let next: string;
  while (
    (next = out.replace(
      /(`[^`]*`)|(^|[^\p{L}\p{N}_])(_{1,3})(?=\S)((?:`[^`]*`|[^`])+?)(?<=\S)\3(?=$|[^\p{L}\p{N}_])/gu,
      (_match, code, lead, _mark, inner) => code ?? `${lead}${inner}`,
    )) !== out
  ) {
    out = next;
  }
  return out;
}

/** Drop the bullet, the Scope label, the icon and any emphasis around a sentence. */
const plain = (text: string) =>
  stripEmphasis(
    text.replace(/^[-*+]\s+/, "").replace(/^(?:\*\*|__)Scope(?:\*\*|__):\s*/i, "")
      .replace(/^[✅🛑🟡]\s*/u, ""),
  );

/**
 * The plain sentences of a block, without the title that follows an issue's number. Emphasis can
 * span several sentences, so it goes before the block is split.
 */
const sentencesOf = (block: string) =>
  plain(block).replace(/(#\d+) "[^"]*"/g, "$1").split(/(?<=[.!?][*_]*)\s+/).map(plain);

/**
 * Whether a sentence by or about the reviewer, or about a commit, leaves some of the work out.
 * The order of the words never matters.
 */
const leavesOut = (sentence: string) =>
  PASSED_OVER.test(sentence) ||
  NARROWED.test(sentence) &&
    [REVIEWER, COMMIT, READS, DID].some((about) => about.test(sentence));

/** Whether a block about the review leaves some of the work out. */
const limits = (block: string) =>
  sentencesOf(block).some((item) => LEFT_OUT.test(item) || leavesOut(item));

/** The same for a block about the code, where only words about the review itself count. */
const limitsAside = (block: string, about: RegExp) =>
  sentencesOf(block).some((item) =>
    about.test(item) && (LEFT_OUT.test(item) || REVIEWER.test(item) && NARROWED.test(item))
  );

/**
 * Check a sentence without a formal range. Returns "none" when it does not say what was read,
 * "all" when it covers the whole pull request up to `commit` without naming a start, a `whole`
 * `StatedRange` when it names a start commit that `provenRange` must verify, or "part" otherwise.
 * A start or an end that is not a commit ID cannot be verified, so it always gives "part".
 */
function readWhole(sentence: string, commit: string): "none" | "all" | "part" | StatedRange {
  if (!READS.test(sentence)) return "none";
  if (!READS_ALL.test(sentence)) return "part";
  const range = INFORMAL_RANGE.exec(sentence);
  const stated = range ?? INFORMAL_END.exec(sentence);
  let rest = sentence;
  if (stated) {
    const after = sentence.slice(stated.index + stated[0].length);
    if (!commit.startsWith(stated.at(-1)!) || !INFORMAL_AFTER.test(after)) return "part";
    rest = `${sentence.slice(0, stated.index)} ${after}`;
  }
  if (COMMIT.test(rest) || UNPROVEN_BOUND.test(rest)) return "part";
  return range ? { start: range[1], whole: true } : "all";
}

/** Read one sentence with a range, or undefined unless it plainly claims that range. */
function readClaim(sentence: string, commit: string): StatedRange | undefined {
  const ranges = [...sentence.matchAll(RANGE)];
  if (ranges.length !== 1 || !commit.startsWith(ranges[0][2])) return undefined;
  const [{ 0: text, 1: start, index }] = ranges;
  const before = plain(sentence.slice(0, index))
    .split(/(?:\bso|;) (?=(?:I|we|this review) )/).at(-1)!.trim();
  const after = sentence.slice(index + text.length);
  const claim = CLAIM.exec(before);
  if (!claim || !/range|review|check|read/i.test(before)) return undefined;
  if (!/^(?:$|[.,;:]|\s+(?:because|following|plus)\b)/.test(after) || LIMIT.test(after)) {
    return undefined;
  }
  const author = claim.groups?.author;
  return { start, ...(author ? { author } : {}) };
}

/**
 * The range that a review claims, or `unproven` when its text leaves any doubt. Quotations, code
 * and findings can repeat another range, so only the form's own scope lines can make the claim.
 * Undefined means that the review gives no range at all.
 */
export function statedRange(body: string, commit: string): StatedRange | "unproven" | undefined {
  const changes = sectionBlocks(body, "### Changes Since Last Review");
  const scope: string[] = [], rows: string[] = [];
  let scopes = 0;
  let current = rows;
  for (const block of sectionBlocks(body, "### Checklist Verification")) {
    // A nested bullet without a label of its own belongs to the row above it.
    if (/^[-*+]\s+\*\*[^*]+\*\*:/.test(block)) {
      current = /^[-*+]\s+\*\*\s*scope\b/iu.test(block) ? scope : rows;
      if (current === scope) scopes++;
    }
    current.push(block);
  }
  const claims: StatedRange[] = [];
  const wholeClaims: StatedRange[] = [];
  // A second Scope row, or a range in another row, leaves it open which claim holds. Another row
  // describes its own check, so its words limit the claim only when they name a commit.
  let limited = scopes > 1 ||
    rows.some((row) => plain(row).match(RANGE) || limitsAside(row, COMMIT));
  for (const block of [...changes, ...scope]) {
    const sentences = sentencesOf(block);
    const ranged = sentences.filter((sentence) => sentence.match(RANGE));
    if (FIXED.test(block) && !ranged.length) {
      // The first sentence is the fix. A later one can turn to the review without saying "I".
      limited ||= limitsAside(block, ABOUT_REVIEW) || sentences.slice(1).some(leavesOut);
    } else {
      limited ||= limits(block);
      for (const item of sentences) {
        if (
          ranged.includes(item) ||
          // Beside a range, "I checked the earlier fixes" in the changes is extra work.
          (!scope.includes(block) && !/\breviewed\b|\breview,? (?:of|covering)\b/i.test(item))
        ) continue;
        const result = readWhole(item, commit);
        if (result === "part") limited = true;
        else if (typeof result === "object") wholeClaims.push(result);
      }
    }
    for (const sentence of ranged) {
      const claim = readClaim(sentence, commit);
      if (!claim) return "unproven";
      claims.push(claim);
    }
  }
  const [first, ...others] = claims;
  // Claims that name different authors, or only sometimes name one, leave the coverage in doubt.
  const differs = ({ start, author }: StatedRange) =>
    start !== first.start || author?.toLowerCase() !== first.author?.toLowerCase();
  if (limited || (first && [...others, ...wholeClaims].some(differs))) return "unproven";
  if (first) return first;
  if (body.match(RANGE) || changes.length) return "unproven";
  if (wholeClaims.length) {
    const [head, ...rest] = wholeClaims;
    return rest.some(({ start }) => start !== head.start) ? "unproven" : head;
  }
  return undefined;
}

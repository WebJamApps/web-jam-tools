/** Read which commits a posted review says that it covered. */
import { reviewSection } from "../../scripts/gh-write/guard.ts";

export interface StatedRange {
  /** The commit, or the start of its ID, that the range starts after. */
  start: string;
  /** Set when the review says that it read one model's work in the range. */
  author?: string;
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
    String.raw`partial(?:ly)?)(?![\w-])`,
  "iu",
);

const COMMIT = /`[0-9a-f]{7,40}`/;
const REVIEWER = /\b(?:I|[Ww]e|[Mm]y|[Oo]ur|[Tt]his review)\b/u;
const ABOUT_REVIEW = new RegExp(`${REVIEWER.source}|${COMMIT.source}`, "u");
/** A fixed finding describes the code. Only words about the review itself can limit it. */
const FIXED = /^[-*+]\s+(?:✅\s*)?(?:\*\*)?(?:Fixed|Resolved|Addressed)\b/iu;
const WAS_READ = new RegExp(String.raw`\b(?:was|were|been) ${READ}`, "iu");
/** A sentence that says what was read. Without a range it must be about all of the work. */
const READS = /^(?:(?:(?:I|we) )?(?:have )?(?:reviewed|checked|read)|this review covers) /iu;
const READS_ALL = new RegExp(
  String.raw`${READS.source}(?:(?:all|every|both|the) ${COUNT}${WORK}\b|` +
    String.raw`the (?:${WHOLE}|(?:full|whole|entire) change)\b|everything\b)`,
  "iu",
);

/** The sentences of a block, without the title that follows an issue's number. */
const sentencesOf = (block: string) =>
  block.replace(/(#\d+) "[^"]*"/g, "$1").split(/(?<=[.!?])\s+/);

/** The bullets and paragraphs of one section, each on one line. */
function sectionBlocks(body: string, heading: string): string[] {
  const blocks: string[] = [];
  for (const line of reviewSection(body, heading)) {
    if (!blocks.length || /^[-*+]\s/.test(line)) blocks.push(line);
    else blocks.push(`${blocks.pop()} ${line}`);
  }
  return blocks;
}

/** Drop the bullet, the Scope label and the icon that can stand before a sentence. */
const plain = (text: string) =>
  text.replace(/^[-*+]\s+/, "").replace(/^\*\*Scope\*\*:\s*/, "").replace(/^[✅🛑🟡]\s*/u, "");

/**
 * Whether a block about the review leaves some of the work out. The order of the words never
 * matters: a sentence about the review or a commit that narrows anything ends the claim.
 */
const limits = (block: string) =>
  sentencesOf(block).some((item) =>
    LEFT_OUT.test(item) ||
    NARROWED.test(item) &&
      (ABOUT_REVIEW.test(item) || WAS_READ.test(item) || READS.test(plain(item)))
  );

/** The same for a block about the code, where only words about the review itself count. */
const limitsAside = (block: string, about: RegExp) =>
  sentencesOf(block).some((item) =>
    about.test(item) && (LEFT_OUT.test(item) || REVIEWER.test(item) && NARROWED.test(item))
  );

/** Whether a sentence without a range says that just a part, or an earlier state, was read. */
const readsPart = (sentence: string, commit: string) =>
  READS.test(sentence) &&
  (!READS_ALL.test(sentence) ||
    [...sentence.matchAll(/`([0-9a-f]{7,40})`/g)].some(([, id]) => !commit.startsWith(id)));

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
  // A second Scope row, or a range in another row, leaves it open which claim holds. Another row
  // describes its own check, so its words limit the claim only when they name a commit.
  let limited = scopes > 1 || rows.some((row) => row.match(RANGE) || limitsAside(row, COMMIT));
  for (const block of [...changes, ...scope]) {
    const ranged = sentencesOf(block).filter((sentence) => sentence.match(RANGE));
    limited ||= FIXED.test(block) && !ranged.length
      ? limitsAside(block, ABOUT_REVIEW)
      : limits(block);
    for (const sentence of ranged) {
      const claim = readClaim(sentence, commit);
      if (!claim) return "unproven";
      claims.push(claim);
    }
  }
  limited ||= !claims.length &&
    scope.flatMap(sentencesOf).some((sentence) => readsPart(plain(sentence), commit));
  const [first, ...others] = claims;
  // Claims that name different authors, or only sometimes name one, leave the coverage in doubt.
  const differs = ({ start, author }: StatedRange) =>
    start !== first.start || author?.toLowerCase() !== first.author?.toLowerCase();
  if (limited || others.some(differs)) return "unproven";
  return first ??
    (body.match(RANGE) || reviewSection(body, "### Changes Since Last Review").length
      ? "unproven"
      : undefined);
}

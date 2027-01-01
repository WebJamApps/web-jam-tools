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
/** Words anywhere beside a claim that say some of the work was left out. */
const LEFT_OUT = new RegExp(
  String.raw`(?:\b(?:not|never|without|cannot)|n['’]t)\s+(?:\w+\s+){0,2}` +
    String.raw`(?:review|read|check|inspect|look|cover|open)|` +
    String.raw`\bun(?:read|checked|reviewed)\b|\b(?:I|we) (?:skip|exclud|omit)|` +
    String.raw`\bonly\b.{0,60}\b(?:was|were) (?:reviewed|read|checked|inspected|covered)\b|` +
    String.raw`\b(?:reviewed|read|checked|inspected|covers|covered)\s+only\b`,
  "iu",
);

const COMMIT = /`[0-9a-f]{7,40}`/;
/** A fixed finding describes the code. Only words about the review itself can limit it. */
const FIXED = /^[-*+]\s+(?:✅\s*)?(?:\*\*)?(?:Fixed|Resolved|Addressed)\b/iu;
const ABOUT_REVIEW = new RegExp(String.raw`\b(?:I|[Ww]e)\b|${COMMIT.source}`, "u");

const sentencesOf = (block: string) => block.split(/(?<=[.!?])\s+/);

/** The bullets and paragraphs of one section, each on one line. */
function sectionBlocks(body: string, heading: string): string[] {
  const blocks: string[] = [];
  for (const line of reviewSection(body, heading)) {
    if (!blocks.length || /^[-*+]\s/.test(line)) blocks.push(line);
    else blocks.push(`${blocks.pop()} ${line}`);
  }
  return blocks;
}

/** Whether a block says that some of the work was left out, in a sentence that fits `about`. */
const leavesOut = (block: string, about = /^/) =>
  sentencesOf(block).some((item) => LEFT_OUT.test(item) && about.test(item));

/** Read one sentence with a range, or undefined unless it plainly claims that range. */
function readClaim(sentence: string, commit: string): StatedRange | undefined {
  const ranges = [...sentence.matchAll(RANGE)];
  if (ranges.length !== 1 || !commit.startsWith(ranges[0][2])) return undefined;
  const [{ 0: text, 1: start, index }] = ranges;
  const before = sentence.slice(0, index).replace(/^[-*+]\s+/, "")
    .replace(/^\*\*Scope\*\*:\s*/, "").replace(/^[✅🛑🟡]\s*/u, "")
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
  const rows = sectionBlocks(body, "### Checklist Verification");
  const scope = rows.find((row) => /^- \*\*Scope\*\*:/.test(row));
  const claims: StatedRange[] = [];
  // Another row describes its own check, so it limits the claim only when it names a commit.
  let limited = rows.some((row) => row !== scope && leavesOut(row, COMMIT));
  for (const block of scope ? [...changes, scope] : changes) {
    const ranged = sentencesOf(block).filter((sentence) => sentence.match(RANGE));
    limited ||= leavesOut(block, FIXED.test(block) && !ranged.length ? ABOUT_REVIEW : undefined);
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
  if (limited || others.some(differs)) return "unproven";
  return first ??
    (body.match(RANGE) || reviewSection(body, "### Changes Since Last Review").length
      ? "unproven"
      : undefined);
}

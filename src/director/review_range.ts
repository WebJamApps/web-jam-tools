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

/** The bullets and paragraphs where the form states a scope, each on one line. */
function scopeBlocks(body: string): string[] {
  const blocks: string[] = [];
  const add = (lines: string[]) => {
    for (const line of lines) {
      if (!blocks.length || /^[-*+]\s/.test(line)) blocks.push(line);
      else blocks.push(`${blocks.pop()} ${line}`);
    }
  };
  add(reviewSection(body, "### Changes Since Last Review"));
  const rows = reviewSection(body, "### Checklist Verification");
  const start = rows.findIndex((row) => /^- \*\*Scope\*\*:/.test(row));
  if (start >= 0) {
    const end = rows.findIndex((row, index) => index > start && /^[-*+]\s/.test(row));
    add(rows.slice(start, end < 0 ? undefined : end));
  }
  return blocks;
}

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
  const blocks = scopeBlocks(body);
  const claims: StatedRange[] = [];
  let limited = false;
  for (const block of blocks) {
    const sentences = block.split(/(?<=[.!?])\s+/);
    const ranged = sentences.filter((sentence) => sentence.match(RANGE));
    if (ranged.length || /^- \*\*Scope\*\*:/.test(block)) {
      limited ||= sentences.some((item) => LEFT_OUT.test(item));
    }
    for (const sentence of ranged) {
      const claim = readClaim(sentence, commit);
      if (!claim) return "unproven";
      claims.push(claim);
    }
  }
  const [first, ...others] = claims;
  if (limited || others.some((claim) => claim.start !== first.start)) return "unproven";
  return first ??
    (body.match(RANGE) || reviewSection(body, "### Changes Since Last Review").length
      ? "unproven"
      : undefined);
}

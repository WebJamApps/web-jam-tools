/** Read which commits a posted review says that it covered. */
import { reviewSection } from "../../scripts/gh-write/guard.ts";

export interface StatedRange {
  /** The commit, or the start of its ID, that the range starts after. Absent for a whole PR. */
  start?: string;
  /** Set when the review says that it read one model's work in the range. */
  author?: string;
  /** Set when the start came from an informal whole-PR sentence rather than a formal range. */
  whole?: boolean;
  /** How many commits the review says it read. Every number has to match the range. */
  counts: number[];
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
const ALL_WORK = String.raw`(?:(?:all|every|both) (?:the )?${COUNT}(?:commits?|changes?|work)|` +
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
/** What may follow a whole claim. Anything else could pick out a part, or compare with one. */
const WHOLE_AFTER = new RegExp(
  String.raw`^\s*(?:[.)]*$|,?\s*(?:because|plus|(?:in|on) this|again)\b|` +
    String
      .raw`,?\s*against\b(?!.*(?:\b(?:HEAD|head|base|tip|branch|commits?|last|previous|prior|earlier)\b|` +
    String.raw`\x60[^\x60]*[~^@])))`,
  "u",
);
/** Words that set where the reading started or stopped, whatever they name. */
const BOUND = String.raw`(?:after|since|from|following|starting|beginning|past|beyond|between|` +
  String.raw`through|up to|until|till|before|prior to)`;
/** A bound before the reason for the review, or one anywhere that names something in code. */
const UNPROVEN_BOUND = new RegExp(
  String.raw`^(?:(?!\bbecause\b).)*\b${BOUND}\b|\b(?:${BOUND}|to|at)\s+(?:[\w-]+\s+){0,2}\x60`,
  "iu",
);

/** The reviewer's word for their own work. The code under review can have a review parser too. */
const REVIEW_NAMED = new RegExp(
  String.raw`(?<![\w-])(?:re-?)?review(?:s|ed|ing)?(?![\w-])|` +
    String.raw`\b(?:this|first|incremental|partial|full) (?:pass|round)\b|` +
    String.raw`^(?:coverage|incremental|delta|range|inspection|audit)(?:\s*:| (?:from|of|for)\b)`,
  "iu",
);
/** Mentions of a review that say nothing about what this one read. */
const OTHER_REVIEW =
  /\b(?:in|to) the (?:last|prior|previous|earlier) review\b|\b(?:authorized|requested) this review\b/giu;
/** A statement of this review's own extent without a verb, such as "Incremental review: ...". */
const REVIEW_EXTENT = new RegExp(
  String
    .raw`^(?:(?:the|this|my|our|first|initial|full|partial|incremental|quick|final|follow-up|PR) )*` +
    String.raw`review(?: (?:range|scope))?(?:\s*:|\s+(?:is |was )?(?:limited|restricted|confined|` +
    String.raw`from|through|since|after|up to|until|between|on|at)\b)`,
  "iu",
);
const ID = String.raw`\x60?[0-9a-f]{7,40}\x60?`;
/** Two ends in any notation, or a bound on one commit. */
const RANGE_LIKE = new RegExp(
  String.raw`${ID}\s*(?:\([^)]*\)\s*)?(?:\.{2,3}|[…–—→-]+>?|through|to|up to|until|till)\s*${ID}|` +
    String.raw`\x60\s*(?:\.{2,3}|…)\s*\x60|\x60[^\x60\s]*[\w~^](?:\.{2,3}|…)[\w~^][^\x60\s]*\x60|` +
    String.raw`\b${BOUND}\s+(?:[\w-]+\s+){0,2}\x60[0-9a-f]{7,40}\x60`,
  "iu",
);
const NUMBERS = (
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen " +
  "sixteen seventeen eighteen nineteen twenty"
).split(" ");
/** Other words for a number. */
const QUANTITIES: Record<string, number> = {
  both: 2,
  couple: 2,
  dozen: 12,
  lone: 1,
  pair: 2,
  single: 1,
  sole: 1,
  solitary: 1,
};
const NUMBER = String.raw`(?:${[...NUMBERS, ...Object.keys(QUANTITIES)].join("|")}|\d+)`;
/** "Commit messages" and "commit text" are not commits. */
const COMMITS = String
  .raw`commits?\b(?![ -](?:messages?|history|lists?|logs?|ids?|hash(?:es)?|trailers?|authors?|texts?|previews?)\b)`;
const COUNTED = new RegExp(
  String.raw`\b((?:(?:new|fix|${NUMBER})[ -])+)` +
    String
      .raw`(?:${COMMITS}|(?:changes?|fix(?:es)?|corrections?)\b)|\bthe (?:(?:new|fix) )*commit\b`,
  "giu",
);
const DESCRIBES = String
  .raw`(?!(?:${NUMBER}|and|or|in|of|to|for|from|by|with|per|on|at|since|after|across|` +
  String.raw`all|each|every|no|the|these|this|those)\b)[\w-]+?`;
/** A number of commits, with a few words that describe them, as in "one small, tested commit". */
const SOME_COMMITS = String.raw`\b(${NUMBER}(?:[ -]${NUMBER})*)(?: \(${NUMBER}\))?(?: of)?` +
  String.raw`(?:[ -]${DESCRIBES}(?:,?[ -]${DESCRIBES}){0,3})?[ -]${COMMITS}`;
const COMMITS_COUNTED = new RegExp(
  String.raw`${SOME_COMMITS}|\bthe (?:(?:new|fix) )*${COMMITS}(?<!s)`,
  "giu",
);
/** A number given as the total, wherever it stands. */
const IN_TOTAL = String.raw`(?:in total|total|in all|altogether|overall)\b`;
const TOTALED = new RegExp(
  String.raw`\b(${NUMBER}(?:[ -]${NUMBER})*) ${IN_TOTAL}|${SOME_COMMITS},? ${IN_TOTAL}|` +
    String
      .raw`\b(?:total|commits?(?: (?:count|total|reviewed|read|covered))?)(?: of|:| is| was| =)+ ?` +
    String
      .raw`(?:(?:only|just) )?(?:${SOME_COMMITS}|(${NUMBER}(?:[ -]${NUMBER})*)\b(?! ?%| (?!${COMMITS})[a-z]))`,
  "giu",
);
/** A sentence that only gives the size of what was read, such as "That is one commit." */
const SIZE = new RegExp(
  String
    .raw`^[(\s]*(?:(?:(?:the|this) (?:range|review|round|diff|update)|that|this|it|there|these|which)` +
    String
      .raw`(?: (?:is|was|are|were|makes?|covers?|has|have|holds?|contains?|includes?|spans?)|['’]s)? )?` +
    String.raw`(?:(?:a|the|just|only|exactly) )*(?:total(?: of|:)? )?${SOME_COMMITS}` +
    String
      .raw`(?:,? (?:${IN_TOTAL}|reviewed|read|covered|checked|by [a-z]+|in (?:this|the) (?:range|review|round)))*` +
    String.raw`\s*(?:$|[.,;:()])`,
  "iu",
);

const WAS_COVERED = String
  .raw`(?:reviewed|read|checked|covered|inspected|examined|audited)(?![\w-])`;
/** How many were read, without the word "commit" beside it, as in "3 commits, 1 reviewed". */
const READ_COUNT = new RegExp(
  String.raw`(?:^|[,;:(—–] ?|\b(?:and|but|with|which) )(${NUMBER}(?:[ -]${NUMBER})*) ` +
    String.raw`(?:of (?:them|these|those|which) )?(?:(?:is|are|was|were|has been|have been) )?` +
    String.raw`${WAS_COVERED}(?! from\b)|\b${WAS_COVERED} (${NUMBER})(?= ?(?:$|[.,;:)]| of\b))`,
  "giu",
);
/** Words about commits that were read, even in a row about another check. */
const COMMITS_READ = new RegExp(
  String.raw`\b${COMMITS}.*\b${WAS_COVERED}|\b${WAS_COVERED}.*\b${COMMITS}`,
  "iu",
);
const ORDINAL = "(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|final)";
/** One number out of another, as in "1 of 3", "1/3" or "1 commit out of 3". */
const RATIO = new RegExp(
  String
    .raw`(?<![\w./#+])(?:(${NUMBER}(?:[ -]${NUMBER})*)(?: (?!(?:and|or|reviews?)\b)[\w-]+){0,4}?|` +
    String.raw`${ORDINAL}(?:[ -]${NUMBER})?(?: commits?)?)` +
    String.raw`[ -]?(?:/|\b(?:out[ -])?of\b)[ -]?(?:(?:a|all|the|these|those|total|of) )*` +
    String.raw`(${NUMBER}(?:[ -]${NUMBER})*)(?:rds?|ths?)?(?![\w/]|\.\d)`,
  "giu",
);
/** Words that can stand between a share and the verb, as in "were all carefully read". */
const HELPERS = String.raw`(?:is|are|was|were|has|have|been|got|all|both|now|\w+ly)`;
const PARTS = "(?:hal(?:f|ves)|(?:third|quarter|fifth|sixth|seventh|eighth|ninth|tenth)s?)";
/** A share that gives one number or none, as in "33%", "0.3 of", "two thirds" or "a few". */
const PORTION = new RegExp(
  String.raw`(?<![\w.])(\d+(?:\.\d+)?|\.\d+) ?(?:%|(?:percent|per cent|pct)\b)|` +
    String.raw`\b(?:${NUMBER}|[a-z]+ty(?:-[a-z]+)?) per ?cent\b|(?<![\w.])0?\.\d+(?= of\b)|` +
    String.raw`\b(?:${NUMBER})[ -]${PARTS}(?![\w-])|\b(?:an? )?${PARTS}(?= of\b)|` +
    String
      .raw`\ban? ${PARTS}(?= ?(?:$|[.,;:)]|(?:${HELPERS} )*(?:so far\b|${WAS_COVERED})))|` +
    String.raw`\b(?:part|portion|fraction|subset|majority|minority|bulk|few|handful|sample|` +
    String.raw`selection)(?= (?:of (?:(?:all|the|these|those|${NUMBER}) )*${COMMITS}|` +
    String.raw`(?:(?:is|are|was|were) )?${WAS_COVERED}))|` +
    String
      .raw`\b${NUMBER} in (?:every )?${NUMBER}(?= ${COMMITS} (?:(?:is|are|was|were) )?${WAS_COVERED})`,
  "giu",
);
const REVIEWING = String
  .raw`(?:re-?)?(?:review|read|check|look|inspect|examin|audit)(?:e?d|ing|s)?\b`;
const NEEDS = String
  .raw`(?:needs?|needing|requires?|requiring|awaits?|awaiting|lacks?|lacking|wants?|deserves?|` +
  String
    .raw`warrants?|merits?|pending|due|waiting|waits?|without|(?:has|have|had|got|gets?) (?:no|zero))`;
/** The review itself, whatever words describe it, as in "an independent code review". */
const A_REVIEW = String
  .raw`(?:(?:(?:for|to|be|an?|the|its|their|my|more|another|further|own|next|still|\w+ly) )*` +
  String.raw`${REVIEWING}|(?:[\w'’/-]+,? ){0,8}?(?:(?:re-?)?review|reviewer|look|audit|` +
  String.raw`inspection|examination)\b)`;
/** Words that say a review is still to come, whatever they are about. */
const TO_REVIEW = new RegExp(
  String.raw`\b${NEEDS} ${A_REVIEW}|` +
    String
      .raw`\breview (?:(?:is|are|was|remains?|still|now|\w+ly) )*(?:needed|required|necessary|` +
    String.raw`missing|outstanding|pending|owed|due)\b|` +
    String
      .raw`\b(?:left|remains?|remaining|still|yet|open|ready|commits?) to (?:be )?(?:\w+ly )?${REVIEWING}|` +
    String
      .raw`\b(?:I|we)(?:['’]ll| will| still have to| have yet to| (?:plan|intend|hope|want|mean) to|` +
    String.raw` must| should| can| could) (?:\w+ ){0,3}?${REVIEWING}`,
  "iu",
);
/** The same with nothing after it that says what the review is of. */
const TO_REVIEW_IT = new RegExp(
  String
    .raw`(?:${TO_REVIEW.source})(?= ?(?:$|[.,;:)]| (?:by|from|in|before|tomorrow|again)\b| (?:later|next) ?(?:$|[.,;:)])))`,
  "iu",
);
/** Words that say the same once they are about the commits, as in "one commit is left". */
const UNFINISHED = new RegExp(
  String
    .raw`\b(?:pending|outstanding|unfinished|incomplete|untouched|unopened|unseen|unexamined|` +
    String.raw`uninspected|postponed|deferred|skipped|omitted|excluded|missed|ignored|set aside|` +
    String
      .raw`left (?:out|over|for|until|alone)|un(?:read|reviewed|checked)|to (?:go|do|come)|todo|` +
    String.raw`(?:for|until) (?:later|tomorrow|another|next|someone|the next)|next time|tomorrow|` +
    String.raw`still (?:open|missing|due|waits?)|(?:is|are) (?:still )?(?:next|missing|due|open)|` +
    String
      .raw`(?:should|must|can|could|will|would) (?:still |also )?(?:be (?:\w+ly )?${REVIEWING}|wait|follow))\b|` +
    String.raw`\b(?:left|later|remains?|remaining)(?= ?(?:$|[.,;:)]))|` +
    String.raw`(?:\b(?:not|never)|n['’]t)(?: (?:yet|been|fully|\w+ly))* ` +
    String.raw`(?:done|finished|completed?|seen|opened|included|part|got|reached|gone)\b`,
  "iu",
);
/** Commits that need something, whatever it is, have not had all of their review. */
const COMMITS_NEED = new RegExp(
  String.raw`\b${COMMITS}(?: (?:is|are|was|were|still|also|now|\w+ly))* ${NEEDS}\b`,
  "iu",
);
/** The same without the noun, as in "The last one has no review yet." */
const NEEDS_MORE = new RegExp(
  String.raw`^(?:[\w'’]+ ){1,4}(?:(?:is|are|was|were|still|also|now|\w+ly) )*${NEEDS}\b`,
  "iu",
);
/** Words that deny a statement, guess at it or put it off. */
const DOUBT = new RegExp(
  String
    .raw`\b(?:not|never|cannot|unable|fail(?:s|ed)? to|unsure|uncertain|unclear|unknown|unlikely|false|untrue|` +
    String.raw`un(?:verified|confirmed|proven)|doubt\w*|may|might|could|should|would|perhaps|` +
    String.raw`maybe|possibly|probably|presumably|supposedly|allegedly|apparently|seemingly|` +
    String.raw`hardly|barely|scarcely|roughly|loosely|think|believe|guess|assum\w*|suppose|hope|` +
    String.raw`suspect|expect|intend\w*|plan|seems?|appears?|claim(?:s|ed)?|whether|if|unless|` +
    String.raw`as far as|best of|memory|recall|remember|tried|attempted|started|began)\b|n['’]t\b`,
  "iu",
);
/** Doubt about the reading itself. "I checked that it does not stop" has none. */
const UNSURE_READ = new RegExp(
  String.raw`(?:${DOUBT.source})(?: [\w'’-]+){0,4}? (?:I|we) (?:[\w'’]+ ){0,3}?${WAS_READ}|` +
    String.raw`\b(?:I|we) (?:may|might|could|should|would) (?:not )?have (?:\w+ )?${WAS_READ}`,
  "iu",
);
/** A plain start for "I read both commits." Any other words before the verb can change its meaning. */
const PLAIN_START = new RegExp(
  String.raw`^(?:(?:and|so|then|first),? )*` +
    String.raw`(?:(?:in|for|during) (?:this|the) (?:review|round|range|pass|update|PR),? )?` +
    String.raw`(?:(?:I|we) confirm(?:ed)? (?:that )?)?` +
    String.raw`(?:(?:I|we) (?:(?:have|just|also|then|now|again|fully|carefully|completely|` +
    String.raw`thoroughly|independently|personally|separately|individually|directly|closely) )*)?$`,
  "iu",
);
/** A first review that says it covers all of the commits, as in "First review, so it covers both." */
const COVERS_ALL = new RegExp(
  String
    .raw`^(?:this is )?(?:(?:an?|the|this|first|initial|full|complete|automated|independent) )*` +
    String.raw`review(?:,? (?:so|and) it|,? which| [—–-])? cover(?:s|ed|ing) ${ALL_WORK}`,
  "iu",
);
/** Another review, named by its ID, that covers commits. */
const NAMED_REVIEW = new RegExp(
  String
    .raw`\breviews? (?:\((?:GitHub )?(?:review )?ID )?(?:\x60[\w-]+\x60|\d{7,}).*\bcover(?:s|ed)?\b`,
  "iu",
);
/** Commits that an earlier review covers, or that a rebase carried over. */
const EARLIER_WORK =
  /\b(?:earlier|prior|previous(?:ly)?|preceding|original|older|replay\w*|rebas\w*)\b/iu;
/** The reviewer read some commits, as in "I read the last commit since the earlier review." */
const READ_COMMITS = new RegExp(
  String.raw`(?:(?:${ACT})${WAS_READ}|${THIS_REVIEW}) ` +
    String
      .raw`(?:(?!(?:that|whether|how|if|why|for|against|with|in|on|at)\b)[\w'’-]+ ){0,6}?${COMMITS}`,
  "iu",
);
const OUTSIDE = new RegExp(
  String.raw`\b(?:outside|beyond|no part of|not (?:part of|in|within|covered by)) (?:it\b|` +
    String.raw`(?:this|the|my|our) (?:[\w-]+ )?(?:review|re-review|range|round|pass)\b)|` +
    String.raw`^(?!.*\b(?:no|none|neither)\b).*\bout of scope\b(?! (?:for|of) )`,
  "iu",
);
const LEAVING = new RegExp(String.raw`\bleav(?:es|ing) [^.]*${COMMITS}[\s.)]*$`, "iu");
/** Commits before the range. "The earlier of the two" and "the older commit" can lie inside it. */
const EARLIER_COMMITS =
  String.raw`(?:(?:the|all|${NUMBER}) )*(?:earlier|prior|previous|preceding) ` +
  String.raw`(?:PR )?(?:commits|commit \x60[^\x60]*\x60)(?: through \x60[^\x60]*\x60)?`;
const EARLIER_FIRST = new RegExp(String.raw`^(?:(?:and|but|so|while) )?${EARLIER_COMMITS} `, "iu");
/** Words that take something away from what stands before them. */
const EXCEPT = String
  .raw`(?:minus|less|except(?:ing|ed)?|excluding|without|save|bar|barring|other than|apart from|aside from)`;
const EXCEPT_COMMITS = new RegExp(
  String.raw`(?:^(?:(?:and|but|so|all|everything|both),? )*${EXCEPT}\b.*|` +
    String.raw`\b${EXCEPT} (?:the|this|that|${NUMBER}|[\w-]+['’]s) (?:[\w-]+ ){0,2}?)${COMMITS}`,
  "iu",
);
/** The same beside a range, where nothing else can be meant. */
const TAKES_AWAY = new RegExp(
  String.raw`\b(?:${EXCEPT}|rather than|instead of|short of|out of (?:scope|bounds)|off limits|` +
    String.raw`outside|beyond|left|leav(?:e|es|ing)|dropp(?:ed|ing)|on trust)\b`,
  "iu",
);
/** Words for a reading that was partial or is in doubt, whether or not "read" stands beside them. */
const HALF_READ =
  /\b(?:skimm\w*|glanc\w*|sampled|spot-checked|in passing|on trust|unsure|uncertain|unverified|unconfirmed|(?:someone|somebody) else|(?:another|a second|a different|the next) (?:reader|reviewer)|(?:not|n['’]t) (?:sure|certain))\b/iu;
/** Why a range was read, as in "because the rebase replaced `b3b2c57b`, the commit Neon approved". */
const REASON = /\bbecause\b[^;()[\]—–]*/giu;
const AT_HEAD =
  /\b(?:at|on|against) (?:the|this) (?:[\w-]+ ){0,2}(?:head|tip|latest|base|merge) commit\b/giu;
/** A sentence about some of the commits that leaves out the noun, as in "The other is pending." */
const SOME_OF_THEM = new RegExp(
  String
    .raw`^(?:(?:and|but|so|then|still|however),? )*(?:there (?:is|are) (?:still )?)?(?:(?:the|an?) )?` +
    String
      .raw`(?:${NUMBER}|${ORDINAL}|others?|another|rest|remainder|latter|former|some|most|half|parts?)` +
    String.raw`(?: (?:ones?|half|part|more))?(?: of (?:it|them|these|those))?` +
    String
      .raw`(?= ?[.,;:]| (?:is|are|was|were|has|have|got|gets?|still|needs?|awaits?|waits?|remains?|requires?|will|` +
    String.raw`should|must|can|could|to|for|not|never|left|remaining|pending)\b)`,
  "iu",
);
/** The reviewer read some of the commits, without the noun, as in "I read the first." */
const READ_SOME = new RegExp(
  `(?:${READS.source})` +
    String
      .raw` (?:(?:only|just) )*(?:the (?:${ORDINAL}|others?|latter|former|rest)|others|another|some|most|half|parts?)` +
    String.raw`(?: (?:one|half|part|${NUMBER}))?(?: of (?:them|it|these|those))?\s*(?:$|[.,;:)])`,
  "iu",
);
/** A plain number of commits that were read, as in "I read 2 commits." */
const COMMITS_READ_COUNT = new RegExp(
  String.raw`\b${WAS_READ} (?:(?:all|the|these|those) )*${SOME_COMMITS}` +
    String.raw`(?=,?(?: (?:in total|total|in full|again|(?:in|from) (?:this|the) ` +
    String
      .raw`(?:range|round|PR|pull request)|(?:against|together with|alongside) .*))*[\s.)]*$)|` +
    String.raw`^(?:(?:all|the|these|those) )*${SOME_COMMITS} (?:${HELPERS} )*${WAS_READ}[\s.)]*$`,
  "giu",
);

/** Things that a review counts besides the work that it read. */
const OTHER_THING = String
  .raw`(?:(?:test|line|branch|code|statement|function)s? coverage|(?:tests?|cases?|suites?|checks?|` +
  String.raw`findings?|items?|issues?|bugs?|defects?|blockers?|suggestions?|nits?|examples?|` +
  String.raw`criteri(?:a|on)|steps?|jobs?|builds?|runs?|assertions?|scenarios?|reviews|rounds|` +
  String.raw`reviewers?|models?|comments?|questions?|attempts?|times|minutes?|seconds?|hours?))\b`;
const SHARED = String.raw`(?:${COMMITS}|(?:changes?|fix(?:es)?|corrections?|work|files?|lines?|` +
  String.raw`range|diff|PR|pull request|branch|update|review)\b)`;
const OF_WORDS = String.raw`(?:[ -](?:of|all|the|these|those|this|them|${DESCRIBES})){0,5}?`;
/**
 * What a share was taken of stands after it, or close before it as in "tests: 12/14". The last noun
 * decides, so "test commits" are commits.
 */
const OTHER_AFTER = new RegExp(
  String
    .raw`^(?:[ -](?:of|all|the|these|those|(?!(?:commits|changes|fixes|files|range|diff|PR)\b)` +
    String.raw`${DESCRIBES})){0,5}?[ -]${OTHER_THING}(?!(?:[ -]${DESCRIBES}){0,2}[ -]${SHARED})`,
  "iu",
);
const OTHER_BEFORE = new RegExp(String.raw`\b${OTHER_THING}:?(?: [\w-]+){0,3} ?$`, "iu");
/** Words that describe the work can have a comma, as in "1 of 3 small, tested commits". */
const WORK_WORDS = OF_WORDS.replace("[ -]", ",?[ -]");
const COVERED_AFTER = new RegExp(
  String
    .raw`^${WORK_WORDS}(?:[ -]${HELPERS})*[ -](?:${WAS_COVERED}|${WAS_READ})`,
  "iu",
);
const WORK_AFTER = new RegExp(String.raw`^${WORK_WORDS}[ -]${SHARED}`, "iu");
/**
 * A share of the work, or one whose sentence does not say what it was taken of. A noun that is
 * neither, as in "the 80% threshold", makes the number a detail of the code.
 */
const SHARE_AFTER = new RegExp(
  String
    .raw`^ ?(?:$|[^\w ]|(?:of|in|by|is|are|was|were|has|have|so|only|and|but|as|at|for|from|to|` +
    String.raw`on|through|with|here|now|then|done|complete|completed|finished|coverage)\b)|` +
    WORK_AFTER.source,
  "iu",
);
/** A share that names the commits or the range needs no other word about the review. */
const OF_RANGE = new RegExp(
  String.raw`^${WORK_WORDS}[ -](?:${COMMITS}|(?:range|diff|PR|pull request)\b)`,
  "iu",
);
/** A short sentence of its own, as in "2/2 of them." or "1/3 of the new changes." */
const ALONE_AFTER = new RegExp(
  String.raw`^${WORK_WORDS}[ -](?:them|changes?|fix(?:es)?|corrections?)[ .)]*$`,
  "iu",
);
const COMMITS_AFTER = new RegExp(String.raw`^${WORK_WORDS}[ -]${COMMITS}`, "iu");
const LINES_AFTER = new RegExp(String.raw`^${WORK_WORDS}[ -](?:files?|lines?)\b`, "iu");
/** A label such as "Tests:" right before a share, unless it names commits too. */
const OTHER_LABEL = new RegExp(
  String.raw`(?:^|[-*+.,;(—–] ?)(?:(?!commits?\b)[\w-]+ ){0,3}(?:${OTHER_THING}|files?|lines?): ?$`,
  "iu",
);
const OTHER_COUNTED = new RegExp(String.raw`\b(?:${OTHER_THING}|(?:files?|lines?)\b)`, "iu");
/**
 * Whether a ratio certainly counts something besides commits, such as tests or files. Any other
 * total has to match the range, so that a doubtful count leaves the claim unproven.
 */
const countsOther = (ratio: string, before: string, after: string): boolean =>
  !/\bcommits?\b/i.test(ratio) && !COMMITS_AFTER.test(after) &&
  (OTHER_COUNTED.test(ratio) || OTHER_AFTER.test(after) || LINES_AFTER.test(after) ||
    OTHER_LABEL.test(before));
/**
 * What an earlier sentence, or this one, was about. A later "33% of them" refers back to it. Only the
 * word "commits" makes it certain, since a review can turn from its range to its tests.
 */
type Topic = "commits" | "range" | undefined;
const NAMES_COMMITS = new RegExp(String.raw`(?<!\b(?:this|that) )\b${COMMITS}`, "iu");
const topicOf = (sentence: string, earlier: Topic): Topic =>
  NAMES_COMMITS.test(sentence)
    ? "commits"
    : earlier ?? (sentence.match(RANGE) ? "range" : undefined);
/** Words that stand for the work named earlier, as in "of these" or "of the three". */
const OF_THEM = String.raw`(?: of (?:(?:all|the|these|those) )*(?:them|these|those|this|that|it|` +
  String.raw`which|lot|total|whole|set|above|same|work|range|diff|changes|${NUMBER}|${COMMITS})\b)`;
const READ_IT = String.raw`(?:reviewed|read|checked|inspected|examined|audited)(?![\w-])`;
const TO_END =
  String.raw`(?:,? (?:${HELPERS}|so far|done|completed?|finished|here|yet|today|then|` +
  String.raw`only|in total|overall|altogether))*\s*(?:$|[^\w\s-]|\s[^\w\s])`;
/** A share that ends there or says it was read, so that only an earlier sentence can name the work. */
const REFERS_BACK = new RegExp(`^${OF_THEM}?(?:${TO_END}|(?: ${HELPERS})* ${WAS_COVERED})`, "iu");
const THEM_AFTER = new RegExp(`^${OF_THEM}(?:${TO_END}|(?: ${HELPERS})* ${WAS_COVERED})`, "iu");
const VERB_AFTER = new RegExp(String.raw`^(?: ${HELPERS})* ${READ_IT}(?! from\b)`, "iu");
/** "33% of the files were read" is about the review. "95% of the lines covered" is about the tests. */
const READ_AFTER = new RegExp(String.raw`^${WORK_WORDS}(?:[ -]${HELPERS})*[ -]${READ_IT}`, "iu");
const TEST_COVERAGE = /^ covered\b/i;
/** A bare share after a longer clause belongs to that clause, as in "the new check refuses 1 of 70". */
const LONG_CLAUSE = /(?:[^\s.,;:(—–]+ ){7}$/u;
/** A share without a number, and a plain number. Each needs "of them" or a verb right after it. */
const VAGUE = new RegExp(
  String.raw`\b(?:most|some|several|many|few|parts?|half|much|none|neither|either|any|` +
    String.raw`not (?:all|every(?: one)?|each)|${ORDINAL}(?: ${NUMBER}|(?! ${READ_IT})))(?![\w-])`,
  "giu",
);
const TALLY = new RegExp(
  String
    .raw`(?<![\w./#-])(${NUMBER})(?![\w/%.-]*[\w/%]| of (?:(?:all|the|these|those) )*${NUMBER}\b)`,
  "giu",
);
/** Words that can stand beside a share that is a sentence of its own, as in "1/3 done." */
const BESIDE_SHARE =
  /\b(?:done|completed?|finished|progress|coverage|total|all|so far)\b|[\s().,:]/giu;

const numbersIn = (words: string): number[] =>
  words.toLowerCase().split(/[ -]/).flatMap((word) => {
    if (/^\d+$/.test(word)) return [Number(word)];
    const number = QUANTITIES[word] ?? NUMBERS.indexOf(word);
    return number < 0 ? [] : [number];
  });
/** Put one plain word in place of code, so that code between two words never separates them. */
const maskCode = (text: string) => text.replace(/`[^`]*`/g, "code");
/** Code that holds words and a number, or "commit" after another word, can be part of a count. */
const WORDS_AS_CODE = new RegExp(
  String.raw`^(?![0-9a-f]{7,40}$)(?=.*\b${NUMBER}\b|.*[a-z][ -]+commits?\b)[\w ,:;()/-]+$`,
  "iu",
);
/** The ways to read a text that has code in it. A count that either one shows has to hold. */
const readings = (text: string) => [
  ...new Set([
    maskCode(text),
    text.replace(/`([^`]*)`/g, (_code, words) => WORDS_AS_CODE.test(words) ? words : "code"),
  ]),
];
/** Every number that a pattern finds. "The commit" gives none, and means one. */
const numbersOf = (text: string, pattern: RegExp): number[] =>
  readings(text).flatMap((reading) => [...reading.matchAll(pattern)]).flatMap((match) => {
    const words = match.slice(1).find((group) => group !== undefined);
    return words === undefined ? [1] : numbersIn(words);
  });

/** No code is a share by accident, so any code except a commit ID can be read as words here. */
const shareReadings = (sentence: string) => [
  ...readings(sentence),
  sentence.replace(/`([^`]*)`/g, (code, words) => /^[0-9a-f]{7,40}$/.test(words) ? code : words),
];

/**
 * Every share of the reviewed work that a text gives: whether it is less than all of it, and the
 * total when that can be a number of commits. The notation is read first, whatever words stand around
 * it. Those only settle what the share was taken of. With a topic, a share that names nothing else is
 * taken of that.
 */
function sharesIn(text: string, topic?: Topic): { partial: boolean; commits?: number }[] {
  const about = [/\bcommits?\b/i, READS, REVIEW_NAMED].some((words) => words.test(text)) ||
    text.match(RANGE) ||
    !text.replace(RATIO, "").replace(PORTION, "").replace(BESIDE_SHARE, "");
  const all = (pattern: RegExp) =>
    [...text.matchAll(pattern)].map((match) => ({
      match,
      before: text.slice(0, match.index),
      after: text.slice(match.index + match[0].length),
    }));
  const refersBack = (
    pattern: RegExp,
    { match, before, after }: ReturnType<typeof all>[number],
  ) => {
    if (!topic) return false;
    if (READ_AFTER.test(after)) {
      return LINES_AFTER.test(after) || !countsOther(match[0], before, after);
    }
    if (pattern === PORTION && topic === "range" && TEST_COVERAGE.test(after)) return false;
    return REFERS_BACK.test(after) && (THEM_AFTER.test(after) || !LONG_CLAUSE.test(before)) &&
      !OTHER_COUNTED.test(before) && !/\bcoverage\b/i.test(before);
  };
  const found = (pattern: RegExp) =>
    all(pattern).filter((share) => {
      const { match, before, after } = share;
      return refersBack(pattern, share) ||
        (about || OF_RANGE.test(after) || ALONE_AFTER.test(after) ||
            (pattern === RATIO || !match[1] || WORK_AFTER.test(after)) &&
              COVERED_AFTER.test(after) &&
              !countsOther(match[0], before, after)) &&
          (COVERED_AFTER.test(after) ||
            SHARE_AFTER.test(after) && !OTHER_AFTER.test(after) &&
              (WORK_AFTER.test(after) || !OTHER_BEFORE.test(before)));
    });
  const ofThem = (pattern: RegExp) =>
    all(pattern).filter(({ before, after }) =>
      topic && (VERB_AFTER.test(after) ||
        THEM_AFTER.test(after) && !OTHER_COUNTED.test(before))
    );
  return [
    ...found(RATIO).map(({ match: [ratio, share, total], before, after }) => {
      const [parts, [size]] = [numbersIn(share ?? ""), numbersIn(total)];
      return {
        partial: !parts.length || parts.some((part) => part !== size),
        ...(countsOther(ratio, before, after) ? {} : { commits: size }),
      };
    }),
    ...found(PORTION).map(({ match: [, percent] }) => ({ partial: Number(percent) !== 100 })),
    ...ofThem(VAGUE).map(() => ({ partial: true })),
    ...ofThem(TALLY).map(({ match: [, number] }) => ({
      partial: false,
      commits: numbersIn(number)[0],
    })),
  ];
}

/** Whether a sentence about the work that was read says that it was only a share of it. */
const isPartial = (sentence: string, topic?: Topic) =>
  shareReadings(sentence).some((text) => sharesIn(text, topic).some(({ partial }) => partial));
/** The totals of the shares that cover everything, as in "3/3 reviewed". */
const shareTotals = (sentence: string, topic?: Topic) =>
  shareReadings(sentence).flatMap((text) => sharesIn(text, topic))
    .flatMap(({ commits }) => commits ?? []);

/**
 * How many commits a claim says it covers, leaving out the reason that it gives unless that holds a
 * total. After the range, which starts at `end`, a fix can be one of several commits, so only a
 * number of commits counts there, whether it is one or more.
 */
function countsOf(sentence: string, end = sentence.length): number[] {
  const reason = /\bbecause\b/i.exec(sentence)?.index ?? sentence.length;
  return [
    ...numbersOf(sentence.slice(0, Math.min(end, reason)), COUNTED),
    ...numbersOf(sentence.slice(end, Math.max(end, reason)), COMMITS_COUNTED),
    ...numbersOf(sentence.slice(end), TOTALED),
    ...numbersOf(sentence.slice(reason), TOTALED),
    ...numbersOf(sentence, READ_COUNT),
    ...shareTotals(sentence, topicOf(sentence, undefined)),
  ];
}

/** How many commits a sentence without a range gives as the size of the review. */
const sizeOf = (sentence: string, topic: Topic): number[] => [
  ...readings(sentence).flatMap((text) => numbersOf(SIZE.exec(text)?.[0] ?? "", COMMITS_COUNTED)),
  ...numbersOf(sentence, TOTALED),
  ...(topic ? numbersOf(sentence, READ_COUNT) : []),
  ...numbersOf(sentence, COMMITS_READ_COUNT),
  ...shareTotals(sentence, topic),
];

/** A word that can be part of a count. Seven digits or more can be a commit ID. */
const COUNT_WORD = String.raw`(?:${NUMBER.replace(String.raw`\d+`, String.raw`\d{1,6}`)}|` +
  String.raw`commits?|changes?|fix(?:es)?|corrections?|new|reviewed|read|covered|total|in|all|of)`;
/** A count written as code: a number alone, or with the words beside it, as in "1 commit". */
const COUNT_AS_CODE = new RegExp(
  String.raw`^\x60 ?(?=[^\x60]*\b${NUMBER}\b)(${COUNT_WORD}(?:[ :-]+${COUNT_WORD})*) ?\x60$`,
  "iu",
);
/** The word "commit" written as code after a number. */
const COMMIT_AS_CODE = new RegExp(
  String.raw`(?<=\b${NUMBER}(?:,? (?:[\w-]+|\x60[^\x60]*\x60)){0,3}[ -])\x60 ?(commits?) ?\x60`,
  "giu",
);

/** Write every fraction and percent sign with plain characters, so that "⅓" reads as "1/3". */
const plainShares = (text: string) =>
  text.replace(/&frac(\d)(\d);/g, " $1/$2").replace(/&percnt;/g, "%").replace(
    /&(?:sol|frasl);/g,
    "/",
  )
    .replace(/[¼-¾⅐-⅞]/g, (sign) => ` ${sign.normalize("NFKC")}`)
    .replace(/[\d⁰¹²³⁴-⁹]+ ?[/⁄∕／] ?[\d₀-₉]+/g, (ratio) => ratio.normalize("NFKC"))
    .replace(/[⁄∕／]/g, "/").replace(/[％﹪]/g, "%").replace(/\\([/%])/g, "$1");

/** Write every code mark the same way. */
const codeMarks = (text: string) =>
  text.replace(/<\/?code>/gi, "`").replace(/(?<!`)(`{2,})(?!`)([^`]+)\1(?!`)/g, "`$2`");

/**
 * The text that a reader sees, with single spaces. Markup and spacing never change what a review
 * says, except that `isCrossedOut` finds what the reviewer took back. `plain` removes emphasis and
 * the marks on a count.
 */
const shown = (text: string) =>
  plainShares(
    codeMarks(text)
      .replace(/\[([^\]]*)\]\([^()\s]*(?:\s+"[^"]*")?\)/g, "$1")
      .replace(
        /(`[^`]*`)|<!--.*?-->|<\/?[a-z][^<>]*>|~~|[\u00ad\u200b-\u200d\u2060\ufeff]/giu,
        (_match, code) => code ?? "",
      )
      .replace(/&(?:nbsp|ensp|emsp|thinsp|#160|#xa0);/gi, " ")
      .replace(/[\u2010\u2011]/g, "-"),
  ).replace(/\s+/g, " ");

/** Whether GitHub crosses out part of a text, between one or two tildes or in a tag. */
function hasCrossedOut(text: string): boolean {
  if (/<(?:del|s|strike)(?:\s[^<>]*)?>/i.test(text)) return true;
  const open = new Set<string>();
  for (const { 0: mark, index } of text.matchAll(/(?<![~\\])~~?(?!~)/g)) {
    if (open.has(mark) && /\S/.test(text[index - 1])) return true;
    if (/\S/.test(text[index + mark.length] ?? " ")) open.add(mark);
  }
  return false;
}
/** A crossed-out passage that runs over several lines, which can hold bullets without a mark. */
const CROSSED_OUT_LINES = /<(del|s|strike)(?:\s[^<>]*)?>(?:(?!<\/\1\s*>)[^\n])*\n/iu;
/** Whether a block that says what was read has a crossed-out part, so that its claim is in doubt. */
const isCrossedOut = (block: string) => {
  if (!hasCrossedOut(maskCode(codeMarks(block)))) return false;
  const text = shown(block);
  return /^[-*+]\s+(?:\*\*|__)\s*scope\b/iu.test(text) || /\bcommits?\b/i.test(text) ||
    [COMMIT, REVIEW_NAMED].some((about) => about.test(text)) ||
    sentencesOf(text).some((sentence) => READS.test(sentence));
};

/** The bullets and paragraphs of one section, each on one line, as they were written. */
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

/**
 * Drop the bullet, the Scope label, the icon and any emphasis around a sentence, then the code marks
 * on a count. Commit IDs and other code keep theirs.
 */
const plain = (text: string) =>
  stripEmphasis(
    text.replace(/^[-*+]\s+/, "").replace(/^(\*\*|__)\s*Scope\b[^*]*?\1:?\s*/i, "")
      .replace(/^[✅🛑🟡]\s*/u, ""),
  ).replace(/`[^`]*`/g, (code) => code.replace(COUNT_AS_CODE, "$1")).replace(COMMIT_AS_CODE, "$1");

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

/** The same without "I" or "was", right after a claim, as in "Only the guard read." */
const NARROWS_READ = new RegExp(
  String.raw`${NARROWED.source}.*(?<!\b(?:an?|the|this|that|each|every|${ORDINAL}|next|to|per)) ` +
    String.raw`${READ_IT}\s*(?:$|[.,;:)])`,
  "iu",
);

/** Each sentence with what it and the sentences before it are about. */
const withTopics = (sentences: string[], start?: Topic) => {
  let topic = start;
  return sentences.map((item) => {
    const earlier = topic;
    topic = topicOf(item, earlier);
    return { item, topic, earlier };
  });
};

/** A quotation gives an example, and the head commit can be just the place of a check. */
const unquoted = (sentence: string) =>
  sentence.replace(/“[^”]*”|"[^"]*"/g, "quote").replace(AT_HEAD, "here");

/** Whether the whole sentence plainly says that the commits were read, as in "I read both commits." */
const affirms = (sentence: string): boolean =>
  !DOUBT.test(sentence) && !NARROWED.test(sentence) &&
  (!!(sentence.match(RATIO) ?? sentence.match(PORTION)) &&
      shareReadings(sentence).some((text) => sharesIn(text, "commits").length) &&
      !isPartial(sentence, "commits") ||
    COVERS_ALL.test(sentence) ||
    [...sentence.matchAll(COMMITS_READ_COUNT), READS_ALL.exec(sentence)].some((claim) =>
      // The match can hold the "I" itself.
      claim && PLAIN_START.test(
        sentence.slice(0, claim.index) + (/^(?:I|we) /i.exec(claim[0])?.[0] ?? ""),
      )
    ));

/**
 * Whether a sentence leaves it open that some of the commits were not read. It counts the same in
 * every section. A sentence about a review of commits has to say plainly that they were read, so new
 * wording can never pass for that. Sentences about what an earlier review covers, and about what a
 * commit holds, take nothing away. A mention of an earlier review or a rebase never excuses words
 * that leave out a commit, or that say which ones the reviewer read.
 */
function leavesCommits(sentence: string, topic?: Topic): boolean {
  const text = unquoted(sentence);
  if (!NAMES_COMMITS.test(text)) {
    return READ_SOME.test(text) || TO_REVIEW_IT.test(text) && !/\bnow\b/i.test(text) &&
        (!!topic || SOME_OF_THEM.test(text)) ||
      !!topic && SOME_OF_THEM.test(text) &&
        [UNFINISHED, HALF_READ, NEEDS_MORE, OUTSIDE].some((about) => about.test(text)) ||
      (!!topic || READS_ALL.test(text)) && UNSURE_READ.test(text);
  }
  // "Edited reviews need a commit" is about reviews in general.
  const reviewed = READS.test(text) ||
    REVIEW_NAMED.test(text.replace(/\breviews\b(?! (?:both|all|the)\b)/gi, ""));
  if (
    TO_REVIEW.test(text) || COMMITS_NEED.test(text) || UNFINISHED.test(text) ||
    HALF_READ.test(text) || EXCEPT_COMMITS.test(text) ||
    OUTSIDE.test(text) && !EARLIER_FIRST.test(text) ||
    (reviewed || COMMITS_READ.test(text)) && DOUBT.test(text) ||
    COMMITS_READ.test(text) && /\b(?:almost|nearly|partly)\b/i.test(text)
  ) return true;
  const read = READ_COMMITS.exec(text);
  if (
    (!read || EARLIER_WORK.test(read[0]) || READS_ALL.test(text)) &&
    (EARLIER_WORK.test(text) || NAMED_REVIEW.test(text))
  ) {
    return false;
  }
  return LEAVING.test(text) ||
    reviewed && !/\balso\b/i.test(text) && !affirms(text) && !text.match(RANGE);
}

/** Where the claim can start after other words, as in "The branch moved, so I reviewed …". */
const CLAIM_START = /(?:\bso|;) (?=(?:I|we|this review) )/;
/** Where a new statement can start inside a sentence. */
const CLAUSE_START =
  /[()[\],;:—–]+|\s-\s|\b(?:and|but|though|although|while|whereas|which|plus|including|so(?= (?:I|we|this|the)\b))\b/iu;
const clausesOf = (text: string) => text.split(CLAUSE_START).map((part) => part.trim());

const NAME = String.raw`(?:\x60[^\x60]*\x60|(?:[A-Z][\w-]*|v?\d+(?:\.\d+)+)(?:['’]s)?)`;
/** A word that describes a thing. A verb, or a word that picks out a part, never does. */
const DESCRIBING = String
  .raw`(?!(?:${ORDINAL}(?! review)|[Oo]thers?|[Rr]est|[Gg][eo]ts?|[Hh]a[sd]|[Hh]ave|[Ii]s|[Aa]re|[Ww]as|[Ww]ere|[Tt]o|[Aa]s|[Aa]t|[Ll]ook(?:s|ed)?|[Ss]eem(?:s|ed)?|pass|start)(?![\w-]))` +
  String.raw`(?:\x60[^\x60]*\x60|[\w.'’/-]+)`;
/** The same inside one name for a thing, where a second article starts something else. */
const ADJECTIVE = String
  .raw`(?!(?:an?|the|this|that|all|both|each|every|no|by|from|of|for|with|on|in)(?![\w-]))${DESCRIBING}`;
const WORK_NOUN = String
  .raw`(?:commits?|changes?|fix(?:es)?|repairs?|corrections?|merges?|updates?|work|tests?|files?|findings?)`;
/** What a range holds, as in "the rebased Opus fix", "a merge of `dev`" or "two by Terra". */
const DESCRIPTION = new RegExp(
  String.raw`^(?:(?:is|are|covering|covers|following|with) )*` +
    String.raw`(?:(?:an?|the|this|all|both|current|${NUMBER})(?: ${ADJECTIVE}){0,2}?|` +
    String.raw`${NAME}(?: ${ADJECTIVE}){1,2}?|` +
    String
      .raw`(?:(?:(?:an?|the|this|all|both|${NUMBER}|[A-Z][\w-]*['’]s) )+(?:${ADJECTIVE} ){0,6}?|(?:${ADJECTIVE} ){0,2}?)${WORK_NOUN}|` +
    String.raw`integration|review \x60[^\x60]*\x60)` +
    String.raw`(?: ${IN_TOTAL}| among them|(?: (?:by|from|of|to|for|with|after|since|in|on))+ ` +
    String.raw`(?:an?|the|this|current|${NAME})(?: ${DESCRIBING}){0,8})?[\s.]*$`,
  "u",
);
/** "3 commits, all reviewed" leaves out the noun, and "in this round, I read both" has an opening. */
const ALL_READ = new RegExp(
  String.raw`^(?:(?:all|both) (?:${HELPERS} )*${WAS_COVERED}|` +
    String.raw`(?:in|for|during) (?:this|the) (?:review|round|range|pass|update|PR))[\s.]*$`,
  "iu",
);
/** Where an earlier review of commits is found, as in "through Astra review `6586221150`". */
const AT_REVIEW = String.raw`(?: (?:through|by|at|from|in|of) ` +
  String.raw`(?:(?:${NAME} ){0,3}review (?:${NAME}|\d+)|${NAME}|\x60?agy)){0,2}`;
/** A whole clause about commits before the range, as in "earlier commits keep their prior review". */
const PRIOR_COVERAGE = new RegExp(
  String.raw`^(?:(?:${EARLIER_COMMITS} )?(?:still )?(?:retain|keep)s? (?:their|its) ` +
    String
      .raw`(?:(?:earlier|prior|previous|own|full|independent) )*(?:reviews?|coverage)${AT_REVIEW}|` +
    String
      .raw`${EARLIER_COMMITS} (?:(?:is|are|stay|remain)s? (?:still )?(?:covered|reviewed)${AT_REVIEW}|` +
    String.raw`replayed exactly))[\s.]*$`,
  "iu",
);
/** A whole clause that only says when or why, as in "after the rebase onto `dev`". */
const REBASED = new RegExp(
  String.raw`^(?:(?:after|following) (?:the|a|this) (?:rebase|merge)|(?:(?:it|the branch) )?` +
    String.raw`(?:was|has been) (?:rebased|updated))(?: (?:onto|on|of|from|to) ${NAME})?[\s.]*$`,
  "u",
);
/** The start of a reason. Only what happened to the branch can explain which range was read. */
const BRANCH_MOVED = new RegExp(
  String.raw`^because (?:(?:the|a|an|this|its|${NUMBER}) )?(?:${ADJECTIVE} )?` +
    String
      .raw`(?:(?:it|\x60[^\x60]*\x60|rebases?|branch|head|base|history|merges?|conflicts?|tip)(?![\w-])` +
    String
      .raw`(?!.*\b(?:${ORDINAL}|others?|another|rest|latter|former|some|one) (?:[\w-]+ ){0,2}?${COMMITS})|` +
    String.raw`${COMMITS} (?:was|were) (?:replaced|rewritten|rebased|amended)[\s.]*$)`,
  "iu",
);
/** Another name for the commit that a reason gave, as in "the head covered by Astra's review". */
const SAME_COMMIT = new RegExp(
  String
    .raw`^(?:\x60[^\x60]*\x60|the (?:head|tip|base|commit)(?: (?:that|which|was|had|been|last|I|${NAME}))*` +
    String
      .raw`(?: (?:covered|reviewed|approved|read)(?: (?:by|in|at)(?: (?:the|review|\d+|${NAME}))+)?)?)[\s.]*$`,
  "u",
);
/**
 * A share with what it counts and how that went, as in "with 2/2 tests passing", or a number that
 * belongs to the code, as in "the 80% threshold". A comma can end it before the noun.
 */
const WHOLE_COUNT = new RegExp(
  String
    .raw`^(?:(?:(?:with|now|all|reviewed|read) )*#(?:(?: (?:of|all|the|these|those))*(?: ${ADJECTIVE}){0,3}? ` +
    String
      .raw`(?:${OTHER_THING}|${SHARED}|them|these)| of the(?: ${ADJECTIVE}){1,2})?(?: ${HELPERS})*(?: (?:pass(?:ed|es|ing)?|green|` +
    String
      .raw`succeed(?:ed|s)?|done|completed?|fixed|resolved|${WAS_COVERED}))?(?: ${IN_TOTAL})?|` +
    String.raw`(?:with )?(?:the )?${OTHER_THING}(?: (?:is|at|of|stays|now))* #|` +
    String
      .raw`the \x60?#\x60? (?:[\w-]+ )?(?:threshold|gate|floor|minimum|limit|rule)(?: (?:holds|passes|is met))?)[\s.]*$`,
  "iu",
);
const onlyCounts = (part: string) => {
  const rest = part.replace(RATIO, "#").replace(PORTION, "#");
  return rest !== part && WHOLE_COUNT.test(rest);
};

/**
 * Whether the words beside a range leave some of its commits unread. Before the claim, a statement
 * counts as it would in a sentence of its own. After the range, each part has to describe the
 * range, give the reason for it or say plainly that it was read, so new wording can never pass for
 * that. The whole part has to say so. A word such as "rebase" or a count inside it proves nothing.
 * `isPartial` and the counts judge a share.
 */
function limitsRange(sentence: string, topic?: Topic): boolean {
  const [before, ...rest] = unquoted(sentence).replace(RANGE, "\n").split("\n");
  const after = rest.join(" ").replace(/^[\s.,;:]+/, "");
  // A count can be written as code, as in "`3 small fix commits` by Terra".
  const describes = (part: string) =>
    [part, part.replaceAll("`", "")].some((text) => DESCRIPTION.test(text));
  const doubtful = (part: string) => DOUBT.test(part) || HALF_READ.test(part);
  if (
    before.split(CLAIM_START).slice(0, -1).flatMap(clausesOf).some((part) =>
      leavesCommits(part, topic) || REVIEWER.test(part) && doubtful(part)
    )
  ) return true;
  const explains = (part: string) =>
    !REVIEWER.test(part) && describes(part) || REBASED.test(part) || onlyCounts(part) ||
    affirms(part) || ALL_READ.test(part);
  const leaves = (part: string) =>
    doubtful(part) || UNFINISHED.test(part) || TAKES_AWAY.test(part) ||
    leavesCommits(part, "commits");
  // A reason runs to the end of its clause, commas included.
  const reasons = (after.match(REASON) ?? []).map(clausesOf);
  const stated = clausesOf(after.replace(REASON, ";"));
  return reasons.some(([first, ...more]) =>
    leaves(first) || !BRANCH_MOVED.test(first) ||
    more.some((part) =>
      /[^\s.]/.test(part) && !SAME_COMMIT.test(part) && (leaves(part) || !explains(part))
    )
  ) || stated.some((part) =>
    /[^\s.]/.test(part) && !PRIOR_COVERAGE.test(part) && (leaves(part) || !explains(part))
  );
}

/** Whether a block about the review leaves some of the work out. */
const limits = (block: string) =>
  sentencesOf(block).some((item) => LEFT_OUT.test(item) || leavesOut(item));

/** The same for a block about the code, where only words about the review itself count. */
const limitsAside = (block: string, about: RegExp) =>
  sentencesOf(block).some((item) =>
    about.test(item) && (LEFT_OUT.test(item) || REVIEWER.test(item) && NARROWED.test(item))
  );

/**
 * Check a sentence without a formal range. Returns "none" when it says nothing about what was read,
 * a `whole` claim when it covers the whole pull request up to `commit`, or "part" otherwise. Any
 * other statement about the review gives "part", so new wording can never pass for silence.
 * `provenRange` must verify a start that the claim names. A start or an end that is not a commit ID
 * cannot be verified, so it always gives "part".
 */
function readWhole(
  sentence: string,
  commit: string,
  inScope: boolean,
): "none" | "part" | StatedRange {
  if (!READS.test(sentence)) {
    // The changes also describe earlier reviews, so only this review's own extent counts there.
    if (!inScope) return REVIEW_EXTENT.test(sentence) ? "part" : "none";
    const words = sentence.replace(/`[^`]*`/g, "``").replace(OTHER_REVIEW, "");
    return REVIEW_NAMED.test(words) || RANGE_LIKE.test(sentence) ? "part" : "none";
  }
  const claim = READS_ALL.exec(sentence);
  if (!claim || !/^$|\bso $/i.test(sentence.slice(0, claim.index))) return "part";
  const range = INFORMAL_RANGE.exec(sentence);
  const stated = range ?? INFORMAL_END.exec(sentence);
  // "Checked against the design" has its "against" inside the match.
  let after = sentence.slice(claim.index + claim[0].replace(/against$/i, "").length);
  if (stated) {
    const between = sentence.slice(claim.index + claim[0].length, stated.index);
    if (!commit.startsWith(stated.at(-1)!) || between.trim()) return "part";
    after = sentence.slice(stated.index + stated[0].length);
  }
  if (!WHOLE_AFTER.test(after) || COMMIT.test(after) || UNPROVEN_BOUND.test(after)) return "part";
  return { ...(range ? { start: range[1] } : {}), whole: true, counts: countsOf(sentence) };
}

/** Read one sentence with a range, or undefined unless it plainly claims that range. */
function readClaim(sentence: string, commit: string): StatedRange | undefined {
  const ranges = [...sentence.matchAll(RANGE)];
  if (ranges.length !== 1 || !commit.startsWith(ranges[0][2])) return undefined;
  const [{ 0: text, 1: start, index }] = ranges;
  const before = plain(sentence.slice(0, index))
    .split(CLAIM_START).at(-1)!.trim();
  const after = sentence.slice(index + text.length);
  const claim = CLAIM.exec(before);
  if (!claim || !/range|review|check|read/i.test(before)) return undefined;
  if (!/^(?:$|[.,;:]|\s+(?:because|following|plus)\b)/.test(after) || LIMIT.test(after)) {
    return undefined;
  }
  const author = claim.groups?.author;
  return { start, ...(author ? { author } : {}), counts: countsOf(sentence, index) };
}

/**
 * The range that a review claims, or `unproven` when its text leaves any doubt. Quotations, code
 * and findings can repeat another range, so only the form's own scope lines can make the claim.
 * Undefined means that the review gives no range at all.
 */
export function statedRange(body: string, commit: string): StatedRange | "unproven" | undefined {
  const written = ["### Changes Since Last Review", "### Checklist Verification"]
    .map((heading) => sectionBlocks(body, heading));
  const [changes, checklist] = written.map((blocks) => blocks.map(shown));
  const lines = body.replace(/^ {0,3}(`{3,}|~{3,})[\s\S]*?^ {0,3}\1/gm, "").split("\n")
    .map((line) => maskCode(codeMarks(line))).join("\n");
  if (written.flat().some(isCrossedOut) || CROSSED_OUT_LINES.test(lines)) return "unproven";
  const scope: string[] = [], rows: string[] = [];
  let scopes = 0;
  let current = rows;
  for (const block of checklist) {
    // A nested bullet without a label of its own belongs to the row above it.
    if (/^[-*+]\s+\*\*[^*]+\*\*:/.test(block)) {
      current = /^[-*+]\s+\*\*\s*scope\b/iu.test(block) ? scope : rows;
      if (current === scope) scopes++;
    }
    current.push(block);
  }
  const claims: StatedRange[] = [];
  const wholeClaims: StatedRange[] = [];
  const sizes: number[] = [];
  // A second Scope row, or a range in another row, leaves it open which claim holds. Another row
  // describes its own check, so its words limit the claim only when they name a commit.
  const rowSentences = (row: string) =>
    sentencesOf(row.replace(/^([-*+]\s+)(?:\*\*|__)[^*_]+(?:\*\*|__):?\s*/, "$1"));
  sizes.push(
    ...rows.flatMap(rowSentences).flatMap((item) => numbersOf(item, COMMITS_READ_COUNT)),
  );
  let limited = scopes > 1 ||
    rows.some((row) =>
      withTopics(rowSentences(row)).some(({ item, earlier }) => leavesCommits(item, earlier)) ||
      plain(row).match(RANGE) || limitsAside(row, COMMIT) ||
      withTopics(sentencesOf(row)).some(({ item, topic, earlier }) =>
        (earlier || COMMITS_READ.test(item)) && isPartial(item, topic)
      )
    );
  for (const block of [...changes, ...scope]) {
    const sentences = sentencesOf(block);
    const ranged = sentences.filter((sentence) => sentence.match(RANGE));
    const fixed = FIXED.test(block) && !ranged.length;
    // Words about a fix describe the code until they name the commits.
    const read = withTopics(sentences, fixed ? undefined : "range");
    sizes.push(
      ...read.filter(({ item }) => !ranged.includes(item))
        .flatMap(({ item, topic }) => sizeOf(item, topic)),
    );
    if (fixed) {
      // The first sentence is the fix. A later one can turn to the review without saying "I".
      limited ||= limitsAside(block, ABOUT_REVIEW) || sentences.slice(1).some(leavesOut) ||
        read.some(({ item, topic, earlier }) =>
          (earlier || READS.test(item)) && isPartial(item, topic)
        ) || read.slice(1).some(({ item, earlier }) => leavesCommits(item, earlier));
    } else {
      limited ||= limits(block) ||
        read.some(({ item, topic }) =>
          isPartial(item, topic) || NARROWS_READ.test(item) ||
          (ranged.includes(item) ? limitsRange : leavesCommits)(item, topic)
        );
      for (const item of sentences) {
        if (
          ranged.includes(item) || affirms(item) && numbersOf(item, COMMITS_READ_COUNT).length ||
          // Beside a range, "I checked the earlier fixes" in the changes is extra work.
          (!scope.includes(block) && !REVIEW_EXTENT.test(item) &&
            !/\breviewed\b|\breview,? (?:of|covering)\b/i.test(item))
        ) continue;
        const result = readWhole(item, commit, scope.includes(block));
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
  const counts = [...[...claims, ...wholeClaims].flatMap((claim) => claim.counts), ...sizes];
  const started = wholeClaims.filter(({ start }) => start !== undefined);
  // Claims that name different authors, or only sometimes name one, leave the coverage in doubt.
  const differs = ({ start, author }: StatedRange) =>
    start !== first.start || author?.toLowerCase() !== first.author?.toLowerCase();
  if (limited || (first && [...others, ...started].some(differs))) return "unproven";
  if (first) return { ...first, counts };
  if (body.match(RANGE) || changes.length) return "unproven";
  if (!wholeClaims.length) return sizes.length ? { whole: true, counts } : undefined;
  const [head = wholeClaims[0], ...rest] = started;
  return rest.some(({ start }) => start !== head.start) ? "unproven" : { ...head, counts };
}

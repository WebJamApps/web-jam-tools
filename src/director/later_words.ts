/**
 * Whether Josh's later words may limit what his pull request list request allows. This module knows
 * the words that limit nothing: thanks, questions about the work, permission without a condition
 * and news about a merge. Everything else may be a limit, because a push that Josh did not want
 * costs more than asking him.
 */

import { stopsEverything } from "./human_messages.ts";

const any = (...words: string[]) => `(?:${words.join("|")})`;
const whole = (...sources: string[]) => new RegExp(`^${any(...sources)}$`, "i");

const NUMBERED = "(?:(?:prs?|pull requests?|branch(?:es)?|number) )?#?\\d+";
/** What an instruction or a piece of news can be about. */
const TARGET = any(
  NUMBERED,
  "it|them|this|that|these|those|everything|all(?: of (?:it|them))?",
  "(?:(?:the|that|this|these|those|your|my) )?" +
    "(?:(?:rebased|first|second|third|last|next|other|remaining|open|fixed|new|oldest) )*" +
    "(?:ones?|branch(?:es)?|fix(?:es)?|changes|commits?|work|list|queue|run|rest|prs?|pull requests?)",
);
/** Other work that Josh starts in the same session. */
const OTHER_WORK = any(
  "epic #?\\d+|(?:the |my )?(?:(?!(?:no|not|only|just|except|without|other)\\b)[\\w-]+ ){1,5}epic(?: #?\\d+)?",
  "(?:the )?urgent(?: issues)?(?: (?:in|for|from))? [\\w/-]+",
);
/** Words around a request that narrow nothing. "Just review them" and "review them first" do. */
const LEAD = any(
  "yes|yep|ok|okay|sure|please|now|then|next|and|also",
  "(?:can|could|would|will) you|you (?:can|may)|let's|go ahead(?: and)?",
);
const TAIL = any("next|again|now|please|too|as well|today|thanks|thank you");

/** One clause that asks for work or allows it, with nothing that holds a part of it back. */
const ALLOWS = whole(
  `(?:${LEAD} )*(?:` +
    `(?:(?:force[ -]?)?(?:push|rebase|publish)|update|fix|review|finish|check|do|start(?: with)?|` +
    `work on|resume|continue(?: with)?|proceed with) ${TARGET}|` +
    `(?:force[ -]?)?push|rebase|publish|continue|proceed|resume|keep (?:going|working|pushing|rebasing)|` +
    `carry on|go (?:on|ahead)|start)(?: ${TAIL})*`,
  // "Yes" and "1" answer a question. What they allow is settled where that question was asked.
  `${LEAD}(?: ${LEAD})*`,
  "resume \\d{8}T\\d{6}Z-[0-9a-f]{8}",
  NUMBERED,
  `(?:${LEAD} )*(?:(?:work on|start|do|run|resume|continue) )?${OTHER_WORK}`,
);
const REPLIES = whole(
  `(?:${LEAD} )*(?:hi|hey|hello|great|good|nice|perfect|awesome|excellent|cool|thanks|thank you)` +
    "(?: (?:job|work|morning|afternoon|evening|again|director|astra|opus|very much|so much|a lot))*",
  "(?:(?:that|this|it|everything) )?(?:looks|sounds|seems) (?:good|great|fine|right|correct)(?: to me)?",
  "(?:that|this|it)(?: is|'s) (?:good|great|fine|right|correct|ok|okay)",
  "got it|no problem|i (?:see|agree|understand)|i(?:'m| am) (?:back|here)(?: now)?",
);
const NEWS = whole(
  `(?:i|we)(?:'ve| have)? (?:(?:just|already|now) )*(?:merged|approved|reviewed) ${TARGET}`,
  `${TARGET} (?:is|are|was|were|has been|have been) (?:(?:now|already) )*(?:merged|approved|green)`,
);
const REPORT = "(?:status|progress|updates?|summary|report|queue|list)";
const ASKS_STATUS = whole(
  `(?:${LEAD} )*(?:(?:show|give|send|tell) me )?(?:(?:the|an?|your|any) )?(?:(?:latest|current|quick) )?` +
    `${REPORT}(?: ${REPORT})?(?: (?:of|on|for|about) ${TARGET})?(?: ${TAIL})*`,
);
const IS = "(?:is|are|was|were|did|do|does|has|have|will)";
const QUESTION = new RegExp(
  `^(?:(?:how|what|where|who|when)(?:'s| ${IS})|how (?:many|much|long|far)|(?:which|what)(?: \\w+){1,3}? ${IS}|` +
    `is|are|was|were|did|does|has|have) `,
  "i",
);
/** Words that turn a question into a request, a doubt or a condition. */
const DOUBTS =
  /(?<![\w-])(?:no|not|\w+n't|cannot|never|nothing|none|without|stop\w*|cancel\w*|paus\w*|halt\w*|avoid\w*|hold\w*|wait\w*|skip\w*|leav\w*|keep\w*|except|(?<!\bthe )only|just|instead|rather|before|until|unless|if|once|ask\w*|check with|should\w*|supposed|allow\w*|permi\w*|approv\w*|sure|safe|ok|okay|possible|able|need\w*|want\w*|mind|time|right|wrong|acceptable|quit|enough|please|we|us|i|me|my|mine)(?![\w-])/i;

/** Whether one of Josh's later messages could limit pushing, or does anything but allow it. */
export function mayLimitPushing(text: string): boolean {
  const plain = text.replace(/[’‘]/g, "'")
    .replace(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)\b/gi, "PR $1");
  return plain.split(/[.!?;,:()\n–—]+|\s-+\s|\s(?:and|but|so)(?=\s)/i)
    .map((clause) => clause.replace(/\s+/g, " ").trim()).filter(Boolean)
    .some((clause) =>
      ![ALLOWS, REPLIES, NEWS, ASKS_STATUS].some((known) => known.test(clause)) &&
      // A stop for the whole run is not a limit. It ends the run, or a later resume lifted it.
      !stopsEverything(clause) &&
      !(QUESTION.test(clause) && !DOUBTS.test(clause))
    );
}

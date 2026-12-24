/**
 * Whether Josh's words ask Director to work on an Epic. The opening clause decides: it has to give
 * a work instruction or only name the Epic. Later clauses can add a limit or a next step, or call
 * the work off. A doubtful request starts nothing, because sending it again costs little.
 */
import { concernsPullRequests } from "./pull_request_invocation.ts";

const any = (...words: string[]) => `(?:${words.join("|")})`;
const NOT = any("do\\s+not", "don['’]?t", "never", "not", "without");

/** Words before the instruction itself, as in "ok, can you please" or "I want you to". */
const POLITE = new RegExp(
  `^(?:${
    any(
      "hi",
      "hey",
      "hello",
      "good\\s+(?:morning|afternoon|evening)",
      "thanks",
      "thank\\s+you",
      "yes",
      "yep",
      "ok(?:ay)?",
      "alright",
      "great",
      "so",
      "and",
      "now",
      "then",
      "please",
      "kindly",
      "just",
      "also",
      "director(?=\\s*,|\\s+(?:please|can|could|would|will)\\b)",
      "actually",
      "next",
      "first",
      "(?:it['’]?s\\s+)?time\\s+to",
      "sorry",
      "let['’]?s",
      "(?:can|could|would|will)\\s+you",
      "you\\s+(?:can|may|should)",
      "(?:i|we)\\s+(?:need|want)(?:\\s+you)?\\s+to",
      "(?:i|we)(?:['’]d|\\s+would)\\s+like(?:\\s+you)?\\s+to",
      "go\\s+ahead\\s+and",
    )
  }(?![\\w-])[\\s,.!]*)+`,
  "i",
);

/** Every way to ask for the work itself, with the words that lead to what it is. */
const WORK = any(
  "work(?:ing)?(?:\\s+(?:only|just|first|also))?(?:\\s+(?:on|through|with))?",
  "(?:start|begin)(?:ning|ing)?(?:\\s+(?:work|working))?(?:\\s+(?:on|with))?",
  "continu(?:e|ing)(?:\\s+(?:work|working))?(?:\\s+(?:on|with))?",
  "(?:carry|go|carrying|going)\\s+on\\s+with",
  "go(?!\\s+(?:over|through|back|see|look)\\b)(?:\\s+ahead)?(?:\\s+(?:with|on))?",
  "keep\\s+(?:going|working)(?:\\s+(?:on|with))?",
  "(?:proceed|resum|restart|coordinat|handl|tackl|complet|implement|launch|finish|build|run|runn|do)(?:e|ing)?(?:\\s+with)?",
  "tak(?:e|ing)(?:\\s+(?:on|over))?",
  "pick(?:ing)?\\s+up",
  "kick(?:ing)?\\s+off",
  "mov(?:e|ing)\\s+on\\s+(?:to|with)",
  "get(?:ting)?\\s+(?:going|started|working|to\\s+work|back\\s+to(?:\\s+work)?)(?:\\s+(?:on|with))?",
);
const INSTRUCTION = new RegExp(`^${WORK}(?![\\w-])\\s*`, "i");
/** An instruction to go on with something that has to exist already. */
const CONTINUES = /^(?:resum|restart|continu|carry|proceed|keep|pick|go\s+(?:on|ahead))/i;

/** Words that ask for information. "Status" can also be part of a name, as in "status page epic". */
const INQUIRY = any(
  "status(?:es)?",
  "progress",
  "updates?",
  "reports?",
  "summar\\w*",
  "overview",
  "recap",
  "news",
  "details?",
  "list(?:ing)?",
  "check(?:s|ing)?",
  "reviews?",
  "reviewing",
  "look(?:ing)?",
  "read(?:ing)?",
  "show(?:ing)?",
  "tell(?:ing)?",
  "giv(?:e|ing)",
  "explain(?:ing)?",
  "explanation",
  "describ(?:e|ing)",
  "description",
  "questions?",
);
/** Words that open a question. */
const QUESTION = any(
  "what(?:['’]?s)?",
  "how(?:['’]?s)?",
  "why",
  "when",
  "where",
  "who",
  "which",
  "whether",
  "if",
  "(?:is|are|was|were|did|does|has|have|had|should|shall|must|can|could|would|will|may|might)(?:n['’]?t)?",
  "any",
  "let\\s+me\\s+know",
  "do\\s+(?:you|we|i|they)",
);
/** Instructions that are not to do the work. */
const OTHER_INSTRUCTION = any(
  "stop",
  "cancel",
  "pause",
  "halt",
  "abort",
  "quit",
  "hold",
  "wait",
  "suspend",
  "postpone",
  "delay",
  "defer",
  "skip",
  "leave",
  "ignore",
  "forget",
  "drop",
  "kill",
  "end",
  "abandon",
  "delete",
  "remove",
  "archive",
  "close",
  "reopen",
  "open",
  "disable",
  "block",
  "unblock",
  "revert",
  "undo",
  "find",
  "see",
  "view",
  "inspect",
  "verify",
  "confirm",
  "send",
  "remind",
  "compare",
  "discuss",
  "ask",
  "answer",
  "know",
  "think",
  "say",
  "talk",
  "comment",
  "post",
  "write",
  "print",
  "count",
  "search",
  "fetch",
  "get",
  "audit",
  "analy[sz]e",
  "assess",
  "evaluate",
  "examine",
  "estimate",
  "monitor",
  "watch",
  "track",
  "rename",
  "edit",
  "change",
  "assign",
  "label",
  "mark",
  "merge",
  "push",
  "approve",
  "create",
  "file",
  "plan",
  "split",
  "prioriti[sz]e",
  "transfer",
  "share",
  "try\\s+not",
  "avoid",
  "no",
  "nothing",
  "go",
  "scrap",
  "trash",
  "nuke",
  "freeze",
  "park",
  "shelve",
  "retire",
  "table",
  "put",
  "shut",
  "turn",
  "back",
  "make",
  "clean",
);
const NOT_WORK_OPENING = new RegExp(
  `^(?:${NOT}|${QUESTION}|${OTHER_INSTRUCTION}|${INQUIRY}|\\w+ing)(?![\\w-])`,
  "i",
);
const SECOND_INSTRUCTION = new RegExp(
  `(?<![\\w-])(?:and|then|or)\\s+${OTHER_INSTRUCTION}(?![\\w-])`,
  "i",
);
/** Words that cannot be part of an Epic's name, so what stands before the Epic is a sentence. */
const SENTENCE = new RegExp(
  `(?<![\\w-])(?:${NOT}|i|me|my\\s+mind|you|we|us|it|they|them|nobody|no\\s+one|anyone|should|whether|what|how|why)(?![\\w-])`,
  "i",
);
const LINKS = /(?<![\w-])(?:of|on|for|about|in|with|by|at|to|into|over|from|regarding)(?![\w-])/i;

/** Where the request names the Epic, with its number. */
const EPIC =
  /\bepics?\b(?:\s*[:–—-]?\s*(?:number\s+|no\.?\s+)?#?\d+)?|\S*#\d+(?:\s+epics?\b)?|\S*\/issues\/\d+\S*/i;

/** Between two clauses. "then" or "and" before a clause makes it a next step. */
const CLAUSE = new RegExp(
  `\\s*(?:[,;!?()\\n]|[.:](?=\\s|$)|[–—]|\\s-\\s)+\\s*|\\s+(?=(?:and|but|then|afterwards?)\\s)|\\s+(?=${NOT}\\s)`,
  "i",
);
const JOINED = /^(?:(?:and|but|then|afterwards?)\s+)+/i;

/** What a refusal is about when it means the Epic itself, as in "do not start it yet". */
const THE_WORK = "(?=\\W*$|\\s+" + any(
  "(?:it|this|that|them|yet|now|today|tonight|until|till|before|unless|while|for\\s+now|right\\s+now|work)\\b",
  "any(?:thing|\\s+of\\s+it)\\b(?!\\s+else)",
  "(?:(?:the|this|that|my|our)\\s+)?(?:[\\w-]+\\s+){0,3}epic\\b",
) + ")";
const CALLED_OFF = new RegExp(
  `^${NOT}\\s+(?:(?:yet|actually|please|to|want|need|you|have|plan|even|ever)\\s+)*` +
    `(?:(?:${WORK}|touch(?:ing)?)${THE_WORK}|(?:yet|now|today|tonight)\\b)|^${NOT}(?:\\W*$|\\s+(?:(?:the|this|that|my|our)\\s+)?(?:[\\w-]+\\s+)?epic\\b)`,
  "i",
);
/** A hold on the work. "Stop at 6:30" and "wait for each build" only limit it. */
const HELD = new RegExp(
  `^(?:${
    any("stop", "cancel", "pause", "halt", "abort", "quit", "hold", "wait", "suspend")
  }|postpone|delay|forget|never\\s*mind|leave\\s+it|skip\\s+it)\\b(?!\\s+${
    any(
      "at",
      "after",
      "when",
      "once",
      "if",
      "by",
      "before",
      "between",
      "for\\s+(?:each|every|all|the|ci|builds?|reviews?|checks?)",
    )
  }\\b)|^(?:(?:some|an)other\\s+time|later|tomorrow|no|nope|nah|on\\s+(?:hold|pause|ice))\\W*$`,
  "i",
);
const ASKS = new RegExp(`^(?:the\\s+)?(?:${INQUIRY}|${QUESTION})(?![\\w-])`, "i");
/** Right after the Epic, "status" asks about it, but "status page" describes it. */
const ONLY_ASKS = new RegExp(
  `^(?:the\\s+)?${INQUIRY}(?:\\s+(?:${INQUIRY}|it|on\\s+it|please|now))*\\W*$`,
  "i",
);
const STATES =
  /^(?:is|are|was|were|has|have|can|will|should|must|may|might|needs?|looks?|seems?|done|finished|complete[d]?|closed|cancel+ed|paused|stopped|stuck|blocked|broken|failed)(?![\w-])/i;

/** A run ID as Josh may type it. */
const RUN_ID = /(?<!\w)\d{8}T\d{6}Z-[0-9a-f]{8}(?!\w)/i;

interface Opening {
  /** The instruction to work, or nothing when the request only names the Epic. */
  instruction?: string;
  polite: boolean;
  /** What stands before the Epic. */
  before: string;
  /** The Epic as the request names it, or nothing when it only describes one. */
  epic?: string;
  after: string;
}

function readOpening(args: string): Opening {
  // "In web-jam-back, work on epic 2352" says where before what.
  const text = args.trim().replace(/^in\s+[^,]+,\s*(?=\S)/i, "");
  const plain = text.replace(POLITE, "");
  const instruction = INSTRUCTION.exec(plain)?.[0];
  const rest = plain.slice(instruction?.length ?? 0);
  const epic = EPIC.exec(rest);
  const end = epic?.index ?? rest.split(CLAUSE, 1)[0].length;
  return {
    ...(instruction ? { instruction } : {}),
    polite: plain !== text,
    before: rest.slice(0, end).trim(),
    ...(epic ? { epic: epic[0] } : {}),
    after: rest.slice(end + (epic?.[0].length ?? 0)),
  };
}

/** A list of names in front of the Epic, such as "2360 and", "web-jam-tools or" or "Helium". */
const NAMES =
  /^(?:(?:either|and|or|and\/or|the|[A-Z][\w./’'-]*|#?\d+|\S*[/#.-]\S*|[,/&])(?:\s+|$))*$/;
const DETERMINED = /^(?:the|my|our|this|that|another|either|every|both)(?:\s|$)/i;

/** Part of the Epic's work, as in "all open issues in". "A report on" is another object. */
const PART_OF_THE_WORK = new RegExp(
  `^(?:(?:${
    any(
      "the",
      "all",
      "every",
      "each",
      "any",
      "both",
      "open",
      "remaining",
      "unfinished",
      "linked",
      "child",
      "rest",
      "whole",
      "first",
      "next",
      "last",
      "oldest",
      "work",
      "issues?",
      "children",
      "tasks?",
      "items?",
      "pull",
      "requests?",
      "prs?",
      "repairs?",
      "of",
      "in",
      "on",
      "for",
      "from",
      "under",
      "with",
      "to",
      "\\d+",
      "[\\w./]+-[\\w./-]+",
    )
  })(?:\\s+|$))*$`,
  "i",
);
/** What can follow an Epic that is already named. Anything else says something about it. */
const QUALIFIES = new RegExp(
  `^(?:$|\\W|${
    any(
      "in",
      "for",
      "on(?!\\s+(?:hold|pause|ice))",
      "at",
      "from",
      "of",
      "with(?!out\\b)",
      "without",
      "using",
      "via",
      "by",
      "to",
      "about",
      "as",
      "that",
      "which",
      "where",
      "covering",
      "until",
      "till",
      "through",
      "up\\s+to",
      "once\\s+more",
      "again",
      "right\\s+now",
      "now",
      "today",
      "tonight",
      "overnight",
      "this\\s+(?:morning|afternoon|evening|week)",
      "only",
      "alone",
      "itself",
      "first",
      "next(?!\\s+\\w)",
      "please",
      "when\\s+ready",
      "if\\s+possible",
      "while",
      "and",
      "or",
      "plus",
      "but",
      "then",
      "(?:child\\s+|sub-?)?issues?\\W*$",
      "(?:child\\s+|sub-?)?issues?\\s+(?:in|for|at|only|first)",
      "two",
      "one",
      "oldest",
      "highest",
      "pull\\s+request",
      "status\\s+page",
      "web",
    )
  }(?![\\w-])|\\d|\\S*[/.-]\\S)`,
  "i",
);

/** "Get epic 2352 going" is an instruction. "Get epic 2352" does not say what to do. */
function gets({ before, after }: Opening): boolean {
  return /^(?:get|keep)$/i.test(before.split(/\s/, 1)[0]) &&
    /^\s+(?:going|moving|started|done|finished|working)\b/i.test(after);
}

/** Whether the opening clause asks for the work, before any later clause is read. */
function opensWithWork(opening: Opening): boolean {
  const { instruction, before } = opening;
  if (SENTENCE.test(before) || /^[,;]|[;.!?]\s|,\s*$/.test(before)) return false;
  if (gets(opening)) return true;
  // "Start cancelling epic 2352" gives another instruction, and "review epic 2352" is one.
  if (NOT_WORK_OPENING.test(before) || SECOND_INSTRUCTION.test(before)) return false;
  // "Work on a report about epic 2352" asks about it. "The status page epic" is a name.
  // "Go figure out epic 2352" gives another instruction, so "go" needs a name after it.
  if (instruction && !/^go\b/i.test(instruction)) {
    return !LINKS.test(before) || PART_OF_THE_WORK.test(before);
  }
  // Without an instruction, only a name counts: "the Helium epic", but not "put epic 2352 on hold".
  return /^Director\s/.test(before) ||
    (!LINKS.test(before) && DETERMINED.test(before)) ||
    NAMES.test(before.replace(/^for\b\s*/i, ""));
}

/** Why an Epic request asks for no work, or nothing when it does ask for some. */
export function noWorkProblem(args: string): string | undefined {
  const opening = readOpening(args), { instruction, polite, before, epic, after } = opening;
  // An Urgent or pull request list is other work. The scope check says that it does not match.
  if (/^urgent(?:\s+issues?)?(?:\s|$)/i.test(before) || concernsPullRequests(args)) {
    return undefined;
  }
  // "The epic about reviews" and "epic CI/CD cleanup" go on to describe an Epic with no number.
  const named = epic !== undefined &&
    (/\d/.test(epic) || !/^(?:the|my|our|this|that)?$/i.test(before));
  const [described, ...clauses] = after.split(CLAUSE);
  const calledOff = [described, ...clauses].some((part) => {
    const clause = part.trim().replace(JOINED, "").replace(POLITE, "");
    if (CALLED_OFF.test(clause)) return true;
    // "Epic 2352, then stop" and "epic 2352 and report progress" do the work first.
    const next = /^(?:(?:and|but)\s+)?(?:then|afterwards?)\b/i.test(part.trim());
    if (HELD.test(clause)) return !next;
    if (part === described) {
      return ONLY_ASKS.test(clause) || /\blater\W*$/i.test(clause) ||
        (!gets(opening) && (STATES.test(clause) || (named && !QUALIFIES.test(clause))));
    }
    return !instruction && (ASKS.test(clause) || STATES.test(clause)) && !JOINED.test(part.trim());
  });
  // "Can you work on epic 2352?" asks for work. "Epic 2352?" does not say what to do.
  const asks = args.trim().endsWith("?") && !(instruction && polite);
  return calledOff || asks || !opensWithWork(opening)
    ? "That reads as a question or a request to stop, not as a request to work on the Epic"
    : undefined;
}

/**
 * Whether the request picks a saved run instead of naming work: it gives a run ID anywhere, or it
 * asks to go on without saying with what. Such a request never selects a run by its scope and never
 * creates one. "Resume epic 2352" and "please resume epic 2352" both name the work.
 */
export function asksToResume(args: string): boolean {
  if (RUN_ID.test(args)) return true;
  const { instruction, epic } = readOpening(args);
  return instruction !== undefined && CONTINUES.test(instruction) && !epic;
}

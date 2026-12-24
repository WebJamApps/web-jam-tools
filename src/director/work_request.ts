/**
 * Whether Josh's words ask Director to work on an Epic. The opening clause decides: it has to give
 * a work instruction or only name the Epic. Later clauses can add a limit or a next step, or call
 * the work off. A doubtful request starts nothing, because sending it again costs little.
 */
import { concernsPullRequests, leadingRepository } from "./pull_request_invocation.ts";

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
  /\bepics?\b(?:\s*[:–—-]?\s*(?:\S*\/issues\/\d+\S*|\S*#\d+|(?:number\s+|no\.?\s+)?\d+))?|\S*#\d+(?:\s+epics?\b)?|\S*\/issues\/\d+\S*/i;

/** Between two clauses. "then" or "and" before a clause makes it a next step. */
const CLAUSE = new RegExp(
  `\\s*(?:[,;!?()\\n]|[.:](?=\\s|$)|[–—]|\\s-\\s)+\\s*|\\s+(?=(?:and|but|then|afterwards?)\\s)|(?<!\\bdo)\\s+(?=${NOT}\\s)`,
  "i",
);
const JOINED = /^(?:(?:and|but|then|afterwards?)\s+)+/i;

/** Another day, or a condition that has not come true yet. The work would start too early. */
const DEFERS =
  /(?<![\w-])(?:later|tomorrow|eventually|as\s+soon\s+as|in\s+(?:a|an|\w+)\s+(?:while|bit|moment|secs?|seconds?|minutes?|hours?|days?|weeks?)|at\s+(?:some\s+point|noon|midnight|\d{1,2}(?::\d\d)?\s*(?:am|pm|o['’]clock)?\W*$)|some\s*day|(?:some|an)other\s+(?:time|day)|next\s+(?:week|month|year|time)|(?:on|next|this)\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:after|when|once|if|unless)\s+(?!(?:each|every|\d|possible|ready|more|it|they|the\s+build\s+fails)\b))/i;
/** Something said about the Epic, or its state. */
const SAYS =
  /(?<![\w-])(?:on\s+(?:hold|pause|ice)|(?:is|are|was|were|has|have|had|does|did|can|could|should|must|will|would|may|might)(?:n['’]?t)?|won['’]?t|can['’]?t|needs?|looks?|seems?|keeps?|takes?|cancel\w*|stopped|paused|stuck|blocked|broken|failed|done|finished|completed|closed|off|over|mistake|nothing(?!\s+else)|nobody|no\s+one|no\s+longer|(?:second\s+thoughts?|no|nope|not)\W*$)(?![\w-])/i;
/** Words whose own sentence follows, as in "until CI is green". */
const OWN_SENTENCE = /^(?:about(?!\s+to\b)|covering|where|until|till|while|called|named)\b/i;
const ENDS_ASKING = new RegExp(
  `(?:^|\\s)(?:the\\s+)?${INQUIRY}(?:\\s+(?:${INQUIRY}|it|on\\s+it|please|now))*\\W*$`,
  "i",
);

/** What can follow the Epic or stand between commas to describe it, or how to work on it. */
const DETAIL = new RegExp(
  `^(?:${
    any(
      "in",
      "for",
      "on",
      "at",
      "from",
      "of",
      "with",
      "using",
      "via",
      "by",
      "to",
      "about",
      "called",
      "named",
      "as",
      "that",
      "which",
      "where",
      "covering",
      "until",
      "till",
      "through",
      "up\\s+to",
      "at\\s+most",
      "max(?:imum)?",
      "no\\s+(?:more|fewer|less)\\s+than",
      "not\\s+(?:more\\s+than|on|with|using)",
      "once\\s+more",
      "again",
      "right\\s+now",
      "now",
      "today",
      "tonight",
      "overnight",
      "this\\s+(?:morning|afternoon|evening|week)",
      "only",
      "just",
      "alone",
      "itself",
      "first",
      "when\\s+ready",
      "if\\s+possible",
      "while",
      "(?:child\\s+|sub-?)?issues?(?!\\s+(?:left|remaining))",
      "epics?",
      "phases?",
      "steps?",
      "parts?",
      "one(?!\\s+(?:sec|second|minute|moment))",
      "two(?!\\s+(?:secs|seconds|minutes))",
      "three",
      "four",
      "five",
      "both",
      "each",
      "every",
      "all",
      "its",
      "their",
      "oldest",
      "newest",
      "(?:low|medium|high|xhigh|max|full)\\s+(?:effort|speed|priority)",
      "highest",
      "lowest",
      "pull\\s+requests?",
      "(?:start|begin)(?:ing)?\\s+(?:with|from|at)",
      "status\\s+page",
      "nothing\\s+else",
      "maybe",
      "or",
      "plus",
    )
  }(?![\\w-])|#?\\d|\\S*[/#.-]\\S)`,
  "i",
);

/** What a step or limit acts on when that is the whole work, as in "skip it". */
const THE_WORK = "\\s*(?:" + any(
  "(?:it|this|that|them|me|everything|all|work(?:ing)?|now|here|yet|today|tonight|for\\s+now|right\\s+now)(?![\\w-])",
  "(?:(?:the|this|that|my|our|any|a|all|every)\\s+)*(?:[\\w-]+\\s+){0,2}(?:epic|run|work)(?![\\w-])",
) + "|\\W*$)";
/** A next step, as in "report progress" or "ask me before you push". */
const NEXT_STEP = new RegExp(
  `^(?:${
    any(
      "work",
      "go(?=\\W*$|\\s+(?:in|one|through|at)\\b)",
      "run",
      "use",
      "keep",
      "stay",
      "finish",
      "complete",
      "fix",
      "test",
      "review",
      "verify",
      "make\\s+sure",
      "focus",
      "priorit\\w+",
      "limit",
      "rebase",
      "push",
      "merge",
      "commit",
      "open\\s+(?:a|an|the|each|every|one|only|draft|prs?)",
      "post",
      "send(?!\\s+(?:it|this|that)\\b)",
      "ask(?:\\s+me|(?!.*\\s(?:if|whether)\\s))",
      "notify",
      "text",
      "message",
      "alert",
      "ping",
      "include",
      "spend",
      "start\\s+with",
      "begin\\s+with",
      "continue\\s+with",
      "move\\s+on\\s+to",
    )
  }(?![\\w-])|${
    any("skip", "exclude", "avoid", "leave", "close", "ignore")
  }(?![\\w-])(?!${THE_WORK})|${any("stop", "pause", "wait")}\\s+${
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
  }(?![\\w-])|(?:when|once|after)\\s+(?:it|they|each|every|\\d)\\b)`,
  "i",
);
/** A next step that reports back. Without an instruction to work, it is a question. */
const REPORTS = new RegExp(
  `^(?:${
    any(
      "report",
      "tell",
      "let\\s+me\\s+know",
      "check",
      "show",
      "give\\s+me(?!\\s+an?\\s+(?:\\w+\\s+)?(?:sec|second|minute|moment|break|rest))",
      "summari[sz]e",
      "list",
      "update",
      "read",
      "look",
    )
  })(?![\\w-])`,
  "i",
);
const LIMITED_WORK = any(
  "(?:any\\s+)?(?:more\\s+than|other|another|new|extra)",
  "anything\\s+(?:else|new)",
  "(?:the\\s+)?(?:full|whole|entire|slow)",
  "(?:the\\s+|any\\s+)?(?:tests?|suites?|builds?|blocked|closed)",
  "(?:issues?\\s+)?#\\d+",
  "issues?\\s+\\d+",
);
/** A refusal that only limits the work, as in "do not push" or "don't start anything else". */
const LIMITS = new RegExp(
  `^(?:(?:do\\s+not|don['’]?t|never)\\s+(?:(?:please|ever|even)\\s+)*(?:${WORK}\\s+${LIMITED_WORK}|${
    any(
      "(?:force[\\s-]*)?push",
      "merge",
      "rebase",
      "commit",
      "publish",
      "stop",
      "pause",
      "wait",
      "ask",
      "skip",
      "close",
      "open",
      "file",
      `create(?!${THE_WORK})`,
      "change",
      "edit",
      "review",
      "use",
      "exceed",
      "go\\s+over",
      "spend",
      "delete",
      "bump",
      "mark",
      "send",
      "post",
      "notify",
      "text",
      "message",
      "alert",
      "forget",
      "include",
      "break",
      "interrupt",
      "rush",
      `touch(?!${THE_WORK}|\\s+any)`,
    )
  })|without\\s+(?!(?:start|work|runn|do|beginn|continu|launch)ing\\b|any\\s+work|it\\b)\\w+|no\\s+${
    any(
      "new",
      "other",
      "extra",
      "(?:force\\s+)?(?:push|merge|rebase|review|test|build|commit)(?:e?s|ing)?",
    )
  })(?![\\w-])`,
  "i",
);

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
const PART_OF_THE_WORK_WORDS = any(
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
);
const PART_OF_THE_WORK = new RegExp(
  `^(?:(?:${PART_OF_THE_WORK_WORDS}|pull|requests?|prs?|repairs?)(?:\\s+|$))*$`,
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

/** Words that say nothing about which Epic it is. */
const NAMES_NO_EPIC = new RegExp(
  `^(?:(?:${
    any(
      "the",
      "a",
      "an",
      "my",
      "our",
      "this",
      "that",
      "another",
      "other",
      "same",
      "current",
      "new",
      "either",
      "every",
      "both",
      "again",
      "now",
      "right",
      "today",
      "tonight",
      "overnight",
      "please",
      "only",
      "once",
      "more",
      "itself",
      "alone",
      "get",
      "keep",
      "going",
      "moving",
      "started",
      "done",
      "finished",
      "working",
      "until\\s.*",
    )
  }|${PART_OF_THE_WORK_WORDS}(?<!-\\S*))(?:\\s+|$))*$`,
  "i",
);

/** Take off the repository that a detail starts with, so that "in web-jam-tools status" still asks. */
function withoutPlace(text: string): string {
  const place = /^(?:(?:in|from|at|for|on|of)\s+)?(?:the\s+)?/i.exec(text)![0];
  const found = leadingRepository(text.slice(place.length));
  return found ? found.rest.replace(/^\s*repo(?:sitory)?\b/i, "").trim() : text;
}

/** Whether `text` only describes the Epic or how to work on it. */
function describes(text: string, free: boolean): boolean {
  const detail = withoutPlace(text);
  if (!/\w/.test(detail)) return true;
  if (OWN_SENTENCE.test(detail)) return !/\bon\s+hold\b/i.test(detail);
  return (free || DETAIL.test(detail)) && !SAYS.test(detail) && !DEFERS.test(detail) &&
    !ENDS_ASKING.test(detail);
}

/** A step that would leave the work at rest, as in "keep it paused". */
const RESTS =
  /(?<![\w-])(?:paused|stopped|on\s+hold|away|home|idle|quiet|later|tomorrow|instead|cancel\w*)\b/i;
const LISTED_NAME = /^[A-Z][\w.-]*(?:\s+(?:[A-Z][\w.-]*|\d[\w.]*))*\W*$/;

/** Whether a clause after the Epic adds a detail, a limit or a next step. */
function addsToWork(part: string, instruction: boolean): boolean {
  const joined = JOINED.exec(part)?.[0] ?? "";
  const clause = part.slice(joined.length).replace(POLITE, "").trim();
  if (!/\w/.test(clause) || /^(?:and|but|then)$/i.test(clause) || LIMITS.test(clause)) return true;
  // "Epic 2352, then stop" does the work first.
  if (/\bthen|afterwards?\b/i.test(joined) && /^stop\W*$/i.test(clause)) return true;
  if (/\b(?:nothing(?!\s+else)|nobody|no\s+one)\b/i.test(clause)) return false;
  // "With Astra and Terra" goes on with a list of names.
  if (joined && LISTED_NAME.test(clause) && !NOT_WORK_OPENING.test(clause)) return true;
  if (REPORTS.test(clause)) return instruction || joined !== "";
  return (NEXT_STEP.test(clause) && !RESTS.test(clause)) || describes(clause, false);
}

/** Why an Epic request asks for no work, or nothing when it does ask for some. */
export function noWorkProblem(args: string): string | undefined {
  const opening = readOpening(args), { instruction, polite, before, epic, after } = opening;
  // An Urgent or pull request list is other work. The scope check says that it does not match.
  if (/^urgent(?:\s+issues?)?(?:\s|$)/i.test(before) || concernsPullRequests(args)) {
    return undefined;
  }
  const [described, ...clauses] = after.split(CLAUSE).map((part) => part.trim());
  // "Can you work on epic 2352?" asks for work. "Epic 2352?" does not say what to do.
  const asks = args.trim().endsWith("?") && !(instruction && polite);
  // "The epic about reviews" and "epic CI/CD cleanup" go on to describe an Epic with no number.
  const free = !/\d/.test(epic ?? "") && /^(?:the|my|our|this|that)?$/i.test(before);
  const detail = gets(opening) ? "" : described.replace(POLITE, "");
  if (asks || !opensWithWork(opening) || !describes(detail, free)) {
    return "That reads as a question or a request to stop, not as a request to work on the Epic";
  }
  if (
    !epic || (!/\d/.test(before + epic) && NAMES_NO_EPIC.test(before) &&
      NAMES_NO_EPIC.test(detail))
  ) return "Which Epic do you mean? The request does not name one";
  // "The epic about reviews and tests" goes on with what it is about.
  const listed = /^(?:about|covering|for|in)\b/i.test(detail) &&
    /^and\s+(?:its\s+|the\s+)?[\w/.-]+$/i.test(clauses[0] ?? "") &&
    !NOT_WORK_OPENING.test(clauses[0].replace(/^and\s+(?:its\s+|the\s+)?/i, ""));
  const unclear = clauses.slice(listed ? 1 : 0)
    .find((part) => !addsToWork(part, instruction !== undefined));
  return unclear &&
    `"${unclear}" can be a question or a request to stop, so it is not clear that the work should start`;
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

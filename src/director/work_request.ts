/**
 * Whether Josh's words ask Director to work on an Epic. The request has to consist of wording that
 * this module knows, from its first word to its last: an instruction or only the Epic's name, then
 * known details, limits and next steps. Anything else starts nothing, because one unread word can
 * delay the work, call it off, limit it or ask about it. The reader also returns the numbers and
 * repositories it read, so that nothing else has to find them in the text again.
 */
import { REPO_OWNER } from "../shared/repos.ts";
import { concernsPullRequests, leadingRepository } from "./pull_request_invocation.ts";
import { WORKER_LABELS } from "./urgent_selection.ts";

const any = (...words: string[]) => `(?:${words.join("|")})`;
/** `source` as whole words at the start of a text. */
const opens = (source: string) => `^${source}(?![\\w'-])`;

/** One sign stands for each supported repository's verified name, however Josh spelled it. */
const FIRST_SIGN = 0xe000;
const REPO = "[\\ue000-\\uf8ff]";
const PLACE = `(?:(?:in|on|for|from|at) )?(?:the )?${REPO}(?: repo(?:sitory)?)?`;
const COUNT = "(?:\\d{1,3}|one|two|three|four|five|six)";
const MANY = `(?:(?:up to|at most|no more than|only) )?${COUNT}(?: (?:or|to) ${COUNT})?`;
const AT_ONCE = "(?: (?:at (?:a time|once)|in parallel))";
const MODEL = any(...WORKER_LABELS, "Codex", "Claude(?: Code)?", "agy", "Antigravity", "Gemini");
const MODELS = `${MODEL}(?:(?:,? (?:and|or) |, )${MODEL})*(?: workers?)?`;
const CLOCK = "(?:\\d{1,2}(?::\\d\\d)?(?: ?[ap]m)?|noon|midnight)";
const FINISHED = "(?:it is|it's|you are|you're|they are|everything is) " +
  "(?:done|finished|complete|ready)";

/** Words before the request itself, as in "ok, can you please" or "in web-jam-tools,". */
const LEAD = new RegExp(
  opens(any(
    "hi",
    "hey",
    "hello",
    "good (?:morning|afternoon|evening)",
    "thanks",
    "thank you",
    "yes",
    "ok(?:ay)?",
    "alright",
    "great",
    "so",
    "and",
    "now",
    "then",
    "next",
    "first",
    "please",
    "just",
    "also",
    "director",
    "(?:it's )?time to",
    "let's",
    "(?:can|could|would|will) you",
    "you (?:can|may|should)",
    "(?:i|we) (?:need|want)(?: you)? to",
    "(?:i|we)(?:'d| would) like(?: you)? to",
    "go ahead and",
    "for(?= epic)",
    PLACE,
  )),
  "i",
);
const ASKS_POLITELY = /\b(?:can|could|would|will) you\b/i;

/** Every way to ask for the work itself, with the words that lead to what it is. */
const INSTRUCTION = new RegExp(
  opens(any(
    "work(?:ing)?(?: (?:only|just|first|also))?(?: (?:on|through|with))?",
    "(?:start|begin|continue)(?: work(?:ing)?)?(?: (?:on|with))?",
    "(?:carry|go) on with",
    "go(?: ahead)?(?: (?:with|on))?",
    "keep (?:going|working)(?: (?:on|with))?",
    "proceed with",
    "(?:resume|restart|coordinate|handle|tackle|complete|implement|launch|finish|build|run|do)",
    "take(?: (?:on|over))?",
    "pick up",
    "kick off",
    "move on (?:to|with)",
    "get (?:going|started|working)(?: (?:on|with))?",
    "get (?:back )?to work on",
  )),
  "i",
);
/** An instruction to go on with something that has to exist already. */
const CONTINUES = new RegExp(
  opens(any(
    "(?:resume|restart|continue|proceed|keep (?:going|working))",
    "(?:carry|go) on",
    "pick up",
    "go ahead",
  )),
  "i",
);
/** "Get epic 2352 going". Without the last word it does not say what to do. */
const GETS = new RegExp(opens("(?:get|keep)"), "i");
const GOING = new RegExp(opens("(?:going|moving|started|running|working|done|finished)"), "i");
/** The Epic's own work, as in "all open issues in". */
const PART_OF_THE_WORK = new RegExp(
  opens(
    "(?:(?:all|every|each|the) )*(?:of the )?(?:(?:open|remaining|unfinished|linked|child|first|next|oldest) )*" +
      "(?:issues?|children|tasks?|rest|work|remainder) (?:of|in|on|under|for|from)",
  ),
  "i",
);

/** Words that build a sentence or tell the time, so they are not part of an Epic's name. */
const NOT_A_NAME = any(
  ...("a an the this that these those i me my mine we us our you your he him she it its they them " +
    "their who what which when where why how whether if unless until till while because since so " +
    "but or nor not no never cannot be is are was were am been being has have had do does did can " +
    "could should shall must may might will would let about above across after against along among " +
    "around at before behind below between by during except for from in inside into near of off on " +
    "onto out outside over past through to toward towards under up upon via with within without " +
    "then than now later soon today tonight tomorrow yesterday yet already still again ever every " +
    "all any some each both either neither only just please instead").split(" "),
  "\\w+n't",
  "\\d+(?!\\.\\d)",
  "(?:second|minute|hour|day|night|week|weekend|month|year|morning|afternoon|evening)s?",
  "(?:mon|tues|wednes|thurs|fri|satur|sun)day",
);
const WORD = `(?!(?:${NOT_A_NAME}|epics?)(?![\\w-]))[\\w.+&'][\\w./+&'-]*`;
const NAME = `(?:${WORD} ){1,8}?`;
const OWNER = "(?:the|my|our|this|that) ";
/** Words that say nothing about which Epic it is. */
const VAGUE =
  `last|next|other|same|current|new|old|latest|previous|open|whole|first|entire|main|big|` +
  `right|wrong|work|workers?|agents?|issues?|epics?|skill|repo|and|the|a|an|of|${COUNT}|${REPO}`;
const NAMES_NOTHING = new RegExp(`^(?:(?:${VAGUE})(?: |$))*$`, "i");
/** "The epic for Terra" can name a worker. "The Terra epic" and "the epic about Terra" cannot. */
const NAMES_WORKERS = new RegExp(`^(?:(?:${VAGUE}|${MODEL})(?: |$))*$`, "i");
const ENDS_ASKING =
  /\b(?:status|progress|updates?|reports?|questions?|overview|summary|news|recap)$/i;
const DESCRIPTION = `(about|for|called|named|covering) ` +
  `((?:the |an? )?${WORD}(?: (?:(?:and|of|the|an?) )*${WORD}){0,9})`;
const NUMBERED = `(?:(?:number |no\\.? ?|${REPO} ?)?#?\\d+)`;
/** The Epic: "epic 2352", "the Helium epic", "web-jam-tools#2352" or "that epic for the skill". */
const EPIC = new RegExp(
  opens(
    `(${OWNER})?(?:${REPO} )?(?:(${NAME})?(?:epic(?:: ?| )(${NUMBERED})|(${NUMBERED}) epic|epic)|` +
      `((?:${REPO})?#\\d+))(?: ${DESCRIPTION})?`,
  ),
  "i",
);
/** Any mention of an Epic, only to tell what a request to go on is about. */
const MENTIONS_EPIC = /\bepics?\b|#\d+/i;

/** The Epic's own link again, as in "epic 2352 (web-jam-tools#2352)". */
const AGAIN = new RegExp(opens(`(?:in )?${REPO}#\\d+`), "i");
/** A detail that can follow the Epic directly. */
const DETAIL = new RegExp(
  opens(any(
    PLACE,
    "from (?:here|there)",
    "again",
    "once more",
    "right now",
    "now",
    "today",
    "overnight",
    "first",
    "only",
    "please",
    "thanks",
    "thank you",
    "(?:open |child )*issues",
    `(?:(?:with|using|use) )?${MANY} (?:workers?|agents?)${AT_ONCE}?`,
    `${MANY}(?:(?: open| child)? issues?)?${AT_ONCE}`,
    `(?:with|using|on) ${MODELS}`,
    "(?:(?:with|at) )?(?:low|medium|high|xhigh|max|full) (?:effort|speed|priority)",
    `until (?:${FINISHED}|${CLOCK})`,
    "(?:where|from where) (?:you|we) left off",
    "(?:the )?(?:oldest|newest)(?: issues?)?(?: first)?",
    "in order",
    "(?:but )?i (?:cannot|can't|don't|do not) (?:remember|know|recall) (?:the|its) (?:number|title|name)",
  )),
  "i",
);

const PUBLISH = "(?:(?:force )?push|merge|rebase|commit|publish)";
const PUBLISHING =
  "(?:(?:force )?push(?:es|ing)?|merg(?:es|ing)|rebas(?:es|ing)|commit(?:s|ting)|" +
  "publishing)";
const BEFORE = `before (?:you |each |every |any |the next |the )?(?:${PUBLISH}|${PUBLISHING})` +
  "(?: anything| each time)?";
const CHECKS = "(?:(?:each|every|the|all) )?(?:ci|builds?|tests?|checks?|reviews?)";
/** A limit or a next step, which has to be a clause of its own. */
const STEP = new RegExp(
  opens(any(
    `(?:do not|don't|never) ${PUBLISH}(?: (?:anything|it|them|any prs?|any pull requests?))?` +
      "(?: (?:to|into) (?:dev|main))?(?: without asking(?: me)?)?",
    `no ${PUBLISHING}`,
    "(?:do not|don't|never) (?:start|begin|open|work on|take on) (?:any )?" +
      `(?:more than ${COUNT}(?: (?:issues?|workers?|prs?|pull requests?))?${AT_ONCE}?|` +
      "(?:anything|nothing) (?:else|new)|(?:other|new) (?:issues?|epics?|work))",
    "nothing else",
    `(?:do not|don't) (?:use|exceed|go over) (?:more than )?${COUNT} (?:workers?|agents?)${AT_ONCE}?`,
    `(?:do not|don't) use ${MODELS}`,
    "(?:skip|leave out|exclude|ignore) (?:the |any |all )?(?:blocked|closed|josh) issues",
    `use ${MODELS}`,
    "(?:start|begin) with (?:the )?(?:oldest|newest|first|urgent)(?: issues?)?",
    "(?:finish|prioriti[sz]e) (?:the )?(?:oldest|urgent|open)(?: issues?| ones?)? first",
    `(?:stop|pause) (?:at ${CLOCK}|${BEFORE})`,
    `wait for ${CHECKS}(?: to (?:pass|finish))? (?:${BEFORE}|after (?:each|every) push)`,
    `(?:run|check) ${CHECKS} (?:${BEFORE}|after (?:each|every) push)`,
    `ask(?: me)?(?: first)? ${BEFORE}`,
    "ask(?: me)? (?:if|when) (?:anything is|something is|you are|you're) (?:unclear|unsure|stuck)",
    "keep (?:going|working)",
  )),
  "i",
);
/** One issue that the work leaves out. It is never the Epic to work on. */
const LEAVES_OUT = new RegExp(
  opens(`(?:skip|leave out|exclude|ignore) (?:the )?(?:(?:issue )?(?:${REPO})?#|issue )\\d+`),
  "i",
);
/** A step that reports back. On its own it would ask only for information. */
const TELL = "(?:tell|notify|text|message|alert|ping|show|give)(?: me)?";
const REPORT = new RegExp(
  opens(any(
    "report (?:back|(?:the |your )?(?:progress|status))",
    `(?:${TELL}|let me know) when ${FINISHED}`,
    `${TELL} (?:the|a|your) (?:status|progress|summary)(?: update| report)?`,
  )),
  "i",
);
const THEN_STOP = new RegExp(opens("stop"), "i");
const JOINS = /^(?:(?:and|but|then|also|afterwards) )+/i;
const GAP = /^[\s,;.:!()–—-]*/;

const OWNED = `${REPO_OWNER}/`;
/** `args` with plain spaces and quotes, and a sign for each of the `repositories` it names. */
function normalize(args: string): { text: string; repositories: string[] } {
  // An owner's own link or path is the same as the plain name. Any other owner stays unread.
  let rest = args.replace(/[\ue000-\uf8ff]/g, "?").replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim()
    .replace(
      /(?<![\w./~-])(?:~\/|(?:https?:\/\/)?(?:www\.)?github\.com\/)?web[ -]?jam[ -]?apps\//gi,
      OWNED,
    )
    .replace(new RegExp(`(${OWNED}[\\w.-]+)/issues/(\\d+)/?`, "gi"), "$1#$2")
    .replace(new RegExp(`(${OWNED}[\\w-]+)(?:\\.git|/tree/[\\w./-]+)`, "gi"), "$1");
  const repositories: string[] = [];
  let text = "";
  while (rest) {
    const [name, number] = /^([\w./-]+)#(\d+)(?![\w-])/.exec(rest)?.slice(1) ?? [];
    const found = leadingRepository(name ?? rest);
    if (found && !(name && found.rest)) {
      const at = repositories.indexOf(found.repository);
      if (at < 0) repositories.push(found.repository);
      text += String.fromCharCode(FIRST_SIGN + (at < 0 ? repositories.length - 1 : at)) +
        (name ? `#${number}` : "");
      rest = name ? rest.slice(`${name}#${number}`.length) : found.rest;
    } else {
      // Take a whole word, so that a name inside a longer word or path never counts.
      const word = /^[\w./#@~'-]+|^[^]/.exec(rest)![0];
      text += word;
      rest = rest.slice(word.length);
    }
  }
  return { text, repositories };
}

/** Take off each part that `pattern` reads, with the signs around it. */
function strip(text: string, pattern: RegExp): string {
  let rest = text.replace(GAP, "");
  for (let found = pattern.exec(rest); found; found = pattern.exec(rest)) {
    rest = rest.slice(found[0].length).replace(GAP, "");
  }
  return rest;
}

/** What follows the Epic: its known parts, and the first words that are none of them. */
function readRest(text: string, instruction: boolean) {
  const targets: string[] = [], about: string[] = [], leftOut: string[] = [];
  for (let rest = text, steps = false;;) {
    const gap = GAP.exec(rest)![0], part = rest.slice(gap.length);
    if (!part) return { targets, about, leftOut };
    const joined = JOINS.exec(part)?.[0] ?? "", clause = part.slice(joined.length);
    const then = /\b(?:then|afterwards)\b/i.test(joined);
    // "Epic 2352, but tell me the status" asks only for the status.
    const reports = then || (instruction && !/\bbut\b/i.test(joined));
    const separate = joined !== "" || gap.trim() !== "";
    const left = separate ? LEAVES_OUT.exec(clause) : null;
    const again: RegExpExecArray | null = steps ? null : AGAIN.exec(clause);
    const detail: RegExpExecArray | null = left ?? again ?? DETAIL.exec(clause);
    const found = detail ??
      (separate ? STEP.exec(clause) ?? (reports ? REPORT.exec(clause) : null) : null) ??
      (then ? THEN_STOP.exec(clause) : null);
    if (!found) return { targets, about, leftOut, unknown: part };
    (left ? leftOut : about).push(found[0]);
    if (again) targets.push(again[0]);
    steps ||= !detail || left !== null;
    rest = clause.slice(found[0].length);
  }
}

const NOT_WORK =
  "That reads as a question, a request to stop or wording that Director does not know, not as a " +
  'request to work on the Epic. A request says so from its first word, as in "work on epic 2352", ' +
  "and keeps every limit that Josh gave";
const NO_EPIC = "Which Epic do you mean? The request does not name one";

const URGENT = new RegExp(opens("(?:(?:the|all|every|any|open|my|our|of) )*urgent"), "i");

/** What a request for an Epic names, in parts that still hold each repository's sign. */
interface EpicRequest {
  /** The Epic's number, each time that the request gives it. */
  targets: string[];
  /** Issues that the work leaves out. */
  leftOut: string[];
  /** Every other part, for the repositories that it names. */
  about: string[];
  /** The repositories named in a part. */
  named(part: string): string[];
}

/** Read a request for work on an Epic, or say why it asks for none. */
function readRequest(args: string): EpicRequest | string {
  const { text, repositories } = normalize(args), request = strip(text, LEAD);
  if (concernsPullRequests(args) || URGENT.test(request.replace(INSTRUCTION, "").trimStart())) {
    return "The request asks for Urgent issues or pull requests, which contradicts this run";
  }
  const gets = GETS.test(request) && !INSTRUCTION.test(request);
  const instruction = (gets ? GETS : INSTRUCTION).exec(request)?.[0];
  let rest = request.slice(instruction?.length ?? 0).trimStart();
  if (instruction) rest = rest.replace(PART_OF_THE_WORK, "").trimStart();
  const epic = EPIC.exec(rest);
  if (!epic) return NOT_WORK;
  const [target, owner, name, numberAfter, numberBefore, link, joined, described] = epic;
  // "Cancel epic 2352" and "start cancelling epic 2352" name nothing. "The Helium epic" does.
  const capitals = /\b(?:on|with|through)$/i.test(instruction ?? "") &&
    name?.trim().split(" ").every((word) => /^[A-Z]/.test(word) && !/ing$/i.test(word));
  if (name && !owner && !capitals) return NOT_WORK;
  // A description could be a statement about the Epic unless the request asks for the work.
  if (described && (!instruction || ENDS_ASKING.test(described))) return NOT_WORK;
  if (
    !(numberAfter ?? numberBefore ?? link) && NAMES_NOTHING.test((name ?? "").trim()) &&
    (/^for$/i.test(joined ?? "") ? NAMES_WORKERS : NAMES_NOTHING).test(described ?? "")
  ) return NO_EPIC;
  rest = rest.slice(target.length);
  if (gets) {
    const going = GOING.exec(rest.trimStart());
    if (!going) return NOT_WORK;
    rest = rest.trimStart().slice(going[0].length);
  }
  // "Can you work on epic 2352?" asks for work. "Epic 2352?" does not say what to do.
  if (instruction && ASKS_POLITELY.test(text.slice(0, -request.length))) {
    rest = rest.replace(/[?!.\s]+$/, "");
  }
  if (/^\s*\?/.test(rest)) return NOT_WORK;
  const { targets, about, leftOut, unknown } = readRest(rest, instruction !== undefined);
  if (unknown) {
    const words = unknown.replace(
      new RegExp(REPO, "g"),
      (sign) => repositories[sign.charCodeAt(0) - FIRST_SIGN],
    );
    return `Director does not know the wording "${words}", which could delay, limit or stop the work. ` +
      "Settle that part with Josh before anything starts. If he wants it kept, he can say it in " +
      "other words in the same request. Do not leave it out for him";
  }
  const number = numberAfter ?? numberBefore ?? link;
  return {
    targets: [...(number ? [number] : []), ...targets],
    leftOut,
    about: [text.slice(0, -request.length), target, ...about],
    named: (part) =>
      [...part.matchAll(new RegExp(REPO, "g"))].map(([sign]) =>
        repositories[sign.charCodeAt(0) - FIRST_SIGN]
      ),
  };
}

/** Why Josh's words do not ask for work on this Epic, or nothing when they do. */
export function epicRequestProblem(
  args: string,
  { repository, epic }: { repository: string; epic: number },
): string | undefined {
  const request = readRequest(args);
  if (typeof request === "string") return request;
  const { targets, leftOut, about, named } = request;
  const elsewhere = (part: string) =>
    named(part).find((name) => name.toLowerCase() !== repository.toLowerCase());
  const other = about.map(elsewhere).find((name) => name);
  if (other) return `The request names ${other} but the command names ${repository}`;
  // Each of these parts ends in its issue's number.
  const number = (part: string) => Number(/\d+$/.exec(part)![0]);
  const wrong = targets.map(number).find((named) => named !== epic);
  if (wrong !== undefined) {
    return `The request names Epic ${wrong} but the command names Epic ${epic}`;
  }
  return leftOut.some((part) => number(part) === epic && !elsewhere(part))
    ? `The request also says to leave out Epic ${epic} itself. Ask Josh which one he means`
    : undefined;
}

/** A run ID as Josh may type it. */
const RUN_ID = /(?<!\w)\d{8}T\d{6}Z-[0-9a-f]{8}(?!\w)/i;

/**
 * Whether the request picks a saved run instead of naming work: it gives a run ID anywhere, or it
 * asks to go on without saying with what. Such a request never selects a run by its scope and never
 * creates one. "Resume epic 2352" and "please resume epic 2352" both name the work.
 */
export function asksToResume(args: string): boolean {
  if (RUN_ID.test(args)) return true;
  const { text } = normalize(args);
  return CONTINUES.test(strip(text, LEAD)) && !MENTIONS_EPIC.test(text);
}

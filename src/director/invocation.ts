/** Bind each run to the human Director invocation that created or explicitly resumed it. */
import {
  callsOff,
  type HumanMessage,
  latestHumanSkillCall,
  readHumanMessages,
  skillCallIn,
} from "./human_messages.ts";
import { SessionGoneError } from "../../hooks/lib/codex_session_reader.ts";
import type { CoordinatorCheckOptions, CoordinatorIdentity } from "./identity.ts";
import type { CoordinatorRecord, RunRecord, RunScope } from "./record.ts";
import { ACTIVE_REPOS, REPO_OWNER } from "../shared/repos.ts";
import { noWorkProblem } from "./work_request.ts";
import {
  concernsPullRequests,
  leadingRepository,
  OWNED_OPENING,
  parsePullRequestInvocation,
  partialOpening,
  quotesDirectorCommand,
} from "./pull_request_invocation.ts";
import { parseUrgentInvocation, sameRestriction, sameSelection } from "./urgent_selection.ts";

export interface DirectorInvocation {
  sessionId: string;
  messageId: string;
  timestamp: string;
  digest: string;
  arguments: string;
}

export async function invocationDigest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readDirectorInvocation(
  identity: CoordinatorIdentity,
  options: CoordinatorCheckOptions = {},
): Promise<DirectorInvocation> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (env("WJT_UNATTENDED") === "1") {
    throw new Error("An unattended session cannot authorize a Director run");
  }
  const current = env(identity.tool === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID");
  const call = latestHumanSkillCall(await readHumanMessages(identity, { env }));
  if (
    current !== identity.sessionId || !call ||
    call.name.split(":").at(-1) !== "director" || call.cancelled
  ) {
    throw new Error("The current human Director invocation is missing, changed or cancelled");
  }
  // A watcher left over from before Josh's latest request does not act for that request.
  if (identity.tool === "claude-code" && call.beforeCall !== true) {
    throw new Error("This command started before the current Director request");
  }
  const digest = await invocationDigest(call.text);
  return {
    sessionId: identity.sessionId,
    messageId: call.messageId,
    timestamp: call.timestamp,
    digest,
    arguments: call.arguments,
  };
}

export function sameInvocation(a: DirectorInvocation, b: DirectorInvocation): boolean {
  return a.sessionId === b.sessionId && a.messageId === b.messageId &&
    a.timestamp === b.timestamp && a.digest === b.digest;
}

const LINK_START = "<?(?:(?:https?:\\/\\/)?(?:www\\.)?github\\.com\\/)?";
/** Words after "epic 2352 in" that say how to work it, not where it is. */
const NOT_A_PLACE = /^(?:full|order|parallel|progress|sequence|turn)\b/i;
/** What directly follows the Epic or its number. */
const EPIC_PLACE = new RegExp(
  "\\bepic(\\s+#?\\d+)?[\\s,:([–—-]+(?:(?:(in|from|at|within|inside|under)|for|on|of)\\s+)?(the\\s+)?" +
    `${LINK_START}(\\S.*)`,
  "is",
);
/** A place that stands further on, as in "the epic about reviews in web-jam-back". */
const LATER_PLACE = new RegExp(
  `\\b(?:in|from|at|within|inside|under|on)\\s+(?:the\\s+)?${LINK_START}(?=\\S)`,
  "gi",
);
/** What joins another repository to the first one, as in "web-jam-tools or web-jam-back". */
const ALSO_PLACE = new RegExp(
  "^(?:\\s+repo(?:sitory)?\\b)?\\s*\\(?\\s*" +
    "(?:\\b(?:and\\/or|as\\s+well\\s+as|and|or|plus)\\b|[,&+/])[\\s,]*" +
    "(?:(?:and|or|plus|also)\\s+)*(?:(?:in|from|at|for|on)\\s+)?(?:the\\s+)?" +
    `${LINK_START}(?=\\S)`,
  "i",
);
/** The other choice before a repository, as in "the backend or web-jam-tools epic". */
const OTHER_CHOICE = new RegExp(`(\\S+)\\s+or\\s+(?:in\\s+)?(?:the\\s+)?${LINK_START}$`, "i");
/** The rest of a part of the request, up to its punctuation. */
const PART = /^[^,;:!?()\n]*?(?=\.(?:\s|$)|\s-|[,;:!?()\n]|$)/;

/** The supported repository at the start of `text`, also when an issue, path or `.git` follows. */
function repositoryAt(text: string): { repository: string; rest: string } | null {
  const named = leadingRepository(text);
  if (named) return named;
  const match = /^(?:([\w.-]+)\/)?([\w-]+)(?:\.git)?(?![\w-]|\.\w)/.exec(text);
  const repo = ACTIVE_REPOS.find((item) => item.toLowerCase() === match?.[2].toLowerCase());
  if (!match || !repo || (match[1] && match[1].toLowerCase() !== REPO_OWNER.toLowerCase())) {
    return null;
  }
  return {
    repository: `${REPO_OWNER}/${repo}`,
    rest: text.slice(match[0].length).replace(/^[/#][^\s,;)>\]]*/, ""),
  };
}

/** A name that extends a supported one or has its form, such as "web-jam-tools-extra". */
function resemblesRepository(text: string): string | undefined {
  const name = /^[\w-]+(?:\.[\w-]+)*/.exec(text)?.[0] ?? "";
  const plain = (value: string) => value.replace(/[-_.]/g, "").toLowerCase();
  return /^web-jam-\w/i.test(name) || ACTIVE_REPOS.some((repo) => plain(name).includes(plain(repo)))
    ? name
    : undefined;
}

interface Repositories {
  named: string[];
  unsupported?: string;
}

/** What follows "and" or "or" after a repository when it names a place that Director lacks. */
function unsupportedChoice(text: string, or: boolean): string | undefined {
  const similar = resemblesRepository(text);
  if (similar) return similar;
  const name = /^[\w.-]+\/[\w.-]*\w/.exec(text)?.[0];
  if (name && /^(?:[\s.,;:!?)>/]*$|\s+(?:repo(?:sitory)?|epic)\b)/i.test(text.slice(name.length))) {
    return name;
  }
  const words = (PART.exec(text)?.[0] ?? "").replace(/\s+epic\b.*$/i, "").trim();
  return or || /^\S+(?:\s+\S+)?\s+repo(?:sitory)?$/i.test(words) ? words || text : undefined;
}

/** The repository at the start of `text` with every other one joined to it, or null. */
function joinedRepositories(text: string): Repositories & { length: number } | null {
  const named: string[] = [];
  let next = repositoryAt(text), length = 0;
  if (!next) return null;
  while (next) {
    named.push(next.repository);
    length = text.length - next.rest.length;
    const also = ALSO_PLACE.exec(next.rest);
    if (!also) break;
    const after = next.rest.slice(also[0].length);
    next = repositoryAt(after);
    const unsupported = next ? undefined : unsupportedChoice(after, /\bor\b/i.test(also[0]));
    if (unsupported) return { named, unsupported, length };
  }
  return { named, length };
}

/** Every repository named anywhere in `text`. The first one that Director lacks ends the search. */
function repositoriesIn(text: string): Repositories {
  const named: string[] = [];
  let end = 0;
  for (const { index } of text.matchAll(WORD_START)) {
    if (index < end) continue;
    const found = joinedRepositories(text.slice(index));
    const unsupported = found
      ? found.unsupported ?? OTHER_CHOICE.exec(text.slice(end, index))?.[1]
      : resemblesRepository(text.slice(index));
    if (unsupported) return { named: [], unsupported };
    if (!found) continue;
    named.push(...found.named);
    end = index + found.length;
  }
  return { named };
}

/** The repositories named right after the Epic or its number, or null when no place stands there. */
function placeAfterEpic(args: string): Repositories | null {
  const place = EPIC_PLACE.exec(args);
  if (!place) return null;
  const [, number, inside, article] = place, rest = place[4].replace(/^(?:either|both)\s+/i, "");
  const joined = joinedRepositories(rest);
  if (joined) return joined;
  const similar = resemblesRepository(rest);
  if (similar) return { named: [], unsupported: similar };
  const name = /^[\w.-]+\/[\w.-]*\w/.exec(rest)?.[0];
  if (
    name && !/^(?:#|\/(?:issues|pull)\/)\d/.test(rest.slice(name.length)) &&
    (inside || (number && /^[\s.,;:!?)>/]*$/.test(rest.slice(name.length))))
  ) return { named: [], unsupported: name };
  const words = PART.exec(rest)?.[0].trim() ?? "";
  // "epic 2352 for the backend or web-jam-tools", but not a longer description.
  const choice = /^(?!about\b)\S+(?:\s+\S+)?\s+or\s+(?:the\s+)?(?=\S)/i.exec(words);
  if (choice && repositoryAt(words.slice(choice[0].length))) {
    return { named: [], unsupported: words };
  }
  // "epic 2352 in unknown-repo" names a place, but "in the design" describes one.
  return number && inside?.toLowerCase() === "in" && !NOT_A_PLACE.test(rest) &&
      (!article || /\brepo(?:sitory)?$/i.test(words))
    ? { named: [], unsupported: words }
    : null;
}

const WORD_START = /(?<![\w-])\w/g;
/** Everything written against a slash before a repository: its owner, with any link or path. */
const OWNER = /(?:https?:\/\/)?[^\s()"'`<>,;:=|*[\]—–]*$/i;
/** Director's own owner as a name, a GitHub link or a folder. */
const OWN_OWNER = new RegExp(
  `^(?:(?:https?:\\/\\/)?(?:www\\.)?github\\.com\\/|(?:~|(?:\\/[\\w.-]+)*)\\/)?${REPO_OWNER}$`,
  "i",
);
const SPOKEN_OWNER = /(?<=^|[\s("'`<,;:[])web[\s-]*jam[\s-]*apps$/i;

/**
 * Every repository in the request that has an owner, read with its whole name, as in
 * "Other/Web Jam Tools". `foreign` is the first one that is not Director's own copy. `text` is the
 * request with Director's own owner always written the same way, whatever link or folder it had.
 */
function ownedRepositories(args: string): { elsewhere: string[]; text: string; foreign?: string } {
  const elsewhere: string[] = [];
  let canonical = "", end = 0;
  for (const { index } of args.matchAll(WORD_START)) {
    const slash = /(\s*)\/\s*$/.exec(args.slice(0, index));
    if (!slash) continue;
    const before = args.slice(0, slash.index), after = args.slice(index);
    const owner = OWNER.exec(before)?.[0] ?? "";
    const own = OWN_OWNER.exec(owner)?.[0] ?? SPOKEN_OWNER.exec(before)?.[0];
    // Read as Director's own, so that a path after the name is not taken for the repository.
    const found = repositoryAt(`${REPO_OWNER}/${after}`);
    if (own && found) {
      elsewhere.push(found.repository);
      canonical += `${args.slice(end, before.length - own.length)}${REPO_OWNER}/`;
      end = index;
    }
    if (own ? found : !found || (slash[1] && endsWithRepository(before))) continue;
    const name = found
      ? after.slice(0, after.length - found.rest.length).replace(/[/#].*$/s, "").trim()
      : /^[\w-]+(?:\.[\w-]+)*/.exec(after)?.[0];
    const shown = owner.replace(/^(?:https?:\/\/)?(?:(?:www\.)?github\.com\/)?/i, "");
    return { elsewhere, text: args, foreign: `${shown}/${name}` };
  }
  return { elsewhere, text: canonical + args.slice(end) };
}

/** "web-jam-tools / web-jam-back" joins two repositories. The first is not the second's owner. */
function endsWithRepository(text: string): boolean {
  return [...text.matchAll(WORD_START)].some(({ index }) =>
    repositoryAt(text.slice(index))?.rest === ""
  );
}

/**
 * The repositories that an Epic request names as the Epic's own, before and after the word "epic".
 * A supported one has its canonical name, and `unsupported` is one that Director does not have, such
 * as another owner's copy. A free-text description names none.
 */
export function epicRepositories(request: string): Repositories {
  const { elsewhere, text: args, foreign } = ownedRepositories(request);
  if (foreign) return { named: [], unsupported: foreign };
  const before = repositoriesIn(args.slice(0, Math.max(args.search(/\bepic\b/i), 0)));
  if (before.unsupported) return before;
  const after = placeAfterEpic(args);
  if (after?.unsupported) return { named: [], unsupported: after.unsupported };
  const own = [...before.named, ...(after?.named ?? [])];
  if (own.length) return { named: [...new Set(own)] };
  // A place that the description names later.
  const first = joinedRepositories(args.trim().replace(OWNED_OPENING, ""));
  if (first) return { named: first.named, unsupported: first.unsupported };
  for (const match of args.matchAll(LATER_PLACE)) {
    const text = args.slice(match.index + match[0].length);
    const later = joinedRepositories(text);
    const unsupported = later ? later.unsupported : resemblesRepository(text);
    if (unsupported) return { named: [], unsupported };
    elsewhere.push(...(later?.named ?? []));
  }
  return { named: [...new Set(elsewhere)] };
}

/** Why an Epic request cannot start or own a run in `repository`, or nothing when it can. */
export function epicRepositoryProblem(args: string, repository: string): string | undefined {
  const { named, unsupported } = epicRepositories(args);
  if (unsupported) {
    return `Which repository do you mean? Director does not support "${unsupported}"`;
  }
  const other = named.find((name) => name.toLowerCase() !== repository.toLowerCase());
  return other && `The request names ${other} but the command names ${repository}`;
}

const NUMBER = /^[\s(]*(?:(?:the|epics?|issues?|number|no\.?)\s+)*#?(\d+)(?![\w%]|\.\d)/i;
/** What joins the next number to a list of Epics. A "#" needs no other sign. */
const NEXT_NUMBER =
  /^[\s()]*(?:[,;&+/–—-]|\b(?:and\/or|as\s+well\s+as|and|or|plus|to|through)\b|(?=#))[\s,;(]*(?:(?:and|or|plus|also|then|maybe)\s+)*/i;
/**
 * A number that says how much to do at once or for how long, as in "2 issues at a time" or "3
 * workers". The number right after "epic" is always the Epic, and "10 issues" alone may name one.
 */
const QUANTITY = new RegExp(
  "(?<![\\w#./-])(?<!\\bepics?\\s+(?:(?:number|no\\.?|issues?)\\s+)*)(?:\\d{1,2}\\s*(?:[–-]|to|or)\\s*)?\\d+\\s+" +
    "(?:(?:open|more|other|new|linked|child|small|parallel)\\s+)*" +
    "(?:(?:(?:(?:sub-?)?issues?|items?|tasks?|prs?|pull\\s+requests?|reviews?|children)\\s+)?" +
    "(?:at\\s+(?:a\\s+time|once)|in\\s+parallel)|workers?|agents?|sessions?|times|hours?|minutes?|days?)\\b",
  "gi",
);
/** Where the Epic is, between two numbers of a list, as in "epic 2352 in web-jam-tools and 2360". */
const LISTED_PLACE = new RegExp(
  `^\\s+(?:(?:in|from|for|at|on|of)\\s+)?(?:the\\s+)?${LINK_START}`,
  "i",
);
const ISSUE_NUMBER = /(?<![\w./#-])(?<!\b(?:prs?|pull\s+requests?)\s+)#(\d+)(?![\w-])/gi;
const OTHER_NUMBER =
  /\bor\s+(?:(?:the|maybe|perhaps|even|is|was|it|epics?|issues?|number)\s+)*(\d+)(?![\w%]|\.\d)/gi;

/**
 * Every Epic that the request may mean by a number: each "#2352", and each number in a list such as
 * "epics 2352, 2360" or "the 2352 and 2360 epics".
 */
function epicNumbers(request: string): number[] {
  const text = request.replace(QUANTITY, "");
  const numbers = [...text.matchAll(ISSUE_NUMBER), ...text.matchAll(OTHER_NUMBER)]
    .map((match) => Number(match[1]));
  for (const { 0: word, index } of text.matchAll(/\bepics?\b(?:\s*[:–—-])?/gi)) {
    const before = /(?<![\w./#-])(?:#?\d+\s*(?:[,&+/]|and|or|plus)\s*)*#?\d+\s+$/i
      .exec(text.slice(0, index))?.[0] ?? "";
    numbers.push(...[...before.matchAll(/\d+/g)].map(Number));
    let rest = text.slice(index + word.length);
    for (let next = NUMBER.exec(rest); next; next = NUMBER.exec(rest)) {
      numbers.push(Number(next[1]));
      rest = rest.slice(next[0].length);
      const place = LISTED_PLACE.exec(rest)?.[0].length ?? 0;
      const named = place ? joinedRepositories(rest.slice(place)) : null;
      if (named) rest = rest.slice(place + named.length).replace(/^\s+repo(?:sitory)?\b/i, "");
      const join = NEXT_NUMBER.exec(rest);
      if (!join) break;
      rest = rest.slice(join[0].length);
    }
  }
  return numbers;
}

/** Why an Urgent request cannot start the whole queue, or nothing when it can. */
export function urgentScopeProblem(args: string): string | undefined {
  const partial = partialOpening(args);
  return partial &&
    `Which Urgent issues do you mean? "${partial}" can mean only some, and a run covers every one`;
}

/** Reject explicit contradictions without guessing what a free-text Epic description means. */
export function invocationMatchesScope(args: string, scope: RunScope): boolean {
  if (quotesDirectorCommand(args)) return false;
  if (scope.kind === "prs") {
    try {
      const parsed = parsePullRequestInvocation(args);
      return parsed.repository.toLowerCase() === scope.repository.toLowerCase() &&
        parsed.order === scope.order;
    } catch {
      return false;
    }
  }
  // A pull request list, even one that cannot be read, never starts an Epic or Urgent run.
  if (concernsPullRequests(args)) return false;
  if (
    scope.kind === "epic" && (noWorkProblem(args) || epicRepositoryProblem(args, scope.repository))
  ) return false;
  if (scope.kind === "urgent" && scope.selection) {
    // The saved filter and worker restriction must be exactly what the human typed.
    try {
      const parsed = parseUrgentInvocation(args);
      return parsed.kind === "selected" &&
        parsed.repository.toLowerCase() === scope.repository.toLowerCase() &&
        sameSelection(parsed.selection, scope.selection) &&
        sameRestriction(parsed.workerRestriction, scope.workerRestriction);
    } catch {
      return false;
    }
  }
  const text = args.trim().toLowerCase();
  const leading = text.replace(OWNED_OPENING, "");
  const urgent = /^urgent(?:\s+issues?)?(?:\s|$)/.test(leading);
  const epic = /^epic(?:\s|$)/.test(leading);
  if (
    (urgent && scope.kind !== "urgent") || (epic && scope.kind !== "epic") ||
    (scope.kind === "urgent" && (!urgent || urgentScopeProblem(args))) ||
    /https?:\/\/(?:www\.)?github\.com\/[^\s/]+\/[^\s/]+\/issues\/?(?:[?#\s]|$)/i.test(text)
  ) return false;
  const expected = scope.repository.toLowerCase();
  const short = expected.split("/")[1];
  if (urgent) {
    // An unfiltered Urgent run must never silently widen a filtered URL or other qualifiers.
    const selected = leading.replace(/^urgent(?:\s+issues?)?\s*(?:(?:in|for)\s+)?/, "").trim();
    const named = leadingRepository(selected);
    if (
      selected && selected !== expected && selected !== short &&
      (named?.repository.toLowerCase() !== expected || named.rest.trim())
    ) return false;
  }
  const urls = text.matchAll(
    /(?<![\w.-])(?:www\.)?github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/issues\/([1-9][0-9]*)(?!\d)/g,
  );
  for (const url of urls) {
    if (url[1] !== expected || (scope.kind === "epic" && Number(url[2]) !== scope.epic)) {
      return false;
    }
  }
  if (scope.kind === "epic" && epicNumbers(text).some((number) => number !== scope.epic)) {
    return false;
  }
  const refs = [
    ...text.matchAll(/(?<![\w./#-])([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?#([1-9][0-9]*))(?![\w-])/g),
  ];
  for (const ref of refs) {
    const named = ref[1].slice(0, ref[1].lastIndexOf("#"));
    if (named !== expected && named !== short) return false;
    if (scope.kind === "epic" && Number(ref[2]) !== scope.epic) return false;
  }
  return true;
}

/** A new session/invocation must expressly resume the selected run; bare resume is unique-only. */
export function namesResume(
  invocation: DirectorInvocation,
  runId: string,
  unique: boolean,
): boolean {
  const match = /^resume(?:\s+([^\s]+))?\s*$/i.exec(invocation.arguments.trim());
  return !!match && (match[1] ? match[1] === runId : unique);
}

/** Josh's own request to work a repository's pull request list, checked in the session he sent it in. */
export interface ListRequest {
  sessionId: string;
  messageId: string;
  timestamp: string;
  digest: string;
  /** The coordinator generation that this request started or took over. */
  generation: number;
  /** Each later message of Josh's that limits pushing. All stand until he asks for the list again. */
  restriction?: string;
}

/** What a list request lets Director change without asking again. */
const PUSHING =
  /(?<![\w-])(?:(?:force[\s-]*)?push\w*|rebas\w*|publish\w*|updat\w*|merg\w*|branch(?:es)?|prs?|pull\s+requests?|#?\d+|(?:first|second|third|last|other|that|this)\s+one|them|it)(?![\w-])/i;
/** Words that hold something back, or keep it for someone else. */
const HOLDS_BACK = new RegExp(
  "(?<![\\w-])(?:not|\\w+n['’]?t|cannot|never|no|none|nothing|without|stop\\w*|avoid|hold|wait|skip|" +
    "leave|keep|freeze|frozen|paus\\w*|except|exclud\\w*|ignor\\w*|only|just|until|till|unless|before|" +
    "instead|rather|later|alone|off|out|careful|mine|myself|i['’]ll|i\\s+will|i['’]d|i\\s+would|let\\s+me|" +
    "\\w+\\s+is\\s+(?:working|editing|changing))(?![\\w-])",
  "i",
);
/** The same with nothing else named, as in "wait" or "check with me first". */
const HOLDS_ALL =
  /^(?:please\s+)?(?:wait|hold|not\s+(?:yet|now)|hands\s+off|careful)\b|\b(?:ask|check\s+with|tell)\s+me\s+(?:first|before)\b|\b(?:only|just)\s+(?:the\s+)?reviews?\b|\breviews?\s+only\b|\b(?:revok|withdr[ae]w|rescind|retract)\w*|\btak(?:e|ing)\s+(?:\w+\s+){0,3}back\b|\bchang\w+\s+my\s+mind\b|\bsecond\s+thoughts?\b|\bno\s+longer\b|^(?:if|when|once|after|unless|until|before)\b.*\b(?:stop|cancel|pause|halt|wait|hold)\b/i;
/** Asks for information. "Could you leave PR 12 alone?" and "don't push, ok?" give instructions. */
const ASKS =
  /^(?:(?:and|but|so|ok(?:ay)?|thanks)[\s,]+)*(?:how|what|which|where|who|when|why|is|are|was|were|did|does|has|have)\b[^]*\?\s*$/i;
const REFUSES =
  /(?<![\w-])(?:not|\w+n['’]?t|cannot|never|without|stop\w*|avoid|hold|wait|skip|leave|keep|except)(?![\w-])/i;
/** Words about publishing itself, and the ways to allow it, as in "yes, push PR 12". */
const PUBLISHES = /(?<![\w-])(?:force[\s-]*)?(?:push|rebas|publish)\w*/i;
const ALLOWS =
  /^\s*(?:(?:yes|ok(?:ay)?|sure|great|good|thanks|please|now|then|and|first|next|go\s+ahead(?:\s+and)?|you\s+(?:can|may)|(?:can|could|would|will)\s+you)[\s,:]+)*(?:force[\s-]*)?(?:push|rebase|publish)\b/i;

/**
 * Whether Josh's later words may limit what the list request allows. Doubtful words count, because
 * a push that Josh did not want costs more than a question. So a statement about publishing limits
 * it unless it allows it, and only a plain question about the work limits nothing.
 */
export function limitsPushing(text: string): boolean {
  return text.split(/(?<=[.!?;\n])\s+/).some((sentence) =>
    HOLDS_ALL.test(sentence) ||
    (PUSHING.test(sentence) && (ASKS.test(sentence) ? REFUSES : HOLDS_BACK).test(sentence)) ||
    (PUBLISHES.test(sentence) && !ASKS.test(sentence) &&
      !sentence.split(/,|\band\b/i).some((clause) => ALLOWS.test(clause)))
  );
}

/** What Josh said to Director in one session, leaving out what he said to its other skills. */
function saidToDirector(messages: HumanMessage[]): HumanMessage[] {
  let director = false;
  return messages.filter((message) => {
    const call = skillCallIn(message);
    if (call) director = call.name.split(":").at(-1) === "director";
    return director;
  });
}

/**
 * Find the request that authorizes a pull request run, from Josh's own messages. A saved record
 * only says where to look. A resume passes on the request before it and grants nothing itself, so
 * every owner back to that request has to be verified. Anything missing or contradictory throws.
 */
export async function verifyListRequest(
  run: RunRecord,
  read: (owner: CoordinatorRecord) => Promise<HumanMessage[]>,
): Promise<ListRequest> {
  if (run.scope.kind !== "prs") {
    throw new Error("This run was not started from a pull request list");
  }
  if (run.status === "complete") throw new Error("This pull request run is complete");
  const owners = [...run.previousCoordinators, run.coordinator];
  const sessions = new Map<string, HumanMessage[]>();
  for (let index = owners.length - 1; index >= 0; index--) {
    const owner = owners[index], saved = owner.invocation, next = owners[index + 1];
    if (
      !saved || owner.generation !== index + 1 ||
      (next && (owner.endedAt !== next.since ||
        !(Date.parse(saved.timestamp) < Date.parse(next.invocation!.timestamp))))
    ) throw new Error("The history of who coordinated this run cannot be verified");
    const session = `${owner.tool ?? "codex"}:${owner.sessionId}`;
    let messages = sessions.get(session);
    if (!messages) sessions.set(session, messages = await read(owner));
    const sent = messages.filter((message) => message.messageId === saved.messageId);
    const call = sent.length === 1 ? skillCallIn(sent[0]) : null;
    if (
      !call || call.name.split(":").at(-1) !== "director" ||
      sent[0].timestamp !== saved.timestamp || await invocationDigest(call.text) !== saved.digest
    ) throw new Error("A request that controlled this run is missing from its session");
    const invocation = { ...saved, sessionId: owner.sessionId, arguments: call.arguments };
    // Whether a bare resume had one run to choose from was checked under the lock when it took over.
    if (index > 0 && namesResume(invocation, run.runId, true)) continue;
    if (!invocationMatchesScope(call.arguments, run.scope)) {
      throw new Error(
        "The request that controlled this run does not ask for this pull request list",
      );
    }
    // Josh can also stop the work in a session that ran it before this request. The request stands
    // without that session, so one that is gone changes nothing.
    for (const earlier of owners.slice(0, index)) {
      const id = `${earlier.tool ?? "codex"}:${earlier.sessionId}`;
      if (sessions.has(id)) continue;
      try {
        sessions.set(id, await read(earlier));
      } catch (error) {
        if (error instanceof SessionGoneError) continue;
        throw new Error(
          "An earlier session of this run cannot be read, so a later stop is unknown",
        );
      }
    }
    const { arguments: _, ...request } = invocation;
    const restriction = laterLimit(
      sessions,
      saved.timestamp,
      run.coordinator.invocation!.timestamp,
    );
    return { ...request, generation: owner.generation, ...(restriction ? { restriction } : {}) };
  }
  throw new Error("The original pull request list request cannot be found");
}

/** Refuse work that Josh called off after his latest request, and return every limit on pushing. */
function laterLimit(
  sessions: Map<string, HumanMessage[]>,
  requestedAt: string,
  controlledAt: string,
): string | undefined {
  const limits: { at: number; text: string }[] = [];
  for (const messages of sessions.values()) {
    for (const message of saidToDirector(messages)) {
      const at = Date.parse(message.timestamp);
      if (at < Date.parse(requestedAt)) continue;
      const text = skillCallIn(message)?.arguments ?? message.text;
      if (at >= Date.parse(controlledAt) && callsOff(text)) {
        throw new Error("Josh called off this pull request run after his latest request");
      }
      if (limitsPushing(text)) limits.push({ at, text: message.text });
    }
  }
  // A narrower limit never replaces an earlier one, whichever session it was sent in.
  return limits.sort((a, b) => a.at - b.at).map(({ text }) => text).join("\n") || undefined;
}

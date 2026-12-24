/**
 * Requests to work a repository's pull requests ("Working a repository's pull requests" and
 * "Starting with the oldest pull request" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Josh names the repository or its pull request list in his own words. Every part of the request is
 * read, and each has to be a known form as a whole: a plain request to work, an order, or a remark
 * about another session. Any other part is refused by name. A restriction that Director dropped
 * would work, rebase and publish more than Josh asked for.
 */
import { ACTIVE_REPOS, REPO_OWNER } from "../shared/repos.ts";
import type { RunScope } from "./record.ts";

export interface PullRequestInvocation {
  /** The canonical `WebJamApps/<repository>` name. */
  repository: string;
  order?: "oldest-first";
}

/** A request this module refuses; the message says which part needs clarification. */
export class PullRequestRefusal extends Error {}

function refuse(reason: string): never {
  throw new PullRequestRefusal(`${reason}. Nothing was started.`);
}

const NOUN = "(?:prs|pull[\\s-]+requests)";
const POLITE_START = "^(?:(?:please|can\\s+you|could\\s+you|would\\s+you)[\\s,]+)*";
const POLITE_VERB = POLITE_START +
  "(?:(?:work\\s+(?:on|through)|go\\s+through|work|run|start|coordinate)\\s+)?";
const ARTICLES = "the|all(?:\\s+of)?|every|open|an?|that";
/** Polite words, a verb to work and articles, which every mode ignores at the start. */
export const OPENING = new RegExp(`${POLITE_VERB}(?:(?:${ARTICLES})\\s+)*`, "i");
/** The same words with an owner's, only to tell what a request is about. */
export const OWNED_OPENING = new RegExp(`${POLITE_VERB}(?:(?:${ARTICLES}|my|our)\\s+)*`, "i");

/**
 * The words at the start that ask for only part of a list, such as "my" or "urgent issue".
 * Director works a whole list, so a list request with one of these is refused, not widened.
 */
export function partialOpening(args: string): string | undefined {
  const text = args.trim();
  const owned = OWNED_OPENING.exec(text)?.[0] ?? "";
  const owner = /\b(?:my|our)\b/i.exec(owned)?.[0];
  if (owner) return owner;
  // One "urgent issue" is a single one, unless the request says "every" or "all".
  return /\b(?:all|every)\b/i.test(owned)
    ? undefined
    : /^urgent\s+issue\b/i.exec(text.slice(owned.length))?.[0];
}
/**
 * "Review all PRs" asks for the whole list, as "work all PRs" does. Only the pull request mode reads
 * it so, and "review" without "all" or "every" stays refused because it can mean less.
 */
const REVIEW_ALL = new RegExp(`(${POLITE_START})review\\s+(?=(?:all|every)\\b)`, "i");
const LINK = /^<?((?:https?:\/\/|www\.|github\.com\/)[^\s<>]*)>?/i;

const REPOSITORIES = ACTIVE_REPOS.map((repo) => `${REPO_OWNER}/${repo}`);

/** The text after `name`, whatever its capitalization, spaces or hyphens, or null. */
function afterName(text: string, name: string): string | null {
  let at = 0;
  for (const letter of name.replaceAll("-", "").toLowerCase()) {
    while (at > 0 && /[\s-]/.test(text[at] ?? "")) at++;
    if (text[at]?.toLowerCase() !== letter) return null;
    at++;
  }
  const rest = text.slice(at);
  return /^(?:[\w/#@]|[-.]\w)/.test(rest) ? null : rest;
}

/** Read a supported repository's name from the start of `text`. */
export function leadingRepository(text: string): { repository: string; rest: string } | null {
  const owner = `${REPO_OWNER}/`;
  const name = text.toLowerCase().startsWith(owner.toLowerCase()) ? text.slice(owner.length) : text;
  for (const repo of ACTIVE_REPOS) {
    const rest = afterName(name, repo);
    if (rest !== null) return { repository: owner + repo, rest };
  }
  return null;
}

/** Every supported repository named anywhere in `text`. */
function mentionedRepositories(text: string): string[] {
  const starts = [...text.matchAll(/(?<![\w-])\w/g)].map((match) => match.index);
  return starts.flatMap((start) => leadingRepository(text.slice(start))?.repository ?? []);
}

/** A command that the request quotes, such as a pasted transcript, is not Josh's instruction. */
export function quotesDirectorCommand(args: string): boolean {
  return /(?:^|[\s"'`“‘(<>*])[$/]director\b/i.test(args);
}

/**
 * What the work on pull requests can be about when it describes an Epic. Any other word before
 * "epic", such as "labeled" or a repository's name, selects pull requests.
 */
const EPIC_TOPIC = "(?:author|automation|check|cleanup|command|coordination|coordinator|" +
  "description|discovery|draft|fix|fixing|follow-up|handling|handoff|history|intake|invocation|" +
  "launch|maintenance|management|merge|merging|order|ordering|parser|parsing|pipeline|planning|" +
  "process|publishing|queue|readiness|rebase|rebasing|recovery|refresh|repair|repairing|request|" +
  "review|reviewer|reviewing|routing|scheduling|skill|support|tooling|tracking|watcher|wording|" +
  "work|workflow)s?";
/** The pull requests describe an Epic here, as in "the pull request review epic". */
const DESCRIBES_EPIC = new RegExp(
  `^(?:pr|pull[\\s-]+request)(?:\\s+(?:and\\s+)?${EPIC_TOPIC}){0,3}\\s+epic\\b`,
  "i",
);
/** An Epic selects pull requests here: "pull requests labeled epic", "the epic's open PRs". */
const SELECTED_BY_EPIC = /^(?:prs?|pull[\s-]+requests?)\b[^.;!?\n]*\bepics?\b/i;
const EPIC_SELECTS =
  /\bepics?(?:['’]s)?(?:\s+#?\d+(?:['’]s)?)?\s+(?:(?:open|draft|linked|labell?ed)\s+)*(?:prs|pull[\s-]+requests)\b/i;

/**
 * True when the request concerns pull requests, readable or not, so no other mode may use it. What
 * the request opens with decides that. An Epic named in a later qualifier does not.
 */
export function concernsPullRequests(args: string): boolean {
  if (/\/pulls(?![\w-])/i.test(args) || EPIC_SELECTS.test(args)) return true;
  const body = args.trim().replace(OWNED_OPENING, "");
  if (/^epic\b/i.test(body)) return false;
  if (/^prs\b/i.test(body) || /\/pull\/\d/i.test(args)) return true;
  const mention = /\b(?:prs?|pull[\s-]+requests?)\b/i.exec(body);
  if (!mention) return false;
  const text = body.slice(mention.index);
  if (DESCRIBES_EPIC.test(text)) return false;
  if (new RegExp(`^${NOUN}\\b`, "i").test(body)) return true;
  // "Director pull request repairs for the epic" describes work. A list, or one that the request
  // opens with, is what the Epic selects.
  if ((mention.index === 0 || /s$/i.test(mention[0])) && SELECTED_BY_EPIC.test(text)) return true;
  const epic = body.search(/\bepic\b/i);
  return (epic < 0 || epic > mention.index) && mentionedRepositories(args).length > 0;
}

function linkedRepository(link: string): string {
  const path = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pulls\/?$/i.exec(link);
  if (!path) {
    if (/\/pull\/\d/i.test(link)) {
      return refuse("The link names a single pull request instead of a repository's list");
    }
    if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/pulls\/?[?#]/i.test(link)) {
      return refuse("The link filters the pull request list, and a run covers every open one");
    }
    return refuse(
      `The link is not a repository's https://github.com/${REPO_OWNER}/<repository>/pulls list`,
    );
  }
  const supported = REPOSITORIES.find((repository) =>
    repository.toLowerCase() === `${path[1]}/${path[2]}`.toLowerCase()
  );
  return supported ??
    refuse(`${path[1]}/${path[2]} is not one of the repositories that Director supports`);
}

/** Read the repository or its list link, and return what the request says after it. */
function readTarget(args: string): { repository: string; rest: string } {
  const request = args.trim().replace(REVIEW_ALL, "$1");
  const partial = partialOpening(request);
  if (partial) {
    return refuse(`"${partial}" can mean only some pull requests, and a run covers every open one`);
  }
  const body = request.replace(OPENING, "");
  const noun = new RegExp(
    `^${NOUN}\\b[\\s,:]*(?:(?:in|for|on|from|of|at)\\s+)?(?:the\\s+)?`,
    "i",
  ).exec(body);
  const text = noun ? body.slice(noun[0].length) : body;
  const link = LINK.exec(text);
  if (link) {
    const url = link[1].replace(/[.,;:!]+$/, "");
    const after = text.slice(link[0].length);
    return { repository: linkedRepository(url), rest: after };
  }
  const named = leadingRepository(text);
  const suffix = named && /^\s+repo(?:sitory)?\b/i.exec(named.rest);
  const rest = named?.rest.slice(suffix?.[0].length ?? 0) ?? "";
  // "the Web Jam Tools pull requests" names the repository first.
  const trailing = noun
    ? null
    : new RegExp(`^(?:'s|’s)?\\s+(?:open\\s+)?${NOUN}\\b`, "i").exec(rest);
  if (named && (noun || trailing)) {
    return { repository: named.repository, rest: rest.slice(trailing?.[0].length ?? 0) };
  }
  if (!noun) return refuse("The request does not name a repository's pull requests");
  return refuse(
    `Which repository do you mean? The request must name one of ${ACTIVE_REPOS.join(", ")}`,
  );
}

/** Fixed wording. Each form below has to match a whole part of the request, never a piece of it. */
const LEAD = "(?:(?:and|then|so) )*";
const WORK =
  "(?:(?:start|begin)(?:n?ing)?(?: work(?:ing)?)?|work(?:ing)?|go(?:ing)?|run(?:ning)?|" +
  "handl(?:e|ing)|tak(?:e|ing)|do(?:ing)?)(?: (?:on|through))?";
/** The whole list. A number, one pull request or a subset is a restriction. */
const EVERYTHING = "(?:(?:all(?: of)? )?(?:them|these|those|it)|all|" +
  "(?:all(?: of)? )?(?:(?:the|these|those) )?(?:open )?(?:prs|pull requests)|" +
  "every (?:open )?(?:pr|pull request))";
const ITEM = "(?: (?:open )?(?:ones?|prs?|pull requests?))?";
/** Without the article, a closing "one" would be a limit: "oldest to newest one". */
const last = (word: string) =>
  `(?:the ${word} one|(?:the )?${word}(?: (?:open )?(?:ones|prs?|pull requests?))?)`;
const NEWEST = last("newest");

const PLAIN_REQUEST = new RegExp(`^${LEAD}(?:${WORK}(?: ${EVERYTHING})?(?: now)?)?$`);
/** "work them oldest first", "in order from the oldest to the newest" */
const OLDEST_IN_ORDER = new RegExp(
  `^${LEAD}(?:${WORK} )?(?:${EVERYTHING} )?(?:sort(?:ed)? )?(?:in (?:the )?order )?` +
    `(?:(?:from|with|at|in|by) )?(?:the )?oldest${ITEM} ` +
    `(?:first|(?:to|through) ${NEWEST})(?: order)?$`,
);
/** "start with the oldest", "work on them starting from the oldest and work to the newest" */
const START_AT_OLDEST = new RegExp(
  `^${LEAD}(?:${WORK} (?:${EVERYTHING} )?)?(?:start|begin)(?:n?ing)?(?: work(?:ing)?)?` +
    `(?: (?:on|through))?(?: ${EVERYTHING})? (?:from|with|at) ${last("oldest")}` +
    `(?: and (?:work|go)(?: your way)?(?: up)? to ${NEWEST})?$`,
);
const isOldestFirst = (text: string) => OLDEST_IN_ORDER.test(text) || START_AT_OLDEST.test(text);

const POLITE =
  /\b(?:please|kindly|(?:and\s+)?thanks|let's|go\s+ahead\s+and|you\s+can|thank\s+you|can\s+you|could\s+you|would\s+you|i(?:'d|\s+would)\s+like\s+you\s+to|i\s+want\s+you\s+to)\b/g;

const CANCELLED =
  /\b(?:cancel(?:l?ed|l?ing)?|abort|stop|pause|never\s*mind|hold\s+off|scratch\s+that|forget\s+(?:it|this|that)|(?:do\s+not|don'?t)\s+(?:start|do|run|work|continue))\b/i;

const OTHER_SESSION = "(?:(?:the|my|our|an?) )?(?:other|another|separate|different|second) " +
  "(?:(?:codex|claude|claude code|astra|opus|agy|antigravity) )?" +
  "(?:session|terminal|window|tab|agent|conversation|chat)";
/** What the other session works on. No word here can give an instruction or limit the run. */
const TOPIC =
  "(?: (?:this|that|the|it|a|an|my|your|our|for|of|in|with|about|stupid|silly|annoying|" +
  "exact|strict|requirements?|rules?|phrasing|wording|words?|format|commands?|parser|parsing|" +
  "skill|director|message|text|prompt|problem|bug|code|something|else))+";
const ACTIVITY =
  "(?:(?:fixing|working on|changing|updating|correcting|improving|repairing|testing|" +
  `handling|reviewing|writing|building)${TOPIC}(?: to get you to work (?:them|these|it))?)`;
const STATE = "(?:open|running|busy|active|working)";
const STILL = "(?:(?:still|already|currently) )?";
/** A remark that another session exists or is busy, as in Josh's request in Appendix A (D-41). */
const REMARK = new RegExp(
  "^(?:(?:because|since|while|as|and|so|fyi|note(?: that)?) )*(?:" +
    `(?:(?:i|we)(?: have|'ve)(?: got)?|there(?: is|'s)) ${OTHER_SESSION}` +
    `(?: ${STILL}(?:${ACTIVITY}|${STATE}))?|` +
    `${OTHER_SESSION}(?: is|'s) ${STILL}(?:${ACTIVITY}|${STATE})|` +
    `(?:i'm|i am|we're|we are) ${STILL}${ACTIVITY} in ${OTHER_SESSION})$`,
);

type Part = "oldest" | "newest" | "nothing" | null;

/** What one part of the request says, when the whole of it is a known form. */
function classify(text: string): Part {
  const words = text.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ").trim();
  if (REMARK.test(words)) return "nothing";
  // A comma or a line break before one of these starts a limit: "oldest to newest, one".
  if (/,\s*(?:open|ones?|prs?|pull)\b|\n\s*ones?\b/i.test(text)) return null;
  const plain = words.replace(POLITE, " ").replace(/^-|-$|(?<=\w)-(?=\w)/g, " ")
    .replace(/[\s,]+/g, " ").trim()
    .replace(/\bearliest\b/g, "oldest").replace(/\b(?:latest|most recent)\b/g, "newest");
  if (PLAIN_REQUEST.test(plain)) return "nothing";
  if (isOldestFirst(plain)) return "oldest";
  const reversed = plain.replace(
    /\b(?:oldest|newest)\b/g,
    (word) => word === "oldest" ? "newest" : "oldest",
  );
  return isOldestFirst(reversed) ? "newest" : null;
}

/** Read everything after the repository. Dashes, line breaks and punctuation only separate parts. */
function readOrder(rest: string, repository: string): "oldest-first" | undefined {
  if (CANCELLED.test(rest.replaceAll("’", "'"))) refuse("The request also says to stop or cancel");
  if (/https?:|www\.|github\.com/i.test(rest)) refuse("The request names a second link");
  const other = mentionedRepositories(rest).find((name) => name !== repository);
  if (other) refuse(`The request names ${other} as well as ${repository}`);
  const parts: { text: string; read: Part }[] = [];
  for (const sentence of rest.split(/\s-\s|-{2,}|[–—]+|[.;:!?]+(?=\s|$)|[()]/)) {
    const read = classify(sentence);
    if (read) parts.push({ text: sentence, read });
    else {
      for (const text of sentence.split(/[,\n]+|\b(?=(?:because|since|while)\b)/i)) {
        parts.push({ text, read: classify(text) });
      }
    }
  }
  const asked = (order: Part) => parts.some((part) => part.read === order);
  const unknown = parts.find((part) => !part.read)?.text.trim().replace(/\s+/g, " ");
  if (
    (asked("oldest") && asked("newest")) ||
    /\b(?:newest|latest|most recent)\b.*\b(?:oldest|earliest)\b/i.test(unknown ?? "")
  ) refuse("The request gives two conflicting orders");
  if (asked("newest")) {
    refuse("Director can work the oldest pull request first, but not the newest first");
  }
  if (unknown) refuse(`Director cannot apply "${unknown}" to this run`);
  return asked("oldest") ? "oldest-first" : undefined;
}

/** Read the repository and order from Josh's exact words, or refuse the part that is unclear. */
export function parsePullRequestInvocation(args: string): PullRequestInvocation {
  if (quotesDirectorCommand(args)) refuse("The request quotes another Director command");
  const { repository, rest } = readTarget(args);
  const order = readOrder(rest, repository);
  return { repository, ...(order ? { order } : {}) };
}

/** The scope `start-prs` saves. Josh's own request decides it; the command only has to agree. */
export function pullRequestScopeFor(
  repository: string,
  goal: string,
  args: string,
): Extract<RunScope, { kind: "prs" }> {
  const parsed = parsePullRequestInvocation(args);
  if (parsed.repository.toLowerCase() !== repository.toLowerCase()) {
    refuse(`The request names ${parsed.repository} but the command names ${repository}`);
  }
  return { kind: "prs", goal, ...parsed };
}

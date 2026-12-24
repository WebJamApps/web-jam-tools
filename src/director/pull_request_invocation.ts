/**
 * Requests to work a repository's pull requests ("Working a repository's pull requests" and
 * "Starting with the oldest pull request" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Josh names the repository or its pull request list in his own words. Every part of the request is
 * read. A part that is neither the order nor a remark about another session is refused by name: a
 * restriction that Director dropped would work, rebase and publish more than Josh asked for.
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
const OPENING =
  /^(?:(?:please|can\s+you|could\s+you|would\s+you)[\s,]+)*(?:(?:work\s+(?:on|through)|go\s+through|work|run|start|coordinate)\s+)?(?:(?:the|all|every|open|an?|that|my|our)\s+)*/i;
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

/** True when the request concerns pull requests, readable or not, so no other mode may use it. */
export function concernsPullRequests(args: string): boolean {
  if (/\/pulls(?![\w-])/i.test(args)) return true;
  const body = args.trim().replace(OPENING, "");
  if (/^epic\b/i.test(body)) return false;
  return /^prs\b/i.test(body) || /\/pull\/\d/i.test(args) ||
    (!/\bepic\b/i.test(args) && /\b(?:prs?|pull[\s-]+requests?)\b/i.test(args) &&
      mentionedRepositories(args).length > 0);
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
  const body = args.trim().replace(OPENING, "");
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

const OLDEST_FIRST =
  /\boldest(?:\s+(?:ones?|prs?|pull\s+requests?))?\s+(?:first\b|(?:to|through|then)\s+(?:the\s+)?newest\b)|\b(?:start|begin)(?:n?ing)?\s+(?:with|from|at)\s+(?:the\s+)?oldest\b(?!.*\bnewest\b)/i;

/** Which orders `text` asks for. */
function orders(text: string): { oldest: boolean; newest: boolean } {
  const plain = text.replace(/\bearliest\b/gi, "oldest")
    .replace(/\b(?:latest|most\s+recent)\b/gi, "newest");
  const reversed = plain.replace(
    /\b(?:oldest|newest)\b/gi,
    (word) => word.toLowerCase() === "oldest" ? "newest" : "oldest",
  );
  return { oldest: OLDEST_FIRST.test(plain), newest: OLDEST_FIRST.test(reversed) };
}

/** Words that can accompany an order without restricting or adding work. */
const ORDER_WORDS = new Set(
  ("start starting begin beginning work working go going run running handle handling take do " +
    "through on with from at in order the all of open them these those it and then so to one " +
    "ones pr prs pull request requests first oldest earliest newest latest most recent sorted")
    .split(" "),
);
const PLAIN_REQUEST =
  /^(?:(?:and|then|so)\s+)*(?:(?:start|begin|go|work|run|handle)(?:\s+(?:on|through))?(?:\s+(?:all|of|them|these|those|it|now))*)?$/;
const POLITE =
  /\b(?:please|kindly|thanks|thank\s+you|can\s+you|could\s+you|would\s+you|i(?:'d|\s+would)\s+like\s+you\s+to|i\s+want\s+you\s+to)\b/g;

const CANCELLED =
  /\b(?:cancel(?:l?ed|l?ing)?|abort|stop|pause|never\s*mind|hold\s+off|scratch\s+that|forget\s+(?:it|this|that)|(?:do\s+not|don'?t)\s+(?:start|do|run|work|continue))\b/i;

const OTHER_SESSION =
  /\b(?:other|another|separate|different|second)\s+(?:\w+\s+)?(?:session|terminal|window|tab|agent|conversation|chat)s?\b/;
const REMARK_START =
  /^(?:(?:because|since|while|and|so|fyi|note)\s+)*(?:i|i'm|i've|we|we're|we've|my|our|the|an|another|this|that|there|it)\b/;
/** Anything here could restrict, extend or redirect the run, so the remark needs clarification. */
const REMARK_CHANGES_WORK = new RegExp(
  '[#$/"“”`\\d]|\\b(?:only|except|skip|ignore|exclude|include|without|not|no|never|unless|until|' +
    "after|before|wait|also|too|plus|instead|but|rather|rest|others|some|half|part|ones?|first|" +
    "last|oldest|earliest|newest|latest|want|need|needs|like|prefer|should|must|let|lets|prs?|" +
    "pull\\s+requests?|drafts?|issues?|epics?|branch(?:es)?|labels?|authors?|approve|merge|close|" +
    "delete|reopen)\\b|n't\\b|\\blet's\\b|" +
    "(?:,|\\b(?:and|then|so))\\s+(?:work|fix|review|start|do|run|use|make|have|take|give|tell|" +
    "ask|leave|keep|hold|drop|push|rebase|update)\\b",
);

type Part = "order" | "nothing" | null;

function classify(text: string): Part {
  const words = text.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ");
  const remark = words.trim();
  const plain = words.replace(POLITE, " ").replace(/[,-]/g, " ").replace(/\s+/g, " ").trim();
  if (PLAIN_REQUEST.test(plain)) return "nothing";
  if (orders(plain).oldest && plain.split(" ").every((word) => ORDER_WORDS.has(word))) {
    return "order";
  }
  return OTHER_SESSION.test(remark) && REMARK_START.test(remark) &&
      !REMARK_CHANGES_WORK.test(remark)
    ? "nothing"
    : null;
}

/** Read everything after the repository. Dashes, line breaks and punctuation only separate parts. */
function readOrder(rest: string, repository: string): "oldest-first" | undefined {
  if (CANCELLED.test(rest.replaceAll("’", "'"))) refuse("The request also says to stop or cancel");
  if (/https?:|www\.|github\.com/i.test(rest)) refuse("The request names a second link");
  const other = mentionedRepositories(rest).find((name) => name !== repository);
  if (other) refuse(`The request names ${other} as well as ${repository}`);
  const flat = rest.replace(/\s+/g, " ").replace(/(\w)-(?=\w)/g, "$1 ");
  const asked = orders(flat);
  if (asked.newest) {
    refuse(
      asked.oldest
        ? "The request gives two conflicting orders"
        : "Director can work the oldest pull request first, but not the newest first",
    );
  }
  let order: "oldest-first" | undefined;
  for (const sentence of rest.split(/\s-\s|-{2,}|[–—]+|[.;:!?]+(?=\s|$)|[()]/)) {
    const whole = classify(sentence);
    const parts = whole ? [sentence] : sentence.split(/[,\n]+|\b(?=(?:because|since|while)\b)/i);
    for (const part of parts) {
      const read = whole ?? classify(part);
      if (!read) {
        refuse(`Director cannot apply "${part.trim().replace(/\s+/g, " ")}" to this run`);
      }
      if (read === "order") order = "oldest-first";
    }
  }
  return order;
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

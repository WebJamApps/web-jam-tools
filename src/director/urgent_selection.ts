/**
 * Filtered Urgent queues ("Choosing the Urgent queue" in
 * `~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * A GitHub issue-list link narrows the Urgent queue to one exact label. Anything this parser cannot
 * read exactly is refused, never dropped: a discarded filter would widen the queue to the whole
 * repository. The label selects issues only; a separate human instruction such as "use only Terra"
 * restricts workers, and the two are read from different parts of the request.
 */
import type { ApprovalRef, RunScope } from "./record.ts";
import type { DiscoveryScope } from "./discovery.ts";

export interface UrgentSelection {
  /** The canonical, credential-free list link rebuilt from the decoded selection. */
  url: string;
  /** The decoded qualifiers in canonical order. */
  query: string;
  /** The single exact label that selects starting issues. */
  label?: string;
}

export type UrgentInvocation =
  | { kind: "none" }
  | {
    kind: "selected";
    repository: string;
    selection: UrgentSelection;
    workerRestriction?: string[];
  };

/** A request this module refuses; the message says which part needs clarification. */
export class SelectionRefusal extends Error {}

/** Labels a human can name when restricting workers. `modelIdentity` agrees with this list. */
export const WORKER_LABELS = [
  "Haiku",
  "Sonnet",
  "Opus",
  "Fable",
  "Luna",
  "Terra",
  "Sol",
  "Astra",
  "Helium",
  "Hydrogen",
  "Neon",
  "Carbon",
] as const;

const LIST_URL = /https?:\/\/(?:www\.)?github\.com\/[^\s/]+\/[^\s/]+\/issues\/?(?=[?#\s]|$)/gi;
const REPOSITORY_PART = /^[A-Za-z0-9_.-]+$/;

function refuse(reason: string): never {
  throw new SelectionRefusal(`${reason}. Clarify the Urgent queue; nothing was selected.`);
}

/** True when the request carries any GitHub issue-list link, supported or not. */
export function mentionsIssueListLink(args: string): boolean {
  return new RegExp(LIST_URL.source, "i").test(args);
}

function tokens(query: string): string[] {
  if ((query.match(/"/g) ?? []).length % 2) refuse("The query has an unbalanced quotation mark");
  return query.match(/(?:[^\s"]|"[^"]*")+/g) ?? [];
}

/** Decode and validate the one `q` query of a single repository's GitHub issues link. */
export function parseIssueListLink(
  link: string,
): { repository: string; selection: UrgentSelection } {
  if (/%(?![0-9a-f]{2})/i.test(link)) refuse("The link has malformed percent encoding");
  try {
    decodeURIComponent(link.replaceAll("+", " "));
  } catch {
    refuse("The link has malformed encoding");
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return refuse("The GitHub issue list link is malformed");
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" || (host !== "github.com" && host !== "www.github.com") ||
    url.username || url.password || url.port || url.hash
  ) refuse("The link must be a plain https://github.com issue list link");
  const path = /^\/([^/]+)\/([^/]+)\/issues\/?$/.exec(url.pathname);
  if (!path || !REPOSITORY_PART.test(path[1]) || !REPOSITORY_PART.test(path[2])) {
    return refuse("The link must name one repository's issue list");
  }
  if (path[1].toLowerCase() !== "webjamapps" || path[2] === "." || path[2] === "..") {
    return refuse("The link must name a WebJamApps repository");
  }
  const keys = [...url.searchParams.keys()];
  if (keys.length !== 1 || keys[0] !== "q") {
    return refuse("The link must carry exactly one q query and no other parameter");
  }
  const query = url.searchParams.get("q") ?? "";
  if (!query.trim()) return refuse("The link has an empty query");
  if ([...query].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) {
    return refuse("The query contains control characters");
  }
  const seen = new Map<string, string>();
  for (const term of tokens(query)) {
    const match = /^(-?[A-Za-z][A-Za-z0-9._]*):(.+)$/.exec(term);
    if (!match) return refuse("A query term is unsupported");
    const key = match[1].toLowerCase();
    if (!["is", "state", "field.priority", "label"].includes(key)) {
      return refuse("A query qualifier is unsupported");
    }
    if (seen.has(key)) return refuse(`The query repeats or contradicts ${key}`);
    let value = match[2];
    if (value.startsWith('"')) {
      if (!value.endsWith('"') || value.length < 3 || value.slice(1, -1).includes('"')) {
        return refuse("The label value is malformed");
      }
      value = value.slice(1, -1);
    } else if (value.includes('"')) return refuse("The query value is malformed");
    if (key === "label") {
      if (!value.trim() || value !== value.trim() || /[,*]/.test(value) || value.startsWith("-")) {
        return refuse("The query must name at most one positive, exact label");
      }
    } else if (key === "is" && value.toLowerCase() !== "issue") {
      return refuse("The is qualifier is unsupported");
    } else if (key === "state" && value.toLowerCase() !== "open") {
      return refuse("The state qualifier is unsupported");
    } else if (key === "field.priority" && value.toLowerCase() !== "urgent") {
      return refuse("The priority qualifier is unsupported");
    }
    seen.set(key, value);
  }
  for (
    const [key, shown] of [["is", "is:issue"], ["state", "state:open"], [
      "field.priority",
      "field.priority:Urgent",
    ]] as const
  ) {
    if (!seen.has(key)) return refuse(`The query must include ${shown}`);
  }
  const label = seen.get("label");
  const canonical = [
    "is:issue",
    "state:open",
    "field.priority:Urgent",
    ...(label === undefined ? [] : [/\s/.test(label) ? `label:"${label}"` : `label:${label}`]),
  ].join(" ");
  const repository = `${path[1]}/${path[2]}`;
  return {
    repository,
    selection: {
      url: `https://github.com/${repository}/issues?q=${encodeURIComponent(canonical)}`,
      query: canonical,
      ...(label === undefined ? {} : { label }),
    },
  };
}

const GLUE = new Set([
  "and",
  "or",
  "the",
  "a",
  "worker",
  "workers",
  "model",
  "models",
  "label",
  "labeled",
  "labelled",
  "agent",
  "agents",
  "&",
]);
const NEGATION = /\b(?:not|never|don'?t|dont|except|without|avoid|no)\b/;
const NAMES = new Map<string, string>(WORKER_LABELS.map((name) => [name.toLowerCase(), name]));

function consume(list: string): string[] {
  const found: string[] = [];
  const names = list.split(
    /\b(?:to\s+(?:work|implement|handle)|for\s+(?:the\s+)?(?:work|implementation|issues|prerequisites))\b/,
  )[0];
  if (/^(?:and|or)\b|(?:\b(?:and|or)|[,/&])\s*$/.test(names.trim())) {
    refuse("The worker restriction is incomplete");
  }
  for (const word of names.split(/[\s,/]+/).filter(Boolean)) {
    const name = NAMES.get(word);
    if (name) found.push(name);
    else if (!GLUE.has(word)) {
      refuse("The worker restriction contains an unknown model or is ambiguous");
    }
  }
  return found;
}

/**
 * Read a separate worker restriction such as "use only Terra" from the instructions that follow
 * the link. The link's own `label:` qualifier is never passed here. A restriction that is named
 * but cannot be read exactly is refused rather than ignored.
 */
export function parseWorkerRestriction(text: string): string[] | undefined {
  let restriction: string[] | undefined;
  for (const raw of text.toLowerCase().split(/[.;!?\n]+/)) {
    const sentence = raw.trim();
    if (!/\bonly\b|\brestrict|\blimit/.test(sentence)) continue;
    const named = (sentence.match(/[a-z0-9]+/g) ?? []).some((word) => NAMES.has(word));
    const phrase =
      /\b(?:use\s+only|only\s+use|restrict(?:ed)?\s+(?:\w+\s+){0,2}?to|limit(?:ed)?\s+(?:\w+\s+){0,2}?to)\s+(.*)$/
        .exec(sentence) ?? /^only\s+(.*)$/.exec(sentence);
    const trailing = /(?:\buse\s+|^)(.*?)\s+only\b/.exec(sentence);
    const before = phrase ? sentence.slice(0, phrase.index) : "";
    const list = phrase?.[1] ?? trailing?.[1];
    if (!named && !phrase) continue;
    const names = list ? consume(list) : [];
    if (
      !names.length || NEGATION.test(before) ||
      NEGATION.test(sentence.slice(0, trailing?.index ?? 0))
    ) {
      return refuse(
        "The worker restriction is ambiguous; name the exact models",
      );
    }
    const next = WORKER_LABELS.filter((name) => names.includes(name));
    if (restriction && restriction.join() !== next.join()) {
      return refuse("The worker restrictions contradict each other");
    }
    restriction = [...next];
  }
  return restriction;
}

/** Read the filtered Urgent request from the human's exact invocation text. */
export function parseUrgentInvocation(args: string): UrgentInvocation {
  const text = args.trim();
  const links = text.match(new RegExp(LIST_URL.source + "[^\\s]*", "gi")) ?? [];
  if (!links.length) return { kind: "none" };
  if (links.length > 1) return refuse("Name one GitHub issue list link");
  const rest = text.replace(
    /^(?:(?:work on|work|run|start|coordinate)\s+)?(?:(?:the|an?|that)\s+)?/i,
    "",
  );
  const split = /^<?(\S+?)>?(?:\s+([\s\S]*))?$/.exec(rest);
  const first = split?.[1];
  if (!split || !first || first !== links[0]) {
    return refuse("Put the GitHub issue list link first, then any worker instructions");
  }
  if (/[.,;:!?)\]]$/.test(first)) refuse("The link ends in ambiguous punctuation");
  const { repository, selection } = parseIssueListLink(first);
  if (/\b[a-z][a-z0-9._-]*\s*:/i.test(split[2] ?? "")) {
    refuse("A separate qualifier or link is ambiguous");
  }
  const workerRestriction = parseWorkerRestriction(split[2] ?? "");
  return {
    kind: "selected",
    repository,
    selection,
    ...(workerRestriction ? { workerRestriction } : {}),
  };
}

export function sameSelection(a: UrgentSelection | undefined, b: UrgentSelection | undefined) {
  if (!a || !b) return !a && !b;
  return a.query.toLowerCase() === b.query.toLowerCase() &&
    (a.label ?? "").toLowerCase() === (b.label ?? "").toLowerCase();
}

export function sameRestriction(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
) {
  return [...(a ?? [])].map((name) => name.toLowerCase()).sort().join() ===
    [...(b ?? [])].map((name) => name.toLowerCase()).sort().join();
}

/** Priority, label and repository are checked together on the same freshly read issue. */
export function matchesSelection(
  issue: { priority: string | null; labels: readonly string[] },
  selection: { label?: string } | undefined,
): boolean {
  if (issue.priority !== "Urgent") return false;
  const label = selection?.label?.toLowerCase();
  return label === undefined || issue.labels.some((name) => name.toLowerCase() === label);
}

/** The one place a saved run scope becomes the scope that discovery reads. */
export function discoveryScopeFor(
  scope: Exclude<RunScope, { kind: "prs" }>,
  approvals: readonly ApprovalRef[] = [],
): DiscoveryScope {
  if (scope.kind === "epic") {
    return { kind: "epic", ref: { repo: scope.repository, number: scope.epic } };
  }
  return {
    kind: "urgent",
    repo: scope.repository,
    ...(scope.kind === "urgent" && scope.selection?.label !== undefined
      ? { label: scope.selection.label }
      : {}),
    ...(scope.selection?.label !== undefined
      ? {
        expandedEpics: approvals.filter((item) =>
          item.action === "expand-urgent-epic" && item.scope === "run" && !item.consumedAt
        ).map((item) => item.target.toLowerCase()),
      }
      : {}),
  };
}

/** True when an exact label narrows the starting issues, so tracked work may leave the queue. */
export function labelFiltered(scope: RunScope): boolean {
  return scope.kind === "urgent" && scope.selection?.label !== undefined;
}

/**
 * Started work stays tracked after a label change takes it out of a filtered queue. It still
 * occupies a place but is no longer part of the selected plan, so planning never sees it.
 */
export function splitTrackedWork(
  scope: RunScope,
  snapshot: { issues: ReadonlyArray<{ ref: { repo: string; number: number } }> },
  active: readonly string[],
): { inside: string[]; outside: string[] } {
  if (!labelFiltered(scope)) return { inside: [...active], outside: [] };
  const known = new Set(
    snapshot.issues.map((issue) => `${issue.ref.repo}#${issue.ref.number}`.toLowerCase()),
  );
  return {
    inside: active.filter((key) => known.has(key.toLowerCase())),
    outside: active.filter((key) => !known.has(key.toLowerCase())),
  };
}

/** A filtered run's separate worker restriction; a run without one permits every worker. */
export function workerRestriction(scope: RunScope): readonly string[] | undefined {
  return scope.kind === "urgent" && scope.workerRestriction?.length
    ? scope.workerRestriction
    : undefined;
}

export function restrictionAllows(scope: RunScope, label: string | undefined): boolean {
  const restriction = workerRestriction(scope);
  return !restriction ||
    (!!label && restriction.some((name) => name.toLowerCase() === label.toLowerCase()));
}

/**
 * The scope `start-urgent` saves. The human's own invocation decides it: a link in the request
 * can only select, never be dropped, and the repository argument must agree with it.
 */
export function urgentScopeFor(
  repository: string,
  goal: string,
  args: string,
): Extract<RunScope, { kind: "urgent" }> {
  const parsed = parseUrgentInvocation(args);
  if (parsed.kind === "none") return { kind: "urgent", repository, goal };
  if (parsed.repository.toLowerCase() !== repository.toLowerCase()) {
    return refuse(
      `The link names ${parsed.repository} but the command names ${repository}`,
    );
  }
  return {
    kind: "urgent",
    repository: parsed.repository,
    goal,
    selection: parsed.selection,
    ...(parsed.workerRestriction ? { workerRestriction: parsed.workerRestriction } : {}),
  };
}

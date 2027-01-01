/**
 * Read a reply that picks none of a question's choices
 * (`skills/director/design.md#when-no-listed-choice-fits`).
 *
 * The coordinator judges what Josh's words mean. Which messages are his, when he sent them and
 * which question they can settle are checked here.
 */
import {
  type ConversationMessage,
  type HumanMessage,
  type readConversation,
  skillCallIn,
} from "./human_messages.ts";
import { DirectorRefusal } from "./identity.ts";
import { invocationDigest } from "./invocation.ts";
import { plainQuestion } from "./question_reply.ts";
import { choices, repeatsQuestion, showsNames } from "./question_wording.ts";
import { WORKER_LABELS } from "./urgent_selection.ts";
import {
  clarifying,
  type CoordinatorRecord,
  type PendingQuestion,
  questionHold,
  repliedElsewhere,
  type ReplyRef,
  type RunRecord,
  unclearUntil,
} from "./record.ts";

/** One message from Josh, with the questions he was shown just before he sent it. */
interface JoshMessage {
  /** Names the session as well, because two sessions can number their messages alike. */
  ref: string;
  timestamp: string;
  text: string;
  /** The questions shown since his previous message in that session. */
  asked: string[];
  /** He started or resumed work with it, so it is never a reply. */
  command?: true;
  /** Another question that it already settled, in any run. */
  settled?: string;
  /** Other questions that it already left unclear. */
  unclear?: string[];
  /** The end of what he was shown last, for a message sent since the question was asked. */
  shown?: string;
}

export interface ReplyEvidence {
  runId: string;
  question: PendingQuestion;
  holds: string;
  /** Every unanswered question in an unfinished run, for judging which one his words fit. */
  open: {
    id: string;
    runId: string;
    text: string;
    /** The pull request or issue that it is about, when it names one. */
    target?: string;
    /** He has already had the one follow-up about it. */
    clarified?: true;
  }[];
  /** Everything Josh sent to this run's coordinators, oldest first. */
  messages: JoshMessage[];
  /** Sessions that may hold his reply but cannot be read, or whose time with the run is unknown. */
  unreadable: string[];
  /** When the last of those lost the run. Absent when that is unknown. */
  unreadableUntil?: string;
  /** Every follow-up about this question, including one saved under another question. */
  clarifications: Pick<PendingQuestion, "followUp" | "missing">[];
  /** He was asked to clear this up, so only a message sent after this time can settle it. */
  unclearUntil?: string;
  digest: string;
}

/** A question or a choice that asks for a force push. A mention of one in passing is not enough. */
const ASKS_FORCE_PUSH = /^[\s\d.)*_-]*force(?:\s+|-)push|\bforce(?:\s+|-)push[^.?!\n]*\?/im;
const FORCE_PUSH_REPLY =
  /^\s*(?:(?:yes|please|could you|can you|go ahead and)[,:]?\s+)*force(?:\s+|-)push\s/i;

const refOf = ({ tool, sessionId, messageId }: Omit<ReplyRef, "timestamp">) =>
  `${tool}/${sessionId}/${messageId}`;

/** What one question is about, such as `pr:owner/repo#1`, or an issue without the `pr:`. */
const targetOf = ({ pullRequest, assignment }: PendingQuestion): string | undefined =>
  pullRequest
    ? `pr:${pullRequest.repository}#${pullRequest.number}`.toLowerCase()
    : assignment?.toLowerCase();

/**
 * Pull requests and issues that a text names, with any more numbers listed after one. A link counts
 * whole, from any label or scheme in front of it to the page or comment at its end.
 */
const NAMED =
  /(?:\b(?:PR|pull request|issue)\s+)?(?:<|\[[^[\]\n]{0,300}\]\()?(?:https?:\/\/)?(?:www\.)?github\.com\/(?<url>[\w.-]+\/[\w.-]+)\/(?<path>pull|issues)\/(?<a>\d+)(?:\/[\w/-]+)?(?:\?[\w=&%-]+)?(?:#[\w-]+)?[>)]?|(?:\b(?<kind>PRs?|pull requests?|issues?)\s*(?:numbers?\s*)?#?|(?<![\w.-])#)(?<c>\d+)(?<more>(?:\s*(?:,|and|or|&|to|through|-)+\s*#?\d+)*)|(?<repo>\w[\w.-]*(?:\/[\w.-]+)?)#(?<b>\d+)/gi;

interface Mention {
  numbers: number[];
  repo?: string;
  kind?: "pr" | "issue";
  /** The words rule it out, as in "not PR 1". */
  excluded: boolean;
  /** It only compares or sets a time, as in "same as PR 1" or "once PR 1 is merged". */
  aside: boolean;
  /** Neither of those, and not part of a condition or a report such as "PR 1 is merged". */
  direct: boolean;
  /** It is certainly no order of his: a report, or only part of a condition. */
  background: boolean;
  /** What the words just before it tell Director to do with it, even when the rest is unclear. */
  order?: "hold" | "work";
}

const WORKERS = WORKER_LABELS.join("|");

/** What can stand between one of the words below and the work that it is about. */
const LINK = String.raw`(?:\s+(?:for|on|about|in))?(?:\s+the)?[\s*_"'` + "`(]*$";
const EXCLUDED = new RegExp(
  String.raw`(?:\b(?:not|nor|except|excluding|besides|instead of|(?:other|rather) than)|n['’]t)` +
    LINK,
  "i",
);
// "Look after PR 1" and "I'd like PR 1 to wait" are about that work itself.
const CONDITION = `\\b(?:${
  [
    "once|until|till|before|when|while|if|unless|because|since|provided|assuming|pending|following",
    "as soon as|the moment|depending on|whoever",
    String.raw`same(?: \w+)? as|as (?:with|in|on)`,
    String.raw`(?<!\blook(?:s|ing)? )after|(?<!(?:\bwould|\bi|\bwe|['’]d) )like`,
  ].join("|")
})\\b`;
/** As in "after merging PR 1" or "once you have closed PR 1". */
const COMPLETING = String.raw`(?:\s+(?:(?:you|we|i|they)(?:['’]ve|['’]re| have| are)?\s+)?` +
  String.raw`(?:done with|(?:merg|clos)(?:e|ed|ing)|(?:finish|land)(?:ed|ing)?))?`;
const ASIDE = new RegExp(CONDITION + COMPLETING + LINK, "i");
/** What follows work that is only reported on or ordered. "PR 1 is done by Terra" says what to do. */
const REPORT =
  /^[\s*_"'`(]*(?:(?:is|was|are|were|has|have|had|gets?|got)\s+(?:(?:been|be|already|now|just|finally|almost|still|not|all)\s+)*)?(?:merge[ds]|close[ds]|done|finishe[ds]|land(?:s|ed)|approved|ready|green|pass(?:es|ed|ing)|(?:goes |comes )?first)\b(?!\s+by\b)/i;
/** What ends a list that shares one of the words above, as in "once PR 1 and PR 3 merge". */
const LIST_END = /^\s*(?:(?:merge|close|finish|land|pass)\b|[.,;:!?)]|$)/i;
/** One of his orders, as in "use Terra for", "hold" or "Terra for", up to the work it is about. */
const ORDER = new RegExp(
  String
    .raw`(?<!\b(?:you|we|i|they|he|she|it|to|on)\s+)\b(?:(?<hold>hold|pause|keep|leave|skip|stop)|` +
    String.raw`use|assign|give|send|put|pick|choose|try|go with|(?:have|let)\s+(?:${WORKERS})|` +
    String.raw`(?:${WORKERS})(?=\s+(?:for|on)(?:\s+the)?[\s*_"'(]*$))\b`,
  "gi",
);
const ANY_ORDER = `(?:${ORDER.source.replace("?<hold>", "?:")})`;
/** A polite opening that sets no condition, as in "if possible" or "when you can, use Terra". */
const COURTESY = new RegExp(
  String.raw`\b(?:if (?:(?:it|that)(?:['’]?s| is) )?(?:at all )?possible|` +
    String
      .raw`(?:(?:if|when|whenever|once|as soon as) you (?:can|could)|if so|when ready|if (?:needed|necessary))` +
    String.raw`(?=\s*(?:$|and\b|but\b|(?:then |please )*${ANY_ORDER}))|` +
    String
      .raw`(?:if|when|whenever|once|as soon as) you (?:(?:get|have) (?:a|the) (?:chance|moment|minute|second)|have time)|` +
    String
      .raw`if you (?:don['’]?t|do not) mind|if (?:that|it)(?:['’]?s| is) (?:ok|okay|fine|all right)|` +
    String
      .raw`while you(?:['’]?re| are) at it|(?:like|as) i (?:said|asked)(?: before| earlier)?)(?!\w)`,
  "gi",
);
/** A condition that is complete before the order after it, as in "if Luna is busy". */
const COMPLETE =
  /(?:\b(?:is|are|was|were)\s+(?:(?:not|still|too|already|now|all|finally|been)\s+)*\w+(?:\s+of\s+\w+)?|_\s+(?:merges|closes|lands|passes))\s+(?:(?:then|please)\s+)*$/i;
/** Another order or model after a condition, as in "since Luna quit run Terra on PR 1". */
const MORE_THAN_CONDITION = new RegExp(
  String.raw`\b(?:and|but|then)\b|\w\W.*\b(?:${WORKERS})\b`,
  "i",
);
/** What follows a condition that ends with the work it is about. */
const CONDITION_END = new RegExp(String.raw`^[\s*_"')]*(?:$|[.,;:!?]|${ANY_ORDER})`, "i");

/** His words with every mention blanked out, so that nothing inside a link is read as a word. */
const masked = (text: string): string => text.replace(NAMED, (all) => "_".repeat(all.length));

/** How his words lead up to a mention, and whether they give an order about it. */
function leadUp(before: string, after: string): Pick<Mention, "order" | "direct" | "background"> {
  const clause = masked(before).split(/[.,;:!?()\n–—]/).at(-1)!;
  const condition = [...clause.matchAll(new RegExp(CONDITION, "gi"))].at(-1);
  const since = clause.slice(condition ? condition.index + condition[0].length : 0);
  const orders = [...since.matchAll(ORDER)], last = orders.at(-1), report = REPORT.test(after);
  // "If Luna is busy use Terra for PR 1" is an order. "If the others use Terra for PR 1" is not.
  const ordered = !!last && COMPLETE.test(since.slice(0, orders[0].index));
  return {
    direct: !report && (!condition || ordered),
    background: !last && (report ||
      !!condition && !MORE_THAN_CONDITION.test(since) && CONDITION_END.test(after)),
    ...(last ? { order: last.groups!.hold ? "hold" as const : "work" as const } : {}),
  };
}

/** The work that he was just shown, without its number. */
const SHOWN_WORK = /\bthis (?:PR|pull request|issue|one)\b|(?<=\w )here\b(?!['’])/gi;

function mentions(text: string): Mention[] {
  const found: Mention[] = [];
  let end = 0;
  for (const match of text.matchAll(NAMED)) {
    const { url, path, a, repo, b, kind, c, more } = match.groups!;
    const word = (path ?? kind)?.toLowerCase();
    const before = text.slice(0, match.index), after = text.slice(match.index + match[0].length);
    const joined = /^,?\s*(?:and|or|nor|&)\s*$/i.test(before.slice(end).trim());
    const earlier = joined ? found.at(-1) : undefined;
    const shared = REPORT.test(after) || LIST_END.test(after) ? earlier : undefined;
    const words = before.replace(COURTESY, " "), lead = leadUp(words, after);
    const excluded = EXCLUDED.test(words) || !!shared?.excluded;
    const aside = !excluded && (ASIDE.test(words) || !!shared?.aside);
    found.push({
      numbers: [a ?? b ?? c, ...more?.match(/\d+/g) ?? []].map(Number),
      ...(url || repo ? { repo: (url ?? repo).toLowerCase() } : {}),
      ...(word ? { kind: word.startsWith("issue") ? "issue" as const : "pr" as const } : {}),
      excluded,
      aside,
      ...lead,
      direct: lead.direct && !excluded && !aside && !earlier?.aside,
    });
    end = match.index + match[0].length;
  }
  return found;
}

/** Whether his words point at the work that he was just shown, such as "this PR". */
const pointsAtShown = (text: string): boolean =>
  [...masked(text).matchAll(SHOWN_WORK)].some(({ index }) => {
    const before = text.slice(0, index);
    return !EXCLUDED.test(before) && !ASIDE.test(before);
  });

type Work = Pick<Mention, "numbers" | "repo" | "kind">;

/** Whether a mention names exactly this target. */
function names({ numbers, repo, kind }: Work, target: string): boolean {
  const [name, number] = target.replace(/^pr:/, "").split("#");
  return numbers.every((item) => item === Number(number)) &&
    (!repo || repo === name || repo === name.split("/")[1]) &&
    (!kind || (kind === "pr") === target.startsWith("pr:"));
}

/** Whether a mention includes this target. Pull requests and issues share their numbers. */
const about = ({ numbers, repo }: Work, target: string): boolean =>
  numbers.some((number) => names({ numbers: [number], repo }, target));

/** One labeled choice, as in "option 2". A list of numbers after the label can name other work. */
const OPTION =
  /\b(?:option|choice)\s*(?:number\s*)?#?(\d+)\b(?!(?:\s*(?:,|and|or|&|to|through|-))+\s*#?\d)/gi;

/** His words without the labeled choices that the question lists, which are no other target. */
function withoutChoices(text: string, question: string): string {
  const listed = [...question.matchAll(/^\s*(\d+)[.)]\s/gm)].map(([, number]) => number);
  return text.replace(OPTION, (label, number) => listed.includes(number) ? "" : label);
}

/**
 * Whether his words name other work and not this question's own, so that they never settle it, even
 * when it was the last question he was shown. Work that the question itself brings up is no other.
 */
function namesOtherWork({ text, asked: shown }: JoshMessage, evidence: ReplyEvidence): boolean {
  const { question, open } = evidence;
  const own = [targetOf(question), question.assignment?.toLowerCase()].filter((target) =>
    target !== undefined
  );
  // Beside "this PR", a mention that is only background is no other work. An unclear one still is.
  const here = shown.includes(question.id) && pointsAtShown(text);
  const said = mentions(text).filter(({ repo, kind, excluded, aside, background }) =>
    (repo || kind) && !aside && (excluded || !background || !here)
  );
  const asked = (item: Mention) =>
    open.some(({ id, target }) => id !== question.id && !!target && about(item, target));
  const mine = said.filter((item) => !item.excluded && own.some((target) => about(item, target)));
  if (mine.length) {
    // "Use Terra for PR 1 and hold PR 2" has one order for each, so one reading cannot cover it.
    return said.some((item) =>
      !item.excluded && !item.background && asked(item) &&
      mine.some(({ order }) => (order === "hold") !== (item.order === "hold"))
    );
  }
  // A question about the whole run has no work of its own. His words can still be for one other.
  if (!own.length) return said.length > 0 && said.every((item) => !item.excluded && asked(item));
  const [owner, name] = own[0].replace(/^pr:|#.*$/g, "").split("/");
  const broughtUp = mentions(question.text).flatMap(({ repo = name, numbers }) =>
    numbers.map((number) => `${repo.includes("/") ? repo : `${owner}/${repo}`}#${number}`)
  );
  return said.some((item) => {
    if (item.excluded) return own.some((target) => about(item, target));
    if (broughtUp.some((target) => about(item, target))) return false;
    // An issue and its pull request can be the same work, and only the saved question links them.
    const comparable = !item.kind ||
      own.some((target) => target.startsWith("pr:") === (item.kind === "pr"));
    return comparable || asked(item);
  });
}

/**
 * Whether Josh names this question's pull request or issue directly, so that his words fit it even
 * though he was shown another question since. A comparison or a condition is not enough. Anything
 * that could also fit another open question leaves doubt, and work that he rules out does not.
 */
function namesTarget(reply: JoshMessage, { question, open, messages }: ReplyEvidence): boolean {
  const text = withoutChoices(reply.text, question.text);
  const target = targetOf(question), all = mentions(text);
  const said = all.filter(({ excluded, aside }) => !excluded && !aside);
  if (
    !target || pointsAtShown(text) ||
    !said.some(({ repo, kind, direct }) => direct && (repo || kind)) ||
    !said.every((item) => names(item, target)) ||
    all.some((item) => item.excluded && about(item, target))
  ) return false;
  const number = Number(target.split("#")[1]);
  // Numbers on their own, as in "hold 2", can name the other work too.
  const mentioned = [...masked(text).matchAll(/\b\d+\b/g)]
    .filter(({ index }) => {
      const before = text.slice(0, index);
      return !EXCLUDED.test(before) && !ASIDE.test(before);
    }).map(([digits]) => Number(digits));
  const doubt = open.some((other) => {
    if (other.id === question.id) return false;
    if (mentions(other.text).some(({ numbers }) => numbers.includes(number))) return true;
    if (!other.target) return false;
    const also = other.target.split("#")[1];
    return said.every((item) => names(item, other.target!)) ||
      (Number(also) !== number && mentioned.includes(Number(also)));
  });
  return !doubt && messages.slice(0, messages.indexOf(reply))
    .some(({ asked }) => asked.includes(question.id));
}

const refuse = (message: string) => new DirectorRefusal("conflict", message);
const OTHER_WORK =
  "That message names other work; save it only for a question about that, or ask him what he wants here";

/** Refuse the questions that only their own exact reply or a verified reading can settle. */
function requireReadable(question: PendingQuestion): void {
  if (question.allowance) {
    throw refuse(
      `This question is about ${question.allowance} capacity; only a verified reading settles it`,
    );
  }
  if (question.repairPush || ASKS_FORCE_PUSH.test(question.text)) {
    throw refuse("A force push keeps its own exact reply; use answer");
  }
}

const sessionName = (
  { tool = "codex", sessionId }: Pick<CoordinatorRecord, "tool" | "sessionId">,
) => `${tool} ${sessionId}`;

/** One coordinator's time with the run, in milliseconds. An unknown time is NaN. */
interface Term {
  session: string;
  from: number;
  until: number;
}

/**
 * When each coordinator held the run. Only the current one has no end yet. A former one without a
 * saved end lost the run when the very next one took it over.
 */
function termsOf({ previousCoordinators, coordinator }: RunRecord): Term[] {
  const owners = [...previousCoordinators, coordinator];
  return owners.map((owner, index) => {
    const next = owners.at(index + 1), ended = Date.parse(owner.endedAt ?? "");
    const until = !next
      ? Infinity
      : Number.isNaN(ended) && next.generation === owner.generation + 1
      ? Date.parse(next.since)
      : ended;
    const from = Date.parse(owner.invocation?.timestamp ?? owner.since);
    return { session: sessionName(owner), from, until };
  });
}

/** Collect what Josh sent to every coordinator session recorded for the run. Changes nothing. */
export async function replyEvidence(
  record: RunRecord,
  others: readonly RunRecord[],
  questionId: string,
  read: typeof readConversation,
  env?: (name: string) => string | undefined,
): Promise<ReplyEvidence> {
  const matches = record.pendingQuestions.filter(({ id }) => id === questionId);
  if (matches.length !== 1) throw refuse(`No single question ${questionId} is saved in this run`);
  const [question] = matches;
  requireReadable(question);
  // Saving an older record stamps its questions with a later time, so count from the asking.
  const asked = Date.parse(question.askedAt);
  if (!Number.isFinite(asked)) throw refuse("When this question was asked is unknown");

  const owners = [...record.previousCoordinators, record.coordinator];
  const current = sessionName(record.coordinator);
  const sessions = [...new Map(owners.map((owner) => [sessionName(owner), owner])).values()];
  // A finished run has no open question, but Josh was still shown what it asked.
  const questions = [record, ...others].flatMap((run) =>
    run.pendingQuestions.map((item) => ({
      ...item,
      runId: run.runId,
      open: !item.answer && run.status !== "complete",
    }))
  );
  // Remove a longer wording first, so that a shorter one inside it is not counted as shown.
  const wordings = questions.flatMap(({ id, text, followUp }) => [
    { id, text, words: plainQuestion(text) },
    ...(followUp?.about.map((about) => ({
      id: about,
      text: followUp.text,
      words: plainQuestion(followUp.text),
    })) ?? []),
  ]).filter(({ words }) => words);
  const unique = [...new Set(wordings.map(({ words }) => words))]
    .sort((a, b) => b.length - a.length);
  const questionsIn = (texts: string[]): string[] => {
    const typed = texts.join("\n");
    let shown = plainQuestion(typed);
    const found = new Set<string>();
    for (const words of unique) {
      if (!shown.includes(words)) continue;
      shown = shown.replaceAll(words, " ");
      wordings.filter((item) => item.words === words && showsNames(typed, item.text))
        .forEach(({ id }) => found.add(id));
    }
    return [...found];
  };

  const clarifications = clarifying(questions, questionId)
    .map(({ followUp, missing }) => ({ followUp, ...(missing ? { missing } : {}) }));
  const unclear = unclearUntil(questions, questionId);

  const terms = termsOf(record);
  const gaps: { session: string; until: number }[] = [];
  const messages: (JoshMessage & { at: number })[] = [];
  const conversations = await Promise.all(sessions.map(async (owner) => {
    const acting = sessionName(owner) === current;
    const session = { tool: owner.tool ?? "codex" as const, sessionId: owner.sessionId };
    return { owner, acting, rows: await read(session, { env, acting }).catch(() => undefined) };
  }));
  for (const { owner, acting, rows } of conversations) {
    if (!rows && acting) {
      throw new DirectorRefusal("unreadable", "The coordinator's own session cannot be read");
    }
    const session = sessionName(owner), held = terms.filter((term) => term.session === session);
    // A term that ended before the question was asked cannot hold a reply to it.
    const lost = held.filter(({ from, until }) => !rows || Number.isNaN(from + until))
      .map(({ until }) => Number.isNaN(until) ? Infinity : until)
      .filter((until) => until >= asked);
    if (lost.length) gaps.push({ session, until: Math.max(...lost) });
    if (rows) {
      const { tool = "codex", sessionId } = owner;
      for (const message of sentIn(rows, owner, questionsIn, held, asked)) {
        const { messageId } = saved(message);
        const { settled: [settled], unclear } = repliedElsewhere(questions, questionId, {
          tool,
          sessionId,
          messageId,
        });
        messages.push({
          ...message,
          ...(settled ? { settled: settled.id } : {}),
          ...(unclear.length ? { unclear: unclear.map(({ id }) => id) } : {}),
        });
      }
    }
  }
  messages.sort((a, b) => a.at - b.at);
  const gapEnd = Math.max(...gaps.map(({ until }) => until));
  const evidence = {
    runId: record.runId,
    question,
    holds: questionHold(question),
    open: questions.filter(({ open }) => open).map((item) => {
      const { id, runId, text } = item, target = targetOf(item);
      return {
        id,
        runId,
        text,
        ...(target ? { target } : {}),
        ...(clarifying(questions, id).length ? { clarified: true as const } : {}),
      };
    }),
    messages: messages.map(({ at: _, ...message }) => message),
    unreadable: gaps.map(({ session }) => session),
    ...(Number.isFinite(gapEnd) ? { unreadableUntil: new Date(gapEnd).toISOString() } : {}),
    clarifications,
    ...(unclear ? { unclearUntil: unclear } : {}),
  };
  return { ...evidence, digest: await invocationDigest(JSON.stringify(evidence)) };
}

/** Whether a session coordinated the run at that time. It can lose the run and take it back. */
const coordinated = (held: readonly Term[], at: number): boolean =>
  held.some(({ from, until }) => at >= from && at <= until);

function sentIn(
  rows: readonly ConversationMessage[],
  { tool = "codex", sessionId }: CoordinatorRecord,
  questionsIn: (texts: string[]) => string[],
  held: readonly Term[],
  asked: number,
): (JoshMessage & { at: number })[] {
  const sent: (JoshMessage & { at: number })[] = [];
  let texts: string[] = [];
  for (const row of rows) {
    if ("shown" in row) {
      if (row.shown.trim()) texts.push(row.shown);
      continue;
    }
    const { messageId, timestamp, text }: HumanMessage = row.josh;
    const at = Date.parse(timestamp);
    if (coordinated(held, at)) {
      const shown = at >= asked ? texts.at(-1)?.slice(-500) : undefined;
      sent.push({
        ref: refOf({ tool, sessionId, messageId }),
        timestamp,
        text,
        asked: questionsIn(texts),
        ...(skillCallIn(row.josh) ? { command: true as const } : {}),
        ...(shown ? { shown } : {}),
        at,
      });
    }
    texts = [];
  }
  return sent;
}

/** The coordinator's judgment. It gives exactly one of `reading`, `followUp` and `missing`. */
interface Judgment {
  digest: string;
  /** Josh's reply. Only a follow-up about an unreadable session can leave it out. */
  reply?: string;
  /** Every open question that his words could be about. */
  fits: string[];
  /** He turned down every choice without naming another. */
  rejects?: boolean;
  /** What his words tell Director to do. */
  reading?: string;
  /** An earlier message with the direction that the reading follows. */
  direction?: string;
  /** One short question about what is still open, in different words. */
  followUp?: string;
  /** What is still unknown after an unclear reply to the follow-up. */
  missing?: string;
  /** Required when he sent anything after the reply. */
  noLaterCorrection?: boolean;
}

const filled = (value: unknown): value is string => typeof value === "string" && !!value.trim();

function judgment(input: unknown): Judgment {
  const value = (input ?? {}) as Record<string, unknown>;
  const { digest, reply, fits, rejects, reading, direction, followUp, missing, noLaterCorrection } =
    value;
  const known = [
    ...["digest", "reply", "fits", "rejects", "reading", "direction", "followUp", "missing"],
    "noLaterCorrection",
  ];
  const outcomes = [reading, followUp, missing].filter((item) => item !== undefined);
  if (
    typeof input !== "object" || Array.isArray(input) ||
    Object.keys(value).some((key) => !known.includes(key)) || !filled(digest) ||
    !Array.isArray(fits) || !fits.length || !fits.every(filled) ||
    outcomes.length !== 1 || !filled(outcomes[0]) ||
    [reply, direction].some((item) => item !== undefined && !filled(item)) ||
    [rejects, noLaterCorrection].some((item) => item !== undefined && typeof item !== "boolean") ||
    (direction !== undefined && reading === undefined)
  ) {
    throw new Error(
      "Give the digest, Josh's reply, every open question it fits and one of reading, followUp or missing",
    );
  }
  return value as unknown as Judgment;
}

/** A follow-up asks about the difference. It never shows the question or his rejected choices. */
function checkFollowUp(text: string, evidence: ReplyEvidence, rejects?: boolean): void {
  const { question, open } = evidence, plain = plainQuestion(text).toLowerCase();
  const opening = plainQuestion(question.text.trim().split("\n")[0]).toLowerCase();
  if (!text.includes("?") || text.length > 300) {
    throw refuse("Ask one short question about what is still open");
  }
  if (/save this answer/i.test(text)) {
    throw refuse("Never offer to save Josh's words as his answer");
  }
  if (ASKS_FORCE_PUSH.test(text)) {
    throw refuse("A force push keeps its own exact reply; use answer");
  }
  if (plain.includes(opening) || open.some((item) => repeatsQuestion(item.text, text))) {
    throw refuse("Josh has already seen that question; ask about the difference in other words");
  }
  const offered = rejects
    ? choices(question.text).find((choice) =>
      ` ${plain.replace(/[^\w]+/g, " ")} `.includes(
        ` ${plainQuestion(choice).toLowerCase().replace(/[^\w]+/g, " ").trim()} `,
      )
    )
    : undefined;
  if (offered) throw refuse(`Josh turned down "${offered}"; leave it out of the follow-up`);
}

/** The reference to save for one message. */
function saved({ ref, timestamp }: JoshMessage): ReplyRef {
  const [tool, sessionId, ...messageId] = ref.split("/");
  return { tool: tool as ReplyRef["tool"], sessionId, messageId: messageId.join("/"), timestamp };
}

/**
 * Apply one judgment to the question and return what changes in it, or undefined when the same
 * judgment is already saved. The caller holds the run lock and has just read the evidence.
 */
export function judgeReply(
  evidence: ReplyEvidence,
  input: unknown,
  now: string,
): Pick<PendingQuestion, "answer" | "followUp" | "missing"> | undefined {
  const given = judgment(input), { question, clarifications } = evidence;
  const { reading, followUp, missing } = given;
  const find = (ref: string) => {
    const [message, ...copies] = evidence.messages.filter((item) => item.ref === ref);
    if (!message || copies.length) {
      throw refuse("That message is not one of Josh's in this run's coordinator sessions");
    }
    return message;
  };
  const same = (ref?: ReplyRef) => given.reply === (ref && refOf(ref));
  if (question.answer) {
    const { reply, direction } = question.answer;
    if (
      reading !== undefined && question.answer.reading === reading && same(reply) &&
      (direction?.reply && refOf(direction.reply)) === given.direction
    ) return undefined;
    throw refuse("This question is already answered; follow the saved answer");
  }
  if (followUp !== undefined && clarifications.length) {
    const fits = [...new Set(given.fits)].sort().join();
    const saved = clarifications.some(({ followUp: asked }) =>
      asked!.text === followUp && same(asked!.reply) && [...asked!.about].sort().join() === fits
    );
    if (saved) return undefined;
    throw refuse("Josh has already had one follow-up; hold this work and save what is missing");
  }
  if (
    missing !== undefined &&
    clarifications.some((item) => item.missing?.text === missing && same(item.missing.reply))
  ) return undefined;
  if (evidence.digest !== given.digest) {
    throw refuse("Josh's messages or the questions changed; read them again");
  }
  const { fits } = given;
  if (
    !fits.includes(question.id) ||
    fits.some((id) => !evidence.open.some((item) => item.id === id))
  ) {
    throw refuse("Name this question and every other open question that his words fit");
  }
  const clarified = evidence.open.find((item) => item.clarified && fits.includes(item.id));
  if (followUp !== undefined && clarified) {
    throw refuse(
      `Josh has already had one follow-up about question ${clarified.id}; save what is missing there and ask only about the others`,
    );
  }
  const several = new Set(fits).size > 1;
  if (reading !== undefined && several) {
    throw refuse("His words fit more than one question; ask him which one he means");
  }

  const reply = given.reply === undefined ? undefined : find(given.reply);
  const unclear = evidence.unclearUntil;
  if (unclear && !(Date.parse(reply?.timestamp ?? "") > Date.parse(unclear))) {
    throw refuse("Josh was asked to clear this up; wait for what he sends after that");
  }
  if (!reply) {
    if (followUp === undefined || !evidence.unreadable.length) {
      throw refuse("Name the message that replies to this question");
    }
  } else {
    if (Date.parse(reply.timestamp) < Date.parse(question.askedAt)) {
      throw refuse("That message was sent before this question was asked");
    }
    if (reply.command) {
      throw refuse("A command to start or resume work is not a reply to this question");
    }
    if (FORCE_PUSH_REPLY.test(reply.text)) {
      throw refuse("A force push keeps its own exact reply; use answer");
    }
    // Words that left the question he was shown unclear can still need a follow-up about this one.
    const about = followUp === undefined ? fits : [...fits, ...reply.unclear ?? []];
    if (
      reply.asked.length && !about.some((id) => reply.asked.includes(id)) &&
      !(!several && namesTarget(reply, evidence))
    ) {
      throw refuse("That message answered another question");
    }
    // An unclear message can still need a follow-up about another question, but it settles none.
    const used = reply.settled ?? (reading === undefined ? undefined : reply.unclear?.at(0));
    if (used) {
      throw refuse(
        `That message already replied to question ${used}; wait for what Josh sends about this one`,
      );
    }
    if (reading !== undefined && namesOtherWork(reply, evidence)) throw refuse(OTHER_WORK);
    const later = evidence.messages.slice(evidence.messages.indexOf(reply) + 1);
    if (later.length && given.noLaterCorrection !== true) {
      throw refuse("Josh sent more after that reply; read it and use his latest words");
    }
  }

  if (missing !== undefined) {
    const asked = question.followUp ?? clarifications.at(0)?.followUp;
    if (!asked) {
      throw refuse("Ask Josh one follow-up before holding this work for a clearer reply");
    }
    // A shared follow-up can be saved in another run, so keep it here with what is still missing.
    return { followUp: asked, missing: { text: missing, reply: saved(reply!) } };
  }
  if (followUp !== undefined) {
    checkFollowUp(followUp, evidence, given.rejects);
    return {
      followUp: {
        text: followUp,
        askedAt: now,
        about: [...new Set(fits)],
        ...(reply ? { reply: saved(reply) } : {}),
      },
    };
  }
  // A reply to the follow-up counts once nothing in a lost session can be later than it.
  if (evidence.unreadable.length) {
    const lost = evidence.unreadable.join(", ");
    if (!unclear) {
      throw new DirectorRefusal(
        "unreadable",
        `Josh's reply may be in a session that cannot be read (${lost}); say so and ask him once with a follow-up`,
      );
    }
    if (!(Date.parse(reply!.timestamp) > Date.parse(evidence.unreadableUntil ?? ""))) {
      throw new DirectorRefusal(
        "unreadable",
        `A session that cannot be read (${lost}) may hold a later correction; say so and hold this work`,
      );
    }
  }
  const direction = given.direction === undefined ? undefined : find(given.direction);
  if (
    direction && evidence.messages.indexOf(direction) >= evidence.messages.indexOf(reply!)
  ) {
    throw refuse("Name a direction that Josh gave before the reply; a reply cannot be its own");
  }
  if (direction && !direction.command && namesOtherWork(direction, evidence)) {
    throw refuse(OTHER_WORK);
  }
  if (given.rejects && !direction) {
    throw refuse("Josh turned the choices down; name his earlier direction or ask what he wants");
  }
  return {
    answer: {
      text: reply!.text,
      answeredAt: now,
      reply: saved(reply!),
      reading: reading!,
      ...(direction ? { direction: { text: direction.text, reply: saved(direction) } } : {}),
    },
  };
}

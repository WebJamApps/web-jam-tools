/**
 * Match Josh's message to one saved question. Only a numbered choice can follow progress reports.
 * Other uncertain replies need a separate confirmation of the exact words.
 */
import type { ConversationMessage, HumanMessage, ShownText } from "./human_messages.ts";
import type { RunRecord } from "./record.ts";
import { authorizesForcePush, type ForceTarget } from "./repair_imperative.ts";

/** Looser wording used to identify questions in the displayed conversation. */
export const plainQuestion = (text: string) =>
  text.replace(/[*_`\\"“”]/g, "").replace(/\s+/g, " ").trim();

const COURTESY = /\b(?:please|thanks|thank you|ok|okay)\b/g;
const YES = /^(?:(?:yes|yeah|yep|approved|proceed|go ahead|do it)(?: |$))+$/;
const NO = /^(?:(?:no|nope|dont do it|do not do it|dont proceed|do not proceed)(?: |$))+$/;
/** Only one of these words, by itself, confirms a wording. "Do it" could mean the action. */
const CONFIRMED = /^(?:yes|yeah|yep)$/i;

/** A reply without its punctuation and courtesies. */
const bare = (reply: string) =>
  reply.toLowerCase().replace(/['’]/g, "").replace(/[\s.,!]+/g, " ").replace(COURTESY, "")
    .replace(/ +/g, " ").trim();

/** Whether a plain yes or no leaves something open, as in "Which one?" or "Push or merge?". */
const needsMore = (question: string) =>
  /(?:^|[.!:;\n])\s*(?:what|which|who|whose|where|when|why|how)\b|\bor\b|\?[\s\S]*\?|^\s*\d+[.)]\s/im
    .test(question);

// Recognize whole reports. Never discard an unknown clause, quotation or list as decoration.
const RESULTS =
  /^(?:all )?(?:\d+ )?(?:tests?|checks?|build|ci|lint|type checks?) (?:passed|failed|finished|completed|succeeded)$/i;
const WORK =
  /^I (?:checked|reviewed|inspected|ran|verified) (?:all )?(?:\d+ |the )?(?:pull requests?|PRs?|files?|tests?|checks?|build|branch|diff|suite)$/i;
const BRANCH = /^the branch (?:merges cleanly|is up to date|has conflicts)$/i;
const COMMIT = / (?:at|on) (?:commit )?(?:[0-9a-f]{7,40}|`[0-9a-f]{7,40}`)$/i;

/** Tie the recommendation to a named action in the question, never to a reply number. */
function recommendation(sentence: string, question: string): boolean {
  const match = /^I recommend (updating|rebasing|merging) (?:it|the branch)(?: first)?$/i.exec(
    sentence,
  );
  if (!match) return false;
  const action = match[1].toLowerCase().replace(/ing$/, "e");
  const subject = question.split("\n")[0].toLowerCase().replace(/^should (?:i|we) /, "");
  return subject === `${action} the branch?`;
}

function progress(text: string, question: string): boolean {
  return text.trim().replace(/[.!]$/, "").split(/[.!]\s+/).every((sentence) => {
    // A commit reference may qualify a result without naming a choice.
    return RESULTS.test(sentence.replace(COMMIT, "")) || WORK.test(sentence) ||
      BRANCH.test(sentence) || recommendation(sentence, question);
  });
}

function validProgressSequence(
  question: string,
  texts: ShownText[],
  start: number,
): boolean {
  if (texts.length === 1) return true;
  // Check every update in transcript order, even those sent before the question was saved.
  for (const [index, { shown, sentAt }] of texts.entries()) {
    if (!(sentAt >= start)) return false;
    if (index < texts.length - 1 && !progress(shown, question)) return false;
    start = sentAt;
  }
  return true;
}

function decides(reply: string, question: string, texts: ShownText[], start: number): boolean {
  const alone = texts.length === 1;
  const answer = bare(reply);
  const choice = /^(?:option |number )?(\d+)$/.exec(answer)?.[1];
  if (!choice) return alone && !needsMore(question) && (YES.test(answer) || NO.test(answer));
  const options = [...question.matchAll(/^\s*(\d+)[.)]\s/gm)];
  if (options.filter(([, n]) => n === choice).length !== 1) return false;
  return validProgressSequence(question, texts, start);
}

function decidesRepairPush(
  reply: string,
  question: string,
  texts: ShownText[],
  start: number,
  target: ForceTarget,
): "command" | "refusal" | undefined {
  if (!validProgressSequence(question, texts, start)) return undefined;
  if (authorizesForcePush(reply, target)) return "command";
  if (NO.test(bare(reply))) return "refusal";
  return undefined;
}

/** What Director shows, as a message of its own, to have Josh confirm his words. */
export const confirmAnswer = (question: string, reply: string) =>
  `${question}\n\nSave this answer: "${reply}"?`;

const time = (message: HumanMessage) => Date.parse(message.timestamp);
const typedTime = (message: HumanMessage) =>
  message.typedAt !== undefined ? message.typedAt : time(message);

/**
 * Return the message from Josh if it answers this question and he has sent nothing about the
 * question since. `runs` holds every unfinished run, because one conversation can show the
 * questions of several. `since` is when Josh sent the current Director request.
 */
export function replyToQuestion(
  conversation: readonly ConversationMessage[],
  runs: readonly RunRecord[],
  target: { runId: string; id: string },
  messageId: string,
  since: number,
  options: { repairForcePush?: ForceTarget } = {},
): HumanMessage | undefined {
  const questions = runs.flatMap((run) =>
    run.pendingQuestions.map((question) => ({
      question,
      wanted: run.runId === target.runId && question.id === target.id,
    }))
  );
  const question = questions.find((item) => item.wanted)?.question;
  if (!question || !plainQuestion(question.text)) return undefined;
  const isBoundRepair = question.repairPush !== undefined;
  if (isBoundRepair && !options.repairForcePush) return undefined;
  const from = Math.max(since, Date.parse(question.savedAt ?? ""));

  const copies = new Map<string, number>();
  let texts: ShownText[] = [], inForce = false;
  let previous: HumanMessage | undefined;
  /** Josh's reply to the question itself, waiting for his confirmation. */
  let unconfirmed: HumanMessage | undefined;
  /** The message that settles the question, and any message that confirmed it. */
  let settled: HumanMessage[] = [];
  let settledByCommand = false;
  for (const item of conversation) {
    if ("shown" in item) {
      if (item.shown.trim()) texts.push(item);
      continue;
    }
    const message = item.josh, last = texts.at(-1), alone = texts.length === 1;
    const shown = plainQuestion(texts.map((text) => text.shown).join("\n"));
    const others = shown.replaceAll(plainQuestion(question.text), " ");
    const asked = questions.filter(({ question: { text, answer } }) =>
      (plainQuestion(text) === plainQuestion(question.text) ? shown : others).includes(
        plainQuestion(text),
      ) &&
      !(answer && Date.parse(answer.answeredAt) <= time(message))
    );
    // Whatever Josh sends concerns this question until he is shown another one.
    if (asked.length > 0) inForce = asked.some((other) => other.wanted);
    if (inForce) {
      settled = [];
      settledByCommand = false;
    }
    const waiting = unconfirmed;
    unconfirmed = undefined;
    const typed = typedTime(message);
    const valid = last !== undefined && asked.length === 1 && asked[0].wanted &&
      texts.every((text) => text.coordinator) && last.sentAt >= from &&
      last.sentAt <= time(message) && typed >= from && last.sentAt <= typed &&
      !(previous && last.sentAt < time(previous));
    if (valid && last.shown === question.text) {
      const start = previous ? Math.max(since, time(previous)) : since;
      if (isBoundRepair) {
        const decision = decidesRepairPush(
          message.text,
          question.text,
          texts,
          start,
          options.repairForcePush!,
        );
        if (decision) {
          settled = [message];
          settledByCommand = decision === "command";
        }
      } else if (
        options.repairForcePush &&
        validProgressSequence(question.text, texts, start) &&
        authorizesForcePush(message.text, options.repairForcePush)
      ) {
        settled = [message];
        settledByCommand = true;
      } else if (decides(message.text, question.text, texts, start)) {
        settled = [message];
        settledByCommand = false;
      } else {
        unconfirmed = message;
      }
    } else if (
      !isBoundRepair && valid && waiting && alone && CONFIRMED.test(message.text.trim()) &&
      last.shown === confirmAnswer(question.text, waiting.text)
    ) {
      settled = [waiting, message];
      settledByCommand = false;
    }
    copies.set(message.messageId, (copies.get(message.messageId) ?? 0) + 1);
    previous = message;
    texts = [];
  }
  const [answer] = settled;
  // Never search past a later human message for force-push permission.
  if (settledByCommand && answer !== previous) return undefined;
  return answer?.messageId === messageId && answer.text.trim() &&
      settled.every((message) => copies.get(message.messageId) === 1)
    ? answer
    : undefined;
}

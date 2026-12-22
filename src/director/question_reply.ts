/**
 * Match a message from Josh to the one question that it answers. Director never interprets free
 * text. A plain yes, no or listed number answers a question that was shown as a message of its own.
 * Any other reply, or one given while something else might have been asked, is saved only after
 * Director shows those exact words with the question and Josh replies "yes".
 */
import type { ConversationMessage, HumanMessage, ShownText } from "./human_messages.ts";
import type { RunRecord } from "./record.ts";

/** Looser wording, used only to notice that some other question was shown as well. */
const plain = (text: string) => text.replace(/[*_`\\"“”]/g, "").replace(/\s+/g, " ").trim();

const COURTESY = /\b(?:please|thanks|thank you|ok|okay)\b/g;
const YES = /^(?:(?:yes|yeah|yep|approved|proceed|go ahead|do it)(?: |$))+$/;
const NO = /^(?:(?:no|nope|dont do it|do not do it|dont proceed|do not proceed)(?: |$))+$/;
/** Only this confirms a saved wording. "Do it" could mean the action itself. */
const CONFIRMED = /^(?:yes|yeah|yep)$/;

/** A reply without its punctuation and courtesies. */
const bare = (reply: string) =>
  reply.toLowerCase().replace(/['’]/g, "").replace(/[\s.,!]+/g, " ").replace(COURTESY, "")
    .replace(/ +/g, " ").trim();

/** Whether a plain yes or no leaves something open, as in "Which one?" or "Push or merge?". */
const needsMore = (question: string) =>
  /(?:^|[.!:;\n])\s*(?:what|which|who|whose|where|when|why|how)\b|\bor\b|\?[\s\S]*\?|^\s*\d+[.)]\s/im
    .test(question);

function decides(reply: string, question: string): boolean {
  const choice = /^(?:option |number )?(\d+)$/.exec(bare(reply))?.[1];
  if (choice) return [...question.matchAll(/^\s*(\d+)[.)]\s/gm)].some(([, n]) => n === choice);
  return !needsMore(question) && (YES.test(bare(reply)) || NO.test(bare(reply)));
}

/** What Director shows, as a message of its own, to have Josh confirm his words. */
export const confirmAnswer = (question: string, reply: string) =>
  `${question}\n\nSave this answer: "${reply}"?`;

/** Text that may ask Josh for something, or give his next reply another meaning. */
const ADDRESSES_JOSH =
  /\?|\b(?:yes|yep|yeah|no|nope|ok|okay|you|your|if|whether|instead|ignore|should|want|let me know|repl(?:y|ies)|respond|answer|type|enter|press|say|tell|send|write|agree|approve|confirm|choose|pick|select|decide)\b/i;

const time = (message: HumanMessage) => Date.parse(message.timestamp);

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
): HumanMessage | undefined {
  const questions = runs.flatMap((run) =>
    run.pendingQuestions.map((question) => ({
      question,
      wanted: run.runId === target.runId && question.id === target.id,
    }))
  );
  const question = questions.find((item) => item.wanted)?.question;
  if (!question || !plain(question.text)) return undefined;
  const from = Math.max(since, Date.parse(question.savedAt ?? ""));

  const copies = new Map<string, number>();
  let texts: ShownText[] = [], inForce = false;
  let previous: HumanMessage | undefined;
  /** Josh's reply to the question itself, waiting for his confirmation. */
  let unconfirmed: HumanMessage | undefined;
  /** The message that settles the question, and any message that confirmed it. */
  let settled: HumanMessage[] = [];
  for (const item of conversation) {
    if ("shown" in item) {
      if (item.shown.trim()) texts.push(item);
      continue;
    }
    const message = item.josh, last = texts.at(-1), earlier = texts.slice(0, -1);
    const shown = plain(texts.map((text) => text.shown).join("\n"));
    const others = shown.replaceAll(plain(question.text), " ");
    const asked = questions.filter(({ question: { text, answer } }) =>
      (plain(text) === plain(question.text) ? shown : others).includes(plain(text)) &&
      !(answer && Date.parse(answer.answeredAt) <= time(message))
    );
    // Whatever Josh sends concerns this question until he is shown another one.
    if (asked.length > 0) inForce = asked.some((other) => other.wanted);
    if (inForce) settled = [];
    const waiting = unconfirmed;
    unconfirmed = undefined;
    const valid = last !== undefined && asked.length === 1 && asked[0].wanted &&
      texts.every((text) => text.coordinator) && last.sentAt >= from &&
      last.sentAt <= time(message) && !(previous && last.sentAt < time(previous));
    if (valid && last.shown.trim() === question.text.trim()) {
      const direct = !earlier.some((text) => ADDRESSES_JOSH.test(text.shown));
      if (direct && decides(message.text, question.text)) settled = [message];
      else unconfirmed = message;
    } else if (
      valid && waiting && earlier.length === 0 && CONFIRMED.test(bare(message.text)) &&
      last.shown.trim() === confirmAnswer(question.text, waiting.text).trim()
    ) settled = [waiting, message];
    copies.set(message.messageId, (copies.get(message.messageId) ?? 0) + 1);
    previous = message;
    texts = [];
  }
  const [answer] = settled;
  return answer?.messageId === messageId && answer.text.trim() &&
      settled.every((message) => copies.get(message.messageId) === 1)
    ? answer
    : undefined;
}

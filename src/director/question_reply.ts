/**
 * Match a message from Josh to the one question that it answers. Director never interprets free
 * text: a plain yes, no or listed number is an answer, and any other words need Josh's plain yes
 * after Director has shown them next to the question.
 */
import type { ConversationMessage, HumanMessage, ShownText } from "./human_messages.ts";
import type { RunRecord } from "./record.ts";

/** Wording as Josh reads it. Only line breaks and emphasis around the whole message may differ. */
const wording = (text: string) =>
  text.replace(/\s+/g, " ").trim().replace(/^(\*\*|\*|__|_)(.*)\1$/, "$2");

/** Looser wording, used only to notice that some other question was shown as well. */
const plain = (text: string) => text.replace(/[*_`\\"“”]/g, "").replace(/\s+/g, " ").trim();

const COURTESY = /\b(?:please|thanks|thank you|ok|okay)\b/g;
const YES = /^(?:(?:yes|yeah|yep|approved|proceed|go ahead|do it)(?: |$))+$/;
const NO = /^(?:(?:no|nope|dont do it|do not do it|dont proceed|do not proceed)(?: |$))+$/;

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

/** What Director shows when Josh answered in other words. His plain yes then saves them. */
export const confirmAnswer = (question: string, reply: string) =>
  `${question}\n\nSave this answer: "${reply}"?`;

/** Text that asks Josh for something. Next to a question, it makes his reply unclear. */
const PROMPT =
  /\?|\b(?:tell me|let me know|say yes|say no|reply|respond|answer|confirm|choose|pick|whether)\b/i;

/**
 * Return the message from Josh if it answers this question and he has sent nothing about the
 * question since. His reply must directly follow a message in which the coordinator showed only the
 * question. `runs` holds every unfinished run, because one conversation can show the questions of
 * several. `since` is when Josh sent the current Director request.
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

  /** The message that Josh's `reply` settles, given what he was shown since `previous`. */
  const settles = (
    texts: readonly ShownText[],
    reply: HumanMessage,
    previous: HumanMessage | undefined,
  ): HumanMessage | undefined => {
    const last = texts.at(-1);
    if (
      !last || !(last.sentAt >= from && last.sentAt <= Date.parse(reply.timestamp)) ||
      texts.some(({ coordinator }) => !coordinator) ||
      texts.slice(0, -1).some(({ shown }) => PROMPT.test(shown))
    ) return undefined;
    const shown = wording(last.shown);
    if (shown === wording(question.text)) {
      return decides(reply.text, question.text) ? reply : undefined;
    }
    return previous && Date.parse(previous.timestamp) >= from && YES.test(bare(reply.text)) &&
        shown === wording(confirmAnswer(question.text, previous.text))
      ? previous
      : undefined;
  };

  let texts: ShownText[] = [], inForce = false, copies = 0;
  let previous: HumanMessage | undefined, answer: HumanMessage | undefined;
  for (const item of conversation) {
    if ("shown" in item) {
      if (item.shown.trim()) texts.push(item);
      continue;
    }
    const message = item.josh, sent = Date.parse(message.timestamp);
    if (message.messageId === messageId) copies++;
    const shown = plain(texts.map((text) => text.shown).join("\n"));
    const others = shown.replaceAll(plain(question.text), " ");
    const asked = questions.filter(({ question: { text, answer } }) =>
      (plain(text) === plain(question.text) ? shown : others).includes(plain(text)) &&
      !(answer && Date.parse(answer.answeredAt) <= sent)
    );
    // Whatever Josh sends concerns this question until he is shown another one.
    if (asked.length > 0) inForce = asked.some((other) => other.wanted);
    if (inForce) answer = asked.length === 1 ? settles(texts, message, previous) : undefined;
    previous = message;
    texts = [];
  }
  return copies === 1 && answer?.messageId === messageId && answer.text.trim() ? answer : undefined;
}

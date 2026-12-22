/** Match Josh's reply to the one question that he was shown. An unclear match is asked again. */
import type { ConversationMessage, HumanMessage, ShownText } from "./human_messages.ts";
import type { PendingQuestion, RunRecord } from "./record.ts";

/** Wording without the Markdown, quotes and line breaks that can change when it is shown. */
const plain = (text: string) => text.replace(/[*_`\\"“”]/g, "").replace(/\s+/g, " ").trim();

const ITEM =
  /(?:github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/|(?:([\w.-]+)\/)?([\w.-]+)#|\b(?:epic|issue|pr|pull request)\s+#?)(\d+)/gi;
const ACTION =
  /\b(push|merg|ready|clos|reopen|delet|revert|rebas|releas|deploy|expand|draft)(?:e|es|ed|ing)?\b/gi;
const POSITION =
  /\b(?:the|only) (?:first|second|third|last|previous|former|latter|other)\b|\bboth\b/i;

/** Whether a reply names a target, action, run or question other than the one that was asked. */
function namesSomethingElse(reply: string, question: PendingQuestion, run: RunRecord): boolean {
  const { scope } = run;
  const about = [
    question.text,
    question.assignment ?? "",
    scope.kind === "epic" ? `epic ${scope.repository}#${scope.epic}` : scope.kind,
  ].join("\n");
  const [owner, repository] = scope.repository.split("/");
  const items = (text: string) =>
    [...text.matchAll(ITEM)].map(([, linkOwner, linkRepo, refOwner, refRepo, number]) =>
      `${linkOwner ?? refOwner ?? owner}/${linkRepo ?? refRepo ?? repository}#${number}`
        .toLowerCase()
    );
  const actions = (text: string) =>
    [...text.matchAll(ACTION)].map(([, action]) => action.toLowerCase());
  const adds = (read: (text: string) => string[]) => {
    const known = read(about);
    return read(reply).some((item) => !known.includes(item));
  };
  return adds(items) || adds(actions) ||
    [...reply.matchAll(/\brun\s+([0-9a-f]{8}-[0-9a-f-]{27})\b/gi)].some(([, id]) =>
      id.toLowerCase() !== run.runId.toLowerCase()
    ) ||
    (/\bepics?\b/i.test(reply) && !/\bepics?\b/i.test(about)) ||
    (/\burgent (?:issues?|queue|run)\b/i.test(reply) && !/\burgent\b/i.test(about)) ||
    // "The first" is clear only when the question itself lists choices.
    (POSITION.test(reply) && !POSITION.test(about) && !/(?:^|\s)1[.)]\s/.test(question.text));
}

/**
 * Whether a coordinator's message ended with this question, in the current request, and nothing
 * else was asked with it or after it.
 */
function askedClearly(texts: readonly ShownText[], question: PendingQuestion, since: number) {
  const wording = plain(question.text);
  const at = texts.findLastIndex(({ shown }) => plain(shown).endsWith(wording));
  if (at < 0 || !wording || texts.some(({ coordinator }) => !coordinator)) return false;
  const { shown, sentAt } = texts[at];
  const rest = [
    plain(shown).slice(0, -wording.length),
    ...texts.slice(at + 1).map((text) => text.shown),
  ].join("\n").replace(/https?:\/\/\S+/g, "");
  return sentAt >= Math.max(since, Date.parse(question.askedAt)) && !rest.includes("?");
}

/**
 * Return Josh's message if it directly answers this question and he has not sent a later one about
 * it. `runs` holds every unfinished run, because one conversation can show the questions of
 * several. `since` is when Josh sent the current Director request.
 */
export function replyToQuestion(
  conversation: readonly ConversationMessage[],
  runs: readonly RunRecord[],
  run: RunRecord,
  id: string,
  messageId: string,
  since: number,
): HumanMessage | undefined {
  const questions = runs.flatMap((owner) =>
    owner.pendingQuestions.map((question) => ({
      question,
      wanted: owner.runId === run.runId && question.id === id,
    }))
  );
  const question = questions.find((item) => item.wanted)?.question;
  if (!question) return undefined;
  let texts: ShownText[] = [], inForce = false, direct = false;
  let latest: { message: HumanMessage; direct: boolean } | undefined;
  let copies = 0;
  for (const item of conversation) {
    if ("shown" in item) {
      if (item.shown.trim()) texts.push(item);
      continue;
    }
    const message = item.josh, sent = Date.parse(message.timestamp);
    if (message.messageId === messageId) copies++;
    if (texts.length > 0) {
      const shown = plain(texts.map((text) => text.shown).join("\n"));
      const asked = questions.filter(({ question: { text, answer } }) =>
        shown.includes(plain(text)) && !(answer && Date.parse(answer.answeredAt) <= sent)
      );
      // A later message still concerns the question until Josh is shown another one.
      if (asked.length > 0) inForce = asked.some((other) => other.wanted);
      direct = asked.length === 1 && asked[0].wanted && askedClearly(texts, question, since);
    }
    if (inForce) latest = { message, direct };
    texts = [];
  }
  return copies === 1 && latest?.direct && latest.message.messageId === messageId &&
      latest.message.text.trim() && !namesSomethingElse(latest.message.text, question, run)
    ? latest.message
    : undefined;
}

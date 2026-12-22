/** Match Josh's reply to the one question that he was shown. */
import type { ConversationMessage, HumanMessage } from "./human_messages.ts";
import type { PendingQuestion, RunRecord } from "./record.ts";

/** Wording without Markdown or line breaks, which can change when a question is shown. */
const plain = (text: string) => text.replace(/[*_`\\]/g, "").replace(/\s+/g, " ").trim();

const NUMBERED =
  /(?:github\.com\/[\w.-]+\/([\w.-]+)\/(?:issues|pull)\/|([\w.-]+)#|\b(?:epic|issue|pr|pull request)\s+#?)(\d+)/gi;

/** Whether a reply names work that neither the question nor its run is about. */
function namesOtherWork(reply: string, question: PendingQuestion, run: RunRecord): boolean {
  const { scope } = run;
  const about = [
    question.text,
    question.assignment ?? "",
    scope.kind === "epic" ? `epic ${scope.repository}#${scope.epic}` : scope.kind,
  ].join("\n");
  const home = scope.repository.split("/").at(-1);
  const items = (text: string) =>
    [...text.matchAll(NUMBERED)].map(([, linked, short, number]) =>
      `${linked ?? short ?? home}#${number}`.toLowerCase()
    );
  const known = items(about);
  return items(reply).some((item) => !known.includes(item)) ||
    [...reply.matchAll(/\brun\s+([0-9a-f]{8}-[0-9a-f-]{27})\b/gi)].some(([, id]) =>
      id.toLowerCase() !== run.runId.toLowerCase()
    ) ||
    (/\bepics?\b/i.test(reply) && !/\bepics?\b/i.test(about)) ||
    (/\burgent (?:issues?|queue|run)\b/i.test(reply) && !/\burgent\b/i.test(about));
}

/**
 * Return Josh's message if it is his latest reply to this question, or undefined. A reply belongs
 * to the question that he was shown last. `runs` holds every unfinished run, because one
 * conversation can show the questions of several.
 */
export function replyToQuestion(
  conversation: readonly ConversationMessage[],
  runs: readonly RunRecord[],
  run: RunRecord,
  id: string,
  messageId: string,
): HumanMessage | undefined {
  const questions = runs.flatMap((owner) =>
    owner.pendingQuestions.map((question) => ({
      question,
      target: `${owner.runId} ${question.id}`,
    }))
  );
  const target = `${run.runId} ${id}`;
  const question = questions.find((item) => item.target === target)?.question;
  if (!question) return undefined;
  let shown = "", last: string[] = [];
  const replies: { message: HumanMessage; targets: string[] }[] = [];
  for (const message of conversation) {
    if ("shown" in message) {
      shown += `\n${message.shown}`;
      continue;
    }
    const sent = Date.parse(message.josh.timestamp), text = plain(shown);
    const targets = questions.filter(({ question: { text: asked, answer } }) =>
      text.includes(plain(asked)) && !(answer && Date.parse(answer.answeredAt) <= sent)
    ).map((item) => item.target);
    if (targets.length > 0) last = targets;
    replies.push({ message: message.josh, targets: last });
    shown = "";
  }
  const latest = replies.findLast(({ targets }) => targets.includes(target));
  return latest?.message.messageId === messageId && latest.targets.length === 1 &&
      latest.message.text.trim() && !namesOtherWork(latest.message.text, question, run)
    ? latest.message
    : undefined;
}

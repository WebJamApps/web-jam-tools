// Which pull request a reply is about when its words name more than one.
import { assertEquals } from "@std/assert";
import { judgeReply, type ReplyEvidence } from "../src/director/question_reading.ts";

const REPO = "WebJamApps/web-jam-tools";
const AT = "2027-01-01T12:00:00.000Z";

/** Josh is asked about pull request 1, then about 2, and replies just after the second. */
function evidence(number: 1 | 2, text: string): ReplyEvidence {
  const question = (item: number) => ({
    id: `q${item}`,
    runId: "run",
    text: `Who fixes PR ${item}?`,
    target: `pr:${REPO}#${item}`.toLowerCase(),
  });
  return {
    runId: "run",
    question: {
      id: `q${number}`,
      text: question(number).text,
      askedAt: AT,
      pullRequest: { repository: REPO, number },
    } as unknown as ReplyEvidence["question"],
    holds: "pull request",
    open: [question(1), question(2)],
    messages: [
      { ref: "codex/s/1", timestamp: "2027-01-01T12:01:00.000Z", text: "wait", asked: ["q1"] },
      { ref: "codex/s/2", timestamp: "2027-01-01T12:02:00.000Z", text, asked: ["q2"] },
    ],
    unreadable: [],
    clarifications: [],
    digest: "d",
  };
}

/** The questions that the reply can settle. */
function settles(text: string): number[] {
  return ([1, 2] as const).filter((number) => {
    const judgment = { digest: "d", reply: "codex/s/2", fits: [`q${number}`], reading: "Terra." };
    try {
      return judgeReply(evidence(number, text), judgment, AT)?.answer?.text === text;
    } catch {
      return false;
    }
  });
}

/** Checks every reply and names each one that settles something else. */
function check(expected: number[], replies: string[]) {
  const wrong = replies.map((text) => ({ text, settles: settles(text) }))
    .filter((item) => item.settles.join() !== expected.join());
  assertEquals(wrong, []);
}

Deno.test("a condition or comparison about an earlier pull request answers the one shown", () => {
  check([2], [
    "Use Terra for this PR once PR 1 is merged.",
    "Use Terra once PR 1 is merged",
    "Use Terra when PR 1 is merged",
    "Use Terra as soon as PR 1 lands",
    "Use Terra if PR 1 is merged",
    "Use Terra after PR 1",
    "Use Terra after merging PR 1",
    "Use Terra once you have merged PR 1",
    "Use Terra once **PR 1** is merged",
    "Use Terra once PR 1 and PR 3 are merged",
    "Use Terra once PR 1 and PR 3 merge",
    "Hold until PR 1 or PR 3 is merged.",
    "Terra, same as PR 1",
    "Terra, like PR 1",
    "Use the same one as PR 1",
    "Use the same model as on PR 1",
    "Use Terra for this PR following PR 1",
    "Use Terra for this PR (PR 1 first)",
    "Use Terra for this PR once the fix for PR 1 lands",
    "Use Terra for this PR. PR 1 is merged.",
    "Use Terra here, PR 1 is done",
    "Use Terra for PR 2 once PR 1 is merged",
    "For PR 2 use Terra, not PR 1",
  ]);
});

Deno.test("ruling out the pull request shown leaves the answer with the one named", () => {
  check([1], [
    "For PR 1 use Terra, not PR 2",
    "For PR 1 use Terra, not for PR 2.",
    "For PR 1 use Terra, not the PR 2",
    "For PR 1 use Terra, not **PR 2**",
    "For PR 1 use Terra (not PR 2)",
    "For PR 1 use Terra, not #2",
    "For PR 1 use Terra, not 2",
    "For PR 1 use Terra, not web-jam-tools#2",
    "For PR 1 use Terra, not PR 2 or PR 3",
    "For PR 1 use Terra, not PR 2 or 3",
    "For PR 1 use Terra, not this one",
    "Not PR 2, PR 1 goes to Terra",
    "Use Terra for PR 1 instead of PR 2",
    "This isn't about PR 2, use Terra for PR 1",
    "For PR 1 use Terra once PR 2 is merged",
    "For PR 1 use Terra once this PR is merged",
  ]);
});

Deno.test("a direct answer about the earlier pull request still reaches it", () => {
  check([1], [
    "For PR 1 use Terra instead.",
    "As for PR 1, use Terra",
    "PR 1: Terra",
    "PR 1 goes to Terra",
    "PR 1 is done by Terra",
    "web-jam-tools#1 goes to Terra",
    `https://github.com/${REPO}/pull/1 goes to Terra`,
    "I'd like PR 1 to go to Terra",
    "I would like Terra for PR 1",
    "Have Terra look after PR 1",
    "When you can, use Terra for PR 1",
  ]);
});

Deno.test("words that could be about either pull request settle neither", () => {
  check([], [
    "For PR 1 use Terra and hold 2",
    "For PR 1 use Terra, not PR 2, and hold 2",
    "For PR 1 use Terra and use Luna for this PR",
    "Not PR 1, and not PR 2",
    "not PR 2",
    "Use Terra once the fix for PR 1 lands",
    "Use whoever fixed PR 1",
    "PR 1 first, then Terra",
    "Merge PR 1 first, then use Terra",
    "Use Terra, PR 1 is merged",
    "Same as PR 3 and PR 1 goes to Terra",
  ]);
});

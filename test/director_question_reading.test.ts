// Which pull request a reply is about when its words name more than one.
import { assertEquals } from "@std/assert";
import { judgeReply, type ReplyEvidence } from "../src/director/question_reading.ts";

const REPO = "WebJamApps/web-jam-tools";
const AT = "2027-01-01T12:00:00.000Z";

/**
 * Josh is asked about one pull request, then about another, and replies just after the second. They
 * are 1 and 2 unless `numbers` says otherwise.
 */
function evidence(number: 1 | 2, text: string, numbers: number[]): ReplyEvidence {
  const question = (item: number) => ({
    id: `q${item}`,
    runId: "run",
    text: `Who fixes PR ${numbers[item - 1]}?`,
    target: `pr:${REPO}#${numbers[item - 1]}`.toLowerCase(),
  });
  return {
    runId: "run",
    question: {
      id: `q${number}`,
      text: question(number).text,
      askedAt: AT,
      pullRequest: { repository: REPO, number: numbers[number - 1] },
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
function settles(text: string, numbers: number[]): number[] {
  return ([1, 2] as const).filter((number) => {
    const judgment = { digest: "d", reply: "codex/s/2", fits: [`q${number}`], reading: "Terra." };
    try {
      return judgeReply(evidence(number, text, numbers), judgment, AT)?.answer?.text === text;
    } catch {
      return false;
    }
  });
}

/** Checks every reply and names each one that settles something else. */
function check(expected: number[], replies: string[], numbers = [1, 2]) {
  const wrong = replies.map((text) => ({ text, settles: settles(text, numbers) }))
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

const URL_OF = (number: number) => `https://github.com/${REPO}/pull/${number}`;

Deno.test("an opening qualifier without a comma leaves the named pull request in charge", () => {
  for (const comma of [",", ""]) {
    check([1], [
      `If possible${comma} use Terra for PR 1`,
      `If at all possible${comma} use Terra for PR 1`,
      `If you can${comma} use Terra for PR 1`,
      `When you can${comma} please use Terra for PR 1`,
      `Yes, when you get a chance${comma} use Terra for PR 1`,
      `If you don't mind${comma} Terra for PR 1`,
      `If that's ok${comma} use Terra for PR 1`,
      `While you're at it${comma} use Terra for PR 1`,
      `Like I said${comma} use Terra for PR 1`,
      `If Luna is busy${comma} use Terra for PR 1`,
      `If Luna is out of tokens${comma} use Terra for PR 1`,
      `If you could${comma} use Terra for PR 1`,
      `If needed${comma} use Terra for PR 1`,
      `As I said before${comma} PR 1 goes to Terra`,
      `Once PR 3 merges${comma} use Terra for PR 1`,
      `Once PR 3 is merged${comma} use Terra for PR 1`,
      `If possible${comma} use Terra for ${URL_OF(1)}`,
    ]);
  }
  check([1], ["Use Terra for PR 1 if possible", "Use Terra if possible for PR 1"]);
});

Deno.test("directions for both pull requests settle neither question", () => {
  for (const comma of [",", ""]) {
    check([], [
      `If possible${comma} use Terra for PR 1 and hold this PR`,
      `If possible${comma} use Terra for PR 1 and hold PR 2`,
      `If possible${comma} use Terra for ${URL_OF(1)} and hold this PR`,
      `If possible${comma} use Terra for PR 1 but hold this one`,
      `If you can${comma} use Terra for PR 1 and hold this PR`,
      `If you can${comma} hold PR 1 and use Terra for this PR`,
      `When you get a chance${comma} use Terra for PR 1 and hold this PR`,
      `Since Luna is busy${comma} use Terra for PR 1 and hold this PR`,
      `Since Luna is busy${comma} Terra for PR 1 and hold this PR`,
      `Since Luna quit${comma} use Terra for PR 1 and hold this PR`,
      `If PR 3 is merged${comma} use Terra for PR 1 and hold this PR`,
      `Use Terra for this PR if possible${comma} and hold PR 1`,
      `Use Terra for this PR when you can${comma} and hold PR 1`,
      `Use Terra here if Luna is busy${comma} and hold PR 1`,
      `Hold this PR and if possible${comma} use Terra for PR 1`,
    ]);
  }
  check([], [
    "Use Terra for PR 1 and hold this PR",
    "Use Terra for PR 1 and hold PR 2",
    "Use Terra for PR 2 and hold PR 1",
    "PR 1 goes to Terra and hold PR 2",
    "Since Luna quit PR 1 goes to Terra and hold PR 2",
    "Once PR 3 and PR 1 go to Terra hold this PR",
    "Since Luna quit fix PR 1 with Terra and hold this PR",
    "Since Luna quit run Terra on PR 1, hold this PR",
    "If Luna is out of tokens move PR 1 to Terra and hold this PR",
    "Because Luna is busy Terra should do PR 1 and hold this PR",
    "As soon as you can PR 1 goes to Terra and hold this PR",
    "Hold PR 1, and use Terra for PR 2",
  ]);
});

Deno.test("a condition on an earlier pull request stays one without a comma", () => {
  check([2], [
    "Once PR 1 is merged use Terra",
    "If PR 1 is merged use Terra for this PR",
    "If the fix for PR 1 lands use Terra here",
    "While Luna works on PR 1 use Terra here",
    "Use Terra for this PR while Luna works on PR 1",
    "Use Terra for this PR if Luna is busy with PR 1",
    "Use Terra for this PR once the latest fix for PR 1 lands",
    "If possible use Terra for this PR once PR 1 is merged",
    "If possible use Terra once PR 1 is merged",
    "If possible use Terra for PR 2",
    "While Luna works on PR 1, use Terra here",
    "Terra for PR 2, and PR 1 can wait",
  ]);
  check([], [
    "Use Terra when you can merge PR 1",
    "When you can merge PR 1 use Terra",
    "Use Terra once Luna and Haiku have PR 1",
    "Use Terra while Luna's helpers use PR 1",
    "Use Terra if the others use Luna for PR 1",
    "Use Terra once the approved fix for PR 1 lands",
    "Use Luna if needed for PR 1",
  ]);
});

Deno.test("a full link means the same as the pull request's number", () => {
  // Every way to write the link, in the words that set a time, rule work out or name it.
  for (
    const link of [
      URL_OF,
      (number: number) => `<${URL_OF(number)}>`,
      (number: number) => `[PR ${number}](${URL_OF(number)})`,
      (number: number) => `[this fix](${URL_OF(number)})`,
      (number: number) => `PR ${URL_OF(number)}`,
      (number: number) => `${URL_OF(number)}/files`,
      (number: number) => `${URL_OF(number)}#issuecomment-31`,
      (number: number) => URL_OF(number).replace("https", "http"),
      (number: number) => URL_OF(number).replace("https://", "https://www."),
      (number: number) => URL_OF(number).replace("https://", ""),
    ]
  ) {
    const [one, two, three] = [link(1), link(2), link(3)];
    check([2], [
      `Use Terra after ${one}`,
      `Use Terra once ${one} is merged`,
      `Use Terra for this PR once ${one} is merged.`,
      `Use Terra once ${one} and ${three} are merged`,
      `Terra, same as ${one}`,
      `For ${two} use Terra, not ${one}`,
    ]);
    check([1], [
      `For PR 1 use Terra, not ${two}`,
      `For ${one} use Terra, not ${two}`,
      `For ${one} use Terra, not PR 2`,
      `Use Terra for ${one} instead of ${two}`,
      `For PR 1 use Terra once ${two} is merged`,
      `${one} goes to Terra`,
    ]);
    check([], [
      `Use Terra once ${three} and the fix for PR 1 land`,
      `not ${two}`,
      `For ${one} use Terra and hold this PR`,
    ]);
  }
});

Deno.test("separate directions for two pull requests settle neither, whatever they say", () => {
  const directions = [
    (work: string) => `use Terra for ${work}`,
    (work: string) => `use Luna for ${work}`,
    (work: string) => `hold ${work}`,
    (work: string) => `put ${work} on hold`,
    (work: string) => `${work} goes to Luna`,
    (work: string) => `${work}: Terra`,
    (work: string) => `Luna takes ${work}`,
    (work: string) => `for ${work} use Terra`,
    (work: string) => `close ${work}`,
    (work: string) => `don't start ${work}`,
  ];
  const ways = [
    (number: number) => `PR ${number}`,
    URL_OF,
    (number: number) => `PR ${number} (${URL_OF(number)})`,
  ];
  for (const first of directions) {
    for (const second of directions.filter((item) => item !== first)) {
      for (const joiner of [" and ", ", ", ". ", "; ", " but ", "\n"]) {
        check(
          [],
          ways.flatMap((way) => [
            first(way(1)) + joiner + second(way(2)),
            first(way(2)) + joiner + second(way(1)),
          ]),
        );
      }
    }
  }
  check([], [
    "Use Terra for PR 1 and PR 2 on hold",
    "Use Terra for PR 1 and PR 2 goes to Luna",
    "Use Terra for PR 1 and PR 2 but hold the second",
    "Use Terra and Luna for PR 1 and PR 2",
    "PR 1 and PR 2 go to Terra and Luna respectively",
    "Use Terra for PRs 1 and 2 on hold",
    "Use Terra for PR 1, and PR 2 can wait",
    "Use Terra for #1 and put PR 2 on hold",
    "Use Terra for 1 and put PR 2 on hold",
  ]);
});

Deno.test("a list settles neither unless the whole reply is one direction for all of it", () => {
  const lists = [
    "PR 1 and PR 2",
    "PR 2 and PR 1",
    "PR 1, PR 2",
    "PRs 1 and 2",
    `${URL_OF(1)} and ${URL_OF(2)}`,
    `PR 1 (${URL_OF(1)}) and PR 2 (${URL_OF(2)})`,
  ];
  const separate = [
    "use Terra for the first and hold the second",
    "hold the first and use Terra for the second",
    "use Terra for one and hold the other",
    "use Terra for the former, the latter can wait",
    "use Terra on the smaller and park the bigger",
    "use Terra, then park the bigger",
    "use Terra for the login fix and run Luna on the rest",
    "use Terra for either",
    "use Terra for one of them",
    "use Terra for whichever is smaller",
    "use Terra or hold",
    "Terra and Luna",
    "use Terra and then hold",
    "use Terra. Hold the second",
    "use Terra. Park the bigger",
    "use Terra\nthe second can wait",
    "use Terra if it's the first",
    "use Terra once the second is merged",
    "use Terra unless one is small",
    "use Terra (hold the second)",
    "use Terra - not the second",
    "use Terra in that order",
    "start with the second",
  ];
  check(
    [],
    lists.flatMap((list) => [
      ...separate.flatMap((words) => [`For ${list}, ${words}`, `For ${list} ${words}`]),
      ...separate.map((words) => `${list}: ${words}`),
      `Use Terra for ${list}, hold the second`,
      `Use Terra for ${list}. Hold the second`,
      `Use Terra for ${list}. Park the bigger`,
      `Use Terra for ${list} but park the bigger`,
      `Use Terra for ${list} once the second is merged`,
      `Use Terra for ${list}, the first only`,
      `Use Terra for one of ${list}`,
      `Use Terra for either ${list}`,
      `If the first is small, use Terra for ${list}`,
      `Use Terra for ${list} once PR 3 is merged park the bigger`,
      `Use Terra for ${list} once PR 3 merges park the bigger`,
      `Don't use Terra for ${list}`,
      `Use Terra instead of ${list} once PR 3 is merged`,
      `Do it for ${list} in that order`,
    ]),
  );
  // He names both without choosing between them.
  check(
    [],
    [
      "PR 1 or PR 2",
      "PR 2 or PR 1",
      "PR 1, or PR 2",
      "PRs 1 or 2",
      "PRs 2 or 1",
      "#2 or #1",
      "either PR 2 or PR 1",
      `${URL_OF(2)} or ${URL_OF(1)}`,
      `PR 2 (${URL_OF(2)}) or PR 1 (${URL_OF(1)})`,
    ].flatMap((list) => [
      `Use Terra for ${list}`,
      `Use Terra for ${list}, please`,
      `For ${list} use Terra`,
      `Hold ${list}`,
      `${list}: Terra`,
      `Do it for ${list}`,
    ]),
  );
  check([], ["Use Terra for 2 or 1", "Use Terra for 2 and 1", "Hold 2 or 1"]);
  // A list in a condition, or one that he rules out, can hide an order for a part of it.
  check([], [
    "Once PR 1 and PR 2 are ready, use Terra for the first and hold the second",
    "Once PRs 1 and 2 are ready, use Terra for the login fix and park the bigger",
    "When PR 1 and PR 2 are green, hold the second",
    "After PR 1 and PR 2, use Terra for the first",
    "Once PR 1 and PR 3 are merged, use Terra for the first",
    "PR 1 and PR 2 are ready, use Terra for the first and hold the second",
    "Use Terra, not PR 1, PR 2",
    "Use Terra instead of PR 1, PR 2",
  ]);
  check([2], [
    "If PR 1 and PR 2 are ready, use Terra",
    "Use Terra once PR 1 and PR 2 are ready",
    "Use Terra for this PR once PR 1 and PR 2 are ready",
    "Hold until PR 1 and PR 2 are merged",
    "Use Terra once PR 1 and PR 3 are merged",
    "Not PR 1, PR 2 goes to Terra",
  ]);
  // A number with no "PR" in front still names work, whether or not a question is open about it.
  check([], [
    "Use Terra for #7",
    "Hold #1",
    "Hold 1",
    "Use Terra for #1",
    "#1: Terra",
    "Use Terra for #2 and hold #1",
    "Use Terra for #1 and hold #2",
    "Use Terra for #2 and Luna for #1",
    "For #1 and #2, use Terra for the first and hold the second",
  ]);
  check([2], [
    "Use Terra for #2",
    "Use Terra for #2 and #1",
    "Use Terra for #2, not #1",
    "Use Terra after #1",
    "Use Terra once #1 is merged",
  ]);
  check([2], [
    ...lists.flatMap((list) => [
      `For ${list} use Terra`,
      `For ${list}, use Terra`,
      `For ${list}, please use Terra xhigh`,
      `For ${list} use Terra for both.`,
      `For ${list}, have Terra fix them`,
      `As for ${list}, go with Terra, thanks`,
      `${list}: Terra`,
      `${list} go to Terra`,
      `${list} should both wait`,
      `Use Terra for ${list}`,
      `Use Terra for ${list}, please. Thanks!`,
      `Use Terra for both ${list}`,
      `Yes, use Terra to fix ${list}`,
      `Terra for ${list}`,
      `Terra takes ${list}`,
      `Give ${list} to Terra`,
      `Put ${list} on hold`,
      `Hold ${list} for now`,
      `If possible, use Terra for ${list}`,
      `Use Terra for ${list} once PR 3 and PR 4 are merged`,
      `Once PR 3 is merged, use Terra for ${list}`,
      `Use Terra for ${list}, not PR 3`,
      `Use Terra for ${list} because they are small`,
      `Use Terra for ${list} once CI is green`,
      `Hold ${list} until tomorrow`,
    ]),
    "Use Terra for 2 or 3 days",
  ]);
});

Deno.test("formatting and links never change what a reply about two pull requests means", () => {
  const ONE = URL_OF(1), TWO = URL_OF(2);
  const choices = [
    "Use Terra for PR 1 or PR 2",
    "Use Terra for PR 2 or PR 1",
    "For PR 1 or PR 2 use Terra",
    "Hold PR 1 or PR 2",
    "Use Terra for PRs 1 or 2",
    "Use Terra for 2 or 1",
    "For PR 1 and PR 2, use Terra for the first and hold the second",
    "Once PR 1 and PR 2 are ready, use Terra for the first",
  ];
  const joint = [
    "Use Terra for PR 1 and PR 2",
    "Use Terra for PR 2 and PR 1",
    "For PR 1 and PR 2, use Terra",
    "Hold PR 1 and PR 2",
    "Use Terra for PRs 1 and 2",
    "Use Terra for PR 2, not PR 1",
    "Use Terra once PR 1 is merged",
    "Use Terra for PR 2",
  ];
  const marks: [string, string][] = [
    ["**", "**"],
    ["*", "*"],
    ["_", "_"],
    ["__", "__"],
    ["***", "***"],
    ["`", "`"],
    ["**_", "_**"],
    ["\u200b", "\u200b"],
  ];
  /** The reply with each word, each pull request, each list or all of it marked. */
  const formatted = (text: string): string[] => [
    text,
    text.replace(/ /g, "\u00a0"),
    text.replace(/ (or|and) /g, "\n$1 "),
    ...marks.flatMap(([open, close]) => {
      const mark = (words: string) => `${open}${words}${close}`;
      return [
        mark(text),
        ...[/\b(?:or|and)\b/g, /\bPRs? \d/g, /\b\d/g, /\bPRs?\b/g, /\b\w+\b/g, /PRs? \d.*\d/g]
          .map((part) => text.replace(part, mark)),
      ];
    }),
  ];
  check([], choices.flatMap(formatted));
  check([2], joint.flatMap(formatted));
  check([1], ["Hold PR 1", "Use Terra for PR 1, not PR 2"].flatMap(formatted));
  // However he writes "or", and with or without "PR" in front of each number.
  const words = ["/", " | ", ", or ", " or else ", " and/or ", " vs. ", " (or) ", ' "or" '];
  words.push(" — or — ", " or, ", " ~~or~~ ", " OR ", "\n\nor\n\n", "; or ", ", otherwise ");
  check(
    [],
    words.flatMap((word) =>
      [["PR 1", "PR 2"], ["PR 2", "PR 1"], ["#2", "#1"], ["PRs 2", "1"], ["2", "1"], [TWO, ONE]]
        .flatMap((pair) =>
          ["Use Terra for =", "For = use Terra", "Hold =", "=: Terra", "Terra takes ="]
            .map((order) => order.replace("=", pair.join(word)))
        )
    ),
  );
  // A number that is a time, an amount, a version or a list marker names no pull request.
  check([2], [
    "Use Terra for PR 2 in 1 hour",
    "Use Terra at 1:30",
    "Use Terra, version 6.1",
    "1. Use Terra",
    "Use Terra once 1 is merged",
    "Use Terra for 2, not 1",
  ]);
  /** The same list with a link after its last number, or around all of it. */
  const linked = (word: string) => [
    `PRs 1 ${word} 2 (${TWO})`,
    `PR 1 ${word} 2 (${TWO})`,
    `PRs 1 ${word} 2: ${TWO}`,
    `PRs 1 **${word}** 2 (${TWO})`,
    `PRs 1 ${word} 2 (see ${TWO})`,
    `#1 ${word} #2 (${TWO})`,
    `PR 1 (${ONE}) **${word}** PR 2 (${TWO})`,
    `[PR 1](${ONE}) _${word}_ [PR 2](${TWO})`,
    `**${ONE}** ${word} **${TWO}**`,
  ];
  const orders = ["Use Terra for =", "For = use Terra", "Hold =", "=: Terra"];
  const all = (lists: string[]) =>
    lists.flatMap((list) => orders.map((order) => order.replace("=", list)));
  check([], [
    ...all(linked("or")),
    ...all([
      `PRs 2 or 1 (${ONE})`,
      `1 or 2 (${TWO})`,
      `[PRs 1 or 2](${TWO})`,
      `[PRs 1 or 2](${ONE})`,
      `[**PRs 1** or 2](${TWO})`,
      `[1 or 2](${TWO})`,
    ]),
  ]);
  check([2], [
    ...all(linked("and")),
    ...all([`[PR 2: wait 2 or 3 minutes](${TWO})`]),
  ]);
});

Deno.test("a link's label is read like the same words without the link", () => {
  const TWO = URL_OF(2);
  /** The same words on their own, and as the label of a link to pull request 2. */
  const both = (label: string) =>
    ["Use Terra for =", "For = use Terra", "Hold =", "=: Terra"].flatMap((order) =>
      [label, `[${label}](${TWO})`, `[**${label}**](<${TWO}>)`, `**[${label}](${TWO})**`]
        .map((words) => order.replace("=", words))
    );
  check([], [
    ...[
      "PRs 2 (or 1)",
      "PR 2 (or 1)",
      "PRs 2 vs 1",
      "PRs 2 versus 1",
      "PRs 2 or else 1",
      "PRs 2, alternatively 1",
      "PRs 2 | 1",
      "#2 (or 1)",
      "#2 vs 1",
      "web-jam-tools#2 (or 1)",
      "2 (or 1)",
      "1 vs 2",
      "PR 2 and hold 1",
      "PR 2, then hold 1",
    ].flatMap(both),
    `Use Terra for PR 2 (or 1, see ${TWO})`,
    `Use Terra for PR 2 ([PRs 2 (or 1)](${TWO}))`,
    `[Use Terra for PR 2 and hold 1](${TWO})`,
    `Use Terra for the first of [PRs 1 and 2](${TWO})`,
    `For [PRs 1 and 2](${TWO}), use Terra for the first`,
    `Use Terra for [#2 (or 1)](https://github.com/WebJamApps/other/pull/2)`,
  ]);
  // A label can also rule out other work, and a title can hold any words.
  check([2], [
    `Use Terra for [PRs 1 and 2](${TWO})`,
    `Use Terra for [PR 2, not PR 1](${TWO})`,
    `Use Terra for [PR 2 instead of PR 1](${TWO})`,
    `Use Terra for [Stop retrying once the 3 logins fail](${TWO})`,
  ]);
  check([2], [
    ...[
      "PR 2",
      "PR 2: wait 2 or 3 minutes",
      "PR 2: wait 1 or 2 minutes",
      "PR 2: add 1 retry",
      "PR 2 (1 to 2 hours)",
      "PR 2, not 1",
      "PR 2: step 1",
    ].map((label) => `Use Terra for [${label}](${TWO})`),
    `Use Terra for PR 2. 1 (${URL_OF(1)}) is merged`,
  ]);
  // The first question, which he was shown before, is no different.
  check([], [`Use Terra for [PR 1 (or 2)](${URL_OF(1)})`, `Use Terra for PR 1 (or 2)`]);
});

Deno.test("an amount, a time or a numbered thing is no other pull request", () => {
  const amounts = [
    "in 1 to 2 hours",
    "in 1-2 hours",
    "in 1–2 hours",
    "in 1 or 2 hours",
    "in between 1 and 2 hours",
    "within 1 hour",
    "in 1 more hour",
    "in 1 or more hours",
    "after a 1-hour break",
    "for 1 full day",
    "at 1 pm",
    "at 1 o'clock",
    "at 1:30",
    "with 1 retry",
    "with 1 more try",
    "with 1 to 2 retries",
    "with up to 1 retry",
    "with at most 1 helper",
    "and allow 1 retry",
    "and give 1 hour",
    "and give it 1 more hour",
    "and push 1 commit",
    "and delay 1 hour",
    "and try 1 more time",
    "and do 1 more test",
    "and do 1 more review",
    "and do 1 test",
    "and run 1 more test",
    "and make 1 change",
    "with 1 change",
    "with 1 comment on the review",
    "in 1 commit",
    "and allow 1 more retry",
    "and allow 1 more test",
    "and use 1 worker for it",
    "and wait 1 second",
    "after 1 test run",
    "with 1 extra review",
    "with 1 reviewer",
    "in 1 go",
    "in 1 and a half hours",
    "on 1 January",
    "on 1/2/2027",
    "in tab 1",
    "on January 1",
    "on Jan. 1",
    "starting with step 1",
    "for $1",
  ];
  check([2], [
    ...amounts.flatMap((amount) => [
      `Use Terra for PR 2 ${amount}`,
      `Use Terra for PR 2, ${amount}`,
      `Use Terra for [PR 2](${URL_OF(2)}) ${amount}`,
      `Use Terra ${amount}`,
    ]),
    "Use Terra for PR 2, 1 retry",
    "Use Terra for PR-2, not PR-1",
    "Use Terra for PR 2, the worktree is fix-pr-1",
    "Use Terra for PR 2 - 1 to 2 hours",
    "Use Terra for PR 2 (1 retry)",
    "Hold PR 2 for 1 week",
  ]);
  // The same number still names the other pull request when it counts nothing.
  check([], [
    "Use Terra for PR 2 and hold 1",
    "Use Terra for PR 2 or 1",
    "Use Terra for PR 2 and hold 1 for 2 hours",
    "Use Terra for PR 2 and hold 1 for an hour",
    "Use Terra for PR 2 in 1 hour and hold 1",
    "Use Terra for PR 2 with 1 retry or 1",
    "Use Terra for PR 2 and let 1 run",
    "Use Terra for PR 2 and move 1 to 2 days from now",
    "Use Terra for PR 2 and let 1 retry",
    "Use Terra for PR 2 and give 1 more time",
    "Use Terra for PR 2 and allow 1 more time",
    "Use Terra for PR 2 first and 1 second",
    "Use Terra for PR 2, 1 runs on Luna",
    "Use Terra for 2 or 1 runs on Luna",
    "Use Terra for PR 2/1 runs on Luna",
    "Use Terra for PR 2 and 1 goes to Luna",
    "Use Terra for PR 2 and 1 should wait",
    "Use Terra for PR 2, hold PR-1",
    "Use Terra for PR 2 and 1 PR",
    "For 1 change the fixer to Luna",
    "For 1 comment on the review",
    "In 1 change the fixer to Luna",
    "Use Terra for PR 2. For 1 retry on Luna",
    "Use Terra for PR 2 and have 1 review it",
    "Use Terra for PR 2 and give 1 more review",
    "Use Terra for PR 2 and do 1 more time",
    "Use Terra for PR 2 and 1 more",
    "Use Terra for PR 2, 1 of them goes to Luna",
    "Use Terra for PR 2 and do 1 more carefully",
    "Hold 1 and use Terra for PR 2 in 2 hours",
  ]);
  // A direct answer for the earlier question can hold an amount too.
  check([1], [
    "Use Terra for PR 1 in 2 hours",
    "Use Terra for PR 1 in 1 to 2 hours",
    "Use Terra for PR 1 with 2 retries",
    "Use Terra for PR 1 at 2:30",
  ]);
  check([], [
    "Use Terra for PR 1 and hold 2",
    "Use Terra for PR 1, hold PR-2",
    "Use Terra for PR 1/2 runs on Luna",
  ]);
});

Deno.test("numbers with four digits are read the same way", () => {
  const link = (label: string) => `[${label}](https://github.com/${REPO}/pull/2692)`;
  check([2], [
    "Use Terra for PR 2692 in 1 to 2 hours",
    "Use Terra for PR 2692 with 1 retry",
    "Use Terra for PR 2692 with 1 change",
    "Use Terra for PR 2692 and do 1 more test",
    `Use Terra for ${link("PR 2692: wait 2 or 3 minutes")}`,
  ], [2681, 2692]);
  check([], [
    "Use Terra for PRs 2692 (or 2681)",
    `Use Terra for ${link("PRs 2692 (or 2681)")}`,
    `Use Terra for ${link("PRs 2692 vs 2681")}`,
    "Use Terra for PR 2692 and hold 2681",
    "Use Terra for PR 2692, 2681 runs on Luna",
    // One thing takes the singular, so none of these numbers counts the word after it.
    ...[
      "change the fixer to Luna",
      "comment on the review",
      "commit the fix",
      "file an issue",
      "question the reviewer",
      "model Luna",
      "line up Luna",
      "turn to Luna",
      "retry on Luna",
      "test with Luna",
      "review first",
      "step back",
    ].flatMap((order) =>
      [
        "For =",

        "In =",
        "On =",
        "Use Terra for 2692. For =",
        "Use Terra for PR 2692 and on =",
      ]
        .map((lead) => `${lead.replace("=", "2681")} ${order}`)
    ),
    "Use Terra for PR 2692 and give 2681 more hours",
    "Use Terra for PR 2692 and give 2681 more retries",
    "Use Terra for PR 2692 and limit 2681 to 2 hours",
    "Use Terra for PR 2692 and keep 2681 to 1 retry",
    "Use Terra for PR 2692 and do 2681 more carefully",
    "Use Terra for PR 2692. For 2681 more tests are needed",
    "Use Terra for PR 2692, and 2681 changes the same file",
  ], [2681, 2692]);
});

Deno.test("a number before a word such as runs is a count only where his words count something", () => {
  // Here the number is the work, and the next word says what it does.
  const does = ["runs on Luna", "runs", "tests with Luna", "fixes it on Luna", "passes", "changes"];
  const leads = [
    "make sure",
    "make sure that",
    "ensure",
    "please ensure",
    "see that",
    "check",
    "check that",
    "confirm",
    "only",
    "I think",
  ];
  const orders = leads.flatMap((lead) => does.map((word) => `${lead} = ${word}`));
  for (const [other, own, open] of [[2681, 2692, [2681, 2692]], [3, 2, [3, 2]]] as const) {
    check([], [
      `Make sure ${other} runs on Luna.`,
      `Ensure ${other} runs on Luna`,
      ...orders.map((order) => `Use Terra for PR ${own} and ${order.replace("=", `${other}`)}`),
    ], [...open]);
    check([2], [
      `Use Terra for PR ${own} with ${other} tests`,
      `Use Terra for PR ${own} with up to ${other} runs`,
      `Use Terra for PR ${own} with at most ${other} retries`,
      `Use Terra for PR ${own} and allow ${other} retries`,
      `Use Terra for PR ${own} and give it ${other} tries`,
      `Use Terra for PR ${own} after ${other} tests`,
      `Use Terra for PR ${own} once ${other} tests pass`,
      `Use Terra for PR ${own}, but hold it until ${other} reviews are done`,
      `Make sure Terra does ${other} tests`,
      `Make sure PR ${own} gets ${other} reviews on Terra`,
    ], [...open]);
  }
  // "Fix 2681 tests" can mean the tests of that work. A small number there is only a count.
  const acts = [
    "run = tests",
    "do = reviews on Luna",
    "push = fixes",
    "fix = tests",
    "fix = failures",
    "review = changes",
    "make = changes",
    "give = fixes to Luna",
    "start with = tests on Luna",
    "use Luna for = reviews",
  ];
  const act = (number: number) =>
    acts.map((words) => `Use Terra for PR 2692 and ${words.replace("=", `${number}`)}`);
  check([], act(2681), [2681, 2692]);
  check([2], act(3), [3, 2692]);
});

Deno.test("a count does not depend on the verb that asks for it", () => {
  const verbs = [
    "run",
    "execute",
    "schedule",
    "plan",
    "queue",
    "launch",
    "trigger",
    "conduct",
    "arrange",
    "carry out",
    "kick off",
    "line up",
    "quickly repeat",
    "have Luna execute",
    "tell Luna to trigger",
  ];
  const counted = ["tests", "reviews", "checks", "builds first", "more tests"];
  const orders = (items: string[], number: number, own: number) =>
    items.flatMap((verb) =>
      counted.map((thing) => `Use Terra for PR ${own} and ${verb} ${number} ${thing}`)
    );
  check([2], orders(verbs, 3, 2), [3, 2]);
  check([2], ["Use Terra for PR 2 and execute 3 tests on Luna"], [3, 2]);
  // Beside these words the number is the work, whatever it does next.
  const states = ["make sure", "ensure", "guarantee", "hope", "I hope", "maybe", "now", "task"];
  const does = ["runs on Luna", "runs", "tests with Luna", "passes", "builds first"];
  check(
    [],
    states.flatMap((lead) => does.map((act) => `Use Terra for PR 2 and ${lead} 3 ${act}`)),
    [3, 2],
  );
  // The tests can belong to work with a long number.
  check([], ["Use Terra for PR 2692 and execute 2681 tests"], [2681, 2692]);
});

Deno.test("a number that directs other work never settles this one, with or without its own question", () => {
  const other = [
    "For = use Terra",
    "For = use Terra.",
    "As for =, use Terra",
    "For =, use Terra",
    "For = switch to Terra",
    "For = let Terra fix it",
    "On = use Terra",
    "Use Terra for =",
    "Use Terra for =.",
    "Use Terra for = instead",
    "Use Terra for = and hold the rest",
    "Use Terra on =",
    "Terra for =",
    "= goes to Terra",
    "= should go to Terra",
    "Give = to Terra",
    "Hold =",
    "Let = run on Terra",
    "Make sure = runs on Terra",
    "=: Terra",
    "= - use Terra",
    "= is for Terra",
    "Terra can take =",
    "Terra should do =",
    "Terra fixes =",
    "Use Terra to fix =",
    "Use Terra to repair =",
    "Use Terra to handle =",
    "Use Terra to take =",
    "Use Terra to address =",
    "Use Terra for number =",
    "Use Terra for the = fix",
    "Use Terra for = not 2692",
    "Use Terra for =, not 2692",
    "Use Terra for = (2692 is unrelated)",
    "Use Terra for = or 2692",
    "Use Terra for 2692 or =",
    "For = or 2692 use Terra",
    "Use Terra for = right now",
    "Use Terra for =, right now",
    "Use Terra for = immediately",
    "Use Terra for = and run the tests",
    "Use Terra for = and run the tests in parallel",
    "Use Terra for = and start 3 at a time",
    "Use Terra for = and start 3 test suites in parallel",
    "Use Terra for = in parallel",
    "Use Terra for = at once",
  ];
  const replies = (number: string | number) => other.map((text) => text.replace("=", `${number}`));
  for (const number of [3, 2681]) {
    // The first list has a question about that work, and the second has none.
    for (const numbers of [[number, 2692], [1, 2692]]) {
      const wrong = [...replies(number), ...replies(`#${number}`)]
        .filter((text) => settles(text, numbers).includes(2));
      assertEquals(wrong, []);
    }
  }
  // Also refuse when 2692 is the only open question, including bare exclusions of 2692.
  const onlyQuestion = (text: string): boolean => {
    const solo: ReplyEvidence = {
      ...evidence(2, text, [1, 2692]),
      open: [evidence(2, text, [1, 2692]).open[1]],
    };
    try {
      return judgeReply(solo, {
        digest: "d",
        reply: "codex/s/2",
        fits: ["q2"],
        reading: "Terra.",
      }, AT)?.answer?.text === text;
    } catch {
      return false;
    }
  };
  for (
    const refuseSolo of [
      "Use Terra to repair 2681",
      "Use Terra to handle 2681",
      "Use Terra for 2681 (2692 is unrelated)",
      "Use Terra for PR 2681 (PR 2692 is unrelated)",
      "Use Terra for 2681 (PR 2692 is unrelated)",
      "Use Terra for PR 2681. PR 2692 is unrelated.",
      "Use Terra for 2681 or 2692",
      "Use Terra for 2692 or 2681",
      "Use Terra for 2681 or PR 2692",
      "Use Terra for PR 2681 or 2692",
      "Use Terra for PR 2692 or 2681",
      "Use Terra for PR 2692 or PR 2681",
      "Use Terra for PR 2681 or PR 2692",
      "Use Terra for 2681; 2692 can wait",
      "Use Terra for PR 2681; PR 2692 can wait",
      "Use Terra for 2681. Do not start 2692.",
      "Use Terra for 2681. Don't use Terra for 2692.",
      "Use Terra for 2681. For 2692, don't start it.",
      "Use Terra for 2681. 2692: don't start.",
      "Use Terra for PR 2681. Do not start PR 2692.",
      "Use Terra for PR 2681. Don't use Terra for PR 2692.",
      "Use Terra for PR 2681. For PR 2692, do not use Terra.",
      "Use Terra for 2681. 2692 should not start.",
      "Use Terra for 2681 not 2692",
      "Use Terra for 2681, not 2692",
      "Use Terra, not 2692",
      "Use Terra not 2692",
      "Use Terra for 2681 right now",
      "Use Terra for 2681, right now",
      "Use Terra for 2681 and run the tests in parallel",
      "Use Terra for 2681 and start 3 at a time",
      "Use Terra for 2681 and start 3 test suites in parallel",
      "Use Terra for 2681 in parallel",
      "Use Terra for 2681 at once",
    ]
  ) {
    assertEquals(onlyQuestion(refuseSolo), false, refuseSolo);
  }
  for (
    const acceptSolo of [
      "Use Terra for 2692 right now",
      "Use Terra for 2692, right now",
      "Use Terra for 2692 not 2681",
      "Use Terra for 2692, not 2681",
      "Use Terra for PR 2692, not PR 2681",
      "Use Terra for 2681 and 2692",
      "Use Terra for PR 2681 and PR 2692",
      "Use Terra to repair 2692",
      "Use Terra to handle 2692",
      "Use Terra for 2692 and run the tests in parallel",
      "Use Terra and start 3 at a time",
      "Use Terra and run 3 in parallel",
      "Use Terra and start 3 test suites in parallel",
      "Use Terra and start 3 build jobs in parallel",
      "Use Terra and start 3 PR jobs in parallel",
      "Use Terra and start 3 pull request jobs in parallel",
      "Use Terra and start 3 parallel pull request jobs",
    ]
  ) {
    assertEquals(onlyQuestion(acceptSolo), true, acceptSolo);
  }
  check([2], [
    ...replies(2692).filter((text) => !/not 2692|is unrelated|\bor\b/.test(text)),
    ...replies("#2692").filter((text) => !/not 2692|is unrelated|\bor\b/.test(text)),
    "Use Terra for 2692 not 2681",
    "Use Terra for 2692, not 2681",
    "Use Terra for 2692 right now",
    "Use Terra for 2692, right now",
    "Use Terra for 2692 and run the tests in parallel",
    "Use Terra for 2692 and hold 3",
    "For 3 and 2692 use Terra",
    "Use Terra, not 3",
    "Once 3 is merged, use Terra",
    // These count something.
    "Use Terra for 3 endpoints",
    "Use Terra for 3 new endpoints",
    "For 3 small endpoints use Terra",
    "Use Terra for 45 minutes",
    "Use Terra for 3 hours",
    "Use Terra on 3 machines",
    "Use Terra with 3 tests",
    "Use Terra and start 3 at a time",
    "Use Terra and run 3 in parallel",
    "Use Terra and start 3 test suites in parallel",
    "Use Terra and start 3 build jobs in parallel",
    "Use Terra and start 3 PR jobs in parallel",
    "Use Terra and start 3 pull request jobs in parallel",
    "Use Terra and keep 3 lanes open",
    "Use Terra in tab 3",
    "Use Terra at level 3",
    "Use Terra at 3",
    "Use Terra for the 3 endpoints",
    "Use Terra for the 3 review comments",
    "Use Terra, budget 5000 tokens",
  ], [1, 2692]);
});

Deno.test("a count can say which kind of test, review or other thing it means", () => {
  const kinds = [
    "unit test",
    "code review",
    "security check",
    "end-to-end test",
    "accessibility check",
    "code change",
  ];
  check([2], [
    ...kinds.flatMap((kind) => [
      `Use Terra for PR 2 and do 1 more ${kind}`,
      `Use Terra for PR 2 and do 1 ${kind}`,
      `Use Terra for PR 2 with 1 more ${kind}`,
      `Use Terra for PR 2 with 1 ${kind} on the laptop`,
      `Use Terra for PR 2 and 1 more ${kind}`,
    ]),
    "Use Terra for PR 2 and do 1 more careful code review",
    "Use Terra for PR 2 and do 1 more thorough review",
    "Use Terra for PR 2 and do 1 more Playwright test",
    "Use Terra for PR 2 and give it 1 more code review",
  ]);
  check([2], [
    "Use Terra for PR 2 and do 3 more unit tests",
    "Use Terra for PR 2 and do 3 unit tests",
    "Use Terra for PR 2 with 3 code reviews",
    "Use Terra for PR 2 with 3 test runs",
  ], [3, 2]);
  check([], [
    "Use Terra for PR 2 and let 1 retry",
    "Use Terra for PR 2 and let 1 code review",
    "Use Terra for PR 2 and give 1 more code review",
    "Use Terra for PR 2 and 1 more needs review",
    "Use Terra for PR 2 and 1 more should review",
    "Use Terra for PR 2 and do 1 more before review",
    "Use Terra for PR 2 and do 1 more on Luna",
    "Use Terra for PR 2 and do 1 more PR review",
    "Use Terra for PR 2 and hold 1 more carefully",
    "For 1 code review goes to Luna",
  ]);
  check([], [
    "Use Terra for PR 2692 and give 2681 more unit tests",
    "Use Terra for PR 2692. For 2681 more unit tests are needed",
    "Use Terra for PR 2692, 2681 needs code reviews",
    "Make sure 2681 unit tests on Luna",
  ], [2681, 2692]);
});

Deno.test("one direction for both, or a passing mention, still settles the one shown", () => {
  check([2], [
    "Use Terra for PR 1 and PR 2",
    "Use Terra for PR 1, PR 2 and PR 3",
    "Use Terra for PRs 1 and 2",
    "Use Terra for PR 1 and PR 2 once PR 3 is merged",
    "PR 1 and PR 2 go to Terra",
    "For PR 1 and PR 2 use Terra",
    "Hold PR 1 and PR 2",
    "Put PR 2 on hold",
    "Use Terra for PR 2, it's easier than PR 1",
    "Use Terra for PR 2 because it builds on PR 1",
    "Use Terra for PR 2 and hold PR 3",
    "Use Terra for PR 2 in 1 hour",
  ]);
});

Deno.test("a number and its own link are one pull request, and a mismatch settles neither", () => {
  // The number comes first, so that a link to other work can be put behind it.
  const pairs = [
    (number: number, link: string) => `PR ${number} (${link})`,
    (number: number, link: string) => `**PR ${number}** (${link})`,
    (number: number, link: string) => `[PR ${number}](${link})`,
    (number: number, link: string) => `[#${number}](${link})`,
    (number: number, link: string) => `[${number}](${link})`,
    (number: number, link: string) => `[PR ${number}](${link} "The fix")`,
    (number: number, link: string) => `PR ${number} ([link](${link}))`,
    (number: number, link: string) => `PR ${number} (see ${link})`,
    (number: number, link: string) => `PR ${number}: ${link}`,
    (number: number, link: string) => `PR ${number} - ${link}`,
    (number: number, link: string) => `PR ${number} <${link}>`,
    (number: number, link: string) => `web-jam-tools#${number} (${link})`,
    (number: number, link: string) => `${link} (PR ${number})`,
  ];
  for (const pair of pairs) {
    const [one, two] = [pair(1, URL_OF(1)), pair(2, URL_OF(2))];
    const [clash, other] = [pair(2, URL_OF(1)), pair(1, URL_OF(2))];
    check([1], [
      `For PR 1 use Terra, not ${two}`,
      `For ${one} use Terra, not ${two}`,
      `Use Terra for ${one}`,
      `Use Terra for ${one} once ${two} is merged`,
    ]);
    check([2], [
      `Use Terra after ${one}`,
      `Use Terra once ${one} is merged`,
      `Terra, same as ${one}`,
      `Use Terra for ${two}, not ${one}`,
    ]);
    check(
      [],
      [clash, other].flatMap((work) => [
        `Use Terra for ${work}`,
        `Use Terra after ${work}`,
        `For PR 1 use Terra, not ${work}`,
        `Hold ${work}`,
      ]),
    );
  }
  // A link behind other words keeps the words in front of those.
  check([], [
    `Use Terra after this fix (${URL_OF(1)})`,
    `Use Terra after the login fix: ${URL_OF(1)}`,
    `Use Terra after PR 1. ${URL_OF(1)}`,
    `For PR 1 use Terra, not the other one (${URL_OF(2)})`,
  ]);
});

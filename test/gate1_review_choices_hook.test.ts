// Every Gate 1 presentation offers the other model's review, and the end-of-turn hooks grade the
// reply they are handed instead of a transcript that can still end at an earlier message.
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  asksForDesignApproval,
  offersBothChoices,
} from "../hooks/lib/detect_missing_gate1_choices.ts";

const hook = (name: string) => new URL(`../hooks/${name}`, import.meta.url).pathname;
const CLEAR = hook("require-clear-communication.sh");
const CITATION = hook("require-issue-citation-titles.sh");

const ASK = "Do you approve this revision of the Director design, version 1.44.0?";
const CHOICES = "1. Approve the design.\n2. Have Astra review it first.\n\n";
const OPUS = "claude-opus-5-6";
const OPENED =
  "[design:gate1] Rendered HTML: /x.html\n[design:gate1] Gate 1 record opened: /x.json";

// deno-lint-ignore no-explicit-any
type Entry = Record<string, any>;
const user = (content: unknown): Entry => ({
  type: "user",
  ...(typeof content === "string" ? { origin: { kind: "human" } } : {}),
  message: { role: "user", content },
});
const says = (text: string, model = OPUS): Entry => ({
  type: "assistant",
  message: { role: "assistant", model, content: [{ type: "text", text }] },
});
const ran = (id: string, command: string, output: string, model = OPUS): Entry[] => [
  {
    type: "assistant",
    message: {
      role: "assistant",
      model,
      content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
    },
  },
  user([{ type: "tool_result", tool_use_id: id, content: output }]),
];

async function run(script: string, payload: Entry, entries?: Entry[]) {
  const dir = await Deno.makeTempDir();
  try {
    if (entries) {
      payload = { ...payload, transcript_path: `${dir}/transcript.jsonl` };
      await Deno.writeTextFile(
        payload.transcript_path,
        entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      );
    }
    const child = new Deno.Command("bash", {
      args: [script],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      env: { WORKFLOW_SWITCH_PATH: `${dir}/none.json` },
    }).spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
    await writer.close();
    const { code, stdout, stderr } = await child.output();
    const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    return { code, stdout: text(stdout), stderr: text(stderr) };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("only a request to approve a whole design needs the two choices", () => {
  for (
    const text of [
      ASK,
      "Do you approve version 1.43.0 of the Director design, so I can write the issue plan for you to review?",
      "Which would you like for version 1.44.0 of the Director design: approve it now, or have me start Astra here to review it first?",
      "Do you approve the design?",
      "Ready to sign off on the design?",
      "Is Gate 1 approved?",
    ]
  ) {
    // One of these names the issue plan only as the next step, so it is still a presentation.
    assertEquals(asksForDesignApproval(text), true, text);
  }
  for (
    const text of [
      "Do you approve option 3 for the Director design?",
      "Do you approve this approach for the design?",
      "Do you approve the issue plan from this design?",
      "Do you approve the force push?",
      "The design is approved.",
      'He asked "do you approve the design?" yesterday.',
      "Should I start the review?",
    ]
  ) assertEquals(asksForDesignApproval(text), false, text);
});

Deno.test("both choices must be there, in order, naming the other model", () => {
  for (
    const text of [
      CHOICES,
      "1. Approve the design.\n2. Have Astra review it first. **(Recommended)**",
      "**1. Approve** the design\n**2. Astra reviews** it first",
      "1) Approve it\n2) Have Astra review it again",
    ]
  ) assertEquals(offersBothChoices(text, ["Astra"]), true, text);
  for (
    const text of [
      "",
      "1. Approve the design.",
      "2. Have Astra review it first.",
      "1. Approve the design.\n2. Have Opus review it first.",
      "1. Have Astra review it first.\n2. Approve the design.",
      "1. Approve the design.\n2. Ask for changes.",
      "```\n1. Approve the design.\n2. Have Astra review it first.\n```",
    ]
  ) assertEquals(offersBothChoices(text, ["Astra"]), false, text);
});

Deno.test("Opus asking for approval without Astra's review is refused with the lines to add", async () => {
  const entries = [user("design it"), says("Writing the revision now.")];
  const refused = await run(CLEAR, { last_assistant_message: ASK }, entries);
  assertEquals(refused.code, 2, refused.stdout);
  assertStringIncludes(refused.stderr, "Rule 6");
  assertStringIncludes(
    refused.stderr,
    "1. Approve the design.\n    2. Have Astra review it first.",
  );
  assertEquals((await run(CLEAR, { last_assistant_message: CHOICES + ASK }, entries)).code, 0);
});

Deno.test("a presentation needs the choices even when the reply asks nothing", async () => {
  const present = ran("a", "deno task design:gate1 /d.md --changed limit", OPENED);
  const reply = { last_assistant_message: "The design is open in Chrome." };
  assertEquals((await run(CLEAR, reply, [user("go"), ...present])).code, 2);
  // The refusal itself, or a background notice, does not let the next attempt through.
  const feedback = { ...user("Stop hook feedback"), isMeta: true, origin: undefined };
  const notice = { ...user("task finished"), origin: { kind: "task-notification" } };
  const retry = [user("go"), ...present, says("The design is open."), feedback, notice];
  assertEquals((await run(CLEAR, reply, retry)).code, 2);
  // Approved since, presented in an earlier turn, refused by the command, or only read from a file.
  for (
    const entries of [
      [
        user("go"),
        ...present,
        ...ran(
          "b",
          "deno task design:gate1-approve /d.md --reply yes",
          "Gate 1 approval recorded x",
        ),
      ],
      [user("go"), ...present, says("done"), user("thanks")],
      [user("go"), ...ran("a", "deno task design:gate1 /d.md", "[design:gate1] refused")],
      [user("go"), ...ran("a", "cat notes.txt", OPENED)],
      [user("go"), ...ran("a", "deno task design:gate1-status /d.md", OPENED)],
    ]
  ) assertEquals((await run(CLEAR, reply, entries)).code, 0, JSON.stringify(entries));
});

Deno.test("each presenter offers the other model and other models offer nobody", async () => {
  const astra = { last_assistant_message: ASK, model: "gpt-6.3-astra" };
  const refused = await run(CLEAR, astra);
  assertEquals(refused.code, 2);
  assertStringIncludes(refused.stderr, "2. Have Opus review it first.");
  const other = CHOICES.replace("Astra", "Opus") + ASK;
  assertEquals((await run(CLEAR, { ...astra, last_assistant_message: other })).code, 0);
  assertEquals((await run(CLEAR, { ...astra, model: "gpt-6.1-terra" })).code, 0);
  // With no model named the offer is still required.
  assertEquals((await run(CLEAR, { last_assistant_message: ASK })).code, 2);
});

Deno.test("an unreadable transcript never drops the offer or another rule", async () => {
  const missing = { transcript_path: "/nonexistent/transcript.jsonl" };
  const both = { ...missing, last_assistant_message: "Do you approve the design? Or wait?" };
  const refused = await run(CLEAR, both);
  assertEquals(refused.code, 2);
  assertStringIncludes(refused.stderr, "Rule 1");
  assertStringIncludes(refused.stderr, "Rule 6");
  assertEquals((await run(CLEAR, { ...missing, last_assistant_message: ASK })).code, 2);
  assertEquals((await run(CLEAR, { ...missing, last_assistant_message: CHOICES + ASK })).code, 0);
});

Deno.test("both hooks grade the reply they are handed, not a transcript that lags behind it", async () => {
  const clean = "Checking the tests now.";
  for (
    const [script, bad] of [
      [CLEAR, "Should I start? Should I also push?"],
      [CITATION, "This is fixed in #263 now."],
    ]
  ) {
    // The transcript still ends at an earlier message of the same turn.
    const lagging = await run(script, { last_assistant_message: bad }, [user("go"), says(clean)]);
    assertEquals(lagging.code, 2, script);
    // An earlier bad message does not refuse a clean reply.
    const fixed = await run(script, { last_assistant_message: clean }, [user("go"), says(bad)]);
    assertEquals(fixed.code, 0, fixed.stderr);
    // Without the reply in the payload the transcript is still graded.
    assertEquals((await run(script, {}, [user("go"), says(bad)])).code, 2, script);
    assert(!(await run(script, {}, [user("go"), says(clean)])).stderr);
  }
});

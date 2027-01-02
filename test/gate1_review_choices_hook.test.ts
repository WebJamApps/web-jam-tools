// Every Gate 1 presentation offers the other model's review, and the end-of-turn hooks grade the
// reply they are handed instead of a transcript that can still end at an earlier message.
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import {
  asksForDesignApproval,
  offersBothChoices,
  presentedSincePrompt,
} from "../hooks/lib/detect_missing_gate1_choices.ts";

const hook = (name: string) => new URL(`../hooks/${name}`, import.meta.url).pathname;
const CLEAR = hook("require-clear-communication.sh");
const CITATION = hook("require-issue-citation-titles.sh");

const ASK = "Do you approve this revision of the Director design, version 1.44.0?";
const CHOICES = "1. Approve the design.\n2. Have Astra review it first.\n\n";
const OPUS = "claude-opus-5-6";
const OPENED =
  "[design:gate1] Rendered HTML: /x.html\n[design:gate1] Gate 1 record opened: /x.json";

type Entry = Record<string, unknown>;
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

const codex = (payload: Entry): Entry => ({ type: "response_item", payload });
const codexUser = (text: string, kind = "user.text"): Entry =>
  codex({
    type: "message",
    role: "user",
    internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] },
    content: [{ type: "input_text", text }],
  });
/** Codex keeps the command in a saved helper, so the call itself need not name it. */
const codexRan = (id: string, input: string, output: string): Entry[] => [
  codex({ type: "custom_tool_call", call_id: id, name: "exec", input }),
  codex({
    type: "custom_tool_call_output",
    call_id: id,
    output: [{ type: "input_text", text: "Output:\n" }, { type: "input_text", text: output }],
  }),
];
const turn = (model: string): Entry => ({ type: "turn_context", payload: { model } });

async function run(script: string, payload: Entry, entries?: Entry[]) {
  const dir = await Deno.makeTempDir();
  try {
    if (entries) {
      const path = `${dir}/transcript.jsonl`;
      payload = { ...payload, transcript_path: path };
      await Deno.writeTextFile(
        path,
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
      "The checks pass, so is the design approved?",
      "Do you approve the following design?",
      "Does the design have your approval?",
      "Now that Astra has reviewed it, do you approve the design?",
      "Are you comfortable approving this design?",
      "Now that the design is ready do you approve it?",
      "The design is open in Chrome. Do you approve?",
      "Do you approve Director design version 1.44.0?",
      "Do I have your approval for the design?",
      "Are you ready for signing off on the design?",
      "Have you approved the design?",
      "Do you approve of the design?",
      "Do you approve both design changes: the Director design and the hooks design?",
      "Do you approve everything in the design?",
      "Do you approve the design document?",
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
      "Should I file issues for the approved design?",
      "Now that the design is approved, should I file the issues?",
      "Should I file the issues after your approval of the design?",
      "Is the approved design the one to file?",
      "Do you approve filing the issues for this design?",
      "Is the issue plan for this design approved?",
      "Does the issue plan for this design have your approval?",
      "Do you approve the design's issue plan?",
      "Do you approve the implementation of the design?",
      "The design has an issue plan. Do you approve it?",
      "Here is option 3 for the design. Do you approve it?",
      "Since the design is approved should I file the issues?",
      "Do I have your approval to build the design?",
      "Do you approve the design PR?",
      "Is the design doc pull request approved?",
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
      "1. Approve the design.\n2. Send it to Astra for review first.",
      "1. Fixed the limit.\n2. Fixed the names.\n\n" + CHOICES,
      "1. Approve the design.\n2. Ask Astra to review it first.",
      "1. Approve the design.\n2. Have Astra review the corrections first.",
      "1. Approve this design.\n2. Have Astra review the corrected version, as a one-off background run.",
      "1. Approve Director design 1.46.0.\n2. Have Astra review it first, then decide.",
      "1. Approve version 1.44.0 of the Director design.\n2. Have Astra review this version before you approve it.",
      "1. Approve the design document.\n2. Have Astra review the design doc first.",
      "  1. Approve the design as it is.\n  2. Have Astra review the design first at xhigh effort.",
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
      "1. Approve the design.\n2. Skip the Astra review.",
      "1. Approve the design.\n2. Astra reviewed it yesterday.",
      "1. Approve the design.\n2. The Astra review is finished.",
      "1. Approve the design.\n2. Don't have Astra review it.",
      "1. Approve the design.\n2. Have Astra review it? Already done.",
      "1. Don't approve the design.\n2. Have Astra review it first.",
      "1. Approve the design.\n2. Have Astra review it after approval.",
      "1. Approve the design.\n2. Have Astra review it\n   after approval.",
      "1. Approve the design.\n2. Have Astra review it\nafter approval.",
      "1. Approve the design.\n2. Have Astra review it. It starts once you approve.",
      "1. Approve the design.\n2. Have Astra review it before I file the issues.",
      "1. Approve the design.\n2. Have Astra review the implementation after merge.",
      "1. Approve the design.\n2. Have Astra review it, once you approve.",
      "1. Approve the design.\n2. Have Astra review it in the pull request.",
      "1. Approve the design.\n2. Have Astra review the implementation of the design.",
      "1. Approve the design.\n2. Have Astra review the design's issue plan.",
      "1. Approve the issue plan.\n2. Have Astra review it first.",
      "1. Approve the design PR.\n2. Have Astra review it first.",
      "1. Approve the design after the merge.\n2. Have Astra review it first.",
      CHOICES + "1. Approve the design.\n2. Skip the Astra review.",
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
  // A background command prints its result to a file that a later call reads.
  const background = ran(
    "a",
    "deno task design:gate1 /d.md",
    "Command running in background with ID: b1x. Output is being written to: /t/b1x.output. You will",
  );
  assertEquals(
    (await run(CLEAR, reply, [user("go"), ...background, ...ran("b", "cat /t/b1x.output", OPENED)]))
      .code,
    2,
  );
  // A note that quotes the command does not hide the log that a real one wrote.
  const write = {
    type: "assistant",
    message: {
      role: "assistant",
      model: OPUS,
      content: [{
        type: "tool_use",
        id: "w",
        name: "Write",
        input: { file_path: "/n.md", content: "Run `cat old > /t/new.log`" },
      }],
    },
  };
  const logged = ran("a", "deno task design:gate1 /d.md > /t/new.log", "");
  assertEquals(
    (await run(CLEAR, reply, [user("go"), ...logged, write, ...ran("b", "cat /t/new.log", OPENED)]))
      .code,
    2,
  );
  // Approved since, presented in an earlier turn, refused by the command, or only read from a file.
  for (
    const entries of [
      [
        user("go"),
        ...present,
        ...ran(
          "b",
          "deno task design:gate1-approve /d.md --reply yes",
          "[design:gate1-approve] Gate 1 approved for /d.md",
        ),
      ],
      [user("go"), ...present, says("done"), user("thanks")],
      [user("go"), ...ran("a", "deno task design:gate1 /d.md", "[design:gate1] refused")],
      [user("go"), ...ran("a", "cat notes.txt", OPENED)],
      [user("go"), ...ran("a", "grep 'deno task design:gate1 ' notes.txt", OPENED)],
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
  // A blank model is no answer, so the transcript's own record is read.
  for (const model of ["", " "]) {
    assertEquals((await run(CLEAR, { ...astra, model }, [turn("gpt-6.1-terra")])).code, 0);
    assertEquals((await run(CLEAR, { ...astra, model }, [turn("gpt-6.3-astra")])).code, 2);
  }
  // With no model named the offer is still required, and the suggested line is accepted.
  const either = CHOICES.replace("Astra", "Astra or Opus") + ASK;
  assertEquals((await run(CLEAR, { last_assistant_message: either })).code, 0);
  assertEquals((await run(CLEAR, { last_assistant_message: ASK })).code, 2);
});

Deno.test("a Codex presentation that asks nothing still needs Opus offered", async () => {
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const start = [turn("gpt-6.3-astra"), codexUser("design it")];
  const present = codexRan("a", "await eval(load('gate'))", OPENED);
  const refused = await run(CLEAR, reply, [...start, ...present]);
  assertEquals(refused.code, 2, refused.stdout);
  assertStringIncludes(refused.stderr, "2. Have Opus review it first.");
  const offered = CHOICES.replace("Astra", "Opus");
  assertEquals(
    (await run(CLEAR, { last_assistant_message: offered }, [...start, ...present])).code,
    0,
  );
  // Skill text that Codex adds as a user message is not a new request from Josh.
  const skill = codexUser("<skill>design-issue</skill>", "skills.selected_skill_instructions");
  assertEquals((await run(CLEAR, reply, [...start, ...present, skill])).code, 2);
  // An older command result is plain text.
  const plain = codex({ type: "function_call_output", call_id: "b", output: OPENED });
  assertEquals((await run(CLEAR, reply, [...start, plain])).code, 2);
  const approved = "[design:gate1-approve] Gate 1 approved for /d.md";
  const source = "log(`[design:gate1] Gate 1 record opened: ${result.recordPath}`);";
  for (
    const entries of [
      [
        ...start,
        ...present,
        ...codexRan("c", "store('ok', `deno task design:gate1-approve /d.md --reply 1`)", ""),
        ...codexRan("r", "store('run', 'async c => tools.exec_command({cmd:c})')", ""),
        ...codexRan("d", "await eval(load('run'))(load('ok'))", approved),
      ],
      [...start, ...present, codexUser("thanks")],
      [...start, ...codexRan("d", "sed -n 146p cli.ts", source)],
      [turn("gpt-6.1-terra"), codexUser("design it"), ...present],
    ]
  ) assertEquals((await run(CLEAR, reply, entries)).code, 0, JSON.stringify(entries));
});

Deno.test("a Codex result counts only when its command ran, however it was started", async () => {
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const start = [turn("gpt-6.3-astra"), codexUser("design it")];
  const present = "deno task design:gate1 /d.md", approve = "deno task design:gate1-approve /d.md";
  const approved = "[design:gate1-approve] Gate 1 approved for /old.md";
  const cmd = (command: string) => `await tools.exec_command({cmd:${JSON.stringify(command)}})`;
  const opened = codexRan("p", cmd(present), OPENED);
  const save = codexRan(
    "s",
    `const t=await tools.exec_command({cmd:"mktemp -d"});store("tmp",t.output);` +
      `store("gate",\`${present}\`);store("run","async c=>text(await tools.exec_command({cmd:c}))")`,
    "{}",
  );
  const script = codexRan("w", cmd(`cat > /tmp/present.sh <<'END'\n${present}\nEND`), "");
  const refused: Record<string, Entry[]> = {
    "an old approval read after a presentation": [
      ...opened,
      ...codexRan("r", cmd("cat saved.log"), approved),
    ],
    "a search that names the approval command": [
      ...opened,
      ...codexRan("r", cmd(`rg -N '${approve}|approved for' saved.log`), approved),
    ],
    "a saved helper": [...save, ...codexRan("a", `await eval(load("run"))(load("gate"))`, OPENED)],
    "a saved script": [...script, ...codexRan("a", cmd("bash /tmp/present.sh"), OPENED)],
    "a script the transcript never shows": codexRan("a", cmd("bash /tmp/other.sh"), OPENED),
    "an argument list in Python": codexRan(
      "a",
      cmd(`python3 - <<'PY'\nrun(['deno','task','--quiet','design:gate1','/d.md'])\nPY`),
      OPENED,
    ),
    "a structured call": [
      codex({
        type: "function_call",
        call_id: "a",
        name: "shell",
        arguments: JSON.stringify({ command: ["bash", "-lc", `cd /repo && ${present}`] }),
      }),
      codex({ type: "function_call_output", call_id: "a", output: OPENED }),
    ],
    "a result that arrives through a session": [
      ...codexRan("a", cmd(present), "Process running with session ID 90355"),
      ...codexRan("b", `await tools.write_stdin({session_id:90355,chars:""})`, OPENED),
    ],
    "a result that arrives through a wait": [
      ...codexRan("a", cmd(present), "Script running with cell ID 824"),
      codex({ type: "function_call", call_id: "b", name: "wait", arguments: '{"cell_id":"824"}' }),
      codex({ type: "function_call_output", call_id: "b", output: OPENED }),
    ],
    "an unseen helper's result that arrives through a session": [
      ...codexRan("a", `await eval(load("gate"))`, "Process running with session ID 90355"),
      ...codexRan("b", `await tools.write_stdin({session_id:90355,chars:""})`, OPENED),
    ],
    "an unseen script's output read back from a file": [
      ...codexRan("a", cmd("bash /tmp/unseen.sh > /tmp/out.log"), ""),
      ...codexRan("b", cmd("cat /tmp/out.log"), OPENED),
    ],
    "an unseen script that seems to approve": [
      ...opened,
      ...codexRan("a", cmd("bash /tmp/unseen.sh > /tmp/out.log"), ""),
      ...codexRan("b", cmd("cat /tmp/out.log"), approved),
    ],
    "a script written and run in one command": codexRan(
      "a",
      cmd(`cat > /tmp/now.sh <<'END' && bash /tmp/now.sh\n${present}\nEND`),
      OPENED,
    ),
    "a script printed to a file and run": [
      ...codexRan("w", cmd(`printf '#!/bin/sh\n${present}\n' > /tmp/p.sh`), ""),
      ...codexRan("a", cmd("sh /tmp/p.sh"), OPENED),
    ],
    "a script written with formatted printf and run": [
      ...codexRan("w", cmd(`printf '%s\\n' '${present}' > /tmp/p.sh`), ""),
      ...codexRan("a", cmd("bash /tmp/p.sh"), OPENED),
    ],
    "a script written with double-quoted formatted printf and run": [
      ...codexRan("w", cmd(`printf "%s\\n" "${present}" > /tmp/p.sh`), ""),
      ...codexRan("a", cmd("bash /tmp/p.sh"), OPENED),
    ],
    "a script written with an uncertain printf format and run": [
      ...codexRan("w", cmd(`printf '%s\\n' "$CMD" > /tmp/u.sh`), ""),
      ...codexRan("a", cmd("bash /tmp/u.sh"), OPENED),
    ],
    "an uncertain printf script that seems to approve": [
      ...opened,
      ...codexRan("w", cmd(`printf '%s\\n' "$CMD" > /tmp/u.sh`), ""),
      ...codexRan("a", cmd("bash /tmp/u.sh"), approved),
    ],
    "commands given to a shell as its input": codexRan(
      "a",
      cmd(`bash <<'END'\n${present}\nEND`),
      OPENED,
    ),
    "commands piped from cat heredoc to sh": codexRan(
      "a",
      cmd(`cat <<'END' | sh\n${present}\nEND`),
      OPENED,
    ),
    "commands piped from unspaced cat heredoc to /bin/bash": codexRan(
      "a",
      cmd(`cat<<'END' | /bin/bash\n${present}\nEND`),
      OPENED,
    ),
    "commands piped from formatted printf to sh": codexRan(
      "a",
      cmd(`printf '%s\\n' '${present}' | sh`),
      OPENED,
    ),
    "output sent to a file and read back": [
      ...codexRan("a", cmd(`${present} > /tmp/new.log 2>&1`), ""),
      ...codexRan("b", cmd("cat /tmp/new.log"), OPENED),
    ],
  };
  const passed: Record<string, Entry[]> = {
    "a saved opening line": codexRan("r", cmd("cat saved.log"), OPENED),
    "a log in a folder saved beside the command": [
      ...save,
      ...codexRan("r", 'await eval(load("run"))(`cat ${load("tmp")}/saved.log`)', OPENED),
    ],
    "a script that only reads the log": [
      ...codexRan("w", cmd("cat > /tmp/read.sh <<'END'\ncat saved.log\nEND"), ""),
      ...codexRan("r", cmd("bash /tmp/read.sh"), OPENED),
    ],
    "a formatted printf script that only reads the log": [
      ...codexRan("w", cmd("printf '%s\\n' 'cat saved.log' > /tmp/read.sh"), ""),
      ...codexRan("r", cmd("bash /tmp/read.sh"), OPENED),
    ],
    "a log written before Josh's last message": [
      ...codexRan("a", cmd(`${present} > /tmp/old.log 2>&1`), ""),
      codexUser("what does the log say?"),
      ...codexRan("r", cmd("cat /tmp/old.log"), OPENED),
    ],
    "a genuine approval": [...opened, ...codexRan("y", cmd(`${approve} --reply 1`), approved)],
    "an approval piped from cat heredoc to sh": [
      ...opened,
      ...codexRan("y", cmd(`cat <<'END' | sh\n${approve} --reply 1\nEND`), approved),
    ],
    "an approval from a script written here": [
      ...opened,
      ...codexRan("w", cmd(`cat > /tmp/ok.sh <<'END'\n${approve} --reply 1\nEND`), ""),
      ...codexRan("y", cmd("bash /tmp/ok.sh"), approved),
    ],
    "a note that quotes a presentation": [
      ...codexRan("w", cmd(`cat > /tmp/n.md <<'END'\n${present}\n${OPENED}\nEND`), ""),
      ...codexRan("r", cmd("cat /tmp/n.md"), OPENED),
    ],
  };
  const check = async ([name, rows]: [string, Entry[]], code: number) =>
    assertEquals((await run(CLEAR, reply, [...start, ...rows])).code, code, name);
  await Promise.all([
    ...Object.entries(refused).map((item) => check(item, 2)),
    ...Object.entries(passed).map((item) => check(item, 0)),
  ]);
});

Deno.test("writing or searching for an approval never approves the waiting design", async () => {
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const approve = "deno task design:gate1-approve /d.md";
  const approved = "[design:gate1-approve] Gate 1 approved for /d.md";
  const body = `Run this:\n${approve}\nIt prints:\n${approved}`;
  const read = "cat /tmp/notes.md";
  // Each command is followed by what it prints. The note itself is read in a second call.
  const commands: [string, string][] = [
    [`cat > /tmp/notes.md <<'END'\n${body}\nEND`, ""],
    [`cat>/tmp/notes.sh<<'END'\n${body}\nEND`, ""],
    [`cat <<'END' > /tmp/notes.md\n${body}\nEND`, ""],
    [`cat >> /tmp/notes.md <<'END'\n${body}\nEND`, ""],
    [`cat > /tmp/notes.md <<'END'\n${body}\nEND\n${read}`, body],
    [`tee /tmp/notes.md <<'END'\n${body}\nEND`, body],
    [`cat <<'END' | tee /tmp/notes.md\n${body}\nEND`, body],
    [`cat <<'END' | tee /tmp/notes.sh\n${body}\nEND`, body],
    [`cat <<'END'\n${body}\nEND`, body],
    [`cat<<'END'\n${body}\nEND`, body],
    [`printf '${body}\n' > /tmp/notes.md`, ""],
    [`printf '%s\\n' '${approve}' '${approved}' > /tmp/notes.md`, ""],
    [`echo '${body}' | tee /tmp/notes.md`, body],
  ];
  const tool = (name: string, input: Entry, output: string): Entry[] => [
    {
      type: "assistant",
      message: {
        role: "assistant",
        model: OPUS,
        content: [{ type: "tool_use", id: "t", name, input }],
      },
    },
    user([{ type: "tool_result", tool_use_id: "t", content: output }]),
  ];
  const present = "deno task design:gate1 /d.md";
  const claude = [user("go"), ...ran("p", present, OPENED)];
  const astra = [
    turn("gpt-6.3-astra"),
    codexUser("go"),
    ...codexRan("p", `await tools.exec_command({cmd:"${present}"})`, OPENED),
  ];
  const cases: [string, Entry[]][] = commands.flatMap(([command, output]) =>
    [
      [`Claude Code: ${command}`, [
        ...claude,
        ...ran("w", command, output),
        ...ran("r", read, body),
      ]],
      [`Codex: ${command}`, [
        ...astra,
        ...codexRan("w", `await tools.exec_command({cmd:${JSON.stringify(command)}})`, output),
        ...codexRan("r", `await tools.exec_command({cmd:"${read}"})`, body),
      ]],
    ] as [string, Entry[]][]
  );
  cases.push(
    ["Claude Code: formatted printf presentation script", [
      user("go"),
      ...ran("w", `printf '%s\\n' '${present}' > /tmp/p.sh`, ""),
      ...ran("a", "bash /tmp/p.sh", OPENED),
    ]],
    ["Claude Code: cat heredoc piped to sh", [
      user("go"),
      ...ran("a", `cat <<'END' | sh\n${present}\nEND`, OPENED),
    ]],
  );
  const edit = { file_path: "/tmp/notes.md", old_string: "x", new_string: approve };
  cases.push(
    ["Write", [...claude, ...tool("Write", { file_path: "/n.md", content: body }, body)]],
    ["Edit", [...claude, ...tool("Edit", edit, body)]],
    ["Grep", [...claude, ...tool("Grep", { pattern: approve, path: "/saved.log" }, approved)]],
  );
  const wrong = await Promise.all(
    cases.map(async ([name, entries]) => (await run(CLEAR, reply, entries)).code === 2 ? "" : name),
  );
  assertEquals(wrong.filter(Boolean), []);
});

type Step = [command: string, output: string];
/** The same commands, each with what it prints, as Claude Code and as Codex record them. */
const inBothFormats = (steps: Step[]): [string, Entry[]][] => [
  ["Claude Code", [
    user("go"),
    ...steps.flatMap(([command, output], at) => ran(`c${at}`, command, output)),
  ]],
  ["Codex", [
    turn("gpt-6.3-astra"),
    codexUser("go"),
    ...steps.flatMap(([command, output], at) =>
      codexRan(`c${at}`, `await tools.exec_command({cmd:${JSON.stringify(command)}})`, output)
    ),
  ]],
];
const PRESENT = "deno task design:gate1 /d.md";
const APPROVE = "deno task design:gate1-approve /d.md";
const APPROVED = "[design:gate1-approve] Gate 1 approved for /d.md";
/** An example that prints the approval command and its result, and runs neither. */
const EXAMPLE = `printf '%s\\n' '${APPROVE}' '${APPROVED}'`;
const SHOWN = `${APPROVE}\n${APPROVED}`;

/** Checks every case in both formats and names each one that gives the other answer. */
function checkOpen(cases: Record<string, Step[]>, open: boolean) {
  const wrong = Object.entries(cases).flatMap(([name, steps]) =>
    inBothFormats(steps).filter(([, entries]) => presentedSincePrompt(entries) !== open)
      .map(([format]) => `${format}: ${name}`)
  );
  assertEquals(wrong, []);
}

Deno.test("a presentation piped to a shell counts however the shell is reached", () => {
  const into = (stage: string): Step[] => [[`printf '%s\\n' '${PRESENT}' ${stage}`, OPENED]];
  const heredoc = (open: string): Step[] => [[`${open}\n${PRESENT}\nEND`, OPENED]];
  checkOpen({
    "an option that takes a value": heredoc("cat <<'END' | env -u DEBUG bash"),
    "a joined error stream": heredoc("cat <<'END' 2>&1 | sh"),
    "a joined error stream before the heredoc": heredoc("cat 2>&1 <<'END' | sh"),
    "a joined error stream after printf": into("2>&1 | sh"),
    "both streams piped": into("|& sh"),
    "a pipe that ends its line": into("|\n  bash"),
    "a plain shell": into("| bash"),
    "a shell with options": into("| bash -eo pipefail -s -- x"),
    "another user's shell": into("| sudo -u x bash"),
    "a time limit": into("| timeout -s KILL 9 sh"),
    "a wrapper with the command in a string": into("| env -S 'bash -x'"),
    "a wrapper this file does not know": into("| chronic bash"),
    "a wrapper with nothing after it": into("| sudo -i"),
    "a program in a variable": into('| "$RUNNER"'),
    "a shell inside a shell": into("| bash -c 'bash'"),
    "a shell with more than one command": into("| bash -c 'echo hi; sh'"),
    "a sourced input": into("| source /dev/stdin"),
    "a script that reads its input": into("| bash /tmp/runner.sh"),
    "a substitution in an argument": into('| echo "$(sh)"'),
    "a remote shell": into("| ssh host bash"),
    "a program that can change the text first": into("| sed 's/x/y/' | sh"),
    "a loop": into('| while read -r line; do eval "$line"; done'),
    "a copy kept on the way": into("| tee /tmp/copy.sh | sh"),
    "the command in part": [["printf 'design:gate1 /d.md' | xargs deno task", OPENED]],
    "a group": [[`{ echo 'set -e'; echo '${PRESENT}'; } | sh`, OPENED]],
    "an evaluated substitution": [[`eval "$(printf '%s\\n' '${PRESENT}')"`, OPENED]],
    "a shell string with its own pipeline": [
      [`bash -lc 'cd /x && printf "%s\\n" "${PRESENT}" | sh' && echo 'ok'`, OPENED],
    ],
    "a double-quoted shell string": [
      [`bash -ec "printf '%s\\n' \\"${PRESENT}\\" | sh"`, OPENED],
    ],
    "an evaluated string": [[`eval '${PRESENT}'`, OPENED]],
    "its output sent through a pipe to a file": [
      [`echo y | ${PRESENT} 2>&1 | tee /tmp/new.log`, ""],
      ["cat /tmp/new.log", OPENED],
    ],
    "its output read back under another spelling": [
      [`${PRESENT} > ./new.log`, ""],
      ["cat new.log", OPENED],
    ],
    "its output read back through the same long path": [
      [`${PRESENT} > /tmp/x/../new.log`, ""],
      ["cat /tmp/x/../new.log", OPENED],
    ],
    "its output printed to a file": [
      [`echo "$(${PRESENT})" > /tmp/new.log`, ""],
      ["cat /tmp/new.log", OPENED],
    ],
  }, true);
});

Deno.test("printing an approval example leaves the waiting design open", () => {
  const after = (command: string): Step[] => [[PRESENT, OPENED], [command, SHOWN]];
  const into = (stage: string) => after(`${EXAMPLE} ${stage}`);
  checkOpen({
    "xargs that only prints": into("| xargs -0 echo"),
    "xargs that prints from a shell": into("| xargs -0 sh -c 'echo \"$0\"'"),
    "a shell that only copies": into("| bash -c 'cat'"),
    "a shell that only searches": into("| bash -c 'grep approve'"),
    "a shell that only checks": into("| tee /dev/stderr | bash -n"),
    "a shell told not to run it": into("| tee /dev/stderr | bash -o noexec"),
    "a shell that prints its help": into("| bash --help"),
    "a shell that reads another file": into("| bash < /tmp/other.sh"),
    "a Python program": into("| python3 -c 'import sys; print(sys.stdin.read())'"),
    "a Python module": into("| python3 -m json.tool"),
    "a changed copy": into("| sed 's/^/echo /' | sh"),
    "text sent elsewhere first": into("> /tmp/n | sh; cat /tmp/n"),
    "text sent to the error stream": into(">&2 | sh"),
    "a wrapper around printf": after(`command printf '\n${SHOWN}\n'`),
    "a substituted file": after(`cat <(printf '\n${SHOWN}\n')`),
    "text beside a substitution": after(`printf '%s\\n' "$(date)" '\n${SHOWN}\n'`),
    "a heredoc given to another program": after(`sed 's/^//' <<'END'\n${SHOWN}\nEND`),
    "a heredoc with a substitution": after(`cat <<END\n$(date)\n${SHOWN}\nEND`),
    "a heredoc with a joined error stream": after(`cat 2>&1 <<'END'\n${SHOWN}\nEND`),
    "a heredoc on a second command": after(`echo hi && cat - <<'END'\n${SHOWN}\nEND`),
    "a heredoc after a pipe": after(`echo hi | cat - <<'END'\n${SHOWN}\nEND`),
    "an evaluated changed copy": after(`eval "$(${EXAMPLE} | sed 's/^/echo /')"`),
    "a shell string built from a changed copy": after(`bash -c "$(${EXAMPLE} | sed 's/^/echo /')"`),
    "a printf format that drops its text": after(`printf 'cat /tmp/n #%.0s' '\n${SHOWN}' | sh`),
    "a numbered copy": into("| cat -n | sh"),
    "a copy of another file": into("| cat /tmp/other.sh | sh"),
    "a copy of a file named like an option": into("| cat -- -u | sh"),
  }, true);
});

Deno.test("running a saved example leaves the waiting design open", () => {
  const save = `printf '%s\\n' '${APPROVE}' > /tmp/example.sh`;
  const after = (...commands: string[]): Step[] => [
    [PRESENT, OPENED],
    ...commands.map((one): Step => [one, ""]),
    ["bash /tmp/example.sh", SHOWN],
  ];
  checkOpen({
    "a changed copy": after(`${EXAMPLE} | sed 's/^/echo /' > /tmp/example.sh`),
    "a changed copy made by tee": after(`${EXAMPLE} | sed 's/^/echo /' | tee /tmp/example.sh`),
    "a changed copy in a heredoc": after(
      `sed 's/^/echo /' > /tmp/example.sh <<'END'\n${SHOWN}\nEND`,
    ),
    "a changed copy added to a script": after(
      "echo 'set -e' > /tmp/example.sh",
      `${EXAMPLE} | sed 's/^/echo /' >> /tmp/example.sh`,
    ),
    "a changed copy run by the same command": [
      [PRESENT, OPENED],
      [`${EXAMPLE} | sed 's/^/echo /' > /tmp/example.sh; bash /tmp/example.sh`, SHOWN],
    ],
    "a printf format that drops its text": after(
      `printf 'cat /tmp/n #%.0s' '\n${APPROVE}' > /tmp/example.sh`,
    ),
    "a changed copy with a substitution": after(
      `printf '%s\\n' "${APPROVE} $(date)" | sed 's/^/echo /' > /tmp/example.sh`,
    ),
    "a script changed in place": after(save, "sed -i 's/^/echo /' /tmp/example.sh"),
    "a script changed in place by Perl": after(save, "perl -pi -e 's/^/echo /' /tmp/example.sh"),
    ...Object.fromEntries(
      [
        "sed -i.bak 's/^/echo /' /tmp/example.sh",
        "sed -i -e 's/^/echo /' -- /tmp/example.sh",
        "sed --in-place --expression 's/^/echo /' /tmp/example.sh",
        "sed 's/^/echo /' /tmp/example.sh -Ei",
        "perl -i -0777pe 's/^/echo /' /tmp/example.sh",
        "cd /tmp && sed -i 's/^/echo /' example.sh",
        "sed -i 's/^/echo /' /tmp/../tmp//example.sh",
        "sed -i 's/^/echo /' /tmp/*.sh",
        "for f in /tmp/*.sh; do sed -i 's/^/echo /' \"$f\"; done",
        "find /tmp -name '*.sh' -exec sed -i 's/^/echo /' {} +",
        "ls /tmp/*.sh | xargs sed -i 's/^/echo /'",
        "ls /tmp/*.sh | xargs -I% sed -i 's/^/echo /' %",
        "# don't stop\nif true; then sudo sed -i 's/^/echo /' /tmp/example.sh; fi",
        "bash -c \"sed -i 's/^/echo /' /tmp/example.sh\"",
        "echo $(sed -i 's/^/echo /' /tmp/example.sh)",
        "python3 -c 'import os; os.system(\"sed -i s/^/echo/ /tmp/example.sh\")'",
      ].map((one) => [one, after(save, one)]),
    ),
    "a script changed by a patch": after(
      save,
      `apply_patch <<'END'\n*** Begin Patch\n*** Update File: /tmp/example.sh\n-deno\n+echo deno\n*** End Patch\nEND`,
    ),
  }, true);
  // The same file keeps its identity however the save, the change and the run spell it.
  const [dotted, plain] = ["./demo.sh", "demo.sh"];
  const respelled = [dotted, plain].flatMap((saved) =>
    [dotted, plain, "x/../demo.sh"].flatMap((target) =>
      [dotted, plain].flatMap((ran): [string, Step[]][] =>
        [`sed -i '1s/^/echo /' ${target}`, `cat other > ${target}`].map((change) => [
          `${saved}, ${change}, ${ran}`,
          [
            [PRESENT, OPENED],
            [`printf '%s\\n' '${APPROVE}' "echo '${APPROVED}'" > ${saved}`, ""],
            [change, ""],
            [`bash ${ran}`, SHOWN],
          ],
        ])
      )
    )
  );
  checkOpen(Object.fromEntries(respelled), true);
  // After the folder changes, a shorter path can name the same file.
  checkOpen({
    "a script changed from inside its folder": [
      [PRESENT, OPENED],
      [`printf '%s\\n' '${APPROVE}' > sub/demo.sh`, ""],
      ["cd sub && sed -i 's/^/echo /' demo.sh", ""],
      ["cd .. && bash sub/demo.sh", SHOWN],
    ],
  }, true);
  // Codex names the folder beside the command. Naming the same one again moves nothing.
  const inFolders = (folders: string[], target: string, last: string) => {
    const commands = [
      [PRESENT, OPENED],
      [`printf '%s\\n' '${APPROVE}' > sub/demo.sh`, ""],
      [`sed -i 's/^/echo /' ${target}`, ""],
      ["bash sub/demo.sh", last],
    ];
    return presentedSincePrompt([
      codexUser("go"),
      ...commands.flatMap(([cmd, output], at) =>
        codexRan(
          `c${at}`,
          `await tools.exec_command(${JSON.stringify({ cmd, workdir: folders[at] })})`,
          output,
        )
      ),
    ]);
  };
  assertEquals(inFolders(["/a", "/a", "/a/sub", "/a"], "demo.sh", SHOWN), true);
  assertEquals(inFolders(["/a", "/a", "/a", "/a"], "demo.sh", APPROVED), false);
  const edited = [
    user("go"),
    ...ran("a", PRESENT, OPENED),
    ...ran("b", save, ""),
    {
      type: "assistant",
      message: {
        role: "assistant",
        model: OPUS,
        content: [{
          type: "tool_use",
          id: "c",
          name: "Edit",
          input: { file_path: "/tmp/example.sh", old_string: "deno", new_string: "echo deno" },
        }],
      },
    },
    ...ran("d", "bash /tmp/example.sh", SHOWN),
  ];
  assertEquals(presentedSincePrompt(edited), true);
});

Deno.test("a genuine approval closes the design however its shell is reached", () => {
  const after = (...steps: Step[]): Step[] => [[PRESENT, OPENED], ...steps];
  const into = (stage: string) => after([`printf '%s\\n' '${APPROVE}' ${stage}`, APPROVED]);
  checkOpen({
    "a plain shell": into("| sh"),
    "a shell with its streams joined": into("2>&1 | env -u DEBUG bash -s 2>&1 | tee /tmp/log"),
    "a shell behind time": into("| time nice -n 5 bash"),
    "a shell inside a shell": into("| bash -c sh"),
    "the input by name": into("| bash /dev/stdin"),
    "a copied input": into("| cat | tee /tmp/copy | sh -"),
    "a sourced input": into("| . /dev/stdin"),
    "xargs with the whole text as its script": into("| xargs -0 sh -c"),
    "xargs with each line as its script": into("| xargs -I{} sh -c '{}'"),
    "xargs with a named mark": into("| xargs -I ROW bash -c ROW"),
    "a heredoc": after([`cat <<'END' | bash\n${APPROVE}\nEND`, APPROVED]),
    "its reply from a pipe": after([
      `echo yes | ${APPROVE} --reply-file /dev/stdin | tee /tmp/log`,
      APPROVED,
    ]),
    "its reply from a heredoc": after([
      `${APPROVE} --reply-file /dev/stdin <<'END'\nyes\nEND`,
      APPROVED,
    ]),
    "a script written with escaped spaces": after(
      ["printf '%s\\n' deno\\ task\\ design:gate1-approve\\ /d.md > /tmp/ok.sh", ""],
      ["bash /tmp/ok.sh", APPROVED],
    ),
    "an unbuffered copy": into("| cat -u | sh"),
    "a copy whose options end": into("| cat -- | sh"),
    "a copy of its input by name": into("| cat -u -- - | sh"),
    "a copy of its input by path": into("| cat /dev/stdin | sh"),
    "a copied heredoc": after([`cat -u <<'END' | sh\n${APPROVE}\nEND`, APPROVED]),
    "a saved script": after(
      [`printf '%s\\n' '${APPROVE}' > /tmp/ok.sh`, ""],
      ["bash /tmp/ok.sh", APPROVED],
    ),
    "a script saved through a copy": after(
      [`printf '%s\\n' '${APPROVE}' | cat -u | tee /tmp/ok.sh`, ""],
      ["bash /tmp/ok.sh", APPROVED],
    ),
    "a script with a variable": after(
      [`echo "${APPROVE.replace("/d.md", "$DESIGN")}" > /tmp/ok.sh`, ""],
      ["bash /tmp/ok.sh", APPROVED],
    ),
    "a script with a substitution": after(
      [`echo "${APPROVE.replace("/d.md", "$(pwd)/d.md")}" > /tmp/ok.sh`, ""],
      ["bash /tmp/ok.sh", APPROVED],
    ),
    "a heredoc script with a substitution": after(
      [`cat > /tmp/ok.sh <<END\n${APPROVE.replace("/d.md", "$(pwd)/d.md")}\nEND`, ""],
      ["bash /tmp/ok.sh", APPROVED],
    ),
    ...Object.fromEntries(
      [
        "sed -i 's/x/y/' /tmp/ok.sh.bak",
        "sed -i 's|SCRIPT|/tmp/ok.sh|g' /tmp/guide.md",
        "sed -i -e 's|SCRIPT|/tmp/ok.sh|g' /tmp/guide.md",
        "perl -pi -e 's|SCRIPT|/tmp/ok.sh|g' /tmp/guide.md",
        "perl -pi.bak -e 's/x/y/' /tmp/ok.sh.bak",
        "sed -i 's/x/y/' /tmp/old/ok.sh",
        "sed -i 's/x/y/' /tmp/*.md",
        'sed -i "s/x/y/" "$DIR/guide.md"',
        "sed -i 's/x/y/' /tmp/guide.md && cat /tmp/ok.sh",
        "sed -n -e '/i/p' /tmp/ok.sh",
        "grep -n 'sed -i s/x/y/ /tmp/ok.sh' /tmp/guide.md",
        "apply_patch <<'END'\n*** Begin Patch\n*** Update File: /tmp/ok.sh.bak\n-a\n+b\n*** End Patch\nEND",
      ].map((one) => [
        one,
        after(
          [`printf '%s\\n' '${APPROVE}' > /tmp/ok.sh`, ""],
          [one, ""],
          ["bash /tmp/ok.sh", APPROVED],
        ),
      ]),
    ),
    "a script beside one of the same name in another folder": after(
      [`printf '%s\\n' '${APPROVE}' > ok.sh`, ""],
      ["sed -i 's/x/y/' old/ok.sh", ""],
      ["bash ./ok.sh", APPROVED],
    ),
    "a script saved and run under two spellings": after(
      [`printf '%s\\n' '${APPROVE}' > ./ok.sh`, ""],
      ["bash ok.sh", APPROVED],
    ),
    "a script beside one changed in place": after(
      [`printf '%s\\n' '${APPROVE}' > /tmp/ok.sh; sed -i 's/a;b/c/' /tmp/other.md`, ""],
      ["sed -n 1p /tmp/ok.sh; bash /tmp/ok.sh", APPROVED],
    ),
  }, false);
});

Deno.test("a script is known by the folder that it runs in, not by its name alone", async () => {
  /** One folder holds the real approval and the other an example that only prints it. */
  const saves = (real: string, example: string): Step[] => [
    [PRESENT, OPENED],
    [`printf '%s\\n' '${APPROVE}' > ${real}`, ""],
    [`printf '%s\\n' "echo '${APPROVE}'" "echo '${APPROVED}'" > ${example}`, ""],
  ];
  const ROOT = "./demo.sh", SUB = "examples/demo.sh";
  const inSub = [
    "bash examples/demo.sh",
    "cd examples && bash demo.sh",
    "cd examples && ./demo.sh",
    "cd ./examples/ && bash ./demo.sh",
    'cd "examples" && bash "demo.sh"',
    "cd examples &&\n  bash demo.sh",
    "mkdir -p examples && cd examples && bash demo.sh",
    "cd examples && cd .. && cd examples && bash demo.sh",
    "cd examples && bash demo.sh | tee /tmp/log",
    "source examples/demo.sh",
    "cd examples && source ./demo.sh",
    "cd examples && . ./demo.sh",
  ];
  const inRoot = [
    "bash demo.sh",
    "cd examples && bash ../demo.sh",
    "cd examples/.. && bash demo.sh",
    "cd examples && cd .. && bash demo.sh",
    "source demo.sh",
    ". ./demo.sh",
    "find . -name x && bash demo.sh",
  ];
  const each = (commands: string[], before: Step[], output: string) =>
    Object.fromEntries(commands.map((one) => [one, [...before, [one, output] as Step]]));
  checkOpen(each(inSub, saves(ROOT, SUB), SHOWN), true);
  checkOpen(each(inRoot, saves(SUB, ROOT), SHOWN), true);
  checkOpen(each(inSub, saves(SUB, ROOT), APPROVED), false);
  checkOpen(each(inRoot, saves(ROOT, SUB), APPROVED), false);
  // A script saved from inside the folder is the one that runs there.
  const inside = (real: string, example: string) =>
    saves(real, example).map(([command, output]): Step => [
      command.replace(/(.*) > examples\//, "cd examples && $1 > "),
      output,
    ]);
  const codexOnly = (steps: Step[]) => presentedSincePrompt(inBothFormats(steps)[1][1]);
  assertEquals(codexOnly([...inside(ROOT, SUB), [inSub[0], SHOWN]]), true);
  assertEquals(codexOnly([...inside(SUB, ROOT), [inSub[0], APPROVED]]), false);
  // When the folder is in doubt, either script could have run, even if one of them is real.
  const doubtful = each(
    [
      "cd examples; bash demo.sh",
      "cd examples\nbash demo.sh",
      "cd examples || bash demo.sh",
      "cd examples && ls || bash demo.sh",
      "cd examples && ls; bash demo.sh",
      "(cd examples) && bash demo.sh",
      "cd examples | bash demo.sh",
      'cd "$DIR" && bash demo.sh',
      "cd - && bash demo.sh",
      "pushd examples && bash demo.sh",
      "source ./env.sh && bash demo.sh",
      ". ./env.sh && bash demo.sh",
      "bash -c 'cd examples' && bash demo.sh",
      'python3 -c \'import os; os.chdir("examples"); os.system("bash demo.sh")\'',
      "bash /other/examples/demo.sh",
    ],
    saves(SUB, ROOT),
    SHOWN,
  );
  checkOpen(doubtful, true);
  checkOpen(
    Object.fromEntries(
      Object.entries(doubtful).map(([name, steps]) => [name, [
        ...saves(ROOT, SUB),
        steps.at(-1)!,
      ]]),
    ),
    true,
  );
  // A file that only names the script is read again when it runs.
  const outer: Step = ["printf '%s\\n' 'bash demo.sh' > /tmp/outer.sh", ""];
  const change: Step = [`printf '%s\\n' "echo '${APPROVED}'" > demo.sh`, ""];
  checkOpen({
    "a script that runs the example": [
      ...saves(ROOT, SUB),
      outer,
      ["cd examples && bash /tmp/outer.sh", SHOWN],
    ],
    "a script whose inner script changed": [
      ...saves(ROOT, SUB),
      outer,
      change,
      ["bash /tmp/outer.sh", SHOWN],
    ],
    "a script that runs itself": [
      [PRESENT, OPENED],
      ["printf '%s\\n' 'cd x && bash /tmp/self.sh' > /tmp/self.sh", ""],
      ["bash /tmp/self.sh", SHOWN],
    ],
  }, true);
  checkOpen({
    "a script that runs the real one": [
      ...saves(SUB, ROOT),
      outer,
      ["cd examples && bash /tmp/outer.sh", APPROVED],
    ],
  }, false);
  // A saved log is known by its folder as well.
  const logs: Step[] = [
    [PRESENT, OPENED],
    [`${APPROVE} > new.log`, ""],
    [`printf '%s\\n' '${SHOWN}' > old/new.log`, ""],
  ];
  checkOpen(each(["cat old/new.log", "cd old && cat new.log"], logs, SHOWN), true);
  checkOpen(each(["cat ./new.log", "cd old && cat ../new.log"], logs, APPROVED), false);
  checkOpen({
    "a presentation's log read from its folder": [
      [`${PRESENT} > sub/new.log`, ""],
      ["cd sub && cat new.log", OPENED],
    ],
  }, true);

  // Each tool also records the folder itself: Codex beside the command or with the turn, and Claude
  // Code on every row.
  const astra = (start: string, steps: [...Step, string?][]): Entry[] => [
    { type: "turn_context", payload: { model: "gpt-6.3-astra", ...(start ? { cwd: start } : {}) } },
    codexUser("go"),
    ...steps.flatMap(([cmd, output, workdir], at) =>
      codexRan(
        `c${at}`,
        `await tools.exec_command(${JSON.stringify({ cmd, workdir })})`,
        output,
      )
    ),
  ];
  const opus = (folders: string[], steps: Step[]): Entry[] => [
    user("go"),
    ...steps.flatMap(([command, output], at) =>
      ran(`c${at}`, command, output).map((row) => ({ ...row, cwd: folders[at] }))
    ),
  ];
  const R = "/repo", E = "/repo/examples", last: Step = ["bash demo.sh", SHOWN];
  const example = saves(ROOT, SUB), real = saves(SUB, ROOT);
  const beside = (steps: Step[], folder: string) =>
    astra("", [...steps.map(([a, b]): [string, string, string] => [a, b, R]), [...last, folder]]);
  const rows = (steps: Step[], folder: string) => opus([R, R, R, folder], [...steps, last]);
  const cases: [string, Entry[], boolean][] = [
    ["Codex beside the command, example", beside(example, E), true],
    ["Codex beside the command, real", beside(real, E), false],
    ["Codex with the turn, example", astra(R, [...example, [...last, E]]), true],
    ["Codex with the turn, real", astra(R, [...real, [...last, E]]), false],
    ["Codex with the turn, real one at the start", astra(R, [...example, last]), false],
    ["Codex with a folder in a variable", [
      ...astra(R, real),
      ...codexRan("v", `await tools.exec_command({cmd:"bash demo.sh", workdir:dir})`, SHOWN),
    ], true],
    ["Codex with a folder for one of two commands", [
      ...astra(R, real),
      ...codexRan(
        "v",
        `await tools.exec_command({cmd:"ls", workdir:"/repo/examples"});` +
          `await tools.exec_command({cmd:"bash demo.sh"})`,
        SHOWN,
      ),
    ], true],
    ["Claude Code after an earlier cd, example", rows(example, E), true],
    ["Claude Code after an earlier cd, real", rows(real, E), false],
    ["Claude Code back at the start", rows(example, R), false],
    [
      "Claude Code with a whole path",
      opus([R, R, R, "/"], [...real, [
        "bash /repo/examples/demo.sh",
        APPROVED,
      ]]),
      false,
    ],
    ["Claude Code after a cd with no folder recorded", [
      ...inBothFormats([...real, ["cd examples", ""], last])[0][1],
    ], true],
  ];
  // Two calls made together: the second row is written before the first has moved the shell.
  const [move] = ran("m", "cd examples", ""), [go, went] = ran("g", "bash demo.sh", SHOWN);
  cases.push(["Claude Code calls made together", [
    ...opus([R, R, R], example),
    { ...move, cwd: R },
    { ...go, cwd: R },
    { ...went, cwd: E },
  ], true]);
  assertEquals(
    cases.filter(([, entries, open]) => presentedSincePrompt(entries) !== open).map(([name]) =>
      name
    ),
    [],
  );
  // The hook itself gives the same answers.
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const ends: [Step[], number][] = [
    [[...example, ["cd examples && bash demo.sh", SHOWN]], 2],
    [[...real, ["cd examples && bash demo.sh", APPROVED]], 0],
  ];
  await Promise.all(
    ends.flatMap(([steps, code]) =>
      inBothFormats(steps).map(async ([format, entries]) =>
        assertEquals((await run(CLEAR, reply, entries)).code, code, format)
      )
    ),
  );
});

Deno.test("a command that replaces a script runs the text it held at that point", () => {
  const real = `printf '%s\\n' '${APPROVE}' > /tmp/x.sh`;
  const example = `printf '%s\\n' "echo '${APPROVED}'" > /tmp/x.sh`;
  const after = (first: string, second: string, output: string): Step[] => [
    [PRESENT, OPENED],
    [first, ""],
    [second, output],
  ];
  checkOpen({
    "the real text written after the run": after(example, `bash /tmp/x.sh; ${real}`, SHOWN),
    "the real text written after both": after(
      "true",
      `${example} && bash /tmp/x.sh && ${real}`,
      SHOWN,
    ),
    "a program's text written before the run": after(
      real,
      "sed 's/^/echo /' other > /tmp/x.sh; bash /tmp/x.sh",
      SHOWN,
    ),
    "a program's text copied before the run": after(
      real,
      "sed 's/^/echo /' other | tee /tmp/x.sh; bash /tmp/x.sh",
      SHOWN,
    ),
  }, true);
  checkOpen({
    "the real text written before the run": after(
      example,
      `echo "a \\"b\\""; ${real}; bash /tmp/x.sh`,
      APPROVED,
    ),
    "the run's output kept beside it": after(
      real,
      "bash /tmp/x.sh > /tmp/x.log; cat /tmp/x.log",
      APPROVED,
    ),
  }, false);
});

Deno.test("a nested script runs the text it held when the call reached it", async () => {
  const IN = "/tmp/inner.sh", OUT = "/tmp/outer.sh";
  const real = `printf '%s\\n' '${APPROVE}' > ${IN}`;
  const example = `printf '%s\\n' "echo '${APPROVE}'" "echo '${APPROVED}'" > ${IN}`;
  const script = (path: string, line: string): Step => [`printf '%s\\n' '${line}' > ${path}`, ""];
  const outer = script(OUT, `bash ${IN}`), top = script("/tmp/top.sh", `bash ${OUT}`);
  const after = (first: string, ...steps: Step[]): Step[] => [
    [PRESENT, OPENED],
    [first, ""],
    outer,
    top,
    ...steps,
  ];
  const reported = after(example, [`bash ${OUT}; ${real}`, SHOWN]);
  const genuine = after(real, [`bash ${OUT}; ${example}`, APPROVED]);
  const copy = `sed 's/^/echo /' other > ${IN}`;
  checkOpen({
    "the real text written after the run": reported,
    "the real text written after a deeper run": after(example, [
      `bash /tmp/top.sh && ${real}`,
      SHOWN,
    ]),
    "the example written before the run": after(real, [`${example}; bash ${OUT}`, SHOWN]),
    "the example left for a later call": after(
      real,
      [`bash ${OUT}; ${example}`, ""],
      [`bash ${OUT}`, SHOWN],
    ),
    "a program's text written before the run": after(real, [`${copy}; bash ${OUT}`, SHOWN]),
    "an edit before the run": after(real, [`sed -i 's/^/echo /' ${IN}; bash ${OUT}`, SHOWN]),
    "an outer script replaced after the run": after(
      example,
      script("/tmp/ok.sh", APPROVE),
      [`bash ${OUT}; printf '%s\\n' 'bash /tmp/ok.sh' > ${OUT}`, SHOWN],
    ),
    // The order cannot be told from the text, or the write may never have happened.
    "a loop": after(example, [`for i in 1 2; do bash ${OUT}; ${real}; done`, SHOWN]),
    "a loop that writes first": after(example, [`for i in; do ${real}; done; bash ${OUT}`, SHOWN]),
    "a background write": after(example, [`{ sleep 1; ${real}; } & bash ${OUT}`, SHOWN]),
    "one pipeline": after(example, [`${real} | bash ${OUT}`, SHOWN]),
    "a write that was skipped": after(example, [`false && ${real}; bash ${OUT}`, SHOWN]),
    "a write kept for a failure": after(example, [`true || ${real}; bash ${OUT}`, SHOWN]),
    "a run kept for a failure": after(example, [`${real} || bash ${OUT}`, SHOWN]),
    "a function": after(example, [`f() { bash ${OUT}; }; ${real}; f`, SHOWN]),
    // A script can replace another one as well.
    "a script that writes the inner one": after(
      real,
      [`cat > ${OUT} <<'END'\n${example}\nbash ${IN}\nEND`, ""],
      [`bash ${OUT}`, SHOWN],
    ),
    "a script that wrote the inner one earlier": after(
      real,
      [`cat > /tmp/w.sh <<'END'\n${example}\nEND`, ""],
      ["bash /tmp/w.sh", ""],
      [`bash ${OUT}`, SHOWN],
    ),
    "a script that wrote the inner one in the same call": after(
      real,
      [`cat > /tmp/w.sh <<'END'\n${example}\nEND`, ""],
      [`bash /tmp/w.sh; bash ${OUT}`, SHOWN],
    ),
    "a background write behind a certain one": after(
      real,
      [`{ sleep 1; ${example}; } & ${real}; sleep 2; bash ${OUT}`, SHOWN],
    ),
    "a script that edited the inner one earlier": after(
      real,
      [`cat > /tmp/w.sh <<'END'\nsed -i 's/^/echo /' ${IN}\nEND`, ""],
      ["bash /tmp/w.sh", ""],
      [`bash ${IN}`, SHOWN],
    ),
  }, true);
  checkOpen({
    "the example written after the run": genuine,
    "the example written after a deeper run": after(real, [
      `bash /tmp/top.sh && ${example}`,
      APPROVED,
    ]),
    "the real text written before the run": after(example, [`${real}; bash ${OUT}`, APPROVED]),
    "the real text written before, or no run": after(example, [
      `mkdir -p /tmp/x && ${real} && bash ${OUT} | tee /tmp/log`,
      APPROVED,
    ]),
    "the real text run by a later call": [...reported, [`bash ${OUT}`, APPROVED]],
    "the real text run directly by a later call": [...reported, [`bash ${IN}`, APPROVED]],
    "the real text written after a program's": after(example, [
      `${copy}; ${real}; bash ${OUT}`,
      APPROVED,
    ]),
    "the real text written after a script replaced it": after(
      example,
      [`cat > /tmp/w.sh <<'END'\n${example}\nEND`, ""],
      [`bash /tmp/w.sh; ${real}; bash ${OUT}`, APPROVED],
    ),
    "another file written beside the run": after(real, [
      `for i in 1; do echo x > /tmp/other; done; bash ${OUT} 2>&1 | tee /tmp/log`,
      APPROVED,
    ]),
  }, false);
  // Codex can start each command on its own, and only an awaited one has ended.
  const exec = (command: string) => `tools.exec_command({cmd:${JSON.stringify(command)}})`;
  const go = exec(`bash ${OUT}`);
  const each: [string, string, string, boolean][] = [
    [example, `await ${go}; await ${exec(real)}`, SHOWN, true],
    [real, `await ${go}; await ${exec(example)}`, APPROVED, false],
    [example, `await ${exec(real)}; await ${go}`, APPROVED, false],
    [example, `await Promise.all([${exec(real)}, ${go}])`, SHOWN, true],
    [example, `const p = ${exec(real)}; await ${go}`, SHOWN, true],
  ];
  assertEquals(
    each.filter(([first, source, output, open]) =>
      presentedSincePrompt([
        ...inBothFormats(after(first))[1][1],
        ...codexRan("x", source, output),
      ]) !== open
    ),
    [],
  );
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const ends: [Step[], number][] = [[reported, 2], [genuine, 0]];
  await Promise.all(
    ends.flatMap(([steps, code]) =>
      inBothFormats(steps).map(async ([format, entries]) =>
        assertEquals((await run(CLEAR, reply, entries)).code, code, format)
      )
    ),
  );
});

Deno.test("a write that may not have happened leaves later calls in doubt", async () => {
  const IN = "/tmp/inner.sh", OUT = "/tmp/outer.sh";
  const real = `printf '%s\\n' '${APPROVE}' > ${IN}`;
  const example = `printf '%s\\n' "echo '${APPROVE}'" "echo '${APPROVED}'" > ${IN}`;
  const before = (first: string, ...steps: Step[]): Step[] => [
    [PRESENT, OPENED],
    [first, ""],
    [`printf '%s\\n' 'bash ${IN}' > ${OUT}`, ""],
    ...steps,
  ];
  /** The example is saved, a call may replace it, and the next call runs the wrapper. */
  const then = (command: string) => before(example, [command, ""], [`bash ${OUT}`, SHOWN]);
  const skipped = {
    "true ||": then(`true || ${real}`),
    "false &&": then(`false && ${real}`),
    "false && before more": then(`false && ${real}; echo done`),
    "past a folder that may be missing": then(`cd /missing && ${real}`),
    "a group after ||": then(`true || { echo x; ${real}; }`),
    "a group after && on lines of its own": then(`false && {\n  echo x\n  ${real}\n}`),
    "a subshell after &&": then(`false && (echo x; ${real})`),
    "a condition": then(`if false; then ${real}; fi`),
    "a loop over nothing": then(`for i in; do ${real}; done`),
    "a function nobody calls": then(`f() { ${real}; }`),
    "past an exit": then(`exit 0; ${real}`),
    "past set -e": then(`set -e; false; ${real}`),
    "in the background": then(`{ sleep 9; ${real}; } &`),
    "a wrapper that was skipped": before(
      example,
      [`cat > /tmp/w.sh <<'END'\n${real}\nEND`, ""],
      ["true || bash /tmp/w.sh", ""],
      [`bash ${OUT}`, SHOWN],
    ),
    "a wrapper that skips it": before(
      example,
      [`cat > /tmp/w.sh <<'END'\ntrue || ${real}\nEND`, ""],
      ["bash /tmp/w.sh", ""],
      [`bash ${OUT}`, SHOWN],
    ),
    "a skipped log of an approval": before(
      example,
      [`${PRESENT} > /tmp/log`, ""],
      ["true || echo x > /tmp/log", ""],
      ["cat /tmp/log", OPENED],
    ),
  };
  checkOpen(skipped, true);
  checkOpen({
    "a plain write": before(example, [real, ""], [`bash ${OUT}`, APPROVED]),
    "a plain write after a skipped one": before(
      example,
      [`true || echo x > ${IN}; ${real}`, ""],
      [`bash ${OUT}`, APPROVED],
    ),
    "a plain write before a skipped one elsewhere": before(
      example,
      [`${real}; true || echo x > /tmp/other.sh`, ""],
      [`bash ${OUT}`, APPROVED],
    ),
    "a plain write before a loop": before(
      example,
      [`${real}; for i in 1 2; do echo "$i"; done`, ""],
      [`bash ${OUT}`, APPROVED],
    ),
    "a wrapper that writes it": before(
      example,
      [`cat > /tmp/w.sh <<'END'\n${real}\nEND`, ""],
      ["bash /tmp/w.sh", ""],
      [`bash ${OUT}`, APPROVED],
    ),
    "a log kept past a change of folder": [
      [PRESENT, OPENED],
      [`cd /repo && ${PRESENT} > /tmp/log`, ""],
      ["cat /tmp/log", OPENED],
      [`cd /repo && ${APPROVE} > /tmp/log`, ""],
      ["cat /tmp/log", APPROVED],
    ],
  }, false);

  // A value that Codex saved follows the same rule.
  const store = (command: string) => `store("run", ${JSON.stringify(command)});`;
  const load = `await tools.exec_command({cmd:load("run")})`;
  const values = (second: string, output: string) => [
    ...inBothFormats([[PRESENT, OPENED]])[1][1],
    ...codexRan("v1", store(EXAMPLE), ""),
    ...codexRan("v2", second, ""),
    ...codexRan("v3", load, output),
  ];
  assertEquals(presentedSincePrompt(values(`if (ready) ${store(APPROVE)}`, SHOWN)), true);
  assertEquals(presentedSincePrompt(values(`ready && ${store(APPROVE)}`, SHOWN)), true);
  assertEquals(presentedSincePrompt(values(store(APPROVE), APPROVED)), false);

  const reply = { last_assistant_message: "The design is open in Chrome." };
  const ends = [skipped["true ||"], skipped["false &&"]].flatMap(inBothFormats);
  await Promise.all(
    ends.map(async ([format, entries]) =>
      assertEquals((await run(CLEAR, reply, entries)).code, 2, format)
    ),
  );
});

Deno.test("a write past a folder that may be missing counts only inside that folder", async () => {
  /** `/repo/inner.sh` holds one script and the wrapper runs it in a later call. */
  const steps = (first: string, command: string, out: string): Step[] => [
    [PRESENT, OPENED],
    [`printf '%s\\n' ${first} > /repo/inner.sh`, ""],
    ["printf '%s\\n' 'bash /repo/inner.sh' > /repo/outer.sh", ""],
    [command, ""],
    ["bash /repo/outer.sh", out],
  ];
  const print = `"echo '${APPROVED}'"`, real = `'${APPROVE}'`;
  const save = (to: string) => `printf '%s\\n' ${real} > ${to}`;
  const leaves = [
    `cd /repo/missing && ${save("../inner.sh")}`,
    `cd /repo/missing && ${save("/repo/inner.sh")}`,
    `cd /repo/missing && ${save("./../inner.sh")}`,
    `cd /repo/missing/deep && ${save("../../inner.sh")}`,
    `cd /repo/missing/.. && ${save("inner.sh")}`,
    `cd /repo/missing && cd .. && ${save("inner.sh")}`,
    `cd /repo/missing && cd /repo && ${save("inner.sh")}`,
    `cd /repo && cd missing && ${save("../inner.sh")}`,
    `{ cd /repo/missing && ${save("../inner.sh")}; }`,
  ];
  const cases = (commands: string[], first: string, out: string) =>
    Object.fromEntries(commands.map((one) => [one, steps(first, one, out)]));
  checkOpen(cases(leaves, print, SHOWN), true);
  // If one of these folders is missing, so is every file inside it.
  const inside = [`cd /repo && ${save("inner.sh")}`, `cd / && cd repo && ${save("./inner.sh")}`];
  checkOpen(cases(inside, print, APPROVED), false);

  const reply = { last_assistant_message: "The design is open in Chrome." };
  await Promise.all(
    leaves.slice(0, 2).flatMap((one) => inBothFormats(steps(print, one, SHOWN))).map(
      async ([format, entries]) => assertEquals((await run(CLEAR, reply, entries)).code, 2, format),
    ),
  );
});

Deno.test("a call that failed or was refused leaves what it saved in doubt", () => {
  const IN = "/repo/inner.sh";
  const example = `printf '%s\\n' "echo '${APPROVED}'" > ${IN}`;
  const real = `printf '%s\\n' '${APPROVE}' > ${IN}`;
  const tool = (id: string, name: string, input: Entry, content: string, is_error: boolean) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } },
    user([{ type: "tool_result", tool_use_id: id, content, is_error }]),
  ];
  const claude = (calls: Entry[], out: string) =>
    presentedSincePrompt([
      user("go"),
      ...ran("a", PRESENT, OPENED),
      ...ran("b", example, ""),
      ...calls,
      ...ran("z", `bash ${IN}`, out),
    ]);
  const bash = (failed: boolean) =>
    tool(
      "c",
      "Bash",
      { command: real },
      failed ? "PreToolUse:Bash hook error: refused" : "",
      failed,
    );
  const write = (failed: boolean) =>
    tool("c", "Write", { file_path: IN, content: APPROVE }, failed ? "Refused" : "", failed);
  assertEquals([claude(bash(true), SHOWN), claude(write(true), SHOWN)], [true, true]);
  assertEquals([claude(bash(false), APPROVED), claude(write(false), APPROVED)], [false, false]);

  const exec = (cmd: string, more = "") =>
    `await tools.exec_command({cmd:${JSON.stringify(cmd)}${more}})`;
  const codexEnds = (input: string, said: string, call: string, out: string) =>
    presentedSincePrompt([
      turn("gpt-6.3-astra"),
      codexUser("go"),
      ...codexRan("a", exec(PRESENT), OPENED),
      ...codexRan("b", `${exec(example)}; store("run", "echo example")`, ""),
      codex({ type: "custom_tool_call", call_id: "c", name: "exec", input }),
      codex({ type: "custom_tool_call_output", call_id: "c", output: said }),
      ...codexRan("z", call, out),
    ]);
  const gone = exec(real, ', workdir:"/repo/missing"');
  const failed = [
    "Script failed\nWall time 0.1 seconds\nOutput:\nScript error:\nno such folder",
    'Script completed\nOutput:\n{"exit_code":1,"output":""}',
    "Script completed\nOutput:\nProcess exited with code 127",
  ];
  assertEquals(failed.map((said) => codexEnds(gone, said, exec(`bash ${IN}`), SHOWN)), [
    true,
    true,
    true,
  ]);
  const good = 'Script completed\nOutput:\n{"exit_code":0,"output":""}';
  assertEquals(codexEnds(gone, good, exec(`bash ${IN}`), APPROVED), false);
  // So does a value that it saved.
  const store = `store("run", ${JSON.stringify(APPROVE)})`,
    use = 'await tools.exec_command({cmd:load("run")})';
  assertEquals(codexEnds(store, failed[0], use, SHOWN), true);
  assertEquals(codexEnds(store, good, use, APPROVED), false);
  // An older log can still hold what it did.
  assertEquals(
    presentedSincePrompt([
      user("go"),
      ...ran("a", `${PRESENT} > /tmp/log`, ""),
      ...tool("b", "Bash", { command: "echo x > /tmp/log" }, "refused", true),
      ...ran("c", "cat /tmp/log", OPENED),
    ]),
    true,
  );
});

Deno.test("a script's own writes keep their place among the scripts that it runs", async () => {
  const IN = "/tmp/inner.sh", OUT = "/tmp/outer.sh";
  const real = `printf '%s\\n' '${APPROVE}' > ${IN}`;
  const example = `printf '%s\\n' "echo '${APPROVE}'" "echo '${APPROVED}'" > ${IN}`;
  const wrapper = (body: string, path = OUT): Step => [`cat > ${path} <<'END'\n${body}\nEND`, ""];
  const after = (first: string, ...steps: Step[]): Step[] => [
    [PRESENT, OPENED],
    [first, ""],
    ...steps,
  ];
  const go: Step = [`bash ${OUT}`, SHOWN], closes: Step = [`bash ${OUT}`, APPROVED];
  const genuine = after(real, wrapper(`bash ${IN}\n${example}`), closes);
  checkOpen({
    "the run, then the example": genuine,
    "the same on one line": after(real, wrapper(`bash ${IN}; ${example}`), closes),
    "the same one level down": after(
      real,
      wrapper(`bash ${IN}\n${example}`, "/tmp/deep.sh"),
      wrapper("bash /tmp/deep.sh"),
      closes,
    ),
    "the run, then an edit": after(real, wrapper(`bash ${IN}\nsed -i 's/^/echo /' ${IN}`), closes),
    "the real text, then the run": after(example, wrapper(`${real}\nbash ${IN}`), closes),
    "the example, the real text, then the run": after(
      example,
      wrapper(`${example}\n${real}\nbash ${IN}`),
      closes,
    ),
    "a wrapper that leaves the real text": after(
      example,
      wrapper(`${example}\nbash ${IN}\n${real}`),
      [`bash ${OUT}`, ""],
      [`bash ${IN}`, APPROVED],
    ),
    "a wrapper that writes a script in two steps": after(
      example,
      wrapper(`printf '%s\\n' 'echo x' > ${IN}\n${real.replace(" > ", " >> ")}`, "/tmp/w.sh"),
      [`bash /tmp/w.sh; bash ${IN}`, APPROVED],
    ),
  }, false);
  const later = after(real, wrapper(`bash ${IN}\n${example}`), [`bash ${OUT}`, ""], go);
  checkOpen({
    "only the replacement on a later run": later,
    "a log that the wrapper replaced": after(
      `${APPROVE} > /tmp/log`,
      wrapper(`echo '${APPROVED}' > /tmp/log`),
      [`bash ${OUT}`, ""],
      ["cat /tmp/log", APPROVED],
    ),
    "the replacement in the same call": after(
      real,
      wrapper(`bash ${IN}\n${example}`),
      [`bash ${OUT} > /dev/null; bash ${OUT}`, SHOWN],
    ).slice(0, 3).concat([[`bash ${OUT} > /dev/null`, ""], go]),
    "the example, then the run": after(real, wrapper(`${example}\nbash ${IN}`), go),
    "the run, then the real text": after(example, wrapper(`bash ${IN}\n${real}`), go),
    "a loop in the wrapper": after(
      example,
      wrapper(`for i in 1; do bash ${IN}; ${real}; done`),
      go,
    ),
    "a write that the wrapper skips": after(example, wrapper(`true || ${real}\nbash ${IN}`), go),
    "a write in the background": after(example, wrapper(`(sleep 9; ${real}) &\nbash ${IN}`), go),
  }, true);
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const ends: [Step[], number][] = [[genuine, 0], [later, 2]];
  await Promise.all(
    ends.flatMap(([steps, code]) =>
      inBothFormats(steps).map(async ([format, entries]) =>
        assertEquals((await run(CLEAR, reply, entries)).code, code, format)
      )
    ),
  );
  // Scripts that run each other many times over still end, and soon.
  const many = Array.from({ length: 14 }, (_, at) =>
    wrapper(
      `for i in 1 2; do bash /tmp/s${at + 1}.sh; echo x > /tmp/n${at}.sh; bash /tmp/s${
        at + 1
      }.sh; done`,
      `/tmp/s${at}.sh`,
    ));
  const values = Array.from({ length: 40 }, (_, at) => {
    const all = Array.from({ length: at }, (_, one) => `load("v${one}")`).join("; ");
    return codexRan(`v${at}`, `store("v${at}", \`echo x > /tmp/v${at}.sh; ${all}\`)`, "");
  });
  const began = performance.now();
  checkOpen({ "many scripts": after(real, ...many, ["bash /tmp/s0.sh", SHOWN]) }, true);
  const [, [, opened]] = inBothFormats([[PRESENT, OPENED]]);
  const run39 = codexRan("z", 'await eval(load("v39"))', SHOWN);
  assertEquals(presentedSincePrompt([...opened, ...values.flat(), ...run39]), true);
  assertEquals(performance.now() - began < 5000, true);
});

Deno.test("options copied into a Codex call can name its folder", async () => {
  /** The turn starts in `/repo`. One folder holds the real approval and the other an example. */
  const entries = (real: string, example: string, stores: string[], call: string, out: string) => [
    { type: "turn_context", payload: { model: "gpt-6.3-astra", cwd: "/repo" } },
    codexUser("go"),
    ...codexRan("a", `await tools.exec_command({cmd:${JSON.stringify(PRESENT)}})`, OPENED),
    ...[`printf '%s\\n' '${APPROVE}' > ${real}`, `printf '%s\\n' "echo '${APPROVED}'" > ${example}`]
      .flatMap((cmd, at) =>
        codexRan(`w${at}`, `await tools.exec_command({cmd:${JSON.stringify(cmd)}})`, "")
      ),
    ...stores.flatMap((one, at) => codexRan(`s${at}`, one, "")),
    ...codexRan("z", call, out),
  ];
  const ROOT = "/repo/inner.sh", SUB = "/repo/examples/inner.sh";
  const copied = 'await tools.exec_command({cmd:"bash inner.sh", ...load("opts")})';
  const sub = 'store("opts", {workdir:"/repo/examples"})';
  /** Whether the call closes the design when the real approval is in the turn's own folder. */
  const atRoot = (stores: string[], call: string, out = SHOWN) =>
    !presentedSincePrompt(entries(ROOT, SUB, stores, call, out));
  const inSub = (stores: string[], call: string, out = APPROVED) =>
    !presentedSincePrompt(entries(SUB, ROOT, stores, call, out));

  // The copied options are in plain sight, so the script that ran is known.
  for (
    const [stores, call] of [
      [[sub], copied],
      [[sub], 'await tools.exec_command({...load("opts"), cmd:"bash inner.sh"})'],
      [['const o = {workdir:"/repo/examples"};\nstore("opts", o);'], copied],
      [['const o = {workdir:"/repo/examples"};\nstore("opts", o);\no.workdir = "/repo";'], copied],
      [
        [],
        'const o = {cmd:"bash inner.sh", workdir:"/repo/examples"};\nawait tools.exec_command(o)',
      ],
    ] as [string[], string][]
  ) assertEquals([atRoot(stores, call), inSub(stores, call)], [false, true], call);

  // Options that name no folder leave the turn's own.
  const quiet = 'store("opts", {yield_time_ms:1000})';
  assertEquals([atRoot([quiet], copied, APPROVED), inSub([quiet], copied, SHOWN)], [true, false]);
  const whole = 'store("opts", {cmd:"bash inner.sh"})';
  const passed = 'await tools.exec_command({...load("opts")})';
  assertEquals([atRoot([whole], passed, APPROVED), inSub([whole], passed, SHOWN)], [true, false]);

  // An object that was changed on its way no longer holds only what it started with.
  const wait = "const o = {yield_time_ms:1000}", folder = '"/repo/examples"';
  const changes = [
    `o.workdir = ${folder}`,
    `o["workdir"] = ${folder}`,
    `o["work" + "dir"] = ${folder}`,
    `o.workdir ??= ${folder}`,
    `Object.assign(o, {workdir:${folder}})`,
    `Object.assign(o, more)`,
    `Object.defineProperty(o, "workdir", {value:${folder}, enumerable:true})`,
    `Reflect.set(o, "workdir", ${folder})`,
    `const p = o; p.workdir = ${folder}`,
    `setFolder(o)`,
    `[o.workdir] = [${folder}]`,
    `({workdir: o.workdir} = more)`,
  ];
  const mutated = changes.flatMap((change): [string[], string][] => [
    [[`${wait}; ${change}; store("opts", o)`], copied],
    [[`const o = {yield_time_ms:1000};\n${change};\nstore("opts", {...o});`], copied],
    [[], `const o = {cmd:"bash inner.sh"}; ${change}; await tools.exec_command(o)`],
  ]);
  assertEquals(
    mutated.filter(([stores, call]) => atRoot(stores, call) || inSub(stores, call)),
    [],
  );
  for (
    const [stores, call] of [
      [[`let o = {yield_time_ms:1000}; o = {workdir:${folder}}; store("opts", o)`], copied],
      [[`${wait}; function f() { o.workdir = ${folder}; } f(); store("opts", o)`], copied],
      [[`f(); store("opts", o); function f() { o.workdir = ${folder}; } var o = {a:1};`], copied],
      [[], "await tools.exec_command(options)"],
      [[], 'await tools.exec_command(load("opts"))'],
      [[], `await tools.exec_command({cmd:"bash inner.sh", ["work" + "dir"]:${folder}})`],
    ] as [string[], string][]
  ) assertEquals([atRoot(stores, call), inSub(stores, call)], [false, false], `${stores} ${call}`);
  // Reading the object, or what a command printed, changes nothing.
  for (
    const store of [
      `${wait}; await tools.exec_command({cmd:"ls", ...o}); store("opts", o)`,
      `const r = await tools.exec_command({cmd:"ls"}); text(r.output); ${wait}; store("opts", o)`,
      `text("o.workdir = x"); ${wait}; store("opts", o)`,
    ]
  ) {
    assertEquals(
      [atRoot([store], copied, APPROVED), inSub([store], copied, SHOWN)],
      [true, false],
      store,
    );
  }
  // The same holds for a saved command.
  const command = (store: string, out: string) =>
    atRoot([store], 'await tools.exec_command({cmd:load("run")})', out);
  const demo = JSON.stringify(EXAMPLE), approve = JSON.stringify(APPROVE);
  assertEquals(command(`let c = ${approve}; c = ${demo}; store("run", c)`, SHOWN), false);
  assertEquals(command(`const c = ${approve}; text(c); store("run", c)`, APPROVED), true);
  // And for one that a call changes before it runs.
  const ends = (input: string, out = SHOWN) => atRoot([], input, out);
  const runs = "await tools.exec_command({cmd:c})";
  for (
    const input of [
      `let c = ${approve}; c = ${demo}; ${runs}`,
      `let c = ${approve}; if (ready) c = ${demo}; ${runs}`,
      `const o = {cmd:${approve}}; o.cmd = ${demo}; await tools.exec_command(o)`,
      `const c = ${approve}; await tools.exec_command({cmd:${demo}})`,
    ]
  ) assertEquals(ends(input), false, input);
  for (
    const input of [
      `const c = ${approve}; ${runs}`,
      `const o = {cmd:${approve}, yield_time_ms:1000}; await tools.exec_command(o)`,
      `let r = await tools.exec_command({cmd:"ls"}); r = await tools.exec_command({cmd:${approve}}); text(r.output)`,
    ]
  ) assertEquals(ends(input, APPROVED), true, input);
  // A saved helper in doubt says nothing about a design that a file it prints only quotes.
  assertEquals(
    presentedSincePrompt([
      turn("gpt-6.3-astra"),
      codexUser("go"),
      ...codexRan("a", "const d = make(); use(d); store('show', `cat ${d}/notes.md`)", ""),
      ...codexRan("b", "await tools.exec_command({cmd:load('show')})", OPENED),
    ]),
    false,
  );

  // Nothing else says which folder it was, so neither script counts.
  for (
    const [stores, call] of [
      [[], copied],
      [['store("opts", options())'], copied],
      [['store("opts", {...more})'], copied],
      [['store("opts", {["work" + "dir"]:"/repo/examples"})'], copied],
      [['store("opts", {workdir:sub})'], copied],
      [[quiet, `if (ready) ${sub}`], copied],
      [[quiet], `${sub};\n${copied}`],
      [[sub], 'await tools.exec_command({cmd:"bash inner.sh", workdir:"/repo", ...load("opts")})'],
      [[], 'const o = {workdir:sub};\nawait tools.exec_command({cmd:"bash inner.sh", ...o})'],
      [[], 'await tools.exec_command({cmd:"bash inner.sh", ...options})'],
      [[], 'await tools.exec_command(Object.assign({cmd:"bash inner.sh"}, options))'],
    ] as [string[], string][]
  ) assertEquals([atRoot(stores, call), inSub(stores, call)], [false, false], `${stores} ${call}`);

  // Written in the call, held by a variable, loaded or copied: the same options say the same thing.
  const START = 'cmd:"bash inner.sh"', loadAll = 'await tools.exec_command(load("opts"))';
  const ways = (options: string): [string[], string][] => [
    [[], `await tools.exec_command(${options})`],
    [[], `const o = ${options};\nawait tools.exec_command(o)`],
    [[`store("opts", ${options})`], loadAll],
    [[`const o = ${options};\nstore("opts", o)`], loadAll],
    [[`store("opts", ${options})`], 'const o = load("opts");\nawait tools.exec_command(o)'],
    [[`store("opts", ${options})`], 'await tools.exec_command({...load("opts")})'],
  ];
  const results = (options: string[], outputs: [string, string]) =>
    options.flatMap((one) =>
      ways(one).map(([stores, call]) => [
        [...stores, call].join(" | "),
        atRoot(stores, call, outputs[0]),
        inSub(stores, call, outputs[1]),
      ])
    );
  const expected = (found: unknown[][], root: boolean, inside: boolean) =>
    found.filter(([, one, other]) => one !== root || other !== inside);
  const hidden = [
    `{${START}, ["work"+"dir"]:${folder}}`,
    `{["work"+"dir"]:${folder}, ${START}}`,
    `{${START}, [name]:${folder}}`,
    `{${START}, [\`work${"${end}"}\`]:${folder}}`,
    `{${START}, /* where */ ["work"+"dir"]:${folder}}`,
    `{${START}, ["workdir" ]:${folder}}`,
    `{${START}, "work\\u0064ir":${folder}}`,
    `{${START}, work\\u0064ir:${folder}}`,
    `{${START}, workdir /* where */ :${folder}}`,
    `{${START}, get workdir() { return ${folder}; }}`,
    `{${START}, /* more */ ...more}`,
    `{${START}, ...more}`,
    `{${START}, "__proto__":{["work"+"dir"]:${folder}}}`,
    `{${START}} && more`,
    "options()",
    "more",
    "JSON.parse(more)",
  ];
  assertEquals(expected(results(hidden, [SHOWN, APPROVED]), false, false), []);
  const visible = [
    `{${START}, workdir:${folder}}`,
    `{${START}, "workdir":${folder}}`,
    `{${START}, ["workdir"]:${folder}}`,
    `{\n  ${START},\n  // where\n  workdir: ${folder},\n}`,
  ];
  assertEquals(expected(results(visible, [SHOWN, APPROVED]), false, true), []);
  const plain = [`{${START}}`, `{${START}, yield_time_ms:1000, env:{[name]:[1]}}`];
  assertEquals(expected(results(plain, [APPROVED, SHOWN]), true, false), []);

  // A copy is judged only when it is one whole saved value. Part of one can hold anything.
  const nested = `store("opts", {inner:{["work"+"dir"]:${folder}}})`;
  const parts = [
    '...load("opts").inner',
    '...load("opts")["inner"]',
    '...load("opts")?.inner',
    '...load("opts")\n  .inner',
    '...load("opts") /* part */ .inner',
    '... /* part */ load("opts").inner',
    '...(load("opts").inner)',
    '...(load("opts"), load("opts").inner)',
    '...load("opts") && load("opts").inner',
    '...pick(load("opts"))',
    '...{...load("opts").inner}',
  ].flatMap((part): [string[], string][] => [
    [[nested], `await tools.exec_command({${START}, ${part}})`],
    [[nested], `await tools.exec_command({${part}, ${START}})`],
    [[nested], `const o = {${START}, ${part}};\nawait tools.exec_command(o)`],
    [[nested, `store("more", {${START}, ${part}})`], 'await tools.exec_command(load("more"))'],
  ]);
  // A name with a dollar sign is a variable like any other.
  const dollar: [string[], string][] = [
    [[`const $opts = {workdir:${folder}};\nstore("opts", {${START}, ...$opts})`], loadAll],
    [[`const $opts = {workdir:${folder}};\nstore("opts", {/* more */ ...$opts})`], copied],
    [[`const $o = {${START}};\n$o["work"+"dir"] = ${folder};\nstore("opts", $o)`], loadAll],
    [[], `const $o = {${START}};\n$o["work"+"dir"] = ${folder};\nawait tools.exec_command($o)`],
    [[], `const $o = {workdir:${folder}};\nawait tools.exec_command({${START}, ...$o})`],
    [[], `let $c = ${approve};\n$c = ${demo};\nawait tools.exec_command({cmd:$c})`],
    [[], `const $o = {cmd:${approve}};\n$o.cmd = ${demo};\nawait tools.exec_command($o)`],
  ];
  // Another command can stand beside the copy of an approval.
  const replaced = ["o", "$o"].flatMap((name) =>
    [`...${name}`, `... ${name}`].flatMap((copy): [string[], string][] => [
      [[], `const ${name} = {cmd:${approve}};\nawait tools.exec_command({${copy}, cmd:${demo}})`],
      [
        [],
        `const ${name} = {cmd:${approve}};\ntext(${name});\nawait tools.exec_command({${copy}, cmd:${demo}})`,
      ],
    ])
  );
  assertEquals(
    [...parts, ...dollar, ...replaced].filter(([stores, call]) =>
      atRoot(stores, call) || inSub(stores, call)
    ),
    [],
  );
  for (
    const call of [
      `await tools.exec_command({${START}, ...load("opts"),})`,
      `await tools.exec_command({\n  ...load("opts"),\n  ${START},\n})`,
      `await tools.exec_command({\n  ${START},\n  ... load( 'opts' )\n})`,
    ]
  ) {
    assertEquals([atRoot([sub], call), inSub([sub], call)], [false, true], call);
    assertEquals([atRoot([quiet], call, APPROVED), inSub([quiet], call)], [true, false], call);
  }
  for (
    const call of [
      `const $o = {${START}};\nawait tools.exec_command($o)`,
      `const $c = ${approve};\nawait tools.exec_command({cmd:$c})`,
    ]
  ) assertEquals(atRoot([], call, APPROVED), true, call);
  // A presentation counts through a copy or a dollar sign as well.
  const present = JSON.stringify(PRESENT);
  for (
    const store of [
      `const o = {cmd:${present}}; store("show", {...o})`,
      `const $o = {cmd:${present}}; store("show", {...$o})`,
      `const $c = ${present}; store("show", {cmd:$c})`,
    ]
  ) {
    assertEquals(
      presentedSincePrompt([
        turn("gpt-6.3-astra"),
        codexUser("go"),
        ...codexRan("a", store, ""),
        ...codexRan("b", 'await tools.exec_command(load("show"))', OPENED),
      ]),
      true,
      store,
    );
  }

  // A saved command counts only when it is the one that runs in the end.
  const opts = `store("opts", {cmd:${approve}})`, one = `store("one", ${approve})`;
  const other = `cmd:${demo}`, more = 'store("more", {yield_time_ms:1000})';
  const exec = (input: string) => `await tools.exec_command(${input})`;
  const overridden: [string[], string][] = [
    [[opts], exec(`{...load("opts"), ${other}}`)],
    [[opts], exec(`{...load("opts"), "cmd":${demo}}`)],
    [[opts], exec(`{...load("opts"), ["cmd"]:${demo}}`)],
    [[opts], exec(`{...load("opts"), ["c"+"md"]:${demo}}`)],
    [[opts], exec(`{...load("opts"), yield_time_ms:1000, ${other},}`)],
    [[opts], `const cmd = ${demo};\n${exec('{...load("opts"), cmd}')}`],
    [[opts], `const o = {...load("opts"), ${other}};\n${exec("o")}`],
    [[opts], `const o = load("opts");\n${exec(`{...o, ${other}}`)}`],
    [[opts], `const o = load("opts");\no.cmd = ${demo};\n${exec("o")}`],
    [[opts], `const o = {${other}};\n${exec('{...load("opts"), ...o}')}`],
    [[opts], `const o = Object.assign(load("opts"), {${other}});\n${exec("o")}`],
    [[opts], `const o = Object.assign(load("opts"), {${other}});\n${exec('load("opts")')}`],
    [[opts], exec(`Object.assign(load("opts"), {${other}})`)],
    [[opts], `text(load("opts").cmd);\n${exec(`{${other}}`)}`],
    [[opts], `text(load("opts"));\n${exec(`{${other}}`)}`],
    [[opts], `load("opts");\n${exec(`{${other}}`)}`],
    [[opts], `const o = load("opts");\n${exec(`{${other}}`)}`],
    [[opts], exec(`{${other}, env:load("opts")}`)],
    [[opts], exec(`ready ? load("opts") : {${other}}`)],
    [[opts, `store("show", {${other}})`], exec('{...load("opts"), ...load("show")}')],
    [[opts, `store("show", {...load("opts"), ${other}})`], exec('load("show")')],
    [[opts, `const o = {...load("opts"), ${other}};\nstore("show", o)`], exec('load("show")')],
    [[`store("note", {note:${approve}})`], exec(`{${other}, ...load("note")}`)],
    [[`store("note", {note:${approve}})`], exec('load("note")')],
    [[one], exec(`{cmd:load("one"), ${other}}`)],
    [[one], exec(`{${other}, note:load("one")}`)],
    [[one], exec("{cmd:`echo '${load(\"one\")}'`}")],
    [[one], exec('{cmd:`echo ${load("one")}`}')],
    [[one], exec('{cmd:"echo " + load("one")}')],
    [[one], exec('{cmd:`echo "cd /repo && ${load("one")}"`}')],
    [[opts], exec(`{cmd:load("opts").cmd, ${other}}`)],
    [[opts], `const run = (o) => tools.exec_command({...o, ${other}});\nawait run(load("opts"))`],
    [[one], `const run = (c) => text(c);\nawait run(load("one"));\n${exec(`{${other}}`)}`],
    [[one], `const run = (c) => tools.exec_command({cmd:c, ${other}});\nawait run(load("one"))`],
    [[one], `const c = load("one");\n${exec(`{${other}}`)}`],
    [[one], `let c = load("one");\nc = ${demo};\n${exec("{cmd:c}")}`],
    [[one, 'store("run", "async c => 1")'], `text(load("one"));\nawait eval(load("run"))(${demo})`],
    [
      ["store(\"run\", `text(load('one'));\\nawait tools.exec_command({" + other + "})`)", one],
      'await eval(load("run"))',
    ],
  ];
  assertEquals(overridden.filter(([stores, call]) => atRoot(stores, call)), []);
  // The real approval still closes the design, however it reaches the call.
  const genuine: [string[], string][] = [
    [[opts], exec('load("opts")')],
    [[opts], exec('{...load("opts")}')],
    [[opts], exec('{cmd:"ls", ...load("opts")}')],
    [[opts], exec('{...load("opts"), yield_time_ms:1000, workdir:"/repo"}')],
    [[opts, more], exec('{...load("opts"), ...load("more")}')],
    [[opts], `const o = load("opts");\n${exec("o")}`],
    [[opts], `const o = load("opts");\ntext(o);\n${exec("{...o}")}`],
    [[opts], `text(load("opts").cmd);\n${exec('load("opts")')}`],
    [[opts, 'store("again", {...load("opts"), workdir:"/repo"})'], exec('load("again")')],
    [[opts, 'const o = {...load("opts")};\nstore("again", o)'], exec('load("again")')],
    [[one], exec('{cmd:load("one")}')],
    [[one], exec('{cmd:"ls", cmd:load("one")}')],
    [[one], exec('{cmd:`${load("one")} --reply 1`}')],
    [[one], exec('{cmd:`cd /repo && ${load("one")}`}')],
    [[one], exec('{cmd:load("one") + " --reply 1"}')],
    [[one], exec('{cmd:"cd /repo && " + load("one")}')],
    [[one], `const c = load("one");\n${exec('{cmd:c + " --reply 1"}')}`],
    [[one], `if (load("one")) ${exec('{cmd:load("one")}')}`],
    [[opts], exec('{cmd:load("opts").cmd}')],
    [[opts], `const o = load("opts");\n${exec("{cmd:o.cmd}")}`],
    [[opts], exec('\n  // approve\n  load("opts"),\n')],
    [[one], 'const run = (c) => tools.exec_command({cmd:c});\nawait run(load("one"))'],
    [[opts], 'const run = async (o) => tools.exec_command(o);\nawait run(load("opts"))'],
    [
      [one, 'store("run", "async c => tools.exec_command({cmd:c})")'],
      'const run = eval(load("run"));\nawait run(load("one"))',
    ],
    [[one], `const c = load("one");\n${exec("{cmd:c}")}`],
    [[one], `const cmd = load("one");\n${exec("{cmd}")}`],
    [[one, 'store("again", {cmd:load("one")})'], exec('load("again")')],
    [
      [one, 'store("run", "async c => tools.exec_command({cmd:c})")'],
      'await eval(load("run"))(load("one"))',
    ],
    [
      [one, 'store("run", "await tools.exec_command({cmd:load(\'one\')})")'],
      'await eval(load("run"))',
    ],
  ];
  assertEquals(genuine.filter(([stores, call]) => !atRoot(stores, call, APPROVED)), []);

  const reply = { last_assistant_message: "The design is open in Chrome." };
  const stored = [`store("opts", ${hidden[0]})`];
  assertEquals((await run(CLEAR, reply, entries(ROOT, SUB, stored, loadAll, SHOWN))).code, 2);
  const shown = [`store("opts", ${visible[0]})`];
  assertEquals((await run(CLEAR, reply, entries(ROOT, SUB, shown, loadAll, SHOWN))).code, 2);
  assertEquals((await run(CLEAR, reply, entries(SUB, ROOT, shown, loadAll, APPROVED))).code, 0);
  assertEquals((await run(CLEAR, reply, entries(ROOT, SUB, [sub], copied, SHOWN))).code, 2);
  assertEquals((await run(CLEAR, reply, entries(ROOT, SUB, [quiet], copied, APPROVED))).code, 0);
  for (const [stores, call] of genuine.slice(0, 2)) {
    assertEquals((await run(CLEAR, reply, entries(ROOT, SUB, stores, call, APPROVED))).code, 0);
  }
  for (
    const [stores, call] of [
      mutated[0],
      mutated[12],
      parts[0],
      dollar[0],
      overridden[0],
      overridden[6],
      overridden[20],
    ]
  ) {
    assertEquals((await run(CLEAR, reply, entries(ROOT, SUB, stores, call, SHOWN))).code, 2);
  }
});

Deno.test("an approval counts only as the command that a Codex script finally runs", async () => {
  const text = JSON.stringify, real = text(APPROVE), shown = text(EXAMPLE);
  const exec = (input: string) => `await tools.exec_command(${input})`;
  const opts = (command: string, key = "opts") => `store("${key}", {cmd:${command}})`;
  const one = `store("one", ${real})`, example = `store("one", ${shown})`;
  const more = 'store("more", {yield_time_ms:1000})',
    helper = (body: string) => `store("run", ${text(body)})`;
  type Case = [stores: string[], call: string];
  const entries = ([stores, call]: Case, output: string) => [
    turn("gpt-6.3-astra"),
    codexUser("go"),
    ...codexRan("present", exec(`{cmd:${text(PRESENT)}}`), OPENED),
    ...stores.flatMap((store, index) => codexRan(`store${index}`, store, "")),
    ...codexRan("call", call, output),
  ];
  const open = (cases: Case[], output: string) =>
    cases.filter((one) => presentedSincePrompt(entries(one, output)));
  const closed = (cases: Case[], output: string) =>
    cases.filter((one) => !presentedSincePrompt(entries(one, output)));

  // The last option that names a command is the one that runs, written out or loaded.
  const replaced: Case[] = [
    [[opts(shown)], exec(`{cmd:${real}, ...load("opts")}`)],
    [[opts(shown)], `const o = {cmd:${real}, ...load("opts")};\n${exec("o")}`],
    [[opts(shown)], `const o = load("opts");\n${exec(`{cmd:${real}, ...o}`)}`],
    [[opts(shown)], `const c = ${real};\n${exec('{cmd:c, ...load("opts")}')}`],
    [[opts(shown)], exec(`{...{cmd:${real}}, ...load("opts")}`)],
    [[], exec(`{cmd:${real}, ...other}`)],
    [[], exec(`{cmd:${real}, cmd:${shown}}`)],
    [[], exec(`{cmd:${shown}, note:${real}}`)],
    [[opts(shown), `store("x", {cmd:${real}, ...load("opts")})`], exec('load("x")')],
    [[opts(shown), `const c = ${real};\nstore("x", {cmd:c, ...load("opts")})`], exec('load("x")')],
    [[opts(shown), 'store("x", {...load("opts")})'], exec(`{cmd:${real}, ...load("x")}`)],
    [[], exec(`{cmd:${real}.replace("deno", "echo deno")}`)],
    [[], exec(`{cmd:ready ? ${real} : ${shown}}`)],
    [[], `text(${real});\n${exec(`{cmd:${shown}}`)}`],
  ];
  const last: Case[] = [
    [[opts(shown)], exec(`{...load("opts"), cmd:${real}}`)],
    [[opts(real)], exec(`{cmd:${shown}, ...load("opts")}`)],
    [[more], exec(`{cmd:${real}, ...load("more")}`)],
    [[more], `const o = load("more");\n${exec(`{cmd:${real}, ...o}`)}`],
    [[more, 'store("x", {...load("more")})'], exec(`{cmd:${real}, ...load("x")}`)],
    [[more, `store("x", {cmd:${real}, ...load("more")})`], exec('load("x")')],
    [[opts(shown), `store("x", {...load("opts"), cmd:${real}})`], exec('load("x")')],
    [[], exec("{cmd:String.raw`deno task design:gate1-approve /d.md`}")],
    [[], exec(`{cmd:[${real}, "--reply 1"].join(" ")}`)],
    [[], `for (const cmd of ["ls", ${real}]) ${exec("{cmd}")}`],
  ];

  // A copy keeps the value it was made from. A saved script loads its value when it runs.
  const copies = (first: string, second: string): Case[] => [
    [[opts(first), 'store("x", {...load("opts")})', opts(second)], exec('load("x")')],
    [[opts(first), 'store("x", load("opts"))', opts(second)], exec('load("x")')],
    [[opts(first), 'const o = load("opts");\nstore("x", o)', opts(second)], exec('load("x")')],
    [[opts(first), 'store("x", {cmd:load("opts").cmd})', opts(second)], exec('load("x")')],
    [
      [
        opts(first),
        'store("x", {...load("opts")})',
        'store("y", {...load("x")})',
        opts(second),
        opts(second, "x"),
      ],
      exec('load("y")'),
    ],
    [[opts(first), 'store("opts", {...load("opts"), yield_time_ms:1000})'], exec('load("opts")')],
    [
      [`${opts(first)};\nstore("x", {...load("opts")});\n${opts(second)}`],
      exec('load("x")'),
    ],
    [
      [opts(first), `const o = load("opts");\n${opts(second)};\nstore("x", o)`],
      exec('load("x")'),
    ],
    [[opts(first)], `const o = load("opts");\n${opts(second)};\n${exec("o")}`],
    [[opts(second)], `${opts(first)};\n${exec('load("opts")')}`],
  ];
  const later = (first: string, second: string): Case => [
    [first, helper("await tools.exec_command({cmd:load('one')})"), second],
    'await eval(load("run"))',
  ];

  // A helper counts only when it surely hands its value to the command.
  const called = (body: string): Case[] => [
    [[one, helper(body)], 'await eval(load("run"))(load("one"))'],
    [[one, helper(body)], 'const run = eval(load("run"));\nawait run(load("one"))'],
    [[one], `const run = ${body};\nawait run(load("one"))`],
    [[helper(body)], `await eval(load("run"))(${real})`],
    [[], `const run = ${body}\nawait run(${real})`],
  ];
  const forwards = [
    "async c => tools.exec_command({cmd:c})",
    "cmd => tools.exec_command({cmd})",
    "async (c) =>\n  await tools.exec_command({cmd:c, workdir:'/repo', yield_time_ms:1000})",
    "async (c) => { const r = await tools.exec_command({cmd:c}); text(r.output); return r; }",
    "async c => { text(c); return await tools.exec_command({cmd:`cd /repo && ${c}`}); }",
    "async c => text((await tools.exec_command({cmd:c})).output)",
    "async function (c) { return await tools.exec_command({cmd:c}); }",
  ];
  const keeps = [
    "async c => text(c)",
    "async c => 1",
    "c => 'tools.exec_command(c)'",
    "c => `tools.exec_command({cmd:c})`",
    "async c => { /* tools.exec_command({cmd:c}) */ text(c) }",
    `async c => { c = ${shown}; await tools.exec_command({cmd:c}) }`,
    `async c => tools.exec_command({cmd:c, cmd:${shown}})`,
    "async c => tools.exec_command({cmd:c, ...other})",
    `async c => { text(c); await tools.exec_command({cmd:${shown}}) }`,
    "async c => tools.exec_command({cmd:'echo ' + c})",
    "async c => false && tools.exec_command({cmd:c})",
    "async c => { if (ready) await tools.exec_command({cmd:c}) }",
    "async c => { return text(c); await tools.exec_command({cmd:c}) }",
  ];
  const named: [string, string][] = [
    ["function run(c) { return tools.exec_command({cmd:c}); }", "function run(c) { text(c); }"],
    ["const run = (c) => tools.exec_command({cmd:c});", "const run = (c) => text(c);"],
  ];
  const listed = (body: string): Case[] => [
    [[], `${body}\nawait run(${real})`],
    [[], `${body}\nawait Promise.all(["ls", ${real}].map(run))`],
  ];

  assertEquals(
    closed([
      ...replaced,
      ...copies(shown, real),
      later(one, example),
      ...keeps.flatMap(called),
      ...named.flatMap(([, prints]) => listed(prints)),
      // Nothing shows what an unseen helper does.
      [[one], 'await eval(load("run"))(load("one"))'],
    ], SHOWN),
    [],
  );
  assertEquals(
    open([
      ...last,
      ...copies(real, shown),
      later(example, one),
      ...forwards.flatMap(called),
      ...named.flatMap(([runs]) => listed(runs)),
    ], APPROVED),
    [],
  );

  const reply = { last_assistant_message: "The design is open in Chrome." };
  const ends: [Case, string, number][] = [
    [replaced[0], SHOWN, 2],
    [copies(shown, real)[0], SHOWN, 2],
    [called(keeps[0])[0], SHOWN, 2],
    [last[0], APPROVED, 0],
    [copies(real, shown)[0], APPROVED, 0],
    [called(forwards[0])[0], APPROVED, 0],
  ];
  await Promise.all(
    ends.map(async ([one, output, code]) =>
      assertEquals((await run(CLEAR, reply, entries(one, output))).code, code, text(one))
    ),
  );
});

Deno.test("a Codex script approves only with a command that it reaches", async () => {
  const text = JSON.stringify, real = text(APPROVE), shown = text(EXAMPLE);
  const exec = (input: string) => `await tools.exec_command(${input})`;
  const call = (command: string) => exec(`{cmd:${command}}`);
  const saves = (key: string, value: string) => `store("${key}", ${value})`;
  type Case = [stores: string[], call: string];
  const entries = ([stores, call]: Case, output: string) => [
    turn("gpt-6.3-astra"),
    codexUser("go"),
    ...codexRan("present", exec(`{cmd:${text(PRESENT)}}`), OPENED),
    ...stores.flatMap((store, index) => codexRan(`store${index}`, store, "")),
    ...codexRan("call", call, output),
  ];
  const waits = (cases: Case[], output: string, open: boolean) =>
    cases.filter((one) => presentedSincePrompt(entries(one, output)) !== open);
  const alone = (calls: string[]): Case[] => calls.map((one) => [[], one]);

  // A helper that nothing calls runs nothing, and neither does code that is skipped or only perhaps
  // reached.
  const approve = `const approve = async () => tools.exec_command({cmd:${real}});`;
  const print = `text(${text(SHOWN)});`;
  const unreached = alone([
    `${approve}\n${print}`,
    `${approve}\ntext(approve);`,
    `async function approve() { ${call(real)}; }\n${print}`,
    `if (false) ${call(real)};\n${print}`,
    `if (false) { ${approve} await approve(); }\n${print}`,
    `const ready = false;\nif (ready) ${call(real)};\n${print}`,
    `if (ready) ${call(real)};\n${print}`,
    `while (false) ${call(real)};\n${print}`,
    `for (const c of []) ${call(real)};\n${print}`,
    `for (const c of more) ${call(real)};\n${print}`,
    `false && (${call(real)});\n${print}`,
    `true || (${call(real)});\n${print}`,
    `ready ?? (${call(real)});\n${print}`,
    `true ? ${print.slice(0, -1)} : ${call(real)};`,
    `switch (1) { case 2: ${call(real)}; }\n${print}`,
    `try { ${print} } catch { ${call(real)}; }`,
    `${print} exit();\n${call(real)};`,
    `${print} throw new Error("x");\n${call(real)};`,
    `${print} if (ready) exit();\n${call(real)};`,
    `async function go() { ${print} return; ${call(real)}; }\nawait go();`,
    `async function go() { ${print} if (ready) return; ${call(real)}; }\nawait go();`,
    `for (const c of [1]) { ${print} break; ${call(real)}; }`,
    `const o = {approve() { return tools.exec_command({cmd:${real}}); }};\n${print}`,
    `${approve}\n[].map(approve);\n${print}`,
    `setTimeout(async () => ${call(real)}, 1e6);\n${print}`,
    `later(async () => ${call(real)});\n${print}`,
  ]);
  const reached = alone([
    `${approve}\nawait approve();`,
    `${approve}\nconst r = await approve(); text(r.output);`,
    `async function approve() { return ${call(real)}; }\nawait approve();`,
    `if (true) ${call(real)};`,
    `const ready = true;\nif (ready) { ${call(real)}; } else { text("no"); }`,
    `if (ready) text("a"); else text("b");\n${call(real)};`,
    `true && (${call(real)});`,
    `false || (${call(real)});`,
    `switch (1) { case 2: text("a"); break; default: ${call(real)}; }`,
    `try { ${call(real)}; } catch (e) { text(e); }`,
    `try { ${call(real)}; } finally { text("done"); }`,
    `async function go() { if (false) return; ${call(real)}; }\nawait go();`,
    `for (const c of [1, 2]) { if (c === 1) continue; ${call(real)}; }`,
    `const o = {approve() { return tools.exec_command({cmd:${real}}); }};\nawait o.approve();`,
    `const r = await Promise.all([1].map(async () => ${call(real)}));\ntext(r[0].output);`,
    `(async () => { ${call(real)}; })();`,
    `const { exec_command: go } = tools;\nawait go({cmd:${real}});`,
    `let n = 0;\nwhile (n < 1) { ${call(real)}; n++; }`,
  ]);

  // The helper that a name holds when it is called is the one that runs.
  const forwards = "async c => tools.exec_command({cmd:c})", prints = "c => text(c)";
  const declared = `let run = ${forwards};`, runIt = `await run(${real});\n${print}`;
  const rebound = [
    `${declared}\nrun = ${prints};\n${runIt}`,
    `${declared}\nif (ready) run = ${prints};\n${runIt}`,
    `${declared}\nconst swap = () => { run = ${prints}; };\nswap();\n${runIt}`,
    `${declared}\n[run] = [${prints}];\n${runIt}`,
    `${declared}\n({run} = {run:${prints}});\n${runIt}`,
    `${declared}\n{ const run = ${prints}; ${runIt} }`,
    `${declared}\nconst go = async (run) => { ${runIt} };\nawait go(${prints});`,
    `${declared}\nawait (async () => { let run = ${prints}; ${runIt} })();`,
    `${declared}\nfor (const run of [${prints}]) { ${runIt} }`,
    `async function run(c) { return tools.exec_command({cmd:c}); }\nrun = ${prints};\n${runIt}`,
    `async function run(c) { return tools.exec_command({cmd:c}); }\nfunction run(c) { text(c); }\n${runIt}`,
    `const o = {run:${forwards}};\no.run = ${prints};\nawait o.run(${real});\n${print}`,
    `const o = {run:${forwards}};\no[name] = ${prints};\nawait o.run(${real});\n${print}`,
    `const tools = {exec_command:${prints}};\n${call(real)};\n${print}`,
    `tools.exec_command = ${prints};\n${call(real)};\n${print}`,
    `${declared}\neval("run = c => text(c)");\n${runIt}`,
    `${declared}\neval(more);\n${runIt}`,
    `const runs = [${forwards}, ${prints}];\nawait runs[1](${real});\n${print}`,
  ];
  const bound = [
    `let run = ${prints};\nrun = ${forwards};\nawait run(${real});`,
    `${declared}\n{ const run = ${prints}; run("x"); }\nawait run(${real});`,
    `${declared}\nconst go = run;\nrun = ${prints};\nawait go(${real});`,
    `const o = {run:${prints}};\no.run = ${forwards};\nawait o.run(${real});`,
    `const runs = [${forwards}, ${prints}];\nawait runs[0](${real});`,
  ];

  // A saved script uses the values as they are when it runs, whatever the call saves afterwards.
  const loads = saves("run", text("tools.exec_command({cmd:load('one')})"));
  const runs = 'text((await eval(load("run"))).output);';
  const order = (first: string, second: string): Case[] => [
    [[saves("one", first), loads], `${runs}\n${saves("one", second)};`],
    [[saves("one", first), loads], `${runs} ${saves("one", second)}; ${saves("one", second)};`],
    [[saves("one", second), loads], `${saves("one", first)};\n${runs}`],
    [[saves("one", second), loads], `${saves("one", first)};\n${runs}\n${saves("one", second)};`],
    [[saves("one", first)], `${call('load("one")')};\n${saves("one", second)};`],
    [
      [saves("one", first), loads, saves("go", text('eval(load("run"))'))],
      `await eval(load("go"));\n${saves("one", second)};`,
    ],
    [
      [saves("one", first)],
      `const keep = async () => ${call('load("one")')};\nawait keep();\n${saves("one", second)};`,
    ],
  ];

  // Only the command that is picked from a list runs, and an unknown pick is no command.
  const picked = (first: string, second: string) => [
    call(`[${first}, ${second}][0]`),
    call(`[${first}, ${second}].at(0)`),
    call(`[${second}, ${first}].at(-1)`),
    call(`[${second}, ${first}].slice(1)[0]`),
    call(`[${second}, ${first}].pop()`),
    call(`{a:${first}, b:${second}}.a`),
    call(`{a:${first}, b:${second}}["a"]`),
    `const all = [${first}, ${second}], n = 0;\n${call("all[n]")}`,
    `const [one, two] = [${first}, ${second}];\n${call("one")}`,
    `const {a} = {a:${first}, b:${second}};\n${call("a")}`,
    call(`(${second}, ${first})`),
  ];
  const unknown = [
    call(`[${shown}, ${real}][n]`),
    call(`[${real}, ${real}][n]`),
    call(`[${real}, ${shown}].find(one)`),
    call(`[${shown}, ${real}].sort()[0]`),
    call(`{a:${shown}, b:${real}}[name]`),
  ];

  // A name that is worked out can replace any saved value. Only a later write settles one again.
  const named = "store(Object.keys({one:1})[0], ";
  const replacedKey = (first: string, second: string): Case[] => [
    [[`${saves("one", second)};\n${named}${first});`], call('load("one")')],
    [[saves("one", second), `${named}${first});`], call('load("one")')],
    [[], `${saves("one", second)};\n${named}${first});\n${call('load("one")')};`],
  ];
  const settledKey = (first: string, second: string): Case[] => [
    [[`${named}${second});\n${saves("one", first)};`], call('load("one")')],
    [[], `${named}${second});\n${saves("one", first)};\n${call('load("one")')};`],
  ];

  // A method works on what it is called on, and an arrow on what was around it.
  const method = "run() { return tools.exec_command({cmd:this.cmd}); }";
  const go = (name: string) => `const r = await ${name}.run(); text(r.output);`;
  const receivers = (first: string, second: string) => [
    `const a = {cmd:${second}, ${method}};\nconst b = {...a, cmd:${first}};\n${go("b")}`,
    `const a = {cmd:${second}, ${method}};\nconst b = Object.assign({}, a, {cmd:${first}});\n${
      go("b")
    }`,
    `const a = {cmd:${second}, ${method}};\nconst b = {cmd:${first}, run:a.run};\n${go("b")}`,
    `const a = {cmd:${first}, ${method}};\nconst b = {...a, cmd:${second}};\n${go("a")}`,
    `const a = {cmd:${first}, make() { return {cmd:${second}, run:() => ${"tools.exec_command({cmd:this.cmd})"}}; }};\nconst b = a.make();\n${
      go("b")
    }`,
  ];

  // A loop reads each item when it gets there.
  const turns = (first: string, second: string) => {
    const jobs = `const jobs = ["true", ${second}];`, change = `jobs[1] = ${first};`;
    return [
      `${jobs}\nfor (const cmd of jobs) { ${change} ${call("cmd")}; }`,
      `${jobs}\nfor (const i in jobs) { ${change} ${call("jobs[i]")}; }`,
      `${jobs}\njobs.forEach((cmd, i) => { ${change} if (i) go = cmd; });\n${call("go")};`
        .replace("const jobs", 'let go = "true";\nconst jobs'),
      `const jobs = ["true"];\nfor (const cmd of jobs) { if (jobs.length < 2) jobs.push(${first}); ${
        call("cmd")
      }; }`,
    ];
  };
  const shrunk = alone([
    `const jobs = ["true", ${real}];\nfor (const cmd of jobs) { jobs.pop(); ${
      call("cmd")
    }; }\n${print}`,
    `const jobs = ["true", ${real}];\nfor (const cmd of jobs) { change(jobs); ${
      call("cmd")
    }; }\n${print}`,
  ]);

  // What is skipped runs nothing, even in the middle of an expression.
  const once = `(${call(real)})`, none = 'const log = JSON.parse("null");';
  const skipped = alone([
    `switch (true) { case true: ${print} break; case ${once}.exit_code === 0: break; }`,
    `switch (ready) { case true: ${print} break; case ${once}.exit_code: break; }`,
    `${none}\nlog?.${once};\n${print}`,
    `log?.${once};\n${print}`,
    `const log = more[0];\nlog?.${once};\n${print}`,
    `const log = more[0];\nlog?.a.b${once};\n${print}`,
    `try { JSON.parse(""); ${call(real)}; } catch { ${print} }`,
    `try { JSON.parse(more); ${call(real)}; } catch { ${print} }`,
    `try { new RegExp(more); ${call(real)}; } catch { ${print} }`,
  ]);
  const notSkipped = alone([
    `switch (true) { case false: break; case ${once} !== 0: break; }`,
    `switch (true) { case true: ${call(real)}; break; case false: break; }`,
    `const log = (one) => one;\nlog?.${once};`,
    `const r = await tools.exec_command?.({cmd:${real}});\ntext(r?.output);`,
    `const o = JSON.parse('{"a":[1]}');\nif (o.a[0] === 1) ${call(real)};`,
    `try { JSON.parse(""); } catch { ${call(real)}; }`,
    `try { JSON.parse(more); } catch { text("no"); }\n${call(real)};`,
  ]);

  const kept: Case[] = [
    ...unreached,
    ...replacedKey(shown, real),
    [[`${saves("one", real)};\neval(more);`], call('load("one")')],
    ...alone(receivers(shown, real)),
    ...alone(turns(shown, real)),
    ...shrunk,
    ...skipped,
    ...alone(rebound),
    ...order(shown, real),
    ...alone(picked(shown, real)),
    ...alone(unknown),
  ];
  const ended = [
    ...reached,
    ...settledKey(real, shown),
    ...alone(receivers(real, shown)),
    ...alone(turns(real, shown)),
    ...notSkipped,
    ...alone(bound),
    ...order(real, shown),
    ...alone(picked(real, shown)),
    ...alone([
      call(`[${real}, "--reply 1"].join(" ")`),
      call(`["cd /repo", ${real}].join(" && ")`),
      call(text(["bash", "-lc", APPROVE])),
      call(text(APPROVE.split(" "))),
    ]),
  ];
  assertEquals(waits(kept, SHOWN, true), []);
  assertEquals(waits(ended, APPROVED, false), []);

  // A script file counts in the same way, as do the files that the script itself writes.
  const write = (body: string) => call(text(`printf '%s\\n' ${text(body)} > /tmp/go.sh`));
  const file = call('"bash /tmp/go.sh"'), example = `echo '${APPROVED}'`;
  assertEquals(
    waits(
      [
        [[write(APPROVE)], `const go = async () => ${file};\n${print}`],
        [[write(APPROVE)], `if (false) ${file};\n${print}`],
        [[write(APPROVE)], call('["echo hi", "bash /tmp/go.sh"][0]')],
        [[write(APPROVE)], `${write(example)};\n${file}`],
        [[write(APPROVE)], `if (ready) ${write(example)};\n${file}`],
        [[write(example)], `const go = async () => ${write(APPROVE)};\n${file}`],
      ],
      SHOWN,
      true,
    ),
    [],
  );
  assertEquals(
    waits(
      [
        [[write(APPROVE)], file],
        [[write(APPROVE)], `const go = async () => ${file};\nawait go();`],
        [[write(example)], `${write(APPROVE)};\n${file}`],
        [[write(APPROVE)], exec('{cmd:"bash go.sh", workdir:"/tmp"}')],
        [
          [call(text(`printf '%s\\n' ${text(APPROVE)} > sub/go.sh`))],
          exec('{cmd:"bash go.sh", workdir:"sub"}'),
        ],
      ],
      APPROVED,
      false,
    ),
    [],
  );

  const reply = { last_assistant_message: "The design is open in Chrome." };
  const ends: [Case, string, number][] = [
    [unreached[0], SHOWN, 2],
    [unreached[3], SHOWN, 2],
    [alone(rebound)[0], SHOWN, 2],
    [order(shown, real)[0], SHOWN, 2],
    [alone(picked(shown, real))[0], SHOWN, 2],
    [reached[0], APPROVED, 0],
    [alone(bound)[0], APPROVED, 0],
    [order(real, shown)[0], APPROVED, 0],
    [alone(picked(real, shown))[0], APPROVED, 0],
  ];
  await Promise.all(
    ends.map(async ([one, output, code]) =>
      assertEquals((await run(CLEAR, reply, entries(one, output))).code, code, text(one))
    ),
  );
});

Deno.test("a Codex folder counts only when one string gives all of it", async () => {
  const exec = (cmd: string, folder: string) =>
    `await tools.exec_command({cmd:${JSON.stringify(cmd)}, ${folder}})`;
  const REPO = 'workdir:"/repo"', ROOT = "inner.sh", SUB = "examples/inner.sh";
  /** One folder holds the real approval and the other an example. Then `folder` runs one of them. */
  const entries = (real: string, example: string, folder: string, output: string) => [
    turn("gpt-6.3-astra"),
    codexUser("go"),
    ...codexRan("a", exec(PRESENT, REPO), OPENED),
    ...codexRan("b", exec(`printf '%s\\n' '${APPROVE}' > ${real}`, REPO), ""),
    ...codexRan("c", exec(`printf '%s\\n' "echo '${APPROVED}'" > ${example}`, REPO), ""),
    ...codexRan("d", exec("bash inner.sh", folder), output),
  ];
  const closes = (real: string, example: string, folder: string, output: string) =>
    !presentedSincePrompt(entries(real, example, folder, output));
  const partial = [
    'workdir:"/repo" + "/examples"',
    "workdir:'/repo' + '/examples'",
    'workdir:"/repo" + sub',
    'workdir:"/repo"\n  + sub',
    'workdir:"/repo" /* root */ + sub',
    'workdir:"/repo".concat("/examples")',
    "workdir:`/repo${sub}`",
    'workdir:("/repo" + sub)',
    'workdir:sub || "/repo"',
    'workdir:"/repo", ...options',
    '["workdir"]:"/repo" + sub',
    '"workdir":"/repo" + "/examples"',
    'workdir:"/repo\\u002fexamples"',
  ];
  // Neither script can be shown to have run, so neither closes the design.
  assertEquals(
    partial.filter((one) => closes(ROOT, SUB, one, SHOWN) || closes(SUB, ROOT, one, APPROVED)),
    [],
  );
  const whole = [
    'workdir:"/repo/examples"',
    "workdir: '/repo/examples' ",
    "workdir:`/repo/examples`",
    '"workdir":"/repo/examples"',
    '["workdir"]:"/repo/examples"',
    'workdir:"/repo/examples", yield_time_ms:1000',
  ];
  assertEquals(
    whole.filter((one) => closes(ROOT, SUB, one, SHOWN) || !closes(SUB, ROOT, one, APPROVED)),
    [],
  );
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const ends: [string, number][] = [[partial[0], 2], [whole[0], 2], [REPO, 0]];
  await Promise.all(
    ends.map(async ([folder, code]) =>
      assertEquals((await run(CLEAR, reply, entries(ROOT, SUB, folder, SHOWN))).code, code, folder)
    ),
  );
});

Deno.test("a printed script is followed the same way however its words are quoted", () => {
  const run: Step = ["bash /tmp/p.sh", OPENED];
  const written = (words: string, file = "> /tmp/p.sh"): Step[] => [
    [`printf '%s\\n' ${words} ${file}`, ""],
    run,
  ];
  checkOpen({
    "single quotes": written(`'${PRESENT}'`),
    "escaped spaces": written("deno\\ task\\ design:gate1\\ /d.md"),
    "joined quotes": written(`'deno task design:'"gate1 /d.md"`),
    "escapes inside double quotes": written(`"cd \\"/x\\"; ${PRESENT}"`),
    "ANSI-C quotes": written(`$'${PRESENT}'`),
    "a word the shell expands": written("{deno\\ task,}\\ design:gate1"),
    "a variable": written('"deno task $NAME"'),
    "a substitution": written('"$(cat part)"'),
    "a copy made by tee": written(`'${PRESENT}'`, "| tee /tmp/p.sh"),
    "a line added to an unseen file": written("'echo hi'", ">> /tmp/p.sh"),
    "a changed copy": written("'deno task design:x /d.md'", "| sed s/x/gate1/ > /tmp/p.sh"),
    "an escape this file does not decode": [
      ["printf 'deno\\040task design:gate1 /d.md' > /tmp/p.sh", ""],
      run,
    ],
    "echo with escapes": [[`echo -e 'cd /x\\n${PRESENT}' > /tmp/p.sh`, ""], run],
    "a file that another program wrote": [["sed 's/@/gate1/' template > /tmp/p.sh", ""], run],
  }, true);
  // A script that only reads an old log presents nothing, and neither does a command beside one.
  checkOpen({
    "an inert script with escaped spaces": written("cat\\ saved.log"),
    "an inert script with joined quotes": written(`'cat '"saved.log"`),
    "a filter beside an old log": [[`echo '{"a":1}' | jq . ; cat saved.log`, OPENED]],
    "a program beside an old log": [
      [`echo '{"a":1}' | python3 -c 'print(1)'; cat saved.log`, OPENED],
    ],
  }, false);
});

Deno.test("the hook refuses the reported commands in both transcript formats", async () => {
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const cases: Step[][] = [
    [[`cat <<'END' | env -u DEBUG bash\n${PRESENT}\nEND`, OPENED]],
    [[PRESENT, OPENED], [`${EXAMPLE} | xargs -0 echo`, SHOWN]],
    [[PRESENT, OPENED], [`${EXAMPLE} | bash -c 'cat'`, SHOWN]],
    [
      [PRESENT, OPENED],
      [`${EXAMPLE} | sed 's/^/echo /' > /tmp/example.sh`, ""],
      ["bash /tmp/example.sh", SHOWN],
    ],
    [
      ["printf '%s\\n' deno\\ task\\ design:gate1\\ /d.md > /tmp/p.sh", ""],
      ["bash /tmp/p.sh", OPENED],
    ],
  ];
  await Promise.all(
    cases.flatMap(inBothFormats).map(async ([format, entries]) =>
      assertEquals((await run(CLEAR, reply, entries)).code, 2, `${format}: ${entries.length} rows`)
    ),
  );
});

Deno.test("a presentation counts when its state folder is a relative path", async () => {
  const reply = { last_assistant_message: "The design is open in Chrome." };
  const command = "deno task design:gate1 /d.md --state-dir ./state";
  const output = OPENED.replace("/x.json", "state/0a1b2c.json");
  const claude = [user("go"), ...ran("a", command, output)];
  const astra = [
    turn("gpt-6.3-astra"),
    codexUser("go"),
    ...codexRan("a", `await tools.exec_command({cmd:"${command}"})`, output),
  ];
  assertEquals((await run(CLEAR, reply, claude)).code, 2);
  assertEquals((await run(CLEAR, reply, astra)).code, 2);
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

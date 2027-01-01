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

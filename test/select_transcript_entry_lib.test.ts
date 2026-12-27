// select_transcript_entry_lib.test.ts — web-jam-tools#565
//
// Unit tests for hooks/lib/select_transcript_entry.ts covering entry selection,
// sidechain/apiErrorMessage exclusion behavior, text/model extraction,
// and CLI invocation modes.

import { assertEquals, assertStringIncludes } from "@std/assert";
import { approval, checkIn, historyFixture, json, offer } from "./fixtures/agent_messages.ts";
import {
  conversationIdFromTranscriptPath,
  extractEntryModel,
  extractEntryText,
  getOpusGateInfo,
  isAntigravityEntry,
  isHumanPrompt,
  isOwnSessionUserTurnBoundary,
  isSubagentConversationEntry,
  isUserTurnBoundary,
  loadTranscript,
  parseAntigravityPayload,
  parseTranscriptJsonl,
  selectLastAssistantEntry,
  selectLastAttributedPrompt,
  selectLastHumanPromptEntry,
  selectLastUserEntry,
  selectSessionModel,
  tagAntigravityEntries,
  type TranscriptEntry,
} from "../hooks/lib/select_transcript_entry.ts";

const SCRIPT_PATH = new URL(
  "../hooks/lib/select_transcript_entry.ts",
  import.meta.url,
).pathname;

function userEntry(text: string): TranscriptEntry {
  return {
    type: "user",
    message: { role: "user", content: text },
  };
}

function assistantEntry(
  textOrBlocks: string | Array<{ type: string; text?: string; [key: string]: unknown }>,
  opts: { isSidechain?: boolean; isApiErrorMessage?: boolean; model?: string } = {},
): TranscriptEntry {
  const content = typeof textOrBlocks === "string"
    ? [{ type: "text", text: textOrBlocks }]
    : textOrBlocks;

  return {
    type: "assistant",
    ...(opts.isSidechain !== undefined ? { isSidechain: opts.isSidechain } : {}),
    ...(opts.isApiErrorMessage !== undefined ? { isApiErrorMessage: opts.isApiErrorMessage } : {}),
    message: {
      role: "assistant",
      model: opts.model ?? "claude-sonnet-4-6",
      content,
    },
  };
}

// --- selectLastAssistantEntry tests ---

Deno.test("selectLastAssistantEntry: returns null on empty array", () => {
  assertEquals(selectLastAssistantEntry([]), null);
});

Deno.test("selectLastAssistantEntry: ignores non-assistant entries", () => {
  const entries: TranscriptEntry[] = [
    userEntry("hello"),
    { type: "tool_result", message: { role: "user", content: "ok" } },
  ];
  assertEquals(selectLastAssistantEntry(entries), null);
});

Deno.test("selectLastAssistantEntry: ignores entries with null or undefined content", () => {
  const entries: TranscriptEntry[] = [
    { type: "assistant", message: { role: "assistant", content: null as unknown as string } },
    { type: "assistant", message: { role: "assistant" } },
  ];
  assertEquals(selectLastAssistantEntry(entries), null);
});

Deno.test("selectLastAssistantEntry: selects the single genuine assistant entry", () => {
  const entry = assistantEntry("Real message");
  const entries = [userEntry("Hi"), entry];
  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, entry);
});

Deno.test("selectLastAssistantEntry: selects the most recent genuine assistant entry", () => {
  const entry1 = assistantEntry("First reply");
  const entry2 = assistantEntry("Second reply");
  const entries = [userEntry("1"), entry1, userEntry("2"), entry2];
  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, entry2);
});

Deno.test("selectLastAssistantEntry: excludes isSidechain: true entries", () => {
  const realEntry = assistantEntry("Main conversation reply");
  const sidechainEntry = assistantEntry("Subagent message", { isSidechain: true });
  const entries = [userEntry("start"), realEntry, sidechainEntry];

  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, realEntry);
});

Deno.test("selectLastAssistantEntry: excludes isApiErrorMessage: true entries", () => {
  const realEntry = assistantEntry("Real reply before API retry");
  const errorEntry = assistantEntry("You have hit your usage limit...", {
    isApiErrorMessage: true,
  });
  const entries = [userEntry("start"), realEntry, errorEntry];

  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, realEntry);
});

Deno.test("selectLastAssistantEntry: skips multiple trailing excluded entries to find the genuine entry", () => {
  const realEntry = assistantEntry("Genuine reply");
  const sidechain1 = assistantEntry("Subagent chatter 1", { isSidechain: true });
  const sidechain2 = assistantEntry("Subagent chatter 2", { isSidechain: true });
  const errorEntry = assistantEntry("Synthetic API error", { isApiErrorMessage: true });
  const entries = [userEntry("start"), realEntry, sidechain1, errorEntry, sidechain2];

  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, realEntry);
});

Deno.test("selectLastAssistantEntry: returns null when all assistant entries are excluded", () => {
  const entries = [
    userEntry("start"),
    assistantEntry("Subagent chatter", { isSidechain: true }),
    assistantEntry("API error", { isApiErrorMessage: true }),
  ];
  assertEquals(selectLastAssistantEntry(entries), null);
});

// --- isUserTurnBoundary tests ---

Deno.test("isUserTurnBoundary: identifies genuine user messages with string content", () => {
  assertEquals(isUserTurnBoundary(userEntry("hello")), true);
  assertEquals(
    isUserTurnBoundary({ type: "user", message: { role: "user", content: "hi" } }),
    true,
  );
});

Deno.test("isUserTurnBoundary: identifies genuine user messages with text content blocks", () => {
  const entry: TranscriptEntry = {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "text", text: "user prompt text" }],
    },
  };
  assertEquals(isUserTurnBoundary(entry), true);
});

Deno.test("isUserTurnBoundary: returns false for tool_result entries and content blocks", () => {
  assertEquals(
    isUserTurnBoundary({ type: "tool_result", message: { role: "user", content: "ok" } }),
    false,
  );
  const userWithToolResult: TranscriptEntry = {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "output" }],
    },
  };
  assertEquals(isUserTurnBoundary(userWithToolResult), false);
});

Deno.test("isUserTurnBoundary: returns false for sidechain and apiErrorMessage entries", () => {
  assertEquals(
    isUserTurnBoundary({
      type: "user",
      isSidechain: true,
      message: { role: "user", content: "hi" },
    }),
    false,
  );
  assertEquals(
    isUserTurnBoundary({
      type: "user",
      isApiErrorMessage: true,
      message: { role: "user", content: "err" },
    }),
    false,
  );
});

Deno.test("isUserTurnBoundary: returns false for non-user entries", () => {
  assertEquals(isUserTurnBoundary(null), false);
  assertEquals(isUserTurnBoundary(undefined), false);
  assertEquals(isUserTurnBoundary({ type: "assistant" }), false);
  assertEquals(isUserTurnBoundary({ type: "attachment" }), false);
  assertEquals(isUserTurnBoundary({ type: "queue-operation" }), false);
});

// --- turn boundary and text fallback tests (web-jam-tools#596) ---

Deno.test("selectLastAssistantEntry: never returns an entry from before the most recent user entry", () => {
  const prevTurnAssistant = assistantEntry("Previous turn reply with bare ref #299");
  const toolUseEntry = assistantEntry([{ type: "tool_use", id: "t1", name: "Edit", input: {} }]);
  const entries = [
    userEntry("Turn 1 prompt"),
    prevTurnAssistant,
    userEntry("Turn 2 prompt — current turn"),
    toolUseEntry,
  ];

  // In the current turn (Turn 2), the only assistant entry carries no text.
  // It must return null rather than reaching back into Turn 1.
  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, null);
});

Deno.test("selectLastAssistantEntry: falls back within the current turn to the last assistant entry that carries text", () => {
  const turn1Assistant = assistantEntry("Turn 1 text");
  const turn2AssistantText = assistantEntry("Turn 2 initial explanation of the plan");
  const turn2ToolUse = assistantEntry([{ type: "tool_use", id: "t1", name: "Edit", input: {} }]);

  const entries = [
    userEntry("Turn 1"),
    turn1Assistant,
    userEntry("Turn 2"),
    turn2AssistantText,
    turn2ToolUse,
  ];

  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, turn2AssistantText);
  assertEquals(extractEntryText(selected), "Turn 2 initial explanation of the plan");
});

Deno.test("selectLastAssistantEntry: selects the last text-bearing entry in a turn spanning multiple assistant text entries", () => {
  const text1 = assistantEntry("First assistant text in turn");
  const text2 = assistantEntry("Second assistant text in turn");
  const toolUse = assistantEntry([{ type: "tool_use", id: "t2", name: "Bash", input: {} }]);

  const entries = [
    userEntry("Turn prompt"),
    text1,
    text2,
    toolUse,
  ];

  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, text2);
  assertEquals(extractEntryText(selected), "Second assistant text in turn");
});

Deno.test("selectLastAssistantEntry: returns null when current turn contains no assistant text at all", () => {
  const toolUse1 = assistantEntry([{ type: "tool_use", id: "t1", name: "Bash", input: {} }]);
  const toolUse2 = assistantEntry([{ type: "tool_use", id: "t2", name: "Edit", input: {} }]);

  const entries = [
    userEntry("Run some commands"),
    toolUse1,
    toolUse2,
  ];

  assertEquals(selectLastAssistantEntry(entries), null);
});

Deno.test("selectLastAssistantEntry: tool_result in current turn does not break turn boundary", () => {
  const text1 = assistantEntry("Starting work");
  const toolUse = assistantEntry([{ type: "tool_use", id: "t1", name: "Bash", input: {} }]);
  const toolResultEntry: TranscriptEntry = {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "command output" }],
    },
  };
  const text2 = assistantEntry("Finishing work");

  const entries = [
    userEntry("Please work on task"),
    text1,
    toolUse,
    toolResultEntry,
    text2,
  ];

  const selected = selectLastAssistantEntry(entries);
  assertEquals(selected, text2);
  assertEquals(extractEntryText(selected), "Finishing work");
});

Deno.test("selectLastAssistantEntry: with requireText: false returns tool-use entry in current turn", () => {
  const toolUse = assistantEntry(
    [{ type: "tool_use", id: "t1", name: "Bash", input: {} }],
    { model: "claude-haiku-3-5" },
  );
  const entries = [userEntry("Run tool"), toolUse];

  const selected = selectLastAssistantEntry(entries, { requireText: false });
  assertEquals(selected, toolUse);
  assertEquals(extractEntryModel(selected), "claude-haiku-3-5");
});

// --- extractEntryText tests ---

Deno.test("extractEntryText: returns empty string for null or missing message", () => {
  assertEquals(extractEntryText(null), "");
  assertEquals(extractEntryText(undefined), "");
  assertEquals(extractEntryText({ type: "assistant" }), "");
});

Deno.test("extractEntryText: extracts string content", () => {
  const entry: TranscriptEntry = {
    type: "assistant",
    message: { role: "assistant", content: "Direct text string" },
  };
  assertEquals(extractEntryText(entry), "Direct text string");
});

Deno.test("extractEntryText: extracts and joins multiple text blocks with newlines", () => {
  const entry = assistantEntry([
    { type: "text", text: "Paragraph 1" },
    { type: "tool_use", id: "t1", name: "Bash", input: {} },
    { type: "text", text: "Paragraph 2" },
  ]);
  assertEquals(extractEntryText(entry), "Paragraph 1\nParagraph 2");
});

Deno.test("extractEntryText: returns empty string if content has no text blocks", () => {
  const entry = assistantEntry([
    { type: "tool_use", id: "t1", name: "Bash", input: {} },
  ]);
  assertEquals(extractEntryText(entry), "");
});

// --- extractEntryModel tests ---

Deno.test("extractEntryModel: extracts model identifier", () => {
  const entry = assistantEntry("text", { model: "claude-opus-4-6" });
  assertEquals(extractEntryModel(entry), "claude-opus-4-6");
});

Deno.test("extractEntryModel: returns empty string for missing or non-string model", () => {
  assertEquals(extractEntryModel(null), "");
  assertEquals(extractEntryModel({ type: "assistant" }), "");
  assertEquals(extractEntryModel({ type: "assistant", message: { role: "assistant" } }), "");
});

// --- parseTranscriptJsonl tests ---

Deno.test("parseTranscriptJsonl: parses JSON lines and skips malformed lines", () => {
  const jsonl = [
    JSON.stringify(userEntry("hello")),
    "not valid json {{{",
    "",
    "   ",
    JSON.stringify(assistantEntry("world")),
  ].join("\n");

  const parsed = parseTranscriptJsonl(jsonl);
  assertEquals(parsed.length, 2);
  assertEquals(parsed[0].type, "user");
  assertEquals(parsed[1].type, "assistant");
});

// --- loadTranscript tests ---

Deno.test("loadTranscript: loads from a temporary file", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const lines = [
      JSON.stringify(userEntry("input")),
      JSON.stringify(assistantEntry("output")),
    ].join("\n");
    await Deno.writeTextFile(filePath, lines);

    const loaded = await loadTranscript(filePath);
    assertEquals(loaded.length, 2);
    assertEquals(loaded[1].type, "assistant");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadTranscript: loads from JSON payload containing transcript_path", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const lines = [JSON.stringify(assistantEntry("payload text"))].join("\n");
    await Deno.writeTextFile(filePath, lines);

    const payload = JSON.stringify({ transcript_path: filePath });
    const loaded = await loadTranscript(payload);
    assertEquals(loaded.length, 1);
    assertEquals(extractEntryText(loaded[0]), "payload text");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadTranscript: returns empty array on nonexistent file", async () => {
  const loaded = await loadTranscript("/nonexistent/file/path/does-not-exist.jsonl");
  assertEquals(loaded, []);
});

Deno.test("loadTranscript: loads from JSON payload containing last_assistant_message when transcript_path is absent (web-jam-tools#1139)", async () => {
  const payload = JSON.stringify({
    last_assistant_message: "Codex assistant response text",
    stop_hook_active: false,
  });
  const loaded = await loadTranscript(payload);
  assertEquals(loaded.length, 1);
  assertEquals(loaded[0].type, "assistant");
  assertEquals(extractEntryText(loaded[0]), "Codex assistant response text");
});

// --- CLI execution tests ---

async function runCli(
  args: string[],
  stdinInput?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const cmd = new Deno.Command("deno", {
    args: ["run", "--allow-read", SCRIPT_PATH, ...args],
    stdin: stdinInput !== undefined ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  if (stdinInput !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdinInput));
    await writer.close();
  }
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

Deno.test("CLI: --text prints extracted text for the last genuine assistant entry", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const lines = [
      JSON.stringify(userEntry("Question")),
      JSON.stringify(assistantEntry("Answer to question")),
      JSON.stringify(assistantEntry("Subagent response", { isSidechain: true })),
    ].join("\n");
    await Deno.writeTextFile(filePath, lines);

    const res = await runCli(["--text", filePath]);
    assertEquals(res.code, 0, res.stderr);
    assertEquals(res.stdout.trim(), "Answer to question");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: --model prints model name for the last genuine assistant entry", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const lines = [
      JSON.stringify(assistantEntry("Real answer", { model: "claude-haiku-3-5" })),
      JSON.stringify(
        assistantEntry("Subagent answer", { isSidechain: true, model: "claude-opus-4-6" }),
      ),
    ].join("\n");
    await Deno.writeTextFile(filePath, lines);

    const res = await runCli(["--model", filePath]);
    assertEquals(res.code, 0, res.stderr);
    assertEquals(res.stdout.trim(), "claude-haiku-3-5");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: --json prints raw JSON entry", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const real = assistantEntry("JSON reply");
    const lines = [
      JSON.stringify(real),
      JSON.stringify(assistantEntry("Synthetic error", { isApiErrorMessage: true })),
    ].join("\n");
    await Deno.writeTextFile(filePath, lines);

    const res = await runCli(["--json", filePath]);
    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim());
    assertEquals(parsed.type, "assistant");
    assertEquals(parsed.message.content[0].text, "JSON reply");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: reads from stdin when no path argument is given", async () => {
  const lines = [
    JSON.stringify(userEntry("Hi")),
    JSON.stringify(assistantEntry("Stdin reply")),
  ].join("\n");

  const res = await runCli(["--text"], lines);
  assertEquals(res.code, 0, res.stderr);
  assertEquals(res.stdout.trim(), "Stdin reply");
});

Deno.test("CLI: fails open (exit 0, empty output) on missing file", async () => {
  const res = await runCli(["--text", "/path/that/does/not/exist.jsonl"]);
  assertEquals(res.code, 0, res.stderr);
  assertEquals(res.stdout.trim(), "");
});

Deno.test("CLI: --text returns empty when current turn contains only tool-use, never returning previous turn text", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const lines = [
      JSON.stringify(userEntry("Turn 1 prompt")),
      JSON.stringify(assistantEntry("Turn 1 assistant text referencing bare #123")),
      JSON.stringify(userEntry("Turn 2 prompt — current turn")),
      JSON.stringify(assistantEntry([{ type: "tool_use", id: "t1", name: "Edit", input: {} }])),
    ].join("\n");
    await Deno.writeTextFile(filePath, lines);

    const res = await runCli(["--text", filePath]);
    assertEquals(res.code, 0, res.stderr);
    assertEquals(res.stdout.trim(), "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("CLI: --text returns earlier text within current turn when trailing entry is tool-use", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const lines = [
      JSON.stringify(userEntry("Turn 1 prompt")),
      JSON.stringify(assistantEntry("Turn 1 text")),
      JSON.stringify(userEntry("Turn 2 prompt")),
      JSON.stringify(assistantEntry("Turn 2 plan of action")),
      JSON.stringify(assistantEntry([{ type: "tool_use", id: "t1", name: "Bash", input: {} }])),
    ].join("\n");
    await Deno.writeTextFile(filePath, lines);

    const res = await runCli(["--text", filePath]);
    assertEquals(res.code, 0, res.stderr);
    assertEquals(res.stdout.trim(), "Turn 2 plan of action");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- selectLastUserEntry tests ---

Deno.test("selectLastUserEntry: returns null on empty array", () => {
  assertEquals(selectLastUserEntry([]), null);
});

Deno.test("selectLastUserEntry: selects the most recent genuine user prompt, skipping trailing tool_result", () => {
  const user1 = userEntry("First user prompt");
  const user2 = userEntry("Second user prompt");
  const toolResultEntry: TranscriptEntry = {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "cmd output" }],
    },
  };
  const entries = [
    user1,
    assistantEntry("Reply 1"),
    user2,
    assistantEntry([{ type: "tool_use", id: "t1", name: "Bash", input: {} }]),
    toolResultEntry,
  ];

  const selected = selectLastUserEntry(entries);
  assertEquals(selected, user2);
  assertEquals(extractEntryText(selected), "Second user prompt");
});

// --- selectSessionModel tests ---

Deno.test("selectSessionModel: returns model from latest genuine assistant entry", () => {
  const entries = [
    userEntry("prompt"),
    assistantEntry("reply", { model: "claude-opus-4-6" }),
    userEntry("second prompt"),
  ];
  assertEquals(selectSessionModel(entries), "claude-opus-4-6");
});

Deno.test("selectSessionModel: skips sidechain and api error messages across session", () => {
  const entries = [
    userEntry("prompt"),
    assistantEntry("reply", { model: "claude-opus-4-6" }),
    assistantEntry("subagent chatter", { isSidechain: true, model: "claude-haiku-3-5" }),
    assistantEntry("error", { isApiErrorMessage: true, model: "claude-haiku-3-5" }),
  ];
  assertEquals(selectSessionModel(entries), "claude-opus-4-6");
});

// --- isHumanPrompt / selectLastHumanPromptEntry tests (web-jam-tools#965) ---

function humanEntry(text: string): TranscriptEntry {
  return { type: "user", origin: { kind: "human" }, message: { role: "user", content: text } };
}

function notificationEntry(text: string): TranscriptEntry {
  return {
    type: "user",
    origin: { kind: "task-notification" },
    promptSource: "system",
    message: { role: "user", content: text },
  };
}

Deno.test("isHumanPrompt: accepts only a non-meta, non-tool_result user entry marked origin.kind human", () => {
  assertEquals(isHumanPrompt(humanEntry("hi")), true);
  assertEquals(isHumanPrompt(userEntry("no origin")), false);
  assertEquals(isHumanPrompt({ ...humanEntry("hi"), isMeta: true }), false);
  assertEquals(isHumanPrompt({ ...humanEntry("side"), isSidechain: true }), false);
  assertEquals(isHumanPrompt(notificationEntry("done")), false);
  assertEquals(
    isHumanPrompt({
      type: "user",
      origin: { kind: "human" },
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "x" }],
      },
    }),
    false,
  );
  assertEquals(isHumanPrompt(null), false);
});

Deno.test("selectLastHumanPromptEntry: skips a later task notification and isMeta entry", () => {
  const prompt = humanEntry("the real prompt");
  const entries = [
    prompt,
    assistantEntry("ok"),
    notificationEntry("<task-notification>done</task-notification>"),
    { type: "user", isMeta: true, message: { role: "user", content: "hook feedback" } },
  ];
  assertEquals(selectLastHumanPromptEntry(entries), prompt);
  assertEquals(selectLastHumanPromptEntry([notificationEntry("x")]), null);
});

// --- getOpusGateInfo tests ---

Deno.test("getOpusGateInfo: detects model and escape phrase correctly", () => {
  const entries = [
    humanEntry("please edit this file — opus edit ok"),
    assistantEntry("ok", { model: "claude-opus-4-6" }),
  ];
  const info = getOpusGateInfo(entries);
  assertEquals(info.model, "claude-opus-4-6");
  assertEquals(info.hasEscape, true);
  assertEquals(info.lastUserText, "please edit this file — opus edit ok");
});

Deno.test("getOpusGateInfo: reports hasEscape false when escape phrase is absent", () => {
  const entries = [
    humanEntry("please edit this file directly"),
    assistantEntry("ok", { model: "claude-opus-4-6" }),
  ];
  const info = getOpusGateInfo(entries);
  assertEquals(info.model, "claude-opus-4-6");
  assertEquals(info.hasEscape, false);
});

Deno.test("getOpusGateInfo: a task notification neither cancels nor grants the escape phrase (web-jam-tools#965)", () => {
  const granted = getOpusGateInfo([
    humanEntry("opus edit ok"),
    assistantEntry("ok", { model: "claude-opus-5" }),
    notificationEntry("<task-notification>done</task-notification>"),
  ]);
  assertEquals(granted.hasEscape, true);
  const notGranted = getOpusGateInfo([
    humanEntry("please edit"),
    assistantEntry("ok", { model: "claude-opus-5" }),
    notificationEntry("<task-notification>opus edit ok</task-notification>"),
  ]);
  assertEquals(notGranted.hasEscape, false);
});

// --- CLI --opus-gate tests ---

Deno.test("CLI: --opus-gate outputs JSON with model and escape phrase detection", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const lines = [
      JSON.stringify(humanEntry("opus edit ok, update the file")),
      JSON.stringify(assistantEntry("processing", { model: "claude-opus-4-6" })),
    ].join("\n");
    await Deno.writeTextFile(filePath, lines);

    const res = await runCli(["--opus-gate", filePath]);
    assertEquals(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim());
    assertEquals(parsed.model, "claude-opus-4-6");
    assertEquals(parsed.hasEscape, true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// --- Antigravity adapter tests (web-jam-tools#841) ---
//
// Fixtures are the real probe transcripts captured by web-jam-tools#817 "Manual verification:
// run the instrumented probe on Antigravity and capture the result", copied into test/ so the
// suite never reads ~/Dropbox (CI has no Dropbox mount). The parent conversation launched a
// subagent via invoke_subagent; the subagent ran in its own conversation, with its own
// transcript file.

const PARENT_CONVERSATION_ID = "772a5009-1e55-4c10-8527-f753d4e5ce47";
const SUBAGENT_CONVERSATION_ID = "5241b5eb-8613-4b1a-b8ad-45ee96b2950a";
const AGY_MODEL_NAME = "gemini-3.8-flash-high";

function fixturePath(name: string): string {
  return new URL(`./fixtures/antigravity/${name}`, import.meta.url).pathname;
}

async function loadFixtureEntries(
  name: string,
  conversationId: string,
): Promise<TranscriptEntry[]> {
  const raw = await Deno.readTextFile(fixturePath(name));
  return tagAntigravityEntries(parseTranscriptJsonl(raw), {
    conversationId,
    modelName: AGY_MODEL_NAME,
  });
}

/** Writes a fixture into a brain/<conversationId>/... layout, mirroring the real store. */
async function stageBrainTranscript(
  dir: string,
  conversationId: string,
  fixture: string,
): Promise<string> {
  const logDir = `${dir}/brain/${conversationId}/.system_generated/logs`;
  await Deno.mkdir(logDir, { recursive: true });
  const path = `${logDir}/transcript_full.jsonl`;
  await Deno.writeTextFile(path, await Deno.readTextFile(fixturePath(fixture)));
  return path;
}

Deno.test("isAntigravityEntry: recognizes the Antigravity shape and rejects the Claude Code shape", async () => {
  const entries = await loadFixtureEntries("parent-transcript_full.jsonl", PARENT_CONVERSATION_ID);
  assertEquals(entries.every(isAntigravityEntry), true);
  assertEquals(isAntigravityEntry(userEntry("hello")), false);
  assertEquals(isAntigravityEntry(assistantEntry("working", { model: "claude-opus-4-6" })), false);
  assertEquals(isAntigravityEntry(null), false);
});

// AC1 — extractEntryText returns real text for a well-formed Antigravity entry.
Deno.test("extractEntryText: returns the text of an Antigravity entry (was empty before the adapter)", async () => {
  const entries = await loadFixtureEntries(
    "subagent-transcript_full.jsonl",
    SUBAGENT_CONVERSATION_ID,
  );
  const prompt = entries.find((e) => e.step_index === 0);
  assertStringIncludes(extractEntryText(prompt), "echo subagent-probe-test");

  const finalResponse = entries.find((e) => e.step_index === 5);
  assertStringIncludes(extractEntryText(finalResponse), "Executed `echo subagent-probe-test`");
});

Deno.test("extractEntryText: returns empty for an Antigravity entry carrying only tool_calls", async () => {
  const entries = await loadFixtureEntries("parent-transcript_full.jsonl", PARENT_CONVERSATION_ID);
  const toolCallEntry = entries.find((e) => Array.isArray(e.tool_calls) && e.content === undefined);
  assertEquals(extractEntryText(toolCallEntry), "");
});

// AC2 — extractEntryModel resolves the model from session provenance, and stays fail-closed
// when there is none. Antigravity entries carry no model field of their own.
Deno.test("extractEntryModel: returns the payload-provided model for an Antigravity entry", async () => {
  const entries = await loadFixtureEntries("parent-transcript_full.jsonl", PARENT_CONVERSATION_ID);
  assertEquals(extractEntryModel(entries[0]), AGY_MODEL_NAME);
});

Deno.test("extractEntryModel: stays undetermined for an Antigravity entry with no session provenance", async () => {
  const raw = await Deno.readTextFile(fixturePath("parent-transcript_full.jsonl"));
  const untagged = parseTranscriptJsonl(raw);
  assertEquals(extractEntryModel(untagged[0]), "");
});

Deno.test("conversationIdFromTranscriptPath: reads the id from a brain path, and refuses to guess elsewhere", () => {
  assertEquals(
    conversationIdFromTranscriptPath(
      `/home/joshua/.gemini/antigravity-cli/brain/${PARENT_CONVERSATION_ID}/.system_generated/logs/transcript_full.jsonl`,
    ),
    PARENT_CONVERSATION_ID,
  );
  assertEquals(conversationIdFromTranscriptPath("/home/joshua/.gemini/tmp/proj/chats/x.jsonl"), "");
  assertEquals(conversationIdFromTranscriptPath(""), "");
  assertEquals(conversationIdFromTranscriptPath(null), "");
});

Deno.test("parseAntigravityPayload: recovers provenance, falling back to the transcript path", () => {
  const fromFields = parseAntigravityPayload({
    conversationId: SUBAGENT_CONVERSATION_ID,
    modelName: AGY_MODEL_NAME,
    transcriptPath:
      `/x/brain/${SUBAGENT_CONVERSATION_ID}/.system_generated/logs/transcript_full.jsonl`,
  });
  assertEquals(fromFields?.conversationId, SUBAGENT_CONVERSATION_ID);
  assertEquals(fromFields?.modelName, AGY_MODEL_NAME);

  const fromPathOnly = parseAntigravityPayload({
    transcriptPath:
      `/x/brain/${PARENT_CONVERSATION_ID}/.system_generated/logs/transcript_full.jsonl`,
  });
  assertEquals(fromPathOnly?.conversationId, PARENT_CONVERSATION_ID);
  assertEquals(fromPathOnly?.modelName, "");

  assertEquals(parseAntigravityPayload({ transcript_path: "/tmp/claude.jsonl" }), null);
  assertEquals(parseAntigravityPayload(null), null);
});

// AC3 — subagent detection by conversation identity, never by type/source.
Deno.test("isOwnSessionUserTurnBoundary: accepts a prompt from the session's own conversation", async () => {
  const entries = await loadFixtureEntries("parent-transcript_full.jsonl", PARENT_CONVERSATION_ID);
  const prompt = entries.find((e) => e.step_index === 0);
  assertEquals(isOwnSessionUserTurnBoundary(prompt, PARENT_CONVERSATION_ID), true);
});

Deno.test("isOwnSessionUserTurnBoundary: rejects a model response even in the session's own conversation", async () => {
  const entries = await loadFixtureEntries("parent-transcript_full.jsonl", PARENT_CONVERSATION_ID);
  const modelResponse = entries.find((e) => e.type === "PLANNER_RESPONSE");
  assertEquals(isOwnSessionUserTurnBoundary(modelResponse, PARENT_CONVERSATION_ID), false);
});

Deno.test("isOwnSessionUserTurnBoundary: fails closed when either conversation identity is unknown", async () => {
  const raw = await Deno.readTextFile(fixturePath("parent-transcript_full.jsonl"));
  const untagged = parseTranscriptJsonl(raw);
  const prompt = untagged.find((e) => e.step_index === 0);
  assertEquals(isOwnSessionUserTurnBoundary(prompt, PARENT_CONVERSATION_ID), false);

  const tagged = await loadFixtureEntries("parent-transcript_full.jsonl", PARENT_CONVERSATION_ID);
  assertEquals(isOwnSessionUserTurnBoundary(tagged[0], ""), false);
  assertEquals(isOwnSessionUserTurnBoundary(tagged[0], null), false);
});

Deno.test("isSubagentConversationEntry: true only when both identities are known and differ", async () => {
  const subagent = await loadFixtureEntries(
    "subagent-transcript_full.jsonl",
    SUBAGENT_CONVERSATION_ID,
  );
  assertEquals(isSubagentConversationEntry(subagent[0], PARENT_CONVERSATION_ID), true);
  assertEquals(isSubagentConversationEntry(subagent[0], SUBAGENT_CONVERSATION_ID), false);
  assertEquals(isSubagentConversationEntry(subagent[0], ""), false);
  assertEquals(isSubagentConversationEntry({ type: "USER_INPUT" }, PARENT_CONVERSATION_ID), false);
});

// AC4 — the security case: a subagent's opening prompt is filed USER_INPUT/USER_EXPLICIT,
// byte-for-byte like a person's, and must never read as a human turn on that basis.
Deno.test("a subagent's USER_INPUT/USER_EXPLICIT prompt is not a human turn in the parent's session", async () => {
  const subagent = await loadFixtureEntries(
    "subagent-transcript_full.jsonl",
    SUBAGENT_CONVERSATION_ID,
  );
  const prompt = subagent.find((e) => e.step_index === 0);

  // The entry really does look exactly like a person's own prompt.
  assertEquals(prompt?.type, "USER_INPUT");
  assertEquals(prompt?.source, "USER_EXPLICIT");
  assertStringIncludes(extractEntryText(prompt), "<USER_REQUEST>");

  // ...and is still rejected, because its conversation is not the session's own.
  assertEquals(isOwnSessionUserTurnBoundary(prompt, PARENT_CONVERSATION_ID), false);
  // The Claude-Code-shaped test also refuses it: no type/source mapping was added there.
  assertEquals(isUserTurnBoundary(prompt), false);
});

Deno.test("loadTranscript: tags entries from an Antigravity hook payload with conversation and model", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = await stageBrainTranscript(
      dir,
      SUBAGENT_CONVERSATION_ID,
      "subagent-transcript_full.jsonl",
    );
    const payload = JSON.stringify({
      artifactDirectoryPath: `${dir}/brain/${SUBAGENT_CONVERSATION_ID}`,
      conversationId: SUBAGENT_CONVERSATION_ID,
      modelName: AGY_MODEL_NAME,
      transcriptPath: path,
      workspacePaths: ["/home/joshua/WebJamApps/web-jam-tools"],
    });

    const entries = await loadTranscript(payload);
    assertEquals(entries.length, 6);
    assertEquals(entries[0].conversationId, SUBAGENT_CONVERSATION_ID);
    assertEquals(extractEntryModel(entries[0]), AGY_MODEL_NAME);
    assertEquals(isSubagentConversationEntry(entries[0], PARENT_CONVERSATION_ID), true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("loadTranscript: derives the conversationId from a brain path when read without a payload", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const path = await stageBrainTranscript(
      dir,
      PARENT_CONVERSATION_ID,
      "parent-transcript_full.jsonl",
    );
    const entries = await loadTranscript(path);
    assertEquals(entries[0].conversationId, PARENT_CONVERSATION_ID);
    // No payload means no model was reported, so the model stays undetermined.
    assertEquals(extractEntryModel(entries[0]), "");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// AC5 — no regression on the Claude Code path.
Deno.test("Claude Code entries are unaffected by the Antigravity adapter", async () => {
  const dir = await Deno.makeTempDir();
  const filePath = `${dir}/transcript.jsonl`;
  try {
    const sidechainUser: TranscriptEntry = {
      type: "user",
      isSidechain: true,
      message: { role: "user", content: "subagent prompt" },
    };
    await Deno.writeTextFile(
      filePath,
      [
        JSON.stringify(userEntry("do the thing")),
        JSON.stringify(sidechainUser),
        JSON.stringify(assistantEntry("done", { model: "claude-opus-4-6" })),
      ].join("\n"),
    );

    const entries = await loadTranscript(filePath);
    assertEquals(entries.some(isAntigravityEntry), false);
    assertEquals(entries.some((e) => "conversationId" in e), false);
    assertEquals(extractEntryText(entries[0]), "do the thing");
    assertEquals(selectSessionModel(entries), "claude-opus-4-6");
    assertEquals(isUserTurnBoundary(entries[0]), true);
    assertEquals(isUserTurnBoundary(sidechainUser), false);
    // The surface-aware wrapper delegates for Claude Code entries, sidechain exclusion included.
    assertEquals(isOwnSessionUserTurnBoundary(entries[0], PARENT_CONVERSATION_ID), true);
    assertEquals(isOwnSessionUserTurnBoundary(sidechainUser, PARENT_CONVERSATION_ID), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

for (const tool of ["claude", "agy", "codex"] as const) {
  Deno.test(tool + " keeps the December 24 approval and the agent's turn separate", async () => {
    using f = historyFixture(tool);
    const first = f.input("1", approval);
    const d = await f.sent(checkIn, 2, [first]);
    f.save([d, d]);
    for (const text of [d.text, checkIn]) {
      const history = await f.read(first, f.input(text, offer, 2));
      if (history.kind !== "read") throw new Error(history.reason);
      const [answer, peer] = history.turns;
      assertEquals(peer.kind, "agent");
      assertEquals(peer.deliveryIds, [d.id]);
      assertEquals(peer.time - answer.time, 206000);
      assertEquals([answer.kind, answer.ref, answer.text, answer.time], [
        "human",
        f.ref(1),
        "1",
        approval,
      ]);
      assertEquals(selectLastAttributedPrompt(history), answer);
    }
    const peerChoice = await f.sent("1");
    f.save([peerChoice]);
    assertEquals(selectLastAttributedPrompt(await f.read(f.input(peerChoice.text))), null);
    assertEquals(selectLastAttributedPrompt(await f.read(f.input("1")))?.kind, "uncertain");
    for (
      const text of [
        "What is running?",
        "Cancel the override",
        "$director resume",
        "/director resume",
        "1",
      ]
    ) {
      const later = await f.read(f.input(peerChoice.text), f.input(text, offer + 1, 2));
      assertEquals(selectLastAttributedPrompt(later)?.kind, "human");
    }
  });

  Deno.test(
    tool + " holds clipped deliveries mixed with instructions but allows a quoted label",
    async () => {
      using f = historyFixture(tool);
      const d = await f.sent("The plan is filed.");
      const open = "[Message from codex in tab 5, not Josh]";
      const close = "[End of message from codex in tab 5, not Josh]";
      for (
        const attempt of [
          { ...d, link: undefined, outcome: "pending" },
          { ...d, link: { ref: "missing", time: offer } },
        ]
      ) {
        f.save([attempt]);
        for (
          const text of [
            "Cancel the override " + open + " The plan is fi",
            "1 " + open + " The plan",
            "plan is filed. " + close + " 1",
            "1 dex in tab 5, not Josh] The plan is fi cancel",
            "stop plan is filed. [End of mess 1",
          ]
        ) {
          const turn = selectLastAttributedPrompt(await f.read(f.input(text)));
          assertEquals(turn?.kind, "uncertain", text);
          assertEquals(turn?.reason, "Restate the instruction separately");
          assertEquals(turn?.deliveryIds, [d.id]);
        }
        const question = f.input("why does it say " + open + " on my screen?");
        assertEquals(selectLastAttributedPrompt(await f.read(question))?.kind, "human");
      }
      f.save([{ ...await f.sent(checkIn), link: undefined, outcome: "pending" }]);
      const cut = f.input("yes " + checkIn.slice(10, 30) + " stop");
      assertEquals(selectLastAttributedPrompt(await f.read(cut))?.kind, "uncertain");
    },
  );

  Deno.test(
    tool + " releases a cleared draft only against its original transcript boundary",
    async () => {
      using f = historyFixture(tool);
      const body = "The plan is filed.";
      const before = f.input("earlier", approval);
      const d = await f.sent(body, 2, [before]);
      const draft = { ...d, outcome: "typed, not entered", enter: undefined, link: undefined };
      const cleared = { ...draft, released: "cleared" };
      const later = async (time: number, prior = before) => {
        const history = await f.read(prior, f.input(body, time, 2));
        if (history.kind !== "read") throw new Error(history.reason);
        return history.turns[1];
      };
      for (const time of [offer, offer + 7 * 86400000]) {
        f.save([draft]);
        assertEquals((await later(time)).kind, "uncertain");
        f.save([cleared]);
        const human = await later(time);
        assertEquals([human.kind, human.deliveryIds], ["human", []]);
        assertEquals((await later(time, f.input("changed", approval))).kind, "uncertain");
        f.save([{ ...cleared, boundary: { ...d.boundary, count: 99 } }]);
        assertEquals((await later(time)).kind, "uncertain");
      }
    },
  );

  Deno.test(
    tool + " requires exact delivery evidence for complete and clipped copies",
    async () => {
      using f = historyFixture(tool);
      const d = await f.sent("The plan is filed.");
      const classify = async (text: string) => {
        const result = await f.read(f.input(text));
        return result.kind === "read" ? result.turns[0].kind : result.kind;
      };
      f.save([d]);
      for (
        const text of [
          d.text,
          d.text.slice(12),
          d.text.split("led.")[0],
          d.text.replace("plan is", "plan\r\n   is"),
        ]
      ) {
        assertEquals(await classify(text), "agent", text);
      }
      for (
        const text of [
          "Cancel the override " + d.text,
          d.text + " Cancel the override",
          d.text.toUpperCase(),
          d.text.replace("filed.", "filed!"),
        ]
      ) {
        assertEquals(await classify(text), "uncertain", text);
      }
      for (const size of [19, 20]) {
        const body = "😀".repeat(size);
        f.save([await f.sent(body)]);
        assertEquals(await classify(body), size === 19 ? "uncertain" : "agent");
      }
      f.save([d, { ...d, id: "another" }]);
      assertEquals(await classify(d.text), "uncertain");
      f.save([d, { ...d, link: { ref: "other", time: offer } }]);
      assertEquals(await classify(d.text), "uncertain");
      f.save([d, { ...d, id: "another", link: undefined, outcome: "pending" }]);
      assertEquals(await classify(d.text), "uncertain");
      f.save([{ ...d, boundary: { ...d.boundary, digest: "0".repeat(64) } }]);
      assertEquals(await classify(d.text), "uncertain");
    },
  );
}

Deno.test("Claude queued prompt has its own UUID and notifications carry no authority", async () => {
  using f = historyFixture("claude");
  const notification = { ...f.input("1", approval), origin: { kind: "task-notification" } };
  const d = await f.sent("1", 2, [notification]);
  f.save([d]);
  const queued = {
    ...f.input("", offer, 2),
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode: "prompt",
      prompt: d.text,
      origin: { kind: "human" },
    },
  };
  const history = await f.read(notification, queued);
  if (history.kind !== "read") throw new Error(history.reason);
  assertEquals(history.turns.map((t) => [t.kind, t.ref]), [["agent", "ref2"]]);
  assertEquals(isUserTurnBoundary(f.input(d.text)), true);
  for (const missing of [{ uuid: undefined }, { sessionId: undefined }, { timestamp: undefined }]) {
    assertEquals((await f.read(notification, { ...queued, ...missing })).kind, "uncertain");
    assertEquals((await f.read({ ...f.input("1"), ...missing })).kind, "uncertain");
  }
});

Deno.test("missing, damaged or pruned evidence never becomes an empty delivery list", async () => {
  using f = historyFixture("agy");
  const reply = f.input("approve all three, yes");
  for (
    const damage of [
      undefined,
      "",
      "{broken}\n",
      '{"coverageStart":0}',
      json({ coverageStart: 0 }, {}),
    ]
  ) {
    if (damage !== undefined) Deno.writeTextFileSync(f.path, damage, { mode: 0o600 });
    const failure = await f.read(reply);
    if (failure.kind !== "uncertain") throw new Error("Unverified list accepted");
    assertStringIncludes(failure.reason, f.path);
    assertEquals(selectLastAttributedPrompt(failure), failure);
  }
  f.save([], offer);
  assertEquals(selectLastAttributedPrompt(await f.read(reply))?.kind, "human");
  assertEquals(
    selectLastAttributedPrompt(await f.read(f.input("1", offer - 1)))?.kind,
    "uncertain",
  );
  assertEquals((await f.read({ ...reply, created_at: undefined })).kind, "uncertain");
  assertEquals((await f.read({ ...reply, step_index: undefined })).kind, "uncertain");
  assertEquals((await f.read({ ...reply, conversationId: "foreign" })).kind, "uncertain");
  Deno.chmodSync(f.path, 0o644);
  assertEquals((await f.read(reply)).kind, "uncertain");
});

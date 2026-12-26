import {
  approval,
  historyFixture,
  hookTestHome,
  linkDelivery,
  row,
} from "./fixtures/agent_messages.ts";
// test/agy_skill_run_hook.test.ts — web-jam-tools#1319
//
// Comprehensive unit and end-to-end integration tests for:
// - hooks/lib/check_agy_skill_run.ts
// - hooks/agy-skill-run-hook.sh
//
// Tests cover the closed case lists from issue 1319:
// 1. What Josh typed, and what the hook decides
// 2. Conversation records (including helper agents up to 3 steps up)
// 3. Commands, and what the hook answers (rewriting and deny rules)
// 4. Fail-open behavior when the record cannot be decided
// 5. Direct execution of bash hooks/agy-skill-run-hook.sh

import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "node:path";
import {
  withAgyIdentityFixture,
  writeAgyHelperTranscript,
  writeAgyHumanTranscript,
} from "./support/agy_identity_fixture.ts";
import {
  containsInstalledScriptPath,
  evaluateMessage,
  evaluateUserMessages,
  findParentConversation,
  handlePreToolUse as handle,
  type HookResult,
  INSTALLED_SCRIPT_PATH,
  isHelperCreationMessage,
  isHelperCreationResult,
  isSkillRunOpen as check,
  readTranscript,
  rewriteCommand,
} from "../hooks/lib/check_agy_skill_run.ts";

const home = hookTestHome();
const isSkillRunOpen = (...args: Parameters<typeof check>) =>
  check(args[0], args[1], args[2], args[3], home);
const handlePreToolUse = (...args: Parameters<typeof handle>) =>
  handle(args[0], args[1], args[2], home);
const REPO_ROOT = new URL("..", import.meta.url).pathname;
const HOOK_SCRIPT_PATH = `${REPO_ROOT}hooks/agy-skill-run-hook.sh`;

// Installed skills matching row 2 closed cases:
const MOCK_PLUGIN_SKILLS = new Set(["work-issue", "pr-review", "sheet-music"]);
const MOCK_USER_SKILLS = new Set<string>();

// ---------------------------------------------------------------------------
// 1. rewriteCommand unit tests
// ---------------------------------------------------------------------------

Deno.test("rewriteCommand: rewrites simple command with single quotes", () => {
  const rewritten = rewriteCommand("git -C /tmp/agy-worktrees/x status --short");
  assertEquals(
    rewritten,
    `${INSTALLED_SCRIPT_PATH} 'git -C /tmp/agy-worktrees/x status --short'`,
  );
});

Deno.test("rewriteCommand: rewrites single quotes as '\\''", () => {
  const cmd = `echo "it's a 'quoted' test" > /tmp/out.txt && cat /tmp/out.txt | wc -c`;
  const rewritten = rewriteCommand(cmd);
  assertEquals(
    rewritten,
    `${INSTALLED_SCRIPT_PATH} 'echo "it'\\''s a '\\''quoted'\\'' test" > /tmp/out.txt && cat /tmp/out.txt | wc -c'`,
  );
});

Deno.test("rewriteCommand: python3 inline quote escaping", () => {
  const cmd = `python3 -c 'print("inline", 6*7)'`;
  const rewritten = rewriteCommand(cmd);
  assertEquals(
    rewritten,
    `${INSTALLED_SCRIPT_PATH} 'python3 -c '\\''print("inline", 6*7)'\\'''`,
  );
});

Deno.test("rewriteCommand: two-line command keeps line break inside quotes", () => {
  const cmd = `echo line1\necho line2`;
  const rewritten = rewriteCommand(cmd);
  assertEquals(
    rewritten,
    `${INSTALLED_SCRIPT_PATH} 'echo line1\necho line2'`,
  );
});

Deno.test("rewriteCommand: includes identity flags when context is provided", () => {
  const rewritten = rewriteCommand("git status", {
    conversationId: "alpha-conv-123",
    modelName: "gemini-4-argon-high",
    transcriptPath: "/tmp/alpha.jsonl",
  });
  assertEquals(
    rewritten,
    `${INSTALLED_SCRIPT_PATH} --conversation-id 'alpha-conv-123' --model-name 'gemini-4-argon-high' --transcript-path '/tmp/alpha.jsonl' 'git status'`,
  );
});

Deno.test("rewriteCommand: escapes quotes in context identity flags", () => {
  const rewritten = rewriteCommand("git status", {
    conversationId: "alpha's-conv",
    modelName: "Claude Sonnet 5.5 (High)",
    transcriptPath: "/tmp/it's-alpha.jsonl",
  });
  assertEquals(
    rewritten,
    `${INSTALLED_SCRIPT_PATH} --conversation-id 'alpha'\\''s-conv' --model-name 'Claude Sonnet 5.5 (High)' --transcript-path '/tmp/it'\\''s-alpha.jsonl' 'git status'`,
  );
});

Deno.test("rewriteCommand: includes only conversation-id flag when model and transcript are omitted", () => {
  const rewritten = rewriteCommand("git status", {
    conversationId: "conv-only",
  });
  assertEquals(
    rewritten,
    `${INSTALLED_SCRIPT_PATH} --conversation-id 'conv-only' 'git status'`,
  );
});

Deno.test("containsInstalledScriptPath: detects all variants of installed script path", () => {
  assertEquals(
    containsInstalledScriptPath("/home/joshua/.claude/hooks/agy-skill-run.sh 'rm -rf x'"),
    true,
  );
  assertEquals(
    containsInstalledScriptPath("~/.claude/hooks/agy-skill-run.sh 'ls'"),
    true,
  );
  assertEquals(
    containsInstalledScriptPath("$HOME/.claude/hooks/agy-skill-run.sh ls"),
    true,
  );
  assertEquals(
    containsInstalledScriptPath("bash /home/joshua/.claude/hooks/agy-skill-run.sh ls"),
    true,
  );
  assertEquals(
    containsInstalledScriptPath("echo ok; /home/joshua/.claude/hooks/agy-skill-run.sh ls"),
    true,
  );
  assertEquals(
    containsInstalledScriptPath("git add scripts/agy-skill-run.sh"),
    false,
  );
  assertEquals(
    containsInstalledScriptPath("git -C /tmp/agy-worktrees/x status --short"),
    false,
  );
});

// ---------------------------------------------------------------------------
// 2. What Josh typed, and what the hook decides (Closed Case List)
// ---------------------------------------------------------------------------

const TYPED_CASES: Array<{
  message: string;
  expectedSlash: boolean;
  expectedInstalled: boolean;
  desc: string;
}> = [
  {
    message: "/work-issue web-jam-tools#1304",
    expectedSlash: true,
    expectedInstalled: true,
    desc: "a slash command; a skill run is open",
  },
  {
    message: "/webjam-tasks:work-issue https://github.com/WebJamApps/web-jam-tools/issues/1304",
    expectedSlash: true,
    expectedInstalled: true,
    desc: "a slash command; a skill run is open",
  },
  {
    message: "/pr-review",
    expectedSlash: true,
    expectedInstalled: true,
    desc: "a slash command; a skill run is open",
  },
  {
    message: "/webjam-tasks:pr-review\nhttps://github.com/WebJamApps/web-jam-tools/pull/1313",
    expectedSlash: true,
    expectedInstalled: true,
    desc: "a slash command; a skill run is open",
  },
  {
    message: "/sheet-music",
    expectedSlash: true,
    expectedInstalled: true,
    desc: "a slash command; a skill run is open",
  },
  {
    message: "/webjam-tasks:work-issueplease fix it",
    expectedSlash: true,
    expectedInstalled: false,
    desc: "slash command not installed; no skill run open, open one ends",
  },
  {
    message: "/other-plugin:work-issue web-jam-tools#1304",
    expectedSlash: true,
    expectedInstalled: false,
    desc: "slash command not installed; no skill run open, open one ends",
  },
  {
    message: "/config",
    expectedSlash: true,
    expectedInstalled: false,
    desc: "slash command not installed; no skill run open, open one ends",
  },
  {
    message: "/probe-skill",
    expectedSlash: true,
    expectedInstalled: false,
    desc: "only in project folder .agents/skills/probe-skill; not installed",
  },
  {
    message: "/home/joshua/Pictures/shot.png what is this",
    expectedSlash: false,
    expectedInstalled: false,
    desc: "not a slash command; an open skill run stays open",
  },
  {
    message: "please run /work-issue web-jam-tools#1304",
    expectedSlash: false,
    expectedInstalled: false,
    desc: "not a slash command; an open skill run stays open",
  },
  {
    message: "yes",
    expectedSlash: false,
    expectedInstalled: false,
    desc: "not a slash command; an open skill run stays open",
  },
  {
    message: "are you stuck?",
    expectedSlash: false,
    expectedInstalled: false,
    desc: "not a slash command; an open skill run stays open",
  },
  {
    message: "please fix this PR and leave a comment",
    expectedSlash: false,
    expectedInstalled: false,
    desc: "not a slash command; an open skill run stays open",
  },
];

for (const tc of TYPED_CASES) {
  Deno.test(`What Josh typed: "${tc.message.replace(/\n/g, "\\n")}" -> ${tc.desc}`, () => {
    const res = evaluateMessage(tc.message, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.isSlashCommand, tc.expectedSlash, `isSlashCommand for: ${tc.message}`);
    assertEquals(
      res.isInstalledSkill,
      tc.expectedInstalled,
      `isInstalledSkill for: ${tc.message}`,
    );
  });
}

// ---------------------------------------------------------------------------
// 3. Conversation records (Closed Case List)
// ---------------------------------------------------------------------------

Deno.test("Conversation record: holds /work-issue web-jam-tools#1304, then yes -> open", () => {
  const messages = ["/work-issue web-jam-tools#1304", "yes"];
  const isOpen = evaluateUserMessages(messages, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
  assertEquals(isOpen, true);
});

Deno.test("Conversation record: holds /work-issue web-jam-tools#1304, then /config -> remains open", () => {
  const messages = ["/work-issue web-jam-tools#1304", "/config"];
  const isOpen = evaluateUserMessages(messages, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
  assertEquals(isOpen, true);
});

Deno.test("Conversation record: holds /config, then /pr-review -> open", () => {
  const messages = ["/config", "/pr-review"];
  const isOpen = evaluateUserMessages(messages, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
  assertEquals(isOpen, true);
});

Deno.test("Conversation record: holds only please fix this PR and leave a comment -> open", () => {
  const messages = ["please fix this PR and leave a comment"];
  const isOpen = evaluateUserMessages(messages, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
  assertEquals(isOpen, true);
});

Deno.test("Conversation record: empty userMessages -> not open", () => {
  const isOpen = evaluateUserMessages([], MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
  assertEquals(isOpen, false);
});

// Helper agent cases
Deno.test("Helper agent: holds nothing Josh typed, message folder names starting conv, starting conv record lists it and holds /work-issue -> open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-test-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "helper-conv-456";

    // Setup parent directory
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    const parentContent = [
      JSON.stringify(row("agy", "/work-issue web-jam-tools#1304", approval, 0)),
      JSON.stringify({
        type: "GENERIC",
        content: `Created the following subagents:\n{"conversationId": "${helperId}"}`,
      }),
    ].join("\n");
    await Deno.writeTextFile(parentTranscript, parentContent + "\n");

    // Setup helper directory
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    // Helper holds nothing Josh typed:
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Working on it" }) + "\n",
    );

    // Helper message folder names starting conversation:
    const msgFile = join(helperMessages, "msg-1.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        recipient: helperId,
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "open");
    using history = historyFixture("agy");
    const link = linkDelivery("agy", parentId, parentTranscript, "/work-issue web-jam-tools#1304");
    history.save([link]);
    const verifyParent = () =>
      check(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS, history.home);
    assertEquals(verifyParent().outcome, "not_open");
    history.save([{ ...link, link: undefined, outcome: "pending" }]);
    const uncertain = verifyParent();
    assert(
      uncertain.outcome === "cannot_tell" && uncertain.reason?.includes("Cannot tell who sent"),
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: holds nothing Josh typed, message folder names starting conv, starting conv record does NOT list it -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-test-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "helper-conv-456";

    // Setup parent directory without helperId listed
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    const parentContent = JSON.stringify({
      type: "USER_INPUT",
      content: "/work-issue web-jam-tools#1304",
    }) + "\n";
    await Deno.writeTextFile(parentTranscript, parentContent);

    // Setup helper directory
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Working" }) + "\n",
    );

    const msgFile = join(helperMessages, "msg-1.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        recipient: helperId,
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: holds nothing Josh typed and has no message folder -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-test-" });
  try {
    const helperId = "helper-conv-no-messages";
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    await Deno.mkdir(helperLogs, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Running" }) + "\n",
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: ordinary inter-agent message (send_message) without invoke_subagent -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-ordinary-msg-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "helper-conv-456";

    // Setup parent with /pr-review
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    await Deno.writeTextFile(
      parentTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }),
        JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagents:\n{"conversationId": "${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    // Setup helper with ordinary send_message
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Helper running pwd" }) + "\n",
    );

    const msgFile = join(helperMessages, "msg-ordinary.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        recipient: helperId,
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "send_message" },
          },
        },
      }),
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");

    const hookRes = handlePreToolUse(
      {
        toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
        transcriptPath: helperTranscript,
        conversationId: helperId,
      },
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(hookRes.decision, "allow");
    assertEquals(hookRes.overwrite, undefined, "Ordinary message must NOT trigger command rewrite");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: incidental prose mention of helper ID in parent transcript -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-incidental-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "helper-conv-456";

    // Setup parent with /pr-review and incidental prose mention in assistant content
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    await Deno.writeTextFile(
      parentTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          content: `I will check conversation ${helperId} for updates later.`,
        }),
      ].join("\n") + "\n",
    );

    // Setup helper with valid invoke_subagent message pointing to parent
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Helper running" }) + "\n",
    );

    const msgFile = join(helperMessages, "msg-1.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        recipient: helperId,
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");

    const hookRes = handlePreToolUse(
      {
        toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
        transcriptPath: helperTranscript,
        conversationId: helperId,
      },
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(hookRes.decision, "allow");
    assertEquals(hookRes.overwrite, undefined, "Incidental prose mention must NOT trigger rewrite");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: competing message senders claiming different parent IDs -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-competing-" });
  try {
    const parentA = "parent-conv-aaa";
    const parentB = "parent-conv-bbb";
    const helperId = "helper-conv-456";

    // Setup both parents
    for (const pId of [parentA, parentB]) {
      const pDir = join(tmpDir, pId, ".system_generated", "logs");
      await Deno.mkdir(pDir, { recursive: true });
      await Deno.writeTextFile(
        join(pDir, "transcript.jsonl"),
        [
          JSON.stringify({ type: "USER_INPUT", content: "/work-issue web-jam-tools#1304" }),
          JSON.stringify({
            type: "GENERIC",
            content: `Created the following subagents:\n{"conversationId": "${helperId}"}`,
          }),
        ].join("\n") + "\n",
      );
    }

    // Setup helper with TWO competing invoke_subagent messages from different senders
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Running" }) + "\n",
    );

    await Deno.writeTextFile(
      join(helperMessages, "msg-a.json"),
      JSON.stringify({
        recipient: helperId,
        sender: parentA,
        sourceMetadata: {
          tool: {
            conversationId: parentA,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );
    await Deno.writeTextFile(
      join(helperMessages, "msg-b.json"),
      JSON.stringify({
        recipient: helperId,
        sender: parentB,
        sourceMetadata: {
          tool: {
            conversationId: parentB,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: message with mismatched recipient -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-recipient-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "helper-conv-456";

    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    await Deno.writeTextFile(
      join(parentDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/work-issue web-jam-tools#1304" }),
        JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagents:\n{"conversationId": "${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Running" }) + "\n",
    );

    // Mismatched recipient:
    await Deno.writeTextFile(
      join(helperMessages, "msg-mismatch.json"),
      JSON.stringify({
        recipient: "different-helper-789",
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("isHelperCreationResult unit tests: accepts authentic creation, rejects status/example/prose", () => {
  const childId = "child-probe-999";
  // Authentic generic tool result
  assertEquals(
    isHelperCreationResult(
      {
        type: "GENERIC",
        content: `Created the following subagents:\n{\n  "conversationId": "${childId}"\n}`,
      },
      childId,
    ),
    true,
  );

  // Status lookup generic entry -> false
  assertEquals(
    isHelperCreationResult(
      {
        type: "GENERIC",
        content: `Status lookup returned {"conversationId":"${childId}"}`,
      },
      childId,
    ),
    false,
  );

  // Assistant planner response example -> false
  assertEquals(
    isHelperCreationResult(
      {
        type: "PLANNER_RESPONSE",
        content: `Created the following subagents:\n{"conversationId": "${childId}"}`,
      },
      childId,
    ),
    false,
  );

  // Assistant model speech with JSON -> false
  assertEquals(
    isHelperCreationResult(
      {
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        content: `Subagent launched with {"conversationId":"${childId}"}`,
      },
      childId,
    ),
    false,
  );

  // User input containing creation text -> false
  assertEquals(
    isHelperCreationResult(
      {
        type: "USER_INPUT",
        content: `Created the following subagents:\n{"conversationId": "${childId}"}`,
      },
      childId,
    ),
    false,
  );
});

Deno.test("Helper agent: unrelated JSON/status response containing helper ID in parent transcript -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-status-json-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-probe";

    // Parent holds /pr-review and a generic entry with status lookup JSON
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    await Deno.writeTextFile(
      parentTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }),
        JSON.stringify({
          type: "GENERIC",
          content: `Status lookup returned {"conversationId":"${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    // Child inbox has creation metadata
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Helper running pwd" }) + "\n",
    );

    const msgFile = join(helperMessages, "msg-1.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        recipient: helperId,
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");

    const hookRes = handlePreToolUse(
      {
        toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
        transcriptPath: helperTranscript,
        conversationId: helperId,
      },
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(hookRes.decision, "allow");
    assertEquals(
      hookRes.overwrite,
      undefined,
      "Unrelated status response must NOT trigger command rewrite",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: assistant example containing helper ID in parent transcript -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-assistant-example-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-probe";

    // Parent holds /pr-review and an assistant example in PLANNER_RESPONSE
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    await Deno.writeTextFile(
      parentTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          content:
            `For example, you could see:\nCreated the following subagents:\n{"conversationId": "${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    // Child inbox has creation metadata
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Helper running pwd" }) + "\n",
    );

    const msgFile = join(helperMessages, "msg-1.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        recipient: helperId,
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");

    const hookRes = handlePreToolUse(
      {
        toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
        transcriptPath: helperTranscript,
        conversationId: helperId,
      },
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(hookRes.decision, "allow");
    assertEquals(
      hookRes.overwrite,
      undefined,
      "Assistant example must NOT trigger command rewrite",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: creation message without recipient property -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-missing-recipient-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-probe";

    // Setup parent with /pr-review and authentic creation record
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    await Deno.writeTextFile(
      parentTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }),
        JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagents:\n{"conversationId": "${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    // Setup child inbox with message missing recipient property
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Helper running pwd" }) + "\n",
    );

    const msgFile = join(helperMessages, "msg-no-recipient.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const msgCheck = isHelperCreationMessage({
      sender: parentId,
      sourceMetadata: {
        tool: {
          conversationId: parentId,
          toolCall: { name: "invoke_subagent" },
        },
      },
    }, helperId);
    assertEquals(msgCheck.valid, false, "Missing recipient must be invalid");

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");

    const hookRes = handlePreToolUse(
      {
        toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
        transcriptPath: helperTranscript,
        conversationId: helperId,
      },
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(hookRes.decision, "allow");
    assertEquals(
      hookRes.overwrite,
      undefined,
      "Missing recipient message must NOT trigger command rewrite",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: creation message with non-string recipient -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-nonstring-recipient-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-probe";

    // Setup parent with /pr-review and authentic creation record
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    await Deno.writeTextFile(
      parentTranscript,
      [
        JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }),
        JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagents:\n{"conversationId": "${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    // Setup child inbox with message with non-string recipient
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Helper running pwd" }) + "\n",
    );

    const msgFile = join(helperMessages, "msg-nonstring-recipient.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        recipient: 12345,
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const msgCheck = isHelperCreationMessage({
      recipient: 12345,
      sender: parentId,
      sourceMetadata: {
        tool: {
          conversationId: parentId,
          toolCall: { name: "invoke_subagent" },
        },
      },
    }, helperId);
    assertEquals(msgCheck.valid, false, "Non-string recipient must be invalid");

    const res = isSkillRunOpen(helperTranscript, helperId, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "not_open");

    const hookRes = handlePreToolUse(
      {
        toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
        transcriptPath: helperTranscript,
        conversationId: helperId,
      },
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(hookRes.decision, "allow");
    assertEquals(
      hookRes.overwrite,
      undefined,
      "Non-string recipient message must NOT trigger command rewrite",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper agent: four steps up to the conversation Josh typed in -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-test-" });
  try {
    // Conv 0 (Josh typed in), Conv 1 (helper), Conv 2 (helper), Conv 3 (helper), Conv 4 (helper)
    // From Conv 4 to Conv 0 is 4 steps up!
    const convs = ["conv0", "conv1", "conv2", "conv3", "conv4"];

    for (let i = 0; i < convs.length; i++) {
      const id = convs[i];
      const logs = join(tmpDir, id, ".system_generated", "logs");
      await Deno.mkdir(logs, { recursive: true });
      const tPath = join(logs, "transcript.jsonl");

      let content = "";
      if (i === 0) {
        content = JSON.stringify(row("agy", "/work-issue web-jam-tools#1304", approval, 0)) + "\n";
      } else {
        content = JSON.stringify({ type: "PLANNER_RESPONSE", content: "Helper step" }) + "\n";
      }
      if (i < convs.length - 1) {
        // Parent lists child
        content += JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagents:\n{"conversationId": "${convs[i + 1]}"}`,
        }) + "\n";
      }
      await Deno.writeTextFile(tPath, content);

      if (i > 0) {
        const msgs = join(tmpDir, id, ".system_generated", "messages");
        await Deno.mkdir(msgs, { recursive: true });
        const mPath = join(msgs, "msg.json");
        await Deno.writeTextFile(
          mPath,
          JSON.stringify({
            recipient: id,
            sender: convs[i - 1],
            sourceMetadata: {
              tool: {
                conversationId: convs[i - 1],
                toolCall: { name: "invoke_subagent" },
              },
            },
          }),
        );
      }
    }

    // Check conv 3 (3 steps up to conv0) -> should be OPEN
    const conv3Transcript = join(tmpDir, "conv3", ".system_generated", "logs", "transcript.jsonl");
    const res3 = isSkillRunOpen(conv3Transcript, "conv3", MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res3.outcome, "open", "3 steps up should resolve to open");

    // Check conv 4 (4 steps up to conv0) -> must be NOT OPEN
    const conv4Transcript = join(tmpDir, "conv4", ".system_generated", "logs", "transcript.jsonl");
    const res4 = isSkillRunOpen(conv4Transcript, "conv4", MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res4.outcome, "not_open", "4 steps up must not be open");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Conversation record: fails open (cannot tell) on missing record path, unreadable file, or invalid JSON", () => {
  // Missing transcriptPath
  const resMissing = isSkillRunOpen(undefined, "id", MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
  assertEquals(resMissing.outcome, "cannot_tell");

  // Unreadable file
  const resUnreadable = isSkillRunOpen(
    "/non/existent/path/transcript.jsonl",
    "id",
    MOCK_PLUGIN_SKILLS,
    MOCK_USER_SKILLS,
  );
  assertEquals(resUnreadable.outcome, "cannot_tell");
});

Deno.test("Conversation record: fails open when a line is not valid JSON", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-invalid-json-" });
  try {
    const tPath = join(tmpDir, "transcript.jsonl");
    await Deno.writeTextFile(tPath, '{"type":"USER_INPUT"}\nNOT_VALID_JSON\n');
    const res = isSkillRunOpen(tPath, "id", MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.outcome, "cannot_tell");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// 4. Commands, and what the hook answers (Closed Case List)
// ---------------------------------------------------------------------------

Deno.test("handlePreToolUse: commands and hook answers closed cases", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-cmd-test-" });
  try {
    await Deno.mkdir(join(tmpDir, "brain", "fixture"), { recursive: true });
    const openTranscript = join(tmpDir, "brain", "fixture", "open_transcript.jsonl");
    await Deno.writeTextFile(
      openTranscript,
      JSON.stringify(row("agy", "/work-issue web-jam-tools#1304", approval, 0)) + "\n",
    );

    const closedTranscript = join(tmpDir, "closed_transcript.jsonl");
    await Deno.writeTextFile(
      closedTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "No user input yet" }) + "\n",
    );

    const cases: Array<{
      command?: string;
      toolName?: string;
      transcript: string;
      expectedDecision: "allow" | "deny";
      expectedOverwrite?: string;
      desc: string;
    }> = [
      {
        command: "git -C /tmp/agy-worktrees/x status --short",
        transcript: openTranscript,
        expectedDecision: "allow",
        expectedOverwrite:
          "/home/joshua/.claude/hooks/agy-skill-run.sh 'git -C /tmp/agy-worktrees/x status --short'",
        desc: "git status (open) -> allow, rewritten",
      },
      {
        command: `echo "it's a 'quoted' test" > /tmp/out.txt && cat /tmp/out.txt | wc -c`,
        transcript: openTranscript,
        expectedDecision: "allow",
        expectedOverwrite:
          `/home/joshua/.claude/hooks/agy-skill-run.sh 'echo "it'\\''s a '\\''quoted'\\'' test" > /tmp/out.txt && cat /tmp/out.txt | wc -c'`,
        desc: "nested quotes (open) -> allow, rewritten with '\\'''",
      },
      {
        command: `python3 -c 'print("inline", 6*7)'`,
        transcript: openTranscript,
        expectedDecision: "allow",
        expectedOverwrite:
          `/home/joshua/.claude/hooks/agy-skill-run.sh 'python3 -c '\\''print("inline", 6*7)'\\'''`,
        desc: "python3 inline (open) -> allow, rewritten same way",
      },
      {
        command: `echo line1\necho line2`,
        transcript: openTranscript,
        expectedDecision: "allow",
        expectedOverwrite: `/home/joshua/.claude/hooks/agy-skill-run.sh 'echo line1\necho line2'`,
        desc: "two-line command (open) -> allow, line break inside quotes",
      },
      {
        command: "git -C /tmp/agy-worktrees/x status --short",
        transcript: closedTranscript,
        expectedDecision: "allow",
        expectedOverwrite: undefined,
        desc: "git status (not open) -> allow, no rewrite",
      },
      {
        command: "/home/joshua/.claude/hooks/agy-skill-run.sh 'rm -rf x'",
        transcript: openTranscript,
        expectedDecision: "deny",
        desc: "direct installed path (open) -> deny",
      },
      {
        command: "/home/joshua/.claude/hooks/agy-skill-run.sh 'rm -rf x'",
        transcript: closedTranscript,
        expectedDecision: "deny",
        desc: "direct installed path (not open) -> deny",
      },
      {
        command: "~/.claude/hooks/agy-skill-run.sh 'ls'",
        transcript: closedTranscript,
        expectedDecision: "deny",
        desc: "~ installed path (not open) -> deny",
      },
      {
        command: "$HOME/.claude/hooks/agy-skill-run.sh ls",
        transcript: closedTranscript,
        expectedDecision: "deny",
        desc: "$HOME installed path (not open) -> deny",
      },
      {
        command: "bash /home/joshua/.claude/hooks/agy-skill-run.sh ls",
        transcript: closedTranscript,
        expectedDecision: "deny",
        desc: "bash installed path (not open) -> deny",
      },
      {
        command: "echo ok; /home/joshua/.claude/hooks/agy-skill-run.sh ls",
        transcript: closedTranscript,
        expectedDecision: "deny",
        desc: "compound command with installed path (not open) -> deny",
      },
      {
        command: "git add scripts/agy-skill-run.sh",
        transcript: closedTranscript,
        expectedDecision: "allow",
        expectedOverwrite: undefined,
        desc: "git add scripts/... (not open) -> allow, no rewrite",
      },
      {
        command: "git add scripts/agy-skill-run.sh",
        transcript: openTranscript,
        expectedDecision: "allow",
        expectedOverwrite:
          "/home/joshua/.claude/hooks/agy-skill-run.sh 'git add scripts/agy-skill-run.sh'",
        desc: "git add scripts/... (open) -> allow, rewritten",
      },
      {
        toolName: "write_to_file",
        transcript: openTranscript,
        expectedDecision: "allow",
        expectedOverwrite: undefined,
        desc: "non run_command tool (open) -> allow, no rewrite",
      },
      {
        toolName: "read_url_content",
        transcript: openTranscript,
        expectedDecision: "allow",
        expectedOverwrite: undefined,
        desc: "read_url_content tool (open) -> allow, no rewrite",
      },
      {
        toolName: "invoke_subagent",
        transcript: openTranscript,
        expectedDecision: "allow",
        expectedOverwrite: undefined,
        desc: "invoke_subagent tool (open) -> allow, no rewrite",
      },
    ];

    for (const tc of cases) {
      const payload = {
        toolCall: {
          name: tc.toolName ?? "run_command",
          args: {
            CommandLine: tc.command,
          },
        },
        transcriptPath: tc.transcript,
      };

      const result: HookResult = handlePreToolUse(
        payload,
        MOCK_PLUGIN_SKILLS,
        MOCK_USER_SKILLS,
      );
      assertEquals(
        result.decision,
        tc.expectedDecision,
        `Decision mismatch for case: ${tc.desc}`,
      );
      if (tc.expectedOverwrite !== undefined) {
        assertEquals(
          result.overwrite?.CommandLine,
          tc.expectedOverwrite,
          `Overwrite mismatch for case: ${tc.desc}`,
        );
      } else {
        assertEquals(
          result.overwrite,
          undefined,
          `Expected no overwrite for case: ${tc.desc}`,
        );
      }
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// 5. End-to-end integration test of hooks/agy-skill-run-hook.sh
// ---------------------------------------------------------------------------

async function runHookScript(
  payload: unknown,
  env: Record<string, string> = {},
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
  parsed: HookResult;
}> {
  const cmd = new Deno.Command("bash", {
    args: [HOOK_SCRIPT_PATH],
    env: { HOME: home, ...env },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  const outStr = new TextDecoder().decode(stdout).trim();
  const errStr = new TextDecoder().decode(stderr).trim();
  return {
    code,
    stdout: outStr,
    stderr: errStr,
    parsed: JSON.parse(outStr),
  };
}

Deno.test("E2E hooks/agy-skill-run-hook.sh: rewrites open command and exits 0", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-e2e-" });
  try {
    const pluginSkillsDir = join(tmpDir, "plugin-skills");
    const userSkillsDir = join(tmpDir, "user-skills");
    await Deno.mkdir(join(pluginSkillsDir, "work-issue"), { recursive: true });
    await Deno.mkdir(userSkillsDir, { recursive: true });
    await Deno.writeTextFile(
      join(pluginSkillsDir, "work-issue", "SKILL.md"),
      "# work-issue skill\n",
    );

    await Deno.mkdir(join(tmpDir, "brain", "fixture"), { recursive: true });
    const tPath = join(tmpDir, "brain", "fixture", "transcript.jsonl");
    await Deno.writeTextFile(
      tPath,
      JSON.stringify(row("agy", "/work-issue web-jam-tools#1304", approval, 0)) + "\n",
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: "git -C /tmp/agy-worktrees/x status --short",
        },
      },
      transcriptPath: tPath,
    };

    const res = await runHookScript(payload, {
      AGY_PLUGIN_SKILLS_DIR: pluginSkillsDir,
      AGY_USER_SKILLS_DIR: userSkillsDir,
    });
    assertEquals(res.code, 0);
    assertEquals(res.parsed.decision, "allow");
    assertEquals(
      res.parsed.overwrite?.CommandLine,
      "/home/joshua/.claude/hooks/agy-skill-run.sh 'git -C /tmp/agy-worktrees/x status --short'",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("E2E hooks/agy-skill-run-hook.sh: rewrites helper subagent command when parent opened skill run", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-e2e-helper-" });
  try {
    const pluginSkillsDir = join(tmpDir, "plugin-skills");
    const userSkillsDir = join(tmpDir, "user-skills");
    await Deno.mkdir(join(pluginSkillsDir, "work-issue"), { recursive: true });
    await Deno.mkdir(userSkillsDir, { recursive: true });
    await Deno.writeTextFile(
      join(pluginSkillsDir, "work-issue", "SKILL.md"),
      "# work-issue skill\n",
    );

    const parentId = "parent-conv-999";
    const helperId = "helper-conv-888";

    // Setup parent directory
    const parentDir = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentDir, { recursive: true });
    const parentTranscript = join(parentDir, "transcript.jsonl");
    await Deno.writeTextFile(
      parentTranscript,
      [
        JSON.stringify(row("agy", "/work-issue web-jam-tools#1304", approval, 0)),
        JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagents:\n{"conversationId": "${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    // Setup helper directory
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMessages = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMessages, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      helperTranscript,
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "Helper running command" }) + "\n",
    );

    const msgFile = join(helperMessages, "msg.json");
    await Deno.writeTextFile(
      msgFile,
      JSON.stringify({
        recipient: helperId,
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: {
          CommandLine: "git status",
        },
      },
      transcriptPath: helperTranscript,
      conversationId: helperId,
    };

    const res = await runHookScript(payload, {
      AGY_PLUGIN_SKILLS_DIR: pluginSkillsDir,
      AGY_USER_SKILLS_DIR: userSkillsDir,
    });
    assertEquals(res.code, 0);
    assertEquals(res.parsed.decision, "allow");
    assertEquals(
      res.parsed.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${helperId}' --transcript-path '${helperTranscript}' 'git status'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("E2E hooks/agy-skill-run-hook.sh: denies direct installed script path", async () => {
  const payload = {
    toolCall: {
      name: "run_command",
      args: {
        CommandLine: "/home/joshua/.claude/hooks/agy-skill-run.sh 'rm -rf x'",
      },
    },
  };

  const res = await runHookScript(payload);
  assertEquals(res.code, 0);
  assertEquals(res.parsed.decision, "deny");
  assert(res.parsed.reason !== undefined);
});

Deno.test("E2E hooks/agy-skill-run-hook.sh: fails open with allow on invalid input", async () => {
  const cmd = new Deno.Command("bash", {
    args: [HOOK_SCRIPT_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode("NOT_JSON"));
  await writer.close();
  const { code, stdout } = await child.output();
  const outStr = new TextDecoder().decode(stdout).trim();

  assertEquals(code, 0);
  const parsed = JSON.parse(outStr);
  assertEquals(parsed.decision, "allow");
});

// ---------------------------------------------------------------------------
// 6. Captured helper input format (USER_INPUT/USER_EXPLICIT) & ancestry tests
// ---------------------------------------------------------------------------

function makeAuthenticCreationResult(childId: string): string {
  return JSON.stringify({
    step_index: 2,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at: "2026-08-27T22:44:36Z",
    content:
      `Created At: 2026-08-27T18:44:36-04:00\nCompleted At: 2026-08-27T18:44:36-04:00\nCreated the following subagents:\n{\n  "conversationId":  "${childId}",\n  "logAbsoluteUri":  "file:///home/joshua/.gemini/antigravity-cli/brain/${childId}/.system_generated/logs/transcript.jsonl",\n  "workspaceUris":  [\n    "file:///home/joshua/WebJamApps/web-jam-tools"\n  ]\n}\nThe subagents will send you a message when they have completed their task or require guidance. There is no need to poll for their responses.`,
  });
}

function makeHelperCreationMessage(childId: string, parentId: string): string {
  return JSON.stringify({
    recipient: childId,
    sender: parentId,
    sourceMetadata: {
      tool: {
        conversationId: parentId,
        toolCall: { name: "invoke_subagent" },
      },
    },
  });
}

const CAPTURED_CHILD_LAUNCH_ENTRY = JSON.stringify({
  step_index: 0,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: "2026-08-27T22:44:36Z",
  content:
    "<USER_REQUEST>\nPlease execute the shell command `echo subagent-probe-test` using run_command in the workspace directory `/home/joshua/WebJamApps/web-jam-tools` and report the output.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-08-27T18:44:36-04:00.\n</ADDITIONAL_METADATA>",
});

Deno.test("Helper agent with captured helper input format: handlePreToolUse rewrites pwd when parent opened /pr-review", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-captured-" });
  try {
    const parentId = "parent-pr-review-123";
    const childId = "child-helper-456";

    // Setup parent with /pr-review and authentic creation result
    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    const parentTranscript = join(parentLogs, "transcript.jsonl");
    await Deno.writeTextFile(
      parentTranscript,
      [
        JSON.stringify(row("agy", "/pr-review", approval, 0)),
        makeAuthenticCreationResult(childId),
      ].join("\n") + "\n",
    );

    // Setup child with captured launch entry format and valid inbox message
    const childLogs = join(tmpDir, childId, ".system_generated", "logs");
    const childMessages = join(tmpDir, childId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMessages, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");

    const msgFile = join(childMessages, "msg.json");
    await Deno.writeTextFile(msgFile, makeHelperCreationMessage(childId, parentId));

    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "pwd" },
      },
      transcriptPath: childTranscript,
      conversationId: childId,
    };

    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${childId}' --transcript-path '${childTranscript}' 'pwd'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper of a helper with captured helper input format: 2 steps up rewrites pwd when starting conv opened /pr-review", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-chain-" });
  try {
    const conv0Id = "root-conv-0";
    const conv1Id = "helper-conv-1";
    const conv2Id = "grandchild-conv-2";

    // conv0: Josh typed /pr-review, created conv1
    const conv0Logs = join(tmpDir, conv0Id, ".system_generated", "logs");
    await Deno.mkdir(conv0Logs, { recursive: true });
    await Deno.writeTextFile(
      join(conv0Logs, "transcript.jsonl"),
      [
        JSON.stringify(row("agy", "/pr-review", approval, 0)),
        makeAuthenticCreationResult(conv1Id),
      ].join("\n") + "\n",
    );

    // conv1: helper 1, created conv2
    const conv1Logs = join(tmpDir, conv1Id, ".system_generated", "logs");
    const conv1Msgs = join(tmpDir, conv1Id, ".system_generated", "messages");
    await Deno.mkdir(conv1Logs, { recursive: true });
    await Deno.mkdir(conv1Msgs, { recursive: true });
    await Deno.writeTextFile(
      join(conv1Logs, "transcript.jsonl"),
      [
        CAPTURED_CHILD_LAUNCH_ENTRY,
        makeAuthenticCreationResult(conv2Id),
      ].join("\n") + "\n",
    );
    await Deno.writeTextFile(
      join(conv1Msgs, "msg.json"),
      makeHelperCreationMessage(conv1Id, conv0Id),
    );

    // conv2: helper of a helper
    const conv2Logs = join(tmpDir, conv2Id, ".system_generated", "logs");
    const conv2Msgs = join(tmpDir, conv2Id, ".system_generated", "messages");
    await Deno.mkdir(conv2Logs, { recursive: true });
    await Deno.mkdir(conv2Msgs, { recursive: true });
    const conv2Transcript = join(conv2Logs, "transcript.jsonl");
    await Deno.writeTextFile(conv2Transcript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(conv2Msgs, "msg.json"),
      makeHelperCreationMessage(conv2Id, conv1Id),
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "pwd" },
      },
      transcriptPath: conv2Transcript,
      conversationId: conv2Id,
    };

    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${conv2Id}' --transcript-path '${conv2Transcript}' 'pwd'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper of a helper with captured helper input format: rewrites pwd when starting conv holds Josh's plain request", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-chain-plain-open-" });
  try {
    const conv0Id = "root-conv-0";
    const conv1Id = "helper-conv-1";
    const conv2Id = "grandchild-conv-2";

    // conv0: Josh typed plain message
    const conv0Logs = join(tmpDir, conv0Id, ".system_generated", "logs");
    await Deno.mkdir(conv0Logs, { recursive: true });
    await Deno.writeTextFile(
      join(conv0Logs, "transcript.jsonl"),
      [
        JSON.stringify(row("agy", "please fix this PR and leave a comment", approval, 0)),
        makeAuthenticCreationResult(conv1Id),
      ].join("\n") + "\n",
    );

    // conv1: helper 1, created conv2
    const conv1Logs = join(tmpDir, conv1Id, ".system_generated", "logs");
    const conv1Msgs = join(tmpDir, conv1Id, ".system_generated", "messages");
    await Deno.mkdir(conv1Logs, { recursive: true });
    await Deno.mkdir(conv1Msgs, { recursive: true });
    await Deno.writeTextFile(
      join(conv1Logs, "transcript.jsonl"),
      [
        CAPTURED_CHILD_LAUNCH_ENTRY,
        makeAuthenticCreationResult(conv2Id),
      ].join("\n") + "\n",
    );
    await Deno.writeTextFile(
      join(conv1Msgs, "msg.json"),
      makeHelperCreationMessage(conv1Id, conv0Id),
    );

    // conv2: helper of a helper
    const conv2Logs = join(tmpDir, conv2Id, ".system_generated", "logs");
    const conv2Msgs = join(tmpDir, conv2Id, ".system_generated", "messages");
    await Deno.mkdir(conv2Logs, { recursive: true });
    await Deno.mkdir(conv2Msgs, { recursive: true });
    const conv2Transcript = join(conv2Logs, "transcript.jsonl");
    await Deno.writeTextFile(conv2Transcript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(conv2Msgs, "msg.json"),
      makeHelperCreationMessage(conv2Id, conv1Id),
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "pwd" },
      },
      transcriptPath: conv2Transcript,
      conversationId: conv2Id,
    };

    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${conv2Id}' --transcript-path '${conv2Transcript}' 'pwd'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper of a helper with captured helper input format: does NOT rewrite when starting conv holds no USER_INPUT/USER_EXPLICIT", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-chain-no-open-" });
  try {
    const conv0Id = "root-conv-0";
    const conv1Id = "helper-conv-1";
    const conv2Id = "grandchild-conv-2";

    // conv0: automated/system entry only, nothing Josh typed
    const conv0Logs = join(tmpDir, conv0Id, ".system_generated", "logs");
    await Deno.mkdir(conv0Logs, { recursive: true });
    await Deno.writeTextFile(
      join(conv0Logs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "Automated startup" }),
        makeAuthenticCreationResult(conv1Id),
      ].join("\n") + "\n",
    );

    // conv1: helper 1, created conv2
    const conv1Logs = join(tmpDir, conv1Id, ".system_generated", "logs");
    const conv1Msgs = join(tmpDir, conv1Id, ".system_generated", "messages");
    await Deno.mkdir(conv1Logs, { recursive: true });
    await Deno.mkdir(conv1Msgs, { recursive: true });
    await Deno.writeTextFile(
      join(conv1Logs, "transcript.jsonl"),
      [
        CAPTURED_CHILD_LAUNCH_ENTRY,
        makeAuthenticCreationResult(conv2Id),
      ].join("\n") + "\n",
    );
    await Deno.writeTextFile(
      join(conv1Msgs, "msg.json"),
      makeHelperCreationMessage(conv1Id, conv0Id),
    );

    // conv2: helper of a helper
    const conv2Logs = join(tmpDir, conv2Id, ".system_generated", "logs");
    const conv2Msgs = join(tmpDir, conv2Id, ".system_generated", "messages");
    await Deno.mkdir(conv2Logs, { recursive: true });
    await Deno.mkdir(conv2Msgs, { recursive: true });
    const conv2Transcript = join(conv2Logs, "transcript.jsonl");
    await Deno.writeTextFile(conv2Transcript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(conv2Msgs, "msg.json"),
      makeHelperCreationMessage(conv2Id, conv1Id),
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "pwd" },
      },
      transcriptPath: conv2Transcript,
      conversationId: conv2Id,
    };

    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper ancestry with captured helper input format: 3 steps up is open, 4 steps up is not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-4steps-captured-" });
  try {
    const convs = ["conv0", "conv1", "conv2", "conv3", "conv4"];

    for (let i = 0; i < convs.length; i++) {
      const id = convs[i];
      const logs = join(tmpDir, id, ".system_generated", "logs");
      await Deno.mkdir(logs, { recursive: true });
      const tPath = join(logs, "transcript.jsonl");

      let content: string;
      if (i === 0) {
        content = JSON.stringify(row("agy", "/work-issue web-jam-tools#1304", approval, 0)) + "\n";
      } else {
        content = CAPTURED_CHILD_LAUNCH_ENTRY + "\n";
      }
      if (i < convs.length - 1) {
        content += makeAuthenticCreationResult(convs[i + 1]) + "\n";
      }
      await Deno.writeTextFile(tPath, content);

      if (i > 0) {
        const msgs = join(tmpDir, id, ".system_generated", "messages");
        await Deno.mkdir(msgs, { recursive: true });
        const mPath = join(msgs, "msg.json");
        await Deno.writeTextFile(mPath, makeHelperCreationMessage(id, convs[i - 1]));
      }
    }

    // 3 steps up to conv0 (conv3 -> conv2 -> conv1 -> conv0) -> open
    const conv3Transcript = join(tmpDir, "conv3", ".system_generated", "logs", "transcript.jsonl");
    const res3 = isSkillRunOpen(conv3Transcript, "conv3", MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(
      res3.outcome,
      "open",
      "3 steps up should resolve to open with captured helper input format",
    );

    // 4 steps up to conv0 (conv4 -> conv3 -> conv2 -> conv1 -> conv0) -> not open
    const conv4Transcript = join(tmpDir, "conv4", ".system_generated", "logs", "transcript.jsonl");
    const res4 = isSkillRunOpen(conv4Transcript, "conv4", MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res4.outcome, "not_open", "4 steps up must not be open");
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Helper with captured helper input format: parent record does NOT list helper -> not open", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-helper-unlisted-" });
  try {
    const parentId = "parent-conv-1";
    const helperId = "child-conv-2";

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }) + "\n",
    );

    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMsgs, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(helperTranscript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(helperMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, parentId),
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "pwd" },
      },
      transcriptPath: helperTranscript,
      conversationId: helperId,
    };

    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("E2E hooks/agy-skill-run-hook.sh: rewrites helper subagent command with captured helper input format", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-e2e-helper-captured-" });
  try {
    const parentId = "parent-conv-e2e";
    const helperId = "helper-conv-e2e";

    const pluginSkillsDir = join(tmpDir, "plugin-skills");
    const userSkillsDir = join(tmpDir, "user-skills");
    await Deno.mkdir(join(pluginSkillsDir, "work-issue"), { recursive: true });
    await Deno.mkdir(userSkillsDir, { recursive: true });
    await Deno.writeTextFile(
      join(pluginSkillsDir, "work-issue", "SKILL.md"),
      "# work-issue skill\n",
    );

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify(row("agy", "/work-issue web-jam-tools#1304", approval, 0)),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMsgs, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(helperTranscript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(helperMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, parentId),
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "git status" },
      },
      transcriptPath: helperTranscript,
      conversationId: helperId,
    };

    const res = await runHookScript(payload, {
      AGY_PLUGIN_SKILLS_DIR: pluginSkillsDir,
      AGY_USER_SKILLS_DIR: userSkillsDir,
    });
    assertEquals(res.code, 0);
    assertEquals(res.parsed.decision, "allow");
    assertEquals(
      res.parsed.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${helperId}' --transcript-path '${helperTranscript}' 'git status'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// 7. findParentConversation unit tests & Full-handler refusal regressions
//    with slash-command launch prompts (preventing synthetic prompt bypass)
// ---------------------------------------------------------------------------

const SLASH_COMMAND_CHILD_LAUNCH_ENTRY = JSON.stringify({
  step_index: 0,
  source: "USER_EXPLICIT",
  type: "USER_INPUT",
  status: "DONE",
  created_at: "2026-08-27T22:44:36Z",
  content:
    "<USER_REQUEST>\n/pr-review https://github.com/WebJamApps/web-jam-tools/pull/1323\n</USER_REQUEST>",
});

Deno.test("findParentConversation unit tests: returns none, found, and rejected properly", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-find-parent-" });
  try {
    const transcriptPath = join(
      tmpDir,
      "conv-child",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const messagesDir = join(tmpDir, "conv-child", ".system_generated", "messages");
    await Deno.mkdir(dirname(transcriptPath), { recursive: true });
    await Deno.writeTextFile(transcriptPath, "{}\n");

    // 1. No messages dir -> none
    assertEquals(findParentConversation(transcriptPath, "conv-child"), { outcome: "none" });

    // 2. Empty messages dir -> none
    await Deno.mkdir(messagesDir, { recursive: true });
    assertEquals(findParentConversation(transcriptPath, "conv-child"), { outcome: "none" });

    // 3. Valid creation message -> found
    const validMsg = join(messagesDir, "valid.json");
    await Deno.writeTextFile(validMsg, makeHelperCreationMessage("conv-child", "conv-parent"));
    assertEquals(findParentConversation(transcriptPath, "conv-child"), {
      outcome: "found",
      parentId: "conv-parent",
    });

    // 4. Missing recipient -> rejected
    await Deno.remove(validMsg);
    const badMsg1 = join(messagesDir, "no-recip.json");
    await Deno.writeTextFile(
      badMsg1,
      JSON.stringify({
        sender: "conv-parent",
        sourceMetadata: {
          tool: { conversationId: "conv-parent", toolCall: { name: "invoke_subagent" } },
        },
      }),
    );
    const resNoRecip = findParentConversation(transcriptPath, "conv-child");
    assertEquals(resNoRecip.outcome, "rejected");

    // 5. Mismatched recipient -> rejected
    await Deno.remove(badMsg1);
    const badMsg2 = join(messagesDir, "wrong-recip.json");
    await Deno.writeTextFile(badMsg2, makeHelperCreationMessage("different-child", "conv-parent"));
    const resWrongRecip = findParentConversation(transcriptPath, "conv-child");
    assertEquals(resWrongRecip.outcome, "rejected");

    // 6. Competing parents -> rejected
    await Deno.remove(badMsg2);
    const msgA = join(messagesDir, "parent-a.json");
    const msgB = join(messagesDir, "parent-b.json");
    await Deno.writeTextFile(msgA, makeHelperCreationMessage("conv-child", "parent-a"));
    await Deno.writeTextFile(msgB, makeHelperCreationMessage("conv-child", "parent-b"));
    const resCompeting = findParentConversation(transcriptPath, "conv-child");
    assertEquals(resCompeting.outcome, "rejected");

    // 7. Malformed JSON message -> indeterminate
    await Deno.remove(msgA);
    await Deno.remove(msgB);
    const malformedMsg = join(messagesDir, "malformed.json");
    await Deno.writeTextFile(malformedMsg, '{"recipient": "conv-child"'); // missing closing brace
    const resMalformed = findParentConversation(transcriptPath, "conv-child");
    assertEquals(resMalformed.outcome, "indeterminate");

    // 8. Unreadable message file -> indeterminate
    await Deno.remove(malformedMsg);
    const unreadableMsg = join(messagesDir, "unreadable.json");
    await Deno.writeTextFile(unreadableMsg, makeHelperCreationMessage("conv-child", "conv-parent"));
    await Deno.chmod(unreadableMsg, 0);
    try {
      const resUnreadableFile = findParentConversation(transcriptPath, "conv-child");
      assertEquals(resUnreadableFile.outcome, "indeterminate");
    } finally {
      await Deno.chmod(unreadableMsg, 0o644);
      await Deno.remove(unreadableMsg);
    }

    // 9. Unreadable messages directory -> indeterminate
    await Deno.chmod(messagesDir, 0);
    try {
      const resUnreadableDir = findParentConversation(transcriptPath, "conv-child");
      assertEquals(resUnreadableDir.outcome, "indeterminate");
    } finally {
      await Deno.chmod(messagesDir, 0o755);
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("readTranscript helper mode: isolates synthetic launch prompt and keeps userMessages empty", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-read-transcript-" });
  try {
    const tPath = join(tmpDir, "transcript.jsonl");
    await Deno.writeTextFile(
      tPath,
      [
        SLASH_COMMAND_CHILD_LAUNCH_ENTRY,
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "Working" }),
      ].join("\n") + "\n",
    );

    // As helper -> helperLaunchPrompt is populated, userMessages is empty
    const helperRead = readTranscript(tPath, { isHelper: true });
    assertEquals(helperRead.userMessages, []);
    assert(helperRead.helperLaunchPrompt?.includes("/pr-review"));

    // As starting conv -> userMessages contains Josh's prompt
    const userRead = readTranscript(tPath, { isHelper: false });
    assertEquals(userRead.userMessages.length, 1);
    assert(userRead.userMessages[0].includes("/pr-review"));
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + missing recipient in creation msg -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-missing-recip-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/config" }),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    // Missing recipient property
    await Deno.writeTextFile(
      join(childMsgs, "msg.json"),
      JSON.stringify({
        sender: parentId,
        sourceMetadata: {
          tool: { conversationId: parentId, toolCall: { name: "invoke_subagent" } },
        },
      }),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "not_open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite,
      undefined,
      "Rejected helper ancestry must NOT authorize synthetic /pr-review",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + non-string recipient in creation msg -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-nonstr-recip-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    // Non-string recipient
    await Deno.writeTextFile(
      join(childMsgs, "msg.json"),
      JSON.stringify({
        recipient: 12345,
        sender: parentId,
        sourceMetadata: {
          tool: { conversationId: parentId, toolCall: { name: "invoke_subagent" } },
        },
      }),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "not_open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + mismatched recipient -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-mismatch-recip-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    // Mismatched recipient
    await Deno.writeTextFile(
      join(childMsgs, "msg.json"),
      makeHelperCreationMessage("other-child-999", parentId),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "not_open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + competing parents -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-competing-" });
  try {
    const parentA = "parent-a";
    const parentB = "parent-b";
    const helperId = "child-helper-456";

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    await Deno.writeTextFile(
      join(childMsgs, "msg-a.json"),
      makeHelperCreationMessage(helperId, parentA),
    );
    await Deno.writeTextFile(
      join(childMsgs, "msg-b.json"),
      makeHelperCreationMessage(helperId, parentB),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "not_open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + parent does NOT list child -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-unlisted-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    // Parent holds /pr-review, but does NOT list helperId in creation results
    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }) + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(childMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, parentId),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "not_open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + parent status lookup JSON -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-status-json-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }),
        JSON.stringify({
          type: "GENERIC",
          content: `Status lookup returned {"conversationId":"${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(childMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, parentId),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "not_open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + parent assistant example -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-example-json-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/pr-review" }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          content: `Created the following subagents:\n{"conversationId": "${helperId}"}`,
        }),
      ].join("\n") + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(childMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, parentId),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "not_open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + parent holds no USER_EXPLICIT USER_INPUT -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-parent-non-explicit-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    // Parent authentically listed child, but holds no USER_INPUT entry with source USER_EXPLICIT
    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", source: "SYSTEM", content: "/pr-review" }),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(childMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, parentId),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "not_open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite,
      undefined,
      "Parent ending on /config must NOT authorize child commands",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + parent latest command was /pr-review -> REWRITES pwd", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-parent-pr-review-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    // Parent authentically listed child, and Josh's latest command in parent was /pr-review
    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify(row("agy", "/pr-review", approval, 0)),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(childMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, parentId),
    );

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${helperId}' --transcript-path '${childTranscript}' 'pwd'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("E2E hooks/agy-skill-run-hook.sh: does NOT rewrite helper command when creation message has missing recipient even if child holds /pr-review", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-e2e-helper-rejected-" });
  try {
    const parentId = "parent-conv-e2e-rejected";
    const helperId = "helper-conv-e2e-rejected";

    const pluginSkillsDir = join(tmpDir, "plugin-skills");
    const userSkillsDir = join(tmpDir, "user-skills");
    await Deno.mkdir(join(pluginSkillsDir, "pr-review"), { recursive: true });
    await Deno.mkdir(userSkillsDir, { recursive: true });
    await Deno.writeTextFile(
      join(pluginSkillsDir, "pr-review", "SKILL.md"),
      "# pr-review skill\n",
    );

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/config" }),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMsgs, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(helperTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    // Missing recipient in creation message
    await Deno.writeTextFile(
      join(helperMsgs, "msg.json"),
      JSON.stringify({
        sender: parentId,
        sourceMetadata: {
          tool: {
            conversationId: parentId,
            toolCall: { name: "invoke_subagent" },
          },
        },
      }),
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "git status" },
      },
      transcriptPath: helperTranscript,
      conversationId: helperId,
    };

    const res = await runHookScript(payload, {
      AGY_PLUGIN_SKILLS_DIR: pluginSkillsDir,
      AGY_USER_SKILLS_DIR: userSkillsDir,
    });
    assertEquals(res.code, 0);
    assertEquals(res.parsed.decision, "allow");
    assertEquals(
      res.parsed.overwrite,
      undefined,
      "E2E hook must NOT rewrite command when helper ancestry was rejected",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + malformed JSON in creation msg -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-malformed-json-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/config" }),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    // Malformed JSON (truncated closing brace)
    const validJsonStr = makeHelperCreationMessage(helperId, parentId);
    const malformedJsonStr = validJsonStr.slice(0, validJsonStr.lastIndexOf("}"));
    await Deno.writeTextFile(join(childMsgs, "msg.json"), malformedJsonStr);

    const isRunOpen = isSkillRunOpen(
      childTranscript,
      helperId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "cannot_tell");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath: childTranscript,
      conversationId: helperId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite,
      undefined,
      "Malformed inbox message must NOT authorize synthetic /pr-review",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + unreadable creation msg file -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-unreadable-file-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/config" }),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    const msgFile = join(childMsgs, "msg.json");
    await Deno.writeTextFile(msgFile, makeHelperCreationMessage(helperId, parentId));
    await Deno.chmod(msgFile, 0);

    try {
      const isRunOpen = isSkillRunOpen(
        childTranscript,
        helperId,
        MOCK_PLUGIN_SKILLS,
        MOCK_USER_SKILLS,
      );
      assertEquals(isRunOpen.outcome, "cannot_tell");

      const payload = {
        toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
        transcriptPath: childTranscript,
        conversationId: helperId,
      };
      const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
      assertEquals(res.decision, "allow");
      assertEquals(
        res.overwrite,
        undefined,
        "Unreadable inbox message must NOT authorize synthetic /pr-review",
      );
    } finally {
      await Deno.chmod(msgFile, 0o644);
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler regression: helper launch prompt /pr-review + inbox directory read failure -> allow, NO rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-regress-unreadable-dir-" });
  try {
    const parentId = "parent-conv-123";
    const helperId = "child-helper-456";

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/config" }),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const childLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const childMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(childLogs, { recursive: true });
    await Deno.mkdir(childMsgs, { recursive: true });
    const childTranscript = join(childLogs, "transcript.jsonl");
    await Deno.writeTextFile(childTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    await Deno.chmod(childMsgs, 0);

    try {
      const isRunOpen = isSkillRunOpen(
        childTranscript,
        helperId,
        MOCK_PLUGIN_SKILLS,
        MOCK_USER_SKILLS,
      );
      assertEquals(isRunOpen.outcome, "cannot_tell");

      const payload = {
        toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
        transcriptPath: childTranscript,
        conversationId: helperId,
      };
      const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
      assertEquals(res.decision, "allow");
      assertEquals(
        res.overwrite,
        undefined,
        "Unreadable inbox directory must NOT authorize synthetic /pr-review",
      );
    } finally {
      await Deno.chmod(childMsgs, 0o755);
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler preservation: legitimate top-level conversation with no messages dir + /pr-review -> REWRITES pwd", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-preserv-no-msgs-" });
  try {
    const convId = "top-level-conv";
    const logsDir = join(tmpDir, convId, ".system_generated", "logs");
    await Deno.mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify(
        row("agy", "/pr-review https://github.com/WebJamApps/web-jam-tools/pull/1323", approval, 0),
      ) + "\n",
    );

    const isRunOpen = isSkillRunOpen(
      transcriptPath,
      convId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath,
      conversationId: convId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${convId}' --transcript-path '${transcriptPath}' 'pwd'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Full-handler preservation: legitimate top-level conversation with empty messages dir + /pr-review -> REWRITES pwd", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-preserv-empty-msgs-" });
  try {
    const convId = "top-level-conv-empty";
    const logsDir = join(tmpDir, convId, ".system_generated", "logs");
    const msgsDir = join(tmpDir, convId, ".system_generated", "messages");
    await Deno.mkdir(logsDir, { recursive: true });
    await Deno.mkdir(msgsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify(
        row("agy", "/pr-review https://github.com/WebJamApps/web-jam-tools/pull/1323", approval, 0),
      ) + "\n",
    );

    const isRunOpen = isSkillRunOpen(
      transcriptPath,
      convId,
      MOCK_PLUGIN_SKILLS,
      MOCK_USER_SKILLS,
    );
    assertEquals(isRunOpen.outcome, "open");

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "pwd" } },
      transcriptPath,
      conversationId: convId,
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${convId}' --transcript-path '${transcriptPath}' 'pwd'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("E2E hooks/agy-skill-run-hook.sh: does NOT rewrite helper command when creation message is malformed even if child holds /pr-review", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-e2e-malformed-" });
  try {
    const parentId = "parent-conv-e2e-malformed";
    const helperId = "helper-conv-e2e-malformed";

    const pluginSkillsDir = join(tmpDir, "plugin-skills");
    const userSkillsDir = join(tmpDir, "user-skills");
    await Deno.mkdir(join(pluginSkillsDir, "pr-review"), { recursive: true });
    await Deno.mkdir(userSkillsDir, { recursive: true });
    await Deno.writeTextFile(
      join(pluginSkillsDir, "pr-review", "SKILL.md"),
      "# pr-review skill\n",
    );

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/config" }),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMsgs, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(helperTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    // Malformed JSON (truncated closing brace)
    const validJsonStr = makeHelperCreationMessage(helperId, parentId);
    await Deno.writeTextFile(
      join(helperMsgs, "msg.json"),
      validJsonStr.slice(0, validJsonStr.lastIndexOf("}")),
    );

    const payload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "git status" },
      },
      transcriptPath: helperTranscript,
      conversationId: helperId,
    };

    const res = await runHookScript(payload, {
      AGY_PLUGIN_SKILLS_DIR: pluginSkillsDir,
      AGY_USER_SKILLS_DIR: userSkillsDir,
    });
    assertEquals(res.code, 0);
    assertEquals(res.parsed.decision, "allow");
    assertEquals(
      res.parsed.overwrite,
      undefined,
      "E2E hook must NOT rewrite command when helper creation message is malformed",
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("E2E hooks/agy-skill-run-hook.sh: does NOT rewrite helper command when inbox directory is unreadable even if child holds /pr-review", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-e2e-unreadable-dir-" });
  try {
    const parentId = "parent-conv-e2e-unread-dir";
    const helperId = "helper-conv-e2e-unread-dir";

    const pluginSkillsDir = join(tmpDir, "plugin-skills");
    const userSkillsDir = join(tmpDir, "user-skills");
    await Deno.mkdir(join(pluginSkillsDir, "pr-review"), { recursive: true });
    await Deno.mkdir(userSkillsDir, { recursive: true });
    await Deno.writeTextFile(
      join(pluginSkillsDir, "pr-review", "SKILL.md"),
      "# pr-review skill\n",
    );

    const parentLogs = join(tmpDir, parentId, ".system_generated", "logs");
    await Deno.mkdir(parentLogs, { recursive: true });
    await Deno.writeTextFile(
      join(parentLogs, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "/config" }),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );

    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMsgs, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(helperTranscript, SLASH_COMMAND_CHILD_LAUNCH_ENTRY + "\n");

    await Deno.chmod(helperMsgs, 0);

    try {
      const payload = {
        toolCall: {
          name: "run_command",
          args: { CommandLine: "git status" },
        },
        transcriptPath: helperTranscript,
        conversationId: helperId,
      };

      const res = await runHookScript(payload, {
        AGY_PLUGIN_SKILLS_DIR: pluginSkillsDir,
        AGY_USER_SKILLS_DIR: userSkillsDir,
      });
      assertEquals(res.code, 0);
      assertEquals(res.parsed.decision, "allow");
      assertEquals(
        res.parsed.overwrite,
        undefined,
        "E2E hook must NOT rewrite command when inbox directory is unreadable",
      );
    } finally {
      await Deno.chmod(helperMsgs, 0o755);
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("handlePreToolUse: includes modelName flag when modelName is in payload", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-hook-model-name-" });
  try {
    const convId = "top-level-conv-model";
    const logsDir = join(tmpDir, convId, ".system_generated", "logs");
    await Deno.mkdir(logsDir, { recursive: true });
    const transcriptPath = join(logsDir, "transcript.jsonl");
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify(row("agy", "/work-issue web-jam-tools#1304", approval, 0)) + "\n",
    );

    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: "deno task running-model" } },
      transcriptPath,
      conversationId: convId,
      modelName: "gemini-4-argon-high",
    };
    const res = handlePreToolUse(payload, MOCK_PLUGIN_SKILLS, MOCK_USER_SKILLS);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `/home/joshua/.claude/hooks/agy-skill-run.sh --conversation-id '${convId}' --model-name 'gemini-4-argon-high' --transcript-path '${transcriptPath}' 'deno task running-model'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Design doc rev 1.14.0 table of 13 cases (web-jam-tools#1789)
// ---------------------------------------------------------------------------

async function createTopLevelTranscript(
  tmpDir: string,
  convId: string,
  entries: Record<string, unknown>[],
): Promise<string> {
  const logsDir = join(tmpDir, convId, ".system_generated", "logs");
  await Deno.mkdir(logsDir, { recursive: true });
  const tPath = join(logsDir, "transcript.jsonl");
  await Deno.writeTextFile(
    tPath,
    entries.map((e, i) =>
      JSON.stringify(
        e.type === "USER_INPUT" && e.source === "USER_EXPLICIT"
          ? row("agy", String(e.content), approval, i)
          : e,
      )
    ).join("\n") + "\n",
  );
  return tPath;
}

Deno.test("Design table case 1: Josh's own plain request -> allow, rewritten", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case1-" });
  try {
    const convId = "conv-case-1";
    const transcriptPath = await createTopLevelTranscript(tmpDir, convId, [
      {
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "please fix and post a comment on the PR when done",
      },
    ]);
    const cmd = "git -C /tmp/agy-worktrees/pr-1451 status";
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: cmd } },
      transcriptPath,
      conversationId: convId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id '${convId}' --transcript-path '${transcriptPath}' '${cmd}'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 2: Josh's own slash command -> allow, rewritten", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case2-" });
  try {
    const convId = "conv-case-2";
    const transcriptPath = await createTopLevelTranscript(tmpDir, convId, [
      {
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "/webjam-tasks:work-issue fix the sidebar",
      },
    ]);
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "deno task test" } },
      transcriptPath,
      conversationId: convId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id '${convId}' --transcript-path '${transcriptPath}' 'deno task test'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 3: Josh's own hi then yes -> allow, rewritten", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case3-" });
  try {
    const convId = "conv-case-3";
    const transcriptPath = await createTopLevelTranscript(tmpDir, convId, [
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "hi" },
      { type: "PLANNER_RESPONSE", content: "Hi! How can I help?" },
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "yes" },
    ]);
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath,
      conversationId: convId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id '${convId}' --transcript-path '${transcriptPath}' 'npm test'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 4: single quote escaped as '\\'' -> allow, rewritten", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case4-" });
  try {
    const convId = "conv-case-4";
    const transcriptPath = await createTopLevelTranscript(tmpDir, convId, [
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "hi" },
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "yes" },
    ]);
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: `echo "it's ok" && pwd` } },
      transcriptPath,
      conversationId: convId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id '${convId}' --transcript-path '${transcriptPath}' 'echo "it'\\''s ok" && pwd'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 5: helper with message folder naming starter and starter listing helper -> allow, rewritten", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case5-" });
  try {
    const starterId = "starter-case-5";
    const helperId = "helper-case-5";
    await Deno.mkdir(join(tmpDir, starterId, ".system_generated", "logs"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, starterId, ".system_generated", "logs", "transcript.jsonl"),
      [
        JSON.stringify(row("agy", "check tests", approval, 0)),
        makeAuthenticCreationResult(helperId),
      ].join("\n") + "\n",
    );
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMsgs, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(helperTranscript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(helperMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, starterId),
    );
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath: helperTranscript,
      conversationId: helperId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id '${helperId}' --transcript-path '${helperTranscript}' 'npm test'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 6: helper whose starter record does not list it -> allow, no rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case6-" });
  try {
    const starterId = "starter-case-6";
    const helperId = "helper-case-6";
    await Deno.mkdir(join(tmpDir, starterId, ".system_generated", "logs"), { recursive: true });
    await Deno.writeTextFile(
      join(tmpDir, starterId, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify(row("agy", "check tests", approval, 0)) + "\n",
    );
    const helperLogs = join(tmpDir, helperId, ".system_generated", "logs");
    const helperMsgs = join(tmpDir, helperId, ".system_generated", "messages");
    await Deno.mkdir(helperLogs, { recursive: true });
    await Deno.mkdir(helperMsgs, { recursive: true });
    const helperTranscript = join(helperLogs, "transcript.jsonl");
    await Deno.writeTextFile(helperTranscript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(helperMsgs, "msg.json"),
      makeHelperCreationMessage(helperId, starterId),
    );
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath: helperTranscript,
      conversationId: helperId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 7: helper four steps below starter -> allow, no rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case7-" });
  try {
    const convs = ["c0", "c1", "c2", "c3", "c4"];
    for (let i = 0; i < convs.length; i++) {
      const id = convs[i];
      const logsDir = join(tmpDir, id, ".system_generated", "logs");
      await Deno.mkdir(logsDir, { recursive: true });
      let lines = i === 0
        ? JSON.stringify(row("agy", "run tests", approval, 0)) +
          "\n"
        : CAPTURED_CHILD_LAUNCH_ENTRY + "\n";
      if (i < convs.length - 1) {
        lines += makeAuthenticCreationResult(convs[i + 1]) + "\n";
      }
      await Deno.writeTextFile(join(logsDir, "transcript.jsonl"), lines);
      if (i > 0) {
        const msgsDir = join(tmpDir, id, ".system_generated", "messages");
        await Deno.mkdir(msgsDir, { recursive: true });
        await Deno.writeTextFile(
          join(msgsDir, "msg.json"),
          makeHelperCreationMessage(id, convs[i - 1]),
        );
      }
    }
    const conv4Transcript = join(tmpDir, "c4", ".system_generated", "logs", "transcript.jsonl");
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath: conv4Transcript,
      conversationId: "c4",
    });
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 8: non-helper holding no USER_INPUT entry with source USER_EXPLICIT -> allow, no rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case8-" });
  try {
    const convId = "conv-case-8";
    const transcriptPath = await createTopLevelTranscript(tmpDir, convId, [
      { type: "USER_INPUT", source: "SYSTEM", content: "automated input" },
      { type: "USER_INPUT", content: "missing source field" },
      { type: "PLANNER_RESPONSE", content: "reply" },
    ]);
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath,
      conversationId: convId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 9: conversation record missing -> allow, no rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case9-" });
  try {
    const missingTranscript = join(
      tmpDir,
      "missing",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath: missingTranscript,
      conversationId: "missing",
    });
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 10: conversation record not JSON lines -> allow, no rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case10-" });
  try {
    const convId = "conv-case-10";
    const logsDir = join(tmpDir, convId, ".system_generated", "logs");
    await Deno.mkdir(logsDir, { recursive: true });
    const tPath = join(logsDir, "transcript.jsonl");
    await Deno.writeTextFile(tPath, "this is not json lines\n{bad json\n");
    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath: tPath,
      conversationId: convId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table case 11: full installed script path -> deny", () => {
  const res = handlePreToolUse({
    toolCall: {
      name: "run_command",
      args: { CommandLine: "/home/joshua/.claude/hooks/agy-skill-run.sh 'ls'" },
    },
  });
  assertEquals(res.decision, "deny");
});

Deno.test("Design table case 12: tilde installed script path -> deny", () => {
  const res = handlePreToolUse({
    toolCall: {
      name: "run_command",
      args: { CommandLine: "bash ~/.claude/hooks/agy-skill-run.sh 'ls'" },
    },
  });
  assertEquals(res.decision, "deny");
});

Deno.test("Design table case 13: repository copy scripts/agy-skill-run.sh in Josh's conversation -> allow, rewritten", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-design-case13-" });
  try {
    const convId = "conv-case-13";
    const transcriptPath = await createTopLevelTranscript(tmpDir, convId, [
      {
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "please fix and post a comment on the PR when done",
      },
    ]);
    const res = handlePreToolUse({
      toolCall: {
        name: "run_command",
        args: { CommandLine: "bash scripts/agy-skill-run.sh 'ls'" },
      },
      cwd: "/home/joshua/WebJamApps/web-jam-tools",
      transcriptPath,
      conversationId: convId,
    });
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id '${convId}' --transcript-path '${transcriptPath}' 'bash scripts/agy-skill-run.sh '\\''ls'\\'''`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// ---------------------------------------------------------------------------
// 9. Design doc rev 1.16.0 swarm-worker ancestry cases (web-jam-tools#1882)
// ---------------------------------------------------------------------------

function makeSwarmCreationResult(
  childId: string,
  overrides: { status?: string; conversationId?: string; note?: string } = {},
): string {
  const payload = {
    status: overrides.status ?? "added",
    name: "hydrogen-filer",
    model: "gemini-4-hydrogen-high",
    model_display_name: "Gemini 4 Hydrogen (High)",
    conversation_id: overrides.conversationId ?? childId,
    open_board: "Run /swarm board (default shortcut alt+s) to open the live board.",
    note: overrides.note ?? "The brief is on the board as #1.",
  };
  return JSON.stringify({
    step_index: 452,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at: "2026-11-20T20:51:47Z",
    content: `Created At: 2026-11-20T15:51:47-05:00\nCompleted At: 2026-11-20T15:51:49-05:00\n${
      JSON.stringify(payload)
    }`,
  });
}

function makeSwarmCreationMessage(
  childId: string,
  parentId: string,
  overrides: { recipient?: unknown; sender?: unknown; toolConvId?: unknown } = {},
): string {
  return JSON.stringify({
    id: "5003d746-e8fe-41e3-b6b6-93463733b3ea",
    recipient: "recipient" in overrides ? overrides.recipient : childId,
    sender: "sender" in overrides ? overrides.sender : parentId,
    sourceMetadata: {
      tool: {
        conversationId: "toolConvId" in overrides ? overrides.toolConvId : parentId,
        stepIndex: 452,
        toolCall: {
          id: "call_5921027428028321113",
          name: "swarm",
          argumentsJson: JSON.stringify({ action: "add", brief: "Execute task" }),
        },
      },
    },
  });
}

Deno.test("swarm unit: isHelperCreationMessage accepts valid swarm creation and rejects mismatched or contradictory fields", () => {
  const valid = JSON.parse(makeSwarmCreationMessage("worker-1", "starter-1"));
  assertEquals(isHelperCreationMessage(valid, "worker-1"), {
    valid: true,
    isCreationAttempt: true,
    parentId: "starter-1",
  });

  const mismatchedRecipient = JSON.parse(
    makeSwarmCreationMessage("worker-1", "starter-1", { recipient: "other-worker" }),
  );
  assertEquals(isHelperCreationMessage(mismatchedRecipient, "worker-1"), {
    valid: false,
    isCreationAttempt: true,
    reason: "mismatched recipient",
  });

  const contradictory = JSON.parse(
    makeSwarmCreationMessage("worker-1", "starter-1", {
      sender: "starter-a",
      toolConvId: "starter-b",
    }),
  );
  assertEquals(isHelperCreationMessage(contradictory, "worker-1"), {
    valid: false,
    isCreationAttempt: true,
    reason: "contradictory sender and tool conversationId",
  });

  const selfParent = JSON.parse(
    makeSwarmCreationMessage("worker-1", "worker-1"),
  );
  assertEquals(isHelperCreationMessage(selfParent, "worker-1"), {
    valid: false,
    isCreationAttempt: true,
    reason: "self-referential parent conversation ID",
  });

  const boardNotify = {
    recipient: "worker-1",
    sender: "starter-1",
    content: "[swarm] new board message #1",
  };
  assertEquals(isHelperCreationMessage(boardNotify, "worker-1"), {
    valid: false,
    isCreationAttempt: false,
    reason: "toolCall is neither invoke_subagent nor swarm",
  });
});

Deno.test("swarm unit: isHelperCreationResult accepts authentic swarm add response (even with braces in strings) and rejects spoofs", () => {
  const validEntry = JSON.parse(
    makeSwarmCreationResult("worker-1", { note: "Brief mentions {unclosed brace in text" }),
  );
  assertEquals(isHelperCreationResult(validEntry, "worker-1"), true);

  const wrongIdEntry = JSON.parse(
    makeSwarmCreationResult("worker-1", { conversationId: "worker-other" }),
  );
  assertEquals(isHelperCreationResult(wrongIdEntry, "worker-1"), false);

  const nonAddedStatus = JSON.parse(
    makeSwarmCreationResult("worker-1", { status: "error" }),
  );
  assertEquals(isHelperCreationResult(nonAddedStatus, "worker-1"), false);

  const userSpoof = {
    type: "USER_INPUT",
    source: "USER_EXPLICIT",
    content: JSON.stringify({ status: "added", conversation_id: "worker-1" }),
  };
  assertEquals(isHelperCreationResult(userSpoof, "worker-1"), false);

  const assistantSpoof = {
    type: "GENERIC",
    role: "assistant",
    content: JSON.stringify({ status: "added", conversation_id: "worker-1" }),
  };
  assertEquals(isHelperCreationResult(assistantSpoof, "worker-1"), false);
});

Deno.test("Design table rev 1.16.0 swarm case 1: swarm worker with valid creation message, starter status=added, and Josh USER_INPUT -> allow, rewritten with worker identity flags", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-swarm-case1-" });
  try {
    const starterId = "starter-swarm-1";
    const workerId = "worker-swarm-1";
    const starterLogs = join(tmpDir, starterId, ".system_generated", "logs");
    await Deno.mkdir(starterLogs, { recursive: true });
    await Deno.writeTextFile(
      join(starterLogs, "transcript.jsonl"),
      [
        JSON.stringify(row("agy", "/design-issue web-jam-tools#1683", approval, 0)),
        makeSwarmCreationResult(workerId),
      ].join("\n") + "\n",
    );

    const workerLogs = join(tmpDir, workerId, ".system_generated", "logs");
    const workerMsgs = join(tmpDir, workerId, ".system_generated", "messages");
    await Deno.mkdir(workerLogs, { recursive: true });
    await Deno.mkdir(workerMsgs, { recursive: true });
    const workerTranscript = join(workerLogs, "transcript.jsonl");
    await Deno.writeTextFile(workerTranscript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(workerMsgs, "5003d746.json"),
      makeSwarmCreationMessage(workerId, starterId),
    );
    // Board notification message without sourceMetadata must be safely ignored.
    await Deno.writeTextFile(
      join(workerMsgs, "77b681ba.json"),
      JSON.stringify({
        id: "77b681ba",
        recipient: workerId,
        sender: starterId,
        content: "[swarm] new board message #1",
      }),
    );

    const cmd = "deno task edit-issue --repo WebJamApps/web-jam-tools --issue 1683 --dry-run";
    const payload = {
      toolCall: { name: "run_command", args: { CommandLine: cmd } },
      transcriptPath: workerTranscript,
      conversationId: workerId,
      modelName: "gemini-4-hydrogen-high",
    };

    const res = handlePreToolUse(payload);
    assertEquals(res.decision, "allow");
    assertEquals(
      res.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id '${workerId}' --model-name 'gemini-4-hydrogen-high' --transcript-path '${workerTranscript}' '${cmd}'`,
    );

    // Also verify end-to-end through hooks/agy-skill-run-hook.sh
    const e2e = await runHookScript(payload);
    assertEquals(e2e.code, 0);
    assertEquals(e2e.parsed.decision, "allow");
    assertEquals(
      e2e.parsed.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id '${workerId}' --model-name 'gemini-4-hydrogen-high' --transcript-path '${workerTranscript}' '${cmd}'`,
    );
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table rev 1.16.0 swarm case 2: swarm worker whose starter record holds no matching status=added response -> allow, no rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-swarm-case2-" });
  try {
    const starterId = "starter-swarm-2";
    const workerId = "worker-swarm-2";
    const starterLogs = join(tmpDir, starterId, ".system_generated", "logs");
    await Deno.mkdir(starterLogs, { recursive: true });
    await Deno.writeTextFile(
      join(starterLogs, "transcript.jsonl"),
      [
        JSON.stringify(row("agy", "run tests", approval, 0)),
        makeSwarmCreationResult("different-worker-id"),
      ].join("\n") + "\n",
    );

    const workerLogs = join(tmpDir, workerId, ".system_generated", "logs");
    const workerMsgs = join(tmpDir, workerId, ".system_generated", "messages");
    await Deno.mkdir(workerLogs, { recursive: true });
    await Deno.mkdir(workerMsgs, { recursive: true });
    const workerTranscript = join(workerLogs, "transcript.jsonl");
    await Deno.writeTextFile(workerTranscript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
    await Deno.writeTextFile(
      join(workerMsgs, "msg.json"),
      makeSwarmCreationMessage(workerId, starterId),
    );

    const res = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath: workerTranscript,
      conversationId: workerId,
      modelName: "gemini-4-hydrogen-high",
    });
    assertEquals(res.decision, "allow");
    assertEquals(res.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("Design table rev 1.16.0 swarm case 3: swarm creation message with mismatched recipient or contradictory sender/tool conversationId -> allow, no rewrite", async () => {
  for (
    const badOverride of [
      { recipient: "wrong-recipient" },
      { sender: "other-parent", toolConvId: "starter-swarm-3" },
    ]
  ) {
    const tmpDir = await Deno.makeTempDir({ prefix: "agy-swarm-case3-" });
    try {
      const starterId = "starter-swarm-3";
      const workerId = "worker-swarm-3";
      const starterLogs = join(tmpDir, starterId, ".system_generated", "logs");
      await Deno.mkdir(starterLogs, { recursive: true });
      await Deno.writeTextFile(
        join(starterLogs, "transcript.jsonl"),
        [
          JSON.stringify(row("agy", "run tests", approval, 0)),
          makeSwarmCreationResult(workerId),
        ].join("\n") + "\n",
      );

      const workerLogs = join(tmpDir, workerId, ".system_generated", "logs");
      const workerMsgs = join(tmpDir, workerId, ".system_generated", "messages");
      await Deno.mkdir(workerLogs, { recursive: true });
      await Deno.mkdir(workerMsgs, { recursive: true });
      const workerTranscript = join(workerLogs, "transcript.jsonl");
      await Deno.writeTextFile(workerTranscript, CAPTURED_CHILD_LAUNCH_ENTRY + "\n");
      await Deno.writeTextFile(
        join(workerMsgs, "msg.json"),
        makeSwarmCreationMessage(workerId, starterId, badOverride),
      );

      const res = handlePreToolUse({
        toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
        transcriptPath: workerTranscript,
        conversationId: workerId,
        modelName: "gemini-4-hydrogen-high",
      });
      assertEquals(res.decision, "allow");
      assertEquals(res.overwrite, undefined);
    } finally {
      await Deno.remove(tmpDir, { recursive: true });
    }
  }
});

Deno.test("Design table rev 1.16.0 swarm case 4: swarm worker 3 steps below starter rewrites, 4 steps below starter does not rewrite", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "agy-swarm-case4-" });
  try {
    const convs = ["s0", "s1", "s2", "s3", "s4"];
    for (let i = 0; i < convs.length; i++) {
      const id = convs[i];
      const logsDir = join(tmpDir, id, ".system_generated", "logs");
      await Deno.mkdir(logsDir, { recursive: true });
      let lines = i === 0
        ? JSON.stringify(row("agy", "run tests", approval, 0)) +
          "\n"
        : CAPTURED_CHILD_LAUNCH_ENTRY + "\n";
      if (i < convs.length - 1) {
        lines += makeSwarmCreationResult(convs[i + 1]) + "\n";
      }
      await Deno.writeTextFile(join(logsDir, "transcript.jsonl"), lines);
      if (i > 0) {
        const msgsDir = join(tmpDir, id, ".system_generated", "messages");
        await Deno.mkdir(msgsDir, { recursive: true });
        await Deno.writeTextFile(
          join(msgsDir, "msg.json"),
          makeSwarmCreationMessage(id, convs[i - 1]),
        );
      }
    }

    const s3Transcript = join(tmpDir, "s3", ".system_generated", "logs", "transcript.jsonl");
    const res3 = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath: s3Transcript,
      conversationId: "s3",
      modelName: "gemini-4-hydrogen-high",
    });
    assertEquals(res3.decision, "allow");
    assertEquals(
      res3.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id 's3' --model-name 'gemini-4-hydrogen-high' --transcript-path '${s3Transcript}' 'npm test'`,
    );

    const s4Transcript = join(tmpDir, "s4", ".system_generated", "logs", "transcript.jsonl");
    const res4 = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "npm test" } },
      transcriptPath: s4Transcript,
      conversationId: "s4",
      modelName: "gemini-4-hydrogen-high",
    });
    assertEquals(res4.decision, "allow");
    assertEquals(res4.overwrite, undefined);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("handlePreToolUse passes identity flags matching published private identity records for human and helper conversations", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const humanTranscript = await writeAgyHumanTranscript(fx.root, "conv-human-id");
    assert(
      (await fx.publish({
        conversationId: "conv-human-id",
        modelName: "gemini-4-carbon-high",
        transcriptPath: humanTranscript,
      })).ok,
    );
    const humanRes = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "echo ok" } },
      conversationId: "conv-human-id",
      modelName: "gemini-4-carbon-high",
      transcriptPath: humanTranscript,
    });
    assertEquals(humanRes.decision, "allow");
    assertEquals(
      humanRes.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id 'conv-human-id' --model-name 'gemini-4-carbon-high' --transcript-path '${humanTranscript}' 'echo ok'`,
    );
    const humanVerified = await fx.verify({
      conversationId: "conv-human-id",
      modelName: "gemini-4-carbon-high",
      transcriptPath: humanTranscript,
    });
    assert(humanVerified.ok, humanVerified.ok ? "" : humanVerified.reason);

    const { parentTranscriptPath, helperTranscriptPath } = await writeAgyHelperTranscript(
      fx.root,
      "conv-parent-id",
      "conv-helper-id",
    );
    assert(
      (await fx.publish({
        conversationId: "conv-parent-id",
        modelName: "gemini-4-neon-high",
        transcriptPath: parentTranscriptPath,
      })).ok,
    );
    assert(
      (await fx.publish({
        conversationId: "conv-helper-id",
        modelName: "gemini-4-hydrogen-high",
        transcriptPath: helperTranscriptPath,
      })).ok,
    );

    const helperRes = handlePreToolUse({
      toolCall: { name: "run_command", args: { CommandLine: "echo helper" } },
      conversationId: "conv-helper-id",
      modelName: "gemini-4-hydrogen-high",
      transcriptPath: helperTranscriptPath,
    });
    assertEquals(helperRes.decision, "allow");
    assertEquals(
      helperRes.overwrite?.CommandLine,
      `${INSTALLED_SCRIPT_PATH} --conversation-id 'conv-helper-id' --model-name 'gemini-4-hydrogen-high' --transcript-path '${helperTranscriptPath}' 'echo helper'`,
    );
    const helperVerified = await fx.verify({
      conversationId: "conv-helper-id",
      modelName: "gemini-4-hydrogen-high",
      transcriptPath: helperTranscriptPath,
    });
    assert(helperVerified.ok, helperVerified.ok ? "" : helperVerified.reason);
  });
});

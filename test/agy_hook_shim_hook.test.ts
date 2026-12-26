// agy_hook_shim_hook.test.ts — web-jam-tools#432
//
// Two layers of coverage:
//   1. Pure-logic unit tests against the exported functions in
//      hooks/lib/agy_hook_shim.ts (mapping, matcher matching, payload
//      normalization, output recovery, verdict translation).
//   2. End-to-end tests that actually shell out to hooks/agy-hook-shim.sh
//      (Deno.Command) with a REAL agy PreToolUse/PostToolUse payload shape
//      on stdin — camelCase toolCall.name/args, transcriptPath,
//      conversationId, stepIdx, modelName — wrapping the UNMODIFIED existing
//      hook scripts, and asserting the shim's stdout is agy's own
//      `{"decision":"deny"|"allow","reason":"..."}` veto form. This is the
//      proof the issue's acceptance criteria ask for: a hook that decides to
//      block actually blocks on Antigravity.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { identityDirForRecordPath, verifyAgyIdentity } from "../hooks/lib/agy_identity.ts";
import { buildWorkerEnv } from "../src/coverage-check/run.ts";
import { withAgyIdentityFixture } from "./support/agy_identity_fixture.ts";
import {
  AGY_UNTRANSLATED,
  buildToolInput,
  DEFAULT_RECORD_PATH,
  getRecordPath,
  mapAgyToolName,
  matcherMatches,
  MAX_RECORD_BYTES,
  normalize,
  recordInvocation,
  recoverPostToolOutput,
  redactSensitiveText,
  resolveCwd,
  resolvePostToolStdout,
  RETAINED_RECORD_BYTES,
  runShim as runShimPure,
  selectToolName,
  stepOutputPath,
  toAgyReply,
  translateVerdict,
} from "../hooks/lib/agy_hook_shim.ts";
import { variedFakeBody } from "./support/varied_fake_value.ts";

const SHIM_PATH = new URL("../hooks/agy-hook-shim.sh", import.meta.url).pathname;
const HOOKS_DIR = new URL("../hooks/", import.meta.url).pathname;

interface ShimResult {
  code: number;
  decision: string;
  reason?: string;
  overwriteResult?: string;
  hasDecisionField: boolean;
  parsedKeys: string[];
  stdout: string;
  stderr: string;
}

async function runShim(
  event: "PreToolUse" | "PostToolUse",
  matcher: string,
  targetHookName: string,
  payload: unknown,
  env: Record<string, string> = {},
): Promise<ShimResult> {
  const matcherB64 = btoa(matcher);
  const targetHookPath = `${HOOKS_DIR}${targetHookName}`;
  const inheritedEnv = { ...Deno.env.toObject() };
  for (
    const key of [
      "WJT_SURFACE",
      "AGY_CONVERSATION_ID",
      "AGY_TRANSCRIPT_PATH",
      "AGY_MODEL_NAME",
      "CODEX_THREAD_ID",
      "CODEX_HOME",
      "ISSUE_APPROVAL_TOKEN_PATH",
    ]
  ) {
    delete inheritedEnv[key];
  }
  const cmd = new Deno.Command("bash", {
    args: [SHIM_PATH, event, matcherB64, targetHookPath],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: {
      ...inheritedEnv,
      AGY_HOOK_RECORD_PATH: "off",
      ...env,
    },
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  const stdoutText = new TextDecoder().decode(stdout);
  const stderrText = new TextDecoder().decode(stderr);
  let decision = "";
  let reason: string | undefined;
  let overwriteResult: string | undefined;
  let hasDecisionField = false;
  let parsedKeys: string[] = [];
  try {
    const parsed = JSON.parse(stdoutText.trim());
    parsedKeys = Object.keys(parsed);
    hasDecisionField = Object.prototype.hasOwnProperty.call(parsed, "decision");
    decision = parsed.decision;
    reason = parsed.reason;
    overwriteResult = parsed.overwrite_result;
  } catch {
    // left empty; assertion messages below include raw stdout for debugging
  }
  return {
    code,
    decision,
    reason,
    overwriteResult,
    hasDecisionField,
    parsedKeys,
    stdout: stdoutText,
    stderr: stderrText,
  };
}

function agyRunCommand(command: string, extra: Record<string, unknown> = {}) {
  return {
    toolCall: { name: "run_command", args: { CommandLine: command, Cwd: "/home/joshua" } },
    conversationId: "conv-1",
    stepIdx: 1,
    modelName: "gemini-4-hydrogen-high",
    artifactDirectoryPath: "/tmp/artifacts",
    workspacePaths: ["/home/joshua/WebJamApps/web-jam-tools"],
    ...extra,
  };
}

function agyReplaceFileContent(
  targetFile: string,
  targetContent = "old text",
  replacementContent = "new text",
  extra: Record<string, unknown> = {},
) {
  return {
    toolCall: {
      name: "replace_file_content",
      args: {
        TargetFile: targetFile,
        Instruction: "edit",
        TargetContent: targetContent,
        ReplacementContent: replacementContent,
        StartLine: 1,
        EndLine: 5,
        AllowMultiple: false,
        toolAction: "edit",
        toolSummary: "File edit",
      },
    },
    conversationId: "conv-1",
    stepIdx: 1,
    modelName: "gemini-4-hydrogen-high",
    artifactDirectoryPath: "/tmp/artifacts",
    workspacePaths: ["/home/joshua/WebJamApps/web-jam-tools"],
    ...extra,
  };
}

function agyWriteToFile(
  targetFile: string,
  codeContent = "file content",
  overwrite = true,
  extra: Record<string, unknown> = {},
) {
  return {
    toolCall: {
      name: "write_to_file",
      args: {
        TargetFile: targetFile,
        CodeContent: codeContent,
        Overwrite: overwrite,
        Description: "create file",
        toolAction: "write",
        toolSummary: "File write",
      },
    },
    conversationId: "conv-1",
    stepIdx: 1,
    modelName: "gemini-4-hydrogen-high",
    artifactDirectoryPath: "/tmp/artifacts",
    workspacePaths: ["/home/joshua/WebJamApps/web-jam-tools"],
    ...extra,
  };
}

function agyCallMcpTool(
  serverName: string,
  toolName: string,
  argumentsObj: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return {
    toolCall: {
      name: "call_mcp_tool",
      args: {
        ServerName: serverName,
        ToolName: toolName,
        Arguments: argumentsObj,
        toolAction: "mcp",
        toolSummary: "MCP tool call",
      },
    },
    conversationId: "conv-1",
    stepIdx: 1,
    modelName: "gemini-4-hydrogen-high",
    artifactDirectoryPath: "/tmp/artifacts",
    workspacePaths: ["/home/joshua/WebJamApps/web-jam-tools"],
    ...extra,
  };
}

// --- Unit tests: hooks/lib/agy_hook_shim.ts pure functions ---

Deno.test("known-name design calls preserve arguments and reach their existing matchers", () => {
  const cases: {
    name: string;
    args: Record<string, unknown>;
    tool: string;
    aliases?: Record<string, unknown>;
  }[] = [
    {
      name: "edit_file",
      args: { Path: "/r/a.ts", Target: "x", Replacement: "y", ArtifactMetadata: {} },
      tool: "Edit",
      aliases: { file_path: "/r/a.ts", old_string: "x", new_string: "y", content: "y" },
    },
    {
      name: "write_file",
      args: { Path: "/r/a.ts", Content: "y", Append: true, Overwrite: false, ArtifactMetadata: {} },
      tool: "Write",
      aliases: { file_path: "/r/a.ts", content: "y" },
    },
    {
      name: "replace_file_content",
      args: { TargetFile: "/r/a.ts", TargetContent: "x", ReplacementContent: "y" },
      tool: "Edit",
      aliases: { file_path: "/r/a.ts", old_string: "x", new_string: "y", content: "y" },
    },
    {
      name: "multi_replace_file_content",
      args: { TargetFile: "/r/a.ts", ReplacementChunks: [] },
      tool: "Edit",
      aliases: { file_path: "/r/a.ts" },
    },
    {
      name: "write_to_file",
      args: { TargetFile: "/r/a.ts", CodeContent: "y" },
      tool: "Write",
      aliases: { file_path: "/r/a.ts", content: "y" },
    },
    {
      name: "run_command",
      args: { CommandLine: "/bin/true" },
      tool: "Bash",
      aliases: { command: "/bin/true" },
    },
    { name: "issue_write", args: { method: "create" }, tool: "mcp__github__issue_write" },
    { name: "sub_issue_write", args: { method: "add" }, tool: "mcp__github__sub_issue_write" },
  ];
  for (const { name, args, tool, aliases } of cases) {
    const { toolName, normalized } = normalize({ toolCall: { name, args } }, "PreToolUse");
    assertEquals(toolName, tool, name);
    assertEquals(normalized.tool_name, tool, name);
    assert(matcherMatches(tool, toolName), name);
    for (const [key, value] of Object.entries({ ...args, ...aliases })) {
      assertEquals(normalized.tool_input[key], value, `${name}: ${key}`);
    }
  }
});

Deno.test("current file argument aliases preserve empty text and existing Claude fields", () => {
  const edit = buildToolInput({ Path: "/r/a.ts", Target: "", Replacement: "" });
  assertEquals(edit.file_path, "/r/a.ts");
  assertEquals(edit.old_string, "");
  assertEquals(edit.new_string, "");
  assertEquals(edit.content, "");
  assertEquals(buildToolInput({ Path: "/r/a.ts", Content: "" }).content, "");
  const args = {
    Path: "/r/a.ts",
    Target: "x",
    Replacement: "y",
    Content: "z",
    file_path: "/r/explicit.ts",
    old_string: "old",
    new_string: "new",
    content: "explicit",
  };
  assertEquals(buildToolInput(args), args);
});

Deno.test("mapAgyToolName: maps agy shell, file-edit, and GitHub MCP tools; unknown names pass through", () => {
  assertEquals(mapAgyToolName("run_command"), "Bash");
  assertEquals(mapAgyToolName("replace_file_content"), "Edit");
  assertEquals(mapAgyToolName("multi_replace_file_content"), "Edit");
  assertEquals(mapAgyToolName("write_to_file"), "Write");
  assertEquals(mapAgyToolName("issue_write"), "mcp__github__issue_write");
  assertEquals(mapAgyToolName("sub_issue_write"), "mcp__github__sub_issue_write");
  assertEquals(mapAgyToolName("mcp_github_issue_write"), "mcp__github__issue_write");
  assertEquals(mapAgyToolName("mcp_github_sub_issue_write"), "mcp__github__sub_issue_write");
  assertEquals(
    mapAgyToolName("call_mcp_tool", { ServerName: "github", ToolName: "issue_write" }),
    "mcp__github__issue_write",
  );
  assertEquals(
    mapAgyToolName("call_mcp_tool", { ServerName: "github", ToolName: "sub_issue_write" }),
    "mcp__github__sub_issue_write",
  );
  assertEquals(
    mapAgyToolName("call_mcp_tool", { ServerName: "github", ToolName: "mcp_github_issue_write" }),
    "mcp__github__issue_write",
  );
  assertEquals(
    mapAgyToolName("call_mcp_tool", { ServerName: "github", ToolName: "issue_read" }),
    "call_mcp_tool",
  );
  assertEquals(mapAgyToolName("call_mcp_tool"), "call_mcp_tool");
  assertEquals(mapAgyToolName("send_email"), "send_email");
  assertEquals(mapAgyToolName("unknown_tool"), "unknown_tool");
  assertEquals(mapAgyToolName(""), "");
});

Deno.test("matcherMatches: alternation, regex, and non-match", () => {
  assert(matcherMatches("Bash", "Bash"));
  assert(matcherMatches("Bash|Edit|Write", "Edit"));
  assert(matcherMatches("Bash|Edit|Write", "Write"));
  assert(matcherMatches("mcp__.*__issue_write", "mcp__github__issue_write"));
  assert(matcherMatches("mcp__.*__(issue_write|sub_issue_write)", "mcp__github__sub_issue_write"));
  assert(!matcherMatches("Bash", "Write"));
  assert(!matcherMatches("Edit|Write", "Bash"));
  assert(!matcherMatches("mcp__.*__issue_write", "call_mcp_tool"));
});

Deno.test("matcherMatches: an unparseable matcher never matches (fails closed on enforcement)", () => {
  assert(!matcherMatches("(unbalanced", "Bash"));
});

Deno.test("buildToolInput: CommandLine/Cwd -> command/cwd, originals preserved", () => {
  const out = buildToolInput({ CommandLine: "ls -la", Cwd: "/tmp" });
  assertEquals(out.command, "ls -la");
  assertEquals(out.cwd, "/tmp");
  assertEquals(out.CommandLine, "ls -la");
});

Deno.test("buildToolInput: TargetFile/CodeContent -> file_path/content", () => {
  const out = buildToolInput({ TargetFile: ".env", CodeContent: "SECRET=x" });
  assertEquals(out.file_path, ".env");
  assertEquals(out.content, "SECRET=x");
});

Deno.test("buildToolInput: TargetContent/ReplacementContent -> old_string/new_string and content", () => {
  const out = buildToolInput({
    TargetFile: "foo.ts",
    TargetContent: "old code",
    ReplacementContent: "new code",
  });
  assertEquals(out.file_path, "foo.ts");
  assertEquals(out.old_string, "old code");
  assertEquals(out.new_string, "new code");
  assertEquals(out.content, "new code");
});

Deno.test("buildToolInput: unpacks Arguments object or JSON string from call_mcp_tool", () => {
  const outObj = buildToolInput({
    ServerName: "github",
    ToolName: "issue_write",
    Arguments: {
      method: "create",
      title: "Test Issue",
      owner: "WebJamApps",
      repo: "web-jam-tools",
    },
  });
  assertEquals(outObj.method, "create");
  assertEquals(outObj.title, "Test Issue");
  assertEquals(outObj.owner, "WebJamApps");
  assertEquals(outObj.repo, "web-jam-tools");
  assertEquals(outObj.ServerName, "github");

  const outStr = buildToolInput({
    ServerName: "github",
    ToolName: "issue_write",
    Arguments: JSON.stringify({ method: "create", title: "From String" }),
  });
  assertEquals(outStr.method, "create");
  assertEquals(outStr.title, "From String");
});

Deno.test("buildToolInput: ReplacementContent used when CodeContent absent", () => {
  const out = buildToolInput({ ReplacementContent: "replacement text" });
  assertEquals(out.content, "replacement text");
});

Deno.test("buildToolInput: already-Claude-named fields are never overwritten", () => {
  const out = buildToolInput({ command: "echo hi", CommandLine: "echo bye" });
  assertEquals(out.command, "echo hi");
});

Deno.test("recoverPostToolOutput: extracts the matching stepIdx entry's output field", () => {
  const transcript = [
    JSON.stringify({ stepIdx: 1, output: "unrelated earlier step" }),
    JSON.stringify({ stepIdx: 2, output: "the real output text" }),
    "not json, ignored",
  ].join("\n");
  assertEquals(recoverPostToolOutput(transcript, 2), "the real output text");
});

Deno.test("recoverPostToolOutput: falls back to the whole transcript text when nothing structured matches", () => {
  const transcript = "just some plain text, no JSON lines at all";
  assertEquals(recoverPostToolOutput(transcript, 5), transcript);
});

Deno.test("normalize: PreToolUse builds tool_name/tool_input/transcript_path, no tool_response", () => {
  const { toolName, normalized } = normalize(
    {
      toolCall: { name: "run_command", args: { CommandLine: "ls" } },
      transcriptPath: "/tmp/t.jsonl",
      modelName: "gemini-4-hydrogen-high",
    },
    "PreToolUse",
  );
  assertEquals(toolName, "Bash");
  assertEquals(normalized.tool_name, "Bash");
  assertEquals(normalized.tool_input.command, "ls");
  assertEquals(normalized.transcript_path, "/tmp/t.jsonl");
  assertEquals(normalized.modelName, "gemini-4-hydrogen-high");
  assertEquals(normalized.tool_response, undefined);
});

Deno.test("normalize: translates agy file-edit and MCP payloads into Claude-shaped tool_name and tool_input", () => {
  const editPayload = normalize(
    {
      toolCall: {
        name: "replace_file_content",
        args: { TargetFile: "src/main.ts", TargetContent: "a", ReplacementContent: "b" },
      },
    },
    "PreToolUse",
  );
  assertEquals(editPayload.toolName, "Edit");
  assertEquals(editPayload.normalized.tool_name, "Edit");
  assertEquals(editPayload.normalized.tool_input.file_path, "src/main.ts");
  assertEquals(editPayload.normalized.tool_input.old_string, "a");
  assertEquals(editPayload.normalized.tool_input.new_string, "b");

  const writePayload = normalize(
    {
      toolCall: {
        name: "write_to_file",
        args: { TargetFile: "new.ts", CodeContent: "console.log('hi');" },
      },
    },
    "PreToolUse",
  );
  assertEquals(writePayload.toolName, "Write");
  assertEquals(writePayload.normalized.tool_name, "Write");
  assertEquals(writePayload.normalized.tool_input.file_path, "new.ts");
  assertEquals(writePayload.normalized.tool_input.content, "console.log('hi');");

  const mcpPayload = normalize(
    {
      toolCall: {
        name: "call_mcp_tool",
        args: {
          ServerName: "github",
          ToolName: "issue_write",
          Arguments: { method: "create", title: "New Bug", labels: ["Bug", "Sol"] },
        },
      },
    },
    "PreToolUse",
  );
  assertEquals(mcpPayload.toolName, "mcp__github__issue_write");
  assertEquals(mcpPayload.normalized.tool_name, "mcp__github__issue_write");
  assertEquals(mcpPayload.normalized.tool_input.method, "create");
  assertEquals(mcpPayload.normalized.tool_input.title, "New Bug");
});

Deno.test("normalize: PostToolUse attaches tool_response.stdout from the recovered transcript text", () => {
  const { normalized } = normalize(
    { toolCall: { name: "run_command", args: {} }, stepIdx: 9 },
    "PostToolUse",
    JSON.stringify({ stepIdx: 9, output: "captured output" }),
  );
  assertEquals(normalized.tool_response?.stdout, "captured output");
});

Deno.test("resolveCwd: selects explicit payload.cwd, toolInput.cwd, or args.Cwd", () => {
  assertEquals(
    resolveCwd({ cwd: "/workspace/explicit" }, {}),
    "/workspace/explicit",
  );
  assertEquals(
    resolveCwd({}, { cwd: "/workspace/input" }),
    "/workspace/input",
  );
  assertEquals(
    resolveCwd({ toolCall: { name: "run_command", args: { Cwd: "/workspace/args" } } }, {}),
    "/workspace/args",
  );
});

Deno.test("resolveCwd: single workspace path is resolved authoritative cwd", () => {
  assertEquals(
    resolveCwd({ workspacePaths: ["/workspace/single"] }, {}),
    "/workspace/single",
  );
});

Deno.test("resolveCwd: multiple workspace paths match targetFile or fall back to primary", () => {
  const ws = ["/workspace/repo-a", "/workspace/repo-b", "/workspace/repo-b/nested"];
  // Matches repo-b
  assertEquals(
    resolveCwd(
      { workspacePaths: ws },
      { file_path: "/workspace/repo-b/src/file.ts" },
    ),
    "/workspace/repo-b",
  );
  // Matches nested (longest match)
  assertEquals(
    resolveCwd(
      { workspacePaths: ws },
      { file_path: "/workspace/repo-b/nested/src/file.ts" },
    ),
    "/workspace/repo-b/nested",
  );
  // Unmatched target falls back to primary (first) root
  assertEquals(
    resolveCwd(
      { workspacePaths: ws },
      { file_path: "/outside/file.ts" },
    ),
    "/workspace/repo-a",
  );
});

Deno.test("resolveCwd: ignores non-absolute paths and returns undefined when absent", () => {
  assertEquals(
    resolveCwd({ workspacePaths: ["relative/path", "another/relative"] }, {}),
    undefined,
  );
  assertEquals(
    resolveCwd({}, {}),
    undefined,
  );
});

Deno.test("normalize: populates top-level cwd and backfills tool_input.cwd", () => {
  const { normalized } = normalize(
    {
      toolCall: { name: "write_to_file", args: { TargetFile: "/workspace/repo/new.txt" } },
      workspacePaths: ["/workspace/repo"],
    },
    "PreToolUse",
  );
  assertEquals(normalized.cwd, "/workspace/repo");
  assertEquals(normalized.tool_input.cwd, "/workspace/repo");
});

Deno.test("translateVerdict: exit 0, no output -> allow", () => {
  assertEquals(translateVerdict(0, "", ""), { decision: "allow" });
});

Deno.test("translateVerdict: allow notices use only agy's supported decision and reason fields", () => {
  const note = "the working directory could not be determined; proceeding";
  const stdout = JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: note },
  });
  const reply = toAgyReply("PreToolUse", translateVerdict(0, stdout, ""));
  assertEquals(reply, { decision: "allow", reason: note });
  assertEquals(Object.keys(reply).sort(), ["decision", "reason"]);
});

Deno.test("translateVerdict: exit 0 with hookSpecificOutput deny JSON -> deny with reason", () => {
  const stdout = JSON.stringify({
    hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "nope" },
  });
  assertEquals(translateVerdict(0, stdout, ""), { decision: "deny", reason: "nope" });
});

Deno.test("translateVerdict: exit 0 with hookSpecificOutput ask JSON -> ask", () => {
  const stdout = JSON.stringify({
    hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "confirm?" },
  });
  assertEquals(translateVerdict(0, stdout, ""), { decision: "ask", reason: "confirm?" });
});

Deno.test("translateVerdict: exit 2 -> deny with stderr as reason", () => {
  assertEquals(translateVerdict(2, "", "BLOCKED: bad thing\n"), {
    decision: "deny",
    reason: "BLOCKED: bad thing",
  });
});

Deno.test("translateVerdict: unexpected nonzero exit fails CLOSED (deny)", () => {
  const v = translateVerdict(1, "", "");
  assertEquals(v.decision, "deny");
});

// --- toAgyReply: agy's actual per-event reply contract (web-jam-tools#1038) ---
// PostToolHookResult has no `decision` field on agy's own proto (decoded
// from the shipped binary — only PreToolHookResult/StopHookResult carry
// one), so a PostToolUse reply must never contain "decision" at all.

Deno.test("toAgyReply: PreToolUse passes the verdict through unchanged (allow)", () => {
  const verdict = { decision: "allow" as const };
  assertEquals(toAgyReply("PreToolUse", verdict), verdict);
});

Deno.test("toAgyReply: PreToolUse passes the verdict through unchanged (deny + reason)", () => {
  const verdict = { decision: "deny" as const, reason: "nope" };
  assertEquals(toAgyReply("PreToolUse", verdict), verdict);
});

Deno.test("toAgyReply: PostToolUse allow becomes the empty object, no decision field", () => {
  const reply = toAgyReply("PostToolUse", { decision: "allow" });
  assertEquals(reply, {});
  assert(!Object.prototype.hasOwnProperty.call(reply, "decision"));
});

Deno.test("toAgyReply: PostToolUse deny becomes overwrite_result, no decision field", () => {
  const reply = toAgyReply("PostToolUse", { decision: "deny", reason: "credential detected" }) as {
    overwrite_result?: string;
  };
  assert(!Object.prototype.hasOwnProperty.call(reply, "decision"));
  assert(reply.overwrite_result !== undefined);
  assert(reply.overwrite_result!.includes("credential detected"));
});

Deno.test("toAgyReply: PostToolUse ask also becomes overwrite_result (no post-hoc ask on agy)", () => {
  const reply = toAgyReply("PostToolUse", { decision: "ask", reason: "confirm?" }) as {
    overwrite_result?: string;
  };
  assert(!Object.prototype.hasOwnProperty.call(reply, "decision"));
  assert(reply.overwrite_result !== undefined);
});

// --- End-to-end: real agy payload shape, through the shim, wrapping the
// UNMODIFIED underlying hooks (none of the twelve hooks under hooks/ are
// edited to achieve this) ---

Deno.test("a hook that decides to block actually blocks on Antigravity (block-secret-dumps.sh)", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash",
    "block-secret-dumps.sh",
    agyRunCommand("rclone config show gdrive"),
  );
  assertEquals(res.code, 0, res.stderr);
  assertEquals(res.decision, "deny", res.stdout);
  assert(res.reason && res.reason.length > 0, "expected a non-empty reason");
});

Deno.test("block-dangerous-git-deploy.sh denies a protected-branch push on an agy payload", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash",
    "block-dangerous-git-deploy.sh",
    agyRunCommand("git push origin main"),
  );
  assertEquals(res.decision, "deny", res.stdout);
});

Deno.test("block-irreversible-operations.sh denies an irreversible operation on an agy payload", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash",
    "block-irreversible-operations.sh",
    agyRunCommand("gh repo delete owner/repo"),
  );
  assertEquals(res.decision, "deny", res.stdout);
});

// web-jam-tools#716: the same false-positive fix must be exercised through
// the agy shim, not just Claude Code's own hook wrapper — no separate
// agy-only matching logic exists, so a quoted mention must NOT deny here
// either.
Deno.test(
  "web-jam-tools#716: block-irreversible-operations.sh allows a quoted mention of 'gh repo delete' on an agy payload",
  async () => {
    const res = await runShim(
      "PreToolUse",
      "Bash",
      "block-irreversible-operations.sh",
      agyRunCommand(`gh issue list --repo owner/repo --search "gh repo delete false positive"`),
    );
    assertEquals(res.decision, "allow", res.stdout);
  },
);

Deno.test("block-human-only-credentials.sh denies a human-only credential export on an agy payload", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash|Edit|Write",
    "block-human-only-credentials.sh",
    agyRunCommand("echo webjam.claude@gmail.com >> ~/.bashrc"),
  );
  assertEquals(res.decision, "deny", res.stdout);
});

Deno.test("a benign, unmatched command is allowed", async () => {
  const res = await runShim("PreToolUse", "Bash", "block-secret-dumps.sh", agyRunCommand("ls -la"));
  assertEquals(res.decision, "allow", res.stdout);
});

// --- Matcher semantics hold on agy (agy itself ignores the field) ---

Deno.test("matcher semantics: a hook registered for Edit|Write does not fire on a mapped Bash call", async () => {
  const res = await runShim(
    "PreToolUse",
    "Edit|Write",
    "block-secret-dumps.sh",
    agyRunCommand("rclone config show gdrive"),
  );
  assertEquals(res.decision, "allow", res.stdout);
});

Deno.test("matcher semantics: an unmapped/unknown agy tool name doesn't match a Bash-only matcher", async () => {
  const res = await runShim("PreToolUse", "Bash", "block-secret-dumps.sh", {
    toolCall: { name: "some_other_tool", args: { CommandLine: "rclone config show gdrive" } },
  });
  assertEquals(res.decision, "allow", res.stdout);
});

async function withRepoOnBranch(
  branch: string,
  fn: (repoDir: string, filePath: string, homeDir: string) => Promise<void>,
): Promise<void> {
  const homeDir = await Deno.makeTempDir({ prefix: "shim-git-test-" });
  const dir = `${homeDir}/repository`;
  try {
    await Deno.mkdir(dir);
    const run = async (cmd: string, args: string[]) => {
      const command = new Deno.Command(cmd, { args, stdout: "piped", stderr: "piped" });
      const { code, stderr } = await command.output();
      assertEquals(code, 0, new TextDecoder().decode(stderr));
    };
    await run("git", ["-C", dir, "init", "-q", "-b", branch]);
    await run("git", ["-C", dir, "config", "user.email", "test@example.invalid"]);
    await run("git", ["-C", dir, "config", "user.name", "Test"]);
    const filePath = `${dir}/some-file.ts`;
    await Deno.writeTextFile(filePath, "// placeholder\n");
    await run("git", ["-C", dir, "add", "-A"]);
    await run("git", ["-C", dir, "commit", "-q", "-m", "init"]);
    await fn(dir, filePath, homeDir);
  } finally {
    await Deno.remove(homeDir, { recursive: true });
  }
}

const FILE_GUARDS = [
  "block-human-only-credentials.sh",
  "feature-branch-guard.sh",
  "block-out-of-tree-write.sh",
  "opus-delegation-gate.sh",
  "block-production-media-change.sh",
];

Deno.test("normal agy work: every design case runs through every file guard without asking", async (t) => {
  for (const branch of ["feature/test", "dev"]) {
    await withRepoOnBranch(branch, async (repoDir, filePath, homeDir) => {
      // Deliberately outside /tmp and the existing document allowances. These paths are only
      // replayed as hook input; the tests never execute the proposed writes.
      const artifacts = `/agy-test-artifacts/${homeDir.split("/").pop()}`;
      const cases = branch === "dev"
        ? [
          {
            label: "edit on dev from home",
            name: "edit_file",
            target: filePath,
            workspace: homeDir,
          },
          {
            label: "write on dev from repo",
            name: "write_file",
            target: filePath,
            workspace: repoDir,
          },
        ]
        : [
          {
            label: "edit on feature from home",
            name: "edit_file",
            target: filePath,
            workspace: homeDir,
          },
          {
            label: "write on feature from repo",
            name: "write_file",
            target: filePath,
            workspace: repoDir,
          },
          {
            label: "create in new folder from home",
            name: "write_file",
            target: `${repoDir}/new/folder/file.ts`,
            workspace: homeDir,
          },
          {
            label: "artifact write from home",
            name: "write_file",
            target: `${artifacts}/task.md`,
            workspace: homeDir,
          },
          {
            label: "artifact write from repo",
            name: "write_file",
            target: `${artifacts}/plan.md`,
            workspace: repoDir,
          },
          {
            label: "tmp write from repo",
            name: "write_file",
            target: `${homeDir}/scratch.md`,
            workspace: repoDir,
          },
        ];
      for (const item of cases) {
        await t.step(item.label, async () => {
          for (const guard of FILE_GUARDS) {
            const args = item.name === "edit_file"
              ? { Path: item.target, Target: "before", Replacement: "after" }
              : { Path: item.target, Content: "after" };
            const res = await runShim("PreToolUse", "Edit|Write|NotebookEdit", guard, {
              toolCall: { name: item.name, args },
              modelName: "gemini-4-hydrogen-high",
              workspacePaths: [item.workspace],
              artifactDirectoryPath: artifacts,
            }, { HOME: homeDir });
            const refused = branch === "dev" && guard === "feature-branch-guard.sh";
            assertEquals(res.code, 0, `${guard}: ${res.stderr}`);
            assertEquals(res.decision, refused ? "deny" : "allow", `${guard}: ${res.stdout}`);
            if (refused) {
              assert(res.reason?.includes("protected branch 'dev'"), res.stdout);
              assert(res.reason?.includes("Create a feature branch"), res.stdout);
            }
          }
        });
      }
    });
  }
});

Deno.test("artifact allowance is bounded to its absolute directory and absent on other surfaces", async () => {
  await withRepoOnBranch("feature/test", async (repoDir, _filePath, homeDir) => {
    const artifacts = `/agy-test-artifacts/${homeDir.split("/").pop()}`;
    const cases: { target: string; artifact?: unknown; decision: string }[] = [
      { target: `${artifacts}/nested/task.md`, artifact: artifacts, decision: "allow" },
      { target: `${artifacts}/task.md`, artifact: artifacts + "/", decision: "allow" },
      { target: `${artifacts}-sibling/task.md`, artifact: artifacts, decision: "deny" },
      { target: `${artifacts}/../outside.md`, artifact: artifacts, decision: "deny" },
      { target: `${artifacts}/task.md`, decision: "deny" },
      { target: `${artifacts}/task.md`, artifact: "", decision: "deny" },
      { target: `${artifacts}/task.md`, artifact: "relative/artifacts", decision: "deny" },
      { target: `${artifacts}/task.md`, artifact: 123, decision: "deny" },
    ];
    for (const item of cases) {
      const res = await runShim(
        "PreToolUse",
        "Edit|Write|NotebookEdit",
        "block-out-of-tree-write.sh",
        {
          toolCall: { name: "write_file", args: { Path: item.target, Content: "plan" } },
          workspacePaths: [repoDir],
          artifactDirectoryPath: item.artifact,
        },
        { HOME: homeDir },
      );
      assertEquals(res.code, 0, res.stderr);
      assertEquals(res.decision, item.decision, res.stdout);
      if (item.decision === "deny") {
        assert(res.reason?.includes("out-of-tree write guard"), res.stdout);
      }
    }
  });
});

// --- Row 10 Replay: agy file-edit tools reach Edit|Write-registered guards (web-jam-tools#1057) ---

Deno.test("replaying replace_file_content on protected branch denies under feature-branch-guard.sh", async () => {
  await withRepoOnBranch("dev", async (_dir, filePath) => {
    const res = await runShim(
      "PreToolUse",
      "Edit|Write",
      "feature-branch-guard.sh",
      agyReplaceFileContent(filePath),
    );
    assertEquals(res.code, 0);
    assertEquals(res.decision, "deny", res.stdout);
    assert(
      res.reason?.includes("protected branch 'dev'"),
      `expected protected branch reason, got: ${res.reason}`,
    );
  });
});

Deno.test("replaying write_to_file on protected branch denies under feature-branch-guard.sh", async () => {
  await withRepoOnBranch("dev", async (_dir, filePath) => {
    const newFile = `${filePath}.new.txt`;
    const res = await runShim(
      "PreToolUse",
      "Edit|Write",
      "feature-branch-guard.sh",
      agyWriteToFile(newFile),
    );
    assertEquals(res.code, 0);
    assertEquals(res.decision, "deny", res.stdout);
    assert(
      res.reason?.includes("protected branch 'dev'"),
      `expected protected branch reason, got: ${res.reason}`,
    );
  });
});

Deno.test("replaying replace_file_content targeting path outside workspace denies under block-out-of-tree-write.sh", async () => {
  await withRepoOnBranch("feature/test", async (dir) => {
    // Target is an out-of-workspace path outside /tmp (e.g. /home/joshua/outside-workspace.ts)
    // while workspacePaths points to the test git repo.
    const outOfWorkspaceTarget = "/home/joshua/outside-workspace.ts";
    const res = await runShim(
      "PreToolUse",
      "Edit|Write|NotebookEdit",
      "block-out-of-tree-write.sh",
      agyReplaceFileContent(outOfWorkspaceTarget, "old text", "new text", {
        workspacePaths: [dir],
      }),
    );
    assertEquals(res.code, 0);
    assertEquals(res.decision, "deny", res.stdout);
    assert(
      res.reason?.includes("out-of-tree write guard"),
      `expected out-of-tree write guard reason, got: ${res.reason}`,
    );
  });
});

Deno.test("replaying replace_file_content outside git repo allows under feature-branch-guard.sh", async () => {
  const tmpDir = await Deno.makeTempDir({ prefix: "non-git-" });
  try {
    const nonRepoFile = `${tmpDir}/non-git-scratch.txt`;
    await Deno.writeTextFile(nonRepoFile, "hello\n");
    const res = await runShim(
      "PreToolUse",
      "Edit|Write",
      "feature-branch-guard.sh",
      agyReplaceFileContent(nonRepoFile),
    );
    assertEquals(res.code, 0);
    assertEquals(res.decision, "allow", res.stdout);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

// --- Row 10 Replay: agy GitHub MCP issue-write / sub_issue_write reach guards (web-jam-tools#1057) ---

Deno.test("replaying call_mcp_tool issue_write lacking model label denies under require-model-label-on-issue-create.sh", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash|mcp__.*__issue_write",
    "require-model-label-on-issue-create.sh",
    agyCallMcpTool("github", "issue_write", {
      method: "create",
      owner: "WebJamApps",
      repo: "web-jam-tools",
      type: "Task",
      title: "Task with no model label",
      labels: [],
      body: "## What this builds\nTask",
    }),
  );
  assertEquals(res.code, 0);
  assertEquals(res.decision, "deny", res.stdout);
  assert(
    res.reason?.includes("model-label guard") || res.reason?.includes("model label"),
    `expected model-label deny reason, got: ${res.reason}`,
  );
});

Deno.test("replaying direct issue_write lacking model label denies under require-model-label-on-issue-create.sh", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash|mcp__.*__issue_write",
    "require-model-label-on-issue-create.sh",
    {
      toolCall: {
        name: "issue_write",
        args: {
          method: "create",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          type: "Task",
          title: "Direct write no model label",
          labels: [],
          body: "## What this builds\nTask",
        },
      },
    },
  );
  assertEquals(res.code, 0);
  assertEquals(res.decision, "deny", res.stdout);
  assert(
    res.reason?.includes("model-label guard") || res.reason?.includes("model label"),
    `expected model-label deny reason, got: ${res.reason}`,
  );
});

async function withIsolatedAgyBrain(
  conversationId: string,
  fn: (home: string, transcriptPath: string) => Promise<void>,
): Promise<void> {
  const home = await Deno.makeTempDir();
  const logsDir = `${home}/.gemini/antigravity-cli/brain/${conversationId}/.system_generated/logs`;
  const transcriptPath = `${logsDir}/transcript.jsonl`;
  await Deno.mkdir(logsDir, { recursive: true });
  await Deno.writeTextFile(transcriptPath, "");
  try {
    await fn(home, transcriptPath);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

Deno.test("replaying call_mcp_tool issue_write lacking approval token denies under require-approval-token-on-issue-write.sh", async () => {
  await withIsolatedAgyBrain("conv-1", async (home, transcriptPath) => {
    const res = await runShim(
      "PreToolUse",
      "Bash|mcp__.*__(issue_write|sub_issue_write)",
      "require-approval-token-on-issue-write.sh",
      agyCallMcpTool(
        "github",
        "issue_write",
        {
          method: "create",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          title: "Unapproved issue title",
          type: "Task",
          labels: ["Flash"],
        },
        { transcriptPath },
      ),
      { HOME: home },
    );
    assertEquals(res.code, 0);
    assertEquals(res.decision, "deny", res.stdout);
    assert(
      res.reason?.includes("plan") || res.reason?.includes("approval") ||
        res.reason?.includes("token"),
      `expected approval-token deny reason, got: ${res.reason}`,
    );
  });
});

Deno.test("replaying direct issue_write lacking approval token denies under require-approval-token-on-issue-write.sh", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash|mcp__.*__(issue_write|sub_issue_write)",
    "require-approval-token-on-issue-write.sh",
    {
      toolCall: {
        name: "issue_write",
        args: {
          method: "create",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          title: "Direct unapproved title",
          type: "Task",
          labels: ["Flash"],
        },
      },
    },
  );
  assertEquals(res.code, 0);
  assertEquals(res.decision, "deny", res.stdout);
});

Deno.test("replaying call_mcp_tool sub_issue_write lacking approval token denies under require-approval-token-on-issue-write.sh", async () => {
  await withIsolatedAgyBrain("conv-1", async (home, transcriptPath) => {
    const res = await runShim(
      "PreToolUse",
      "Bash|mcp__.*__(issue_write|sub_issue_write)",
      "require-approval-token-on-issue-write.sh",
      agyCallMcpTool(
        "github",
        "sub_issue_write",
        {
          method: "add",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          issue_number: 1055,
          sub_issue_id: 1057,
        },
        { transcriptPath },
      ),
      { HOME: home },
    );
    assertEquals(res.code, 0);
    assertEquals(res.decision, "deny", res.stdout);
    assert(
      res.reason?.includes("plan") || res.reason?.includes("approval") ||
        res.reason?.includes("token"),
      `expected approval-token deny reason, got: ${res.reason}`,
    );
  });
});

Deno.test("replaying direct sub_issue_write lacking approval token denies under require-approval-token-on-issue-write.sh", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash|mcp__.*__(issue_write|sub_issue_write)",
    "require-approval-token-on-issue-write.sh",
    {
      toolCall: {
        name: "sub_issue_write",
        args: {
          method: "add",
          owner: "WebJamApps",
          repo: "web-jam-tools",
          issue_number: 1055,
          sub_issue_id: 1057,
        },
      },
    },
  );
  assertEquals(res.code, 0);
  assertEquals(res.decision, "deny", res.stdout);
});

// --- Unmapped tools pass through and proceed ---

Deno.test("replaying call_mcp_tool issue_read allows without firing write guards", async () => {
  const res = await runShim(
    "PreToolUse",
    "Bash|mcp__.*__issue_write",
    "require-model-label-on-issue-create.sh",
    agyCallMcpTool("github", "issue_read", {
      method: "get",
      owner: "WebJamApps",
      repo: "web-jam-tools",
      issue_number: 1055,
    }),
  );
  assertEquals(res.code, 0);
  assertEquals(res.decision, "allow", res.stdout);
});

Deno.test("unmapped agy tool name allows under Edit|Write matcher", async () => {
  const res = await runShim(
    "PreToolUse",
    "Edit|Write",
    "feature-branch-guard.sh",
    {
      toolCall: {
        name: "custom_unmapped_action",
        args: { TargetFile: "/home/joshua/WebJamApps/web-jam-tools/CLAUDE.md" },
      },
    },
  );
  assertEquals(res.code, 0);
  assertEquals(res.decision, "allow", res.stdout);
});

// --- PostToolUse: scan-output-for-secrets.sh recovers output from transcriptPath ---

Deno.test("scan-output-for-secrets.sh detects a canary credential recovered from transcriptPath", async () => {
  // Varied, not repeated — the credential detector's synthetic-value
  // heuristic would otherwise auto-suppress an 8+ run of the same character.
  const fakeGoogleKey = "AIza" + variedFakeBody(35, 50);
  const transcriptPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify({ stepIdx: 4, output: `some output containing "${fakeGoogleKey}"` }) + "\n",
    );
    const res = await runShim("PostToolUse", "Bash", "scan-output-for-secrets.sh", {
      toolCall: { name: "run_command", args: { CommandLine: "cat somefile" } },
      transcriptPath,
      stepIdx: 4,
    });
    // PostToolUse never carries a `decision` field (web-jam-tools#1038) —
    // agy's PostToolHookResult proto has no such field; only
    // `overwrite_result` exists. A detected credential is translated into
    // overwrite_result so the model never sees the raw output.
    assert(!res.hasDecisionField, `unexpected "decision" field in ${res.stdout}`);
    assert(res.overwriteResult !== undefined, res.stdout);
    assertEquals(res.parsedKeys, ["overwrite_result"], res.stdout);
  } finally {
    await Deno.remove(transcriptPath);
  }
});

Deno.test("scan-output-for-secrets.sh allows output with no credential shape", async () => {
  const transcriptPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify({ stepIdx: 1, output: "totally ordinary output" }) + "\n",
    );
    const res = await runShim("PostToolUse", "Bash", "scan-output-for-secrets.sh", {
      toolCall: { name: "run_command", args: { CommandLine: "cat somefile" } },
      transcriptPath,
      stepIdx: 1,
    });
    // PostToolUse allow is the empty object — no `decision` field at all
    // (web-jam-tools#1038; printing `{"decision":"allow"}` here is exactly
    // what made agy replace every allowed tool's real output with an
    // unmarshal error).
    assert(!res.hasDecisionField, `unexpected "decision" field in ${res.stdout}`);
    assertEquals(res.stdout.trim(), "{}", res.stdout);
  } finally {
    await Deno.remove(transcriptPath);
  }
});

// --- Malformed input fails safe ---

Deno.test("unparseable stdin JSON is allowed (nothing to match or normalize)", async () => {
  const matcherB64 = btoa("Bash");
  const cmd = new Deno.Command("bash", {
    args: [SHIM_PATH, "PreToolUse", matcherB64, `${HOOKS_DIR}block-secret-dumps.sh`],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: {
      ...Deno.env.toObject(),
      AGY_HOOK_RECORD_PATH: "off",
    },
  });
  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode("not json at all"));
  await writer.close();
  const { code, stdout } = await child.output();
  assertEquals(code, 0);
  assertEquals(JSON.parse(new TextDecoder().decode(stdout).trim()), { decision: "allow" });
});

// --- Invocation recording (web-jam-tools#816) ---

Deno.test("DEFAULT_RECORD_PATH and getRecordPath: default path, AGY_HOOK_RECORD_PATH override, and disable values", () => {
  assertEquals(DEFAULT_RECORD_PATH, "/tmp/agy-hook-invocations.jsonl");

  const original = Deno.env.get("AGY_HOOK_RECORD_PATH");
  try {
    Deno.env.delete("AGY_HOOK_RECORD_PATH");
    assertEquals(getRecordPath(), "/tmp/agy-hook-invocations.jsonl");

    Deno.env.set("AGY_HOOK_RECORD_PATH", "/tmp/custom-record-path.jsonl");
    assertEquals(getRecordPath(), "/tmp/custom-record-path.jsonl");

    for (const offVal of ["off", "false", "0", "none", ""]) {
      Deno.env.set("AGY_HOOK_RECORD_PATH", offVal);
      assertEquals(getRecordPath(), undefined);
    }
  } finally {
    if (original !== undefined) {
      Deno.env.set("AGY_HOOK_RECORD_PATH", original);
    } else {
      Deno.env.delete("AGY_HOOK_RECORD_PATH");
    }
  }
});

Deno.test("redactSensitiveText and recordInvocation: redacts live credential literals", async () => {
  const secretKey = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const lineWithSecret = `run_command export GITHUB_TOKEN=${secretKey}`;
  const redacted = redactSensitiveText(lineWithSecret);
  assert(!redacted.includes(secretKey));
  assert(redacted.includes("[REDACTED_CREDENTIAL]"));

  const tempPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    await recordInvocation({ command: lineWithSecret }, tempPath);
    const content = await Deno.readTextFile(tempPath);
    assert(!content.includes(secretKey));
    assert(content.includes("[REDACTED_CREDENTIAL]"));
  } finally {
    await Deno.remove(tempPath);
  }
});

Deno.test("recordInvocation: skips writing when disabled via AGY_HOOK_RECORD_PATH=off", async () => {
  const original = Deno.env.get("AGY_HOOK_RECORD_PATH");
  try {
    Deno.env.set("AGY_HOOK_RECORD_PATH", "off");
    // When disabled, recordInvocation with default path is a no-op and does not write
    await recordInvocation({ event: "PreToolUse" });
    assertEquals(getRecordPath(), undefined);
  } finally {
    if (original !== undefined) {
      Deno.env.set("AGY_HOOK_RECORD_PATH", original);
    } else {
      Deno.env.delete("AGY_HOOK_RECORD_PATH");
    }
  }
});

Deno.test("recordInvocation: bounds file size by rotating older entries on overflow", async () => {
  const tempPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    // Write data exceeding MAX_RECORD_BYTES
    const largeLine = "A".repeat(1024) + "\n";
    const repeatCount = Math.floor(MAX_RECORD_BYTES / 1024) + 10;
    await Deno.writeTextFile(tempPath, largeLine.repeat(repeatCount));

    const preStat = await Deno.stat(tempPath);
    assert(preStat.size > MAX_RECORD_BYTES);

    // Recording next line should trigger rotation
    await recordInvocation({ event: "PreToolUse", step: 999 }, tempPath);

    const postStat = await Deno.stat(tempPath);
    assert(postStat.size <= RETAINED_RECORD_BYTES + 2048);

    const content = await Deno.readTextFile(tempPath);
    assert(content.includes('"step":999'));
  } finally {
    await Deno.remove(tempPath);
  }
});

Deno.test("recordInvocation: appends multiple JSON lines to recordPath", async () => {
  const tempPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    await recordInvocation({ event: "PreToolUse", step: 1 }, tempPath);
    await recordInvocation({ event: "PostToolUse", step: 2 }, tempPath);

    const content = await Deno.readTextFile(tempPath);
    const lines = content.trim().split("\n").map((l) => JSON.parse(l));
    assertEquals(lines.length, 2);
    assertEquals(lines[0], { event: "PreToolUse", step: 1 });
    assertEquals(lines[1], { event: "PostToolUse", step: 2 });
  } finally {
    await Deno.remove(tempPath);
  }
});

Deno.test("recordInvocation: fails safe on unwritable path without throwing", async () => {
  // A path that cannot be written to (e.g. directory as file or non-existent nested dir with no permission)
  const invalidPath = "/proc/invalid-file-path-cannot-write-here.jsonl";
  // Must not throw
  await recordInvocation({ test: "data" }, invalidPath);
});

Deno.test("runShim: records full invocation field set to recordPath without changing verdicts", async () => {
  const tempPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    const rawInput = JSON.stringify({
      toolCall: { name: "run_command", args: { CommandLine: "ls", Cwd: "/tmp" } },
      transcriptPath: "/tmp/fake-transcript.jsonl",
      conversationId: "conv-xyz-123",
      stepIdx: 7,
      artifactDirectoryPath: "/tmp/artifacts-dir",
      workspacePaths: ["/home/joshua/WebJamApps/web-jam-tools"],
      modelName: "gemini-4-hydrogen-high",
      error: null,
    });

    const verdict = await runShimPure(
      "PreToolUse",
      "Bash",
      `${HOOKS_DIR}block-secret-dumps.sh`,
      rawInput,
      tempPath,
    );
    assertEquals(verdict.decision, "allow");

    const content = await Deno.readTextFile(tempPath);
    const lines = content.trim().split("\n").map((l) => JSON.parse(l));
    assertEquals(lines.length, 1);
    const record = lines[0];

    assertEquals(record.event, "PreToolUse");
    assertEquals(record.matcher, "Bash");
    assertEquals(record.targetHookPath, `${HOOKS_DIR}block-secret-dumps.sh`);
    assertEquals(record.conversationId, "conv-xyz-123");
    assertEquals(record.stepIdx, 7);
    assertEquals(record.artifactDirectoryPath, "/tmp/artifacts-dir");
    assertEquals(record.workspacePaths, ["/home/joshua/WebJamApps/web-jam-tools"]);
    assertEquals(record.modelName, "gemini-4-hydrogen-high");
    assertEquals(record.error, null);
    assertEquals(record.toolCall, {
      name: "run_command",
      args: { CommandLine: "ls", Cwd: "/tmp" },
    });
    assertEquals(record.transcriptPath, "/tmp/fake-transcript.jsonl");
    assert(typeof record.timestamp === "string" && record.timestamp.length > 0);
  } finally {
    await Deno.remove(tempPath);
  }
});

Deno.test("runShim: synthetic subagent-shaped payload captures all fields and preserves verdicts", async () => {
  const tempPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    // Synthetic subagent invocation payload carrying subagent identifiers
    const subagentPayload = {
      toolCall: {
        name: "run_command",
        args: { CommandLine: "rclone config show gdrive", Cwd: "/tmp" },
      },
      transcriptPath: "/tmp/subagent-transcript.jsonl",
      conversationId: "subagent-conv-456",
      stepIdx: 3,
      artifactDirectoryPath: "/tmp/artifacts-subagent",
      workspacePaths: ["/home/joshua/WebJamApps/web-jam-tools"],
      modelName: "gemini-4-hydrogen-high",
      subagentType: "research",
      parentConversationId: "main-conv-001",
      error: undefined,
    };

    const verdict = await runShimPure(
      "PreToolUse",
      "Bash",
      `${HOOKS_DIR}block-secret-dumps.sh`,
      JSON.stringify(subagentPayload),
      tempPath,
    );
    // Should still deny because command is dangerous
    assertEquals(verdict.decision, "deny");

    const content = await Deno.readTextFile(tempPath);
    const lines = content.trim().split("\n").map((l) => JSON.parse(l));
    assertEquals(lines.length, 1);
    const record = lines[0];

    assertEquals(record.conversationId, "subagent-conv-456");
    assertEquals(record.parentConversationId, "main-conv-001");
    assertEquals(record.subagentType, "research");
    assertEquals(record.modelName, "gemini-4-hydrogen-high");
    assertEquals(record.stepIdx, 3);
  } finally {
    await Deno.remove(tempPath);
  }
});

Deno.test("end-to-end: agy-hook-shim.sh records invocation payload to AGY_HOOK_RECORD_PATH", async () => {
  const tempPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    const payload = agyRunCommand("echo test-recording", {
      conversationId: "conv-e2e-record",
      stepIdx: 12,
    });
    const matcherB64 = btoa("Bash");
    const cmd = new Deno.Command("bash", {
      args: [SHIM_PATH, "PreToolUse", matcherB64, `${HOOKS_DIR}block-secret-dumps.sh`],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      env: {
        ...Deno.env.toObject(),
        AGY_HOOK_RECORD_PATH: tempPath,
      },
    });
    const child = cmd.spawn();
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(JSON.stringify(payload)));
    await writer.close();
    const { code, stdout } = await child.output();
    assertEquals(code, 0);
    const verdict = JSON.parse(new TextDecoder().decode(stdout).trim());
    assertEquals(verdict.decision, "allow");

    const content = await Deno.readTextFile(tempPath);
    const lines = content.trim().split("\n").map((l) => JSON.parse(l));
    assertEquals(lines.length, 1);
    assertEquals(lines[0].conversationId, "conv-e2e-record");
    assertEquals(lines[0].stepIdx, 12);
  } finally {
    await Deno.remove(tempPath);
  }
});

Deno.test(
  "regression (web-jam-tools#830): runShim helper disables an inherited record path",
  async () => {
    // Use a private sentinel so another live agy session cannot race this assertion.
    const recordPath = await Deno.makeTempFile({ prefix: "shim-record-isolation-" });
    const previous = Deno.env.get("AGY_HOOK_RECORD_PATH");
    const sentinel = "Test recording must stay unchanged\n";
    try {
      await Deno.writeTextFile(recordPath, sentinel);
      Deno.env.set("AGY_HOOK_RECORD_PATH", recordPath);
      const res = await runShim(
        "PreToolUse",
        "Bash",
        "block-secret-dumps.sh",
        agyRunCommand("echo regression-web-jam-tools-830"),
      );
      assertEquals(res.decision, "allow");
      assertEquals(await Deno.readTextFile(recordPath), sentinel);
    } finally {
      if (previous === undefined) Deno.env.delete("AGY_HOOK_RECORD_PATH");
      else Deno.env.set("AGY_HOOK_RECORD_PATH", previous);
      await Deno.remove(recordPath);
    }
  },
);

// --- agy tools the shim does not translate (web-jam-tools#1583) ---
// dropbox-guards-design.md, "agy tools the shim does not translate": every agy tool the shim has no
// Claude Code name for reaches both Dropbox guards as `AgyUntranslated`, arguments unchanged.

const PRIVATE_FOLDER_GUARD = `${HOOKS_DIR}block-private-folder-read.sh`;
const PRODUCTION_MEDIA_GUARD = `${HOOKS_DIR}block-production-media-change.sh`;
const PRIVATE_FOLDER_AGY_MATCHER = "Bash|AgyUntranslated";
const PRODUCTION_MEDIA_AGY_MATCHER = "Bash|Edit|Write|NotebookEdit|AgyUntranslated";

/** Runs one agy PreToolUse call through the real shim into a guard, with HOME set to `home`. */
async function runUntranslatedThroughShim(
  matcher: string,
  guard: string,
  toolCall: Record<string, unknown>,
  home: string,
): Promise<{ decision: string; reason: string }> {
  const child = new Deno.Command("bash", {
    args: [SHIM_PATH, "PreToolUse", btoa(matcher), guard],
    env: { HOME: home, AGY_HOOK_RECORD_PATH: "off", WJT_SURFACE: "agy" },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify({ toolCall, cwd: home })));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  const text = new TextDecoder().decode(stdout).trim();
  assertEquals(code, 0, `${text}\n${new TextDecoder().decode(stderr)}`);
  const parsed = JSON.parse(text);
  return { decision: parsed.decision, reason: parsed.reason ?? "" };
}

/**
 * The design's literal calls, with `/home/joshua` standing for the test's own home folder so the
 * existing media file can be made there. `refusedBy` names the guard that refuses, if any.
 */
const UNTRANSLATED_CASES: {
  call: string;
  name: string;
  args: (home: string) => Record<string, unknown>;
  refusedBy?: "private-folder" | "production-media";
  because?: string;
}[] = [
  {
    call: "view_file — private folder",
    name: "view_file",
    args: (h) => ({ AbsolutePath: `${h}/Dropbox/ShermanHome/notes.txt` }),
    refusedBy: "private-folder",
    because: "ShermanHome",
  },
  {
    call: "read_file — private folder",
    name: "read_file",
    args: (h) => ({ Path: `${h}/Dropbox/ShermanHome/notes.txt`, StartLine: 1, EndLine: 9 }),
    refusedBy: "private-folder",
    because: "ShermanHome",
  },
  {
    call: "list_dir — bare Dropbox",
    name: "list_dir",
    args: (h) => ({ DirectoryPath: `${h}/Dropbox` }),
    refusedBy: "private-folder",
    because: "Dropbox root",
  },
  {
    call: "grep_search — private folder",
    name: "grep_search",
    args: (h) => ({ SearchPath: `${h}/Dropbox/web-jam-llc`, Query: "invoice" }),
    refusedBy: "private-folder",
    because: "web-jam-llc",
  },
  {
    call: "find_by_name — private folder under ~/",
    name: "find_by_name",
    args: () => ({ SearchDirectory: "~/Dropbox/Camera Uploads", Pattern: "*" }),
    refusedBy: "private-folder",
    because: "Camera Uploads",
  },
  {
    call: "grep_search — the home folder",
    name: "grep_search",
    args: (h) => ({ SearchPath: h, Query: "invoice" }),
    refusedBy: "private-folder",
    because: "the home folder",
  },
  {
    call: "manage_task — nested argument",
    name: "manage_task",
    args: () => ({ Items: [{ Path: "$HOME/Dropbox/Galapagos/a.txt" }] }),
    refusedBy: "private-folder",
    because: "Galapagos",
  },
  {
    call: "view_file — existing media file",
    name: "view_file",
    args: (h) => ({ AbsolutePath: `${h}/Dropbox/joshandmariamusic/originals/Narthex.mp3` }),
    refusedBy: "production-media",
    because: "Narthex.mp3",
  },
  {
    call: "view_file — allowed design document",
    name: "view_file",
    args: (h) => ({
      AbsolutePath: `${h}/Dropbox/web-jam-llms/Access_Controls/agent-dropbox-access-design.md`,
    }),
  },
  {
    call: "view_file — repository file",
    name: "view_file",
    args: (h) => ({ AbsolutePath: `${h}/WebJamApps/web-jam-tools/README.md` }),
  },
  {
    call: "send_message — a path inside a sentence",
    name: "send_message",
    args: (h) => ({ Message: `the notes are in ${h}/Dropbox/ShermanHome` }),
  },
];

for (const c of UNTRANSLATED_CASES) {
  Deno.test(`agy untranslated tool reaches both Dropbox guards: ${c.call}`, async () => {
    const home = await Deno.makeTempDir({ prefix: "wjt-agy-untranslated-" });
    try {
      const media = `${home}/Dropbox/joshandmariamusic/originals`;
      await Deno.mkdir(media, { recursive: true });
      await Deno.writeTextFile(`${media}/Narthex.mp3`, "made-up audio");
      const toolCall = { name: c.name, args: c.args(home) };
      const privateResult = await runUntranslatedThroughShim(
        PRIVATE_FOLDER_AGY_MATCHER,
        PRIVATE_FOLDER_GUARD,
        toolCall,
        home,
      );
      const mediaResult = await runUntranslatedThroughShim(
        PRODUCTION_MEDIA_AGY_MATCHER,
        PRODUCTION_MEDIA_GUARD,
        toolCall,
        home,
      );
      assertEquals(
        privateResult.decision,
        c.refusedBy === "private-folder" ? "deny" : "allow",
        privateResult.reason,
      );
      assertEquals(
        mediaResult.decision,
        c.refusedBy === "production-media" ? "deny" : "allow",
        mediaResult.reason,
      );
      const refusal = c.refusedBy === "private-folder" ? privateResult : mediaResult;
      if (c.because) assert(refusal.reason.includes(c.because), refusal.reason);
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  });
}

const UNREADABLE_ARGUMENT_CALLS: [string, Record<string, unknown>][] = [
  ["no args", { name: "view_file" }],
  ["args that are a list", { name: "view_file", args: ["/tmp/a.txt"] }],
  ["args that are text", { name: "view_file", args: "/tmp/a.txt" }],
];

for (const [label, toolCall] of UNREADABLE_ARGUMENT_CALLS) {
  Deno.test(`agy untranslated tool with unreadable arguments is refused by both Dropbox guards: ${label}`, async () => {
    const home = await Deno.makeTempDir({ prefix: "wjt-agy-untranslated-" });
    try {
      for (
        const [matcher, guard] of [
          [PRIVATE_FOLDER_AGY_MATCHER, PRIVATE_FOLDER_GUARD],
          [PRODUCTION_MEDIA_AGY_MATCHER, PRODUCTION_MEDIA_GUARD],
        ]
      ) {
        const result = await runUntranslatedThroughShim(matcher, guard, toolCall, home);
        assertEquals(result.decision, "deny", `${guard}: ${result.reason}`);
      }
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  });
}

Deno.test("selectToolName: untranslated agy tools fall back to AgyUntranslated; own-name matchers keep the name", () => {
  // The hooks design's rows ("agy's file tools") that reach the guards as AgyUntranslated.
  const untranslated: [string, Record<string, unknown>][] = [
    ["read_file", { Path: "/r/a.ts", StartLine: 1, EndLine: 9 }],
    ["view_file", { AbsolutePath: "/r/a.ts" }],
    ["grep_search", { SearchPath: "/r", Query: "x" }],
    ["read_file", { Path: "/r/a.ts", Content: "y" }],
    ["manage_task", { Action: "list", TaskId: "1" }],
    ["create_or_update_file", { path: "src/a.ts", content: "y" }],
    ["mcp_other_save", { Path: "/r/a.ts", Content: "y" }],
    [
      "call_mcp_tool",
      { ServerName: "x", ToolName: "save", Arguments: { Path: "/r/a.ts", Content: "y" } },
    ],
    ["apply_text", { Path: "/r/a.ts", NewText: "y" }],
    ["delete_file", { Path: "/r/a.ts" }],
  ];
  for (const [name, args] of untranslated) {
    assertEquals(selectToolName(PRIVATE_FOLDER_AGY_MATCHER, name, args), AGY_UNTRANSLATED, name);
  }
  // Translated tools keep their Claude Code names and never become AgyUntranslated.
  assertEquals(selectToolName(PRIVATE_FOLDER_AGY_MATCHER, "run_command", {}), "Bash");
  assertEquals(
    selectToolName(PRODUCTION_MEDIA_AGY_MATCHER, "edit_file", { Path: "/r/a.ts" }),
    "Edit",
  );
  assertEquals(selectToolName("AgyUntranslated", "edit_file", { Path: "/r/a.ts" }), undefined);
  assertEquals(
    selectToolName("AgyUntranslated", "call_mcp_tool", { ToolName: "issue_write" }),
    undefined,
  );
  // A guard registered on an agy tool's own name keeps receiving that name.
  assertEquals(selectToolName("view_file|read_file", "view_file", {}), "view_file");
  assertEquals(selectToolName("send_email|draft_email", "send_email", {}), "send_email");
  assertEquals(selectToolName("Bash", "view_file", {}), undefined);
});

Deno.test("normalize passes an untranslated tool's arguments unchanged, with no injected cwd", () => {
  const args = { AbsolutePath: "/r/a.ts", Nested: { Path: "/r/b.ts" } };
  const { toolName, normalized } = normalize(
    { toolCall: { name: "view_file", args }, cwd: "/home/joshua" } as never,
    "PreToolUse",
    undefined,
    AGY_UNTRANSLATED,
  );
  assertEquals(toolName, AGY_UNTRANSLATED);
  assertEquals(normalized.tool_name, AGY_UNTRANSLATED);
  assertEquals(normalized.tool_input, args);
  // The source tool's own name rides beside the arguments, never inside them.
  assertEquals(normalized.agy_tool_name, "view_file");
  const translated = normalize(
    { toolCall: { name: "run_command", args: { CommandLine: "ls" } } } as never,
    "PreToolUse",
  );
  assertEquals(translated.normalized.agy_tool_name, undefined);
});

Deno.test("a tool name inherited from Object.prototype is never a translation", () => {
  for (const inherited of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    assertEquals(mapAgyToolName(inherited, {}), inherited);
    assertEquals(
      selectToolName(PRIVATE_FOLDER_AGY_MATCHER, inherited, { Path: "/r/a.ts" }),
      AGY_UNTRANSLATED,
      inherited,
    );
    const mcp = { ServerName: "x", ToolName: inherited, Arguments: { Path: "/r/a.ts" } };
    assertEquals(mapAgyToolName("call_mcp_tool", mcp), "call_mcp_tool");
    assertEquals(
      selectToolName(PRODUCTION_MEDIA_AGY_MATCHER, "call_mcp_tool", mcp),
      AGY_UNTRANSLATED,
      inherited,
    );
  }
});

// --- Structured Arguments and real destinations (review Must Fix items on web-jam-tools#1583) ---

/** An untranslated `call_mcp_tool`, its `Arguments` sent as an object or as JSON text. */
function mcpCall(form: "object" | "json", args: Record<string, unknown>): Record<string, unknown> {
  return {
    name: "call_mcp_tool",
    args: {
      ServerName: "filesystem",
      ToolName: "read_text_file",
      Arguments: form === "object" ? args : JSON.stringify(args),
    },
  };
}

async function withMediaHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "wjt-agy-untranslated-" });
  try {
    const media = `${home}/Dropbox/joshandmariamusic/originals`;
    await Deno.mkdir(media, { recursive: true });
    await Deno.writeTextFile(`${media}/Narthex.mp3`, "made-up audio");
    await fn(home);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

for (const form of ["object", "json"] as const) {
  Deno.test(`private-folder guard inspects paths in structured Arguments sent as ${form}`, async () => {
    await withMediaHome(async (home) => {
      const result = await runUntranslatedThroughShim(
        PRIVATE_FOLDER_AGY_MATCHER,
        PRIVATE_FOLDER_GUARD,
        mcpCall(form, { path: `${home}/Dropbox/ShermanHome/notes.txt` }),
        home,
      );
      assertEquals(result.decision, "deny", result.reason);
      assert(result.reason.includes("ShermanHome"), result.reason);
    });
  });

  Deno.test(`production-media guard inspects paths in structured Arguments sent as ${form}`, async () => {
    await withMediaHome(async (home) => {
      const result = await runUntranslatedThroughShim(
        PRODUCTION_MEDIA_AGY_MATCHER,
        PRODUCTION_MEDIA_GUARD,
        mcpCall(form, { path: `${home}/Dropbox/joshandmariamusic/originals/Narthex.mp3` }),
        home,
      );
      assertEquals(result.decision, "deny", result.reason);
      assert(result.reason.includes("Narthex.mp3"), result.reason);
    });
  });
}

Deno.test("structured Arguments naming only allowed paths pass both Dropbox guards", async () => {
  await withMediaHome(async (home) => {
    for (const form of ["object", "json"] as const) {
      const toolCall = mcpCall(form, { path: `${home}/WebJamApps/web-jam-tools/README.md` });
      for (
        const [matcher, guard] of [
          [PRIVATE_FOLDER_AGY_MATCHER, PRIVATE_FOLDER_GUARD],
          [PRODUCTION_MEDIA_AGY_MATCHER, PRODUCTION_MEDIA_GUARD],
        ]
      ) {
        const result = await runUntranslatedThroughShim(matcher, guard, toolCall, home);
        assertEquals(result.decision, "allow", `${guard} (${form}): ${result.reason}`);
      }
    }
  });
});

for (
  const [label, text] of [["not JSON", "path=/tmp/a.txt"], ["a JSON list", '["/tmp/a.txt"]'], [
    "JSON null",
    "null",
  ]]
) {
  Deno.test(`structured Arguments text that does not decode to an object is refused by both Dropbox guards: ${label}`, async () => {
    await withMediaHome(async (home) => {
      const toolCall = {
        name: "call_mcp_tool",
        args: { ServerName: "filesystem", ToolName: "read_text_file", Arguments: text },
      };
      for (
        const [matcher, guard] of [
          [PRIVATE_FOLDER_AGY_MATCHER, PRIVATE_FOLDER_GUARD],
          [PRODUCTION_MEDIA_AGY_MATCHER, PRODUCTION_MEDIA_GUARD],
        ]
      ) {
        const result = await runUntranslatedThroughShim(matcher, guard, toolCall, home);
        assertEquals(result.decision, "deny", `${guard}: ${result.reason}`);
        assert(result.reason.includes("Arguments"), result.reason);
      }
    });
  });
}

for (
  const [label, value] of [
    ["a list", ["/tmp/a.txt"]],
    ["null", null],
    ["a number", 42],
    ["a boolean", true],
  ] as const
) {
  Deno.test(`a native structured Arguments value that is not an object is refused by both Dropbox guards: ${label}`, async () => {
    await withMediaHome(async (home) => {
      const toolCall = {
        name: "call_mcp_tool",
        args: { ServerName: "filesystem", ToolName: "read_text_file", Arguments: value },
      };
      for (
        const [matcher, guard] of [
          [PRIVATE_FOLDER_AGY_MATCHER, PRIVATE_FOLDER_GUARD],
          [PRODUCTION_MEDIA_AGY_MATCHER, PRODUCTION_MEDIA_GUARD],
        ]
      ) {
        const result = await runUntranslatedThroughShim(matcher, guard, toolCall, home);
        assertEquals(result.decision, "deny", `${guard}: ${result.reason}`);
        assert(result.reason.includes("Arguments"), result.reason);
      }
    });
  });
}

Deno.test("an MCP call without Arguments, and a non-MCP tool's list Arguments, pass both Dropbox guards", async () => {
  await withMediaHome(async (home) => {
    const calls = [
      { name: "call_mcp_tool", args: { ServerName: "filesystem", ToolName: "list_allowed" } },
      { name: "apply_text", args: { Path: `${home}/WebJamApps/a.ts`, Arguments: ["--dry-run"] } },
    ];
    for (const toolCall of calls) {
      for (
        const [matcher, guard] of [
          [PRIVATE_FOLDER_AGY_MATCHER, PRIVATE_FOLDER_GUARD],
          [PRODUCTION_MEDIA_AGY_MATCHER, PRODUCTION_MEDIA_GUARD],
        ]
      ) {
        const result = await runUntranslatedThroughShim(matcher, guard, toolCall, home);
        assertEquals(result.decision, "allow", `${toolCall.name} ${guard}: ${result.reason}`);
      }
    }
  });
});

Deno.test("production-media guard judges an untranslated tool's real destination through symlinks", async () => {
  await withMediaHome(async (home) => {
    const scratch = `${home}/scratch`;
    await Deno.mkdir(scratch);
    const original = `${home}/Dropbox/joshandmariamusic/originals/Narthex.mp3`;
    await Deno.symlink(original, `${scratch}/link.mp3`);
    await Deno.symlink(original, `${scratch}/latest`);
    await Deno.symlink(`${home}/Dropbox/joshandmariamusic/originals`, `${scratch}/music`);
    await Deno.writeTextFile(`${scratch}/notes.txt`, "made-up notes");
    await Deno.symlink(`${scratch}/notes.txt`, `${scratch}/notes-link.txt`);
    const refused = [`${scratch}/link.mp3`, `${scratch}/latest`, `${scratch}/music/Narthex.mp3`];
    for (const target of refused) {
      for (const form of ["object", "json"] as const) {
        const result = await runUntranslatedThroughShim(
          PRODUCTION_MEDIA_AGY_MATCHER,
          PRODUCTION_MEDIA_GUARD,
          mcpCall(form, { path: target }),
          home,
        );
        assertEquals(result.decision, "deny", `${target} (${form}): ${result.reason}`);
      }
      const direct = await runUntranslatedThroughShim(
        PRODUCTION_MEDIA_AGY_MATCHER,
        PRODUCTION_MEDIA_GUARD,
        { name: "view_file", args: { AbsolutePath: target } },
        home,
      );
      assertEquals(direct.decision, "deny", `${target}: ${direct.reason}`);
    }
    for (const target of [`${scratch}/notes-link.txt`, `${scratch}/music/new-take.mp3`]) {
      const result = await runUntranslatedThroughShim(
        PRODUCTION_MEDIA_AGY_MATCHER,
        PRODUCTION_MEDIA_GUARD,
        { name: "view_file", args: { AbsolutePath: target } },
        home,
      );
      assertEquals(result.decision, "allow", `${target}: ${result.reason}`);
    }
  });
});

Deno.test("production-media guard follows a symlink before a later '..' in an untranslated tool's path", async () => {
  await withMediaHome(async (home) => {
    const originals = `${home}/Dropbox/joshandmariamusic/originals`;
    await Deno.mkdir(`${originals}/takes`);
    const scratch = `${home}/scratch`;
    await Deno.mkdir(scratch);
    await Deno.symlink(`${originals}/takes`, `${scratch}/takes`);
    // Collapsed as text this is scratch/Narthex.mp3, which does not exist; the filesystem
    // resolves it to originals/Narthex.mp3, an existing protected file.
    const target = `${scratch}/takes/../Narthex.mp3`;
    for (
      const toolCall of [
        { name: "view_file", args: { AbsolutePath: target } },
        mcpCall("json", { path: target }),
      ]
    ) {
      const result = await runUntranslatedThroughShim(
        PRODUCTION_MEDIA_AGY_MATCHER,
        PRODUCTION_MEDIA_GUARD,
        toolCall,
        home,
      );
      assertEquals(result.decision, "deny", `${toolCall.name}: ${result.reason}`);
      assert(result.reason.includes("Narthex.mp3"), result.reason);
    }
    // A name that does not exist on the far side of the symlink is still allowed.
    const fresh = await runUntranslatedThroughShim(
      PRODUCTION_MEDIA_AGY_MATCHER,
      PRODUCTION_MEDIA_GUARD,
      { name: "view_file", args: { AbsolutePath: `${scratch}/takes/../new-take.mp3` } },
      home,
    );
    assertEquals(fresh.decision, "allow", fresh.reason);
    // A dangling symlink cannot be resolved, so the guard refuses rather than guess.
    await Deno.symlink(`${home}/missing-folder`, `${scratch}/dangling`);
    const dangling = await runUntranslatedThroughShim(
      PRODUCTION_MEDIA_AGY_MATCHER,
      PRODUCTION_MEDIA_GUARD,
      { name: "view_file", args: { AbsolutePath: `${scratch}/dangling/../Narthex.mp3` } },
      home,
    );
    assertEquals(dangling.decision, "deny", dangling.reason);
  });
});

Deno.test("an Arguments field on a tool other than call_mcp_tool follows the whole-string path rule", async () => {
  await withMediaHome(async (home) => {
    // Plain text in a non-MCP tool's Arguments field is an ordinary argument, not a JSON envelope.
    const plain = {
      name: "apply_text",
      args: { Path: `${home}/WebJamApps/a.ts`, Arguments: "--verbose --dry-run" },
    };
    for (
      const [matcher, guard] of [
        [PRIVATE_FOLDER_AGY_MATCHER, PRIVATE_FOLDER_GUARD],
        [PRODUCTION_MEDIA_AGY_MATCHER, PRODUCTION_MEDIA_GUARD],
      ]
    ) {
      const result = await runUntranslatedThroughShim(matcher, guard, plain, home);
      assertEquals(result.decision, "allow", `${guard}: ${result.reason}`);
    }
    // A whole-string path in that field is still inspected.
    const privatePath = {
      name: "apply_text",
      args: { Path: `${home}/WebJamApps/a.ts`, Arguments: `${home}/Dropbox/ShermanHome/notes.txt` },
    };
    const privateResult = await runUntranslatedThroughShim(
      PRIVATE_FOLDER_AGY_MATCHER,
      PRIVATE_FOLDER_GUARD,
      privatePath,
      home,
    );
    assertEquals(privateResult.decision, "deny", privateResult.reason);
    const mediaPath = {
      name: "apply_text",
      args: { Arguments: `${home}/Dropbox/joshandmariamusic/originals/Narthex.mp3` },
    };
    const mediaResult = await runUntranslatedThroughShim(
      PRODUCTION_MEDIA_AGY_MATCHER,
      PRODUCTION_MEDIA_GUARD,
      mediaPath,
      home,
    );
    assertEquals(mediaResult.decision, "deny", mediaResult.reason);
  });
});

// --- the three whole-suite entry points keep live state off (hooks design, "Both surfaces") ---
//
// The agy invocation record and Josh's workflow switch and its log are live state, so no test
// run may write them. `test` and `coverage` set AGY_HOOK_RECORD_PATH=off, while `coverage:check`
// delegates to `src/coverage-check/run.ts`, which gives each worker a sentinel record and points
// both switch variables at a path that does not exist. Removing any setting fails and names the
// entry point and variable.

const SUITE_ENTRY_POINTS_ROOT = new URL("../", import.meta.url).pathname;

async function assertMissingSwitchVars(name: string, vars: Record<string, string | undefined>) {
  for (const variable of ["WORKFLOW_SWITCH_PATH", "WORKFLOW_SWITCH_LOG_PATH"]) {
    const value = vars[variable];
    assert(value, `${name} must set ${variable} to a path that does not exist`);
    let exists = true;
    try {
      await Deno.stat(value);
    } catch (error) {
      exists = !(error instanceof Deno.errors.NotFound);
    }
    assertEquals(exists, false, `${name} sets ${variable} to ${value}, which exists`);
  }
}

Deno.test("suite entry points isolate AGY_HOOK_RECORD_PATH and point both workflow switch variables at a missing path", async () => {
  const denoJson = JSON.parse(await Deno.readTextFile(`${SUITE_ENTRY_POINTS_ROOT}deno.json`));
  for (
    const [name, command] of [
      ["deno.json task test", String(denoJson.tasks?.test ?? "")],
      ["deno.json task coverage", String(denoJson.tasks?.coverage ?? "")],
    ] as const
  ) {
    assert(command.length > 0, `${name}: no deno test command found`);
    assert(
      /\bAGY_HOOK_RECORD_PATH=off\b/.test(command),
      `${name} must set AGY_HOOK_RECORD_PATH=off`,
    );
    const parsed: Record<string, string | undefined> = {};
    for (const variable of ["WORKFLOW_SWITCH_PATH", "WORKFLOW_SWITCH_LOG_PATH"]) {
      parsed[variable] = new RegExp(`\\b${variable}=(\\S+)`).exec(command)?.[1]?.replace(
        /^["']|["';]$/g,
        "",
      );
    }
    await assertMissingSwitchVars(name, parsed);
  }

  const coverageCheckSh = await Deno.readTextFile(
    `${SUITE_ENTRY_POINTS_ROOT}scripts/coverage-check.sh`,
  );
  assert(
    /\bsrc\/coverage-check\/run\.ts\b/.test(coverageCheckSh),
    "coverage:check must invoke src/coverage-check/run.ts",
  );
  const sentinelPath = "/tmp/w1/record.jsonl";
  const workerEnv = buildWorkerEnv({}, sentinelPath);
  assertEquals(
    workerEnv.AGY_HOOK_RECORD_PATH,
    sentinelPath,
    "coverage:check worker env must set AGY_HOOK_RECORD_PATH to the worker sentinel",
  );
  await assertMissingSwitchVars("coverage:check", workerEnv);
});

// --- agy's PostToolUse output recovery (web-jam-tools#1790) ---
// One test per row of the closed case list in the hooks design's section
// "agy's PostToolUse output recovery".

/** A temporary agy brain directory, with `output.txt` written for `stepIdx` when `text` is given. */
async function withAgyBrain(
  stepIdx: number,
  text: string | undefined,
  fn: (brain: string, root: string) => Promise<void>,
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "agy-step-output-" });
  const brain = `${root}/brain`;
  try {
    const stepDir = `${brain}/.system_generated/steps/${stepIdx}`;
    await Deno.mkdir(stepDir, { recursive: true });
    if (text !== undefined) await Deno.writeTextFile(`${stepDir}/output.txt`, text);
    await fn(brain, root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

/** Deno.readTextFile that records every path it is asked for. */
function recordingReader(reads: string[]) {
  return (path: string) => {
    reads.push(path);
    return Deno.readTextFile(path);
  };
}

/** More than 200 KB of text with no credential shape in it. */
function cleanBulk(): string {
  const line = "compiled module without warnings and wrote the bundle to dist\n";
  return line.repeat(Math.ceil((210 * 1024) / line.length));
}

/** A synthetic GitHub token assembled at run time, never at rest in this file. */
function syntheticGitHubToken(): string {
  return "gh" + "p_" + variedFakeBody(36, 7);
}

Deno.test("PostToolUse output case 1: a present step output.txt is used exactly and transcriptPath is not read", async () => {
  const text =
    "Command exited with code 0.\n\nCommand output:\nRUNTIME_OUT_42_OK\nRUNTIME_ERR_99_OK\n";
  await withAgyBrain(2, text, async (brain, root) => {
    const transcriptPath = `${root}/transcript_full.jsonl`;
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify({ step_index: 1, content: "unrelated older turn" }) + "\n",
    );
    const reads: string[] = [];
    const stdout = await resolvePostToolStdout(
      { artifactDirectoryPath: brain, stepIdx: 2, transcriptPath },
      recordingReader(reads),
    );
    assertEquals(stdout, text);
    assertEquals(reads, [`${brain}/.system_generated/steps/2/output.txt`]);
  });
});

Deno.test("PostToolUse output case 2: an empty step output.txt yields empty stdout without reading transcriptPath", async () => {
  await withAgyBrain(3, "", async (brain, root) => {
    const transcriptPath = `${root}/transcript_full.jsonl`;
    await Deno.writeTextFile(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, content: "older turn one" }),
        JSON.stringify({ step_index: 2, content: "older turn two" }),
      ].join("\n") + "\n",
    );
    const reads: string[] = [];
    const stdout = await resolvePostToolStdout(
      { artifactDirectoryPath: brain, stepIdx: 3, transcriptPath },
      recordingReader(reads),
    );
    assertEquals(stdout, "");
    assertEquals(reads, [`${brain}/.system_generated/steps/3/output.txt`]);
  });
});

Deno.test("PostToolUse output case 3: with output.txt absent, the transcript line matching step_index is used", async () => {
  const transcript = [
    JSON.stringify({ step_index: 1, content: "old" }),
    JSON.stringify({ step_index: 2, content: "live step content" }),
  ].join("\n");
  assertEquals(recoverPostToolOutput(transcript, 2), "live step content");
  await withAgyBrain(2, undefined, async (brain, root) => {
    const transcriptPath = `${root}/transcript_full.jsonl`;
    await Deno.writeTextFile(transcriptPath, transcript + "\n");
    const stdout = await resolvePostToolStdout({
      artifactDirectoryPath: brain,
      stepIdx: 2,
      transcriptPath,
    });
    assertEquals(stdout, "live step content");
  });
});

Deno.test("PostToolUse output case 4: with output.txt absent, a legacy stepIdx transcript line is used", () => {
  const transcript = JSON.stringify({ stepIdx: 2, output: "legacy output" });
  assertEquals(recoverPostToolOutput(transcript, 2), "legacy output");
});

Deno.test("PostToolUse output case 5: with output.txt absent, multiple matching transcript lines are joined", () => {
  const transcript = [
    JSON.stringify({ step_index: 4, content: "part1" }),
    JSON.stringify({ step_index: 4, stdout: "part2" }),
  ].join("\n");
  assertEquals(recoverPostToolOutput(transcript, 4), "part1\npart2");
});

Deno.test("PostToolUse output case 6: with output.txt absent and no matching line, the full transcript is used", () => {
  const transcript = "plain text with no matching step";
  assertEquals(recoverPostToolOutput(transcript, 9), transcript);
});

Deno.test("PostToolUse output case 7: an invalid artifactDirectoryPath or stepIdx skips the step file and falls back", async () => {
  const transcriptPath = await Deno.makeTempFile({ suffix: ".jsonl" });
  try {
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify({ step_index: 2, content: "from the transcript" }) + "\n",
    );
    const invalid: Array<{ artifactDirectoryPath?: string; stepIdx?: number }> = [
      { artifactDirectoryPath: "relative/dir", stepIdx: 2 },
      { artifactDirectoryPath: undefined, stepIdx: 2 },
      { artifactDirectoryPath: "/tmp/brain", stepIdx: -1 },
      { artifactDirectoryPath: "/tmp/brain", stepIdx: 1.5 },
      { artifactDirectoryPath: "/tmp/brain", stepIdx: undefined },
    ];
    for (const row of invalid) {
      const label = JSON.stringify(row);
      assertEquals(stepOutputPath(row.artifactDirectoryPath, row.stepIdx), undefined, label);
      const reads: string[] = [];
      const transcript = await Deno.readTextFile(transcriptPath);
      const stdout = await resolvePostToolStdout(
        { ...row, transcriptPath },
        recordingReader(reads),
      );
      assertEquals(reads, [transcriptPath], label);
      assertEquals(stdout, recoverPostToolOutput(transcript, row.stepIdx), label);
    }
  } finally {
    await Deno.remove(transcriptPath);
  }
});

Deno.test("PostToolUse output case 8: shim allows clean step output despite an older token in the transcript", async () => {
  await withAgyBrain(5, cleanBulk(), async (brain, root) => {
    const transcriptPath = `${root}/transcript_full.jsonl`;
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify({ step_index: 4, content: `token ${syntheticGitHubToken()}` }) + "\n",
    );
    const res = await runShim("PostToolUse", "Bash", "scan-output-for-secrets.sh", {
      ...agyRunCommand("npm run build"),
      artifactDirectoryPath: brain,
      stepIdx: 5,
      transcriptPath,
    });
    assertEquals(res.stdout.trim(), "{}", `${res.stdout}\n${res.stderr}`);
  });
});

Deno.test("PostToolUse output case 9: shim alarms on a token in the current step output without echoing it", async () => {
  const token = syntheticGitHubToken();
  await withAgyBrain(6, `Command output:\n${token}\n`, async (brain, root) => {
    const transcriptPath = `${root}/transcript_full.jsonl`;
    await Deno.writeTextFile(
      transcriptPath,
      JSON.stringify({ step_index: 5, content: "clean earlier step" }) + "\n",
    );
    const res = await runShim("PostToolUse", "Bash", "scan-output-for-secrets.sh", {
      ...agyRunCommand("cat config"),
      artifactDirectoryPath: brain,
      stepIdx: 6,
      transcriptPath,
    });
    assertEquals(res.parsedKeys, ["overwrite_result"], res.stdout);
    assert(res.overwriteResult?.startsWith("[BLOCKED BY HOOK]"), res.stdout);
    assertStringIncludes(res.overwriteResult ?? "", "GitHub token");
    assert(!res.stdout.includes(token), "the reply echoed the token");
    assert(!res.stderr.includes(token), "stderr echoed the token");
  });
});

Deno.test("PostToolUse output case 10: shim falls back to a clean transcript over 200 KB and allows", async () => {
  await withAgyBrain(7, undefined, async (brain, root) => {
    const transcriptPath = `${root}/transcript_full.jsonl`;
    await Deno.writeTextFile(transcriptPath, cleanBulk());
    const res = await runShim("PostToolUse", "Bash", "scan-output-for-secrets.sh", {
      ...agyRunCommand("npm run build"),
      artifactDirectoryPath: brain,
      stepIdx: 7,
      transcriptPath,
    });
    assertEquals(res.stdout.trim(), "{}", `${res.stdout}\n${res.stderr}`);
    assert(!res.stderr.includes("Argument list too long"), res.stderr);
  });
});

// Tier-order design, "Choosing reasoning effort": effort never changes action permissions. An
// operator's XHigh session passes the model guard, while each unrelated guard still refuses its
// own actions through the same unchanged shim.
Deno.test("shim: an XHigh session passes the model guard while unrelated guards still refuse", async () => {
  const modelName = "gemini-4-neon-xhigh";
  const sendEmail = {
    toolCall: { name: "send_email", args: { to: "someone@example.com", subject: "x", body: "x" } },
    conversationId: "conv-1",
    stepIdx: 1,
    modelName,
  };
  const modelGuard = await runShim("PreToolUse", ".*", "agy-model-guard.sh", sendEmail, {
    WORKFLOW_SWITCH_PATH: "/dev/null",
  });
  assertEquals(modelGuard.decision, "allow", modelGuard.stdout + modelGuard.stderr);

  const gmailFence = await runShim(
    "PreToolUse",
    "send_email",
    "block-agy-gmail-send-delete.sh",
    sendEmail,
  );
  assertEquals(gmailFence.decision, "deny", gmailFence.stdout + gmailFence.stderr);

  const launch = await runShim(
    "PreToolUse",
    "Bash",
    "block-agy-non-flash-model.sh",
    agyRunCommand('agy --model gemini-4-argon-high -p="x"', { modelName }),
    { WORKFLOW_SWITCH_PATH: "/dev/null" },
  );
  assertEquals(launch.decision, "deny", launch.stdout + launch.stderr);
});

Deno.test("shim identity publication: writes verified private record only on PreToolUse agy-model-guard.sh", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const transcriptPath = join(fx.root, "conv-shim.jsonl");
    const payload = agyRunCommand("ls -la", {
      conversationId: "conv-shim",
      modelName: "gemini-4-carbon-high",
      transcriptPath,
    });
    const env = {
      HOME: fx.home,
      AGY_HOOK_RECORD_PATH: fx.recordPath,
      WORKFLOW_SWITCH_PATH: "/dev/null",
    };

    const nonModel = await runShim("PreToolUse", "Bash", "block-secret-dumps.sh", payload, env);
    assertEquals(nonModel.decision, "allow", nonModel.stdout + nonModel.stderr);
    await assertRejects(() => Deno.lstat(fx.identityDir), Deno.errors.NotFound);

    const postModel = await runShim("PostToolUse", ".*", "agy-model-guard.sh", payload, env);
    assertEquals(postModel.stdout.trim(), "{}", postModel.stdout + postModel.stderr);
    await assertRejects(() => Deno.lstat(fx.identityDir), Deno.errors.NotFound);

    const preModel = await runShim("PreToolUse", ".*", "agy-model-guard.sh", payload, env);
    assertEquals(preModel.decision, "allow", preModel.stdout + preModel.stderr);

    const dirStat = await Deno.lstat(fx.identityDir);
    assert(dirStat.isDirectory && !dirStat.isSymlink);
    assertEquals((dirStat.mode ?? 0) & 0o777, 0o700);

    const idPath = join(fx.identityDir, "conv-shim.json");
    const fileStat = await Deno.lstat(idPath);
    assert(fileStat.isFile && !fileStat.isSymlink);
    assertEquals((fileStat.mode ?? 0) & 0o777, 0o600);

    const verified = await verifyAgyIdentity({
      recordPath: fx.recordPath,
      conversationId: "conv-shim",
      modelName: "gemini-4-carbon-high",
      transcriptPath,
      env: () => undefined,
    });
    assert(verified.ok, verified.ok ? "" : verified.reason);
  });
});

Deno.test("shim identity publication: AGY_HOOK_RECORD_PATH=off creates neither log nor .identities dir", async () => {
  await withAgyIdentityFixture(async (fx) => {
    const offRecord = join(fx.root, "off.jsonl");
    const payload = agyRunCommand("ls", {
      conversationId: "conv-off",
      modelName: "gemini-4-carbon-high",
      transcriptPath: join(fx.root, "conv-off.jsonl"),
    });
    const res = await runShim("PreToolUse", ".*", "agy-model-guard.sh", payload, {
      HOME: fx.home,
      AGY_HOOK_RECORD_PATH: "off",
      WORKFLOW_SWITCH_PATH: "/dev/null",
    });
    assertEquals(res.decision, "allow", res.stdout + res.stderr);
    await assertRejects(() => Deno.lstat(offRecord), Deno.errors.NotFound);
    await assertRejects(
      () => Deno.lstat(identityDirForRecordPath(offRecord)),
      Deno.errors.NotFound,
    );
    await assertRejects(
      () => Deno.lstat(join(fx.home, ".claude/state/agy-identities")),
      Deno.errors.NotFound,
    );
  });
});

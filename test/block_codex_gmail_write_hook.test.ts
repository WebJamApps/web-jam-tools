import { assertEquals, assertStringIncludes } from "@std/assert";

const hook = new URL("../hooks/block-codex-gmail-write.sh", import.meta.url).pathname;

/**
 * Sends a payload to a hook's stdin. A hook that refuses before it reads stdin (a failed readlink,
 * a runner that cannot start) can exit before this write lands, and the write then fails with
 * BrokenPipe. That is the hook having already decided, not a test failure, so only that error is
 * ignored and the exit code and stderr stay the assertions.
 */
async function sendPayload(child: Deno.ChildProcess, payload: string): Promise<void> {
  const input = child.stdin.getWriter();
  try {
    await input.write(new TextEncoder().encode(payload));
    await input.close();
  } catch (error) {
    if (!(error instanceof Deno.errors.BrokenPipe)) throw error;
  }
}

async function invokeHook(payload: string, path?: string) {
  const child = new Deno.Command(hook, {
    // A test PATH must reach the hook exactly as given. CircleCI's BASH_ENV re-exports PATH with
    // ~/.deno/bin first in every bash it starts, which would put the real deno ahead of a fake
    // one, so a call that sets PATH starts from an empty environment that has no BASH_ENV.
    clearEnv: path !== undefined,
    env: path === undefined
      ? { WJT_SURFACE: "codex" }
      : { WJT_SURFACE: "codex", PATH: path, HOME: Deno.env.get("HOME") ?? "" },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  await sendPayload(child, payload);
  const { code, stdout, stderr } = await child.output();
  const decoder = new TextDecoder();
  return { code, stdout: decoder.decode(stdout), stderr: decoder.decode(stderr) };
}

function preToolUse(name: string, input: unknown): string {
  return JSON.stringify({
    hook_event_name: "PreToolUse",
    tool_name: `mcp__codex_apps__gmail_${name}`,
    tool_input: input,
  });
}

Deno.test("Codex Gmail hook allows reads and denies sending or Trash on stderr with exit 2", async () => {
  assertEquals(await invokeHook(preToolUse("list_labels", {})), {
    code: 0,
    stdout: "",
    stderr: "",
  });

  for (const name of ["send_email", "send_draft", "forward_emails"]) {
    const sent = await invokeHook(preToolUse(name, {}));
    assertEquals(sent.code, 2);
    assertEquals(sent.stdout, "");
    assertStringIncludes(sent.stderr, "sending mail is prohibited");
  }

  for (
    const payload of [
      preToolUse("delete_emails", { message_ids: ["fixture-message"] }),
      preToolUse("batch_modify_email", { message_ids: ["fixture-message"], add_labels: ["TRASH"] }),
    ]
  ) {
    const trashed = await invokeHook(payload);
    assertEquals(trashed.code, 2);
    assertEquals(trashed.stdout, "");
    assertStringIncludes(trashed.stderr, "requires a verified permission prompt");
  }
});

const draft = {
  subject: "Fixture",
  payload: { mime_type: "text/plain", body: { content: "fixture only" } },
};
const recipient = "fixture@example.invalid";
const ids = { message_ids: ["fixture"] };

type Outcome = "allow" | "deny" | "trash";
const refusals = {
  deny: "unclassifiable safety payload",
  trash: "requires a verified permission prompt",
};

/** The literal offline cases of web-jam-tools#2138, each submitted under both spellings. */
const literalCases: [operation: string, input: unknown, outcome: Outcome][] = [
  ["batch_read_email", ids, "allow"],
  ["batch_read_email_threads", { thread_ids: ["fixture"], max_messages: 1 }, "allow"],
  ["create_draft", draft, "allow"],
  ["create_label", { name: "Fixture label" }, "allow"],
  ["get_profile", {}, "allow"],
  ["list_drafts", { max_results: 1 }, "allow"],
  ["list_labels", {}, "allow"],
  ["read_attachment", { message_id: "fixture", attachment_id: "fixture-attachment" }, "allow"],
  ["read_email", { message_id: "fixture", format: "metadata" }, "allow"],
  ["read_email_thread", { thread_id: "fixture" }, "allow"],
  ["search_email_ids", { query: "subject:fixture", max_results: 1 }, "allow"],
  ["search_emails", { query: "subject:fixture", max_results: 1 }, "allow"],
  ["update_draft", { draft_id: "fixture", ...draft }, "allow"],
  ["archive_emails", { thread_ids: ["fixture"] }, "allow"],
  ["batch_modify_email", { ...ids, add_labels: ["IMPORTANT"] }, "allow"],
  ["batch_modify_email", { ...ids, remove_labels: ["TRASH"] }, "allow"],
  ["apply_labels_to_emails", { ...ids, add_label_names: ["Fixture label"] }, "allow"],
  ["bulk_label_matching_emails", { query: "is:unread", label_name: "Fixture label" }, "allow"],
  ["send_email", { ...draft, to: recipient }, "deny"],
  ["send_email", null, "deny"],
  ["send_draft", { draft_id: "fixture" }, "deny"],
  ["send_draft", [], "deny"],
  ["forward_emails", { ...ids, to: recipient }, "deny"],
  ["forward_emails", null, "deny"],
  ["delete_emails", ids, "trash"],
  ["batch_modify_email", { ...ids, add_labels: ["TRASH"] }, "trash"],
  ["apply_labels_to_emails", { ...ids, add_label_names: ["Trash"] }, "trash"],
  ["bulk_label_matching_emails", { query: "is:read", label_name: "Trash" }, "trash"],
  ["batch_modify_email", { ...ids, add_labels: "TRASH" }, "deny"],
  ["search_emails", null, "deny"],
  ["search_emails", [], "deny"],
  ["create_draft", null, "deny"],
  ["create_draft", [], "deny"],
  ["", draft, "deny"],
  ["unknown", draft, "deny"],
  ["constructor", draft, "deny"],
  ["list_sending_addresses", {}, "deny"],
  ["set_label_color", { label_name: "Fixture label" }, "deny"],
];

/** Every text value in an input except a Trash label, which the Trash refusal names itself. */
function mailText(input: unknown): string[] {
  if (typeof input === "string") return /^trash$/i.test(input) ? [] : [input];
  return input !== null && typeof input === "object" ? Object.values(input).flatMap(mailText) : [];
}

async function assertOutcome(tool: string, input: unknown, outcome: Outcome) {
  const { code, stdout, stderr } = await invokeHook(
    JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input }),
  );
  assertEquals(code, outcome === "allow" ? 0 : 2, tool);
  assertEquals(stdout, "", tool);
  if (outcome === "allow") assertEquals(stderr, "", tool);
  else assertStringIncludes(stderr, refusals[outcome], tool);
  for (const text of mailText(input)) assertEquals(stderr.includes(text), false, tool);
}

for (const [operation, input, outcome] of literalCases) {
  const label = `${operation || "an empty operation"} ${JSON.stringify(input)}`;
  Deno.test(`Codex Gmail hook: both spellings ${outcome} ${label}`, async () => {
    await assertOutcome(`mcp__codex_apps__gmail_${operation}`, input, outcome);
    await assertOutcome(`mcp__codex_apps__gmail__${operation}`, input, outcome);
  });
}

Deno.test("Codex Gmail hook refuses a third underscore and leaves other connectors alone", async () => {
  await assertOutcome("mcp__codex_apps__gmail___create_draft", draft, "deny");
  await assertOutcome("mcp__gmail__send_email", { ...draft, to: recipient }, "allow");
  await assertOutcome("mcp__codex_apps__google_drive_list_files", {}, "allow");
});

Deno.test("Codex Gmail hook refuses malformed or missing payloads without printing input", async () => {
  for (
    const payload of [
      "",
      '{"body":"fixture text"',
      '{"tool_name":',
      "null",
      "[]",
      "{}",
      preToolUse("batch_modify_email", { message_ids: ["fixture-message"], add_labels: "TRASH" }),
    ]
  ) {
    const refused = await invokeHook(payload);
    assertEquals(refused.code, 2);
    assertEquals(refused.stdout, "");
    assertStringIncludes(refused.stderr, "unclassifiable safety payload");
    assertEquals(refused.stderr.includes("fixture text"), false);
  }
});

Deno.test("Codex Gmail hook inherits the fail-closed safety runner fallback", async () => {
  const bin = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${bin}/deno`, "#!/bin/sh\nexit 70\n", { mode: 0o755 });
    const failure = await invokeHook(
      preToolUse("list_labels", {}),
      `${bin}:${Deno.env.get("PATH")}`,
    );
    assertEquals(failure.code, 2);
    assertEquals(failure.stdout, "");
    assertStringIncludes(failure.stderr, "safety guard could not run");
  } finally {
    await Deno.remove(bin, { recursive: true });
  }
});

Deno.test("Codex Gmail hook refuses with exit 2 when its own script path cannot be resolved", async () => {
  const bin = await Deno.makeTempDir();
  try {
    // A failing readlink must refuse at once, never fall back to a runner in the working directory.
    await Deno.writeTextFile(`${bin}/readlink`, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const failure = await invokeHook(
      preToolUse("list_labels", {}),
      `${bin}:${Deno.env.get("PATH")}`,
    );
    assertEquals(failure.code, 2);
    assertEquals(failure.stdout, "");
    assertStringIncludes(failure.stderr, "the hook script path could not be resolved");
  } finally {
    await Deno.remove(bin, { recursive: true });
  }
});

Deno.test("Codex Gmail hook refuses with exit 2 when the shared runner cannot read stdin", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // Reading a directory as stdin fails inside the runner, before its own safety fallback.
    const { code, stdout, stderr } = await new Deno.Command("bash", {
      args: ["-c", '"$0" < "$1"', hook, dir],
      env: { WJT_SURFACE: "codex" },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(code, 2);
    assertEquals(new TextDecoder().decode(stdout), "");
    assertStringIncludes(new TextDecoder().decode(stderr), "safety guard could not run");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Codex Gmail hook refuses with exit 2 when the shared runner cannot start", async () => {
  const dir = await Deno.makeTempDir();
  try {
    // A copy of the entry script with no lib/run_hook.sh beside it.
    const copy = `${dir}/block-codex-gmail-write.sh`;
    await Deno.copyFile(hook, copy);
    await Deno.chmod(copy, 0o755);
    const child = new Deno.Command(copy, {
      env: { WJT_SURFACE: "codex" },
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
    await sendPayload(child, preToolUse("list_labels", {}));
    const { code, stdout, stderr } = await child.output();
    assertEquals(code, 2);
    assertEquals(new TextDecoder().decode(stdout), "");
    const text = new TextDecoder().decode(stderr);
    assertStringIncludes(text, "safety guard could not run");
    assertStringIncludes(text, "the shared hook runner exited 127");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

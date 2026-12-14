import { assertEquals } from "@std/assert";
import { checkCodexGmailWrite } from "../hooks/lib/check_codex_gmail_write.ts";
import type { GmailWriteDecision } from "../hooks/lib/check_gmail_write.ts";

// Codex's tool registry uses the first spelling; its before-call hook event can carry the second.
const registryPrefix = "mcp__codex_apps__gmail_";
const hookPrefix = "mcp__codex_apps__gmail__";
const id = "fixture-message";
const draft = {
  subject: "Fixture only",
  payload: { mime_type: "text/plain", body: { content: "Synthetic message" } },
};

/** Classify one operation under both spellings, which must always agree. */
function classify(name: string, input: unknown): GmailWriteDecision {
  const decision = checkCodexGmailWrite(registryPrefix + name, input);
  assertEquals(checkCodexGmailWrite(hookPrefix + name, input), decision, hookPrefix + name);
  return decision;
}

const pluginFixtures: [string, unknown, GmailWriteDecision][] = [
  ["apply_labels_to_emails", { message_ids: [id], add_label_names: ["Project"] }, "allow"],
  ["archive_emails", { thread_ids: ["fixture-thread"] }, "allow"],
  ["batch_modify_email", { message_ids: [id], add_labels: ["IMPORTANT"] }, "allow"],
  ["batch_read_email", { message_ids: [id] }, "allow"],
  ["batch_read_email_threads", { thread_ids: ["fixture-thread"], max_messages: 1 }, "allow"],
  ["bulk_label_matching_emails", { query: "is:unread", label_name: "Project" }, "allow"],
  ["create_draft", draft, "allow"],
  ["create_label", { name: "Project" }, "allow"],
  ["delete_emails", { message_ids: [id] }, "trash"],
  ["forward_emails", { message_ids: [id], to: "" }, "deny"],
  ["get_profile", {}, "allow"],
  ["list_drafts", { max_results: 1 }, "allow"],
  ["list_labels", {}, "allow"],
  ["read_attachment", { message_id: id, attachment_id: "fixture-attachment" }, "allow"],
  ["read_email", { message_id: id, format: "metadata" }, "allow"],
  ["read_email_thread", { thread_id: "fixture-thread" }, "allow"],
  ["search_email_ids", { query: "is:unread", max_results: 1 }, "allow"],
  ["search_emails", { query: "is:unread", max_results: 1 }, "allow"],
  ["send_draft", { draft_id: "fixture-draft" }, "deny"],
  ["send_email", { ...draft, to: "" }, "deny"],
  ["update_draft", { draft_id: "fixture-draft", ...draft }, "allow"],
];

for (const [name, input, expected] of pluginFixtures) {
  Deno.test(`Codex Gmail classifier handles ${name}`, () => {
    assertEquals(classify(name, input), expected);
  });
}

Deno.test("Codex Gmail classifier routes every send to the shared refusal regardless of input", () => {
  for (const name of ["send_email", "send_draft", "forward_emails"]) {
    for (const input of [null, undefined, [], {}]) {
      assertEquals(classify(name, input), "deny");
    }
  }
});

Deno.test("Codex Gmail classifier distinguishes Trash additions, removals and nullable fields", () => {
  for (
    const [input, expected] of [
      [{ message_ids: [id], add_labels: ["IMPORTANT", "TRASH"] }, "trash"],
      [{ message_ids: [id], add_labels: ["TRASH"], remove_labels: ["TRASH"] }, "trash"],
      [{ message_ids: [id], add_labels: null, remove_labels: ["TRASH"] }, "allow"],
      [{ message_ids: [id], add_labels: ["IMPORTANT"], remove_labels: null }, "allow"],
    ] as const
  ) {
    assertEquals(classify("batch_modify_email", input), expected);
  }
  assertEquals(
    classify("apply_labels_to_emails", {
      message_ids: [id],
      add_label_names: ["Project", "Trash"],
      create_missing_labels: false,
    }),
    "trash",
  );
  assertEquals(
    classify("apply_labels_to_emails", {
      message_ids: [id],
      remove_label_names: ["Trash"],
    }),
    "allow",
  );
  assertEquals(
    classify("bulk_label_matching_emails", {
      query: "is:read",
      label_name: "Trash",
    }),
    "trash",
  );
});

Deno.test("Codex Gmail classifier denies unreadable or unsupported safety input", () => {
  for (
    const input of [
      null,
      [],
      {},
      { message_ids: "fixture-message", add_labels: ["TRASH"] },
      { message_ids: [id], add_labels: "TRASH" },
      { message_ids: [id], addLabelIds: ["TRASH"] },
      { message_ids: [id], add_labels: ["IMPORTANT"], remove_labels: ["TRASH", false] },
    ]
  ) {
    assertEquals(classify("batch_modify_email", input), "deny");
  }
  assertEquals(classify("delete_emails", {}), "deny");
  assertEquals(checkCodexGmailWrite(undefined, {}), "deny");
  assertEquals(checkCodexGmailWrite("mcp__gmail__send_email", {}), "unrelated");
  assertEquals(checkCodexGmailWrite("mcp__codex_apps__google_drive_list_files", {}), "unrelated");
});

Deno.test("Codex Gmail classifier ignores empty archive thread IDs as the connector does", () => {
  const archive = "archive_emails";
  assertEquals(classify(archive, { thread_ids: ["", "fixture-thread"] }), "allow");
  assertEquals(classify(archive, { thread_ids: [""] }), "allow");
  for (const thread_ids of [undefined, null, "fixture-thread", ["fixture-thread", 7], [null]]) {
    assertEquals(classify(archive, { thread_ids }), "deny");
  }
});

Deno.test("Codex Gmail classifier refuses operations it does not know under either spelling", () => {
  for (
    const name of ["", "unknown", "constructor", "list_sending_addresses", "set_label_color"]
  ) {
    for (const input of [null, [], {}, draft]) assertEquals(classify(name, input), "deny");
  }
});

Deno.test("Codex Gmail classifier removes one exact prefix and never trims a third underscore", () => {
  assertEquals(checkCodexGmailWrite("mcp__codex_apps__gmail__create_draft", draft), "allow");
  assertEquals(checkCodexGmailWrite("mcp__codex_apps__gmail___create_draft", draft), "deny");
  // The operation is never inferred from a suffix or from a different namespace.
  assertEquals(checkCodexGmailWrite("mcp__codex_apps__gmail__x_create_draft", draft), "deny");
  for (
    const tool of [
      "mcp__codex_apps__gmailcreate_draft",
      "mcp__codex_apps__gmail2__create_draft",
      "mcp__codex_apps_gmail__create_draft",
      "MCP__codex_apps__gmail__create_draft",
    ]
  ) {
    assertEquals(checkCodexGmailWrite(tool, draft), "unrelated", tool);
  }
});

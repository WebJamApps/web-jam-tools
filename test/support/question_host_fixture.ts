/** One Director conversation as each supported coordinator records it. */
import { assert } from "@std/assert";
import { join } from "@std/path";
import { readAgyConversation } from "../../src/director/human_messages.ts";
import { invocationDigest } from "../../src/director/invocation.ts";
import type { DirectorOptions } from "../../src/director/run.ts";
import { ClaudeSession } from "./claude_fixture.ts";
import { type DirectorFixture, SESSION_A } from "./director_fixture.ts";

export const QUESTION_HOSTS = ["codex", "claude-code", "agy"] as const;
export type QuestionHostTool = typeof QUESTION_HOSTS[number];

export interface QuestionHost {
  options: DirectorOptions;
  /** Josh's reply, as the host saves it. Returns its message id. */
  say(text: string): Promise<string>;
  /** The coordinator's message to Josh. */
  show(text: string): Promise<unknown>;
}

/** Start a coordinator on `args`, the text that follows the Director command. */
export async function questionHost(
  tool: QuestionHostTool,
  fx: DirectorFixture,
  args: string,
  extra: Partial<DirectorOptions> = {},
): Promise<QuestionHost> {
  if (tool === "claude-code") {
    const claude = new ClaudeSession(fx, SESSION_A);
    await claude.start(args);
    return {
      options: claude.options(extra),
      say: async (text) => {
        const id = await claude.sayMidTurn(text);
        await claude.call();
        return id;
      },
      show: (text) => claude.reply([{ type: "text", text }]),
    };
  }
  await fx.session(SESSION_A);
  if (tool === "codex") {
    await fx.invocation(SESSION_A, args);
    return {
      options: fx.options(SESSION_A, extra),
      say: (text) => fx.human(SESSION_A, text),
      show: (text) => fx.shown(SESSION_A, text),
    };
  }

  const home = fx.env(SESSION_A).HOME, agy = join(home, ".gemini/antigravity-cli");
  const logs = join(agy, "brain", SESSION_A, ".system_generated/logs");
  await Deno.mkdir(logs, { recursive: true });
  const transcript = join(logs, "transcript.jsonl"), history = join(agy, "history.jsonl");
  let step = 0;
  const append = (path: string, row: unknown) =>
    Deno.writeTextFile(path, JSON.stringify(row) + "\n", { append: true });
  const say = async (text: string) => {
    const id = step++, at = new Date().toISOString();
    await append(transcript, {
      step_index: id,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      conversationId: SESSION_A,
      created_at: at,
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
    });
    await append(history, { conversationId: SESSION_A, timestamp: at, text });
    return String(id);
  };
  await say(`/director ${args}`);
  const readConversation = async () =>
    readAgyConversation(SESSION_A, await Deno.readTextFile(transcript), home, {
      historyRaw: await Deno.readTextFile(history),
    });
  return {
    options: fx.options(SESSION_A, {
      readConversation,
      readInvocation: async () => {
        const first = (await readConversation()).find((message) => "josh" in message);
        assert(first && "josh" in first);
        return {
          sessionId: SESSION_A,
          messageId: first.josh.messageId,
          timestamp: first.josh.timestamp,
          digest: await invocationDigest(first.josh.text),
          arguments: args,
        };
      },
      ...extra,
    }),
    say,
    show: (text) =>
      append(transcript, {
        step_index: step++,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        model: "gemini-4-neon-high",
        conversationId: SESSION_A,
        created_at: new Date().toISOString(),
        content: text,
      }),
  };
}

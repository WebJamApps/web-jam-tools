import { dirname, join } from "@std/path";
import { emptyHistory } from "../fixtures/agent_messages.ts";
import {
  type AgyIdentityRecord,
  identityDirForRecordPath,
  publishAgyIdentity,
  type PublishAgyIdentityInput,
  type PublishAgyIdentityOptions,
  type PublishAgyIdentityResult,
  verifyAgyIdentity,
  type VerifyAgyIdentityOptions,
  type VerifyAgyIdentityResult,
} from "../../hooks/lib/agy_identity.ts";

export const FIXED_IDENTITY_TIME = "2026-12-15T12:00:00.000Z";

export const CANONICAL_ALPHA: AgyIdentityRecord = {
  conversationId: "alpha",
  modelName: "gemini-4-carbon-high",
  transcriptPath: "/tmp/alpha.jsonl",
  timestamp: FIXED_IDENTITY_TIME,
};

export const CANONICAL_BETA: AgyIdentityRecord = {
  conversationId: "beta",
  modelName: "claude-sonnet-5-5-high",
  transcriptPath: "/tmp/beta.jsonl",
  timestamp: FIXED_IDENTITY_TIME,
};

export interface AgyIdentityFixture {
  root: string;
  home: string;
  recordPath: string;
  identityDir: string;
  publish: (
    input: PublishAgyIdentityInput,
    options?: Partial<PublishAgyIdentityOptions>,
  ) => Promise<PublishAgyIdentityResult>;
  verify: (
    options?: Partial<VerifyAgyIdentityOptions>,
  ) => Promise<VerifyAgyIdentityResult>;
  envFor: (
    identity: { conversationId?: string; modelName?: string; transcriptPath?: string },
    extra?: Record<string, string>,
  ) => Record<string, string>;
  writeRawIdentity: (
    conversationId: string,
    content: string,
    mode?: number,
  ) => Promise<string>;
}

export async function writeAgyHumanTranscript(
  root: string,
  conversationId: string,
  userMessage = "run tests",
): Promise<string> {
  const transcriptPath = join(
    root,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  await Deno.mkdir(dirname(transcriptPath), { recursive: true });
  await Deno.writeTextFile(
    transcriptPath,
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      step_index: 0,
      created_at: FIXED_IDENTITY_TIME,
      content: `<USER_REQUEST>\n${userMessage}\n</USER_REQUEST>`,
    }) + "\n",
  );
  return transcriptPath;
}

export async function writeAgyHelperTranscript(
  root: string,
  parentId: string,
  helperId: string,
  parentMessage = "run tests",
  helperPrompt = "delegated helper task",
): Promise<{ parentTranscriptPath: string; helperTranscriptPath: string }> {
  const parentTranscriptPath = join(
    root,
    "brain",
    parentId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  await Deno.mkdir(dirname(parentTranscriptPath), { recursive: true });
  await Deno.writeTextFile(
    parentTranscriptPath,
    [
      JSON.stringify({
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        step_index: 0,
        created_at: FIXED_IDENTITY_TIME,
        content: `<USER_REQUEST>\n${parentMessage}\n</USER_REQUEST>`,
      }),
      JSON.stringify({
        type: "TOOL_RESPONSE",
        step_index: 1,
        created_at: FIXED_IDENTITY_TIME,
        content: `Created the following subagents:\n${
          JSON.stringify({ conversationId: helperId })
        }`,
      }),
    ].join("\n") + "\n",
  );

  const helperTranscriptPath = join(
    root,
    "brain",
    helperId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  const helperMessagesDir = join(
    root,
    "brain",
    helperId,
    ".system_generated",
    "messages",
  );
  await Deno.mkdir(dirname(helperTranscriptPath), { recursive: true });
  await Deno.mkdir(helperMessagesDir, { recursive: true });
  await Deno.writeTextFile(
    helperTranscriptPath,
    JSON.stringify({
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      step_index: 0,
      created_at: FIXED_IDENTITY_TIME,
      content: `<USER_REQUEST>\n${helperPrompt}\n</USER_REQUEST>`,
    }) + "\n",
  );
  await Deno.writeTextFile(
    join(helperMessagesDir, "creation.json"),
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
  return { parentTranscriptPath, helperTranscriptPath };
}

/**
 * Isolated scratch fixture for `hooks/lib/agy_identity.ts` tests.
 * Keeps the diagnostic log, its adjacent `.identities/` directory, and synthetic HOME strictly
 * inside a temporary directory and removes it after the test finishes.
 */
export async function withAgyIdentityFixture(
  fn: (fx: AgyIdentityFixture) => Promise<void>,
  defaultNow: () => Date = () => new Date(FIXED_IDENTITY_TIME),
): Promise<void> {
  const root = await Deno.makeTempDir({ prefix: "agy-identity-fx-" });
  const expectedUid = (await Deno.lstat(root)).uid;
  const home = join(root, "home");
  await Deno.mkdir(home, { recursive: true, mode: 0o700 });
  emptyHistory(home);
  const recordPath = join(root, "invocations.jsonl");
  const identityDir = identityDirForRecordPath(recordPath);

  const fx: AgyIdentityFixture = {
    root,
    home,
    recordPath,
    identityDir,
    publish: (input, options = {}) =>
      publishAgyIdentity(input, {
        recordPath,
        now: defaultNow,
        ...(expectedUid !== null ? { expectedUid } : {}),
        ...options,
      }),
    verify: (options = {}) =>
      verifyAgyIdentity({
        recordPath,
        now: defaultNow,
        env: () => undefined,
        ...options,
      }),
    envFor: (identity, extra = {}) => ({
      HOME: home,
      AGY_HOOK_RECORD_PATH: recordPath,
      ...(identity.conversationId !== undefined
        ? { AGY_CONVERSATION_ID: identity.conversationId }
        : {}),
      ...(identity.modelName !== undefined ? { AGY_MODEL_NAME: identity.modelName } : {}),
      ...(identity.transcriptPath !== undefined
        ? { AGY_TRANSCRIPT_PATH: identity.transcriptPath }
        : {}),
      ...extra,
    }),
    writeRawIdentity: async (conversationId, content, mode = 0o600) => {
      await Deno.mkdir(identityDir, { recursive: true, mode: 0o700 });
      await Deno.chmod(identityDir, 0o700);
      const filePath = join(identityDir, `${conversationId}.json`);
      await Deno.writeTextFile(filePath, content, { mode });
      await Deno.chmod(filePath, mode);
      return filePath;
    },
  };

  try {
    await fn(fx);
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
}

/** The reason an Opus fallback can pass over Neon without an allowance reading.
 * A missing model in a plan, or a coordinator's capacity judgment, is never permission. */
import { readAgentMessages, UncertainAuthorship } from "../../hooks/lib/agent_messages.ts";
import { readCodexSession } from "../../hooks/lib/codex_session_reader.ts";
import { readAgyRecord } from "./agy_session.ts";
import { readClaudeRecord } from "./claude_session.ts";
import { type HumanMessage, readHumanMessages, skillCallIn } from "./human_messages.ts";
import { invocationDigest, invocationMatchesScope, namesResume } from "./invocation.ts";
import type { RunRecord } from "./record.ts";
import type { DirectorOptions } from "./run.ts";
import { restrictionAllows } from "./urgent_selection.ts";

export interface NeonExclusion {
  digest: string;
  /** A worker restriction does not also prohibit Gemini reviews. */
  provider: boolean;
}

const mentionsProvider = /\b(?:gemini|neon)\b/i;
const EXCLUDE = /^(?:please )?(?:(?:do not|don['’]t) use|exclude) gemini(?: for this run)?[.!]?$/i;
const RESTORE = /^(?:please )?(?:allow|use) gemini again(?: for this run)?[.!]?$/i;
const REQUEST_EXCLUDE = /(?:^|[\s,;])(?:do not|don['’]t) use gemini[.!]?$/i;
const QUOTED = /"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g;
const PROHIBITION =
  /\b(?:do not|don['’]t|cannot|can['’]t|must not|mustn['’]t|should not|shouldn['’]t|will not|won['’]t|never|exclude|excluding|excluded|omit|omitting|skip|skipping|avoid|avoiding|forbid|forbidding|forbidden|disallow|disallowing|disallowed|disable|disabling|disabled|block|blocking|ban|banning|banned|stop using|without)\b|\b(?:no|not)\s+(?:gemini|neon)\b|\b(?:leave|keep)\s+(?:gemini|neon)\s+out\b/i;

const UNRELATED_UNCERTAIN_REASONS = new Set([
  "Original entry predates delivery coverage",
  "Cannot verify a unique delivery and original entry",
]);

function unrecognizedExclusion(text: string): boolean {
  const unquoted = text.replace(QUOTED, " ");
  return mentionsProvider.test(unquoted) && PROHIBITION.test(unquoted);
}

/** Expired delivery coverage or an unverified unrelated delivery cannot grant or lift an
 * exclusion. An older owner whose entire conversation never mentions this provider has no
 * bearing on this check. */
async function unrelatedHistory(owner: RunRecord["coordinator"], options: DirectorOptions) {
  const { sessionId, tool = "codex", invocation } = owner;
  const env = options.env ?? Deno.env.get;
  const raw = tool === "claude-code"
    ? (await readClaudeRecord(sessionId, env)).raw
    : tool === "agy"
    ? (await readAgyRecord(sessionId, env)).raw
    : (await readCodexSession({
      env: (name) => name === "CODEX_THREAD_ID" ? sessionId : env(name),
    })).text;
  const agentTool = tool === "claude-code" ? "claude" : tool === "agy" ? "agy" : "codex";
  const history = readAgentMessages(
    { tool: agentTool, session: sessionId },
    raw,
    env("HOME") ?? "",
  );
  if (history.kind !== "read") return false;
  const requests = history.turns.filter((t) => t.ref === invocation?.messageId);
  return requests.length === 1 &&
    (requests[0].kind === "human" ||
      (requests[0].kind === "uncertain" && UNRELATED_UNCERTAIN_REASONS.has(requests[0].reason))) &&
    history.turns.every((t) =>
      !mentionsProvider.test(t.text) &&
      (t.kind !== "uncertain" || UNRELATED_UNCERTAIN_REASONS.has(t.reason))
    );
}

type ExclusionEvent =
  | { kind: "request-exclude"; digest: string }
  | { kind: "request-unclear"; text: string }
  | { kind: "followup"; message: HumanMessage };

/** Reconstruct only an exact, unqualified operator exclusion. Follow the run across every
 * coordinator generation (both resumes and repeated work requests), stopping at the next skill
 * call in each session. A later explicit change invalidates the old plan and transfer assessment
 * even if the provider's balance was already unknown. */
export async function neonExclusion(
  record: RunRecord,
  options: DirectorOptions,
): Promise<NeonExclusion | undefined> {
  const sessions = new Map<string, HumanMessage[]>();
  const owners = [...record.previousCoordinators, record.coordinator];
  const events: ExclusionEvent[] = [];
  for (let i = 0; i < owners.length; ++i) {
    const owner = owners[i];
    const { sessionId, invocation, tool = "codex" } = owner;
    const successor = owners[i + 1];
    if (
      !invocation || owner.generation !== i + 1 ||
      (successor && (owner.endedAt !== successor.since ||
        !(Date.parse(invocation.timestamp) < Date.parse(successor.invocation!.timestamp))))
    ) {
      throw new Error("Cannot verify this run's model restrictions");
    }
    const key = tool + ":" + sessionId;
    let messages = sessions.get(key);
    if (!messages) {
      try {
        messages = await readHumanMessages({ sessionId, tool }, options);
      } catch (error) {
        if (
          successor && error instanceof UncertainAuthorship &&
          await unrelatedHistory(owner, options)
        ) continue;
        throw error;
      }
      sessions.set(key, messages);
    }
    const start = messages.findIndex((m) => m.messageId === invocation.messageId);
    if (start < 0 && successor && await unrelatedHistory(owner, options)) continue;
    const call = start < 0 ? null : skillCallIn(messages[start]);
    if (
      !call || call.name.split(":").at(-1) !== "director" ||
      (tool === "agy" && !call.text.trimStart().startsWith("/")) ||
      messages[start].timestamp !== invocation.timestamp ||
      messages.some((m, j) => j !== start && m.messageId === invocation.messageId) ||
      await invocationDigest(call.text) !== invocation.digest
    ) throw new Error("Cannot verify the Director request behind the model restrictions");
    if (!namesResume({ arguments: call.arguments }, record.runId, true)) {
      if (!invocationMatchesScope(call.arguments, record.scope)) {
        throw new Error("The operator's model scope no longer matches this run");
      }
      // The whole request has passed the scope parser. Only a final directive counts here.
      const trimmedArgs = call.arguments.trim();
      if (REQUEST_EXCLUDE.test(trimmedArgs)) {
        events.push({ kind: "request-exclude", digest: invocation.digest });
      } else if (unrecognizedExclusion(trimmedArgs)) {
        events.push({ kind: "request-unclear", text: call.text.trim() });
      }
    } else if (i === 0) {
      throw new Error("The original Director request is missing");
    }
    const next = successor?.invocation;
    for (const message of messages.slice(start + 1)) {
      if (
        skillCallIn(message) || next && Date.parse(message.timestamp) >= Date.parse(next.timestamp)
      ) break;
      if (!mentionsProvider.test(message.text)) continue;
      if (!(Date.parse(message.timestamp) >= Date.parse(invocation.timestamp))) {
        throw new Error("Cannot establish when the operator changed the model restrictions");
      }
      events.push({ kind: "followup", message });
    }
  }
  let excluded: string | undefined;
  let unclear: string | undefined;
  for (const event of events) {
    if (event.kind === "request-exclude") {
      unclear = undefined;
      excluded = event.digest;
      continue;
    }
    if (event.kind === "request-unclear") {
      unclear = `An unclear instruction may exclude Gemini or Neon: ${JSON.stringify(event.text)}`;
      continue;
    }
    const { message } = event;
    const text = message.text.trim();
    if (EXCLUDE.test(text)) {
      unclear = undefined;
      excluded = await invocationDigest(JSON.stringify({ runId: record.runId, message }));
    } else if (RESTORE.test(text)) {
      unclear = undefined;
      excluded = undefined;
    } else if (unrecognizedExclusion(text)) {
      unclear = `An unclear instruction may exclude Gemini or Neon: ${JSON.stringify(text)}`;
    } else if (
      excluded && /\b(?:allow|enable|use|instead|again)\b/i.test(text)
    ) {
      unclear = `A later instruction may change the Gemini restriction: ${JSON.stringify(text)}`;
    }
  }
  if (unclear) throw new Error(unclear);
  if (excluded) return { digest: excluded, provider: true };
  if (!restrictionAllows(record.scope, "Neon")) {
    const digest = await invocationDigest(
      JSON.stringify({ runId: record.runId, scope: record.scope }),
    );
    return { digest, provider: false };
  }
}

/** The reason an Opus fallback can pass over Neon without an allowance reading.
 * A missing model in a plan, or a coordinator's capacity judgment, is never permission. */
import { readAgentMessages, UncertainAuthorship } from "../../hooks/lib/agent_messages.ts";
import { readCodexSession } from "../../hooks/lib/codex_session_reader.ts";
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

/** Expired delivery coverage cannot grant or lift an exclusion. An older owner whose
 * entire conversation never mentions this provider has no bearing on this check. */
async function unrelatedHistory(owner: RunRecord["coordinator"], options: DirectorOptions) {
  const { sessionId, tool, invocation } = owner;
  const env = options.env ?? Deno.env.get;
  const claude = tool === "claude-code";
  const raw = claude ? (await readClaudeRecord(sessionId, env)).raw : (await readCodexSession({
    env: (name) => name === "CODEX_THREAD_ID" ? sessionId : env(name),
  })).text;
  const history = readAgentMessages(
    { tool: claude ? "claude" : "codex", session: sessionId },
    raw,
    env("HOME") ?? "",
  );
  if (history.kind !== "read") return false;
  const requests = history.turns.filter((t) => t.ref === invocation?.messageId);
  return requests.length === 1 && requests[0].kind === "uncertain" &&
    requests[0].reason === "Original entry predates delivery coverage" &&
    history.turns.every((t) =>
      !mentionsProvider.test(t.text) &&
      (t.kind !== "uncertain" || t.reason === "Original entry predates delivery coverage")
    );
}

/** Reconstruct only an exact, unqualified operator exclusion. Follow the original request through
 * resumes, stopping at the next skill call in each session. A later explicit change invalidates
 * the old plan and transfer assessment even if the provider's balance was already unknown. */
export async function neonExclusion(
  record: RunRecord,
  options: DirectorOptions,
): Promise<NeonExclusion | undefined> {
  const sessions = new Map<string, HumanMessage[]>();
  let excluded: string | undefined;
  const owners = [...record.previousCoordinators, record.coordinator];
  const followups: HumanMessage[][] = [];
  for (let i = owners.length - 1; i >= 0; --i) {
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
    const call = start < 0 ? null : skillCallIn(messages[start]);
    if (
      !call || call.name.split(":").at(-1) !== "director" ||
      messages[start].timestamp !== invocation.timestamp ||
      messages.some((m, j) => j !== start && m.messageId === invocation.messageId) ||
      await invocationDigest(call.text) !== invocation.digest
    ) throw new Error("Cannot verify the Director request behind the model restrictions");
    const next = successor?.invocation;
    const later: HumanMessage[] = [];
    for (const message of messages.slice(start + 1)) {
      if (
        skillCallIn(message) || next && Date.parse(message.timestamp) >= Date.parse(next.timestamp)
      ) break;
      if (!mentionsProvider.test(message.text)) continue;
      if (!(Date.parse(message.timestamp) >= Date.parse(invocation.timestamp))) {
        throw new Error("Cannot establish when the operator changed the model restrictions");
      }
      later.push(message);
    }
    followups.unshift(later);
    if (!namesResume({ ...invocation, sessionId, arguments: call.arguments }, record.runId, true)) {
      if (!invocationMatchesScope(call.arguments, record.scope)) {
        throw new Error("The operator's model scope no longer matches this run");
      }
      // The whole request has passed the scope parser. Only a final directive counts here.
      if (/(?:^|[\s,;])(?:do not|don['’]t) use gemini[.!]?$/i.test(call.arguments.trim())) {
        excluded = invocation.digest;
      }
      break;
    } else if (i === 0) {
      throw new Error("The original Director request is missing");
    }
  }
  let unclear = false;
  for (const message of followups.flat()) {
    const text = message.text.trim();
    if (EXCLUDE.test(text)) {
      unclear = false;
      excluded = await invocationDigest(JSON.stringify({ runId: record.runId, message }));
    } else if (RESTORE.test(text)) {
      unclear = false;
      excluded = undefined;
    } else if (
      excluded && /\b(?:allow|enable|use|instead|again)\b/i.test(text)
    ) {
      unclear = true;
    }
  }
  if (unclear) throw new Error("A later instruction may change the Gemini restriction");
  if (excluded) return { digest: excluded, provider: true };
  if (!restrictionAllows(record.scope, "Neon")) {
    const digest = await invocationDigest(
      JSON.stringify({ runId: record.runId, scope: record.scope }),
    );
    return { digest, provider: false };
  }
}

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
const CLARIFY = 'Send "Do not use Gemini." or "Use Gemini again." as a separate message.';
const NEGATIVE =
  /\b(?:not|no|don['’]t|cannot|can['’]t|mustn['’]t|shouldn['’]t|won['’]t|never|without|stop)\b/;
const RESTRICT =
  /\b(?:exclud(?:e|ing|ed)|omit(?:ting|ted)?|skip(?:ping|ped)?|avoid(?:ing|ed)?|forbid(?:ding|den)?|disallow(?:ing|ed)?|disabl(?:e|ing|ed)|block(?:ing|ed)?|ban(?:ning|ned)?)\b/;
// Match the object of a prohibition, not an unrelated instruction in the same message.
const PASSIVE =
  /(?:excluded|omitted|skipped|avoided|forbidden|disallowed|disabled|blocked|banned)\b/;
const MODEL_ACTION = /(?:be +)?(?:used|allowed|enabled|selected|assigned|available)\b/;
const TARGET =
  /(?:(?:ever|currently|temporarily|use|using|of|the|any|more|ask|allow|enable|select|choose|assign|delegate|dispatch|route|send|work|jobs?|tasks?|to|with|on|via) +)*/;
const PROHIBITION = new RegExp(
  `(?:${NEGATIVE.source}|${RESTRICT.source}) +${TARGET.source}${mentionsProvider.source}` +
    `|\\b(?:leave|keep) +${mentionsProvider.source} +out\\b` +
    `|${mentionsProvider.source} +(?:(?:is|are|should|must|will|be|still|currently) +)*` +
    `(?:${PASSIVE.source}|${NEGATIVE.source} +${MODEL_ACTION.source})`,
  "i",
);

const DELIVERY_GAPS = new Set([
  "Original entry predates delivery coverage",
  "Cannot verify a unique delivery and original entry",
]);

function unrecognizedExclusion(text: string): boolean {
  return PROHIBITION.test(text.replace(QUOTED, " ").replace(/\s+/g, " "));
}

/** Expired delivery coverage or an unverified unrelated delivery cannot grant or lift an
 * exclusion. An older owner whose entire conversation never mentions this provider has no
 * bearing on this check. */
async function recordDeliveryGap(
  owner: RunRecord["coordinator"],
  options: DirectorOptions,
  events: ExclusionEvent[],
): Promise<boolean> {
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
  // Only delivery attribution may be missing. A changed request is still invalid.
  if (
    !invocation || requests.length !== 1 || requests[0].kind === "agent" ||
    requests[0].time !== Date.parse(invocation.timestamp) ||
    await invocationDigest(requests[0].text) !== invocation.digest
  ) return false;
  const uncertain = history.turns.filter((t) => t.kind === "uncertain");
  if (!uncertain.length || uncertain.some((t) => !DELIVERY_GAPS.has(t.reason))) return false;
  if (history.turns.some((t) => mentionsProvider.test(t.text))) {
    events.push({ kind: "uncertain", error: new UncertainAuthorship(uncertain[0]) });
  }
  return true;
}

type ExclusionEvent =
  | { kind: "uncertain"; error: UncertainAuthorship }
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
      (successor && (!successor.invocation || owner.endedAt !== successor.since ||
        !(Date.parse(invocation.timestamp) < Date.parse(successor.invocation.timestamp))))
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
          await recordDeliveryGap(owner, options, events)
        ) continue;
        throw error;
      }
      sessions.set(key, messages);
    }
    const start = messages.findIndex((m) => m.messageId === invocation.messageId);
    if (start < 0 && successor && await recordDeliveryGap(owner, options, events)) continue;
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
  // A repeat or resume cannot settle an older gap. Only a verified directive can.
  let excluded: string | undefined;
  let unclear: Error | undefined;
  for (const event of events) {
    if (event.kind === "uncertain") {
      unclear = event.error;
      continue;
    }
    if (event.kind === "request-exclude") {
      unclear = undefined;
      excluded = event.digest;
      continue;
    }
    if (event.kind === "request-unclear") {
      unclear = new Error(
        `An unclear instruction may exclude Gemini or Neon: ${JSON.stringify(event.text)}`,
      );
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
      unclear = new Error(
        `An unclear instruction may exclude Gemini or Neon: ${JSON.stringify(text)}`,
      );
    } else if (
      excluded && /\b(?:allow|enable|use|instead|again)\b/i.test(text)
    ) {
      unclear = new Error(
        `A later instruction may change the Gemini restriction: ${JSON.stringify(text)}`,
      );
    }
  }
  if (unclear) {
    unclear.message += " " + CLARIFY;
    throw unclear;
  }
  if (excluded) return { digest: excluded, provider: true };
  if (!restrictionAllows(record.scope, "Neon")) {
    const digest = await invocationDigest(
      JSON.stringify({ runId: record.runId, scope: record.scope }),
    );
    return { digest, provider: false };
  }
}

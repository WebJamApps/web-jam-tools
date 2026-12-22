/** Direct human force-push authorization, read from a verified coordinator rollout. */
import { type HumanMessage, humanMessages } from "./human_messages.ts";
import { addApprovalRef, consumeApproval, type RunRecord } from "./record.ts";
import { readRun, saveRecord, type StoreOptions } from "./store.ts";
export interface ForceTarget {
  repository: string;
  number: number;
  branch: string;
  uniquePrNumber: boolean;
  uniqueShortRepository: boolean;
  uniqueBranch: boolean;
}
export interface HumanImperative {
  sessionId: string;
  messageId: string;
  timestamp: string;
}

/** Recognize one unambiguous imperative naming the current PR or exact branch. */
export function authorizesForcePush(text: string, target: ForceTarget): boolean {
  let body = text.trim().replace(/[.!?]+$/, "").trim();
  for (;;) {
    const next = body.replace(
      /^(?:yes[,:]?\s+|please\s+|could you\s+|can you\s+|go ahead and\s+)/i,
      "",
    );
    if (next === body) break;
    body = next;
  }
  const match = /^force(?:\s+|-)push\s+(.+)$/i.exec(body);
  if (!match) return false;
  let named = match[1].trim().replace(/\s+(?:please|now)$/i, "").trim();
  named = named.replace(/^(?:the\s+)?/i, "");
  const repo = target.repository.toLowerCase();
  const number = String(target.number);
  const lower = named.toLowerCase();
  const prForms = [
    `${repo}#${number}`,
    `https://github.com/${repo}/pull/${number}`,
    `https://github.com/${repo}/pull/${number}/`,
  ];
  if (target.uniquePrNumber) {
    prForms.push(
      `pr ${number}`,
      `pr #${number}`,
      `pull request ${number}`,
      `pull request #${number}`,
      `#${number}`,
      number,
    );
  }
  if (target.uniqueShortRepository) prForms.push(`${repo.split("/")[1]}#${number}`);
  if (prForms.includes(lower)) return true;
  return target.uniqueBranch &&
    (named === target.branch || named === `branch ${target.branch}` ||
      named === `refs/heads/${target.branch}`);
}

/** Read only the final direct user message; other turns never supply authority. */
export function latestForceImperative(
  messages: string | HumanMessage[],
  sessionId: string,
  target: ForceTarget,
): HumanImperative {
  const last = (typeof messages === "string" ? humanMessages(messages) : messages).at(-1);
  if (!last) throw new Error("No direct human force-push request");
  if (!authorizesForcePush(last.text, target)) {
    throw new Error("The human request does not authorize this force push");
  }
  return { sessionId, messageId: last.messageId, timestamp: last.timestamp };
}

async function receiptId(imperative: HumanImperative): Promise<string> {
  const bytes = new TextEncoder().encode(`${imperative.sessionId}\u0000${imperative.messageId}`);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return `force-${
    Array.from(new Uint8Array(hash), (value) => value.toString(16).padStart(2, "0")).join("")
  }`;
}

/** Refuse a previously consumed human request; caller holds the run lock. */
export async function assertForceImperativeUnused(
  runId: string,
  imperative: HumanImperative,
  options: StoreOptions = {},
): Promise<void> {
  const read = await readRun(runId, options);
  if (!("record" in read) || read.record.coordinator.sessionId !== imperative.sessionId) {
    throw new Error("The force-push run or coordinator cannot be verified");
  }
  const id = await receiptId(imperative);
  if (read.record.approvals.some((item) => item.id === id)) {
    throw new Error("This force-push request was already used");
  }
}

/** Record consumption in the durable run record before the push; caller holds its lock. */
export async function consumeForceImperative(
  runId: string,
  imperative: HumanImperative,
  target: string,
  options: StoreOptions = {},
): Promise<void> {
  await assertForceImperativeUnused(runId, imperative, options);
  const read = await readRun(runId, options);
  if (!("record" in read)) throw new Error("The force-push run cannot be read");
  const now = new Date().toISOString();
  const id = await receiptId(imperative);
  const recorded = addApprovalRef(read.record, {
    id,
    action: "force-push",
    target,
    scope: "force-push",
    sessionId: imperative.sessionId,
    recordedAt: now,
  });
  const next: RunRecord = { ...consumeApproval(recorded, id, now), updatedAt: now };
  delete next.monitorWait;
  await saveRecord(next, options);
}

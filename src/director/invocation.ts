/** Bind each run to the human Director invocation that created or explicitly resumed it. */
import { latestHumanSkillCall, readHumanMessages } from "./human_messages.ts";
import type { CoordinatorCheckOptions, CoordinatorIdentity } from "./identity.ts";
import type { RunScope } from "./record.ts";
import { ACTIVE_REPOS, REPO_OWNER } from "../shared/repos.ts";
import {
  concernsPullRequests,
  leadingRepository,
  parsePullRequestInvocation,
  quotesDirectorCommand,
} from "./pull_request_invocation.ts";
import { parseUrgentInvocation, sameRestriction, sameSelection } from "./urgent_selection.ts";

export interface DirectorInvocation {
  sessionId: string;
  messageId: string;
  timestamp: string;
  digest: string;
  arguments: string;
}

export async function invocationDigest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readDirectorInvocation(
  identity: CoordinatorIdentity,
  options: CoordinatorCheckOptions = {},
): Promise<DirectorInvocation> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (env("WJT_UNATTENDED") === "1") {
    throw new Error("An unattended session cannot authorize a Director run");
  }
  const current = env(identity.tool === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID");
  const call = latestHumanSkillCall(await readHumanMessages(identity, { env }));
  if (
    current !== identity.sessionId || !call ||
    call.name.split(":").at(-1) !== "director" || call.cancelled
  ) {
    throw new Error("The current human Director invocation is missing, changed or cancelled");
  }
  // A watcher left over from before Josh's latest request does not act for that request.
  if (identity.tool === "claude-code" && call.beforeCall !== true) {
    throw new Error("This command started before the current Director request");
  }
  const digest = await invocationDigest(call.text);
  return {
    sessionId: identity.sessionId,
    messageId: call.messageId,
    timestamp: call.timestamp,
    digest,
    arguments: call.arguments,
  };
}

export function sameInvocation(a: DirectorInvocation, b: DirectorInvocation): boolean {
  return a.sessionId === b.sessionId && a.messageId === b.messageId &&
    a.timestamp === b.timestamp && a.digest === b.digest;
}

/** Words after "epic 2352 in" that say how to work it, not where it is. */
const NOT_A_PLACE = /^(?:full|order|parallel|progress|sequence|turn)\b/i;
const EPIC_PLACE = new RegExp(
  "\\bepic(\\s+#?\\d+)?[\\s,]+(?:(?:(in|from|at)|for|on|of)\\s+)?(the\\s+)?" +
    "<?(?:(?:https?:\\/\\/)?(?:www\\.)?github\\.com\\/)?(\\S.*)",
  "is",
);

/**
 * The repository that an Epic request names but Director does not support, such as another owner's
 * copy. Josh has to say which one he means. A free-text description names none.
 */
export function unsupportedEpicRepository(args: string): string | undefined {
  const supported = new Set(ACTIVE_REPOS.map((repo) => repo.toLowerCase()));
  // Another owner's copy of a supported repository is never a description, wherever it stands.
  for (
    const [, owner, repo] of args.matchAll(
      /(?:^|[\s("'`<,]|github\.com\/)(?!(?:www\.)?github\.com\/)([\w.-]+)\/([\w-]+(?:\.[\w-]+)*)/gi,
    )
  ) {
    if (supported.has(repo.toLowerCase()) && owner.toLowerCase() !== REPO_OWNER.toLowerCase()) {
      return `${owner}/${repo}`;
    }
  }
  const place = EPIC_PLACE.exec(args);
  if (!place) return;
  const [, number, inside, article, rest] = place;
  // A supported name, or an issue that the scope check compares itself.
  if (leadingRepository(rest) || /^[\w.-]+\/[\w.-]+(?:#|\/(?:issues|pull)\/)\d/.test(rest)) return;
  const name = /^[\w.-]+\/[\w.-]*\w/.exec(rest)?.[0];
  if (name && (inside || (number && /^[\s.,;:!?)>/]*$/.test(rest.slice(name.length))))) return name;
  // "epic 2352 in unknown-repo" names a place, but "in the design" describes one.
  const words = /^[^,;:!?()\n]*?(?=\.(?:\s|$)|\s-|[,;:!?()\n]|$)/.exec(rest)?.[0].trim() ?? "";
  return number && inside?.toLowerCase() === "in" && !NOT_A_PLACE.test(rest) &&
      (!article || /\brepo(?:sitory)?$/i.test(words))
    ? words
    : undefined;
}

/** Reject explicit contradictions without guessing what a free-text Epic description means. */
export function invocationMatchesScope(args: string, scope: RunScope): boolean {
  if (quotesDirectorCommand(args)) return false;
  if (scope.kind === "prs") {
    try {
      const parsed = parsePullRequestInvocation(args);
      return parsed.repository.toLowerCase() === scope.repository.toLowerCase() &&
        parsed.order === scope.order;
    } catch {
      return false;
    }
  }
  // A pull request list, even one that cannot be read, never starts an Epic or Urgent run.
  if (concernsPullRequests(args)) return false;
  if (scope.kind === "epic" && unsupportedEpicRepository(args)) return false;
  if (scope.kind === "urgent" && scope.selection) {
    // The saved filter and worker restriction must be exactly what the human typed.
    try {
      const parsed = parseUrgentInvocation(args);
      return parsed.kind === "selected" &&
        parsed.repository.toLowerCase() === scope.repository.toLowerCase() &&
        sameSelection(parsed.selection, scope.selection) &&
        sameRestriction(parsed.workerRestriction, scope.workerRestriction);
    } catch {
      return false;
    }
  }
  const text = args.trim().toLowerCase();
  const leading = text.replace(
    /^(?:(?:work on|work|run|start|coordinate)\s+)?(?:(?:the|an?|that)\s+)?/,
    "",
  );
  const urgent = /^urgent(?:\s+issues?)?(?:\s|$)/.test(leading);
  const epic = /^epic(?:\s|$)/.test(leading);
  if (
    (urgent && scope.kind !== "urgent") || (epic && scope.kind !== "epic") ||
    (scope.kind === "urgent" && !urgent) ||
    /https?:\/\/(?:www\.)?github\.com\/[^\s/]+\/[^\s/]+\/issues\/?(?:[?#\s]|$)/i.test(text)
  ) return false;
  const expected = scope.repository.toLowerCase();
  const short = expected.split("/")[1];
  if (urgent) {
    // An unfiltered Urgent run must never silently widen a filtered URL or other qualifiers.
    const selected = leading.replace(/^urgent(?:\s+issues?)?\s*(?:(?:in|for)\s+)?/, "").trim();
    const named = leadingRepository(selected);
    if (
      selected && selected !== expected && selected !== short &&
      (named?.repository.toLowerCase() !== expected || named.rest.trim())
    ) return false;
  }
  const urls = text.matchAll(
    /https:\/\/github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)\/issues\/([1-9][0-9]*)(?=$|[\s/?#.,;!])/g,
  );
  for (const url of urls) {
    if (url[1] !== expected || (scope.kind === "epic" && Number(url[2]) !== scope.epic)) {
      return false;
    }
  }
  const epicNumber = /^epic\s+#?([1-9][0-9]*)(?=$|[\s,.;!?])/.exec(leading)?.[1];
  if (epicNumber && scope.kind === "epic" && Number(epicNumber) !== scope.epic) return false;
  const refs = [
    ...text.matchAll(/(?:^|\s)([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?#([1-9][0-9]*))(?=$|[\s,.;!?])/g),
  ];
  for (const ref of refs) {
    const named = ref[1].slice(0, ref[1].lastIndexOf("#"));
    if (named !== expected && named !== short) return false;
    if (scope.kind === "epic" && Number(ref[2]) !== scope.epic) return false;
  }
  if (epic) {
    const named = leadingRepository(
      leading.replace(/^epic\s+(?:#?\d+[\s,]+)?(?:in\s+)?(?:the\s+)?/, ""),
    );
    if (named && named.repository.toLowerCase() !== expected) return false;
  }
  return true;
}

/** A new session/invocation must expressly resume the selected run; bare resume is unique-only. */
export function namesResume(
  invocation: DirectorInvocation,
  runId: string,
  unique: boolean,
): boolean {
  const match = /^resume(?:\s+([^\s]+))?\s*$/i.exec(invocation.arguments.trim());
  return !!match && (match[1] ? match[1] === runId : unique);
}

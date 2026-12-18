/**
 * src/director/identity.ts — the coordinator check in "Both surfaces"
 * (`~/Dropbox/web-jam-llms/Token_Savings/astra-epic-urgent-issues-design.md`).
 *
 * Before a run is started, resumed or changed, the running model is read from the current Codex
 * turn, matched to the author roster and checked against the permitted coordinators. A missing,
 * ambiguous or ineligible identity refuses before anything is read or written, so the queue and
 * GitHub stay untouched. Worker sessions — anything not started by a person in the Codex TUI —
 * cannot coordinate.
 */
import {
  isAgySession,
  readCodexIdentity,
  type RunningModelOptions,
} from "../shared/codex_running_model.ts";
import { isHumanStartedCodexMeta } from "../../hooks/lib/codex_session_reader.ts";

/** Roster entries that may coordinate a Director run. A later model is added here, by name. */
export const PERMITTED_COORDINATORS: readonly string[] = ["GPT-6.3 Astra"];

export type RefusalKind = "missing" | "ambiguous" | "ineligible" | "conflict" | "unreadable";

/** A refused Director action. Nothing was written when one is thrown. */
export class DirectorRefusal extends Error {
  constructor(readonly kind: RefusalKind, message: string) {
    super(message);
    this.name = "DirectorRefusal";
  }
}

/** The verified coordinator: the Codex session id and the roster name of its newest turn. */
export interface CoordinatorIdentity {
  sessionId: string;
  author: string;
  rosterName: string;
}

export interface CoordinatorCheckOptions extends RunningModelOptions {
  permitted?: readonly string[];
}

function classify(error: unknown): DirectorRefusal {
  const message = error instanceof Error ? error.message : String(error);
  if (/Two author roster entries|Multiple session files/.test(message)) {
    return new DirectorRefusal("ambiguous", `The coordinator's identity is ambiguous: ${message}`);
  }
  if (/has no author roster entry/.test(message)) {
    return new DirectorRefusal("ineligible", `The coordinator is not on the roster: ${message}`);
  }
  return new DirectorRefusal("missing", `The coordinator's identity cannot be read: ${message}`);
}

/**
 * Verify that this session may coordinate a Director run. Throws a {@link DirectorRefusal} for a
 * missing, ambiguous or ineligible identity, including a session another tool also claims.
 */
export async function verifyCoordinator(
  options: CoordinatorCheckOptions = {},
): Promise<CoordinatorIdentity> {
  const env = options.env ?? ((name: string) => Deno.env.get(name));
  if (!env("CODEX_THREAD_ID")) {
    throw new DirectorRefusal(
      "missing",
      "Director runs only in a Codex session; CODEX_THREAD_ID is unset",
    );
  }
  // A worker started from the coordinator's shell inherits CODEX_THREAD_ID, so another tool's
  // own markers mean the Codex id is not this session's.
  const otherTools = [
    env("CLAUDECODE") || env("CLAUDE_CODE_SESSION_ID") ? "Claude Code" : "",
    isAgySession({ ...options, env }) ? "Antigravity" : "",
  ].filter(Boolean);
  if (otherTools.length > 0) {
    throw new DirectorRefusal(
      "ambiguous",
      `Codex and ${otherTools.join(" and ")} both claim this session; a worker cannot coordinate`,
    );
  }
  let identity;
  try {
    identity = await readCodexIdentity({ ...options, env });
  } catch (error) {
    throw classify(error);
  }
  if (!isHumanStartedCodexMeta(identity.sessionMeta)) {
    throw new DirectorRefusal(
      "ineligible",
      `Session ${identity.threadId} was not started by Josh in Codex; worker and helper sessions cannot coordinate a Director run`,
    );
  }
  const permitted = options.permitted ?? PERMITTED_COORDINATORS;
  if (!permitted.includes(identity.rosterName)) {
    throw new DirectorRefusal(
      "ineligible",
      `${identity.author} may not coordinate a Director run; permitted: ${permitted.join(", ")}`,
    );
  }
  return { sessionId: identity.threadId, author: identity.author, rosterName: identity.rosterName };
}

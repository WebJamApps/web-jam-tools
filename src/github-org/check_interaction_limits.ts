/**
 * src/github-org/check_interaction_limits.ts — web-jam-tools#2075
 *
 * Reads WebJamApps GitHub organization interaction limits via read-only `gh api`,
 * warns when missing, weaker than `collaborators_only`, or within 14 days of expiry,
 * and always exits 0 so `agents` startup is never blocked.
 *
 * Design reference:
 *   ~/Dropbox/web-jam-llms/Access_Controls/github-public-repo-spam-protection-design.md
 *   ("Startup expiry warning", "Closed literal case list for `check_interaction_limits.ts`").
 */

export const RUNBOOK_PATH =
  "~/Dropbox/web-jam-llms/Access_Controls/github-spam-protection-runbook.md";
export const ORG_NAME = "WebJamApps";
export const REQUIRED_LIMIT = "collaborators_only";
export const WARNING_THRESHOLD_DAYS = 14;
export const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface InteractionLimitsEvaluation {
  status: "ok" | "warning" | "error";
  limit?: string;
  origin?: string;
  expiresAtStr?: string;
  expiresAt?: Date;
  diffMs?: number;
  daysRemaining?: number;
  isExpired?: boolean;
  message?: string;
}

interface RawInteractionLimitsPayload {
  limit?: unknown;
  origin?: unknown;
  expires_at?: unknown;
}

function formatRunbookPointer(): string {
  return `Follow the runbook at ${RUNBOOK_PATH}`;
}

export function evaluateInteractionLimits(
  rawStdout: string,
  now: Date = new Date(),
): InteractionLimitsEvaluation {
  const trimmed = rawStdout.trim();
  if (trimmed === "") {
    return {
      status: "warning",
      message:
        `warning: no GitHub organization interaction limit is active on ${ORG_NAME}. ${formatRunbookPointer()}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      status: "error",
      message:
        `warning: could not parse GitHub organization interaction-limits response for ${ORG_NAME}. ${formatRunbookPointer()}`,
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      status: "error",
      message:
        `warning: could not parse GitHub organization interaction-limits response for ${ORG_NAME}. ${formatRunbookPointer()}`,
    };
  }

  const obj = parsed as RawInteractionLimitsPayload;
  if (obj.limit === undefined || obj.limit === null || obj.limit === "") {
    return {
      status: "warning",
      message:
        `warning: no GitHub organization interaction limit is active on ${ORG_NAME}. ${formatRunbookPointer()}`,
    };
  }

  if (typeof obj.limit !== "string") {
    return {
      status: "error",
      message:
        `warning: could not parse GitHub organization interaction-limits response for ${ORG_NAME}. ${formatRunbookPointer()}`,
    };
  }

  const limit = obj.limit;
  const origin = typeof obj.origin === "string" ? obj.origin : undefined;

  if (limit !== REQUIRED_LIMIT) {
    return {
      status: "warning",
      limit,
      origin,
      message:
        `warning: ${ORG_NAME} GitHub interaction limit is '${limit}' instead of '${REQUIRED_LIMIT}'. ${formatRunbookPointer()}`,
    };
  }

  if (typeof obj.expires_at !== "string" || obj.expires_at.trim() === "") {
    return {
      status: "warning",
      limit,
      origin,
      message:
        `warning: ${ORG_NAME} GitHub interaction limit (${REQUIRED_LIMIT}) has a missing expiry date. ${formatRunbookPointer()}`,
    };
  }

  const expiresAtStr = obj.expires_at.trim();
  const expiresAt = new Date(expiresAtStr);
  if (isNaN(expiresAt.getTime())) {
    return {
      status: "warning",
      limit,
      origin,
      expiresAtStr,
      message:
        `warning: unparseable ${ORG_NAME} GitHub interaction limit expiry date '${expiresAtStr}'. ${formatRunbookPointer()}`,
    };
  }

  const diffMs = expiresAt.getTime() - now.getTime();
  const daysRemaining = Math.ceil(diffMs / MS_PER_DAY);
  const isExpired = diffMs <= 0;

  if (isExpired) {
    return {
      status: "warning",
      limit,
      origin,
      expiresAtStr,
      expiresAt,
      diffMs,
      daysRemaining,
      isExpired: true,
      message:
        `warning: ${ORG_NAME} GitHub interaction limit expired on ${expiresAtStr}. ${formatRunbookPointer()}`,
    };
  }

  if (diffMs <= WARNING_THRESHOLD_DAYS * MS_PER_DAY) {
    return {
      status: "warning",
      limit,
      origin,
      expiresAtStr,
      expiresAt,
      diffMs,
      daysRemaining,
      isExpired: false,
      message:
        `warning: ${ORG_NAME} GitHub interaction limit expires on ${expiresAtStr} (${daysRemaining} day${
          daysRemaining === 1 ? "" : "s"
        } remaining). ${formatRunbookPointer()}`,
    };
  }

  return {
    status: "ok",
    limit,
    origin,
    expiresAtStr,
    expiresAt,
    diffMs,
    daysRemaining,
    isExpired: false,
  };
}

export interface CheckOrgInteractionLimitsOptions {
  responseText?: string;
  mockFailure?: boolean;
  now?: Date;
  runCmd?: () => Promise<{ code: number; stdout: string; stderr: string }>;
  warn?: (msg: string) => void;
}

function buildApiFailureMessage(stderrText: string): string {
  const tokenHint = /401|403|forbidden|permission|admin:org|not accessible/i.test(stderrText) ||
      stderrText.trim() === ""
    ? " (if using a fine-grained PAT, verify Organization Administration: Read)"
    : " (if token-related, verify Organization Administration: Read)";
  return `warning: could not check ${ORG_NAME} GitHub interaction limits (gh api call failed${tokenHint}). ${formatRunbookPointer()}`;
}

export async function checkOrgInteractionLimits(
  options: CheckOrgInteractionLimitsOptions = {},
): Promise<InteractionLimitsEvaluation> {
  const warn = options.warn ?? ((msg: string) => console.error(msg));
  const nowEnv = Deno.env.get("GITHUB_ORG_LIMITS_NOW");
  const now = options.now ?? (nowEnv ? new Date(nowEnv) : new Date());

  const mockFailure = options.mockFailure ??
    Boolean(Deno.env.get("GITHUB_ORG_LIMITS_MOCK_FAILURE"));
  let responseText = options.responseText ??
    Deno.env.get("GITHUB_ORG_LIMITS_TEST_JSON");

  if (mockFailure) {
    const message = buildApiFailureMessage("");
    warn(message);
    return { status: "error", message };
  }

  if (responseText === undefined) {
    try {
      const runner = options.runCmd ?? (async () => {
        const cmd = new Deno.Command("gh", {
          args: ["api", `orgs/${ORG_NAME}/interaction-limits`],
          stdout: "piped",
          stderr: "piped",
        });
        const out = await cmd.output();
        return {
          code: out.code,
          stdout: new TextDecoder().decode(out.stdout),
          stderr: new TextDecoder().decode(out.stderr),
        };
      });

      const res = await runner();
      if (res.code !== 0) {
        const message = buildApiFailureMessage(res.stderr);
        warn(message);
        return { status: "error", message };
      }
      responseText = res.stdout;
    } catch {
      const message =
        `warning: could not check ${ORG_NAME} GitHub interaction limits (gh execution error; if token-related, verify Organization Administration: Read). ${formatRunbookPointer()}`;
      warn(message);
      return { status: "error", message };
    }
  }

  const evaluation = evaluateInteractionLimits(responseText, now);
  if ((evaluation.status === "warning" || evaluation.status === "error") && evaluation.message) {
    warn(evaluation.message);
  }
  return evaluation;
}

if (import.meta.main) {
  // Always exit 0 so agents startup is never blocked
  await checkOrgInteractionLimits();
}

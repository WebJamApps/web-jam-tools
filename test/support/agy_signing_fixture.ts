import { join } from "@std/path";
import { identityDirForRecordPath, publishAgyIdentity } from "../../hooks/lib/agy_identity.ts";
import {
  readAuthorRoster,
  type RunningModelOptions,
} from "../../src/shared/codex_running_model.ts";

/** Canonical clean diagnostic log row from hooks-design-2026-09-15.md "Isolation and regression examples". */
export const CLEAN_DIAGNOSTIC_LOG_ROW =
  '{"event":"PreToolUse","toolCall":{"name":"read_file","args":{}}}';

/** Write one private 0600 agy identity record file with a fresh UTC ISO timestamp. */
export async function writeSigningIdentity(
  identityPath: string,
  record: {
    conversationId: string;
    modelName: string;
    transcriptPath: string;
    timestamp?: string;
  },
): Promise<void> {
  const payload = {
    conversationId: record.conversationId,
    modelName: record.modelName,
    transcriptPath: record.transcriptPath,
    timestamp: record.timestamp ?? new Date().toISOString(),
  };
  await Deno.writeTextFile(identityPath, JSON.stringify(payload) + "\n", { mode: 0o600 });
  await Deno.chmod(identityPath, 0o600);
}

/**
 * One conversation per approved model, then the operator's other effort choices (tier-order design,
 * "Signing from agy’s model record"): each signs as its model, never as its effort.
 */
export const AGY_IDENTITIES = [
  {
    conversationId: "alpha",
    modelName: "gemini-4-carbon-high",
    transcriptPath: "/tmp/alpha.jsonl",
    author: "agy — Gemini Carbon",
    label: "Carbon",
  },
  {
    conversationId: "beta",
    modelName: "claude-sonnet-5-5-high",
    transcriptPath: "/tmp/beta.jsonl",
    author: "agy — Claude Sonnet 5.5",
    label: "Sonnet",
  },
  {
    conversationId: "gamma",
    modelName: "gemini-4-hydrogen-high",
    transcriptPath: "/tmp/gamma.jsonl",
    author: "agy — Gemini Hydrogen",
    label: "Hydrogen",
  },
  {
    conversationId: "delta",
    modelName: "gemini-4-neon-high",
    transcriptPath: "/tmp/delta.jsonl",
    author: "agy — Gemini Neon",
    label: "Neon",
  },
  {
    conversationId: "epsilon",
    modelName: "claude-opus-5-5-high",
    transcriptPath: "/tmp/epsilon.jsonl",
    author: "agy — Claude Opus",
    label: "Opus",
  },
  {
    conversationId: "zeta",
    modelName: "gemini-4-neon-xhigh",
    transcriptPath: "/tmp/zeta.jsonl",
    author: "agy — Gemini Neon",
    label: "Neon",
  },
  {
    conversationId: "eta",
    modelName: "Gemini 4 Neon (XHigh)",
    transcriptPath: "/tmp/eta.jsonl",
    author: "agy — Gemini Neon",
    label: "Neon",
  },
  {
    conversationId: "theta",
    modelName: "gemini-4-hydrogen-xhigh",
    transcriptPath: "/tmp/theta.jsonl",
    author: "agy — Gemini Hydrogen",
    label: "Hydrogen",
  },
  {
    conversationId: "iota",
    modelName: "gemini-4-carbon-medium",
    transcriptPath: "/tmp/iota.jsonl",
    author: "agy — Gemini Carbon",
    label: "Carbon",
  },
  {
    conversationId: "kappa",
    modelName: "claude-sonnet-5-5-low",
    transcriptPath: "/tmp/kappa.jsonl",
    author: "agy — Claude Sonnet 5.5",
    label: "Sonnet",
  },
  {
    conversationId: "lambda",
    modelName: "claude-opus-5-5-medium",
    transcriptPath: "/tmp/lambda.jsonl",
    author: "agy — Claude Opus",
    label: "Opus",
  },
  {
    conversationId: "mu",
    modelName: "gemini-helium-high",
    transcriptPath: "/tmp/mu.jsonl",
    author: "agy — Gemini Helium",
    label: "Helium",
  },
  {
    conversationId: "nu",
    modelName: "gemini-helium-xhigh",
    transcriptPath: "/tmp/nu.jsonl",
    author: "agy — Gemini Helium",
    label: "Helium",
  },
] as const;

/** "Author roster": the roster entry each agy model label signs with. */
export const AGY_ROSTER_ENTRY_BY_LABEL: Readonly<Record<string, string>> = {
  Helium: "Gemini Helium",
  Hydrogen: "Gemini Hydrogen",
  Neon: "Gemini Neon",
  Carbon: "Gemini Carbon",
  Sonnet: "Claude Sonnet 5.5",
  Opus: "Claude Opus",
};

const atEfforts = (label: string, efforts: string[], name: (effort: string) => string) =>
  efforts.map((effort): readonly [string, string] => [name(effort), label]);

/**
 * "The agy model guard": every literal slug the installed CLI lists, the compatibility slugs, and
 * every display input, each with the label it names.
 */
export const AGY_ACCEPTED_INPUTS: readonly (readonly [input: string, label: string])[] = [
  ...atEfforts(
    "Neon",
    ["low", "medium", "high", "xhigh", "none", "max"],
    (e) => `gemini-4-neon-${e}`,
  ),
  ...atEfforts("Helium", ["low", "medium", "high", "xhigh"], (e) => `gemini-helium-${e}`),
  ...atEfforts("Hydrogen", ["low", "medium", "high", "xhigh"], (e) => `gemini-4-hydrogen-${e}`),
  ...atEfforts("Carbon", ["low", "medium", "high", "xhigh"], (e) => `gemini-4-carbon-${e}`),
  ...atEfforts("Sonnet", ["low", "medium", "high", "xhigh"], (e) => `claude-sonnet-5-5-${e}`),
  ...atEfforts("Opus", ["low", "medium", "high", "xhigh"], (e) => `claude-opus-5-5-${e}`),
  ...atEfforts("Neon", ["Low", "Medium", "High", "XHigh"], (e) => `Gemini 4 Neon (${e})`),
  ...atEfforts("Helium", ["Low", "Medium", "High", "XHigh"], (e) => `Gemini Helium (${e})`),
  ...atEfforts("Hydrogen", ["Low", "Medium", "High", "XHigh"], (e) => `Gemini 4 Hydrogen (${e})`),
  ...atEfforts("Carbon", ["Low", "Medium", "High"], (e) => `Gemini 4 Carbon (${e})`),
  ...atEfforts("Sonnet", ["Low", "Medium", "High"], (e) => `Claude Sonnet 5.5 (${e})`),
  ...atEfforts("Opus", ["Low", "Medium", "High"], (e) => `Claude Opus 5.5 (${e})`),
];

/** "The agy model guard": inputs that name no approved model, at any effort. */
export const AGY_REJECTED_INPUTS: readonly string[] = [
  "gemini-4-neon-xhigh-extra",
  "gemini-4-neon-high-low",
  "gemini-4-neon-",
  "gemini-4-neon",
  "Gemini 4 Neon",
  "gemini-4-neonish-high",
  "gemini-4.1-neon-high",
  "gemini-4-neon-XHigh",
  "Gemini 4 Neon (xhigh)",
  "Gemini 4 Neon (XHigh) extra",
  " gemini-4-neon-high",
  "gemini-helium-xhigh-extra",
  "gemini-helium-high-low",
  "gemini-helium-",
  "gemini-helium",
  "gemini-heliumish-high",
  "gemini-4-helium-high",
  "gemini-helium-High",
  "Gemini Helium (high)",
  "Gemini 4 Helium (High)",
  "gemini-pro-orchestrator-helium",
  "gemini-4-argon-high",
  "gemini-4-argon-xhigh",
  "gemini-4-argon-low",
  "gemini-4-argon-medium",
  "Gemini 4 Argon (High)",
  "gemini-pro-orchestrator-argon",
  "gemini-pro-orchestrator",
  "gemini-pro-orchestrator-neon",
  "Orchestrator (Carbon)",
  "Orchestrator (Neon)",
  "Orchestrator (Argon)",
  "gemini-3.8-flash-high",
  "gemini-3.8-flash-tiered",
  "Gemini 3.8 Flash (High)",
  "gemini-3.9-flash-high",
  "gemini-pro-orchestrator-g1-pro",
  "gpt-oss-120b-medium",
  "",
];

/**
 * Isolated per-conversation private identity records and clean diagnostic log, never the
 * workstation's live state. Passes the caller's private identity file path as the 3rd callback arg
 * (with `env.AGY_HOOK_RECORD_PATH` pointing to the adjacent diagnostic log).
 */
export async function withAgySigningFixture(
  test: (
    options: RunningModelOptions,
    env: Record<string, string>,
    identityPath: string,
  ) => Promise<void>,
  identity = AGY_IDENTITIES[0] as typeof AGY_IDENTITIES[number],
): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "agy-signing-" });
  const expectedUid = (await Deno.lstat(home)).uid;
  const logPath = join(home, "invocations.jsonl");
  const identityDir = identityDirForRecordPath(logPath);
  const env: Record<string, string> = {
    HOME: home,
    CODEX_THREAD_ID: "",
    CLAUDE_CODE_SESSION_ID: "",
    FORCED_PR_AUTHOR: "",
    WJT_SURFACE: "agy",
    AGY_HOOK_RECORD_PATH: logPath,
    AGY_CONVERSATION_ID: identity.conversationId,
    AGY_MODEL_NAME: identity.modelName,
    AGY_TRANSCRIPT_PATH: identity.transcriptPath,
  };
  await Deno.writeTextFile(
    logPath,
    `${CLEAN_DIAGNOSTIC_LOG_ROW}\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n`,
  );
  for (const entry of AGY_IDENTITIES) {
    const published = await publishAgyIdentity(
      {
        conversationId: entry.conversationId,
        modelName: entry.modelName,
        transcriptPath: entry.transcriptPath,
      },
      {
        recordPath: logPath,
        ...(expectedUid !== null ? { expectedUid } : {}),
      },
    );
    if (!published.ok) {
      throw new Error(
        `Failed to seed agy signing identity ${entry.conversationId}: ${published.reason}`,
      );
    }
  }
  const identityPath = join(identityDir, `${identity.conversationId}.json`);
  try {
    await test({ env: (name) => env[name], readRoster: readAuthorRoster }, env, identityPath);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

/** The verified Neon XHigh conversation every negative control starts from. */
export const NEON_XHIGH = AGY_IDENTITIES.find(({ modelName }) =>
  modelName === "gemini-4-neon-xhigh"
)!;

/**
 * One way the Neon XHigh call loses its signature; `reason` is part of the refusal. A control that
 * needs an injected roster runs only in process: a shell command reads create-draft-pr.sh's own.
 */
export interface AgyNegativeControl {
  name: string;
  reason: string;
  inProcessOnly?: true;
  apply: (
    env: Record<string, string>,
    identityPath: string,
    options: RunningModelOptions,
  ) => Promise<void>;
}

/** "Signing from agy’s model record": each control must stop a signed command before any write. */
export const AGY_NEGATIVE_CONTROLS: readonly AgyNegativeControl[] = [
  {
    name: "missing identity",
    reason: "Missing calling conversation identity",
    apply: (env) => {
      env.AGY_CONVERSATION_ID = "";
      return Promise.resolve();
    },
  },
  {
    name: "different transcript",
    reason: "transcriptPath mismatch",
    apply: (env) => {
      env.AGY_TRANSCRIPT_PATH = "/tmp/another-conversation.jsonl";
      return Promise.resolve();
    },
  },
  {
    name: "stale High record paired with an XHigh call",
    reason: "modelName mismatch",
    apply: (_env, identityPath) =>
      writeSigningIdentity(identityPath, {
        conversationId: NEON_XHIGH.conversationId,
        modelName: "gemini-4-neon-high",
        transcriptPath: NEON_XHIGH.transcriptPath,
      }),
  },
  {
    name: "conflicting tool",
    reason: "tools claim the session",
    apply: (env) => {
      env.CLAUDE_CODE_SESSION_ID = "another-tool";
      return Promise.resolve();
    },
  },
  {
    name: "retired model",
    reason: "no author roster entry",
    apply: async (env, identityPath) => {
      await writeSigningIdentity(identityPath, {
        conversationId: NEON_XHIGH.conversationId,
        modelName: "gemini-4-argon-xhigh",
        transcriptPath: NEON_XHIGH.transcriptPath,
      });
      env.AGY_MODEL_NAME = "gemini-4-argon-xhigh";
    },
  },
  {
    name: "two matching roster entries",
    reason: "Two author roster entries",
    inProcessOnly: true,
    apply: (_env, _identityPath, options) => {
      options.readRoster = () => Promise.resolve(["Gemini Neon", "Gemini Neon"]);
      return Promise.resolve();
    },
  },
];

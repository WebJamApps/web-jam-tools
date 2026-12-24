import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  agyLaunchAuthor,
  claudeRecordedAuthor,
  runAgyLaunchAuthor,
  runRunningModel,
} from "../scripts/running-model.ts";
import { readAuthorRoster, type RunningModelOptions } from "../src/shared/codex_running_model.ts";
import { runShim } from "../hooks/lib/agy_hook_shim.ts";
import { checkSessionModel } from "../hooks/lib/check_agy_session_model.ts";
import {
  AGY_ACCEPTED_INPUTS,
  AGY_NEGATIVE_CONTROLS,
  AGY_REJECTED_INPUTS,
  AGY_ROSTER_ENTRY_BY_LABEL,
  NEON_XHIGH,
  withAgySigningFixture,
} from "./support/agy_signing_fixture.ts";

const CODEX_ID = "01a10611-a947-7b00-87b3-414e9e2085eb";
const CLAUDE_ID = "xyz";
const CARBON_RECORD = {
  conversationId: "agy-conversation",
  modelName: "gemini-4-carbon-high",
  transcriptPath: "/tmp/agy-conversation.jsonl",
};

interface Fixture {
  home: string;
  env: Record<string, string>;
  options: RunningModelOptions;
  codex: (model: string, folder?: string) => Promise<void>;
  claude: (text: string, project?: string) => Promise<void>;
  agy: (record?: unknown, setEnv?: boolean) => Promise<void>;
}

async function withFixture(test: (fixture: Fixture) => Promise<void>): Promise<void> {
  const home = await Deno.makeTempDir({ prefix: "running-model-" });
  const env: Record<string, string> = {
    HOME: home,
    CODEX_HOME: join(home, ".codex"),
    AGY_HOOK_RECORD_PATH: join(home, "agy.jsonl"),
  };
  await Deno.mkdir(join(env.CODEX_HOME, "sessions"), { recursive: true });
  await Deno.mkdir(join(home, ".claude", "projects"), { recursive: true });
  const fixture: Fixture = {
    home,
    env,
    options: { env: (name) => env[name], readRoster: readAuthorRoster },
    codex: async (model, folder = "one") => {
      const directory = join(env.CODEX_HOME, "sessions", folder);
      await Deno.mkdir(directory, { recursive: true });
      await Deno.writeTextFile(
        join(directory, `rollout-${CODEX_ID}.jsonl`),
        JSON.stringify({ type: "turn_context", payload: { model } }),
      );
    },
    claude: async (text, project = "one") => {
      const directory = join(home, ".claude", "projects", project);
      await Deno.mkdir(directory, { recursive: true });
      await Deno.writeTextFile(join(directory, `${CLAUDE_ID}.jsonl`), text);
    },
    agy: async (record: unknown = CARBON_RECORD, setEnv = true) => {
      await Deno.writeTextFile(env.AGY_HOOK_RECORD_PATH, JSON.stringify(record) + "\n");
      if (setEnv) {
        const r = (record && typeof record === "object" && !Array.isArray(record))
          ? (record as Record<string, unknown>)
          : {};
        env.AGY_CONVERSATION_ID = typeof r.conversationId === "string"
          ? r.conversationId
          : "agy-conversation";
        env.AGY_MODEL_NAME = typeof r.modelName === "string" ? r.modelName : "gemini-4-carbon-high";
        if (typeof r.transcriptPath === "string") {
          env.AGY_TRANSCRIPT_PATH = r.transcriptPath;
        } else {
          delete env.AGY_TRANSCRIPT_PATH;
        }
      }
    },
  };
  try {
    await test(fixture);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
}

function assistant(model: string, flags: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "assistant", message: { model, content: [] }, ...flags });
}

async function invoke(options: RunningModelOptions) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runRunningModel(
    options,
    (text) => stdout.push(text),
    (text) => stderr.push(text),
  );
  return { code, stdout, stderr };
}

async function succeeds(fixture: Fixture, model: string): Promise<void> {
  assertEquals(await invoke(fixture.options), { code: 0, stdout: [model], stderr: [] });
}

async function refuses(fixture: Fixture, reason: string): Promise<void> {
  const result = await invoke(fixture.options);
  assertEquals(result.code, 1);
  assertEquals(result.stdout, []);
  assertEquals(result.stderr.length, 1);
  assertStringIncludes(result.stderr[0], "Cannot tell the running model");
  assertStringIncludes(result.stderr[0], reason);
}

for (
  const [slug, name] of [
    ["gpt-6.3-astra", "GPT-6.3 Astra"],
    ["gpt-6.2-sol", "GPT-6.2 Sol"],
    ["gpt-6-luna", "GPT-6 Luna"],
  ]
) {
  Deno.test(`running-model reads Codex ${slug}`, () =>
    withFixture(async (fixture) => {
      fixture.env.CODEX_THREAD_ID = CODEX_ID;
      await fixture.codex(slug);
      await succeeds(fixture, name);
    }));
}

Deno.test("running-model reads the newest Codex turn instead of the first model", () =>
  withFixture(async (fixture) => {
    fixture.env.CODEX_THREAD_ID = CODEX_ID;
    await fixture.codex("gpt-6.3-astra");
    await Deno.writeTextFile(
      join(fixture.env.CODEX_HOME, "sessions", "one", `rollout-${CODEX_ID}.jsonl`),
      '\n{"type":"turn_context","payload":{"model":"gpt-6.2-sol"}}',
      { append: true },
    );
    await succeeds(fixture, "GPT-6.2 Sol");
  }));

Deno.test("running-model refuses a missing Codex record, even with a stale agy record", () =>
  withFixture(async (fixture) => {
    fixture.env.CODEX_THREAD_ID = CODEX_ID;
    await fixture.agy(CARBON_RECORD, false);
    await refuses(fixture, "No session file");
  }));

Deno.test("running-model refuses two matching Codex session files", () =>
  withFixture(async (fixture) => {
    fixture.env.CODEX_THREAD_ID = CODEX_ID;
    await fixture.codex("gpt-6.2-sol");
    await fixture.codex("gpt-6.2-sol", "two");
    await refuses(fixture, "Multiple session files");
  }));

Deno.test("running-model refuses a Codex model missing from the roster", () =>
  withFixture(async (fixture) => {
    fixture.env.CODEX_THREAD_ID = CODEX_ID;
    await fixture.codex("gpt-9");
    await refuses(fixture, "no author roster entry");
  }));

for (
  const [slug, name] of [
    ["claude-opus-5-5", "Claude Opus"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-haiku-5-5", "Claude Haiku 5.5"],
    ["claude-sonnet-5-5-20261001", "Claude Sonnet 5.5"],
  ]
) {
  Deno.test(`running-model reads Claude Code ${slug}`, () =>
    withFixture(async (fixture) => {
      fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
      await fixture.claude(assistant(slug));
      await succeeds(fixture, name);
    }));
}

Deno.test("running-model refuses a missing Claude record, even with an agy record", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.agy(CARBON_RECORD, false);
    await refuses(fixture, "found 0");
  }));

Deno.test("running-model refuses the same Claude session in two project folders", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.claude(assistant("claude-sonnet-5-5"));
    await fixture.claude(assistant("claude-sonnet-5-5"), "two");
    await refuses(fixture, "found 2");
  }));

Deno.test("running-model refuses a Claude record without an assistant entry", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.claude(JSON.stringify({ type: "user", message: { content: "Claude Opus" } }));
    await refuses(fixture, "no recorded model");
  }));

Deno.test("running-model selects the newest main Claude assistant, ignoring helper and error entries", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.claude([
      assistant("claude-opus-5-5"),
      assistant("claude-sonnet-5-5"),
      assistant("claude-opus-5-5", { isSidechain: true }),
      assistant("claude-opus-5-5", { isApiErrorMessage: true }),
    ].join("\n"));
    await succeeds(fixture, "Claude Sonnet 5.5");
  }));

Deno.test("running-model reads past an assistant entry without a model to the newest recorded model", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.claude([
      assistant("claude-opus-5-5"),
      JSON.stringify({ type: "assistant", message: { content: "I am Claude Opus" } }),
    ].join("\n"));
    await succeeds(fixture, "Claude Opus");
  }));

Deno.test("running-model reads past an api-request-blob newest assistant entry to the recorded model", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.claude([
      assistant("claude-sonnet-5-5"),
      JSON.stringify({
        type: "api-request-blob",
        sessionId: CLAUDE_ID,
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "foo" } }],
        },
      }),
    ].join("\n"));
    await succeeds(fixture, "Claude Sonnet 5.5");
  }));

Deno.test("claudeRecordedAuthor reads past an api-request-blob in helper transcript", () =>
  withFixture(async (fixture) => {
    const projectDir = join(fixture.home, ".claude", "projects", "one");
    await Deno.mkdir(projectDir, { recursive: true });
    const helperPath = join(projectDir, "helper.jsonl");
    await Deno.writeTextFile(
      helperPath,
      [
        assistant("claude-haiku-5-5", { isSidechain: true }),
        JSON.stringify({
          type: "api-request-blob",
          isSidechain: true,
          message: { role: "assistant", content: [] },
        }),
      ].join("\n"),
    );
    const author = await claudeRecordedAuthor(helperPath, fixture.options, true);
    assertEquals(author, "Claude Haiku 5.5");
  }));

Deno.test("running-model refuses a Claude record when no assistant entry records a model", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.claude([
      JSON.stringify({ type: "assistant", message: { content: "I am Claude Opus" } }),
      JSON.stringify({ type: "api-request-blob", message: { role: "assistant" } }),
    ].join("\n"));
    await refuses(fixture, "no recorded model");
  }));

Deno.test("running-model refuses unknown Claude models", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.claude(assistant("claude-sonnet-99-99"));
    await refuses(fixture, "no author roster entry");
  }));

Deno.test("running-model rejects unsafe Claude session identifiers", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = "../../other";
    await refuses(fixture, "not a safe session id");
  }));

for (
  const [modelName, expected] of [
    ["gemini-4-hydrogen-high", "Gemini Hydrogen"],
    ["Gemini 4 Hydrogen (High)", "Gemini Hydrogen"],
    ["Gemini Hydrogen", "Gemini Hydrogen"],
    ["gemini-4-carbon-high", "Gemini Carbon"],
    ["Gemini 4 Carbon (High)", "Gemini Carbon"],
    ["Gemini Carbon", "Gemini Carbon"],
    ["gemini-4-neon-high", "Gemini Neon"],
    ["Gemini 4 Neon (High)", "Gemini Neon"],
    ["Gemini Neon", "Gemini Neon"],
    ["claude-sonnet-5-5-high", "Claude Sonnet 5.5"],
    ["Claude Sonnet 5.5 (High)", "Claude Sonnet 5.5"],
    ["Claude Sonnet 5.5", "Claude Sonnet 5.5"],
    ["claude-opus-5-5-high", "Claude Opus"],
    ["Claude Opus 5.5 (High)", "Claude Opus"],
    ["Claude Opus", "Claude Opus"],
  ] as const
) {
  Deno.test(`running-model reads agy's ${modelName} hook record with neither id set`, () =>
    withFixture(async (fixture) => {
      await fixture.agy({ ...CARBON_RECORD, modelName });
      await succeeds(fixture, expected);
    }));
}

Deno.test("running-model refuses when neither session id nor an agy hook record exists", () =>
  withFixture((fixture) => refuses(fixture, "No such file")));

for (
  const [record, reason] of [
    [null, "not an object"],
    [[], "not an object"],
    [42, "not an object"],
    ["text", "not an object"],
    [{ conversationId: "agy-conversation" }, "no recorded model"],
    [{ ...CARBON_RECORD, modelName: "gemini-9-pro" }, "no author roster entry"],
    [{ ...CARBON_RECORD, modelName: "Totally Fake Model" }, "no author roster entry"],
    // Gemini 4 Argon left the team (web-jam-tools#1952): any Argon record refuses.
    [{ ...CARBON_RECORD, modelName: "gemini-4-argon-high" }, "no author roster entry"],
    [{ ...CARBON_RECORD, modelName: "Gemini 4 Argon (High)" }, "no author roster entry"],
    [{ ...CARBON_RECORD, modelName: "Gemini Argon" }, "no author roster entry"],
  ] as const
) {
  Deno.test(`running-model refuses an agy record: ${reason} ${JSON.stringify(record)}`, () =>
    withFixture(async (fixture) => {
      await fixture.agy(record);
      await refuses(fixture, reason);
    }));
}

Deno.test("running-model refuses an empty agy hook record", () =>
  withFixture(async (fixture) => {
    await Deno.writeTextFile(fixture.env.AGY_HOOK_RECORD_PATH, "\n");
    await refuses(fixture, "empty");
  }));

Deno.test("running-model does not skip a malformed newest agy record to use an older model", () =>
  withFixture(async (fixture) => {
    await fixture.agy();
    await Deno.writeTextFile(fixture.env.AGY_HOOK_RECORD_PATH, "\n{broken", { append: true });
    await refuses(fixture, "JSON");
  }));

Deno.test("running-model refuses two claiming tools before reading the roster or any records", () =>
  withFixture(async (fixture) => {
    fixture.env.CODEX_THREAD_ID = CODEX_ID;
    fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
    await fixture.agy(CARBON_RECORD, false);
    fixture.options.readRoster = () => Promise.reject(new Error("must not read"));
    await refuses(fixture, "Two tools claim the session");
  }));

for (const surface of ["codex", "claude"] as const) {
  Deno.test(`running-model prefers the ${surface} id over agy's shared record`, () =>
    withFixture(async (fixture) => {
      await fixture.agy(CARBON_RECORD, false);
      if (surface === "codex") {
        fixture.env.CODEX_THREAD_ID = CODEX_ID;
        await fixture.codex("gpt-6.2-sol");
        await succeeds(fixture, "GPT-6.2 Sol");
      } else {
        fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
        await fixture.claude(assistant("claude-opus-5-5"));
        await succeeds(fixture, "Claude Opus");
      }
    }));
}

for (const surface of ["codex", "claude", "agy"] as const) {
  Deno.test(`running-model refuses two matching roster entries for ${surface}`, () =>
    withFixture(async (fixture) => {
      let entries: string[];
      if (surface === "codex") {
        fixture.env.CODEX_THREAD_ID = CODEX_ID;
        await fixture.codex("gpt-6.2-sol");
        entries = ["GPT-6.2 Sol", "GPT-6.2 Sol"];
      } else if (surface === "claude") {
        fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
        await fixture.claude(assistant("claude-opus-5-5"));
        entries = ["Claude Opus", "Claude Opus 5.5"];
      } else {
        await fixture.agy();
        entries = ["Gemini Carbon", "Gemini Carbon"];
      }
      fixture.options.readRoster = () => Promise.resolve(entries);
      await refuses(fixture, "Two author roster entries");
    }));
}

Deno.test("running-model refuses an unreadable roster", () =>
  withFixture(async (fixture) => {
    fixture.options.readRoster = () => Promise.reject(new Error("roster unreadable"));
    await refuses(fixture, "roster unreadable");
  }));

for (const surface of ["codex", "claude", "agy", "none"] as const) {
  Deno.test(`running-model task uses scoped permissions and exits correctly for ${surface}`, () =>
    withFixture(async (fixture) => {
      const models = {
        codex: "GPT-6.2 Sol",
        claude: "Claude Opus",
        agy: "Gemini Carbon",
        none: "",
      };
      if (surface === "codex") {
        fixture.env.CODEX_THREAD_ID = CODEX_ID;
        await fixture.codex("gpt-6.2-sol");
      } else if (surface === "claude") {
        fixture.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
        await fixture.claude(assistant("claude-opus-5-5"));
      } else if (surface === "agy") {
        await fixture.agy();
      }
      const result = await new Deno.Command(Deno.execPath(), {
        args: ["task", "running-model"],
        cwd: new URL("..", import.meta.url).pathname,
        clearEnv: true,
        env: { ...fixture.env, PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(result.code, surface === "none" ? 1 : 0);
      assertEquals(
        new TextDecoder().decode(result.stdout),
        models[surface] ? `${models[surface]}\n` : "",
      );
      if (surface === "none") {
        assertStringIncludes(
          new TextDecoder().decode(result.stderr),
          "Cannot tell the running model",
        );
      }
    }));
}

Deno.test("running-model resolves alpha Gemini Carbon when newer beta Sonnet row is present", () =>
  withFixture(async (fixture) => {
    const alphaRecord = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    const betaRecord = {
      conversationId: "beta",
      modelName: "claude-sonnet-5-5-high",
      transcriptPath: "/tmp/beta.jsonl",
    };
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      `${JSON.stringify(alphaRecord)}\n${JSON.stringify(betaRecord)}\n`,
    );
    fixture.env.AGY_CONVERSATION_ID = "alpha";
    fixture.env.AGY_MODEL_NAME = "gemini-4-carbon-high";
    fixture.env.AGY_TRANSCRIPT_PATH = "/tmp/alpha.jsonl";
    await succeeds(fixture, "Gemini Carbon");
  }));

Deno.test("running-model resolves beta Claude Sonnet 5.5 when newer alpha Carbon row is present", () =>
  withFixture(async (fixture) => {
    const betaRecord = {
      conversationId: "beta",
      modelName: "claude-sonnet-5-5-high",
      transcriptPath: "/tmp/beta.jsonl",
    };
    const alphaRecord = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      `${JSON.stringify(betaRecord)}\n${JSON.stringify(alphaRecord)}\n`,
    );
    fixture.env.AGY_CONVERSATION_ID = "beta";
    fixture.env.AGY_MODEL_NAME = "claude-sonnet-5-5-high";
    fixture.env.AGY_TRANSCRIPT_PATH = "/tmp/beta.jsonl";
    await succeeds(fixture, "Claude Sonnet 5.5");
  }));

Deno.test("running-model refuses retired Gemini Flash via flash invocationContext", () =>
  withFixture(async (fixture) => {
    const record = {
      conversationId: "flash",
      modelName: "gemini-3.8-flash-high",
      transcriptPath: "/tmp/flash.jsonl",
    };
    await fixture.agy(record, false);
    fixture.options.invocationContext = {
      conversationId: "flash",
      modelName: "gemini-3.8-flash-high",
      transcriptPath: "/tmp/flash.jsonl",
    };
    await refuses(fixture, "no author roster entry");
  }));

Deno.test("running-model refuses retired Flash compatibility form gemini-3.8-flash-tiered via invocationContext", () =>
  withFixture(async (fixture) => {
    const record = {
      conversationId: "flash",
      modelName: "gemini-3.8-flash-tiered",
      transcriptPath: "/tmp/flash.jsonl",
    };
    await fixture.agy(record, false);
    fixture.options.invocationContext = {
      conversationId: "flash",
      modelName: "gemini-3.8-flash-tiered",
      transcriptPath: "/tmp/flash.jsonl",
    };
    await refuses(fixture, "no author roster entry");
  }));

Deno.test("running-model refuses contradictory context (transcript mismatch)", () =>
  withFixture(async (fixture) => {
    const record = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await fixture.agy(record, false);
    fixture.options.invocationContext = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/beta.jsonl",
    };
    await refuses(fixture, "Contradictory context");
  }));

Deno.test("running-model refuses missing identity (empty conversationId)", () =>
  withFixture(async (fixture) => {
    const record = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await fixture.agy(record, false);
    fixture.options.invocationContext = {
      conversationId: "",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await refuses(fixture, "Missing calling conversation identity");
  }));

Deno.test("running-model refuses missing model (empty modelName)", () =>
  withFixture(async (fixture) => {
    const record = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await fixture.agy(record, false);
    fixture.options.invocationContext = {
      conversationId: "alpha",
      modelName: "",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await refuses(fixture, "Invocation context has missing model");
  }));

Deno.test("running-model refuses unknown model (Totally Fake Model)", () =>
  withFixture(async (fixture) => {
    const record = {
      conversationId: "alpha",
      modelName: "Totally Fake Model",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await fixture.agy(record, false);
    fixture.options.invocationContext = {
      conversationId: "alpha",
      modelName: "Totally Fake Model",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await refuses(fixture, "no author roster entry");
  }));

Deno.test("running-model refuses missing trusted context (invocationContext is null)", () =>
  withFixture(async (fixture) => {
    await fixture.agy(CARBON_RECORD, false);
    fixture.options.invocationContext = null;
    await refuses(fixture, "Missing trusted invocation context");
  }));

Deno.test("running-model refuses competing surface identities: CODEX_THREAD_ID and AGY_CONVERSATION_ID", () =>
  withFixture(async (fixture) => {
    fixture.env.CODEX_THREAD_ID = "codex-alpha";
    fixture.env.AGY_CONVERSATION_ID = "alpha";
    await fixture.agy(
      {
        conversationId: "alpha",
        modelName: "gemini-4-carbon-high",
        transcriptPath: "/tmp/alpha.jsonl",
      },
      false,
    );
    await refuses(fixture, "Two tools claim the session: Codex and agy");
  }));

Deno.test("running-model refuses competing surface identities: CLAUDE_CODE_SESSION_ID and AGY_CONVERSATION_ID", () =>
  withFixture(async (fixture) => {
    fixture.env.CLAUDE_CODE_SESSION_ID = "claude-alpha";
    fixture.env.AGY_CONVERSATION_ID = "alpha";
    await fixture.agy(
      {
        conversationId: "alpha",
        modelName: "gemini-4-carbon-high",
        transcriptPath: "/tmp/alpha.jsonl",
      },
      false,
    );
    await refuses(fixture, "Two tools claim the session: Claude Code and agy");
  }));

Deno.test("running-model refuses ambiguous roster match for Gemini Carbon", () =>
  withFixture(async (fixture) => {
    await fixture.agy({
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    });
    fixture.options.readRoster = () => Promise.resolve(["Gemini Carbon", "Gemini Carbon"]);
    await refuses(fixture, "Two author roster entries stand for gemini-4-carbon-high");
  }));

Deno.test("agy launch author refuses an unknown model, two matching entries and a missing name", async () => {
  assertEquals(agyLaunchAuthor("gemini-4-neon-xhigh", ["Gemini Neon"]), "agy — Gemini Neon");
  for (
    const [args, roster, reason] of [
      [["Gemini Neon"], ["Gemini Neon"], "is not an approved agy model"],
      [["gemini-4-neon-high"], ["Gemini Neon", "Gemini Neon"], "Two author roster entries"],
      [["gemini-4-neon-high"], ["Gemini Carbon"], "has no author roster entry"],
      [[], ["Gemini Neon"], "Name exactly one agy model"],
    ] as const
  ) {
    const out: string[] = [], errors: string[] = [];
    const code = await runAgyLaunchAuthor(
      [...args],
      () => Promise.resolve([...roster]),
      (text) => out.push(text),
      (text) => errors.push(text),
    );
    assertEquals([code, out], [1, []]);
    assertStringIncludes(errors.join("\n"), reason);
  }
});

Deno.test("running-model skips a roster entry named like an inherited property", () =>
  withFixture(async (fixture) => {
    await fixture.agy({
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    });
    fixture.options.readRoster = () =>
      Promise.resolve(["constructor", "toString", "__proto__", "Gemini Carbon"]);
    await succeeds(fixture, "Gemini Carbon");
  }));

Deno.test("running-model refuses unreadable record file", () =>
  withFixture(async (fixture) => {
    fixture.env.AGY_CONVERSATION_ID = "alpha";
    fixture.env.AGY_HOOK_RECORD_PATH = join(fixture.home, "non-existent-agy.jsonl");
    await refuses(fixture, "Cannot read the agy model record");
  }));

Deno.test("running-model selects newest turn for the same conversation as ordinary history", () =>
  withFixture(async (fixture) => {
    const turn1 = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    const turn2 = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      `${JSON.stringify(turn1)}\n${JSON.stringify(turn2)}\n`,
    );
    fixture.env.AGY_CONVERSATION_ID = "alpha";
    fixture.env.AGY_MODEL_NAME = "gemini-4-carbon-high";
    fixture.env.AGY_TRANSCRIPT_PATH = "/tmp/alpha.jsonl";
    await succeeds(fixture, "Gemini Carbon");
  }));

Deno.test("running-model refuses an unmatched conversation identity without selecting newest global row", () =>
  withFixture(async (fixture) => {
    const alphaRecord = {
      conversationId: "alpha",
      modelName: "gemini-4-carbon-high",
      transcriptPath: "/tmp/alpha.jsonl",
    };
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      `${JSON.stringify(alphaRecord)}\n`,
    );
    fixture.env.AGY_CONVERSATION_ID = "gamma";
    fixture.env.AGY_MODEL_NAME = "gemini-4-carbon-high";
    fixture.env.AGY_TRANSCRIPT_PATH = "/tmp/gamma.jsonl";
    await refuses(fixture, "No agy hook record matches conversation gamma");
  }));

for (const source of ["environment", "invocationContext"] as const) {
  for (
    const [modelName, reason] of [
      [undefined, "missing model"],
      ["   ", "missing model"],
      ["Totally Fake Model", "Contradictory context: modelName"],
      ["gemini-4-carbon-low", "Contradictory context: modelName"],
      ["claude-sonnet-5-5-high", "Contradictory context: modelName"],
    ] as const
  ) {
    Deno.test(`running-model refuses ${source} model ${modelName} against a valid row`, () =>
      withFixture(async (fixture) => {
        await fixture.agy();
        if (source === "environment") {
          if (modelName === undefined) delete fixture.env.AGY_MODEL_NAME;
          else fixture.env.AGY_MODEL_NAME = modelName;
        } else fixture.options.invocationContext = { ...CARBON_RECORD, modelName };
        await refuses(fixture, reason);
      }));
  }
  for (const transcriptPath of [undefined, "", "   "]) {
    Deno.test(`running-model refuses missing ${source} transcript ${transcriptPath}`, () =>
      withFixture(async (fixture) => {
        await fixture.agy();
        if (source === "environment") {
          if (transcriptPath === undefined) delete fixture.env.AGY_TRANSCRIPT_PATH;
          else fixture.env.AGY_TRANSCRIPT_PATH = transcriptPath;
        } else fixture.options.invocationContext = { ...CARBON_RECORD, transcriptPath };
        await refuses(fixture, "missing transcriptPath");
      }));
  }
}

for (const transcriptPath of [undefined, "", "   ", 42]) {
  Deno.test(`running-model refuses a row without usable transcript evidence: ${transcriptPath}`, () =>
    withFixture(async (fixture) => {
      await fixture.agy({ ...CARBON_RECORD, transcriptPath }, false);
      fixture.options.invocationContext = CARBON_RECORD;
      await refuses(fixture, "no recorded transcriptPath");
    }));
}

Deno.test("running-model isolates colliding conversation IDs by transcript and retains each history", () =>
  withFixture(async (fixture) => {
    const alpha = { ...CARBON_RECORD, modelName: "gemini-4-carbon-high" };
    const beta = {
      ...alpha,
      modelName: "claude-sonnet-5-5-high",
      transcriptPath: "/tmp/beta.jsonl",
    };
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      [CARBON_RECORD, beta, alpha, beta].map((row) => JSON.stringify(row)).join("\n"),
    );
    for (
      const [context, expected] of [[alpha, "Gemini Carbon"], [beta, "Claude Sonnet 5.5"]] as const
    ) {
      fixture.options.invocationContext = context;
      await succeeds(fixture, expected);
    }
    fixture.options.invocationContext = { ...alpha, transcriptPath: "/tmp/unmatched.jsonl" };
    await refuses(fixture, "Contradictory context");
  }));

Deno.test("running-model refuses a newer conflicting model instead of using a matching older turn", () =>
  withFixture(async (fixture) => {
    await fixture.agy();
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      JSON.stringify({ ...CARBON_RECORD, modelName: "claude-sonnet-5-5-high" }) + "\n",
      { append: true },
    );
    await refuses(fixture, "Contradictory context: modelName");
  }));

Deno.test("running-model accepts identity rows interleaved with actual redacted Gmail shim probes", () =>
  withFixture(async (fixture) => {
    await fixture.agy();
    const recordPath = fixture.env.AGY_HOOK_RECORD_PATH;
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      for (const toolCall of [{ name: "read_email" }, {}]) {
        await runShim(
          event,
          "never-matches",
          "/fixture/hooks/block-agy-gmail-send-delete.sh",
          JSON.stringify({ ...CARBON_RECORD, toolCall }),
          recordPath,
        );
        await succeeds(fixture, "Gemini Carbon");
      }
    }
    // A subsequent complete row must still be usable with the probes in its history.
    await Deno.writeTextFile(recordPath, JSON.stringify(CARBON_RECORD) + "\n", { append: true });
    await succeeds(fixture, "Gemini Carbon");
    await Deno.writeTextFile(recordPath, "{broken", { append: true });
    await refuses(fixture, "JSON");
  }));

Deno.test("running-model does not discard damaged identity evidence disguised as a Gmail probe", () =>
  withFixture(async (fixture) => {
    await fixture.agy();
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      JSON.stringify({
        timestamp: new Date().toISOString(),
        event: "PreToolUse",
        matcher: ".*",
        targetHookPath: "/fixture/hooks/block-agy-gmail-send-delete.sh",
        toolCall: { name: "read_email" },
        conversationId: CARBON_RECORD.conversationId,
      }) + "\n",
      { append: true },
    );
    await refuses(fixture, "no recorded model");
  }));

for (const surfaceId of ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID"]) {
  Deno.test(`running-model explicit context cannot hide competing ${surfaceId} and agy environment`, () =>
    withFixture(async (fixture) => {
      await fixture.agy();
      fixture.env[surfaceId] = "competing-session";
      fixture.options.invocationContext = {};
      await refuses(fixture, "Two tools claim the session");
    }));
}

Deno.test("agy runner carries complete identity through the scoped running-model task", () =>
  withFixture(async (fixture) => {
    const script = new URL("../scripts/agy-skill-run.sh", import.meta.url).pathname;
    const collision = { ...CARBON_RECORD, transcriptPath: "/tmp/other-conversation.jsonl" };
    const caller = { ...CARBON_RECORD, modelName: "gemini-4-carbon-high" };
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      [caller, collision].map((row) => JSON.stringify(row)).join("\n"),
    );
    for (const model of [caller.modelName, CARBON_RECORD.modelName]) {
      const result = await new Deno.Command("bash", {
        args: [
          script,
          "--conversation-id",
          caller.conversationId,
          "--model-name",
          model,
          "--transcript-path",
          caller.transcriptPath,
          "deno task running-model",
        ],
        cwd: new URL("..", import.meta.url).pathname,
        clearEnv: true,
        env: { ...fixture.env, PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin" },
        stdout: "piped",
        stderr: "piped",
      }).output();
      if (model === caller.modelName) {
        assertEquals(result.code, 0);
        assertEquals(new TextDecoder().decode(result.stdout), "Gemini Carbon\n");
      } else {
        assertEquals(result.code, 1);
        assertEquals(new TextDecoder().decode(result.stdout), "");
        assertStringIncludes(
          new TextDecoder().decode(result.stderr),
          "Contradictory context: modelName",
        );
      }
    }
  }));

for (const modelName of ["gemini-3.8-flash-high", "gemini-3.8-flash-tiered"]) {
  Deno.test(`running-model refuses retired ${modelName} even with a stale Flash roster`, () =>
    withFixture(async (fixture) => {
      await fixture.agy({ ...CARBON_RECORD, modelName });
      fixture.options.readRoster = () => Promise.resolve(["Gemini Flash", "Gemini Hydrogen"]);
      await refuses(fixture, "no author roster entry");
    }));
}

Deno.test("running-model keeps Hydrogen and Carbon authors isolated across interleaved conversations", () =>
  withFixture(async (fixture) => {
    const hydrogen = {
      conversationId: "hydrogen",
      modelName: "gemini-4-hydrogen-high",
      transcriptPath: "/tmp/hydrogen.jsonl",
    };
    const carbon = { ...CARBON_RECORD };
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      [hydrogen, carbon, hydrogen, carbon].map((row) => JSON.stringify(row)).join("\n") + "\n",
    );
    for (
      const [row, expected] of [[hydrogen, "Gemini Hydrogen"], [carbon, "Gemini Carbon"]] as const
    ) {
      fixture.env.AGY_CONVERSATION_ID = row.conversationId;
      fixture.env.AGY_MODEL_NAME = row.modelName;
      fixture.env.AGY_TRANSCRIPT_PATH = row.transcriptPath;
      await succeeds(fixture, expected);
    }
  }));

const NON_CONVERSATION_AND_OTHER_CASES: readonly [string, string][] = [
  ["Flash row without conversation", '{"modelName":"Gemini Flash"}'],
  [
    "null conversationId probe row",
    '{"conversationId":null,"toolCall":{"name":"run_command","args":{"CommandLine":"bash /tmp/private-folder-guard-x/shell-syntax-2.sh","Cwd":"/tmp"}}}',
  ],
  ["empty conversationId row", '{"conversationId":"","modelName":"gemini-4-carbon-high"}'],
  ["whitespace conversationId row", '{"conversationId":"   "}'],
  [
    "Gmail probe row",
    '{"timestamp":"2026-11-17T01:10:57.943Z","event":"PreToolUse","matcher":".*","targetHookPath":"/home/joshua/.claude/hooks/block-agy-gmail-send-delete.sh","toolCall":{"name":"run_command"}}',
  ],
  ["other conversation without model", '{"conversationId":"other-conversation"}'],
  [
    "other conversation with unknown model",
    '{"conversationId":"other-conversation","modelName":"Totally Fake Model"}',
  ],
];

async function writeCarbonRows(fixture: Fixture, rows: string[]): Promise<void> {
  await Deno.writeTextFile(fixture.env.AGY_HOOK_RECORD_PATH, rows.join("\n") + "\n");
  fixture.env.AGY_CONVERSATION_ID = CARBON_RECORD.conversationId;
  fixture.env.AGY_MODEL_NAME = CARBON_RECORD.modelName;
  fixture.env.AGY_TRANSCRIPT_PATH = CARBON_RECORD.transcriptPath;
}

for (const [label, line] of NON_CONVERSATION_AND_OTHER_CASES) {
  for (const position of ["before", "after"] as const) {
    Deno.test(`running-model signs Gemini Carbon when ${label} is ${position} running row`, () =>
      withFixture(async (fixture) => {
        const own = JSON.stringify(CARBON_RECORD);
        await writeCarbonRows(fixture, position === "before" ? [line, own] : [own, line]);
        await succeeds(fixture, "Gemini Carbon");
      }));
  }
}

for (
  const [label, line, reason] of [
    ["null literal", "null", "not an object"],
    ["array literal", "[]", "not an object"],
    ["number literal", "42", "not an object"],
    ["string literal", '"text"', "not an object"],
    ["malformed JSON", "{broken", "JSON"],
  ] as const
) {
  for (const position of ["before", "after"] as const) {
    Deno.test(`running-model refuses ${label} ${position} running row`, () =>
      withFixture(async (fixture) => {
        const own = JSON.stringify(CARBON_RECORD);
        await writeCarbonRows(fixture, position === "before" ? [line, own] : [own, line]);
        await refuses(fixture, reason);
      }));
  }
}

Deno.test("running-model refuses record holding only rows that name no conversation", () =>
  withFixture(async (fixture) => {
    const noConversationLines = NON_CONVERSATION_AND_OTHER_CASES.slice(0, 5).map(([, line]) =>
      line
    );
    await writeCarbonRows(fixture, noConversationLines);
    await refuses(fixture, "Cannot tell the running model");
  }));

Deno.test("running-model refuses record whose only row is running conversation without a model", () =>
  withFixture(async (fixture) => {
    await writeCarbonRows(fixture, ['{"conversationId":"agy-conversation"}']);
    await refuses(fixture, "no recorded model");
  }));

Deno.test("running-model resolves agy Claude Opus across interleaved conversations, conversation-less rows, and rejects mismatched context", () =>
  withFixture(async (fixture) => {
    const opus = {
      conversationId: "epsilon",
      modelName: "claude-opus-5-5-high",
      transcriptPath: "/tmp/epsilon.jsonl",
    };
    const hydrogen = {
      conversationId: "gamma",
      modelName: "gemini-4-hydrogen-high",
      transcriptPath: "/tmp/gamma.jsonl",
    };
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      [
        '{"modelName":"Gemini Flash"}',
        JSON.stringify(opus),
        '{"conversationId":null,"toolCall":{"name":"run_command"}}',
        JSON.stringify(hydrogen),
      ].join("\n") + "\n",
    );
    fixture.env.AGY_CONVERSATION_ID = opus.conversationId;
    fixture.env.AGY_MODEL_NAME = opus.modelName;
    fixture.env.AGY_TRANSCRIPT_PATH = opus.transcriptPath;
    await succeeds(fixture, "Claude Opus");

    // A different effort of the same model is a different observation, not this call's evidence.
    fixture.env.AGY_MODEL_NAME = "Claude Opus 5.5 (Low)";
    await refuses(fixture, "Contradictory context: modelName");

    fixture.env.AGY_MODEL_NAME = "gemini-4-hydrogen-high";
    await refuses(fixture, "Contradictory context: modelName");

    fixture.env.AGY_MODEL_NAME = opus.modelName;
    fixture.env.AGY_TRANSCRIPT_PATH = "/tmp/other.jsonl";
    await refuses(fixture, "Contradictory context");
  }));

// web-jam-tools#1878: the tier-order design's "The agy model guard" and "Signing from agy’s
// model record". Every effort signs as its model; the effort never reaches the signature.
for (const [modelName, label] of AGY_ACCEPTED_INPUTS) {
  Deno.test(`running-model signs agy's verified ${modelName} as its ${label} roster entry`, () =>
    withFixture(async (fixture) => {
      await fixture.agy({ ...CARBON_RECORD, modelName });
      await succeeds(fixture, AGY_ROSTER_ENTRY_BY_LABEL[label]);
    }));
}

for (const modelName of AGY_REJECTED_INPUTS) {
  Deno.test(`running-model refuses agy's verified ${JSON.stringify(modelName)}`, () =>
    withFixture(async (fixture) => {
      await fixture.agy({ ...CARBON_RECORD, modelName });
      await refuses(fixture, modelName.trim() ? "no author roster entry" : "missing model");
    }));
}

Deno.test("running-model signs Neon XHigh when a newer complete call replaces a High observation", () =>
  withFixture(async (fixture) => {
    const high = { ...CARBON_RECORD, modelName: "gemini-4-neon-high" };
    const xhigh = { ...CARBON_RECORD, modelName: "gemini-4-neon-xhigh" };
    await fixture.agy(xhigh);
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      `${JSON.stringify(high)}\n${JSON.stringify(xhigh)}\n`,
    );
    await succeeds(fixture, "Gemini Neon");
    // The reverse order leaves High as this conversation's newest observation.
    await Deno.writeTextFile(
      fixture.env.AGY_HOOK_RECORD_PATH,
      `${JSON.stringify(xhigh)}\n${JSON.stringify(high)}\n`,
    );
    await refuses(fixture, "Contradictory context: modelName");
  }));

Deno.test("running-model never lets a typed effort stand in for the recorded one", () =>
  withFixture(async (fixture) => {
    await fixture.agy({ ...CARBON_RECORD, modelName: "gemini-4-neon-high" });
    for (const typed of ["gemini-4-neon-xhigh", "Gemini 4 Neon (High)", "Gemini Neon"]) {
      fixture.env.AGY_MODEL_NAME = typed;
      await refuses(fixture, "Contradictory context: modelName");
    }
  }));

for (const control of AGY_NEGATIVE_CONTROLS) {
  Deno.test(`running-model refuses Neon XHigh with ${control.name}`, () =>
    withAgySigningFixture(async (options, env, recordPath) => {
      assertEquals(await invoke(options), { code: 0, stdout: ["Gemini Neon"], stderr: [] });
      await control.apply(env, recordPath, options);
      const result = await invoke(options);
      assertEquals([result.code, result.stdout], [1, []]);
      assertStringIncludes(result.stderr.join("\n"), control.reason);
    }, NEON_XHIGH));
}

Deno.test("releasing the session guard cannot make an unknown model sign", () =>
  withFixture(async (fixture) => {
    const released = () => ({ released: true, reason: "released for this test" });
    for (const modelName of ["gemini-4-argon-xhigh", "Totally Fake Model"]) {
      assertEquals(checkSessionModel(modelName, released).allowed, true);
      await fixture.agy({ ...CARBON_RECORD, modelName });
      const switchPath = join(fixture.home, "workflow-switch.json");
      await Deno.writeTextFile(
        switchPath,
        JSON.stringify({
          guard: "agy-model-guard",
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        }),
      );
      const result = await new Deno.Command(Deno.execPath(), {
        args: ["task", "running-model"],
        cwd: new URL("..", import.meta.url).pathname,
        clearEnv: true,
        env: {
          ...fixture.env,
          WORKFLOW_SWITCH_PATH: switchPath,
          WORKFLOW_SWITCH_LOG_PATH: join(fixture.home, "workflow-switch.log"),
          PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
        },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals([result.code, new TextDecoder().decode(result.stdout)], [1, ""]);
      assertStringIncludes(new TextDecoder().decode(result.stderr), "no author roster entry");
    }
  }));

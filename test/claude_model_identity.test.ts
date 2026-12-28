// web-jam-tools#2475: which Claude release signs work, read through the real roster and readers.
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { rewriteSigningLines } from "../scripts/gh-write/guard.ts";
import { type Deps as CommentDeps, run as postComment } from "../scripts/post-pr-comment.ts";
import { type Deps as ReviewDeps, run as postReview } from "../scripts/post-pr-review.ts";
import { type Deps as EditDeps, run as editIssue } from "../scripts/edit-issue.ts";
import { runPush } from "../scripts/push.ts";
import { claudeRecordedAuthor, resolveRunningModel } from "../scripts/running-model.ts";
import { selectCurrentReviewFindings } from "../src/fix-pr/review_findings.ts";
import { realProbeRunner } from "../hooks/lib/authored_by_footer.ts";
import { githubPrAttributionSource } from "../src/director/pr_attribution.ts";
import { verifiedWorkerAuthor } from "../src/director/repair_worker.ts";
import {
  readAuthorRoster,
  resolveSetupAuthor,
  resolveSigningAuthor,
} from "../src/shared/codex_running_model.ts";
import {
  CLAUDE_SESSION,
  helperRecord,
  withClaudeSigningFixture,
  writeHelper,
} from "./support/claude_signing_fixture.ts";
import { withAgySigningFixture } from "./support/agy_signing_fixture.ts";
import { withSigningFixture } from "./support/codex_signing_fixture.ts";

/** Every id the plan lists, with the roster entry each tool's own reader gives it. */
const IDS: readonly (readonly [id: string, claude?: string, agy?: string, codex?: string])[] = [
  ["claude-opus-5-6", "Claude Opus"],
  ["claude-sonnet-5-6", "Claude Sonnet 5.6"],
  ["claude-haiku-5-5", "Claude Haiku 5.5"],
  ["claude-opus-5-5", "Claude Opus"],
  ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
  ["claude-sonnet-5-5-high", undefined, "Claude Sonnet 5.5"],
  ["claude-opus-5-5-high", undefined, "Claude Opus"],
  ["claude-fable-5-2", "Claude Fable 5.2"],
  ["gpt-6.2-sol", undefined, undefined, "GPT-6.2 Sol"],
  ["gpt-6.1-terra", undefined, undefined, "GPT-6.1 Terra"],
  ["claude-sonnet-5-60"],
  ["claude-opus-5-6-extra"],
  ["claude-sonnet-5-6-high"],
  [""],
];

async function expectAuthor(read: () => Promise<string>, expected?: string): Promise<void> {
  if (expected === undefined) await assertRejects(read, Error);
  else assertEquals(await read(), expected);
}

for (const [id, claude, agy, codex] of IDS) {
  Deno.test(`model id '${id}' signs only through the tool that runs it`, async () => {
    await withClaudeSigningFixture(
      [id],
      (options) => expectAuthor(() => resolveRunningModel(options), claude),
    );
    await withAgySigningFixture(async (options, env, recordPath) => {
      env.AGY_MODEL_NAME = id;
      await Deno.writeTextFile(
        recordPath,
        JSON.stringify({
          conversationId: env.AGY_CONVERSATION_ID,
          modelName: id,
          transcriptPath: env.AGY_TRANSCRIPT_PATH,
        }) + "\n",
      );
      await expectAuthor(() => resolveRunningModel(options), agy);
    });
    await withSigningFixture(async (options, _env, path) => {
      await Deno.writeTextFile(
        path,
        JSON.stringify({ type: "turn_context", payload: { model: id } }) + "\n",
      );
      await expectAuthor(
        () => resolveRunningModel({ ...options, readRoster: readAuthorRoster }),
        codex,
      );
    });
  });
}

for (
  const [author, label] of [
    ["Claude Code — Sonnet 5.6", "Sonnet"],
    ["Claude Code — Claude Sonnet 5.6", "Sonnet"],
    ["Claude Code — Claude Sonnet 5.6 (High)", "Sonnet"],
    ["Claude Code — Claude Opus 5.6", "Opus"],
    // Signatures already on pull requests keep reading under their own tool and version.
    ["Claude Code — Sonnet 5.5", "Sonnet"],
    ["agy — Claude Sonnet 5.5", "Sonnet"],
    ["agy — Claude Sonnet 5.5 (High)", "Sonnet"],
    ["Claude Code — Claude Opus 5.5", "Opus"],
    ["agy — Claude Sonnet 5.6"],
    ["Codex — Claude Sonnet 5.6"],
    ["Claude Code — Claude Sonnet 5.60"],
    ["Claude Code — Claude Sonnet 5.6.1"],
    ["Claude Code — Claude Sonnet 5.6-extra"],
    ["Claude Code — Claude Sonnet 5.55"],
    ["Claude Code — Claude Haiku 5.50"],
  ]
) {
  Deno.test(`signed author '${author}' ${label ? `reads as ${label}` : "is refused"}`, async () => {
    const read = () => githubPrAttributionSource().label(author);
    if (label) assertEquals(await read(), label);
    else await assertRejects(read, Error, "not on the roster");
  });
}

for (
  const [models, typed, accepted] of [
    [["claude-sonnet-5-6"], "Claude Code — Sonnet 5.6", true],
    [["claude-sonnet-5-6"], "Claude Code — Claude Sonnet 5.6 (High)", true],
    [["claude-sonnet-5-5"], "Claude Code — Claude Sonnet 5.5", true],
    [["claude-sonnet-5-6-20261215"], "Claude Code — Sonnet 5.6", true],
    [["claude-opus-5-6", "claude-sonnet-5-6", "claude-opus-5-6"], "Claude Code — Sonnet 5.6", true],
    [["claude-sonnet-5-5", "claude-sonnet-5-6"], "Claude Code — Sonnet 5.5", false],
    [["claude-sonnet-5-5", "claude-sonnet-5-6"], "Claude Code — Sonnet 5.6", false],
    [["claude-sonnet-5-6", "claude-sonnet-5-60"], "Claude Code — Sonnet 5.6", false],
    [["claude-sonnet-5-5", "claude-sonnet-5-6"], "Claude Code — Claude Opus", true],
    [["claude-sonnet-5-6"], "Claude Code — Sonnet 5.6-extra", false],
    [["claude-sonnet-5-6"], "Claude Code — Sonnet 5.6 extra", false],
    [["claude-sonnet-5-6"], "agy — Claude Sonnet 5.6", false],
    [["claude-opus-5-6"], "Claude Code — Claude Opus", true],
    [["claude-sonnet-5-6"], "Claude Code — Sonnet 5.5", false],
    [["claude-sonnet-5-5"], "Claude Code — Sonnet 5.6", false],
    [["claude-opus-5-6"], "Claude Code — Sonnet 5.6", false],
    [["claude-sonnet-5-60"], "Claude Code — Sonnet 5.6", false],
    [[""], "Claude Code — Sonnet 5.6", false],
  ] as const
) {
  Deno.test(`a session recording [${models}] ${accepted ? "signs" : "cannot sign"} '${typed}'`, () =>
    withClaudeSigningFixture(models, async (options) => {
      for (const sign of [resolveSigningAuthor, resolveSetupAuthor]) {
        if (accepted) assertEquals(await sign(typed, options), typed);
        else await assertRejects(() => sign(typed, options), Error, "Refusing to sign");
      }
    }));
}

const S55 = "claude-sonnet-5-5", S56 = "claude-sonnet-5-6", OPUS = "claude-opus-5-6";
const SONNET55 = "Claude Code — Claude Sonnet 5.5", SONNET56 = "Claude Code — Claude Sonnet 5.6";
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

for (const helper of ["agent-one.jsonl", "workflows/wf_one/agent-one.jsonl"]) {
  Deno.test(`a Sonnet helper recorded at ${helper} signs under its Opus parent`, () =>
    withClaudeSigningFixture([OPUS], async (options, env) => {
      assertEquals(await resolveSetupAuthor(SONNET56, options), SONNET56);
      await assertRejects(() => resolveSetupAuthor(SONNET55, options), Error, "Refusing to sign");
      const recorded = await claudeRecordedAuthor(helperRecord(env.HOME, helper), options, true);
      assertEquals(recorded, "Claude Sonnet 5.6");
    }, { [helper]: [S56] }));
}

for (
  const [name, main, helpers] of [
    ["the main session and a helper", [S55], { "one.jsonl": [S56] }],
    ["two helpers", [OPUS], { "one.jsonl": [S55], "two.jsonl": [S56] }],
    ["a workflow helper", [S55], { "workflows/wf_one/one.jsonl": [S56] }],
    ["one helper", [OPUS], { "one.jsonl": [S55, S56] }],
  ] as const
) {
  Deno.test(`a session signs as neither Sonnet version when ${name} ran both`, () =>
    withClaudeSigningFixture(main, async (options) => {
      for (const typed of [SONNET55, SONNET56]) {
        await assertRejects(() => resolveSigningAuthor(typed, options), Error, "session also ran");
      }
    }, helpers));
}

Deno.test("a version recorded during the wait counts, whatever else is running", async () => {
  const busy = {
    type: "assistant",
    message: { model: OPUS, content: [{ type: "tool_use", id: "busy", name: "Bash", input: {} }] },
  };
  for (const [late, accepted] of [[S55, true], [S56, false]] as const) {
    await withClaudeSigningFixture([S55, busy], async (options, env) => {
      // The wait is measured from the start of this process.
      const waiting = { ...options, recordWaitMs: performance.now() + 1_000 };
      const signed = Promise.allSettled([resolveSigningAuthor(SONNET55, waiting)]);
      await pause(300);
      await writeHelper(env.HOME, "late.jsonl", [late]);
      assertEquals((await signed)[0].status, accepted ? "fulfilled" : "rejected");
    });
  }
});

Deno.test("a synthetic API error is not a Sonnet version that ran", async () => {
  const error = (model: string) => ({
    type: "assistant",
    isApiErrorMessage: true,
    message: { model, content: [] },
  });
  await withClaudeSigningFixture([OPUS], async (options) => {
    await assertRejects(() => resolveSigningAuthor(SONNET56, options), Error, "no Sonnet turn");
  }, { "one.jsonl": [error(S56)] });
  await withClaudeSigningFixture([S55], async (options) => {
    assertEquals(await resolveSigningAuthor(SONNET55, options), SONNET55);
  }, { "one.jsonl": [error(S56)] });
});

Deno.test("a helper turn marked only by its role counts as a turn", () =>
  withClaudeSigningFixture([S55], async (options, env) => {
    const path = helperRecord(env.HOME, "one.jsonl");
    assertEquals(await claudeRecordedAuthor(path, options, true), "Claude Sonnet 5.6");
    for (const typed of [SONNET55, SONNET56]) {
      await assertRejects(() => resolveSigningAuthor(typed, options), Error, "session also ran");
    }
  }, { "one.jsonl": [{ message: { role: "assistant", model: S56, content: [] } }] }));

Deno.test("a session record that cannot be read in full refuses the signature", async () => {
  const whole = JSON.stringify({ type: "assistant", message: { model: S56, content: [] } });
  for (
    const [spoil, reason] of [
      [(path: string) => Deno.chmod(path, 0), "Permission denied"],
      [(path: string) => Deno.writeTextFile(path, whole.slice(0, -1)), "complete transcript"],
      [(path: string) => Deno.writeTextFile(path, `${whole.slice(0, -1)}\n${whole}\n`), "complete"],
    ] as const
  ) {
    await withClaudeSigningFixture([S55], async (options, env) => {
      await spoil(helperRecord(env.HOME, "one.jsonl"));
      const sign = () => resolveSigningAuthor(SONNET55, options);
      const error = await assertRejects(sign, Error, "session record cannot be read");
      assertStringIncludes(error.message, reason);
    }, { "one.jsonl": [S55] });
  }
});

const PROMPT = { type: "user", message: { role: "user", content: "Start" } };
const turn = (model: unknown) => ({ type: "assistant", message: { model, content: [] } });

for (
  const [name, records] of [
    ["is empty", []],
    ["holds only its prompt", [PROMPT]],
    ["holds only a logged request", [{ type: "api-request-blob", message: { role: "assistant" } }]],
    ["names its model as a list", [turn([S56])]],
    ["names its model as a list after a good turn", [turn(S55), turn([S56])]],
    ["names no model", [turn(undefined)]],
    ["names an empty model", [turn("")]],
    ["names a blank model", [turn("  ")]],
    ["holds a reply with no type and no model", [turn(OPUS), {
      message: { role: "assistant", content: [{ type: "text", text: "Done" }] },
    }]],
  ] as const
) {
  Deno.test(`no Sonnet version signs while a helper's record ${name}`, () =>
    withClaudeSigningFixture([S55], async (options) => {
      const sign = () => resolveSigningAuthor(SONNET55, options);
      await assertRejects(sign, Error, "session record cannot be read");
    }, { "one.jsonl": records }));
}

for (const [first, accepted] of [[S55, true], [S56, false]] as const) {
  Deno.test(`a helper's late first turn on ${first} is waited for`, () =>
    withClaudeSigningFixture([S55], async (options, env) => {
      const signed = Promise.allSettled([resolveSigningAuthor(SONNET55, options)]);
      await pause(300);
      await writeHelper(env.HOME, "one.jsonl", [PROMPT, first]);
      const [result] = await signed;
      assertEquals(result.status, accepted ? "fulfilled" : "rejected");
      if (result.status === "rejected") assertStringIncludes(`${result.reason}`, "also ran");
    }, { "one.jsonl": [PROMPT] }));
}

Deno.test("a workflow's own log and a logged request do not hold up a signature", () =>
  withClaudeSigningFixture([S55], async (options) => {
    assertEquals(await resolveSigningAuthor(SONNET55, options), SONNET55);
  }, {
    "workflows/wf_one/journal.jsonl": [{ type: "launched" }, { type: "started", agentId: "one" }],
    "workflows/wf_two/journal.jsonl": [{ type: "launched" }],
    "workflows/wf_one/agent-one.jsonl": [
      PROMPT,
      { type: "api-request-blob", message: { role: "assistant" } },
      S55,
    ],
  }));

for (const [first, accepted] of [[S55, true], [S56, false], [undefined, false]] as const) {
  Deno.test(`a started workflow helper ${first ? `that ran ${first}` : "with no record"} ${accepted ? "lets" : "stops"} 5.5 sign`, () =>
    withClaudeSigningFixture([S55], async (options, env) => {
      const signed = Promise.allSettled([resolveSigningAuthor(SONNET55, options)]);
      await pause(300);
      if (first) await writeHelper(env.HOME, "workflows/wf_one/agent-one.jsonl", [first]);
      assertEquals((await signed)[0].status, accepted ? "fulfilled" : "rejected");
    }, { "workflows/wf_one/journal.jsonl": [{ type: "started", agentId: "one" }] }));
}

for (const agentId of [undefined, 7, "../one"]) {
  Deno.test(`a workflow that started a helper named ${agentId} stops a Sonnet signature`, () =>
    withClaudeSigningFixture([S55], async (options) => {
      const sign = () => resolveSigningAuthor(SONNET55, options);
      await assertRejects(sign, Error, "without a readable id");
    }, { "workflows/wf_one/journal.jsonl": [{ type: "started", agentId }] }));
}

for (const damaged of ["before", "after"]) {
  Deno.test(`a helper named in a workflow's log still counts once the log is cut short, with a damaged row ${damaged} it`, () => {
    const rows = [{ type: "started" }, { type: "started", agentId: "one" }];
    const log = "workflows/wf_one/journal.jsonl", launched = { type: "launched" };
    return withClaudeSigningFixture([S55], async (options, env) => {
      const signed = Promise.allSettled([resolveSigningAuthor(SONNET55, options)]);
      await pause(120);
      await writeHelper(env.HOME, log, [launched]);
      assertEquals((await signed)[0].status, "rejected");
    }, { [log]: [launched, ...(damaged === "before" ? rows : rows.toReversed())] });
  });
}

for (const [name, tail] of [["whole", ""], ["followed by a broken line", "{"]] as const) {
  Deno.test(`a version read once still counts after its record is cut short, ${name}`, () =>
    withClaudeSigningFixture([S55], async (options, env) => {
      const path = helperRecord(env.HOME, "one.jsonl"), whole = await Deno.readTextFile(path);
      await Deno.writeTextFile(path, whole + tail);
      const signed = Promise.allSettled([resolveSigningAuthor(SONNET55, options)]);
      await pause(120);
      await Deno.writeTextFile(path, whole.split("\n")[0] + "\n");
      await writeHelper(env.HOME, "two.jsonl", [PROMPT, OPUS]);
      const [result] = await signed;
      assertEquals(result.status, "rejected");
      if (result.status === "rejected") assertStringIncludes(`${result.reason}`, "also ran");
    }, { "one.jsonl": [S55, S56], "two.jsonl": [PROMPT] }));
}

for (const gone of ["one.jsonl", "."]) {
  Deno.test(`a helper's record found once still counts after ${gone === "." ? "its folder" : "it"} is gone`, () =>
    withClaudeSigningFixture([S55], async (options, env) => {
      await Deno.writeTextFile(helperRecord(env.HOME, "one.jsonl"), "{", { append: true });
      const signed = Promise.allSettled([resolveSigningAuthor(SONNET55, options)]);
      await pause(120);
      await Deno.remove(helperRecord(env.HOME, gone), { recursive: true });
      const [result] = await signed;
      assertEquals(result.status, "rejected");
    }, { "one.jsonl": [S56] }));
}

Deno.test("a line still being written is read again once it is complete", () =>
  withClaudeSigningFixture([S55], async (options, env) => {
    const path = helperRecord(env.HOME, "one.jsonl"), whole = await Deno.readTextFile(path);
    await Deno.writeTextFile(path, whole.slice(0, -9));
    const signed = resolveSigningAuthor(SONNET55, options);
    await pause(300);
    await Deno.writeTextFile(path, whole);
    assertEquals(await signed, SONNET55);
  }, { "one.jsonl": [S55] }));

for (
  const [work, pushes] of [
    [SONNET56, true],
    [SONNET55, false],
    ["Claude Code — Bogus 9", false],
  ] as const
) {
  Deno.test(`a fix comment with work by '${work}' ${pushes ? "is pushed" : "never reaches the push"}`, async () => {
    const file = await Deno.makeTempFile({ suffix: ".md" });
    try {
      await Deno.writeTextFile(
        file,
        `Fixed it.\n\n🤖 Work by ${work}\n\n🤖 Fixed by ${SONNET56}\n`,
      );
      await withClaudeSigningFixture([S56], async (signing) => {
        const repo = "WebJamApps/fixture", reached: string[] = [];
        const reach = (step: string) => () => {
          reached.push(step);
          return Promise.resolve(0);
        };
        const text = "/fix-pr fixture#7";
        const code = await runPush(["--fix-comment", file], undefined, {
          branch: "fixture",
          signing,
          readSkillCall: () => Promise.resolve({ name: "fix-pr", arguments: "fixture#7", text }),
          runGit: () => Promise.resolve({ code: 0, stdout: `https://github.com/${repo}.git` }),
          lookupPullRequest: () =>
            Promise.resolve({
              number: 7,
              state: "OPEN",
              headRefName: "fixture",
              headRepository: { nameWithOwner: repo },
              isCrossRepository: false,
            }),
          spawnPush: reach("push"),
          postComment: reach("comment"),
        });
        assertEquals([code, reached], pushes ? [0, ["push", "comment"]] : [1, []]);
      });
    } finally {
      await Deno.remove(file);
    }
  });
}

for (const id of [undefined, ""]) {
  Deno.test(`a new Sonnet footer is refused when the session id is ${id === "" ? "empty" : "absent"}`, () =>
    withClaudeSigningFixture([S56], async (options, env) => {
      if (id === undefined) delete env.CLAUDE_CODE_SESSION_ID;
      else env.CLAUDE_CODE_SESSION_ID = id;
      for (const sign of [resolveSigningAuthor, resolveSetupAuthor]) {
        await assertRejects(() => sign(SONNET56, options), Error, "names no Claude Code session");
      }
    }));
}

Deno.test("a Sonnet signature is refused when its session record is missing", () =>
  withClaudeSigningFixture(["claude-sonnet-5-6"], async (options, env) => {
    env.CLAUDE_CODE_SESSION_ID = "another-session";
    await assertRejects(
      () => resolveSigningAuthor("Claude Code — Sonnet 5.6", options),
      Error,
      "found 0",
    );
  }));

for (const version of ["claude-opus-5-5", "claude-opus-5-6"]) {
  Deno.test(`Claude Opus signs unversioned while ${version} is verified separately`, () =>
    withClaudeSigningFixture([version], async (options) => {
      assertEquals(await resolveRunningModel(options), "Claude Opus");
      for (const model of ["claude-opus-5-5", "claude-opus-5-6"]) {
        const author = () =>
          verifiedWorkerAuthor(
            {
              tool: "claude-code",
              model,
              sessionRef: CLAUDE_SESSION,
            } as Parameters<typeof verifiedWorkerAuthor>[0],
            options,
          );
        if (model === version) assertEquals(await author(), "Claude Code — Claude Opus");
        else await assertRejects(author, Error, "worker model changed");
      }
    }));
}

/** Records every command; a mismatch must be refused before any of them runs. */
function recorder() {
  const calls: string[][] = [];
  return {
    calls,
    runCmd: (cmd: string[]) => {
      calls.push(cmd);
      return Promise.resolve({ code: 0, stdout: '{"body":"Old"}', stderr: "" });
    },
    sleep: () => Promise.resolve(),
    probeScriptPath: "/fake/probe",
  };
}

const TARGET = ["--repo", "WebJamApps/fixture"];

for (const [version, accepted] of [["5.6", true], ["5.5", false]] as const) {
  Deno.test(`comment, review and issue commands ${accepted ? "accept" : "refuse"} Sonnet ${version} from a 5.6 session`, () =>
    withClaudeSigningFixture(["claude-sonnet-5-6"], async (signing) => {
      const author = `Claude Code — Claude Sonnet ${version}`;
      const errors: string[] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => errors.push(args.join(" "));
      const comment = recorder(), review = recorder(), issue = recorder();
      const reviewBody = `## PR Review Summary\n\n🤖 Reviewed by ${author}\n`;
      let codes: number[];
      try {
        codes = [
          await postComment([...TARGET, "--pr", "7", "--body-file", "/f.md"], {
            ...comment,
            signing,
            readFileText: () => Promise.resolve(`Done.\n\n🤖 Fixed by ${author}\n`),
          } as CommentDeps),
          await editIssue(
            [...TARGET, "--issue", "7", "--author", author, "--body-file", "/f.md"],
            {
              ...issue,
              signing,
              readFileText: () => Promise.resolve("Content\n"),
            } as EditDeps,
          ),
        ];
        if (accepted) {
          assertEquals(await rewriteSigningLines(reviewBody, signing, true), reviewBody);
        } else {
          codes.push(
            await postReview([...TARGET, "--pr", "7", "--body-file", "/f.md"], {
              ...review,
              signing,
              readFileText: () => Promise.resolve(reviewBody),
            } as ReviewDeps),
          );
        }
      } finally {
        console.error = original;
      }
      assertEquals(codes, accepted ? [0, 0] : [1, 1, 1], errors.join("\n"));
      if (accepted) {
        const edit = issue.calls.find((cmd) => cmd.includes("--body"))!;
        assertStringIncludes(edit[edit.indexOf("--body") + 1], `🤖 Authored by ${author}`);
      } else {
        assertEquals([...comment.calls, ...review.calls, ...issue.calls], []);
        assertEquals(errors.filter((line) => line.includes("Refusing to sign")).length, 3);
      }
    }));
}

/** Runs a posting command against recorded GitHub calls and the real author roster check. */
async function posts(
  run: typeof postComment | typeof postReview,
  body: string,
  signing: Parameters<typeof resolveSigningAuthor>[1],
): Promise<{ posted: boolean; error: string }> {
  const writes: string[][] = [], errors: string[] = [];
  let postedBody = body;
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    const code = await run([...TARGET, "--pr", "7", "--body-file", "/f.md"], {
      signing,
      readFileText: () => Promise.resolve(body),
      sleep: () => Promise.resolve(),
      runCmd: async (cmd: string[]) => {
        if (cmd.includes("--check-author")) return realProbeRunner(cmd);
        if (cmd[2] !== "view") {
          writes.push(cmd);
          postedBody = await rewriteSigningLines(body, signing, true);
        }
        const stdout = cmd.includes("--jq")
          ? JSON.stringify({ head_sha: "abc" })
          : JSON.stringify({ reviews: [{ body: postedBody, commit: { oid: "abc" } }] });
        return { code: 0, stdout, stderr: "" };
      },
    });
    assertEquals(code === 0, writes.length === 1, errors.join("\n"));
    return { posted: writes.length === 1, error: errors.join("\n") };
  } finally {
    console.error = original;
  }
}

const review = (author: string) =>
  `## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by ${author}\n`;
const followUp = (author: string) =>
  `## PR Review Summary\n**✅ Approved**\n\n### 🟡 Suggestions\n- 🟡 Note.\n\n🤖 Reviewed by ${author}\n`;

for (
  const [author, posted] of [
    [SONNET56, true],
    ["Claude Code — Sonnet 5.6", true],
    ["Claude Code — Claude Opus 5.6", true],
    ["agy — Claude Sonnet 5.6", false],
    ["Claude Code — Sonnet 5.6-extra", false],
    ["Claude Code — Bogus 9", false],
    [SONNET55, false],
  ] as const
) {
  Deno.test(`a review and its follow-up signed '${author}' are ${posted ? "posted" : "refused"}`, () =>
    withClaudeSigningFixture([S56], async (signing) => {
      for (const [run, body] of [[postReview, review], [postComment, followUp]] as const) {
        assertEquals((await posts(run, body(author), signing)).posted, posted);
      }
    }));
}

Deno.test("every signature in a comment is verified", () =>
  withClaudeSigningFixture([S56], async (signing) => {
    const body = (work: string, fixed: string) => `🤖 Work by ${work}\n\n🤖 Fixed by ${fixed}\n`;
    assertEquals((await posts(postComment, body(SONNET56, SONNET56), signing)).posted, true);
    for (const [work, fixed] of [[SONNET56, SONNET55], [SONNET55, SONNET56]]) {
      const result = await posts(postComment, body(work, fixed), signing);
      assertEquals(result.posted, false);
      assertStringIncludes(result.error, `Refusing to sign as '${SONNET55}'`);
    }
  }));

Deno.test("the real comment command signs only as the Sonnet version its helper ran", async () => {
  const file = await Deno.makeTempFile({ suffix: ".md" });
  try {
    await Deno.writeTextFile(file, `Fixed it.\n\n🤖 Fixed by ${SONNET55}\n`);
    const args = ["--repo", "WebJamApps/fixture", "--pr", "7", "--body-file", file, "--dry-run"];
    const cache = await new Deno.Command("deno", { args: ["info", "--json"] }).output();
    const DENO_DIR = JSON.parse(new TextDecoder().decode(cache.stdout)).denoDir;
    for (const [helper, code] of [[S55, 0], [S56, 1]] as const) {
      await withClaudeSigningFixture([OPUS], async (_options, env) => {
        const { CODEX_THREAD_ID: _codex, ...inherited } = Deno.env.toObject();
        const result = await new Deno.Command("deno", {
          args: ["task", "--config", `${ROOT}/deno.json`, "post-pr-comment", ...args],
          env: { ...inherited, ...env, DENO_DIR },
          clearEnv: true,
        }).output();
        assertEquals(result.code, code, new TextDecoder().decode(result.stderr));
      }, { "one.jsonl": [helper] });
    }
  } finally {
    await Deno.remove(file);
  }
});

Deno.test("reviews signed by either Sonnet release or an older Opus keep their signatures", () => {
  for (
    const reviewer of [
      "Claude Code — Sonnet 5.5",
      "Claude Code — Claude Sonnet 5.6",
      "Claude Code — Opus 4.8",
    ]
  ) {
    const body = `## PR Review Summary\n**✅ Approved**\n\n🤖 Reviewed by ${reviewer}`;
    const found = selectCurrentReviewFindings({
      reviews: [{ body, submittedAt: "2026-12-01T00:00:00Z", commit: { oid: "a".repeat(40) } }],
      comments: [],
    });
    assertEquals(found.map((item) => item.body), [body]);
  }
});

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
    ["a finished helper", [S55], { "workflows/wf_one/one.jsonl": [{ ended: S56 }] }],
    ["one helper", [OPUS], { "one.jsonl": [{ ended: S55 }, S56] }],
  ] as const
) {
  Deno.test(`a session signs as neither Sonnet version when ${name} ran both`, () =>
    withClaudeSigningFixture(main, async (options) => {
      for (const typed of [SONNET55, SONNET56]) {
        await assertRejects(() => resolveSigningAuthor(typed, options), Error, "session also ran");
      }
    }, helpers));
}

Deno.test("signing waits for its own command and judges what is recorded by then", async () => {
  for (const [late, accepted] of [[S55, true], [S56, false]] as const) {
    await withClaudeSigningFixture([{ ended: S55 }], async (options, env) => {
      const signed = Promise.allSettled([
        resolveSigningAuthor(SONNET55, { ...options, callWaitMs: 5_000 }),
      ]);
      await new Promise((done) => setTimeout(done, 300));
      await writeHelper(env.HOME, "late.jsonl", [late]);
      assertEquals((await signed)[0].status, accepted ? "fulfilled" : "rejected");
    });
  }
});

Deno.test("a command that is never recorded signs once the wait is over", () =>
  withClaudeSigningFixture([{ ended: S56 }], async (options) => {
    const waiting = { ...options, callWaitMs: 300 };
    assertEquals(await resolveSigningAuthor(SONNET56, waiting), SONNET56);
    await assertRejects(() => resolveSigningAuthor(SONNET55, waiting), Error, "Refusing to sign");
  }));

Deno.test("a Sonnet signature is refused when a helper's record cannot be read", () =>
  withClaudeSigningFixture([S56], async (options, env) => {
    await Deno.chmod(helperRecord(env.HOME, "one.jsonl"), 0);
    await assertRejects(
      () => resolveSigningAuthor(SONNET56, options),
      Deno.errors.PermissionDenied,
    );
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
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    const code = await run([...TARGET, "--pr", "7", "--body-file", "/f.md"], {
      signing,
      readFileText: () => Promise.resolve(body),
      sleep: () => Promise.resolve(),
      runCmd: (cmd: string[]) => {
        if (cmd.includes("--check-author")) return realProbeRunner(cmd);
        if (cmd[2] !== "view") writes.push(cmd);
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      },
    });
    assertEquals(code === 0, writes.length === 1, errors.join("\n"));
    return { posted: writes.length === 1, error: errors.join("\n") };
  } finally {
    console.error = original;
  }
}

const review = (author: string) => `## PR Review Summary\n\n🤖 Reviewed by ${author}\n`;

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
      for (const run of [postReview, postComment]) {
        assertEquals((await posts(run, review(author), signing)).posted, posted);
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

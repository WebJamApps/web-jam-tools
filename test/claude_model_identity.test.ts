// web-jam-tools#2475: which Claude release signs work, read through the real roster and readers.
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { rewriteSigningLines } from "../scripts/gh-write/guard.ts";
import { type Deps as CommentDeps, run as postComment } from "../scripts/post-pr-comment.ts";
import { type Deps as ReviewDeps, run as postReview } from "../scripts/post-pr-review.ts";
import { type Deps as EditDeps, run as editIssue } from "../scripts/edit-issue.ts";
import { claudeRecordedAuthor, resolveRunningModel } from "../scripts/running-model.ts";
import { selectCurrentReviewFindings } from "../src/fix-pr/review_findings.ts";
import { githubPrAttributionSource } from "../src/director/pr_attribution.ts";
import { verifiedWorkerAuthor } from "../src/director/repair_worker.ts";
import {
  readAuthorRoster,
  resolveSetupAuthor,
  resolveSigningAuthor,
} from "../src/shared/codex_running_model.ts";
import { CLAUDE_SESSION, withClaudeSigningFixture } from "./support/claude_signing_fixture.ts";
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
    // The session did the work on 5.5 before the operator switched it.
    [["claude-sonnet-5-5", "claude-sonnet-5-6"], "Claude Code — Sonnet 5.5", true],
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

for (const helper of ["agent-one.jsonl", "workflows/wf_one/agent-one.jsonl"]) {
  Deno.test(`a Sonnet helper recorded at ${helper} signs under its Opus parent`, () =>
    withClaudeSigningFixture(
      ["claude-opus-5-6"],
      async (options, env) => {
        const typed = "Claude Code — Claude Sonnet 5.6";
        assertEquals(await resolveSigningAuthor(typed, options), typed);
        await assertRejects(
          () => resolveSigningAuthor("Claude Code — Sonnet 5.5", options),
          Error,
          "records claude-opus-5-6, claude-sonnet-5-6",
        );
        const path = join(env.HOME, ".claude/projects/one", CLAUDE_SESSION, "subagents", helper);
        assertEquals(await claudeRecordedAuthor(path, options, true), "Claude Sonnet 5.6");
      },
      { [helper]: "claude-sonnet-5-6" },
    ));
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

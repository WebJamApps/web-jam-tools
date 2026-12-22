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
  call,
  CLAUDE_SESSION,
  helperRecord,
  type Recorded,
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
    [["claude-sonnet-5-5", "claude-sonnet-5-6"], "Claude Code — Sonnet 5.5", false],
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
const BODY = "/work/body.md", CHECKOUT = "/tmp/checkout";
const wrote = (model: string, file = BODY, options = {}) =>
  call(model, "Write", { file_path: file }, options);
const running = (model: string, command: string) =>
  call(model, "Bash", { command }, { failed: null });

for (const helper of ["agent-one.jsonl", "workflows/wf_one/agent-one.jsonl"]) {
  Deno.test(`a Sonnet helper recorded at ${helper} signs under its Opus parent`, () =>
    withClaudeSigningFixture([OPUS], async (options, env) => {
      assertEquals(await resolveSetupAuthor(SONNET56, options), SONNET56);
      await assertRejects(() => resolveSetupAuthor(SONNET55, options), Error, "Refusing to sign");
      const recorded = await claudeRecordedAuthor(helperRecord(env.HOME, helper), options, true);
      assertEquals(recorded, "Claude Sonnet 5.6");
    }, { [helper]: running(S56, `handle-agy-tasks.sh --setup-only --author "${SONNET56}"`) }));
}

Deno.test("a helper's running call is found once its turn reaches the transcript", () =>
  withClaudeSigningFixture([OPUS], async (options, env) => {
    const signed = resolveSetupAuthor(SONNET56, { ...options, callWaitMs: 5_000 });
    await new Promise((done) => setTimeout(done, 300));
    await writeHelper(
      env.HOME,
      "late.jsonl",
      running(S56, `handle-agy-tasks.sh --setup-only --author "${SONNET56}"`),
    );
    assertEquals(await signed, SONNET56);
  }, { "late.jsonl": ["claude-haiku-5-5"] }));

Deno.test("signing waits for an edit still in progress and credits it once it finishes", () =>
  withClaudeSigningFixture(wrote(S56), async (options, env) => {
    const [use, result] = wrote(S55, BODY, later);
    await writeHelper(env.HOME, "one.jsonl", [use]);
    const waiting = { ...options, callWaitMs: 5_000, work: FILE };
    const signed = Promise.allSettled(
      [SONNET55, SONNET56].map((typed) => resolveSigningAuthor(typed, waiting)),
    );
    await new Promise((done) => setTimeout(done, 300));
    await writeHelper(env.HOME, "one.jsonl", [use, result]);
    assertEquals((await signed).map((item) => item.status), ["fulfilled", "rejected"]);
  }));

type Work = NonNullable<Parameters<typeof resolveSigningAuthor>[1]>["work"];
const POST = `deno task post-pr-review --body-file ${BODY}`;
const shell = (model: string, command: string, options = {}) =>
  call(model, "Bash", { command }, options);
const commit = (model: string, options = {}, dir = CHECKOUT) =>
  shell(model, `cd ${dir} && git commit -qm x`, options);
const later = { at: "2026-12-21T11:00:00Z" };
const unfinished = { ...later, failed: null };
const FILE: Work = { files: [BODY] }, DIR: Work = { dir: CHECKOUT };

for (
  const [name, main, helpers, work, signs] of [
    ["the writer before a model switch", [...wrote(S55), S56], [], FILE, [SONNET55]],
    ["the last writer of the file", [...wrote(S55), ...wrote(S56, BODY, later)], [], FILE, [
      SONNET56,
    ]],
    [
      "nobody after another model overwrites the file",
      [...wrote(S55), ...wrote(OPUS, BODY, later)],
      [],
      FILE,
      [],
    ],
    [
      "nobody after another model's shell overwrites it",
      [...wrote(S55), ...shell(OPUS, "sed -i s/a/b/ body.md", later)],
      [],
      FILE,
      [],
    ],
    [
      "the writer, not a later writer of a namesake",
      [...wrote(S55), ...shell(S56, "date > /other/body.md", later)],
      [],
      FILE,
      [SONNET55],
    ],
    [
      "a writer naming the file by a variable",
      [...shell(S55, 'F="/work/body.md"; date > "$F"'), S56],
      [],
      FILE,
      [SONNET55],
    ],
    ...[
      "cat /other/body.md",
      `cat ${BODY}`,
      "deno task post-pr-review --body-file /other/body.md",
      `echo post-pr-review ${BODY}`,
      `grep "${SONNET55}" ${BODY}`,
      `bash /tmp/check.sh scripts/post-pr-review.ts ${BODY}`,
      `deno task test --filter post-pr-review ${BODY}`,
      `deno task --filter post-pr-review ${BODY}`,
      `deno test scripts/post-pr-review.ts --body-file ${BODY}`,
      `deno task post-pr-review --body-file /other/body.md --repo ${BODY}`,
      `deno task post-pr-review --fix-comment ${BODY}`,
      `${POST} --body-file /other/body.md`,
      "cd /work && deno task --config /other/deno.json post-pr-review --body-file body.md",
      "deno task push --repo-dir /other --fix-comment body.md",
      "env -C /other deno task post-pr-review --body-file body.md",
      `ssh host "${POST}"`,
    ].map((
      command,
    ) => [`nobody while a helper only runs: ${command}`, [OPUS], running(S55, command), FILE, []]),
    ...[
      `timeout 60 ${POST} 2>&1 | tail -3`,
      `cd /work && OUT=$(deno task --config /work/deno.json post-pr-review --body-file=body.md); echo "$OUT"`,
      `if true; then bash -c "${POST}"; fi`,
      `deno run -A scripts/post-pr-comment.ts --repo x --body-file ${BODY}`,
      `deno task -q -c /x/deno.json edit-issue --issue 7 -F ${BODY}`,
      `deno task design:file-plan ${BODY} --author x`,
      `deno run -A src/design-issue/cli.ts file-plan --plan ${BODY}`,
    ].map((
      command,
    ) => [`the helper running: ${command}`, [OPUS], running(S55, command), FILE, [SONNET55]]),
    [
      "the helper naming itself in the checkout",
      [OPUS],
      running(S55, `cd ${CHECKOUT} && create-draft-pr.sh --author "${SONNET55}"`),
      DIR,
      [SONNET55],
    ],
    [
      "nobody while a helper signs in a sibling",
      [OPUS],
      running(S55, `cd ${CHECKOUT}-2 && create-draft-pr.sh --author "${SONNET55}"`),
      DIR,
      [],
    ],
    ["a shell writer", call(S55, "Bash", { command: "cat > body.md" }), [S56], FILE, [SONNET55]],
    ["the session, never an unrelated helper", wrote(S56), [S55], FILE, [SONNET56]],
    ["the session running the command", running(S56, POST), [S55], FILE, [SONNET56]],
    ["nobody after a failed write", [...wrote(S55, BODY, { failed: true }), OPUS], [], FILE, []],
    [
      "the finished writer, never a later unfinished edit",
      wrote(S56),
      wrote(S55, BODY, unfinished),
      FILE,
      [SONNET56],
    ],
    [
      "the finished writer, never a later unfinished command",
      wrote(S56),
      shell(S55, "date > body.md", unfinished),
      FILE,
      [SONNET56],
    ],
    [
      "the writer whose one command also posts",
      [OPUS],
      shell(S55, `date > body.md; ${POST}`, unfinished),
      FILE,
      [SONNET55],
    ],
    [
      "nobody when another model's posting command may rewrite it",
      wrote(S56),
      shell(S55, `date > body.md; ${POST}`, unfinished),
      FILE,
      [],
    ],
    [
      "nobody when another model's failed command may have rewritten it",
      wrote(S56),
      shell(OPUS, `date > body.md; ${POST}`, { ...later, failed: true }),
      FILE,
      [],
    ],
    [
      "the writer who replaced a failed command's text",
      shell(S55, "date > body.md", { failed: true }),
      wrote(S56, BODY, later),
      FILE,
      [SONNET56],
    ],
    ["the committer, never a later unfinished commit", commit(S55), commit(S56, unfinished), DIR, [
      SONNET55,
    ]],
    [
      "the committer, never a later unfinished edit",
      commit(S55),
      wrote(S56, `${CHECKOUT}/a.ts`, unfinished),
      DIR,
      [SONNET55],
    ],
    ["nobody without a responsible turn", [S56], [S55], FILE, []],
    ["the committer before a switch", [...commit(S55), S56], [], DIR, [SONNET55]],
    ["the helper that committed", [OPUS], commit(S56), DIR, [SONNET56]],
    ["the helper that edited", [OPUS], wrote(S55, `${CHECKOUT}/a.ts`), DIR, [SONNET55]],
    ["a sibling checkout's own helper only", commit(S56), wrote(S55, `${CHECKOUT}-2/a.ts`), DIR, [
      SONNET56,
    ]],
    ...[
      `cd ${CHECKOUT}-2 && git commit -qm x`,
      `git -C ${CHECKOUT}-2 commit -qm x`,
      `cd ${CHECKOUT} && git -C ../checkout-2 commit -qm x`,
      `git --git-dir=${CHECKOUT}-2/.git commit -qm x`,
      `cd ${CHECKOUT}-2 && git commit -qm "same as ${CHECKOUT}"`,
      `echo git commit ${CHECKOUT}`,
      `cd ${CHECKOUT} && GIT_DIR=${CHECKOUT}-2/.git GIT_WORK_TREE=${CHECKOUT}-2 git commit -m x`,
      `cd ${CHECKOUT} && env GIT_DIR=${CHECKOUT}-2/.git git commit -m x`,
      `cd ${CHECKOUT}; export GIT_DIR=${CHECKOUT}-2/.git; git commit -m x`,
      `cd ${CHECKOUT}; GIT_DIR=${CHECKOUT}-2/.git bash -c "git commit -m x"`,
      `cd ${CHECKOUT} && env -C ${CHECKOUT}-2 git commit -m x`,
      `ssh host "cd ${CHECKOUT} && git commit -m x"`,
    ].map((
      command,
    ) => [
      `the committer, never a later: ${command}`,
      commit(S55),
      shell(S56, command, later),
      DIR,
      [SONNET55],
    ]),
    ...[
      `git -C ${CHECKOUT} -c user.name=x commit -qm x`,
      `W=${CHECKOUT}; cd "$W" && git add -A && git commit -qm x | tail -1`,
      `cd ${CHECKOUT}/src && git commit -qm x`,
      `cd ${CHECKOUT} && GIT_AUTHOR_DATE=now timeout 9 git commit -qm x`,
    ].map((
      command,
    ) => [`the last committer by: ${command}`, commit(S55), shell(S56, command, later), DIR, [
      SONNET56,
    ]]),
    ["the Sonnet helper whose parent committed later", commit(OPUS, later), commit(S56), DIR, [
      SONNET56,
    ]],
    [
      "a fix by its worker or publisher",
      [
        OPUS,
        ...running(S56, `deno task push --fix-comment ${BODY}`),
      ],
      commit(S55),
      { ...FILE, ...DIR, fix: true },
      [SONNET55, SONNET56],
    ],
  ] as [string, Recorded[], Recorded[], Work, string[]][]
) {
  Deno.test(`Sonnet work is signed by ${name}`, () =>
    withClaudeSigningFixture(main, async (options) => {
      for (const typed of [SONNET55, SONNET56]) {
        const sign = () => resolveSigningAuthor(typed, { ...options, work });
        if (signs.includes(typed)) assertEquals(await sign(), typed);
        else await assertRejects(sign, Error, "Refusing to sign");
      }
    }, helpers.length ? { "one.jsonl": helpers } : {}));
}

Deno.test("a nested checkout's commits never sign the checkout around it", async () => {
  const outer = await Deno.makeTempDir({ prefix: "nested-checkout-" });
  try {
    const inner = `${outer}/worktree`;
    for (const dir of [outer, inner]) await Deno.mkdir(`${dir}/.git`, { recursive: true });
    await withClaudeSigningFixture([OPUS], async (options) => {
      for (const [dir, own, other] of [[outer, SONNET55, SONNET56], [inner, SONNET56, SONNET55]]) {
        const signing = { ...options, work: { dir } };
        assertEquals(await resolveSigningAuthor(own, signing), own);
        await assertRejects(() => resolveSigningAuthor(other, signing), Error, "did this work ran");
      }
    }, { "one.jsonl": [...commit(S55, {}, outer), ...commit(S56, later, inner)] });
  } finally {
    await Deno.remove(outer, { recursive: true });
  }
});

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
      await withClaudeSigningFixture(wrote(S56, file), async (signing) => {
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

Deno.test("mixed-version sibling helpers each sign only the file they wrote", () =>
  withClaudeSigningFixture([OPUS], async (options) => {
    for (
      const [file, own, other] of [["/a.md", SONNET55, SONNET56], ["/b.md", SONNET56, SONNET55]]
    ) {
      const signing = { ...options, work: { files: [file] } };
      assertEquals(await resolveSigningAuthor(own, signing), own);
      await assertRejects(() => resolveSigningAuthor(other, signing), Error, "did this work ran");
    }
  }, { "a.jsonl": wrote(S55, "/a.md"), "b.jsonl": wrote(S56, "/b.md") }));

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
  extra: string[] = [],
): Promise<{ posted: boolean; error: string }> {
  const writes: string[][] = [], errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  try {
    const code = await run([...TARGET, "--pr", "7", "--body-file", BODY, ...extra], {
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
    withClaudeSigningFixture(wrote(S56), async (signing) => {
      for (const run of [postReview, postComment]) {
        assertEquals((await posts(run, review(author), signing)).posted, posted);
      }
    }, { "unrelated.jsonl": [S55] }));
}

Deno.test("every signature in a comment is verified", () =>
  withClaudeSigningFixture(wrote(S56), async (signing) => {
    const body = (work: string, fixed: string) => `🤖 Work by ${work}\n\n🤖 Fixed by ${fixed}\n`;
    assertEquals((await posts(postComment, body(SONNET56, SONNET56), signing)).posted, true);
    for (const [work, fixed] of [[SONNET56, SONNET55], [SONNET55, SONNET56]]) {
      const result = await posts(postComment, body(work, fixed), signing);
      assertEquals(result.posted, false);
      assertStringIncludes(result.error, `Refusing to sign as '${SONNET55}'`);
    }
  }));

Deno.test("a helper's fix comment posts on the evidence of its commits", () =>
  withClaudeSigningFixture([OPUS, ...wrote(OPUS)], async (signing) => {
    const body = `Fixed it.\n\n🤖 Fixed by ${SONNET56}\n`;
    const dir = ["--work-dir", CHECKOUT];
    assertEquals((await posts(postComment, body, signing, dir)).posted, true);
    assertEquals((await posts(postComment, body, signing)).posted, false);
  }, { "fixer.jsonl": commit(S56) }));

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

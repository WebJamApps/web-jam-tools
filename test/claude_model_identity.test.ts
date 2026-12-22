// web-jam-tools#2475: which Claude release signs work, read through the real roster and readers.
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { relative } from "@std/path";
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
import { agySetupAuthor, draftPrAuthor } from "../src/shared/signing_args.ts";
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
/** Two sibling checkouts on disk, inside another one so that no case depends on what is above them. */
const PARENT = await Deno.makeTempDir({ prefix: "sibling-checkouts-" });
const BODY = "/work/body.md", CHECKOUT = `${PARENT}/checkout`;
for (const dir of [PARENT, CHECKOUT, `${CHECKOUT}-2`]) {
  await Deno.mkdir(`${dir}/.git`, { recursive: true });
}
await Deno.mkdir(`${CHECKOUT}-2/src`);
await Deno.symlink(`${CHECKOUT}-2/src`, `${CHECKOUT}/link`);
const REAL = `${PARENT}/real.md`, LINKED = `${PARENT}/linked.md`;
await Deno.writeTextFile(REAL, "text");
await Deno.symlink(REAL, LINKED);
globalThis.addEventListener("unload", () => Deno.removeSync(PARENT, { recursive: true }));
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const TASK = `deno task --config ${ROOT}/deno.json`, SCRIPTS = `${ROOT}/scripts`;
const setup = (author: string) =>
  `${SCRIPTS}/handle-agy-tasks.sh --setup-only --author "${author}" web-jam-tools#1`;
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
    }, { [helper]: running(S56, setup(SONNET56)) }));
}

Deno.test("a helper's running call is found once its turn reaches the transcript", () =>
  withClaudeSigningFixture([OPUS], async (options, env) => {
    const signed = resolveSetupAuthor(SONNET56, { ...options, callWaitMs: 5_000 });
    await new Promise((done) => setTimeout(done, 300));
    await writeHelper(
      env.HOME,
      "late.jsonl",
      running(S56, setup(SONNET56)),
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

Deno.test("evidence that arrives while signing waits is judged as a whole", () =>
  withClaudeSigningFixture([OPUS], async (options, env) => {
    const waiting = { ...options, callWaitMs: 5_000, work: FILE };
    const signed = Promise.allSettled(
      [SONNET55, SONNET56].map((typed) => resolveSigningAuthor(typed, waiting)),
    );
    await new Promise((done) => setTimeout(done, 300));
    await writeHelper(env.HOME, "one.jsonl", [...wrote(S56), ...running(S55, POST)]);
    assertEquals((await signed).map((item) => item.status), ["rejected", "fulfilled"]);
  }, { "one.jsonl": ["claude-haiku-5-5"] }));

Deno.test("a failed write that arrives while signing waits still stops another version", () =>
  withClaudeSigningFixture([OPUS], async (options, env) => {
    const signed = resolveSigningAuthor(SONNET55, { ...options, callWaitMs: 5_000, work: FILE });
    const refused = assertRejects(() => signed, Error, "may have rewritten this file");
    await new Promise((done) => setTimeout(done, 300));
    await writeHelper(env.HOME, "one.jsonl", [
      ...shell(S56, "date > body.md", { failed: true }),
      ...running(S55, POST),
    ]);
    await refused;
  }, { "one.jsonl": ["claude-haiku-5-5"] }));

Deno.test("every flag the two shell commands accept is one the signature check reads", async () => {
  // These print something and stop, so nothing is signed.
  const stops = ["-h", "--help", "--check-author", "--list-roster", "--author-label"];
  for (
    const [script, read] of [
      ["create-draft-pr.sh", draftPrAuthor],
      ["handle-agy-tasks.sh", (args: string[]) => agySetupAuthor(["--setup-only", ...args])],
    ] as const
  ) {
    const text = await Deno.readTextFile(`${SCRIPTS}/${script}`);
    const parser = text.slice(text.indexOf("\nwhile [ $# -gt 0 ]; do\n"), text.indexOf("\ndone\n"));
    const flags = [...parser.matchAll(/^ {4}(-[\w|-]+)\)/gm)].flatMap((found) =>
      found[1].split("|")
    );
    assertEquals(flags.includes("--author"), true, script);
    for (const flag of flags) {
      const authors = [read([flag, "--author", "me"]), read([flag, "x", "--author", "me"])];
      assertEquals(authors.includes("me"), !stops.includes(flag), `${script} ${flag}`);
    }
  }
});

type Work = NonNullable<Parameters<typeof resolveSigningAuthor>[1]>["work"];
const POST = `${TASK} post-pr-review --body-file ${BODY}`;
const shell = (model: string, command: string, options = {}) =>
  call(model, "Bash", { command }, options);
const commit = (model: string, options = {}, dir = CHECKOUT) =>
  shell(model, `cd ${dir} && git commit -qm x`, options);
const later = { at: "2026-12-21T11:00:00Z" };
/** A command that Claude Code moved to the background, with the notice of its end if it has one. */
const background = (model: string, command: string, ending?: string, asked = true) => {
  const [use, result] = call(
    model,
    "Bash",
    { command, ...(asked ? { run_in_background: true } : {}) },
    later,
  );
  const id = (use.message as { content: { id: string }[] }).content[0].id;
  const content = `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n` +
    `<summary>Background command "x" ${ending}</summary>\n</task-notification>`;
  return [
    use,
    { ...result, toolUseResult: { backgroundTaskId: "b1" } },
    ...(ending
      ? [{
        type: "user",
        origin: { kind: "task-notification" },
        timestamp: "2026-12-21T11:30:00Z",
        message: { role: "user", content },
      }]
      : []),
  ];
};
const unfinished = { ...later, failed: null };
/** A call that starts and finishes at these seconds. */
const span = (start: number, finish: number) => ({
  at: `2026-12-21T12:00:0${start}Z`,
  until: `2026-12-21T12:00:0${finish}Z`,
});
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
      "nobody when another model may have written the file by a variable",
      [...wrote(S56), ...shell(S55, 'F="/work/body.md"; date > "$F"', later)],
      [],
      FILE,
      [],
    ],
    ...[
      "cat /other/body.md",
      `cat ${BODY}`,
      `${TASK} post-pr-review --body-file /other/body.md`,
      `echo post-pr-review ${BODY}`,
      `grep "${SONNET55}" ${BODY}`,
      `bash /tmp/check.sh ${SCRIPTS}/post-pr-review.ts --body-file ${BODY}`,
      `${TASK} test --filter post-pr-review ${BODY}`,
      `${TASK} --filter post-pr-review ${BODY}`,
      `deno test ${SCRIPTS}/post-pr-review.ts --body-file ${BODY}`,
      `${TASK} post-pr-review --body-file /other/body.md --repo ${BODY}`,
      `${TASK} post-pr-review --fix-comment ${BODY}`,
      `${POST} --body-file /other/body.md`,
      // The review and comment commands do not read `--body-file=`.
      `${TASK} post-pr-review --repo x --pr 8 --body-file /other.md --body-file=${BODY}`,
      `${TASK} post-pr-review --body-file=${BODY}`,
      `${TASK} post-pr-comment --body-file=${BODY}`,
      `${TASK} post-pr-review --head-sha --body-file ${BODY}`,
      `${TASK} edit-issue --issue 7 --body-file ${BODY} --body text`,
      `${TASK} edit-issue --issue 7 --title --body-file ${BODY} --body-file /other.md`,
      `${TASK} design:lint-plan --plan ${BODY}`,
      `${TASK} design:file-plan /other.json ${BODY}`,
      `${TASK} push --fix-comment=${BODY}`,
      `${TASK} push --fix-comment ${BODY} --repo-dir /work`,
      `${TASK} push --director-run 1 --fix-comment ${BODY}`,
      // These cannot be running a signer, or nothing shows that they are.
      `command -v ${POST}`,
      `false && ${POST}`,
      `date && ${POST}`,
      `cd /missing && ${POST}`,
      `true || ${POST}`,
      `if true; then bash -c "${POST}"; fi`,
      `OUT=$(${POST}); echo "$OUT"`,
      `env -C /work deno run -A ${SCRIPTS}/post-pr-review.ts --body-file body.md`,
      // Only a script or task that exists in this checkout can have asked for the signature.
      `${TASK} design:post-pr-review --body-file ${BODY}`,
      `bash /tmp/post-pr-review.sh --body-file ${BODY}`,
      `bash ${SCRIPTS}/post-pr-review.ts --body-file ${BODY}`,
      `deno run -A /tmp/scripts/post-pr-review.ts --body-file ${BODY}`,
      `deno run -A scripts/post-pr-review.ts --body-file ${BODY}`,
      `deno task post-pr-review --body-file ${BODY}`,
      `deno task --config /other/deno.json post-pr-review --body-file ${BODY}`,
      `cd /work && ${TASK} post-pr-review --body-file body.md`,
      `cd /work && ${TASK} push --repo-dir /other --fix-comment body.md`,
      `env -C /other deno run -A ${SCRIPTS}/post-pr-review.ts --body-file body.md`,
      `ssh host "${POST}"`,
    ].map((
      command,
    ) => [`nobody while a helper only runs: ${command}`, [OPUS], running(S55, command), FILE, []]),
    ...[
      `timeout 60 ${POST} 2>&1 | tail -3`,
      `cd ${ROOT} && deno task post-pr-review --body-file ${relative(ROOT, BODY)} && date`,
      `${TASK} post-pr-review --body-file=/other.md --body-file ${BODY}`,
      `cd ${ROOT}/src && deno run -A ../scripts/post-pr-comment.ts --repo x --body-file ${BODY}`,
      `deno task -q -c ${ROOT}/deno.json edit-issue --issue 7 -F ${BODY}`,
      `${TASK} edit-issue --issue 7 -F${BODY}`,
      `${TASK} create-issue --title x --body-file=${BODY}`,
      `${TASK} issue:create --title x -F ${BODY}`,
      `${TASK} design:file-plan ${BODY} --author x`,
      `${TASK} design:cli file-plan --plan=${BODY}`,
      `deno run -A ${ROOT}/src/design-issue/cli.ts file_plan -p ${BODY}`,
      `${TASK} push --repo-dir /work --force-with-lease --fix-comment body.md`,
    ].map((
      command,
    ) => [`the helper running: ${command}`, [OPUS], running(S55, command), FILE, [SONNET55]]),
    [
      "the helper naming itself in the checkout",
      [OPUS],
      running(S55, `cd ${CHECKOUT} && ${SCRIPTS}/create-draft-pr.sh --author "${SONNET55}"`),
      DIR,
      [SONNET55],
    ],
    [
      "nobody while a helper signs in a sibling",
      [OPUS],
      running(S55, `cd ${CHECKOUT}-2 && ${SCRIPTS}/create-draft-pr.sh --author "${SONNET55}"`),
      DIR,
      [],
    ],
    ...[
      `${SCRIPTS}/create-draft-pr.sh --title --author --author "${SONNET56}"`,
      `${SCRIPTS}/create-draft-pr.sh --author="${SONNET55}"`,
      `${SCRIPTS}/create-draft-pr.sh --check-author "${SONNET55}" --author "${SONNET55}"`,
      `create-draft-pr.sh --author "${SONNET55}"`,
      `${SCRIPTS}/handle-agy-tasks.sh --author "${SONNET55}" web-jam-tools#1`,
      `${TASK} edit-issue --issue 7 --body x --author "${SONNET56}"`,
    ].map((
      command,
    ) => [
      `nobody while a helper names no usable author: ${command}`,
      [OPUS],
      running(S55, `cd ${CHECKOUT} && ${command}`),
      DIR,
      [],
    ]),
    [
      "the helper giving an issue's text in its command",
      [OPUS],
      [
        ...running(S55, `${TASK} edit-issue --issue 7 -b "some text" --author="${SONNET55}"`),
      ],
      { files: [] },
      [SONNET55],
    ],
    ["a shell writer", call(S55, "Bash", { command: "cat > body.md" }), [S56], FILE, [SONNET55]],
    ...[
      [DIR, `git -C ${CHECKOUT} commit -m x`, commit(S55)],
      [FILE, "date > body.md", wrote(S55)],
    ].flatMap(([work, command, before]) =>
      ([
        ["nobody while a background command may still do the work", undefined, true, []],
        ["nobody while a command moved to the background may do it", undefined, false, []],
        ["nobody after a background command failed", "failed with exit code 1", true, []],
        ["the background command that finished", "completed (exit code 0)", true, [SONNET56]],
      ] as const).map(([name, ending, asked, signs]) => [
        `${name}: ${command}`,
        before,
        background(S56, command as string, ending, asked),
        work,
        signs,
      ])
    ),
    [
      "nobody when only a started background command ran",
      [OPUS],
      background(S56, "date > body.md"),
      FILE,
      [],
    ],
    ...[
      ["the writer who quotes part of the name", 'echo x > "body".md'],
      ["the writer who adds text", "echo x >> body.md"],
    ].map(([name, command]) => [name, wrote(S55), shell(S56, command, later), FILE, [SONNET56]]),
    ...[
      "cat /dev/null >> body.md",
      'echo x > "body".md; date',
      "date; echo x > bod\\\ny.md",
      "ls body.md; echo x > b*.md",
    ].map((command) => [
      `nobody after another version may have changed the file: ${command}`,
      wrote(S55),
      shell(S56, command, later),
      FILE,
      [],
    ]),
    ...["git -C link commit -m x", "cd link && git commit -m x"].map((command) => [
      `the earlier committer, never one in the checkout a link leads to: ${command}`,
      commit(S55),
      shell(S56, command, { ...later, cwd: CHECKOUT }),
      DIR,
      [SONNET55],
    ]),
    ["the writer through a link", wrote(S55, REAL), shell(S56, `date > ${LINKED}`, later), {
      files: [REAL],
    }, [SONNET56]],
    ["the editor through a link", wrote(S55, REAL), wrote(S56, LINKED, later), { files: [REAL] }, [
      SONNET56,
    ]],
    ...[
      `${TASK} post-pr-review --body-file ${LINKED}`,
      `cd ${PARENT} && deno run -A ${SCRIPTS}/post-pr-comment.ts --body-file linked.md`,
    ].map((command) => [
      `the helper signing a file through a link: ${command}`,
      [OPUS],
      running(S55, command),
      { files: [REAL] },
      [SONNET55],
    ]),
    // Claude Code does not mark these results as errors, although the command did not exit with 0.
    ...[
      { returnCodeInterpretation: "No matches found" },
      { interrupted: true },
    ].flatMap((toolUseResult) =>
      ([
        [DIR, `git -C ${CHECKOUT} commit -m x && grep -q x y`, commit(S55)],
        [FILE, "date > body.md && grep -q x y", wrote(S55)],
      ] as const).map(([work, command, before]) => {
        const [use, result] = shell(S56, command, later);
        return [
          `nobody after a command with ${Object.keys(toolUseResult)[0]}: ${command}`,
          before,
          [use, { ...result, toolUseResult }],
          work,
          [],
        ] as const;
      })
    ),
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
      "nobody while one command still writes the text and posts it",
      [OPUS],
      shell(S55, `date > body.md; ${POST}`, unfinished),
      FILE,
      [],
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
    ...[
      "false && date > body.md || true",
      "false && { echo saving; date > body.md; } || true",
      "cp missing.md body.md || true",
      "cp --updat=none a.md body.md",
      "date > body.md; true",
      "date | tee body.md",
      "cd /other && date & date > body.md",
      "save() { date > body.md; }",
      "true && cd /work/src; date > ../body.md",
      "true && cd /work/src; cp a.md ../body.md",
      "if cp a.md body.md; then date; fi",
      "! cp a.md body.md || date",
      'if echo "a"\nthen cp a.md body.md\nfi',
      "date | exit 0\ncp a.md body.md",
      "bash -c '! time cp a.md body.md; date'",
      'F=$(basename /work/body.md); date > "$F"',
      "bash -c 'echo x' > body.md || true",
      `bash -c 'echo "$1"' _ '; date > body.md'`,
      `python3 - <<'EOF'\nif False: open("/work/body.md", "w").write("x")\nEOF`,
    ].map((command) => [
      `nobody when another model may have written the file: ${command}`,
      wrote(S56),
      shell(S55, command, later),
      FILE,
      [],
    ]),
    // Reading the file, or writing another one, leaves its writer alone.
    ...[
      "wc -l body.md; head -3 body.md 2>/dev/null | cat",
      "cat body.md > copy.txt; date",
      "cd /work && grep -c x body.md || true",
      "for f in body.md; do wc -l $f; done",
    ].map((command) => [
      `the earlier writer despite: ${command}`,
      wrote(S56),
      shell(S55, command, later),
      FILE,
      [SONNET56],
    ]),
    ...[
      "mkdir -p x && date > body.md",
      "cat > body.md <<'EOF'\na || b; it's $(x)\nEOF",
      "cat <<'EOF' >> /work/body.md\nx\nEOF\n",
      "bash -c 'echo x' > body.md",
      "echo -n text > body.md",
      "date -u > body.md && wc -l body.md",
      "cd / && date > work/body.md",
    ].map((command) => [
      `the later writer by: ${command}`,
      wrote(S56),
      shell(S55, command, later),
      FILE,
      [SONNET55],
    ]),
    [
      "the writer who replaced a failed command's text",
      shell(S55, "date > body.md", { failed: true }),
      wrote(S56, BODY, later),
      FILE,
      [SONNET56],
    ],
    // A call acts at some time between its start and its result.
    [
      "nobody when another version's write overlaps the last one",
      [OPUS],
      [
        ...wrote(S55, BODY, span(1, 4)),
        ...wrote(S56, BODY, span(2, 3)),
      ],
      FILE,
      [],
    ],
    [
      "nobody when the last writes overlap at their edges",
      [OPUS],
      [
        ...wrote(S56, BODY, span(1, 3)),
        ...wrote(S55, BODY, span(2, 4)),
      ],
      FILE,
      [],
    ],
    [
      "the writer of a separate write after an overlap",
      [OPUS],
      [
        ...wrote(S55, BODY, span(1, 4)),
        ...wrote(S56, BODY, span(2, 3)),
        ...wrote(S56, BODY, span(5, 6)),
      ],
      FILE,
      [SONNET56],
    ],
    [
      "the one version whose own writes overlap",
      [OPUS],
      [
        ...wrote(S56, BODY, span(1, 4)),
        ...wrote(S56, BODY, span(2, 3)),
      ],
      FILE,
      [SONNET56],
    ],
    [
      "nobody when another model's failed command outlasts the last write",
      [OPUS],
      [
        ...shell(OPUS, "sleep 3; date > body.md", { ...span(1, 4), failed: true }),
        ...wrote(S56, BODY, span(2, 3)),
      ],
      FILE,
      [],
    ],
    [
      "nobody when commits by two versions overlap",
      [OPUS],
      [
        ...commit(S55, span(1, 4)),
        ...commit(S56, span(2, 3)),
      ],
      DIR,
      [],
    ],
    [
      "the committer after an overlap",
      [OPUS],
      [
        ...commit(S55, span(1, 4)),
        ...commit(S56, span(2, 3)),
        ...commit(S55, span(4, 5)),
      ],
      DIR,
      [SONNET55],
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
      `cd ${CHECKOUT}-2 && git commit -qm "same as ${CHECKOUT}"`,
      `echo git commit ${CHECKOUT}`,
      `git -C ${CHECKOUT} log --grep commit`,
      // Git only shows what it would commit.
      ...["--dry-run", "--short", "--porcelain=v2", "--long", "-z", "-m x --null"].map((option) =>
        `git -C ${CHECKOUT} commit ${option}`
      ),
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
      `cd ${CHECKOUT}/src && git commit -qm x`,
      `cd ${CHECKOUT} && git add -A && git commit -qm 'x' && git status`,
      `git -C ${CHECKOUT} commit -m GIT_DIR=${CHECKOUT}-2/.git`,
      `cd ${CHECKOUT} && git commit -m "$(cat <<'EOF'\nfix: it's (a); b || c\n\nBy: me\nEOF\n)"`,
      `git -C ${CHECKOUT} commit -F - <<'EOF'\nfix: it's | $(a)\nEOF`,
      `deno task test && git -C ${CHECKOUT} commit -am "x" 2>&1 && git push`,
      `git -C ${CHECKOUT} commit -m --dry-run -- a.ts`,
      `git -C ${CHECKOUT} commit --amend --no-edit`,
    ].map((
      command,
    ) => [`the last committer by: ${command}`, commit(S55), shell(S56, command, later), DIR, [
      SONNET56,
    ]]),
    // Any other command that may commit is not read, whether or not it does.
    ...[
      `export GIT_DIR=${CHECKOUT}-2/.git; false && unset GIT_DIR && git -C ${CHECKOUT} commit -m x || true`,
      `cd ${CHECKOUT} && GIT_DIR=${CHECKOUT}-2/.git git commit -m x`,
      `git --git-dir=${CHECKOUT}-2/.git commit -qm x`,
      `git -C ${CHECKOUT} commit -m x | tail -1`,
      `git -C ${CHECKOUT} commit -m x; git status`,
      `git -C ${CHECKOUT} commit -m x || echo failed`,
      `git -C ${CHECKOUT} commit -m x & wait`,
      `! git -C ${CHECKOUT} commit -m x`,
      `(git -C ${CHECKOUT} commit -m x)`,
      `false && { true; git -C ${CHECKOUT} commit -m x; } || true`,
      `if test -f a; then git -C ${CHECKOUT} commit -m x; fi`,
      `builtin exit 0; git -C ${CHECKOUT} commit -m x`,
      `command exit 0; git -C ${CHECKOUT} commit -m x`,
      `cd ${CHECKOUT}-2 && date & cd ${CHECKOUT}; git commit -m x`,
      `cd "$(git rev-parse --show-toplevel)" && git commit -m x`,
      `echo "$(git -C ${CHECKOUT} commit -m x)"`,
      `G=git; $G -C ${CHECKOUT} commit -m x`,
      `env -C ${CHECKOUT} env -C ${CHECKOUT}-2 git commit -m x`,
      `env -C ${CHECKOUT} git commit --dry-run`,
      `git -C ${CHECKOUT} commit --dry`,
      `git -C ${CHECKOUT} commit --$(printf dry-run)`,
      `git -C ${CHECKOUT} commit -m x --{short,long}`,
      `git -C ${CHECKOUT} commit --message=$(printf 'x --dry-run')`,
      `git -C ${CHECKOUT} commit -m x file$(printf '.md --dry-run')`,
      `bash -c 'echo "$1"' _ '; git -C ${CHECKOUT} commit -m x'`,
      `bash -c 'git -C ${CHECKOUT} commit -m x' _ GIT_DIR=/other/.git`,
      `bash <<'EOF'\ngit -C ${CHECKOUT} commit -m x\nEOF`,
      `python3 - <<'EOF'\nrun(["git", "commit"], cwd="${CHECKOUT}")\nEOF`,
      `git submodule foreach "git commit -m x"`,
      `git -C ${CHECKOUT} com\\\nmit -m x`,
      `C=com; git -C ${CHECKOUT} "$C"mit -m x`,
      `ssh host "git -C ${CHECKOUT} commit -m x"`,
    ].map((
      command,
    ) => [
      `nobody when a later command may have committed: ${command}`,
      commit(S55),
      shell(S56, command, later),
      DIR,
      [],
    ]),
    // Even with nobody else to credit, a command that is not read shows no work.
    ...[
      [DIR, `! git -C ${CHECKOUT} commit -m x`],
      [DIR, `git -C ${CHECKOUT} commit -m x | tail -1`],
      [FILE, `bash -c 'echo "$1"' _ '; date > body.md'`],
      [FILE, "false && date > body.md || true"],
    ].map(([work, command]) => [
      `nobody when the only turn ran: ${command}`,
      [OPUS],
      shell(S55, command as string),
      work,
      [],
    ]),
    [
      "nobody when a later failed command may have committed",
      commit(S55),
      shell(S56, `git -C ${CHECKOUT} commit -m x && false`, { ...later, failed: true }),
      DIR,
      [],
    ],
    [
      "the committer after one that may have committed",
      [
        ...commit(S55),
        ...shell(S56, 'cd "$X" && git commit -m x', later),
        ...commit(S55, span(1, 2)),
      ],
      [],
      DIR,
      [SONNET55],
    ],
    // Which of two transcripts is read first says nothing about which call came last.
    ...[[S55, S56], [S56, S55]].flatMap(([own, helper]) => [
      [
        `nobody when ${own} and helper ${helper} write in one millisecond`,
        wrote(own),
        wrote(helper),
        FILE,
        [],
      ],
      [
        `nobody when ${own} and helper ${helper} commit in one millisecond`,
        commit(own),
        commit(helper),
        DIR,
        [],
      ],
      [
        `nobody when the write by ${own} ends as helper ${helper} starts`,
        wrote(own, BODY, span(1, 2)),
        wrote(helper, BODY, span(2, 3)),
        FILE,
        [],
      ],
    ]),
    ["one version whose transcripts tie", wrote(S56), wrote(S56), FILE, [SONNET56]],
    [
      "the later line of one transcript within a millisecond",
      [...wrote(S55), ...wrote(S56)],
      [],
      FILE,
      [
        SONNET56,
      ],
    ],
    ["the Sonnet helper whose parent committed later", commit(OPUS, later), commit(S56), DIR, [
      SONNET56,
    ]],
    [
      "a fix by its worker or publisher",
      [
        OPUS,
        ...running(S56, `${TASK} push --fix-comment ${BODY}`),
      ],
      commit(S55),
      { ...FILE, ...DIR, fix: true },
      [SONNET55, SONNET56],
    ],
  ] as [string, Recorded[], Recorded[], Work, string[]][]
) {
  Deno.test(`Sonnet work is signed by ${name.replaceAll(PARENT, "")}`, () =>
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

Deno.test("the real comment command finds its own running call", async () => {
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
      }, { "one.jsonl": running(helper, `${TASK} post-pr-comment ${args.join(" ")}`) });
    }
  } finally {
    await Deno.remove(file);
  }
});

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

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
const unfinished = { ...later, failed: null };
/** A call that starts and finishes at these seconds. */
const span = (start: number, finish: number) => ({
  at: `2026-12-21T12:00:0${start}Z`,
  until: `2026-12-21T12:00:0${finish}Z`,
});
/** Point git at the sibling checkout for the rest of the shell. */
const OTHER = `export GIT_DIR=${CHECKOUT}-2/.git`;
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
      `cd ${ROOT} && OUT=$(deno task post-pr-review --body-file ${
        relative(ROOT, BODY)
      }); echo "$OUT"`,
      `if true; then bash -c "${POST}"; fi`,
      `${TASK} post-pr-review --body-file=/other.md --body-file ${BODY}`,
      `cd ${ROOT}/src && deno run -A ../scripts/post-pr-comment.ts --repo x --body-file ${BODY}`,
      `cd /work && deno run -A ${SCRIPTS}/post-pr-comment.ts --body-file body.md`,
      `env -C /work deno run -A ${SCRIPTS}/post-pr-review.ts --body-file body.md`,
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
    ...[
      "false && date > body.md || true",
      "test -f x && date > body.md; true",
      "exit 0; date > body.md",
      "if false; then date > body.md; fi",
      "save() { date > body.md; }",
      'bash -c "false && date > body.md || true"',
      "false && { echo saving; date > body.md; } || true",
      "true || { { echo saving; }; date > body.md; }",
      "{ exit 0; }; date > body.md",
      "cd /other && date & date > body.md",
      "true || { echo saving; date > body.md; } && echo saved",
      "xargs -r cp a.md body.md",
      // These run, but the write itself may have failed.
      "cp missing.md body.md || true",
      "cat < missing.md > body.md; true",
      "date > body.md; true",
      "date | tee body.md | tail -1",
      "{ cp missing.md body.md; true; }",
      'bash -c "cp missing.md body.md; true"',
      "cp -n a.md body.md",
      `bash -c 'echo "$1"' _ '; date > body.md'`,
      `python3 - <<'EOF'\nif False: open("/work/body.md", "w").write("x")\nEOF`,
    ].map((command) => [
      `nobody when another model's command may have skipped the write: ${command}`,
      wrote(S56),
      shell(S55, command, later),
      FILE,
      [],
    ]),
    ...[
      "mkdir -p x && date > body.md",
      "test -f x || echo no; cat > body.md <<'EOF'\na || b; it's\nEOF",
      "date | tee body.md",
      "true && { date; date; } > body.md",
      "true && { echo saving; date > body.md; } && echo saved",
      "mkdir -p x && { cp a.md body.md; } || exit 1",
      'cd /work && bash -c "date > body.md"',
      "(date > body.md) || exit 1",
    ].map((command) => [
      `the later writer by: ${command}`,
      wrote(S56),
      shell(S55, command, later),
      FILE,
      [SONNET55],
    ]),
    // With nobody else to credit, a hidden result is still the best evidence there is.
    ...([
      [FILE, "cat > body.md <<'EOF'\nx\nEOF\nwc -l body.md", [SONNET55]],
      [FILE, "false && date > body.md || true", []],
      [FILE, "(false && date > body.md) | cat", []],
      [FILE, "false && if true; then date; fi | date > body.md || true", []],
      [FILE, "bash -c 'false && date > body.md' | cat", []],
      [FILE, "bash -c 'exit 1; date > body.md' | cat", []],
      [FILE, "bash -c 'date; date > body.md' | cat", [SONNET55]],
      [DIR, `cd ${CHECKOUT} && git add -A && git commit -qm x 2>&1 | tail -1`, [SONNET55]],
      [DIR, `false && git -C ${CHECKOUT} commit -m x || true`, []],
    ] as [Work, string, string[]][]).map(([work, command, signs]) => [
      `${
        signs.length ? "the only turn" : "nobody when the only turn may not have"
      } run: ${command}`,
      [OPUS],
      shell(S55, command),
      work,
      signs,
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
      `git --git-dir=${CHECKOUT}-2/.git commit -qm x`,
      `cd ${CHECKOUT}-2 && git commit -qm "same as ${CHECKOUT}"`,
      `echo git commit ${CHECKOUT}`,
      `cd ${CHECKOUT} && GIT_DIR=${CHECKOUT}-2/.git GIT_WORK_TREE=${CHECKOUT}-2 git commit -m x`,
      `cd ${CHECKOUT} && env GIT_DIR=${CHECKOUT}-2/.git git commit -m x`,
      `cd ${CHECKOUT}; export GIT_DIR=${CHECKOUT}-2/.git; git commit -m x`,
      `cd ${CHECKOUT}; GIT_DIR=${CHECKOUT}-2/.git bash -c "git commit -m x"`,
      `cd ${CHECKOUT}; export GIT_DIR=${CHECKOUT}-2/.git; bash -c "git commit -m x"`,
      `cd ${CHECKOUT}; GIT_DIR=${CHECKOUT}-2/.git; export GIT_DIR; git commit -m x`,
      `(export GIT_DIR=${CHECKOUT}-2/.git; cd ${CHECKOUT}; git commit -m x)`,
      `cd ${CHECKOUT}; (git status; git status); export GIT_DIR=${CHECKOUT}-2/.git; git commit -m x`,
      `export GIT_DIR=${CHECKOUT}-2/.git; (cd ${CHECKOUT} && git commit -m "a (b)")`,
      `export GIT_DIR=${CHECKOUT}-2/.git; (unset GIT_DIR; git status); git -C ${CHECKOUT} commit -m x`,
      `cd ${CHECKOUT}; declare -x GIT_DIR=${CHECKOUT}-2/.git; git status; git commit -m x`,
      `cd ${CHECKOUT} && env -C ${CHECKOUT}-2 git commit -m x`,
      // A pipeline stage or background job clears a setting only for itself.
      `${OTHER}; unset GIT_DIR | cat; git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; true | unset GIT_DIR; git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; unset GIT_DIR & git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; (unset GIT_DIR; git status) | cat; git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; (unset GIT_DIR | cat; git -C ${CHECKOUT} commit -m x)`,
      `cd ${CHECKOUT} && ${OTHER} && git commit -m x`,
      `${OTHER}; unset GIT_DIR |& cat; git -C ${CHECKOUT} commit -m x`,
      `echo a\\;b "("; ${OTHER}; git -C ${CHECKOUT} commit -m x >& /dev/null`,
      `ssh host "cd ${CHECKOUT} && git commit -m x"`,
      // Each folder change starts from the one before it.
      `env -C ${CHECKOUT} env -C ${CHECKOUT}-2 git commit -m x`,
      `env -C ${CHECKOUT} timeout 9 env --chdir ../checkout-2 git commit -m x`,
      `env -C ${CHECKOUT} env -C ${CHECKOUT}-2 bash -c "git commit -m x"`,
      // Git only shows what it would commit.
      ...[
        "--dry-run",
        "--dry",
        "--short",
        "--porcelain=v2",
        "--long",
        "-z",
        "-amsg -qz",
        "--help",
        "-m x --null",
      ].map((option) => `env -C ${CHECKOUT} git commit ${option}`),
      `F=--dry-run; git -C ${CHECKOUT} commit $F`,
      `git -C ${CHECKOUT} commit --message --dry-run --short`,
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
      `W=${CHECKOUT}; cd "$W" && git add -A && git commit -qm x`,
      `cd ${CHECKOUT}/src && git commit -qm x`,
      `for f in a b; do git add $f; done; git -C ${CHECKOUT} commit -m ok || exit 1`,
      `cd ${CHECKOUT} && GIT_AUTHOR_DATE=now timeout 9 git commit -qm x`,
      // A setting reaches only the commands it applies to.
      `git -C ${CHECKOUT} commit -m ok && GIT_DIR=${CHECKOUT}-2/.git git status`,
      `GIT_DIR=${CHECKOUT}-2/.git git status; git -C ${CHECKOUT} commit -m ok`,
      `env GIT_DIR=${CHECKOUT}-2/.git git status; git -C ${CHECKOUT} commit -m ok`,
      `git -C ${CHECKOUT} commit -m ok && export GIT_DIR=${CHECKOUT}-2/.git && git status`,
      `bash -c "export GIT_DIR=${CHECKOUT}-2/.git; git status"; git -C ${CHECKOUT} commit -m ok`,
      `bash -c "GIT_DIR=${CHECKOUT}-2/.git git status; git -C ${CHECKOUT} commit -m ok"`,
      `export GIT_DIR=${CHECKOUT}-2/.git; unset GIT_DIR; git -C ${CHECKOUT} commit -m ok`,
      `git -C ${CHECKOUT} commit -m GIT_DIR=${CHECKOUT}-2/.git`,
      `(export GIT_DIR=${CHECKOUT}-2/.git; git status); git -C ${CHECKOUT} commit -m ok`,
      `X="$(export GIT_DIR=${CHECKOUT}-2/.git; git status)"; git -C ${CHECKOUT} commit -m ok`,
      `${OTHER}; (unset GIT_DIR; git -C ${CHECKOUT} commit -m ok)`,
      `${OTHER}; true | (unset GIT_DIR; (git -C ${CHECKOUT} commit -m ok))`,
      `${OTHER}; unset GIT_DIR && git -C ${CHECKOUT} commit -m ok`,
      `${OTHER} | cat; git -C ${CHECKOUT} commit -m ok`,
      `${OTHER}; command unset -v GIT_DIR; git -C ${CHECKOUT} commit -m ok`,
      // Git is not given a variable that was never exported, and its own option comes first.
      `GIT_DIR=${CHECKOUT}-2/.git; git -C ${CHECKOUT} commit -m ok`,
      `${OTHER}; git --git-dir=${CHECKOUT}/.git commit -m ok`,
      `export GIT_DIR=${CHECKOUT}/.git; git commit -m ok`,
      `export GIT_DIR=.git; git -C ${CHECKOUT} commit -m ok`,
      `GIT_WORK_TREE=${CHECKOUT}-2 git -C ${CHECKOUT} commit -m ok`,
      `${OTHER} # don't\n# it's (cleared\nunset GIT_DIR\ngit -C ${CHECKOUT} commit -m ok 2>&1`,
      `${OTHER} &&\n  unset GIT_DIR &&\n  git -C ${CHECKOUT} commit -m ok &> /dev/null`,
      // Success proves these commits: nothing after them can hide that one failed or was skipped.
      `cd ${CHECKOUT} && git commit -m "$(cat <<'EOF'\nfix: it's (a); b || c\n\nBy: me\nEOF\n)"`,
      `git -C ${CHECKOUT} commit -F - <<'EOF'\nfix: it's | (a)\nEOF`,
      `git status; true || false && git -C ${CHECKOUT} commit -m x || exit 1`,
      `test -f a || exit 1; bash -c "git -C ${CHECKOUT} commit -m x && git status"`,
      `(cd ${CHECKOUT} && git commit -m x) # done; exit 0`,
      `git -C ${CHECKOUT} commit -m --dry-run --author "$A" -- "$F"`,
      `git -C ${CHECKOUT} commit -amz --fixup=short`,
      `git -C ${CHECKOUT} commit --mes --dry-run --author "$A"`,
      `{ git status; git -C ${CHECKOUT} commit -m x; } || exit 1`,
      `builtin exit 1 || true; command cd ${CHECKOUT} && git commit -m x`,
      `cd ${CHECKOUT}-2 && env -C ${CHECKOUT}-2 X=1 env -C ${CHECKOUT} git commit -m x`,
      `env -C ${CHECKOUT} nice -n 5 env -C src git commit -m x`,
      `env -C ${CHECKOUT}-2 -C ${CHECKOUT} timeout -k 1 9 git commit -m x`,
      `env --chdir=${CHECKOUT} bash -c "git commit -m x"`,
    ].map((
      command,
    ) => [`the last committer by: ${command}`, commit(S55), shell(S56, command, later), DIR, [
      SONNET56,
    ]]),
    ...[
      `${OTHER}; false && unset GIT_DIR; git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; true || unset GIT_DIR && git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; if false; then unset GIT_DIR; fi; git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; clear() { unset GIT_DIR; }; git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; { unset GIT_DIR; } | cat; git -C ${CHECKOUT} commit -m x`,
      `for i in 1 2; do git -C ${CHECKOUT} commit -m x; ${OTHER}; done`,
      `${OTHER}; eval "unset GIT_DIR"; git -C ${CHECKOUT} commit -m x`,
      `set -a; GIT_DIR=${CHECKOUT}-2/.git; git -C ${CHECKOUT} commit -m x`,
      `${OTHER}; env -u GIT_DIR git -C ${CHECKOUT} commit -m x`,
      `export GIT_DIR="$(pwd)/.git"; git -C ${CHECKOUT} commit -m x`,
      `GIT_COMMON_DIR=${CHECKOUT}-2/.git git -C ${CHECKOUT} commit -m x`,
      `cd "$(git rev-parse --show-toplevel)" && git commit -m x`,
      `echo "$(git -C ${CHECKOUT} commit -m x)"`,
      `git diff --cached --quiet || git -C ${CHECKOUT} commit -m x`,
      `if test -f a; then bash -c "git -C ${CHECKOUT} commit -m x"; fi`,
      `${OTHER}; echo "\`date\`"; unset GIT_DIR; git -C ${CHECKOUT} commit -m x`,
      // These succeed even when the commit was skipped or failed.
      `${OTHER}; false && unset GIT_DIR && git -C ${CHECKOUT} commit -m x || true`,
      `false && git -C ${CHECKOUT} commit -m x; git status`,
      `git -C ${CHECKOUT} commit -m x || echo failed`,
      `git -C ${CHECKOUT} commit -m x | tail -1`,
      `(git -C ${CHECKOUT} commit -m x)\ngit status`,
      `git -C ${CHECKOUT} commit -m x & wait`,
      `! git -C ${CHECKOUT} commit -m x`,
      `! (git -C ${CHECKOUT} commit -m x)`,
      `false && { true; git -C ${CHECKOUT} commit -m x; } || true`,
      `exit 0; git -C ${CHECKOUT} commit -m x`,
      `trap "exit 0" EXIT; git -C ${CHECKOUT} commit -m x`,
      `git() { true; }; git -C ${CHECKOUT} commit -m x`,
      `bash -c "git -C ${CHECKOUT} commit -m x; true"`,
      `bash -lc "git -C ${CHECKOUT} commit -m x"`,
      `bash -c "git -C ${CHECKOUT} commit -m x" | cat`,
      `bash <<'EOF'\ngit -C ${CHECKOUT} commit -m x\nEOF`,
      `xargs -r git -C ${CHECKOUT} commit -m x`,
      `setsid git -C ${CHECKOUT} commit -m x`,
      `command -v git -C ${CHECKOUT} commit`,
      `sudo -D ${CHECKOUT} git commit -m x`,
      `env -iC ${CHECKOUT} git commit -m x`,
      `env -S "git -C ${CHECKOUT} commit -m x"`,
      `git -C ${CHECKOUT} commit $FLAGS`,
      `git -C ${CHECKOUT} commit --$(printf dry-run)`,
      `git -C ${CHECKOUT} commit -m x --\${MODE:-dry-run}`,
      `git -C ${CHECKOUT} commit -m x --{short,long}`,
      `git -C ${CHECKOUT} commit -m x -$F`,
      `git -C ${CHECKOUT} $OPTIONS commit -m x`,
      `cd ${CHECKOUT}-2 && date & cd ${CHECKOUT}; cd ${CHECKOUT}-2 && date & git commit -m x`,
      `builtin exit 0; git -C ${CHECKOUT} commit -m x`,
      `command exit 0; git -C ${CHECKOUT} commit -m x`,
      `X=1 command -p exit; git -C ${CHECKOUT} commit -m x`,
      `$STOP; git -C ${CHECKOUT} commit -m x`,
      `true && { exit 0; }; git -C ${CHECKOUT} commit -m x`,
      `bash -c 'echo "$1"' _ '; git -C ${CHECKOUT} commit -m x'`,
      `bash -c '"$@"' _ git -C ${CHECKOUT} commit -m x`,
      `{ git -C ${CHECKOUT} commit -m x; true; }`,
      `git -C ${CHECKOUT} commit --dry-run --no-dry-run -m x`,
      `python3 - <<'EOF'\nrun(["git", "commit"], cwd="${CHECKOUT}")\nEOF`,
    ].map((
      command,
    ) => [
      `nobody when a later command may have committed: ${command}`,
      commit(S55),
      shell(S56, command, later),
      DIR,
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

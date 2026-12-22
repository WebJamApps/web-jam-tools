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
  clock,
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
const CHECKOUT = `${PARENT}/checkout`, BODY = `${PARENT}/body.md`, LINKED = `${PARENT}/linked.md`;
for (const dir of [PARENT, CHECKOUT, `${CHECKOUT}-2`]) {
  await Deno.mkdir(`${dir}/.git/logs`, { recursive: true });
}
await Deno.mkdir(`${CHECKOUT}/src`);
await Deno.mkdir(`${CHECKOUT}-2/src`);
await Deno.symlink(`${CHECKOUT}-2/src`, `${CHECKOUT}/link`);
await Deno.writeTextFile(BODY, "text");
await Deno.symlink(BODY, LINKED);
/** A folder that nobody can enter. */
const SHUT = `${PARENT}/shut`;
await Deno.mkdir(SHUT, { mode: 0o600 });
globalThis.addEventListener("unload", () => Deno.removeSync(PARENT, { recursive: true }));
/** Sets when the signed file last changed; by default, before anything the session recorded. */
const changed = (seconds = -100, file = BODY) => Deno.utime(file, clock(seconds), clock(seconds));
/** Gives a checkout a log of commits made at these seconds. */
const committed = (seconds: readonly number[], dir = CHECKOUT) =>
  Deno.writeTextFile(
    `${dir}/.git/logs/HEAD`,
    seconds.map((at) => `0 1 T <t@example.com> ${clock(at).getTime() / 1000} +0000\tcommit: x\n`)
      .join(""),
  );
await changed();
const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const TASK = `deno task --config ${ROOT}/deno.json`, SCRIPTS = `${ROOT}/scripts`;
const setup = (author: string) =>
  `${SCRIPTS}/handle-agy-tasks.sh --setup-only --author "${author}" web-jam-tools#1`;
const wrote = (model: string, file = BODY, options = {}) =>
  call(model, "Write", { file_path: file }, options);
const running = (model: string, command: string, at = 20) =>
  call(model, "Bash", { command }, { at, failed: null });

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

Deno.test("signing waits for an edit still in progress and credits it once it finishes", async () => {
  await changed(0.5);
  await withClaudeSigningFixture(wrote(S56), async (options, env) => {
    const [use, result] = wrote(S55, BODY, { at: 10 });
    await writeHelper(env.HOME, "one.jsonl", [use]);
    const waiting = { ...options, callWaitMs: 1_500, work: FILE };
    const signed = Promise.allSettled(
      [SONNET55, SONNET56].map((typed) => resolveSigningAuthor(typed, waiting)),
    );
    await new Promise((done) => setTimeout(done, 300));
    await changed(10.5);
    await writeHelper(env.HOME, "one.jsonl", [use, result]);
    assertEquals((await signed).map((item) => item.status), ["fulfilled", "rejected"]);
  });
});

Deno.test("evidence that arrives while signing waits is judged as a whole", async () => {
  await changed(0.5);
  await withClaudeSigningFixture([OPUS], async (options, env) => {
    const waiting = { ...options, callWaitMs: 1_500, work: FILE };
    const signed = Promise.allSettled(
      [SONNET55, SONNET56].map((typed) => resolveSigningAuthor(typed, waiting)),
    );
    await new Promise((done) => setTimeout(done, 300));
    await writeHelper(env.HOME, "one.jsonl", [...wrote(S56), ...running(S55, POST)]);
    assertEquals((await signed).map((item) => item.status), ["rejected", "fulfilled"]);
  }, { "one.jsonl": ["claude-haiku-5-5"] });
});

for (const [work, what] of [["file", "write"], ["dir", "commit"]] as const) {
  Deno.test(`a fresh ${what} is not credited before a command that may have done it is recorded`, async () => {
    await changed(5);
    await committed([5]);
    await withClaudeSigningFixture([OPUS], async (options, env) => {
      const signed = resolveSigningAuthor(SONNET55, {
        ...options,
        callWaitMs: 1_000,
        work: work === "file" ? FILE : DIR,
      });
      const refused = assertRejects(() => signed, Error, "turns on different models were running");
      await new Promise((done) => setTimeout(done, 300));
      await writeHelper(env.HOME, "two.jsonl", shell(S56, "bash save.sh", { at: 4.5 }));
      await refused;
    }, { "one.jsonl": running(S55, "sleep 60", 0) });
  });
}

Deno.test("a fresh write waits for the first record of a helper that may have done it", async () => {
  await changed(5);
  await withClaudeSigningFixture([S55], async (options, env) => {
    const waiting = { ...options, callWaitMs: 1_000, work: FILE };
    const signed = Promise.allSettled(
      [SONNET55, SONNET56].map((typed) => resolveSigningAuthor(typed, waiting)),
    );
    await new Promise((done) => setTimeout(done, 300));
    await writeHelper(env.HOME, "first.jsonl", shell(S56, "date > body.md", { at: 4.5 }));
    assertEquals((await signed).map((item) => item.status), ["rejected", "fulfilled"]);
  });
});

Deno.test("signed work that cannot be read is never credited to the newest model", async () => {
  await changed();
  await committed([0]);
  const log = `${CHECKOUT}/.git/logs/HEAD`;
  await withClaudeSigningFixture([...shell(S55, "make"), S56], async (options) => {
    for (const [path, work] of [[log, DIR], [`${CHECKOUT}/.git`, DIR], [BODY, FILE]] as const) {
      const mode = (await Deno.stat(path)).mode!;
      await Deno.chmod(path, 0);
      try {
        for (const typed of [SONNET55, SONNET56]) {
          await assertRejects(() => resolveSigningAuthor(typed, { ...options, work }), Error);
        }
      } finally {
        await Deno.chmod(path, mode);
      }
    }
    assertEquals(await resolveSigningAuthor(SONNET55, { ...options, work: DIR }), SONNET55);
  });
});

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
/** A command that Claude Code moved to the background, with what ended it, if anything did. */
const background = (
  model: string,
  at: number,
  ending?: { at: number; stopped?: boolean },
  asked = true,
) => {
  const [use, result] = call(
    model,
    "Bash",
    { command: "bash save.sh", ...(asked ? { run_in_background: true } : {}) },
    { at },
  );
  const id = (use.message as { content: { id: string }[] }).content[0].id;
  const content = `<task-notification>\n<tool-use-id>${id}</tool-use-id>\n` +
    `<summary>Background command "x" failed with exit code 1</summary>\n</task-notification>`;
  return [
    use,
    { ...result, toolUseResult: { backgroundTaskId: `task-${id}` } },
    ...(!ending
      ? []
      : ending.stopped
      ? call(model, "TaskStop", { task_id: `task-${id}` }, { at: ending.at - 1 })
      : [{
        type: "user",
        origin: { kind: "task-notification" },
        timestamp: clock(ending.at),
        message: { role: "user", content },
      }]),
  ];
};
const FILE: Work = { files: [BODY] }, DIR: Work = { dir: CHECKOUT };
/** What the disk shows: when the signed file changed and when commits were made. */
interface Disk {
  file?: number;
  commits?: number[];
}
type Case = [string, Recorded[], Recorded[], Work, Disk, string[]];

/** Commands whose text says little or nothing about what they do. */
const OPAQUE = [
  "date > body.md",
  "echo second > b*.md",
  "cp source linked.md",
  'F=$(ls *.md); date > "$F"',
  "bash save.sh",
  "date > body.md; false",
  "cat /dev/null >> body.md",
  'C=com; git -c user.name="First Last" "$C"mit -m x',
  "git ci -m x | tail -1",
  "python3 - <<'EOF'\nwork()\nEOF",
];

/** A `Write` of the text the signed file holds now, or of another one. */
const writes = (model: string, content: string, options = {}) =>
  call(model, "Write", { file_path: BODY, content }, options);
/** An `Edit` with the result Claude Code records for it. */
const edits = (model: string, from: string, to: string, original: string, options = {}) => {
  const [use, result] = call(model, "Edit", { file_path: BODY }, options);
  const toolUseResult = { originalFile: original, oldString: from, newString: to };
  return [use, { ...result, toolUseResult }];
};
/** A Bash call whose recorded result lists the files it changed. */
const listed = (model: string, file: string, options = {}) => {
  const [use, result] = shell(model, "bash save.sh", options);
  return [use, { ...result, toolUseResult: { bashEditDiff: { changedFiles: [file] } } }];
};

const files: Case[] = [
  // The file holds "text". Whoever is on record as having written that keeps the credit.
  ...["touch body.md", "bash save.sh", "mv body.md x && mv x body.md"].map((command): Case => [
    `the writer whose text is still there after another version ran: ${command}`,
    writes(S55, "text"),
    shell(S56, command, { at: 10 }),
    FILE,
    { file: 10.5 },
    [SONNET55],
  ]),
  [
    "the editor whose text is still there after a touch",
    edits(S55, "old$&", "text", "old$&"),
    shell(S56, "touch body.md", { at: 10 }),
    FILE,
    { file: 10.5 },
    [SONNET55],
  ],
  [
    "the last writer of the same text",
    writes(S55, "text"),
    writes(S56, "text", { at: 10 }),
    FILE,
    { file: 10.5 },
    [SONNET56],
  ],
  [
    "nobody when overlapping writes left the same text",
    writes(S55, "text", { at: 1, until: 4 }),
    writes(S56, "text", { at: 2, until: 3 }),
    FILE,
    { file: 2.5 },
    [],
  ],
  ...[{ until: 4 }, { failed: null }].map((end): Case => [
    `the command that replaced the text of an overlapping write ${JSON.stringify(end)}`,
    [OPUS],
    [...writes(S55, "first", { at: 1, ...end }), ...shell(S56, "echo text > b*.md", { at: 2 })],
    FILE,
    { file: 2.5 },
    [SONNET56],
  ]),
  [
    "the writer whose text outlived an overlapping command",
    [OPUS],
    [...writes(S55, "text", { at: 1, until: 4 }), ...shell(S56, "echo x > b*.md", { at: 2 })],
    FILE,
    { file: 2.5 },
    [SONNET55],
  ],
  // Without the text on record, a command that may only have touched the file proves nothing.
  ...([
    ["an edit whose text is not on record", wrote(S55)],
    ["a command that is on record as changing it", listed(S55, BODY)],
  ] as const).map(([name, before]): Case => [
    `nobody when another version's command may only have touched the file after ${name}`,
    [...before],
    shell(S56, "bash save.sh", { at: 10 }),
    FILE,
    { file: 10.5 },
    [],
  ]),
  [
    "nobody who only touched a file from outside the session",
    [OPUS],
    shell(S56, "touch body.md"),
    FILE,
    { file: 0.5 },
    [],
  ],
  [
    "nobody when a touch follows another version's command",
    shell(S55, "date > body.md"),
    shell(S56, "touch body.md", { at: 10 }),
    FILE,
    { file: 10.5 },
    [],
  ],
  [
    "the command that is on record as changing the file",
    wrote(S55),
    listed(S56, LINKED, { at: 10 }),
    FILE,
    { file: 10.5 },
    [SONNET56],
  ],
  ["the writer before a model switch", [...wrote(S55), S56], [], FILE, { file: 0.5 }, [SONNET55]],
  [
    "the last writer of the file",
    [...wrote(S55), ...wrote(S56, BODY, { at: 10 })],
    [],
    FILE,
    { file: 10.5 },
    [SONNET56],
  ],
  [
    "nobody after another model overwrites the file",
    [...wrote(S55), ...wrote(OPUS, BODY, { at: 10 })],
    [],
    FILE,
    { file: 10.5 },
    [],
  ],
  [
    "nobody after another model's shell overwrites it",
    [...writes(S55, "first"), ...shell(OPUS, "bash save.sh", { at: 10 })],
    [],
    FILE,
    { file: 10.5 },
    [],
  ],
  ...OPAQUE.flatMap((command): Case[] =>
    ([[0.5, SONNET55, "never a later command"], [10.5, SONNET56, "by"]] as const).map((
      [file, author, name],
    ) => [
      `the turn running when the file changed, ${name}: ${command}`,
      file < 1 ? wrote(S55) : writes(S55, "first"),
      shell(S56, command, { at: 10 }),
      FILE,
      { file },
      [author],
    ])
  ),
  [
    "the writer whose command failed afterwards",
    writes(S55, "first"),
    shell(S56, "date > body.md && false", { at: 10, failed: true }),
    FILE,
    { file: 10.5 },
    [SONNET56],
  ],
  [
    "the writer whose one command also posts",
    [OPUS],
    shell(S55, `date > body.md; ${POST}`, { at: 10, failed: null }),
    FILE,
    { file: 10.5 },
    [SONNET55],
  ],
  // An edit tool names its file, so a refused edit or one of another file is no evidence.
  [
    "nobody after a failed edit",
    [OPUS],
    wrote(S55, BODY, { failed: true }),
    FILE,
    { file: 0.5 },
    [],
  ],
  [
    "the writer, not an editor of a namesake at that moment",
    [OPUS],
    [...shell(S55, "bash save.sh"), ...wrote(S56, "/other/body.md")],
    FILE,
    { file: 0.5 },
    [SONNET55],
  ],
  [
    "the finished writer, never a later unfinished edit",
    wrote(S56),
    wrote(S55, BODY, { at: 10, failed: null }),
    FILE,
    { file: 0.5 },
    [SONNET56],
  ],
  ["the editor through a link", wrote(S55), wrote(S56, LINKED, { at: 10 }), FILE, { file: 10.5 }, [
    SONNET56,
  ]],
  [
    "the writer of a file signed through a link",
    wrote(S55),
    wrote(S56, BODY, { at: 10 }),
    {
      files: [LINKED],
    },
    { file: 10.5 },
    [SONNET56],
  ],
  // A background command runs on after its result, until the record of its end.
  ...[true, false].flatMap((asked): Case[] => {
    const name = asked ? "started in" : "moved to";
    return [
      [
        `the command still in the background, ${name} it`,
        [OPUS],
        background(S56, 10, undefined, asked),
        FILE,
        {
          file: 50,
        },
        [SONNET56],
      ],
      [
        `the command that ended later in the background, ${name} it`,
        [OPUS],
        background(S56, 10, { at: 60 }, asked),
        FILE,
        {
          file: 50,
        },
        [SONNET56],
      ],
      [
        `nobody after a background command ended, ${name} it`,
        [OPUS],
        background(S56, 10, { at: 40 }, asked),
        FILE,
        {
          file: 50,
        },
        [],
      ],
      [
        `nobody after a background command was stopped, ${name} it`,
        [OPUS],
        background(S56, 10, {
          at: 40,
          stopped: true,
        }, asked),
        FILE,
        { file: 50 },
        [],
      ],
    ];
  }),
  // Two commands that were running at that moment cannot be told apart. An edit tool can.
  [
    "nobody when both versions ran a command as the file changed",
    [OPUS],
    [
      ...shell(S55, "date", { at: 1, until: 4 }),
      ...shell(S56, "date > body.md", { at: 2, until: 3 }),
    ],
    FILE,
    { file: 2.5 },
    [],
  ],
  [
    "the only version running a command then, although another one overlaps it",
    [OPUS],
    [
      ...shell(S55, "date", { at: 1, until: 4 }),
      ...shell(S56, "date > body.md", { at: 2, until: 3 }),
    ],
    FILE,
    { file: 3.5 },
    [SONNET55],
  ],
  [
    "nobody when another model's background command was running too",
    background(OPUS, 0),
    shell(S56, "date > body.md", { at: 10 }),
    FILE,
    { file: 10.5 },
    [],
  ],
  [
    "the editor while another model's background command was running",
    background(OPUS, 0),
    writes(S56, "text", { at: 10 }),
    FILE,
    { file: 10.5 },
    [SONNET56],
  ],
  [
    "nobody when the file changed as one version's command ended and another's started",
    shell(S55, "date", { at: 1, until: 2 }),
    shell(S56, "date", { at: 2, until: 3 }),
    FILE,
    { file: 2 },
    [],
  ],
  [
    "the one version whose own commands overlap",
    [OPUS],
    [...shell(S56, "date", { at: 1, until: 4 }), ...shell(S56, "date", { at: 2, until: 3 })],
    FILE,
    { file: 2.5 },
    [SONNET56],
  ],
  ["nobody when no turn was running as the file changed", [S56], wrote(S55), FILE, { file: 5 }, []],
  ["the session, never an unrelated helper", wrote(S56), [S55], FILE, { file: 0.5 }, [SONNET56]],
];

const commits: Case[] = [
  ...OPAQUE.flatMap((command): Case[] =>
    ([[[0], SONNET55, "never a later command"], [[0, 10], SONNET56, "by"]] as const).map((
      [commits, author, name],
    ) => [
      `the turn running at the last commit, ${name}: ${command}`,
      shell(S55, "git commit -m x"),
      shell(S56, command, { at: 10 }),
      DIR,
      { commits: [...commits] },
      [author],
    ])
  ),
  ["the committer before a switch", [...shell(S55, "make"), S56], [], DIR, { commits: [0] }, [
    SONNET55,
  ]],
  ["the helper that edited", [OPUS], wrote(S55, `${CHECKOUT}/a.ts`), DIR, {}, [SONNET55]],
  [
    "nobody for an edit through a link into a sibling checkout",
    [OPUS],
    wrote(S55, `${CHECKOUT}/link/a.ts`),
    DIR,
    {},
    [],
  ],
  [
    "the committer, never a later editor in a sibling checkout",
    shell(S56, "make"),
    wrote(S55, `${CHECKOUT}-2/a.ts`, { at: 10 }),
    DIR,
    { commits: [0] },
    [SONNET56],
  ],
  [
    "the editor after another version's commit",
    shell(S56, "make"),
    wrote(S55, `${CHECKOUT}/a.ts`, { at: 10 }),
    DIR,
    { commits: [0] },
    [SONNET55],
  ],
  [
    "the committer, never a later unfinished or failed edit",
    shell(S55, "make"),
    [
      ...wrote(S56, `${CHECKOUT}/a.ts`, { at: 10, failed: true }),
      ...wrote(S56, `${CHECKOUT}/a.ts`, { at: 12, failed: null }),
    ],
    DIR,
    { commits: [0] },
    [SONNET55],
  ],
  [
    "the Sonnet helper whose parent committed later",
    shell(OPUS, "make", { at: 10 }),
    shell(S56, "make"),
    DIR,
    { commits: [0, 10] },
    [SONNET56],
  ],
  [
    "nobody when both versions ran a command at the last commit",
    [OPUS],
    [...shell(S55, "make", { at: 1, until: 4 }), ...shell(S56, "make", { at: 2, until: 3 })],
    DIR,
    { commits: [2] },
    [],
  ],
  [
    "the committer after such an overlap",
    [OPUS],
    [
      ...shell(S55, "make", { at: 1, until: 4 }),
      ...shell(S56, "make", { at: 2, until: 3 }),
      ...shell(S55, "make", { at: 6 }),
    ],
    DIR,
    { commits: [2, 6] },
    [SONNET55],
  ],
  [
    "nobody when another model's background command was running too",
    background(OPUS, 0),
    shell(S56, "make", { at: 10 }),
    DIR,
    { commits: [10] },
    [],
  ],
  [
    "the editor whose commit another model's background command overlaps",
    background(OPUS, 0),
    [...wrote(S56, `${CHECKOUT}/a.ts`, { at: 5 }), ...shell(S56, "make", { at: 10 })],
    DIR,
    { commits: [10] },
    [SONNET56],
  ],
  // Which of two transcripts is read first says nothing about which call came last.
  ...[[S55, S56], [S56, S55]].map(([own, helper]): Case => [
    `nobody when ${own} and helper ${helper} edit in one millisecond`,
    wrote(own, `${CHECKOUT}/a.ts`),
    wrote(helper, `${CHECKOUT}/b.ts`),
    DIR,
    {},
    [],
  ]),
  [
    "the later line of one transcript within a millisecond",
    [
      ...wrote(S55, `${CHECKOUT}/a.ts`, { until: 0 }),
      ...wrote(S56, `${CHECKOUT}/a.ts`, { until: 0 }),
    ],
    [],
    DIR,
    {},
    [SONNET56],
  ],
  [
    "a fix by its worker or publisher",
    [OPUS, ...running(S56, `${TASK} push --fix-comment ${BODY}`)],
    shell(S55, "make"),
    { ...FILE, ...DIR, fix: true },
    { commits: [0] },
    [SONNET55, SONNET56],
  ],
];

const RELATIVE = relative(ROOT, BODY);
/** Nothing on disk was done by a recorded turn, so only a turn that is signing now can count. */
const signers: Case[] = [
  ...[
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
    `cd ${PARENT} && ${TASK} post-pr-review --body-file body.md`,
    `cd ${PARENT} && ${TASK} push --repo-dir /other --fix-comment body.md`,
    `ssh host "${POST}"`,
    // These cannot be running a signer, or nothing shows that they are.
    `command -v ${POST}`,
    `false && ${POST}`,
    `date && ${POST}`,
    `cd /dev/null && ${POST}`,
    `cd /missing && ${POST}`,
    `cd /missing && cd /tmp && ${POST}`,
    `cd /dev/null/.. && ${POST}`,
    `cd /missing/../tmp && ${POST}`,
    `cd ${SHUT} && ${POST}`,
    `true || ${POST}`,
    `if true; then bash -c "${POST}"; fi`,
    `OUT=$(${POST}); echo "$OUT"`,
    `env -C ${PARENT} deno run -A ${SCRIPTS}/post-pr-review.ts --body-file body.md`,
  ].map((command): Case => [
    `nobody while a helper only runs: ${command}`,
    [OPUS],
    running(S55, command),
    FILE,
    {},
    [],
  ]),
  ...[
    `timeout 60 ${POST} 2>&1 | tail -3`,
    `cd ${ROOT} && deno task post-pr-review --body-file ${RELATIVE} && date`,
    `cd ${SHUT}/.. && ${POST}`,
    `cd /tmp && cd ${ROOT}/src && deno run -A ../scripts/post-pr-comment.ts --body-file ${BODY}`,
    `${TASK} post-pr-review --body-file=/other.md --body-file ${BODY}`,
    `${TASK} post-pr-review --body-file ${LINKED}`,
    `cd ${PARENT} && deno run -A ${SCRIPTS}/post-pr-comment.ts --body-file linked.md`,
    `deno task -q -c ${ROOT}/deno.json edit-issue --issue 7 -F ${BODY}`,
    `${TASK} edit-issue --issue 7 -F${BODY}`,
    `${TASK} create-issue --title x --body-file=${BODY}`,
    `${TASK} issue:create --title x -F ${BODY}`,
    `${TASK} design:file-plan ${BODY} --author x`,
    `${TASK} design:cli file-plan --plan=${BODY}`,
    `deno run -A ${ROOT}/src/design-issue/cli.ts file_plan -p ${BODY}`,
    `${TASK} push --repo-dir ${PARENT} --force-with-lease --fix-comment body.md`,
  ].map((command): Case => [
    `the helper running: ${command}`,
    [OPUS],
    running(S55, command),
    FILE,
    {},
    [SONNET55],
  ]),
  ...["env", "/usr/bin/env", "nohup", "/opt/tools/run", "bash -x"].map((wrapper): Case => [
    `nobody while another version may be signing too, through ${wrapper}`,
    [OPUS],
    [...running(S55, `${wrapper} ${POST}`), ...running(S56, POST)],
    FILE,
    {},
    [],
  ]),
  [
    "nobody while two versions may be signing one file through a link",
    [OPUS],
    [LINKED, BODY].flatMap((file, i) =>
      running([S55, S56][i], `${["/usr/bin/env ", ""][i]}${POST.replace(BODY, file)}`)
    ),
    { files: [LINKED] },
    {},
    [],
  ],
  [
    "the helper signing while another version posts another file",
    [OPUS],
    [...running(S55, POST.replace(BODY, "/other.md")), ...running(S56, POST)],
    FILE,
    {},
    [SONNET56],
  ],
  [
    "the helper signing while another version only prints the command",
    [OPUS],
    [...running(S55, `echo ${POST}`), ...running(S56, POST)],
    FILE,
    {},
    [SONNET56],
  ],
  [
    "the helper naming itself in the checkout",
    [OPUS],
    running(S55, `cd ${CHECKOUT} && ${SCRIPTS}/create-draft-pr.sh --author "${SONNET55}"`),
    DIR,
    {},
    [SONNET55],
  ],
  [
    "nobody while a helper signs in a sibling",
    [OPUS],
    running(S55, `cd ${CHECKOUT}-2 && ${SCRIPTS}/create-draft-pr.sh --author "${SONNET55}"`),
    DIR,
    {},
    [],
  ],
  ...[
    `${SCRIPTS}/create-draft-pr.sh --title --author --author "${SONNET56}"`,
    `${SCRIPTS}/create-draft-pr.sh --author="${SONNET55}"`,
    `${SCRIPTS}/create-draft-pr.sh --check-author "${SONNET55}" --author "${SONNET55}"`,
    `create-draft-pr.sh --author "${SONNET55}"`,
    `${SCRIPTS}/handle-agy-tasks.sh --author "${SONNET55}" web-jam-tools#1`,
    `${TASK} edit-issue --issue 7 --body x --author "${SONNET56}"`,
  ].map((command): Case => [
    `nobody while a helper names no usable author: ${command}`,
    [OPUS],
    running(S55, `cd ${CHECKOUT} && ${command}`),
    DIR,
    {},
    [],
  ]),
  [
    "the helper giving an issue's text in its command",
    [OPUS],
    running(S55, `${TASK} edit-issue --issue 7 -b "some text" --author="${SONNET55}"`),
    { files: [] },
    {},
    [SONNET55],
  ],
  ["the session running the command", running(S56, POST), [S55], FILE, {}, [SONNET56]],
];

for (const [name, main, helpers, work, disk, signs] of [...files, ...commits, ...signers]) {
  Deno.test(`Sonnet work is signed by ${name.replaceAll(PARENT, "")}`, async () => {
    await changed(disk.file);
    await committed(disk.commits ?? []);
    await withClaudeSigningFixture(main, async (options) => {
      for (const typed of [SONNET55, SONNET56]) {
        const sign = () => resolveSigningAuthor(typed, { ...options, work });
        if (signs.includes(typed)) assertEquals(await sign(), typed);
        else await assertRejects(sign, Error, "Refusing to sign");
      }
    }, helpers.length ? { "one.jsonl": helpers } : {});
  });
}

Deno.test("a file given an older time is not credited to the turn of that time alone", async () => {
  const file = `${PARENT}/aged.md`;
  await Deno.writeTextFile(file, "text");
  const now = (Date.now() - clock(0).getTime()) / 1000;
  // The file really changed just now; this time says that it was a minute ago.
  await changed(now - 60, file);
  const old = wrote(S55, file, { at: now - 61, until: now - 59 });
  const recent = shell(S56, "touch -d '1 minute ago' aged.md", { at: now - 5, until: now + 5 });
  const accepted = async (records: Recorded[], typed: string) =>
    await withClaudeSigningFixture(
      [OPUS],
      (options) =>
        resolveSigningAuthor(typed, { ...options, work: { files: [file] } }).then(
          () => true,
          () => false,
        ),
      { "one.jsonl": records },
    );
  assertEquals(await accepted([...old, ...recent], SONNET55), false);
  assertEquals(await accepted([...old, ...recent], SONNET56), false);
  // On its own, whoever only touched the file did not show that it wrote the text.
  assertEquals(await accepted(recent, SONNET56), false);
  // Something outside the session, such as a sync, may touch the file afterwards.
  assertEquals(await accepted(old, SONNET55), true);
});

Deno.test("a nested checkout's commits never sign the checkout around it", async () => {
  const outer = await Deno.makeTempDir({ prefix: "nested-checkout-" });
  try {
    const inner = `${outer}/worktree`;
    for (const [dir, at] of [[outer, 0], [inner, 10]] as const) {
      await Deno.mkdir(`${dir}/.git/logs`, { recursive: true });
      await committed([at], dir);
    }
    await withClaudeSigningFixture([OPUS], async (options) => {
      for (const [dir, own, other] of [[outer, SONNET55, SONNET56], [inner, SONNET56, SONNET55]]) {
        const signing = { ...options, work: { dir } };
        assertEquals(await resolveSigningAuthor(own, signing), own);
        await assertRejects(() => resolveSigningAuthor(other, signing), Error, "did this work ran");
      }
    }, { "one.jsonl": [...shell(S55, "make"), ...shell(S56, "make", { at: 10 })] });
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
      await changed(0.5, file);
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
        // Pushing leaves the text, and so the record of who wrote it, alone.
        assertEquals((await Deno.stat(file)).mtime, clock(0.5));
      });
    } finally {
      await Deno.remove(file);
    }
  });
}

Deno.test("mixed-version sibling helpers each sign only the file they wrote", async () => {
  const [one, two] = [`${PARENT}/a.md`, `${PARENT}/b.md`];
  for (const file of [one, two]) {
    await Deno.writeTextFile(file, "text");
    await changed(0.5, file);
  }
  await withClaudeSigningFixture([OPUS], async (options) => {
    for (const [file, own, other] of [[one, SONNET55, SONNET56], [two, SONNET56, SONNET55]]) {
      const signing = { ...options, work: { files: [file] } };
      assertEquals(await resolveSigningAuthor(own, signing), own);
      await assertRejects(() => resolveSigningAuthor(other, signing), Error, "did this work ran");
    }
  }, { "a.jsonl": wrote(S55, one), "b.jsonl": wrote(S56, two) });
});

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
  await changed(0.5);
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
    // An old text, so that the command has no fresh write to wait for.
    await Deno.utime(file, new Date(1000), new Date(1000));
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

Deno.test("a helper's fix comment posts on the evidence of its commits", async () => {
  await committed([0]);
  await withClaudeSigningFixture([OPUS, ...wrote(OPUS)], async (signing) => {
    const body = `Fixed it.\n\n🤖 Fixed by ${SONNET56}\n`;
    const dir = ["--work-dir", CHECKOUT];
    assertEquals((await posts(postComment, body, signing, dir)).posted, true);
    assertEquals((await posts(postComment, body, signing)).posted, false);
  }, { "fixer.jsonl": shell(S56, "make") });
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

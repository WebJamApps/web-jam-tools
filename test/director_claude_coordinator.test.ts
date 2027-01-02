/** Claude Code coordinators: "Starting Director with Astra or Opus" and "Questions and approvals". */
import {
  assert,
  assertEquals,
  assertMatch,
  assertObjectMatch,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  type CoordinatorIdentity,
  DirectorRefusal,
  PERMITTED_CLAUDE_MODELS,
  type RefusalKind,
  verifyCodexWorker,
  verifyCoordinator,
} from "../src/director/identity.ts";
import { invocationDigest, readDirectorInvocation } from "../src/director/invocation.ts";
import {
  claudeHumanMessages,
  latestHumanSkillCall,
  readConversation,
  readHumanMessages,
} from "../src/director/human_messages.ts";
import { readClaudeRecord } from "../src/director/claude_session.ts";
import { latestForceImperative } from "../src/director/repair_imperative.ts";
import {
  attestOperatorLimit,
  challengeOperatorLimit,
  operatorCapacity,
} from "../src/director/operator_capacity.ts";
import {
  attestReply,
  challengeReply,
  claimAssignment,
  recordAnswer,
  recordQuestion,
  requestWorkerDecision,
  resumeRun,
  startRun,
  useApproval,
} from "../src/director/run.ts";
import type { DirectorOptions } from "../src/director/run.ts";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import { refreshReviewQueue } from "../src/director/queue_run.ts";
import {
  newRunRecord,
  type PendingQuestion,
  type RunRecord,
  type RunScope,
  unansweredQuestions,
} from "../src/director/record.ts";
import { readRun, runPaths, saveRecord } from "../src/director/store.ts";
import { directorCommand } from "../scripts/director.ts";
import { attestPlan, challengePlan, readAssessedPlan } from "../src/director/plan_assessment.ts";
import { discoverFixture } from "./support/director_discovery_fixture.ts";
import { approveUrgentEpic } from "../src/director/urgent_epic_approval.ts";
import { urgentScopeFor } from "../src/director/urgent_selection.ts";
import { readAuthorRoster } from "../src/shared/codex_running_model.ts";
import {
  ClaudeSession,
  DIRECTOR_TASK,
  OPUS_AUTHOR,
  OPUS_MODEL,
  shellFor,
  storedCommand,
} from "./support/claude_fixture.ts";
import {
  ASTRA_MODEL,
  type DirectorFixture,
  EPIC_SCOPE,
  FIXTURE_ROSTER,
  openPullRequest,
  SESSION_A,
  SESSION_B,
  SESSION_C,
  snapshot,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";
import { judgeReply, replyEvidence } from "../src/director/question_reading.ts";
import { ORDERED_REPO, orderedQueueSource, reviewTarget } from "./support/ordered_queue_fixture.ts";
import {
  QUESTION_HOSTS,
  questionHost,
  type QuestionHostTool,
} from "./support/question_host_fixture.ts";

const OPUS: CoordinatorIdentity = {
  tool: "claude-code",
  sessionId: SESSION_A,
  author: OPUS_AUTHOR,
  rosterName: "Claude Opus",
};

function opus(
  name: string,
  test: (claude: ClaudeSession, fx: DirectorFixture) => Promise<void>,
): void {
  Deno.test(
    name,
    () => withDirectorFixture((fx) => test(new ClaudeSession(fx, SESSION_A), fx)),
  );
}

async function coordinates(
  claude: ClaudeSession,
  extra?: Parameters<ClaudeSession["options"]>[0],
): Promise<void> {
  assertObjectMatch(await verifyCoordinator(claude.options(extra)), { ...OPUS });
}

/** Refuse at entry, on resume and on a protected change, with the saved runs left untouched. */
async function refusesEverywhere(
  fx: DirectorFixture,
  options: Parameters<typeof startRun>[1],
  message: string,
  kind?: RefusalKind,
): Promise<void> {
  await fx.session(SESSION_B);
  const saved = await startRun(EPIC_SCOPE, fx.options(SESSION_B));
  await recordQuestion(saved.runId, {
    id: "q",
    text: "Proceed?",
    holds: "run",
    pullRequest: null,
    from: "worker",
    askedAt: "2026-12-22T09:00:00Z",
  }, fx.options(SESSION_B));
  const before = await snapshot(fx.stateDir);
  for (
    const action of [
      () => startRun(URGENT_SCOPE, options),
      () => resumeRun(saved.runId, options),
      () => recordAnswer(saved.runId, "q", "reply", options),
    ]
  ) {
    const error = await assertRejects(action, DirectorRefusal, message);
    if (kind) assertEquals(error.kind, kind);
  }
  assertEquals(await snapshot(fx.stateDir), before);
}

opus("permitted: Opus 5.6 in Josh's terminal coordinates", async (claude) => {
  await claude.start();
  await coordinates(claude);
  assertEquals(PERMITTED_CLAUDE_MODELS, [OPUS_MODEL]);
  await coordinates(claude, { readRoster: readAuthorRoster });
});

for (
  const [args, scope] of [
    ["urgent issues web-jam-back", URGENT_SCOPE],
    ["work Epic 2352", EPIC_SCOPE],
    ...["prs web-jam-tools", "review all PRs in web-jam-tools"].map((args) => [args, {
      kind: "prs",
      repository: "WebJamApps/web-jam-tools",
      goal: "Pull requests",
    }]),
  ] as [string, RunScope][]
) {
  opus(`permitted: /director ${args} starts one run and resumes it`, async (claude, fx) => {
    await claude.start(args);
    const options = claude.options();
    const run = await startRun(scope, options);
    assertObjectMatch(run.coordinator, {
      tool: "claude-code",
      sessionId: SESSION_A,
      author: OPUS_AUTHOR,
    });
    // The same request cannot start a second run.
    const before = await snapshot(fx.stateDir);
    await assertRejects(() => startRun(scope, options), DirectorRefusal, "resume it instead");
    assertEquals(await snapshot(fx.stateDir), before);
    await claude.start(`resume ${run.runId}`);
    const resumed = await resumeRun(run.runId, options);
    assert(resumed.kind === "resumed");
    assertEquals(resumed.record.coordinator.generation, 2);
  });
}

opus("a request is read with its exact arguments and original message", async (claude) => {
  for (
    const args of [
      "urgent issues web-jam-tools",
      "work Epic 42",
      "review all PRs in web-jam-tools",
      "work on <this> & that\nsecond line",
      "",
    ]
  ) {
    const messageId = await claude.command(args);
    await claude.call();
    const options = claude.options();
    const call = await readDirectorInvocation(await verifyCoordinator(options), options);
    assertEquals([call.arguments, call.messageId], [args, messageId]);
    assertEquals(call.digest, await invocationDigest(`/director ${args}`.trim()));
  }
});

type Refusal = [
  string,
  (claude: ClaudeSession) => Promise<Parameters<ClaudeSession["options"]> | void>,
  string,
  RefusalKind?,
];
const REFUSED: Refusal[] = [
  [
    "an older Opus",
    async (claude) => {
      claude.model = "claude-opus-5-5";
      await claude.start();
    },
    "claude-opus-5-5 may not coordinate",
    "ineligible",
  ],
  [
    "Sonnet",
    async (claude) => {
      claude.model = "claude-sonnet-5-6";
      await claude.start();
    },
    "claude-sonnet-5-6 may not coordinate",
    "ineligible",
  ],
  [
    "an Opus version that only shares the family name",
    async (claude) => {
      claude.model = "claude-opus-5-6-20261201";
      await claude.start();
    },
    "may not coordinate",
    "ineligible",
  ],
  [
    "a turn with no recorded model",
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.callStarted("t");
      await claude.reply(
        [{ type: "tool_use", id: "t", name: "Bash", input: { command: DIRECTOR_TASK } }],
        {
          message: {
            role: "assistant",
            content: [{
              type: "tool_use",
              id: "t",
              name: "Bash",
              input: { command: DIRECTOR_TASK },
            }],
          },
        },
      );
    },
    "An unnamed model may not coordinate",
    "ineligible",
  ],
  [
    "a model that changed while a watcher ran",
    async (claude) => {
      const id = await claude.start();
      await claude.result(id, { backgroundTaskId: "b1" });
      claude.model = "claude-sonnet-5-6";
      await claude.reply();
    },
    "The model changed",
    "conflict",
  ],
  [
    "an unattended Opus worker with its own session",
    async (claude) => {
      claude.entrypoint = "sdk-cli";
      await claude.command("work on the Director epic", { origin: undefined });
      await claude.call();
    },
    "not running in Josh's terminal",
    "ineligible",
  ],
  [
    "Josh's own session continued unattended",
    async (claude) => {
      await claude.command("work on the Director epic");
      claude.entrypoint = "sdk-cli";
      await claude.call();
    },
    "not running in Josh's terminal",
    "ineligible",
  ],
  [
    "a helper under the coordinator's process and session ID",
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.reply();
      await claude.helperCall();
    },
    "helpers cannot coordinate",
    "missing",
  ],
  [
    "a workflow helper while the main conversation runs a watcher",
    async (claude) => {
      await claude.result(await claude.start(), { backgroundTaskId: "b1" });
      await claude.helperCall(DIRECTOR_TASK, 1_000, "subagents/workflows/wf_1");
    },
    "helpers cannot coordinate",
    "missing",
  ],
  [
    "a helper that has no record yet",
    async (claude) => {
      await claude.start();
      claude.shells = [shellFor(DIRECTOR_TASK, Date.now() + 300)];
    },
    "helpers cannot coordinate",
    "missing",
  ],
  [
    "a helper that runs Director through a script",
    async (claude) => {
      await claude.start();
      claude.shells = [shellFor("bash /tmp/run.sh"), ...claude.shells];
    },
    "helpers cannot coordinate",
    "missing",
  ],
  ...["director", "true", "status --json'", "eval 'x'"].map((part): Refusal => [
    `a helper whose command contains the main conversation's ${part}`,
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.call(part);
      claude.shells = [shellFor(`deno task director status --json' && eval 'x' && ${part}`)];
    },
    "helpers cannot coordinate",
    "missing",
  ]),
  [
    "a helper that starts the same command at the same moment",
    async (claude) => {
      await claude.start();
      claude.shells = [shellFor(DIRECTOR_TASK), ...claude.shells];
    },
    "at the same moment",
    "ambiguous",
  ],
  [
    "a helper that repeats a command that just finished",
    async (claude) => {
      await claude.result(await claude.start(), { stdout: "", interrupted: true });
      claude.shells = [shellFor(DIRECTOR_TASK)];
    },
    "helpers cannot coordinate",
    "missing",
  ],
  [
    "a helper that repeats a background command that just finished",
    async (claude) => {
      const id = await claude.start();
      await claude.result(id, { backgroundTaskId: "b1" });
      await claude.ended(id);
    },
    "helpers cannot coordinate",
    "missing",
  ],
  [
    "one command that the main conversation started twice at once",
    async (claude) => {
      await claude.start();
      await claude.callStarted("t");
    },
    "at the same moment",
    "ambiguous",
  ],
  [
    "a call whose reply gives a different command",
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.callStarted("t");
      await claude.reply([{
        type: "tool_use",
        id: "t",
        name: "Bash",
        input: { command: "git status" },
      }]);
    },
    "two different commands",
    "missing",
  ],
  [
    "a call whose reply names a different tool",
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.callStarted("t");
      await claude.reply([{
        type: "tool_use",
        id: "t",
        name: "Read",
        input: { command: DIRECTOR_TASK },
      }]);
    },
    "two different commands",
    "missing",
  ],
  [
    "a call that is listed with two different commands",
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.callStarted("t", "git status");
      await claude.callStarted("t");
      await claude.reply([{
        type: "tool_use",
        id: "t",
        name: "Bash",
        input: { command: DIRECTOR_TASK },
      }]);
    },
    "lists this call more than once",
    "missing",
  ],
  [
    "a call that one reply makes twice",
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.callStarted("t");
      await claude.reply(["git status", DIRECTOR_TASK].map((command) => (
        { type: "tool_use", id: "t", name: "Bash", input: { command } }
      )));
    },
    "not in the current conversation",
    "missing",
  ],
  [
    "a Sonnet call that is still running when Opus makes another",
    async (claude) => {
      await claude.command("urgent issues web-jam-back");
      claude.model = "claude-sonnet-5-6";
      const id = await claude.call("deno task director start-urgent web-jam-back goal");
      const { shells } = claude;
      await claude.result(id, { backgroundTaskId: "b1" });
      claude.model = OPUS_MODEL;
      await claude.call();
      claude.shells = shells;
    },
    "The model changed",
    "conflict",
  ],
  [
    "a call from a turn that Josh rewound",
    async (claude) => {
      const first = await claude.say("hello");
      await claude.start("urgent issues web-jam-back");
      claude.rewind(first);
      await claude.command("urgent issues web-jam-back");
      await claude.reply();
    },
    "not in the current conversation",
    "missing",
  ],
  ...(["sidechain", "copied", "foreign"] as const).map((kind): Refusal => [
    `a call recorded only in a ${kind} reply`,
    async (claude) => {
      await claude.command("urgent issues web-jam-back");
      const before = await claude.reply();
      await claude.callStarted("t");
      await claude.reply(
        [{ type: "tool_use", id: "t", name: "Bash", input: { command: DIRECTOR_TASK } }],
        kind === "sidechain"
          ? { isSidechain: true }
          : kind === "copied"
          ? { forkedFrom: { sessionId: SESSION_B, messageUuid: "m" } }
          : { sessionId: SESSION_B },
      );
      if (kind === "sidechain") claude.rewind(before);
    },
    "not in the current conversation",
    "missing",
  ]),
  [
    "a command that the main conversation did not run",
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.call("git status src/director/");
      claude.shells = [shellFor(DIRECTOR_TASK)];
    },
    "helpers cannot coordinate",
    "missing",
  ],
  [
    "a call whose reply is not recorded yet",
    async (claude) => {
      await claude.command("work on the Director epic");
      await claude.callStarted("t");
    },
    "not recorded yet",
    "missing",
  ],
  ["a watcher left over from an earlier request", async (claude) => {
    await claude.result(await claude.start("work Epic 2352"), { backgroundTaskId: "b1" });
    // The new request can carry the very time at which the old watcher started.
    await claude.command("urgent issues web-jam-back", {
      timestamp: new Date(claude.shells[0].launchedAt).toISOString(),
    });
    await claude.reply();
  }, "started before the current Director request"],
  ["an earlier call whose reply is saved after the request", async (claude) => {
    await claude.command("work Epic 2352");
    await claude.callStarted("t");
    await claude.command("urgent issues web-jam-back");
    await claude.reply([{
      type: "tool_use",
      id: "t",
      name: "Bash",
      input: { command: DIRECTOR_TASK },
    }]);
  }, "started before the current Director request"],
  ...["/director", "$director"].map((name): Refusal => [
    `${name} in ordinary text`,
    async (claude) => {
      const text = `${name} urgent issues web-jam-back`;
      await claude.say(text, { promptSource: "pasted" });
      await claude.say(text);
      await claude.say(text, { promptSource: undefined });
      await claude.call();
    },
    "invocation cannot be verified",
  ]),
  ["a stored command with two names", async (claude) => {
    await claude.row({
      type: "user",
      origin: { kind: "human" },
      message: {
        role: "user",
        content: storedCommand("urgent issues web-jam-back").replace(
          ">director<",
          ">pr-review<",
        ),
      },
    });
    await claude.call();
  }, "invocation cannot be verified"],
  ["a rewound request before compaction", async (claude) => {
    const first = await claude.say("hello");
    await claude.command("urgent issues web-jam-back");
    await claude.compact({ logical: first });
    await claude.call();
  }, "invocation cannot be verified"],
  [
    "a compaction that continues from an unknown row",
    async (claude) => {
      await claude.command("urgent issues web-jam-back");
      await claude.compact({});
      await claude.call();
    },
    "message order cannot be read",
    "missing",
  ],
  [
    "a compaction that names two different rows",
    async (claude) => {
      const first = await claude.say("hello");
      const last = await claude.command("urgent issues web-jam-back");
      await claude.compact({ logical: first, tail: last });
      await claude.call();
    },
    "message order cannot be read",
    "missing",
  ],
  ["a quoted request", async (claude) => {
    await claude.say('The guide says to type "/director urgent issues web-jam-back"');
    await claude.call();
  }, "invocation cannot be verified"],
  ["a stored command that Josh pasted", async (claude) => {
    await claude.say(storedCommand("urgent issues web-jam-back"));
    await claude.call();
  }, "invocation cannot be verified"],
  ["the expanded skill text without a typed command", async (claude) => {
    await claude.skillBody();
    await claude.call();
  }, "invocation cannot be verified"],
  ["a command from another agent", async (claude) => {
    await claude.command("urgent issues web-jam-back", { origin: { kind: "peer" } });
    await claude.sayMidTurn("/director urgent issues web-jam-back", { kind: "unclassified" });
    await claude.call();
  }, "invocation cannot be verified"],
  ["a turn replayed from another session", async (claude) => {
    await claude.command("urgent issues web-jam-back", {
      forkedFrom: { sessionId: SESSION_B, messageUuid: "m" },
    });
    await claude.command("urgent issues web-jam-back", { sessionId: SESSION_B });
    await claude.call();
  }, "invocation cannot be verified"],
  ["a request Josh rewound", async (claude) => {
    const first = await claude.say("hello");
    await claude.command("urgent issues web-jam-back");
    claude.rewind(first);
    await claude.say("something else");
    await claude.call();
  }, "invocation cannot be verified"],
  ["a request Josh stopped while Claude was working", async (claude) => {
    await claude.command("urgent issues web-jam-back");
    await claude.sayMidTurn("stop");
    await claude.call();
  }, "invocation cannot be verified"],
  ["a stored command that cannot be read", async (claude) => {
    await claude.row({
      type: "user",
      origin: { kind: "human" },
      message: { role: "user", content: "<command-name>/director</command-name> extra" },
    });
    await claude.call();
  }, "invocation cannot be verified"],
  ["a request without a timestamp", async (claude) => {
    await claude.command("urgent issues web-jam-back", { timestamp: "later" });
    await claude.call();
  }, "invocation cannot be verified"],
  ["an unattended marker", async (claude) => {
    await claude.start("urgent issues web-jam-back");
    return [{}, { WJT_UNATTENDED: "1" }];
  }, "invocation cannot be verified"],
  [
    "an inherited Codex session",
    async (claude) => {
      await claude.start();
      return [{}, { CODEX_THREAD_ID: SESSION_B }];
    },
    "Codex and Claude Code both claim this session",
    "ambiguous",
  ],
  [
    "an Antigravity marker",
    async (claude) => {
      await claude.start();
      return [{}, { AGY_CONVERSATION_ID: "c" }];
    },
    "Claude Code and Antigravity both claim this session",
    "ambiguous",
  ],
  [
    "a missing session ID",
    async (claude) => {
      await claude.start();
      return [{}, { CLAUDE_CODE_SESSION_ID: "" }];
    },
    "are unset",
    "missing",
  ],
  [
    "a mismatched session ID",
    async (claude) => {
      await claude.start();
      return [{}, { CLAUDE_CODE_SESSION_ID: SESSION_B }];
    },
    "found 0",
    "missing",
  ],
  [
    "an unsafe session ID",
    async (claude) => {
      await claude.start();
      return [{}, { CLAUDE_CODE_SESSION_ID: "../x" }];
    },
    "not a safe session id",
    "missing",
  ],
  [
    "a duplicated record",
    async (claude) => {
      await claude.start();
      const copy = join(claude.path, "..", "..", "-other", `${SESSION_A}.jsonl`);
      await claude.raw(await Deno.readTextFile(claude.path), copy);
    },
    "found 2",
    "ambiguous",
  ],
  [
    "a damaged record",
    async (claude) => {
      await claude.start();
      await claude.raw('{"type":"user"');
    },
    "Cannot read complete transcript records",
    "missing",
  ],
  [
    "a repeated row",
    async (claude) => {
      await claude.start();
      await claude.raw((await Deno.readTextFile(claude.path)).split("\n")[0] + "\n");
    },
    "repeats a row",
    "missing",
  ],
  [
    "a broken message order",
    async (claude) => {
      claude.rewind("missing-row");
      await claude.start();
    },
    "message order cannot be read",
    "missing",
  ],
  [
    "a roster with no Opus",
    async (claude) => {
      await claude.start();
      return [{ readRoster: () => Promise.resolve(["GPT-6.3 Astra"]) }];
    },
    "0 author roster entries",
    "ineligible",
  ],
  [
    "a roster with two Opus entries",
    async (claude) => {
      await claude.start();
      return [{ readRoster: () => Promise.resolve([...FIXTURE_ROSTER, "Claude Opus"]) }];
    },
    "2 author roster entries",
    "ambiguous",
  ],
  [
    "an unreadable roster",
    async (claude) => {
      await claude.start();
      return [{ readRoster: () => Promise.reject(new Error("probe failed")) }];
    },
    "probe failed",
    "missing",
  ],
];
for (
  const names of [
    ["bash", "claude", "bash", "codex"],
    ["bash", "claude", "node", "claude"],
    ["bash", "claude", "bash", "agy"],
    ["bash", "worker", "claude"],
    ["bash", "bash", "claude"],
    ["bash", "codex"],
    ["bash", "init"],
  ]
) {
  REFUSED.push([
    `the caller chain ${names.join(" < ")}`,
    async (claude) => {
      await claude.start();
      return [{ readCallerAncestry: () => Promise.resolve(names) }];
    },
    "not a direct Claude Code invocation",
    "ineligible",
  ]);
}

for (const [name, arrange, message, kind] of REFUSED) {
  opus(`refused without a write: ${name}`, async (claude, fx) => {
    const [extra, env] = await arrange(claude) ?? [];
    await refusesEverywhere(fx, claude.options(extra, env), message, kind);
  });
}

opus("a Claude Code coordinator is not a Codex worker", async (claude) => {
  await claude.start();
  await assertRejects(
    () => verifyCodexWorker(claude.options()),
    DirectorRefusal,
    "Director runs only in a Codex session",
  );
});

opus("a Codex caller cannot borrow a Claude Code request", async (claude, fx) => {
  await claude.start("urgent issues web-jam-back");
  await fx.session(SESSION_A);
  await fx.human(SESSION_A, 'Quote: "$director urgent issues web-jam-back"');
  const codex: CoordinatorIdentity = { ...OPUS, tool: "codex" };
  assertEquals(
    (await readDirectorInvocation(codex, fx.options(SESSION_A))).arguments,
    "work on the Director epic",
  );
  await assertRejects(
    () => readDirectorInvocation({ ...OPUS, sessionId: SESSION_B }, claude.options()),
    Error,
  );
});

opus("the check waits for the reply that names the calling model", async (claude) => {
  claude.model = "claude-sonnet-5-6";
  await claude.command("work on the Director epic");
  await claude.reply();
  claude.model = OPUS_MODEL;
  // Until the calling reply is recorded, the newest one still names the earlier model.
  await claude.callStarted("toolu_slow");
  const checked = verifyCoordinator(claude.options({ recordWaitMs: 5_000 }));
  await new Promise((resolve) => setTimeout(resolve, 300));
  await claude.reply([{
    type: "tool_use",
    id: "toolu_slow",
    name: "Bash",
    input: { command: DIRECTOR_TASK },
  }]);
  assertObjectMatch(await checked, { ...OPUS });
});

opus("a watcher stays verified while other work continues", async (claude) => {
  const id = await claude.start();
  const { shells } = claude;
  await claude.result(id, { backgroundTaskId: "b1" });
  await claude.call("git status");
  await claude.reply([], { isApiErrorMessage: true, message: { model: "<synthetic>" } });
  claude.shells = [...shells, shellFor("bash /tmp/helper.sh")];
  await coordinates(claude);
});

opus("a call made beside others in one reply is verified", async (claude) => {
  await claude.command("work on the Director epic");
  const make = async (id: string, command: string) => {
    await claude.callStarted(id, command);
    return await claude.reply([{ type: "tool_use", id, name: "Bash", input: { command } }], {
      message: {
        id: "msg_1",
        role: "assistant",
        model: OPUS_MODEL,
        content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
      },
    });
  };
  const first = await make("t1", "git status");
  await make("t2", "deno task director status --note 'it''s \"fine\"'");
  claude.rewind(first);
  await claude.result("t1");
  await coordinates(claude);
});

opus("a request stays valid across compaction", async (claude) => {
  const messageId = await claude.command("work Epic 2352");
  const last = await claude.reply();
  await claude.compact({ logical: last, tail: last });
  await claude.row({ type: "user", isCompactSummary: true, message: { content: "Summary" } });
  const next = await claude.reply();
  // Claude Code does not always save the row that a compaction says it continues from.
  await claude.compact({ tail: next });
  await claude.call();
  const options = claude.options();
  const call = await readDirectorInvocation(await verifyCoordinator(options), options);
  assertEquals(call.messageId, messageId);
  await assertRejects(() => readDirectorInvocation(OPUS, options), Error, "started before");
});

/**
 * Reads the calling shells below a stand-in for Claude Code that also runs a helper. `pauses` is
 * how many times the reader is held up for 80 ms just before it begins its reference process.
 */
async function readInstalledShells(pauses: number) {
  const directory = await Deno.makeTempDir();
  try {
    await Deno.copyFile("/bin/bash", join(directory, "claude"));
    await Deno.chmod(join(directory, "claude"), 0o755);
    const module = new URL("../src/director/claude_session.ts", import.meta.url).href;
    const config = new URL("../deno.json", import.meta.url).pathname;
    await Deno.writeTextFile(
      join(directory, "read.ts"),
      `import { callShells } from "${module}"; console.log(JSON.stringify(await callShells()));`,
    );
    await Deno.writeTextFile(
      join(directory, "host.sh"),
      `/bin/bash -c 'sleep 5 && : a helper' > /dev/null 2>&1 &
/bin/bash -c '"${Deno.execPath()}" run --no-prompt --allow-run=/bin/bash --config "${config}" "${directory}/read.ts" && : "it is  mine"'
kill %1`,
    );
    await Deno.writeTextFile(
      join(directory, "pause.sh"),
      `left=${pauses}
pause() { [[ $BASH_COMMAND == begun=* ]] && (( left-- > 0 )); }
trap 'pause && sleep 0.08; :' DEBUG`,
    );
    const before = Date.now();
    const { stdout, stderr } = await new Deno.Command(join(directory, "claude"), {
      args: [join(directory, "host.sh")],
      env: { BASH_ENV: join(directory, "pause.sh") },
    }).output();
    const read = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
    return { before, after: Date.now(), stdout: read(stdout), stderr: read(stderr) };
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

for (const pauses of [0, 3]) {
  Deno.test(`the installed process reader finds the shell that Claude Code started, after ${pauses} pauses`, async () => {
    const { before, after, stdout } = await readInstalledShells(pauses);
    const [own, ...others] = JSON.parse(stdout);
    assert(own.args.includes(`: "it is  mine"`));
    assertEquals(others.length, 1);
    assert(others[0].args.includes(": a helper"));
    for (const { launchedAt } of [own, others[0]]) {
      assert(
        launchedAt >= before - 30 && launchedAt <= after,
        `launched ${launchedAt - before} ms after the start, which ended at ${after - before} ms`,
      );
    }
  });
}

Deno.test("the installed process reader refuses when every reading is held up", async () => {
  const { stdout, stderr } = await readInstalledShells(1000);
  assertEquals(stdout, "");
  assertMatch(stderr, /The calling shell cannot be read/);
});

opus("only what Josh sent to this session is read as his", async (claude) => {
  await claude.say("one");
  await claude.sayMidTurn("two");
  await claude.say("with a picture", {
    message: {
      role: "user",
      content: [{ type: "text", text: "with a picture" }, { type: "image", source: {} }],
    },
  });
  await claude.ended("t");
  await claude.sayMidTurn("a notice", { kind: "task-notification" });
  const last = await claude.sayMidTurn("another notice", { kind: "task-notification" });
  await claude.say("a helper's prompt", { isSidechain: true });
  claude.rewind(last);
  await claude.result("t");
  await claude.reply();
  const messages = claudeHumanMessages(
    await readClaudeRecord(SESSION_A, (name) => claude.env()[name]),
  );
  assertEquals(messages.map((message) => message.text), ["one", "two", "with a picture"]);
  assertEquals(latestHumanSkillCall(messages), null);
  await claude.say("x", { message: { role: "user", content: [{ type: "file" }] } });
  await assertRejects(
    () => readHumanMessages(OPUS, claude.options()),
    Error,
    "human request cannot be read",
  );
});

opus("ownership moves between the tools and the earlier owner cannot act", async (claude, fx) => {
  const question = (id: string) => ({
    holds: "run" as const,
    pullRequest: null,
    id,
    text: "Proceed?",
    from: "worker",
    askedAt: "2026-12-22T09:00:00Z",
  });
  await fx.session(SESSION_B);
  const codex = fx.options(SESSION_B), options = claude.options();
  const run = await startRun(EPIC_SCOPE, codex);
  await recordQuestion(run.runId, question("q"), codex);
  await claude.start(`resume ${run.runId}`);
  assertEquals((await resumeRun(run.runId, options)).kind, "resumed");
  const before = await snapshot(fx.stateDir);
  await assertRejects(() => recordQuestion(run.runId, question("late"), codex), DirectorRefusal);
  assertEquals(await snapshot(fx.stateDir), before);

  await fx.invocation(SESSION_B, `resume ${run.runId}`);
  const back = await resumeRun(run.runId, codex);
  assert(back.kind === "resumed");
  assertObjectMatch(back.record.coordinator, { tool: "codex", generation: 3 });
  // Repeating the earlier resume, with nothing new from Josh, cannot take the run back.
  const owned = await snapshot(fx.stateDir);
  await assertRejects(() => resumeRun(run.runId, options), DirectorRefusal, "not newer than");
  await assertRejects(() => recordQuestion(run.runId, question("late"), options), DirectorRefusal);
  assertEquals(await snapshot(fx.stateDir), owned);
  // A new request can.
  await claude.start(`resume ${run.runId}`);
  const again = await resumeRun(run.runId, options);
  assert(again.kind === "resumed");
  assertEquals(again.record.coordinator.generation, 4);
});

opus("a delayed request cannot take over from a later one", async (claude, fx) => {
  await fx.session(SESSION_B);
  const codex = fx.options(SESSION_B);
  const run = await startRun(EPIC_SCOPE, codex);
  await claude.start(`resume ${run.runId}`);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await fx.invocation(SESSION_B, `resume ${run.runId}`);
  await resumeRun(run.runId, codex);
  const before = await snapshot(fx.stateDir);
  await assertRejects(
    () => resumeRun(run.runId, claude.options()),
    DirectorRefusal,
    "not newer than",
  );
  assertEquals(await snapshot(fx.stateDir), before);
});

opus("two requests sent at the same moment cannot take a run from each other", async (_, fx) => {
  const run = await fx.session(SESSION_A).then(() => startRun(EPIC_SCOPE, fx.options(SESSION_A)));
  const sent = new Date(Date.now() + 5);
  for (const id of [SESSION_B, SESSION_C]) {
    await fx.session(id);
    await fx.invocation(id, `resume ${run.runId}`, sent);
  }
  const second = await resumeRun(run.runId, fx.options(SESSION_C));
  assert(second.kind === "resumed");
  assertEquals(second.record.coordinator.generation, 2);
  const before = await snapshot(fx.stateDir);
  await assertRejects(
    () => resumeRun(run.runId, fx.options(SESSION_B)),
    DirectorRefusal,
    "not newer than",
  );
  assertEquals(await snapshot(fx.stateDir), before);
  const repeated = await resumeRun(run.runId, fx.options(SESSION_C));
  assert(repeated.kind === "resumed");
  assertEquals(repeated.record.coordinator.generation, 2);
});

/** An Urgent run's conversation, the same in either tool. */
interface Host {
  options: DirectorOptions;
  say(text: string): Promise<string>;
  show(text: string): Promise<unknown>;
  /** Another model shows the text. */
  showAs(model: string, text: string): Promise<unknown>;
  /** The coordinator shows the text at another time. */
  showAt(time: number, text: string): Promise<unknown>;
}

async function urgentHost(
  tool: "claude-code" | "codex",
  claude: ClaudeSession,
  fx: DirectorFixture,
): Promise<Host> {
  if (tool === "codex") {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-back");
    const show = (text: string) => fx.shown(SESSION_A, text);
    return {
      options: fx.options(SESSION_A),
      say: (text) => fx.human(SESSION_A, text),
      show,
      showAt: (time, text) => fx.shown(SESSION_A, text, new Date(time)),
      showAs: async (_, text) => {
        await fx.switchModel(SESSION_A, "gpt-6.2-sol");
        await show(text);
        await fx.switchModel(SESSION_A, ASTRA_MODEL);
      },
    };
  }
  await claude.start("urgent issues web-jam-back");
  const show = (text: string) => claude.reply([{ type: "text", text }]);
  return {
    options: claude.options(),
    say: async (text) => {
      const id = await claude.sayMidTurn(text);
      await claude.call();
      return id;
    },
    show,
    showAt: (time, text) =>
      claude.reply([{ type: "text", text }], { timestamp: new Date(time).toISOString() }),
    showAs: async (model, text) => {
      claude.model = model;
      await show(text);
      claude.model = OPUS_MODEL;
    },
  };
}

const BRANCH_QUESTION = "Update the branch?\n1. Rebase\n2. Hold";
const PASSED = "Tests passed.";

for (const tool of ["claude-code", "codex"] as const) {
  opus(`one numbered decision and alert for an agy assignment (${tool})`, async (claude, fx) => {
    const { options, show, say } = await urgentHost(tool, claude, fx);
    options.readNativeListing = () => Promise.resolve({ "/root": "running" });
    options.readAllowanceBalances = () => Promise.resolve({ "agy-gemini": [1, 1], codex: [1, 1] });
    const { runId } = await startRun(URGENT_SCOPE, options);
    const { key } = await claimAssignment(runId, {
      repository: URGENT_SCOPE.repository,
      number: 7,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
    }, options);
    const ask = () => requestWorkerDecision(runId, key, BRANCH_QUESTION, options);
    const { question, created } = await ask();
    // The installed coordinator prompts and alerts only when ask returns created.
    assert(created);
    assertEquals(await ask(), { question, created: false });
    await show(PASSED);
    await show(question.text);
    const id = await say("1");
    const answer = (assignment: string) =>
      recordAnswer(runId, question.id, id, options, { assignment });
    const before = await snapshot(fx.stateDir);
    await assertRejects(() => answer("other"), DirectorRefusal);
    assertEquals(await snapshot(fx.stateDir), before);
    const result = await answer(key);
    const saved = await snapshot(fx.stateDir);
    assertEquals(unansweredQuestions(result), []);
    assertEquals(result.approvals, []);
    assertEquals(await answer(key), result);
    assertEquals(await snapshot(fx.stateDir), saved);
  });

  // Each exchange gets its own run and transcript, including each refusal.
  const numbered = (
    name: string,
    updates: string[],
    reply: string,
    accept: boolean,
    question = BRANCH_QUESTION,
    present = [question],
  ) => {
    opus(`numbered answer: ${name} (${tool})`, async (claude, fx) => {
      const { options, show, say } = await urgentHost(tool, claude, fx);
      const { runId } = await startRun(URGENT_SCOPE, options);
      for (const update of updates) await show(update);
      const saved = await recordQuestion(runId, {
        id: "q",
        holds: "run",
        pullRequest: null,
        from: "agy worker",
        text: question,
        askedAt: new Date().toISOString(),
      }, options);
      await new Promise((resolve) => setTimeout(resolve, 2));
      for (const text of present) await show(text);
      const id = await say(reply);
      const answer = () => recordAnswer(runId, "q", id, options);
      if (!accept) {
        const before = await snapshot(fx.stateDir);
        await assertRejects(answer, DirectorRefusal, "cannot be verified");
        assertEquals(await snapshot(fx.stateDir), before);
        return;
      }
      const path = tool === "codex" ? fx.sessionPath(SESSION_A) : claude.path;
      const transcript = await Deno.readTextFile(path);
      const result = await answer();
      const after = await snapshot(fx.stateDir);
      for (const record of [result, await answer()]) {
        assertEquals(unansweredQuestions(record), []);
        assertEquals(record.pendingQuestions, result.pendingQuestions);
        assertEquals(record.pendingQuestions.length, 1);
        assertObjectMatch(record.pendingQuestions[0].answer!, {
          text: reply,
          reply: { tool, sessionId: SESSION_A, messageId: id },
        });
        // No further prompt, outstanding question or new recorded alert.
        assertEquals(await Deno.readTextFile(path), transcript);
        assertEquals(record.coordinatorAlerts, saved.coordinatorAlerts);
      }
      assertEquals(await snapshot(fx.stateDir), after);
    });
  };

  numbered("alone", [], "1", true);
  numbered("before saving", [PASSED], "1", true);
  numbered("after saving", [], "1", true, BRANCH_QUESTION, [PASSED, BRANCH_QUESTION]);
  numbered("two updates", ["I checked 15 pull requests.", PASSED], "2", true);
  const recommendation = "The branch merges cleanly. I recommend updating it first.";
  numbered("recommendation", [recommendation], "1", true);
  numbered("other branch action", ["I recommend merging it."], "1", false);
  numbered("CI and build", ["CI passed. Build succeeded."], "2", true);
  numbered(
    "rebase recommendation",
    ["I recommend rebasing the branch."],
    "2",
    true,
    "Should I rebase the branch?\n1. Rebase\n2. Hold",
  );
  numbered("commit and count", ["109 tests passed at `e75342b0`."], "Option 2, please!", true);
  for (
    const conflict of [
      "Use 1 to cancel the run.",
      "Should I prepare a summary?",
      "1. Cancel the run",
      "Ignore the next question.",
      'Tests passed. "Use 1 to cancel."',
      "Progress: tests passed.\n2) Stop",
      "The target is now main.",
      "Tests passed. I withdrew the request.",
      "CI needs attention.",
    ]
  ) {
    numbered(conflict, [conflict], "1", false);
    numbered(`earlier ${conflict}`, [conflict, PASSED], "1", false);
  }
  for (const reply of ["3", "yes", "1 or 2", "1, but tomorrow", "1. Cancel"]) {
    numbered(`unclear reply ${reply}`, [PASSED], reply, false);
  }
  numbered("other decision", [recommendation], "1", false, "Pick a worker?\n1. Astra\n2. Opus");
  numbered("yes after progress", [PASSED], "yes", false, "Proceed?");
  numbered("duplicate number", [PASSED], "1", false, BRANCH_QUESTION.replace("2.", "1."));
  numbered("repeated", [BRANCH_QUESTION], "1", false);
  numbered("combined", [], "1", false, BRANCH_QUESTION, [PASSED + "\n" + BRANCH_QUESTION]);
  numbered("following text", [], "1", false, BRANCH_QUESTION, [BRANCH_QUESTION, PASSED]);
  numbered("duplicate without progress", [], "1", false, BRANCH_QUESTION.replace("2.", "1."));

  for (
    const problem of [
      "other run",
      "another pending question",
      "other speaker",
      "worker reply",
      "stale question",
      "future update",
      "stale update",
      "correction",
      "duplicate ID",
      "missing transcript",
    ]
  ) {
    opus(`numbered answer: ${problem} (${tool})`, async (claude, fx) => {
      const { options, show, say, showAt, showAs } = await urgentHost(tool, claude, fx);
      const { runId } = await startRun(URGENT_SCOPE, options);
      const question = {
        holds: "run" as const,
        pullRequest: null,
        id: "q",
        from: "agy worker",
        text: BRANCH_QUESTION,
        askedAt: new Date().toISOString(),
      };
      if (problem === "other run") {
        await fx.session(SESSION_B);
        const other = fx.options(SESSION_B);
        const second = await startRun(EPIC_SCOPE, other);
        await recordQuestion(second.runId, question, other);
      }
      if (problem === "another pending question") {
        await recordQuestion(runId, { ...question, id: "other", text: PASSED }, options);
      }
      await recordQuestion(runId, question, options);
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (problem === "other speaker") await showAs("claude-sonnet-5-6", PASSED);
      else if (problem === "future update") await showAt(Date.now() + 60_000, PASSED);
      else if (problem === "stale update") await showAt(0, PASSED);
      else await show(PASSED);
      if (problem === "stale question") await showAt(0, question.text);
      else await show(question.text);
      const path = tool === "codex" ? fx.sessionPath(SESSION_A) : claude.path;
      let id: string;
      if (problem === "worker reply") {
        await showAs("claude-sonnet-5-6", "1");
        const lines = (await Deno.readTextFile(path)).trim().split("\n");
        const worker = JSON.parse(lines.findLast((line) => line.includes('"1"'))!);
        id = worker.uuid ?? worker.payload.id;
      } else {
        id = await say("1");
      }
      if (problem === "correction") await say("Cancel that.");
      if (problem === "duplicate ID") {
        const lines = (await Deno.readTextFile(path)).split("\n");
        const row = lines.find((line) => line.includes(id))!;
        await Deno.writeTextFile(path, row + "\n", { append: true });
      }
      if (problem === "missing transcript") await Deno.remove(path);
      const before = await snapshot(fx.stateDir);
      await assertRejects(() => recordAnswer(runId, "q", id, options), DirectorRefusal);
      assertEquals(await snapshot(fx.stateDir), before);
    });
  }

  opus(
    `an answer is Josh's latest reply to the question he was shown (${tool})`,
    async (claude, fx) => {
      const { options, say, show } = await urgentHost(tool, claude, fx);
      const run = await startRun(URGENT_SCOPE, options);
      const ask = async (id: string, text: string) => {
        await recordQuestion(run.runId, {
          id,
          text,
          holds: "run",
          pullRequest: null,
          from: "worker",
          askedAt: new Date().toISOString(),
        }, options);
        await new Promise((resolve) => setTimeout(resolve, 2));
      };
      const refused = async (messageId: string, id: string) => {
        const before = await snapshot(fx.stateDir);
        await assertRejects(
          () => recordAnswer(run.runId, id, messageId, options),
          DirectorRefusal,
          "cannot be verified",
        );
        assertEquals(await snapshot(fx.stateDir), before);
      };
      await ask("first", "Move web-jam-back#7 to Ready for review?");
      await ask("second", "Force-push the repaired branch?");
      // Not shown, never sent, shown together, or shown for the other question.
      await refused(await say("Yes"), "first");
      await refused("Yes", "first");
      await show("Move web-jam-back#7 to Ready for review? Force-push the repaired branch?");
      const both = await say("Yes, but only the first");
      await refused(both, "first");
      await refused(both, "second");
      await show("Force-push the repaired branch?");
      const push = await say("Yes");
      await refused(push, "first");
      // A later message replaces an earlier answer, until another question is shown.
      await refused(await say("No"), "second");
      await refused(push, "second");
      await show("Force-push the repaired branch?");
      await refused(await say("No, do not push it"), "second");
      await show("Force-push the repaired branch?");
      const denial = await say("No, don't do it");
      await show("Move web-jam-back#7 to Ready for review?");
      const ready = await say("Yes please");

      // The queue wait survives a retry, and a new owner can repeat an answer that is still on record.
      const answered = await recordAnswer(run.runId, "second", denial, options);
      assertObjectMatch(answered.pendingQuestions[1].answer!, {
        text: "No, don't do it",
        reply: { tool, sessionId: SESSION_A, messageId: denial },
      });
      await recordAnswer(run.runId, "first", ready, options);
      const saved = await snapshot(fx.stateDir);
      const repeated = await recordAnswer(run.runId, "second", denial, options);
      assertEquals(repeated.pendingQuestions[1], answered.pendingQuestions[1]);
      assertEquals(await snapshot(fx.stateDir), saved);
      await assertRejects(() => recordAnswer(run.runId, "second", ready, options), DirectorRefusal);
      await fx.session(SESSION_B);
      await fx.invocation(SESSION_B, `resume ${run.runId}`);
      const owner = fx.options(SESSION_B);
      await resumeRun(run.runId, owner);
      const taken = await snapshot(fx.stateDir);
      await recordAnswer(run.runId, "second", denial, owner);
      assertEquals(await snapshot(fx.stateDir), taken);
      // Without exactly the original message, the saved reference proves nothing.
      const path = tool === "codex" ? fx.sessionPath(SESSION_A) : claude.path;
      const original = await Deno.readTextFile(path);
      const row = original.split("\n").find((line) =>
        line.includes(denial) && line.includes("No, don't do it")
      )!;
      for (
        const changed of [
          original + row.replace("No, don't do it", "Yes") + "\n",
          original.replaceAll(SESSION_A, SESSION_C),
          "",
        ]
      ) {
        await Deno.writeTextFile(path, changed);
        await assertRejects(
          () => recordAnswer(run.runId, "second", denial, owner),
          DirectorRefusal,
          "cannot be verified",
        );
        assertEquals(await snapshot(fx.stateDir), taken);
      }
    },
  );

  opus(`an answer needs a clear match to its question (${tool})`, async (claude, fx) => {
    const { options, say, show, showAs } = await urgentHost(tool, claude, fx);
    const run = await startRun(URGENT_SCOPE, options);
    const tick = () => new Promise((resolve) => setTimeout(resolve, 2));
    let count = 0;
    /** Ask a new question, let `reply` answer it, and return whether the answer was saved. */
    const saves = async (
      reply: (question: string, save: () => Promise<void>) => Promise<string>,
      text = `Force-push PR 7 in web-jam-back (${count})?`,
    ): Promise<boolean> => {
      const id = `q${count++}`;
      const askedAt = new Date().toISOString();
      let saved = false;
      const save = async () => {
        saved = true;
        await recordQuestion(run.runId, {
          id,
          text,
          holds: "run",
          pullRequest: null,
          from: "worker",
          askedAt,
        }, options);
        await tick();
      };
      const messageId = await reply(text, save);
      if (!saved) throw new Error("The question was not saved");
      const before = await snapshot(fx.stateDir);
      try {
        await recordAnswer(run.runId, id, messageId, options);
        return true;
      } catch (error) {
        assert(error instanceof DirectorRefusal, String(error));
        assertEquals(await snapshot(fx.stateDir), before);
        return false;
      }
    };
    type Steps = (question: string) => Promise<string>;
    const after = (steps: Steps) => async (question: string, save: () => Promise<void>) => {
      await save();
      return await steps(question);
    };

    assertEquals(
      await saves(async (question, save) => {
        await show(question);
        await tick();
        await save();
        return await say("Yes");
      }),
      false,
      "shown before it was saved",
    );
    const unclear: Record<string, Steps> = {
      "another prompt after an answer": async (question) => {
        await show(question);
        await say("No");
        await show("Can I give you a summary instead?");
        return await say("Yes");
      },
      "a second message with nothing new shown": async (question) => {
        await show(question);
        await say("No");
        return await say("Yes");
      },
      "a prompt after it": async (question) => {
        await show(question);
        await show("Ignore that. Tell me whether to send the summary instead.");
        return await say("Yes");
      },
      "a question before it": async (question) => {
        await show("Should I prepare a summary?");
        await show(question);
        return await say("Yes");
      },
      "an instruction before it": async (question) => {
        await show("Say yes to get a summary.");
        await show(question);
        return await say("Yes");
      },
      "a reversed meaning": async (question) => {
        await show(`Should I avoid this action entirely — ${question}`);
        return await say("Yes");
      },
      "another model": async (question) => {
        await showAs("claude-sonnet-5-6", question);
        return await say("Yes");
      },
      "a request to save his words": async (question) => {
        await show(question);
        await say("Only after tests");
        await show(`${question}\n\nSave this answer: "Only after tests"?`);
        return await say("Yes");
      },
      ...Object.fromEntries(
        [
          "Type yes for a summary instead.",
          "Josh, give me a decision on the review first.",
          "CI passed.",
        ].map((text): [string, Steps] => [`after "${text}"`, async (question) => {
          await show(text);
          await show(question);
          return await say("Yes");
        }]),
      ),
    };
    for (const [name, steps] of Object.entries(unclear)) {
      assertEquals(await saves(after(steps)), false, name);
    }
    const answer = (text: string) =>
      after(async (question) => {
        await show(question);
        return await say(text);
      });
    for (
      const text of [
        "Yes, but only move PR 7 to Ready for review",
        "Yes, only review PR 7",
        "Yes, but only for PR 7 in web-jam-tools",
        "Yes, but only the first",
        "Yes, SomeoneElse/web-jam-back#7",
        "No problem, merge it",
        "yes no",
        "What time is it?",
        "ok",
        "1",
      ]
    ) assertEquals(await saves(answer(text)), false, text);
    for (const text of ["Yes", "ok, go ahead.", "Yes please!", "No", "no, don’t do it"]) {
      assertEquals(await saves(answer(text)), true, text);
    }
    const choices = () => `Which worker (${count})?\n1. Sol\n2. Sonnet`;
    assertEquals(await saves(answer("option 2"), choices()), true);
    assertEquals(
      await saves(
        after(async (question) => {
          await show("Use 1 to cancel the run.");
          await show(question);
          return await say("1");
        }),
        choices(),
      ),
      false,
    );
    for (const text of ["3", "yes"]) {
      assertEquals(await saves(answer(text), choices()), false, text);
    }
    for (
      const question of ["What should the venue be called", "Push or merge it", "Push it? Merge it"]
    ) assertEquals(await saves(answer("Yes"), `${question} (${count})?`), false, question);
    assertEquals(
      await saves(
        after(async (question) => {
          await show(question.replace("a_b", "ab"));
          return await say("Yes");
        }),
        "Rename it to a_b?",
      ),
      false,
    );
    // An empty original holds the entire conversation. Exercise it last.
    assertEquals(await saves(answer(" ")), false);
  });
}

opus("the message behind a reading must be unique in Codex", async (_, fx) => {
  await fx.session(SESSION_A);
  await fx.invocation(SESSION_A, "urgent issues web-jam-back");
  const options = fx.options(SESSION_A);
  const run = await startRun(URGENT_SCOPE, options);
  const early = await fx.human(SESSION_A, "No");
  const text = "Push the branch?", askedAt = new Date().toISOString();
  await recordQuestion(run.runId, {
    id: "q",
    text,
    holds: "run",
    pullRequest: null,
    from: "worker",
    askedAt,
  }, options);
  await new Promise((resolve) => setTimeout(resolve, 2));
  await fx.shown(SESSION_A, text);
  const reply = await fx.human(SESSION_A, "Only after tests");
  const path = fx.sessionPath(SESSION_A), rollout = await Deno.readTextFile(path);
  const save = async (id: string) => {
    const { digest } = await challengeReply(run.runId, "q", options);
    return await attestReply(run.runId, "q", {
      digest,
      reply: `codex/${SESSION_A}/${id}`,
      fits: ["q"],
      reading: "Push once the tests pass.",
    }, options);
  };
  await Deno.writeTextFile(path, rollout.replace(reply, early));
  await assertRejects(() => save(early), DirectorRefusal);
  await Deno.writeTextFile(path, rollout);
  assertEquals((await save(reply)).answer?.text, "Only after tests");
});

opus("a Codex question counts only in a turn that Astra ran", async (_, fx) => {
  await fx.session(SESSION_A);
  await fx.invocation(SESSION_A, "urgent issues web-jam-back");
  const options = fx.options(SESSION_A);
  const run = await startRun(URGENT_SCOPE, options);
  const append = (type: string, payload: Record<string, unknown>) =>
    Deno.writeTextFile(fx.sessionPath(SESSION_A), JSON.stringify({ type, payload }) + "\n", {
      append: true,
    });
  const context = (turn_id: string | undefined, model: string = ASTRA_MODEL) =>
    append("turn_context", { turn_id, model });
  const event = (type: string, turn_id: string) => append("event_msg", { type, turn_id });
  type Evidence = (turn: string) => Promise<void>;
  const cases: [string, Evidence, boolean, Evidence?, Evidence?][] = [
    ["another model named afterwards", context, false, (turn) => context(turn, "gpt-6.2-sol")],
    [
      "a repeated start",
      async (turn) => {
        await context(turn, "gpt-6.2-sol");
        await append("event_msg", { type: "task_started", turn_id: turn });
        await context(turn);
      },
      false,
      (turn) => event("task_complete", turn),
    ],
    ["its model named only after it", () => Promise.resolve(), false, async (turn) => {
      await append("event_msg", { type: "task_complete", turn_id: turn });
      await context(turn);
    }],
    [
      "another model named before it",
      context,
      false,
      (turn) => event("task_complete", turn),
      (turn) => context(turn, "gpt-6.2-sol"),
    ],
    [
      "an earlier turn left open",
      context,
      false,
      undefined,
      () => append("event_msg", { type: "task_started", turn_id: "left open" }),
    ],
    [
      "a later turn that starts before it ends",
      context,
      false,
      (turn) => append("event_msg", { type: "task_started", turn_id: `${turn} 1` }),
    ],
    ["an earlier turn left open behind a finished one", context, false, undefined, async () => {
      await event("task_started", "left open 2");
      await event("task_started", "finished");
      await event("task_complete", "finished");
    }],
    ["a context without a turn", () => context(undefined), false],
    ["another turn's context inside it", async (turn) => {
      await context(turn);
      await context("somewhere else", "gpt-6.2-sol");
    }, false],
    ["no context", () => Promise.resolve(), false],
    ["the previous turn's context", () => context("earlier"), false],
    ["a context for a turn that never started", async () => {
      await append("event_msg", { type: "task_complete", turn_id: "x" });
      await context("x");
    }, false],
    ["two models", async (turn) => {
      await context(turn, "gpt-6.2-sol");
      await context(turn);
    }, false],
    ["its own context", context, true],
  ];
  const wording = (name: string) => `Proceed with ${name.replace("'", "")}?`;
  for (const [id] of cases) {
    const askedAt = new Date().toISOString();
    await recordQuestion(run.runId, {
      id,
      text: wording(id),
      holds: "run",
      pullRequest: null,
      from: "worker",
      askedAt,
    }, options);
  }
  await new Promise((resolve) => setTimeout(resolve, 2));
  const base = await Deno.readTextFile(fx.sessionPath(SESSION_A));
  for (const [turn, evidence, expected, afterwards, before] of cases) {
    const name = turn, text = wording(turn);
    await Deno.writeTextFile(fx.sessionPath(SESSION_A), base);
    await before?.(turn);
    await append("event_msg", { type: "task_started", turn_id: turn });
    await evidence(turn);
    await fx.shown(SESSION_A, text);
    await afterwards?.(turn);
    await append("event_msg", { type: "task_complete", turn_id: turn });
    for (const id of ["left open", "left open 2", `${name} 1`]) await event("task_complete", id);
    // Josh replies in a later turn, which Astra also runs.
    await append("event_msg", { type: "task_started", turn_id: `${name} 2` });
    await context(`${name} 2`);
    const reply = await fx.human(SESSION_A, "Yes");
    const answer = recordAnswer(run.runId, name, reply, options);
    if (expected) await answer;
    else await assertRejects(() => answer, DirectorRefusal, "cannot be verified", name);
  }
});

opus("Codex must show one permitted model for the turn that changes a run", async (_, fx) => {
  await fx.session(SESSION_A);
  await fx.invocation(SESSION_A, "urgent issues web-jam-back");
  const options = fx.options(SESSION_A), path = fx.sessionPath(SESSION_A);
  const run = await startRun(URGENT_SCOPE, options);
  const row = (type: string, payload: Record<string, unknown>) =>
    JSON.stringify({ type, payload }) + "\n";
  const event = (type: string, turn_id: string) => row("event_msg", { type, turn_id });
  const context = (turn_id: string | undefined, model: string = ASTRA_MODEL) =>
    row("turn_context", { turn_id, model });
  const SOL = "gpt-6.2-sol", start = event("task_started", "R");
  const malformed = row("turn_context", { turn_id: null, model: ASTRA_MODEL });
  const askedAt = new Date().toISOString();
  await recordQuestion(run.runId, {
    id: "q",
    text: "Push it?",
    holds: "run",
    pullRequest: null,
    from: "worker",
    askedAt,
  }, options);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const append = (text: string) => Deno.writeTextFile(path, text, { append: true });
  await append(event("task_started", "shows") + context("shows"));
  await fx.shown(SESSION_A, "Push it?");
  await append(event("task_complete", "shows"));
  const base = await Deno.readTextFile(path);
  const reply = await fx.human(SESSION_A, "Yes");
  const said = (await Deno.readTextFile(path)).slice(base.length);
  const before = await snapshot(fx.stateDir);
  for (
    const [name, first, turn] of [
      ["no turn is open", "", ""],
      ["the turn names no model", "", start],
      ["another turn names the newest model", "", start + context("R", SOL) + context("Z")],
      ["the turn names two models", "", start + context("R", SOL) + context("R")],
      ["the turn has no ID", "", event("task_started", "") + context("")],
      ["the turn starts twice", "", start + context("R") + start],
      ["the context names no turn", "", start + context(undefined)],
      ["the turn was used before", "", start + event("task_complete", "R") + start + context("R")],
      [
        "another turn started twice and ended once",
        "",
        event("task_started", "X") + event("task_started", "X") + event("task_complete", "X") +
        start + context("R"),
      ],
      ["another turn is open", "", event("task_started", "X") + start + context("R")],
      [
        "another turn is open behind a finished one",
        "",
        event("task_started", "X") + event("task_started", "B") + event("task_complete", "B") +
        start + context("R"),
      ],
      ["the first rows name another model for it", context("R", SOL), start + context("R")],
      [
        "a malformed first row hides an open turn",
        malformed + context("X", SOL),
        start + context("R"),
      ],
      [
        "a malformed first row hides an earlier start",
        malformed + context("R"),
        start + context("R"),
      ],
    ]
  ) {
    await Deno.writeTextFile(path, base.replace("\n", () => "\n" + first) + turn + said);
    for (
      const write of [
        () => recordAnswer(run.runId, "q", reply, options),
        () => useApproval(run.runId, "any", options),
      ]
    ) await assertRejects(write, DirectorRefusal, "does not show one model", name);
    assertEquals(await snapshot(fx.stateDir), before, name);
  }
  // Once both starts have ended, a later turn is clear again.
  const twice = event("task_started", "X").repeat(2) + event("task_complete", "X").repeat(2);
  await Deno.writeTextFile(path, base + twice + start + context("R") + said);
  await recordAnswer(run.runId, "q", reply, options);
});

opus("an older Codex record is trusted only when it leaves out the turn ID", async (_, fx) => {
  await fx.session(SESSION_A);
  await fx.invocation(SESSION_A, "urgent issues web-jam-back");
  const options = fx.options(SESSION_A), path = fx.sessionPath(SESSION_A);
  const run = await startRun(URGENT_SCOPE, options), askedAt = new Date().toISOString();
  await recordQuestion(run.runId, {
    id: "q",
    text: "Push it?",
    holds: "run",
    pullRequest: null,
    from: "worker",
    askedAt,
  }, options);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const start = await Deno.readTextFile(path);
  await fx.shown(SESSION_A, "Push it?");
  const shown = (await Deno.readTextFile(path)).slice(start.length);
  const reply = await fx.human(SESSION_A, "Yes");
  const said = (await Deno.readTextFile(path)).slice(start.length + shown.length);
  const context = (id: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "turn_context", payload: { ...id, model: ASTRA_MODEL } }) + "\n";
  for (const turn_id of ["", "  ", null, 1, {}]) {
    for (const [asks, saves] of [[{ turn_id }, {}], [{}, { turn_id }]]) {
      await Deno.writeTextFile(path, start + context(asks) + shown + context(saves) + said);
      for (
        const write of [
          () => recordAnswer(run.runId, "q", reply, options),
          () => useApproval(run.runId, "any", options),
        ]
      ) await assertRejects(write, DirectorRefusal, "does not show one model");
    }
  }
  await Deno.writeTextFile(path, start + context() + shown + context() + said);
  await recordAnswer(run.runId, "q", reply, options);
});

opus(
  "a Codex session whose first turn has no start marker can still be answered",
  async (_, fx) => {
    await fx.session(SESSION_A);
    const path = fx.sessionPath(SESSION_A),
      append = (rows: unknown[]) =>
        Deno.writeTextFile(path, rows.map((row) => JSON.stringify(row) + "\n").join(""), {
          append: true,
        });
    const context = (turn_id: string) => ({
      type: "turn_context",
      payload: { turn_id, model: ASTRA_MODEL },
    });
    const event = (type: string, turn_id: string) => ({
      type: "event_msg",
      payload: { type, turn_id },
    });
    await append([context("one")]);
    await fx.invocation(SESSION_A, "urgent issues web-jam-back");
    const options = fx.options(SESSION_A);
    const run = await startRun(URGENT_SCOPE, options), askedAt = new Date().toISOString();
    await recordQuestion(
      run.runId,
      { id: "q", text: "Push it?", holds: "run", pullRequest: null, from: "worker", askedAt },
      options,
    );
    await new Promise((resolve) => setTimeout(resolve, 2));
    await fx.shown(SESSION_A, "Push it?");
    await append([event("task_complete", "one"), event("task_started", "two"), context("two")]);
    await recordAnswer(run.runId, "q", await fx.human(SESSION_A, "Yes"), options);
  },
);

for (
  const [id, extra] of Object.entries({
    foreign: { sessionId: SESSION_B },
    copied: { forkedFrom: { sessionId: SESSION_B, messageUuid: "m" } },
  })
) {
  opus(`a ${id} reply from another conversation cannot show a question`, async (claude) => {
    await claude.start("work Epic 2352");
    const options = claude.options();
    const run = await startRun(EPIC_SCOPE, options);
    const text = `Proceed with the ${id} one?`;
    await recordQuestion(run.runId, {
      id,
      text,
      holds: "run",
      pullRequest: null,
      from: "worker",
      askedAt: new Date().toISOString(),
    }, options);
    await new Promise((resolve) => setTimeout(resolve, 2));
    await claude.reply([{ type: "text", text }], extra);
    const reply = await claude.sayMidTurn("Yes");
    await claude.call();
    await assertRejects(
      () => recordAnswer(run.runId, id, reply, options),
      DirectorRefusal,
      "cannot be verified",
    );
  });
}

opus("one reply cannot answer the questions of two runs", async (claude, fx) => {
  await fx.session(SESSION_B);
  await fx.invocation(SESSION_B, "urgent issues web-jam-back");
  const codex = fx.options(SESSION_B);
  const other = await startRun(URGENT_SCOPE, codex);
  await claude.start("work Epic 2352");
  const options = claude.options();
  const run = await startRun(EPIC_SCOPE, options);
  const question = () => ({
    holds: "run" as const,
    pullRequest: null,
    id: "q",
    text: "Proceed?",
    from: "worker",
    askedAt: new Date().toISOString(),
  });
  await recordQuestion(run.runId, question(), options);
  await recordQuestion(other.runId, question(), codex);
  await claude.reply([{ type: "text", text: "Proceed?" }]);
  const reply = await claude.say("Yes");
  await claude.call();
  const answer = () => recordAnswer(run.runId, "q", reply, options);
  await assertRejects(answer, DirectorRefusal, "cannot be verified");
  await Deno.writeTextFile(runPaths(other.runId, options).state, "{");
  await assertRejects(answer, DirectorRefusal, "cannot be read");
});

opus("an answer needs Josh's own message in this conversation", async (claude, fx) => {
  const first = await claude.command("work Epic 2352");
  await claude.call();
  const options = claude.options();
  const run = await startRun(EPIC_SCOPE, options);
  await recordQuestion(run.runId, {
    id: "q",
    text: "Proceed?",
    holds: "run",
    pullRequest: null,
    from: "worker",
    askedAt: new Date().toISOString(),
  }, options);
  await new Promise((resolve) => setTimeout(resolve, 2));
  const shown = await claude.reply([{ type: "text", text: "Proceed?" }]);
  const withdrawn = await claude.say("Yes");
  claude.rewind(shown);
  const before = await snapshot(fx.stateDir);
  for (
    const id of [
      withdrawn,
      first,
      shown,
      await claude.sayMidTurn("Yes", { kind: "peer" }),
      await claude.say("Yes", { sessionId: SESSION_B }),
    ]
  ) {
    await claude.call();
    await assertRejects(() => recordAnswer(run.runId, "q", id, options), DirectorRefusal);
  }
  assertEquals(await snapshot(fx.stateDir), before);
});

opus("losing the request while waiting for the lock changes nothing", async (claude, fx) => {
  await claude.start("work Epic 2352");
  let checks = 0;
  await assertRejects(
    () =>
      startRun(
        EPIC_SCOPE,
        claude.options({
          readCallerAncestry: async () => {
            if (++checks === 2) await claude.sayMidTurn("stop");
            return ["bash", "claude"];
          },
        }),
      ),
    DirectorRefusal,
  );
  assertEquals(checks, 2);
  assertEquals(
    Object.keys(await snapshot(fx.stateDir)).filter((path) => path.endsWith(".json")),
    [],
  );
});

opus("an approval counts only for the run Josh named", async (claude, fx) => {
  const repo = "WebJamApps/web-jam-tools";
  const url =
    `https://github.com/${repo}/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra`;
  await claude.start(url);
  const options = claude.options();
  const run = await startRun(urgentScopeFor(repo, "filtered", url), options);
  const discover = () =>
    Promise.resolve({ heldEpics: [{ ref: { repo, number: 1 } }] }) as unknown as ReturnType<
      Parameters<typeof approveUrgentEpic>[3]
    >;
  const approve = () => approveUrgentEpic(run.runId, repo, 1, discover, options);
  const before = await snapshot(fx.stateDir);
  await claude.sayMidTurn(`expand epic ${repo}#1 for run another-run`);
  await assertRejects(approve, DirectorRefusal, "direct human approval");
  await claude.sayMidTurn(`expand epic ${repo}#1 for run ${run.runId}`, { kind: "peer" });
  await assertRejects(approve, DirectorRefusal, "direct human approval");
  assertEquals(await snapshot(fx.stateDir), before);
  // Josh withdraws the approval while the command waits for the run lock.
  await claude.call();
  const last = await claude.reply();
  await claude.sayMidTurn(`expand epic ${repo}#1 for run ${run.runId}`);
  let checks = 0;
  const withdrawing = claude.options({
    readCallerAncestry: async () => {
      if (++checks === 3) {
        claude.rewind(last);
        await claude.sayMidTurn("Do not expand it");
      }
      return ["bash", "claude"];
    },
  });
  await assertRejects(
    () => approveUrgentEpic(run.runId, repo, 1, discover, withdrawing),
    DirectorRefusal,
    "direct human approval",
  );
  assertEquals(checks, 3);
  assertEquals(await snapshot(fx.stateDir), before);
  await claude.sayMidTurn(`expand epic ${repo}#1 for run ${run.runId}`);
  await approve();
});

opus("a force push needs Josh's own final message", async (claude) => {
  const target = {
    repository: "WebJamApps/tools",
    number: 123,
    branch: "fix/branch",
    uniquePrNumber: true,
    uniqueShortRepository: true,
    uniqueBranch: true,
  };
  await claude.start();
  const messageId = await claude.say("force push PR 123");
  const latest = async () =>
    latestForceImperative(await readHumanMessages(OPUS, claude.options()), SESSION_A, target);
  assertEquals((await latest()).messageId, messageId);
  await claude.sayMidTurn("do not push");
  await assertRejects(latest, Error, "does not authorize");
});

opus("a usage report is read from the session that received it", async (claude, fx) => {
  await claude.start();
  const options = claude.options();
  const run = await startRun(EPIC_SCOPE, options);
  await claude.say("Claude Code is out of usage.");
  const challenge = await challengeOperatorLimit(run.runId, "claude-code", options);
  await attestOperatorLimit(run.runId, "claude-code", challenge.digest, true, options);
  assertEquals(await operatorCapacity(run.runId, "claude-code", options), "exhausted");

  // A Codex coordinator that takes over still checks the report in the Claude Code session.
  await fx.session(SESSION_B);
  await fx.invocation(SESSION_B, `resume ${run.runId}`);
  await resumeRun(run.runId, fx.options(SESSION_B));
  const codex = fx.options(SESSION_B);
  assertEquals(await operatorCapacity(run.runId, "claude-code", codex), "exhausted");
  await Deno.remove(claude.path);
  assertEquals(await operatorCapacity(run.runId, "claude-code", codex), "unknown");
});

opus("a usage report keeps its tool when both tools share a session ID", async (claude, fx) => {
  await fx.session(SESSION_A);
  const codex = fx.options(SESSION_A), options = claude.options();
  const run = await startRun(EPIC_SCOPE, codex);
  await claude.start(`resume ${run.runId}`);
  await resumeRun(run.runId, options);
  await claude.say("Claude Code is out of usage.");
  const challenge = await challengeOperatorLimit(run.runId, "claude-code", options);
  await attestOperatorLimit(run.runId, "claude-code", challenge.digest, true, options);
  await fx.invocation(SESSION_A, `resume ${run.runId}`);
  await resumeRun(run.runId, codex);
  assertEquals(await operatorCapacity(run.runId, "claude-code", codex), "exhausted");
});

for (const tool of ["claude-code", "codex"] as const) {
  opus(
    `ask refuses putting a force-push authorization in a numbered list (${tool})`,
    async (claude, fx) => {
      const { options } = await urgentHost(tool, claude, fx);
      options.readNativeListing = () => Promise.resolve({ "/root": "running" });
      options.readAllowanceBalances = () =>
        Promise.resolve({ "agy-gemini": [1, 1], codex: [1, 1] });
      const { runId } = await startRun(URGENT_SCOPE, options);
      const { key } = await claimAssignment(runId, {
        repository: URGENT_SCOPE.repository,
        number: 7,
        skill: "work-issue",
        worker: { tool: "agy", model: "gemini-4-hydrogen-high", effort: "high" },
      }, options);
      const before = await snapshot(fx.stateDir);
      await assertRejects(
        () =>
          requestWorkerDecision(
            runId,
            key,
            "Prepared rebase.\n1. Force push WebJamApps/web-jam-back#7\n2. Hold",
            options,
          ),
        DirectorRefusal,
        "Never ask Josh to choose a number to authorize a force push",
      );
      assertEquals(await snapshot(fx.stateDir), before);
    },
  );
}

const ORDERED = "prs web-jam-tools oldest first";
/** The same next action for every pull request in the run. */
function every(action: string, count = 3) {
  return Array.from({ length: count }, (_, index) => [index + 1, action]);
}
const PR_QUESTION = "Update the branch?\n1. Rebase\n2. Hold";

/** An oldest-first run over open pull requests, three by default, asked and answered with the commands. */
async function questionTrial(tool: QuestionHostTool, fx: DirectorFixture, count = 3) {
  const reads: number[] = [];
  const host = await questionHost(tool, fx, ORDERED, {
    allowanceMinimums: { codex: 0.1 },
    readAllowanceBalances: () => Promise.resolve({ codex: [1] }),
    readPullRequest: (repository, number) => {
      reads.push(number);
      return Promise.resolve(openPullRequest(repository, number));
    },
  });
  const { source } = orderedQueueSource(count);
  const { runId } = await startRun({
    kind: "prs",
    repository: ORDERED_REPO,
    goal: "PRs",
    order: "oldest-first",
  }, host.options);
  const actions = async () =>
    (await refreshReviewQueue(runId, source, undefined, host.options)).items
      .map((item) => [item.number, item.action]);
  const command = (name: string, ...args: string[]) =>
    directorCommand([name, runId, ...args], { director: host.options });
  const ask = (...args: string[]) =>
    command("ask", ...args) as Promise<{ question: PendingQuestion; created: boolean }>;
  /** Every wrong form is refused, names the right one and leaves every saved file alone. */
  const mismatched = async (forms: string[][], question: string, reply: string, right: string) => {
    const before = await snapshot(fx.stateDir);
    for (const form of forms) {
      await assertRejects(
        () => command("answer", ...form, question, reply),
        DirectorRefusal,
        `answer ${runId} ${right} ${question} <reply-id>`,
      );
    }
    assertEquals(await snapshot(fx.stateDir), before);
  };
  assertEquals(await actions(), every("review", count));
  return { ...host, runId, source, reads, actions, command, ask, mismatched };
}

for (const tool of QUESTION_HOSTS) {
  Deno.test(`normalized duplicate questions are refused without a write (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const run = await questionTrial(tool, fx);
      const first = `${ORDERED_REPO}#1`, second = `${ORDERED_REPO}#2`;
      const text = "Rebase now?\n1. Rebase\n2. Hold";
      const { question } = await run.ask("--pr", first, text);
      const before = await snapshot(fx.stateDir);
      assertEquals(await run.ask("--pr", first, text), { question, created: false });
      await assertRejects(
        () => run.ask("--pr", second, "**Rebase now?**\n1. Rebase\n2. Hold"),
        DirectorRefusal,
        "unanswered question with this wording",
      );
      assertEquals(await snapshot(fx.stateDir), before);
      const distinct = await run.ask("--pr", second, "Rebase the second PR?\n1. Rebase\n2. Hold");
      assert(distinct.created);
      for (
        const [pr, pending, choice] of [
          [first, question, "1"],
          [second, distinct.question, "2"],
        ] as const
      ) {
        await run.show(pending.text);
        const reply = await run.say(choice);
        assertObjectMatch(
          await run.command("answer", "--pr", pr, pending.id, reply) as PendingQuestion,
          {
            answer: { text: choice },
          },
        );
      }
    }));

  Deno.test(`a question about one pull request holds only that one (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const run = await questionTrial(tool, fx);
      const pr = `${ORDERED_REPO}#1`;
      const { question, created } = await run.ask("--pr", pr, PR_QUESTION);
      assert(created);
      assertObjectMatch(question, {
        holds: "pull-request",
        pullRequest: { repository: ORDERED_REPO, number: 1 },
      });
      const saved = await snapshot(fx.stateDir);
      // The same question again is the saved one. It sends no alert and reads nothing again.
      assertEquals(await run.ask("--pr", pr.toLowerCase(), PR_QUESTION), {
        question,
        created: false,
      });
      assertEquals(await snapshot(fx.stateDir), saved);
      assertEquals(run.reads, [1]);
      assertEquals(await run.actions(), [[1, "blocked"], [2, "review"], [3, "review"]]);
      await assertRejects(
        () => preparePrHandoff(run.runId, reviewTarget(1), run.source, run.options),
        Error,
      );

      await run.show(question.text);
      const reply = await run.say("1");
      await run.mismatched(
        [
          ["pr:" + pr],
          ["--pr", `${ORDERED_REPO}#2`],
          ["--pr", "WebJamApps/JaMmusic#1"],
          ["--whole-run"],
        ],
        question.id,
        reply,
        `--pr ${pr}`,
      );
      const answered = await run.command("answer", "--pr", pr, question.id, reply);
      assertObjectMatch(answered as PendingQuestion, { answer: { text: "1" } });
      const after = await snapshot(fx.stateDir);
      assertEquals(await run.command("answer", "--pr", pr, question.id, reply), answered);
      assertEquals(await snapshot(fx.stateDir), after);
      assertEquals(await run.actions(), [[1, "review"], [2, "review"], [3, "review"]]);
    }));

  Deno.test(`a question for the whole run holds every pull request (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const run = await questionTrial(tool, fx);
      const pr = `${ORDERED_REPO}#1`;
      const { question, created } = await run.ask("--whole-run", "--about", pr, PR_QUESTION);
      assert(created);
      assertObjectMatch(question, {
        holds: "run",
        pullRequest: { repository: ORDERED_REPO, number: 1 },
      });
      assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "blocked"]]);
      await run.show(question.text);
      const reply = await run.say("1");
      await run.mismatched(
        [["pr:" + pr], ["--pr", pr]],
        question.id,
        reply,
        "--whole-run",
      );
      const answered = await run.command("answer", "--whole-run", question.id, reply);
      assertObjectMatch(answered as PendingQuestion, { answer: { text: "1" } });
      assertEquals(await run.actions(), [[1, "review"], [2, "review"], [3, "review"]]);
    }));

  Deno.test(`a question saved without what it holds is answered for the whole run (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const run = await questionTrial(tool, fx);
      const read = await readRun(run.runId, run.options);
      assert("record" in read);
      const old = {
        id: "49259a6c-0000-4000-8000-000000000000",
        text: PR_QUESTION,
        from: "coordinator",
        askedAt: new Date().toISOString(),
      };
      read.record.pendingQuestions.push(old);
      await saveRecord(read.record, run.options);
      assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "blocked"]]);
      await run.show(old.text);
      const reply = await run.say("1");
      // Nothing says which pull request it is about, so none is guessed.
      await run.mismatched(
        [["--pr", `${ORDERED_REPO}#1`], [`pr:${ORDERED_REPO}#1`]],
        old.id,
        reply,
        "--whole-run",
      );
      const answered = await run.command("answer", "--whole-run", old.id, reply);
      assertObjectMatch(answered as PendingQuestion, { ...old, answer: { text: "1" } });
      assertEquals(await run.actions(), [[1, "review"], [2, "review"], [3, "review"]]);
    }));

  Deno.test(`a question that cannot be held is refused before saving (${tool})`, () =>
    withDirectorFixture(async (fx) => {
      const run = await questionTrial(tool, fx);
      const before = await snapshot(fx.stateDir);
      const refused = async (args: string[], message: string) => {
        await assertRejects(() => run.ask(...args), Error, message);
        assertEquals(await snapshot(fx.stateDir), before);
      };
      const pr = `${ORDERED_REPO}#1`;
      await refused([PR_QUESTION], "Say what the question holds");
      await refused(["--pr", PR_QUESTION], "Say what the question holds");
      await refused(["--whole-run", PR_QUESTION], "--about none");
      await refused(["--whole-run", "--about", "1", PR_QUESTION], "<owner/repo>#<number>");
      await refused(["--pr", "web-jam-tools#1", PR_QUESTION], "<owner/repo>#<number>");
      await refused([`pr:${pr}`, PR_QUESTION], "not an active assignment");
      // The same number in another repository is not this run's pull request.
      await refused(
        ["--pr", "WebJamApps/JaMmusic#1", PR_QUESTION],
        "JaMmusic#1 is not one of this run's pull requests",
      );
      await refused(
        ["--whole-run", "--about", "WebJamApps/JaMmusic#1", PR_QUESTION],
        "JaMmusic#1 is not one of this run's pull requests",
      );
      assertEquals(run.reads, []);
      for (const state of ["closed", "merged"] as const) {
        run.options.readPullRequest = (repository, number) =>
          Promise.resolve({ ...openPullRequest(repository, number), state });
        await refused(["--pr", pr, PR_QUESTION], `${pr} is already ${state}`);
        await refused(["--whole-run", "--about", pr, PR_QUESTION], `${pr} is already ${state}`);
      }
      run.options.readPullRequest = () => Promise.reject(new Error("offline"));
      await refused(["--pr", pr, PR_QUESTION], "GitHub did not show whether");
      // About nothing in particular, it needs no pull request at all.
      const { created } = await run.ask("--whole-run", "--about", "none", PR_QUESTION);
      assert(created);
    }));
}

interface Reading {
  question: PendingQuestion;
  open: { id: string }[];
  messages: { ref: string; text: string; asked: string[] }[];
  unreadable: string[];
  digest: string;
}

/** The question from December 25. It named no pull request and mentioned a force push in passing. */
const HAIKU_QUESTION = [
  "I resumed the **web-jam-tools** queue oldest first, including necessary rebases.",
  "**Which option do you want for the saved-commits PR?**",
  [
    "1. **Recommended.** Allow Haiku High to rebase this PR only. You confirm any guarded force-push.",
    "2. Keep Opus High only and leave the branch update on hold.",
  ].join("\n"),
].join("\n\n");
const LUNA_OR_TERRA = "option 3 -- i said to use luna or terra, why are you asking for haiku!?";
const NEITHER = "i do not agree with either of those choices";
const held = every("blocked");
const moving = every("review");

/** A question trial with the commands that read a reply in Josh's own words. */
async function readingTrial(tool: QuestionHostTool, fx: DirectorFixture, count?: number) {
  const run = await questionTrial(tool, fx, count);
  let director = run.options;
  const command = (args: string[], assessmentInput?: unknown) =>
    directorCommand([args[0], run.runId, ...args.slice(1)], { director, assessmentInput });
  const challenge = (id: string) => command(["challenge-reply", id]) as Promise<Reading>;
  const attest = async (id: string, reply: string | undefined, rest: Record<string, unknown>) => {
    const { digest, messages } = await challenge(id);
    const ref = messages.find((message) => message.ref.endsWith(`/${reply}`))?.ref;
    const direction = messages.find((message) => message.ref.endsWith(`/${rest.direction}`))?.ref;
    return await command(["attest-reply", id], {
      digest,
      fits: [id],
      ...(ref ? { reply: ref } : {}),
      ...rest,
      ...(direction ? { direction } : {}),
    }) as PendingQuestion;
  };
  const refused = async (
    message: string,
    id: string,
    reply: string | undefined,
    rest: Record<string, unknown>,
  ) => {
    const before = await snapshot(fx.stateDir);
    await assertRejects(() => attest(id, reply, rest), Error, message);
    assertEquals(await snapshot(fx.stateDir), before);
  };
  /** Save a question as an older Director did, with no word on what it holds. */
  const legacy = async (text: string) => {
    const read = await readRun(run.runId, director);
    assert("record" in read);
    await new Promise((resolve) => setTimeout(resolve, 2));
    const question = {
      id: "49259a6c-0000-4000-8000-000000000000",
      text,
      from: "coordinator",
      askedAt: new Date().toISOString(),
    };
    read.record.pendingQuestions.push(question);
    await saveRecord(read.record, director);
    return question;
  };
  /** Another Codex session takes the run over. Josh can have been talking to it before that. */
  const takeOver = async (earlier?: string, next = SESSION_B) => {
    await fx.session(next);
    if (earlier) {
      await fx.human(next, earlier);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await fx.invocation(next, `resume ${run.runId}`);
    const first = run.options.readConversation ?? readConversation;
    director = fx.options(next, {
      allowanceMinimums: run.options.allowanceMinimums,
      readAllowanceBalances: run.options.readAllowanceBalances,
      readPullRequest: run.options.readPullRequest,
      readConversation: (session, options) =>
        (session.sessionId === SESSION_A ? first : readConversation)(session, options),
    });
    await resumeRun(run.runId, director);
  };
  /** Josh writes to a later Codex coordinator, clearly after it took the run over. */
  const sayTo = async (session: string, text: string) => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    return await fx.human(session, text);
  };
  /** One session's conversation is gone. */
  const lose = (lost: string) => {
    const read = director.readConversation!;
    director.readConversation = (session, options) =>
      session.sessionId === lost ? Promise.reject(new Error("gone")) : read(session, options);
  };
  /** Change the saved run as an incomplete record would have it. */
  const damage = async (change: (record: RunRecord) => void) => {
    const read = await readRun(run.runId, director);
    assert("record" in read);
    change(read.record);
    await saveRecord(read.record, director);
  };
  /** The same coordinator has a second run, with its own open question. */
  const secondRun = async (text: string, askedAt: string) => {
    const read = await readRun(run.runId, director);
    assert("record" in read);
    const id = "other", runId = "20260101T000000Z-0000000a";
    const pendingQuestions = [{ id, text, from: "coordinator", askedAt }];
    await Deno.mkdir(runPaths(runId, director).dir, { recursive: true });
    await saveRecord({ ...read.record, runId, pendingQuestions }, director);
    const change = async (change: (record: RunRecord) => void) => {
      const saved = await readRun(runId, director);
      assert("record" in saved);
      change(saved.record);
      await saveRecord(saved.record, director);
    };
    /** Read the evidence for one judgment, and save it when called. */
    const judge = async (reply: string, rest: Record<string, unknown>) => {
      const { digest, messages } = await challengeReply(runId, id, director);
      const { ref } = messages.find((message) => message.ref.endsWith(`/${reply}`))!;
      return () => attestReply(runId, id, { digest, reply: ref, ...rest }, director);
    };
    const settle = async (reply: string, rest: Record<string, unknown>) =>
      await (await judge(reply, rest))();
    return { id, runId, change, judge, settle };
  };
  const actions = async () =>
    (await refreshReviewQueue(run.runId, run.source, undefined, director)).items
      .map((item) => [item.number, item.action]);
  return {
    ...run,
    stateDir: fx.stateDir,
    actions,
    attest,
    challenge,
    damage,
    legacy,
    lose,
    refused,
    sayTo,
    secondRun,
    takeOver,
    using: () => director,
  };
}

for (const tool of QUESTION_HOSTS) {
  const reads = (
    name: string,
    test: (run: Awaited<ReturnType<typeof readingTrial>>) => Promise<void>,
    count?: number,
  ) =>
    Deno.test(`${name} (${tool})`, () =>
      withDirectorFixture(async (fx) => await test(await readingTrial(tool, fx, count))));

  reads("a reply that names another worker is saved as the answer", async (run) => {
    const pr = `${ORDERED_REPO}#1`;
    const { question } = await run.ask("--pr", pr, "Who updates it?\n1. Haiku\n2. Hold");
    await run.show(question.text);
    const reply = await run.say(LUNA_OR_TERRA);
    await assertRejects(
      () => run.command("answer", "--pr", pr, question.id, reply),
      DirectorRefusal,
      "cannot be verified",
    );
    assertEquals(await run.actions(), [[1, "blocked"], ...moving.slice(1)]);
    const reading = "Luna or Terra updates the branch.";
    const saved = await run.attest(question.id, reply, { reading });
    assertObjectMatch(saved, { answer: { text: LUNA_OR_TERRA, reading } });
    assertEquals(saved.answer!.reply!.messageId, reply);
    assertEquals(await run.actions(), moving);
    // Repeating the save or the question changes nothing and asks nothing.
    const after = await readRun(run.runId, run.options);
    assertEquals(await run.attest(question.id, reply, { reading }), saved);
    assertEquals(await run.ask("--pr", pr, question.text), { question: saved, created: false });
    await run.refused("already answered", question.id, reply, { reading: "Hold everything." });
    await run.refused("already answered", question.id, reply, {
      reading,
      direction: (await run.challenge(question.id)).messages[0].ref.split("/").at(-1),
    });
    await assertRejects(
      () => run.ask("--pr", pr, "Which one updates the branch?\n1. Haiku\n2. Hold"),
      DirectorRefusal,
      "already replied to these choices",
    );
    assertEquals(await readRun(run.runId, run.options), after);
  });

  reads("replies before a change of coordinator settle an older question", async (run) => {
    const direction = await run.say("use luna for simple rebases and terra for conflicts");
    const question = await run.legacy(HAIKU_QUESTION);
    assertEquals(await run.actions(), every("blocked", 6));
    await run.show(HAIKU_QUESTION);
    const first = await run.say(LUNA_OR_TERRA);
    await run.show(HAIKU_QUESTION);
    const second = await run.say(NEITHER);
    await run.show(HAIKU_QUESTION);
    await run.takeOver();
    assertEquals(await run.actions(), every("blocked", 6));

    const { messages, unreadable } = await run.challenge(question.id);
    assertEquals(unreadable, []);
    assertEquals(
      messages.filter(({ asked }) => asked.includes(question.id)).map(({ text }) => text),
      [LUNA_OR_TERRA, NEITHER],
    );
    const reading = "Luna does simple rebases and Terra does conflicts.";
    await run.refused("sent more after that reply", question.id, first, { reading });
    await run.refused("sent before this question", question.id, direction, { reading });
    await run.refused("name his earlier direction", question.id, second, {
      reading,
      rejects: true,
      noLaterCorrection: true,
    });
    await run.refused("a reply cannot be its own", question.id, second, {
      reading,
      rejects: true,
      direction: second,
      noLaterCorrection: true,
    });
    const saved = await run.attest(question.id, second, {
      reading,
      rejects: true,
      direction,
      noLaterCorrection: true,
    });
    assertObjectMatch(saved, {
      answer: { text: NEITHER, reading, reply: { sessionId: SESSION_A } },
    });
    assertEquals(saved.answer!.direction!.reply.messageId, direction);
    assertEquals(await run.actions(), every("review", 6));
  }, 6);

  reads("a plain rejection gets one follow-up without the rejected choices", async (run) => {
    const question = await run.legacy(HAIKU_QUESTION);
    await run.show(HAIKU_QUESTION);
    const reply = await run.say(NEITHER);
    for (
      const [followUp, message] of [
        [HAIKU_QUESTION, "already seen that question"],
        ["Why? ".repeat(70), "Ask one short question"],
        [`Save this answer: "${NEITHER}"?`, "Never offer to save"],
        ["Force push it?", "exact reply"],
        ["Tell me what you want.", "Ask one short question"],
        [
          "What now?\n1. Keep Opus High only and leave the branch update on hold.\n2. Something else",
          "turned down",
        ],
      ]
    ) {
      await run.refused(message, question.id, reply, { followUp, rejects: true });
    }
    const followUp = "Which model should update that branch instead?";
    const asked = await run.attest(question.id, reply, { followUp, rejects: true });
    assertObjectMatch(asked, { followUp: { text: followUp, about: [question.id] } });
    assertEquals(await run.actions(), held);
    await run.refused("already had one follow-up", question.id, reply, {
      followUp: "Which model do you prefer?",
    });
    // What was unclear before the follow-up is still unclear after it.
    await run.refused("asked to clear this up", question.id, reply, { reading: "Luna." });
    await run.show(followUp);
    const answer = await run.say("use luna");
    assertObjectMatch(
      await run.attest(question.id, answer, { reading: "Luna updates the branch." }),
      { answer: { text: "use luna" }, followUp: { text: followUp } },
    );
    assertEquals(await run.actions(), moving);
  });

  reads("a reply that fits two questions is asked about once", async (run) => {
    const one = `${ORDERED_REPO}#1`, two = `${ORDERED_REPO}#2`;
    const { question: first } = await run.ask("--pr", one, "Who fixes one?\n1. Haiku\n2. Hold");
    const { question: second } = await run.ask("--pr", two, "Who fixes two?\n1. Luna\n2. Hold");
    await run.show(`${first.text}\n\n${second.text}`);
    const reply = await run.say("use terra for that one");
    const fits = [first.id, second.id];
    await run.refused("more than one question", first.id, reply, { fits, reading: "Terra." });
    await run.refused("every other open question", first.id, reply, {
      fits: [second.id],
      reading: "Terra.",
    });
    const followUp = "Should Terra take pull request 1 or pull request 2?";
    await run.attest(first.id, reply, { fits, followUp });
    // The follow-up is about both, so the unclear words settle neither.
    await run.refused("asked to clear this up", second.id, reply, { reading: "Terra." });
    await run.show(followUp);
    const named = await run.say("the second");
    await run.attest(second.id, named, { reading: "Terra fixes pull request 2." });
    assertEquals(await run.actions(), [[1, "blocked"], [2, "review"], [3, "review"]]);
    // One message settles one question.
    await run.refused("already", first.id, named, { reading: "Terra." });
  });

  reads("a second unclear reply holds only its own work", async (run) => {
    const { question } = await run.ask("--pr", `${ORDERED_REPO}#1`, PR_QUESTION);
    await run.show(question.text);
    const reply = await run.say("hmm not sure about that");
    const missing = "Whether to update the branch at all.";
    await run.refused("Ask Josh one follow-up", question.id, reply, { missing });
    const followUp = "What should happen to this branch?";
    const asked = await run.attest(question.id, reply, { followUp });
    assertEquals(await run.ask("--pr", `${ORDERED_REPO}#1`, PR_QUESTION), {
      question: asked,
      created: false,
    });
    await run.show(followUp);
    const again = await run.say("whatever works");
    assertObjectMatch(await run.attest(question.id, again, { missing }), {
      missing: { text: missing },
    });
    await run.refused("asked to clear this up", question.id, again, { reading: "Rebase it." });
    assertEquals(await run.actions(), [[1, "blocked"], [2, "review"], [3, "review"]]);
    const clear = await run.say("ok rebase it with terra");
    await run.attest(question.id, clear, { reading: "Terra rebases it." });
    assertEquals(await run.actions(), moving);
  });

  reads("only what Josh sent to the coordinator of that time counts", async (run) => {
    const question = await run.legacy(HAIKU_QUESTION);
    await run.show(HAIKU_QUESTION);
    const reply = await run.say(LUNA_OR_TERRA);
    await run.takeOver("use sol for everything");
    await new Promise((resolve) => setTimeout(resolve, 2));
    const late = await run.say("use terra");
    const { messages } = await run.challenge(question.id);
    const texts = messages.map(({ text }) => text);
    assert(texts.includes(LUNA_OR_TERRA));
    assert(!texts.includes("use terra") && !texts.includes("use sol for everything"));
    const before = await readRun(run.runId, run.using());
    await run.refused("Name the message", question.id, late, { reading: "Terra." });
    assertEquals(await readRun(run.runId, run.using()), before);
    await run.attest(question.id, reply, { reading: "Luna or Terra.", noLaterCorrection: true });
    assertEquals(await run.actions(), moving);
  });

  reads("a message sent before the question was saved is no reply", async (run) => {
    const read = run.options.readPullRequest!;
    let early = "";
    run.options.readPullRequest = async (...pr) => {
      await new Promise((resolve) => setTimeout(resolve, 2));
      early = await run.say("use terra");
      await new Promise((resolve) => setTimeout(resolve, 2));
      return await read(...pr);
    };
    const { question } = await run.ask("--pr", `${ORDERED_REPO}#1`, PR_QUESTION);
    assertEquals(question.savedAt, question.askedAt);
    await run.refused("sent before this question", question.id, early, { reading: "Terra." });
  });

  reads("saving an older question again keeps the replies to it", async (run) => {
    const question = await run.legacy(HAIKU_QUESTION);
    await run.show(HAIKU_QUESTION);
    const reply = await run.say(LUNA_OR_TERRA);
    await new Promise((resolve) => setTimeout(resolve, 2));
    assertEquals(await run.actions(), held);
    const saved = await run.attest(question.id, reply, { reading: "Luna or Terra." });
    assertEquals(saved.askedAt, question.askedAt);
    assert(saved.savedAt! > saved.answer!.reply!.timestamp);
    assertEquals(await run.actions(), moving);
  });

  const COSMETIC = [
    "update the branch?\n1. rebase\n2. hold",
    "Update the branch?\n1. Rebase.\n2. Hold.",
    "**Update the branch:**\n1) Rebase;\n2) Hold!",
  ];
  for (const target of [["--whole-run", "--about", "none"], ["--pr", `${ORDERED_REPO}#1`]]) {
    const form = target[0] === "--pr" ? target : ["--whole-run"];
    for (const how of ["a listed choice", "his own words", "no answer yet"]) {
      reads(`a cosmetic edit asks nothing new after ${how} (${target[0]})`, async (run) => {
        let { question } = await run.ask(...target, PR_QUESTION);
        await run.show(PR_QUESTION);
        if (how === "a listed choice") {
          const reply = await run.say("1");
          question = await run.command("answer", ...form, question.id, reply) as PendingQuestion;
        } else if (how === "his own words") {
          const reply = await run.say("Let Terra handle that update.");
          question = await run.attest(question.id, reply, { reading: "Terra updates it." });
        }
        // Nothing is saved, so nothing is held and there is no new question to alert about.
        const before = await snapshot(run.stateDir);
        for (const text of [PR_QUESTION, ...COSMETIC]) {
          assertEquals(await run.ask(...target, text), { question, created: false }, text);
        }
        const two = ["--pr", `${ORDERED_REPO}#2`];
        if (how === "no answer yet") {
          // His reply could not be told apart from one to the same words about other work.
          for (const text of COSMETIC) {
            const twin = () => run.ask(...two, text);
            await assertRejects(twin, DirectorRefusal, "unanswered question with this wording");
          }
          assertEquals(await snapshot(run.stateDir), before);
          return;
        }
        assertEquals(await snapshot(run.stateDir), before);
        assertEquals(await run.actions(), moving);
        // Another pull request can ask the same thing. Words about the whole run cover it already.
        const again = () => run.ask(...two, COSMETIC[1]);
        if (target[0] === "--pr" || how === "a listed choice") assert((await again()).created);
        else await assertRejects(again, DirectorRefusal, "already replied to these choices");
        // Different choices are a different decision.
        assert((await run.ask(...target, "Update the branch?\n1. Merge\n2. Hold")).created);
      });
    }
  }

  reads("a question answered with a listed choice is not asked again", async (run) => {
    const pr = `${ORDERED_REPO}#1`;
    for (
      const [target, text, choice] of [
        [["--pr", pr], PR_QUESTION, "1"],
        [["--whole-run", "--about", "none"], "Pause new work?", "no"],
        [["--whole-run", "--about", pr], "Start now?\n1. Start\n2. Wait", "2"],
      ] as const
    ) {
      const { question, created } = await run.ask(...target, text);
      assert(created);
      await run.show(text);
      const reply = await run.say(choice);
      const form = target[0] === "--pr" ? target : ["--whole-run"];
      const answered = await run.command("answer", ...form, question.id, reply);
      const before = await snapshot(run.stateDir);
      assertEquals(await run.ask(...target, text), { question: answered, created: false });
      assertEquals(await snapshot(run.stateDir), before);
      assertEquals(await run.actions(), moving);
    }
    // The same question about other work is a new decision.
    assert((await run.ask("--pr", `${ORDERED_REPO}#2`, PR_QUESTION)).created);
  });

  reads("a yes about one file never covers another", async (run) => {
    const pr = ["--pr", `${ORDERED_REPO}#1`];
    const texts = ["Keep the file `config_prod.ts`?", "Keep the file `configprod.ts`?"];
    const { question: first } = await run.ask(...pr, texts[0]);
    await run.show(texts[0]);
    const yes = await run.say("yes");
    await run.command("answer", ...pr, first.id, yes);
    assertEquals(await run.actions(), moving);
    const { question: second, created } = await run.ask(...pr, texts[1]);
    assert(created);
    assertEquals(await run.actions(), [[1, "blocked"], ...moving.slice(1)]);
    // The earlier yes cannot settle it, and his own answer does.
    const reuse = () => run.command("answer", ...pr, second.id, yes);
    await assertRejects(reuse, DirectorRefusal);
    await run.show(texts[1]);
    await run.command("answer", ...pr, second.id, await run.say("no"));
    assertEquals(await run.actions(), moving);
  });

  reads("two open questions about similar file names each take their own reply", async (run) => {
    const pr = ["--pr", `${ORDERED_REPO}#1`];
    const texts = ["Keep the file `config_prod.ts`?", "Keep the file `configprod.ts`?"];
    const questions = [];
    for (const text of texts) questions.push((await run.ask(...pr, text)).question);
    for (const [index, reply] of ["yes", "no"].entries()) {
      await run.show(texts[index]);
      const sent = await run.say(reply);
      const { messages } = await run.challenge(questions[index].id);
      assertEquals(messages.at(-1)!.asked, [questions[index].id]);
      const other = questions[1 - index];
      if (index === 0) {
        await assertRejects(() => run.command("answer", ...pr, other.id, sent), DirectorRefusal);
      }
      await run.command("answer", ...pr, questions[index].id, sent);
    }
    assertEquals(await run.actions(), moving);
  });

  reads("a follow-up never offers a rejected choice that is a name", async (run) => {
    const pr = `${ORDERED_REPO}#1`, text = "Which file?\n1. `config_prod.ts`\n2. JaMmusic";
    const { question } = await run.ask("--pr", pr, text);
    await run.show(text);
    const reply = await run.say("neither of those");
    for (const name of ["config_prod.ts", "JaMmusic"]) {
      const followUp = `Is it ${name} after all?`;
      await run.refused("turned down", question.id, reply, { rejects: true, followUp });
    }
    const followUp = "Which file do you mean?";
    await run.attest(question.id, reply, { rejects: true, followUp });
  });

  reads("the same decision in other words keeps a listed choice", async (run) => {
    const pr = ["--pr", `${ORDERED_REPO}#1`], choices = "\n1. Rebase\n2. Hold";
    const { question } = await run.ask(...pr, PR_QUESTION);
    await run.show(PR_QUESTION);
    const answered = await run.command("answer", ...pr, question.id, await run.say("1"));
    const before = await snapshot(run.stateDir);
    for (
      const text of [
        "Should I update the branch?",
        "Do you want me to update the branch of PR 1?",
        "Which option do you want for updating the branch?",
        "Should the branch be updated now?",
      ]
    ) {
      const again = await run.ask(...pr, text + choices);
      assertEquals(again, { question: answered, created: false }, text);
    }
    // Nothing is saved, so nothing is held and there is nothing to alert about.
    assertEquals(await snapshot(run.stateDir), before);
    assertEquals(await run.actions(), moving);
    // Other work, and another decision with the same choices, still need an answer.
    const reworded = `Should I update the branch?${choices}`;
    assert((await run.ask("--pr", `${ORDERED_REPO}#2`, reworded)).created);
    assert((await run.ask(...pr, `Update the release notes?${choices}`)).created);
  });

  reads("a reply that names an earlier pull request settles that one", async (run) => {
    const ask = async (number: number) =>
      (await run.ask("--pr", `${ORDERED_REPO}#${number}`, `Who fixes PR ${number}?`)).question;
    const first = await ask(1);
    await run.show(first.text);
    await run.say("I need a moment");
    const second = await ask(2);
    await run.show(second.text);
    const reading = "Terra fixes pull request 1.";
    // None of these says plainly that it is about the first one alone.
    for (
      const text of [
        "use Terra instead",
        "1",
        "option 1",
        "#1",
        "For PR 1 and PR 2 use Terra",
        "PRs 1 and 2 go to Terra",
        "For PR 1 use Terra and hold 2",
        "For PR 2 use Terra",
        "For issue 1 use Terra",
        "JaMmusic#1 goes to Terra",
        "not PR 1, use Terra",
      ]
    ) {
      await run.show(second.text);
      await run.refused("answered another question", first.id, await run.say(text), { reading });
    }
    assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "review"]]);
    await run.show(second.text);
    const named = await run.say("For PR 1 use Terra instead.");
    await run.attest(first.id, named, { reading });
    assertEquals(await run.actions(), [[1, "review"], [2, "blocked"], [3, "review"]]);
    await run.refused("already replied to question", second.id, named, { reading });
  });

  reads("a reply that names another pull request never settles the one shown", async (run) => {
    const ask = async (number: number) =>
      (await run.ask("--pr", `${ORDERED_REPO}#${number}`, `Who fixes PR ${number}?`)).question;
    const first = await ask(1);
    await run.show(first.text);
    await run.say("I need a moment");
    const second = await ask(2);
    const reading = "Terra fixes it.";
    for (
      const text of [
        "For PR 3 use Terra",
        "For 3 use Terra",
        "Use Terra for 3",
        "For 1 use Terra",
        "As for PR 1, use Terra",
        "web-jam-tools#1 goes to Terra",
        `https://github.com/${ORDERED_REPO}/pull/1 goes to Terra`,
        "JaMmusic#2 goes to Terra",
        "For PR 1 use Terra, not PR 2",
        "For issue 1 use Terra",
        "For PR 1 use Terra instead.",
      ]
    ) {
      await run.show(second.text);
      await run.refused("names other work", second.id, await run.say(text), { reading });
      assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "review"]], text);
    }
    // The same message still settles the one it names.
    const named = (await run.challenge(first.id)).messages.at(-1)!.ref.split("/").at(-1)!;
    await run.attest(first.id, named, { reading });
    assertEquals(await run.actions(), [[1, "review"], [2, "blocked"], [3, "review"]]);
    // An earlier direction about other work is no direction for this one.
    await run.show(second.text);
    const neither = await run.say("neither of those");
    const direction = { reading, rejects: true, direction: named };
    await run.refused("names other work", second.id, neither, direction);
  });

  // Each reply is for one of two open questions. Trying it on the other one first uses nothing up.
  for (
    const [text, number, refusal] of [
      ["Use Terra for this PR once PR 1 is merged.", 2, "answered another question"],
      ["For PR 1 use Terra, not PR 2", 1, "names other work"],
      [`For PR 1 use Terra, not https://github.com/${ORDERED_REPO}/pull/2`, 1, "names other work"],
      [`Use Terra after https://github.com/${ORDERED_REPO}/pull/1`, 2, "answered another question"],
      [
        `For PR 1 use Terra, not PR 2 (https://github.com/${ORDERED_REPO}/pull/2)`,
        1,
        "names other work",
      ],
      [
        `Use Terra after PR 1 (https://github.com/${ORDERED_REPO}/pull/1)`,
        2,
        "answered another question",
      ],
      ["If possible use Terra for PR 1", 1, "names other work"],
      ["If possible, use Terra for PR 1", 1, "names other work"],
    ] as const
  ) {
    reads(`"${text}" settles only pull request ${number}`, async (run) => {
      const ids: string[] = [];
      for (const item of [1, 2]) {
        const asked = `Who fixes PR ${item}?`;
        const { question } = await run.ask("--pr", `${ORDERED_REPO}#${item}`, asked);
        ids.push(question.id);
        await run.show(question.text);
        if (item === 1) await run.say("I need a moment");
      }
      const reply = await run.say(text), reading = "Terra fixes it.";
      await run.refused(refusal, ids[2 - number], reply, { reading });
      assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "review"]]);
      await run.attest(ids[number - 1], reply, { reading });
      const state = (item: number) => item === number ? "review" : "blocked";
      assertEquals(await run.actions(), [[1, state(1)], [2, state(2)], [3, "review"]]);
    });
  }

  reads("one reply that directs both pull requests releases neither", async (run) => {
    const ids: string[] = [];
    for (const item of [1, 2]) {
      const asked = `Who fixes PR ${item}?`;
      const { question } = await run.ask("--pr", `${ORDERED_REPO}#${item}`, asked);
      ids.push(question.id);
      await run.show(question.text);
      if (item === 1) await run.say("I need a moment");
    }
    for (
      const text of [
        "If possible use Terra for PR 1 and hold this PR",
        "If possible, use Terra for PR 1 and hold this PR",
        "If possible use Terra for PR 1 and hold PR 2",
        "Use Terra for PR 1 and put PR 2 on hold",
        "Use Terra for PR 1 and use Luna for PR 2",
        "For PR 1 and PR 2, use Terra for the first and hold the second",
        "Use Terra for PR 1 or PR 2",
        "Use Terra for PR 1 **or** PR 2",
        "Use Terra for **PR 1** or **PR 2**",
        // The number and the link name different pull requests.
        `Use Terra for [PR 2](https://github.com/${ORDERED_REPO}/pull/1)`,
        "For 1 change the fixer to Luna",
        // The link's label leaves a choice.
        `Use Terra for [PRs 2 (or 1)](https://github.com/${ORDERED_REPO}/pull/2)`,
      ]
    ) {
      const reply = await run.say(text), reading = "Terra fixes it.";
      await run.refused("names other work", ids[1], reply, { reading });
      await run.refused("answered another question", ids[0], reply, { reading });
      // Neither attempt used the reply up.
      const latest = (await run.challenge(ids[1])).messages.at(-1)!;
      assertEquals([latest.text, "settled" in latest, "unclear" in latest], [text, false, false]);
      assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "review"]], text);
      await run.show("Who fixes PR 2?");
    }
  });

  reads("a reply that names the question's own work, or none, settles it", async (run) => {
    for (
      const text of [
        "For PR 2 use Terra",
        "Use Terra for PR 2 in 1 to 2 hours",
        "Use Terra for PR 2 with 1 retry",
        "Use Terra for PR 2 and do 1 more test",
        "web-jam-tools#2 goes to Terra",
        "Terra, same as PR 1",
        "use Terra once PR 1 is merged",
        "Terra for PR 2, and PR 1 can wait",
        "Terra, because issue 9 is hers too",
        "option 1",
        "#1",
      ]
    ) {
      const asked = `Who fixes this after "${text.replace(/\W/g, "")}"?`;
      const { question } = await run.ask("--pr", `${ORDERED_REPO}#2`, asked);
      await run.show(question.text);
      await run.attest(question.id, await run.say(text), { reading: "Terra fixes it." });
      assertEquals(await run.actions(), moving, text);
    }
    // The question itself can bring up another pull request.
    const { question } = await run.ask("--pr", `${ORDERED_REPO}#2`, "Hold this for PR 1?");
    await run.show(question.text);
    const reply = await run.say("yes, PR 1 goes first");
    await run.attest(question.id, reply, { reading: "It waits for pull request 1." });
  });

  reads("a labeled option is not another pull request", async (run) => {
    const ask = async (number: number, text: string) =>
      (await run.ask("--pr", `${ORDERED_REPO}#${number}`, text)).question;
    const reading = "Terra fixes pull request 1.";
    const first = await ask(1, "Who fixes PR 1?\n1. Luna\n2. Terra");
    await run.show(first.text);
    await run.say("I need a moment");
    const second = await ask(2, "Who fixes PR 2?\n1. Luna\n2. Hold");
    for (
      const text of [
        "For PR 1 use 2",
        "For PR 1 use Terra and hold 2",
        "For PR 1 use option 2 and hold 2",
        "For PR 1 use option 2 and hold #2",
        "For PR 1 use option 2 and hold PR 2",
        "For PR 1 use option 1 and 2",
        "For PR 1 use option 1, hold 2",
      ]
    ) {
      await run.show(second.text);
      await run.refused("answered another question", first.id, await run.say(text), { reading });
    }
    assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "review"]]);
    await run.show(second.text);
    const named = await run.say("For PR 1 use option 2 (Terra).");
    await run.refused("names other work", second.id, named, { reading });
    await run.attest(first.id, named, { reading });
    assertEquals(await run.actions(), [[1, "review"], [2, "blocked"], [3, "review"]]);
  });

  for (const text of ["Option #2 for PR 1", "PR 1: choice 2"]) {
    reads(`"${text}" reaches the earlier pull request`, async (run) => {
      const ask = async (number: number, text: string) =>
        (await run.ask("--pr", `${ORDERED_REPO}#${number}`, text)).question;
      const first = await ask(1, "Who fixes PR 1?\n1. Luna\n2. Terra");
      await run.show(first.text);
      await run.say("I need a moment");
      const second = await ask(2, "Who fixes PR 2?");
      await run.show(second.text);
      await run.attest(first.id, await run.say(text), { reading: "Terra fixes it." });
      assertEquals(await run.actions(), [[1, "review"], [2, "blocked"], [3, "review"]]);
    });
  }

  reads("a numbered answer about one branch never covers another", async (run) => {
    const pr = ["--pr", `${ORDERED_REPO}#1`], choices = "\n1. Rebase\n2. Hold";
    const { question } = await run.ask(...pr, `Update the branch \`stage\`?${choices}`);
    await run.show(question.text);
    const answered = await run.command("answer", ...pr, question.id, await run.say("1"));
    assertEquals(await run.actions(), moving);
    for (const text of ["Should I update the branch `stage`?", "Update the branch stage now?"]) {
      const again = await run.ask(...pr, text + choices);
      assertEquals(again, { question: answered, created: false }, text);
    }
    assert((await run.ask(...pr, `Update the branch \`staging\`?${choices}`)).created);
    assertEquals(await run.actions(), [[1, "blocked"], ...moving.slice(1)]);
  });

  reads("a named pull request still leaves doubt when two questions are about it", async (run) => {
    const pr = `${ORDERED_REPO}#1`, reading = "Terra.";
    const { question: first } = await run.ask("--pr", pr, "Who fixes PR 1?");
    await run.show(first.text);
    await run.say("I need a moment");
    const { question: second } = await run.ask("--pr", pr, "Who reviews it?");
    await run.show(second.text);
    const both = await run.say("For PR 1 use Terra instead.");
    await run.refused("answered another question", first.id, both, { reading });
    await run.attest(second.id, both, { reading: "Terra reviews it." });
    // A question that only mentions it in passing counts too.
    const { question: third } = await run.ask("--pr", `${ORDERED_REPO}#2`, "Hold this for PR 1?");
    await run.show(third.text);
    const named = await run.say("PR 1 goes to Terra.");
    await run.refused("answered another question", first.id, named, { reading });
  });

  reads(
    "a pull request that Josh was never asked about is not settled by its name",
    async (run) => {
      const { question: first } = await run.ask("--pr", `${ORDERED_REPO}#1`, "Who fixes PR 1?");
      const { question: second } = await run.ask("--pr", `${ORDERED_REPO}#2`, "Who fixes PR 2?");
      await run.show(second.text);
      const named = await run.say("For PR 1 use Terra instead.");
      await run.refused("answered another question", first.id, named, { reading: "Terra." });
    },
  );

  reads("an unreadable session leads to one question and no guess", async (run) => {
    const question = await run.legacy(HAIKU_QUESTION);
    await run.show(HAIKU_QUESTION);
    await run.say(LUNA_OR_TERRA);
    await run.takeOver();
    run.lose(SESSION_A);
    const { unreadable, messages } = await run.challenge(question.id);
    assertEquals(unreadable.length, 1);
    assert(unreadable[0].endsWith(SESSION_A));
    const early = messages.at(-1)!.ref.split("/").at(-1)!;
    await run.refused("not a reply", question.id, early, { reading: "Luna." });
    await run.refused("Name the message", question.id, undefined, { reading: "Luna." });
    await run.attest(question.id, undefined, { followUp: "Which model should update it?" });
    assertEquals(await run.actions(), held);
  });

  reads("a former coordinator without an end time is read only until the next one", async (run) => {
    const question = await run.legacy(HAIKU_QUESTION);
    await run.show(HAIKU_QUESTION);
    const reply = await run.say(LUNA_OR_TERRA);
    await run.takeOver();
    await new Promise((resolve) => setTimeout(resolve, 2));
    const late = await run.say("use sol for everything");
    await run.damage((record) => delete record.previousCoordinators[0].endedAt);
    const { messages, unreadable } = await run.challenge(question.id);
    assertEquals(unreadable, []);
    assertEquals(messages.filter(({ text }) => text === "use sol for everything"), []);
    await run.refused("Name the message", question.id, late, { reading: "Sol." });
    await run.attest(question.id, reply, { reading: "Luna or Terra.", noLaterCorrection: true });
    assertEquals(await run.actions(), moving);
  });

  reads("a former coordinator whose end is unknown keeps the hold", async (run) => {
    const question = await run.legacy(HAIKU_QUESTION);
    await run.show(HAIKU_QUESTION);
    const reply = await run.say(LUNA_OR_TERRA);
    await run.takeOver();
    // An owner between these two is missing, so nobody knows when the first one lost the run.
    await run.damage((record) => {
      delete record.previousCoordinators[0].endedAt;
      record.coordinator.generation = 3;
    });
    const { messages, unreadable } = await run.challenge(question.id);
    assertEquals(unreadable.length, 1);
    assert(unreadable[0].includes(SESSION_A));
    assertEquals(messages.filter(({ text }) => text === LUNA_OR_TERRA), []);
    await run.refused("Name the message", question.id, reply, { reading: "Luna or Terra." });
    await run.attest(question.id, undefined, { followUp: "Which model should update it?" });
    const answer = await run.sayTo(SESSION_B, "use luna");
    await run.refused("may hold a later correction", question.id, answer, { reading: "Luna." });
    assertEquals(await run.actions(), held);
  });

  reads("a follow-up never covers for a session that was lost after it", async (run) => {
    const one = `${ORDERED_REPO}#1`, two = `${ORDERED_REPO}#2`;
    const { question: first } = await run.ask("--pr", one, "Who fixes one?\n1. Haiku\n2. Hold");
    const { question: second } = await run.ask("--pr", two, "Who fixes two?\n1. Luna\n2. Hold");
    await run.show(`${first.text}\n\n${second.text}`);
    const reply = await run.say("use terra for that one");
    const followUp = "Should Terra take pull request 1 or pull request 2?";
    await run.attest(first.id, reply, { fits: [first.id, second.id], followUp });
    await run.show(followUp);
    const named = await run.say("the second");
    await run.takeOver();
    await run.sayTo(SESSION_B, "no, leave the second alone");
    await run.takeOver(undefined, SESSION_C);
    run.lose(SESSION_B);
    const { unreadable } = await run.challenge(second.id);
    assertEquals(unreadable.length, 1);
    assert(unreadable[0].endsWith(SESSION_B));
    await run.refused("may hold a later correction", second.id, named, {
      reading: "Terra fixes pull request 2.",
      noLaterCorrection: true,
    });
    assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "review"]]);
    // Nothing in the lost session can be later than what he sends after it lost the run.
    const latest = await run.sayTo(SESSION_C, "terra takes the second");
    await run.attest(second.id, latest, { reading: "Terra fixes pull request 2." });
    assertEquals(await run.actions(), [[1, "blocked"], [2, "review"], [3, "review"]]);
  });

  reads("a follow-up about two questions is the only one for both", async (run) => {
    const one = `${ORDERED_REPO}#1`, two = `${ORDERED_REPO}#2`;
    const { question: first } = await run.ask("--pr", one, "Who fixes one?\n1. Haiku\n2. Hold");
    const { question: second } = await run.ask("--pr", two, "Who fixes two?\n1. Luna\n2. Hold");
    await run.show(`${first.text}\n\n${second.text}`);
    const reply = await run.say("use terra for that one");
    const fits = [first.id, second.id];
    const followUp = "Should Terra take pull request 1 or pull request 2?";
    const { followUp: asked } = await run.attest(first.id, reply, { fits, followUp });
    // Repeating it from the other question saves nothing.
    const before = await snapshot(run.stateDir);
    await run.attest(second.id, reply, { fits, followUp });
    assertEquals(await snapshot(run.stateDir), before);
    await assertRejects(
      () => run.ask("--pr", two, "Which one fixes two?\n1. Luna\n2. Hold"),
      DirectorRefusal,
      "already replied to these choices",
    );
    await run.show(followUp);
    const again = await run.say("whichever");
    await run.refused("already had one follow-up", second.id, again, {
      fits,
      followUp: "Which pull request did you mean?",
    });
    const missing = "Which pull request Terra takes.";
    const saved = await run.attest(second.id, again, { fits, missing });
    assertObjectMatch(saved, { followUp: asked!, missing: { text: missing } });
    // It is saved once for both, and neither can be settled by the unclear words.
    const after = await snapshot(run.stateDir);
    await run.attest(first.id, again, { fits, missing });
    assertEquals(await snapshot(run.stateDir), after);
    for (const { id } of [first, second]) {
      await run.refused("already had one follow-up", id, again, { fits, followUp: "Which?" });
      await run.refused("asked to clear this up", id, again, { reading: "Terra." });
    }
    assertEquals(await run.actions(), [[1, "blocked"], [2, "blocked"], [3, "review"]]);
    const clear = await run.say("terra takes the second");
    await run.attest(second.id, clear, { reading: "Terra fixes pull request 2." });
    assertEquals(await run.actions(), [[1, "blocked"], [2, "review"], [3, "review"]]);
  });

  reads("a follow-up saved in another run still counts once that run finishes", async (run) => {
    const pr = `${ORDERED_REPO}#1`;
    const { question } = await run.ask("--pr", pr, "Who fixes one?\n1. Luna\n2. Hold");
    const text = "Who fixes the old branch?\n1. Haiku\n2. Hold";
    const { settle, change } = await run.secondRun(text, question.askedAt);
    await run.show(`${question.text}\n\n${text}`);
    const reply = await run.say("use terra for that one");
    const fits = [question.id, "other"], followUp = "Do you mean pull request 1 or the old branch?";
    await settle(reply, { fits, followUp });
    const again = async () => {
      await assertRejects(
        () => run.ask("--pr", pr, "Which one fixes it?\n1. Luna\n2. Hold"),
        DirectorRefusal,
        "already replied to these choices",
      );
      await run.refused("already had one follow-up", question.id, reply, {
        followUp: "Which pull request?",
      });
      await run.refused("asked to clear this up", question.id, reply, {
        reading: "Terra.",
        noLaterCorrection: true,
      });
    };
    await again();
    await run.show(followUp);
    const named = await run.say("the old branch");
    await settle(named, { fits: ["other"], reading: "Terra fixes the old branch." });
    await change((record) => record.status = "complete");
    await again();
    // Its questions are closed, but his next reply still settles this one.
    const { open } = await run.challenge(question.id);
    assertEquals(open.map(({ id }) => id), [question.id]);
    await run.refused("every other open question", question.id, named, {
      fits,
      reading: "Terra.",
    });
    const unclear = await run.say("whichever");
    const missing = "Who updates pull request 1.";
    assertObjectMatch(await run.attest(question.id, unclear, { missing }), {
      followUp: { text: followUp },
      missing: { text: missing },
    });
    assertEquals(await run.actions(), [[1, "blocked"], [2, "review"], [3, "review"]]);
    const clear = await run.say("luna takes pull request 1");
    await run.attest(question.id, clear, { reading: "Luna fixes pull request 1." });
    assertEquals(await run.actions(), moving);
  });

  reads("one reply never settles questions in two runs", async (run) => {
    const pr = `${ORDERED_REPO}#1`;
    const { question } = await run.ask("--pr", pr, "Who fixes one?\n1. Luna\n2. Hold");
    const text = "Who fixes the old branch?\n1. Haiku\n2. Hold";
    const other = await run.secondRun(text, question.askedAt);
    await run.show(`${question.text}\n\n${text}`);
    const reply = await run.say("use terra for that one");
    const fits = [question.id, other.id], followUp = "Pull request 1 or the old branch?";
    await other.settle(reply, { fits, followUp });
    await run.show(followUp);
    const named = await run.say("the old branch");
    const answer = { fits: [other.id], reading: "Terra fixes the old branch." };
    await other.settle(named, answer);
    // The same save again is the same answer, and no other question can use that message.
    const before = await snapshot(run.stateDir);
    await other.settle(named, answer);
    assertEquals(await snapshot(run.stateDir), before);
    const reused = async () => {
      const { messages } = await run.challenge(question.id);
      assertObjectMatch(messages.at(-1)!, { text: "the old branch", settled: other.id });
      for (const rest of [{ reading: "Terra fixes it." }, { missing: "Who fixes it." }]) {
        await run.refused("already replied to question other", question.id, named, rest);
      }
    };
    await reused();
    await other.change((record) => record.status = "complete");
    await reused();
    assertEquals(await run.actions(), [[1, "blocked"], [2, "review"], [3, "review"]]);
    const next = await run.say("luna takes pull request 1");
    await run.attest(question.id, next, { reading: "Luna fixes pull request 1." });
    assertEquals(await run.actions(), moving);
  });

  reads(
    "a listed choice is refused when its message settled another run's question",
    async (run) => {
      const pr = `${ORDERED_REPO}#1`;
      const { question } = await run.ask("--pr", pr, PR_QUESTION);
      const other = await run.secondRun("Who fixes the old branch?", question.askedAt);
      await run.show(question.text);
      const reply = await run.say("1");
      const { messages } = await run.challenge(question.id);
      const [replyTool, sessionId, messageId] = messages.at(-1)!.ref.split("/");
      const answeredFrom = (sessionId: string) =>
        other.change((record) => {
          record.status = "complete";
          record.pendingQuestions[0].answer = {
            text: "1",
            answeredAt: new Date().toISOString(),
            reply: {
              tool: replyTool as "codex",
              sessionId,
              messageId,
              timestamp: new Date().toISOString(),
            },
          };
        });
      await answeredFrom(sessionId);
      const before = await snapshot(run.stateDir);
      const answer = () => run.command("answer", "--pr", pr, question.id, reply);
      await assertRejects(answer, DirectorRefusal, "already replied to question other");
      assertEquals(await snapshot(run.stateDir), before);
      // A message with the same number in another session is a different message.
      await answeredFrom("another-session");
      await answer();
      assertEquals(await run.actions(), moving);
    },
  );

  reads("a second unclear reply holds one question and still asks about another", async (run) => {
    const ask = async (number: number, text: string) =>
      (await run.ask("--pr", `${ORDERED_REPO}#${number}`, text)).question;
    const first = await ask(1, "Who fixes one?\n1. Haiku\n2. Hold");
    const second = await ask(2, "Who fixes two?\n1. Luna\n2. Hold");
    const third = await ask(3, "Who fixes three?\n1. Sonnet\n2. Hold");
    await run.show(`${first.text}\n\n${second.text}\n\n${third.text}`);
    const followUp = "Should Terra take pull request 1 or pull request 2?";
    await run.attest(first.id, await run.say("use terra for that one"), {
      fits: [first.id, second.id],
      followUp,
    });
    await run.show(followUp);
    const unclear = await run.say("maybe two or three");
    const fits = [second.id, third.id], again = { fits, followUp: "Two, or three?" };
    await run.refused("already had one follow-up", second.id, unclear, again);
    await run.refused(`one follow-up about question ${second.id}`, third.id, unclear, again);
    const missing = "Whether Terra takes pull request 2.";
    await run.attest(second.id, unclear, { fits, missing });
    // The third question has had no follow-up yet, so it can still have its own.
    const own = "Should Terra take pull request 3 as well?";
    const { followUp: asked } = await run.attest(third.id, unclear, { followUp: own });
    assertEquals(asked!.about, [third.id]);
    const blocked = [[1, "blocked"], [2, "blocked"], [3, "blocked"], [4, "review"]];
    assertEquals(await run.actions(), blocked);
    await run.show(own);
    const clear = await run.say("yes, terra takes three");
    await run.attest(third.id, clear, { reading: "Terra fixes pull request 3." });
    assertEquals(await run.actions(), [...blocked.slice(0, 2), [3, "review"], [4, "review"]]);
  }, 4);

  reads("a follow-up saved while a question is checked stops the repeat", async (run) => {
    const pr = `${ORDERED_REPO}#1`;
    const { question } = await run.ask("--pr", pr, "Who fixes one?\n1. Luna\n2. Hold");
    const text = "Who fixes the old branch?\n1. Haiku\n2. Hold";
    const other = await run.secondRun(text, question.askedAt);
    await run.show(`${question.text}\n\n${text}`);
    const reply = await run.say("use terra for that one");
    const fits = [question.id, other.id], followUp = "Pull request 1 or the old branch?";
    const readPullRequest = run.options.readPullRequest!;
    let after: unknown;
    run.options.readPullRequest = async (...args) => {
      await other.settle(reply, { fits, followUp });
      after = await snapshot(run.stateDir);
      return await readPullRequest(...args);
    };
    await assertRejects(
      () => run.ask("--pr", pr, "Which one fixes it?\n1. Luna\n2. Hold"),
      DirectorRefusal,
      "already replied to these choices",
    );
    assert(after);
    assertEquals(await snapshot(run.stateDir), after);
  });

  for (const owner of ["this run", "another run"]) {
    reads(`a choice sent before a follow-up in ${owner} settles nothing`, async (run) => {
      const pr = `${ORDERED_REPO}#1`;
      const { question } = await run.ask("--pr", pr, PR_QUESTION);
      const other = await run.secondRun("Who fixes the old branch?", question.askedAt);
      await run.show(question.text);
      const early = await run.say("1");
      const judged = {
        fits: [question.id, other.id],
        followUp: "Is that about pull request 1 or the old branch?",
      };
      if (owner === "this run") await run.attest(question.id, early, judged);
      else await other.settle(early, judged);
      const answer = (reply: string) => run.command("answer", "--pr", pr, question.id, reply);
      const refused = async (reply: string) => {
        const before = await snapshot(run.stateDir);
        await assertRejects(() => answer(reply), DirectorRefusal, "asked to clear this up");
        assertEquals(await snapshot(run.stateDir), before);
      };
      await refused(early);
      await run.show(judged.followUp);
      await refused(early);
      assertEquals(await run.actions(), [[1, "blocked"], [2, "review"], [3, "review"]]);

      // Only what he sends after the follow-up counts, and saving that again changes nothing.
      await run.say("pull request 1, show me its choices");
      await run.show(question.text);
      // Antigravity cannot tell two identical messages apart when they come seconds apart.
      const fresh = await run.say("option 1");
      const answered = await answer(fresh);
      assertObjectMatch(answered as PendingQuestion, { answer: { text: "option 1" } });
      const after = await snapshot(run.stateDir);
      assertEquals(await answer(fresh), answered);
      assertEquals(await snapshot(run.stateDir), after);
      assertEquals(await run.actions(), moving);
    });
  }

  for (const when of ["before the question", "while the question is checked"]) {
    reads(`a run that becomes unreadable ${when} stops a repeat`, async (run) => {
      const pr = `${ORDERED_REPO}#1`;
      const { question } = await run.ask("--pr", pr, "Who fixes one?\n1. Luna\n2. Hold");
      const text = "Who fixes the old branch?\n1. Haiku\n2. Hold";
      const other = await run.secondRun(text, question.askedAt);
      await run.show(`${question.text}\n\n${text}`);
      const reply = await run.say("use terra for that one");
      let after: unknown;
      const lose = async () => {
        const fits = [question.id, other.id];
        await other.settle(reply, { fits, followUp: "Pull request 1 or the old branch?" });
        await Deno.writeTextFile(runPaths(other.runId, run.using()).state, "{");
        after = await snapshot(run.stateDir);
      };
      const readPullRequest = run.options.readPullRequest!;
      if (when === "before the question") await lose();
      else {
        run.options.readPullRequest = async (...args) => {
          await lose();
          return await readPullRequest(...args);
        };
      }
      await assertRejects(
        () => run.ask("--pr", pr, "Which one fixes it?\n1. Luna\n2. Hold"),
        DirectorRefusal,
        `Run ${other.runId} cannot be read`,
      );
      assert(after);
      assertEquals(await snapshot(run.stateDir), after);
      // A new question repeats nothing, so the lost run does not hold it back.
      run.options.readPullRequest = readPullRequest;
      const { created } = await run.ask("--pr", `${ORDERED_REPO}#2`, "Close this one?");
      assert(created);
    });
  }

  reads("only one of a competing question and follow-up is saved", async (run) => {
    const pr = `${ORDERED_REPO}#1`;
    const { question } = await run.ask("--pr", pr, "Who fixes one?\n1. Luna\n2. Hold");
    const text = "Who fixes the old branch?\n1. Haiku\n2. Hold";
    const other = await run.secondRun(text, question.askedAt);
    await run.show(`${question.text}\n\n${text}`);
    const reply = await run.say("use terra for that one");
    const fits = [question.id, other.id], followUp = "Pull request 1 or the old branch?";
    const save = await other.judge(reply, { fits, followUp });
    // Both have passed their first checks when the saves start together.
    const readPullRequest = run.options.readPullRequest!;
    let following: Promise<unknown> | undefined;
    run.options.readPullRequest = async (...args) => {
      const live = await readPullRequest(...args);
      following = save();
      following.catch(() => {});
      return live;
    };
    const [asked] = await Promise.allSettled([
      run.ask("--pr", pr, "Which one fixes it?\n1. Luna\n2. Hold"),
    ]);
    const [followed] = await Promise.allSettled([following!]);
    assertEquals([asked.status, followed.status].sort(), ["fulfilled", "rejected"]);
  });

  reads("a reading never gives permission to force push", async (run) => {
    const pr = `${ORDERED_REPO}#1`;
    const { question } = await run.ask("--pr", pr, PR_QUESTION);
    await run.show(question.text);
    const reply = await run.say(`force push ${pr}`);
    await run.refused("exact reply", question.id, reply, { reading: "Push it." });
    const { question: push } = await run.ask("--pr", `${ORDERED_REPO}#2`, "Force-push it?");
    await run.show(push.text);
    await run.say("sure, whatever you think");
    await assertRejects(() => run.challenge(push.id), DirectorRefusal, "exact reply");
  });

  reads("a correction sent while the reply was judged stops the save", async (run) => {
    const { question } = await run.ask("--pr", `${ORDERED_REPO}#1`, PR_QUESTION);
    await run.show(question.text);
    await run.say("let terra do it");
    const { digest, messages } = await run.challenge(question.id);
    const judged = {
      digest,
      reply: messages.at(-1)!.ref,
      fits: [question.id],
      reading: "Terra does it.",
    };
    const later = await run.say("no wait, luna");
    await assertRejects(
      () => attestReply(run.runId, question.id, judged, run.options),
      DirectorRefusal,
      "changed; read them again",
    );
    await run.attest(question.id, later, { reading: "Luna does it." });
  });
}

Deno.test("a coordinator that returns is read only for the times it held the run", async () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const owner = (sessionId: string, generation: number, from: number, to?: number) => ({
    tool: "codex" as const,
    sessionId,
    author: "Codex — GPT-6.3 Astra",
    generation,
    // Josh's request comes a minute before the run changes hands.
    invocation: { messageId: `${generation}`, timestamp: at(from), digest: "d".repeat(64) },
    since: at(from + 1),
    ...(to === undefined ? {} : { endedAt: at(to) }),
  });
  const record = newRunRecord({
    runId: "20260101T000000Z-00000000",
    scope: { kind: "prs", repository: ORDERED_REPO, goal: "PRs" },
    coordinator: owner(SESSION_A, 3, 20),
    now: at(0),
  });
  record.coordinator = owner(SESSION_A, 3, 20);
  record.previousCoordinators = [owner(SESSION_A, 1, 0, 11), owner(SESSION_B, 2, 10, 21)];
  record.pendingQuestions = [{ id: "q", text: "Which?", from: "coordinator", askedAt: at(2) }];
  const sent = (minute: number) => ({
    josh: { messageId: `m${minute}`, timestamp: at(minute), text: `minute ${minute}` },
  });
  const rows = { [SESSION_A]: [5, 11, 15, 20, 25], [SESSION_B]: [5, 10, 15, 21, 25] };
  const { messages } = await replyEvidence(
    record,
    [],
    "q",
    (session) => Promise.resolve(rows[session.sessionId as keyof typeof rows].map(sent)),
  );
  assertEquals(
    messages.map(({ ref }) => ref.replace(/^codex\//, "")),
    [
      `${SESSION_A}/m5`,
      `${SESSION_B}/m10`,
      `${SESSION_A}/m11`,
      `${SESSION_B}/m15`,
      `${SESSION_A}/m20`,
      `${SESSION_B}/m21`,
      `${SESSION_A}/m25`,
    ],
  );
});

Deno.test("delayed delivery checks verified typing time against coordinator terms across both ends", async () => {
  const sec = (s: number) => Date.UTC(2026, 0, 1, 0, 0, s);
  const iso = (s: number) => new Date(sec(s)).toISOString();
  const agyOwner = {
    tool: "agy" as const,
    sessionId: SESSION_A,
    author: "agy — Gemini Neon",
    generation: 1,
    invocation: { messageId: "1", timestamp: iso(0), digest: "d".repeat(64) },
    since: iso(0),
    endedAt: iso(10),
  };
  const nextOwner = {
    tool: "codex" as const,
    sessionId: SESSION_B,
    author: "Codex — GPT-6.3 Astra",
    generation: 2,
    invocation: { messageId: "2", timestamp: iso(10), digest: "d".repeat(64) },
    since: iso(10),
  };
  const makeRecord = () => {
    const record = newRunRecord({
      runId: "20260101T000000Z-00000001",
      scope: { kind: "prs", repository: ORDERED_REPO, goal: "PRs" },
      coordinator: nextOwner,
      now: iso(0),
    });
    record.coordinator = nextOwner;
    record.previousCoordinators = [agyOwner];
    record.pendingQuestions = [{
      id: "q",
      text: "Who fixes?",
      from: "coordinator",
      askedAt: iso(2),
    }];
    return record;
  };

  // End of term: typed at 8 (before takeover at 10), delivered at 11 -> kept and blocks stale "Use Terra".
  const endEvidence = await replyEvidence(
    makeRecord(),
    [],
    "q",
    (session) =>
      Promise.resolve(
        session.sessionId === SESSION_A
          ? [
            { shown: "Who fixes?", sentAt: sec(2), coordinator: true },
            { josh: { messageId: "m1", timestamp: iso(4), typedAt: sec(4), text: "Use Terra" } },
            {
              josh: {
                messageId: "m2",
                timestamp: iso(11),
                typedAt: sec(8),
                text: "Correction, use Luna",
              },
            },
          ]
          : [],
      ),
  );
  assertEquals(endEvidence.messages.map((m) => m.text), ["Use Terra", "Correction, use Luna"]);
  assertThrows(
    () =>
      judgeReply(
        endEvidence,
        {
          digest: endEvidence.digest,
          reply: `agy/${SESSION_A}/m1`,
          fits: ["q"],
          reading: "Terra.",
        },
        iso(12),
      ),
    DirectorRefusal,
    "latest words",
  );

  // Start of term: typed at 8 (before nextOwner's term starts at 10), delivered at 11 -> excluded from nextOwner.
  const startEvidence = await replyEvidence(
    makeRecord(),
    [],
    "q",
    (session) =>
      Promise.resolve(
        session.sessionId === SESSION_B
          ? [
            {
              josh: {
                messageId: "early",
                timestamp: iso(11),
                typedAt: sec(8),
                text: "Use Terra",
              },
            },
          ]
          : [],
      ),
  );
  assertEquals(startEvidence.messages, []);

  // Uncertain message time keeps the hold via unreadable session tracking.
  const uncertainEvidence = await replyEvidence(
    makeRecord(),
    [],
    "q",
    (session) =>
      Promise.resolve(
        session.sessionId === SESSION_A
          ? [
            { shown: "Who fixes?", sentAt: sec(2), coordinator: true },
            { josh: { messageId: "m1", timestamp: iso(4), text: "Use Terra" } },
            { josh: { messageId: "bad", timestamp: "not-a-date", text: "Correction, use Luna" } },
          ]
          : [],
      ),
  );
  assertEquals(uncertainEvidence.unreadable, [`agy ${SESSION_A}`]);
  assertThrows(
    () =>
      judgeReply(
        uncertainEvidence,
        {
          digest: uncertainEvidence.digest,
          reply: `agy/${SESSION_A}/m1`,
          fits: ["q"],
          reading: "Terra.",
        },
        iso(12),
      ),
    DirectorRefusal,
    "cannot be read",
  );
});

// Terminal ownership and sibling activity are proven through a shared Codex server only for a Codex
// caller, so a Claude Code coordinator plans in its own pane without any Codex thread.
opus("planning from Claude Code in a tmux pane needs no Codex thread", async (claude) => {
  await claude.start("epic 2352");
  let sharedServerReads = 0;
  const director = claude.options({
    readTmuxPane: () =>
      Promise.resolve({
        socketPath: "/tmp/director-fixture.sock",
        serverPid: 4242,
        paneId: "%7",
        paneTty: "/dev/pts/7",
        panePid: 999,
      }),
    readCallerPids: () => Promise.resolve([1234, 999]),
    verifySharedCodexTerminal: () => {
      sharedServerReads++;
      return Promise.reject(new Error("unused"));
    },
    readCodexAccount: () => Promise.resolve(undefined),
  }, { TMUX: "/tmp/director-fixture.sock,4242,0", TMUX_PANE: "%7" });
  assertEquals(director.env!("CODEX_THREAD_ID"), undefined);
  const { runId } = await startRun(EPIC_SCOPE, director);
  // No listing or capacity stands in here, so the installed readers answer.
  const source = { inspect: () => Promise.resolve("clean" as const) };
  const { digest } = await challengePlan(runId, discoverFixture, director, source);
  await attestPlan(
    runId,
    { digest, places: 2, minimums: {}, choices: [] },
    discoverFixture,
    director,
    source,
  );
  await readAssessedPlan(runId, discoverFixture, director, source);
  assertEquals(sharedServerReads, 0);
});

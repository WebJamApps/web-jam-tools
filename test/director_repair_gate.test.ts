import { guardedDirectorPush, type RepairPushSnapshot } from "../src/director/repair_gate.ts";
const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40), d = "d".repeat(40);
const prepared = { localCommit: a, remoteCommit: b, baseCommit: c };
const event = { sessionId: "coord", messageId: "human-1", timestamp: "2026-12-18T00:00:00Z" };
const authority = { humanRequest: () => Promise.resolve(event), consume: () => Promise.resolve() };
const snapshot: RepairPushSnapshot = {
  runId: "run",
  coordinatorSession: "coord",
  coordinatorGeneration: 1,
  coordinatorSince: "2026-12-18T00:00:00Z",
  assignmentKey: "Owner/Repo#11",
  handoffId: "handoff",
  workerTool: "codex",
  workerSession: "worker",
  workerModel: "gpt-6.1-terra",
  workerAuthor: "Codex — GPT-6.1 Terra",
  repository: "Owner/Repo",
  pullRequest: 12,
  title: "Fix title",
  localBranch: "fix-pr/12",
  targetBranch: "feature",
  localCommit: a,
  remoteCommit: b,
  baseCommit: c,
  historyRewritten: true,
  checkSummary: "deno task check: passed",
};
function eq(a: unknown, b: unknown) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("Values differ");
}
async function rejected(fn: () => Promise<unknown>) {
  try {
    await fn();
  } catch {
    return;
  }
  throw new Error("Expected rejection");
}
Deno.test("fresh interactive consent is bound to exact commits and consumed per attempt", async () => {
  let prompts = 0;
  const pushes: string[][] = [];
  const deps = {
    ...authority,
    snapshot: () => Promise.resolve({ ...snapshot }),
    isTerminal: () => true,
    confirm: (message: string) => {
      if (
        !message.includes("Force push") || !message.includes(a) || !message.includes("Fix title")
      ) throw new Error("Missing details");
      return ++prompts === 1;
    },
    push: (args: string[]) => {
      pushes.push(args);
      return Promise.resolve(0);
    },
  };
  eq(await guardedDirectorPush(prepared, true, deps), 0);
  eq(pushes, [[
    "push",
    "origin",
    `--force-with-lease=refs/heads/feature:${b}`,
    `${a}:refs/heads/feature`,
  ]]);
  await rejected(() => guardedDirectorPush(prepared, true, deps));
  eq(prompts, 2);
  eq(pushes.length, 1);
});
Deno.test("unreadable, stale, changed and nonterminal evidence fails closed", async () => {
  for (
    const key of [
      "localCommit",
      "remoteCommit",
      "baseCommit",
      "workerSession",
      "targetBranch",
    ] as const
  ) {
    let reads = 0, prompts = 0, pushes = 0;
    const deps = {
      ...authority,
      snapshot: () => Promise.resolve({ ...snapshot, [key]: ++reads === 2 ? d : snapshot[key] }),
      isTerminal: () => true,
      confirm: () => {
        prompts++;
        return true;
      },
      push: () => {
        pushes++;
        return Promise.resolve(0);
      },
    };
    await rejected(() => guardedDirectorPush(prepared, true, deps));
    eq(prompts, 1);
    eq(pushes, 0);
  }
  let confirms = 0;
  await rejected(() =>
    guardedDirectorPush(prepared, true, {
      ...authority,
      snapshot: () => Promise.resolve(snapshot),
      isTerminal: () => false,
      confirm: () => {
        confirms++;
        return true;
      },
      push: () => Promise.resolve(0),
    })
  );
  eq(confirms, 0);
  await rejected(() =>
    guardedDirectorPush(prepared, true, {
      ...authority,
      humanRequest: () => Promise.reject(new Error("no direct user request")),
      snapshot: () => Promise.resolve(snapshot),
      isTerminal: () => true,
      confirm: () => {
        confirms++;
        return true;
      },
      push: () => Promise.resolve(0),
    })
  );
  eq(confirms, 0);
});

Deno.test("recorded force-push answer must match session, reply ID and timestamp before and after prompt", async () => {
  const matching: RepairPushSnapshot = {
    ...snapshot,
    recordedAnswer: { ...event },
  };
  let prompts = 0, pushes = 0;
  eq(
    await guardedDirectorPush(prepared, true, {
      ...authority,
      snapshot: () => Promise.resolve({ ...matching }),
      isTerminal: () => true,
      confirm: () => {
        prompts++;
        return true;
      },
      push: () => {
        pushes++;
        return Promise.resolve(0);
      },
    }),
    0,
  );
  eq([prompts, pushes], [1, 1]);

  // Mismatch in reply ID, session or timestamp refuses before displaying the terminal prompt.
  for (
    const bad of [
      { ...event, messageId: "human-2" },
      { ...event, sessionId: "other" },
      { ...event, timestamp: "2026-12-18T00:05:00Z" },
    ]
  ) {
    let seen = 0, pushed = 0;
    await rejected(() =>
      guardedDirectorPush(prepared, true, {
        ...authority,
        snapshot: () => Promise.resolve({ ...snapshot, recordedAnswer: bad }),
        isTerminal: () => true,
        confirm: () => {
          seen++;
          return true;
        },
        push: () => {
          pushed++;
          return Promise.resolve(0);
        },
      })
    );
    eq([seen, pushed], [0, 0]);
  }

  // If the current human message changes while waiting for terminal confirmation, abort without pushing.
  let reads = 0, afterPromptPushes = 0;
  await rejected(() =>
    guardedDirectorPush(prepared, true, {
      ...authority,
      humanRequest: () =>
        Promise.resolve(++reads === 1 ? event : { ...event, messageId: "human-later" }),
      snapshot: () => Promise.resolve({ ...matching }),
      isTerminal: () => true,
      confirm: () => true,
      push: () => {
        afterPromptPushes++;
        return Promise.resolve(0);
      },
    })
  );
  eq(afterPromptPushes, 0);
});

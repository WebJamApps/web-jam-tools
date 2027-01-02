import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  canonicalCodexInvocation,
  createHandoff,
  type RepairBinding,
  withTerraClaim,
} from "../src/fix-pr/terra_handoff.ts";
import { pendingCodexInvocation } from "../hooks/lib/codex_session_reader.ts";

const parent = "11111111-1111-1111-1111-111111111111";
const helper = "22222222-2222-2222-2222-222222222222";
const binding: RepairBinding = {
  parent,
  requestRef: "request-1",
  requestTime: "2026-12-31T12:00:00Z",
  helper,
  taskPath: "/root/terra_repair",
  repo: "Example/repo",
  pr: 12,
  branch: "feature",
  worktree: "/tmp/fixture",
  testedCommit: "a".repeat(40),
  remoteCommit: "b".repeat(40),
  baseBranch: "dev",
  testedBase: "c".repeat(40),
  requiresPane: false,
  checks: ["test passed"],
  commentPath: "/tmp/fixture-comment.md",
  preparedComment: "prepared comment",
};
const fixtureHome = "/fixture-home";
function transcript(
  input = canonicalCodexInvocation(binding, fixtureHome),
  result = false,
): string {
  const rows: unknown[] = [
    {
      type: "session_meta",
      timestamp: "2026-12-31T12:00:01Z",
      payload: {
        id: helper,
        originator: "codex-tui",
        thread_source: "subagent",
        source: {
          subagent: {
            thread_spawn: { parent_thread_id: parent, agent_path: binding.taskPath, depth: 1 },
          },
        },
      },
    },
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
    { type: "turn_context", payload: { turn_id: "turn", model: "gpt-6.1-terra", effort: "xhigh" } },
    {
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "functions.exec",
        call_id: "call",
        input,
        status: "completed",
      },
    },
  ];
  if (result) {
    rows.push({
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "call" },
    });
  }
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}
async function fixture(
  fn: (
    f: {
      root: string;
      context: (
        o?: Partial<Parameters<typeof withTerraClaim>[2]>,
      ) => Parameters<typeof withTerraClaim>[2];
      setText: (s: string) => Promise<void>;
    },
  ) => Promise<void>,
  initial: RepairBinding = binding,
) {
  const dir = await Deno.makeTempDir({ prefix: "terra-handoff-test-" });
  const root = `${dir}/state`,
    sessions = `${dir}/codex/sessions`,
    path = `${sessions}/rollout-${helper}.jsonl`;
  try {
    await Deno.mkdir(sessions, { recursive: true });
    const processRoot = `${dir}/proc`;
    for (const [pid, ppid] of [[Deno.pid, 1], [1234, Deno.pid]]) {
      await Deno.mkdir(`${processRoot}/${pid}`, { recursive: true });
      const fields = ["S", String(ppid), ...Array(17).fill("0"), "12345"];
      await Deno.writeTextFile(
        `${processRoot}/${pid}/stat`,
        `${pid} (fixture) ${fields.join(" ")}`,
      );
    }
    await Deno.writeTextFile(path, transcript());
    await createHandoff(root, initial);
    const env = (key: string) =>
      ({ CODEX_HOME: `${dir}/codex`, CODEX_THREAD_ID: helper, HOME: fixtureHome } as Record<
        string,
        string
      >)[key];
    const context = (o: Partial<Parameters<typeof withTerraClaim>[2]> = {}) => ({
      operation: "push" as const,
      thread: helper,
      env,
      processRoot,
      expires: 200,
      now: () => 100,
      verify: () => Promise.resolve({ ...initial }),
      verifyLauncherAndConsumer: (launcherPid: number, consumerPid: number) =>
        Promise.resolve(launcherPid === Deno.pid && consumerPid === 1234),
      ...o,
    });
    await fn({ root, context, setText: (s) => Deno.writeTextFile(path, s) });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
Deno.test("Terra handoff accepts one literal pending call regardless of status", async () => {
  await fixture(async ({ root, context }) => {
    await withTerraClaim(root, binding, context(), async ({ consume }) => {
      await consume(1234);
    });
    await assertRejects(
      () => withTerraClaim(root, binding, context(), () => Promise.resolve()),
      Error,
      "already reserved",
    );
  });
});
Deno.test("Terra handoff refuses changed request, heads, target, and input", async () => {
  await fixture(async ({ root, context, setText }) => {
    for (
      const changed of [
        { requestRef: "new-request" },
        { remoteCommit: "d".repeat(40) },
        { testedCommit: "e".repeat(40) },
        { branch: "other" },
        { preparedComment: "altered" },
      ]
    ) {
      await assertRejects(() =>
        withTerraClaim(
          root,
          binding,
          context({ verify: () => Promise.resolve({ ...binding, ...changed }) }),
          () => Promise.resolve(),
        )
      );
    }
    await setText(transcript(canonicalCodexInvocation(binding, fixtureHome) + " // changed"));
    await assertRejects(() => withTerraClaim(root, binding, context(), () => Promise.resolve()));
  });
});
Deno.test("Terra handoff permits a base-only advance and refuses completed calls", async () => {
  await fixture(async ({ root, context, setText }) => {
    await setText(transcript(undefined, true));
    await assertRejects(() => withTerraClaim(root, binding, context(), () => Promise.resolve()));
    await setText(transcript());
    await withTerraClaim(
      root,
      binding,
      context({ verify: () => Promise.resolve({ ...binding, testedBase: "f".repeat(40) }) }),
      async ({ consume }) => {
        await consume(1234);
      },
    );
  });
});
Deno.test("Terra handoff holds lock across a yield and serializes concurrent claims", async () => {
  await fixture(async ({ root, context }) => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withTerraClaim(root, binding, context(), async ({ consume }) => {
      entered();
      await waiting;
      await consume(1234);
    });
    await started;
    const second = withTerraClaim(root, binding, context(), () => Promise.resolve());
    release();
    await first;
    await assertRejects(() => second, Error, "already reserved");
  });
});
Deno.test("Terra handoff invalidates interrupted and expired claims", async () => {
  await fixture(async ({ root, context }) => {
    await withTerraClaim(root, binding, context(), () => Promise.resolve());
    await assertRejects(
      () => withTerraClaim(root, binding, context(), () => Promise.resolve()),
      Error,
      "already reserved",
    );
  });
  await fixture(async ({ root, context }) => {
    await assertRejects(() =>
      withTerraClaim(root, binding, context({ expires: 100 }), () => Promise.resolve())
    );
  });
});
Deno.test("Terra handoff rejects extra statements, duplicate calls and unreadable evidence", () => {
  const input = canonicalCodexInvocation(binding, fixtureHome);
  const call = (s: string) => pendingCodexInvocation(s, "fixture", "turn", "functions.exec", input);
  assertEquals(call(transcript()), "call");
  assertThrows(() => call(transcript(input + "; true")));
  assertThrows(() => call(transcript() + "{broken"));
  const duplicate = JSON.stringify({
    type: "response_item",
    payload: { type: "custom_tool_call", name: "functions.exec", call_id: "other", input },
  });
  assertThrows(() => call(transcript() + duplicate + "\n"));
});

Deno.test("Terra handoff refuses unproven consumers and pane claims", async () => {
  const paneBinding = { ...binding, requiresPane: true };
  await fixture(async ({ root, context }) => {
    await assertRejects(
      () => withTerraClaim(root, paneBinding, context(), () => Promise.resolve()),
      Error,
      "pane or recovery binding",
    );
  }, paneBinding);
  await fixture(async ({ root, context }) => {
    await assertRejects(
      () =>
        withTerraClaim(
          root,
          binding,
          context({ verifyLauncherAndConsumer: undefined }),
          async ({ consume }) => {
            await consume(1234);
          },
        ),
      Error,
      "consumer changed",
    );
  });
  await fixture(async ({ root, context }) => {
    await assertRejects(
      () =>
        withTerraClaim(root, binding, context(), async ({ consume }) => {
          await consume(Deno.pid);
        }),
      Error,
      "consumer changed",
    );
  });
});

Deno.test("Terra handoff refuses when the live turn ends before consumption", async () => {
  await fixture(async ({ root, context, setText }) => {
    await assertRejects(() =>
      withTerraClaim(root, binding, context(), async ({ consume }) => {
        const completed = {
          type: "event_msg",
          payload: { type: "task_complete", turn_id: "turn" },
        };
        await setText(transcript() + JSON.stringify(completed) + "\n");
        await consume(1234);
      })
    );
  });
});

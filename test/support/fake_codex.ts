/** The program behind `codex_exec_fixture.ts`. It runs without the repository's import map. */
import type { FakeCodex } from "./codex_exec_fixture.ts";

const home = Deno.env.get("CODEX_HOME")!;
const args = [...Deno.args];
await Deno.writeTextFile(
  `${home}/calls.jsonl`,
  JSON.stringify({
    args,
    cwd: Deno.cwd(),
    env: Object.fromEntries(
      ["CODEX_THREAD_ID", "CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "WJT_UNATTENDED"].map((
        name,
      ) => [name, Deno.env.get(name)]),
    ),
  }) + "\n",
  { append: true },
);
let fake: FakeCodex = {};
try {
  fake = JSON.parse(await Deno.readTextFile(`${home}/fake.json`));
} catch {
  // Nothing was asked for.
}
if (fake.silent) Deno.exit(fake.exitCode ?? 1);

const option = (name: string) => args[args.indexOf(name) + 1];
const words = args.slice(args.indexOf("--") + 1);
const resumed = args[1] === "resume" ? words[0] : undefined;
const id = resumed ?? crypto.randomUUID();
const prompt = fake.prompt ?? words.at(-1)!;
const cwd = fake.cwd ?? Deno.cwd();
const folder = `${home}/sessions/2026/12/24`;
await Deno.mkdir(folder, { recursive: true });
const path = `${folder}/rollout-2026-12-24T00-00-00-${id}.jsonl`;
const row = (type: string, payload: unknown) =>
  Deno.writeTextFile(
    path,
    JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + "\n",
    { append: true },
  );
const say = (event: unknown) => console.log(JSON.stringify(event));

if (!resumed) {
  await row("session_meta", {
    id,
    session_id: id,
    cwd,
    originator: "codex_exec",
    cli_version: "0.180.0",
    source: "exec",
    thread_source: "user",
    ...fake.meta,
  });
}
say({ type: "thread.started", thread_id: id });
if (fake.alsoNames) say({ type: "thread.started", thread_id: fake.alsoNames });
const end = fake.end ?? "complete";
for (let count = 0; count < (fake.turns ?? 1); count++) {
  const turn_id = crypto.randomUUID();
  await row("event_msg", { type: "task_started", turn_id });
  await row("turn_context", {
    turn_id,
    cwd,
    model: fake.model ?? option("--model"),
    effort: fake.effort ?? option("--effort"),
  });
  await row("event_msg", {
    type: "item_completed",
    thread_id: id,
    turn_id,
    item: {
      type: "UserMessage",
      id: crypto.randomUUID(),
      content: [{ type: "text", text: prompt, text_elements: [] }],
    },
  });
  if (fake.work) {
    await new Deno.Command("/bin/sh", { args: ["-c", fake.work], cwd }).output();
  }
  if (end === "wait") {
    await new Promise((done) => setTimeout(done, 60_000));
  } else if (end !== "never") {
    await row("event_msg", {
      type: end === "aborted" ? "turn_aborted" : "task_complete",
      turn_id,
      ...(end === "error"
        ? { error: { message: "limit", codex_error_info: "usage_limit_exceeded" } }
        : {}),
    });
  }
}
say({ type: "turn.completed" });
Deno.exit(fake.exitCode ?? (end === "complete" ? 0 : 1));

import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { invocationDigest } from "../src/director/invocation.ts";
import {
  addHandoffIntent,
  newRunRecord,
  recordHandoffOutcome,
  setAssignmentProgress,
} from "../src/director/record.ts";
import { saveRecord } from "../src/director/store.ts";

Deno.test("the production repair resolver permissions admit a verified checkout and reject a wrong handoff", async () => {
  const root = await Deno.makeTempDir({ prefix: "director-cli-" });
  try {
    const repo = Deno.cwd(),
      home = join(root, "home"),
      codex = join(root, "codex-home"),
      tree = join(root, "tree"),
      bin = join(root, "bin");
    const stateDir = join(home, ".local/state/web-jam-tools/director"),
      sessions = join(codex, "sessions/2026/12/18");
    await Promise.all([sessions, tree, bin].map((path) => Deno.mkdir(path, { recursive: true })));
    const coordinator = "aaaaaaaa-1111-4111-8111-111111111111",
      worker = "bbbbbbbb-2222-4222-8222-222222222222";
    const runId = "20261218T000000Z-12345678", stamp = "2026-12-18T00:00:00Z";
    for (
      const [id, model, source] of [[coordinator, "gpt-6.3-astra", "cli"], [
        worker,
        "gpt-6.1-terra",
        "exec",
      ]]
    ) {
      const rows = [
        {
          type: "session_meta",
          payload: { id, source, originator: source === "cli" ? "codex-tui" : "codex_exec" },
        },
        { type: "turn_context", payload: { model } },
      ];
      if (id === coordinator) {
        rows.push({
          type: "response_item",
          timestamp: stamp,
          payload: {
            type: "message",
            role: "user",
            id: "human",
            internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
            content: [{ type: "input_text", text: "$director urgent issues Owner/Repo" }],
          },
        } as never);
      }
      await Deno.writeTextFile(
        join(sessions, `rollout-${id}.jsonl`),
        rows.map((row) => JSON.stringify(row)).join("\n") + "\n",
      );
    }
    let record = newRunRecord({
      runId,
      scope: { kind: "urgent", repository: "Owner/Repo", goal: "repair" },
      coordinator: {
        sessionId: coordinator,
        author: "Codex — GPT-6.3 Astra",
        invocation: {
          messageId: "human",
          timestamp: stamp,
          digest: await invocationDigest("$director urgent issues Owner/Repo"),
        },
      },
      now: stamp,
    });
    record = addHandoffIntent(
      record,
      {
        repository: "Owner/Repo",
        number: 11,
        skill: "fix-pr",
        worker: { tool: "codex", model: "gpt-6.1-terra" },
      },
      "handoff",
      stamp,
    );
    record = recordHandoffOutcome(record, "Owner/Repo#11", "handoff", {
      reportedModel: "gpt-6.1-terra",
      sessionRef: worker,
    }, stamp);
    record = setAssignmentProgress(record, "Owner/Repo#11", "handoff", {
      worktree: tree,
      pullRequest: { number: 12 },
    });
    await saveRecord(record, { stateDir });
    await Deno.writeTextFile(
      join(bin, "git"),
      '#!/bin/sh\ncase "$1" in remote) echo https://github.com/Owner/Repo.git;; symbolic-ref) echo fix-pr/12;; *) exit 1;; esac\n',
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\nprintf '%s\\n' '${
        JSON.stringify({
          number: 12,
          state: "OPEN",
          headRefName: "feature",
          headRepository: { nameWithOwner: "Owner/Repo" },
          isCrossRepository: false,
        })
      }'\n`,
      { mode: 0o755 },
    );
    const fakeCodex = join(root, "codex");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeCodex);
    const fakeWorker = join(root, "fake-worker");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeWorker);
    const args = [
      "--director-run",
      runId,
      "--assignment",
      "Owner/Repo#11",
      "--handoff",
      "handoff",
      "--target",
      "Owner/Repo#12",
      "--repo-dir",
      tree,
    ];
    const configPath = join(root, "config.json"), resultPath = join(root, "result.json");
    await Deno.writeTextFile(
      configPath,
      JSON.stringify({
        repo,
        deno: await Deno.realPath(Deno.execPath()),
        worker: fakeWorker,
        workerScript: join(repo, "test/support/director_cli_worker.ts"),
        commands: [{ args }, { args: args.map((arg) => arg === "handoff" ? "wrong" : arg) }, {
          args,
          intermediate: true,
        }],
        env: {
          HOME: home,
          CODEX_HOME: codex,
          CODEX_THREAD_ID: coordinator,
          PATH: `${bin}:${Deno.env.get("PATH")}`,
          DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
        },
      }),
    );
    const launched = await new Deno.Command("bash", {
      args: [
        "-c",
        '"$1" run -A "$2" "$3" "$4" > /dev/null 2>&1 < /dev/null &',
        "fixture",
        fakeCodex,
        join(repo, "test/support/director_cli_parent.ts"),
        configPath,
        resultPath,
      ],
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals(launched.code, 0);
    let result = "";
    for (let attempt = 0; attempt < 200; attempt++) {
      try {
        result = await Deno.readTextFile(resultPath);
        break;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!result) throw new Error("The isolated CLI fixture did not finish");
    const [allowed, denied, inherited] = JSON.parse(result);
    assertEquals(allowed.code, 0, allowed.stderr);
    assertStringIncludes(allowed.stdout, '"number":12');
    assertEquals(denied.code, 1);
    assertStringIncludes(denied.stderr, "handoff");
    assertEquals(inherited.code, 1);
    assertStringIncludes(inherited.stderr, "not a direct Codex invocation");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

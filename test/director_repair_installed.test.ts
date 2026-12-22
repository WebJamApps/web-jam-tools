import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import {
  consumePrLaunch,
  recordAgyPrStart,
  recordOutcome,
  refreshPullRequestRun,
  startRun,
} from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("installed Director delivers a verified repair target once to its saved conversation", () =>
  withDirectorFixture(async (fx) => {
    const home = fx.env(SESSION_A).HOME, actual = fromFileUrl(new URL("../", import.meta.url));
    const root = join(home, "WebJamApps/web-jam-tools"), remote = join(fx.root, "remote.git");
    const checkout = join(fx.root, "repair"), bin = join(fx.root, "bin");
    const repository = "WebJamApps/web-jam-tools", number = 12;
    await Deno.mkdir(root, { recursive: true });
    await Deno.mkdir(bin, { recursive: true });
    const git = async (cwd: string, ...args: string[]) => {
      const result = await new Deno.Command("git", {
        args,
        cwd,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: "/dev/null",
        },
      }).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      return new TextDecoder().decode(result.stdout).trim();
    };
    await git(root, "init", "-b", "dev");
    await git(root, "config", "user.name", "Fixture");
    await git(root, "config", "user.email", "fixture@example.com");
    await Deno.writeTextFile(join(root, "base"), "base\n");
    await git(root, "add", "base");
    await git(root, "commit", "-m", "base");
    const base = await git(root, "rev-parse", "HEAD");
    await git(root, "checkout", "-b", "feature/pr-12");
    await Deno.writeTextFile(join(root, "feature"), "feature\n");
    await git(root, "add", "feature");
    await git(root, "commit", "-m", "feature");
    const head = await git(root, "rev-parse", "HEAD");
    await git(root, "checkout", "dev");
    await git(fx.root, "clone", "--bare", root, remote);
    await git(root, "remote", "add", "origin", remote);
    await git(root, "remote", "set-url", "--push", "origin", `git@github.com:${repository}.git`);
    await git(root, "worktree", "add", "-b", "fix-pr/12", checkout, "feature/pr-12");
    for (const name of ["scripts", "src", "hooks", "codex"]) {
      await Deno.symlink(join(actual, name), join(root, name));
    }
    for (const name of ["deno.json", "deno.lock"]) {
      await Deno.copyFile(join(actual, name), join(root, name));
    }
    await Deno.mkdir(join(root, "skills"));
    await Deno.symlink(join(actual, "skills/fix-labels"), join(root, "skills/fix-labels"));

    await fx.session(SESSION_A);
    fx.env(SESSION_A).TERM_SESSION_ID = "fixture-repair-terminal";
    const hookLog = join(fx.root, "agy-hooks.jsonl"),
      transcript = join(fx.root, "agy-transcript.jsonl");
    fx.env(SESSION_A).AGY_HOOK_RECORD_PATH = hookLog;
    await fx.invocation(SESSION_A, "prs web-jam-tools");
    const timestamp = new Date().toISOString();
    await Deno.writeTextFile(
      fx.sessionPath(SESSION_A),
      [
        {
          type: "response_item",
          timestamp,
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "list_agents",
            call_id: "fixture-list",
            arguments: "{}",
            status: "completed",
          },
        },
        {
          type: "response_item",
          timestamp,
          payload: {
            type: "function_call_output",
            call_id: "fixture-list",
            output: JSON.stringify({ agents: [{ agent_name: "/root", agent_status: "running" }] }),
          },
        },
      ].map((row) => JSON.stringify(row)).join("\n") + "\n",
      { append: true },
    );
    const stateDir = join(home, ".local/state/web-jam-tools/director");
    const options = fx.options(SESSION_A, { stateDir });
    const session = "fixture-repair-worker", model = "gemini-4-neon-high";
    await Deno.writeTextFile(
      transcript,
      JSON.stringify({
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        step_index: 1,
        content: "Waiting for verification.",
      }) + "\n",
    );
    await Deno.writeTextFile(
      hookLog,
      JSON.stringify({
        conversationId: session,
        modelName: "Gemini 4 Neon (High)",
        transcriptPath: transcript,
        cwd: checkout,
      }) + "\n",
    );
    const pr = {
      repository,
      number,
      title: "Repair fixture",
      state: "open" as const,
      draft: false,
      owner: "author",
      headRepository: repository,
      headBranch: "feature/pr-12",
      head,
      base,
      baseBranch: "dev",
    };
    const prs = {
      open: () => Promise.resolve([pr]),
      read: () => Promise.resolve(pr),
      baseTip: () => Promise.resolve(base),
    };
    const digest = await worktreeFingerprint(checkout);
    const source = {
      pullRequests: prs,
      inspect: () =>
        Promise.resolve({
          pullRequest: pr,
          currentBaseTip: base,
          activeAuthor: false,
          repairInProgress: false,
          repairAccess: "allowed" as const,
          branch: { head, baseTip: base, state: "behind" as const },
          version: { head, baseTip: base, state: "not-applicable" as const },
          review: {
            findings: { reviews: [], comments: [] },
            head,
            reviewedHead: head,
            baseTip: base,
            reviewedBaseTip: base,
            reviewer: "Astra",
            independent: true,
            checks: "passed" as const,
            mergeable: "clean" as const,
          },
        }),
      select: () =>
        Promise.resolve({
          eligible: true,
          workerSettingsVerified: true,
          contributors: ["Terra"],
          model,
          skill: "fix-pr" as const,
          action: "repair-base" as const,
          reviewer: "Astra",
          reason: "Repair the base",
        }),
      checkout: () => Promise.resolve(digest),
      stopped: () => Promise.resolve(true),
    };
    const run = await startRun({ kind: "prs", repository, goal: "PR repairs" }, options);
    await refreshPullRequestRun(run.runId, prs, options);
    const handoff = await preparePrHandoff(
      run.runId,
      {
        repository,
        number,
        skill: "fix-pr",
        worker: { tool: "agy", model, effort: "high" },
        worktree: checkout,
        instructions: "Repair the target.",
      },
      source,
      options,
    );
    const initial = await readRun(run.runId, options);
    assert("record" in initial);
    await consumePrLaunch(
      run.runId,
      handoff.key,
      handoff.handoffId,
      "agy",
      model,
      initial.record.assignments[0].prAction!,
      options,
    );
    await recordAgyPrStart(
      run.runId,
      handoff.key,
      handoff.handoffId,
      session,
      model,
      options,
      checkout,
    );
    await recordOutcome(run.runId, handoff.key, handoff.handoffId, {
      reportedModel: model,
      sessionRef: session,
      observedEffort: "high",
      turnStatus: "finished",
    }, options);

    const raw = {
      number,
      title: pr.title,
      state: "open",
      draft: false,
      merged_at: null,
      user: { login: "author" },
      head: { sha: head, ref: pr.headBranch, repo: { full_name: repository } },
      base: { sha: base, ref: "dev", repo: { full_name: repository } },
    };
    const details = {
      number,
      state: "OPEN",
      headRefName: pr.headBranch,
      headRefOid: head,
      headRepository: { nameWithOwner: repository },
      baseRefName: "dev",
      baseRefOid: base,
      isCrossRepository: false,
    };
    const responses = join(fx.root, "responses.json");
    await Deno.writeTextFile(responses, JSON.stringify({ raw, details, base }));
    await Deno.writeTextFile(
      join(bin, "gh"),
      `#!/bin/sh\ncase "$*" in\n *"pulls/12"*) jq -c .raw '${responses}' ;;\n *"commits/dev"*) jq -c '{sha:.base}' '${responses}' ;;\n *"pr view 12"*) jq -c .details '${responses}' ;;\n *) exit 1 ;;\nesac\n`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const calls = join(fx.root, "deliveries");
    await Deno.writeTextFile(
      join(bin, "agy"),
      `#!/usr/bin/env bash\nif [ "$1" = usage ]; then printf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":1,"reset_time":null},{"window":"5h","remaining_fraction":1,"reset_time":null}]}]}}}'; exit 0; fi\n[ -z "\${DIRECTOR_AGY_REPAIR_NONCE:-}" ] || exit 89\njq -e --arg key '${handoff.key}' '.assignments[] | select(.key == $key) | .continuation.external and .continuation.launchRoute.started == true' '${stateDir}/runs/${run.runId}/state.json' >/dev/null || exit 88\nwhile [ "$#" -gt 0 ]; do if [ "$1" = '-p' ]; then shift; prompt="$1"; break; fi; shift; done\nprintf '%s\\n' delivery >> '${calls}'\njq -cn --arg prompt "$prompt" '{source:"USER_EXPLICIT",type:"USER_INPUT",step_index:2,content:$prompt}' >> '${transcript}'\njq -cn '{source:"MODEL",type:"PLANNER_RESPONSE",status:"DONE",step_index:3,content:"Target received."}' >> '${transcript}'\njq -cn --arg cwd "$PWD" '{event:"init",conversation_id:"${session}",init:{model:"${model}",cwd:$cwd,permission_mode:"request-review"}}'\njq -cn '{event:"result",result:{conversation_id:"${session}",status:"SUCCESS"}}'\n`,
      { mode: 0o755 },
    );
    const fakeCodex = join(bin, "codex");
    await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeCodex);
    const parent = fromFileUrl(new URL("./support/director_entry_parent.ts", import.meta.url));
    async function execute(name: string) {
      const result = join(fx.root, name);
      const launched = await new Deno.Command("setsid", {
        args: [
          "-f",
          fakeCodex,
          "run",
          "-A",
          parent,
          root,
          result,
          "deliver-repair-target",
          run.runId,
          handoff.key,
          handoff.handoffId,
        ],
        cwd: root,
        clearEnv: true,
        env: {
          ...fx.env(SESSION_A),
          PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
          DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
          DIRECTOR_TEST_DETACHED: "1",
        },
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      assertEquals(launched.code, 0);
      for (let i = 0; i < 200; i++) {
        try {
          return JSON.parse(await Deno.readTextFile(result)) as {
            code: number;
            stderr: string;
            stdout: string;
          };
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      throw new Error("installed delivery did not finish");
    }
    const result = await execute("result.json");
    assertEquals(result.code, 0, result.stderr);
    assertEquals(await Deno.readTextFile(calls), "delivery\n");
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals(saved.record.assignments[0].continuation?.launchRoute?.started, true);
    assertEquals(saved.record.assignments[0].continuation?.outcome?.status, "observed");
    const replay = await execute("replay.json");
    assertEquals(replay.code === 0, false);
    assertEquals(await Deno.readTextFile(calls), "delivery\n");
  }));

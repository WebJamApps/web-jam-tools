import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { preparePrHandoff } from "../src/director/pr_handoff.ts";
import { attestPrAttribution, challengePrAttribution } from "../src/director/pr_attribution.ts";
import { refreshPullRequestRun, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

for (
  const scenario of [
    "verified session",
    "lost response",
    "busy checkout",
    "unrelated caller",
    "wrong challenge",
    "wrapper exit",
  ]
) {
  const busy = scenario === "busy checkout";
  const verified = scenario === "verified session";
  const permitted = verified || scenario === "lost response";
  Deno.test(
    `installed Antigravity PR launch and denied replay with ${scenario}`,
    () =>
      withDirectorFixture(async (fx) => {
        const home = fx.env(SESSION_A).HOME;
        const installed = join(home, "WebJamApps/web-jam-tools");
        const actual = fromFileUrl(new URL("../", import.meta.url));
        const repository = "WebJamApps/web-jam-tools";
        const bin = join(fx.root, "bin"), origin = join(fx.root, "repository");
        const checkout = join(fx.root, "review-checkout");
        await Deno.mkdir(installed, { recursive: true });
        await Deno.mkdir(bin, { recursive: true });
        await Deno.mkdir(origin, { recursive: true });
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
        for (const dir of [installed, origin]) {
          await git(dir, "init", "-b", "dev");
          await git(dir, "config", "user.name", "Fixture");
          await git(dir, "config", "user.email", "fixture@example.com");
          await Deno.writeTextFile(join(dir, "README"), `base ${dir}\n`);
          await git(dir, "add", "README");
          await git(dir, "commit", "-m", "base");
          await git(dir, "remote", "add", "origin", `git@github.com:${repository}.git`);
        }
        const base = await git(origin, "rev-parse", "HEAD");
        await git(origin, "worktree", "add", "-b", "feature/pr-12", checkout, "dev");
        await Deno.writeTextFile(join(checkout, "change"), "review\n");
        await git(checkout, "add", "change");
        await git(checkout, "commit", "-m", "feature");
        const head = await git(checkout, "rev-parse", "HEAD");
        for (const name of ["scripts", "src", "hooks", "codex"]) {
          await Deno.symlink(join(actual, name), join(installed, name));
        }
        for (const name of ["deno.json", "deno.lock"]) {
          await Deno.copyFile(join(actual, name), join(installed, name));
        }
        await Deno.mkdir(join(installed, "skills"));
        await Deno.symlink(join(actual, "skills/fix-labels"), join(installed, "skills/fix-labels"));
        const designDir = join(home, "Dropbox/web-jam-llms/Token_Savings");
        await Deno.mkdir(designDir, { recursive: true });
        await Deno.writeTextFile(
          join(designDir, "model-tier-order-design-2026-10-02.md"),
          "## The tier order\n\n**Luna = Haiku → Terra = Sonnet → Sol = Opus → Helium → Neon → Carbon → Astra → Fable**\n\n## Next\n",
        );

        await fx.session(SESSION_A);
        fx.env(SESSION_A).TERM_SESSION_ID = "fixture-pr-terminal";
        await fx.invocation(SESSION_A, "prs web-jam-tools");
        const at = new Date().toISOString();
        await Deno.writeTextFile(
          fx.sessionPath(SESSION_A),
          [
            JSON.stringify({
              type: "response_item",
              timestamp: at,
              payload: {
                type: "function_call",
                namespace: "collaboration",
                name: "list_agents",
                call_id: "fixture-list",
                arguments: "{}",
                status: "completed",
              },
            }),
            JSON.stringify({
              type: "response_item",
              timestamp: at,
              payload: {
                type: "function_call_output",
                call_id: "fixture-list",
                output: JSON.stringify({
                  agents: [{ agent_name: "/root", agent_status: "running" }],
                }),
              },
            }),
          ].join("\n") + "\n",
          { append: true },
        );
        const stateDir = join(home, ".local/state/web-jam-tools/director");
        const options = fx.options(SESSION_A, { stateDir });
        const pr = {
          repository,
          number: 12,
          title: "Fixture PR",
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
        const run = await startRun({ kind: "prs", repository, goal: "PRs" }, options);
        await refreshPullRequestRun(run.runId, prs, options);
        const ref = { repo: repository, number: 12 };
        const body = "🤖 Work by Codex — GPT-6.1 Terra";
        const attribution = {
          read: () =>
            Promise.resolve({
              ref,
              head,
              baseBranch: "dev",
              baseTip: base,
              body,
              commits: [head],
              comments: [],
            }),
          label: () => Promise.resolve("Terra"),
        };
        const challenge = await challengePrAttribution(run.runId, ref, options, attribution);
        await attestPrAttribution(
          run.runId,
          ref,
          {
            digest: challenge.digest,
            contributors: [{ commit: head, source: "body", model: "Terra" }],
          },
          options,
          attribution,
        );
        const model = "gemini-4-neon-high", digest = await worktreeFingerprint(checkout);
        const source = {
          pullRequests: prs,
          inspect: () =>
            Promise.resolve({
              pullRequest: pr,
              currentBaseTip: base,
              activeAuthor: false,
              repairInProgress: false,
              repairAccess: "allowed" as const,
              branch: { head, baseTip: base, state: "current" as const },
              version: { head, baseTip: base, state: "not-applicable" as const },
              review: {
                findings: { reviews: [], comments: [] },
                head,
                reviewedHead: "",
                baseTip: base,
                reviewedBaseTip: "",
                reviewer: "",
                independent: null,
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
              skill: "pr-review" as const,
              action: "review" as const,
              reviewer: "neon",
              reason: "Independent reviewer",
            }),
          checkout: () => Promise.resolve(digest),
          stopped: () => Promise.resolve(true),
        };
        const handoff = await preparePrHandoff(
          run.runId,
          {
            repository,
            number: 12,
            skill: "pr-review",
            worker: { tool: "agy", model, effort: "high" },
            worktree: checkout,
            instructions: "Review independently.",
          },
          source,
          options,
        );

        const raw = {
          number: 12,
          title: pr.title,
          state: "open",
          draft: false,
          merged_at: null,
          user: { login: "author" },
          head: { sha: head, ref: pr.headBranch, repo: { full_name: repository } },
          base: { sha: base, ref: "dev", repo: { full_name: repository } },
        };
        const details = {
          number: 12,
          state: "OPEN",
          headRefName: pr.headBranch,
          headRefOid: head,
          headRepository: { nameWithOwner: repository },
          baseRefName: "dev",
          baseRefOid: base,
          body,
          commits: [{ oid: head }],
          comments: [],
          reviews: [],
          mergeable: "MERGEABLE",
          statusCheckRollup: [{
            __typename: "CheckRun",
            name: "build",
            status: "COMPLETED",
            conclusion: "SUCCESS",
          }],
        };
        const compare = {
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: "ahead",
          commits: [{ sha: head }],
          total_commits: 1,
        };
        const responses = join(fx.root, "responses.json");
        await Deno.writeTextFile(
          responses,
          JSON.stringify({ raw, details, compare, base, repository }),
        );
        const ghCalls = join(fx.root, "gh-calls");
        await Deno.writeTextFile(ghCalls, "");
        await Deno.writeTextFile(
          join(bin, "gh"),
          `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${ghCalls}'
case "$*" in
  *"pulls?state=open"*) jq -c '[[.raw]]' '${responses}' ;;
  *"pulls/12"*) jq -c .raw '${responses}' ;;
  *"commits/dev"*) jq -c '{sha:.base}' '${responses}' ;;
  *"compare/"*) jq -c .compare '${responses}' ;;
  *"pr view 12"*) jq -c .details '${responses}' ;;
  *"api repos/WebJamApps/web-jam-tools --method GET"*) printf '%s\\n' '{"permissions":{"push":true}}' ;;
  *) exit 1 ;;
esac
`,
          { mode: 0o755 },
        );
        const calls = join(fx.root, "provider-calls");
        await Deno.writeTextFile(
          join(bin, "agy"),
          `#!/usr/bin/env bash
if [ "$1" = usage ]; then printf '%s\\n' '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":1,"reset_time":null},{"window":"5h","remaining_fraction":1,"reset_time":null}]}]}}}'; exit 0; fi
if IFS= read -r -n1 extra; then exit 89; fi
jq -e --arg key '${handoff.key}' '.assignments[] | select(.key == $key) | .prAction.launchConsumed == true' '${stateDir}/runs/${run.runId}/state.json' >/dev/null || exit 88
printf '%s\\n' start >> '${calls}'
# Simulate a provider returning the same status as a refused caller after the durable start.
${verified ? "" : "exit 77"}
printf '%s\\n' '{"event":"init","conversation_id":"fixture-session","init":{"cwd":"${checkout}","model":"${model}","permission_mode":"request-review"}}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"fixture-session","status":"SUCCESS"}}'
`,
          { mode: 0o755 },
        );
        const busyWorker = busy
          ? new Deno.Command(Deno.execPath(), {
            args: [
              "eval",
              "await new Promise(() => setInterval(() => {}, 1000));",
              "--",
              "--conversation",
              "fixture-busy",
            ],
            cwd: checkout,
            stdin: "null",
            stdout: "null",
            stderr: "null",
          }).spawn()
          : undefined;
        try {
          await Deno.writeTextFile(
            join(bin, "pgrep"),
            busyWorker ? `#!/bin/sh\nprintf '%s\\n' '${busyWorker.pid}'\n` : "#!/bin/sh\nexit 1\n",
            { mode: 0o755 },
          );
          const guardCalls = join(fx.root, "guard-calls");
          const deno = await Deno.realPath(Deno.execPath());
          const interrupt = scenario === "wrapper exit"
            ? "exit 1"
            : scenario === "unrelated caller"
            ? `'${deno}' "$@"; exit $?`
            : scenario === "wrong challenge"
            ? `printf '%036d' 0 | '${deno}' "$@"; exit $?`
            : "";
          await Deno.writeTextFile(
            join(bin, "deno"),
            `#!/bin/sh
case "$*" in *agy_pr_guard.ts*)
  printf '%s\\n' guard >> '${guardCalls}'
  ${interrupt}
  ;;
esac
exec '${deno}' "$@"
`,
            { mode: 0o755 },
          );
          const fakeCodex = join(bin, "codex");
          await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeCodex);
          const parent = fromFileUrl(
            new URL("./support/director_entry_parent.ts", import.meta.url),
          );
          const execute = async (result: string, recover = false) => {
            const launched = await new Deno.Command("setsid", {
              args: [
                "-f",
                fakeCodex,
                "run",
                "-A",
                parent,
                installed,
                result,
                recover ? "reconcile-held" : "launch-pr",
                run.runId,
                handoff.key,
                ...recover ? [] : [handoff.handoffId, handoff.prompt],
              ],
              cwd: installed,
              clearEnv: true,
              env: {
                ...fx.env(SESSION_A),
                PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
                DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
                AGY_HOOK_RECORD_PATH: "off",
                DIRECTOR_TEST_DETACHED: "1",
              },
              stdin: "null",
              stdout: "null",
              stderr: "null",
            }).output();
            assertEquals(launched.code, 0);
            let output: { code: number; stderr: string; stdout: string } | undefined;
            for (let i = 0; i < 200 && !output; i++) {
              try {
                output = JSON.parse(await Deno.readTextFile(result));
              } catch {
                await new Promise((resolve) => setTimeout(resolve, 100));
              }
            }
            assert(output, "installed command did not finish");
            return output;
          };
          const output = await execute(join(fx.root, "result.json"));
          assertEquals(
            output.code,
            0,
            `${output.stderr}\nGH calls:\n${await Deno.readTextFile(ghCalls)}`,
          );
          assertEquals(await Deno.readTextFile(guardCalls), "guard\n");
          const saved = await readRun(run.runId, options);
          assert("record" in saved);
          const attempt = saved.record.assignments[0].handoffs[0];
          assert(attempt.agyPrRoute);
          if (!permitted) {
            assertEquals(saved.record.assignments[0].prAction?.launchConsumed, undefined);
            const reason = attempt.launchRefusal?.reason;
            assert(
              reason?.includes(
                busy
                  ? "already running"
                  : scenario === "wrapper exit"
                  ? "before the launch guard"
                  : "verify the Director caller",
              ),
            );
            assertEquals(JSON.parse(output.stdout).launchRefusal, reason);
            assertEquals(saved.record.recoveryHolds, [handoff.key.toLowerCase()]);
            assertEquals(await Deno.stat(calls).then(() => true).catch(() => false), false);
          } else {
            assertEquals(saved.record.assignments[0].prAction?.launchConsumed, true);
            assertEquals(attempt.launchRefusal, undefined);
            assertEquals(saved.record.assignments[0].status, verified ? "dispatched" : "uncertain");
            if (verified) {
              assertEquals(attempt.started?.sessionRef, "fixture-session");
              assertEquals(attempt.outcome?.turnStatus, "finished");
            } else {
              assertEquals(attempt.outcome?.exitCode, 77);
            }
            assertEquals(await Deno.readTextFile(calls), "start\n");
          }
          const replay = await execute(join(fx.root, "replay.json"));
          assertEquals(replay.code === 0, false);
          const recoveries = await Promise.all(
            [1, 2].map((i) => execute(join(fx.root, `recovery-${i}.json`), true)),
          );
          const recoverable = !busy && !permitted;
          assertEquals(
            recoveries.filter((r) => r.code === 0).length,
            recoverable ? 1 : 0,
            recoveries.map((r) => r.stderr.trim().split("\n").at(-1)).join("\n"),
          );
          const after = await readRun(run.runId, options);
          assert("record" in after);
          assertEquals(after.record.prRecoveryDecisions?.length ?? 0, recoverable ? 1 : 0);
          assertEquals(after.record.recoveryHolds?.length ?? 0, recoverable || verified ? 0 : 1);
          assertEquals(await Deno.readTextFile(guardCalls), "guard\n");
          if (permitted) assertEquals(await Deno.readTextFile(calls), "start\n");
          else assertEquals(await Deno.stat(calls).then(() => true).catch(() => false), false);
        } finally {
          if (busyWorker) {
            try {
              busyWorker.kill("SIGTERM");
            } catch { /* already exited */ }
            await busyWorker.status;
          }
        }
      }),
  );
}

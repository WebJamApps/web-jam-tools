import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import {
  claimAssignment,
  recordAnswer,
  recordAssignmentProgress,
  recordOutcome,
  recordQuestion,
  startRun,
} from "../src/director/run.ts";
import { attestEpic, challengeEpic } from "../src/director/epic_assessment.ts";
import { INSTALLED_TIER_ORDER } from "./support/model_label_cases.ts";
import { worktreeFingerprint } from "../src/director/progress.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import type { TrustedLaunchTrace } from "../src/director/recovery.ts";
import {
  ASTRA_MODEL,
  EPIC_SCOPE,
  HUMAN_META,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const REPO = "WebJamApps/web-jam-tools";
const NEON = "gemini-4-neon-high";

function rolloutWithLiveListingAndCapacity(
  sessionId: string,
  invocationArgs: string,
): string {
  const now = new Date();
  const iso = now.toISOString();
  const reset5h = Math.floor((now.getTime() + 4 * 3600_000) / 1000);
  const resetWeekly = Math.floor((now.getTime() + 6 * 86400_000) / 1000);
  return [
    JSON.stringify({ type: "session_meta", payload: { id: sessionId, ...HUMAN_META } }),
    JSON.stringify({ type: "turn_context", payload: { model: ASTRA_MODEL } }),
    JSON.stringify({
      type: "response_item",
      timestamp: iso,
      payload: {
        type: "message",
        role: "user",
        id: crypto.randomUUID(),
        internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
        content: [{ type: "input_text", text: `$director ${invocationArgs}` }],
      },
    }),
    JSON.stringify({
      type: "event_msg",
      timestamp: iso,
      payload: {
        type: "token_count",
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 10, window_minutes: 300, resets_at: reset5h },
          secondary: { used_percent: 15, window_minutes: 10_080, resets_at: resetWeekly },
        },
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: iso,
      payload: {
        type: "function_call",
        namespace: "collaboration",
        name: "list_agents",
        status: "completed",
        call_id: `list-${crypto.randomUUID()}`,
        arguments: "{}",
      },
    }),
    JSON.stringify({
      type: "response_item",
      timestamp: iso,
      payload: {
        type: "function_call_output",
        call_id: "",
        output: JSON.stringify({
          agents: [{ agent_name: "/root", agent_status: "running" }],
        }),
      },
    }),
  ].map((line, idx, arr) => {
    if (idx === arr.length - 1) {
      const prev = JSON.parse(arr[idx - 1]);
      const curr = JSON.parse(line);
      curr.payload.call_id = prev.payload.call_id;
      return JSON.stringify(curr);
    }
    return line;
  }).join("\n") + "\n";
}

const runInstalledContinuationTrial = (launchMode: "single" | "pair") =>
  withDirectorFixture(async (fx) => {
    const repoRoot = await Deno.realPath(fromFileUrl(new URL("..", import.meta.url)));
    const home = join(fx.root, "home");
    const stateDir = join(home, ".local", "state", "web-jam-tools", "director");
    const codexHome = join(home, ".codex");
    const sessionDir = join(codexHome, "sessions", "2026", "12", "21");
    const bin = join(fx.root, "bin");
    const bare = join(fx.root, "origin.git");
    const mainRepo = join(fx.root, "main-repo");
    const worktree = `/tmp/agy-worktrees/DirectorInstalled-${
      crypto.randomUUID().replaceAll("-", "").slice(0, 12)
    }`;
    const otherCheckout = join(fx.root, "unrelated-agy-checkout");
    await Deno.mkdir(join(home, "WebJamApps"), { recursive: true });
    await Deno.mkdir(sessionDir, { recursive: true });
    await Deno.mkdir(bin, { recursive: true });
    await Deno.mkdir(bare, { recursive: true });
    await Deno.mkdir(mainRepo, { recursive: true });
    await Deno.mkdir(otherCheckout, { recursive: true });
    await Deno.mkdir("/tmp/agy-worktrees", { recursive: true });
    await Deno.symlink(repoRoot, join(home, "WebJamApps", "web-jam-tools"));

    const git = (cwd: string, args: string[]) =>
      new Deno.Command("git", {
        args,
        cwd,
        env: {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: "/dev/null",
        },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();

    let unrelatedProc: Deno.ChildProcess | undefined;
    try {
      // Set up disposable local bare origin + worktree under /tmp/agy-worktrees with agy/2438-* branch.
      assert((await git(bare, ["init", "--bare", "-b", "dev"])).success);
      assert((await git(mainRepo, ["init", "-b", "dev"])).success);
      assert((await git(mainRepo, ["config", "user.name", "Fixture"])).success);
      assert((await git(mainRepo, ["config", "user.email", "fixture@example.com"])).success);
      await Deno.writeTextFile(join(mainRepo, "README.md"), "fixture\n");
      assert((await git(mainRepo, ["add", "README.md"])).success);
      assert((await git(mainRepo, ["commit", "-m", "init"])).success);
      assert(
        (await git(mainRepo, ["remote", "add", "origin", `https://github.com/${REPO}.git`]))
          .success,
      );
      assert((await git(mainRepo, ["push", bare, "dev:refs/heads/dev"])).success);
      assert(
        (await git(mainRepo, ["worktree", "add", "-b", "agy/2438-fixture", worktree])).success,
      );

      const branchRef = "refs/heads/agy/2438-fixture";
      assert((await git(bare, ["update-ref", branchRef, "refs/heads/dev"])).success);
      assert((await git(worktree, ["commit", "--allow-empty", "-m", "Unpublished work"])).success);

      // Route `git ls-remote origin ...` and `git push ...` offline to the local bare repo while keeping `git remote get-url origin` intact.
      const realGit = new TextDecoder().decode(
        (await new Deno.Command("which", { args: ["git"], stdout: "piped" }).output()).stdout,
      ).trim();
      const gitPushesLog = join(fx.root, "git-pushes.log");
      const remoteFailFile = join(fx.root, "git-ls-remote-fail");
      await Deno.writeTextFile(gitPushesLog, "");
      await Deno.writeTextFile(
        join(bin, "git"),
        `#!/usr/bin/env bash
set -eu
args=("$@")
idx=0
while [ "$idx" -lt "\${#args[@]}" ]; do
  case "\${args[$idx]}" in
    -C|-c|--git-dir|--work-tree|--namespace|--config-env) idx=$((idx + 2)) ;;
    -*) idx=$((idx + 1)) ;;
    *) break ;;
  esac
done
sub="\${args[$idx]:-}"
if [ "$sub" = "ls-remote" ]; then
  if [ -f '${remoteFailFile}' ]; then
    exit 1
  fi
  rewritten=()
  replaced=0
  for ((i=0; i<\${#args[@]}; i++)); do
    if [ "$i" -gt "$idx" ] && [ "$replaced" -eq 0 ] && [ "\${args[$i]}" = "origin" ]; then
      rewritten+=('${bare}')
      replaced=1
    else
      rewritten+=("\${args[$i]}")
    fi
  done
  exec '${realGit}' "\${rewritten[@]}"
fi
if [ "$sub" = "push" ]; then
  printf '%s\\n' "$*" >> '${gitPushesLog}'
  rewritten=()
  replaced=0
  after_dd=0
  for ((i=0; i<\${#args[@]}; i++)); do
    arg="\${args[$i]}"
    if [ "$i" -gt "$idx" ]; then
      if [ "$after_dd" -eq 0 ] && { [ "$arg" = "--repo" ] || [[ "$arg" == --repo=* ]]; }; then
        echo "Refused --repo git push in installed test stub: $*" >&2
        exit 97
      fi
      if [ "$after_dd" -eq 0 ] && [ "$arg" = "--" ]; then
        after_dd=1
        rewritten+=("$arg")
        continue
      fi
      if [ "$replaced" -eq 0 ] && { [ "$after_dd" -eq 1 ] || [[ "$arg" != -* ]]; }; then
        if [ "$arg" = "origin" ]; then
          rewritten+=('${bare}')
          replaced=1
          continue
        elif [ "$arg" = '${bare}' ]; then
          rewritten+=("$arg")
          replaced=1
          continue
        else
          echo "Refused unredirected git push in installed test stub: $*" >&2
          exit 97
        fi
      fi
    fi
    rewritten+=("$arg")
  done
  if [ "$replaced" -ne 1 ]; then
    echo "Refused unredirected git push in installed test stub: $*" >&2
    exit 97
  fi
  exec '${realGit}' "\${rewritten[@]}"
fi
exec '${realGit}' "$@"
`,
        { mode: 0o755 },
      );
      const readBareRefSnapshot = async () =>
        new TextDecoder().decode(
          (await git(bare, ["for-each-ref", "--format=%(refname) %(objectname)"])).stdout,
        ).trim().split("\n").filter(Boolean);
      const initialBareRefs = await readBareRefSnapshot();
      assertEquals(initialBareRefs.length, 2);

      const transcript = join(home, ".gemini", "transcript-2438.jsonl");
      const hookRecord = join(fx.root, "agy-hook-invocations.jsonl");
      await Deno.mkdir(join(home, ".gemini"), { recursive: true });
      const writePriorTranscript = async () => {
        await Deno.writeTextFile(
          transcript,
          JSON.stringify({
            type: "PLANNER_RESPONSE",
            source: "MODEL",
            status: "DONE",
            step_index: 2,
            created_at: "2026-12-21T00:09:00Z",
            content: "Initial pause",
          }) + "\n",
        );
      };
      await writePriorTranscript();
      await Deno.writeTextFile(
        hookRecord,
        JSON.stringify({
          conversationId: "conv-neon-installed",
          modelName: NEON,
          transcriptPath: transcript,
          cwd: worktree,
        }) + "\n",
      );

      // Fake gh logs any write calls so we can prove 0 issue edits and 0 pushes!
      const ghWritesLog = join(fx.root, "gh-writes.log");
      await Deno.writeTextFile(ghWritesLog, "");
      await Deno.writeTextFile(
        join(bin, "gh"),
        `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "issue" ] && [ "\${2:-}" = "edit" ]; then
  printf '%s\\n' "$*" >> '${ghWritesLog}'
  exit 0
fi
if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "list" ]; then
  printf '[]\\n'
  exit 0
fi
if [ "\${1:-}" = "api" ] && [ "\${2:-}" = "repos/WebJamApps/web-jam-tools/issues/2352" ]; then
  printf '{"repository_url":"https://api.github.com/repos/WebJamApps/web-jam-tools","number":2352,"title":"Director Epic","body":"${
          join(home, "Dropbox", "web-jam-llms", "epic-design.md")
        }","state":"open","type":{"name":"Epic"},"labels":[],"issue_field_values":[],"sub_issues_summary":{"total":1,"completed":0,"percent_completed":0},"issue_dependencies_summary":{"blocked_by":0,"total_blocked_by":0,"blocking":0,"total_blocking":0}}\\n'
  exit 0
fi
if [ "\${1:-}" = "api" ] && [[ "\${2:-}" == "repos/WebJamApps/web-jam-tools/issues/2352/sub_issues"* ]]; then
  printf '[[{"repository_url":"https://api.github.com/repos/WebJamApps/web-jam-tools","number":2438,"title":"Recover issue work","body":"","state":"open","type":{"name":"Task"},"labels":[{"name":"Neon"}],"issue_field_values":[{"issue_field_name":"Priority","single_select_option":{"id":1,"name":"High"},"value":1}],"sub_issues_summary":{"total":0,"completed":0,"percent_completed":0},"issue_dependencies_summary":{"blocked_by":0,"total_blocked_by":0,"blocking":0,"total_blocking":0}}]]\\n'
  exit 0
fi
if [ "\${1:-}" = "api" ] && [ "\${2:-}" = "repos/WebJamApps/web-jam-tools/issues/2438" ]; then
  printf '{"repository_url":"https://api.github.com/repos/WebJamApps/web-jam-tools","number":2438,"title":"Recover issue work","body":"","state":"open","type":{"name":"Task"},"labels":[{"name":"Neon"}],"issue_field_values":[{"issue_field_name":"Priority","single_select_option":{"id":1,"name":"High"},"value":1}],"sub_issues_summary":{"total":0,"completed":0,"percent_completed":0},"issue_dependencies_summary":{"blocked_by":0,"total_blocked_by":0,"blocking":0,"total_blocking":0}}\\n'
  exit 0
fi
if [ "\${1:-}" = "api" ] && [[ "$*" == *"--paginate"* ]]; then
  printf '[[]]\\n'
  exit 0
fi
printf '[]\\n'
`,
        { mode: 0o755 },
      );

      // Fake agy provider controlled via mode file; verifies env scrubbing and records every provider call.
      const agyModeFile = join(fx.root, "agy-mode");
      const agyCallsLog = join(fx.root, "agy-calls.log");
      await Deno.writeTextFile(agyModeFile, "success");
      await Deno.writeTextFile(agyCallsLog, "");
      const futureIso = new Date(Date.now() + 3 * 3600_000).toISOString();
      await Deno.writeTextFile(
        join(bin, "agy"),
        `#!/bin/bash
set -eu
if [ "\${1:-}" = "usage" ]; then
  cat <<'JSON'
{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"weekly","remaining_fraction":0.9,"reset_time":"${futureIso}"},{"window":"5h","remaining_fraction":0.9,"reset_time":"${futureIso}"}]},{"name":"Claude and GPT models","buckets":[{"window":"weekly","remaining_fraction":0.9,"reset_time":"${futureIso}"},{"window":"5h","remaining_fraction":0.9,"reset_time":"${futureIso}"}]}]}}}
JSON
  exit 0
fi
if [ "\${1:-}" = "--sleep-unrelated" ]; then
  sleep 60
  exit 0
fi
[ -z "\${DIRECTOR_RESUME_TOKEN:-}" ] || exit 51
[ -z "\${DIRECTOR_FAKE_SECRET:-}" ] || exit 50
model=""
conv=""
prompt=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --model) model="$2"; shift 2 ;;
    --conversation) conv="$2"; shift 2 ;;
    -p) prompt="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf '%s\\t%s\\t%s\\n' "$model" "$conv" "$prompt" >> '${agyCallsLog}'
mode=$(cat '${agyModeFile}')
next_step=$(wc -l < '${transcript}')
user_step=$((next_step + 10))
model_step=$((next_step + 11))
if [ "$mode" = "success" ]; then
  jq -nc --arg p "$prompt" --argjson s "$user_step" '{type:"USER_INPUT",source:"USER_EXPLICIT",status:"DONE",step_index:$s,content:("<USER_REQUEST>\\n" + $p + "\\n</USER_REQUEST>")}' >> '${transcript}'
  jq -nc --argjson s "$model_step" '{type:"PLANNER_RESPONSE",source:"MODEL",status:"DONE",step_index:$s,content:"Finished continuation"}' >> '${transcript}'
  printf 'step-%s\\n' "$model_step" >> "$PWD/progress.txt"
  jq -nc --arg c "$conv" --arg cwd "$PWD" --arg m "$model" '{event:"init",conversation_id:$c,init:{cwd:$cwd,model:$m,permission_mode:"request-review"}}'
  jq -nc --arg c "$conv" '{event:"result",result:{conversation_id:$c,status:"SUCCESS"}}'
  exit 0
elif [ "$mode" = "crash-after-completion" ]; then
  jq -nc --arg p "$prompt" --argjson s "$user_step" '{type:"USER_INPUT",source:"USER_EXPLICIT",status:"DONE",step_index:$s,content:("<USER_REQUEST>\\n" + $p + "\\n</USER_REQUEST>")}' >> '${transcript}'
  jq -nc --argjson s "$model_step" '{type:"PLANNER_RESPONSE",source:"MODEL",status:"DONE",step_index:$s,content:"Completed before response lost"}' >> '${transcript}'
  printf 'lost-response-%s\\n' "$model_step" >> "$PWD/progress.txt"
  exit 1
elif [ "$mode" = "crash-after-delivery" ]; then
  jq -nc --arg p "$prompt" --argjson s "$user_step" '{type:"USER_INPUT",source:"USER_EXPLICIT",status:"DONE",step_index:$s,content:("<USER_REQUEST>\\n" + $p + "\\n</USER_REQUEST>")}' >> '${transcript}'
  exit 1
elif [ "$mode" = "crash-before-delivery" ]; then
  exit 1
fi
exit 1
`,
        { mode: 0o755 },
      );

      // Start an unrelated running `agy` process in another checkout to prove it NEVER blocks our worker!
      unrelatedProc = new Deno.Command(join(bin, "agy"), {
        args: ["--sleep-unrelated"],
        cwd: otherCheckout,
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).spawn();

      // Symlink `codex` -> real Deno binary for single-client mode, and install the standalone/app-server pair for pair mode.
      const fakeCodex = join(bin, "codex");
      await Deno.symlink(await Deno.realPath(Deno.execPath()), fakeCodex);
      const clientCodex = join(home, ".codex/packages/standalone/current/bin/codex");
      const serverCodex = join(home, ".codex/packages/app-server-daemon/current/bin/codex");
      for (const executable of [clientCodex, serverCodex]) {
        await Deno.mkdir(join(executable, ".."), { recursive: true });
        await Deno.copyFile(Deno.execPath(), executable);
        await Deno.chmod(executable, 0o755);
      }
      const pairLauncher = `const [server, ...args] = Deno.args;
        const child = await new Deno.Command(server, { args: ["run", "-A", ...args], stdin: "null", stdout: "null", stderr: "null" }).output();
        Deno.exit(child.code);`;
      const parentScript = fromFileUrl(
        new URL("./support/director_entry_parent.ts", import.meta.url),
      );

      const sessionPath = (id: string) =>
        join(sessionDir, `rollout-2026-12-21T01-00-00-${id}.jsonl`);
      await Deno.writeTextFile(
        sessionPath(SESSION_A),
        rolloutWithLiveListingAndCapacity(SESSION_A, "work on epic 2352"),
      );

      const baseEnv = (id: string, extra: Record<string, string> = {}): Record<string, string> => ({
        HOME: home,
        USER: "fixture",
        CODEX_HOME: codexHome,
        CODEX_THREAD_ID: id,
        AGY_HOOK_RECORD_PATH: hookRecord,
        DIRECTOR_FAKE_SECRET: "must-never-reach-agy",
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
        DIRECTOR_TEST_DENO: Deno.execPath(),
        TTY: "/dev/pts/42",
        ...extra,
      });

      let execCounter = 0;
      const runInstalled = async (
        args: string[],
        sessionId = SESSION_A,
        extraEnv: Record<string, string> = {},
        customPair?: [string, string],
      ) => {
        // Refresh native listing timestamp in rollout before each command so it stays < 60s old.
        const current = await Deno.readTextFile(sessionPath(sessionId));
        const callId = `list-${crypto.randomUUID()}`;
        const iso = new Date().toISOString();
        await Deno.writeTextFile(
          sessionPath(sessionId),
          current +
            JSON.stringify({
              type: "response_item",
              timestamp: iso,
              payload: {
                type: "function_call",
                namespace: "collaboration",
                name: "list_agents",
                status: "completed",
                call_id: callId,
                arguments: "{}",
              },
            }) + "\n" +
            JSON.stringify({
              type: "response_item",
              timestamp: iso,
              payload: {
                type: "function_call_output",
                call_id: callId,
                output: JSON.stringify({
                  agents: [{ agent_name: "/root", agent_status: "running" }],
                }),
              },
            }) + "\n",
        );
        const resultPath = join(fx.root, `installed-result-${execCounter++}.json`);
        const pairExec = customPair ??
          (launchMode === "pair" ? [clientCodex, serverCodex] : undefined);
        const started = await new Deno.Command("setsid", {
          args: pairExec
            ? [
              "-f",
              pairExec[0],
              "eval",
              pairLauncher,
              pairExec[1],
              parentScript,
              repoRoot,
              resultPath,
              ...args,
            ]
            : ["-f", fakeCodex, "run", "-A", parentScript, repoRoot, resultPath, ...args],
          cwd: repoRoot,
          clearEnv: true,
          env: { ...baseEnv(sessionId, extraEnv), DIRECTOR_TEST_DETACHED: "1" },
          stdin: "null",
          stdout: "null",
          stderr: "null",
        }).output();
        assertEquals(started.code, 0);
        let result: { code: number; stdout: string; stderr: string } | undefined;
        for (let i = 0; i < 200 && !result; i++) {
          try {
            result = JSON.parse(await Deno.readTextFile(resultPath));
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        assert(result, `Timed out waiting for installed command: ${args.join(" ")}`);
        return result;
      };

      // Seed the run record using the same stateDir and SESSION_A invocation!
      const localOpts = {
        stateDir,
        env: (name: string) => baseEnv(SESSION_A)[name],
        readRoster: () => Promise.resolve(["Gemini Neon", "GPT-6.3 Astra"]),
        readCallerAncestry: () => Promise.resolve(["bash", "codex"]),
        readExternalJobs: () => Promise.resolve([]),
        readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "agy-gemini": [0.9] }),
        allowanceMinimums: { codex: 0.1, "agy-gemini": 0.1 },
      };
      const run = await startRun(EPIC_SCOPE, localOpts);
      const designDir = join(home, "Dropbox", "web-jam-llms");
      await Deno.mkdir(join(designDir, "Token_Savings"), { recursive: true });
      await Deno.writeTextFile(
        join(designDir, "Token_Savings", "model-tier-order-design-2026-10-02.md"),
        INSTALLED_TIER_ORDER,
      );
      const designPath = join(designDir, "epic-design.md");
      await Deno.writeTextFile(designPath, "# Director Epic\n");
      const epicRead = () =>
        Promise.resolve({
          ref: { repo: REPO, number: 2352 },
          title: "Director Epic",
          body: designPath,
          state: "open" as const,
          epic: true,
          priority: null,
          labels: [],
        });
      const epicChallenge = await challengeEpic(
        run.runId,
        { repo: REPO, number: 2352 },
        designPath,
        localOpts,
        epicRead,
      );
      await attestEpic(
        run.runId,
        { repo: REPO, number: 2352 },
        designPath,
        epicChallenge.digest,
        true,
        localOpts,
        epicRead,
      );
      const claim = await claimAssignment(run.runId, {
        repository: REPO,
        number: 2438,
        skill: "work-issue",
        worker: { tool: "agy", model: NEON, effort: "high" },
      }, localOpts);
      await recordOutcome(run.runId, claim.key, claim.handoffId, {
        reportedModel: NEON,
        sessionRef: "conv-neon-installed",
        observedEffort: "high",
        turnStatus: "finished",
      }, localOpts);
      const initialDigest = await worktreeFingerprint(worktree);
      await recordAssignmentProgress(run.runId, claim.key, claim.handoffId, {
        worktree,
        worktreeDigest: initialDigest,
      }, localOpts);
      const qId = crypto.randomUUID();
      const askedAt = new Date().toISOString();
      const qText = "Save progress and continue?\n1. Yes\n2. No";
      await recordQuestion(run.runId, {
        id: qId,
        text: qText,
        from: "agy conv-neon-installed",
        assignment: claim.key,
        askedAt,
      }, localOpts);
      const replyId = crypto.randomUUID();
      await Deno.writeTextFile(
        sessionPath(SESSION_A),
        [
          {
            type: "response_item",
            timestamp: new Date(Date.now() + 10).toISOString(),
            payload: {
              type: "message",
              role: "assistant",
              id: crypto.randomUUID(),
              phase: "final_answer",
              content: [{ type: "output_text", text: qText }],
            },
          },
          {
            type: "response_item",
            timestamp: new Date(Date.now() + 20).toISOString(),
            payload: {
              type: "message",
              role: "user",
              id: replyId,
              internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
              content: [{ type: "input_text", text: "1" }],
            },
          },
        ].map((row) => JSON.stringify(row)).join("\n") + "\n",
        { append: true },
      );
      await recordAnswer(run.runId, qId, replyId, localOpts);

      const providerCallCount = async () =>
        (await Deno.readTextFile(agyCallsLog)).split("\n").filter(Boolean).length;

      const attestCurrentPlan = async () => {
        const challenge = await runInstalled(["challenge-plan", run.runId]);
        assertEquals(challenge.code, 0, challenge.stderr);
        const planFile = join(fx.root, "plan.json");
        await Deno.writeTextFile(
          planFile,
          JSON.stringify({
            digest: JSON.parse(challenge.stdout).digest,
            places: 2,
            minimums: { "agy-gemini": 0.1, codex: 0.1 },
            choices: [],
          }),
        );
        const attest = await runInstalled(["attest-plan", run.runId], SESSION_A, {
          DIRECTOR_TEST_INPUT: planFile,
        });
        assertEquals(attest.code, 0, attest.stderr);
      };

      // Insert an extra process only for the nested guard. The real guard rejects
      // the unexpected ancestry before it can write a receipt or enter agy.
      await Deno.writeTextFile(
        join(bin, "deno"),
        `#!/usr/bin/env bash
if [[ "$*" == *"/agy_resume_guard.ts"* && "$TEST_BREAK_ROUTE" == "1" ]]; then
  '${Deno.execPath()}' "$@"
  exit $?
fi
exec '${Deno.execPath()}' "$@"
`,
        { mode: 0o755 },
      );
      const firstPrompt = "Run step 1 through installed route";
      const failed = await runInstalled(
        [
          "resume-agy",
          run.runId,
          claim.key,
          firstPrompt,
          "--minimums",
          '{"agy-gemini":0.1,"codex":0.1}',
        ],
        SESSION_A,
        { TEST_BREAK_ROUTE: "1" },
      );
      assertEquals(failed.code, 0, failed.stderr);
      assertEquals(await providerCallCount(), 0);
      const refused = await readRun(run.runId, localOpts);
      assert("record" in refused);
      const first = refused.record.assignments[0].continuation!;
      assertEquals(first.launch?.state, "refused");
      assertEquals(first.launch?.refusalCode, "wrapper-refused");

      // Transient remote failure during recovery records an inconclusive observation;
      // once the remote recovers, the installed `--retry` race MUST still refresh and reserve ONE successor!
      await Deno.writeTextFile(remoteFailFile, "1");
      const transient = await runInstalled([
        "recover-issue-continuation",
        run.runId,
        claim.key,
        first.id,
      ]);
      assertEquals(transient.code, 0, transient.stderr);
      assertEquals(JSON.parse(transient.stdout).kind, "indeterminate");
      assertEquals(await providerCallCount(), 0);
      await Deno.remove(remoteFailFile);

      await attestCurrentPlan();
      // Race two installed `--retry` commands concurrently on the same verified refusal after the inconclusive observation.
      const [retryA, retryB] = await Promise.all([
        runInstalled([
          "recover-issue-continuation",
          run.runId,
          claim.key,
          first.id,
          "--retry",
          firstPrompt,
        ]),
        runInstalled([
          "recover-issue-continuation",
          run.runId,
          claim.key,
          first.id,
          "--retry",
          firstPrompt,
        ]),
      ]);
      assertEquals(retryA.code, 0, retryA.stderr);
      assertEquals(retryB.code, 0, retryB.stderr);
      const parsedA = JSON.parse(retryA.stdout);
      const parsedB = JSON.parse(retryB.stdout);
      assertEquals([parsedA.kind, parsedB.kind].sort(), ["already-recovered", "retried"]);
      assertEquals(parsedA.successorContinuationId, parsedB.successorContinuationId);
      assert(
        typeof parsedA.successorContinuationId === "string" &&
          parsedA.successorContinuationId.length > 0,
      );
      assertEquals(await providerCallCount(), 1);
      const recordedCalls = (await Deno.readTextFile(agyCallsLog)).trim().split("\n").filter(
        Boolean,
      );
      assertEquals(recordedCalls, [`${NEON}\tconv-neon-installed\t${firstPrompt}`]);
      assertEquals((await Deno.readTextFile(ghWritesLog)).trim(), "");
      assertEquals((await Deno.readTextFile(gitPushesLog)).trim(), "");
      assertEquals(await readBareRefSnapshot(), initialBareRefs);
      let state = await readRun(run.runId, localOpts);
      assert("record" in state);
      assertEquals(state.record.assignments[0].continuation?.id, parsedA.successorContinuationId);
      assertEquals(state.record.assignments[0].continuation?.predecessorId, first.id);
      assertEquals(state.record.assignments[0].continuation?.outcome?.status, "observed");
      assertEquals(state.record.assignments[0].continuation?.launch?.state, "delivering");

      if (launchMode === "pair") {
        // Unverified Codex pairs are rejected before reaching the provider.
        const otherCodex = join(home, "other/codex");
        await Deno.mkdir(join(home, "other"), { recursive: true });
        await Deno.copyFile(serverCodex, otherCodex);
        await Deno.chmod(otherCodex, 0o755);
        for (
          const badPair of [
            [clientCodex, clientCodex],
            [serverCodex, clientCodex],
            [clientCodex, otherCodex],
          ] as Array<[string, string]>
        ) {
          const refusedPair = await runInstalled(
            [
              "resume-agy",
              run.runId,
              claim.key,
              "Must reject unverified pair",
              "--minimums",
              '{"agy-gemini":0.1,"codex":0.1}',
            ],
            SESSION_A,
            {},
            badPair,
          );
          assertEquals(refusedPair.code, 1);
          assertStringIncludes(refusedPair.stderr, "not a direct Codex invocation");
        }
        assertEquals(await providerCallCount(), 1);
      }

      // 2. Inherited worker identity (`AGY_CONVERSATION_ID` set) is REFUSED by the installed command (0 provider calls).
      const inherited = await runInstalled(
        ["resume-agy", run.runId, claim.key, "Must be refused"],
        SESSION_A,
        { AGY_CONVERSATION_ID: "conv-neon-installed" },
      );
      assertEquals(inherited.code, 1);
      assertStringIncludes(inherited.stderr, "both claim this session");
      assertEquals(await providerCallCount(), 1);

      // 2b. Busy checkout (a live agy process in the SAME worktree) causes pre-delivery refusal with 0 provider calls,
      //     and `resume-agy` refuses before touching the provider!
      const busyProc = new Deno.Command(join(bin, "agy"), {
        args: ["--sleep-unrelated"],
        cwd: worktree,
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).spawn();
      try {
        const busyRes = await runInstalled([
          "resume-agy",
          run.runId,
          claim.key,
          "Must refuse while checkout is busy",
          "--minimums",
          '{"agy-gemini":0.1,"codex":0.1}',
        ]);
        assertEquals(busyRes.code, 1);
        assertStringIncludes(busyRes.stderr, "still running");
        assertEquals(await providerCallCount(), 1);
      } finally {
        try {
          busyProc.kill("SIGTERM");
        } catch { /* already stopped */ }
        await busyProc.status.catch(() => {});
      }

      // 3. Unrelated direct caller invoking `handle-agy-tasks.sh --director-resume` directly is REFUSED (0 provider calls).
      const directWrapper = await new Deno.Command("bash", {
        args: [
          join(home, "WebJamApps", "web-jam-tools", "scripts", "handle-agy-tasks.sh"),
          "--director-resume",
          run.runId,
          claim.key,
          state.record.assignments[0].continuation!.id,
          "conv-neon-installed",
          NEON,
          "Replay attempt",
        ],
        cwd: worktree,
        clearEnv: true,
        env: baseEnv(SESSION_A),
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(directWrapper.code, 1);
      assertEquals(await providerCallCount(), 1);

      // 4. Crash after completion (lost response) -> installed `recover-issue-continuation` proves completion with 0 extra provider calls!
      await Deno.writeTextFile(agyModeFile, "crash-after-completion");
      const lostRes = await runInstalled([
        "resume-agy",
        run.runId,
        claim.key,
        "Run step 2 with lost response",
        "--minimums",
        '{"agy-gemini":0.1,"codex":0.1}',
      ]);
      assertEquals(lostRes.code, 0, lostRes.stderr);
      assertEquals(JSON.parse(lostRes.stdout).turn, "unknown");
      assertEquals(await providerCallCount(), 2);
      state = await readRun(run.runId, localOpts);
      assert("record" in state);
      const lostContId = state.record.assignments[0].continuation!.id;
      assertEquals(state.record.assignments[0].continuation?.outcome?.status, "uncertain");

      const recCompleted = await runInstalled([
        "recover-issue-continuation",
        run.runId,
        claim.key,
        lostContId,
      ]);
      assertEquals(recCompleted.code, 0, recCompleted.stderr);
      assertEquals(JSON.parse(recCompleted.stdout).kind, "message-arrived-finished");
      assertEquals(await providerCallCount(), 2); // NEVER resent!

      // 5. Crash after delivery (no terminal turn) -> `message-arrived-incomplete`, 0 extra provider calls!
      await Deno.writeTextFile(agyModeFile, "crash-after-delivery");
      const midCrash = await runInstalled([
        "resume-agy",
        run.runId,
        claim.key,
        "Run step 3 interrupted mid-turn",
        "--minimums",
        '{"agy-gemini":0.1,"codex":0.1}',
      ]);
      assertEquals(midCrash.code, 0, midCrash.stderr);
      assertEquals(await providerCallCount(), 3);
      state = await readRun(run.runId, localOpts);
      assert("record" in state);
      const midContId = state.record.assignments[0].continuation!.id;
      const recMid = await runInstalled([
        "recover-issue-continuation",
        run.runId,
        claim.key,
        midContId,
      ]);
      assertEquals(recMid.code, 0, recMid.stderr);
      assertEquals(JSON.parse(recMid.stdout).kind, "message-arrived-incomplete");
      assertEquals(await providerCallCount(), 3);

      // 6. Older saved record without receipt stays held both without and with a legacy --trace.
      await writePriorTranscript();
      const cleanDigest = await worktreeFingerprint(worktree);
      state = await readRun(run.runId, localOpts);
      assert("record" in state);
      const olderContId = crypto.randomUUID();
      state.record.recoveryHolds = [];
      state.record.assignments[0].worktreeDigest = cleanDigest;
      state.record.assignments[0].continuation = {
        id: olderContId,
        intendedAt: "2026-12-21T00:10:00.000Z",
        coordinatorGeneration: 1,
        priorTurnStatus: "finished",
        priorPrompted: false,
        askObstacle: false,
        outcome: {
          status: "uncertain",
          recordedAt: "2026-12-21T00:10:03.000Z",
          reason: "Continuation outcome needs verification",
          attempted: true,
          observedEffort: "unknown",
          observedUltracode: "unknown",
        },
      };
      await saveRecord(state.record, localOpts);

      const olderNoTrace = await runInstalled([
        "recover-issue-continuation",
        run.runId,
        claim.key,
        olderContId,
      ]);
      assertEquals(olderNoTrace.code, 0, olderNoTrace.stderr);
      assertEquals(JSON.parse(olderNoTrace.stdout).kind, "indeterminate");

      const traceFile = join(fx.root, "trusted-trace.json");
      const trace: TrustedLaunchTrace = {
        schema: 1,
        source: "codex-rollout",
        complete: true,
        runId: run.runId,
        key: claim.key,
        continuationId: olderContId,
        coordinatorSessionId: SESSION_A,
        coordinatorGeneration: 1,
        workerTool: "agy",
        sessionRef: "conv-neon-installed",
        model: NEON,
        worktree,
        startedAt: "2026-12-21T00:10:01.000Z",
        stoppedAt: "2026-12-21T00:10:02.000Z",
        stoppedBeforeProvider: true,
        stoppedAtStage: "verifyCoordinator",
        reason: "The caller is not a direct Codex invocation",
        providerInvoked: false,
        priorTurn: "2",
      };
      await Deno.writeTextFile(traceFile, JSON.stringify(trace));

      // Changed owner (SESSION_B without takeover) cannot run recovery on SESSION_A's run!
      await Deno.writeTextFile(
        sessionPath(SESSION_B),
        rolloutWithLiveListingAndCapacity(SESSION_B, "work"),
      );
      const wrongOwner = await runInstalled(
        ["recover-issue-continuation", run.runId, claim.key, olderContId, "--trace", traceFile],
        SESSION_B,
      );
      assertEquals(wrongOwner.code, 1);
      assertStringIncludes(wrongOwner.stderr, "coordinated by session");

      // Race two installed recoveries with the conclusive trace!
      const [r1, r2] = await Promise.all([
        runInstalled([
          "recover-issue-continuation",
          run.runId,
          claim.key,
          olderContId,
          "--trace",
          traceFile,
        ]),
        runInstalled([
          "recover-issue-continuation",
          run.runId,
          claim.key,
          olderContId,
          "--trace",
          traceFile,
        ]),
      ]);
      assertEquals(r1.code, 0, r1.stderr);
      assertEquals(r2.code, 0, r2.stderr);
      // Older attempts without a launcher receipt cannot prove pre-delivery refusal from
      // rollout text alone, so both racing recoveries keep the attempt on hold.
      assertEquals(
        [JSON.parse(r1.stdout).kind, JSON.parse(r2.stdout).kind],
        ["indeterminate", "indeterminate"],
      );
      assertStringIncludes(JSON.parse(r1.stdout).decision.reason, "keeping on hold");
      assertEquals(await providerCallCount(), 3);

      // Because the older attempt stays on hold, resume-agy must refuse to send another prompt.
      await Deno.writeTextFile(agyModeFile, "success");
      const heldRetry = await runInstalled([
        "resume-agy",
        run.runId,
        claim.key,
        "Run step 4 after restoring older refused attempt",
        "--minimums",
        '{"agy-gemini":0.1,"codex":0.1}',
      ]);
      assertEquals(heldRetry.code, 1);
      assertEquals(await providerCallCount(), 3);

      // Zero GitHub issue edits, zero git push attempts, and exact ref+OID preservation across the entire trial!
      assertEquals((await Deno.readTextFile(ghWritesLog)).trim(), "");
      assertEquals((await Deno.readTextFile(gitPushesLog)).trim(), "");
      assertEquals(await readBareRefSnapshot(), initialBareRefs);

      // Verify the git push stub logs and refuses unredirected default-remote and explicit-URL pushes.
      for (const badPush of [["push"], ["push", `https://github.com/${REPO}.git`, "HEAD"]]) {
        const res = await new Deno.Command(join(bin, "git"), {
          args: badPush,
          cwd: worktree,
          stdin: "null",
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(res.code, 97);
      }
      assertEquals(
        (await Deno.readTextFile(gitPushesLog)).trim().split("\n"),
        ["push", `push https://github.com/${REPO}.git HEAD`],
      );
      assertEquals(await readBareRefSnapshot(), initialBareRefs);
    } finally {
      if (unrelatedProc) {
        try {
          unrelatedProc.kill("SIGTERM");
        } catch { /* already stopped */ }
        await unrelatedProc.status.catch(() => {});
      }
      await git(mainRepo, ["worktree", "remove", "--force", worktree]).catch(() => {});
      await Deno.remove(worktree, { recursive: true }).catch(() => {});
    }
  });

for (const mode of ["single", "pair"] as const) {
  Deno.test(
    `installed Director task traces nested resume-agy through wrapper and recovers interrupted & older attempts (${mode})`,
    () => runInstalledContinuationTrial(mode),
  );
}

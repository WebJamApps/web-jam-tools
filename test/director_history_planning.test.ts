import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { directorCommand } from "../scripts/director.ts";
import { installCodex } from "../src/install-codex/install.ts";
import { readHookRegistrations } from "../src/install-codex/hooks.ts";
import { installAlertFixture } from "./support/codex_alert_fixture.ts";
import { finishAssignment, recordOutcome, startRun } from "../src/director/run.ts";
import { readRun, saveRecord } from "../src/director/store.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { INSTALLED_TIER_ORDER } from "./support/model_label_cases.ts";
import type { DiscoveryScope } from "../src/director/discovery_seam.ts";
import type { IssueMetadata, PickupSource } from "../src/director/routing.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  stubDirectorServices,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const REPO = "WebJamApps/web-jam-tools";

function rawPr(
  number: number,
  overrides: {
    state?: "open" | "closed";
    merged_at?: string | null;
    body?: string | null;
    headRef?: string;
    headSha?: string;
  } = {},
) {
  return {
    number,
    state: overrides.state ?? "closed",
    merged_at: overrides.merged_at ?? null,
    body: overrides.body ?? "unrelated",
    head: {
      ref: overrides.headRef ?? `other/pr-${number}`,
      sha: overrides.headSha ?? "a".repeat(40),
      repo: { full_name: REPO },
    },
    base: {
      ref: "dev",
      repo: { full_name: REPO },
    },
  };
}

function rawIssue(
  number: number,
  label: string,
  blockedBy: { total: number; open: number } = { total: 0, open: 0 },
) {
  return {
    number,
    repository_url: `https://api.github.com/repos/${REPO}`,
    state: "open",
    title: `Task ${number}`,
    body: "",
    type: null,
    user: { login: "owner" },
    assignees: [],
    labels: [{ name: label }],
    issue_field_values: [{
      issue_field_name: "Priority",
      value: 1,
      single_select_option: { id: 1, name: "Urgent" },
    }],
    sub_issues_summary: { total: 0 },
    issue_dependencies_summary: {
      blocked_by: blockedBy.open,
      total_blocked_by: blockedBy.total,
    },
  };
}

Deno.test("installed Director reads paginated PR history once per pass and stops stale handoffs", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
    const actual = fromFileUrl(new URL("../", import.meta.url));
    const home = fx.env(SESSION_A).HOME;
    const root = join(home, "WebJamApps/web-jam-tools");
    await Deno.mkdir(join(root, "skills/director"), { recursive: true });
    for (const name of ["src", "hooks", "codex"]) {
      await Deno.symlink(join(actual, name), join(root, name));
    }
    // The detached fixture has no terminal origin. Inject an empty external-job source only in
    // its disposable CLI copy so unrelated real laptop workers cannot consume its test budget.
    const fixtureScripts = join(root, "scripts");
    await Deno.mkdir(fixtureScripts);
    for await (const entry of Deno.readDir(join(actual, "scripts"))) {
      const destination = join(fixtureScripts, entry.name),
        original = join(actual, "scripts", entry.name);
      if (entry.name === "director.ts") {
        const source = await Deno.readTextFile(original);
        const call = "directorCommand(Deno.args, { assessmentInput, watchReady })";
        assert(source.includes(call), "Director CLI call was not found");
        await Deno.writeTextFile(
          destination,
          source.replace(
            call,
            "directorCommand(Deno.args, { assessmentInput, watchReady, director: { readExternalJobs: () => Promise.resolve([]) } })",
          ),
        );
      } else await Deno.symlink(original, destination);
    }
    for (const name of ["deno.json", "deno.lock"]) {
      await Deno.copyFile(join(actual, name), join(root, name));
    }
    await Deno.symlink(
      join(actual, "skills/director/SKILL.md"),
      join(root, "skills/director/SKILL.md"),
    );
    await Deno.symlink(
      join(actual, "skills/fix-labels"),
      join(root, "skills/fix-labels"),
    );
    const hooks = join(home, ".claude/hooks");
    await Deno.mkdir(hooks, { recursive: true });
    for (
      const groups of Object.values(
        readHookRegistrations(
          await Deno.readTextFile(join(actual, "scripts/install-hooks.sh")),
          home,
        ),
      )
    ) {
      for (const group of groups) {
        await Deno.writeTextFile(
          join(hooks, group.hooks[0].command.split("/").at(-1)!.slice(0, -1)),
          "#!/bin/sh\nexit 0\n",
        );
      }
    }
    await installAlertFixture(root, home);
    assertEquals(installCodex({ home, repo: root }), 0);

    // Local Codex model cache, session rollout, and tier design for review ranks.
    const codexHome = join(home, ".codex");
    const sessions = join(codexHome, "sessions/2026/12/18");
    await Deno.mkdir(sessions, { recursive: true });
    const transcript = join(sessions, `rollout-${SESSION_A}.jsonl`);
    await Deno.copyFile(fx.sessionPath(SESSION_A), transcript);
    await Deno.writeTextFile(
      transcript,
      [
        {
          type: "event_msg",
          timestamp: new Date().toISOString(),
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              primary: {
                used_percent: 10,
                window_minutes: 300,
                resets_at: Math.floor(Date.now() / 1000) + 3600,
              },
              secondary: {
                used_percent: 10,
                window_minutes: 10080,
                resets_at: Math.floor(Date.now() / 1000) + 86400,
              },
            },
          },
        },
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "list_agents",
            status: "completed",
            call_id: "agents-1",
            arguments: "{}",
          },
        },
        {
          type: "response_item",
          timestamp: new Date().toISOString(),
          payload: {
            type: "function_call_output",
            call_id: "agents-1",
            output: JSON.stringify({ agents: [{ agent_name: "/root", agent_status: "running" }] }),
          },
        },
      ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      { append: true },
    );
    await Deno.writeTextFile(
      join(codexHome, "models_cache.json"),
      JSON.stringify({
        models: [{
          slug: "gpt-6.1-terra",
          supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }],
        }],
      }),
    );
    const designDir = join(home, "Dropbox/web-jam-llms/Token_Savings");
    await Deno.mkdir(designDir, { recursive: true });
    await Deno.writeTextFile(
      join(designDir, "model-tier-order-design-2026-10-02.md"),
      INSTALLED_TIER_ORDER,
    );

    // Build 3 pages of PR history (205 PRs):
    // - Page 1 (100 PRs): PR #10 is an earlier MERGED PR on branch agy/19-task.
    // - Page 2 (100 PRs): PR #120 is a merged PR referencing #20 (historical only).
    // - Page 3 (5 PRs): PR #204 is an OPEN PR on the SAME branch agy/19-task (reused after merge);
    //                   PR #205 is an OPEN PR on the last page referencing #18.
    // Issues #17 and #21 are clean candidates in the same repository.
    const makeThreePages = (pr205HeadSha: string, pr204Open = true) => {
      const page1 = Array.from({ length: 100 }, (_, i) => rawPr(i + 1));
      page1[9] = rawPr(10, {
        state: "closed",
        merged_at: "2026-12-18T10:00:00Z",
        headRef: "agy/19-task",
        headSha: "1".repeat(40),
        body: "Part of #19",
      });
      const page2 = Array.from({ length: 100 }, (_, i) => rawPr(101 + i));
      page2[19] = rawPr(120, {
        state: "closed",
        merged_at: "2026-12-18T11:00:00Z",
        headRef: "other/historical",
        headSha: "2".repeat(40),
        body: "Part of #20",
      });
      const page3 = [
        rawPr(201),
        rawPr(202),
        rawPr(203),
        rawPr(204, {
          state: pr204Open ? "open" : "closed",
          merged_at: pr204Open ? null : "2026-12-19T10:00:00Z",
          headRef: "agy/19-task",
          headSha: "3".repeat(40),
          body: "Reused branch follow-up",
        }),
        rawPr(205, {
          state: "open",
          headRef: "other/last-page",
          headSha: pr205HeadSha,
          body: "Closes #18",
        }),
      ];
      return [page1, page2, page3];
    };

    const stateFile = join(fx.root, "github-state.json");
    const portFile = join(fx.root, "github-port.txt");
    const logFile = join(fx.root, "github-requests.jsonl");
    const branchFile = join(fx.root, "competing-branch.txt");
    await Deno.writeTextFile(logFile, "");
    await Deno.writeTextFile(branchFile, "");

    const baseIssues = () => ({
      "17": rawIssue(17, "Terra"),
      "18": rawIssue(18, "Terra"),
      "19": rawIssue(19, "Terra"),
      "20": rawIssue(20, "Terra"),
      "21": rawIssue(21, "Terra"),
    });
    const writeState = async (overrides: Record<string, unknown> = {}) => {
      const issues = (overrides.issues as Record<string, ReturnType<typeof rawIssue>>) ??
        baseIssues();
      await Deno.writeTextFile(
        stateFile,
        JSON.stringify({
          repo: REPO,
          issues,
          openIssues: Object.values(issues),
          blockers: {},
          pullPages: makeThreePages("4".repeat(40)),
          ...overrides,
        }),
      );
    };
    await writeState();

    // Start local HTTP GitHub REST service.
    const serverScript = fromFileUrl(
      new URL("./support/director_local_github_server.ts", import.meta.url),
    );
    const server = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-net=127.0.0.1",
        "--allow-read",
        "--allow-write",
        serverScript,
        stateFile,
        portFile,
        logFile,
      ],
      stdin: "null",
      stdout: "null",
      stderr: "piped",
    }).spawn();

    try {
      let port = "";
      for (let i = 0; i < 100 && !port; i++) {
        try {
          port = (await Deno.readTextFile(portFile)).trim();
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      assert(/^[0-9]+$/.test(port), "local GitHub HTTP server did not start");

      // Create a `gh` shim that speaks HTTP to the local server, follows Link rel="next",
      // and rejects `--slurp` combined with `--jq` or `--template` just like gh 2.92.0.
      const bin = join(fx.root, "bin");
      await Deno.mkdir(bin);
      const ghClient = join(fx.root, "gh_client.ts");
      await Deno.writeTextFile(
        ghClient,
        `const args = Deno.args;
if (args[0] !== "api") {
  console.error("unexpected gh subcommand: " + args[0]);
  Deno.exit(1);
}
const hasSlurp = args.includes("--slurp");
const hasPaginate = args.includes("--paginate");
const hasJq = args.some((a) => a === "--jq" || a === "-q" || a === "--template" || a === "-t");
if (hasSlurp && hasJq) {
  console.error("the --slurp option is not supported with --jq or --template");
  Deno.exit(1);
}
let endpoint = "";
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--method" || args[i] === "-X") { i++; continue; }
  if (args[i].startsWith("-")) continue;
  endpoint = args[i];
  break;
}
if (!endpoint) Deno.exit(1);
const base = "http://127.0.0.1:${port}/";
let nextUrl: string | null = new URL(endpoint.replace(/^\\//, ""), base).toString();
const pages: unknown[] = [];
while (nextUrl) {
  const res = await fetch(nextUrl);
  const text = await res.text();
  if (!res.ok) {
    console.error(text);
    Deno.exit(1);
  }
  const parsed = JSON.parse(text);
  if (!hasPaginate) {
    console.log(JSON.stringify(parsed));
    Deno.exit(0);
  }
  pages.push(parsed);
  const link = res.headers.get("link") ?? "";
  const match = /<([^>]+)>;\\s*rel="next"/.exec(link);
  nextUrl = match ? match[1] : null;
}
console.log(JSON.stringify(hasSlurp ? pages : pages.flat()));
`,
      );
      await Deno.writeTextFile(
        join(bin, "gh"),
        `#!/bin/sh\nexec '${Deno.execPath()}' run --no-prompt --allow-net=127.0.0.1 '${ghClient}' "$@"\n`,
        { mode: 0o755 },
      );
      await Deno.writeTextFile(
        join(bin, "git"),
        `#!/bin/sh
case "$*" in
  "remote get-url origin") printf 'https://github.com/${REPO}.git\\n' ;;
  "for-each-ref "*) cat '${branchFile}' ;;
  "ls-remote "*) exit 0 ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
      await stubDirectorServices(bin);
      const fake = join(bin, "codex");
      await Deno.symlink(await Deno.realPath(Deno.execPath()), fake);
      const parent = fromFileUrl(new URL("./support/director_entry_parent.ts", import.meta.url));
      const env = {
        ...fx.env(SESSION_A),
        CODEX_HOME: codexHome,
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
      };
      const started = await new Deno.Command("setsid", {
        args: ["-f", fake, "run", "-A", parent, root, "--server", fx.root],
        cwd: root,
        clearEnv: true,
        env: { ...env, DIRECTOR_TEST_DETACHED: "1" },
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      assertEquals(started.code, 0);

      let counter = 0;
      const runCli = async (args: string[], input?: unknown) => {
        const id = counter++, resultPath = join(fx.root, `result-${id}.json`);
        const callId = `agents-refresh-${id}`;
        await Deno.writeTextFile(
          transcript,
          [
            {
              type: "response_item",
              payload: {
                type: "function_call",
                namespace: "collaboration",
                name: "list_agents",
                status: "completed",
                call_id: callId,
                arguments: "{}",
              },
            },
            {
              type: "response_item",
              timestamp: new Date().toISOString(),
              payload: {
                type: "function_call_output",
                call_id: callId,
                output: JSON.stringify({
                  agents: [{ agent_name: "/root", agent_status: "running" }],
                }),
              },
            },
          ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
          { append: true },
        );
        await Deno.writeTextFile(
          join(fx.root, `request-${id}.json`),
          JSON.stringify({ args, ...(input ? { input: JSON.stringify(input) } : {}) }),
        );
        let result: { code: number; stdout: string; stderr: string } | undefined;
        for (let i = 0; i < 200 && !result; i++) {
          try {
            result = JSON.parse(await Deno.readTextFile(resultPath));
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        assert(result, `timeout running ${args.join(" ")}`);
        return result;
      };
      const execute = async (args: string[], input?: unknown) => {
        const result = await runCli(args, input);
        assertEquals(result.code, 0, `${args[0]} failed: ${result.stderr}`);
        return JSON.parse(result.stdout);
      };
      const readLogs = async () => {
        const text = (await Deno.readTextFile(logFile)).trim();
        return text ? text.split("\n").map((line) => JSON.parse(line)) : [];
      };
      const clearLogs = () => Deno.writeTextFile(logFile, "");

      const run = await execute(["start-urgent", REPO, "Pagination and staleness test"]);

      // 1. challenge-plan across 5 issues in 1 repo: exactly 1 full PR history read (3 pages).
      await clearLogs();
      const challenge = await execute(["challenge-plan", run.runId]) as {
        digest: string;
        work: Array<
          { key: string; state: string; pulls?: Array<{ number: number; state: string }> }
        >;
      };
      const workByKey = new Map(challenge.work.map((item) => [item.key, item]));
      assertEquals(workByKey.get(`${REPO.toLowerCase()}#17`)?.state, "clean");
      assertEquals(workByKey.get(`${REPO.toLowerCase()}#21`)?.state, "clean");
      // Open PR on the last page (page 3) marks #18 active.
      assertEquals(workByKey.get(`${REPO.toLowerCase()}#18`)?.state, "active");
      assertEquals(workByKey.get(`${REPO.toLowerCase()}#18`)?.pulls?.map((p) => p.number), [205]);
      // Earlier merged PR (#10 on page 1) + open PR (#204 on page 3) on the SAME branch marks #19 active.
      assertEquals(workByKey.get(`${REPO.toLowerCase()}#19`)?.state, "active");
      assertEquals(
        workByKey.get(`${REPO.toLowerCase()}#19`)?.pulls?.map((p) => p.number),
        [10, 204],
      );
      // Merged-only PR (#120 on page 2) marks #20 history.
      assertEquals(workByKey.get(`${REPO.toLowerCase()}#20`)?.state, "history");
      const challengeLogs = await readLogs();
      assertEquals(
        challengeLogs.filter((entry) => entry.path.endsWith("/pulls") && entry.page === 1).length,
        1,
      );
      assertEquals(
        challengeLogs.filter((entry) => entry.path.endsWith("/pulls")).length,
        3,
      );

      // 2. Close PR #204 (leaving 1 open PR #205 on the last page for #18). Under "Counting live
      // work in a terminal", an open PR alone consumes no background place, so #18 stays active
      // while both #17 and #21 are selected as candidates. Verify attest-plan + plan each read PR
      // history ONCE and `plan` shares discovery across readAssessedPlan and replanRun.
      await writeState({ pullPages: makeThreePages("4".repeat(40), false) });
      const readyChallenge = await execute(["challenge-plan", run.runId]) as {
        digest: string;
        work: Array<{ key: string; state: string }>;
      };
      assertEquals(
        readyChallenge.work.find((item) => item.key === `${REPO.toLowerCase()}#19`)?.state,
        "history",
      );
      const choices = [
        {
          key: `${REPO.toLowerCase()}#17`,
          worker: "gpt-6.1-terra",
          tool: "codex",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        },
        {
          key: `${REPO.toLowerCase()}#21`,
          worker: "gpt-6.1-terra",
          tool: "codex",
          effort: "high",
          reviewer: "Astra",
          minutes: 25,
          uncertain: true,
          fitsCapacity: true,
        },
      ];
      await clearLogs();
      await execute(["attest-plan", run.runId], {
        digest: readyChallenge.digest,
        places: 2,
        minimums: { codex: 0.1 },
        choices,
      });
      assertEquals(
        (await readLogs()).filter((entry) => entry.path.endsWith("/pulls") && entry.page === 1)
          .length,
        1,
      );

      await clearLogs();
      const planned = await execute(["plan", run.runId]) as Array<{ key: string; status: string }>;
      const planLogs = await readLogs();
      assertEquals(
        planLogs.filter((entry) => entry.path.endsWith("/pulls") && entry.page === 1).length,
        1,
      );
      // Discovery is shared between readAssessedPlan and replanRun within the single `plan` pass.
      assertEquals(
        planLogs.filter((entry) => entry.path.endsWith("/issues")).length,
        1,
      );
      assertEquals(
        planned.filter((item) => item.status === "candidate").map((item) => item.key),
        [`${REPO.toLowerCase()}#17`, `${REPO.toLowerCase()}#21`],
      );
      assertEquals(
        planned.find((item) => item.key === `${REPO.toLowerCase()}#18`)?.status,
        "active",
      );

      // 3. Failure on a later page (page 2 returns HTTP 500 with private body):
      // affected work stays pending, failed read is identified, private body is never printed.
      await writeState({
        pullPages: makeThreePages("4".repeat(40), false),
        failPullPage: 2,
        failPullBody: "PRIVATE_GITHUB_SECRET_TOKEN_999",
      });
      const failedChallenge = await runCli(["challenge-plan", run.runId]);
      assertEquals(failedChallenge.code, 0, failedChallenge.stderr);
      assertEquals(failedChallenge.stdout.includes("PRIVATE_GITHUB_SECRET_TOKEN_999"), false);
      assertEquals(failedChallenge.stderr.includes("PRIVATE_GITHUB_SECRET_TOKEN_999"), false);
      const failedData = JSON.parse(failedChallenge.stdout) as {
        work: Array<{ state: string; failure?: string }>;
        historyFailures?: Array<{ repository: string; reason: string }>;
      };
      assertEquals(failedData.work.every((item) => item.state === "unreadable"), true);
      assertEquals(failedData.historyFailures, [{
        repository: REPO,
        reason: `PR history is unavailable for ${REPO}`,
      }]);
      // Existing attested plan cannot proceed when a later page fails.
      const blockedByFailure = await runCli(["plan", run.runId]);
      assertEquals(blockedByFailure.code, 1);
      assertEquals(blockedByFailure.stderr.includes("PRIVATE_GITHUB_SECRET_TOKEN_999"), false);

      // 4. Incomplete page boundary (page 1 has 20 items while Link points to page 2):
      // affected work stays pending with incomplete history reason.
      const three = makeThreePages("4".repeat(40), false);
      await writeState({ pullPages: [three[0].slice(0, 20), three[1]] });
      const incompleteChallenge = await execute(["challenge-plan", run.runId]) as {
        work: Array<{ state: string; failure?: string }>;
        historyFailures?: Array<{ repository: string; reason: string }>;
      };
      assertEquals(incompleteChallenge.work.every((item) => item.state === "unreadable"), true);
      assertEquals(incompleteChallenge.historyFailures, [{
        repository: REPO,
        reason: `PR history is incomplete for ${REPO}`,
      }]);

      // Restore clean 3-page history (PR #205 open on page 3, PR #204 merged) for the stale trials.
      await writeState({ pullPages: makeThreePages("4".repeat(40), false) });

      // Trial A: Competing branch introduced between planning and dispatch stops handoff.
      await Deno.writeTextFile(branchFile, "agy/17-competing\n");
      const branchStopped = await runCli([
        "handoff-codex",
        run.runId,
        REPO,
        "17",
        root,
        "gpt-6.1-terra",
        "high",
        "Work issue 17",
      ]);
      assertEquals(branchStopped.code, 1);
      await Deno.writeTextFile(branchFile, "");

      // Trial B: New blocker introduced between planning and dispatch stops handoff.
      const blockerIssue = rawIssue(99, "Terra");
      await writeState({
        issues: {
          ...baseIssues(),
          "17": rawIssue(17, "Terra", { total: 1, open: 1 }),
          "99": blockerIssue,
        },
        blockers: { "17": [blockerIssue] },
        pullPages: makeThreePages("4".repeat(40), false),
      });
      const blockerStopped = await runCli([
        "handoff-codex",
        run.runId,
        REPO,
        "17",
        root,
        "gpt-6.1-terra",
        "high",
        "Work issue 17",
      ]);
      assertEquals(blockerStopped.code, 1);
      await writeState({ pullPages: makeThreePages("4".repeat(40), false) });

      // Trial C: Changed pull request head between planning and dispatch stops handoff.
      await writeState({ pullPages: makeThreePages("9".repeat(40), false) });
      const headStopped = await runCli([
        "handoff-codex",
        run.runId,
        REPO,
        "17",
        root,
        "gpt-6.1-terra",
        "high",
        "Work issue 17",
      ]);
      assertEquals(headStopped.code, 1);
      await writeState({ pullPages: makeThreePages("4".repeat(40), false) });

      // Control: With unchanged prerequisites, handoff-codex succeeds and reads PR history
      // exactly once per pass (1 pre-claim + 1 fresh pre-launch after claimAssignment = 2).
      await clearLogs();
      const handoff = await execute([
        "handoff-codex",
        run.runId,
        REPO,
        "17",
        root,
        "gpt-6.1-terra",
        "high",
        "Work issue 17",
      ]);
      assertEquals(handoff.result.key, `${REPO}#17`);
      const dispatchLogs = await readLogs();
      assertEquals(
        dispatchLogs.filter((entry) => entry.path.endsWith("/pulls") && entry.page === 1).length,
        2,
      );
      assertEquals(
        dispatchLogs.filter((entry) => entry.path.endsWith("/issues")).length,
        2,
      );

      await Deno.writeTextFile(join(fx.root, "stop"), "");
    } finally {
      try {
        server.kill("SIGTERM");
      } catch { /* already stopped */ }
      await server.status;
    }
  }));

Deno.test("fallback preparation and launch share one PR history and discovery read per pass", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.9, 0.9] }),
    });
    const run = await startRun(EPIC_SCOPE, director);
    let issue: IssueMetadata = {
      number: 2355,
      repository: REPO,
      state: "OPEN",
      title: "Task",
      body: "Spec",
      author: "author",
      labels: ["Opus", "Urgent"],
      assignees: ["josh"],
    };
    let discoveryReads = 0;
    let inspectReads = 0;
    const discover = async (scope: DiscoveryScope) => {
      discoveryReads++;
      return await discoverWithLabels(issue.labels)(scope);
    };
    // Uncached base PlanSource: every unshared pass triggers a fresh inspect call.
    const planSource = {
      inspect() {
        inspectReads++;
        return Promise.resolve("clean" as const);
      },
      nativeWorkers: () => Promise.resolve([]),
      capacities: () =>
        Promise.resolve({
          codex: { status: "available" as const, remaining: [0.9, 0.9] },
          "claude-code": { status: "exhausted" as const, remaining: [0, 0.5] },
          "agy-gemini": { status: "available" as const, remaining: [0.9, 0.9] },
          "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
        }),
    };
    const common = {
      director,
      discover,
      planSource,
      readiness: {
        issue: () =>
          Promise.resolve({
            state: "OPEN",
            labels: issue.labels,
            body: issue.body,
            totalBlockedBy: 0,
            openBlockedBy: 0,
          }),
        blockers: () => Promise.resolve([]),
        existingWork: () => Promise.resolve(false),
        modelLabels: loadModelLabels,
      },
      queueSource: { inspect: () => Promise.reject(new Error("unexpected PR read")) },
      toolCapacity: (name: string) =>
        Promise.resolve(name === "claude-code" ? "exhausted" as const : "available" as const),
      reviewRanks: () => Promise.resolve({ neon: 1, astra: 2 }),
      launchAgy: () => Promise.resolve({ evidence: {}, turn: "unknown" as const }),
    };

    const challenge = await directorCommand(["challenge-plan", run.runId], common) as {
      digest: string;
    };
    await directorCommand(["attest-plan", run.runId], {
      ...common,
      assessmentInput: {
        digest: challenge.digest,
        places: 2,
        minimums: { codex: 0.1, "agy-gemini": 0.1 },
        choices: [{
          key: `${REPO.toLowerCase()}#2355`,
          worker: "gemini-4-neon-high",
          tool: "agy",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      },
    });

    const pickup: PickupSource = {
      capacity: () =>
        Promise.resolve({
          evidence: {
            opus: "exhausted",
            neon: "available",
            codex: "available",
            reviewer: { model: "Astra", capacity: "available", eligible: true },
            contributors: [],
            allowedModels: ["Opus", "Neon", "Terra"],
          },
          sourceRef: "fixture-report",
          observedAt: new Date(Date.now() - 1000).toISOString(),
          validUntil: new Date(Date.now() + 60_000).toISOString(),
        }),
      readIssue: () => Promise.resolve(structuredClone(issue)),
      editLabels: (_repo, _number, remove, add) => {
        issue = { ...issue, labels: [...issue.labels.filter((label) => label !== remove), add] };
        return Promise.resolve();
      },
    };

    // prepare-opus-fallback runs 2 passes (pre-claim, then fresh pre-edit after claimAssignment):
    // each pass shares 1 discovery and 1 work inspection across ownership, replan and policy
    // (2 total instead of 10 discoveries and 4+ work inspections), and discards between passes.
    discoveryReads = 0;
    inspectReads = 0;
    const prepared = await directorCommand(
      ["prepare-opus-fallback", run.runId, REPO, "2355", "/tmp"],
      { ...common, pickup },
    ) as { routeId: string };
    assertEquals([discoveryReads, inspectReads], [2, 2]);

    // launch-opus-fallback runs 2 passes (refreshRoutedPlan, then fresh pre-launch pass):
    // 2 discovery reads and 2 work inspections total.
    discoveryReads = 0;
    inspectReads = 0;
    await directorCommand(["launch-opus-fallback", run.runId, prepared.routeId, "/tmp"], {
      ...common,
      pickup,
    });
    assertEquals([discoveryReads, inspectReads], [2, 2]);
  }));

Deno.test("installed Director fallback trial counts a reservation once with simulated GitHub and providers", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, "urgent issues web-jam-tools");
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, "work on urgent issues");

    const actual = fromFileUrl(new URL("../", import.meta.url));
    const home = fx.env(SESSION_A).HOME;
    const root = join(home, "WebJamApps/web-jam-tools");
    await Deno.mkdir(join(root, "skills/director"), { recursive: true });
    for (const name of ["src", "hooks", "codex"]) {
      await Deno.symlink(join(actual, name), join(root, name));
    }

    const agyStartsFile = join(fx.root, "agy-starts.jsonl");
    const claudeStartsFile = join(fx.root, "claude-starts.jsonl");
    await Deno.writeTextFile(agyStartsFile, "");
    await Deno.writeTextFile(claudeStartsFile, "");

    const fixtureScripts = join(root, "scripts");
    await Deno.mkdir(fixtureScripts);
    for await (const entry of Deno.readDir(join(actual, "scripts"))) {
      const destination = join(fixtureScripts, entry.name);
      const original = join(actual, "scripts", entry.name);
      if (entry.name === "director.ts") {
        const source = await Deno.readTextFile(original);
        const call = "directorCommand(Deno.args, { assessmentInput, watchReady })";
        assert(source.includes(call), "Director CLI call was not found");
        await Deno.writeTextFile(
          destination,
          source.replace(
            call,
            "directorCommand(Deno.args, { assessmentInput, watchReady, director: { readExternalJobs: () => Promise.resolve([]) } })",
          ),
        );
      } else if (entry.name === "handle-agy-tasks.sh") {
        // Simulated wrapper logging each Neon launch and returning a verified Antigravity JSONL turn.
        await Deno.writeTextFile(
          destination,
          `#!/bin/sh
echo "{\\"model\\":\\"$AGY_MODELS\\",\\"args\\":\\"$*\\"}" >> '${agyStartsFile}'
conv="agy-conv-$(wc -l < '${agyStartsFile}' | tr -d ' ')"
printf '{"event":"init","conversation_id":"%s","init":{"model":"%s","cwd":"%s","permission_mode":"request-review"}}\\n' "$conv" "$AGY_MODELS" "${root}"
printf '{"event":"result","result":{"conversation_id":"%s","status":"SUCCESS"}}\\n' "$conv"
`,
          { mode: 0o755 },
        );
      } else {
        await Deno.symlink(original, destination);
      }
    }
    for (const name of ["deno.json", "deno.lock"]) {
      await Deno.copyFile(join(actual, name), join(root, name));
    }
    await Deno.symlink(
      join(actual, "skills/director/SKILL.md"),
      join(root, "skills/director/SKILL.md"),
    );
    await Deno.symlink(join(actual, "skills/fix-labels"), join(root, "skills/fix-labels"));
    const hooks = join(home, ".claude/hooks");
    await Deno.mkdir(hooks, { recursive: true });
    for (
      const groups of Object.values(
        readHookRegistrations(
          await Deno.readTextFile(join(actual, "scripts/install-hooks.sh")),
          home,
        ),
      )
    ) {
      for (const group of groups) {
        await Deno.writeTextFile(
          join(hooks, group.hooks[0].command.split("/").at(-1)!.slice(0, -1)),
          "#!/bin/sh\nexit 0\n",
        );
      }
    }
    await installAlertFixture(root, home);
    assertEquals(installCodex({ home, repo: root }), 0);

    const codexHome = join(home, ".codex");
    const sessions = join(codexHome, "sessions/2026/12/21");
    await Deno.mkdir(sessions, { recursive: true });
    const transcript = join(sessions, `rollout-${SESSION_A}.jsonl`);
    await Deno.copyFile(fx.sessionPath(SESSION_A), transcript);
    const futureReset = Math.floor(Date.now() / 1000) + 86400;
    const futureResetIso = new Date(futureReset * 1000).toISOString();

    let codexUsedWeekly = 10;
    let codexUsed5h = 10;
    const nativeAgents = [
      { agent_name: "/root", agent_status: "running" },
      { agent_name: "/root/local-1", agent_status: "running" },
      { agent_name: "/root/local-2", agent_status: "running" },
    ];
    let transcriptSeq = 0;
    const appendTranscript = async (entries: unknown[]) => {
      await Deno.writeTextFile(
        transcript,
        entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
        { append: true },
      );
    };
    const refreshCodexTranscript = async () => {
      const id = ++transcriptSeq;
      await appendTranscript([
        {
          type: "event_msg",
          timestamp: new Date().toISOString(),
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              primary: {
                used_percent: codexUsed5h,
                window_minutes: 300,
                resets_at: futureReset,
              },
              secondary: {
                used_percent: codexUsedWeekly,
                window_minutes: 10080,
                resets_at: futureReset,
              },
            },
          },
        },
        {
          type: "response_item",
          payload: {
            type: "function_call",
            namespace: "collaboration",
            name: "list_agents",
            status: "completed",
            call_id: `agents-${id}`,
            arguments: "{}",
          },
        },
        {
          type: "response_item",
          timestamp: new Date().toISOString(),
          payload: {
            type: "function_call_output",
            call_id: `agents-${id}`,
            output: JSON.stringify({ agents: nativeAgents }),
          },
        },
      ]);
    };
    await refreshCodexTranscript();
    await Deno.writeTextFile(
      join(codexHome, "models_cache.json"),
      JSON.stringify({
        models: [{
          slug: "gpt-6.1-terra",
          supported_reasoning_levels: [{ effort: "high" }, { effort: "xhigh" }],
        }],
      }),
    );
    const designDir = join(home, "Dropbox/web-jam-llms/Token_Savings");
    await Deno.mkdir(designDir, { recursive: true });
    await Deno.writeTextFile(
      join(designDir, "model-tier-order-design-2026-10-02.md"),
      INSTALLED_TIER_ORDER,
    );

    // Seed Run B (a second Director in another terminal) in the disposable home's real Director
    // state directory, holding two 15% Gemini / 10% Codex reservations.
    const installedStateDir = join(home, ".local/state/web-jam-tools/director");
    const termB = { kind: "tty" as const, id: "tty:/dev/pts/99", tty: "/dev/pts/99" };
    const dirB = fx.options(SESSION_B, {
      stateDir: installedStateDir,
      readTerminalOrigin: () => Promise.resolve(termB),
      readAllowanceBalances: () =>
        Promise.resolve({ codex: [0.9, 0.9], "agy-gemini": [0.9, 0.95] }),
      allowanceMinimums: { codex: 0.1, "agy-gemini": 0.15 },
    });
    const runB = await startRun({
      kind: "urgent",
      repository: "WebJamApps/web-jam-back",
      goal: "Competing Director reservations",
    }, dirB);
    const { claimAssignment } = await import("../src/director/run.ts");
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 301,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, dirB);
    await claimAssignment(runB.runId, {
      repository: "WebJamApps/web-jam-back",
      number: 302,
      skill: "work-issue",
      worker: { tool: "agy", model: "gemini-4-neon-high", effort: "high" },
    }, dirB);

    const stateFile = join(fx.root, "github-state.json");
    const portFile = join(fx.root, "github-port.txt");
    const logFile = join(fx.root, "github-requests.jsonl");
    const agyUsageFile = join(fx.root, "agy-usage.json");
    await Deno.writeTextFile(logFile, "");

    const setAgyUsage = async (weekly: number, fiveHour: number) => {
      await Deno.writeTextFile(
        agyUsageFile,
        JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [
                    { window: "weekly", remaining_fraction: weekly, reset_time: futureResetIso },
                    { window: "5h", remaining_fraction: fiveHour, reset_time: futureResetIso },
                  ],
                },
                {
                  name: "Claude and GPT models",
                  buckets: [
                    { window: "weekly", remaining_fraction: 0, reset_time: futureResetIso },
                    { window: "5h", remaining_fraction: 0, reset_time: futureResetIso },
                  ],
                },
              ],
            },
          },
        }),
      );
    };
    await setAgyUsage(0.4392, 0.9498);

    const writeGitHubState = async (
      issues: Record<string, ReturnType<typeof rawIssue>>,
      extra: Record<string, unknown> = {},
    ) => {
      await Deno.writeTextFile(
        stateFile,
        JSON.stringify({
          repo: REPO,
          issues,
          openIssues: Object.values(issues),
          blockers: {},
          pullPages: [[]],
          ...extra,
        }),
      );
    };
    await writeGitHubState({
      "41": rawIssue(41, "Opus"),
      "42": rawIssue(42, "Opus"),
      "43": rawIssue(43, "Opus"),
      "44": rawIssue(44, "Opus"),
      "45": rawIssue(45, "Opus"),
    });

    const serverScript = fromFileUrl(
      new URL("./support/director_local_github_server.ts", import.meta.url),
    );
    const server = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-net=127.0.0.1",
        "--allow-read",
        "--allow-write",
        serverScript,
        stateFile,
        portFile,
        logFile,
      ],
      stdin: "null",
      stdout: "null",
      stderr: "piped",
    }).spawn();

    try {
      let port = "";
      for (let i = 0; i < 100 && !port; i++) {
        try {
          port = (await Deno.readTextFile(portFile)).trim();
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      assert(/^[0-9]+$/.test(port), "local GitHub HTTP server did not start");

      const bin = join(fx.root, "bin");
      await Deno.mkdir(bin);
      await stubDirectorServices(bin);
      const ghClient = join(fx.root, "gh_client.ts");
      await Deno.writeTextFile(
        ghClient,
        `const args = Deno.args;
const base = "http://127.0.0.1:${port}/";
if (args[0] === "issue" && args[1] === "edit") {
  const num = args[2];
  let repo = "";
  const add: string[] = [];
  const remove: string[] = [];
  for (let i = 3; i < args.length; i++) {
    if (args[i] === "--repo") { repo = args[++i]; continue; }
    if (args[i] === "--add-label") { add.push(args[++i]); continue; }
    if (args[i] === "--remove-label") { remove.push(args[++i]); continue; }
  }
  const res = await fetch(new URL(\`repos/\${repo}/issues/\${num}/labels\`, base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ add, remove }),
  });
  const text = await res.text();
  if (!res.ok) { console.error(text); Deno.exit(1); }
  Deno.exit(0);
}
if (args[0] !== "api") {
  console.error("unexpected gh subcommand: " + args.join(" "));
  Deno.exit(1);
}
const hasSlurp = args.includes("--slurp");
const hasPaginate = args.includes("--paginate");
let endpoint = "";
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--method" || args[i] === "-X") { i++; continue; }
  if (args[i].startsWith("-")) continue;
  endpoint = args[i];
  break;
}
let nextUrl: string | null = new URL(endpoint.replace(/^\\//, ""), base).toString();
const pages: unknown[] = [];
while (nextUrl) {
  const res = await fetch(nextUrl);
  const text = await res.text();
  if (!res.ok) { console.error(text); Deno.exit(1); }
  const parsed = JSON.parse(text);
  if (!hasPaginate) { console.log(JSON.stringify(parsed)); Deno.exit(0); }
  pages.push(parsed);
  const link = res.headers.get("link") ?? "";
  const match = /<([^>]+)>;\\s*rel="next"/.exec(link);
  nextUrl = match ? match[1] : null;
}
console.log(JSON.stringify(hasSlurp ? pages : pages.flat()));
`,
      );
      await Deno.writeTextFile(
        join(bin, "gh"),
        `#!/bin/sh\nexec '${Deno.execPath()}' run --no-prompt --allow-net=127.0.0.1 '${ghClient}' "$@"\n`,
        { mode: 0o755 },
      );
      await Deno.writeTextFile(
        join(bin, "agy"),
        `#!/bin/sh
if [ "$1" = "usage" ] && [ "$2" = "--json" ]; then
  cat '${agyUsageFile}'
  exit 0
fi
exit 1
`,
        { mode: 0o755 },
      );
      await Deno.writeTextFile(
        join(bin, "claude"),
        `#!/bin/sh
printf '{"started":true}\\n' >> '${claudeStartsFile}'
printf '{"type":"result","subtype":"success","session_id":"claude-installed-1","modelUsage":{"claude-opus-5-6":{}}}\\n'
`,
        { mode: 0o755 },
      );
      await Deno.writeTextFile(
        join(bin, "git"),
        `#!/bin/sh
case "$*" in
  "remote get-url origin") printf 'https://github.com/${REPO}.git\\n' ;;
  "for-each-ref "*) exit 0 ;;
  "ls-remote "*) exit 0 ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
      for (const name of ["gdbus", "notify-send"]) {
        await Deno.writeTextFile(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      }
      const fake = join(bin, "codex");
      await Deno.symlink(await Deno.realPath(Deno.execPath()), fake);
      const parent = fromFileUrl(new URL("./support/director_entry_parent.ts", import.meta.url));
      const env = {
        ...fx.env(SESSION_A),
        CODEX_HOME: codexHome,
        TTY: "/dev/pts/88",
        PATH: `${bin}:${Deno.env.get("PATH") ?? ""}`,
        DENO_DIR: Deno.env.get("DENO_DIR") ?? join(Deno.env.get("HOME")!, ".cache/deno"),
      };
      const started = await new Deno.Command("setsid", {
        args: ["-f", fake, "run", "-A", parent, root, "--server", fx.root],
        cwd: root,
        clearEnv: true,
        env: { ...env, DIRECTOR_TEST_DETACHED: "1" },
        stdin: "null",
        stdout: "null",
        stderr: "null",
      }).output();
      assertEquals(started.code, 0);

      let counter = 0;
      const runCli = async (args: string[], input?: unknown) => {
        await refreshCodexTranscript();
        const id = counter++, resultPath = join(fx.root, `result-${id}.json`);
        await Deno.writeTextFile(
          join(fx.root, `request-${id}.json`),
          JSON.stringify({ args, ...(input ? { input: JSON.stringify(input) } : {}) }),
        );
        let result: { code: number; stdout: string; stderr: string } | undefined;
        for (let i = 0; i < 200 && !result; i++) {
          try {
            result = JSON.parse(await Deno.readTextFile(resultPath));
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
        }
        assert(result, `timeout running ${args.join(" ")}`);
        return result;
      };
      const execute = async (args: string[], input?: unknown) => {
        const result = await runCli(args, input);
        assertEquals(result.code, 0, `${args.join(" ")} failed: ${result.stderr}`);
        return JSON.parse(result.stdout);
      };
      const countLabelWrites = async (issueNum: number) => {
        const lines = (await Deno.readTextFile(logFile)).trim().split("\n").filter(Boolean);
        return lines.map((l) => JSON.parse(l)).filter((e) =>
          e.method === "POST" && e.path === `/repos/${REPO}/issues/${issueNum}/labels`
        ).length;
      };
      const countAgyStarts = async () =>
        (await Deno.readTextFile(agyStartsFile)).trim().split("\n").filter(Boolean).length;
      const countClaudeStarts = async () =>
        (await Deno.readTextFile(claudeStartsFile)).trim().split("\n").filter(Boolean).length;

      const appendHuman = async (text: string) => {
        await appendTranscript([{
          type: "response_item",
          timestamp: new Date().toISOString(),
          payload: {
            type: "message",
            role: "user",
            id: crypto.randomUUID(),
            internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
            content: [{ type: "input_text", text }],
          },
        }]);
      };

      const run = await execute(["start-urgent", REPO, "Installed reservation trial"]);

      // Mark Claude Code exhausted via installed challenge-limit + attest-limit.
      await appendHuman("Claude Code is out until tomorrow at 7 p.m. Eastern.");
      const limitCh = await execute(["challenge-limit", run.runId, "claude-code"]) as {
        digest: string;
      };
      await execute(["attest-limit", run.runId, "claude-code"], {
        digest: limitCh.digest,
        exhausted: true,
        resetUntil: "tomorrow at 7 p.m. Eastern",
      });

      const attestNeonPlan = async (nums: number[]) => {
        const ch = await execute(["challenge-plan", run.runId]) as { digest: string };
        await execute(["attest-plan", run.runId], {
          digest: ch.digest,
          places: 3,
          minimums: { "agy-gemini": 0.12, codex: 0.1 },
          choices: nums.map((n) => ({
            key: `${REPO.toLowerCase()}#${n}`,
            worker: "gemini-4-neon-high",
            tool: "agy",
            effort: "high",
            reviewer: "Astra",
            minutes: 30,
            uncertain: true,
            fitsCapacity: true,
          })),
        });
      };

      // 1) 41.99% before pickup: refuses before edit or launch; names allowance, window, balances.
      await setAgyUsage(0.4199, 0.9498);
      await attestNeonPlan([41, 42, 43]);
      const fail4199 = await runCli(["prepare-opus-fallback", run.runId, REPO, "41", root]);
      assertEquals(fail4199.code, 1);
      assertStringIncludes(fail4199.stderr, "agy-gemini");
      assertStringIncludes(fail4199.stderr, "weekly");
      assertStringIncludes(fail4199.stderr, "41.99% remaining");
      assertStringIncludes(fail4199.stderr, "30% reserved for other work");
      assertStringIncludes(fail4199.stderr, "12% needed");
      assertEquals(await countLabelWrites(41), 0);
      assertEquals(await countAgyStarts(), 0);

      // 2) 43.92% with 1 free terminal place (2 local live native agents): prepare succeeds once,
      //    lower 5h & reviewer balances hold launch, then 42.00% launches ONCE!
      await setAgyUsage(0.4392, 0.9498);
      const prep41 = await execute(["prepare-opus-fallback", run.runId, REPO, "41", root]) as {
        routeId: string;
        handoffId: string;
        key: string;
      };
      assertEquals(await countLabelWrites(41), 1);

      // Lower only 5h window after reservation -> waits naming 5h.
      await setAgyUsage(0.4392, 0.4199);
      const fail5h = await runCli(["launch-opus-fallback", run.runId, prep41.routeId, root]);
      assertEquals(fail5h.code, 1);
      assertStringIncludes(fail5h.stderr, "5h");
      assertEquals(await countAgyStarts(), 0);

      // Lower only reviewer Codex balance after reservation -> waits naming Reviewer Astra / codex.
      await setAgyUsage(0.4392, 0.9498);
      codexUsedWeekly = 71; // 29% remaining vs 20% reserved by Run B + 10% needed
      const failRev = await runCli(["launch-opus-fallback", run.runId, prep41.routeId, root]);
      assertEquals(failRev.code, 1);
      assertStringIncludes(failRev.stderr, "Reviewer Astra is unavailable");
      assertStringIncludes(failRev.stderr, "codex");
      assertEquals(await countAgyStarts(), 0);

      // Restore Codex and test exact 42.00% boundary -> launches Neon ONCE!
      codexUsedWeekly = 10;
      await setAgyUsage(0.42, 0.9498);
      await execute(["launch-opus-fallback", run.runId, prep41.routeId, root]);
      assertEquals(await countLabelWrites(41), 1);
      assertEquals(await countAgyStarts(), 1);
      // Mark finished assignment completed so next trial starts cleanly.
      const dirA = fx.options(SESSION_A, {
        stateDir: installedStateDir,
        readInvocation: () =>
          Promise.resolve({
            sessionId: SESSION_A,
            messageId: "msg-1",
            timestamp: "2026-12-21T00:00:00Z",
            digest: "0".repeat(64),
            arguments: "urgent issues web-jam-tools",
          }),
      });
      const recAfter41 = await readRun(run.runId, dirA);
      assert("record" in recAfter41);
      const inv41 = recAfter41.record.coordinator.invocation!;
      await finishAssignment(
        run.runId,
        prep41.key,
        prep41.handoffId,
        "completed",
        "done",
        fx.options(SESSION_A, {
          stateDir: installedStateDir,
          readInvocation: () =>
            Promise.resolve({
              sessionId: SESSION_A,
              ...inv41,
              arguments: "urgent issues web-jam-tools",
            }),
        }),
      );

      // 3) Interrupt BEFORE label edit on #42, resume twice -> 1 actual write, 1 start.
      await setAgyUsage(0.4392, 0.9498);
      await writeGitHubState({
        "42": rawIssue(42, "Opus"),
        "43": rawIssue(43, "Opus"),
        "44": rawIssue(44, "Opus"),
        "45": rawIssue(45, "Opus"),
      }, { failEditBeforeWrite: true });
      await attestNeonPlan([42, 43]);
      const preEditFail = await runCli(["prepare-opus-fallback", run.runId, REPO, "42", root]);
      assertEquals(preEditFail.code, 1);
      // Note: POST /labels received 1 attempt which returned 500 before writing, so labels on GitHub stayed Opus.
      const stateAfterFail = JSON.parse(await Deno.readTextFile(stateFile));
      assertEquals(stateAfterFail.issues["42"].labels, [{ name: "Opus" }]);

      const rec42 = await readRun(run.runId, dirA);
      assert("record" in rec42);
      const route42 = rec42.record.routingIntents!.at(-1)!.id;
      const key42 = rec42.record.routingIntents!.at(-1)!.assignment;
      const handoff42 = rec42.record.routingIntents!.at(-1)!.handoffId;

      const resumeTwice = async (
        id: string,
        targetKey: string,
        planNums: number[],
        afterReconcile?: () => Promise<void>,
      ) => {
        await appendHuman(`$director resume ${run.runId}`);
        await runCli(["resume", run.runId]);
        await attestNeonPlan(planNums);
        await execute(["resume", run.runId]);
        await execute(["reconcile-held", run.runId, targetKey]);
        await execute(["reconcile-opus-fallback", run.runId, id, root]);
        if (afterReconcile) await afterReconcile();
        await appendHuman(`$director resume ${run.runId}`);
        await runCli(["resume", run.runId]);
        await attestNeonPlan(planNums);
        await execute(["resume", run.runId]);
        await execute(["reconcile-held", run.runId, targetKey]);
        const dupRec = await runCli(["reconcile-opus-fallback", run.runId, id, root]);
        assertEquals(dupRec.code, 1);
        assertStringIncludes(dupRec.stderr, "already verified");
        await execute(["launch-opus-fallback", run.runId, id, root]);
      };

      const startsBefore42 = await countAgyStarts();
      await resumeTwice(route42, key42, [42, 43]);
      assertEquals(await countAgyStarts(), startsBefore42 + 1);
      const stateAfter42 = JSON.parse(await Deno.readTextFile(stateFile));
      assertEquals(stateAfter42.issues["42"].labels, [{ name: "Neon" }]);

      const rec42Done = await readRun(run.runId, dirA);
      assert("record" in rec42Done);
      await finishAssignment(
        run.runId,
        key42,
        handoff42,
        "completed",
        "done",
        fx.options(SESSION_A, {
          stateDir: installedStateDir,
          readInvocation: () =>
            Promise.resolve({
              sessionId: SESSION_A,
              ...rec42Done.record.coordinator.invocation!,
              arguments: `resume ${run.runId}`,
            }),
        }),
      );

      // 4) Interrupt AFTER label edit (before readback) on #43, resume twice -> 1 write, 1 start.
      await writeGitHubState({
        "43": rawIssue(43, "Opus"),
        "44": rawIssue(44, "Opus"),
        "45": rawIssue(45, "Opus"),
      }, { failReadAfterEdit: true });
      await attestNeonPlan([43]);
      const postEditFail = await runCli(["prepare-opus-fallback", run.runId, REPO, "43", root]);
      assertEquals(postEditFail.code, 1);
      assertEquals(await countLabelWrites(43), 1);

      const rec43 = await readRun(run.runId, dirA);
      assert("record" in rec43);
      const route43 = rec43.record.routingIntents!.at(-1)!.id;
      const key43 = rec43.record.routingIntents!.at(-1)!.assignment;
      const handoff43 = rec43.record.routingIntents!.at(-1)!.handoffId;

      const startsBefore43 = await countAgyStarts();
      await resumeTwice(route43, key43, [43], async () => {
        assertEquals(await countLabelWrites(43), 1);
      });
      assertEquals(await countLabelWrites(43), 1);
      assertEquals(await countAgyStarts(), startsBefore43 + 1);

      const rec43Done = await readRun(run.runId, dirA);
      assert("record" in rec43Done);
      await finishAssignment(
        run.runId,
        key43,
        handoff43,
        "completed",
        "done",
        fx.options(SESSION_A, {
          stateDir: installedStateDir,
          readInvocation: () =>
            Promise.resolve({
              sessionId: SESSION_A,
              ...rec43Done.record.coordinator.invocation!,
              arguments: `resume ${run.runId}`,
            }),
        }),
      );

      // 5) Terra fallback sharing Codex capacity with Astra on #44 (Gemini exhausted, Codex 42%,
      //    Run B reserves 30% Codex, #44 needs 12% combined Codex).
      const savedB = await readRun(runB.runId, dirB);
      assert("record" in savedB);
      savedB.record.assignments[0].handoffs[0].allowanceReservation!.minimums = {
        codex: 0.15,
        "agy-gemini": 0.15,
      };
      savedB.record.assignments[1].handoffs[0].allowanceReservation!.minimums = {
        codex: 0.15,
        "agy-gemini": 0.15,
      };
      await saveRecord(savedB.record, dirB);
      await setAgyUsage(0, 0);
      codexUsedWeekly = 58; // 42% remaining
      codexUsed5h = 5; // 95% remaining
      await writeGitHubState({
        "44": rawIssue(44, "Opus"),
        "45": rawIssue(45, "Opus"),
      });
      const chTerra = await execute(["challenge-plan", run.runId]) as { digest: string };
      await execute(["attest-plan", run.runId], {
        digest: chTerra.digest,
        places: 3,
        minimums: { codex: 0.12 },
        choices: [{
          key: `${REPO.toLowerCase()}#44`,
          worker: "gpt-6.1-terra",
          tool: "codex",
          effort: "xhigh",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      });
      const prep44 = await execute(["prepare-opus-fallback", run.runId, REPO, "44", root]) as {
        routeId: string;
        handoffId: string;
        key: string;
        model: string;
      };
      assertEquals(prep44.model, "Terra");
      assertEquals(await countLabelWrites(44), 1);
      const launch44 = await execute(["launch-opus-fallback", run.runId, prep44.routeId, root]) as {
        kind: string;
        model: string;
        effort: string;
      };
      assertEquals(launch44.kind, "native-handoff");
      assertEquals([launch44.model, launch44.effort], ["gpt-6.1-terra", "xhigh"]);
      const rec44Done = await readRun(run.runId, dirA);
      assert("record" in rec44Done);
      const dir44 = fx.options(SESSION_A, {
        stateDir: installedStateDir,
        readInvocation: () =>
          Promise.resolve({
            sessionId: SESSION_A,
            ...rec44Done.record.coordinator.invocation!,
            arguments: `resume ${run.runId}`,
          }),
      });
      await recordOutcome(run.runId, prep44.key, prep44.handoffId, {
        reportedModel: "gpt-6.1-terra",
        sessionRef: "terra-installed-1",
        observedEffort: "xhigh",
        turnStatus: "finished",
      }, dir44);
      await finishAssignment(
        run.runId,
        prep44.key,
        prep44.handoffId,
        "completed",
        "done",
        dir44,
      );

      // 6) Control: ordinary Claude Code Opus pickup on #45 when Claude Code is back and Codex is 42%.
      await appendHuman("Correction: Claude Code is back and available.");
      const corrCh = await execute(["challenge-limit", run.runId, "claude-code"]) as {
        digest: string;
      };
      await execute(["correct-limit", run.runId, "claude-code"], {
        digest: corrCh.digest,
        corrected: true,
        available: true,
      });
      await setAgyUsage(0.9, 0.9);
      await writeGitHubState({ "45": rawIssue(45, "Opus") });
      const chOpus = await execute(["challenge-plan", run.runId]) as { digest: string };
      await execute(["attest-plan", run.runId], {
        digest: chOpus.digest,
        places: 3,
        minimums: { codex: 0.12 },
        choices: [{
          key: `${REPO.toLowerCase()}#45`,
          worker: "claude-opus-5-6",
          tool: "claude-code",
          effort: "high",
          reviewer: "Astra",
          minutes: 30,
          uncertain: true,
          fitsCapacity: true,
        }],
      });
      const fallbackRefused = await runCli(["prepare-opus-fallback", run.runId, REPO, "45", root]);
      assertEquals(fallbackRefused.code, 1);
      assertStringIncludes(fallbackRefused.stderr, "Opus remains the selected worker");
      await execute([
        "dispatch-claude",
        run.runId,
        REPO,
        "45",
        root,
        "claude-opus-5-6",
        "high",
        "Ordinary Opus control",
        "off",
      ]);
      assertEquals(await countClaudeStarts(), 1);

      await Deno.writeTextFile(join(fx.root, "stop"), "");
    } finally {
      try {
        server.kill("SIGTERM");
      } catch { /* already stopped */ }
      await server.status;
    }
  }));

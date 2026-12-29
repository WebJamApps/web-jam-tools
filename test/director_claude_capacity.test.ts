import { availableUsage as display, fullWeek, installClaudeUsage } from "./support/claude_usage.ts";
import { emptyHistory } from "./fixtures/agent_messages.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { parseClaudeUsage, readClaudeCapacity } from "../src/director/claude_capacity.ts";
import { planningCapacities } from "../src/director/plan_assessment.ts";
import { claimAssignment, startRun } from "../src/director/run.ts";
import { toolCapacity } from "../src/director/tool_capacity.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";

const available = { status: "available", remaining: [0.83, 0.97] };
const unknown = { status: "unknown" as const, remaining: [] };
const exhausted = { status: "exhausted", remaining: [1, 0] };
const bothResets = fullWeek.replace("0% used", "0% used\nResets 2:30am (America/New_York)");

Deno.test("only a full all-models week can explain an unused session with no reset", () => {
  assertEquals(parseClaudeUsage(fullWeek), exhausted);
  assertEquals(parseClaudeUsage(fullWeek.replace(/█.+100%/, "100%")), exhausted);
  assertEquals(parseClaudeUsage(fullWeek.replace("0% used", "┃   0% used\n   ")), exhausted);
  assertEquals(parseClaudeUsage(bothResets), exhausted);
  for (const usage of ["99% used", "101% used", "100% left", "100.0% used"]) {
    assertEquals(parseClaudeUsage(fullWeek.replace("100% used", usage)), unknown);
  }
  for (
    const warning of [
      "Refreshing usage…",
      "Failed to refresh",
      "Cached",
      "Sign in",
      "Trust this folder?",
    ]
  ) {
    assertEquals(parseClaudeUsage(fullWeek + "\n" + warning), unknown);
  }
  for (
    const bad of [
      fullWeek.replace("0% used", "1% used"),
      fullWeek.replace("0% used", "0% used\nResets unknown"),
      fullWeek.replace(/Resets .+/, ""),
      fullWeek.replace("all models", "Opus only"),
      fullWeek + "\nCurrent session",
      fullWeek.replace("Current session\n0% used\n", "").replace(
        "esc",
        "Current session\n0% used\nesc",
      ),
      fullWeek.replace("esc to close", ""),
    ]
  ) assertEquals(parseClaudeUsage(bad), unknown);
});

Deno.test("Claude /usage requires two unambiguous completed windows and ignores local activity", () => {
  assertEquals(parseClaudeUsage(display), available);
  for (const used of ["17%", "3%"]) {
    assertEquals(parseClaudeUsage(display.replace(used, "100%")).status, "exhausted");
    for (const invalid of ["101%", "-1%", "1.5%", "?", "1% left"]) {
      assertEquals(parseClaudeUsage(display.replace(used, invalid)), unknown);
    }
  }
  for (
    const bad of [
      "",
      display + display,
      display.slice(0, 135),
      display.replace("all models", "Sonnet"),
      display.replace("Resets", ""),
      display.replace(/Resets .+/, "Resets unknown"),
      display + "\nRefreshing usage…",
      display + "\nFailed to refresh",
      "Trust this folder?\n" + display,
      display + "\nCurrent week (Opus only)",
    ]
  ) {
    assertEquals(parseClaudeUsage(bad), unknown);
  }
});

Deno.test("Claude display is isolated, refreshed between passes and rechecked under the claim lock", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const env = fx.env(SESSION_A);
    emptyHistory(env.HOME);
    await installClaudeUsage(env, display);
    const director = fx.options(SESSION_A, {
      claudeCapacityCache: {},
      readCodexAccount: () => Promise.resolve(undefined),
      allowanceMinimums: { "claude-code": 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, director);
    assertEquals(await directorCommand(["claude-usage"], { director }), available);
    assertEquals((await planningCapacities(run.runId, director))["claude-code"], available);
    assertEquals(await toolCapacity(run.runId, "claude-code", director), "available");
    assertEquals(await Deno.readTextFile(env.HOME + "/calls"), "start\nstop\n");
    await Deno.writeTextFile(env.HOME + "/screen", display.replace("3% used", "96% used"));
    const request = {
      repository: EPIC_SCOPE.repository,
      number: 2355,
      skill: "work-issue" as const,
      worker: {
        tool: "claude-code" as const,
        model: "claude-opus-5-6",
        effort: "high",
        ultracode: false,
      },
    };
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "Insufficient claude-code capacity in the weekly window: 4% remaining",
    );
    await Deno.writeTextFile(env.HOME + "/screen", display.replace("17% used", "95% used"));
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "Insufficient claude-code capacity in the 5h window: 5% remaining",
    );
    await Deno.writeTextFile(env.HOME + "/screen", display.replace("17% used", "100% used"));
    assertEquals(
      await toolCapacity(run.runId, "claude-code", { ...director, claudeCapacityCache: {} }),
      "exhausted",
    );
    await Deno.writeTextFile(env.HOME + "/screen", fullWeek);
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "The claude-code allowance is unavailable",
    );
    const fresh = { ...director, claudeCapacityCache: {} };
    assertEquals(await directorCommand(["claude-usage"], { director: fresh }), exhausted);
    assertEquals((await planningCapacities(run.runId, fresh))["claude-code"], exhausted);
    assertEquals(await toolCapacity(run.runId, "claude-code", fresh), "exhausted");
    await Deno.writeTextFile(env.HOME + "/screen", display);
    assertEquals(await readClaudeCapacity({ env: director.env }), available);
    await Deno.writeTextFile(env.HOME + "/screen", "Trust this folder?");
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "Fresh Claude Code",
    );
    assertEquals(await Deno.readTextFile(env.HOME + "/calls"), "start\nstop\n".repeat(8));
    assertEquals(await readClaudeCapacity({ env: () => undefined }), unknown);
  }));

Deno.test("Claude usage requires consecutive matching evidence before the display disappears", () =>
  withDirectorFixture(async (fx) => {
    const frames = [
      fullWeek,
      bothResets,
      fullWeek,
      fullWeek.replace("7pm", "8pm"),
      fullWeek,
      fullWeek.replace("Current session", "Current session · 2x"),
      fullWeek,
      fullWeek.replace("esc to close", "Esc to close"),
      fullWeek,
      fullWeek.replace("100%", "99%"),
      fullWeek,
    ];
    for (const [index, frame] of frames.entries()) {
      await Deno.writeTextFile(fx.root + "/frame" + index, frame);
    }
    await Deno.writeTextFile(
      fx.root + "/tmux",
      `#!/bin/sh
case "$5" in
  new-session) echo 0 > "$HOME/index" ;;
  capture-pane)
    read -r i < "$HOME/index"
    echo $((i+1)) > "$HOME/index"
    /bin/cat "$HOME/frame$i" ;;
esac`,
      { mode: 0o700 },
    );
    const read = () =>
      readClaudeCapacity({
        env: (name) => name === "HOME" || name === "PATH" ? fx.root : undefined,
      });
    assertEquals(await read(), unknown);
    const captures = async () => Number(await Deno.readTextFile(fx.root + "/index"));
    assertEquals(await captures(), frames.length + 1);

    // Keep alternating the two closest readings for longer than the probe deadline.
    for (let i = 0; i < 20; i++) {
      await Deno.writeTextFile(
        fx.root + "/frame" + i,
        i % 2 ? fullWeek.replace("100%", "99%") : fullWeek,
      );
    }
    assertEquals(await read(), unknown);
    assert(await captures() > 3);
  }));

Deno.test("Opus waits on the actual shortfall and a negative total estimate cannot authorize pickup", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, director);
    let codex = 0.03, claude = 0.83;
    const options = {
      director,
      discover: discoverWithLabels(["Opus"]),
      planSource: {
        inspect: () => Promise.resolve("clean" as const),
        nativeWorkers: () => Promise.resolve([]),
        capacities: () =>
          Promise.resolve({
            codex: { status: "available" as const, remaining: [codex] },
            "claude-code": { status: "available" as const, remaining: [claude, 0.97] },
            "agy-gemini": { status: "unknown" as const, remaining: [] },
            "agy-claude-gpt": { status: "unknown" as const, remaining: [] },
          }),
      },
      toolCapacity: () => Promise.resolve("available" as const),
      reviewRanks: () => Promise.resolve({ opus: 5, astra: 5 }),
    };
    const { digest } = await directorCommand(["challenge-plan", run.runId], options) as {
      digest: string;
    };
    const key = EPIC_SCOPE.repository.toLowerCase() + "#2355";
    const judge = (fitsCapacity: boolean, measured = true) =>
      directorCommand(["attest-plan", run.runId], {
        ...options,
        assessmentInput: {
          digest,
          places: 2,
          minimums: measured ? { codex: 0.08, "claude-code": 0.12 } : { codex: 0.08 },
          choices: [{
            key,
            worker: "claude-opus-5-6",
            tool: "claude-code",
            effort: "high",
            reviewer: "Astra",
            minutes: 50,
            uncertain: true,
            fitsCapacity,
          }],
        },
      });
    const plan = async () => {
      const items = await directorCommand(["plan", run.runId], options) as {
        key: string;
        status: string;
        reason: string;
      }[];
      const item = items.find((i) => i.key === key);
      assert(item);
      return item;
    };
    await judge(false, false);
    assertEquals(
      (await plan()).reason,
      "Waiting for a claude-code estimate and Codex review capacity",
    );
    await judge(false);
    assertEquals((await plan()).reason, "Waiting for sufficient codex review capacity");
    codex = 0.8;
    assertEquals((await plan()).reason, "Waiting for sufficient capacity through review");
    claude = 0.01;
    assertEquals((await plan()).reason, "Waiting for sufficient claude-code capacity");
    await judge(true);
    assertEquals((await plan()).status, "waiting");
    claude = 0.83;
    assertEquals((await plan()).status, "candidate");
  }));

Deno.test("a hung terminal client and an inherited open pipe cannot certify a partial display", () =>
  withDirectorFixture(async (fx) => {
    const path = fx.root + "/tmux";
    await Deno.writeTextFile(
      path,
      `#!/bin/sh
case "$5" in
  new-session) exit 0 ;;
  capture-pane)
    trap '' TERM
    /bin/sleep 4 &
    /bin/cat "$HOME/screen"
    wait
    ;;
  kill-server) printf 'stopped' > "$HOME/stopped" ;;
esac`,
    );
    await Deno.chmod(path, 0o700);
    await Deno.writeTextFile(fx.root + "/screen", display);
    const start = performance.now();
    const result = await readClaudeCapacity({
      env: (name) => name === "HOME" || name === "PATH" ? fx.root : undefined,
    });
    assertEquals(result, unknown);
    assert(performance.now() - start < 3900);
    assertEquals(await Deno.readTextFile(fx.root + "/stopped"), "stopped");
  }));

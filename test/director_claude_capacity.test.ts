import { emptyHistory } from "./fixtures/agent_messages.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { parseClaudeUsage, readClaudeCapacity } from "../src/director/claude_capacity.ts";
import { planningCapacities } from "../src/director/plan_assessment.ts";
import { claimAssignment, startRun } from "../src/director/run.ts";
import { toolCapacity } from "../src/director/tool_capacity.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";
import { discoverWithLabels } from "./support/director_discovery_fixture.ts";

const display = `Current session · 2x
████████┃               ▌                          17% used
Resets 2:30am (America/New_York) · 51m of 5h

Current week (all models) · 2x
█▌                      ▌                  ┃       3% used
Resets Dec 22, 7pm (America/New_York) · day 7 of 7

Skills                  % of usage
Usage credits are off · /usage-credits to turn them on
←/→ to switch · esc to close`;
const available = { status: "available", remaining: [0.83, 0.97] };
const unknown = { status: "unknown" as const, remaining: [] };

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
    const bin = fx.root + "/bin";
    await Deno.mkdir(bin);
    const env = fx.env(SESSION_A);
    env.PATH = bin;
    env.HOME = fx.root;
    emptyHistory(env.HOME);
    await Deno.writeTextFile(
      bin + "/tmux",
      `#!/bin/sh
set -eu
test "$1" = -S && test "$3" = -f && test "$4" = /dev/null || exit 3
test -z "\${TMUX-}\${DIRECTOR_TEST_PRIVATE-}" || exit 4
case "$5" in
  new-session)
    test "\${14}" = /usr/bin/timeout && test "\${16}" = 15s || exit 5
    test "\${17}" = claude && test "\${18}" = --safe-mode && test "\${19}" = /usage || exit 5
    printf 'start\\n' >> "$HOME/calls"
    ;;
  capture-pane) /bin/cat "$HOME/screen" ;;
  kill-server) printf 'stop\\n' >> "$HOME/calls" ;;
  *) exit 6 ;;
esac`,
    );
    await Deno.chmod(bin + "/tmux", 0o700);
    await Deno.writeTextFile(fx.root + "/screen", display);
    const director = fx.options(SESSION_A, {
      claudeCapacityCache: {},
      readCodexAccount: () => Promise.resolve(undefined),
      allowanceMinimums: { "claude-code": 0.1 },
    });
    const run = await startRun(EPIC_SCOPE, director);
    assertEquals(await directorCommand(["claude-usage"], { director }), available);
    assertEquals((await planningCapacities(run.runId, director))["claude-code"], available);
    assertEquals(await toolCapacity(run.runId, "claude-code", director), "available");
    assertEquals(await Deno.readTextFile(fx.root + "/calls"), "start\nstop\n");
    await Deno.writeTextFile(fx.root + "/screen", display.replace("3% used", "96% used"));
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
    await Deno.writeTextFile(fx.root + "/screen", display.replace("17% used", "95% used"));
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "Insufficient claude-code capacity in the 5h window: 5% remaining",
    );
    await Deno.writeTextFile(fx.root + "/screen", display.replace("17% used", "100% used"));
    assertEquals(
      await toolCapacity(run.runId, "claude-code", { ...director, claudeCapacityCache: {} }),
      "exhausted",
    );
    await Deno.writeTextFile(fx.root + "/screen", "Trust this folder?");
    await assertRejects(
      () => claimAssignment(run.runId, request, director),
      Error,
      "Fresh Claude Code",
    );
    assertEquals(await Deno.readTextFile(fx.root + "/calls"), "start\nstop\n".repeat(5));
    assertEquals(await readClaudeCapacity({ env: () => undefined }), unknown);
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

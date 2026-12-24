import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  ACTIVE_AGY_MODEL_FAMILIES,
  AGY_EFFORTS,
  ALLOWED_AGY_MODELS,
} from "../hooks/lib/check_agy_model.ts";
import {
  availableAgyLaunch,
  availableReviewer,
  availableSetupAuthor,
  CODEX_LABELS,
  CURRENT_CLAUDE_LABELS,
  directorModels,
  exactReviewer,
  launchLabel,
} from "../src/director/launch_models.ts";
import { modelIdentity } from "../src/director/model_identity.ts";
import { type Assignment, assignmentAllowances } from "../src/director/record.ts";
import { claimAssignment, startRun } from "../src/director/run.ts";
import { readRun } from "../src/director/store.ts";
import { EPIC_SCOPE, SESSION_A, withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("recorded model names are independent of current tool and review availability", () => {
  for (
    const [name, label, tool] of [
      ["claude-opus-5-6", "Opus", "claude-code"],
      ["claude-sonnet-5-6", "Sonnet", "claude-code"],
      ["claude-haiku-5-5", "Haiku", "claude-code"],
      ["claude-opus-5-5", "Opus"],
      ["claude-sonnet-5-5", "Sonnet"],
      ["claude-sonnet-5-5-high", "Sonnet", "agy"],
      ["claude-opus-5-5-high", "Opus"],
      ["claude-fable-5-2", "Fable"],
      ["gpt-6.2-sol", "Sol"],
      ["gpt-6.1-terra", "Terra", "codex"],
      ["claude-sonnet-5-60"],
      ["claude-opus-5-6-extra"],
      [""],
      ["constructor"],
    ] as const
  ) {
    assertEquals(modelIdentity(name), label?.toLowerCase(), name);
    assertEquals(availableReviewer(name), !!tool, name);
    for (const candidate of ["agy", "codex", "claude-code"]) {
      assertEquals(launchLabel(candidate, name), candidate === tool ? label : undefined, name);
    }
  }
});

Deno.test("a reviewer's name settles its exact model, or nothing when several models carry it", () => {
  for (
    const [name, model] of [
      ["Opus", "claude-opus-5-6"],
      ["neon", "gemini-4-neon-high"],
      ["Astra", "gpt-6.3-astra"],
      ["claude-sonnet-5-6", "claude-sonnet-5-6"],
      ["claude-sonnet-5-5-high", "claude-sonnet-5-5-high"],
      ["Sonnet"],
      ["Sol"],
      ["claude-opus-5-5"],
      ["Josh"],
    ] as const
  ) assertEquals(exactReviewer(name), model, name);
});

Deno.test("a hold covers every effort of its agy model and an available model keeps them all", () => {
  for (const { slugStem, displayStem, label } of ACTIVE_AGY_MODEL_FAMILIES) {
    for (const [slug, display] of AGY_EFFORTS) {
      for (const name of [`${slugStem}-${slug}`, `${displayStem} (${display})`]) {
        assertEquals(availableAgyLaunch(name), label !== "Opus", name);
      }
    }
  }
  for (const name of ["", "claude-sonnet-5-5", "gemini-4-neon-high-extra", "gemini-4-argon-high"]) {
    assertEquals(availableAgyLaunch(name), false, name);
  }
  // Director still starts only the listed High models.
  assertEquals(launchLabel("agy", "gemini-4-neon-xhigh"), undefined);
});

Deno.test("Director picks each current model on its own tool, and Helium only after Hydrogen leaves", () => {
  const picked = (agy?: string[]) =>
    directorModels(agy).map(({ tool, model }) => `${tool} ${model}`);
  const others = [
    "codex gpt-6-luna",
    "codex gpt-6.1-terra",
    "codex gpt-6.3-astra",
    "claude-code claude-haiku-5-5",
    "claude-code claude-sonnet-5-6",
    "claude-code claude-opus-5-6",
  ];
  const agy = ["gemini-4-neon-high", "claude-sonnet-5-5-high", "claude-opus-5-5-high"];
  const kept = ["agy gemini-4-neon-high", "agy claude-sonnet-5-5-high"];
  assertEquals(picked(["gemini-helium-high", "gemini-4-hydrogen-high", ...agy]), [
    ...others,
    ...kept,
  ]);
  assertEquals(picked(["gemini-helium-high", ...agy]), [
    ...others,
    "agy gemini-helium-high",
    ...kept,
  ]);
  // The real list decides when none is given.
  assertEquals(picked(), picked(ALLOWED_AGY_MODELS.map(({ slug }) => slug)));
});

Deno.test("a setup author may carry one High suffix without widening availability", () => {
  for (
    const [name, label, available] of [
      ["Claude Code — Claude Opus 5.6 (High)", "Opus", true],
      ["Claude Code — Opus 5.6 (High)", "Opus", true],
      ["Claude Code — Claude Sonnet 5.6 (High)", "Sonnet", true],
      ["Claude Code — Sonnet 5.6 (High)", "Sonnet", true],
      ["Claude Code — Claude Haiku 5.5 (High)", "Haiku", true],
      ["Claude Code — Claude Opus (High)", "Opus", true],
      ["Claude Code — Claude Sonnet 5.6 (Low)", "Sonnet", false],
      ["Claude Code — Claude Sonnet 5.6 (High) (High)", "Sonnet", false],
      ["Claude Code — Claude Sonnet 5.6-extra (High)", "Sonnet", false],
      ["Claude Code — Claude Sonnet 5.5 (High)", "Sonnet", false],
      ["Claude Code — Claude Fable 5.2 (High)", "Fable", false],
    ] as const
  ) assertEquals(availableSetupAuthor(name, label), available, name);
});

Deno.test("every accepted reviewer reserves its own allowance on every reservation path", () => {
  const ids: Record<string, string[]> = {
    "gpt-6-luna": ["codex"],
    "gpt-6.1-terra": ["codex"],
    "gpt-6.3-astra": ["codex"],
    "claude-haiku-5-5": ["claude-code"],
    "claude-sonnet-5-6": ["claude-code"],
    "claude-opus-5-6": ["claude-code"],
    "gemini-helium-high": ["agy-gemini"],
    "gemini-4-hydrogen-high": ["agy-gemini"],
    "gemini-4-neon-high": ["agy-gemini"],
    "gemini-4-carbon-high": ["agy-gemini"],
    "claude-sonnet-5-5-high": ["agy-claude-gpt"],
  };
  const known = [
    ...Object.keys(CODEX_LABELS),
    ...Object.keys(CURRENT_CLAUDE_LABELS),
    ...ALLOWED_AGY_MODELS.map(({ slug }) => slug),
  ];
  assertEquals(known.filter(availableReviewer).sort(), Object.keys(ids).sort());
  const names: Record<string, string[]> = {
    Luna: ["codex"],
    Terra: ["codex"],
    Astra: ["codex"],
    Haiku: ["claude-code"],
    Opus: ["claude-code"],
    // A bare "Sonnet" names no tool, so both of its allowances are held.
    Sonnet: ["agy-claude-gpt", "claude-code"],
    Hydrogen: ["agy-gemini"],
    Neon: ["agy-gemini"],
    Carbon: ["agy-gemini"],
    Helium: ["agy-gemini"],
  };
  for (const [reviewer, expected] of Object.entries({ ...ids, ...names })) {
    assert(availableReviewer(reviewer), reviewer);
    // The worker's allowance differs from the expected one, so a wrong default cannot hide.
    const worker = expected.includes("agy-gemini")
      ? { tool: "claude-code" as const, model: "claude-opus-5-6", effort: "high" }
      : { tool: "agy" as const, model: "gemini-4-neon-high", effort: "high" };
    const own = expected.includes("agy-gemini") ? "claude-code" : "agy-gemini";
    const all = [own, ...expected].sort();
    const paths = {
      issue: assignmentAllowances({ skill: "work-issue", worker, issueReviewer: reviewer }),
      override: assignmentAllowances({ skill: "pr-review", worker }, reviewer),
      repair: assignmentAllowances({
        skill: "fix-pr",
        worker,
        prAction: { reviewer } as Assignment["prAction"],
      }),
    };
    for (const [path, allowances] of Object.entries(paths)) {
      assertEquals([...allowances!].sort(), all, `${reviewer} (${path})`);
    }
  }
});

Deno.test("an exact-ID reviewer with an exhausted allowance cannot claim an issue", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A, {
      readAllowanceBalances: () => Promise.resolve({ codex: [0.9], "claude-code": [0] }),
    });
    const run = await startRun(EPIC_SCOPE, options);
    for (const issueReviewer of ["opus", "claude-opus-5-6"]) {
      await assertRejects(
        () =>
          claimAssignment(run.runId, {
            repository: EPIC_SCOPE.repository,
            number: 2355,
            skill: "work-issue",
            issueReviewer,
            worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
          }, options),
        Error,
        "claude-code allowance is unavailable",
      );
    }
  }));

Deno.test("a held worker or reviewer cannot reserve a terminal or allowance for any skill", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    let reads = 0;
    const options = fx.options(SESSION_A, {
      readAllowanceBalances: () => {
        reads++;
        return Promise.resolve({ codex: [1], "agy-claude-gpt": [1, 1], "claude-code": [1, 1] });
      },
    });
    const run = await startRun(EPIC_SCOPE, options);
    const target = { repository: EPIC_SCOPE.repository, number: 2355 };
    for (
      const worker of [
        { tool: "codex", model: "gpt-6.2-sol", effort: "high" },
        { tool: "agy", model: "claude-opus-5-5-high", effort: "high" },
        { tool: "claude-code", model: "claude-fable-5-2", effort: "high", ultracode: false },
      ] as const
    ) {
      for (const skill of ["work-issue", "pr-review", "fix-pr"] as const) {
        await assertRejects(
          () =>
            claimAssignment(run.runId, {
              ...target,
              skill,
              worker,
            }, options),
          Error,
          "unavailable",
        );
      }
      await assertRejects(
        () =>
          claimAssignment(run.runId, {
            ...target,
            skill: "work-issue",
            issueReviewer: worker.model,
            worker: { tool: "codex", model: "gpt-6.1-terra", effort: "high" },
          }, options),
        Error,
        "unavailable",
      );
    }
    const saved = await readRun(run.runId, options);
    assert("record" in saved);
    assertEquals(saved.record.assignments, []);
    assertEquals(reads, 0);
  }));

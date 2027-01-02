// skills_validation.test.ts — web-jam-tools#133
//
// The laptop installs skills by symlinking this repo's skills/*/SKILL.md
// (deno task install-skills). A malformed frontmatter or a dir/name mismatch
// silently breaks skill loading with no CI signal. This test walks every
// skills/*/ directory and asserts:
//   - a SKILL.md exists
//   - its leading YAML frontmatter parses
//   - frontmatter has non-empty `name` + `description`
//   - `name` matches the containing directory name
// It also parses skills/venue-mining/sources.yaml (@std/yaml) and asserts its
// expected top-level shape (a `metros` array of metro records), since a bad
// edit there breaks the next venue-mining run with no CI signal either.
//
// Runs automatically as a normal Deno test under test/, picked up by the
// existing `coverage:check` step — no wiring needed beyond adding this file.

import {
  assert,
  assertEquals,
  assertExists,
  assertFalse,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { parse as parseYaml } from "@std/yaml";
import { join } from "@std/path";
import { installSkills } from "../src/install-skills/lib.ts";
import { installCodex } from "../src/install-codex/install.ts";
import { loadLimits } from "../src/session-load/report.ts";
import { offersBothChoices, reviewersFor } from "../hooks/lib/detect_missing_gate1_choices.ts";

const SKILLS_DIR = new URL("../skills/", import.meta.url).pathname;

Deno.test("cross-AI rules require Codex to look up its running model", async () => {
  const rules = await Deno.readTextFile(new URL("../docs/cross-ai-rules.md", import.meta.url));
  assertStringIncludes(
    rules,
    "On Codex, run `deno task whoami` whenever you need your own model — when Josh asks which model you are, and before `$pr-review` applies the reviewer rule — and never answer from your own context or from `~/.codex/config.toml`.",
  );
});

function assertGate2DuplicateTitleRules(text: string): void {
  const start = text.indexOf("12. **GATE 2 — stop.**");
  const end = text.indexOf("### Phase 3", start);
  assert(start >= 0 && end > start, "Phase 2 Gate 2 item must exist");
  const gate2 = text.slice(start, end);
  assertStringIncludes(gate2, "Every new title passes the duplicate search before Gate 2");
  assertStringIncludes(
    gate2,
    "Where it is different work, the run rewords the title and runs the check again until it passes; Josh is not asked.",
    "Gate 2 must require rewording different work and rerunning without asking Josh",
  );
  assertStringIncludes(
    gate2,
    "Where it is the same work, the run never rewords around the search: the new row leaves the plan and the plan names the existing issue in its place.",
    "Gate 2 must forbid rewording the same work and substitute the existing issue",
  );
}

Deno.test("skills/design-issue/SKILL.md requires both Gate 2 duplicate-title rules (web-jam-tools#1356)", async () => {
  assertGate2DuplicateTitleRules(await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`));
});

Deno.test("Gate 2 duplicate-title validation fails when either rewording rule is removed", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`);
  assertGate2DuplicateTitleRules(text);
  assertThrows(
    () =>
      assertGate2DuplicateTitleRules(text.replace(
        "Where it is different work, the run rewords the title and runs the check again until it passes; Josh is not asked.",
        "",
      )),
    Error,
    "Gate 2 must require rewording different work",
  );
  assertThrows(
    () =>
      assertGate2DuplicateTitleRules(text.replace(
        "Where it is the same work, the run never rewords around the search: the new row leaves the plan and the plan names the existing issue in its place.",
        "",
      )),
    Error,
    "Gate 2 must forbid rewording the same work",
  );
});

/** Split a SKILL.md's contents into { frontmatter, body }. */
function extractFrontmatter(text: string): string {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) {
    throw new Error("no leading '---' YAML frontmatter block found");
  }
  return match[1];
}

function listSkillDirs(): string[] {
  const dirs: string[] = [];
  for (const entry of Deno.readDirSync(SKILLS_DIR)) {
    if (entry.isDirectory) dirs.push(entry.name);
  }
  return dirs;
}

const skillDirs = listSkillDirs();

Deno.test("skills/ directory has at least one skill", () => {
  assert(skillDirs.length > 0, "expected at least one skills/*/ directory");
});

const MAX_DESCRIPTION_CHARS = (await loadLimits()).skillDescription.overMark;

/**
 * Asserts that a skill description is within the `skillDescription` cap.
 * web-jam-tools#1239: Caps each of Josh's own skill descriptions; the cap lives in
 * src/session-load/limits.json.
 */
export function assertSkillDescriptionLength(description: string, skillName = "fixture"): void {
  assert(
    description.length <= MAX_DESCRIPTION_CHARS,
    `skills/${skillName}/SKILL.md: frontmatter "description" must be ${MAX_DESCRIPTION_CHARS} characters or less (got ${description.length} chars)`,
  );
}

for (const dirName of skillDirs) {
  Deno.test(`skills/${dirName}/SKILL.md has valid frontmatter`, async () => {
    const skillMdPath = `${SKILLS_DIR}${dirName}/SKILL.md`;

    let text: string;
    try {
      text = await Deno.readTextFile(skillMdPath);
    } catch (err) {
      throw new Error(`skills/${dirName}/SKILL.md is missing or unreadable: ${err}`);
    }

    const frontmatterText = extractFrontmatter(text);
    // deno-lint-ignore no-explicit-any
    const frontmatter = parseYaml(frontmatterText) as Record<string, any>;

    assertExists(frontmatter, `skills/${dirName}/SKILL.md: frontmatter did not parse`);
    assert(
      typeof frontmatter.name === "string" && frontmatter.name.trim().length > 0,
      `skills/${dirName}/SKILL.md: frontmatter "name" must be a non-empty string`,
    );
    assert(
      typeof frontmatter.description === "string" && frontmatter.description.trim().length > 0,
      `skills/${dirName}/SKILL.md: frontmatter "description" must be a non-empty string`,
    );
    assertSkillDescriptionLength(frontmatter.description, dirName);
    assertEquals(
      frontmatter.name,
      dirName,
      `skills/${dirName}/SKILL.md: frontmatter "name" (${frontmatter.name}) must match its directory name (${dirName})`,
    );
  });
}

Deno.test("skill description length validator passes at the cap and fails one character over (web-jam-tools#1239)", () => {
  assertSkillDescriptionLength("a".repeat(MAX_DESCRIPTION_CHARS), "fixture-at-cap");
  assertThrows(
    () => assertSkillDescriptionLength("a".repeat(MAX_DESCRIPTION_CHARS + 1), "fixture-over-cap"),
    Error,
    `must be ${MAX_DESCRIPTION_CHARS} characters or less (got ${MAX_DESCRIPTION_CHARS + 1} chars)`,
  );
});

Deno.test("every text span removed from a shortened skill description appears word for word in the skill body (web-jam-tools#1239)", async () => {
  const MOVED_DESCRIPTION_SPANS: Record<string, string[]> = {
    "backlog-groom": [
      "Audit all 8 active WebJamApps repos for model-label drift, native dependency & Blocked label drift, executable issue spec quality, untyped issues & native Epic type desync, milestone coverage drift, and stale/duplicate/completed issues. Writes report to ~/Dropbox/web-jam-llms/backlog-groom-report.md, presents findings as a table, and WAITS for Josh's explicit per-item approval before making any GitHub edits.",
    ],
    "book-gig": [
      'filter by +- 2 months gig spacing, trigger venue-mining when density is sparse, generate voice-rule-compliant pitches, record Gate 1 venue-set approval, hold Gate 2 draft copy review loop and record fingerprints (--record-gate2), dispatch approved batches (--send --confirm-drafts), and track venue replies (--replies). Triggered by /book-gig <weekend> [location], "book gig", or "book gigs".',
    ],
    "delegate": [
      'Use the handoff procedure after choosing a tier under the linked model tier design. Triggered when a Fable/Opus session is about to do mechanical or contained-coding work itself, or Josh/the session says "delegate" or "hand off".',
    ],
    "draft-pr": [
      '(`Closes #N` by default; `Part of #N (local step after merge)` with `--local-step` for post-merge local installer or laptop steps; `Part of #N` with `--part-of` for partial PRs or standing run-log/epic issues). Use this to finish ANY coding task in a WebJamApps repo across Claude Code, agy, or Codex instead of calling `gh pr create` directly. Triggered when the user says "open a PR", "draft PR", "finish the task", or when you\'ve completed a coding task on a feature branch.',
    ],
    "drive-cleanup": [
      "Analyze Josh's Google Drive for duplicates, misplaced files, and phone-Sonnet-authored bridge files awaiting merge into the Dropbox-authoritative opus queue. Reports findings as a table, waits for explicit approval, then executes approved actions (including the cross-store bridge). Phase 1 runs a deterministic rclone pre-pass first (clean days cost zero tokens); a subagent (Claude Code: Haiku; agy: inherit) then classifies only the ambiguous remainder. Invoke when Josh asks (or /drive-cleanup) — it does NOT auto-run.",
    ],
    "file-issue": [
      'File a GitHub issue the WebJamApps way — deliverable-first body shape (`## What this builds`), a deliberately chosen model label, every referenced issue/PR cited as repo + number + title, a duplicate search first, epics closing when children close, native Priority set via MCP, and concrete closeable acceptance criteria (no perpetual trackers). Use this instead of calling `gh issue create` (or the GitHub MCP `issue_write` create path) directly. Triggered when a message opens with a filing verb (file, create, open, draft, make, add, log, raise, write), optionally behind a leading affirmation (yes/yeah/yep/ok/okay/sure, optional comma), optionally behind please/pls or can/could/would/will you (please), and optionally go ahead and, followed by up to three short filler words (a, an, the, new, another, quick, separate, follow-up) and then issue, ticket, bug, or bug report (singular or plural) — for example "file an issue", "please create a new issue", "can you open a ticket", "yes file the new issue", or "file the issues" — or when a task needs a tracking issue instead of just being done inline.',
    ],
    "fix-labels": [
      "Recurring GitHub issue-label AND topic-milestone drift-detector across the active WebJamApps repos. Computes label drift (missing / misnamed / miscolored / wrong-repo / non-canonical) by diffing each repo's actual labels against skills/fix-labels/labels.yaml in code (`deno task fix-labels:diff`), with blast radius per label, and milestone-name drift (missing / misspelled / non-canonical) the same way (`deno task fix-labels:milestone-diff`). Waits for Josh's per-item approval, then applies only what he approved. Manual only — `/fix-labels`, never auto-runs. Interactive, hard-gated to Haiku (same pattern as handle-gmails), does NOT dispatch a subagent. A clean workspace reports \"no changes\"; re-run anytime to catch drift that accumulates over time.",
    ],
    "handle-gmails": [
      'Process Josh\'s Gmail inbox one message at a time, newest first. Suggest action (archive / delete / draft reply / label / mark important / mark spam / unsubscribe / next). Pause for approval before executing. Runs on Josh’s chosen model in Claude Code, agy and Codex, and on phone Sonnet (Claude app) — running the identical flow with no local runtime state. Covers joshua.v.sherman@gmail.com primary account only — web.jam.adm@gmail.com is handled manually via the Gmail web UI. Triggered when Josh says "/handle-gmails", "handle my gmails", "process my inbox", or similar.',
    ],
    "memory-cleanup": [
      "Cross-agent memory hygiene audit. Scans every memory surface across all of Josh's agents (Claude Code per-project + shared memory, global and per-repo CLAUDE.md/AGENTS.md, cross-AI rules doc/task queues, bridge-log, hooks.json, and brain scratch files) for staleness, dangling [[links]], index↔file drift, and entries whose tracked issue/PR has closed. The read-only scan runs on a subagent (Haiku on Claude Code; inherit on agy); findings are reported as separate action/flag tables and the skill WAITS for Josh's explicit approval before executing any fix. Edits ONLY the files in the surfaces table — never code. Triggered when Josh types /memory-cleanup or says \"clean up memory\".",
    ],
    "venue-mining": [
      'Three seed modes — metro (seedless sweep), artist (harvest every venue an artist played), venue (verify/enrich one venue, incl. refreshing a DB record). Propose→Josh-approves→create via POST /venue (requires street address for every venue); auto-flip outreachEligible only on a viable booking/general email from a published source (venue site, Google Maps/Business listing, swept publication) — a probed/invented domain requires self-identification per D-49 in the gig-outreach design; NEVER pitches, NEVER scrapes Facebook. Metro registry lives in sources.yaml next to this file; sweep history, cooldowns, publications, coverage areas and exclude keywords live in the backend sweep-history API. Triggered by /venue-mining <metro|artist|venue> <name>, or Josh saying "mine venues", "venue sweep", "find venues in <metro>".',
    ],
    "work-issue": [
      'Start a model-labeled coding task under Claude Code, Antigravity, or Codex. Use when the user types /work-issue <Repo>#<issue-num> (named mode; $work-issue on Codex), or /work-issue with no argument (auto-pick mode, reads ~/Dropbox/web-jam-llms/haiku-issues.md under Claude Code to resolve the next actionable issue; under Antigravity or Codex it stops and asks Josh to name an issue), or says "work-issue", "next", "next task", or "start the next task". An Epic resolves to its startable children for Josh to choose from rather than being implemented directly. Before any code is written, checks the issue against the requirements document it cites and stops to report if the two disagree. Fetches the target GitHub issue, sets up a fresh git branch off dev, and implements it in that repo.',
    ],
  };

  assertEquals(Object.keys(MOVED_DESCRIPTION_SPANS).length, 11);
  for (const [skillName, spans] of Object.entries(MOVED_DESCRIPTION_SPANS)) {
    const text = await Deno.readTextFile(`${SKILLS_DIR}${skillName}/SKILL.md`);
    for (const span of spans) {
      assertStringIncludes(
        text,
        span,
        `skills/${skillName}/SKILL.md must contain moved description text word-for-word`,
      );
    }
  }
});

Deno.test("skills/venue-mining/sources.yaml parses with the expected top-level shape", async () => {
  const sourcesPath = `${SKILLS_DIR}venue-mining/sources.yaml`;
  const text = await Deno.readTextFile(sourcesPath);
  // deno-lint-ignore no-explicit-any
  const parsed = parseYaml(text) as Record<string, any>;

  assertExists(parsed, "sources.yaml did not parse");
  assert(Array.isArray(parsed.metros), "sources.yaml: expected a top-level `metros` array");
  assert(parsed.metros.length > 0, "sources.yaml: expected at least one metro entry");

  for (const metro of parsed.metros) {
    assert(
      typeof metro.slug === "string" && metro.slug.trim().length > 0,
      "sources.yaml: every metro entry needs a non-empty `slug`",
    );
    assert(
      typeof metro.label === "string" && metro.label.trim().length > 0,
      `sources.yaml: metro "${metro.slug}" needs a non-empty \`label\``,
    );
    assert(
      typeof metro.driveTier === "string" && metro.driveTier.trim().length > 0,
      `sources.yaml: metro "${metro.slug}" needs a non-empty \`driveTier\``,
    );
    assert(
      !("publication" in metro),
      `sources.yaml: metro "${metro.slug}" must not contain \`publication\``,
    );
    assert(
      !("lastSwept" in metro),
      `sources.yaml: metro "${metro.slug}" must not contain \`lastSwept\``,
    );
    assert(
      !("notes" in metro),
      `sources.yaml: metro "${metro.slug}" must not contain \`notes\``,
    );
    assert(
      !("coverageArea" in metro),
      `sources.yaml: metro "${metro.slug}" must not contain \`coverageArea\``,
    );
    assert(
      !("excludeKeywords" in metro),
      `sources.yaml: metro "${metro.slug}" must not contain \`excludeKeywords\``,
    );
  }
});

Deno.test("skills/file-issue/SKILL.md contains the hook and skill both-surfaces rule", async () => {
  const fileIssuePath = `${SKILLS_DIR}file-issue/SKILL.md`;
  const text = await Deno.readTextFile(fileIssuePath);

  assert(
    text.includes("Hook and Skill Issues Must Target Both Claude Code and agy/Antigravity"),
    "skills/file-issue/SKILL.md must contain the numbered rule 'Hook and Skill Issues Must Target Both Claude Code and agy/Antigravity' in the Before you file section",
  );
});

Deno.test("skills/file-issue/SKILL.md contains the three-outcomes guard rule, pointer, and purely additive rule", async () => {
  const fileIssuePath = `${SKILLS_DIR}file-issue/SKILL.md`;
  const text = await Deno.readTextFile(fileIssuePath);

  // Item 2 pointer to Item 15
  assert(
    text.includes("See item 15 below for the three-outcome specification and model floor"),
    "skills/file-issue/SKILL.md item 2 must contain a pointer sentence to item 15",
  );

  // Item 15: A Guard Has Three Outcomes, Not Two
  assert(
    text.includes("A Guard Has Three Outcomes, Not Two"),
    "skills/file-issue/SKILL.md must contain the numbered rule 'A Guard Has Three Outcomes, Not Two' in the Before you file section",
  );
  assert(
    text.includes(
      "the lookup errors, the API times out, the file is missing, or the field is absent",
    ),
    "skills/file-issue/SKILL.md item 15 must name lookup errors, API timeout, missing file, and absent field failure cases",
  );
  assert(
    text.includes("refuses") && text.includes("proceeds"),
    "skills/file-issue/SKILL.md item 15 must use the vocabulary of whether the system refuses or proceeds",
  );
  assert(
    text.includes("`Flash` floor"),
    "skills/file-issue/SKILL.md item 15 must specify the Flash floor",
  );

  // Item 16: Guardrail and Rules Edits Must Be Purely Additive
  assert(
    text.includes("Guardrail and Rules Edits Must Be Purely Additive"),
    "skills/file-issue/SKILL.md must contain the numbered rule 'Guardrail and Rules Edits Must Be Purely Additive' in the Before you file section",
  );
  assert(
    text.includes("purely additive"),
    "skills/file-issue/SKILL.md item 16 must specify purely additive rule edits",
  );
  assert(
    text.includes("AGENTS.md") && text.includes("docs/cross-ai-rules.md"),
    "skills/file-issue/SKILL.md item 16 must name AGENTS.md, docs/cross-ai-rules.md, and skill body",
  );
});

Deno.test("skills/file-issue/SKILL.md item 14 splits both-surfaces acceptance criteria by change kind and bans the hooks/lib path", async () => {
  const fileIssuePath = `${SKILLS_DIR}file-issue/SKILL.md`;
  const text = await Deno.readTextFile(fileIssuePath);

  // Structural change kind still names an installer per surface
  assert(
    text.includes("Structural change: one acceptance criterion per surface, naming the installer."),
    "skills/file-issue/SKILL.md item 14 must keep the structural-change bullet naming an installer per surface",
  );

  // Content-only change kind names the resolution check instead of an installer
  assert(
    text.includes(
      "Content-only change: one acceptance criterion per surface, naming the resolution check, not an installer.",
    ),
    "skills/file-issue/SKILL.md item 14 must add the content-only-change bullet naming the resolution check",
  );
  assert(
    text.includes("needs no installer: `git pull` on `dev` makes it live on both surfaces"),
    "skills/file-issue/SKILL.md item 14 must state that a content-only change needs no installer",
  );

  // A new supporting file inside an already-installed skill directory is content-only
  assert(
    text.includes(
      "a new or existing supporting file inside an already-installed skill directory (e.g. adding `skills/fix-labels/labels.yaml` to the already-installed `fix-labels` skill)",
    ),
    "skills/file-issue/SKILL.md item 14 must classify a new supporting file in an already-installed skill directory as content-only",
  );

  // A brand-new hooks/lib/*.ts module consumed by an already-installed hook is content-only, not structural
  assert(
    text.includes(
      "A brand-new `hooks/lib/*.ts` module consumed by an already-installed hook is **not** a new hook under this bullet",
    ),
    "skills/file-issue/SKILL.md item 14's structural bullet must disclaim a new hooks/lib/*.ts module as not a new hook",
  );
  assert(
    text.includes(
      "a new or existing shared `hooks/lib/*.ts` module consumed by an already-installed hook",
    ),
    "skills/file-issue/SKILL.md item 14's content-only bullet must classify a new hooks/lib/*.ts module as content-only",
  );

  // Skill case: two genuinely distinct symlinks, one criterion per surface as before
  assert(
    text.includes(
      "For a **skill**, `~/.claude/skills/<skill>` and `~/.gemini/config/plugins/webjam-tasks/skills/<skill>` are two genuinely distinct symlinks, so the `## Acceptance criteria` section asserts, per surface, that the installed symlink still resolves into the canonical clone.",
    ),
    "skills/file-issue/SKILL.md item 14 must keep the skill content-only case as two distinct symlink assertions",
  );

  // Hook case: only one hook symlink, so the agy criterion asserts the hooks.json shim registration, not a second symlink
  assert(
    text.includes(
      "For a **hook or a `hooks/lib/*.ts` module**, there is only one hook symlink (`~/.claude/hooks/<hook>.sh`)",
    ),
    "skills/file-issue/SKILL.md item 14 must state that a hook or hooks/lib/*.ts module has only one hook symlink",
  );
  assert(
    text.includes(
      "for a `PreToolUse` or `PostToolUse` hook, which carries a `~/.gemini/config/hooks.json` shim registration, the agy criterion asserts that registration still targets that same `$HOME/.claude/hooks/` path",
    ),
    "skills/file-issue/SKILL.md item 14 must state the agy criterion for a PreToolUse/PostToolUse hook content-only change asserts the hooks.json shim registration",
  );

  // Hook case: a SessionStart/Stop lifecycle hook carries NO agy registration at all (registering
  // one there disables agy's entire hooks config), so the agy criterion asserts that absence as a
  // deliberate fact rather than inventing a path or registration to assert instead.
  assert(
    text.includes(
      "for a `SessionStart` or `Stop` hook, `~/.gemini/config/hooks.json` carries no registration for it at all and never can",
    ),
    "skills/file-issue/SKILL.md item 14 must state that a SessionStart/Stop hook carries no agy hooks.json registration at all",
  );
  assert(
    text.includes(
      "registering either lifecycle event silently disables agy's entire hooks config (`docs/agy-hooks.md` finding 9)",
    ),
    "skills/file-issue/SKILL.md item 14 must cite docs/agy-hooks.md finding 9 for why lifecycle hooks are never registered with agy",
  );
  assert(
    text.includes(
      "so the agy criterion asserts that fact plainly: the hook has no `~/.gemini/config/hooks.json` registration, and the content change has no agy-side effect",
    ),
    "skills/file-issue/SKILL.md item 14 must state the no-registration agy criterion wording for a SessionStart/Stop hook",
  );
  assert(
    text.includes(
      "Never invent an agy-side path or registration for a `SessionStart`/`Stop` hook to satisfy this criterion.",
    ),
    "skills/file-issue/SKILL.md item 14 must prohibit inventing an agy-side path or registration for a SessionStart/Stop hook",
  );

  // agy-only hooks: the mirror case on the Claude Code side. These are symlinked into
  // ~/.claude/hooks/ like every other hook but are never registered in Claude Code's
  // settings.json, so a bare symlink-resolution criterion would be true while implying a
  // Claude-Code-side effect that cannot occur.
  assert(
    text.includes(
      "except for a hook listed in `scripts/install-hooks.sh`'s `AGY_ONLY_PRE_TOOL_USE_HOOKS` array (`hooks/agy-model-guard.sh`, `hooks/block-agy-gmail-send-delete.sh`)",
    ),
    "skills/file-issue/SKILL.md item 14 must carve out the AGY_ONLY_PRE_TOOL_USE_HOOKS hooks from the Claude Code symlink-resolution criterion",
  );
  assert(
    text.includes(
      "is deliberately never registered in Claude Code's `settings.json`, because it depends on agy-native payload fields Claude Code's hook payload does not carry",
    ),
    "skills/file-issue/SKILL.md item 14 must state why an agy-only hook carries no Claude Code settings.json registration",
  );
  assert(
    text.includes(
      "asserting only that the symlink resolves would be a true statement implying a Claude-Code-side effect that cannot occur",
    ),
    "skills/file-issue/SKILL.md item 14 must state why a bare symlink assertion is hollow for an agy-only hook",
  );
  assert(
    text.includes(
      "the Claude Code criterion instead asserts that fact plainly: the hook has no Claude Code `settings.json` registration, and the content change has no Claude-Code-side effect",
    ),
    "skills/file-issue/SKILL.md item 14 must state the no-registration Claude Code criterion wording for an agy-only hook",
  );
  assert(
    text.includes(
      "Never invent a Claude Code registration for an agy-only hook to satisfy this criterion.",
    ),
    "skills/file-issue/SKILL.md item 14 must prohibit inventing a Claude Code registration for an agy-only hook",
  );

  // Explicit prohibition on asserting a ~/.claude/hooks/lib/ path
  assert(
    text.includes("Never assert a `~/.claude/hooks/lib/` path."),
    "skills/file-issue/SKILL.md item 14 must prohibit asserting a ~/.claude/hooks/lib/ path",
  );
  assert(
    text.includes(
      "`hooks/lib/` is never installed by `scripts/install-hooks.sh`, so that path does not exist",
    ),
    "skills/file-issue/SKILL.md item 14 must state that hooks/lib/ is never installed and the path does not exist",
  );
});

Deno.test("skills/file-issue/SKILL.md item 14 defines the three single-surface exemptions and forbids exempting hooks registered by agy or Codex (web-jam-tools#819)", async () => {
  const fileIssuePath = `${SKILLS_DIR}file-issue/SKILL.md`;
  const text = await Deno.readTextFile(fileIssuePath);

  assert(
    text.includes("work on a path under `~/.claude/`") ||
      text.includes("Work on a path under `~/.claude/`"),
    "skills/file-issue/SKILL.md item 14 must name the ~/.claude/ exemption",
  );
  assertStringIncludes(
    text,
    "work on a Claude Code settings file",
  );
  assertStringIncludes(
    text,
    "work on a hook that the installers register on Claude Code alone",
  );
  assertStringIncludes(
    text,
    "The issue names which of the three made it exempt and, for a hook, shows where it is registered.",
  );
  assertStringIncludes(
    text,
    "Where a hook is registered cannot be established, it is not exempt (fails closed).",
  );
  assertStringIncludes(
    text,
    "A hook that agy or Codex also registers is never exempt, whatever its event",
  );
});

Deno.test("skills/file-issue/SKILL.md contains the issue titles rule for PM audience, skill/feature prefix, and Epic citation (#869)", async () => {
  const fileIssuePath = `${SKILLS_DIR}file-issue/SKILL.md`;
  const text = await Deno.readTextFile(fileIssuePath);

  assert(
    text.includes(
      "Issue Titles for Project Manager Audience with Skill/Feature Prefix and Epic Citation",
    ),
    "skills/file-issue/SKILL.md must contain the numbered rule 'Issue Titles for Project Manager Audience with Skill/Feature Prefix and Epic Citation' in Before you file",
  );
  assert(
    text.includes("Written for a Project Manager Audience"),
    "skills/file-issue/SKILL.md must require titles written for a project manager audience",
  );
  assert(
    text.includes("Skill or Feature Scope Prefix"),
    "skills/file-issue/SKILL.md must require skill or feature prefix where applicable",
  );
  assert(
    text.includes("Link/Cite Parent Epic"),
    "skills/file-issue/SKILL.md must require linking and citing parent Epic where applicable",
  );
});

Deno.test("skills/file-issue/SKILL.md announces permission-prompt count and forbids deferred verifications (web-jam-tools#1114)", async () => {
  const fileIssuePath = `${SKILLS_DIR}file-issue/SKILL.md`;
  const text = await Deno.readTextFile(fileIssuePath);

  // Permission prompt count announcement at step 0 of How to file it
  assertStringIncludes(
    text,
    "Before the first issue write of a filing run, state how many permission prompts filing will raise and that switching the session's permission mode for the filing silences them, for the duration, persisting nothing.",
  );

  // Item 18: deferred verification rule
  assert(
    text.includes("An Issue Body May Never Defer a Verification") ||
      text.includes("An issue body may never defer a verification"),
    "skills/file-issue/SKILL.md must contain the numbered rule 'An Issue Body May Never Defer a Verification' in Before you file",
  );
  assertStringIncludes(
    text,
    'No "this must be checked before removal", no "assumed but not confirmed", no "verify against X first"',
  );
  assertStringIncludes(
    text,
    "If a fact can be established by reading a file, running a command, or checking history, it is established before the issue is called ready",
  );
  assertStringIncludes(
    text,
    "The only thing that may stay open is something genuinely needing Josh's own knowledge or a credential the agent lacks, and that is presented as a numbered decision",
  );
  assertStringIncludes(
    text,
    'web-jam-tools#1115 "hooks: refuse at issue create a body that defers a verification"',
  );
});

/**
 * Asserts that skills/file-issue/SKILL.md rule 10 carries the four Priority level tests
 * and the default of Medium, as stated in the design document (web-jam-tools#1347).
 */
export function assertFileIssueRule10PriorityLevelTests(text: string): void {
  const rule10Match = text.match(
    /10\.\s+\*\*Set Native Priority Field[\s\S]*?(?=\n\s*11\.\s+\*\*|$)/,
  );
  assert(
    rule10Match !== null,
    "skills/file-issue/SKILL.md must contain rule 10 ('Set Native Priority Field')",
  );
  const rule10 = rule10Match[0];

  const urgentIndex = rule10.indexOf(
    "Something live is broken, exposed or losing data. Other open issues are waiting on it and nothing open blocks it. Josh says it is urgent.",
  );
  assert(
    urgentIndex !== -1,
    "skills/file-issue/SKILL.md rule 10 must carry the Urgent level test ('Something live is broken, exposed or losing data. Other open issues are waiting on it and nothing open blocks it. Josh says it is urgent.')",
  );

  const highIndex = rule10.indexOf(
    "It is a defect that costs something every time it is hit: a wrong result, wasted tokens, an extra review round.",
  );
  assert(
    highIndex !== -1,
    "skills/file-issue/SKILL.md rule 10 must carry the High level test ('It is a defect that costs something every time it is hit: a wrong result, wasted tokens, an extra review round.')",
  );

  const lowIndex = rule10.indexOf("It is nice to have, and nothing waits on it.");
  assert(
    lowIndex !== -1,
    "skills/file-issue/SKILL.md rule 10 must carry the Low level test ('It is nice to have, and nothing waits on it.')",
  );

  const mediumIndex = rule10.indexOf("Nothing above fits.");
  assert(
    mediumIndex !== -1,
    "skills/file-issue/SKILL.md rule 10 must carry the Medium level test ('Nothing above fits.')",
  );

  assert(
    lowIndex < mediumIndex,
    "skills/file-issue/SKILL.md rule 10 must order Low before Medium fallback so Low is reachable under first-match",
  );

  assert(
    rule10.includes("Medium is the default") ||
      (rule10.includes("This is the default.") && rule10.includes("Medium")),
    "skills/file-issue/SKILL.md rule 10 must state the default of Medium",
  );

  assert(
    rule10.includes(
      "Whether other open issues are waiting on an issue is read from GitHub's native dependency links, never from body prose.",
    ),
    "skills/file-issue/SKILL.md rule 10 must state that open issues waiting is read from native dependency links",
  );
}

Deno.test("skills/file-issue/SKILL.md rule 10 carries the four Priority level tests and Medium default (web-jam-tools#1347)", async () => {
  const fileIssuePath = `${SKILLS_DIR}file-issue/SKILL.md`;
  const text = await Deno.readTextFile(fileIssuePath);

  assertFileIssueRule10PriorityLevelTests(text);
});

Deno.test("assertFileIssueRule10PriorityLevelTests fails when rule 10 loses any of the four level tests, misorders the Medium fallback before Low, or loses the default of Medium (web-jam-tools#1347)", async () => {
  const fileIssuePath = `${SKILLS_DIR}file-issue/SKILL.md`;
  const text = await Deno.readTextFile(fileIssuePath);

  // Fails when Urgent level test is missing
  assertThrows(
    () =>
      assertFileIssueRule10PriorityLevelTests(
        text.replace(
          "Something live is broken, exposed or losing data. Other open issues are waiting on it and nothing open blocks it. Josh says it is urgent.",
          "",
        ),
      ),
    Error,
    "Urgent level test",
  );

  // Fails when High level test is missing
  assertThrows(
    () =>
      assertFileIssueRule10PriorityLevelTests(
        text.replace(
          "It is a defect that costs something every time it is hit: a wrong result, wasted tokens, an extra review round.",
          "",
        ),
      ),
    Error,
    "High level test",
  );

  // Fails when Medium level test is missing
  assertThrows(
    () =>
      assertFileIssueRule10PriorityLevelTests(
        text.replace("Nothing above fits.", ""),
      ),
    Error,
    "Medium level test",
  );

  // Fails when Low level test is missing
  assertThrows(
    () =>
      assertFileIssueRule10PriorityLevelTests(
        text.replace("It is nice to have, and nothing waits on it.", ""),
      ),
    Error,
    "Low level test",
  );

  // Fails when Medium fallback is placed before Low (making Low unreachable under first-match)
  assertThrows(
    () =>
      assertFileIssueRule10PriorityLevelTests(
        text.replace(
          /\| Low \|[^\n]+\n\s*\| Medium \|[^\n]+/,
          "| Medium | Planned work | Nothing above fits. This is the default. |\n      | Low | When there is time | It is nice to have, and nothing waits on it. |",
        ),
      ),
    Error,
    "Low before Medium",
  );

  // Fails when default of Medium is missing
  assertThrows(
    () =>
      assertFileIssueRule10PriorityLevelTests(
        text
          .replace("Medium is the default", "Medium is standard")
          .replace("This is the default.", "This is standard."),
      ),
    Error,
    "default of Medium",
  );
});

Deno.test("skills/design-issue/SKILL.md contains the both-surfaces rule and refusal table entry", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  // Both surfaces rule in prose
  assertStringIncludes(
    text,
    "Everything this skill designs works on both Claude Code and agy/Antigravity.",
  );
  assertStringIncludes(
    text,
    "surface-neutral paths are this repository's `deno task` entries, the `gh` CLI, and CI",
  );
  assertStringIncludes(
    text,
    "fails when depending on Claude-only hooks, Claude memory, or mcp__* tools",
  );

  // Design doc ## Both surfaces section requirement
  assertStringIncludes(
    text,
    "**Every design document carries a `## Both surfaces` section**",
  );
  assertStringIncludes(
    text,
    "`deno task design:lint-doc` fails a document that omits it",
  );

  // Matching row in What It Refuses to Do table
  assertStringIncludes(
    text,
    "| design a mechanism that works on only one agent surface (Claude Code or agy/Antigravity) without stopping for discussion |",
  );
});

Deno.test("skills/design-issue/SKILL.md uses <topic>-runbook.md runbook naming convention with no josh-steps", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(
    text,
    "~/Dropbox/web-jam-llms/<Theme>/<topic>-runbook.md",
  );
  assertStringIncludes(
    text,
    "Runbooks are named `<topic>-runbook.md`.",
  );
  assertFalse(text.includes("manual-steps-"));
  const workIssue = await Deno.readTextFile(`${SKILLS_DIR}work-issue/SKILL.md`);
  assertStringIncludes(workIssue, "design-issue-runbook.md");
  assertFalse(workIssue.includes("manual-steps-"));
  assertFalse(
    text.includes("josh-steps"),
    "skills/design-issue/SKILL.md must not contain any occurrences of 'josh-steps'",
  );
});

Deno.test("skills/design-issue/SKILL.md contains resume rule in Phase 1 step 1", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(
    text,
    "**Resume rather than restart:** Resolving the canonical design document is a precondition of the run itself rather than of creating one, so every run — including one that creates no document at all — looks in the theme folder for an existing `<topic>-design.md` and continues from its decision record; a run that wants a fresh document says so.",
  );
});

Deno.test("skills/design-issue/SKILL.md states canonical-document resolution as a precondition of the run, in exactly one place (STEP ZERO) (web-jam-tools#942, web-jam-tools#1113)", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  // Phase 1 step zero: the check is reached before any decision is put to Josh.
  assertStringIncludes(
    text,
    "0. **STEP ZERO — resolve the canonical design document, and read it, before any decision is put to Josh.**",
  );
  assertStringIncludes(
    text,
    "it happens at the start of every design run (Epic, Feature, Task or Bug alike), including a run that will never write a document",
  );

  // The step-zero read requirement, and its three outcomes.
  assertStringIncludes(text, "Read it end to end — decisions-record appendix included");
  assertStringIncludes(text, "**No canonical document exists (exit 1).**");
  assertStringIncludes(text, "**The check cannot tell which of the two applies (exit 2).**");
  assertStringIncludes(text, "**The run REFUSES and stops**");

  // The refusals table carries both new refusals beside the pre-existing duplicate-file one.
  assertStringIncludes(
    text,
    "| put any decision to Josh before resolving the topic's canonical design document and reading it end to end, decisions-record appendix included |",
  );
  assertStringIncludes(
    text,
    "| continue a design run when the canonical-document check cannot tell whether a document exists",
  );
  assertStringIncludes(
    text,
    "| create a redundant parallel design document (e.g. `*-phase-2-design.md`) for a feature or skill that already has a canonical design document in `~/Dropbox/web-jam-llms/<Theme>/` |",
  );

  // Canonical-document discovery is described in exactly one place (STEP ZERO) — the duplicate
  // bullets under step 1 and the duplicate Major Revision protocol section are deleted (web-jam-tools#1113).
  assertEquals(
    text.includes("### Automatic Feature Matching & Major Revision Protocol"),
    false,
    "skills/design-issue/SKILL.md must not contain the duplicate ### Automatic Feature Matching & Major Revision Protocol section",
  );
  assertEquals(
    text.includes("Automatic Feature Matching & Canonical Document Discovery"),
    false,
    "skills/design-issue/SKILL.md must not contain the duplicate Automatic Feature Matching & Canonical Document Discovery bullet under step 1",
  );
  assertEquals(
    text.includes("5. **Fail Closed When Discovery Cannot Answer:**"),
    false,
    "skills/design-issue/SKILL.md must not contain Fail Closed heading from deleted protocol section",
  );

  for (
    const staleTrigger of [
      "Before creating a design document, look in the theme folder",
      "Before creating a new file, run `deno task design:candidates",
      "for pre-existing canonical design documents (`<topic>-design.md` or `<topic>-skill-design.md`) before creating a new document",
    ]
  ) {
    assertEquals(
      text.includes(staleTrigger),
      false,
      `skills/design-issue/SKILL.md still triggers the canonical-document check on creating a document: "${staleTrigger}"`,
    );
  }
});

Deno.test("skills/design-issue/SKILL.md specifies Phase 4 runs on Claude Code only and is skipped on agy", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(
    text,
    "### Phase 4 — End-of-Run Memory Consume/Delete (Claude Code only; skipped on agy)",
  );
  assertStringIncludes(
    text,
    "**Surface scope:** Phase 4 runs on Claude Code only. It reads Claude Code's private memory directory (`~/.claude/projects/-home-joshua/memory/`) to decide which rules move into a skill body, and agy has no such directory. On agy, Phase 4 is skipped entirely, rather than silently doing nothing.",
  );
});

Deno.test("skills/design-issue/SKILL.md has deleted the Consumed rules appendix", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertFalse(
    text.includes("## Consumed rules"),
    "skills/design-issue/SKILL.md must not contain the Consumed rules appendix heading",
  );
});

Deno.test("skills/design-issue/SKILL.md requires issue body and Needs Design label to be reconciled together", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  // Numbered step in Phase 2 adjoining Needs Design label-removal step
  assertStringIncludes(
    text,
    "11. **Reconcile stale issue bodies and `Needs Design` label removals together in the same run — never separately.**",
  );
  assertStringIncludes(
    text,
    "Removing the `Needs Design` label and rewriting the issue's stale body sections happen in the same run — never separately (striking questions the design document answers, repointing design references, and reconciling scope against the approved plan).",
  );

  // Extended Gate 2 four-part reason naming specific stale body sections
  assertStringIncludes(
    text,
    "2. **why the design work that label asked for is now done** — naming the design document, the issues filed from it, and the specific stale body sections being rewritten (striking questions the design document answers, repointing design references, and reconciling scope);",
  );

  // Points at deno task design:stale-bodies
  assertStringIncludes(
    text,
    "`deno task design:stale-bodies`",
  );
});

Deno.test("skills/pr-review/SKILL.md uses ### 🟡 Suggestions heading and not Actionable Feedback & Suggestions", async () => {
  const prReviewPath = `${SKILLS_DIR}pr-review/SKILL.md`;
  const text = await Deno.readTextFile(prReviewPath);

  assertStringIncludes(
    text,
    "### 🟡 Suggestions",
  );
  assertStringIncludes(
    text,
    "### 🟡 Suggestions",
  );
  assertFalse(
    text.includes("Actionable Feedback & Suggestions"),
    "skills/pr-review/SKILL.md must not contain the superseded 'Actionable Feedback & Suggestions' heading",
  );
});

Deno.test("pr-review scope exemption still reviews rules on their merits", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}pr-review/SKILL.md`);
  assertStringIncludes(text, "never flag them as out of scope");
  assertStringIncludes(text, "never flag them as out of scope or require a `/learn` invocation");
});

Deno.test("pr-review keeps the repository guardrails and the deno.json version suggestion", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}pr-review/SKILL.md`);
  for (
    const rule of [
      "A required-field asterisk never wraps alone",
      "`white-space: nowrap`",
      "floating admin and utility buttons are tiny",
      "`right: 0.25rem`",
      "`loginWithGoogle()` directly on first click",
      "`.footer-logo-icon`",
      "`public/_headers`",
      "`Cache-Control: public, max-age=31536000, immutable`",
      "strips `sort`\nfrom `req.query`",
      "gets a Suggestion to leave it untouched",
    ]
  ) assertStringIncludes(text, rule);
});

Deno.test("skills/design-issue/SKILL.md contains absolute standing rule that skill never dispatches", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(
    text,
    '**ABSOLUTE STANDING RULE:** The skill **NEVER dispatches.** It ends at "the issues exist". It never spawns a build agent, hands work to a lane, starts a worktree, or runs `/work-issue`.',
  );
  assertStringIncludes(
    text,
    "| **dispatch — spawn a build agent, hand work to a lane, start a worktree, run `/work-issue`** | absolute standing rule |",
  );
  assertStringIncludes(
    text,
    "| offer dispatch as a next step in the same breath as reporting what it filed | same rule, quieter failure |",
  );
});

Deno.test("Design Issue points to the sizing checklist in the published design", async () => {
  const skill = await Deno.readTextFile("skills/design-issue/SKILL.md");
  const sizing = skill.split("### Sizing work")[1]?.split("### Sized by Case List")[0];
  assertExists(sizing);
  assertStringIncludes(sizing, "../../publications/design-issue.md#sizing");
  assertFalse(skill.includes("roughly 600 changed lines"));
  const document = await Deno.readTextFile("publications/design-issue.md");
  const section = document.split("### Sizing\n")[1].split("\n### ")[0].replace(/\s+/g, " ");
  for (
    const requirement of [
      "reviewer's burden in one sitting",
      "one repository",
      "one layer, frontend or backend, not both",
      "roughly 600 changed lines or fewer (additions plus deletions), excluding lockfiles and generated files",
      "no schema or data migration",
      "that repository's own test, lint or build commands",
      "each carrying its dependencies, linked natively",
    ]
  ) assertStringIncludes(section, requirement);
});

Deno.test("skills/design-issue/SKILL.md contains Decision-Readiness rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### Decision-Readiness Rule");
  assertStringIncludes(
    text,
    "A decision is not ready to put to Josh until these conditions are met:",
  );
  assertStringIncludes(
    text,
    "1. **Exactly ONE decision per turn** — present one focused question per turn, with enough detail for Josh to decide it on its own.",
  );
  assertStringIncludes(
    text,
    "2. **The mechanism is explained** in Josh's terms before the question — every component the question turns on, described plainly, including machinery discovered mid-session that Josh has never seen.",
  );
  assertStringIncludes(
    text,
    "3. **Every option carries what it actually costs** — what happens in this session, what work it creates, what it collides with, what it risks, and what it gives up.",
  );
  assertStringIncludes(
    text,
    "4. **The recommendation comes last** — after both the mechanism and the options' costs, never instead of them and never before them.",
  );
  assertStringIncludes(
    text,
    '5. **No option rests on an unfinished lookup** — every "not verified", "unknown" or "may" in the option list that a cheap check can settle (no spend, no outward action) is settled before the question is sent, starting with the design document\'s own Load-bearing premises table.',
  );
  assertStringIncludes(
    text,
    '- **The workaround recommendation:** Recommending "accept it and document it" — an option that leaves a defect in place and gives Josh a habit to remember — while the real fix sits in the list marked "not verified".',
  );
  assertStringIncludes(
    text,
    'The test is Josh\'s reply: if it comes back as *"I need more details to decide"* or *"I am confused"*, the question was defective, and the repair belongs in the question rather than in a follow-up patching around it.',
  );
});

Deno.test("skills/design-issue/SKILL.md contains Edit-Reconciliation rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### Edit-Reconciliation Rule");
  assertStringIncludes(
    text,
    "Replacing a paragraph is not the complete edit. An edit is finished only when the text around it has been re-read and reconciled:",
  );
  assertStringIncludes(
    text,
    "- After any replacement, read the paragraph before and the paragraph after in full.",
  );
  assertStringIncludes(
    text,
    "- Confirm the passage makes each point exactly once, contains no duplicate conclusions, and still argues in one consistent direction.",
  );
  assertStringIncludes(
    text,
    "- A patch applied without reading its neighboring paragraphs is not done.",
  );
});

Deno.test("skills/design-issue/SKILL.md contains Epic or Flat rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### Epic or Flat");
  assertStringIncludes(
    text,
    "Propose an **epic with children** when the work spans more than one repo, needs more than three issues, or has halves proved by different kinds of evidence. Otherwise propose a **flat set**, or a single issue.",
  );
  assertStringIncludes(
    text,
    "Never propose an epic that is only a container. The heuristic test is whether there is a shared artifact the children point at (not whether the children share a cause).",
  );
  assertStringIncludes(
    text,
    "If the only thing an epic would add is a title, the plan is a flat set.",
  );
});

Deno.test("skills/design-issue/SKILL.md contains Closeable, Always rule pointer (web-jam-tools#1113)", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### Closeable, Always");
  assertStringIncludes(
    text,
    'Follows `skills/file-issue/SKILL.md` item 3 ("Draft acceptance criteria that let the issue CLOSE (Epics close when children close)").',
  );
  assertEquals(
    text.includes("Every issue must be closeable. A non-epic closes when its work is done"),
    false,
    "skills/design-issue/SKILL.md must not restate full Closeable, Always rule",
  );
});

Deno.test("skills/design-issue/SKILL.md states shared rules once via pointers and announces permission-prompt count (web-jam-tools#1113)", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  // Phase 2 item 7 pointer to file-issue item 17
  assertStringIncludes(
    text,
    '- **Issue Titles**: Follows `skills/file-issue/SKILL.md` item 17 ("Issue Titles for Project Manager Audience with Skill/Feature Prefix and Epic Citation").',
  );
  assertEquals(
    text.includes(
      "Proposed titles in the plan table must be written for a project manager audience",
    ),
    false,
    "skills/design-issue/SKILL.md must not restate full Issue Titles rule",
  );

  // Phase 3 item 16 pointer to file-issue item 10
  assertStringIncludes(
    text,
    '16. **Set the native Priority field, then verify it by reading it back**, following `skills/file-issue/SKILL.md` item 10 ("Set Native Priority Field via MCP or create-issue.ts, Never via gh issue create / gh issue edit — Then Verify It by Reading It Back").',
  );
  assertEquals(
    text.includes("gh issue create / gh issue edit cannot set a native field"),
    false,
    "skills/design-issue/SKILL.md must not restate full native Priority rule",
  );

  // Phase 3 permission prompt count announcement
  assertStringIncludes(
    text,
    "Before the first issue write of the filing run, state how many permission prompts filing will raise and that switching the session's permission mode for the filing silences them, for the duration, persisting nothing.",
  );
});

Deno.test("skills/design-issue/SKILL.md contains Proved by Something rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### Proved by Something");
  assertStringIncludes(
    text,
    "The `Tests` column states what proves each issue — unit tests, a Playwright e2e spec, a full-stack run, or none — and why. The skill proposes; Josh rules per issue at GATE 2. It never silently drops coverage and never forces it.",
  );
  assertStringIncludes(
    text,
    "Regression matters as much as the new feature, and a full-stack test must be runnable locally, not only in CircleCI.",
  );
});

Deno.test("skills/design-issue/SKILL.md contains Manual Steps & Verification Pairs rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "## Manual Steps & Verification Pairs");
  assertStringIncludes(
    text,
    "Every manual step handed to Josh — whether handed over interactively in chat or filed as a GitHub issue, and whether occurring before or after Gate 1 — **must always have a numbered runbook file** created at:",
  );
  assertStringIncludes(
    text,
    "~/Dropbox/web-jam-llms/<Theme>/<topic>-runbook.md",
  );
  assertStringIncludes(
    text,
    "There are **no carve-outs** for steps handed over in chat rather than filed as issues, and **no carve-outs** for steps that occur before Gate 1.",
  );
  assertStringIncludes(
    text,
    "**Every manual step is a pair:**",
  );
  assertStringIncludes(
    text,
    "Manual steps never live inside an agent's execution issue.",
  );
});

Deno.test("skills/design-issue/SKILL.md contains Separate Verification Surfaces rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(
    text,
    "### Separate Verification Surfaces (No Composite Manual Issues)",
  );
  assertStringIncludes(
    text,
    "Manual artifact / documentation / UI inspection (e.g., verifying generated Markdown/HTML or live web UIs in Google Chrome) and live demonstration / procedure walkthroughs (e.g., executing real-world instructional steps with a learner or external party) are fundamentally distinct verification surfaces with different execution contexts, timelines, and acceptance criteria.",
  );
  assertStringIncludes(
    text,
    "- **NEVER combine artifact/doc/UI inspection and live procedure walkthroughs into a single composite `Josh` issue.**",
  );
  assertStringIncludes(
    text,
    "- They must always be planned and filed as separate, standalone `Josh` manual verification issues, each with its own distinct runbook path and close criteria.",
  );
});

Deno.test("skills/design-issue/SKILL.md contains Runbook Format Requirements rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### Runbook Format Requirements");
  assertStringIncludes(
    text,
    "Every runbook file must follow this exact format:",
  );
  assertStringIncludes(
    text,
    "- **Professional, role-agnostic title:** Never include personal names",
  );
  assertStringIncludes(
    text,
    '- **Sequential step numbering:** Steps must be explicitly numbered sequentially (`## STEP 1`, `## STEP 2`, ...), or against a known total ("Step 2 of 6").',
  );
  assertStringIncludes(
    text,
    "- **Detailed, literal commands:** Every shell command, script invocation, or path must be written out completely as a literal, copy-pasteable command snippet with real values/flags filled in",
  );
  assertStringIncludes(
    text,
    "- **What each step proves:** Explain explicitly what each step tests or proves.",
  );
  assertStringIncludes(
    text,
    "- **What a correct result looks like:** State clearly the exact expected output, exit status, or visible behavior confirming success.",
  );
  assertStringIncludes(
    text,
    "- **One action per step, one surface per step:** A step is ONE action/click/command per message/step",
  );
  assertStringIncludes(
    text,
    "- **Fully self-contained steps:** Each step must be self-contained — never tell the reader to scroll up or hunt for earlier content.",
  );
  assertStringIncludes(
    text,
    '- **No vague verbs:** Never use vague verbs like "paste the block in" / "set that" / "add it there".',
  );
});

Deno.test("skills/design-issue/SKILL.md contains Writing Style pointer (web-jam-tools#1700)", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### Writing Style");
  assertStringIncludes(text, '"Writing a design document"');
  assertStringIncludes(text, '"Next steps"');
  assertEquals(
    text.includes("- **The document states what the thing IS.**"),
    false,
    "skills/design-issue/SKILL.md must not restate full Writing Style rules",
  );
  assertEquals(
    text.includes("- **Consolidation happens BEFORE Gate 1, never after.**"),
    false,
    "skills/design-issue/SKILL.md must not restate consolidation rule",
  );
});

Deno.test("skills/design-issue/SKILL.md contains Design Tiers and Delegation Rules for Filing", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### The model conducting the design");
  assertStringIncludes(
    text,
    "When Josh invokes `/design-issue` or `$design-issue` in a session, the current model conducts the design. The run does not stop, require a model switch, or ask for additional authorization merely because that model differs from a default recommendation.",
  );
  assertStringIncludes(
    text,
    "The defaults guide choosing a new session: Flash for a single genuinely simple Bug or Task; Opus for a Feature, Epic, multi-repository or multi-issue design, or a Bug or Task whose scope requires substantial judgment. They are recommendations for arranging work, not an eligibility list for a session Josh invokes.",
  );
  assertStringIncludes(text, "### Phase 1 — Design\n");
  assertStringIncludes(text, "### Phase 2 — The Issue Plan\n");
  assertFalse(
    text.includes("### Phase 1 — Design (Opus / Flash for simple Bug or Task)"),
    "Phase 1 heading must not contradict current-session authorization rule",
  );
  assertFalse(
    text.includes("### Phase 2 — The Issue Plan (Opus / Flash)"),
    "Phase 2 heading must not contradict current-session authorization rule",
  );

  assertStringIncludes(text, "## Which Model Runs What & Design Tiers");
  assertStringIncludes(
    text,
    "| Invoked Design Session | Current model | Invocation authorizes the current model; does not stop, require a model switch, or ask for additional authorization merely because it differs from a default recommendation |",
  );
  assertStringIncludes(
    text,
    "| Simple `Bug` or `Task` Design (recommended default) | Flash | Recommended default for choosing a new session: contained judgment about one repo's own behavior |",
  );
  assertStringIncludes(
    text,
    "| Complex Design (`Feature`, `Epic`, multi-repo, multi-issue, or arguable scope) (recommended default) | Opus | Recommended default for choosing a new session: architectural reasoning and deep system judgment |",
  );
  assertStringIncludes(text, "### Design Tiers");
  assertStringIncludes(
    text,
    "- **Defaults remain recommendations; invocation authorizes the current model:** When Josh invokes `/design-issue` or `$design-issue` in a session, the current model conducts the design. The run does not stop, require a model switch, or ask for additional authorization merely because that model differs from a default recommendation. Defaults guide choosing a new session, not an eligibility list for a session Josh invokes.",
  );
  assertStringIncludes(
    text,
    "- **`Flash` is the recommended default design tier for a single genuinely simple `Bug` or `Task`.** A one-issue Bug or Task design is a contained judgment about one repo's own behavior.",
  );
  assertStringIncludes(
    text,
    "- **`Opus` is the recommended default for complex design:** new `Feature` issues, `Epic` designs, cross-repo work, multi-issue plans with dependency chains, or any `Bug` or `Task` whose scope requires substantial judgment.",
  );
  assertFalse(
    text.includes("- **`Opus` keeps everything else:"),
    "Design Tiers must stop pinning exclusive Opus wording",
  );

  assertStringIncludes(text, "### Delegation Rules for Filing");
  assertStringIncludes(
    text,
    "- Filing delegates to a subagent **only when delegating moves the work down a tier**.",
  );
  assertStringIncludes(
    text,
    "- An **Opus** design session hands filing to a **Sonnet** subagent.",
  );
  assertStringIncludes(
    text,
    "- An **agy** session already running on **Flash** files the issues itself without delegating: spawning a subagent on the tier you are already running costs a cold start and re-derived context to save nothing.",
  );
});

// web-jam-tools#1337 runs the same three-surface check for fix-pr.
for (
  const skill of ["design-issue", "file-issue", "pr-review", "fix-pr", "director", "backlog-groom"]
) {
  const surfaces = skill === "director"
    ? "Claude Code and Codex with agy workers only"
    : "Claude Code, agy, and Codex";
  Deno.test(`${skill} symlink resolves into fixture canonical clone across ${surfaces} fixture surfaces`, async () => {
    const root = new URL("../", import.meta.url).pathname;
    const tempDir = await Deno.makeTempDir({ prefix: `${skill.replace("-", "_")}_symlink_test_` });
    try {
      const tempHome = join(tempDir, "home");
      const fixtureCanonical = join(tempHome, "WebJamApps/web-jam-tools");

      await Deno.mkdir(join(fixtureCanonical, `skills/${skill}`), { recursive: true });
      await Deno.copyFile(
        `${SKILLS_DIR}${skill}/SKILL.md`,
        join(fixtureCanonical, `skills/${skill}/SKILL.md`),
      );

      if (skill === "fix-pr" || skill === "director" || skill === "backlog-groom") {
        await Deno.copyFile(
          join(root, `skills/${skill}/design.md`),
          join(fixtureCanonical, `skills/${skill}/design.md`),
        );
      }

      // 1. Claude Code and agy installation
      const claudeDest = join(tempHome, ".claude/skills");
      const agyDest = join(tempHome, ".gemini/config/plugins/webjam-tasks/skills");
      await installSkills({
        repoDir: fixtureCanonical,
        claudeDest,
        agyDest,
        claudeBackupDest: join(tempHome, ".claude/skills-backups"),
        agyBackupDest: join(tempHome, ".gemini/config/plugins/webjam-tasks/skills-backups"),
        allowNonCanonical: true,
        allowUnsafeForTesting: true,
        quiet: true,
      });

      // 2. Codex installation
      await Deno.mkdir(join(fixtureCanonical, "scripts"), { recursive: true });
      const hooksSh = await Deno.readTextFile(join(root, "scripts/install-hooks.sh"));
      await Deno.writeTextFile(join(fixtureCanonical, "scripts/install-hooks.sh"), hooksSh);
      await Deno.mkdir(join(fixtureCanonical, "codex/rules"), { recursive: true });
      const rules = await Deno.readTextFile(join(root, "codex/rules/web-jam-tools.rules"));
      await Deno.writeTextFile(join(fixtureCanonical, "codex/rules/web-jam-tools.rules"), rules);

      await Deno.mkdir(join(tempHome, ".claude/hooks"), { recursive: true });
      const { readHookRegistrations } = await import("../src/install-codex/hooks.ts");
      for (const groups of Object.values(readHookRegistrations(hooksSh, tempHome))) {
        for (const group of groups) {
          const name = group.hooks[0].command.split("/").at(-1)!.slice(0, -1);
          await Deno.writeTextFile(join(tempHome, ".claude/hooks", name), "#!/bin/sh\nexit 0\n");
        }
      }

      await Deno.mkdir(join(fixtureCanonical, "hooks"), { recursive: true });
      await Deno.copyFile(
        join(root, "hooks/codex-permission-alert.sh"),
        join(fixtureCanonical, "hooks/codex-permission-alert.sh"),
      );
      await Deno.copyFile(
        join(root, "scripts/agent-alert.sh"),
        join(fixtureCanonical, "scripts/agent-alert.sh"),
      );
      const { installAlertFixture } = await import("./support/codex_alert_fixture.ts");
      await installAlertFixture(fixtureCanonical, tempHome);

      const code = installCodex({ home: tempHome, repo: fixtureCanonical });
      assertEquals(code, 0, "installCodex should succeed");

      const claudeSymlink = join(claudeDest, skill);
      if (skill === "director") {
        await Deno.symlink(
          join(root, "scripts/director.ts"),
          join(fixtureCanonical, "scripts/director.ts"),
        );
      }
      const claudeStat = Deno.lstatSync(claudeSymlink);
      assertEquals(claudeStat.isSymlink, true, "Claude Code skill must be a symlink");
      assertEquals(
        await Deno.realPath(claudeSymlink),
        await Deno.realPath(join(fixtureCanonical, `skills/${skill}`)),
        "Claude Code skill must resolve into fixture canonical clone",
      );

      const agySymlink = join(agyDest, skill);
      if (skill === "director") {
        assertThrows(() => Deno.lstatSync(agySymlink), Deno.errors.NotFound);
        await exerciseDirectorWorkers(claudeSymlink, join(tempHome, ".codex/skills/director"));
      } else {
        const agyStat = Deno.lstatSync(agySymlink);
        assertEquals(agyStat.isSymlink, true, "agy skill must be a symlink");
        assertEquals(
          await Deno.realPath(agySymlink),
          await Deno.realPath(join(fixtureCanonical, `skills/${skill}`)),
          "agy skill must resolve into fixture canonical clone",
        );
      }

      const codexSymlink = join(tempHome, ".codex/skills", skill);
      const codexStat = Deno.lstatSync(codexSymlink);
      assertEquals(codexStat.isSymlink, true, "Codex skill must be a symlink");
      assertEquals(
        await Deno.realPath(codexSymlink),
        await Deno.realPath(join(fixtureCanonical, `skills/${skill}`)),
        "Codex skill must resolve into fixture canonical clone",
      );

      if (skill === "fix-pr" || skill === "director" || skill === "backlog-groom") {
        const links = skill === "director"
          ? [claudeSymlink, codexSymlink]
          : [claudeSymlink, agySymlink, codexSymlink];
        for (const link of links) {
          const installed = await Deno.readTextFile(join(link, "SKILL.md"));
          const source = installed.match(/^Requirements: `(~\/[^\n`]+)`/m)?.[1];
          assertExists(source, link);
          assertEquals(source, `~/WebJamApps/web-jam-tools/skills/${skill}/design.md`);
          const file = join(tempHome, source.slice(2));
          assertEquals(await Deno.realPath(join(link, "design.md")), file);
          assertStringIncludes(
            await Deno.readTextFile(file),
            skill === "fix-pr"
              ? "## The push"
              : skill === "backlog-groom"
              ? "## The Priority check"
              : "## Review and notification",
          );
        }
      }

      const publications = skill === "pr-review"
        ? ["pr-review.md", "model-tier-order.md"]
        : skill === "design-issue" || skill === "file-issue"
        ? ["design-issue.md"]
        : [];
      if (publications.length) {
        await Deno.mkdir(join(fixtureCanonical, "publications"));
        for (const file of publications) {
          const dest = join(fixtureCanonical, "publications", file);
          await Deno.copyFile(join(root, "publications", file), dest);
        }
        for (const link of [claudeSymlink, agySymlink, codexSymlink]) {
          const installed = await Deno.readTextFile(join(link, "SKILL.md"));
          const source = installed.match(/^Requirements: `(~\/[^`\n]+)`/m)?.[1];
          assertExists(source, link);
          assertEquals(source, `~/WebJamApps/web-jam-tools/publications/${publications[0]}`);
          for (const file of publications) {
            const path = `WebJamApps/web-jam-tools/publications/${file}`;
            assertStringIncludes(installed, "~/" + path);
            assertEquals(
              await Deno.realPath(join(tempHome, path)),
              join(fixtureCanonical, "publications", file),
            );
            assertStringIncludes(
              installed,
              `https://github.com/WebJamApps/web-jam-tools/blob/dev/publications/${file}`,
            );
          }
          if (skill === "pr-review") assertFalse(installed.includes("Dropbox"), link);
          else assertFalse(installed.includes("design-issue-file-issue-design"), link);
        }
      }
    } finally {
      try {
        await Deno.remove(tempDir, { recursive: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });
}

async function exerciseDirectorWorkers(claudePath: string, codexPath: string) {
  const { withDirectorFixture, SESSION_A, EPIC_SCOPE } = await import(
    "./support/director_fixture.ts"
  );
  const { ClaudeSession } = await import("./support/claude_fixture.ts");
  const { discoverWithLabels } = await import("./support/director_discovery_fixture.ts");
  const { dispatchAgy } = await import("../src/director/dispatch.ts");
  const { startRun } = await import("../src/director/run.ts");
  const { loadModelLabels } = await import("../src/shared/model_label_rule.ts");
  for (const path of [claudePath, codexPath]) {
    const installed = join(await Deno.realPath(path), "../../scripts/director.ts");
    const { directorCommand } = await import(
      await Deno.realPath(installed)
    ) as typeof import("../scripts/director.ts");
    const skill = await Deno.readTextFile(join(path, "SKILL.md"));
    assertStringIncludes(skill, "observe-workers <run-id>");
    await withDirectorFixture(async (fx) => {
      const session = new ClaudeSession(fx, SESSION_A);
      if (path === claudePath) await session.start();
      else await fx.session(SESSION_A);
      const listing = {
        readNativeListing: () => Promise.resolve({ "/root": "running" as const }),
        readAllowanceBalances: () =>
          Promise.resolve({ "agy-claude-gpt": [0.7, 0.7], codex: [0.7] }),
      };
      const director = path === claudePath
        ? session.options(listing)
        : fx.options(SESSION_A, listing);
      const { runId } = await startRun(EPIC_SCOPE, director);
      const labels = ["Sonnet"];
      const model = "claude-sonnet-5-5-high";
      const claim = await dispatchAgy(runId, {
        repository: "WebJamApps/web-jam-tools",
        number: 2355,
        skill: "work-issue",
        worker: { tool: "agy", model, effort: "high" },
      }, {
        director,
        discover: discoverWithLabels(labels),
        beforeLaunch: () => Promise.resolve(),
        readiness: {
          issue: () =>
            Promise.resolve({
              state: "OPEN",
              labels,
              body: "",
              totalBlockedBy: 0,
              openBlockedBy: 0,
            }),
          blockers: () => Promise.resolve([]),
          existingWork: () => Promise.resolve(false),
          modelLabels: loadModelLabels,
        },
        capacity: () => Promise.resolve("available"),
        launch: () =>
          Promise.resolve({
            turn: "blocked",
            evidence: { sessionRef: "fixture-worker", reportedModel: model },
          }),
      });
      const report = await directorCommand(["observe-workers", runId], {
        director,
        recoveryInspect: (assignment) => {
          assertEquals(assignment.worker.sessionRef, "fixture-worker");
          return Promise.resolve({ worker: "stopped", worktree: "none" });
        },
      }) as {
        pendingQuestions: unknown[];
        checks: { key: string; observation: { worker: string } }[];
      };
      assertEquals(report.pendingQuestions, []);
      assertEquals(report.checks[0].key, claim.key);
      assertEquals(report.checks[0].observation.worker, "stopped");
    });
  }
}

Deno.test("skills/design-issue/SKILL.md contains installer-scope rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, "### Installing is for Structure, Never for Content");
  assertStringIncludes(
    text,
    "**Installing is for structure, never for content.**",
  );
  assertStringIncludes(
    text,
    "Skill bodies and hook scripts are symlinked into the canonical clone, and agy invokes those same Claude Code symlinks through `agy-hook-shim.sh` while symlinking the same skill sources into its own plugin directory.",
  );
  assertStringIncludes(
    text,
    "The installers exist for the two things a symlink cannot carry: a link that does not exist yet, and a registration entry.",
  );
});

Deno.test("skills/design-issue/SKILL.md creates undated design documents consistently", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`);
  const createStep = text.split("1. **Establish the theme and milestone.**")[1]?.split(
    "2. **Record",
  )[0];
  assertEquals(typeof createStep, "string");
  assertStringIncludes(
    createStep!,
    "create the design document at `~/Dropbox/web-jam-llms/<Theme>/<topic>-design.md`",
  );
  assertEquals(/design-(?:<YYYY-MM-DD>|\*)\.md/.test(text), false);
  assertStringIncludes(text, "(`<topic>-design.md` or `<topic>-skill-design.md`)");
  assertStringIncludes(
    text,
    "Design documents (`<topic>-design.md`) are permanent architectural records",
  );
  assertStringIncludes(text, "../../publications/design-issue.md#skill-designs-at-gate-2");
  assertFalse(text.includes("The skill never archives, moves or deletes a design document"));
});

Deno.test("skills/design-issue/SKILL.md contains load-bearing-premises pointers (web-jam-tools#1700)", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(text, '"Keeping worked content"');
  assertStringIncludes(text, '"Writing a design document"');
  assertEquals(
    text.includes(
      "**A design document proves its own premises, and the gate will not open without them.**",
    ),
    false,
    "skills/design-issue/SKILL.md must not restate retired Writing Style premise rule",
  );
});

Deno.test("skills/design-issue/SKILL.md pins exact carried premise matching refusals (web-jam-tools#1700)", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`);
  for (
    const fragment of [
      "| pass a premise row dated before the presenting day unless the Gate 1 record holds that exact row from an approval or an adoption |",
      "| store a document's premise rows as adopted without Josh naming that document |",
    ]
  ) assertStringIncludes(text, fragment);
});

Deno.test("skills/design-issue/SKILL.md pins asking for the slash command before the token write", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`);
  for (
    const fragment of [
      "**Ask for the slash command before the token write, never after a refusal.**",
      "only when the most recent slash command Josh typed in the session is `/design-issue` or `/file-issue`",
      "any other slash command he types afterwards (`/pr-review`, `/work-issue`) cancels the authorization",
      "the run does not attempt the write: it asks him, as the first line of the reply",
      "to type `/design-issue file the approved <topic> plan`",
      "never joined to a command that names `create-issue`",
    ]
  ) assertStringIncludes(text, fragment);
});

Deno.test("skills/design-issue/SKILL.md contains target-issue-body rule", async () => {
  const designIssuePath = `${SKILLS_DIR}design-issue/SKILL.md`;
  const text = await Deno.readTextFile(designIssuePath);

  assertStringIncludes(
    text,
    "**A target issue's body is read before anything else, and what it says is scope.**",
  );
  assertStringIncludes(
    text,
    "When the skill is invoked on a named issue, reading that issue's body in full is its first act — before the epic check, before the label checks, before its children are enumerated.",
  );
  assertStringIncludes(
    text,
    "Any directive there enters the run's scope and appears as a row in the Gate 2 plan table, where removing it costs Josh one word.",
  );
  assertStringIncludes(
    text,
    "The document's verbatim appendix carries the target issue's directive lines, and the checker fails a document that names a target issue while carrying none",
  );
});

Deno.test("skills/work-issue/SKILL.md contains external-only deliverables workflow rules", async () => {
  const workIssuePath = `${SKILLS_DIR}work-issue/SKILL.md`;
  const text = await Deno.readTextFile(workIssuePath);

  assertStringIncludes(
    text,
    "## External / Dropbox-only deliverables (Skip Git branch & PR setup)",
  );
  assertStringIncludes(
    text,
    "When an issue's deliverables are strictly external documents (such as manual verification runbooks in `~/Dropbox/web-jam-llms/Token_Savings/...` or docs outside tracked git repositories) with **no tracked files created or modified inside the repository**:",
  );
  assertStringIncludes(
    text,
    "1. **Do NOT create a git branch or isolated worktree.**",
  );
  assertStringIncludes(
    text,
    "2. **Do NOT bump `deno.json` or `package.json`.**",
  );
  assertStringIncludes(
    text,
    "3. **Do NOT call `create-draft-pr.sh` or open a PR.** Creating a git PR whose only change is an artificial version bump produces a hollow PR and causes merge/rebase confusion.",
  );
  assertStringIncludes(
    text,
    "Output the completed deliverable path, validation logs, and verification evidence directly in the chat session for human review and issue closure.",
  );
  // The label read-back, its stop condition and the Workflow Status commands stay
  // inline: they are step commands and a stop point, not restated prose.
  assertStringIncludes(
    text,
    "gh issue view <num> --repo WebJamApps/<Repo> --json labels --jq '[.labels[].name]'",
  );
  assertStringIncludes(
    text,
    "STOP if the working model's label is missing or another model label remains",
  );
  assertStringIncludes(
    text,
    "`--add-label` for the working model's own label if absent",
  );
  assertStringIncludes(text, "deno task design:lint-runbook <path>");
  assertStringIncludes(text, "deno task design:lint-doc <path>");
  assertStringIncludes(text, "still decides eligibility");
  assertStringIncludes(
    text,
    "Before starting, set Workflow Status to `In progress`",
  );
  assertStringIncludes(
    text,
    "giving the deliverable path, what it covers, the checks run and their results, and what is not verified or not done",
  );
  assertStringIncludes(
    text,
    "media work requires a model capable of ingesting its files",
  );
  assertStringIncludes(text, "IFSSO_kgDOBSWASg");
  assertStringIncludes(text, "IFSSO_kgDOBSWASw");
  assertStringIncludes(text, "updateIssueFieldValue");
  assertStringIncludes(
    text,
    '.issue_field_values[] | select(.issue_field_name == "Workflow Status") | .single_select_option.name',
  );
  assertStringIncludes(
    text,
    "**Mixed deliverables:** If an issue modifies *both* external files (e.g. Dropbox docs) *and* tracked repository files (e.g. code, tests, configs), it continues to follow the standard git worktree branch, test, and PR creation workflow.",
  );
});

Deno.test("skills/work-issue/SKILL.md keeps the unmet-blocker and Codex author stop gates inline", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}work-issue/SKILL.md`);

  assertStringIncludes(text, "an un-met one also means **blocked**");
  assertStringIncludes(
    text,
    "Never pass a raw API slug or substitute another model if the probe refuses it.",
  );
  assertStringIncludes(
    text,
    'then runs Blocked-drift and Design-sync pre-checks and step 1 of "## Steps".',
  );
  assertStringIncludes(text, "`~/WebJamApps/web-jam-tools/docs/cross-ai-rules.md`");
  assertStringIncludes(text, "[draft-pr](~/WebJamApps/web-jam-tools/skills/draft-pr/SKILL.md)");
  assertFalse(text.includes("`docs/cross-ai-rules.md`"));
  assertFalse(text.includes("](../draft-pr/SKILL.md)"));
  assertStringIncludes(text, "(numbered becomes `- [x]`)");
});

// --- Tier-order pin (web-jam-tools#922) ---
//
// Sonnet 5.5 ranks ABOVE Flash as of Josh's 2026-10-01 ruling (it was the other
// way round from 2026-09-05). The tier order is load-bearing in the pr-review pairing
// matrix and the delegate skill's escalation direction, and a routine doc sweep that
// "tidies" either back to the superseded Flash-High-over-Sonnet ordering would
// silently change who may review whose PR with no CI signal. The work-issue agy
// chain ranks Flash above Sonnet 4.6 (Thinking), a different model, and is unchanged.
// Pinned here, in the one existing home for skill-rule pins, rather than in three
// separate files (AGENTS.md: "Duplicate Pin-Test Locations for the Same Rule").

Deno.test("pr-review uses the tier design for reviewer selection", async () => {
  const text = await Deno.readTextFile("skills/pr-review/SKILL.md");
  assertStringIncludes(text, "model-tier-order.md");
  assertStringIncludes(text.replace(/\s+/g, " "), "How the order is used");
});

Deno.test("work-issue uses lane eligibility and recorded working-model tracking", async () => {
  const text = await Deno.readTextFile("skills/work-issue/SKILL.md");
  assertStringIncludes(text, 'order is used" in the tier-order design above');
  assertStringIncludes(text, "Outside the executing model’s eligible lane, ask Josh");
  assertStringIncludes(text, "preserves all");
  assertStringIncludes(text, "non-model labels, and reads the result back");
  assertFalse(text.includes("Antigravity Model Chain"));
  assertFalse(text.includes("Gemini 3.8 Flash (High)"));
});

Deno.test("delegate points to current routing and complete procedural templates", async () => {
  const skill = await Deno.readTextFile("skills/delegate/SKILL.md");
  const reference = await Deno.readTextFile("docs/skills/delegate.md");
  assertStringIncludes(
    skill,
    "~/WebJamApps/web-jam-tools/publications/model-tier-order.md",
  );
  for (
    const section of [
      "The tier order",
      "How the order is used",
      "Triage: which label an issue gets",
      "Models on hold",
      "Starting helpers",
    ]
  ) {
    assertStringIncludes(skill, section);
  }
  assertStringIncludes(skill, "If that path cannot be read, STOP and name it");
  assertStringIncludes(skill, "~/Dropbox/web-jam-llms/AI_Misbehaves/delegation-gate-design.md");
  assertStringIncludes(skill, "Opus coding and Josh’s choice of Fable");
  assertStringIncludes(skill, "Subagents and the work queue");
  assertStringIncludes(skill, "if that path cannot be read, STOP and name it");
  assertStringIncludes(skill, "~/WebJamApps/web-jam-tools/docs/skills/delegate.md");
  for (
    const section of [
      "Thin Haiku agy dispatch",
      "Haiku — mechanical / gh / research",
      "Sonnet — ordinary contained coding",
      "Opus — complex coding / multi-file judgment",
    ]
  ) {
    assertStringIncludes(skill, section);
    assert(reference.split("\n").includes(`## ${section}`), `missing exact heading: ${section}`);
  }
  assertStringIncludes(skill, "if unreadable, STOP and name the path");
  assertStringIncludes(skill, "For ambiguous mechanical work, STOP and report the ambiguity");
  assertStringIncludes(skill, "--headless [--no-land]");
  assertStringIncludes(skill, "create-draft-pr.sh --update");
  assertStringIncludes(skill, "never open a second checkpoint PR");
  for (
    const opening of [
      "You are a thin dispatch runner.",
      "You are doing mechanical work in the <repo> repo at ~/WebJamApps/<repo>.",
      "You are doing ordinary coding work in the <repo> repo at ~/WebJamApps/<repo>.",
      "You are doing complex/multi-file coding work in the <repo> repo at ~/WebJamApps/<repo>.",
    ]
  ) assertStringIncludes(reference, opening);
  assertStringIncludes(skill, "~/WebJamApps/web-jam-tools/docs/ai-team-playbook.md");
  assertStringIncludes(skill, "~/WebJamApps/web-jam-tools/skills/pr-review/SKILL.md");
  assertEquals(skill.split("~/WebJamApps/web-jam-tools/skills/draft-pr/SKILL.md").length - 1, 2);
  assertStringIncludes(skill, "§ FE/BE COUPLING");
  assertStringIncludes(skill, "### Mandatory (code-change dispatches): Dispatch checkpoint");
  assertStringIncludes(skill, "**Step completed** → tick its box");
  assertStringIncludes(skill, "**Decision or blocker** → append one line");
  assertStringIncludes(skill, "--summary-file");
  assertStringIncludes(skill, '--author "Claude Code — Sonnet 5.5"');
  assertStringIncludes(skill, '--author "Claude Code — Opus 4.8"');
});

Deno.test("the playbook links to the published tier and triage sections without local copies", async () => {
  const text = await Deno.readTextFile("docs/ai-team-playbook.md");
  const master = "publications/model-tier-order.md";
  const design = await Deno.readTextFile(master);
  for (
    const [anchor, heading] of [
      ["the-tier-order", "## The tier order"],
      ["triage-which-label-an-issue-gets", "### Triage: which label an issue gets"],
      ["label-to-model-names", "### Label-to-model names"],
    ]
  ) {
    assertStringIncludes(text, `(../${master}#${anchor})`);
    assertStringIncludes(design, heading);
  }
  assertFalse(/Luna\s*→\s*Haiku|\| Kind of work \| Label \|/.test(text));
});

Deno.test(
  "skills/book-gig/SKILL.md defines both approval gates, both refusals, and anti-inference rules",
  async () => {
    const text = await Deno.readTextFile("skills/book-gig/SKILL.md");

    // Both gates defined
    assertStringIncludes(text, "Gate 1 (target venue set approval)");
    assertStringIncludes(text, "Gate 2 (draft email review loop and content fingerprint approval)");
    assertStringIncludes(text, "--record-gate1");
    assertStringIncludes(text, "--record-gate2");

    // Strict anti-inference invariants
    assertStringIncludes(
      text,
      "Approval of draft copy or permission to send must **NEVER** be inferred from candidate list approval or Gate 1 recording.",
    );
    assertStringIncludes(
      text,
      "AI assistants on all surfaces (Claude Code and agy/Antigravity) are **STRICTLY PROHIBITED** from executing `--send` based on venue list approval alone",
    );

    // Both refusals: CLI guard and Server-side API guard
    assertStringIncludes(text, "Command-Line Refusal (CLI Guard)");
    assertStringIncludes(text, "Server-Side Backend Refusal (API Guard)");
    assertStringIncludes(text, "--confirm-drafts");
    assertStringIncludes(text, "POST /outreach/batch");

    // Gate 2 tweak loop, template check, and whole-batch explicit approval
    assertStringIncludes(text, "--confirm-all");
    assertStringIncludes(text, "--tweak-venue");
    assertStringIncludes(text, "Template Divergence Check (D-50)");
  },
);

/** Every distinct `/outreach/approval/...` path a file names, without ids or trailing slashes. */
function approvalEndpoints(source: string): Set<string> {
  return new Set(source.match(/\/outreach\/approval\/[a-z-]+/g) ?? []);
}

Deno.test(
  "skills/book-gig/SKILL.md names only approval endpoints the client actually calls",
  async () => {
    // An assertion on a hardcoded path cannot catch a documented endpoint no code serves —
    // SKILL.md shipped `POST /outreach/approval/draft-copy`, which web-jam-back has never
    // registered, and every string assertion above still passed. Tie the two files together
    // instead: what the skill tells an agent to call must be what the client calls.
    const skill = await Deno.readTextFile("skills/book-gig/SKILL.md");
    const client = await Deno.readTextFile("src/book-gig/outreach_api.ts");

    const documented = approvalEndpoints(skill);
    const called = approvalEndpoints(client);

    assertEquals(
      called.size > 0,
      true,
      "the client must call at least one approval endpoint, or this test proves nothing",
    );

    const invented = [...documented].filter((path) => !called.has(path)).sort();
    assertEquals(
      invented,
      [],
      `SKILL.md documents approval endpoint(s) no client code calls: ${invented.join(", ")}`,
    );

    const undocumented = [...called].filter((path) => !documented.has(path)).sort();
    assertEquals(
      undocumented,
      [],
      `the client calls approval endpoint(s) SKILL.md never documents: ${undocumented.join(", ")}`,
    );
  },
);

Deno.test("skills/file-issue and skills/design-issue tell the session to pass its own tool and model as --author (web-jam-tools#1205)", async () => {
  for (const skill of ["file-issue", "design-issue"]) {
    const text = await Deno.readTextFile(`${SKILLS_DIR}${skill}/SKILL.md`);
    assertEquals(text.includes("--author"), true, `${skill}/SKILL.md must name --author`);
    assertEquals(
      text.includes("deno task edit-issue"),
      true,
      `${skill}/SKILL.md must cover edit-issue`,
    );
  }
  const fileIssue = await Deno.readTextFile(`${SKILLS_DIR}file-issue/SKILL.md`);
  assertEquals(fileIssue.includes("🤖 Authored by <tool> — <model>"), true);
  const designIssue = await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`);
  assertEquals(designIssue.includes("deno task design:file-plan"), true);
});

Deno.test("skills/design-issue/SKILL.md pins the Gate 1 record's stored premise rows and design:gate1-adopt (web-jam-tools#1229)", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`);
  for (
    const sentence of [
      "The record also holds the document's premise rows as they stood when Josh last approved or adopted them",
      "`deno task design:gate1` clears the approval but keeps the stored premise rows",
      "it **refuses** and leaves the file untouched rather than overwriting it",
      "On approval `deno task design:gate1-approve` stores the document's premise rows as they stand, replacing any stored before.",
      "**`deno task design:gate1-adopt <doc.md> --reply <text>`** (or `--reply-file <path>`) is for a document Josh approved before premise rows were kept",
      "It **refuses** when the record already holds premise rows (adoption happens once per document)",
      "It stores rows and nothing else: it does not approve Gate 1",
      "`deno task design:gate1-status` also prints how many premise rows are stored, their source and its date.",
    ]
  ) {
    assertStringIncludes(text, sentence);
  }
});

Deno.test("skills/memory-cleanup/SKILL.md scan helper hands Josh back to main session (web-jam-tools#1220)", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}memory-cleanup/SKILL.md`);
  const phase1 = text.indexOf("## Phase 1");
  const step2 = text.indexOf("**Step 2", phase1);
  const phase2 = text.indexOf("## Phase 2");
  assert(phase1 >= 0 && phase1 < step2 && step2 < phase2, "Expected Phase 1 scan step");
  const scanStep = text.slice(step2, phase2);

  // Exact reply sentence
  assertStringIncludes(
    scanStep,
    "I'm the memory-cleanup scan helper and I can't edit files. Go back to the main session. It can write, and it will apply the fixes.",
    "skills/memory-cleanup/SKILL.md must contain the exact reply sentence",
  );

  // Messages from Josh rule in Phase 1 Step 2
  assertStringIncludes(
    scanStep,
    "Messages from Josh (include word for word in scan subagent prompt on Claude Code and agy/Antigravity)",
  );

  // Prohibitions:
  // 1. saying or implying the session is read-only
  assertStringIncludes(
    scanStep,
    "saying or implying that the session is read-only",
  );

  // 2. telling Josh to start a new session
  assertStringIncludes(
    scanStep,
    "telling Josh to start a new session",
  );

  // 3. telling Josh to apply the edits by hand
  assertStringIncludes(
    scanStep,
    "telling Josh to apply the edits by hand",
  );
});

Deno.test("memory-cleanup points to its design and procedural reference within the size cap", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}memory-cleanup/SKILL.md`);
  assert(new TextEncoder().encode(text).length <= 23_000);
  for (
    const required of [
      "~/Dropbox/web-jam-llms/Token_Savings/standing-preamble-design-2026-08-08.md",
      "If it cannot be read, STOP and name that path",
      '"What `/memory-cleanup` does"',
      '"The rules files"',
      "~/WebJamApps/web-jam-tools/docs/skills/memory-cleanup.md",
      "memoryIndex.lowMark",
      "ask Josh to approve enough removal rows",
      "Then **STOP and wait for explicit approval.**",
      "memory-cleanup:rules-cuts --dry-run",
      "\ndeno task --config ~/WebJamApps/web-jam-tools/deno.json memory-cleanup:scan\n",
      "`area-rule`: moves an area-specific rule verbatim",
      "`backstory`: removed (worked examples,",
    ]
  ) assertStringIncludes(text, required);
  // These run from the home folder, where a task without its config is not found.
  assertEquals(text.match(/deno task memory-(?:index|cleanup:(?:scan|run))\b.*/g), null);

  for (
    const file of [
      "src/session-load/limits.json",
      "skills/memory-cleanup/README.md",
      "scripts/backup-claude-memory.sh",
    ]
  ) {
    assertStringIncludes(text, `~/WebJamApps/web-jam-tools/${file}`);
    assertFalse(text.includes(`\`${file}\``), `Relative reference to ${file}`);
  }
});

Deno.test("skills/memory-cleanup/SKILL.md opens with session-load report and ends audit with part-size list (web-jam-tools#1828)", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}memory-cleanup/SKILL.md`);
  const phase1Idx = text.indexOf("## Phase 1");
  assert(phase1Idx > 0, "Expected '## Phase 1' section in skills/memory-cleanup/SKILL.md");

  const opening = text.slice(0, phase1Idx);
  assertFalse(
    opening.includes("Always do all three phases in order") ||
      opening.includes("Always do all\nthree phases in order"),
    "Opening section must not retain the retired sentence 'Always do all three phases in order'",
  );
  assertStringIncludes(
    opening,
    "scripts/session-load-report.ts",
    "Opening section before '## Phase 1' must name scripts/session-load-report.ts",
  );
  assertStringIncludes(
    opening,
    "Every run starts with the report",
    "Opening section must carry 'Every run starts with the report'",
  );
  assertStringIncludes(
    opening,
    "refuse to run only the staleness audit whenever any reported part is over",
    "Opening section must refuse running the staleness audit alone while a part is over",
  );

  const phase3Start = text.indexOf("## Phase 3");
  const hardRulesStart = text.indexOf("## Hard rules");
  assert(
    phase3Start > 0 && hardRulesStart > phase3Start,
    "Expected '## Phase 3' followed by '## Hard rules' in skills/memory-cleanup/SKILL.md",
  );
  const phase3 = text.slice(phase3Start, hardRulesStart);
  assertStringIncludes(
    phase3,
    "memory-cleanup:run",
    "The staleness audit's last phase (Phase 3) must end by printing the part-size list from deno task memory-cleanup:run",
  );
  assertStringIncludes(
    phase3,
    "part-size list",
    "The staleness audit's last phase (Phase 3) must reference the part-size list",
  );
});

/**
 * Asserts skills/design-issue/SKILL.md follows the design document rules (web-jam-tools#1345).
 * Validates revision table, rendered page, Phase 4 memory rules, and plan row priority.
 */
export function assertDesignIssueRules(text: string): void {
  // 1. Must not say one row per Epic or retain obsolete Epic-based exceptions
  assertFalse(
    text.includes("One row per Epic"),
    "skills/design-issue/SKILL.md must not say 'One row per Epic'",
  );
  assertFalse(
    text.includes("append exactly one row for that Epic or Issue"),
    "skills/design-issue/SKILL.md must not say 'append exactly one row for that Epic or Issue'",
  );
  assertFalse(
    text.includes("Child issues of an Epic do not get their own row"),
    "skills/design-issue/SKILL.md must not say 'Child issues of an Epic do not get their own row'",
  );
  assertFalse(
    text.includes("rolls up into that Epic's existing row"),
    "skills/design-issue/SKILL.md must not retain the obsolete Epic-based rollup exception",
  );

  // 2. Must contain one-row-per-run rule
  assertStringIncludes(
    text,
    "append exactly one row for the design run before Gate 1",
    "skills/design-issue/SKILL.md must specify appending one row for the design run",
  );
  assertStringIncludes(
    text,
    "One row and one version bump per design run",
    "skills/design-issue/SKILL.md must specify one row and one version bump per design run",
  );

  // 3. Must contain every-issue-linked rule
  assertStringIncludes(
    text,
    "with every issue behind the revision linked in that row",
    "skills/design-issue/SKILL.md must specify every issue behind the revision linked in that row",
  );
  assertStringIncludes(
    text,
    "The row's `Epic / Issue` cell links every Epic and issue whose work is in the revision, each by its title",
    "skills/design-issue/SKILL.md must specify linking every Epic and issue by title",
  );

  // 4. Phase 4 must not write into the design document and must keep copy in captured-rules file
  const phase4Match = text.match(/### Phase 4 —[\s\S]*?(?=## The Two Approval Gates)/);
  assert(phase4Match, "Phase 4 section must exist");
  const phase4Text = phase4Match[0];
  assertFalse(
    phase4Text.includes("captures against the design document"),
    "Phase 4 must not verify captures against or write into the design document",
  );
  assertFalse(
    /writes? into the design document/i.test(phase4Text),
    "Phase 4 must not write into the design document",
  );
  assertStringIncludes(
    phase4Text,
    "In a file of its own beside the design document, `~/Dropbox/web-jam-llms/<Theme>/<topic>-captured-rules.md`, and never in the design document.",
    "Phase 4 must keep consumed rule copy in captured-rules file beside design document",
  );

  // 5. Gate 2 plan row Priority must be tied to level tests owned by /file-issue without restating tests
  assertStringIncludes(
    text,
    "Each Gate 2 plan row takes its Priority level from the level tests that `/file-issue` owns",
    "Gate 2 plan row Priority must be tied to level tests that /file-issue owns",
  );
  assertStringIncludes(
    text,
    "this skill does not restate the tests",
    "skill must not restate the Priority level tests",
  );

  // 5b. Step 6 shows the 5-column Revision History header and points to "History tables point at the body" (web-jam-tools#1448)
  assertStringIncludes(
    text,
    "| Version | Date | Epic / Issue | Why | Added / Modified Requirements |",
    "step 6 must show the 5-column Revision History header",
  );
  assertStringIncludes(
    text,
    '"History tables point at the body"',
    'step 6 must point to "History tables point at the body"',
  );

  // 6. Carries the rendered-page rule for the history tables and paging
  assertStringIncludes(
    text,
    "### The Rendered Page",
    "skill must contain ### The Rendered Page section",
  );
  assertStringIncludes(
    text,
    "**The history tables show newest first on the page.**",
    "skill must state history tables show newest first on the page",
  );
  assertStringIncludes(
    text,
    "- **The revision table** — the document's structured revision table — is shown bottom row first.",
    "skill must specify revision table is shown bottom row first",
  );
  assertStringIncludes(
    text,
    "- **The premises table** — the table under the `Load-bearing premises` heading — is sorted by its `Proved` date, newest first; rows with the same date are shown bottom row first.",
    "skill must specify premises table is sorted newest first",
  );
  assertStringIncludes(
    text,
    "- **The decision record** — the table under a heading that contains `Decision record`, `Decisions record`, `Decision log` or, as the whole heading, `Decisions`, in any capitalisation — is shown bottom row first.",
    "skill must specify decision record is shown bottom row first",
  );
  assertStringIncludes(
    text,
    "**Every table is paged.** A table with more than 10 rows shows 10 rows at a time, with a control under it offering 10, 20, 30 and all, a previous and a next button, and a count of the rows shown.",
    "skill must state table paging rule",
  );
}

Deno.test("skills/design-issue/SKILL.md satisfies one-row-per-run, rendered-page, Phase 4 captured-rules, and plan priority rules (web-jam-tools#1345)", async () => {
  const text = await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`);
  assertDesignIssueRules(text);
});

Deno.test("skills/design-issue/SKILL.md validator fails on rule violations (web-jam-tools#1345)", async () => {
  const validText = await Deno.readTextFile(`${SKILLS_DIR}design-issue/SKILL.md`);

  // 1. Fails when the skill says one row per Epic
  const textWithOneRowPerEpic = validText.replace(
    "One row and one version bump per design run",
    "One row per Epic or standalone Issue",
  );
  assertThrows(
    () => assertDesignIssueRules(textWithOneRowPerEpic),
    Error,
    "must not say 'One row per Epic'",
  );

  // Fails when step 6 intro says "for that Epic or Issue"
  const textWithRowForEpicOrIssue = validText.replace(
    "append exactly one row for the design run before Gate 1",
    "append exactly one row for that Epic or Issue before Gate 1",
  );
  assertThrows(
    () => assertDesignIssueRules(textWithRowForEpicOrIssue),
    Error,
    "must not say 'append exactly one row for that Epic or Issue'",
  );

  // Fails when retaining the obsolete Epic-based rollup exception
  const textWithChildIssuesRollup = validText.replace(
    "- **Required columns:**",
    "- **Child issues of an Epic do not get their own row:** Work done under an Epic rolls up into that Epic's existing row: the summary widens by a clause if needed and the date advances to the latest revision, but the version does not bump again.\n   - **Required columns:**",
  );
  assertThrows(
    () => assertDesignIssueRules(textWithChildIssuesRollup),
    Error,
    "must not say 'Child issues of an Epic do not get their own row'",
  );

  // 2. Fails when it loses the one-row-per-run rule
  const textWithoutOneRowPerRun = validText.replaceAll(
    "One row and one version bump per design run",
    "Revision table rule",
  );
  assertThrows(
    () => assertDesignIssueRules(textWithoutOneRowPerRun),
    Error,
    "must specify one row and one version bump per design run",
  );

  // 3. Fails when it loses the every-issue-linked rule
  const textWithoutEveryIssueLinked = validText.replace(
    "with every issue behind the revision linked in that row",
    "",
  );
  assertThrows(
    () => assertDesignIssueRules(textWithoutEveryIssueLinked),
    Error,
    "must specify every issue behind the revision linked in that row",
  );

  // 4. Fails when it says Phase 4 writes into the design document
  const textWithPhase4WritingToDoc = validText.replace(
    "keeps a word-for-word copy of each consumed rule and checks that copy byte for byte",
    "byte-verifies captures against the design document appendix",
  );
  assertThrows(
    () => assertDesignIssueRules(textWithPhase4WritingToDoc),
    Error,
    "Phase 4 must not verify captures against or write into the design document",
  );

  // 5. Fails when a plan row's Priority is not tied to the level tests
  const textWithoutPriorityTied = validText.replace(
    "Each Gate 2 plan row takes its Priority level from the level tests that `/file-issue` owns",
    "Each Gate 2 plan row takes its Priority level from habit",
  );
  assertThrows(
    () => assertDesignIssueRules(textWithoutPriorityTied),
    Error,
    "Gate 2 plan row Priority must be tied to level tests that /file-issue owns",
  );
});

/**
 * Asserts skills/backlog-groom/SKILL.md follows the running-model and guarded command rules (web-jam-tools#1350).
 * Validates the who-does-the-run table, running-model usage, Codex invocation ($backlog-groom),
 * guarded commands (edit-issue, unblock-issue), and absence of raw gh issue edit commands.
 */
export function assertBacklogGroomRules(text: string): void {
  // 1. Table of who does the run
  assertStringIncludes(
    text,
    "| Tool | The session is on | Who does the run |",
    "skills/backlog-groom/SKILL.md must contain the table of who does the run",
  );
  assertStringIncludes(
    text,
    "| Claude Code | Opus | a Sonnet helper the session starts |",
    "skills/backlog-groom/SKILL.md table must include Claude Code Opus row",
  );
  assertStringIncludes(
    text,
    "| Claude Code | Sonnet | a Sonnet helper the session starts |",
    "skills/backlog-groom/SKILL.md table must include Claude Code Sonnet row",
  );
  assertStringIncludes(
    text,
    "| agy | Hydrogen, Neon, Carbon, Sonnet, or Opus | an `inherit` helper the session starts |",
    "skills/backlog-groom/SKILL.md table must include agy row",
  );
  assertStringIncludes(
    text,
    "deno task running-model",
    "skills/backlog-groom/SKILL.md must use deno task running-model to determine session model",
  );

  // 2. Must not leave Codex out: includes Codex rows in the table and $backlog-groom
  assertStringIncludes(
    text,
    "| Codex | Astra | a Sol helper the session starts |",
    "skills/backlog-groom/SKILL.md must include Codex in table of who does the run",
  );
  assertStringIncludes(
    text,
    "| Codex | Sol | a Sol helper the session starts |",
    "skills/backlog-groom/SKILL.md must include Codex in table of who does the run",
  );
  assertStringIncludes(
    text,
    "$backlog-groom",
    "skills/backlog-groom/SKILL.md must include Codex invocation $backlog-groom",
  );

  // 3. Must not name raw gh edit commands
  assertFalse(
    /\bgh\s+issue\s+edit\b/.test(text),
    "skills/backlog-groom/SKILL.md must not name raw gh issue edit commands",
  );

  // 4. Must use guarded commands
  assertStringIncludes(
    text,
    "deno task edit-issue",
    "skills/backlog-groom/SKILL.md must use deno task edit-issue",
  );
  assertStringIncludes(
    text,
    "deno task unblock-issue",
    "skills/backlog-groom/SKILL.md must use deno task unblock-issue",
  );

  // 5. Every workflow route must use the helper selected by the table.
  assertStringIncludes(
    text,
    'The helper selected by the table in "Which Model Does the Run" performs Steps 1–3 and the approved actions in Step 5.',
    "skills/backlog-groom/SKILL.md workflow must assign the full run to the selected helper",
  );
  assertFalse(
    /the session itself/i.test(text),
    "skills/backlog-groom/SKILL.md must not run the audit inline in the primary session",
  );

  for (
    const row of [
      "| Claude Code | Haiku | a Haiku helper the session starts |",
      "| Codex | Luna | a Luna helper the session starts |",
    ]
  ) assertStringIncludes(text, row, "must delegate cheap sessions to a helper too");
  for (const native of ["Agent", "collaboration.spawn_agent", "invoke_subagent"]) {
    assertStringIncludes(text, native, "must name native background delegation mechanism");
  }
  assertStringIncludes(
    text,
    "deno task backlog-groom:collect",
    "must collect once before analysis",
  );
  assertStringIncludes(text, "--snapshot", "must reuse the snapshot for ranking");
  assertStringIncludes(text, "Include every open issue", "must include legacy parked issues");
  assertStringIncludes(text, "/fix-labels", "must route retired label deletion to fix-labels");

  // 6. Seventh check: Priority
  assertStringIncludes(
    text,
    "### 7. Priority",
    "skills/backlog-groom/SKILL.md must include the seventh check, Priority",
  );
  assertStringIncludes(
    text,
    "deno task backlog-groom:rank",
    "skills/backlog-groom/SKILL.md must call ranking entry point deno task backlog-groom:rank",
  );
  assertStringIncludes(
    text,
    "deno task edit-issue --priority",
    "skills/backlog-groom/SKILL.md must set approved levels with deno task edit-issue --priority",
  );

  // 7. Focus argument
  assertStringIncludes(
    text,
    "focus <milestone>",
    "skills/backlog-groom/SKILL.md must take focus <milestone>",
  );
  assertStringIncludes(
    text,
    "/backlog-groom focus gig-outreach",
    "skills/backlog-groom/SKILL.md must include focus argument example for Claude Code / agy",
  );
  assertStringIncludes(
    text,
    "$backlog-groom focus gig-outreach",
    "skills/backlog-groom/SKILL.md must include focus argument example for Codex",
  );

  // 8. One batch per repository
  assertStringIncludes(
    text,
    "one batch for each repository",
    "skills/backlog-groom/SKILL.md must show proposed Priority moves as one batch for each repository",
  );

  // 9. Does not restate the level tests, the shares or the ranking
  assertStringIncludes(
    text,
    'what each Priority level means is in "Priority Levels" in `~/WebJamApps/web-jam-tools/publications/design-issue.md`',
    "skills/backlog-groom/SKILL.md must point to Priority Levels in design-issue and file-issue design",
  );
  assertStringIncludes(
    text,
    'the shares, the ranking, and the focus are in "The Priority check" in `~/WebJamApps/web-jam-tools/skills/backlog-groom/design.md`',
    "skills/backlog-groom/SKILL.md must point to The Priority check in backlog-groom design",
  );
  assertFalse(
    /Urgent\s+10\s+percent/i.test(text),
    "skills/backlog-groom/SKILL.md must not restate level shares",
  );
  assertFalse(
    /Work this (?:first|next)/i.test(text),
    "skills/backlog-groom/SKILL.md must not restate the Priority level tests",
  );

  // 10. Model doing the run judges the two facts and gives reason
  assertStringIncludes(
    text,
    "something live is broken, exposed or losing data",
    "skills/backlog-groom/SKILL.md must name first fact: something live is broken, exposed or losing data",
  );
  assertStringIncludes(
    text,
    "it is a defect that costs something every time it is hit",
    "skills/backlog-groom/SKILL.md must name second fact: it is a defect that costs something every time it is hit",
  );
  assertStringIncludes(
    text,
    "hands the ranking a yes or a no for each",
    "skills/backlog-groom/SKILL.md must state model hands ranking a yes or a no for each",
  );
  assertStringIncludes(
    text,
    "gives its reason in one line beside every move it proposes",
    "skills/backlog-groom/SKILL.md must state model gives reason in one line beside every move it proposes",
  );

  // 11. Small-repo input contract, Epic contract, and schema pointer
  assertStringIncludes(
    text,
    "levelFromTests",
    "skills/backlog-groom/SKILL.md must specify levelFromTests for repositories below the 20-issue floor",
  );
  assertStringIncludes(
    text,
    "Epic with no open child carrying a Priority",
    "skills/backlog-groom/SKILL.md must specify levelFromTests for Epics with no open child carrying a Priority",
  );
  assertStringIncludes(
    text,
    "docs/scripts.md",
    "skills/backlog-groom/SKILL.md must point to input schema in docs/scripts.md",
  );
}

Deno.test(
  "skills/backlog-groom/SKILL.md satisfies running-model table, guarded commands, and Codex (web-jam-tools#1350)",
  async () => {
    const text = await Deno.readTextFile(`${SKILLS_DIR}backlog-groom/SKILL.md`);
    assertBacklogGroomRules(text);
  },
);

Deno.test(
  "skills/backlog-groom/SKILL.md validator fails on rule violations (web-jam-tools#1350)",
  async () => {
    const validText = await Deno.readTextFile(`${SKILLS_DIR}backlog-groom/SKILL.md`);

    // 1. Fails when it loses the table of who does the run
    const textWithoutTable = validText.replace(
      "| Tool | The session is on | Who does the run |",
      "| Tool | Model | Who runs |",
    );
    assertThrows(
      () => assertBacklogGroomRules(textWithoutTable),
      Error,
      "must contain the table of who does the run",
    );

    // 2. Fails when it names a raw gh issue edit command
    const textWithRawGh = validText + "\n- `gh issue edit --milestone test`\n";
    assertThrows(
      () => assertBacklogGroomRules(textWithRawGh),
      Error,
      "must not name raw gh issue edit commands",
    );

    // 3. Fails when it leaves Codex out
    const textWithoutCodex = validText.replaceAll("Codex", "OtherTool");
    assertThrows(
      () => assertBacklogGroomRules(textWithoutCodex),
      Error,
      "must include Codex",
    );

    // 4. Fails when it omits Codex syntax ($backlog-groom)
    const textWithoutCodexSyntax = validText.replaceAll("$backlog-groom", "/bg");
    assertThrows(
      () => assertBacklogGroomRules(textWithoutCodexSyntax),
      Error,
      "must include Codex invocation $backlog-groom",
    );

    assertThrows(
      () => assertBacklogGroomRules(validText + "\nThe session itself does the audit.\n"),
      Error,
      "must not run the audit inline",
    );
    assertThrows(
      () => assertBacklogGroomRules(validText.replace("performs Steps 1–3", "performs Step 1")),
      Error,
      "workflow must assign the full run",
    );
  },
);

Deno.test(
  "skills/backlog-groom/SKILL.md validator fails on Priority check rule violations (web-jam-tools#1352)",
  async () => {
    const validText = await Deno.readTextFile(`${SKILLS_DIR}backlog-groom/SKILL.md`);

    // 1. Fails when the skill loses the seventh check (Priority)
    const textWithoutPriority = validText.replace("### 7. Priority", "### 7. Other Check");
    assertThrows(
      () => assertBacklogGroomRules(textWithoutPriority),
      Error,
      "must include the seventh check, Priority",
    );

    // 2. Fails when the skill loses the focus argument
    const textWithoutFocus = validText.replaceAll("focus <milestone>", "other <arg>");
    assertThrows(
      () => assertBacklogGroomRules(textWithoutFocus),
      Error,
      "must take focus <milestone>",
    );

    // 3. Fails when the skill loses the one-batch-per-repository rule
    const textWithoutOneBatch = validText.replaceAll(
      "one batch for each repository",
      "spread across repositories",
    );
    assertThrows(
      () => assertBacklogGroomRules(textWithoutOneBatch),
      Error,
      "must show proposed Priority moves as one batch for each repository",
    );

    // 4. Fails when the skill restates the level tests
    const textWithRestatedTests = validText +
      "\nUrgent: Work this first when something is broken.\n";
    assertThrows(
      () => assertBacklogGroomRules(textWithRestatedTests),
      Error,
      "must not restate the Priority level tests",
    );

    // 5. Fails when the skill loses the model judging two facts
    const textWithoutTwoFacts = validText.replaceAll(
      "something live is broken, exposed or losing data",
      "the issue is high priority",
    );
    assertThrows(
      () => assertBacklogGroomRules(textWithoutTwoFacts),
      Error,
      "must name first fact: something live is broken, exposed or losing data",
    );

    // 6. Fails when the skill loses giving reason beside every proposed move
    const textWithoutReason = validText.replaceAll(
      "gives its reason in one line beside every move it proposes",
      "proposes moves without reasons",
    );
    assertThrows(
      () => assertBacklogGroomRules(textWithoutReason),
      Error,
      "must state model gives reason in one line beside every move it proposes",
    );

    // 7. Fails when the skill loses the small-repo or Epic levelFromTests requirement
    const textWithoutSmallRepo = validText.replaceAll("levelFromTests", "ignoredField");
    assertThrows(
      () => assertBacklogGroomRules(textWithoutSmallRepo),
      Error,
      "must specify levelFromTests for repositories below the 20-issue floor",
    );
    const textWithoutEpic = validText.replaceAll(
      "Epic with no open child carrying a Priority",
      "ignoredField",
    );
    assertThrows(
      () => assertBacklogGroomRules(textWithoutEpic),
      Error,
      "must specify levelFromTests for Epics with no open child carrying a Priority",
    );
  },
);

function assertModelLabelGuidance(skill: string, text: string): void {
  assertStringIncludes(text, "model-tier-order.md");
  for (
    const stale of [
      "exactly one label from",
      "Exactly **one** label",
      "hook requires exactly one",
      "exactly one model label",
      "exactly one *model* label",
      "hook denies zero or two-plus",
      "simultaneously (e.g. both",
      "createIssueAndVerify()` never validates it",
    ]
  ) {
    assertFalse(text.includes(stale), `${skill}: stale model-label rule: ${stale}`);
  }
  if (skill === "backlog-groom") assertStringIncludes(text, "Preserve permitted sets.");
  if (skill === "work-issue") {
    assertStringIncludes(text, "Do not retain the earlier model labels after work starts");
  }
  if (skill === "design-issue") {
    assertStringIncludes(text, "### Changing a value tools read");
    assertStringIncludes(text, "searches the repository for the value itself");
    assertStringIncludes(text, "no plan uses the new value until those readers carry it");
    assertStringIncludes(text, "every row (the epic included)");
    assertStringIncludes(text, "escalationReason");
  }
}

Deno.test("filing skills point to the tier-order design and preserve paired lanes", async () => {
  for (const skill of ["file-issue", "design-issue", "backlog-groom", "work-issue"]) {
    const text = await Deno.readTextFile(`${SKILLS_DIR}${skill}/SKILL.md`);
    assertModelLabelGuidance(skill, text);
    assertThrows(() =>
      assertModelLabelGuidance(
        skill,
        text.replaceAll("model-tier-order.md", "missing"),
      )
    );
    assertThrows(() =>
      assertModelLabelGuidance(skill, `${text}\nA hook requires exactly one model label.\n`)
    );
  }
});

Deno.test("skills use the published triage table (web-jam-tools#1203)", async () => {
  const tier = "publications/model-tier-order.md";
  const design = await Deno.readTextFile(tier);
  assertStringIncludes(design, "| Kind of work | Label |");
  for (
    const kind of [
      "Mechanical one-off",
      "Everyday coding",
      "Shared-lane coding",
      "High-consequence or hardest coding",
      "Recording",
    ]
  ) {
    assertStringIncludes(design, "| " + kind);
  }
  const skills = [
    "skills/file-issue/SKILL.md",
    "skills/design-issue/SKILL.md",
    "skills/delegate/SKILL.md",
    "skills/backlog-groom/SKILL.md",
  ];
  const legacyLabelBulletRegex = /^\s*-\s*`(?:Flash|Haiku|Luna|Sol|Astra|Sonnet|Opus)`\s*—/m;

  for (const file of skills) {
    const text = await Deno.readTextFile(file);
    assertStringIncludes(
      text,
      tier,
      `${file} must link to the published routing table`,
    );
    assertStringIncludes(text, "triage table", `${file} must contain 'triage table'`);
    assertFalse(
      legacyLabelBulletRegex.test(text),
      `${file} must not contain legacy bulleted label list`,
    );
  }

  // 3. The tier design owns assignment and escalation for case-list work.
  const designIssueText = await Deno.readTextFile("skills/design-issue/SKILL.md");
  const caseListPassage = designIssueText.split("### Sized by Case List, Not Diff")[1]?.split(
    "### Closeable, Always",
  )[0];
  assertExists(caseListPassage);
  assertStringIncludes(
    caseListPassage,
    "../../publications/model-tier-order.md#triage-which-label-an-issue-gets",
  );
  assertFalse(/\b(?:Sol|Sonnet|Opus)\b/.test(caseListPassage));

  // 4. skills/backlog-groom/SKILL.md states that it compares each open coding issue's label with the triage table and proposes a relabel per issue, asking Josh per item
  const backlogGroomText = await Deno.readTextFile("skills/backlog-groom/SKILL.md");
  assertStringIncludes(
    backlogGroomText,
    "The skill compares each open coding issue's label with the triage table and proposes a relabel per issue, asking Josh per item.",
  );

  // 5. Installed skill symlinks resolve into canonical clone across Claude Code and agy
  const home = Deno.env.get("HOME") || "/home/joshua";
  const skillNames = ["file-issue", "design-issue", "delegate", "backlog-groom"];
  const claudeSkillsDir = `${home}/.claude/skills`;
  const agySkillsDir = `${home}/.gemini/config/plugins/webjam-tasks/skills`;
  const hasClaude = await Deno.stat(claudeSkillsDir).then((s) => s.isDirectory).catch(() => false);
  const hasAgy = await Deno.stat(agySkillsDir).then((s) => s.isDirectory).catch(() => false);

  if (!Deno.env.get("CI")) {
    assert(
      hasClaude || hasAgy,
      "Expected at least one installed skill surface (~/.claude/skills or ~/.gemini/config/plugins/webjam-tasks/skills) on local runs",
    );
  }

  if (hasClaude) {
    for (const skill of skillNames) {
      const claudeLink = `${claudeSkillsDir}/${skill}`;
      const claudeInfo = await Deno.lstat(claudeLink).catch(() => null);
      assertExists(claudeInfo, `~/.claude/skills/${skill} must exist`);
      assertEquals(claudeInfo.isSymlink, true, `~/.claude/skills/${skill} must be a symlink`);
      const target = await Deno.readLink(claudeLink);
      assertStringIncludes(target, `web-jam-tools/skills/${skill}`);
    }
  }

  if (hasAgy) {
    for (const skill of skillNames) {
      const agyLink = `${agySkillsDir}/${skill}`;
      const agyInfo = await Deno.lstat(agyLink).catch(() => null);
      assertExists(agyInfo, `~/.gemini/.../skills/${skill} must exist`);
      assertEquals(agyInfo.isSymlink, true, `~/.gemini/.../skills/${skill} must be a symlink`);
      const target = await Deno.readLink(agyLink);
      assertStringIncludes(target, `web-jam-tools/skills/${skill}`);
    }
  }
});

// --- skills/fix-pr (web-jam-tools#1337) ---

const FIX_PR_PUSH =
  'deno task --config ~/WebJamApps/web-jam-tools/deno.json push --repo-dir "$PWD" --fix-comment';

const FIX_PR_RULES: ReadonlyArray<[string, string]> = [
  ["selected fixer", "[Which model does the fix](./design.md#which-model-does-the-fix)"],
  [
    "push owner",
    "[Who publishes a delegated repair](./design.md#who-publishes-a-delegated-repair)",
  ],
  ["Claude Code owner", "[Claude Code repair helpers](./design.md#claude-code-repair-helpers)"],
  ["helper recovery", "[Recovering a helper comment](./design.md#recovering-a-helper-comment)"],
  [
    "Terra push owner",
    "[Terra publishes its own repair](./design.md#terra-publishes-its-own-repair)",
  ],
  [
    "Terra refusal",
    "For Terra, stop before edits if the required launcher or comment recovery is unavailable.",
  ],
  ["signed comment", "[The comment](./design.md#the-comment)"],
  ["helper he did not ask for", "A helper exists only when the call asks for one by model."],
  [
    "agy helper",
    "fix-pr never opens a second agy process or hands its push right to another conversation",
  ],
  [
    "agy /learn step",
    "4. **agy only: `/learn`.** Run `/learn`; if it edits the repository's `AGENTS.md`, commit that alone on the branch as `chore: fold /learn updates into AGENTS.md`.",
  ],
  ["one push per call", "This run pushes a single time."],
  [
    "typed-call check before any work",
    "For a standalone call, in the session Josh typed into, before any worktree, helper or edit:",
  ],
  [
    "worktree check",
    'deno task --config ~/WebJamApps/web-jam-tools/deno.json fix-pr:check-worktrees --repo-dir "$HOME/WebJamApps/<Repo>" --branch "<branch>" --pr <number>',
  ],
  [
    "worktree refusal",
    "If `fix-pr:check-worktrees` fails, stop and report the conflicting path or failed operation.",
  ],
  [
    "local skip report",
    "each skipped path and reason to Josh locally only, including when the run stops early.",
  ],
  ["worktree protection", "prunes or forces past a registration, ignores a lock"],
  [
    "all tools check worktrees",
    "| Worktree records | `fix-pr:check-worktrees` after fetch, report skips locally | the same | the same |",
  ],
  [
    "throwaway fix branch",
    "worktree add -B fix-pr/<number> /tmp/fix-pr-<number> origin/<branch>",
  ],
  ["throwaway cleanup", "branch -D fix-pr/<number>"],
  ["unpushed commits check", "rev-list origin/<branch>..fix-pr/<number>"],
  [
    "unreadable unpushed check",
    "If that command fails or its output cannot be read, stop and report the error.",
  ],
  ["default continuation", "Continue by default without asking again."],
  ["saved commit preservation", "Keep every commit and skip item 6."],
  [
    "remote commit check",
    'git log --reverse --no-merges --cherry-pick --right-only --oneline "fix-pr/<number>...origin/<branch>" "^origin/dev"',
  ],
  [
    "unreadable remote history",
    "If this command fails or its output cannot be read, stop and report the error.",
  ],
  [
    "remote commit preservation",
    "If it lists commits, cherry-pick each listed commit onto the saved branch in order, resolving conflicts without dropping another session's changes.",
  ],
  [
    "remote merge commit check",
    'git log --merges --oneline "fix-pr/<number>..origin/<branch>" "^origin/dev"',
  ],
  [
    "explicit discard",
    "Discard saved commits only if Josh explicitly asks to start fresh for this pull request.",
  ],
  ["unreadable commit log", "If the log fails or cannot be read, stop and report the error."],
  ["actionable Suggestions", "apply every actionable Suggestion."],
  [
    "CI build for the head commit",
    "It uses that build only when it built the pull request's head commit.",
  ],
  [
    "CI read through the sanitized report",
    "Never fetch CircleCI logs any other way, and quote CI output only from its report.",
  ],
  [
    "raw logs and signed links stay inside",
    "Raw logs and their signed `output_url` links never leave it",
  ],
  [
    "review findings helper",
    "deno task --config ~/WebJamApps/web-jam-tools/deno.json fix-pr:review-findings --repo <Repo|WebJamApps/Repo> --pr <number>",
  ],
  [
    "ci-failure-report repo form",
    "ci-failure-report --repo <Repo|WebJamApps/Repo>",
  ],
  [
    "follow-up review comments",
    "every newer `## PR Review Summary` PR comment signed with `🤖 Reviewed by <tool> — <model>`",
  ],
  [
    "fail-closed review findings",
    "If `fix-pr:review-findings` exits non-zero, stop without assuming zero findings.",
  ],
];

/** The fix-pr skill's load-bearing rules (web-jam-tools#1337): who fixes, who pushes, the signed
 * comment, the helper rules, the agy /learn step, exactly one push, the typed-call check, the
 * dirty-worktree guard, the throwaway branch and the commits left unpushed on it, Suggestions, and how CI logs are found and shown.
 * Wrapping is ignored. */
export function assertFixPrSkillRules(text: string): void {
  const flat = text.replace(/\s+/g, " ");
  for (const [rule, phrase] of FIX_PR_RULES) {
    assertStringIncludes(flat, phrase, `skills/fix-pr/SKILL.md must keep the ${rule} rule`);
  }
  const pushes = flat.split(FIX_PR_PUSH).length - 1;
  assertEquals(pushes, 1, `skills/fix-pr/SKILL.md must push exactly once (found ${pushes})`);
}

const FIX_PR_TEXT = await Deno.readTextFile(`${SKILLS_DIR}fix-pr/SKILL.md`);

Deno.test("the Director skill lets only Josh hand over a draft for its author", async () => {
  const text = (await Deno.readTextFile(`${SKILLS_DIR}director/SKILL.md`)).replace(/\s+/g, " ");
  const usage = await Deno.readTextFile("scripts/director.ts");
  for (const command of ["challenge-draft-handover <run-id>", "attest-draft-handover <run-id>"]) {
    assert(text.includes(`\`${command}\``), `the Director skill must name ${command}`);
    assert(usage.includes(command), `scripts/director.ts must offer ${command}`);
  }
  for (
    const rule of [
      "only he can for one from Antigravity",
      "Only include drafts Josh approved for handover now.",
      "A yes covers just the drafts offered.",
      "A number selects the action in that option.",
      "If he approved nothing, leave the drafts with their authors and do not attest.",
      "If none fit, or if several fit when he meant one, ask him which one he means",
      "offering several drafts to hand over is one question and saves no hold",
      "never count your own words or another agent's as his",
      "leave the checkout and session alone and keep the draft held",
      "pass each one on to Josh once and keep the rest of the queue moving",
    ]
  ) assert(text.includes(rule), `the Director skill must say: ${rule}`);
});

Deno.test("fix-pr routes Director and standalone entries separately on each installed surface", async () => {
  const temp = await Deno.makeTempDir();
  try {
    for (const surface of ["claude", "agy", "codex"]) {
      const link = `${temp}/${surface}`;
      await Deno.symlink(`${SKILLS_DIR}fix-pr`, link);
      assertEquals(await Deno.realPath(link), await Deno.realPath(`${SKILLS_DIR}fix-pr`));
      const skill = (await Deno.readTextFile(`${link}/SKILL.md`)).replace(/\s+/g, " ");
      assertStringIncludes(skill, 'Start with "What it is" in the requirements document.');
      assertStringIncludes(skill, 'to Director\'s "Continuing a delegated repair"');
      assertStringIncludes(
        skill,
        "If the Director check fails, stop; never retry as a standalone call.",
      );
      assertStringIncludes(
        skill,
        "For a Director assignment, use the verified target from the Director procedure above.",
      );
      assertStringIncludes(
        skill,
        "For a standalone call, in the session Josh typed into, before any worktree, helper or edit:",
      );
      assertStringIncludes(skill, "fix-pr:resolve-target --from-session");
      assertStringIncludes(
        skill,
        "A non-zero exit ends the run: show the refusal it printed, change nothing and start no helper.",
      );
    }
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test("skills/fix-pr/SKILL.md keeps the selected fixer, push owner, signed comment, helper and /learn rules, and pushes once (web-jam-tools#1337)", () => {
  assertFixPrSkillRules(FIX_PR_TEXT);
});

Deno.test("fix-pr rule check fails when the agy /learn step is omitted (web-jam-tools#1337)", () => {
  const withoutLearn = FIX_PR_TEXT.replace(
    /4\. \*\*agy only: `\/learn`\.\*\*[\s\S]*?(?=\n5\. )/,
    "",
  );
  assert(withoutLearn !== FIX_PR_TEXT, "fixture must actually drop the /learn step");
  assertThrows(() => assertFixPrSkillRules(withoutLearn), Error, "agy /learn step");
});

Deno.test("fix-pr rule check fails when a second push is introduced (web-jam-tools#1337)", () => {
  const twoPushes = `${FIX_PR_TEXT}\n${FIX_PR_PUSH} /tmp/again.md\n`;
  assertThrows(() => assertFixPrSkillRules(twoPushes), Error, "must push exactly once (found 2)");
});

Deno.test("fix-pr rule check fails when the helper rule is dropped (web-jam-tools#1337)", () => {
  const unasked = FIX_PR_TEXT.replace(
    "A helper exists only when the call asks for one by model.",
    "",
  );
  assertThrows(() => assertFixPrSkillRules(unasked), Error, "helper he did not ask for");
});

Deno.test("fix-pr checks registrations after fetch and before protecting unpushed commits", () => {
  const fetch = FIX_PR_TEXT.indexOf("fetch origin dev <branch>");
  const check = FIX_PR_TEXT.indexOf("fix-pr:check-worktrees");
  const commits = FIX_PR_TEXT.indexOf("rev-list origin/<branch>..fix-pr/<number>");
  assert(fetch >= 0 && fetch < check && check < commits);
  for (const [rule, phrase] of FIX_PR_RULES) {
    if (!/worktree|local skip/.test(rule)) continue;
    const unguarded = FIX_PR_TEXT.replace(/\s+/g, " ").replace(phrase, "");
    assertThrows(() => assertFixPrSkillRules(unguarded), Error, rule);
  }
});

for (
  const [rule, original, replacement] of [
    [
      "default continuation",
      "Continue by default without asking again.",
      "Ask Josh before resuming.",
    ],
    ["explicit discard", "only if Josh explicitly asks to start fresh", "by default"],
    [
      "remote commit check",
      'git log --reverse --no-merges --cherry-pick --right-only --oneline "fix-pr/<number>...origin/<branch>" "^origin/dev"',
      "git log --oneline fix-pr/<number>..origin/<branch>",
    ],
    [
      "unreadable remote history",
      "If this command fails or its output cannot be read, stop and report the error.",
      "If this command fails, continue.",
    ],
    [
      "remote commit preservation",
      "cherry-pick each listed commit onto the saved branch in order",
      "rebase onto origin/dev",
    ],
    [
      "remote merge commit check",
      'git log --merges --oneline "fix-pr/<number>..origin/<branch>" "^origin/dev"',
      "git log --merges --oneline fix-pr/<number>..origin/<branch>",
    ],
  ]
) {
  Deno.test(`fix-pr rejects a change to the ${rule} rule for saved commits`, () => {
    const skill = FIX_PR_TEXT.replace(/\s+/g, " ");
    const changed = skill.replace(original, replacement);
    assert(changed !== skill, `fixture must change the ${rule} rule`);
    assertThrows(() => assertFixPrSkillRules(changed), Error, rule);
  });
}

Deno.test("fix-pr rule check fails when the review findings helper or fail-closed guard is dropped (web-jam-tools#2024)", () => {
  const withoutHelper = FIX_PR_TEXT.replace(
    /fix-pr:review-findings --repo <Repo\|WebJamApps\/Repo> --pr <number>/,
    "",
  );
  assert(withoutHelper !== FIX_PR_TEXT, "fixture must actually drop fix-pr:review-findings");
  assertThrows(() => assertFixPrSkillRules(withoutHelper), Error, "review findings helper");

  const withoutFailClosed = FIX_PR_TEXT.replace(
    /If `fix-pr:review-findings` exits non-zero, stop without assuming\s+zero findings\./,
    "",
  );
  assert(withoutFailClosed !== FIX_PR_TEXT, "fixture must drop fail-closed guard");
  assertThrows(
    () => assertFixPrSkillRules(withoutFailClosed),
    Error,
    "fail-closed review findings",
  );
});

Deno.test("fix-pr ships the public design with its instructions and guard references", async () => {
  const design = await Deno.readTextFile(`${SKILLS_DIR}fix-pr/design.md`);
  assertStringIncludes(FIX_PR_TEXT, "[Fix PR design](./design.md)");
  assertStringIncludes(FIX_PR_TEXT, "If the file is missing or unreadable, stop");
  assertStringIncludes(
    FIX_PR_TEXT,
    "https://github.com/WebJamApps/web-jam-tools/blob/dev/skills/fix-pr/design.md",
  );
  for (
    const heading of [
      "Revision History",
      "What it is",
      "What happens when the operator types it",
      "Protecting the reviewer before a repair",
      "Who publishes a delegated repair",
      "Claude Code repair helpers",
      "Publishing a verified handoff",
      "Recovering a helper comment",
      "Terra publishes its own repair",
      "Proving who runs the command",
      "Recovering a missing Terra comment",
      "The push",
      "The comment",
      "Both surfaces — Claude Code, agy and Codex",
      "Load-bearing premises",
    ]
  ) {
    assert(
      design.split("\n").some((line) => line === "## " + heading || line === "### " + heading),
      heading,
    );
  }
  assertFalse(/^>|^#+ .*\b(?:verbatim|decision record)\b|~\/Dropbox\//im.test(design));
  for (
    const path of [
      "docs/cross-ai-rules.md",
      "docs/safety-rules.md",
      "skills/draft-pr/SKILL.md",
      "skills/work-issue/SKILL.md",
      "codex/rules/web-jam-tools.rules",
    ]
  ) {
    assertStringIncludes(
      await Deno.readTextFile(path),
      "~/WebJamApps/web-jam-tools/skills/fix-pr/design.md",
    );
  }
});

Deno.test("fix-pr describes the unseen-commit check and recovery", () => {
  const text = FIX_PR_TEXT.replace(/\s+/g, " ");
  assertStringIncludes(
    text,
    "the command checks whether the local branch has included the remote commit and binds the lease to that exact commit.",
  );
  assertStringIncludes(
    text,
    "follow the printed fetch and rebase commands, rerun checks and update the comment before trying again.",
  );
  assertStringIncludes(text, "It never discards those commits.");
});

Deno.test("skills/fix-pr/SKILL.md names its design and carries no revision or version (web-jam-tools#1998)", () => {
  assertStringIncludes(
    FIX_PR_TEXT.replace(/\s+/g, " "),
    "Requirements: `~/WebJamApps/web-jam-tools/skills/fix-pr/design.md`. If this skill and that design ever disagree, stop and tell Josh; never pick one.",
  );
  assert(!FIX_PR_TEXT.includes("(revision"));
  assert(!/^\s*version:/m.test(FIX_PR_TEXT.split("---")[1]));
});

// web-jam-tools#1954: "The version check" in publications/pr-review.md —
// web-jam-tools has no per-PR deno.json version bump; the one-bump rule is package.json's.
Deno.test("no skill or rule tells an agent to bump deno.json per PR in web-jam-tools", async () => {
  const files = [
    "skills/draft-pr/SKILL.md",
    "skills/delegate/SKILL.md",
    "skills/pr-review/SKILL.md",
    "docs/cross-ai-rules.md",
    "AGENTS.md",
    "CLAUDE.md",
  ];
  const stale = [
    /bump the version once in `deno\.json`/,
    /`deno\.json` for\s+web-jam-tools, `package\.json`/,
    /\(or `deno\.json` for web-jam-tools\) by hand/,
    /each bump `deno\.json`\/`package\.json`/,
    /Always bump `deno\.json`/,
    /bump the semver `version` on push/,
  ];
  for (const file of files) {
    const text = await Deno.readTextFile(file);
    for (const pattern of stale) assert(!pattern.test(text), `${file} still says ${pattern}`);
  }
  const draftPr = await Deno.readTextFile("skills/draft-pr/SKILL.md");
  assertStringIncludes(draftPr, "**`web-jam-tools` has no per-PR version bump:**");
  const delegate = await Deno.readTextFile("skills/delegate/SKILL.md");
  assertStringIncludes(
    delegate,
    'web-jam-tools has no per-PR bump: leave\n  `deno.json`\'s `"version"` untouched.',
  );
});

Deno.test("planners, filing, grooming and Director use one Epic hierarchy rule", async () => {
  const owner = "publications/design-issue.md";
  const design = await Deno.readTextFile(owner);
  assertEquals(design.match(/^### Epic hierarchy$/gm)?.length, 1);
  assertStringIncludes(design, "An Epic is always a top-level issue.");
  for (const skill of ["design-issue", "file-issue", "director", "backlog-groom"]) {
    const entry = await Deno.readTextFile(`skills/${skill}/SKILL.md`);
    assertStringIncludes(entry, owner + "#epic-hierarchy");
    if (skill === "director" || skill === "backlog-groom") {
      const consumer = await Deno.readTextFile(`skills/${skill}/design.md`);
      assertStringIncludes(consumer, owner + "#epic-hierarchy");
      assertFalse(/(?:repeat for|follow|for each) nested epics/i.test(entry + consumer));
    }
  }
});

Deno.test("published design names carry no version or date", async () => {
  const names = (await Array.fromAsync(Deno.readDir("publications"))).map((entry) => entry.name);
  assertEquals(names.sort(), ["design-issue.md", "model-tier-order.md", "pr-review.md"]);
});

Deno.test("design-issue skill, shared publication, and Gate 1 hook agree on the interim two-choice rule", async () => {
  const skill = await Deno.readTextFile("skills/design-issue/SKILL.md");
  const publication = await Deno.readTextFile("publications/design-issue.md");
  const hookSource = await Deno.readTextFile("hooks/lib/detect_missing_gate1_choices.ts");

  assertStringIncludes(hookSource, "publications/design-issue.md");
  assertFalse(hookSource.includes("design-issue-2.56.0.md"));

  const opusReviewers = reviewersFor("claude-opus-5-6");
  const astraReviewers = reviewersFor("gpt-6.3-astra");
  assertEquals(opusReviewers, ["Astra"]);
  assertEquals(astraReviewers, ["Opus"]);
  assertEquals(
    offersBothChoices(
      "1. Approve the design.\n2. Have Astra review it first.",
      opusReviewers,
    ),
    true,
  );
  assertEquals(
    offersBothChoices(
      "1. Approve the design.\n2. Have Opus review it first.",
      astraReviewers,
    ),
    true,
  );

  const sectionMatch = publication.match(
    /^### A second model's review at Gate 1\n([\s\S]*?)\n### /m,
  );
  assertExists(sectionMatch, "publications/design-issue.md must contain Gate 1 review section");
  const section = sectionMatch[1];

  // Skill and publication must agree on the interim two-choice rule and its switch condition.
  assertStringIncludes(skill, "interim two-choice rule");
  assertStringIncludes(skill, "1. Approve the design.");
  assertStringIncludes(skill, "2. Have Astra review it first.");
  assertStringIncludes(skill, "switch to three choices");
  assertStringIncludes(skill, "Neon read-only fence verification probe");

  assertStringIncludes(section, "**Interim two-choice rule (currently active).**");
  assertStringIncludes(section, "**Condition for switching from two choices to three.**");
  assertStringIncludes(section, "**Target three-choice rule (once the switch condition is met).**");
  assertStringIncludes(
    section,
    "Keep Neon disabled as a `design:peer-review` target until a live disposable probe",
  );
  assertFalse(
    /end-of-turn presentation hook\s*\([^)]*detect_missing_gate1_choices\.ts[^)]*\)\s*requires all three/i
      .test(section),
    "publications/design-issue.md must not claim the installed hook already requires all three choices",
  );
});

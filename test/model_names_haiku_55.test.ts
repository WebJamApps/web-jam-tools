import { assert, assertEquals, assertFalse, assertStringIncludes, assertThrows } from "@std/assert";

const RETIRED_NAME = ["Haiku", "4.5"].join(" ");
const RETIRED_SLUG = ["haiku", "4", "5"].join("-");
/** Work signed before the change still reads as Haiku (tier-order design, "Author roster"). */
const PAST_SIGNATURE_FILE = "src/director/pr_attribution.ts";
const PAST_SIGNATURE_LINES = [RETIRED_NAME, `Claude ${RETIRED_NAME}`]
  .map((name) => `"Claude Code — ${name}": "Haiku",`);

function assertCurrentNames(file: string, text: string) {
  for (const [index, line] of text.split("\n").entries()) {
    if (file === PAST_SIGNATURE_FILE && PAST_SIGNATURE_LINES.includes(line.trim())) continue;
    const lower = line.toLowerCase();
    assertFalse(
      lower.includes(RETIRED_NAME.toLowerCase()) || lower.includes(RETIRED_SLUG),
      `${file}:${index + 1} names the retired Haiku model`,
    );
  }
}

Deno.test("Haiku model names: all tracked files use the current version", async () => {
  const listing = await new Deno.Command("git", {
    args: ["ls-files", "-z"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(listing.code, 0);
  const files = new TextDecoder().decode(listing.stdout).split("\0").filter(Boolean);
  assert(files.length > 0);
  for (const file of files) assertCurrentNames(file, await Deno.readTextFile(file));
});

Deno.test("Haiku model names: scratch content reintroducing either old spelling fails", () => {
  assertThrows(() => assertCurrentNames("skills/delegate/SKILL.md", `Sign ${RETIRED_NAME}`));
  assertThrows(() => assertCurrentNames("fixture.ts", `model: claude-${RETIRED_SLUG}`));
  assertThrows(() =>
    assertCurrentNames("skills/pr-review/SKILL.md", `Already signed Claude ${RETIRED_NAME}`)
  );
});

Deno.test("Haiku model names: only the past signature lines in their own file may keep the old name", () => {
  for (const line of PAST_SIGNATURE_LINES) {
    assertCurrentNames(PAST_SIGNATURE_FILE, `  ${line}`);
    assertThrows(() => assertCurrentNames("src/director/launch_models.ts", line));
    assertThrows(() => assertCurrentNames(PAST_SIGNATURE_FILE, `${line} // and more`));
  }
  assertThrows(() => assertCurrentNames(PAST_SIGNATURE_FILE, `model: claude-${RETIRED_SLUG}`));
});

Deno.test("Haiku model names: new authors use the current roster and old PR footers retain their rule", async () => {
  const script = new URL("../scripts/create-draft-pr.sh", import.meta.url).pathname;
  for (
    const [author, expected] of [
      ["Claude Code — Claude Haiku 5.5", 0],
      ["Claude Code — Haiku 5.5", 0],
      [`Claude Code — Claude ${RETIRED_NAME}`, 1],
      [`Claude Code — ${RETIRED_NAME}`, 1],
    ] as const
  ) {
    const result = await new Deno.Command("bash", {
      args: [script, "--check-author", author],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(result.code, expected);
  }
  const skill = await Deno.readTextFile("skills/pr-review/SKILL.md");
  assertStringIncludes(skill, "model-tier-order-design-2026-10-02.md");
  assertStringIncludes(skill, "PR author attribution");
});

Deno.test("Haiku model names: the shared launcher settings request high effort", async () => {
  const data = JSON.parse(await Deno.readTextFile("scripts/claude-settings.json"));
  assertEquals(data.modelSettings, { "claude-haiku-5-5": { effortLevel: "high" } });
});

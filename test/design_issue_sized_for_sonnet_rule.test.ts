// Exercise the linked design and its consumers together (issues 793, 827 and 852).
import { assert, assertFalse, assertStringIncludes } from "@std/assert";

const skill = await Deno.readTextFile(new URL("../skills/design-issue/SKILL.md", import.meta.url));
const sizingLink = "../../publications/design-issue-2.56.0.md#sizing";
const triageLink = "../../publications/model-tier-order-1.32.0.md#triage-which-label-an-issue-gets";

async function section(link: string, heading: string) {
  const file = new URL(link, new URL("../skills/design-issue/SKILL.md", import.meta.url));
  file.hash = "";
  const markdown = await Deno.readTextFile(file);
  const body = markdown.split("\n### " + heading + "\n")[1];
  assert(body, "Missing " + heading);
  return body.split(/\n#{1,3} /)[0].replace(/\s+/g, " ");
}

Deno.test("case list instructions between sizing and closure use the two published sources", async () => {
  const start = skill.indexOf("### Sizing work");
  const cases = skill.indexOf("### Sized by Case List, Not Diff");
  const end = skill.indexOf("### Closeable, Always");
  assert(start >= 0 && start < cases && cases < end);
  const instructions = skill.slice(cases, end);
  for (const link of [sizingLink, triageLink]) assertStringIncludes(instructions, link);
  assertFalse(skill.includes("Trigger-list work is sized by its case list"));
  const triage = await section(triageLink, "Triage: which label an issue gets");
  assertStringIncludes(triage, "Security/safety guards and command parsers");
  assertStringIncludes(triage, "its case list cannot be closed");
});

Deno.test("the refusal table redirects incomplete case lists to sizing", () => {
  const row = skill.split("\n").find((line) =>
    line.startsWith("| file a matcher or resolver issue")
  );
  assert(row);
  assertStringIncludes(row, sizingLink);
  assertFalse(/\b(?:Sol|Sonnet|Opus)\b/.test(row));
});

Deno.test("matcher sizing requires concrete inputs and a closed list per behavior", async () => {
  const sizing = await section(sizingLink, "Sizing");
  const check = sizing.indexOf("Trigger-list work is sized by its case list");
  const closed = sizing.indexOf("A case list counts as closed");
  assert(check >= 0 && check < closed);
  assertStringIncludes(sizing, "guard/hook/regex/matcher/filter/permission-pattern");
  assertStringIncludes(sizing, "enumerate every adversarial input case");
  assertStringIncludes(sizing, "one issue per behavior, each with its own closed case list");
  assertStringIncludes(sizing, "enumerates input strings, never categories");
  assertStringIncludes(sizing, "literal input the matcher will see");
  assertStringIncludes(sizing, "naming the category that could not be enumerated");
  assertStringIncludes(sizing, triageLink.slice("../../publications/".length));
});

Deno.test("resolver sizing covers every key pair, self-collisions and open key spaces", async () => {
  const sizing = await section(sizingLink, "Sizing");
  const closed = sizing.indexOf("A case list counts as closed");
  const resolver = sizing.indexOf("Resolver work is sized by its key space");
  assert(closed >= 0 && closed < resolver);
  const rule = sizing.slice(resolver);
  assertStringIncludes(rule, "complete set of key sources");
  assertStringIncludes(
    rule,
    "every unordered pair of those sources plus each source against itself",
  );
  assertStringIncludes(rule, "irreversible external write");
  assertStringIncludes(rule, "naming the open key space");
  assertStringIncludes(
    await section(triageLink, "Triage: which label an issue gets"),
    "irreversible external mutation",
  );
});

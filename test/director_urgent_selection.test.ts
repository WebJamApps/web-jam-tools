import { assertEquals, assertThrows } from "@std/assert";
import {
  parseUrgentInvocation,
  restrictionAllows,
  urgentScopeFor,
} from "../src/director/urgent_selection.ts";

const link =
  "https://github.com/WebJamApps/web-jam-tools/issues?q=is%3Aissue+state%3Aopen+field.priority%3AUrgent+label%3ATerra";

Deno.test("filtered invocation preserves the label and rejects ambiguous additions", () => {
  const selected = parseUrgentInvocation(`${link} use Sonnet and Terra to review each other`);
  assertEquals(selected.kind, "selected");
  if (selected.kind === "selected") assertEquals(selected.selection.label, "Terra");
  for (const input of [link + "%xy", link + " label:Neon", link + " use only Terra or unknown"]) {
    assertThrows(() => parseUrgentInvocation(input));
  }
});

Deno.test("separate implementation restriction applies independently of the queue label", () => {
  const scope = urgentScopeFor(
    "WebJamApps/web-jam-tools",
    "urgent",
    `${link} use only Neon to work on these issues`,
  );
  assertEquals(scope.selection?.label, "Terra");
  assertEquals(scope.workerRestriction, ["Neon"]);
  assertEquals(restrictionAllows(scope, "Neon"), true);
  assertEquals(restrictionAllows(scope, "Terra"), false);
  assertEquals(restrictionAllows(scope, undefined), false);
  assertThrows(() =>
    parseUrgentInvocation(`${link} use only Terra or unknown to work on the issues`)
  );
  assertThrows(() => parseUrgentInvocation(`${link} do not use only Terra`));
});

Deno.test("a restriction to Helium or a retired queue label never widens the work", () => {
  const start = (text: string) => urgentScopeFor("WebJamApps/web-jam-tools", "urgent", text);
  const scope = start(`${link} use only Helium`);
  assertEquals(scope.workerRestriction, ["Helium"]);
  for (const name of ["Hydrogen", "Sonnet"]) assertEquals(restrictionAllows(scope, name), false);
  assertEquals(restrictionAllows(scope, "Helium"), true);
  // The saved filter keeps the retired label, so GitHub matches nothing instead of everything.
  assertEquals(start(link.replace("Terra", "Hydrogen")).selection?.label, "Hydrogen");
});

Deno.test("unsupported or malformed query data never broadens the selection", () => {
  for (
    const value of [
      link + "+assignee%3Ajosh",
      link + "+label%3ANeon",
      link + "%FF",
      link.replace("label%3ATerra", "label%3ATerra%xy"),
      link + "&sort=updated",
      link + "%00",
      link + " state:closed",
      link + " field.priority:High",
      link + " is:pr",
      link + " assignee:josh",
      link + " https://github.com/WebJamApps/other/issues/123",
    ]
  ) assertThrows(() => parseUrgentInvocation(value));
  assertThrows(() => parseUrgentInvocation(link + "."));
});

Deno.test("the original Sonnet and Terra request does not imply a worker restriction", () => {
  const result = parseUrgentInvocation(
    `${link} I want you to use Sonnet High from Agy with Terra High from Codex to work on these issues reviewing each other’s work until approved, do you understand?`,
  );
  assertEquals(result.kind === "selected" && result.workerRestriction, undefined);
});

// agy_models_spelling.test.ts — web-jam-tools#918
//
// Regression coverage to pin literal AGY_MODELS commands documented in skills
// against ALLOWED_AGY_MODELS in hooks/lib/check_agy_model.ts.
//
// Prevents doc sweeps (such as web-jam-tools#550) from scrubbing version tokens
// out of load-bearing AGY_MODELS command examples, which breaks dispatch when
// passed to scripts/handle-agy-tasks.sh.

import { assert, assertEquals, assertThrows } from "@std/assert";
import { ALLOWED_AGY_MODELS, checkAgyModel } from "../hooks/lib/check_agy_model.ts";

const DELEGATE_SKILL_PATH = new URL("../skills/delegate/SKILL.md", import.meta.url).pathname;
const HANDLE_AGY_TASKS_PATH = new URL("../scripts/handle-agy-tasks.sh", import.meta.url).pathname;

const ALLOWED_DISPLAY_NAMES = new Set(ALLOWED_AGY_MODELS.map((m) => m.displayName));

/**
 * Extracts literal AGY_MODELS='...' (or "...") values as well as backticked
 * pipe-separated Flash fallback chains from a file's content.
 */
export function extractAgyModelsDeclarations(content: string): string[] {
  const matches: string[] = [];
  const re = /AGY_MODELS=['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    matches.push(match[1]);
  }
  const codeSpanRe = /`([^`]*Gemini [^`]*Flash[^`]*)`/g;
  while ((match = codeSpanRe.exec(content)) !== null) {
    if (match[1].includes("|")) {
      matches.push(match[1]);
    }
  }
  return matches;
}

/**
 * Validates that all declarations contain only allowed pipe-separated displayNames.
 * Throws an AssertionError naming any offending string that is not recognized.
 */
export function validateAgyModelsDeclarations(
  declarations: string[],
  filePath: string,
  allowedDisplayNames: ReadonlySet<string> = ALLOWED_DISPLAY_NAMES,
): void {
  assert(
    declarations.length > 0,
    `Expected at least one literal AGY_MODELS='...' declaration in ${filePath}, but found none`,
  );
  for (const decl of declarations) {
    const models = decl.split("|");
    for (const model of models) {
      assert(
        allowedDisplayNames.has(model),
        `Offending AGY_MODELS display name '${model}' in ${filePath} is not allowed. Must match ALLOWED_AGY_MODELS displayName exactly (allowed: ${
          [...allowedDisplayNames].join(", ")
        })`,
      );
    }
  }
}

Deno.test("delegate declarations use exact names; its pending Flash rewrite cannot enable Flash", async () => {
  const content = await Deno.readTextFile(DELEGATE_SKILL_PATH);
  const declarations = extractAgyModelsDeclarations(content);
  assert(
    declarations.length >= 1,
    `Expected at least 1 AGY_MODELS declaration in skills/delegate/SKILL.md, found ${declarations.length}`,
  );
  for (const declaration of declarations) {
    // The delegate rewrite is a separate task. Its existing retired example must be refused,
    // never added back to the runtime allowlist just to make a spelling check pass.
    if (declaration === "Gemini 3.8 Flash (High)") {
      assertEquals(
        checkAgyModel(`AGY_MODELS='${declaration}' agy`),
        `BLOCK_ENV:${declaration}`,
      );
    } else {
      validateAgyModelsDeclarations([declaration], "skills/delegate/SKILL.md");
    }
  }
});

Deno.test("scripts/handle-agy-tasks.sh names no default model of its own", async () => {
  // A copy here would keep starting a model after it left the shared table.
  const content = await Deno.readTextFile(HANDLE_AGY_TASKS_PATH);
  for (const { displayName, slug } of ALLOWED_AGY_MODELS) {
    assert(!content.includes(displayName), displayName);
    assert(!content.includes(slug), slug);
  }
  assert(content.includes('check_agy_model.ts" --default-models'));
});

Deno.test("validateAgyModelsDeclarations fails and names offending string when version-scrubbed", () => {
  const offending = "Gemini Hydrogen (High)";
  assertThrows(
    () => {
      validateAgyModelsDeclarations([offending], "test/dummy.md");
    },
    Error,
    `'${offending}'`,
  );

  const pipeOffending = "Gemini 4 Hydrogen (High)|Gemini Hydrogen (Medium)";
  assertThrows(
    () => {
      validateAgyModelsDeclarations([pipeOffending], "test/dummy.md");
    },
    Error,
    "'Gemini Hydrogen (Medium)'",
  );
});

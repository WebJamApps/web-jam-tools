import { assertEquals } from "@std/assert";
import {
  repeatsQuestion,
  sameDecision,
  sameWording,
  showsNames,
} from "../src/director/question_wording.ts";

Deno.test("typing a question differently keeps it the same", () => {
  for (
    const [one, other] of [
      ["Update the branch?", "update the branch"],
      ["Update the branch?\n1. Rebase\n2. Hold", "**Update the branch:**\n1) Rebase;\n2) Hold!"],
      ["Update the branch?", "_Update the branch?_"],
      ["Update the branch?", "__Update the branch__?"],
      ["Update the branch?", "Update **the** ***branch***?"],
      ["Keep `config_prod.ts`?", "keep config_prod.ts?"],
      ["Keep `config_prod.ts`?", "Keep config\\_prod.ts?"],
      ["Keep `dev`?", "Keep dev ?"],
      ["Update the branch?", "Update the branch\\?"],
      ["Don’t update “it”?", "don't update it?"],
      ["Ask Terra?", "ask **Terra**"],
    ]
  ) assertEquals(sameWording(one, other), true, `${one} | ${other}`);
});

Deno.test("names that differ in one character are different questions", () => {
  const names = [
    ["config_prod.ts", "configprod.ts"],
    ["Config.ts", "config.ts"],
    ["README.md", "readme.md"],
    ["a-b.ts", "ab.ts"],
    ["*.ts", ".ts"],
    ["**/*.ts", "*/*.ts"],
    ["__init__.py", "init.py"],
    ["_cache_", "cache"],
    ["__init__", "init"],
    ["JaMmusic", "jammusic"],
    ["feature/Login", "feature/login"],
    [".env", "env"],
    ["v1.2", "v12"],
    ["--force", "force"],
  ];
  for (const [one, other] of names) {
    for (const quote of ["", "`"]) {
      const ask = (name: string) => `Keep the file ${quote}${name}${quote}?`;
      assertEquals(sameWording(ask(one), ask(other)), false, ask(one));
      const pick = (name: string) => `Which one?\n1. ${quote}${name}${quote}\n2. Hold`;
      assertEquals(repeatsQuestion(pick(one), pick(other)), false, pick(one));
      assertEquals(sameDecision(pick(one), pick(other)), false, pick(one));
    }
  }
  // Inside code, capitals and the last character belong to the name.
  for (const [one, other] of [["Dev", "dev"], ["a.", "a"], ["a\\b", "ab"], ['"a"', "a"]]) {
    assertEquals(sameWording(`Keep \`${one}\`?`, `Keep \`${other}\`?`), false, one);
  }
});

Deno.test("other words for the same decision are recognized, and a different decision is not", () => {
  const offer = (text: string) => `${text}\n1. Rebase\n2. Hold`;
  const first = "Update the branch?";
  const pr = { repository: "WebJamApps/web-jam-tools", number: 1 };
  for (
    const text of [
      "Should I update the branch?",
      "Do you want me to update the branch?",
      "Would you like the branch updated now?",
      "Is it OK to update the branch?",
      'Update the branch of web-jam-tools#1 "Some title"?',
      "Update the branch of WebJamApps/web-jam-tools#1?",
      "How should I update the branch?",
      "Shall we go ahead and update the branch?",
      "Should I update this PR's branch?",
      "Should the branch be updated?",
      "Which option do you want for updating the branch of PR 1?",
      "Should I update the branch for pull request #1?",
    ]
  ) {
    assertEquals(sameDecision(offer(first), offer(text), pr), true, text);
  }
  for (
    const text of [
      "Should I update the branch again?",
      "Should I not update the branch?",
      "Update the branch of PR 2?",
      "Update the other branch?",
      "Update the branch of web-jam-tools#2?",
      "Update the branch of JaMmusic#1?",
      "The review found a defect. Update the branch?",
      "Update the description?",
      "Delete the branch?",
      "Update `branch.ts`?",
    ]
  ) assertEquals(sameDecision(offer(first), offer(text), pr), false, text);
  assertEquals(
    sameDecision(offer("Should Terra review Luna?"), offer("Should Luna review Terra?")),
    false,
  );
  assertEquals(sameDecision(offer(first), `${first}\n1. Merge\n2. Hold`), false);
  // A yes or no only covers the same request.
  assertEquals(sameDecision(first, "Should I update the branch?"), true);
  for (const text of ["Is the branch updated?", "Who should update the branch?", "Updated?"]) {
    assertEquals(sameDecision(first, text), false, text);
  }
  const yes = "\n1. Yes\n2. No";
  assertEquals(sameDecision(first + yes, `Should I update the branch?${yes}`), true);
  assertEquals(sameDecision(first + yes, `Is the branch updated?${yes}`), false);
});

Deno.test("a name stays exact when a question is put in other words", () => {
  const offer = (text: string) => `${text}\n1. Rebase\n2. Hold`;
  const same = (one: string, other: string) => sameDecision(offer(one), offer(other));
  const pairs = [
    ["stage", "staging"],
    ["stage", "staged"],
    ["release", "releases"],
    ["update", "updating"],
    ["update", "updated"],
    ["now", "do"],
    ["the", "a"],
    ["IT", "it"],
    ["PR 1", "PR 2"],
    ["the branch", "branch"],
  ];
  for (const [one, other] of pairs) {
    const ask = (name: string) => `Update the branch \`${name}\`?`;
    for (const [a, b] of [[one, other], [other, one]]) {
      assertEquals(same(ask(a), ask(b)), false, `${a} | ${b}`);
      assertEquals(same(ask(a), `Should I update the branch \`${b}\`?`), false, `${a} | ${b}`);
      assertEquals(same(ask(a), "Should I update the branch?"), false, a);
      assertEquals(same("Should I update the branch?", ask(a)), false, a);
    }
    for (
      const text of [
        `Should I update the branch \`${one}\`?`,
        `Do you want me to update the **branch** \`${one}\` now?`,
        `Which option do you want for updating the branch \`${one}\`?`,
      ]
    ) assertEquals(same(ask(one), text), true, text);
  }
  // A name typed without code marks is not trimmed like a verb either.
  for (const [one, other] of [["stage", "staging"], ["release", "released"]]) {
    const ask = (name: string) => `Update the branch ${name}?`;
    assertEquals(same(ask(one), ask(other)), false, one);
    assertEquals(same(ask(`\`${one}\``), ask(other)), false, one);
    assertEquals(same(ask(`\`${one}\``), `Should I update the branch ${one}?`), true, one);
  }
  assertEquals(same("Update the branch `update`?", "Update the branch updating?"), false);
});

Deno.test("only the name that was typed out counts as shown", () => {
  const one = "Keep the file `config_prod.ts`?", other = "Keep the file `configprod.ts`?";
  for (const shown of [one, `Checks passed.\n\n**${one}**`, "Keep the file config\\_prod.ts?"]) {
    assertEquals(showsNames(shown, one), true, shown);
    assertEquals(showsNames(shown, other), false, shown);
  }
  // Prose can be marked up differently from the saved question.
  assertEquals(showsNames("Who **fixes** PR 1?", "Who fixes PR 1?"), true);
});

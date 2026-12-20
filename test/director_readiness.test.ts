import { assertEquals } from "@std/assert";
import {
  checkReadiness,
  githubExistingWork,
  githubReadiness,
  type ReadinessSource,
} from "../src/director/readiness.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";

const target = {
  repo: "WebJamApps/web-jam-tools",
  number: 10,
  workerLabel: "Terra",
  fableChosen: false,
};
const source: ReadinessSource = {
  issue: () =>
    Promise.resolve({
      state: "OPEN",
      labels: ["Terra"],
      body: "",
      totalBlockedBy: 1,
      openBlockedBy: 0,
    }),
  blockers: () => Promise.resolve([{ state: "closed" }]),
  existingWork: () => Promise.resolve(false),
  modelLabels: loadModelLabels,
};

Deno.test("readiness allows a current eligible issue with closed blockers and no work", async () => {
  assertEquals((await checkReadiness(source, target)).eligible, true);
});

Deno.test("readiness refuses open blockers, existing work, human labels, and unreadable evidence", async () => {
  const refused: ReadinessSource[] = [
    { ...source, blockers: () => Promise.resolve([{ state: "open" }]) },
    { ...source, existingWork: () => Promise.resolve(true) },
    {
      ...source,
      issue: () =>
        Promise.resolve({
          state: "OPEN",
          labels: ["Terra", "Josh"],
          body: "",
          totalBlockedBy: 1,
          openBlockedBy: 0,
        }),
    },
    { ...source, issue: () => Promise.reject(new Error("unreadable")) },
    {
      ...source,
      modelLabels: () => {
        throw new Error("unreadable");
      },
    },
    { ...source, existingWork: () => Promise.resolve(undefined as unknown as boolean) },
  ];
  for (const variant of refused) {
    assertEquals((await checkReadiness(variant, target)).eligible, false);
  }
});

Deno.test("agent work may precede a documented human post-merge step", async () => {
  const issue = {
    state: "OPEN",
    labels: ["Hydrogen", "Josh"],
    body:
      "## Acceptance criteria\n- [ ] Implement the entry.\n- [ ] After the merge, install it.\n  1. Run the installer.\n",
    totalBlockedBy: 1,
    openBlockedBy: 0,
  };
  assertEquals(
    (await checkReadiness({ ...source, issue: () => Promise.resolve(issue) }, {
      ...target,
      workerLabel: "Hydrogen",
    })).eligible,
    true,
  );
  assertEquals(
    (await checkReadiness({
      ...source,
      issue: () => Promise.resolve({ ...issue, totalBlockedBy: 2 }),
    }, { ...target, workerLabel: "Hydrogen" })).eligible,
    false,
  );
  assertEquals(
    (await checkReadiness(source, { ...target, repo: "WebJamApps/.." })).eligible,
    false,
  );
  assertEquals(
    (await checkReadiness({
      ...source,
      issue: () => Promise.resolve({ ...issue, body: "After the merge is mentioned here." }),
    }, { ...target, workerLabel: "Hydrogen" })).eligible,
    false,
  );
});

Deno.test("GitHub page evidence distinguishes no pages from an empty page", async () => {
  const encoder = new TextEncoder();
  const response = (pages: unknown) =>
    githubReadiness(
      () => Promise.resolve(false),
      (_cmd, args) =>
        Promise.resolve({
          success: true,
          stdout: encoder.encode(JSON.stringify(
            args.includes("--slurp") ? pages : {
              state: "open",
              number: 10,
              repository_url: "https://api.github.com/repos/WebJamApps/web-jam-tools",
              labels: [{ name: "Terra" }],
              body: "",
              issue_dependencies_summary: { total_blocked_by: 0, blocked_by: 0 },
            },
          )),
        }),
    );
  assertEquals((await checkReadiness(response([[]]), target)).eligible, true);
  assertEquals((await checkReadiness(response([]), target)).eligible, false);
  assertEquals((await checkReadiness(response([[{ state: "closed" }]]), target)).eligible, false);
  const wrong = githubReadiness(() => Promise.resolve(false), (_cmd, args) =>
    Promise.resolve({
      success: true,
      stdout: encoder.encode(JSON.stringify(
        args.includes("--slurp") ? [[]] : {
          state: "open",
          number: 11,
          repository_url: "https://api.github.com/repos/WebJamApps/web-jam-tools",
          labels: [{ name: "Terra" }],
          body: "",
          issue_dependencies_summary: { total_blocked_by: 0, blocked_by: 0 },
        },
      )),
    }));
  assertEquals((await checkReadiness(wrong, target)).eligible, false);
});

Deno.test("existing work detects linked pull requests, branches and failed reads", async () => {
  const encoder = new TextEncoder();
  const makePr = (number: number, headRef: string, body: string | null) => ({
    number,
    state: "open",
    merged_at: null,
    body,
    head: { ref: headRef, sha: "a".repeat(40), repo: { full_name: target.repo } },
    base: { ref: "dev", repo: { full_name: target.repo } },
  });
  const reader = (pages: unknown, local = "", remote = "") =>
    githubExistingWork("/repo", (_cmd, args) => {
      assertEquals(args.includes("--jq"), false);
      const output = args[0] === "remote"
        ? "https://github.com/WebJamApps/web-jam-tools.git"
        : args[0] === "api"
        ? JSON.stringify(pages)
        : args[0] === "for-each-ref"
        ? local
        : remote;
      return Promise.resolve({ success: true, stdout: encoder.encode(output) });
    });
  assertEquals(await reader([[]])(target.repo, target.number), false);
  assertEquals(
    await reader([[makePr(1, "other", "Closes #10")]])(target.repo, target.number),
    true,
  );
  for (
    const body of ["Fixes web-jam-tools#10", "Resolves WebJamApps/web-jam-tools#10", "Part of #10"]
  ) {
    assertEquals(await reader([[makePr(2, "other", body)]])(target.repo, target.number), true);
  }
  for (
    const body of ["Closes #100", "Fixes Other/web-jam-tools#10", "Part of #010", "Closes other#10"]
  ) {
    assertEquals(await reader([[makePr(3, "other", body)]])(target.repo, target.number), false);
  }
  assertEquals(
    await reader([[makePr(4, "codex/10-task", "")]])(target.repo, target.number),
    true,
  );
  assertEquals(
    await reader([[makePr(5, "codex/100-task", "")]])(target.repo, target.number),
    false,
  );
  // Open PR on a second page (after 100 entries on page 1) is detected.
  const page1 = Array.from({ length: 100 }, (_, i) => makePr(i + 1, "other", "unrelated"));
  const page2 = [makePr(101, "agy/10-late", "Closes #10")];
  assertEquals(await reader([page1, page2])(target.repo, target.number), true);
  // Incomplete intermediate page fails closed.
  assertEquals(
    (await checkReadiness({ ...source, existingWork: reader([page1.slice(0, 10), page2]) }, target))
      .eligible,
    false,
  );
  assertEquals(await reader([[]], "agy/10-task")(target.repo, target.number), true);
  assertEquals(await reader([[]], "", "ref")(target.repo, target.number), true);
  const bad = githubExistingWork(
    "/repo",
    () => Promise.resolve({ success: false, stdout: new Uint8Array() }),
  );
  assertEquals((await checkReadiness({ ...source, existingWork: bad }, target)).eligible, false);
});

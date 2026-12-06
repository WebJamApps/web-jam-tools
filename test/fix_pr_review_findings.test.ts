import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { type GhPrViewRunner, main } from "../scripts/fix-pr-review-findings.ts";
import {
  formatReviewFindings,
  selectCurrentReviewFindings,
} from "../src/fix-pr/review_findings.ts";

const REPO_ROOT = new URL("../", import.meta.url).pathname;

function runWithPayload(payload: unknown): string {
  return formatReviewFindings(selectCurrentReviewFindings(payload));
}

Deno.test("Case 1: initial approved review with Suggestion + newer Changes Requested PR comment", () => {
  const out = runWithPayload({
    reviews: [
      {
        submittedAt: "2026-12-02T13:14:51Z",
        body: "## PR Review Summary\n**✅ Approved**\n\n### 🟡 Suggestions\n- Extract helper\n",
      },
    ],
    comments: [
      {
        createdAt: "2026-12-02T13:17:14Z",
        body:
          "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- Missing null check\n\n🤖 Reviewed by Claude Code — Claude Opus 5.5\n",
      },
    ],
  });

  const reviewIdx = out.indexOf("[review] submittedAt: 2026-12-02T13:14:51Z");
  const commentIdx = out.indexOf("[comment] createdAt: 2026-12-02T13:17:14Z");
  assert(reviewIdx !== -1 && commentIdx !== -1 && reviewIdx < commentIdx);
  assertStringIncludes(out, "Extract helper");
  assertStringIncludes(out, "Missing null check");
});

Deno.test("Case 2: initial review + Step 4 CircleCI-failure PR comment", () => {
  const out = runWithPayload({
    reviews: [
      {
        submittedAt: "2026-12-02T13:14:51Z",
        body: "## PR Review Summary\n**✅ Approved**\n",
      },
    ],
    comments: [
      {
        createdAt: "2026-12-02T13:30:00Z",
        body:
          "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- CircleCI build failed\n\n🤖 Reviewed by Codex — GPT-6.1 Sol\n",
      },
    ],
  });

  const reviewIdx = out.indexOf("2026-12-02T13:14:51Z");
  const commentIdx = out.indexOf("2026-12-02T13:30:00Z");
  assert(reviewIdx !== -1 && commentIdx !== -1 && reviewIdx < commentIdx);
  assertStringIncludes(out, "CircleCI build failed");
});

Deno.test("Case 3: newer review supersedes earlier review and earlier follow-up comment", () => {
  const out = runWithPayload({
    reviews: [
      {
        submittedAt: "2026-12-02T13:14:51Z",
        body: "## PR Review Summary\n**🛑 Changes Requested**\n- Old review item\n",
      },
      {
        submittedAt: "2026-12-02T15:36:48Z",
        body: "## PR Review Summary\n**✅ Approved**\n- Newest review item\n",
      },
    ],
    comments: [
      {
        createdAt: "2026-12-02T13:17:14Z",
        body:
          "## PR Review Summary\n**🛑 Changes Requested**\n- Superseded comment item\n\n🤖 Reviewed by Claude Code — Claude Opus 5.5\n",
      },
    ],
  });

  assertStringIncludes(out, "Newest review item");
  assert(!out.includes("Old review item"));
  assert(!out.includes("Superseded comment item"));
});

Deno.test("Case 4: out-of-order follow-up review comments are sorted chronologically after the review", () => {
  const out = runWithPayload({
    reviews: [
      {
        submittedAt: "2026-12-02T13:14:51Z",
        body: "## PR Review Summary\n**✅ Approved**\n- Initial review\n",
      },
    ],
    comments: [
      {
        createdAt: "2026-12-02T13:25:00Z",
        body:
          "## PR Review Summary\n**🛑 Changes Requested**\n- Second follow-up\n\n🤖 Reviewed by Claude Code — Claude Opus 5.5\n",
      },
      {
        createdAt: "2026-12-02T13:17:14Z",
        body:
          "## PR Review Summary\n**🛑 Changes Requested**\n- First follow-up\n\n🤖 Reviewed by Claude Code — Claude Opus 5.5\n",
      },
    ],
  });

  const idxReview = out.indexOf("Initial review");
  const idxFirst = out.indexOf("First follow-up");
  const idxSecond = out.indexOf("Second follow-up");
  assert(idxReview !== -1 && idxFirst !== -1 && idxSecond !== -1);
  assert(idxReview < idxFirst && idxFirst < idxSecond);
});

Deno.test("Case 5: follow-up comment at exact same timestamp as newest review is included", () => {
  const out = runWithPayload({
    reviews: [
      {
        submittedAt: "2026-12-02T13:14:51Z",
        body: "## PR Review Summary\n**✅ Approved**\n- Same-second review\n",
      },
    ],
    comments: [
      {
        createdAt: "2026-12-02T13:14:51Z",
        body:
          "## PR Review Summary\n**🛑 Changes Requested**\n- Same-second comment\n\n🤖 Reviewed by Claude Code — Claude Opus 5.5\n",
      },
    ],
  });

  assertStringIncludes(out, "Same-second review");
  assertStringIncludes(out, "Same-second comment");
});

Deno.test("Case 6: zero reviews + one automated review comment prints that comment", () => {
  const out = runWithPayload({
    reviews: [],
    comments: [
      {
        createdAt: "2026-12-02T13:17:14Z",
        body:
          "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- Fix test\n\n🤖 Reviewed by Claude Code — Claude Opus 5.5\n",
      },
    ],
  });

  assertStringIncludes(out, "[comment] createdAt: 2026-12-02T13:17:14Z");
  assertStringIncludes(out, "Fix test");
});

Deno.test("Case 7: excludes PR Fix Summary, inline heading mention, and fenced code block heading", () => {
  const out = runWithPayload({
    reviews: [
      {
        submittedAt: "2026-12-02T13:14:51Z",
        body: "## PR Review Summary\n**✅ Approved**\n- Real review\n",
      },
    ],
    comments: [
      {
        createdAt: "2026-12-02T13:18:00Z",
        body: "## PR Fix Summary\nFixed the issue.\n\n🤖 Fixed by agy — Gemini Hydrogen\n",
      },
      {
        createdAt: "2026-12-02T13:19:00Z",
        body: "Looking at `## PR Review Summary` inline mention from a human.",
      },
      {
        createdAt: "2026-12-02T13:20:00Z",
        body:
          "Example format:\n```markdown\n## PR Review Summary\n**🛑 Changes Requested**\n\n🤖 Reviewed by Claude Code — Claude Opus 5.5\n```\n",
      },
    ],
  });

  assertStringIncludes(out, "Real review");
  assert(!out.includes("PR Fix Summary"));
  assert(!out.includes("inline mention"));
  assert(!out.includes("Example format"));
});

Deno.test("Case 8: excludes PR comment with ## PR Review Summary missing reviewer signature line", () => {
  const out = runWithPayload({
    reviews: [],
    comments: [
      {
        createdAt: "2026-12-02T13:17:14Z",
        body: "## PR Review Summary\n**🛑 Changes Requested**\n- Unsigned comment\n",
      },
    ],
  });

  assertEquals(out, "No automated review findings found.");
});

Deno.test("Case 9: zero automated reviews (only human review) and zero comments exits 0 with notice", async () => {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const code = await main(
    ["--repo", "web-jam-tools", "--pr", "2021"],
    () =>
      Promise.resolve({
        code: 0,
        stdout: JSON.stringify({
          reviews: [{ submittedAt: "2026-12-02T13:14:51Z", body: "Looks good to me!" }],
          comments: [],
        }),
        stderr: "",
      }),
    (line) => outLines.push(line),
    (line) => errLines.push(line),
  );

  assertEquals(code, 0);
  assertEquals(errLines, []);
  assertEquals(outLines.join("\n"), "No automated review findings found.");
});

Deno.test("Case 10: accepts both WebJamApps/<Repo> and bare <Repo> and queries gh with WebJamApps/<Repo>", async () => {
  const seenRepos: Array<[string, number]> = [];
  const runner: GhPrViewRunner = (repo, pr) => {
    seenRepos.push([repo, pr]);
    return Promise.resolve({
      code: 0,
      stdout: JSON.stringify({ reviews: [], comments: [] }),
      stderr: "",
    });
  };

  for (const arg of ["WebJamApps/web-jam-tools", "web-jam-tools"]) {
    const code = await main(
      ["--repo", arg, "--pr", "2021"],
      runner,
      () => {},
      () => {},
    );
    assertEquals(code, 0);
  }
  assertEquals(seenRepos, [["web-jam-tools", 2021], ["web-jam-tools", 2021]]);

  // Also test the default gh command args via a stub `gh` binary on PATH.
  const dir = await Deno.makeTempDir();
  try {
    const argsLog = join(dir, "gh-args.txt");
    const ghStub = join(dir, "gh");
    await Deno.writeTextFile(
      ghStub,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsLog}"\nprintf '{"reviews":[],"comments":[]}\\n'\n`,
    );
    await Deno.chmod(ghStub, 0o755);

    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-run=gh",
        join(REPO_ROOT, "scripts/fix-pr-review-findings.ts"),
        "--repo",
        "WebJamApps/web-jam-tools",
        "--pr",
        "2021",
      ],
      env: { PATH: `${dir}:${Deno.env.get("PATH") ?? "/usr/bin:/bin"}` },
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    }).output();
    assertEquals(out.code, 0, new TextDecoder().decode(out.stderr));
    const recordedArgs = (await Deno.readTextFile(argsLog)).trim().split("\n");
    assertEquals(recordedArgs, [
      "pr",
      "view",
      "2021",
      "--repo",
      "WebJamApps/web-jam-tools",
      "--json",
      "reviews,comments",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Case 11: invalid --repo or --pr values are refused before calling gh", async () => {
  for (
    const badRepo of [
      "OtherOrg/web-jam-tools",
      "https://github.com/WebJamApps/web-jam-tools",
      "WebJamApps/",
    ]
  ) {
    let called = false;
    const errLines: string[] = [];
    const code = await main(
      ["--repo", badRepo, "--pr", "2021"],
      () => {
        called = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      () => {},
      (line) => errLines.push(line),
    );
    assertEquals(code, 1);
    assertEquals(called, false);
    assertStringIncludes(errLines.join("\n"), "<Repo> or WebJamApps/<Repo>");
  }

  let prCalled = false;
  const prErr: string[] = [];
  const prCode = await main(
    ["--repo", "web-jam-tools", "--pr", "0"],
    () => {
      prCalled = true;
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
    () => {},
    (line) => prErr.push(line),
  );
  assertEquals(prCode, 1);
  assertEquals(prCalled, false);
  assertStringIncludes(prErr.join("\n"), "positive integer");
});

Deno.test("Case 12: fails closed on gh error, malformed JSON, and missing/unparseable timestamps", async () => {
  const failures: Array<
    { name: string; result: { code: number; stdout: string; stderr: string } }
  > = [
    { name: "gh exit 1", result: { code: 1, stdout: "", stderr: "PR not found" } },
    { name: "malformed JSON", result: { code: 0, stdout: "{not-json", stderr: "" } },
    {
      name: "missing arrays",
      result: { code: 0, stdout: JSON.stringify({ reviews: null }), stderr: "" },
    },
    {
      name: "empty review submittedAt",
      result: {
        code: 0,
        stdout: JSON.stringify({
          reviews: [{ submittedAt: "", body: "## PR Review Summary\n**✅ Approved**" }],
          comments: [],
        }),
        stderr: "",
      },
    },
    {
      name: "unparseable comment createdAt",
      result: {
        code: 0,
        stdout: JSON.stringify({
          reviews: [],
          comments: [
            {
              createdAt: "not-a-date",
              body:
                "## PR Review Summary\n**🛑 Changes Requested**\n\n🤖 Reviewed by Codex — GPT-6.1 Sol\n",
            },
          ],
        }),
        stderr: "",
      },
    },
  ];

  for (const { name, result } of failures) {
    const outLines: string[] = [];
    const errLines: string[] = [];
    const code = await main(
      ["--repo", "web-jam-tools", "--pr", "2021"],
      () => Promise.resolve(result),
      (line) => outLines.push(line),
      (line) => errLines.push(line),
    );
    assertEquals(code, 1, `${name} must exit 1`);
    assert(errLines.join("\n").length > 0, `${name} must write refusal to stderr`);
    assert(
      !outLines.join("\n").includes("No automated review findings found."),
      `${name} must never print No automated review findings found.`,
    );
  }
});

Deno.test("deno.json registers fix-pr:review-findings with --allow-run=gh only", async () => {
  const denoJson = JSON.parse(await Deno.readTextFile(join(REPO_ROOT, "deno.json")));
  assertEquals(
    denoJson.tasks?.["fix-pr:review-findings"],
    "deno run --allow-run=gh scripts/fix-pr-review-findings.ts",
  );
});

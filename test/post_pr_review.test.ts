// post_pr_review.test.ts — web-jam-tools#685

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { type Deps, run } from "../scripts/post-pr-review.ts";
import { variedFakeBody } from "./support/varied_fake_value.ts";
import { REVIEW_SUMMARY_HEADER, runFormGuards } from "../scripts/gh-write/guard.ts";
import { selectCurrentReviewFindings } from "../src/fix-pr/review_findings.ts";
import { LUNA_SIGNATURE, withSigningFixture } from "./support/codex_signing_fixture.ts";
import {
  AGY_IDENTITIES,
  AGY_NEGATIVE_CONTROLS,
  CLEAN_DIAGNOSTIC_LOG_ROW,
  NEON_XHIGH,
  withAgySigningFixture,
} from "./support/agy_signing_fixture.ts";

for (const identity of AGY_IDENTITIES) {
  Deno.test(`agy closing review signs as ${identity.conversationId}, preserving earlier quoted signatures`, () =>
    withAgySigningFixture(async (signing) => {
      const body = approvedReview("🤖 Reviewed by agy — Gemini Flash", {
        eol: "\r\n",
        note: "Earlier:\r\n🤖 Reviewed by agy — Gemini Flash\r\nNotes",
      });
      const calls: string[][] = [];
      assertEquals(
        await run(
          ARGS,
          fakeDeps({
            signing,
            readFileText: () => Promise.resolve(body),
            runCmd: (cmd) => {
              calls.push(cmd);
              return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
            },
          }),
        ),
        0,
      );
      const post = calls.find((cmd) => cmd[2] === "review")!;
      const expected = body.slice(0, body.lastIndexOf("🤖 Reviewed")) +
        `🤖 Reviewed by ${identity.author}\r\n`;
      if (expected === body) {
        assertEquals(post.slice(-2), ["--body-file", "/tmp/example-review.md"]);
      } else assertEquals(post[post.indexOf("--body") + 1], expected);
    }, identity));
}

Deno.test("agy review signs identically with a damaged diagnostic log and refuses damaged own identity", () =>
  withAgySigningFixture(async (signing, env, identityPath) => {
    const body = approvedReview("🤖 Reviewed by agy — Gemini Flash");
    const postWith = async () => {
      const calls: string[][] = [];
      const code = await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(body),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
          },
        }),
      );
      return { code, calls };
    };
    const clean = await postWith();
    assertEquals(clean.code, 0);
    await Deno.writeTextFile(
      env.AGY_HOOK_RECORD_PATH,
      `{bad\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n`,
    );
    const damagedLog = await postWith();
    assertEquals(damagedLog.code, 0);
    assertEquals(damagedLog.calls, clean.calls);

    await Deno.writeTextFile(
      env.AGY_HOOK_RECORD_PATH,
      `${CLEAN_DIAGNOSTIC_LOG_ROW}\n${CLEAN_DIAGNOSTIC_LOG_ROW}\n`,
    );
    await Deno.writeTextFile(identityPath, "{bad", { mode: 0o600 });
    const damagedIdentity = await postWith();
    assertEquals(damagedIdentity.code, 1);
    assertEquals(damagedIdentity.calls, []);
  }, NEON_XHIGH));

Deno.test("agy review refuses missing identity before any GitHub call", () =>
  withAgySigningFixture(async (signing, _env, recordPath) => {
    await Deno.remove(recordPath);
    const calls: string[][] = [];
    assertEquals(
      await run(
        ARGS,
        fakeDeps({
          signing,
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
          },
        }),
      ),
      1,
    );
    assertEquals(calls, []);
  }));

const REVIEWER_LINE = "🤖 Reviewed by Claude Code — Claude Opus";

/**
 * A minimal Approved review in the colored-icon form (web-jam-tools#2153), so
 * tests of other behavior post a body the form guard accepts. `note` adds lines
 * to the Must Fix section.
 */
function approvedReview(reviewer: string, { eol = "\n", note = "" } = {}): string {
  return [
    REVIEW_SUMMARY_HEADER,
    "**✅ Approved**",
    "",
    "### Must Fix Items",
    "✅ None",
    ...(note ? [note] : []),
    "",
    "### Checklist Verification",
    "- **Mergeability**: ✅ Clean.",
    "",
    "### Suggestions",
    "✅ None",
    "",
    "### Nits",
    "✅ None",
    "",
    reviewer,
    "",
  ].join(eol);
}

function fakeDeps(overrides: Partial<Deps> = {}): Deps {
  const deps: Deps = {
    signing: { env: () => undefined },
    dependentReviewGuard: () => Promise.resolve(false),
    readFileText: () => Promise.resolve(approvedReview(REVIEWER_LINE)),
    runCmd: () => Promise.resolve({ code: 0, stdout: "{}", stderr: "" }),
    sleep: () => Promise.resolve(),
    ...overrides,
  };
  const original = deps.runCmd;
  let head = "abc";
  let postedBody = "";
  deps.runCmd = async (cmd) => {
    if (cmd.includes("--json") && cmd.includes("reviews") && !cmd.includes("--jq")) {
      return {
        code: 0,
        stdout: JSON.stringify({ reviews: [{ body: postedBody, commit: { oid: head } }] }),
        stderr: "",
      };
    }
    const result = await original(cmd);
    if (cmd.includes("--jq") && result.code === 0) {
      try {
        const data = JSON.parse(result.stdout);
        if (typeof data.head_sha === "string") head = data.head_sha;
        else if (Object.keys(data).length === 0) {
          return { ...result, stdout: JSON.stringify({ head_sha: head }) };
        }
      } catch { /* Preserve deliberately invalid replies. */ }
    }
    if (cmd[2] === "review" && result.code === 0) {
      const index = cmd.indexOf("--body");
      postedBody = index >= 0
        ? cmd[index + 1]
        : await deps.readFileText(cmd[cmd.indexOf("--body-file") + 1]);
    }
    return result;
  };
  return deps;
}

const ARGS = [
  "--repo",
  "WebJamApps/JaMmusic",
  "--pr",
  "1324",
  "--body-file",
  "/tmp/example-review.md",
];

Deno.test("a changed dependent prerequisite refuses a review before any GitHub write", async () => {
  let writes = 0;
  const result = await run(
    ARGS,
    fakeDeps({
      dependentReviewGuard: () => Promise.reject(new Error("Prerequisite evidence changed")),
      runCmd: () => {
        writes++;
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      },
    }),
  );
  assertEquals(result, 1);
  assertEquals(writes, 0);
});

Deno.test("confirmation reads the exact signed body and evaluated commit, retrying without reposting", async () => {
  for (const foundAt of [1, 3, 0]) {
    const body = approvedReview(REVIEWER_LINE);
    const events: string[] = [];
    const deps = fakeDeps();
    let reads = 0;
    deps.sleep = (ms) => {
      events.push(`sleep:${ms}`);
      return Promise.resolve();
    };
    deps.runCmd = (cmd) => {
      if (cmd.includes("--check-author")) {
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (cmd[2] === "review") {
        events.push("post");
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (cmd.includes("--jq")) {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ head_sha: "abc" }),
          stderr: "",
        });
      }
      events.push("read");
      reads++;
      const reviews = reads === foundAt
        ? [{ body, commit: { oid: "abc" } }]
        : [{ body: body + "changed", commit: { oid: "abc" } }, { body, commit: { oid: "wrong" } }];
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ reviews }), stderr: "" });
    };
    assertEquals(await run([...ARGS, "--head-sha", "abc"], deps), foundAt ? 0 : 1);
    assertEquals(events.filter((e) => e === "post").length, 1);
    assertEquals(reads, foundAt || 3);
    assertEquals(
      events.filter((e) => e.startsWith("sleep:")),
      Array((foundAt || 3) - 1).fill("sleep:5000"),
    );
  }
});

Deno.test("Director saves a posted review before failed confirmation and refuses a second post", async () => {
  const events: string[] = [];
  let saved = false;
  const deps = fakeDeps();
  deps.directorPost = {
    capture: () => {
      events.push("capture");
      if (saved) return Promise.reject(new Error("already posted"));
      return Promise.resolve({} as import("../src/director/review_post.ts").ReviewPostCapture);
    },
    save: () => {
      events.push("save");
      saved = true;
      return Promise.resolve();
    },
  };
  deps.runCmd = (cmd) => {
    if (cmd.includes("--check-author")) return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    if (cmd[2] === "review") {
      events.push("post");
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    }
    if (cmd.includes("--jq")) {
      return Promise.resolve({ code: 0, stdout: JSON.stringify({ head_sha: "abc" }), stderr: "" });
    }
    events.push("read");
    return Promise.resolve({ code: 1, stdout: "", stderr: "unavailable" });
  };
  const args = [
    ...ARGS,
    "--head-sha",
    "abc",
    "--director-run",
    "run",
    "--director-handoff",
    "handoff",
  ];
  assertEquals(await run(args, deps), 1);
  assertEquals(await run(args, deps), 1);
  assertEquals(events, ["capture", "post", "save", "read", "read", "read", "capture"]);
});

Deno.test("signing review u: only the closing reviewer line becomes Luna before posting", () =>
  withSigningFixture(async (signing) => {
    const body = approvedReview("🤖 Reviewed by Codex — GPT-6.2 Sol", {
      eol: "\r\n",
      note: "🤖 Reviewed by Claude Code — Opus\r\nNotes",
    }) + "\r\n";
    const expected = body.replace(
      "🤖 Reviewed by Codex — GPT-6.2 Sol",
      `🤖 Reviewed by ${LUNA_SIGNATURE}`,
    );
    const calls: string[][] = [];
    assertEquals(
      await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(body),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
          },
        }),
      ),
      0,
    );
    const post = calls.find((cmd) => cmd[1] === "pr" && cmd[2] === "review")!;
    assertEquals(post[post.indexOf("--body") + 1], expected);
    assertEquals(post.includes("--body-file"), false);
  }));

Deno.test("signing review: missing session refuses before any GitHub call", () =>
  withSigningFixture(async (signing, _env, sessionPath) => {
    await Deno.remove(sessionPath);
    const calls: string[][] = [];
    assertEquals(
      await run(
        ARGS,
        fakeDeps({
          signing,
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
          },
        }),
      ),
      1,
    );
    assertEquals(calls, []);
  }));

Deno.test("signing review v: unset session preserves the original review file", async () => {
  const calls: string[][] = [];
  assertEquals(
    await run(
      ARGS,
      fakeDeps({
        readFileText: () => Promise.resolve(approvedReview("🤖 Reviewed by Codex — GPT-6.2 Sol")),
        signing: {
          env: () => undefined,
          readRoster: () => {
            throw new Error("must not look up");
          },
        },
        runCmd: (cmd) => {
          calls.push(cmd);
          return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
        },
      }),
    ),
    0,
  );
  assertEquals(calls.find((cmd) => cmd[2] === "review")!.slice(-2), [
    "--body-file",
    "/tmp/example-review.md",
  ]);
});

Deno.test("post-pr-review: missing required args prints usage and exits 1", async () => {
  const code = await run([], fakeDeps());
  assertEquals(code, 1);
});

Deno.test("post-pr-review: an empty body file is REFUSED", async () => {
  const code = await run(ARGS, fakeDeps({ readFileText: () => Promise.resolve("") }));
  assertEquals(code, 1);
});

Deno.test('post-pr-review: a body missing the "## PR Review Summary" header is REFUSED', async () => {
  const code = await run(
    ARGS,
    fakeDeps({ readFileText: () => Promise.resolve("**Approved** — no header here.") }),
  );
  assertEquals(code, 1);
});

Deno.test("post-pr-review: a body carrying a credential-shaped literal is REFUSED", async () => {
  const fake = "AIza" + variedFakeBody(35, 40);
  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () =>
        Promise.resolve(approvedReview(REVIEWER_LINE, { note: `leaked: ${fake}` })),
    }),
  );
  assertEquals(code, 1);
});

Deno.test("post-pr-review: a PR already reviewed at the current head SHA is SKIPPED, not double-posted", async () => {
  let ghReviewCalled = false;
  const code = await run(
    ARGS,
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd.includes("review") && cmd.includes("--comment")) ghReviewCalled = true;
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ last_review_sha: "abc", head_sha: "abc" }),
          stderr: "",
        });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(ghReviewCalled, false);
});

Deno.test("post-pr-review: --dry-run resolves and reports without posting", async () => {
  let ghReviewCalled = false;
  const code = await run(
    [...ARGS, "--dry-run"],
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd.includes("--comment")) ghReviewCalled = true;
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
          stderr: "",
        });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(ghReviewCalled, false);
});

Deno.test("post-pr-review: never exposes --approve or --request-changes on the underlying gh call", async () => {
  let seenArgs: string[] = [];
  await run(
    ARGS,
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd.includes("--comment")) seenArgs = cmd;
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
            stderr: "",
          });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(seenArgs.includes("--approve"), false);
  assertEquals(seenArgs.includes("--request-changes"), false);
  assertEquals(seenArgs.includes("--comment"), true);
});

Deno.test("post-pr-review: a transient failure is retried and succeeds", async () => {
  let reviewAttempts = 0;
  const code = await run(
    ARGS,
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
            stderr: "",
          });
        }
        if (cmd.includes("--check-author")) {
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        }
        reviewAttempts++;
        if (reviewAttempts < 2) {
          return Promise.resolve({ code: 1, stdout: "", stderr: "i/o timeout" });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(reviewAttempts, 2);
});

Deno.test("post-pr-review: a well-formed, not-yet-reviewed body posts successfully", async () => {
  const code = await run(
    ARGS,
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
            stderr: "",
          });
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
});

Deno.test("post-pr-review: --head-sha matching the PR's current head posts exactly as without it", async () => {
  let ghReviewCalled = false;
  const code = await run(
    [...ARGS, "--head-sha", "b2ff3ef"],
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: null, head_sha: "b2ff3ef" }),
            stderr: "",
          });
        }
        if (cmd.includes("--comment")) ghReviewCalled = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(ghReviewCalled, true);
});

Deno.test("post-pr-review: --head-sha differing from the PR's current head is REFUSED, exits non-zero, posts nothing", async () => {
  let ghReviewCalled = false;
  const code = await run(
    [...ARGS, "--head-sha", "487d3a2"],
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: null, head_sha: "b2ff3ef" }),
            stderr: "",
          });
        }
        if (cmd.includes("--comment")) ghReviewCalled = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 1);
  assertEquals(ghReviewCalled, false);
});

Deno.test("post-pr-review: omitting --head-sha leaves behaviour unchanged, including the existing already-reviewed skip", async () => {
  let ghReviewCalled = false;
  const code = await run(
    ARGS,
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: "abc", head_sha: "abc" }),
            stderr: "",
          });
        }
        if (cmd.includes("--comment")) ghReviewCalled = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(ghReviewCalled, false);
});

Deno.test("post-pr-review: --head-sha matching the PR's current head posts successfully with full-length 40-char SHAs — the real production shape", async () => {
  const fullSha = "b2ff3efabcdef0123456789abcdef0123456789a";
  let ghReviewCalled = false;
  const code = await run(
    [...ARGS, "--head-sha", fullSha],
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: null, head_sha: fullSha }),
            stderr: "",
          });
        }
        if (cmd.includes("--comment")) ghReviewCalled = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(ghReviewCalled, true);
});

Deno.test("post-pr-review: --head-sha differing from the PR's current head with full-length 40-char SHAs is REFUSED", async () => {
  const fullCaller = "487d3a2abcdef0123456789abcdef0123456789a";
  const fullHead = "b2ff3efabcdef0123456789abcdef0123456789a";
  let ghReviewCalled = false;
  const code = await run(
    [...ARGS, "--head-sha", fullCaller],
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: null, head_sha: fullHead }),
            stderr: "",
          });
        }
        if (cmd.includes("--comment")) ghReviewCalled = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 1);
  assertEquals(ghReviewCalled, false);
});

Deno.test("post-pr-review: an empty --head-sha value is a usage error, refused, exits non-zero, posts nothing", async () => {
  let ghReviewCalled = false;
  const code = await run(
    [...ARGS, "--head-sha", ""],
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd.includes("--comment")) ghReviewCalled = true;
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
          stderr: "",
        });
      },
    }),
  );
  assertEquals(code, 1);
  assertEquals(ghReviewCalled, false);
});

Deno.test("post-pr-review: builds gh argv with bare pr id and --repo flag (regression web-jam-tools#781)", async () => {
  let seenReviewArgs: string[] = [];
  const code = await run(
    ARGS,
    fakeDeps({
      runCmd: (cmd) => {
        if (cmd[1] === "pr" && cmd[2] === "view") {
          return Promise.resolve({
            code: 0,
            stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
            stderr: "",
          });
        }
        if (cmd[1] === "pr" && cmd[2] === "review") {
          seenReviewArgs = cmd;
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(seenReviewArgs, [
    "gh",
    "pr",
    "review",
    "1324",
    "--repo",
    "WebJamApps/JaMmusic",
    "--comment",
    "--body-file",
    "/tmp/example-review.md",
  ]);
});

Deno.test("post-pr-review: a body with no reviewer line is REFUSED and nothing is posted", async () => {
  let called = false;
  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () => Promise.resolve(approvedReview("")),
      runCmd: () => {
        called = true;
        return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
      },
    }),
  );
  assertEquals(code, 1);
  assertEquals(called, false);
});

Deno.test("post-pr-review: a malformed reviewer line is REFUSED", async () => {
  for (
    const line of [
      "🤖 Reviewed by",
      "🤖 Reviewed by Claude Code - Claude Opus",
      "🤖 Reviewed by Claude Code — ",
    ]
  ) {
    const code = await run(
      ARGS,
      fakeDeps({
        readFileText: () => Promise.resolve(approvedReview(line)),
      }),
    );
    assertEquals(code, 1, line);
  }
});

Deno.test("post-pr-review: a body with a reviewer line dry-runs with exit 0", async () => {
  const code = await run([...ARGS, "--dry-run"], fakeDeps());
  assertEquals(code, 0);
});

// web-jam-tools#1878, "Signing from agy’s model record": each negative control stops the Neon XHigh
// review before any GitHub call.
for (const control of AGY_NEGATIVE_CONTROLS) {
  Deno.test(`agy Neon XHigh review refuses with ${control.name} before any GitHub call`, () =>
    withAgySigningFixture(async (signing, env, recordPath) => {
      await control.apply(env, recordPath, signing);
      const calls: string[][] = [];
      assertEquals(
        await run(
          ARGS,
          fakeDeps({
            signing,
            readFileText: () =>
              Promise.resolve(
                `${REVIEW_SUMMARY_HEADER}\nNotes\n🤖 Reviewed by agy — Gemini Flash\n`,
              ),
            runCmd: (cmd) => {
              calls.push(cmd);
              return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
            },
          }),
        ),
        1,
      );
      assertEquals(calls, []);
    }, NEON_XHIGH));
}

/** F1 of the case list, with one piece of it replaced. */
const F1_BODY =
  "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon";
function changedF1(from: string, to: string): string {
  assert(F1_BODY.includes(from), from);
  return F1_BODY.replace(from, () => to);
}
const F1_MUST_FIX = "### Must Fix Items\n✅ None";
const F1_ROW = "- **Mergeability**: ✅ Clean.";
const F1_REVIEWER = "🤖 Reviewed by agy — Gemini Neon";
const BAD_ROW = "**Scope**: Clean without icon.";

// web-jam-tools#2153: the post-pr-review rows of "Review form case list" in
// publications/pr-review-2.14.0.md, as literal inputs. A refused row
// names the structural element that is missing or malformed, and nothing
// reaches gh.
const REVIEW_FORM_CASES: ReadonlyArray<readonly [string, string, string | null]> = [
  [
    "F1",
    "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    null,
  ],
  [
    "F2",
    "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Missing null check.\n\n### Changes Since Last Review\n- ✅ Fixed prior issue.\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n- **Scope**: 🛑 Bug in diff.\n\n### 🟡 Suggestions\n- 🟡 Extract helper.\n\n### 🔵 Nits\n- 🔵 PR summary is stale.\n\n🤖 Reviewed by agy — Gemini Neon",
    null,
  ],
  [
    "F3",
    "## PR Review Summary\n**Verdict: Ready for Human Review & Merge**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    'must be exactly "**✅ Approved**" or "**🛑 Changes Requested**"',
  ],
  [
    "F4",
    "## PR Review Summary\n**🛑 Changes Requested**\n\nIntro paragraph.\n\n### 🛑 Must Fix Items\n- 🛑 Bug.\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    '"### 🛑 Must Fix Items" must come right after "**🛑 Changes Requested**"',
  ],
  [
    "F5",
    "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- Missing icon on bullet.\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    '"### 🛑 Must Fix Items" needs at least one "- 🛑 " bullet line',
  ],
  [
    "F6",
    "## PR Review Summary\n**✅ Approved**\n\n### 🛑 Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    '"### 🛑 Must Fix Items" is not allowed with "**✅ Approved**"',
  ],
  [
    "F7",
    "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: Clean without icon.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    'checklist row "- **Mergeability**: Clean without icon." needs ✅, 🛑 or 🟡',
  ],
  [
    "F8",
    "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### 🟡 Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    '"### 🟡 Suggestions" needs at least one "- 🟡 " bullet line',
  ],
  [
    "F9",
    "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    'missing "### 🔵 Nits" or "### Nits"',
  ],
  // Two more rules of "Review post form" the case list does not cover.
  [
    "Changes Since Last Review before the Must Fix section",
    "## PR Review Summary\n**✅ Approved**\n\n### Changes Since Last Review\n- ✅ Fixed prior issue.\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    '"### Changes Since Last Review" must come after the Must Fix section',
  ],
  [
    "the Must Fix section only inside a longer fence holding a shorter one",
    changedF1(F1_MUST_FIX, `\`\`\`\`md\n\`\`\`\n${F1_MUST_FIX}\n\`\`\`\n\`\`\`\``),
    'missing "### Must Fix Items"',
  ],
  [
    "the Must Fix section only inside a tilde fence",
    changedF1(F1_MUST_FIX, `~~~md\n\`\`\`\n${F1_MUST_FIX}\n~~~`),
    'missing "### Must Fix Items"',
  ],
  [
    "the Must Fix section only inside a quotation",
    changedF1(F1_MUST_FIX, "> ### Must Fix Items\n> ✅ None"),
    'missing "### Must Fix Items"',
  ],
  [
    "the Must Fix section only inside an indented code block",
    changedF1(F1_MUST_FIX, "    ### Must Fix Items\n    ✅ None"),
    'missing "### Must Fix Items"',
  ],
  // A tab reaches column four, so these lines neither close nor open a fence.
  ...["\t```", " \t```", "  \t```"].map((tabbed) =>
    [
      `the Must Fix section only inside a fence holding ${JSON.stringify(tabbed)}`,
      changedF1(F1_MUST_FIX, `\`\`\`\n${tabbed}\n${F1_MUST_FIX}\n\`\`\``),
      'missing "### Must Fix Items"',
    ] as const
  ),
  [
    "the reviewer line inside a fence holding a tabbed fence",
    changedF1(F1_REVIEWER, `\`\`\`\n\t\`\`\`\n${F1_REVIEWER}`),
    'missing the "🤖 Reviewed by <tool> — <model>" line',
  ],
  [
    "a tabbed fence that is only indented code",
    changedF1("### Nits", "\t```\n\n### Nits"),
    null,
  ],
  [
    "the Must Fix section only inside an HTML comment",
    changedF1(F1_MUST_FIX, `<!--\n${F1_MUST_FIX}\n-->`),
    'missing "### Must Fix Items"',
  ],
  [
    "a fence inside an HTML comment that hides the Must Fix section",
    changedF1(F1_MUST_FIX, `<!--\n\`\`\`\n-->\n<!--\n${F1_MUST_FIX}\n-->`),
    'missing "### Must Fix Items"',
  ],
  ...["<!-- ✅ None -->", "Nothing. <!-- ✅ None -->", "Nothing. <!--\n✅ None\n-->"].map((none) =>
    [
      `a Must Fix section saying ${JSON.stringify(none)}`,
      changedF1(F1_MUST_FIX, `### Must Fix Items\n${none}`),
      '"### Must Fix Items" must contain "✅ None"',
    ] as const
  ),
  [
    "a finding whose text is only a comment",
    changedF1("### Suggestions\n✅ None", "### 🟡 Suggestions\n- 🟡 <!-- text -->"),
    '"### 🟡 Suggestions" needs at least one "- 🟡 " bullet line',
  ],
  [
    "the reviewer line inside an unclosed HTML comment",
    changedF1(F1_REVIEWER, `<!--\n${F1_REVIEWER}`),
    'missing the "🤖 Reviewed by <tool> — <model>" line',
  ],
  [
    "commented template text beside a whole form",
    changedF1("### Nits", `<!-- keep Nits last -->\n<!--\n### Nits\n- ${BAD_ROW}\n-->\n\n### Nits`),
    null,
  ],
  [
    "a comment marker shown inside a fence",
    changedF1("### Nits", "```html\n<!--\n```\n\n### Nits"),
    null,
  ],
  [
    "an unclosed fence before the reviewer line",
    changedF1(F1_REVIEWER, `\`\`\`\n${F1_REVIEWER}`),
    'missing the "🤖 Reviewed by <tool> — <model>" line',
  ],
  [
    "a shorter fence that does not close a longer one before the reviewer line",
    changedF1(F1_REVIEWER, `\`\`\`\`\nexample\n\`\`\`\n${F1_REVIEWER}`),
    'missing the "🤖 Reviewed by <tool> — <model>" line',
  ],
  [
    "a verdict indented as code",
    changedF1("**✅ Approved**", "    **✅ Approved**"),
    'must be exactly "**✅ Approved**" or "**🛑 Changes Requested**"',
  ],
  [
    "a red Must Fix heading with leading spaces on Approved",
    changedF1("\n\n### Suggestions", "\n\n  ### 🛑 Must Fix Items\n- 🛑 Bug.\n\n### Suggestions"),
    '"### 🛑 Must Fix Items" is not allowed with "**✅ Approved**"',
  ],
  [
    "a red Must Fix heading with closing marks on Approved",
    changedF1(
      "\n\n### Suggestions",
      "\n\n###  🛑 Must Fix Items ###\n- 🛑 Bug.\n\n### Suggestions",
    ),
    '"### 🛑 Must Fix Items" is not allowed with "**✅ Approved**"',
  ],
  [
    "a red Must Fix heading above the summary on Approved",
    `### 🛑 Must Fix Items\n- 🛑 Bug.\n\n${F1_BODY}`,
    '"### 🛑 Must Fix Items" must come after "## PR Review Summary"',
  ],
  ...["* ", "+ ", "  - ", "   * "].map((marker) =>
    [
      `an iconless checklist row starting "${marker}"`,
      changedF1(F1_ROW, `${marker}${BAD_ROW}`),
      `checklist row "${(marker + BAD_ROW).trim()}" needs ✅, 🛑 or 🟡`,
    ] as const
  ),
  [
    "an iconless row nested under a good one",
    changedF1(F1_ROW, `${F1_ROW}\n  - ${BAD_ROW}`),
    `checklist row "- ${BAD_ROW}" needs ✅, 🛑 or 🟡`,
  ],
  [
    "a finding only nested under a bullet with no icon",
    changedF1(
      "**✅ Approved**\n\n### Must Fix Items\n✅ None",
      "**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- Bugs:\n  - 🛑 Bug.",
    ),
    '"### 🛑 Must Fix Items" needs at least one "- 🛑 " bullet line',
  ],
  [
    "plain detail nested under a checklist row",
    changedF1(F1_ROW, `${F1_ROW}\n  - The branch is level with \`dev\`.\n  * No conflicts.`),
    null,
  ],
  [
    "a second checklist section",
    changedF1("### Suggestions", `### Checklist Verification\n- ${BAD_ROW}\n\n### Suggestions`),
    '"### Checklist Verification" must appear only once',
  ],
  [
    "both kinds of Suggestions section",
    changedF1("### Suggestions", "### 🟡 Suggestions\n- 🟡 Extract helper.\n\n### Suggestions"),
    '"### Suggestions" cannot appear with "### 🟡 Suggestions"',
  ],
  [
    "a second review summary",
    changedF1("### Nits", "## PR Review Summary\n**🛑 Changes Requested**\n\n### Nits"),
    '"## PR Review Summary" must appear only once',
  ],
  [
    "headings and a row with up to three leading spaces",
    changedF1(F1_MUST_FIX, `   ${F1_MUST_FIX}`).replace(F1_ROW, `  ${F1_ROW}`),
    null,
  ],
  [
    "a longer fence quoting the whole form, with a shorter fence inside it",
    changedF1(
      "### Nits",
      `\`\`\`\`md\n## PR Review Summary\n\`\`\`\n### 🛑 Must Fix Items\n- ${BAD_ROW}\n\`\`\`\n🤖 Reviewed by <tool> — <model>\n\`\`\`\`\n\n### Nits`,
    ),
    null,
  ],
  [
    "a heading inside a fenced code block is not read as form",
    "## PR Review Summary\n**✅ Approved**\n\n### Must Fix Items\n✅ None\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n### Suggestions\n✅ None\n\n```md\n### 🛑 Must Fix Items\n- Missing icon.\n```\n\n### Nits\n✅ None\n\n🤖 Reviewed by agy — Gemini Neon",
    null,
  ],
];

const NEON_REVIEWER = "🤖 Reviewed by agy — Gemini Neon";
const CLAUDE_REVIEWER = "🤖 Reviewed by Claude Code — Claude Opus";

for (const [name, body, refusal] of REVIEW_FORM_CASES) {
  Deno.test(`post-pr-review form ${name}: ${refusal ? "REFUSED before gh" : "posts"}`, async () => {
    // The literal row, through the same guards post-pr-review runs.
    const guard = runFormGuards(body, {
      requireReviewHeader: true,
      requireReviewerLine: true,
      reviewForm: "review",
    });
    assertEquals(guard.ok, refusal === null, guard.error);
    if (refusal) assertStringIncludes(guard.error ?? "", refusal);

    // The same row through the command. An agy signature needs a recorded agy
    // conversation to sign, so this run signs as Claude Code instead.
    const signed = body.replace(NEON_REVIEWER, CLAUDE_REVIEWER);
    const calls: string[][] = [];
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    let code: number;
    try {
      code = await run(
        ARGS,
        fakeDeps({
          readFileText: () => Promise.resolve(signed),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
              stderr: "",
            });
          },
        }),
      );
    } finally {
      console.error = originalError;
    }
    if (refusal) {
      assertEquals(code, 1);
      assertEquals(calls, []);
      assertStringIncludes(errors.join("\n"), refusal);
    } else {
      assertEquals(code, 0, errors.join("\n"));
      assert(calls.some((cmd) => cmd[1] === "pr" && cmd[2] === "review"));
    }
  });
}

Deno.test("post-pr-review: an unreadable body file is REFUSED with a clear message before gh", async () => {
  const calls: string[][] = [];
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args.join(" "));
  let code: number;
  try {
    code = await run(
      ARGS,
      fakeDeps({
        readFileText: () => Promise.reject(new Deno.errors.NotFound("No such file")),
        runCmd: (cmd) => {
          calls.push(cmd);
          return Promise.resolve({ code: 0, stdout: "{}", stderr: "" });
        },
      }),
    );
  } finally {
    console.error = originalError;
  }
  assertEquals(code, 1);
  assertEquals(calls, []);
  assertStringIncludes(errors.join("\n"), "cannot read body file /tmp/example-review.md");
});

Deno.test("post-pr-review: rejects inline HTML comment inside reviewer marker under Codex Luna signing", () =>
  withSigningFixture(async (signing) => {
    const controlBody = F1_BODY.replace(NEON_REVIEWER, CLAUDE_REVIEWER);
    const controlCalls: string[][] = [];
    assertEquals(
      await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(controlBody),
          runCmd: (cmd) => {
            controlCalls.push(cmd);
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
              stderr: "",
            });
          },
        }),
      ),
      0,
    );
    const controlPost = controlCalls.find((cmd) => cmd[1] === "pr" && cmd[2] === "review");
    assert(controlPost);
    const controlPostedBody = controlPost[controlPost.indexOf("--body") + 1];
    assertStringIncludes(controlPostedBody, LUNA_SIGNATURE);
    assertEquals(
      selectCurrentReviewFindings({
        reviews: [{ body: controlPostedBody, submittedAt: "2026-12-22T17:04:49Z" }],
        comments: [],
      }).length,
      1,
    );

    const refusedMarkers = [
      "🤖 Reviewed <!--note-->by Claude Code — Claude Opus",
      "  🤖 Reviewed by Claude Code — Claude Opus",
    ];
    for (const marker of refusedMarkers) {
      const calls: string[][] = [];
      const errors: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => errors.push(args.join(" "));
      let code: number;
      try {
        code = await run(
          ARGS,
          fakeDeps({
            signing,
            readFileText: () => Promise.resolve(F1_BODY.replace(NEON_REVIEWER, marker)),
            runCmd: (cmd) => {
              calls.push(cmd);
              return Promise.resolve({
                code: 0,
                stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
                stderr: "",
              });
            },
          }),
        );
      } finally {
        console.error = originalError;
      }
      assertEquals(code, 1, `expected refusal for ${JSON.stringify(marker)}`);
      assertEquals(calls, [], `expected no gh call for ${JSON.stringify(marker)}`);
      assertStringIncludes(
        errors.join("\n"),
        'missing the "🤖 Reviewed by <tool> — <model>" line',
      );
    }

    const commentedAuthorMarkers = [
      "🤖 Reviewed by Claude Code<!--note--> — Claude Opus",
      "🤖 Reviewed by Claude Code — <!--note-->Claude Opus",
      "🤖 Reviewed by Claude Code — Claude Opus <!--note-->",
    ];
    for (const marker of commentedAuthorMarkers) {
      // Unrewritten inline comments on the final line are refused by the guard.
      assertEquals(
        runFormGuards(F1_BODY.replace(NEON_REVIEWER, marker), {
          requireReviewHeader: true,
          requireReviewerLine: true,
          reviewForm: "review",
        }).ok,
        false,
        `expected guard refusal for ${JSON.stringify(marker)}`,
      );
      // Under Codex signing, the signer recognizes the raw marker and replaces it with Luna.
      const calls: string[][] = [];
      const code = await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(F1_BODY.replace(NEON_REVIEWER, marker)),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
              stderr: "",
            });
          },
        }),
      );
      assertEquals(code, 0, `expected Codex rewrite for ${JSON.stringify(marker)}`);
      const post = calls.find((cmd) => cmd[1] === "pr" && cmd[2] === "review");
      assert(post);
      const postedBody = post[post.indexOf("--body") + 1];
      assertStringIncludes(postedBody, LUNA_SIGNATURE);
      assert(!postedBody.includes("<!--note-->"));
    }
  }));

Deno.test("post-pr-review: refuses non-canonical summary headings so accepted bodies match review readers", async () => {
  const badHeadings = [
    "## PR  Review Summary",
    "## PR\tReview Summary",
    "  ## PR Review Summary",
    "## PR Review Summary ##",
    "## PR <!--note-->Review Summary",
  ];
  for (const heading of badHeadings) {
    const body = F1_BODY.replace(REVIEW_SUMMARY_HEADER, heading).replace(
      NEON_REVIEWER,
      CLAUDE_REVIEWER,
    );
    const calls: string[][] = [];
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(" "));
    let code: number;
    try {
      code = await run(
        ARGS,
        fakeDeps({
          readFileText: () => Promise.resolve(body),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({
              code: 0,
              stdout: JSON.stringify({ last_review_sha: null, head_sha: "abc" }),
              stderr: "",
            });
          },
        }),
      );
    } finally {
      console.error = originalError;
    }
    assertEquals(code, 1, `expected refusal for ${JSON.stringify(heading)}`);
    assertEquals(calls, [], `expected no gh call for ${JSON.stringify(heading)}`);
    assertStringIncludes(errors.join("\n"), 'must be written exactly as "## PR Review Summary"');
  }
});

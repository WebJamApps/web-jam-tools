// post_pr_review.test.ts — web-jam-tools#685

import { assertEquals } from "@std/assert";
import { type Deps, run } from "../scripts/post-pr-review.ts";
import { variedFakeBody } from "./support/varied_fake_value.ts";
import { REVIEW_SUMMARY_HEADER } from "../scripts/gh-write/guard.ts";
import { LUNA_SIGNATURE, withSigningFixture } from "./support/codex_signing_fixture.ts";
import {
  AGY_IDENTITIES,
  AGY_NEGATIVE_CONTROLS,
  NEON_XHIGH,
  withAgySigningFixture,
} from "./support/agy_signing_fixture.ts";

for (const identity of AGY_IDENTITIES) {
  Deno.test(`agy closing review signs as ${identity.conversationId}, preserving earlier quoted signatures`, () =>
    withAgySigningFixture(async (signing) => {
      const body =
        `${REVIEW_SUMMARY_HEADER}\r\nEarlier:\r\n🤖 Reviewed by agy — Gemini Flash\r\nNotes\r\n🤖 Reviewed by agy — Gemini Flash\r\n`;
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

function fakeDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    signing: { env: () => undefined },
    readFileText: () =>
      Promise.resolve(`${REVIEW_SUMMARY_HEADER}\n**Approved**\n\n${REVIEWER_LINE}\n`),
    runCmd: () => Promise.resolve({ code: 0, stdout: "{}", stderr: "" }),
    sleep: () => Promise.resolve(),
    ...overrides,
  };
}

const ARGS = [
  "--repo",
  "WebJamApps/JaMmusic",
  "--pr",
  "1324",
  "--body-file",
  "/tmp/example-review.md",
];

Deno.test("signing review u: only the closing reviewer line becomes Luna before posting", () =>
  withSigningFixture(async (signing) => {
    const body =
      `${REVIEW_SUMMARY_HEADER}\r\n**Approved**\r\n🤖 Reviewed by Claude Code — Opus\r\nNotes\r\n\r\n🤖 Reviewed by Codex — GPT-6.2 Sol\r\n\r\n`;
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
        readFileText: () =>
          Promise.resolve(
            `${REVIEW_SUMMARY_HEADER}\n**Approved**\n\n🤖 Reviewed by Codex — GPT-6.2 Sol\n`,
          ),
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
        Promise.resolve(`${REVIEW_SUMMARY_HEADER}\nleaked: ${fake}\n\n${REVIEWER_LINE}\n`),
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
      readFileText: () => Promise.resolve(`${REVIEW_SUMMARY_HEADER}\n**Approved**\n`),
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
        readFileText: () => Promise.resolve(`${REVIEW_SUMMARY_HEADER}\n**Approved**\n\n${line}\n`),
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

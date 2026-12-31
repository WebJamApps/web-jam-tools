// post_pr_comment.test.ts — web-jam-tools#685

import {
  assert,
  assertEquals,
  assertMatch,
  assertNotMatch,
  assertStringIncludes,
} from "@std/assert";
import { type Deps, run } from "../scripts/post-pr-comment.ts";
import {
  carriesReviewHeading,
  REVIEW_SUMMARY_HEADER,
  runFormGuards,
} from "../scripts/gh-write/guard.ts";
import { selectCurrentReviewFindings } from "../src/fix-pr/review_findings.ts";
import { variedFakeBody } from "./support/varied_fake_value.ts";
import { withClaudeSigningFixture } from "./support/claude_signing_fixture.ts";
import { LUNA_SIGNATURE, withSigningFixture } from "./support/codex_signing_fixture.ts";
import {
  AGY_IDENTITIES,
  AGY_NEGATIVE_CONTROLS,
  CLEAN_DIAGNOSTIC_LOG_ROW,
  NEON_XHIGH,
  withAgySigningFixture,
} from "./support/agy_signing_fixture.ts";

for (const identity of AGY_IDENTITIES) {
  Deno.test(`agy comment signs Work, Fixed and Reviewed lines as ${identity.conversationId}`, () =>
    withAgySigningFixture(async (signing) => {
      const body =
        "Notes\r\n🤖 Work by agy — Gemini Flash\r\n🤖 Fixed by agy — Gemini Flash\r\n🤖 Reviewed by agy — Gemini Flash\r\n";
      const calls: string[][] = [];
      assertEquals(
        await run(
          ARGS,
          fakeDeps({
            signing,
            readFileText: () => Promise.resolve(body),
            runCmd: (cmd) => {
              calls.push(cmd);
              return Promise.resolve({ code: 0, stdout: "", stderr: "" });
            },
          }),
        ),
        0,
      );
      const post = calls.find((cmd) => cmd[0] === "gh")!;
      const expected = body.replaceAll("agy — Gemini Flash", identity.author);
      if (expected === body) {
        assertEquals(post.slice(-2), ["--body-file", "/tmp/example-comment.md"]);
      } else assertEquals(post[post.indexOf("--body") + 1], expected);
    }, identity));
}

Deno.test("agy comment signs identically with a damaged diagnostic log and refuses damaged own identity", () =>
  withAgySigningFixture(async (signing, env, identityPath) => {
    const body = "Notes\n🤖 Fixed by agy — Gemini Flash\n";
    const postWith = async () => {
      const calls: string[][] = [];
      const code = await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(body),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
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

Deno.test("agy comment missing evidence refuses before GitHub or roster subprocess calls", () =>
  withAgySigningFixture(async (signing, _env, recordPath) => {
    await Deno.remove(recordPath);
    const calls: string[][] = [];
    assertEquals(
      await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve("Notes\n🤖 Fixed by agy — Gemini Flash"),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        }),
      ),
      1,
    );
    assertEquals(calls, []);
  }));

Deno.test("Codex repost preserves the helper signature already checked by the push path", () =>
  withSigningFixture(async (signing) => {
    const body = "Fixed formatting.\n🤖 Fixed by Codex — GPT-6.2 Sol\n";
    const calls: string[][] = [];
    assertEquals(
      await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(body),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        }),
      ),
      0,
    );
    assertEquals(calls[0].slice(-2), ["--body-file", "/tmp/example-comment.md"]);
  }));

function fakeDeps(overrides: Partial<Deps> = {}): Deps {
  return {
    signing: { env: () => undefined },
    readFileText: () => Promise.resolve("thanks, looks good"),
    runCmd: () => Promise.resolve({ code: 0, stdout: "", stderr: "" }),
    sleep: () => Promise.resolve(),
    ...overrides,
  };
}

/**
 * A minimal Step 4 CircleCI follow-up in the colored-icon form
 * (web-jam-tools#2153), without its closing reviewer line.
 */
const FOLLOW_UP =
  `${REVIEW_SUMMARY_HEADER}\n**✅ Approved**\n\n### 🟡 Suggestions\n- 🟡 CircleCI "Version bump check (PR branches only)" is failing.\n`;

const ARGS = [
  "--repo",
  "WebJamApps/JaMmusic",
  "--pr",
  "1324",
  "--body-file",
  "/tmp/example-comment.md",
];

for (
  const [name, body, expected] of [
    [
      "o: work footer",
      "Notes\r\n\r\n🤖 Work by Codex — GPT-6.2 Sol\r\n",
      `Notes\r\n\r\n🤖 Work by ${LUNA_SIGNATURE}\r\n`,
    ],
    [
      "p: off-roster name",
      "Notes\n\n🤖 Work by Codex — GPT-6\n",
      `Notes\n\n🤖 Work by ${LUNA_SIGNATURE}\n`,
    ],
    [
      "q: two work footers",
      "🤖 Work by Codex — GPT-6.2 Sol\nDetails\n  🤖 Work by Codex — GPT-6\n",
      `🤖 Work by ${LUNA_SIGNATURE}\nDetails\n  🤖 Work by ${LUNA_SIGNATURE}\n`,
    ],
    [
      "r: review summary",
      `${FOLLOW_UP}\n🤖 Reviewed by Codex — GPT-6.2 Sol\n`,
      `${FOLLOW_UP}\n🤖 Reviewed by ${LUNA_SIGNATURE}\n`,
    ],
  ] as const
) {
  Deno.test(`signing comment ${name}: rewrites before guards and sends the new body`, () =>
    withSigningFixture(async (signing) => {
      const calls: string[][] = [];
      const code = await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(body),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        }),
      );
      assertEquals(code, 0);
      const post = calls.find((cmd) => cmd[0] === "gh")!;
      assertEquals(post[post.indexOf("--body") + 1], expected);
      assertEquals(post.includes("--body-file"), false);
      for (const probe of calls.filter((cmd) => cmd[1] === "--check-author")) {
        assertEquals(probe[2], LUNA_SIGNATURE);
      }
    }));
}

Deno.test("signing comment s: unsigned text stays byte exact without consulting the session", async () => {
  const body = "Notes\r\nNo signature here.\r\n";
  const calls: string[][] = [];
  assertEquals(
    await run(
      ARGS,
      fakeDeps({
        signing: {
          env: () => {
            throw new Error("must not look up");
          },
          readRoster: () => {
            throw new Error("must not look up");
          },
        },
        readFileText: () => Promise.resolve(body),
        runCmd: (cmd) => {
          calls.push(cmd);
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      }),
    ),
    0,
  );
  assertEquals(calls[0].slice(-2), ["--body-file", "/tmp/example-comment.md"]);
});

Deno.test("signing comment v: unset session preserves signature text and the file transport", async () => {
  const body = "Notes\n\n🤖 Work by Codex — GPT-6.2 Sol\n";
  const calls: string[][] = [];
  assertEquals(
    await run(
      ARGS,
      fakeDeps({
        readFileText: () => Promise.resolve(body),
        signing: {
          env: () => undefined,
          readRoster: () => {
            throw new Error("must not look up");
          },
        },
        runCmd: (cmd) => {
          calls.push(cmd);
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      }),
    ),
    0,
  );
  assertEquals(calls.find((cmd) => cmd[0] === "gh")!.slice(-2), [
    "--body-file",
    "/tmp/example-comment.md",
  ]);
  assertEquals(calls.find((cmd) => cmd[1] === "--check-author")![2], "Codex — GPT-6.2 Sol");
});

Deno.test("signing comment t: missing session prevents posting even with a roster name", () =>
  withSigningFixture(async (signing, _env, sessionPath) => {
    await Deno.remove(sessionPath);
    const calls: string[][] = [];
    assertEquals(
      await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(`Notes\n🤖 Work by ${LUNA_SIGNATURE}`),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        }),
      ),
      1,
    );
    assertEquals(calls, []);
  }));

Deno.test("post-pr-comment: missing required args prints usage and exits 1", async () => {
  const code = await run([], fakeDeps());
  assertEquals(code, 1);
});

Deno.test("post-pr-comment: an empty body file is REFUSED", async () => {
  const code = await run(ARGS, fakeDeps({ readFileText: () => Promise.resolve("   ") }));
  assertEquals(code, 1);
});

Deno.test("post-pr-comment: a body with no review header is still ALLOWED (header check binds the review verb only)", async () => {
  const code = await run(ARGS, fakeDeps());
  assertEquals(code, 0);
});

Deno.test("post-pr-comment: a body carrying a credential-shaped literal is REFUSED", async () => {
  const fake = "AIza" + variedFakeBody(35, 50);
  const code = await run(
    ARGS,
    fakeDeps({ readFileText: () => Promise.resolve(`leaked: ${fake}`) }),
  );
  assertEquals(code, 1);
});

Deno.test("post-pr-comment: --dry-run resolves without posting", async () => {
  let called = false;
  const code = await run(
    [...ARGS, "--dry-run"],
    fakeDeps({
      runCmd: () => {
        called = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(called, false);
});

Deno.test("post-pr-comment: a transient failure is retried and succeeds", async () => {
  let attempts = 0;
  const code = await run(
    ARGS,
    fakeDeps({
      runCmd: () => {
        attempts++;
        if (attempts < 2) return Promise.resolve({ code: 1, stdout: "", stderr: "i/o timeout" });
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(attempts, 2);
});

Deno.test("post-pr-comment: builds gh argv with bare pr id and --repo flag (regression web-jam-tools#781)", async () => {
  let seenCommentArgs: string[] = [];
  const code = await run(
    ARGS,
    fakeDeps({
      runCmd: (cmd) => {
        seenCommentArgs = cmd;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(seenCommentArgs, [
    "gh",
    "pr",
    "comment",
    "1324",
    "--repo",
    "WebJamApps/JaMmusic",
    "--body-file",
    "/tmp/example-comment.md",
  ]);
});

Deno.test("post-pr-comment: a body carrying the review header but no reviewer line is REFUSED", async () => {
  let called = false;
  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () => Promise.resolve(FOLLOW_UP),
      runCmd: () => {
        called = true;
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 1);
  assertEquals(called, false);
});

Deno.test("post-pr-comment: a body carrying the review header and a reviewer line is ALLOWED", async () => {
  const code = await run(
    [...ARGS, "--dry-run"],
    fakeDeps({
      readFileText: () =>
        Promise.resolve(`${FOLLOW_UP}\n🤖 Reviewed by Claude Code — Claude Opus 5.5\n`),
    }),
  );
  assertEquals(code, 0);
});

Deno.test("post-pr-comment: a plain comment (no review header) with no reviewer line is unchanged and ALLOWED", async () => {
  const code = await run(
    ARGS,
    fakeDeps({ readFileText: () => Promise.resolve("Fixed by someone: plain comment") }),
  );
  assertEquals(code, 0);
});

// --- Author roster check tests (web-jam-tools#1200) ---

Deno.test("post-pr-comment: exits 1 and posts nothing for a body whose footer line is 🤖 Work by Codex — GPT-6, naming footer line and listing roster", async () => {
  const origError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };

  let ghCalled = false;
  try {
    const code = await run(
      ARGS,
      fakeDeps({
        readFileText: () => Promise.resolve("All done.\n\n🤖 Work by Codex — GPT-6\n"),
        runCmd: (cmd) => {
          if (cmd.includes("--check-author")) {
            return Promise.resolve({
              code: 1,
              stdout: "",
              stderr:
                "ERROR: --author 'Codex — GPT-6' does not name a model on the roster (web-jam-tools#190).\n       Valid models:\n         - Gemini Flash (High)\n         - Claude Sonnet 5.5\n",
            });
          }
          if (cmd.includes("comment")) {
            ghCalled = true;
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      }),
    );
    assertEquals(code, 1);
    assertEquals(ghCalled, false);
    const errText = errors.join("\n");
    assertMatch(
      errText,
      /refusing to post: footer line '🤖 Work by Codex — GPT-6' names a model not on the author roster/,
    );
    assertMatch(errText, /ERROR: --author 'Codex — GPT-6' does not name a model on the roster/);
    assertMatch(errText, /Valid models:/);
  } finally {
    console.error = origError;
  }
});

Deno.test("post-pr-comment: exits 0 and posts for a body with Sol or Sonnet 5.5 footers", async () => {
  let probeCheckedAuthor = "";
  let ghCommentPosted = false;

  // Test Sol
  const codeSol = await run(
    ARGS,
    fakeDeps({
      readFileText: () => Promise.resolve("Done.\n\n🤖 Work by Codex — GPT-6.2 Sol (high)\n"),
      runCmd: (cmd) => {
        if (cmd.includes("--check-author")) {
          probeCheckedAuthor = cmd[cmd.length - 1];
          return Promise.resolve({ code: 0, stdout: "OK", stderr: "" });
        }
        if (cmd.includes("comment")) {
          ghCommentPosted = true;
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(codeSol, 0);
  assertEquals(probeCheckedAuthor, "Codex — GPT-6.2 Sol (high)");
  assertEquals(ghCommentPosted, true);

  // Test Sonnet 5.5
  probeCheckedAuthor = "";
  ghCommentPosted = false;
  const codeSonnet = await withClaudeSigningFixture(["claude-sonnet-5-5"], (signing) =>
    run(
      ARGS,
      fakeDeps({
        signing,
        readFileText: () => Promise.resolve("Done.\n\n🤖 Work by Claude Code — Sonnet 5.5\n"),
        runCmd: (cmd) => {
          if (cmd.includes("--check-author")) {
            probeCheckedAuthor = cmd[cmd.length - 1];
            return Promise.resolve({ code: 0, stdout: "OK", stderr: "" });
          }
          if (cmd.includes("comment")) {
            ghCommentPosted = true;
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      }),
    ));
  assertEquals(codeSonnet, 0);
  assertEquals(probeCheckedAuthor, "Claude Code — Sonnet 5.5");
  assertEquals(ghCommentPosted, true);
});

Deno.test("post-pr-comment: posts a body whose footer line is 🤖 Work by Codex — GPT-6.3 Astra (high)", async () => {
  let probeCheckedAuthor = "";
  let ghCommentPosted = false;

  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () => Promise.resolve("Done.\n\n🤖 Work by Codex — GPT-6.3 Astra (high)\n"),
      runCmd: (cmd) => {
        if (cmd.includes("--check-author")) {
          probeCheckedAuthor = cmd[cmd.length - 1];
          return Promise.resolve({ code: 0, stdout: "OK", stderr: "" });
        }
        if (cmd.includes("comment")) {
          ghCommentPosted = true;
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(probeCheckedAuthor, "Codex — GPT-6.3 Astra (high)");
  assertEquals(ghCommentPosted, true);
});

Deno.test("post-pr-comment: a body with no footer line is posted and probe is not run", async () => {
  let probeCalled = false;
  let ghCommentPosted = false;

  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () => Promise.resolve("LGTM, no issues.\n"),
      runCmd: (cmd) => {
        if (cmd.includes("--check-author")) {
          probeCalled = true;
        }
        if (cmd.includes("comment")) {
          ghCommentPosted = true;
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(probeCalled, false);
  assertEquals(ghCommentPosted, true);
});

Deno.test("post-pr-comment: a body with two footer lines, one on the roster and one not, is refused", async () => {
  let ghCalled = false;
  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () =>
        Promise.resolve(
          "Initial:\n🤖 Work by Claude Code — Opus\nFollow-up:\n🤖 Work by Codex — GPT-6\n",
        ),
      runCmd: (cmd) => {
        if (cmd.includes("--check-author")) {
          const author = cmd[cmd.length - 1];
          if (author.includes("Opus")) {
            return Promise.resolve({ code: 0, stdout: "OK", stderr: "" });
          }
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr:
              "ERROR: --author 'Codex — GPT-6' does not name a model on the roster (web-jam-tools#190).\n",
          });
        }
        if (cmd.includes("comment")) {
          ghCalled = true;
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 1);
  assertEquals(ghCalled, false);
});

Deno.test("post-pr-comment: when probe cannot be started (runCmd rejects), refuses with exit 1 and 'roster check could not run' message, never calls gh", async () => {
  const origError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };

  let ghCalled = false;
  try {
    const code = await run(
      ARGS,
      fakeDeps({
        readFileText: () => Promise.resolve("All done.\n\n🤖 Work by Claude Code — Opus\n"),
        runCmd: (cmd) => {
          if (cmd.includes("--check-author")) {
            return Promise.reject(new Error("spawn failed: binary not executable"));
          }
          if (cmd.includes("comment")) {
            ghCalled = true;
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      }),
    );
    assertEquals(code, 1);
    assertEquals(ghCalled, false);
    const errText = errors.join("\n");
    assertMatch(errText, /roster check could not run/);
    assertNotMatch(errText, /names a model not on the author roster/);
  } finally {
    console.error = origError;
  }
});

Deno.test("post-pr-comment: when probe exits non-zero without roster message (faked exit code 127), refuses with exit 1 and message different from off-roster message", async () => {
  const origError = console.error;
  const errors: string[] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };

  let ghCalled = false;
  try {
    const code = await run(
      ARGS,
      fakeDeps({
        readFileText: () => Promise.resolve("All done.\n\n🤖 Work by Claude Code — Opus\n"),
        runCmd: (cmd) => {
          if (cmd.includes("--check-author")) {
            return Promise.resolve({
              code: 127,
              stdout: "",
              stderr: "bash: create-draft-pr.sh: command not found",
            });
          }
          if (cmd.includes("comment")) {
            ghCalled = true;
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      }),
    );
    assertEquals(code, 1);
    assertEquals(ghCalled, false);
    const errText = errors.join("\n");
    assertMatch(errText, /roster check could not run/);
    assertNotMatch(errText, /names a model not on the author roster/);
  } finally {
    console.error = origError;
  }
});

Deno.test("post-pr-comment: --dry-run with an off-roster footer exits 1 and prints no dry run line", async () => {
  const origLog = console.log;
  const logs: string[] = [];
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };

  try {
    const code = await run(
      [...ARGS, "--dry-run"],
      fakeDeps({
        readFileText: () => Promise.resolve("All done.\n\n🤖 Work by Codex — GPT-6\n"),
        runCmd: (cmd) => {
          if (cmd.includes("--check-author")) {
            return Promise.resolve({
              code: 1,
              stdout: "",
              stderr:
                "ERROR: --author 'Codex — GPT-6' does not name a model on the roster (web-jam-tools#190).\n",
            });
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      }),
    );
    assertEquals(code, 1);
    const logText = logs.join("\n");
    assertNotMatch(logText, /dry run: would post comment/);
  } finally {
    console.log = origLog;
  }
});

Deno.test("post-pr-comment: quotes footer in inline backticks or > blockquote is posted", async () => {
  let probeCalled = false;
  let ghCalled = false;

  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () =>
        Promise.resolve(
          "Here is a quote:\n> 🤖 Work by Codex — GPT-6\nAnd inline:\n`🤖 Work by Codex — GPT-6`\n",
        ),
      runCmd: (cmd) => {
        if (cmd.includes("--check-author")) {
          probeCalled = true;
        }
        if (cmd.includes("comment")) {
          ghCalled = true;
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 0);
  assertEquals(probeCalled, false);
  assertEquals(ghCalled, true);
});

Deno.test("post-pr-comment: off-roster footer inside fenced code block is refused", async () => {
  let probeCalled = false;
  let ghCalled = false;

  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () =>
        Promise.resolve(
          "Fenced block:\n```sh\n🤖 Work by Codex — GPT-6\n```\n",
        ),
      runCmd: (cmd) => {
        if (cmd.includes("--check-author")) {
          probeCalled = true;
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr:
              "ERROR: --author 'Codex — GPT-6' does not name a model on the roster (web-jam-tools#190).\n",
          });
        }
        if (cmd.includes("comment")) {
          ghCalled = true;
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 1);
  assertEquals(probeCalled, true);
  assertEquals(ghCalled, false);
});

Deno.test("post-pr-comment: bare 🤖 Work by footer line is refused as not on roster", async () => {
  let probeCheckedAuthor: string | null = null;
  let ghCalled = false;

  const code = await run(
    ARGS,
    fakeDeps({
      readFileText: () => Promise.resolve("Almost done:\n\n🤖 Work by\n"),
      runCmd: (cmd) => {
        if (cmd.includes("--check-author")) {
          probeCheckedAuthor = cmd[cmd.length - 1];
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: "ERROR: --author '' does not name a model on the roster (web-jam-tools#190).\n",
          });
        }
        if (cmd.includes("comment")) {
          ghCalled = true;
        }
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
    }),
  );
  assertEquals(code, 1);
  assertEquals(probeCheckedAuthor, "");
  assertEquals(ghCalled, false);
});

// web-jam-tools#1878, "Signing from agy’s model record": each negative control stops the Neon XHigh
// comment before any GitHub call.
for (const control of AGY_NEGATIVE_CONTROLS) {
  Deno.test(`agy Neon XHigh comment refuses with ${control.name} before any GitHub call`, () =>
    withAgySigningFixture(async (signing, env, recordPath) => {
      await control.apply(env, recordPath, signing);
      const calls: string[][] = [];
      assertEquals(
        await run(
          ARGS,
          fakeDeps({
            signing,
            readFileText: () => Promise.resolve("Notes\n🤖 Fixed by agy — Gemini Flash\n"),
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
// web-jam-tools#2153: the post-pr-comment rows of "Review form case list" in
// pr-review-self-posting-design-2026-08-22.md, as literal inputs. A comment
// carrying the review header is checked as a Step 4 follow-up; any other
// comment is posted as before.
const FOLLOW_UP_FORM_CASES: ReadonlyArray<readonly [string, string, string | null]> = [
  [
    "F10",
    "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Failing: Format check.\n\n🤖 Reviewed by agy — Gemini Neon",
    null,
  ],
  [
    "F11",
    '## PR Review Summary\n**✅ Approved**\n\n### 🟡 Suggestions\n- 🟡 CircleCI "Version bump check (PR branches only)" is failing.\n\n🤖 Reviewed by agy — Gemini Neon',
    null,
  ],
  [
    "F12",
    "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Failing: Format check.\n\n### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n🤖 Reviewed by agy — Gemini Neon",
    'a CircleCI follow-up must not carry "### Checklist Verification"',
  ],
  [
    "F13",
    "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Failing: Format check.\n\n### 🔵 Nits\n- 🔵 Stale summary.\n\n🤖 Reviewed by agy — Gemini Neon",
    'a CircleCI follow-up must not carry "### 🔵 Nits"',
  ],
  [
    "F14",
    "## PR Fix Summary\n\nFixed both items.\n\n🤖 Fixed by Claude Code — Claude Opus",
    null,
  ],
  // A comment that only quotes the review heading is not a review.
  ...[
    ["in a fenced example", "```md\n## PR Review Summary\n**Approved**\n```"],
    ["in a longer fence", "````md\n```\n## PR Review Summary\n```\n````"],
    ["in an indented code block", "    ## PR Review Summary"],
    ["in a fence holding a tabbed fence", "```\n\t```\n## PR Review Summary\n```"],
    ["in an HTML comment", "<!--\n## PR Review Summary\n-->"],
    ["in a quotation", "> ## PR Review Summary"],
    ["in a sentence", "The `## PR Review Summary` heading is now checked."],
  ].map(([where, quoted]) =>
    [
      `F14 quoting the review heading ${where}`,
      `## PR Fix Summary\n\nFixed both items.\n\n${quoted}\n\n🤖 Fixed by Claude Code — Claude Opus`,
      null,
    ] as const
  ),
  // Text that only looks like the start of a fence or a comment hides nothing after it.
  ...["\t```", "-     ```", "    <!--", "```\n<!--\n```", "- <!--"].map((before) =>
    [
      `a follow-up with no finding after ${JSON.stringify(before)}`,
      `${before}\n## PR Review Summary\n**✅ Approved**\n\n🤖 Reviewed by agy — Gemini Neon`,
      'missing "### 🟡 Suggestions"',
    ] as const
  ),
  // A real review heading is one however it is spaced or capitalized.
  [
    "a follow-up whose heading has leading spaces and no finding",
    "  ## PR Review Summary\n**✅ Approved**\n\n🤖 Reviewed by agy — Gemini Neon",
    'must be written exactly as "## PR Review Summary"',
  ],
  [
    "a follow-up whose heading is in other letters",
    "## PR review summary\n**✅ Approved**\n\n### 🟡 Suggestions\n- 🟡 Bump.\n\n🤖 Reviewed by agy — Gemini Neon",
    'missing a standalone "## PR Review Summary" heading',
  ],
  [
    "a follow-up with an indented checklist heading",
    "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Failing: Format check.\n\n  ### Checklist Verification\n- **Mergeability**: ✅ Clean.\n\n🤖 Reviewed by agy — Gemini Neon",
    'a CircleCI follow-up must not carry "### Checklist Verification"',
  ],
];

const NEON_REVIEWER = "🤖 Reviewed by agy — Gemini Neon";
const CLAUDE_REVIEWER = "🤖 Reviewed by Claude Code — Claude Opus";

for (const [name, body, refusal] of FOLLOW_UP_FORM_CASES) {
  Deno.test(`post-pr-comment form ${name}: ${refusal ? "REFUSED before gh" : "posts"}`, async () => {
    // The literal row, through the same guards post-pr-comment runs.
    const isReview = carriesReviewHeading(body);
    const guard = runFormGuards(body, {
      requireReviewerLine: isReview,
      ...(isReview ? { reviewForm: "follow-up" as const } : {}),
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
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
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
      assert(calls.some((cmd) => cmd[0] === "gh" && cmd[2] === "comment"));
    }
  });
}

Deno.test("post-pr-comment: an unreadable body file is REFUSED with a clear message before gh", async () => {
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
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      }),
    );
  } finally {
    console.error = originalError;
  }
  assertEquals(code, 1);
  assertEquals(calls, []);
  assertStringIncludes(errors.join("\n"), "cannot read body file /tmp/example-comment.md");
});

const FOLLOW_UP_BLOCKING =
  "## PR Review Summary\n**🛑 Changes Requested**\n\n### 🛑 Must Fix Items\n- 🛑 Failing: Format check.\n\n🤖 Reviewed by Claude Code — Claude Opus";

Deno.test("post-pr-comment: rejects inline HTML comment inside reviewer marker under Codex Luna signing", () =>
  withSigningFixture(async (signing) => {
    const controlCalls: string[][] = [];
    assertEquals(
      await run(
        ARGS,
        fakeDeps({
          signing,
          readFileText: () => Promise.resolve(FOLLOW_UP_BLOCKING),
          runCmd: (cmd) => {
            controlCalls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        }),
      ),
      0,
    );
    const controlPost = controlCalls.find((cmd) => cmd[0] === "gh" && cmd[2] === "comment");
    assert(controlPost);
    const controlPostedBody = controlPost[controlPost.indexOf("--body") + 1];
    assertStringIncludes(controlPostedBody, LUNA_SIGNATURE);
    assertEquals(
      selectCurrentReviewFindings({
        reviews: [],
        comments: [{ body: controlPostedBody, createdAt: "2026-12-22T17:04:49Z" }],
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
            readFileText: () =>
              Promise.resolve(FOLLOW_UP_BLOCKING.replace(CLAUDE_REVIEWER, marker)),
            runCmd: (cmd) => {
              calls.push(cmd);
              return Promise.resolve({ code: 0, stdout: "", stderr: "" });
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
        runFormGuards(FOLLOW_UP_BLOCKING.replace(CLAUDE_REVIEWER, marker), {
          requireReviewerLine: true,
          reviewForm: "follow-up",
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
          readFileText: () => Promise.resolve(FOLLOW_UP_BLOCKING.replace(CLAUDE_REVIEWER, marker)),
          runCmd: (cmd) => {
            calls.push(cmd);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        }),
      );
      assertEquals(code, 0, `expected Codex rewrite for ${JSON.stringify(marker)}`);
      const post = calls.find((cmd) => cmd[0] === "gh" && cmd[2] === "comment");
      assert(post);
      const postedBody = post[post.indexOf("--body") + 1];
      assertStringIncludes(postedBody, LUNA_SIGNATURE);
      assert(!postedBody.includes("<!--note-->"));
    }
  }));

Deno.test("post-pr-comment: refuses non-canonical summary headings so accepted follow-ups match review readers", async () => {
  const badHeadings = [
    "## PR  Review Summary",
    "## PR\tReview Summary",
    "  ## PR Review Summary",
    "## PR Review Summary ##",
    "## PR <!--note-->Review Summary",
  ];
  for (const heading of badHeadings) {
    const body = FOLLOW_UP_BLOCKING.replace(REVIEW_SUMMARY_HEADER, heading);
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
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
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

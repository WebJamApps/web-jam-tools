// ci_failure_report.test.ts — shared CircleCI failure reporter (web-jam-tools#1337, #1910)
//
// Every credential here is made up and built at run time, so no credential-shaped literal sits in
// this file. The reports must carry no part of any of them, nor any signed log link.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  assertSafeReportText,
  buildsHead,
  ciFailureReport,
  type FailedStep,
  type FetchJson,
  formatReport,
  normalizeRepoArg,
  PUBLIC_URL_UNAVAILABLE,
  sanitizeLog,
  sanitizePublicBuildUrl,
  WITHHELD,
  WITHHELD_FETCH_FAILED,
  WITHHELD_FORMAT_UNVERIFIED,
  WITHHELD_NO_OUTPUT,
  WITHHELD_SAFETY_FAILED,
  WITHHELD_SIGNED_URL,
} from "../src/ci-failure-report/report.ts";
import type { DiagnosticBlock } from "../src/ci-failure-report/limits.ts";
import { createDefaultFetcher, isCircleCiApiUrl, main } from "../scripts/ci-failure-report.ts";

const BEGIN = "-----BEGIN " + "RSA PRIV" + "ATE KEY-----";
const END = "-----END " + "RSA PRIV" + "ATE KEY-----";

function randomBase64(bytes: number): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...raw));
}

function randomBase64Url(bytes: number): string {
  return randomBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function randomHex(bytes: number): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A made-up multi-line private key: its markers and six 64-character body lines. */
function fakeKey(): { text: string; body: string[] } {
  const body = Array.from({ length: 6 }, () => randomBase64(48));
  return { text: [BEGIN, ...body, END].join("\n"), body };
}

function fakeGithubToken(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const pick = crypto.getRandomValues(new Uint8Array(36));
  return "gh" + "p_" + Array.from(pick, (b) => chars[b % chars.length]).join("");
}

function fakeJwt(): { jwt: string; part1: string; part2: string; part3: string } {
  const part1 = randomBase64Url(18);
  const part2 = randomBase64Url(18);
  const part3 = randomBase64Url(20);
  return { jwt: `eyJ${part1}.${part2}.${part3}`, part1, part2, part3 };
}

/** No marker and no body line of the key appears anywhere in `text`. */
function assertNoKey(text: string, key: { body: string[] }): void {
  assert(!text.includes("BEGIN "), "a key marker reached the output");
  assert(!text.includes("PRIV" + "ATE KEY"), "a key marker reached the output");
  for (const line of key.body) {
    assert(!text.includes(line), "a key body line reached the output");
    assert(!text.includes(line.slice(0, 16)), "part of a key body line reached the output");
  }
}

function assertNoJwt(
  text: string,
  jwtObj: { jwt: string; part1: string; part2: string; part3: string },
): void {
  assert(!text.includes(jwtObj.jwt), "full JWT reached the output");
  assert(!text.includes(jwtObj.part1), "JWT part 1 reached the output");
  assert(!text.includes(jwtObj.part2), "JWT part 2 reached the output");
  assert(!text.includes(jwtObj.part3), "JWT part 3 reached the output");
}

// --- The report, through a fake CircleCI ---

const REPO = "web-jam-tools";
const BRANCH = "agy/1337-skills-fix-pr-add-the-skill-and-install";
const HEAD = "70fc9e01a97c9deed872a236d44cbeb12bfcd81f";
const BASE = `https://circleci.com/api/v1.1/project/github/WebJamApps/${REPO}`;
const SIGNED = "https://circleci.com/api/private/output/presigned/abc?token=SIGNEDLINKSECRET123";

function fakeCircle(output: string, overrides: Record<string, unknown> = {}): FetchJson {
  const responses: Record<string, unknown> = {
    [`${BASE}/tree/${encodeURIComponent(BRANCH)}?limit=1&shallow=true`]: [
      { build_num: 2824, vcs_revision: HEAD },
    ],
    [`${BASE}/2824`]: {
      build_num: 2824,
      build_url: "https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
      status: "failed",
      steps: [
        { name: "Checkout", actions: [{ failed: null, exit_code: 0, output_url: null }] },
        { name: "Unit tests", actions: [{ failed: true, exit_code: 1, output_url: SIGNED }] },
      ],
    },
    [SIGNED]: [{ message: output, time: "t", truncated: false, type: "out" }],
    ...overrides,
  };
  return (url) => {
    if (!(url in responses)) return Promise.reject(new Error(`unexpected ${url}`));
    const value = responses[url];
    return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
  };
}

// --- Case list 1 (Cases 1–21; Case 22 lives in test/detect_credential_literal.test.ts) ---

Deno.test("Case 1: signed CircleCI presigned URL in step log text is withheld while failed step, exit code, and safe error stay visible", async () => {
  const tok = fakeJwt();
  const url =
    `https://circleci.com/api/private/output/presigned/d4dd534a-0000-0000-0000-000000000000/0/108?token=${tok.jwt}`;
  const output = `step started\nfetching ${url}\nerror: Test failed\n`;
  const text = formatReport(await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle(output)));
  assertStringIncludes(text, "Failed step: Unit tests (exit 1)");
  assertStringIncludes(text, "step started");
  assertStringIncludes(text, WITHHELD_SIGNED_URL);
  assertStringIncludes(text, "error: Test failed");
  assert(!text.includes("private/output"), "private/output path reached the report");
  assertNoJwt(text, tok);
});

Deno.test("Case 2–6: CircleCI private output URL variants (raw, http, subdomain, no query, fragment) are all withheld", async () => {
  const tok = fakeJwt();
  const variants: Array<[string, string]> = [
    [
      "Case 2 raw",
      `https://circleci.com/api/private/output/raw/d4dd534a/0/108?token=${tok.jwt}`,
    ],
    [
      "Case 3 plain http",
      `http://circleci.com/api/private/output/presigned/abc?token=${tok.jwt}`,
    ],
    [
      "Case 4 subdomain",
      `https://app.circleci.com/api/private/output/presigned/abc?token=${tok.jwt}`,
    ],
    [
      "Case 5 no query string",
      "https://circleci.com/api/private/output/presigned/abc",
    ],
    [
      "Case 6 fragment suffix",
      `https://circleci.com/api/private/output/presigned/x#https://evil.example.com/?token=${tok.jwt}`,
    ],
  ];
  for (const [label, line] of variants) {
    const text = formatReport(
      await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle(`before\n${line}\nafter\n`)),
    );
    assertStringIncludes(text, WITHHELD_SIGNED_URL, label);
    assertStringIncludes(text, "before", label);
    assertStringIncludes(text, "after", label);
    assert(!text.includes("private/output"), `${label}: path leaked`);
    assertNoJwt(text, tok);
  }
});

Deno.test("Case 7: signed CircleCI URL wrapped across two lines withholds both lines", async () => {
  const tok = fakeJwt();
  const output = [
    "before",
    "https://circleci.com/api/private/output/presigned/abc",
    `?token=${tok.jwt}`,
    "after",
  ].join("\n");
  const text = formatReport(await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle(output)));
  assertStringIncludes(text, "before");
  assertStringIncludes(text, WITHHELD_SIGNED_URL);
  assertStringIncludes(text, "after");
  assert(!text.includes("private/output"));
  assertNoJwt(text, tok);
});

Deno.test("Case 8 & 9: webjam-fixture-ok never exempts a signed CircleCI URL or credential in step output", async () => {
  const tok = fakeJwt();
  const ghTok = fakeGithubToken();
  const pragma = "webjam-fixture-ok";
  const output = [
    `https://circleci.com/api/private/output/presigned/abc?token=${tok.jwt} // ${pragma}`,
    `const t = "${ghTok}"; // ${pragma}`,
    "error: Assertion failed",
  ].join("\n");
  const text = formatReport(await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle(output)));
  assertStringIncludes(text, WITHHELD_SIGNED_URL);
  assertStringIncludes(text, WITHHELD);
  assertStringIncludes(text, "error: Assertion failed");
  assert(!text.includes("private/output"));
  assertNoJwt(text, tok);
  assert(!text.includes(ghTok));
});

Deno.test("Case 10–13: cloud presigned URL parameters are withheld unconditionally", async () => {
  const sig = randomHex(32);
  const tok = fakeJwt();
  const fakeAwsKeyId = "AKIA" + randomHex(8).toUpperCase();
  const urls: Array<[string, string]> = [
    [
      "Case 10 X-Amz-Signature",
      `https://circle-production-action-output.s3.amazonaws.com/obj?X-Amz-Signature=${sig}&X-Amz-Credential=${fakeAwsKeyId}`,
    ],
    [
      "Case 11 AWSAccessKeyId + Signature",
      `https://storage.example.net/logs/1?AWSAccessKeyId=${fakeAwsKeyId}&Signature=${sig}`,
    ],
    [
      "Case 12 GoogleAccessId + Signature",
      `https://storage.googleapis.com/bucket/log?GoogleAccessId=svc@proj.iam.gserviceaccount.com&Signature=${sig}`,
    ],
    [
      "Case 13 X-Amz-Security-Token",
      `https://s3.amazonaws.com/bucket/log?X-Amz-Security-Token=${tok.jwt}`,
    ],
  ];
  for (const [label, line] of urls) {
    const text = formatReport(
      await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle(`ok\n${line}\nboom`)),
    );
    assertStringIncludes(text, WITHHELD_SIGNED_URL, label);
    assert(!text.includes(sig), `${label}: signature leaked`);
    assert(!text.includes("X-Amz-Signature"), `${label}: param leaked`);
    assert(!text.includes("AWSAccessKeyId"), `${label}: param leaked`);
    assert(!text.includes("GoogleAccessId"), `${label}: param leaked`);
    assert(!text.includes("X-Amz-Security-Token"), `${label}: param leaked`);
    assertNoJwt(text, tok);
  }
});

Deno.test("Case 14: multi-line PEM, escaped-newline PEM, unclosed PEM, bare base64 run, and GitHub token are withheld", () => {
  const key = fakeKey();
  const run = randomBase64(48);
  const token = fakeGithubToken();

  const outMulti = sanitizeLog(`step started\n${key.text}\nerror: expected 1, got 2\n`);
  assertNoKey(outMulti, key);
  assertStringIncludes(outMulti, WITHHELD);
  assertStringIncludes(outMulti, "error: expected 1, got 2");

  const oneLine = `{"private_key": "${key.text.replaceAll("\n", "\\n")}", "type": "x"}`;
  const outOneLine = sanitizeLog(`loading credentials\n${oneLine}\ndone\n`);
  assertNoKey(outOneLine, key);
  assertStringIncludes(outOneLine, "done");

  const cut = [BEGIN, ...key.body.slice(0, 3)].join("\n");
  const outCut = sanitizeLog(`before\n${cut}`);
  assertNoKey(outCut, key);
  assertStringIncludes(outCut, "before");

  const outRunAndToken = sanitizeLog(`${run}\nusing token ${token}\nok`);
  assert(!outRunAndToken.includes(run));
  assert(!outRunAndToken.includes(token));
  assertEquals(outRunAndToken.split("\n"), [WITHHELD, WITHHELD, "ok"]);
});

Deno.test("Case 15: safe failure lines and public CircleCI build URL pass through intact", async () => {
  const log = [
    "error: Test failed",
    "FAILED | 12 passed | 1 failed (3s)",
    "https://circleci.com/gh/WebJamApps/web-jam-tools/2826",
  ].join("\n");
  assertEquals(sanitizeLog(log), log);

  const text = formatReport(await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle(log)));
  assertStringIncludes(
    text,
    "Build 2824 (failed): https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
  );
  assertStringIncludes(text, "Failed step: Unit tests (exit 1)");
  assertStringIncludes(text, "error: Test failed");
  assertStringIncludes(text, "FAILED | 12 passed | 1 failed (3s)");
  assertStringIncludes(text, "https://circleci.com/gh/WebJamApps/web-jam-tools/2826");
});

Deno.test("Case 16: fetch failure refuses to quote log text and hides the signed URL", async () => {
  const text = formatReport(
    await ciFailureReport(
      REPO,
      BRANCH,
      HEAD,
      fakeCircle("x", { [SIGNED]: new Error(`fetch ${SIGNED} failed`) }),
    ),
  );
  assertStringIncludes(text, "Failed step: Unit tests (exit 1)");
  assertStringIncludes(text, WITHHELD_FETCH_FAILED);
  assert(!text.includes("Last "));
  assert(!text.includes("SIGNEDLINKSECRET123"));
  assert(!text.includes("private/output"));
});

Deno.test("Case 17: malformed JSON payload (non-array or non-string message) refuses to quote log text", async () => {
  for (const badBody of [{ ok: false }, [{ message: 123 }], [null]]) {
    const text = formatReport(
      await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle("x", { [SIGNED]: badBody })),
    );
    assertStringIncludes(text, "Failed step: Unit tests (exit 1)");
    assertStringIncludes(text, WITHHELD_FORMAT_UNVERIFIED);
    assert(!text.includes("Last "));
  }
});

Deno.test("Case 18: sanitizer throw or post-check failure fails closed with safety check notice", async () => {
  const tok = fakeJwt();
  const unsafeLog =
    `line 1\nhttps://circleci.com/api/private/output/presigned/abc?token=${tok.jwt}\n`;

  // 1. Sanitizer throws at step level
  const textThrow = formatReport(
    await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle(unsafeLog), {
      sanitize: () => {
        throw new Error("boom");
      },
    }),
  );
  assertStringIncludes(textThrow, "Failed step: Unit tests (exit 1)");
  assertStringIncludes(textThrow, WITHHELD_SAFETY_FAILED);
  assert(!textThrow.includes("line 1"));
  assert(!textThrow.includes("private/output"));
  assertNoJwt(textThrow, tok);

  // 2. Sanitizer leaks unredacted signed URL -> step-level assertSafeReportText catches it
  const textStepBypass = formatReport(
    await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle(unsafeLog), {
      sanitize: (s) => s,
    }),
  );
  assertStringIncludes(textStepBypass, WITHHELD_SAFETY_FAILED);
  assert(!textStepBypass.includes("line 1"));
  assertNoJwt(textStepBypass, tok);

  // 3. Final report post-check catches an unredacted report passed directly to formatReport
  const textFinalBypass = formatReport(
    {
      kind: "read",
      build: 2824,
      buildUrl: "https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
      status: "failed",
      failed: [{ step: "Unit tests", exitCode: 1, excerpt: [unsafeLog] }],
    },
    { sanitize: (s) => s },
  );
  assertStringIncludes(
    textFinalBypass,
    "Build 2824 (failed): https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
  );
  assertStringIncludes(textFinalBypass, "Failed step: Unit tests (exit 1)");
  assertStringIncludes(textFinalBypass, WITHHELD_SAFETY_FAILED);
  assert(!textFinalBypass.includes("line 1"));
  assertNoJwt(textFinalBypass, tok);
});

Deno.test("Case 19: build lookup error containing a signed URL emits fixed label only", async () => {
  const tok = fakeJwt();
  const signedErrUrl = `https://circleci.com/api/private/output/presigned/abc?token=${tok.jwt}`;
  const text = formatReport(
    await ciFailureReport(
      REPO,
      BRANCH,
      HEAD,
      fakeCircle("x", {
        [`${BASE}/tree/${encodeURIComponent(BRANCH)}?limit=1&shallow=true`]: new Error(
          `request to ${signedErrUrl} failed`,
        ),
      }),
    ),
  );
  assertEquals(
    text,
    "CI unknown: the build lookup failed: network or parse error. Do not treat this as a passing build.",
  );
  assert(!text.includes("private/output"));
  assertNoJwt(text, tok);
});

Deno.test("Case 20: invalid or presigned detail.build_url is omitted with public build URL unavailable notice", async () => {
  const tok = fakeJwt();
  const badUrls = [
    `https://circleci.com/api/private/output/presigned/abc?token=${tok.jwt}`,
    "https://circleci.com/gh/WebJamApps/web-jam-tools/2824?token=secret12345",
  ];
  for (const badUrl of badUrls) {
    const text = formatReport(
      await ciFailureReport(
        REPO,
        BRANCH,
        HEAD,
        fakeCircle("error: failed", {
          [`${BASE}/2824`]: {
            build_num: 2824,
            build_url: badUrl,
            status: "failed",
            steps: [{
              name: "Unit tests",
              actions: [{ failed: true, exit_code: 1, output_url: SIGNED }],
            }],
          },
        }),
      ),
    );
    assertStringIncludes(text, `Build 2824 (failed): ${PUBLIC_URL_UNAVAILABLE}`);
    assert(!text.includes("private/output"));
    assert(!text.includes("token="));
    assertNoJwt(text, tok);
  }
});

Deno.test("Case 21: live CLI fetcher sends Circle-Token only on API endpoints and sets redirect: error on output_url", async () => {
  const calls: Array<{ url: string; headers?: HeadersInit; redirect?: RequestRedirect }> = [];
  const fakeFetch: typeof fetch = (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.toString()
      : input.url;
    calls.push({ url, headers: init?.headers, redirect: init?.redirect });
    if (url.includes("/tree/")) {
      return Promise.resolve(
        new Response(JSON.stringify([{ build_num: 2824, vcs_revision: HEAD }]), { status: 200 }),
      );
    }
    if (url.endsWith("/2824")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            build_num: 2824,
            build_url: "https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
            status: "failed",
            steps: [{
              name: "Unit tests",
              actions: [{ failed: true, exit_code: 1, output_url: SIGNED }],
            }],
          }),
          { status: 200 },
        ),
      );
    }
    if (url === SIGNED) {
      return Promise.resolve(
        new Response(JSON.stringify([{ message: "error: Test failed\n" }]), { status: 200 }),
      );
    }
    return Promise.resolve(new Response("not found", { status: 404 }));
  };

  assertEquals(isCircleCiApiUrl(`${BASE}/2824`), true);
  assertEquals(isCircleCiApiUrl(SIGNED), false);

  const fetcher = createDefaultFetcher("fake-circle-token-val", fakeFetch);
  const report = await ciFailureReport(REPO, BRANCH, HEAD, fetcher);
  assertEquals(report.kind, "read");
  assertEquals(calls.length, 3);

  for (const apiCall of calls.slice(0, 2)) {
    const hdrs = apiCall.headers as Record<string, string> | undefined;
    assertEquals(hdrs?.["Circle-Token"], "fake-circle-token-val");
  }
  const outputCall = calls[2];
  assertEquals(outputCall.url, SIGNED);
  assertEquals(outputCall.headers, undefined);
  assertEquals(outputCall.redirect, "error");
});

// --- Additional existing & CLI checks ---

Deno.test("the CLI prints the same sanitized report", async () => {
  const key = fakeKey();
  const printed: string[] = [];
  const log = console.log;
  console.log = (...parts: unknown[]) => printed.push(parts.join(" "));
  try {
    const code = await main(
      ["--repo", REPO, "--branch", BRANCH, "--head", HEAD],
      fakeCircle(`${key.text}\nboom\n`),
    );
    assertEquals(code, 0);
  } finally {
    console.log = log;
  }
  const text = printed.join("\n");
  assertStringIncludes(text, "Failed step: Unit tests (exit 1)");
  assertNoKey(text, key);
});

Deno.test("a build for another commit, no build, or a failed lookup is CI unknown, never passing", async () => {
  const cases: Array<[string, FetchJson]> = [
    [
      "another commit",
      fakeCircle("x", {
        [`${BASE}/tree/${encodeURIComponent(BRANCH)}?limit=1&shallow=true`]: [
          { build_num: 2823, vcs_revision: "c99c1fd2ecd57876a7c4460f6b3eeb7f87506eba" },
        ],
      }),
    ],
    [
      "no build",
      fakeCircle("x", {
        [`${BASE}/tree/${encodeURIComponent(BRANCH)}?limit=1&shallow=true`]: [],
      }),
    ],
    [
      "lookup failed",
      fakeCircle("x", {
        [`${BASE}/tree/${encodeURIComponent(BRANCH)}?limit=1&shallow=true`]: new Error("HTTP 500"),
      }),
    ],
    ["build unreadable", fakeCircle("x", { [`${BASE}/2824`]: new Error("HTTP 404") })],
  ];
  for (const [name, fetchJson] of cases) {
    const report = await ciFailureReport(REPO, BRANCH, HEAD, fetchJson);
    assertEquals(report.kind, "unknown", name);
    assertStringIncludes(formatReport(report), "Do not treat this as a passing build", name);
  }
});

Deno.test("an abbreviated head commit, as git log --oneline prints it, finds its build", async () => {
  for (const head of [HEAD.slice(0, 8), HEAD.slice(0, 7), HEAD.slice(0, 12).toUpperCase()]) {
    const report = await ciFailureReport(REPO, BRANCH, head, fakeCircle("x"));
    assert(report.kind !== "unknown", `${head}: ${formatReport(report)}`);
  }
  const other = await ciFailureReport(REPO, BRANCH, "c99c1fd2", fakeCircle("x"));
  assertEquals(other.kind, "unknown");
  assertStringIncludes(formatReport(other), "not the head commit c99c1fd2");
});

Deno.test("buildsHead matches a full id or a prefix of seven or more hex digits, and nothing else", () => {
  assert(buildsHead(HEAD, HEAD));
  assert(buildsHead(HEAD, HEAD.slice(0, 7)));
  assert(buildsHead(HEAD.toUpperCase(), HEAD.slice(0, 10)));
  assert(!buildsHead(HEAD, HEAD.slice(0, 6)), "six digits is too short to name a commit");
  assert(!buildsHead(HEAD, ""));
  assert(!buildsHead(HEAD, `${HEAD}0`), "longer than a full id");
  assert(!buildsHead(HEAD, "70fc9e0z"), "not hexadecimal");
  assert(!buildsHead(HEAD, HEAD.slice(1, 9)), "must be a prefix");
  assert(!buildsHead(undefined, HEAD.slice(0, 8)));
  assert(!buildsHead(HEAD.slice(0, 8), HEAD.slice(0, 8)), "the build's own id must be full");
});

Deno.test("a missing output_url records no output without failing", async () => {
  const fetchJson = fakeCircle("x", {
    [`${BASE}/2824`]: {
      build_num: 2824,
      build_url: "https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
      status: "failed",
      steps: [{ name: "Unit tests", actions: [{ failed: true, exit_code: 1, output_url: null }] }],
    },
  });
  const text = formatReport(await ciFailureReport(REPO, BRANCH, HEAD, fetchJson));
  assertStringIncludes(text, "Failed step: Unit tests (exit 1)");
  assertStringIncludes(text, WITHHELD_NO_OUTPUT);
});

Deno.test("a build with no failed step says so", async () => {
  const fetchJson = fakeCircle("x", {
    [`${BASE}/2824`]: {
      build_num: 2824,
      build_url: "https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
      status: "success",
      steps: [{ name: "Unit tests", actions: [{ failed: null, exit_code: 0 }] }],
    },
  });
  const text = formatReport(await ciFailureReport(REPO, BRANCH, HEAD, fetchJson));
  assertStringIncludes(text, "Build 2824 (success)");
  assertStringIncludes(text, "No step failed.");
});

Deno.test("a build still running with no failed step is not reported as passing", async () => {
  const fetchJson = fakeCircle("x", {
    [`${BASE}/2824`]: {
      build_num: 2824,
      build_url: "https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
      status: "running",
      steps: [{ name: "Unit tests", actions: [{ failed: null, exit_code: null }] }],
    },
  });
  const text = formatReport(await ciFailureReport(REPO, BRANCH, HEAD, fetchJson));
  assertStringIncludes(text, "the build is running: do not treat it as passing");
  assert(!text.includes("No step failed."));
});

Deno.test("assertSafeReportText throws on any unredacted signed URL or credential", () => {
  const tok = fakeJwt();
  const ghTok = fakeGithubToken();
  const key = fakeKey();
  const run = randomBase64(48);
  const badInputs = [
    `https://circleci.com/api/private/output/presigned/x?token=${tok.jwt}`,
    `https://s3.amazonaws.com/bucket?X-Amz-Signature=${randomHex(16)}`,
    key.text,
    `const t = "${ghTok}"; // webjam-fixture-ok`,
    run,
  ];
  for (const input of badInputs) {
    let threw = false;
    try {
      assertSafeReportText(input);
    } catch {
      threw = true;
    }
    assert(threw, `expected assertSafeReportText to reject: ${input.slice(0, 32)}`);
  }
});

Deno.test("sanitizePublicBuildUrl accepts app.circleci.com pipeline URLs and rejects userinfo or foreign hosts", () => {
  const pipelineUrl =
    "https://app.circleci.com/pipelines/gh/WebJamApps/web-jam-tools/100/workflows/abc";
  assertEquals(sanitizePublicBuildUrl(pipelineUrl), pipelineUrl);
  assertEquals(sanitizePublicBuildUrl(""), null);
  assertEquals(
    sanitizePublicBuildUrl("https://user:pass@circleci.com/gh/WebJamApps/web-jam-tools/1"),
    null,
  );
  assertEquals(sanitizePublicBuildUrl("https://circleci.com/gh/OtherOrg/repo/1"), null);
});

Deno.test("whitespace-only step output reports no output, and unknown report fails closed if verifySafe rejects", async () => {
  const text = formatReport(
    await ciFailureReport(REPO, BRANCH, HEAD, fakeCircle("   \n  \n")),
  );
  assertStringIncludes(text, WITHHELD_NO_OUTPUT);

  const fallback = formatReport(
    { kind: "unknown", reason: "the build lookup failed: HTTP 500" },
    {
      verifySafe: () => {
        throw new Error("blocked");
      },
    },
  );
  assertEquals(
    fallback,
    "CI unknown: build lookup could not be verified. Do not treat this as a passing build.",
  );
});

// --- Case list 3: ci-failure-report --repo argument validation ---

Deno.test("Case list 3 rows 1–4: normalizeRepoArg, ciFailureReport, and CLI accept bare and WebJamApps-qualified repo names", async () => {
  const accepted: Array<{ label: string; input: string; expected: string }> = [
    { label: "Row 1 bare", input: "web-jam-tools", expected: "web-jam-tools" },
    { label: "Row 2 qualified", input: "WebJamApps/web-jam-tools", expected: "web-jam-tools" },
    { label: "Row 3 case-insensitive owner", input: "webjamapps/JaMmusic", expected: "JaMmusic" },
    { label: "Row 4 punctuation", input: "repo.name_1-test", expected: "repo.name_1-test" },
  ];

  for (const row of accepted) {
    assertEquals(normalizeRepoArg(row.input), row.expected, row.label);

    const requestedUrls: string[] = [];
    const expectedBase = `https://circleci.com/api/v1.1/project/github/WebJamApps/${row.expected}`;
    const fake: FetchJson = (url) => {
      requestedUrls.push(url);
      if (url === `${expectedBase}/tree/${encodeURIComponent(BRANCH)}?limit=1&shallow=true`) {
        return Promise.resolve([{ build_num: 10, vcs_revision: HEAD }]);
      }
      if (url === `${expectedBase}/10`) {
        return Promise.resolve({
          build_num: 10,
          build_url: `https://circleci.com/gh/WebJamApps/${row.expected}/10`,
          status: "success",
          steps: [],
        });
      }
      return Promise.reject(new Error(`unexpected URL ${url}`));
    };

    const report = await ciFailureReport(row.input, BRANCH, HEAD, fake);
    assertEquals(report.kind, "read", row.label);
    assertEquals(
      requestedUrls[0],
      `${expectedBase}/tree/${encodeURIComponent(BRANCH)}?limit=1&shallow=true`,
      row.label,
    );

    const printed: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...parts: unknown[]) => printed.push(parts.join(" "));
    console.error = (...parts: unknown[]) => errors.push(parts.join(" "));
    try {
      const code = await main(["--repo", row.input, "--branch", BRANCH, "--head", HEAD], fake);
      assertEquals(code, 0, row.label);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    assertEquals(errors, [], row.label);
    assertStringIncludes(printed.join("\n"), `Build 10 (success)`, row.label);
  }
});

Deno.test("Case list 3 rows 5–12: invalid --repo values refuse before any fetchJson call across normalizeRepoArg, ciFailureReport, and CLI", async () => {
  const rejected: Array<{ label: string; args: string[]; raw: string }> = [
    {
      label: "Row 5 other org",
      args: ["--repo", "OtherOrg/web-jam-tools"],
      raw: "OtherOrg/web-jam-tools",
    },
    {
      label: "Row 6 URL",
      args: ["--repo", "https://github.com/WebJamApps/web-jam-tools"],
      raw: "https://github.com/WebJamApps/web-jam-tools",
    },
    {
      label: "Row 7 extra path segment",
      args: ["--repo", "WebJamApps/web-jam-tools/extra"],
      raw: "WebJamApps/web-jam-tools/extra",
    },
    {
      label: "Row 8 trailing slash after owner",
      args: ["--repo", "WebJamApps/"],
      raw: "WebJamApps/",
    },
    { label: "Row 9 leading slash", args: ["--repo", "/web-jam-tools"], raw: "/web-jam-tools" },
    { label: "Row 9 trailing slash", args: ["--repo", "web-jam-tools/"], raw: "web-jam-tools/" },
    { label: "Row 10 single dot", args: ["--repo", "."], raw: "." },
    { label: "Row 10 double dot", args: ["--repo", ".."], raw: ".." },
    { label: "Row 10 owner double dot", args: ["--repo", "WebJamApps/.."], raw: "WebJamApps/.." },
    { label: "Row 10 owner single dot", args: ["--repo", "WebJamApps/."], raw: "WebJamApps/." },
    { label: "Row 11 query", args: ["--repo", "web-jam-tools?foo=1"], raw: "web-jam-tools?foo=1" },
    { label: "Row 11 fragment", args: ["--repo", "web-jam-tools#frag"], raw: "web-jam-tools#frag" },
    { label: "Row 11 spaces", args: ["--repo", "web jam tools"], raw: "web jam tools" },
    { label: "Row 11 percent", args: ["--repo", "web-jam-tools%20"], raw: "web-jam-tools%20" },
    { label: "Row 12 empty via --repo=", args: ["--repo="], raw: "" },
    { label: "Row 12 empty via --repo ''", args: ["--repo", ""], raw: "" },
    { label: "Row 12 whitespace only", args: ["--repo", "   "], raw: "   " },
  ];

  for (const row of rejected) {
    let fetchCalls = 0;
    const failIfCalled: FetchJson = () => {
      fetchCalls++;
      return Promise.reject(new Error("fetchJson must not be called"));
    };

    let syncErr: unknown;
    try {
      normalizeRepoArg(row.raw);
    } catch (err) {
      syncErr = err;
    }
    assert(syncErr instanceof RangeError, `${row.label}: expected RangeError`);
    assertStringIncludes(syncErr.message, "<Repo>", row.label);
    assertStringIncludes(syncErr.message, "WebJamApps/<Repo>", row.label);

    const reportErr = await assertRejects(
      () => ciFailureReport(row.raw, BRANCH, HEAD, failIfCalled),
      RangeError,
      undefined,
      row.label,
    );
    assertStringIncludes(reportErr.message, "<Repo>", row.label);
    assertStringIncludes(reportErr.message, "WebJamApps/<Repo>", row.label);
    assertEquals(fetchCalls, 0, `${row.label}: ciFailureReport called fetchJson`);

    const printed: string[] = [];
    const errors: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...parts: unknown[]) => printed.push(parts.join(" "));
    console.error = (...parts: unknown[]) => errors.push(parts.join(" "));
    try {
      const code = await main([...row.args, "--branch", BRANCH, "--head", HEAD], failIfCalled);
      assertEquals(code, 1, row.label);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    assertEquals(fetchCalls, 0, `${row.label}: CLI main called fetchJson`);
    assertEquals(printed, [], row.label);
    const stderr = errors.join("\n");
    assertStringIncludes(stderr, "<Repo>", row.label);
    assertStringIncludes(stderr, "WebJamApps/<Repo>", row.label);
    assert(!stderr.includes("CI unknown"), `${row.label}: stderr printed CI unknown`);
  }
});

Deno.test("CLI missing --repo prints updated usage naming <Repo|WebJamApps/Repo> and exits 1", async () => {
  let fetchCalls = 0;
  const errors: string[] = [];
  const origErr = console.error;
  console.error = (...parts: unknown[]) => errors.push(parts.join(" "));
  try {
    const code = await main(
      ["--branch", BRANCH, "--head", HEAD],
      () => {
        fetchCalls++;
        return Promise.resolve([]);
      },
    );
    assertEquals(code, 1);
  } finally {
    console.error = origErr;
  }
  assertEquals(fetchCalls, 0);
  assertStringIncludes(errors.join("\n"), "--repo <Repo|WebJamApps/Repo>");
});

// Case list 4. Use the same request script twice, through the library and the CLI.
const buildHeader = "Build 2824 (failed): https://circleci.com/gh/WebJamApps/web-jam-tools/2824";
const actionLabel = (n: number) => `Failed step: Unit tests (exit 1) [action ${n}]`;
function counts(shortened = 0, omitted = 0, skipped = 0, actions = 0) {
  return `Actions omitted: ${actions}, blocks shortened: ${shortened}, blocks omitted: ${omitted}, fallback lines omitted: ${skipped}`;
}

function buildFixture(outputs: unknown[], metadata = {}) {
  return {
    build_url: "https://circleci.com/gh/WebJamApps/web-jam-tools/2824",
    status: "failed",
    steps: [{
      name: "Unit tests",
      actions: outputs.map((_, i) => ({ failed: true, exit_code: 1, output_url: `output-${i}` })),
    }],
    ...metadata,
  };
}

async function checkReport(responses: unknown[], expected: string[]) {
  for (const cli of [false, true]) {
    const requests: string[] = [];
    const fetcher: FetchJson = (url) => {
      const value = responses[requests.length];
      requests.push(url);
      return value instanceof Error ? Promise.reject(value) : Promise.resolve(value);
    };
    const printed: string[] = [];
    if (cli) {
      const log = console.log;
      console.log = (text) => printed.push(text);
      try {
        assertEquals(await main(["--repo", REPO, "--branch", BRANCH, "--head", HEAD], fetcher), 0);
      } finally {
        console.log = log;
      }
    } else {
      printed.push(formatReport(await ciFailureReport(REPO, BRANCH, HEAD, fetcher)));
    }
    assertEquals(printed, [expected.join("\n")]);
    assertEquals(
      requests,
      [
        `${BASE}/tree/${encodeURIComponent(BRANCH)}?limit=1&shallow=true`,
        `${BASE}/2824`,
        ...responses.slice(2).map((_, i) => `output-${i}`),
      ].slice(0, responses.length),
    );
  }
}

const matching = [{ build_num: 2824, vcs_revision: HEAD }];
const single = "Running 1 test using 1 worker";
const many = "Running 184 tests using 18 workers";

Deno.test("setup from existing detail and joined messages, numbered actions and physical lines", async () => {
  const outputs = [
    [{ message: "Running 184 te" }, {
      message: "sts using 18 workers\r\n\x1b[31m2 failed\x1b[0m\rnext\u2028last\n\n",
    }],
    [{ message: `  ${single}  \nRunning 12 tests using 3 workers` }],
  ];
  const detail = buildFixture(outputs, {
    picard: { resource_class: { class: "medium", cpu: 2, ram: 4096, name: "ignored" } },
  });
  await checkReport([matching, detail, ...outputs], [
    buildHeader + " — Machine: medium, 2 vCPUs, 4096 MiB",
    actionLabel(1) + " " + many + " (fallback lines shown: 4)",
    actionLabel(2) + " Running 12 tests using 3 workers (fallback lines shown: 2)",
    "[action 1] " + many,
    "[action 1] 2 failed",
    "[action 1] next",
    "[action 1] last",
    "[action 2]   " + single + "  ",
    "[action 2] Running 12 tests using 3 workers",
    counts(),
  ]);
});

Deno.test("setup accepts individual valid fields and only exact positive worker counts", async () => {
  const invalid = [
    "note: " + single,
    "Running 4 tests using 0 workers",
    "Running 2 tests using 1 worker extra",
    "Running 2 tests using 9007199254740992 workers",
    "Running 0 tests using 1 worker",
  ];
  const outputs = [[{ message: invalid.join("\n") }]];
  for (
    const [picard, suffix] of [
      [null, ""],
      [{}, ""],
      [{ resource_class: { class: "medium\nextra", cpu: "2", ram: -1 } }, ""],
      [{ resource_class: { class: "large", cpu: 4, ram: null } }, " — Machine: large, 4 vCPUs"],
      [{ resource_class: { class: "A", cpu: Infinity, ram: 2048 } }, " — Machine: 2048 MiB"],
      [{ resource_class: { class: "x".repeat(33), cpu: 0.5, ram: 1.2 } }, " — Machine: 0.5 vCPUs"],
    ] as const
  ) {
    await checkReport([matching, buildFixture(outputs, { picard }), ...outputs], [
      buildHeader + suffix,
      actionLabel(1) + " (fallback lines shown: 5)",
      ...invalid.map((s) => "[action 1] " + s),
      counts(),
    ]);
  }
});

Deno.test("fallback keeps the final 30 sanitized lines and never guesses test results", async () => {
  const lines = Array.from({ length: 31 }, (_, i) => "line " + String(i + 1).padStart(2, "0"));
  const outputs = [
    lines.join("\n") + "\n\n",
    "lint: FAIL example\nERRORS in comment\n1) ordinary list\n2 failed",
    "FAIL ./empty.test.js",
    "ERRORS\nFAILURES",
    "1) [chromium] › a.ts:1 › title",
  ];
  const tails = outputs.map((s) => s.trimEnd().split("\n").slice(-30));
  await checkReport([matching, buildFixture(outputs), ...outputs.map((message) => [{ message }])], [
    buildHeader,
    ...tails.map((t, i) => actionLabel(i + 1) + ` (fallback lines shown: ${t.length})`),
    ...tails.flatMap((t, i) => t.map((l) => `[action ${i + 1}] ${l}`)),
    counts(),
  ]);
});

Deno.test("unchanged lookup, success and unfinished output with no action fetches", async () => {
  const unknown = (why: string) => `CI unknown: ${why}. Do not treat this as a passing build.`;
  await checkReport([[]], [unknown("CircleCI lists no build on " + BRANCH)]);
  await checkReport([[{ build_num: 2824, vcs_revision: "e".repeat(40) }]], [
    unknown(
      `the newest build on ${BRANCH} (2824) is for eeeeeeee, not the head commit ${
        HEAD.slice(0, 8)
      }`,
    ),
  ]);
  await checkReport([matching, null], [
    unknown("build 2824 could not be read: network or parse error"),
  ]);
  for (const status of ["success", "fixed", "running"]) {
    await checkReport([
      matching,
      buildFixture([], { status, picard: { resource_class: { cpu: 2 } } }),
    ], [
      buildHeader.replace("failed", status),
      status === "running"
        ? "No step has failed so far, but the build is running: do not treat it as passing."
        : "No step failed.",
    ]);
  }
});

function prepared(n: number, helpers = 13): DiagnosticBlock {
  return {
    line: n - 1,
    result: "failed",
    heading: `test ${n} => ./a.ts:1:6`,
    error: "error: mismatch",
    details: Array(helpers).fill("    at helper.ts:3:2"),
  };
}

function failure(blocks: DiagnosticBlock[]): FailedStep {
  return { step: "Unit tests", exitCode: 1, blocks, excerpt: [] };
}

function readBuild(failed: FailedStep[]) {
  return {
    kind: "read" as const,
    build: 2824,
    status: "failed",
    buildUrl: buildHeader.split(" ").at(-1)!,
    failed,
  };
}

Deno.test("allocation matches the complete 15-line block and 200-line report boundaries", () => {
  for (
    const [actions, perAction, helpers, initial, others, total, summary] of [
      [1, 1, 12, 14, 0, 17, counts()],
      [1, 1, 13, 15, 0, 18, counts()],
      [1, 1, 14, 15, 0, 18, counts(1)],
      [1, 13, 13, 15, 15, 198, counts()],
      [1, 14, 13, 15, 14, 200, counts(13)],
      [2, 7, 13, 14, 14, 200, counts(14)],
      [1, 198, 13, 1, 1, 200, counts(197, 1)],
      [199, 1, 13, 0, 0, 200, counts(0, 199, 0, 1)],
    ] as const
  ) {
    const steps = Array.from(
      { length: actions },
      () => failure(Array.from({ length: perAction }, (_, i) => prepared(i + 1, helpers))),
    );
    const actual = formatReport(readBuild(steps)).split("\n");
    assertEquals(actual.length, total);
    const expected = [buildHeader, ...steps.slice(0, 198).map((_, i) => actionLabel(i + 1))];
    for (let i = 0; i < actions; i++) {
      for (let j = 1; j <= perAction; j++) {
        const size = i === 0 && j === 1 ? initial : others;
        if (!size || j === 198) continue;
        expected.push(`[action ${i + 1}] failed: test ${j} => ./a.ts:1:6`);
        if (size > 1) {
          expected.push("error: mismatch", ...Array(size - 2).fill("    at helper.ts:3:2"));
        }
      }
    }
    assertEquals(actual, [...expected, summary]);
  }
});

Deno.test("different setup pairs follow their blocks across action and priority ordering", async () => {
  const outputs = [[{ message: [many, "flake", "first", single, "second"].join("\n") }], [{
    message: "late",
  }], [{ message: "lint failed" }]];
  const responses: unknown[] = [matching, buildFixture(outputs), ...outputs];
  const report = await ciFailureReport(
    REPO,
    BRANCH,
    HEAD,
    () => Promise.resolve(responses.shift()),
    {
      readBlocks(lines) {
        if (lines[0] === "late") {
          return [{
            line: 0,
            result: "failed",
            heading: "late => ./d.ts:4:1",
            error: "error: later",
          }];
        }
        if (lines[0] !== many) return [];
        return [
          { line: 4, result: "unclassified", heading: "second", error: "Target crashed" },
          { line: 1, result: "flaky", heading: "flake", error: "delayed event" },
          {
            line: 2,
            result: "failed",
            heading: "first",
            error: "Timeout",
            location: "at file:1:1",
            details: Array(13).fill("frame"),
          },
        ];
      },
    },
  );
  assertEquals(formatReport(report).split("\n"), [
    buildHeader,
    actionLabel(1),
    actionLabel(2),
    actionLabel(3) + " (fallback lines shown: 1)",
    "[action 1] failed: first — " + many,
    "Timeout",
    "at file:1:1",
    ...Array(12).fill("frame"),
    "[action 1] unclassified: second — " + single,
    "Target crashed",
    "[action 2] failed: late => ./d.ts:4:1",
    "error: later",
    "[action 3] lint failed",
    "[action 1] flaky: flake — " + many,
    "delayed event",
    counts(1),
  ]);
});

Deno.test("a tight budget reserves locations and final tail lines before flaky details", () => {
  const blocks: DiagnosticBlock[] = [
    { ...prepared(1, 1), location: "at source:1" },
    { ...prepared(2, 1), result: "flaky", location: "at source:2" },
  ];
  const actions = [failure(blocks), { step: "lint", exitCode: null, excerpt: ["a", "b", "c"] }];
  const omitted: FailedStep = {
    step: "empty",
    exitCode: null,
    excerpt: [],
    withheldReason: WITHHELD_NO_OUTPUT,
  };
  // Leave nine slots, including one additional round for failure and tail.
  const report = readBuild([...actions, ...Array(187).fill(omitted)]);
  const lines = formatReport(report).split("\n");
  assertEquals(lines.length, 200);
  assertEquals(lines[2], "Failed step: lint (exit unknown) [action 2] (fallback lines shown: 2)");
  assertEquals(lines.slice(-10), [
    "[action 1] failed: test 1 => ./a.ts:1:6",
    "error: mismatch",
    "at source:1",
    "    at helper.ts:3:2",
    "[action 2] b",
    "[action 2] c",
    "[action 1] flaky: test 2 => ./a.ts:1:6",
    "error: mismatch",
    "at source:2",
    counts(1, 0, 1),
  ]);
});

Deno.test("action refusals discard setup and content but preserve the next action", async () => {
  const good = [{ message: "safe" }];
  for (
    const [bad, notice] of [
      [new Error("failure"), WITHHELD_FETCH_FAILED],
      [[{ message: many }, { message: 42 }], WITHHELD_FORMAT_UNVERIFIED],
      [
        [{ message: many + "\n-----BEGIN broken\n" + "discard\n".repeat(40) }],
        WITHHELD_SAFETY_FAILED,
      ],
    ] as const
  ) {
    await checkReport([matching, buildFixture([bad, good]), bad, good], [
      buildHeader,
      actionLabel(1) + " " + notice,
      actionLabel(2) + " (fallback lines shown: 1)",
      "[action 2] safe",
      counts(),
    ]);
  }
  const outputs = [[{ message: many + "\nunsafe" }], good];
  const responses: unknown[] = [matching, buildFixture(outputs), ...outputs];
  const report = await ciFailureReport(
    REPO,
    BRANCH,
    HEAD,
    () => Promise.resolve(responses.shift()),
    {
      readBlocks(lines) {
        if (lines.includes("unsafe")) throw new Error("reader failed");
        return [];
      },
    },
  );
  assertEquals(formatReport(report).split("\n"), [
    buildHeader,
    actionLabel(1) + " " + WITHHELD_SAFETY_FAILED,
    actionLabel(2) + " (fallback lines shown: 1)",
    "[action 2] safe",
    counts(),
  ]);
});

Deno.test("reject unverifiable blocks before selection and redistribute all their slots", () => {
  const safe = Array.from({ length: 13 }, (_, i) => prepared(i + 1));
  for (const field of ["heading", "error", "location", "details"]) {
    const bad = prepared(1);
    const value = fakeGithubToken();
    const block = { ...bad, [field]: field === "details" ? [...bad.details!, value] : value };
    const report = readBuild([{ ...failure([block]), setup: many }, failure(safe)]);
    const lines = formatReport(report).split("\n");
    assertEquals(lines.length, 199);
    assertEquals(lines[1], actionLabel(1) + " " + WITHHELD_SAFETY_FAILED);
    assertEquals(lines.at(-1), counts());
    assert(!lines.join("\n").includes(value));
  }
});

Deno.test("final refusal clears all logs and counts, then checks the rebuilt report", () => {
  const report = readBuild([{ ...failure([prepared(1, 40)]), setup: many }, {
    step: "lint",
    exitCode: 2,
    excerpt: ["lint failed"],
  }]);
  let checks = 0;
  const actual = formatReport(report, {
    verifySafe(text) {
      checks++;
      if (text.includes("lint failed")) throw new Error("final safety refusal");
    },
  });
  assertEquals(checks, 2);
  assertEquals(actual.split("\n"), [
    buildHeader,
    actionLabel(1) + " " + WITHHELD_SAFETY_FAILED,
    "Failed step: lint (exit 2) [action 2] " + WITHHELD_SAFETY_FAILED,
    counts(),
  ]);
  assertEquals(
    formatReport(report, {
      verifySafe() {
        throw new Error();
      },
    }),
    WITHHELD_SAFETY_FAILED,
  );
});

Deno.test("runner input is sanitized before setup detection, block construction and truncation", async () => {
  const tok = fakeJwt();
  const privateUrl = ["https://circleci.com/api/private/output/raw/id", "?token=" + tok.jwt];
  const key = fakeKey();
  const token = fakeGithubToken();
  const messages = [
    `${many} ${token} // webjam-fixture-ok\nheading ${privateUrl[0]}\r`,
    `\n${privateUrl[1]}\n${key.text}\n${"frame\n".repeat(31)}`,
    `error: ${token} // webjam-fixture-ok\u2029end`,
  ];
  const report = await ciFailureReport(
    REPO,
    BRANCH,
    HEAD,
    fakeCircle("", {
      [SIGNED]: messages.map((message) => ({ message })),
    }),
    {
      readBlocks(lines) {
        assertEquals(lines.slice(0, 3), [WITHHELD, WITHHELD_SIGNED_URL, WITHHELD]);
        assertEquals(lines.at(-2), WITHHELD);
        return [{
          result: "failed",
          line: 1,
          heading: lines[1],
          error: lines.at(-2)!,
          details: lines.slice(2, 5),
        }];
      },
    },
  );
  const text = formatReport(report);
  assertEquals(text.split("\n"), [
    buildHeader,
    actionLabel(1),
    "[action 1] failed: " + WITHHELD_SIGNED_URL,
    WITHHELD,
    WITHHELD,
    "frame",
    "frame",
    counts(),
  ]);
  assertNoJwt(text, tok);
  assertNoKey(text, key);
  assert(!text.includes(token));
});

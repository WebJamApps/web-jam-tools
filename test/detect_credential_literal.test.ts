// detect_credential_literal.test.ts — issue-detector-false-positive
//
// Unit tests for hooks/lib/detect_credential_literal.ts's FIXTURE_PRAGMA
// support: a test fixture that must contain a credential-SHAPED literal can
// mark that single literal so the detector does not mistake it for a live
// credential, without narrowing any detection regex and without a blanket
// path-based exemption for test/ (a real credential committed into a test
// file must still be caught).
//
// Every credential value below is SYNTHETIC, assembled at runtime via string
// concatenation — never a complete credential-shaped literal at rest in this
// file — so this file is never mistaken for a leak itself.

import { assertEquals } from "@std/assert";
import {
  findCredentialLiteral,
  FIXTURE_PRAGMA,
  hasDegenerateEntropy,
  hasGenericStandinUserinfo,
  hasPlaceholderWording,
  hasReservedHost,
  isFlaggableMongoDbUri,
} from "../hooks/lib/detect_credential_literal.ts";
import { urlQueryCases } from "./support/credential_url_cases.ts";
import { variedFakeBody } from "./support/varied_fake_value.ts";

const shortHeaderFlag = "-H";

Deno.test("strict runtime scanning never applies fixture or synthetic exemptions", () => {
  const randomLike = ["ghp", "_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
  const synthetic = ["ghp", "_", "A".repeat(36)].join("");
  const inputs = [
    `${FIXTURE_PRAGMA} ${randomLike}`,
    synthetic,
    "https://host.invalid/?token=placeholder",
  ];
  for (const input of inputs) {
    assertEquals(findCredentialLiteral(input), null);
    assertEquals(typeof findCredentialLiteral(input, { strict: true }), "string");
  }
});
const longHeaderFlag = "--header";
const shortHeaderValue = variedFakeBody(4, 23);
const bareHeaderValue = variedFakeBody(6, 26);
const headerBoundaries = [
  ["horizontal tabs", `${shortHeaderFlag}\t'X-Trace: dIgEsT\t${shortHeaderValue}'`, true],
  ["minimum scheme value", `${shortHeaderFlag} "X-Trace: Secret ${shortHeaderValue}"`, true],
  ["minimum bare value", `${longHeaderFlag} "Set-Cookie: ${bareHeaderValue}"`, true],
  [
    "bare credential value on a credential header",
    `${shortHeaderFlag} "X-Signature: ${bareHeaderValue}"`,
    true,
  ],
  ["underscore key compound", `${shortHeaderFlag} "x-access_key: ${bareHeaderValue}"`, true],
  [
    "key compound without a separator",
    `${shortHeaderFlag} "X-ClientKey: ${bareHeaderValue}"`,
    true,
  ],
  ["HTTP field name punctuation", `${shortHeaderFlag} "Trace.ID: Token ${shortHeaderValue}"`, true],
  [
    "three-character scheme value",
    `${shortHeaderFlag} "Authorization: Digest ${shortHeaderValue.slice(1)}"`,
    false,
  ],
  ["five-character bare value", `${shortHeaderFlag} "X-Token: ${bareHeaderValue.slice(1)}"`, false],
  ["empty scheme value", `${shortHeaderFlag} "Authorization: Secret "`, false],
  ["scheme before a variable", `${shortHeaderFlag} "Authorization: Digest $VALUE"`, false],
  [
    "scheme before a braced variable",
    `${shortHeaderFlag} "Authorization: Digest \${VALUE}"`,
    false,
  ],
  ["credential header boolean", `${shortHeaderFlag} "X-Auth: false"`, false],
  ["boolean prefix in a longer value", `${shortHeaderFlag} "X-Auth: false-setting"`, true],
  ["missing colon", `${shortHeaderFlag} "Authorization Digest ${shortHeaderValue}"`, false],
  [
    "uppercase long flag",
    `${longHeaderFlag.toUpperCase()} "Authorization: Digest ${shortHeaderValue}"`,
    false,
  ],
  [
    "embedded long flag",
    `custom${longHeaderFlag} "Authorization: Digest ${shortHeaderValue}"`,
    false,
  ],
  ["newline after flag", `${shortHeaderFlag}\n"Authorization: Digest ${shortHeaderValue}"`, false],
  [
    "newline after header name",
    `${shortHeaderFlag} "Authorization:\nDigest ${shortHeaderValue}"`,
    false,
  ],
  [
    "newline after scheme",
    `${shortHeaderFlag} "Authorization: Digest\n${shortHeaderValue}"`,
    false,
  ],
] as const;

for (const [name, input, blocked] of headerBoundaries) {
  Deno.test(`auth header boundary: ${name}`, () => {
    assertEquals(findCredentialLiteral(input), blocked ? "Auth header flag" : null);
  });
}

// Non-degenerate bodies (see test/support/varied_fake_value.ts for why
// plain .repeat() is no longer safe to use here — the entropy heuristic
// added below would auto-suppress it).
const FAKE = {
  github: "ghp_" + variedFakeBody(36, 0),
  githubOther: "ghp_" + variedFakeBody(36, 1),
};

for (const [name, input, expected] of urlQueryCases) {
  Deno.test("URL query parameter: " + name, () => {
    assertEquals(findCredentialLiteral(input), expected);
  });
}

async function runDetector(args: string[], input?: string, legacyInput?: string) {
  const detector = new URL("../hooks/lib/detect_credential_literal.ts", import.meta.url).pathname;
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-config", "--allow-env=CMD_FOR_PY", detector, ...args],
    clearEnv: true,
    env: legacyInput === undefined ? {} : { CMD_FOR_PY: legacyInput },
    stdin: input === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const { code, stdout, stderr } = await child.output();
  return {
    code,
    stdout: new TextDecoder().decode(stdout),
    stderr: new TextDecoder().decode(stderr),
  };
}

Deno.test("detector CLI accepts more than 200 KB of clean text over stdin", async () => {
  const result = await runDetector(["--stdin"], "x".repeat(205_000), FAKE.github);
  assertEquals(result.code, 0);
  assertEquals(result.stdout, "");
  assertEquals(result.stderr, "");
});

Deno.test("detector CLI names a synthetic key at the end of large stdin", async () => {
  const fixture = "sk-ant-" + variedFakeBody(24, 62);
  const result = await runDetector(["--stdin"], `${"x".repeat(205_000)}\n${fixture}`);
  assertEquals(result.code, 0);
  assertEquals(result.stdout === "Anthropic API key\n", true);
  assertEquals(result.stderr, "");
});

Deno.test("detector CLI retains environment and positional input without --stdin", async () => {
  for (
    const result of [
      await runDetector(["ordinary text"], undefined, FAKE.github),
      await runDetector([FAKE.github]),
    ]
  ) {
    assertEquals(result.code, 0);
    assertEquals(result.stdout === "GitHub token\n", true);
    assertEquals(result.stderr, "");
  }
});

Deno.test("an unmarked credential-shaped literal is reported", () => {
  const text = `const token = "${FAKE.github}";`;
  assertEquals(findCredentialLiteral(text), "GitHub token");
});

Deno.test("a literal marked with the fixture pragma on the same line is not reported", () => {
  const text = `const token = "${FAKE.github}"; // ${FIXTURE_PRAGMA}`;
  assertEquals(findCredentialLiteral(text), null);
});

Deno.test("a literal marked with the fixture pragma on the line above is not reported", () => {
  const text = `// ${FIXTURE_PRAGMA}\nconst token = "${FAKE.github}";`;
  assertEquals(findCredentialLiteral(text), null);
});

Deno.test("a marked literal does not suppress a different unmarked literal elsewhere in the same input", () => {
  const text = [
    `const fixture = "${FAKE.github}"; // ${FIXTURE_PRAGMA}`,
    `const real = "${FAKE.githubOther}";`,
  ].join("\n");
  assertEquals(findCredentialLiteral(text), "GitHub token");
});

Deno.test("an unmarked literal earlier in the input is still reported even when a later one is marked", () => {
  const text = [
    `const real = "${FAKE.githubOther}";`,
    `const fixture = "${FAKE.github}"; // ${FIXTURE_PRAGMA}`,
  ].join("\n");
  assertEquals(findCredentialLiteral(text), "GitHub token");
});

Deno.test("the pragma two lines above the literal does not suppress the match (adjacency is same-line or one-line-above only)", () => {
  const text = [
    `// ${FIXTURE_PRAGMA}`,
    `// an unrelated comment sits between the marker and the literal`,
    `const token = "${FAKE.github}";`,
  ].join("\n");
  assertEquals(findCredentialLiteral(text), "GitHub token");
});

// --- isFlaggableMongoDbUri: only userinfo makes a mongo URI a credential ---
//
// A bare host (local OR remote) names infrastructure, not a secret. Only a
// `user[:pass]@` authority is a credential literal, and that must be caught
// regardless of whether the host it points at is local or remote.

Deno.test("a remote host with userinfo is flagged", () => {
  const uri = ["mongodb+srv://", "user:pass", "@cluster.example.invalid/db"].join("");
  assertEquals(isFlaggableMongoDbUri(uri), true);
});

Deno.test("a local host with userinfo is flagged", () => {
  const uri = ["mongodb://", "admin:hunter2", "@localhost:27017/db"].join("");
  assertEquals(isFlaggableMongoDbUri(uri), true);
});

Deno.test("a remote host with NO userinfo is not flagged (infrastructure, not a secret)", () => {
  assertEquals(isFlaggableMongoDbUri("mongodb+srv://cluster.example.invalid/db"), false);
});

Deno.test("a local host with no userinfo is not flagged", () => {
  assertEquals(isFlaggableMongoDbUri("mongodb://localhost:27018/test_db"), false);
});

Deno.test("a bare '@' with no user portion before it is not flagged", () => {
  assertEquals(isFlaggableMongoDbUri("mongodb://@cluster.example.invalid/db"), false);
});

// --- synthetic-value heuristic (item 4): each rule proven both directions ---

// Rule 1: reserved/non-resolvable host (RFC 2606/6761)

const makeMongoUri = (host: string, scheme = "mongodb+srv://") =>
  [scheme, "user:pw@", host, "/db"].join("");

Deno.test("hasReservedHost: a .invalid / .example / .test / .localhost host is reserved", () => {
  assertEquals(hasReservedHost(makeMongoUri("cluster.invalid")), true);
  assertEquals(hasReservedHost(makeMongoUri("cluster.example")), true);
  assertEquals(hasReservedHost(makeMongoUri("cluster.test")), true);
  assertEquals(hasReservedHost(makeMongoUri("db.localhost:27017", "mongodb://")), true);
  assertEquals(hasReservedHost(makeMongoUri("cluster.example.com")), true);
});

Deno.test("hasReservedHost: a resolvable-looking production host is NOT reserved", () => {
  assertEquals(hasReservedHost(makeMongoUri("prodcluster7.realdomain.org")), false);
});

Deno.test("a userinfo-bearing mongo URI on a reserved host is suppressed end to end", () => {
  const text = ["mongodb+srv://", "svc:tK9mP2xQ7wR4nL8vB", "@cluster.example.invalid/db"].join("");
  assertEquals(findCredentialLiteral(text), null);
});

Deno.test("a userinfo-bearing mongo URI on a resolvable host with high-entropy credentials is still caught", () => {
  const pw = variedFakeBody(24, 5);
  const text = ["mongodb+srv://", "svcAcct7x:", pw, "@prodcluster7.realdomain.org/db"].join("");
  assertEquals(findCredentialLiteral(text), "MongoDB connection string");
});

// Rule 2: placeholder wording (general words, and userinfo generic standins)

Deno.test("hasPlaceholderWording: recognizes each placeholder word, a your_ prefix, and angle brackets", () => {
  assertEquals(hasPlaceholderWording("ghp_exampleTokenValueHere000000000000"), true);
  assertEquals(hasPlaceholderWording("ghp_fixtureTokenValueHere000000000000"), true);
  assertEquals(hasPlaceholderWording("ghp_dummyTokenValueHere0000000000000"), true);
  assertEquals(hasPlaceholderWording("ghp_placeholderTokenHere0000000000000"), true);
  assertEquals(hasPlaceholderWording("ghp_redactedTokenValueHere00000000000"), true);
  assertEquals(hasPlaceholderWording("ghp_changemeTokenValueHere00000000000"), true);
  assertEquals(hasPlaceholderWording("ghp_xxxTokenValueHere00000000000000000"), true);
  assertEquals(hasPlaceholderWording("your_github_token_goes_here_1234567890"), true);
  assertEquals(hasPlaceholderWording("<a-real-looking-but-bracketed-value>"), true);
});

Deno.test("hasPlaceholderWording: a realistic high-entropy value carries none of these words", () => {
  assertEquals(hasPlaceholderWording("ghp_" + variedFakeBody(36, 2)), false);
});

Deno.test("hasGenericStandinUserinfo: 'user'/'password'/'secret'/'token' as the WHOLE segment is a standin", () => {
  assertEquals(hasGenericStandinUserinfo("user:password"), true);
  assertEquals(hasGenericStandinUserinfo("token"), true);
  assertEquals(hasGenericStandinUserinfo("secret:anything"), true);
});

Deno.test("hasGenericStandinUserinfo: a real-looking username/password is NOT a standin", () => {
  assertEquals(hasGenericStandinUserinfo("svcAcct7x:tK9mP2xQ7wR4nL8vB"), false);
});

Deno.test("placeholder-worded GitHub-token-shaped literal is suppressed end to end (word alone, not entropy, causes it)", () => {
  // "example" + a varied (non-degenerate) 29-char tail = 36 chars, so the
  // base pattern matches on length alone — isolates the placeholder-word
  // trigger from the entropy trigger (proven separately below).
  const body = "example" + variedFakeBody(29, 20);
  assertEquals(hasDegenerateEntropy(body), false); // sanity: entropy rule is NOT what's firing here
  const text = `const t = "ghp_${body}";`;
  assertEquals(findCredentialLiteral(text), null);
});

Deno.test("a realistic high-entropy GitHub-token-shaped literal with no placeholder word is still caught", () => {
  const text = `const t = "ghp_${variedFakeBody(36, 3)}";`;
  assertEquals(findCredentialLiteral(text), "GitHub token");
});

// Rule 3: degenerate entropy (repeated-char run, or sequential run, >= 8)

Deno.test("hasDegenerateEntropy: an 8+ repeated-character run is degenerate", () => {
  assertEquals(hasDegenerateEntropy("ghp_" + "Z".repeat(8)), true);
});

Deno.test("hasDegenerateEntropy: an 8+ strictly-sequential run is degenerate", () => {
  assertEquals(hasDegenerateEntropy("ghp_12345678"), true);
  assertEquals(hasDegenerateEntropy("ghp_abcdefgh"), true);
});

Deno.test("hasDegenerateEntropy: runs just under the threshold (7) are NOT degenerate", () => {
  assertEquals(hasDegenerateEntropy("ghp_" + "Z".repeat(7)), false);
  assertEquals(hasDegenerateEntropy("ghp_1234567"), false);
});

Deno.test("hasDegenerateEntropy: a varied, non-repeating, non-sequential body is NOT degenerate", () => {
  assertEquals(hasDegenerateEntropy(variedFakeBody(36, 4)), false);
});

Deno.test("a degenerate (repeated-char) GitHub-token-shaped literal is suppressed end to end", () => {
  assertEquals(findCredentialLiteral("ghp_" + "Q".repeat(36)), null);
});

Deno.test("a degenerate (sequential-digit) Google-API-key-shaped literal is suppressed end to end", () => {
  // Same shape as the pre-existing fixture in test/hooks_lib_helpers.test.ts —
  // proves the heuristic independently covers that fixture (see PR notes on
  // which markers were kept vs. found redundant).
  assertEquals(findCredentialLiteral("AIza" + "SyA123456789012345678901234567890123"), null);
});

Deno.test("a degenerate (sequential-digit) GitHub-token-shaped literal is suppressed end to end (proves a pragma marker is redundant on it)", () => {
  // Same shape as the pre-existing fixture in
  // test/block_human_only_credentials_hook.test.ts ("export GITHUB_TOKEN=" +
  // "ghp_" + sequential digits) — proves the
  // heuristic alone covers that fixture, so its pragma marker was dropped.
  const digits = "123456789012345678901234567890123456";
  assertEquals(findCredentialLiteral("ghp_" + digits), null);
});

Deno.test("a realistic high-entropy value of the SAME shape (no repeat/sequence/placeholder word) is still caught end to end", () => {
  const text = `const t = "ghp_${variedFakeBody(36, 6)}";`;
  assertEquals(findCredentialLiteral(text), "GitHub token");
});

// --- conservatism: path is never evidence, only the value's own shape is ---

Deno.test("a high-entropy value is still caught even when everything ABOUT the surrounding text says 'test fixture'", () => {
  const text = [
    "// test/fixtures/credentials.ts — DELIBERATE TEST FIXTURE FILE",
    `const token = "ghp_${variedFakeBody(36, 8)}";`,
  ].join("\n");
  assertEquals(findCredentialLiteral(text), "GitHub token");
});

// --- CircleCI presigned output-URL exemption (web-jam-tools#651) ---
//
// CircleCI's build-log API hands back a presigned `output_url` carrying a
// short-lived, provider-minted JWT in its `token=` parameter — an
// ephemeral, read-only URL credential, not a stored secret. The exemption
// is keyed ENTIRELY on the surrounding URL context (host `circleci.com`,
// path beginning `/api/private/output/`, value as that URL's own `token=`
// parameter). The JWT pattern itself (SPECIFIC_PATTERNS, "JWT token") is
// unchanged — a JWT that is bare, in a different URL, on a different
// circleci.com path, or merely near the word "circleci" must still fire.

const CIRCLECI_JWT = `eyJ${variedFakeBody(20, 9)}.${variedFakeBody(20, 10)}.${
  variedFakeBody(20, 11)
}`;

Deno.test("a JWT as the token= parameter of a CircleCI presigned output URL is not reported", () => {
  const text =
    `OUTPUT_URL=https://circleci.com/api/private/output/presigned/d4dd534a-0000-0000-0000-000000000000/0/108?token=${CIRCLECI_JWT}`;
  assertEquals(findCredentialLiteral(text), null);
});

Deno.test("a bare JWT with no surrounding URL is still reported (exemption requires URL context)", () => {
  assertEquals(findCredentialLiteral(CIRCLECI_JWT), "JWT token");
});

Deno.test("near miss: a JWT as a token= parameter on a non-circleci.com host is still reported", () => {
  const text = `https://example.com/api/thing?token=${CIRCLECI_JWT}`;
  assertEquals(findCredentialLiteral(text), "JWT token");
});

Deno.test("near miss: a JWT as a token= parameter on circleci.com but outside /api/private/output/ is still reported", () => {
  const text = `https://circleci.com/api/v1.1/project/gh/org/repo/123?token=${CIRCLECI_JWT}`;
  assertEquals(findCredentialLiteral(text), "JWT token");
});

Deno.test("near miss: a JWT merely sitting near the word 'circleci' with no matching URL context is still reported", () => {
  const text = `circleci build failed, token: ${CIRCLECI_JWT}`;
  assertEquals(findCredentialLiteral(text), "JWT token");
});

// --- regressions for web-jam-tools#652 (Must Fix 1 + 2) ---

Deno.test("Must Fix 1: a non-JWT value in the CircleCI presigned URL's token= position is still reported (exemption is JWT-only)", () => {
  const nonJwt = variedFakeBody(24, 12);
  const text =
    `OUTPUT_URL=https://circleci.com/api/private/output/presigned/d4dd534a-0000-0000-0000-000000000000/0/108?token=${nonJwt}`;
  assertEquals(
    findCredentialLiteral(text),
    "URL-embedded token/key/secret parameter with a literal value",
  );
});

Deno.test("Must Fix 2: a foreign URL's token= glued onto a CircleCI prefix after a '#' fragment is still reported (span must not cross #)", () => {
  const text =
    `https://circleci.com/api/private/output/presigned/x#https://evil.example.com/leak?token=${CIRCLECI_JWT}`;
  assertEquals(findCredentialLiteral(text), "JWT token");
});

Deno.test("no regression: the genuine CircleCI presigned JWT URL is still exempt after both Must Fix guards", () => {
  const text =
    `https://circleci.com/api/private/output/presigned/d4dd534a-0000-0000-0000-000000000000/0/108?token=${CIRCLECI_JWT}`;
  assertEquals(findCredentialLiteral(text), null);
});

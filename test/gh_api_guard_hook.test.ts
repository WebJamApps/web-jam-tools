import { assertEquals, assertStringIncludes } from "@std/assert";
import { checkGhApi, ghApiVerdict, readGhApiCalls } from "../hooks/lib/check_gh_api.ts";

const HOOK_PATH = new URL("../hooks/gh-api-guard.sh", import.meta.url).pathname;

async function runHook(
  cmd: string,
  env?: Record<string, string>,
  input = JSON.stringify({ tool_input: { command: cmd } }),
): Promise<{ code: number; stdout: string; stderr: string }> {
  const process = new Deno.Command("bash", {
    args: [HOOK_PATH],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    env: { ...Deno.env.toObject(), BASH_ENV: "/dev/null", WJT_SURFACE: "", ...env },
  });
  const child = process.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(input));
  await writer.close();

  const output = await child.output();
  return {
    code: output.code,
    stdout: new TextDecoder().decode(output.stdout).trim(),
    stderr: new TextDecoder().decode(output.stderr).trim(),
  };
}

Deno.test("gh api DELETE is blocked (exit 2)", async () => {
  const res1 = await runHook("gh api -X DELETE repos/owner/repo");
  assertEquals(res1.code, 2);
  assertEquals(res1.stderr.includes("BLOCKED (gh api guard)"), true);

  const res2 = await runHook("gh api --method DELETE repos/owner/repo");
  assertEquals(res2.code, 2);
  assertEquals(res2.stderr.includes("BLOCKED (gh api guard)"), true);
});

// Regression: web-jam-tools#425 post-approval finding — quoting the method
// value defeated the DELETE match (and, symmetrically, the POST/PUT/PATCH
// ask match) because the regexes only recognized unquoted literals.
Deno.test("gh api DELETE is blocked regardless of quoting or = joining", async () => {
  const deleteForms = [
    "gh api -X DELETE repos/owner/repo",
    `gh api -X 'DELETE' repos/owner/repo`,
    `gh api -X "DELETE" repos/owner/repo`,
    "gh api --method DELETE repos/owner/repo",
    `gh api --method='DELETE' repos/owner/repo`,
    `gh api --method="DELETE" repos/owner/repo`,
    "gh api -XDELETE repos/owner/repo",
    `gh api -X'DELETE' repos/owner/repo`,
    "gh api --method=DELETE repos/owner/repo",
  ];
  for (const cmd of deleteForms) {
    const res = await runHook(cmd);
    assertEquals(res.code, 2, `expected exit 2 for: ${cmd}`);
    assertEquals(
      res.stderr.includes("BLOCKED (gh api guard)"),
      true,
      `expected block message for: ${cmd}`,
    );
  }
});

Deno.test("gh api POST/PUT/PATCH triggers ask regardless of quoting", async () => {
  const askForms = [
    `gh api -X 'POST' repos/o/r/issues`,
    `gh api --method="PUT" repos/o/r/issues/1`,
    `gh api -X'PATCH' repos/o/r/issues/1`,
  ];
  for (const cmd of askForms) {
    const res = await runHook(cmd);
    assertEquals(res.code, 0, `expected exit 0 for: ${cmd}`);
    const parsed = JSON.parse(res.stdout);
    assertEquals(
      parsed.hookSpecificOutput?.permissionDecision,
      "ask",
      `expected ask decision for: ${cmd}`,
    );
  }
});

Deno.test("gh api POST/PUT/PATCH or field flags trigger ask decision", async () => {
  const res1 = await runHook("gh api -X POST repos/owner/repo/issues");
  assertEquals(res1.code, 0);
  const parsed1 = JSON.parse(res1.stdout);
  assertEquals(parsed1.hookSpecificOutput?.permissionDecision, "ask");

  const res2 = await runHook("gh api repos/owner/repo/issues -f title='test'");
  assertEquals(res2.code, 0);
  const parsed2 = JSON.parse(res2.stdout);
  assertEquals(parsed2.hookSpecificOutput?.permissionDecision, "ask");
});

// "Raw writes to an issue's dependency path" in github-write-guards-design.md:
// both halves refuse, with no exception, on every tool, naming the link command.
const DEPENDENCY_ADDS = [
  "gh api --method POST repos/WebJamApps/web-jam-back/issues/973/dependencies/blocked_by -F issue_id=123",
  "gh api -X POST repos/WebJamApps/web-jam-back/issues/973/dependencies/blocked_by -F issue_id=123",
  // gh sends a request with fields as POST when no method is named.
  "gh api repos/WebJamApps/web-jam-back/issues/973/dependencies/blocked_by -F issue_id=123",
  "gh api https://api.github.com/repos/o/r/issues/973/dependencies/blocked_by -f issue_id=1",
  "gh api repos/{owner}/{repo}/issues/973/dependencies/blocked_by --input body.json",
  "gh api -X PUT repos/o/r/issues/973/dependencies/blocked_by",
];
const DEPENDENCY_REMOVALS = [
  "gh api --method DELETE repos/WebJamApps/web-jam-back/issues/973/dependencies/blocked_by/123",
  "gh api -X DELETE repos/WebJamApps/web-jam-back/issues/973/dependencies/blocked_by/123",
  "gh api -XDELETE repos/WebJamApps/web-jam-back/issues/973/dependencies/blocked_by/123",
  "gh api --method=DELETE repos/WebJamApps/web-jam-back/issues/973/dependencies/blocked_by/123",
  `gh api -X 'DELETE' repos/owner/repo/issues/1/dependencies/blocked_by/2`,
  `gh api --method="DELETE" repos/owner/repo/issues/1/dependencies/blocked_by/2`,
];
const WRAPPERS = [
  (cmd: string) => cmd,
  (cmd: string) => `env ${cmd}`,
  (cmd: string) => `bash -c '${cmd}'`,
  (cmd: string) => `FLAG=1 timeout 5s ${cmd}`,
  (cmd: string) => `gh api repos/o/r && ${cmd}`,
  // Even an unresolved wrapper can carry a visible call.
  (cmd: string) => `unknown-wrapper '${cmd}'`,
  (cmd: string) => `bash -lc '${cmd}'`,
];

Deno.test("a raw dependency-path add is refused on every tool, naming block-issue", async () => {
  for (const base of DEPENDENCY_ADDS) {
    for (const wrap of WRAPPERS) {
      const cmd = wrap(base);
      assertEquals(ghApiVerdict(cmd), { decision: "deny", link: "block-issue" }, cmd);
    }
    for (const surface of ["", "agy", "codex"]) {
      const res = await runHook(`env ${base}`, { WJT_SURFACE: surface });
      assertEquals(res.code, 2, `${surface}: ${base}`);
      assertEquals(res.stdout, "", `${surface}: ${base}`);
      assertStringIncludes(res.stderr, "BLOCKED (gh api guard)");
      assertStringIncludes(res.stderr, "deno task block-issue --repo");
    }
  }
});

Deno.test("a raw dependency-path removal is refused on every tool, naming unblock-issue", async () => {
  for (const base of DEPENDENCY_REMOVALS) {
    for (const wrap of WRAPPERS) {
      const cmd = wrap(base);
      assertEquals(ghApiVerdict(cmd), { decision: "deny", link: "unblock-issue" }, cmd);
    }
    for (const surface of ["", "agy", "codex"]) {
      const res = await runHook(base, { WJT_SURFACE: surface });
      assertEquals(res.code, 2, `${surface}: ${base}`);
      assertEquals(res.stdout, "", `${surface}: ${base}`);
      assertStringIncludes(res.stderr, "BLOCKED (gh api guard)");
      assertStringIncludes(res.stderr, "deno task unblock-issue --repo");
    }
  }
});

Deno.test("reading a dependency path is allowed; other deletes keep the plain refusal", async () => {
  for (
    const cmd of [
      "gh api repos/WebJamApps/web-jam-back/issues/973/dependencies/blocked_by",
      "gh api --method GET repos/o/r/issues/973/dependencies/blocked_by",
      "env gh api repos/o/r/issues/973/dependencies/blocked_by --jq '.[].number'",
    ]
  ) {
    assertEquals(ghApiVerdict(cmd), { decision: "allow" }, cmd);
    assertEquals(await runHook(cmd), { code: 0, stdout: "", stderr: "" }, cmd);
  }
  const res = await runHook(
    "gh api --method DELETE repos/WebJamApps/web-jam-tools/issues/1/labels/x",
  );
  assertEquals(res.code, 2);
  assertStringIncludes(res.stderr, "gh api DELETE is denied");
  assertEquals(res.stderr.includes("block-issue"), false);
});

Deno.test("gh api DELETE to a different path is still denied", async () => {
  const deniedForms = [
    "gh api --method DELETE repos/owner/repo",
    "gh api --method DELETE repos/owner/repo/issues/1",
    "gh api --method DELETE repos/owner/repo/issues/1/dependencies/blocking/2",
    "gh api -X DELETE user/repos/some-repo",
  ];
  for (const cmd of deniedForms) {
    const res = await runHook(cmd);
    assertEquals(res.code, 2, `expected exit 2 for: ${cmd}`);
    assertEquals(
      res.stderr.includes("BLOCKED (gh api guard)"),
      true,
      `expected block message for: ${cmd}`,
    );
  }
});

// Regression: requirement is a path-shape match, anchored — not a bare
// substring search for "blocked_by" anywhere in the command.
Deno.test("gh api DELETE with blocked_by only as a trailing comment is denied", async () => {
  const res = await runHook("gh api --method DELETE repos/o/r/issues/1 # blocked_by");
  assertEquals(res.code, 2);
  assertEquals(res.stderr.includes("BLOCKED (gh api guard)"), true);
});

// Regression: a compound/chained command must not smuggle a second,
// disallowed DELETE past the guard just because the allowed form also
// appears somewhere in the string.
Deno.test("gh api DELETE inside a compound command is denied even with an allowed form present", async () => {
  const compoundForms = [
    "gh api --method DELETE repos/o/r/issues/1/dependencies/blocked_by/2 && " +
    "gh api --method DELETE repos/o/r/issues/3",
    "gh api --method DELETE repos/o/r/issues/1/dependencies/blocked_by/2; " +
    "gh api --method DELETE repos/o/r/issues/3",
    "gh api --method DELETE repos/o/r/issues/1/dependencies/blocked_by/2 | cat",
    "gh api --method DELETE repos/o/r/issues/1/dependencies/blocked_by/2 extra-arg",
    "gh api --method DELETE repos/o/r/issues/1/dependencies/blocked_by/2\necho hi",
    "gh api --method DELETE repos/o/r/issues/1/dependencies/blocked_by/$(echo 2)",
    "gh api --method DELETE repos/o/r/issues/1/dependencies/blocked_by/`echo 2`",
  ];
  for (const cmd of compoundForms) {
    const res = await runHook(cmd);
    assertEquals(res.code, 2, `expected exit 2 for: ${cmd}`);
    assertEquals(
      res.stderr.includes("BLOCKED (gh api guard)"),
      true,
      `expected block message for: ${cmd}`,
    );
  }
});

Deno.test("gh api GET passes through silently", async () => {
  const res = await runHook("gh api repos/owner/repo");
  assertEquals(res.code, 0);
  assertEquals(res.stdout, "");
  assertEquals(res.stderr, "");

  // Regression test: -f substring in repo name must NOT trip field flag ask decision
  const res2 = await runHook("gh api repos/owner/my-first-repo");
  assertEquals(res2.code, 0);
  assertEquals(res2.stdout, "");
  assertEquals(res2.stderr, "");
});

// --- Surface-dependent behavior: Codex (WJT_SURFACE=codex) vs Claude Code / agy (web-jam-tools#1140) ---

Deno.test("gh api -X POST repos/x/y/issues with WJT_SURFACE=codex set exits 0 with no stdout JSON", async () => {
  const res = await runHook("gh api -X POST repos/x/y/issues", { WJT_SURFACE: "codex" });
  assertEquals(res.code, 0);
  assertEquals(res.stdout, "");
  assertEquals(res.stderr, "");
});

Deno.test("gh api -X POST repos/x/y/issues with no WJT_SURFACE set returns permissionDecision: ask JSON", async () => {
  const res = await runHook("gh api -X POST repos/x/y/issues", { WJT_SURFACE: "" });
  assertEquals(res.code, 0);
  const parsed = JSON.parse(res.stdout);
  assertEquals(parsed.hookSpecificOutput?.permissionDecision, "ask");
});

Deno.test("gh api PUT/PATCH and field flags with WJT_SURFACE=codex exit 0 with no stdout JSON", async () => {
  const codexPassForms = [
    "gh api -X PUT repos/x/y/issues/1",
    "gh api -X PATCH repos/x/y/issues/1",
    "gh api repos/x/y/issues -f title='test'",
    "gh api repos/x/y/issues --field title='test'",
    "gh api repos/x/y/issues --raw-field title='test'",
    "gh api repos/x/y/issues --input body.json",
  ];
  for (const cmd of codexPassForms) {
    const res = await runHook(cmd, { WJT_SURFACE: "codex" });
    assertEquals(res.code, 0, `expected exit 0 for: ${cmd}`);
    assertEquals(res.stdout, "", `expected empty stdout for: ${cmd}`);
    assertEquals(res.stderr, "", `expected empty stderr for: ${cmd}`);
  }
});

Deno.test("gh api --method DELETE repos/x/y/issues/1 on any surface is still denied (exit 2)", async () => {
  // On Codex
  const resCodex = await runHook("gh api --method DELETE repos/x/y/issues/1", {
    WJT_SURFACE: "codex",
  });
  assertEquals(resCodex.code, 2);
  assertEquals(resCodex.stderr.includes("BLOCKED (gh api guard)"), true);

  // Without WJT_SURFACE
  const resDefault = await runHook("gh api --method DELETE repos/x/y/issues/1", {
    WJT_SURFACE: "",
  });
  assertEquals(resDefault.code, 2);
  assertEquals(resDefault.stderr.includes("BLOCKED (gh api guard)"), true);
});

// Literal tool payloads: the hook reads these strings and never executes gh.
Deno.test("gh api DELETE resolves env, xargs and bash -c through the shell entry point", async () => {
  for (
    const cmd of [
      "env gh api --method DELETE repos/o/r/issues/1",
      "printf '%s\\n' repos/o/r/issues/1 | xargs -I{} gh api --method DELETE {}",
      'bash -c "gh api --method DELETE repos/o/r/issues/1"',
    ]
  ) {
    for (const surface of ["", "codex"]) {
      const res = await runHook(cmd, { WJT_SURFACE: surface });
      assertEquals(res.code, 2, cmd);
      assertEquals(res.stderr.includes("BLOCKED (gh api guard)"), true, cmd);
      assertEquals(res.stdout, "", cmd);
    }
  }
});

// Literal rows from "Telling a GitHub lookup from a change". These are hook payloads only.
const cases = {
  "lookup": [
    "gh api repos/WebJamApps/web-jam-tools/issues/5 -iq .title",
    "gh api --method=GET repos/WebJamApps/web-jam-tools/issues/5",
    "gh api -X=GET repos/WebJamApps/web-jam-tools/issues/5",
    "gh api user --include=false",
    "gh api user --jq '--method=DELETE'",
    "gh api user --cache 1h",
    "gh api --help",
    "gh api -X HEAD repos/WebJamApps/web-jam-tools/issues/5/dependencies/blocked_by",
    "for n in 1 2; do gh api repos/WebJamApps/web-jam-tools/issues/$n; done",
    'gh api "repos/WebJamApps/web-jam-tools/commits/$(git rev-parse HEAD)"',
    'ID="$(gh api repos/WebJamApps/web-jam-tools/issues/5 --jq .id)"',
    "printf '5\\n' | xargs -I{} gh api repos/WebJamApps/web-jam-tools/issues/{}",
  ],
  "change": [
    "gh api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api -X=PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api -iXPUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api -iX=PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api repos/WebJamApps/web-jam-tools/issues/5/lock --silent -XPUT",
    "gh api -X GET -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api -X PUT -X GET repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api -X GET -X HEAD -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api repos/WebJamApps/web-jam-tools/issues/5/comments -if body=test",
    "gh api repos/WebJamApps/web-jam-tools/issues/5/comments --input /tmp/x.json",
    "gh api -X GET search/issues -f q=lint",
    "gh api repos/WebJamApps/web-jam-tools/issues/5 --made-up-option",
    "env gh api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
  ],
  "deletion": [
    "gh api -X=DELETE repos/WebJamApps/web-jam-tools/issues/5/labels/x",
    "gh api -iXDELETE repos/WebJamApps/web-jam-tools/issues/5/labels/x",
    "gh api -X DELETE -X GET repos/WebJamApps/web-jam-tools/issues/5/labels/x",
  ],
  "dependency": [
    "gh api -X=POST repos/WebJamApps/web-jam-tools/issues/5/dependencies/blocked_by -F issue_id=123",
  ],
  "wrapped": [
    "env -- gh api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    'bash -c "gh api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock"',
    "gh api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock > /tmp/out.json",
    "gh 2>/dev/null api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "2>/dev/null gh api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api 2>/dev/null -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock | jq .",
    "gh api -X PUT repos/WebJamApps/web-jam-tools/issues/5/lock && npm test",
    "gh api -X PUT repos/WebJamApps/web-jam-tools/issues/*/lock",
    'gh api -X=PUT "repos/WebJamApps/web-jam-tools/issues/$(printf 5)/lock"',
    'gh api repos/WebJamApps/web-jam-tools/issues/5/comments -f body="$(cat /tmp/x.md)"',
    "gh api graphql -f query='query{viewer{login}}' > /tmp/x.json",
  ],
  "unreadable": [
    "printf '%s\\n' -XPUT | xargs gh api repos/WebJamApps/web-jam-tools/issues/5/lock",
    "printf '%s\\n' -XPUT | xargs -I{} gh api {} repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api $ARGS repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api $(cat /tmp/args) repos/WebJamApps/web-jam-tools/issues/5/lock",
    "gh api user --method",
    "gh api 'repos/WebJamApps/web-jam-tools/issues/5",
  ],
} as const;

for (const surface of ["", "agy", "codex"]) {
  for (const [kind, commands] of Object.entries(cases)) {
    Deno.test(`gh api on ${surface || "Claude Code"}: ${kind}`, async () => {
      for (const cmd of commands) {
        const payload = surface === "agy"
          ? JSON.stringify({ toolCall: { args: { CommandLine: cmd } } })
          : undefined;
        const res = await runHook(cmd, { WJT_SURFACE: surface }, payload);
        const plain = kind === "unreadable" || (kind === "wrapped" && surface === "codex");
        const refused = plain || kind === "dependency" || kind === "deletion";
        const asks = surface !== "codex" && (kind === "wrapped" || kind === "change");
        assertEquals(res.code, refused ? 2 : 0, cmd);
        if (asks) {
          assertEquals(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision, "ask", cmd);
        } else assertEquals(res.stdout, "", cmd);
        if (plain) assertStringIncludes(res.stderr, "plain", cmd);
        else if (kind === "deletion") assertStringIncludes(res.stderr, "DELETE", cmd);
        else if (kind === "dependency") {
          assertStringIncludes(res.stderr, "deno task block-issue", cmd);
        } else assertEquals(res.stderr, "", cmd);
      }
    });
  }
}

Deno.test("gh api permits only plain Codex changes, including GraphQL queries", async () => {
  for (const prefix of ["gh", "env gh", "command gh", "/usr/bin/gh"]) {
    const cmd = `${prefix} api graphql -f query='query($id: ID!) { node(id: $id) { id } }'`;
    assertEquals(
      await runHook(cmd, { WJT_SURFACE: "codex" }),
      { code: 0, stdout: "", stderr: "" },
      cmd,
    );
  }
  for (
    const cmd of [
      "bash -c 'gh api -XPATCH user'",
      "env X=1 gh api -XPUT user",
      "gh api -XPUT user/$n",
      "gh api -XPUT user; echo done",
      "gh api graphql >out",
      "gh api user -f body=test &",
      "gh api user -f body=test>>out",
      "gh api -X PUT repos/o/r/issues/{1,2}",
      "gh api -X PUT repos/o/r/issues/?/lock",
      "gh api -X PUT repos/o/r/issues/[12]/lock",
    ]
  ) {
    const res = await runHook(cmd, { WJT_SURFACE: "codex" });
    assertEquals(res.code, 2, cmd);
    assertStringIncludes(res.stderr, "plain", cmd);
  }
});

Deno.test("gh api reports dynamic arguments and redirects while retaining a visible lookup", () => {
  for (
    const cmd of [
      'gh api "repos/o/r/$n"',
      "gh api repos/o/r/$(printf 5)",
      'gh api user --jq "$filter"',
      "gh api user -q$(printf .name)",
      "printf 5 | xargs -I{} gh api repos/o/r/{}",
      "xargs -I'{}' gh api repos/o/r/{}",
    ]
  ) {
    assertEquals(checkGhApi(cmd), "allow", cmd);
    assertEquals(readGhApiCalls(cmd)[0].dynamic.length > 0, true, cmd);
  }
  assertEquals(readGhApiCalls("gh 2>/dev/null api user")[0].redirected, true);
  assertEquals(readGhApiCalls("gh api user --jq '$thing > 2'")[0].dynamic, []);
});

Deno.test("gh api option arity, clusters, case and end of options", () => {
  for (
    const flag of [
      "--jq",
      "--template",
      "--header",
      "--preview",
      "--hostname",
      "--cache",
      "-q",
      "-t",
      "-H",
      "-p",
    ]
  ) {
    for (const separator of flag.startsWith("--") ? [" ", "="] : [" ", "=", ""]) {
      assertEquals(checkGhApi(`gh api ${flag}${separator}--method=DELETE user`), "allow", flag);
    }
    assertEquals(checkGhApi(`gh api user ${flag}`), "deny", flag);
  }
  for (
    const flag of [
      "--include",
      "--paginate",
      "--slurp",
      "--silent",
      "--verbose",
      "--help",
      "-h",
      "-i",
    ]
  ) {
    assertEquals(checkGhApi(`gh api ${flag} -XDELETE user`), "deny", flag);
  }
  for (
    const cmd of [
      "gh api user -xGET",
      "gh api user -Q",
      "gh api user -ihFname=x",
      "gh api user --method=TRACE",
    ]
  ) {
    assertEquals(checkGhApi(cmd), "ask", cmd);
  }
  for (
    const cmd of [
      "gh api user extra",
      "gh api -XGET",
      "gh api user ${ARGS}",
      "gh api user -iX",
      "gh api user -X $method",
      "xargs gh api user --jq",
    ]
  ) {
    assertEquals(checkGhApi(cmd), "deny", cmd);
  }
  assertEquals(checkGhApi("gh api -- --method=DELETE"), "allow");
  assertEquals(checkGhApi("gh api user -X GET -X HEAD"), "allow");
});

Deno.test("unresolved wrappers preserve the DELETE refusal and write ask fallback", async () => {
  for (const wrapper of ["unknown-wrapper", "bash -lc", "env -S"]) {
    const denied = await runHook(`${wrapper} 'gh api --method DELETE repos/o/r/issues/1'`);
    assertEquals(denied.code, 2, wrapper);
    const asked = await runHook(`${wrapper} 'gh api --method POST repos/o/r/issues'`);
    assertEquals(asked.code, 0, wrapper);
    assertEquals(JSON.parse(asked.stdout).hookSpecificOutput.permissionDecision, "ask", wrapper);
  }
});

Deno.test("quoted examples, comments and data heredocs pass the shell entry point", async () => {
  for (
    const cmd of [
      "echo 'gh api --method DELETE repos/o/r/issues/1'",
      "printf '%s' 'gh api --method POST repos/o/r/issues'",
      "echo ok # gh api --method DELETE repos/o/r/issues/1",
      "cat <<'EOF'\ngh api --method DELETE repos/o/r/issues/1\nEOF",
    ]
  ) {
    const res = await runHook(cmd);
    assertEquals(res, { code: 0, stdout: "", stderr: "" }, cmd);
  }
});

Deno.test("gh api positional decisions distinguish flag values from executable methods", () => {
  for (
    const cmd of [
      "",
      "gh api --method GET repos/o/r",
      "gh api --header '--method=DELETE' repos/o/r",
      "gh api --jq '--method=POST' repos/o/r",
      "gh issue create --body 'gh api --method DELETE repos/o/r'",
      "printf '%s' '$(gh api --method DELETE repos/o/r)'",
      'echo \\"example\\" # gh api --method DELETE repos/o/r',
      "gh api repos/o/r # gh api --method DELETE repos/o/r",
    ]
  ) assertEquals(checkGhApi(cmd), "allow", cmd);
  for (
    const cmd of [
      "gh api repos/o/r --field '--method=DELETE'",
      "gh api repos/o/r --raw-field=title=test",
      "gh api repos/o/r --input=data.json",
      "gh api repos/o/r -Ftitle=test",
    ]
  ) assertEquals(checkGhApi(cmd), "ask", cmd);
});

Deno.test("gh api handles compound commands, interpreter heredocs and nested wrappers", () => {
  for (
    const cmd of [
      "FLAG=value env timeout 1s /usr/bin/gh api -XDELETE repos/o/r",
      "if true; then gh api --method DELETE repos/o/r; fi",
      "gh api --method POST repos/o/r; gh api --method DELETE repos/o/r",
      "bash <<'EOF'\ngh api --method DELETE repos/o/r\nEOF",
      `env bash -c 'env gh api --method DELETE repos/o/r'`,
    ]
  ) assertEquals(checkGhApi(cmd), "deny", cmd);
  assertEquals(checkGhApi("gh api repos/o/r && env gh api -XPATCH repos/o/r"), "ask");
});

Deno.test("gh api checks substitutions, malformed syntax and wrapper limits", () => {
  for (
    const cmd of [
      'echo "$(gh api --method DELETE repos/o/r)"',
      'echo "`gh api --method DELETE repos/o/r`"',
      "unknown-wrapper gh api --method DELETE repos/o/r",
      "bash -lc 'gh api --method DELETE repos/o/r",
      "env ".repeat(30) + "gh api --method DELETE repos/o/r",
      "eval ".repeat(10) + "gh api --method DELETE repos/o/r",
    ]
  ) assertEquals(checkGhApi(cmd), "deny", cmd);
  assertEquals(checkGhApi('bash -lc "gh api repos/o/r"'), "allow");
  assertEquals(checkGhApi('bash -lc "echo hello"'), "allow");
  assertEquals(checkGhApi("env -u"), "allow");
  assertEquals(checkGhApi('bash -lc "gh api repos/o/r -f title=test"'), "ask");
  // gh's {owner}/{repo}/{branch} placeholders reach the positional reader as one endpoint.
  assertEquals(checkGhApi("gh api repos/{owner}/{repo}/issues -f title=test"), "ask");
  assertEquals(checkGhApi("gh api repos/{owner}/{repo}/issues/1/labels"), "allow");
  assertEquals(checkGhApi("gh api repos/{owner}/{repo}/branches/{branch}"), "allow");
  assertEquals(checkGhApi("gh api repos/${OWNER}/r/issues -f title=test"), "ask");
  assertEquals(
    ghApiVerdict("gh api repos/{owner}/{repo}/issues/9/dependencies/blocked_by -F issue_id=1"),
    { decision: "deny", link: "block-issue" },
  );
  // Brace expansions still retain the visible dependency path.
  assertEquals(
    ghApiVerdict("gh api -X POST repos/o/r/issues/{1,2}/dependencies/blocked_by -F issue_id=1"),
    { decision: "deny", link: "block-issue" },
  );
});

Deno.test("quoted JSON examples are data even beside brace expansions", () => {
  for (
    const cmd of [
      `printf '%s\\n' '{"note":"gh api --method DELETE repos/o/r/issues/1"}'`,
      `printf '%s' '{"example":"gh api -X POST repos/o/r/issues/1/dependencies/blocked_by"}'`,
      `echo "{\\"method\\":\\"DELETE\\",\\"cmd\\":\\"gh api repos/o/r\\"}"`,
      `gh api repos/o/r/issues --jq '.[] | {number, title}'`,
      `gh issue view 1 --json body --jq '{body}' # gh api -X DELETE repos/o/r`,
    ]
  ) assertEquals(ghApiVerdict(cmd), { decision: "allow" }, cmd);
  // A brace expansion in one command never reclassifies quoted data in another.
  for (
    const cmd of [
      `printf '%s\\n' '{"note":"gh api --method DELETE repos/o/r/issues/1"}' && mkdir -p out/{a,b}`,
      `mkdir -p out/{a,b}; printf '%s' '{"x":"gh api -X POST repos/o/r/issues/1/dependencies/blocked_by"}'`,
      `touch f{1,2}.txt | echo '{"cmd":"gh api -XDELETE repos/o/r"}'`,
      `mkdir -p out/{a,b} && gh api repos/o/r/issues/1/dependencies/blocked_by`,
    ]
  ) assertEquals(ghApiVerdict(cmd), { decision: "allow" }, cmd);
  // ...while the gh api call that carries the brace is still judged, on its own text.
  assertEquals(
    ghApiVerdict(
      `printf '%s' '{"a":1}' && gh api -X DELETE repos/o/r/issues/{1,2}/dependencies/blocked_by/3`,
    ),
    { decision: "deny", link: "unblock-issue" },
  );
  assertEquals(
    checkGhApi(`mkdir -p out/{a,b} && gh api repos/o/r/issues/{1,2}/labels -f name=x`),
    "ask",
  );
  // A real write that reads its JSON body from a quoted example is still judged as a write.
  assertEquals(
    ghApiVerdict(
      `echo '{"issue_id":1}' | gh api repos/o/r/issues/9/dependencies/blocked_by --input -`,
    ),
    { decision: "deny", link: "block-issue" },
  );
  assertEquals(checkGhApi(`gh api repos/o/r/issues -X POST --input - <<< '{"title":"x"}'`), "ask");
});

Deno.test("gh api CLI accepts the alternate payload and runner refuses malformed input", async () => {
  const alternate = await runHook(
    "",
    {},
    JSON.stringify({
      toolCall: { args: { CommandLine: "env gh api --method DELETE repos/o/r" } },
    }),
  );
  assertEquals(alternate.code, 2);
  assertEquals(alternate.stderr.includes("BLOCKED (gh api guard)"), true);
  for (const input of ["{", '{"tool_input":{"command":42}}']) {
    const res = await runHook("", {}, input);
    assertEquals(res.code, 2, input);
    assertEquals(res.stderr.includes("gh-api-guard"), true, input);
  }
});

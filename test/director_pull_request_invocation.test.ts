import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { codexSkillCall } from "../hooks/lib/codex_session_reader.ts";
import { invocationMatchesScope, unsupportedEpicRepository } from "../src/director/invocation.ts";
import {
  parsePullRequestInvocation,
  PullRequestRefusal,
  pullRequestScopeFor,
} from "../src/director/pull_request_invocation.ts";
import type { RunRecord, RunScope } from "../src/director/record.ts";
import { resumeRun, startRun } from "../src/director/run.ts";
import { listRuns } from "../src/director/store.ts";
import { ACTIVE_REPOS } from "../src/shared/repos.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  URGENT_SCOPE,
  withDirectorFixture,
} from "./support/director_fixture.ts";

const TOOLS = "WebJamApps/web-jam-tools";
const LIST = `https://github.com/${TOOLS}/pulls`;
/** Josh's two reported messages, complete, from Appendix A of the design (D-40 and D-41). */
const REPORTED = [
  `$director ${LIST} start from oldest to newest please`,
  "$director prs WebJamApps/web-jam-tools --- work oldest to newest -- I have the other session " +
  "fixing this stupid requirement for exact phrasing to get you to work them",
];
const REMARK = "I have the other session fixing this stupid requirement";

const said = (message: string): string => {
  const call = codexSkillCall(message);
  assert(call, message);
  assertEquals(call.name, "director");
  return call.arguments;
};
const PRS: RunScope = { kind: "prs", repository: TOOLS, goal: "PRs" };
const ORDERED: RunScope = { ...PRS, order: "oldest-first" };
const TOOLS_URGENT: RunScope = { kind: "urgent", repository: TOOLS, goal: "Urgent" };

const ORDERED_REQUESTS = [
  ...REPORTED,
  "$director prs Web Jam Tools — oldest first",
  "$director prs WebJamApps/web-jam-tools work oldest to newest",
  "$director prs WebJamApps/web-jam-tools\nwork oldest to newest",
  "$director prs web-jam-tools work oldest\nto newest",
  "$director prs web-jam-tools oldest first",
  "$director prs web-jam-tools oldest-first",
  "$director prs web-jam-tools--oldest first",
  "$director prs web-jam-tools - oldest first",
  "$director prs web-jam-tools, oldest first, please.",
  "$director prs web-jam-tools. Please start with the oldest pull request",
  "$director prs web-jam-tools in order, from the oldest to the most recent, thanks!",
  "$director prs web-jam-tools could you work them oldest one first?",
  "$director prs in the Web Jam Tools repo beginning from the earliest",
  `$director work on ${LIST}, oldest first`,
  `$director <${LIST}> oldest first`,
  "$director, work the Web Jam Tools pull requests oldest first",
  "$director work the open pull requests in web-jam-tools oldest first",
  `$director prs web-jam-tools oldest first\n${REMARK}`,
  `$director prs web-jam-tools oldest first because ${REMARK}`,
  "$director prs web-jam-tools oldest first (another Codex session is fixing the wording)",
  "$director prs web-jam-tools oldest first -- I’m fixing the wording in a separate terminal",
  "$director prs web-jam-tools start with the oldest first",
  "$director prs web-jam-tools let's start with the oldest and work to the newest",
  "$director prs web-jam-tools go ahead and sort oldest first",
  "$director prs web-jam-tools from the oldest one to the newest one",
  "$director prs web-jam-tools start with the oldest\npull request",
  "$director prs web-jam-tools work on them, starting from the oldest",
  "$director prs web-jam-tools, handle all of the open pull requests in oldest to newest order",
  "$director prs web-jam-tools oldest first\n\nThe other Claude session is still working on this.",
  "$director all open pull requests in web-jam-tools from the oldest PR to the newest PR",
];

const UNORDERED_REQUESTS = [
  "$director prs web-jam-tools",
  "$director prs WebJamApps/web-jam-tools",
  "$director prs webjamapps/WEB JAM TOOLS",
  "$director prs webjamtools.",
  `$director ${LIST}`,
  `$director ${LIST}/`,
  `$director prs ${LIST}`,
  "$director please work on all open pull requests in web-jam-tools",
  "$director prs web-jam-tools please work on all of them",
  `$director prs web-jam-tools -- ${REMARK}`,
  "$director prs web-jam-tools -- I have another session open",
  "$director prs web-jam-tools -- there's another terminal running",
];

/** Each request with the part its refusal must name. */
const REFUSED: [string, string][] = [
  ["$director prs web-jam-tools --- oldest first -- cancel", "stop or cancel"],
  ["$director prs web-jam-tools oldest first -- never mind", "stop or cancel"],
  ["$director prs web-jam-tools -- don’t start yet", "stop or cancel"],
  ["$director prs web-jam-tools -- only drafts", '"only drafts"'],
  ["$director prs web-jam-tools -- also web-jam-back", "WebJamApps/web-jam-back as well as"],
  ["$director prs web-jam-tools and Web Jam Back", "WebJamApps/web-jam-back as well as"],
  ["$director prs web-jam-tools oldest first -- newest first", "conflicting orders"],
  ["$director prs web-jam-tools newest to oldest first", "conflicting orders"],
  ["$director prs web-jam-tools newest-first", "not the newest first"],
  ["$director prs web-jam-tools start from the latest", "not the newest first"],
  ["$director prs web-jam-tools do not go oldest first", '"do not go oldest first"'],
  ["$director prs web-jam-tools work the oldest one", '"work the oldest one"'],
  ["$director prs web-jam-tools first one", '"first one"'],
  ["$director prs web-jam-tools oldest first by Opus", '"oldest first by Opus"'],
  ["$director prs web-jam-tools label:bug", '"label:bug"'],
  // A limit beside or inside the order.
  ["$director prs web-jam-tools oldest first, do one", '"do one"'],
  ["$director prs web-jam-tools do one, oldest first", '"do one"'],
  ["$director prs web-jam-tools oldest first, one PR", '"one PR"'],
  ["$director prs web-jam-tools oldest first -- take one", '"take one"'],
  ["$director prs web-jam-tools oldest first do one", '"oldest first do one"'],
  ["$director prs web-jam-tools work one, oldest first", '"work one"'],
  ["$director prs web-jam-tools start with the oldest, then do one", '"then do one"'],
  ["$director prs web-jam-tools work the oldest one and then the newest one", "Director cannot"],
  ["$director prs web-jam-tools oldest two first", '"oldest two first"'],
  ["$director prs web-jam-tools oldest to newest, one", '"one"'],
  ["$director prs web-jam-tools oldest to newest one", '"oldest to newest one"'],
  ["$director prs web-jam-tools oldest to newest\none", '"one"'],
  ["$director prs web-jam-tools oldest to newest -one", '"oldest to newest -one"'],
  ["$director prs web-jam-tools start with the oldest, one PR", '"one PR"'],
  ["$director prs web-jam-tools oldest first (dry run)", '"dry run"'],
  // Two orders, whichever comes first.
  ["$director prs web-jam-tools start with the newest, oldest first", "conflicting orders"],
  ["$director prs web-jam-tools oldest first, start with the newest", "conflicting orders"],
  ["$director prs web-jam-tools start with the oldest, newest first", "conflicting orders"],
  ["$director prs web-jam-tools begin at the latest\nearliest first", "conflicting orders"],
  ["$director prs web-jam-tools start with the newest oldest first", "conflicting orders"],
  ["$director prs web-jam-tools oldest to newest -- newest to oldest", "conflicting orders"],
  ["$director prs web-jam-tools work newest to oldest", "not the newest first"],
  // An instruction beside or inside the remark about another session.
  ...["just list them", "stand down", "hold", "do one", "leave them", "review only"].flatMap(
    (order): [string, string][] => [
      [`$director prs web-jam-tools -- I have another session working on this, ${order}`, order],
      [`$director prs web-jam-tools -- I have another session working on this ${order}`, order],
      [`$director prs web-jam-tools -- the other session is running, ${order}`, order],
      [`$director prs web-jam-tools -- the other session is running ${order}`, order],
      [`$director prs web-jam-tools -- the other session is running so ${order}`, order],
      [`$director prs web-jam-tools -- ${order}, the other session is running`, order],
      [`${REPORTED[1]}, ${order}`, order],
      [`${REPORTED[1]} ${order}`, order],
    ],
  ),
  // An Epic in a qualifier does not make it an Epic request.
  [
    "$director pull requests for Web Jam Tools -- only those linked to this epic",
    '"only those linked to this epic"',
  ],
  ["$director prs web-jam-tools for epic 2352", '"for epic 2352"'],
  ["$director the Web Jam Tools pull requests linked to the epic", '"linked to the epic"'],
  ["$director work on all open pull requests in web-jam-tools for the epic", '"for the epic"'],
  ["$director pull requests in epic 2352", "Which repository do you mean?"],
  ["$director every open pull request in web-jam-tools for this epic", "does not name"],
  ["$director review the pull requests in web-jam-tools for this epic", "does not name"],
  ["$director only the pull requests for the epic", "does not name"],
  ["$director just the PRs linked to this epic", "does not name"],
  [`$director ${LIST} ${LIST}`, "second link"],
  ["$director prs web-jam-tools -- let the other session do half", "let the other session"],
  ["$director prs web-jam-tools -- I want another session to do it", "I want another session"],
  ["$director prs web-jam-tools -- the other session has #5", "the other session has #5"],
  ["$director prs web-jam-tools -- the other session has the drafts", "has the drafts"],
  ["$director prs web-jam-tools -- the other session is busy, fix it", "Director cannot apply"],
  ["$director prs web-jam-tools -- the other session isn't done", "isn't done"],
  ["$director https://github.com/WebJamApps/web-jam-tools/pull/1", "single pull request"],
  [`$director ${LIST}?q=is%3Adraft`, "filters the pull request list"],
  [`$director ${LIST}#top`, "filters the pull request list"],
  [
    "$director https://github.com.example.org/WebJamApps/web-jam-tools/pulls",
    "is not a repository",
  ],
  [
    "$director https://github.com@example.org/WebJamApps/web-jam-tools/pulls",
    "is not a repository",
  ],
  ["$director http://github.com/WebJamApps/web-jam-tools/pulls", "is not a repository"],
  ["$director github.com/WebJamApps/web-jam-tools/pulls", "is not a repository"],
  ["$director https://github.com/WebJamApps/web-jam-tools/pulls/josh", "is not a repository"],
  ["$director https://github.com/WebJamApps/pulls", "is not a repository"],
  ["$director https://github.com/Other/web-jam-tools/pulls", "Other/web-jam-tools is not one"],
  ["$director https://github.com/WebJamApps/unknown/pulls", "WebJamApps/unknown is not one"],
  ["$director prs Other/web-jam-tools", "Which repository do you mean?"],
  ["$director prs web jam", "Which repository do you mean?"],
  ["$director prs web-jam-tools-extra", "Which repository do you mean?"],
  ["$director prs", "Which repository do you mean?"],
  ["$director web-jam-tools", "does not name a repository's pull requests"],
  ["$director cancel prs web-jam-tools", "does not name a repository's pull requests"],
  ["$director you typed: `$director prs web-jam-tools`", "quotes another Director command"],
  ["$director prs web-jam-tools -- then /director resume", "quotes another Director command"],
];

for (const message of ORDERED_REQUESTS) {
  Deno.test(`an ordered request is understood: ${message}`, () => {
    assertEquals(parsePullRequestInvocation(said(message)), {
      repository: TOOLS,
      order: "oldest-first",
    });
    assertEquals(invocationMatchesScope(said(message), ORDERED), true);
    for (const other of [PRS, TOOLS_URGENT, EPIC_SCOPE]) {
      assertEquals(invocationMatchesScope(said(message), other), false);
    }
  });
}

for (const message of UNORDERED_REQUESTS) {
  Deno.test(`a request without an order is understood: ${message}`, () => {
    assertEquals(parsePullRequestInvocation(said(message)), { repository: TOOLS });
    assertEquals(invocationMatchesScope(said(message), PRS), true);
    for (const other of [ORDERED, TOOLS_URGENT, EPIC_SCOPE]) {
      assertEquals(invocationMatchesScope(said(message), other), false);
    }
  });
}

for (const [message, reason] of REFUSED) {
  Deno.test(`a request that Director cannot follow exactly is refused: ${message}`, () => {
    assertThrows(() => parsePullRequestInvocation(said(message)), PullRequestRefusal, reason);
    for (const scope of [PRS, ORDERED, TOOLS_URGENT]) {
      assertEquals(invocationMatchesScope(said(message), scope), false);
    }
    // Naming only a repository leaves an Epic request open to a description.
    if (message !== "$director web-jam-tools") {
      assertEquals(invocationMatchesScope(said(message), EPIC_SCOPE), false);
    }
  });
}

Deno.test("every supported repository is found by its spoken name", () => {
  for (const repo of ACTIVE_REPOS) {
    const spoken = repo.replaceAll("-", " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    for (const name of [repo, spoken, repo.toUpperCase(), `WebJamApps/${repo}`]) {
      assertEquals(parsePullRequestInvocation(`prs ${name} oldest first`), {
        repository: `WebJamApps/${repo}`,
        order: "oldest-first",
      });
    }
  }
});

Deno.test("a short repository name works in the Urgent and Epic modes", () => {
  for (const name of ["Web Jam Back", "web-jam-back", "in WebJamApps/web jam back"]) {
    assertEquals(invocationMatchesScope(`urgent issues ${name}`, URGENT_SCOPE), true);
    assertEquals(invocationMatchesScope(`urgent issues ${name}`, TOOLS_URGENT), false);
    assertEquals(invocationMatchesScope(`epic ${name}`, EPIC_SCOPE), false);
    assertEquals(invocationMatchesScope(`epic 2352 ${name}`, EPIC_SCOPE), false);
  }
  assertEquals(invocationMatchesScope("urgent issues Web Jam Back only bugs", URGENT_SCOPE), false);
  assertEquals(invocationMatchesScope("epic 2352 in Web Jam Tools", EPIC_SCOPE), true);
  assertEquals(invocationMatchesScope("the epic Web Jam Tools coordination", EPIC_SCOPE), true);
});

Deno.test("an Epic can still be described by the pull requests it concerns", () => {
  for (
    const args of [
      "work on the epic about pull request reviews in web-jam-tools",
      `epic for https://github.com/${TOOLS}/pull/2442`,
      "Director pull request repairs",
      "the pull request review epic in web-jam-tools",
      "work on the pull request epic",
      "the epic for pull requests in web-jam-tools",
    ]
  ) assertEquals(invocationMatchesScope(args, EPIC_SCOPE), true, args);
  assertEquals(invocationMatchesScope(`epic ${LIST}`, EPIC_SCOPE), false);
});

Deno.test("an Epic request keeps the owner and repository that Josh typed", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const start = () => directorCommand(["start-epic", TOOLS, "2352", "Epic"], { director });
    for (
      const [args, named] of [
        ["epic 2352 in Other/web-jam-tools", "Other/web-jam-tools"],
        ["epic #2352 in the Other/Web-Jam-Tools repo", "Other/Web-Jam-Tools"],
        ["epic 2352, Other/web-jam-tools", "Other/web-jam-tools"],
        ["please work on epic 2352 in Other/web-jam-tools.", "Other/web-jam-tools"],
        ["the Other/web-jam-tools epic about the coordinator", "Other/web-jam-tools"],
        ["epic 2352 in https://github.com/Other/web-jam-tools", "Other/web-jam-tools"],
        ["epic 2352 in WebJamApps/unknown", "WebJamApps/unknown"],
        ["epic 2352 Other/unknown", "Other/unknown"],
        ["epic in Other/unknown about reviews", "Other/unknown"],
        ["epic 2352 in unknown-repo", "unknown-repo"],
        ["epic 2352 from Other/unknown", "Other/unknown"],
        ["epic 2352 at github.com/Other/web-jam-tools", "Other/web-jam-tools"],
        ["epic 2352 in the backend repo", "backend repo"],
        ["epic Other/web-jam-tools#2352", "Other/web-jam-tools"],
        ["epic 2352 in web-jam-tools-extra, please", "web-jam-tools-extra"],
        ["epic 2352 in Web Jam Toolbox", "Web Jam Toolbox"],
      ]
    ) {
      assertEquals(unsupportedEpicRepository(args), named, args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), false, args);
      await fx.invocation(SESSION_A, args);
      await assertRejects(start, Error, `Which repository do you mean? Director does not`, args);
    }
    assertEquals(await listRuns(director), []);
    for (
      const args of [
        "epic 2352",
        "epic 2352 in web-jam-tools",
        "epic 2352 in the WebJamApps/web-jam-tools repo",
        "epic 2352 in webjamapps/WEB-JAM-TOOLS, please",
        "epic 2352 in https://github.com/WebJamApps/web-jam-tools",
        "epic https://github.com/WebJamApps/web-jam-tools/issues/2352",
        "epic 2352 in https://github.com/WebJamApps/web-jam-tools/issues/2352",
        "epic WebJamApps/web-jam-tools#2352",
        "epic 2352 in order, one at a time",
        "epic 2352 for the CI/CD cleanup",
        "epic 2352 in the design document",
        "epic 2352 on CI/CD cleanup",
        "epic CI/CD cleanup in the coordinator",
        "the epic in the design about src/director and tests",
        "epic for ~/WebJamApps/web-jam-tools hooks",
      ]
    ) {
      assertEquals(unsupportedEpicRepository(args), undefined, args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), true, args);
    }
  }));

Deno.test("a quoted transcript or discussion is not a request", () => {
  for (const message of REPORTED) {
    for (const quoted of [`> ${message}`, `"${message}"`, `Why did ${message} fail?`]) {
      assertEquals(codexSkillCall(quoted), null);
    }
    const discussed = said(`$director look at this transcript:\n${message}`);
    for (const scope of [PRS, ORDERED, EPIC_SCOPE, TOOLS_URGENT]) {
      assertEquals(invocationMatchesScope(discussed, scope), false);
    }
  }
});

Deno.test("the command cannot change the repository Josh named", () => {
  assertEquals(pullRequestScopeFor(TOOLS, "PRs", said(REPORTED[0])), ORDERED);
  assertThrows(
    () => pullRequestScopeFor("WebJamApps/web-jam-back", "PRs", said(REPORTED[0])),
    PullRequestRefusal,
    "names WebJamApps/web-jam-tools but the command names WebJamApps/web-jam-back",
  );
});

for (const message of REPORTED) {
  Deno.test(`one message starts one run in Josh's order: ${message}`, () =>
    withDirectorFixture(async (fx) => {
      await fx.session(SESSION_A);
      await fx.invocation(SESSION_A, said(message));
      const director = fx.options(SESSION_A);
      const run = await directorCommand(["start-prs", TOOLS, "PRs"], { director }) as RunRecord;
      assertEquals(run.scope, ORDERED);
      // Another spelling, order or session does not start a second run for the repository.
      await fx.session(SESSION_B);
      for (const again of [`prs Web Jam Tools`, LIST, "prs web-jam-tools oldest first"]) {
        await fx.invocation(SESSION_B, again);
        await assertRejects(
          () => directorCommand(["start-prs", TOOLS, "PRs"], { director: fx.options(SESSION_B) }),
          Error,
          "already coordinates Pull requests in WebJamApps/web-jam-tools",
        );
      }
      await fx.invocation(SESSION_B, `resume ${run.runId}`);
      const resumed = await resumeRun(run.runId, fx.options(SESSION_B));
      assert(resumed.kind === "resumed");
      assertEquals(resumed.record.scope, ORDERED);
      assertEquals((await listRuns(director)).length, 1);
    }));
}

Deno.test("a refused request starts nothing in any mode", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    for (const [message, reason] of REFUSED) {
      if (message === "$director web-jam-tools") continue;
      await fx.invocation(SESSION_A, said(message));
      await assertRejects(
        () => directorCommand(["start-prs", TOOLS, "PRs"], { director }),
        Error,
        reason,
      );
      for (
        const other of [
          ["start-urgent", TOOLS, "Urgent"],
          ["start-epic", TOOLS, "2352", "Epic"],
        ]
      ) await assertRejects(() => directorCommand(other, { director }), Error);
    }
    assertEquals(await listRuns(director), []);
  }));

Deno.test("a request that changes while the run is being claimed starts nothing", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    await fx.invocation(SESSION_A, said(REPORTED[1]));
    const options = fx.options(SESSION_A);
    const { readDirectorInvocation } = await import("../src/director/invocation.ts");
    let reads = 0;
    await assertRejects(
      () =>
        startRun(ORDERED, {
          ...options,
          readInvocation: async (identity, given) => {
            if (++reads === 2) await fx.invocation(SESSION_A, "prs web-jam-back oldest first");
            return await readDirectorInvocation(identity, given);
          },
        }),
      Error,
      "changed while waiting",
    );
    assertEquals(await listRuns(options), []);
  }));

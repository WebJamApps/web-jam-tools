import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { directorCommand } from "../scripts/director.ts";
import { codexSkillCall } from "../hooks/lib/codex_session_reader.ts";
import { epicRepositories, invocationMatchesScope } from "../src/director/invocation.ts";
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
  "$director review all PRs in web-jam-tools",
  "$director please review all of the open pull requests in web-jam-tools",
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
  ["$director review all PRs in web-jam-tools for this epic", '"for this epic"'],
  ["$director review all PRs in web-jam-tools, review only", '"review only"'],
  ["$director review all my PRs in web-jam-tools", '"my" can mean only some'],
  ["$director review PRs in web-jam-tools", "does not name"],
  ["$director review all PRs", "Which repository do you mean?"],
  ["$director only the pull requests for the epic", "does not name"],
  ["$director just the PRs linked to this epic", "does not name"],
  // An Epic, or a label with that name, that filters the list does not describe an Epic.
  ["$director pull requests labeled epic in web-jam-tools", "Which repository do you mean?"],
  ["$director pull requests WebJamTools epic 2352 only", '"epic 2352 only"'],
  ["$director the Web Jam Tools pull requests epic 2352 only", '"epic 2352 only"'],
  ["$director pull requests in web-jam-tools labeled epic", '"labeled epic"'],
  ["$director the pull requests tagged epic", "Which repository do you mean?"],
  ["$director pull requests epic 2352", "Which repository do you mean?"],
  ["$director pull request labeled epic in web-jam-tools", "does not name"],
  ["$director the pull request linked to epic 2352", "does not name"],
  ["$director only pull requests labeled epic", "does not name"],
  ["$director just the PRs marked epic 2352", "does not name"],
  ["$director epic pull requests in web-jam-tools", "does not name"],
  ["$director epic 2352's pull requests", "does not name"],
  ["$director the epic’s open PRs in web-jam-tools", "does not name"],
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
});

Deno.test("an Epic can still be described by the pull requests it concerns", () => {
  for (
    const args of [
      "work on the epic about pull request reviews in web-jam-tools",
      "the Director pull request repairs epic",
      "the pull request review epic in web-jam-tools",
      "work on the pull request epic",
      "work on the epic for pull requests in web-jam-tools",
      "the pull request review epic",
      "the pull request review and repair epic",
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
        ["epic 2352 in the web-jam-tools-extra", "web-jam-tools-extra"],
        ["epic 2352 for the web-jam-tools-extra", "web-jam-tools-extra"],
        ["epic 2352 web-jam-tools-extra", "web-jam-tools-extra"],
        ["epic 2352 in the web-jam-toolbox", "web-jam-toolbox"],
        ["the epic about reviews in web-jam-tools-extra", "web-jam-tools-extra"],
        ["the epic about reviews in WebJamApps/unknown", "WebJamApps/unknown"],
      ]
    ) {
      assertEquals(epicRepositories(args).unsupported, named, args);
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
        "work on epic 2352 for the CI/CD cleanup",
        "work on the epic about src/director and tests",
        "work on the epic about a follow-up",
      ]
    ) {
      assertEquals(epicRepositories(args).unsupported, undefined, args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), true, args);
    }
    // These name no other repository, but Director does not know the rest of the wording.
    for (
      const args of [
        "epic 2352 in the design document",
        "epic 2352 on CI/CD cleanup",
        "epic CI/CD cleanup in the coordinator",
        "the epic in the design about src/director and tests",
        "epic for ~/WebJamApps/web-jam-tools hooks",
        "epic 2352 on the step-by-step guide",
      ]
    ) {
      assertEquals(epicRepositories(args).unsupported, undefined, args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), false, args);
    }
  }));

Deno.test("an Epic run starts only in the repository that the request names", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const back = "WebJamApps/web-jam-back";
    const start = () => directorCommand(["start-epic", TOOLS, "2352", "Epic"], { director });
    for (
      const args of [
        `epic 2352 in https://github.com/${back}`,
        `epic 2352 in https://github.com/${back}.git`,
        `epic 2352 in https://github.com/${back}/tree/dev`,
        "please work on epic 2352 in Web Jam Back",
        `epic 2352 from ${back}`,
        "epic 2352 for web-jam-back",
        "epic 2352: web-jam-back",
        "epic 2352 — Web Jam Back",
        "epic 2352 (web-jam-back)",
        "epic 2352\nin web-jam-back",
        `epic 2352 please https://github.com/${back}`,
        `epic http://github.com/${back}/issues/2352`,
        `epic github.com/${back}/issues/2352`,
        `epic 2352 (${back}#2352)`,
        "the Web Jam Back epic 2352",
        "in web-jam-back, work on epic 2352",
      ]
    ) {
      assertEquals(epicRepositories(args), { named: [back] }, args);
      assertEquals(invocationMatchesScope(args, { ...EPIC_SCOPE, repository: back }), true, args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), false, args);
      await fx.invocation(SESSION_A, args);
      await assertRejects(start, Error, `names ${back} but the command names ${TOOLS}`, args);
    }
    // Two repositories, or another Epic's number behind a polite opening or an unusual link.
    for (
      const [args, reason] of [
        ["epic 2352 in web-jam-tools and web-jam-back", `names ${back}`],
        ["epic 2352 in the web-jam-tools repo, JaMmusic", "names WebJamApps/JaMmusic"],
        ["please work on epic 2999 in web-jam-tools", "names Epic 2999"],
        [`epic http://github.com/${TOOLS}/issues/99`, "names Epic 99"],
        ["epic 2352 (Other/unknown#2352)", "Nothing was started"],
        ["epic 2352 that lives in web-jam-back", `names ${back}`],
        ["the coordinator epic (web-jam-tools#99)", "names Epic 99"],
        ["please work on urgent issues in web-jam-tools", "contradicts this run"],
      ]
    ) {
      await fx.invocation(SESSION_A, args);
      await assertRejects(start, Error, reason, args);
    }
    assertEquals(await listRuns(director), []);

    const matching = `please work on epic 2352 in https://github.com/${TOOLS}`;
    for (
      const args of [
        matching,
        "epic 2352 from WebJamApps/web-jam-tools",
        "the Web Jam Tools epic 2352",
      ]
    ) {
      assertEquals(epicRepositories(args), { named: [TOOLS] }, args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), true, args);
    }
    await fx.invocation(SESSION_A, matching);
    const run = await start() as RunRecord;
    assertEquals(run.scope, { kind: "epic", repository: TOOLS, epic: 2352, goal: "Epic" });
    assertEquals((await listRuns(director)).length, 1);
  }));

Deno.test("an Epic request that offers a choice of repositories starts nothing", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    const start = () => directorCommand(["start-epic", TOOLS, "2352", "Epic"], { director });
    const back = "WebJamApps/web-jam-back";
    for (
      const args of [
        "the Web Jam Tools or Web Jam Back epic 2352",
        "the Web Jam Back or Web Jam Tools epic 2352",
        "either web-jam-tools or web-jam-back epic 2352",
        "the new Web Jam Back epic 2352",
        "my Web Jam Back epic 2352",
        "epic 2352 in web-jam-tools or web-jam-back",
        "epic 2352 in either web-jam-tools or web-jam-back",
        "epic 2352 in web-jam-tools and/or web-jam-back",
        "epic 2352 in web-jam-tools (or web-jam-back)",
        "epic 2352 in web-jam-tools as well as web-jam-back",
        "epic 2352 in web-jam-tools / web-jam-back",
        "epic 2352 in Web Jam Tools and WebJamApps/Web Jam Back",
        "the web-jam-tools epic 2352 in web-jam-back",
        "the web-jam-back epic 2352 in web-jam-tools",
        "the epic about reviews in web-jam-tools or web-jam-back",
      ]
    ) {
      assert(epicRepositories(args).named.includes(back), args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), false, args);
      await fx.invocation(SESSION_A, args);
      await assertRejects(start, Error, `names ${back} but the command names ${TOOLS}`, args);
    }
    for (
      const [args, named] of [
        ["epic 2352 in web-jam-tools or web-jam-tools-extra", "web-jam-tools-extra"],
        ["epic 2352 in web-jam-tools and web-jam-tools-extra", "web-jam-tools-extra"],
        ["epic 2352 in web-jam-tools-extra or web-jam-tools", "web-jam-tools-extra"],
        ["the web-jam-tools or web-jam-tools-extra epic 2352", "web-jam-tools-extra"],
        ["the web-jam-tools-extra or web-jam-tools epic 2352", "web-jam-tools-extra"],
        ["epic 2352 in web-jam-tools or Other/unknown", "Other/unknown"],
        ["epic 2352 in web-jam-tools and Other/unknown", "Other/unknown"],
        ["epic 2352 in web-jam-tools or the backend", "backend"],
        ["epic 2352 in web-jam-tools and the backend repo", "backend repo"],
        ["the web-jam-tools or backend epic 2352", "backend"],
        ["the backend or web-jam-tools epic 2352", "backend"],
        ["epic 2352 for the backend or web-jam-tools", "backend or web-jam-tools"],
        ["the epic about reviews in web-jam-tools or web-jam-tools-extra", "web-jam-tools-extra"],
        // An explicit owner belongs to the whole spoken name.
        ["the Other/Web Jam Tools epic 2352", "Other/Web Jam Tools"],
        ["the Other/web-jam-tools epic 2352", "Other/web-jam-tools"],
        ["the Other / Web Jam Tools epic 2352", "Other/Web Jam Tools"],
        ["epic 2352 in Other/Web Jam Tools", "Other/Web Jam Tools"],
        ["epic 2352 in https://github.com/Other/Web Jam Tools", "Other/Web Jam Tools"],
        ["epic 2352 in web-jam-tools and Other/Web Jam Back", "Other/Web Jam Back"],
        ["epic 2352 in web-jam-tools or Other/Web Jam Tools", "Other/Web Jam Tools"],
        ["the web-jam-tools and Other/Web Jam Tools epic 2352", "Other/Web Jam Tools"],
        ["the epic about reviews in Other/JaM music", "Other/JaM music"],
        ["epic 2352 in WebJamApps/unknown", "WebJamApps/unknown"],
        // An owner is compared whole, however it is written.
        ["the Other-WebJamApps/web-jam-tools epic 2352", "Other-WebJamApps/web-jam-tools"],
        ["the Other-WebJamApps/Web Jam Tools epic 2352", "Other-WebJamApps/Web Jam Tools"],
        ["epic 2352 in Other.WebJamApps/web-jam-tools", "Other.WebJamApps/web-jam-tools"],
        ["epic 2352 in WebJamApps-Other/Web Jam Tools", "WebJamApps-Other/Web Jam Tools"],
        ["epic 2352: Other_WebJamApps/web-jam-tools", "Other_WebJamApps/web-jam-tools"],
        ["the gitlab.com/WebJamApps/Web Jam Tools epic", "gitlab.com/WebJamApps/Web Jam Tools"],
      ]
    ) {
      assertEquals(epicRepositories(args).unsupported, named, args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), false, args);
      await fx.invocation(SESSION_A, args);
      await assertRejects(start, Error, `does not support "${named}"`, args);
    }
    assertEquals(await listRuns(director), []);
    for (
      const args of [
        "epic 2352 in web-jam-tools, one or two issues at a time",
        "the web-jam-tools epic 2352 in web-jam-tools",
        "the WebJamApps/Web Jam Tools epic 2352",
        "the Web Jam Apps/Web Jam Tools epic 2352",
        "epic 2352 in WebJamApps/Web Jam Tools",
        "epic 2352 in Web Jam Apps/Web Jam Tools",
        "epic 2352 in ~/WebJamApps/web-jam-tools",
        "my epic 2352 in web-jam-tools",
        "my web-jam-tools epic 2352",
      ]
    ) {
      assertEquals(epicRepositories(args), { named: [TOOLS] }, args);
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), true, args);
    }
    assertEquals(invocationMatchesScope("my epic 2352", EPIC_SCOPE), true);
  }));

Deno.test("an Epic request that numbers another Epic starts nothing", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    for (
      const args of [
        "epic 2352 or #7",
        "epic 2352 or 7",
        "epic 2352 or #17",
        "epics #2352, #2999 in web-jam-tools",
        "epics 2352, 2999 and 2352 in web-jam-tools",
        "epic 2352 and epic 2999 in web-jam-tools",
        "epics 2352 and 2999 in web-jam-tools",
        "epics 2352/2999",
        "epics 2352-2360",
        "epic 2352 (or #7)",
        "epic 2352 (#7)",
        "epic 2352 or the #7",
        "epic 2352; #7",
        "epic number 2999 child issues in Web Jam Tools",
        "epic 2999 issues in web-jam-tools",
        "epic 2999 issues at a time",
        "epic 2352 and 2999 child issues",
        "epic #2352, 10 issues at a time, or #2999",
        "epic 2352, 10 issues at a time, or 2999",
        "epic 2352, 3 workers, and 2999",
        "epic 2352 in web-jam-tools and 2999",
        "epic 2352 in the Web Jam Tools repo, #2999",
        "epic 2352 with high effort, or #7",
        "epic 2352, or maybe 2999",
        "epic 2352 at full speed or maybe 2999",
        "epic number 2999",
        "epic: 2999",
        "the #2999 epic",
        "the 2352 and 2999 epics",
      ]
    ) {
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), false, args);
      await fx.invocation(SESSION_A, args);
      await assertRejects(
        () => directorCommand(["start-epic", TOOLS, "2352", "Epic"], { director }),
        Error,
        "Nothing was started",
        args,
      );
    }
    assertEquals(await listRuns(director), []);
    for (const count of [1, 2, 10, 100]) {
      for (
        const args of [
          `epic 2352 and ${count} issues at a time`,
          `epic 2352, ${count} at a time`,
          `epic 2352 in web-jam-tools, ${count} open issues at once`,
          `epic 2352 - ${count} workers`,
          `the Helium epic - ${count} issues at a time`,
          `epic 2352 child issues, ${count} in parallel`,
          `epic 2352, 1 or ${count} issues at a time`,
        ]
      ) assertEquals(invocationMatchesScope(args, EPIC_SCOPE), true, args);
    }
    for (
      const args of [
        "the 2352 epic",
        "epic number 2352",
        "epic: #2352",
        "epic number 2352 child issues in Web Jam Tools",
        "epic 2352 issues",
      ]
    ) {
      assertEquals(invocationMatchesScope(args, EPIC_SCOPE), true, args);
    }
  }));

Deno.test("words that ask for part of a list never start the whole list", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const director = fx.options(SESSION_A);
    for (
      const [args, word] of [
        ["please work on my urgent issues in web-jam-tools", "my"],
        ["my urgent issues in web-jam-tools", "my"],
        ["work all of our urgent issues in web-jam-tools", "our"],
        ["work on all our open urgent issues in web-jam-tools", "our"],
        ["please work on an urgent issue in web-jam-tools", "urgent issue"],
        ["work on that urgent issue in web-jam-tools", "urgent issue"],
        ["work on urgent issue web-jam-tools", "urgent issue"],
        ["please work on urgent issue in Web Jam Tools", "urgent issue"],
        ["urgent issue in web-jam-tools", "urgent issue"],
        ["open urgent issue in web-jam-tools", "urgent issue"],
      ]
    ) {
      for (const scope of [TOOLS_URGENT, EPIC_SCOPE, PRS]) {
        assertEquals(invocationMatchesScope(args, scope), false, args);
      }
      await fx.invocation(SESSION_A, args);
      await assertRejects(
        () => directorCommand(["start-urgent", TOOLS, "Urgent"], { director }),
        Error,
        word,
        args,
      );
    }
    for (
      const args of [
        "work my PRs in web-jam-tools",
        "please work on my open pull requests in web-jam-tools",
        "our pull requests in web-jam-tools, oldest first",
        "my PRs",
      ]
    ) {
      for (const scope of [TOOLS_URGENT, EPIC_SCOPE, PRS, ORDERED]) {
        assertEquals(invocationMatchesScope(args, scope), false, args);
      }
      assertThrows(
        () => parsePullRequestInvocation(args),
        Error,
        "can mean only some pull requests",
        args,
      );
    }
    assertEquals(await listRuns(director), []);
    for (
      const args of [
        "please work on all the open urgent issues in web-jam-tools",
        "could you work on every urgent issue in web-jam-tools",
        "work on all of the urgent issues in web-jam-tools",
        "every open urgent issue in web-jam-tools",
        "urgent issues",
        "urgent web-jam-tools",
      ]
    ) assertEquals(invocationMatchesScope(args, TOOLS_URGENT), true, args);
  }));

Deno.test("an Epic run starts only when every repository the request names is its own", () => {
  const own = ["web-jam-tools", "Web Jam Tools", TOOLS, "WebJamApps/Web Jam Tools"];
  own.push(`https://github.com/${TOOLS}`, "Web Jam Apps/Web Jam Tools", `~/${TOOLS}`);
  const other = ["web-jam-back", "Web Jam Back", "WebJamApps/Web Jam Back", "Other/web-jam-tools"];
  other.push("Other/Web Jam Tools", "github.com/Other/Web Jam Tools", "web-jam-tools-extra");
  other.push("Other-WebJamApps/Web Jam Tools", "gitlab.com/WebJamApps/web-jam-tools");
  const requests = (names: string) => [
    `epic 2352 in ${names}`,
    `epic 2352 for ${names}`,
    `the ${names} epic 2352`,
    `please work on that ${names} review epic`,
    `work on the epic about reviews in ${names}`,
  ];
  const expect = (args: string, starts: boolean) =>
    assertEquals(invocationMatchesScope(args, EPIC_SCOPE), starts, args);
  for (const name of own) for (const args of requests(name)) expect(args, true);
  for (const name of other) for (const args of requests(name)) expect(args, false);
  for (const mine of own) {
    for (const theirs of other) {
      for (const join of [" or ", " and ", ", ", " and/or ", " / ", " as well as ", " (or "]) {
        for (const args of requests(mine + join + theirs)) expect(args, false);
        for (const args of requests(theirs + join + mine)) expect(args, false);
      }
      expect(`the ${mine} epic 2352 in ${theirs}`, false);
      expect(`the ${theirs} epic 2352 in ${mine}`, false);
    }
  }
});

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
      // Another order does not start a second run for the repository.
      await fx.session(SESSION_B);
      for (const again of [`prs Web Jam Tools`, LIST]) {
        await fx.invocation(SESSION_B, again);
        await assertRejects(
          () => directorCommand(["start-prs", TOOLS, "PRs"], { director: fx.options(SESSION_B) }),
          Error,
          "already under way in a different order",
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

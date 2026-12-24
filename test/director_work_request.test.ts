import { assertEquals, assertStringIncludes } from "@std/assert";
import { WORKER_LABELS } from "../src/director/urgent_selection.ts";
import { asksToResume, epicRequestProblem } from "../src/director/work_request.ts";

const TOOLS = "WebJamApps/web-jam-tools";
const problem = (said: string, epic = 2352, repository = TOOLS) =>
  epicRequestProblem(said, { repository, epic });

/** Each line holds requests of one kind, separated by "|". "E" stands for "epic 2352". */
const phrases = (lines: string[]) =>
  lines.flatMap((line) => line.split("|")).map((text) =>
    text.trim().replace(/\bE\b/g, "epic 2352")
  );

Deno.test("a question, a report, a refusal or another instruction asks for no work", () => {
  for (
    const said of phrases([
      "is E done | will E run tonight | should we start E? | E? | work on E? | E still running | what about E | how's E",
      "do you know the status of E | can you get me the current status of E? | I want to know the status of E",
      "get me the status of E | an update on E | any news on E | E status | E: progress? | Helium E status report",
      "run a report on E | do a status check on E | work on a report about E | start with a status check of E",
      "take a look at E | finish reviewing the Helium epic | run diagnostics on E | go figure out E | go over E",
      "do not run E | please do not restart E | can you not run E | never run E | I do not want you to work on E",
      "work on E, but don't start it yet | E without starting yet | E, not today | E, but not now | don't touch E",
      "work on E? no | work on E, actually don't | work on the other epic, not E | nobody should work on E",
      "stop E | put E on hold | E on hold | E, hold off | E, please wait | E and stop | E, cancel it | E (paused)",
      "start cancelling E | shut down E | take E offline | finish up and stop E | go ahead and close E",
      "work on E later | start E tomorrow | run E after the holidays | start E when I say so",
      "E is done | E failed | the Helium epic failed last night | E can wait | E no longer matters | E blockers",
      "E in web-jam-tools status | E in web-jam-tools progress report | E in web-jam-tools is on hold | E issues left",
      "E in Web Jam Tools status | E in the web-jam-tools repo status | E for a status update | E in web-jam-tools later",
      "work on E, do not start any work yet | work on E, do not start a run | start E, scratch that | work on E, skip it",
      "work on E, I changed my mind | work on E, on second thought no | work on E, wrong epic | work on E, ignore me | work on E, don't create a run | work on E, call it off",
      "work on E, wait until Friday | work on E at 6pm | work on E, if CI passes | work on E, one moment | work on E, hang on",
      "in two hours, work on E | work on E in two hours | work on E, wait for the go ahead before starting | E tonight",
      "E, but just tell me the status | E, but just give me an update for now | E, tell me when it is done | work on E, but tell me the status",
      "work on E for the next two hours | work on E and 2360 | work on E and | Cancel E | Helium E | the epic about reviews",
      "review E | describe E | merge E | abandon E | ask Astra about E | monitor E | quick question about E",
    ])
  ) assertEquals(typeof problem(said), "string", said);
});

Deno.test("an instruction to work, or the Epic's name alone, asks for the work", () => {
  for (
    const said of phrases([
      "E | the Helium epic | the Helium E | my E | E, please | E again | E now please | E overnight, then stop",
      "work on E | please run E | restart E | let's do E | get E going | keep E moving | can you work on E?",
      "ok, start E | good morning, please start E | I'd like you to finish E | go ahead with E | time to work on E",
      "work on the status page E | work on the reviews epic | the progress report epic | work on the epic about reviews",
      "work on all open issues in E | finish the rest of E | continue the work on E | start with the first issue in E",
      "start E, but do not work on more than 2 issues at a time | work on E, no more than 2 workers",
      "work on E but do not merge anything | work on E, don't start anything else | E, don't push without asking",
      "work on E and stop at 6:30 | work on E, stop before merging | work on E, wait for each build before the next push",
      "work on E and report progress | work on E, tell me when it is done | E, then tell me the status",
      "E in web-jam-tools | E in the web-jam-tools repo, please | work on E in Web Jam Tools with 2 workers",
      "work on E, use 3 workers | work on E, oldest first | work on E until 6am, then stop | work on E, high effort",
      "work on E with Astra and Terra | work on E, skip the blocked issues | work on E, ask me before merging",
      "in web-jam-tools, work on E | work on E, wait for CI after each push | work on E in the web-jam-tools repo",
      "work on that epic for the design-issue skill i cannot remember the number | work on Helium E",
      "could you pick up E where you left off | work on E (two at a time) | Work on E, thanks! | WORK ON E",
    ])
  ) assertEquals(problem(said), undefined, said);
});

Deno.test("a request has to name the Epic", () => {
  for (
    const said of phrases([
      "hi | please | yes | ok | go | work | start | go ahead | work on it | please run the tests | work on Helium",
      "epic | the epic | work on the epic | work on this epic again | work on another epic",
      "work on the epic with two workers | work on this epic with two workers | work on the epic, use two workers",
      "work on the epic using Terra | work on the epic for Astra and Terra | work on the epic for web-jam-tools",
    ])
  ) assertEquals(typeof problem(said), "string", said);
  assertEquals(
    problem("work on the epic"),
    "Which Epic do you mean? The request does not name one",
  );
  assertEquals(problem("work on the Helium epic"), undefined);
});

Deno.test("only a request that names its work can select a run without its ID", () => {
  const id = "20261224T101112Z-0a1b2c3d";
  for (
    const said of [
      "resume",
      "please resume",
      "resume the run",
      "continue",
      "ok, carry on with it",
      "keep going",
      `resume ${id}`,
      `I want to resume ${id}`,
      `continue run ${id.toLowerCase()}`,
      `work on epic 2352 in ${id}`,
    ]
  ) assertEquals(asksToResume(said), true, said);
  for (
    const said of [
      "resume epic 2352",
      "please resume epic 2352",
      "continue the Helium epic",
      "resume web-jam-tools#2352",
      "work on epic 2352",
    ]
  ) assertEquals(asksToResume(said), false, said);
});

Deno.test("the number and repository that the request gives have to be the run's own", () => {
  for (
    const target of [
      "epic No.2999",
      "epic no 2999",
      "epic number 2999",
      "epic: 2999",
      "epic #2999",
      "the 2999 epic",
      "my 2999 epic",
      "the Helium epic 2999",
      "#2999",
      "web-jam-tools#2999",
      "web-jam-tools epic 2999",
      "epic web-jam-tools 2999",
      "Web Jam Tools epic No.2999",
      "WebJamApps/web-jam-tools/issues/2999",
      "github.com/WebJamApps/web-jam-tools/issues/2999",
      "https://github.com/WebJamApps/web-jam-tools/issues/2999/",
      "~/WebJamApps/web-jam-tools/issues/2999",
      "epic WebJamApps/web-jam-tools/issues/2999",
      "epic 2999 (web-jam-tools#2999)",
    ]
  ) {
    const said = `work on ${target}`;
    assertEquals(problem(said, 2999), undefined, said);
    assertEquals(
      problem(said),
      "The request names Epic 2999 but the command names Epic 2352",
      said,
    );
  }
  for (
    const said of [
      "work on web-jam-back#2352",
      "work on WebJamApps/web-jam-back/issues/2352",
      "work on epic 2352 (web-jam-back#2352)",
      "work on epic 2352 in Web Jam Back",
      "in web-jam-back, work on epic 2352",
    ]
  ) {
    assertEquals(problem(said, 2352, "WebJamApps/web-jam-back"), undefined, said);
    assertEquals(
      problem(said),
      `The request names WebJamApps/web-jam-back but the command names ${TOOLS}`,
      said,
    );
  }
  assertEquals(typeof problem("work on epic 2352 (web-jam-tools#2999)"), "string");
});

Deno.test("an issue to leave out is never the Epic to work on", () => {
  for (const verb of ["skip", "skip issue", "exclude", "leave out the issue", "ignore"]) {
    for (const target of ["epic 2352", "the Helium epic"]) {
      for (
        const [other, starts] of [["#2352", false], ["web-jam-tools#2352", false], ["#2386", true]]
      ) {
        const said = `work on ${target}, ${verb} ${other}`;
        assertEquals(problem(said) === undefined, starts, said);
      }
    }
  }
  assertEquals(problem("work on epic 2352, skip web-jam-back#2352"), undefined);
  assertEquals(
    problem("work on the Helium epic, skip issue 2352"),
    "The request also says to leave out Epic 2352 itself. Ask Josh which one he means",
  );
  // The second one is left out too, and is not the Epic's own link.
  assertEquals(typeof problem("work on epic 2352, skip #2386, web-jam-tools#2352"), "string");
});

Deno.test("a worker's name can be an Epic's title, and not only a worker", () => {
  const models = ["Codex", "Claude", "Claude Code", "Antigravity", "agy", "Gemini"];
  for (const name of [...WORKER_LABELS, ...models, "Helium"]) {
    for (
      const said of [
        `the ${name} epic`,
        `work on the ${name} epic`,
        `work on the epic about ${name}`,
      ]
    ) {
      assertEquals(problem(said), undefined, said);
    }
    for (const said of [`work on the epic using ${name}`, `work on the epic with ${name}`]) {
      assertEquals(typeof problem(said), "string", said);
    }
  }
});

Deno.test("a refusal never suggests leaving out a limit", () => {
  for (
    const limit of [
      "wait until I am back",
      "while CI is green",
      "do not touch dev",
      "not before Monday",
    ]
  ) {
    const why = problem(`work on the Helium epic, ${limit}`)!;
    assertStringIncludes(why, limit);
    assertStringIncludes(why, "Do not leave it out for him");
    assertEquals(/by itself|after it has started/.test(why), false, why);
  }
  // Known limits stay in the request that starts the work.
  for (const limit of ["do not use Gemini", "don't use Terra", "skip the blocked issues"]) {
    assertEquals(problem(`work on the Helium epic, ${limit}`), undefined, limit);
  }
});

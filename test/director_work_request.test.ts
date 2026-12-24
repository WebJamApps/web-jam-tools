import { assertEquals } from "@std/assert";
import { asksToResume, noWorkProblem } from "../src/director/work_request.ts";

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
  ) assertEquals(typeof noWorkProblem(said), "string", said);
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
  ) assertEquals(noWorkProblem(said), undefined, said);
});

Deno.test("a request has to name the Epic", () => {
  for (
    const said of phrases([
      "hi | please | yes | ok | go | work | start | go ahead | work on it | please run the tests | work on Helium",
      "epic | the epic | work on the epic | work on this epic again | work on another epic",
      "work on the epic with two workers | work on this epic with two workers | work on the epic, use two workers",
      "work on the epic using Terra | work on the epic for Astra and Terra | work on the epic for web-jam-tools",
    ])
  ) assertEquals(typeof noWorkProblem(said), "string", said);
  assertEquals(
    noWorkProblem("work on the epic"),
    "Which Epic do you mean? The request does not name one",
  );
  assertEquals(noWorkProblem("work on the Helium epic"), undefined);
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

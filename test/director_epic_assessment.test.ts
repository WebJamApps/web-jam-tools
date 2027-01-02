import { assertEquals, assertRejects } from "@std/assert";
import { dirname, join } from "@std/path";
import { attestEpic, challengeEpic, epicAgrees } from "../src/director/epic_assessment.ts";
import { resumeRun, startRun } from "../src/director/run.ts";
import { directorCommand } from "../scripts/director.ts";
import {
  EPIC_SCOPE,
  SESSION_A,
  SESSION_B,
  withDirectorFixture,
} from "./support/director_fixture.ts";

Deno.test("Epic assessment is tied to the live issue, design and coordinator", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const dir = join(fx.env(SESSION_A).HOME, "Dropbox", "web-jam-llms");
    await Deno.mkdir(dir, { recursive: true });
    const design = join(dir, "director-design.md");
    await Deno.writeTextFile(design, "First revision");
    const issue = {
      ref: { repo: EPIC_SCOPE.repository, number: EPIC_SCOPE.epic },
      title: "Director",
      body: `Design: ${design}`,
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    };
    const read = () => Promise.resolve(issue);
    const source = {
      issue: read,
      children: () => Promise.resolve([]),
      blockers: () => Promise.resolve([]),
      openIssues: () => Promise.resolve([]),
      openEpics: () => Promise.resolve([]),
    };
    const args = [run.runId, issue.ref.repo, String(issue.ref.number), design];
    const challenge = await directorCommand(["challenge-epic", ...args], {
      director: options,
      discoverySource: source,
    }) as Awaited<ReturnType<typeof challengeEpic>>;
    await assertRejects(() =>
      directorCommand(["attest-epic", ...args], {
        director: options,
        discoverySource: source,
        assessmentInput: { digest: challenge.digest, agrees: true, extra: true },
      })
    );
    await assertRejects(() =>
      attestEpic(run.runId, issue.ref, design, challenge.digest, false, options, read)
    );
    await directorCommand(["attest-epic", ...args], {
      director: options,
      discoverySource: source,
      assessmentInput: { digest: challenge.digest, agrees: true },
    });
    assertEquals(await epicAgrees(run.runId, issue, options), true);
    const snapshot = await directorCommand(["discover", run.runId], {
      director: options,
      discoverySource: source,
    }) as { selected: typeof issue[] };
    assertEquals(snapshot.selected.map((item) => item.ref), [issue.ref]);
    assertEquals(
      await epicAgrees(run.runId, { ...issue, body: issue.body + " changed" }, options),
      false,
    );
    await Deno.writeTextFile(design, "Second revision");
    assertEquals(await epicAgrees(run.runId, issue, options), false);
    await assertRejects(() =>
      attestEpic(run.runId, issue.ref, design, challenge.digest, true, options, read)
    );
    await Deno.writeTextFile(design, "First revision");
    await fx.session(SESSION_B);
    await fx.invocation(SESSION_B, `resume ${run.runId}`);
    const next = fx.options(SESSION_B);
    await resumeRun(run.runId, next);
    assertEquals(await epicAgrees(run.runId, issue, next), true);
    await fx.invocation(SESSION_A, "resume a different run");
    await assertRejects(() => challengeEpic(run.runId, issue.ref, design, options, read));
  }));

Deno.test("Epic assessment reads a published design from the installed tools checkout", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const home = fx.env(SESSION_A).HOME;
    const tools = join(home, "WebJamApps/web-jam-tools");
    const link = "https://github.com/WebJamApps/web-jam-tools/blob/dev/";
    const ref = { repo: EPIC_SCOPE.repository, number: EPIC_SCOPE.epic };
    const issue = (body: string) => ({
      ref,
      title: "Director",
      body,
      state: "open" as const,
      epic: true,
      priority: null,
      labels: [],
    });
    const challenge = (design: string, body: string) =>
      challengeEpic(run.runId, ref, design, options, () => Promise.resolve(issue(body)));
    const write = async (rel: string, text = "First revision") => {
      await Deno.mkdir(dirname(join(tools, rel)), { recursive: true });
      await Deno.writeTextFile(join(tools, rel), text);
      return join(tools, rel);
    };
    const shared = "publications/design-issue.md", skill = "skills/director/design.md";
    // The Dropbox design folder does not exist here, as after the move to GitHub.
    for (const rel of [shared, skill]) {
      const design = await write(rel);
      for (const name of [design, `~/WebJamApps/web-jam-tools/${rel}`, link + rel]) {
        await challenge(design, `Design: ${name}`);
      }
      await assertRejects(() => challenge(design, "Design: another.md"), Error, "must name");
    }

    const design = join(tools, shared), agreed = issue(link + shared);
    const { digest } = await challenge(design, agreed.body);
    const read = () => Promise.resolve(agreed);
    await attestEpic(run.runId, ref, design, digest, true, options, read);
    assertEquals(await epicAgrees(run.runId, agreed, options), true);
    await write(shared, "Second revision");
    assertEquals(await epicAgrees(run.runId, agreed, options), false);

    const names = [design, `~/WebJamApps/web-jam-tools/${shared}`, link + shared];
    for (const name of names) {
      for (
        const body of [
          `[Design][spec]\n\n[spec]: ${name}`,
          `<a data-href="x" href="${name}">Design</a>`,
        ]
      ) {
        await challenge(design, body);
      }
      for (const body of [`[Sizing](${name}#sizing)`, `\`${name}\`, then`, `Read ${name}.`, name]) {
        await challenge(design, body);
      }
      for (const end of ["x", ".bak", "-old", "~", "/notes", "..bak"]) {
        await assertRejects(() => challenge(design, `Design: ${name}${end}`), Error, "must name");
      }
      for (
        const body of [
          `Design: /old${name}`,
          `[Design](<${name}(archive).md>)`,
          `Design: \`${name} (copy).md\``,
          `[\`${name}\`][spec]\n\n[spec]: https://example.com/other.md`,
          `<!--\n[Design](${name})\n-->`,
          `<a data-href="${name}" href="https://example.com/other.md">Design</a>`,
        ]
      ) await assertRejects(() => challenge(design, body), Error, "must name");
    }
    await challenge(design, `Design: file://${design}`);
    await challenge(design, `[Design](${link + shared}#L45)`);
    await challenge(design, `Design: ${design}:45`);
    await challenge(design, `Design: ~/WebJamApps/web-jam-tools/${shared}:45`);
    for (
      const body of [
        `[Design](${link + shared}:45)`,
        `[Design][spec]\n\n[spec]: ${link + shared}:45`,
        `<a href="${link + shared}:45">Design</a>`,
        `Design: file://${link + shared}`,
        `[Design](file://${link + shared})`,
      ]
    ) await assertRejects(() => challenge(design, body), Error, "must name");

    const outside = join(home, "private.md");
    await Deno.writeTextFile(outside, "Not a design");
    const escape = join(tools, "publications/model-tier-order.md");
    await Deno.symlink(outside, escape);
    const others = ["README.md", "publications/old/design-issue.md", "skills/director/SKILL.md"];
    for (const path of [outside, escape, ...await Promise.all(others.map((rel) => write(rel)))]) {
      await assertRejects(() => challenge(path, path), Error, "outside the design root");
    }

    // A link is refused even when it leads to a real design: the Epic names another file.
    const readme = join(tools, "AGENTS.md");
    await Deno.symlink(design, readme);
    await assertRejects(() => challenge(readme, readme), Error, "outside the design root");
    const alias = join(tools, "publications/alias.md");
    await Deno.symlink(design, alias);
    await assertRejects(() => challenge(alias, alias), Error, "outside the design root");
    const dropbox = join(home, "Dropbox/web-jam-llms");
    await Deno.mkdir(dropbox, { recursive: true });
    const local = join(dropbox, "local-design.md");
    await Deno.writeTextFile(local, "A local design");
    await challenge(local, `Design: file://${local}`);
    const crossed = join(tools, "publications/local-design.md");
    await Deno.symlink(local, crossed);
    await assertRejects(() => challenge(crossed, crossed), Error, "outside the design root");

    const large = await write("publications/pr-review.md", "x".repeat(8 * 1024 * 1024 + 1));
    await assertRejects(() => challenge(large, large), Error, "bounded regular file");
  }));

Deno.test("Epic assessment reads a published design through a linked tools checkout", () =>
  withDirectorFixture(async (fx) => {
    await fx.session(SESSION_A);
    const options = fx.options(SESSION_A);
    const run = await startRun(EPIC_SCOPE, options);
    const home = fx.env(SESSION_A).HOME;
    const checkout = join(fx.root, "checkout"), rel = "publications/design-issue.md";
    await Deno.mkdir(join(checkout, "publications"), { recursive: true });
    await Deno.writeTextFile(join(checkout, rel), "First revision");
    await Deno.mkdir(join(home, "WebJamApps"), { recursive: true });
    await Deno.symlink(checkout, join(home, "WebJamApps/web-jam-tools"));
    const ref = { repo: EPIC_SCOPE.repository, number: EPIC_SCOPE.epic };
    const body = `Design: ~/WebJamApps/web-jam-tools/${rel}`;
    const read = () =>
      Promise.resolve({
        ref,
        title: "Director",
        body,
        state: "open" as const,
        epic: true,
        priority: null,
        labels: [],
      });
    for (const root of [join(home, "WebJamApps/web-jam-tools"), await Deno.realPath(checkout)]) {
      await challengeEpic(run.runId, ref, join(root, rel), options, read);
    }
  }));

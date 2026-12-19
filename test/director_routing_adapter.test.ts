import { assertEquals, assertRejects } from "@std/assert";
import { githubPickup } from "../src/director/routing.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("pickup adapter reads exact issue metadata and invokes guarded label edit", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = "WebJamApps/web-jam-tools", bin = `${root}/bin`;
    const issue = {
      number: 7,
      repository_url: `https://api.github.com/repos/${repo}`,
      state: "open",
      title: "Work",
      body: "Details",
      user: { login: "owner" },
      labels: [{ name: "Opus" }, { name: "Josh" }],
      assignees: [{ login: "owner" }],
    };
    await Deno.mkdir(bin);
    await Deno.writeTextFile(`${root}/issue`, JSON.stringify(issue));
    await Deno.writeTextFile(`${bin}/gh`, `#!/bin/sh\ncat '${root}/issue'\n`);
    await Deno.writeTextFile(`${bin}/deno`, `#!/bin/sh\nprintf '%s\\n' "$@" > '${root}/args'\n`);
    await Deno.chmod(`${bin}/gh`, 0o700);
    await Deno.chmod(`${bin}/deno`, 0o700);
    const oldPath = Deno.env.get("PATH");
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    try {
      const source = githubPickup(root, () => Promise.reject(new Error("not called")));
      assertEquals(await source.readIssue(repo, 7), {
        number: 7,
        repository: repo,
        state: "OPEN",
        title: "Work",
        body: "Details",
        author: "owner",
        labels: ["Opus", "Josh"],
        assignees: ["owner"],
      });
      await source.editLabels(repo, 7, "Opus", "Neon");
      assertEquals((await Deno.readTextFile(`${root}/args`)).trim().split("\n"), [
        "task",
        "--config",
        `${root}/WebJamApps/web-jam-tools/deno.json`,
        "edit-issue",
        "--repo",
        repo,
        "--issue",
        "7",
        "--remove-label",
        "Opus",
        "--add-label",
        "Neon",
      ]);
      for (
        const invalid of [
          { ...issue, number: 8 },
          { ...issue, repository_url: "https://api.github.com/repos/other/repo" },
          { ...issue, labels: [{ bad: "Opus" }] },
          { ...issue, assignees: [{ bad: "owner" }] },
          { ...issue, user: null },
        ]
      ) {
        await Deno.writeTextFile(`${root}/issue`, JSON.stringify(invalid));
        await assertRejects(() => source.readIssue(repo, 7));
      }
      await Deno.writeTextFile(`${bin}/gh`, "#!/bin/sh\nexit 1\n");
      await assertRejects(() => source.readIssue(repo, 7), Error, "Issue read failed");
      await Deno.writeTextFile(`${bin}/deno`, "#!/bin/sh\nexit 1\n");
      await assertRejects(() => source.editLabels(repo, 7, "Opus", "Neon"), Error, "edit failed");
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));

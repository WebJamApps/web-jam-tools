import { assertEquals, assertRejects } from "@std/assert";
import { githubPlanSource } from "../src/director/plan_assessment.ts";
import { readReviewRanks } from "../src/director/reviewer_eligibility.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("planning adapter reads current paginated history and the maintained reviewer roster", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`, oldPath = Deno.env.get("PATH");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(`${bin}/gh`, `#!/bin/sh\ncat '${root}/history'\n`);
    await Deno.chmod(`${bin}/gh`, 0o700);
    await Deno.writeTextFile(
      `${root}/history`,
      JSON.stringify([[{
        state: "closed",
        headRefName: "old-work",
        body: "Part of #7",
      }, {
        state: "open",
        headRefName: "agy/8-task",
        body: "",
      }]]),
    );
    const issue = (number: number) => ({
      ref: { repo: "WebJamApps/web-jam-tools", number },
      title: "Task",
      body: "",
      state: "open" as const,
      epic: false,
      priority: null,
      labels: [],
    });
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    try {
      const source = githubPlanSource(() => root, undefined, () => Promise.resolve(false));
      assertEquals(await source.inspect(issue(7)), "history");
      assertEquals(await source.inspect(issue(8)), "active");
      assertEquals(await source.inspect(issue(9)), "clean");
      await Deno.writeTextFile(`${bin}/gh`, "#!/bin/sh\nexit 1\n");
      const unavailable = githubPlanSource(() => root, undefined, () => Promise.resolve(false));
      await assertRejects(() => unavailable.inspect(issue(9)), Error, "history is unavailable");
      const design = `${root}/Dropbox/web-jam-llms/Token_Savings`;
      await Deno.mkdir(design, { recursive: true });
      const path = `${design}/model-tier-order-design-2026-10-02.md`;
      const labels = [...loadModelLabels()];
      await Deno.writeTextFile(path, `## The tier order\n\n**${labels.join(" → ")}**\n`);
      const ranks = await readReviewRanks((name) => name === "HOME" ? root : undefined);
      assertEquals(Object.keys(ranks).length, labels.length);
      assertEquals(ranks[labels[0].toLowerCase()], 0);
      await Deno.writeTextFile(path, "## The tier order\n\n**Unknown → Unknown**\n");
      await assertRejects(() => readReviewRanks((name) => name === "HOME" ? root : undefined));
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));

import { assertEquals, assertRejects } from "@std/assert";
import { githubPlanSource } from "../src/director/plan_assessment.ts";
import { readReviewRanks } from "../src/director/reviewer_eligibility.ts";
import { loadModelLabels } from "../src/shared/model_label_rule.ts";
import { INSTALLED_TIER_ORDER } from "./support/model_label_cases.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("planning adapter reads current paginated history and the maintained reviewer roster", () =>
  withDirectorFixture(async ({ root }) => {
    const repo = "WebJamApps/web-jam-tools";
    const bin = `${root}/bin`, oldPath = Deno.env.get("PATH");
    await Deno.mkdir(bin);
    // Reject --slurp combined with --jq or --template, matching gh 2.92.0.
    await Deno.writeTextFile(
      `${bin}/gh`,
      `#!/bin/sh
has_slurp=0
has_jq=0
for arg in "$@"; do
  case "$arg" in
    --slurp) has_slurp=1 ;;
    --jq|-q|--template|-t) has_jq=1 ;;
  esac
done
if [ "$has_slurp" -eq 1 ] && [ "$has_jq" -eq 1 ]; then
  printf 'the --slurp option is not supported with --jq or --template\\n' >&2
  exit 1
fi
printf '%s\\n' "$@" > '${root}/gh-args'
cat '${root}/history'
`,
    );
    await Deno.chmod(`${bin}/gh`, 0o700);
    await Deno.writeTextFile(
      `${root}/history`,
      JSON.stringify([[
        {
          number: 10,
          state: "closed",
          merged_at: "2026-12-18T08:00:00Z",
          body: "Part of #7",
          head: { ref: "old-work", sha: "1".repeat(40), repo: { full_name: repo } },
          base: { ref: "dev", repo: { full_name: repo } },
        },
        {
          number: 11,
          state: "closed",
          merged_at: "2026-12-18T09:00:00Z",
          body: "Closes #8",
          head: { ref: "agy/8-task", sha: "2".repeat(40), repo: { full_name: repo } },
          base: { ref: "dev", repo: { full_name: repo } },
        },
        {
          number: 12,
          state: "open",
          merged_at: null,
          body: "",
          head: { ref: "agy/8-task", sha: "3".repeat(40), repo: { full_name: repo } },
          base: { ref: "dev", repo: { full_name: repo } },
        },
      ]]),
    );
    const issue = (number: number) => ({
      ref: { repo, number },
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
      assertEquals(
        (await Deno.readTextFile(`${root}/gh-args`)).trim().split("\n"),
        [
          "api",
          "--paginate",
          "--slurp",
          "--method",
          "GET",
          `repos/${repo}/pulls?state=all&per_page=100`,
        ],
      );
      await Deno.writeTextFile(
        `${bin}/gh`,
        "#!/bin/sh\nprintf 'PRIVATE_ERROR_DETAIL\\n' >&2\nexit 1\n",
      );
      const unavailable = githubPlanSource(() => root, undefined, () => Promise.resolve(false));
      const err = await assertRejects(
        () => unavailable.inspect(issue(9)),
        Error,
        `PR history is unavailable for ${repo}`,
      );
      assertEquals(err.message.includes("PRIVATE_ERROR_DETAIL"), false);
      const design = `${root}/Dropbox/web-jam-llms/Token_Savings`;
      await Deno.mkdir(design, { recursive: true });
      const path = `${design}/model-tier-order-design-2026-10-02.md`;
      await Deno.writeTextFile(path, INSTALLED_TIER_ORDER.replace("Hydrogen", "Helium"));
      const ranks = await readReviewRanks((name) => name === "HOME" ? root : undefined);
      assertEquals(
        Object.keys(ranks).sort(),
        [...loadModelLabels()].map((s) => s.toLowerCase()).sort(),
      );
      assertEquals(ranks.luna, 0);
      assertEquals(ranks.helium, ranks.hydrogen);
      await Deno.writeTextFile(path, "## The tier order\n\n**Unknown → Unknown**\n");
      await assertRejects(() => readReviewRanks((name) => name === "HOME" ? root : undefined));
    } finally {
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));

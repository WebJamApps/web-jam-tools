import { assertEquals } from "@std/assert";
import {
  readAgyBalances,
  readAgyClaudeUsage,
  readAgyGeminiCapacity,
} from "../src/director/quota.ts";
import { withDirectorFixture } from "./support/director_fixture.ts";

Deno.test("local usage adapter reads both windows without passing unrelated environment", () =>
  withDirectorFixture(async ({ root }) => {
    const bin = `${root}/bin`, oldPath = Deno.env.get("PATH");
    await Deno.mkdir(bin);
    await Deno.writeTextFile(
      `${bin}/agy`,
      `#!/bin/sh
printf '%s' "\${DIRECTOR_TEST_PRIVATE-unset}" > '${root}/environment'
cat '${root}/usage'
`,
    );
    await Deno.chmod(`${bin}/agy`, 0o700);
    const now = new Date("2026-12-18T12:00:00Z"), reset = "2026-12-19T12:00:00Z";
    const resetAt = reset.replace("Z", ".000Z");
    const buckets = [
      { window: "weekly", remaining_fraction: 0.6, reset_time: reset },
      { window: "5h", remaining_fraction: 0.8, reset_time: reset },
    ];
    const usage = {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            { name: "Gemini Models", buckets },
            { name: "Claude and GPT models", buckets },
          ],
        },
      },
    };
    await Deno.writeTextFile(`${root}/usage`, JSON.stringify(usage));
    Deno.env.set("PATH", `${bin}:${oldPath ?? ""}`);
    Deno.env.set("DIRECTOR_TEST_PRIVATE", "fixture-secret");
    const env = (name: string) => name === "HOME" ? root : Deno.env.get(name);
    try {
      assertEquals(await readAgyBalances(now, env), {
        gemini: { status: "available", weekly: 0.6, fiveHour: 0.8, resetAt },
        claude: { status: "available", weekly: 0.6, fiveHour: 0.8, resetAt },
      });
      assertEquals(await Deno.readTextFile(`${root}/environment`), "unset");
      assertEquals(await readAgyClaudeUsage(now, env), { status: "available" });
      buckets[0].remaining_fraction = 0;
      await Deno.writeTextFile(`${root}/usage`, JSON.stringify(usage));
      assertEquals(await readAgyGeminiCapacity(now, env), {
        status: "exhausted",
        resetAt: reset.replace("Z", ".000Z"),
      });
      await Deno.writeTextFile(`${root}/usage`, "not-json");
      assertEquals(await readAgyGeminiCapacity(now, env), { status: "unknown" });
      await Deno.writeTextFile(`${bin}/agy`, "#!/bin/sh\nexit 1\n");
      assertEquals(await readAgyClaudeUsage(now, env), { status: "unknown" });
      assertEquals(await readAgyClaudeUsage(now, () => undefined), { status: "unknown" });
    } finally {
      Deno.env.delete("DIRECTOR_TEST_PRIVATE");
      if (oldPath === undefined) Deno.env.delete("PATH");
      else Deno.env.set("PATH", oldPath);
    }
  }));

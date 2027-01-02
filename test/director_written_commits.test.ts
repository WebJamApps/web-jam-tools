import { assertEquals } from "@std/assert";
import { type SessionCommand, wroteCommits } from "../src/director/draft_publication.ts";

Deno.test("distinct commit evidence is needed when Git writes multiple commits in one second", () => {
  const repair = { repository: "WebJamApps/web-jam-tools", number: 7, branch: "feature" };
  const first = "a".repeat(40), second = "b".repeat(40);
  const written = [{ sha: first, at: 10 }, { sha: second, at: 10 }];
  const command = (text: string, output = ""): SessionCommand => ({
    id: text,
    text: `cd /tmp/fix-pr-7 && ${text}`,
    folder: null,
    start: 9_500,
    end: 10_500,
    succeeded: true,
    output,
  });
  const check = (commands: SessionCommand[]) =>
    wroteCommits(commands, written, "/home/test", repair);
  assertEquals(check([command('git commit -q -a -m "fix"')]), false);
  assertEquals(check([command('git commit -q -a -m "one" && git commit -q -a -m "two"')]), true);
  assertEquals(
    check([
      command(
        "git cherry-pick one two",
        `[fix-pr/7 ${first.slice(0, 8)}] one\n[fix-pr/7 ${second.slice(0, 8)}] two`,
      ),
    ]),
    true,
  );
  assertEquals(
    check([command("git cherry-pick one two", `[fix-pr/7 ${second.slice(0, 8)}] two`)]),
    false,
  );
  assertEquals(
    check([
      command(
        "git rebase --continue && git commit -am two",
        `[detached HEAD ${
          first.slice(0, 8)
        }] one\nSuccessfully rebased and updated refs/heads/feature.\n[fix-pr/7 ${
          second.slice(0, 8)
        }] two`,
      ),
    ]),
    true,
  );
  assertEquals(
    check([
      command("git commit -am one", `[fix-pr/7 ${first.slice(0, 8)}] one`),
      command(
        "git rebase dev && git commit -am one",
        `[fix-pr/7 ${first.slice(0, 8)}] one\nSuccessfully rebased and updated refs/heads/feature.`,
      ),
    ]),
    false,
  );
  assertEquals(
    check([command("git rebase dev", "Successfully rebased and updated refs/heads/fix-pr/7.")]),
    false,
  );
  assertEquals(
    check([
      command(
        "git rebase dev",
        "Rebasing (1/2)\rRebasing (2/2)\rSuccessfully rebased and updated refs/heads/fix-pr/7.",
      ),
    ]),
    true,
  );
  assertEquals(
    check([
      command(
        "git rebase dev",
        `[detached HEAD ${
          first.slice(0, 8)
        }] one\nSuccessfully rebased and updated refs/heads/feature.`,
      ),
    ]),
    false,
  );
  assertEquals(
    check([
      command(
        "git commit -am one",
        `[feature ${first.slice(0, 8)}] one\n[feature ${second.slice(0, 8)}] two`,
      ),
    ]),
    false,
  );
  assertEquals(
    check([
      command("git commit -am one", `[fix-pr/7 ${first.slice(0, 8)}] one`),
      command(
        "git rebase --continue",
        `[detached HEAD ${
          first.slice(0, 8)
        }] one\nSuccessfully rebased and updated refs/heads/feature.`,
      ),
    ]),
    false,
  );
  const four = [...written, { sha: "c".repeat(40), at: 10 }, { sha: "d".repeat(40), at: 10 }];
  assertEquals(
    wroteCommits(
      [command(
        "git rebase dev && git rebase main",
        "Rebasing (1/2)\nRebasing (2/2)\nSuccessfully rebased and updated refs/heads/feature.",
      )],
      four,
      "/home/test",
      repair,
    ),
    false,
  );
});

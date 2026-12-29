// test/agents_web_browser_test.ts — runs test/browser/agents_web_page.ts (web-jam-tools#2070).
//
// Playwright reads /proc/sys and the home folder when it starts Chromium, which Deno grants only
// under -A; `deno task test` deliberately grants less. So the browser test runs in its own
// `deno test -A` process, as the repository's other Playwright entry points do (scrape:gigs,
// venue-contact:extract), and this test passes only when that run passes. CI installs Chromium
// first (.circleci/config.yml, "Install Chromium for the Playwright browser tests").

import { assertEquals } from "@std/assert";

const PAGE_TEST = new URL("./browser/agents_web_page.ts", import.meta.url).pathname;

Deno.test("the phone page preserves drafts on conflicts and passes navigation checks", async () => {
  const out = await new Deno.Command(Deno.execPath(), {
    args: ["test", "-A", "--no-prompt", PAGE_TEST],
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decoder = new TextDecoder();
  assertEquals(
    out.code,
    0,
    `${decoder.decode(out.stdout)}\n${decoder.decode(out.stderr)}`,
  );
});

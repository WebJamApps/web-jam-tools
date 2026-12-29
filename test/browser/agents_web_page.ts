// test/browser/agents_web_page.ts — the phone page in a real browser (web-jam-tools#2070).
//
// Chromium loads PAGE_HTML; Playwright answers every request itself, so no server, tmux or
// network is involved. The test holds some pane answers back and releases them late to check
// that the page never shows one tab's pane while its keys and Send act on another.

import { assert, assertEquals } from "@std/assert";
import { type Browser, chromium, type Page, type Route } from "playwright";
import { PAGE_HTML } from "../../src/agents-web/server.ts";

const ORIGIN = "http://agents-web.test";

interface Posted {
  path: string;
  body: Record<string, unknown>;
}

/** A pane answer the test releases when it chooses. */
function held() {
  let release!: () => void;
  const ready = new Promise<void>((r) => (release = r));
  return { ready, release };
}

/**
 * A state answer: the pane text, the whole answer when a test needs no pane or no session, an
 * HTTP error status, or a dropped connection.
 */
type Answer =
  | string
  | { sessionRunning: boolean; paneRead: boolean; output: string }
  | { status: number }
  | "network error";

/** A state request that never answers. */
const never = () => new Promise<Answer>(() => {});

async function openPage(
  browser: Browser,
  paneFor: (tab: string, nth: number) => Promise<Answer>,
  postStatus = 200,
): Promise<{ page: Page; posted: Posted[]; asked: () => number }> {
  const page = await browser.newPage();
  const posted: Posted[] = [];
  const counts = new Map<string, number>();
  let asked = 0;
  await page.route(`${ORIGIN}/**`, async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") {
      return await route.fulfill({ contentType: "text/html", body: PAGE_HTML });
    }
    if (url.pathname === "/api/state") {
      const tab = url.searchParams.get("tab")!;
      const nth = (counts.get(tab) ?? 0) + 1;
      counts.set(tab, nth);
      asked++;
      const answer = await paneFor(tab, nth);
      if (answer === "network error") return await route.abort("failed");
      if (typeof answer === "object" && "status" in answer) {
        return await route.fulfill({ status: answer.status, body: "" });
      }
      const shape = typeof answer === "string"
        ? { sessionRunning: true, paneRead: true, output: answer }
        : answer;
      const tabs = ["claude", "codex", "agy"].map((name, i) => ({
        index: i + 1,
        name,
        waiting: false,
      }));
      return await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ tabs, activeTab: tab, ...shape }),
      });
    }
    posted.push({ path: url.pathname, body: JSON.parse(route.request().postData() ?? "{}") });
    return await route.fulfill({
      status: postStatus,
      contentType: "application/json",
      body: '{"ok":true}',
    });
  });
  await page.goto(`${ORIGIN}/`);
  return { page, posted, asked: () => asked };
}

const keyButton = (page: Page, key: string) => page.locator(`#keys button[data-key="${key}"]`);
const tabButton = (page: Page, tab: string) => page.locator(`#tabs button[data-tab="${tab}"]`);

Deno.test("the phone page keeps the pane on screen and its controls on the same tab", async (t) => {
  const browser = await chromium.launch();
  await t.step("a conflict keeps the draft, refreshes the tab and never retries", async () => {
    const { page, posted, asked } = await openPage(
      browser,
      (_tab, n) => Promise.resolve("Pane " + n),
      409,
    );
    try {
      await page.locator("textarea").fill("keep me");
      await page.locator("#send").click();
      await page.getByText(/Check the .* tab before retrying/).waitFor();
      assert(asked() > 1);
      assertEquals(await page.locator("textarea").inputValue(), "keep me");
      await keyButton(page, "Enter").click();
      await page.waitForTimeout(2200);
      assertEquals(posted.map((p) => p.path), ["/api/send", "/api/key"]);
      assertEquals(await page.locator("textarea").inputValue(), "keep me");
    } finally {
      await page.close();
    }
  });
  try {
    await t.step("a late answer for the old tab never replaces the new tab's pane", async () => {
      const firstClaude = held();
      const { page, posted } = await openPage(browser, async (tab, nth) => {
        if (tab === "claude" && nth === 1) {
          await firstClaude.ready;
          return "CLAUDE: Approve? (y/n)";
        }
        return `${tab.toUpperCase()} PANE`;
      });
      // Claude's first pane has not arrived: nothing is on screen and nothing can be sent.
      assert(await keyButton(page, "y").isDisabled());
      assert(await page.locator("#send").isDisabled());

      await tabButton(page, "codex").click();
      await page.locator("#out", { hasText: "CODEX PANE" }).waitFor();
      firstClaude.release();
      // Give the late Claude answer time to land, then check it was dropped.
      await page.waitForTimeout(300);
      assertEquals(await page.locator("#out").textContent(), "CODEX PANE");

      await keyButton(page, "y").click();
      await page.waitForTimeout(100);
      const key = posted.filter((p) => p.path === "/api/key");
      assertEquals(key, [{ path: "/api/key", body: { tab: "codex", key: "y" } }]);
      assertEquals(posted.find((p) => p.path === "/api/select")?.body, { tab: "codex" });
      await page.close();
    });

    await t.step("switching tabs clears the old pane and locks the controls", async () => {
      const agyPane = held();
      const { page, posted } = await openPage(browser, async (tab) => {
        if (tab === "agy") await agyPane.ready;
        return `${tab.toUpperCase()} PANE`;
      });
      await page.locator("#out", { hasText: "CLAUDE PANE" }).waitFor();
      assert(await keyButton(page, "y").isEnabled());

      await tabButton(page, "agy").click();
      assertEquals(await page.locator("#out").textContent(), "");
      assert(await keyButton(page, "1").isDisabled());
      assert(await page.locator("#send").isDisabled());
      await page.locator("#text").fill("this must not go to claude");
      await page.locator("#send").click({ force: true });
      await keyButton(page, "1").click({ force: true });
      await page.waitForTimeout(100);
      assertEquals(posted.filter((p) => p.path !== "/api/select"), []);

      agyPane.release();
      await page.locator("#out", { hasText: "AGY PANE" }).waitFor();
      await page.locator("#send").click();
      await page.waitForTimeout(100);
      assertEquals(posted.filter((p) => p.path === "/api/send").map((p) => p.body), [
        { tab: "agy", text: "this must not go to claude", submit: true },
      ]);
      await page.close();
    });

    await t.step("a pane slower than the two-second poll still shows", async () => {
      // Every answer takes 2.6 s. The timer must wait for the request already out instead of
      // dropping it and asking again, or no pane would ever show.
      const { page, asked } = await openPage(browser, async (tab) => {
        await new Promise((r) => setTimeout(r, 2600));
        return `${tab.toUpperCase()} PANE`;
      });
      await page.locator("#out", { hasText: "CLAUDE PANE" }).waitFor({ timeout: 8000 });
      assert(await keyButton(page, "y").isEnabled());
      assertEquals(asked(), 1, "no second request while the first was still out");
      await page.close();
    });

    await t.step(
      "no session, or a tab whose pane was not read, keeps the controls off",
      async () => {
        const { page, posted } = await openPage(browser, (tab) =>
          Promise.resolve(
            tab === "claude"
              ? { sessionRunning: false, paneRead: false, output: "" }
              : { sessionRunning: true, paneRead: false, output: "" },
          ));
        await page.locator("#status", { hasText: "The agents session is not running." }).waitFor();
        assert(await keyButton(page, "y").isDisabled());
        assert(await page.locator("#send").isDisabled());

        await tabButton(page, "codex").click();
        await page.locator("#status", { hasText: "The codex tab is not open." }).waitFor();
        assert(await keyButton(page, "y").isDisabled());
        assert(await page.locator("#send").isDisabled());
        await keyButton(page, "y").click({ force: true });
        await page.waitForTimeout(100);
        assertEquals(posted.filter((p) => p.path !== "/api/select"), []);
        await page.close();
      },
    );

    await t.step("a request that never answers is abandoned and polling carries on", async () => {
      // The first request hangs. Past the page's 6-second deadline the timer asks again.
      const { page, asked } = await openPage(
        browser,
        (tab, nth) => nth === 1 ? never() : Promise.resolve(`${tab.toUpperCase()} PANE`),
      );
      await page.waitForTimeout(3000);
      assertEquals(asked(), 1, "no second request while the first is within its deadline");
      assert(await keyButton(page, "y").isDisabled());
      await page.locator("#out", { hasText: "CLAUDE PANE" }).waitFor({ timeout: 10000 });
      assert(await keyButton(page, "y").isEnabled());
      await page.close();
    });

    await t.step(
      "a failed refresh clears the pane and locks the controls until a fresh one",
      async () => {
        // A good pane, then a dropped connection, then a 500, then a good pane again.
        const answers: Answer[] = ["CLAUDE PANE", "network error", { status: 500 }, "CLAUDE AGAIN"];
        const { page, posted } = await openPage(
          browser,
          (_tab, nth) => Promise.resolve(answers[Math.min(nth, answers.length) - 1]),
        );
        await page.locator("#out", { hasText: "CLAUDE PANE" }).waitFor();
        assert(await keyButton(page, "y").isEnabled());

        await page.locator("#status", { hasText: "Laptop unreachable" }).waitFor({ timeout: 5000 });
        assertEquals(await page.locator("#out").textContent(), "");
        assert(await keyButton(page, "y").isDisabled());
        assert(await page.locator("#send").isDisabled());
        await keyButton(page, "y").click({ force: true });

        await page.locator("#status", { hasText: "Could not read the agents (500)" }).waitFor({
          timeout: 5000,
        });
        assertEquals(await page.locator("#out").textContent(), "");
        assert(await keyButton(page, "y").isDisabled());

        await page.locator("#out", { hasText: "CLAUDE AGAIN" }).waitFor({ timeout: 5000 });
        assert(await keyButton(page, "y").isEnabled());
        assertEquals(posted.filter((p) => p.path === "/api/key"), [], "nothing sent while stale");
        await page.close();
      },
    );
  } finally {
    await browser.close();
  }
});

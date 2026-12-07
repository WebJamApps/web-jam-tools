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

async function openPage(
  browser: Browser,
  paneFor: (tab: string, nth: number) => Promise<string>,
): Promise<{ page: Page; posted: Posted[] }> {
  const page = await browser.newPage();
  const posted: Posted[] = [];
  const counts = new Map<string, number>();
  await page.route(`${ORIGIN}/**`, async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/") {
      return await route.fulfill({ contentType: "text/html", body: PAGE_HTML });
    }
    if (url.pathname === "/api/state") {
      const tab = url.searchParams.get("tab")!;
      const nth = (counts.get(tab) ?? 0) + 1;
      counts.set(tab, nth);
      const output = await paneFor(tab, nth);
      const tabs = ["claude", "codex", "agy"].map((name, i) => ({
        index: i + 1,
        name,
        waiting: false,
      }));
      return await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ sessionRunning: true, tabs, activeTab: tab, output }),
      });
    }
    posted.push({ path: url.pathname, body: JSON.parse(route.request().postData() ?? "{}") });
    return await route.fulfill({ contentType: "application/json", body: '{"ok":true}' });
  });
  await page.goto(`${ORIGIN}/`);
  return { page, posted };
}

const keyButton = (page: Page, key: string) => page.locator(`#keys button[data-key="${key}"]`);
const tabButton = (page: Page, tab: string) => page.locator(`#tabs button[data-tab="${tab}"]`);

Deno.test("the phone page keeps the pane on screen and its controls on the same tab", async (t) => {
  const browser = await chromium.launch();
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
  } finally {
    await browser.close();
  }
});

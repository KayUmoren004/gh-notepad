import type { Page } from "@playwright/test";
import { appUrl, members } from "./support/env";
import { expect, test } from "./support/fixtures";

// The development-only data toggle's Worst case state (ticket #19): long and
// unbreakable names, emoji and non-Latin text, 12 tags, ten folders deep,
// long logins and notebook names, a 52-version history and a full Trash.
// Every main screen must fit the viewport: nothing scrolls the page sideways,
// and every control is on screen. A regression check for the break-ui pass.

const LONG_TITLE_START = "Minutes of the quarterly planning meeting";

/** What sticks out past the viewport's sides: the page's own width, and the controls outside it. */
async function overflowOf(page: Page): Promise<{ pageWidth: number; viewport: number; offScreen: string[] }> {
  return page.evaluate(() => {
    const viewport = document.documentElement.clientWidth;
    const offScreen: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>("button, a[href], input, textarea, select, [role=button]")) {
      // Hidden, inert (a screen underneath another) or inside a sideways scroller (a table, a code block): not this check's business.
      if (element.closest("[inert], [aria-hidden=true]") || getComputedStyle(element).visibility === "hidden") continue;
      let scroller: HTMLElement | null = element.parentElement;
      while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowX)) scroller = scroller.parentElement;
      if (scroller && scroller !== document.documentElement && scroller !== document.body) continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) continue;
      if (box.left < -0.5 || box.right > viewport + 0.5) {
        const name = element.getAttribute("aria-label") ?? element.textContent ?? element.tagName;
        offScreen.push(`${name.trim().slice(0, 40)} (${Math.round(box.left)}–${Math.round(box.right)})`);
      }
    }
    return { pageWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), viewport, offScreen };
  });
}

async function expectToFit(page: Page) {
  // Layout settles after sync lands and the screen's transitions end.
  await expect.poll(() => overflowOf(page), { timeout: 10_000 }).toMatchObject({ offScreen: [] });
  const { pageWidth, viewport } = await overflowOf(page);
  expect(pageWidth).toBeLessThanOrEqual(viewport);
}

async function openPalette(page: Page, query: string) {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox", { name: "Search notes" }).fill(query);
}

test.beforeEach(async ({ page, context, signInAs, isMobile }) => {
  // The width of the phones the ticket names (an iPhone 13 and its kin), narrower than the phone project's Pixel 7.
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 });
  await context.addCookies([{ name: "dev-ui-state", value: "worst", url: appUrl }]);
  await signInAs(members.allowed);
  await expect(page).toHaveURL("/notes");
  await expect(page.getByRole("button", { name: "my-notes", exact: false }).first()).toBeVisible({ timeout: 20_000 });
});

test("the sidebar fits with worst-case names, logins and invitations", async ({ page }) => {
  await expect(page.getByText("invited you to")).toBeVisible();
  await expectToFit(page);
});

test("a note with a 170-character title, 12 tags and unbreakable text fits, title and actions in full", async ({ page }) => {
  await openPalette(page, LONG_TITLE_START);
  await page.keyboard.press("Enter");
  const title = page.getByRole("textbox", { name: "Title" });
  await expect(title).toHaveValue(new RegExp(`^${LONG_TITLE_START}`));
  await expectToFit(page);
  // The whole title shows: it wraps rather than scrolling inside its field.
  expect(await title.evaluate((field) => field.scrollWidth <= field.clientWidth && field.scrollHeight <= field.clientHeight + 1)).toBe(true);
});

test("History with 52 versions, long messages and long logins fits", async ({ page }) => {
  await openPalette(page, LONG_TITLE_START);
  await page.keyboard.press("Enter");
  await openPalette(page, "Open history");
  await page.getByRole("option", { name: /history/i }).first().click();
  await expect(page.getByRole("list", { name: "Versions" }).getByRole("listitem").first()).toBeVisible({ timeout: 10_000 });
  await expectToFit(page);
});

test("the Share dialog fits", async ({ page }) => {
  await openPalette(page, LONG_TITLE_START);
  await page.keyboard.press("Enter");
  await openPalette(page, "Share");
  await page.getByRole("option", { name: "Share", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectToFit(page);
});

test("the Trash with long and non-Latin names fits", async ({ page }) => {
  await page.goto("/notes/trash");
  await expect(page.getByRole("region", { name: "Trash" }).getByRole("listitem").first()).toBeVisible({ timeout: 20_000 });
  await expectToFit(page);
});

test("the share page with a long title, a wide table and unbreakable text fits", async ({ page }) => {
  await page.goto("/dev/share");
  await expect(page.getByRole("heading", { level: 1 })).toContainText(LONG_TITLE_START);
  await expectToFit(page);
});

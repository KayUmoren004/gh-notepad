import type { Locator, Page } from "@playwright/test";
import type { FakeGitHubControl } from "../test/fake-github/client";
import { members, motionMembers } from "./support/env";
import { expect, test } from "./support/fixtures";

// Motion across the app: what a pointer opens may move into place; what the
// keyboard or the command palette opens appears at once; reduced motion keeps
// the fades and drops the movement. What a finger feels still needs a phone.

async function seed(fakeGitHub: FakeGitHubControl, login: string) {
  await fakeGitHub.addUser({ login });
  await fakeGitHub.addRepo({
    owner: login,
    name: "my-notes",
    files: { "Garden/Plan.md": "Raised beds along the south fence.\n", "Groceries.md": "- Milk\n" },
  });
}

const notebooksOf = (page: Page) => page.getByRole("region", { name: "Notebooks" });
const rowOf = (page: Page, name: string) => notebooksOf(page).getByRole("button", { name, exact: true });
const actionsOf = (page: Page, name: string) =>
  notebooksOf(page)
    .locator("[data-tree-row]", { has: page.getByRole("button", { name, exact: true }) })
    .getByRole("button", { name: "Actions" });

async function openNotebook(page: Page, fakeGitHub: FakeGitHubControl, signInAs: (login: string) => Promise<void>, login: string) {
  await seed(fakeGitHub, login);
  await signInAs(login);
  await expect(page).toHaveURL("/notes");
  await expect(rowOf(page, "Groceries")).toBeVisible({ timeout: 20_000 });
}

/** How an element enters: the keyframes it plays and how long its transitions take. */
function motionOf(element: Locator) {
  return element.evaluate((node) => {
    const style = getComputedStyle(node);
    return { animation: style.animationName, transition: style.transitionDuration };
  });
}

/** Runs a command from the palette with the keyboard. */
async function runFromPalette(page: Page, isMobile: boolean, command: string) {
  if (isMobile) await page.getByRole("button", { name: "Search" }).click();
  else await page.keyboard.press("ControlOrMeta+k");
  const query = page.getByRole("combobox", { name: "Search notes" });
  await expect(query).toBeFocused();
  await query.fill(command);
  await expect(page.getByRole("option", { name: command })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
}

test("a dialog fades in when tapped open, and appears at once from the palette or the keyboard", async ({
  page,
  fakeGitHub,
  signInAs,
  isMobile,
}, testInfo) => {
  await openNotebook(page, fakeGitHub, signInAs, motionMembers[testInfo.project.name]);
  const dialog = page.getByRole("dialog", { name: "New folder" });

  await page.getByRole("button", { name: "New folder" }).click();
  await expect(dialog).toBeVisible();
  expect((await motionOf(dialog)).animation).not.toBe("none");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();

  await runFromPalette(page, isMobile, "New folder");
  await expect(dialog).toBeVisible();
  expect((await motionOf(dialog)).animation).toBe("none");
  // Escape closes it at once too: no fade on the way out.
  await page.keyboard.press("Escape");
  expect(
    await page.evaluate(() => {
      const closing = document.querySelector('[role="dialog"]');
      return closing === null || getComputedStyle(closing).animationName === "none";
    }),
  ).toBe(true);
  await expect(dialog).toBeHidden();

  await page.getByRole("button", { name: "New folder" }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  expect((await motionOf(dialog)).animation).toBe("none");
});

test("a row's menu scales from its trigger when tapped open, and appears at once from the keyboard", async ({
  page,
  fakeGitHub,
  signInAs,
}, testInfo) => {
  await openNotebook(page, fakeGitHub, signInAs, motionMembers[testInfo.project.name]);
  const menu = page.getByRole("menu");

  // On a desktop the "…" shows while the row is hovered.
  await rowOf(page, "Groceries").hover();
  await actionsOf(page, "Groceries").click();
  await expect(menu).toBeVisible();
  const tapped = await menu.evaluate((node) => {
    const style = getComputedStyle(node);
    return {
      animation: style.animationName,
      transition: style.transitionProperty,
      duration: style.transitionDuration,
      origin: style.transformOrigin,
      overscroll: style.overscrollBehaviorY,
      width: node.getBoundingClientRect().width,
    };
  });
  // Transitions, not keyframes, so a menu reopened mid-close carries on from where it was.
  expect(tapped.animation).toBe("none");
  expect(tapped.transition).toContain("scale");
  expect(tapped.duration).not.toBe("0s");
  // Its origin is where the trigger is, not its own centre.
  expect(tapped.origin).not.toBe(`${tapped.width / 2}px 0px`);
  expect(tapped.overscroll).toBe("contain");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  await rowOf(page, "Groceries").focus();
  await page.keyboard.press("Tab");
  await expect(actionsOf(page, "Groceries")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(menu).toBeVisible();
  expect(await motionOf(menu)).toEqual({ animation: "none", transition: "0s" });
});

test("on a desktop, the sidebar and History open and close at once from the keyboard", async ({
  page,
  fakeGitHub,
  signInAs,
  isMobile,
}, testInfo) => {
  test.skip(isMobile, "The sidebar collapses and History sits beside the note on a desktop");
  await openNotebook(page, fakeGitHub, signInAs, motionMembers[testInfo.project.name]);
  // Panels slide by width and translate; a focus ring's colour may still fade.
  const transitionsRunning = () =>
    page.evaluate(
      () =>
        document
          .getAnimations()
          .filter(
            (animation) =>
              animation instanceof CSSTransition &&
              ["width", "translate"].includes(animation.transitionProperty) &&
              animation.playState === "running",
          ).length,
    );

  await page.getByRole("button", { name: "Hide sidebar" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Show sidebar" })).toBeVisible();
  expect(await transitionsRunning()).toBe(0);
  await page.getByRole("button", { name: "Show sidebar" }).focus();
  await page.keyboard.press("Enter");
  await expect(rowOf(page, "Groceries")).toBeVisible();
  expect(await transitionsRunning()).toBe(0);

  await rowOf(page, "Groceries").click();
  const history = page.getByRole("button", { name: "History" });
  await history.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("complementary", { name: "History" })).toBeVisible();
  expect(await transitionsRunning()).toBe(0);
  await page.keyboard.press("Escape");
  expect(await page.evaluate(() => document.querySelector('aside[aria-label="History"]') === null)).toBe(true);
  // From the button with a pointer, it still slides in.
  await history.click();
  await expect(page.getByRole("complementary", { name: "History" })).toBeVisible();
});

test("on a phone, the back button returns to the tree at once from the keyboard", async ({
  page,
  fakeGitHub,
  signInAs,
  isMobile,
}, testInfo) => {
  test.skip(!isMobile, "The note covers the tree on a phone");
  await openNotebook(page, fakeGitHub, signInAs, motionMembers[testInfo.project.name]);

  await rowOf(page, "Groceries").click();
  await expect(page).toHaveURL(/\/notes\/.+/);
  const back = page.getByRole("button", { name: "Notes", exact: true });
  await expect(back).toBeVisible();
  await back.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL("/notes");
  expect(await page.locator("[data-phase]").getAttribute("data-phase")).toBe("closed");
});

test("on a large phone held sideways, renaming a row doesn't zoom the page", async ({ page, fakeGitHub, signInAs, isMobile }, testInfo) => {
  test.skip(!isMobile, "Only a touch screen zooms into small fields");
  await page.setViewportSize({ width: 932, height: 430 });
  await openNotebook(page, fakeGitHub, signInAs, motionMembers[testInfo.project.name]);

  await actionsOf(page, "Groceries").click();
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const field = page.getByRole("textbox", { name: "Note title" });
  await expect(field).toBeFocused();
  expect(await field.evaluate((node) => getComputedStyle(node).fontSize)).toBe("16px");
});

for (const path of ["/invite-only", "/~offline"]) {
  test(`the words on ${path} are on screen from the first paint`, async ({ page }) => {
    // Chromium never paints content that starts at opacity 0, so a whole-screen entrance leaves the page blank to Lighthouse.
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const hidden = await page.evaluate(() =>
      document.getAnimations().flatMap((animation) => {
        animation.pause();
        animation.currentTime = 0;
        const target = (animation.effect as KeyframeEffect).target as Element;
        const covers = target.querySelector("h1, p, a, button") !== null;
        return covers && Number(getComputedStyle(target).opacity) < 1 ? [target.outerHTML.slice(0, 80)] : [];
      }),
    );
    expect(hidden).toEqual([]);
  });
}

test("a pressed control gives way under the finger, and fades instead when reduced motion is requested", async ({ page }) => {
  await page.goto(`/invite-only?login=${members.stranger}`);
  const button = page.getByRole("link", { name: "Back to the start" });
  const pressed = async () => {
    const box = (await button.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    // Past the 120 ms press transition.
    await page.waitForTimeout(250);
    const style = await button.evaluate((node) => ({ scale: getComputedStyle(node).scale, opacity: getComputedStyle(node).opacity }));
    await page.mouse.up();
    return style;
  };

  expect(await pressed()).toEqual({ scale: "0.97", opacity: "1" });
  await page.goto(`/invite-only?login=${members.stranger}`);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const reduced = await pressed();
  expect(reduced.scale).toBe("1");
  expect(Number(reduced.opacity)).toBeLessThan(1);
});

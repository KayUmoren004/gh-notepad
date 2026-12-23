import { fakeGitHubUrl, notebookMembers } from "./support/env";
import type { FakeGitHubControl } from "../test/fake-github/client";
import { expect, test } from "./support/fixtures";
import { loseIndexedDbWorkOnPagehide } from "./support/webkit-unload";

/** This spec's own member for the running Playwright project: see `notebookMembers`. */
const member = () => notebookMembers.notes[test.info().project.name as "desktop" | "phone"];

/** The messages of the commits that touched `path` in `login`'s personal notebook, newest first, read from the fake GitHub's commits API. */
async function commitMessages(fakeGitHub: FakeGitHubControl, login: string, path: string): Promise<string[]> {
  const token = (await fakeGitHub.accessTokensFor(login)).at(-1);
  const url = new URL(`/repos/${login}/my-notes/commits`, fakeGitHubUrl);
  url.searchParams.set("path", path);
  const response = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  expect(response.ok).toBe(true);
  const commits = (await response.json()) as { commit: { message: string } }[];
  return commits.map(({ commit }) => commit.message);
}

// Every test here writes to the same member's personal notebook on the shared
// fake GitHub, so each one names its notes uniquely.

test("a note is saved on the device, synced, still there after a reload, and on another device", async ({
  page,
  signInAs,
  signInOnAnotherDevice,
  fakeGitHub,
}, testInfo) => {
  const title = `Groceries ${testInfo.project.name} ${Date.now()}`;
  await signInAs(member());
  await expect(page).toHaveURL("/notes");
  // The sync the app starts with is over, so none is under way while the title is typed (see the commit check below).
  await page.waitForLoadState("networkidle");

  await page.getByRole("button", { name: "New note" }).click();
  const titleField = page.getByRole("textbox", { name: "Title" });
  await expect(titleField).toBeFocused();
  await expect(titleField).toHaveValue(/^Untitled/);
  // The untitled placeholder title is selected, so typing replaces it.
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  const body = page.getByRole("textbox", { name: "Note text" });
  await expect(body).toBeFocused();
  // Rich text mode turns the typed Markdown into a list as it goes.
  await page.keyboard.type("- Milk\nBread");

  const status = page.getByRole("status");
  await expect(status).toHaveText("Synced", { timeout: 20_000 });
  // Synced means the notebook on GitHub has it: a Markdown file named after the title.
  const files = await fakeGitHub.files(member(), "my-notes");
  expect(files[`${title}.md`]).toMatch(/^---\nid: [0-9a-f-]{36}\n[\s\S]*\n---\n- Milk\n- Bread\n$/);
  // In one commit under its title: a new note waits for its title, so it is never pushed as "Untitled" and renamed.
  expect(await commitMessages(fakeGitHub, member(), `${title}.md`)).toEqual([`Add "${title}"`]);

  // The note's URL survives the reload, so it is still the open note.
  await page.reload();
  await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue(title);
  await expect(page.getByRole("textbox", { name: "Note text" }).getByRole("listitem")).toHaveText(["Milk", "Bread"]);
  await expect(page.getByRole("status")).toHaveText("Synced");

  const phone = await signInOnAnotherDevice(member());
  await expect(phone).toHaveURL("/notes");
  await phone.getByRole("button", { name: title, exact: true }).click({ timeout: 20_000 });
  await expect(phone.getByRole("textbox", { name: "Note text" }).getByRole("listitem")).toHaveText(["Milk", "Bread"]);
  await expect(phone.getByRole("status")).toHaveText("Synced");
});

test("an edit on one device shows up on the other without a reload", async ({
  page,
  signInAs,
  signInOnAnotherDevice,
}, testInfo) => {
  const title = `Shared thought ${testInfo.project.name} ${Date.now()}`;
  await signInAs(member());
  await page.getByRole("button", { name: "New note" }).click();
  const titleField = page.getByRole("textbox", { name: "Title" });
  await expect(titleField).toBeFocused();
  // Filled rather than typed over the selected placeholder: a pull from a test running alongside
  // may re-title the new note meanwhile, which would drop the selection.
  await titleField.fill(title);
  await page.keyboard.press("Enter");
  // Typed straight after Enter, without waiting for the body to be focused: a person doesn't wait either,
  // and the first letter must land in the body, not stay behind in the title.
  await page.keyboard.type("First draft");
  await expect(page.getByRole("textbox", { name: "Note text" })).toHaveText("First draft");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 20_000 });

  const other = await signInOnAnotherDevice(member());
  await other.getByRole("button", { name: title, exact: true }).click({ timeout: 20_000 });
  await expect(other.getByRole("textbox", { name: "Note text" })).toHaveText("First draft");

  await page.getByRole("textbox", { name: "Note text" }).press("End");
  await page.keyboard.type(", revised");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 20_000 });

  // The other device pulls when it regains focus (and periodically while visible).
  await other.bringToFront();
  await other.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(other.getByRole("textbox", { name: "Note text" })).toHaveText("First draft, revised", {
    timeout: 20_000,
  });
});

test("a tag or a body edit the page shows survives a reload straight after it, and reaches GitHub", async ({ page, signInAs, fakeGitHub }, testInfo) => {
  const title = `Reload soon ${testInfo.project.name} ${Date.now()}-${testInfo.repeatEachIndex}`;
  const tag = `kept-${testInfo.repeatEachIndex}`;
  await signInAs(member());
  await page.getByRole("button", { name: "New note" }).click();
  const titleField = page.getByRole("textbox", { name: "Title" });
  await expect(titleField).toBeFocused();
  await titleField.fill(title);
  await page.keyboard.press("Enter");
  await page.keyboard.type("First line");
  const body = page.getByRole("textbox", { name: "Note text" });
  await expect(body).toHaveText("First line");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 20_000 });

  // A tag: reloaded as soon as its chip shows, as a person closing the tab would.
  await page.getByRole("combobox", { name: "Add tag" }).click();
  await page.keyboard.type(`${tag}\n`);
  await expect(page.getByRole("button", { name: `Remove tag ${tag}` })).toBeVisible();
  await page.reload();
  await expect(titleField).toHaveValue(title, { timeout: 20_000 });
  await expect(page.getByRole("button", { name: `Remove tag ${tag}` })).toBeVisible();

  // A body edit: the same.
  await body.press("End");
  await page.keyboard.type(", then more");
  await expect(body).toHaveText("First line, then more");
  await page.reload();
  await expect(titleField).toHaveValue(title, { timeout: 20_000 });
  await expect(body).toHaveText("First line, then more");
  await expect(page.getByRole("button", { name: `Remove tag ${tag}` })).toBeVisible();

  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 20_000 });
  const files = await fakeGitHub.files(member(), "my-notes");
  expect(files[`${title}.md`]).toMatch(new RegExp(`\\ntags: \\[${tag}\\]\\n`));
  expect(files[`${title}.md`]).toMatch(/\n---\nFirst line, then more\n$/);
});

for (const browser of ["this browser", "a browser that loses IndexedDB work as the page goes, as Safari on iOS does"]) {
  test(`a tag the page shows survives navigating away straight after it, and reaches GitHub, in ${browser}`, async ({ page, signInAs, fakeGitHub }, testInfo) => {
    if (browser !== "this browser") await loseIndexedDbWorkOnPagehide(page);
    const title = `Navigate soon ${testInfo.project.name} ${Date.now()}-${testInfo.repeatEachIndex}`;
    const tag = `tagged-${testInfo.repeatEachIndex}`;
    await signInAs(member());
    await page.getByRole("button", { name: "New note" }).click();
    const titleField = page.getByRole("textbox", { name: "Title" });
    await expect(titleField).toBeFocused();
    await titleField.fill(title);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/notes\/[0-9a-f-]{36}$/);
    const noteUrl = page.url();

    // Tagged, and at once a full page load elsewhere: as a person following a link, or a script setting `location`.
    await page.getByRole("combobox", { name: "Add tag" }).click();
    await page.keyboard.type(`${tag}\n`);
    await expect(page.getByRole("button", { name: `Remove tag ${tag}` })).toBeVisible();
    await page.goto("/notes");
    await expect(page.getByRole("button", { name: "New note" })).toBeVisible({ timeout: 20_000 });

    await page.goto(noteUrl);
    await expect(titleField).toHaveValue(title, { timeout: 20_000 });
    await expect(page.getByRole("button", { name: `Remove tag ${tag}` })).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 20_000 });
    const files = await fakeGitHub.files(member(), "my-notes");
    expect(files[`${title}.md`]).toMatch(new RegExp(`\\ntags: \\[${tag}\\]\\n`));
  });
}

test.describe("phone", () => {
  test.skip(({ isMobile }) => !isMobile, "touch screens only");

  test("typing at the end of a long note keeps the caret above the formatting bar, which clears the home indicator only while the keyboard is down", async ({
    page,
    context,
    signInAs,
    fakeGitHub,
  }) => {
    // A phone with a home indicator, as an iPhone 15 Pro has.
    const devTools = await context.newCDPSession(page);
    await devTools.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 59, right: 0, bottom: 34, left: 0 } });
    await signInAs(member());
    // The notebook exists once the first sync is over.
    await expect(page).toHaveURL("/notes");
    await page.waitForLoadState("networkidle");
    const id = crypto.randomUUID();
    const lines = Array.from({ length: 80 }, (_, index) => `Line ${index + 1} of a long note, long enough to scroll past the keyboard.`);
    await fakeGitHub.commitFiles(member(), "my-notes", {
      message: "A long note",
      files: { [`Long note ${id}.md`]: `---\nid: ${id}\n---\n${lines.join("\n\n")}\n` },
    });
    await page.goto(`/notes/${id}`);
    const body = page.getByRole("textbox", { name: "Note text" });
    await expect(body).toContainText("Line 80", { timeout: 20_000 });
    await body.getByText("Line 2 of").click();
    const bar = page.getByRole("toolbar", { name: "Formatting", exact: true });
    await expect(bar).toBeVisible();

    /** Where the bar, its buttons and the caret are, and the bottom of the visible page. */
    const measure = () =>
      page.evaluate(() => {
        const toolbar = document.querySelector('[role="toolbar"][aria-label="Formatting"]');
        if (!toolbar) throw new Error("no formatting bar");
        const box = toolbar.getBoundingClientRect();
        const buttons = Math.max(...[...toolbar.querySelectorAll("button")].map((button) => button.getBoundingClientRect().bottom));
        const range = getSelection()?.getRangeAt(0).cloneRange();
        range?.collapse(false);
        const caret = range?.getBoundingClientRect();
        const viewport = window.visualViewport;
        return {
          barTop: box.top,
          barBottom: box.bottom,
          buttonsBottom: buttons,
          caretBottom: caret && caret.height > 0 ? caret.bottom : null,
          visibleBottom: (viewport?.offsetTop ?? 0) + (viewport?.height ?? innerHeight),
          innerHeight,
        };
      });
    const typeAtEnd = async (text: string) => {
      await body.press("Control+End");
      await page.keyboard.type(text);
    };

    // No software keyboard (a hardware one, or the keyboard hidden): the bar sits on the screen's bottom edge, its buttons clear of the home indicator.
    await typeAtEnd(" end");
    await expect.poll(async () => (await measure()).caretBottom).not.toBeNull();
    let at = await measure();
    expect(Math.round(at.barBottom)).toBe(at.innerHeight);
    expect(at.buttonsBottom).toBeLessThanOrEqual(at.innerHeight - 34);
    expect(at.caretBottom).toBeLessThanOrEqual(at.barTop);

    // The software keyboard up (it shrinks the visual viewport on iOS): no home indicator to clear, so the bar rests right on the keyboard.
    const keyboardHeight = 336;
    await page.evaluate((height) => {
      const viewport = window.visualViewport;
      if (!viewport) throw new Error("no visual viewport");
      Object.defineProperty(viewport, "height", { configurable: true, get: () => innerHeight - height });
      viewport.dispatchEvent(new Event("resize"));
    }, keyboardHeight);
    await expect.poll(async () => Math.round((await measure()).barBottom)).toBe(at.innerHeight - keyboardHeight);
    await typeAtEnd(" and more");
    at = await measure();
    expect(at.barBottom - at.buttonsBottom).toBeLessThanOrEqual(8);
    expect(at.caretBottom).toBeLessThanOrEqual(at.barTop);
  });
});

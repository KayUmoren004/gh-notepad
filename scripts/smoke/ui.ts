/**
 * Driving the app the way a person does, by its accessible names: the same
 * selectors and moves the end-to-end specs use (`e2e/*.spec.ts`).
 */
import { expect, type Locator, type Page } from "@playwright/test";

/** How long a sync may take: typing pause, pull, commit, on a real network. */
export const SYNC_MS = 60_000;

/** A 1×1 PNG, as the attachment specs use. */
export const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
export const pngBytes = Uint8Array.from(Buffer.from(pngBase64, "base64"));

export const status = (page: Page) => page.getByRole("status").filter({ hasText: /^(Saved|Synced|Syncing|Offline)/ }).first();
export const noteText = (page: Page) => page.getByRole("textbox", { name: "Note text" });
export const titleField = (page: Page) => page.getByRole("textbox", { name: "Title" });
export const notebooksOf = (page: Page) => page.getByRole("region", { name: "Notebooks" });
export const notebookRow = (page: Page, name: string) => notebooksOf(page).getByRole("button", { name, exact: true });
export const imagesIn = (body: Locator) => body.locator("img:not(.ProseMirror-separator)");
export const modeToggle = (page: Page) => page.getByRole("group", { name: "Editing mode" });

/** Milliseconds since `start`. */
export const since = (start: number) => Date.now() - start;

/** Waits for the indicator to read exactly `Synced`, and returns how long that took. */
export async function synced(page: Page, timeout = SYNC_MS): Promise<number> {
  const start = Date.now();
  await expect(page.getByRole("status").filter({ hasText: /^Synced$/ }).first()).toBeVisible({ timeout });
  return since(start);
}

/** Waits for the indicator to read `text` (e.g. "Saved · Offline"). */
export async function statusIs(page: Page, text: string | RegExp, timeout = SYNC_MS): Promise<number> {
  const start = Date.now();
  await expect(page.getByRole("status").filter({ hasText: text }).first()).toBeVisible({ timeout });
  return since(start);
}

/** Opens `/notes` and waits until the app is ready to write. */
export async function openApp(page: Page) {
  await page.goto("/notes");
  await expect(page).toHaveURL(/\/notes/, { timeout: 30_000 });
  await expect(page.getByRole("button", { name: "New note" }).first()).toBeVisible({ timeout: 30_000 });
}

/** On a phone the open note covers the list, and its "Notes" button leads back. */
export async function showList(page: Page) {
  const back = page.getByRole("button", { name: "Notes", exact: true });
  if (await back.isVisible()) await back.click();
}

/** Creates a note in the personal notebook titled `title`, leaving the cursor in its body. */
export async function newNote(page: Page, title: string): Promise<Locator> {
  await showList(page);
  await page.getByRole("button", { name: "New note" }).first().click();
  const field = titleField(page);
  await expect(field).toBeFocused();
  // Filled in one go: a pull that re-titles the placeholder would collapse a selection typed over.
  await field.fill(title);
  await expect(field).toHaveValue(title);
  await page.keyboard.press("Enter");
  const body = noteText(page);
  await expect(body).toBeFocused();
  return body;
}

/** Creates a note and types `body` into it (each line a paragraph), then waits until it is synced. */
export async function writeNote(page: Page, title: string, body: string): Promise<number> {
  await newNote(page, title);
  await page.keyboard.type(body);
  return synced(page);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Opens the note called `title`: from the notebook tree when its row is in
 * view, otherwise through the command palette (a big notebook renders only the
 * rows in view).
 */
export async function openNote(page: Page, title: string, timeout = 20_000) {
  await showList(page);
  const row = page.getByRole("button", { name: title, exact: true }).first();
  if (await row.isVisible().catch(() => false)) {
    await row.click();
  } else {
    await expect(async () => {
      await page.keyboard.press("Escape");
      await page.keyboard.press("ControlOrMeta+k");
      const palette = page.getByRole("dialog", { name: "Search" });
      await palette.getByRole("combobox", { name: "Search notes" }).fill(title);
      await palette.getByRole("option", { name: new RegExp(escapeRegExp(title)) }).first().click({ timeout: 2_000 });
    }).toPass({ timeout });
  }
  await expect(titleField(page)).toHaveValue(title, { timeout: 10_000 });
}

/** Waits until the note list (or palette) can find `title`, pulling on focus meanwhile. */
export async function openNoteWhenItArrives(page: Page, title: string, timeout = SYNC_MS): Promise<number> {
  const start = Date.now();
  await expect(async () => {
    await refocus(page);
    await openNote(page, title, 5_000);
  }).toPass({ timeout, intervals: [2_000, 5_000] });
  return since(start);
}

/** Puts the cursor at the end of the paragraph holding `text` and types `suffix` after it. */
export async function appendTo(page: Page, text: string, suffix: string) {
  await noteText(page).getByText(text, { exact: true }).click();
  await page.keyboard.press("End");
  await page.keyboard.type(suffix);
}

/** Brings the page back to the front, which pulls what changed elsewhere. */
export async function refocus(page: Page) {
  await page.bringToFront();
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

export async function goOffline(page: Page) {
  await page.context().setOffline(true);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
}

/** Playwright's offline mode cuts the network; the browser's own `online` event follows a reconnect. */
export async function reconnect(page: Page) {
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
}

/** Waits until the open note's text contains `text`, pulling on focus meanwhile; returns how long it took. */
export async function noteShows(page: Page, text: string, timeout = SYNC_MS): Promise<number> {
  const start = Date.now();
  await expect(async () => {
    await refocus(page);
    await expect(noteText(page)).toContainText(text, { timeout: 3_000 });
  }).toPass({ timeout, intervals: [2_000, 5_000] });
  return since(start);
}

/** Deletes the open note from its "More" menu and returns the toast. */
export async function deleteOpenNote(page: Page, title: string): Promise<Locator> {
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();
  const toast = page.locator("[data-sonner-toast]", { hasText: `Deleted "${title}"` });
  await expect(toast).toBeVisible();
  return toast;
}

/** Opens the Trash view. */
export async function openTrash(page: Page) {
  await showList(page);
  const button = page.getByRole("complementary", { name: "Sidebar" }).getByRole("button", { name: "Trash" });
  if (await button.isVisible().catch(() => false)) await button.click();
  else await page.goto("/notes/trash");
  await expect(page).toHaveURL(/\/notes\/trash/);
}

export const trashItem = (page: Page, name: string) =>
  page.getByRole("region", { name: "Trash" }).getByRole("list", { name: "In the Trash" }).getByRole("listitem").filter({ hasText: name });

/** Folds the personal notebook in the tree, so other notebooks' rows are in view. */
export async function foldPersonalNotebook(page: Page) {
  const personal = notebookRow(page, "my-notes");
  await expect(personal).toBeVisible({ timeout: SYNC_MS });
  if ((await personal.getAttribute("aria-expanded")) !== "false") await personal.click();
  await expect(personal).toHaveAttribute("aria-expanded", "false");
}

/** Pastes a file into the editor, as the clipboard would carry it. */
export async function pasteImage(editor: Locator, name = "beach.png") {
  await editor.evaluate(
    (element, { name, base64 }) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], name, { type: "image/png" }));
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    },
    { name, base64: pngBase64 },
  );
}

/** Waits for the image in `body` to have loaded: a broken or missing image has no natural width. */
export async function loadedImage(body: Locator): Promise<Locator> {
  const image = imagesIn(body).first();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), { timeout: 20_000 }).toBeGreaterThan(0);
  return image;
}

/** Resolves once the service worker has stored the page this tab is showing (`e2e/support/service-worker.ts`). */
export async function waitUntilAvailableOffline(page: Page, timeout = 60_000) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const shell = location.pathname.startsWith("/notes") ? new URL("/notes", location.href).href : location.href;
          return !!(await caches.match(shell));
        }),
      { timeout },
    )
    .toBe(true);
}

export async function waitUntilControlled(page: Page, timeout = 60_000) {
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout }).toBe(true);
}

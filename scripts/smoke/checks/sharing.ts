/**
 * 4.08 share link, 4.09 shared notebook.
 */
import { expect, type Browser, type Page } from "@playwright/test";
import {
  appendTo,
  deleteOpenNote,
  foldPersonalNotebook,
  loadedImage,
  newNote,
  noteShows,
  noteText,
  notebookRow,
  openApp,
  openNote,
  openNoteWhenItArrives,
  openTrash,
  pasteImage,
  SYNC_MS,
  synced,
  titleField,
  trashItem,
} from "../ui";
import { titled, type CheckContext, type CheckDefinition } from "../world";

const secondsOf = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** The Share button in the note's actions ("New shared notebook" also contains the word). */
const shareButton = (page: Page, name = "Share") => page.getByRole("button", { name, exact: true });

/** The link's HTTP status for a visitor with no cookies. */
async function statusFor(browser: Browser, link: string): Promise<number> {
  const visitor = await browser.newContext();
  try {
    return (await visitor.request.get(link, { maxRedirects: 0 })).status();
  } finally {
    await visitor.close();
  }
}

/** Polls the link until its status satisfies `wanted`, returning the status and how long it took. */
async function linkBecomes(browser: Browser, link: string, wanted: (status: number) => boolean): Promise<string> {
  const start = Date.now();
  let last = 0;
  await expect
    .poll(async () => {
      last = await statusFor(browser, link);
      return wanted(last);
    }, { timeout: SYNC_MS, intervals: [1_000, 2_000, 5_000] })
    .toBe(true);
  return `HTTP ${last} after ${secondsOf(Date.now() - start)}`;
}

/** Shares the open note and returns its link; skips the check if this deployment can't share. */
async function createLink(check: CheckContext, page: Page): Promise<string> {
  await shareButton(page).click();
  const dialog = page.getByRole("dialog", { name: "Share" });
  await expect(dialog).toBeVisible();
  if (await dialog.getByText("Sharing isn't available on this deployment").isVisible()) {
    check.skip("sharing isn't available on this deployment (no Vercel Blob share store)");
  }
  await dialog.getByRole("button", { name: "Create link" }).click();
  const field = dialog.getByRole("textbox", { name: "Share link" });
  await expect(field).toHaveValue(/\/s\/[A-Za-z0-9_-]{22}$/, { timeout: SYNC_MS });
  const link = await field.inputValue();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  return link;
}

export const shareLink: CheckDefinition = {
  id: "4.08",
  title: "Share link",
  run: async (check) => {
    const { world } = check;
    const title = titled(world, "share");
    const other = titled(world, "share forever");
    const page = await check.page(await check.ownerContext());
    const browser = world.browser;
    await openApp(page);

    let link = "";
    await check.step("a note with an image is shared, and a browser with no cookies reads it with the image", async () => {
      const body = await newNote(page, title);
      await page.keyboard.type("Day one was sunny.");
      await pasteImage(body);
      await loadedImage(body);
      await synced(page);
      link = await createLink(check, page);
      const visitor = await check.context();
      const view = await check.page(visitor);
      const response = await view.goto(link);
      expect(response?.status()).toBe(200);
      await expect(view.getByRole("heading", { level: 1, name: title })).toBeVisible();
      await expect(view.getByText("Day one was sunny.")).toBeVisible();
      const image = view.locator("article img").first();
      await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth), { timeout: 20_000 }).toBeGreaterThan(0);
      await check.screenshot(view, "public-view");
      const imageStatus = (await visitor.request.get(new URL((await image.getAttribute("src")) ?? "", link).toString())).status();
      await visitor.close();
      return `HTTP ${response?.status()}, title, text and image shown (image HTTP ${imageStatus})`;
    });
    await check.step("after an edit syncs, the link shows the edit", async () => {
      await noteText(page).focus();
      await page.keyboard.press("ControlOrMeta+End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Day two brought rain.");
      await synced(page);
      const start = Date.now();
      await expect
        .poll(async () => {
          const visitor = await browser.newContext();
          const html = await (await visitor.request.get(link)).text();
          await visitor.close();
          return html.includes("Day two brought rain.");
        }, { timeout: SYNC_MS, intervals: [1_000, 2_000, 5_000] })
        .toBe(true);
      return `shown ${secondsOf(Date.now() - start)} after Synced`;
    });
    await check.step("moved to the Trash, the link stops working", async () => {
      await deleteOpenNote(page, title);
      return linkBecomes(browser, link, (status) => status !== 200);
    });
    await check.step("restored from the Trash, the same link works again", async () => {
      await openTrash(page);
      await trashItem(page, title).getByRole("button", { name: `Restore ${title}` }).click();
      return linkBecomes(browser, link, (status) => status === 200);
    });
    await check.step("Stop sharing: the link stops working", async () => {
      await openNote(page, title);
      await shareButton(page, "Share, link active").click();
      const dialog = page.getByRole("dialog", { name: "Share" });
      await dialog.getByRole("button", { name: "Stop sharing" }).click();
      await expect(dialog.getByText("The link stops working for everyone who has it.")).toBeVisible();
      await dialog.getByRole("button", { name: "Stop sharing" }).click();
      await expect(dialog.getByText("Not shared")).toBeVisible();
      await page.keyboard.press("Escape");
      return linkBecomes(browser, link, (status) => status === 404 || status === 410);
    });
    await check.step("another note shared, then deleted for good: its link stops working", async () => {
      await newNote(page, other);
      await page.keyboard.type("Shared, then deleted for good.");
      await synced(page);
      const second = await createLink(check, page);
      expect(await statusFor(browser, second)).toBe(200);
      await deleteOpenNote(page, other);
      await openTrash(page);
      await trashItem(page, other).getByRole("button", { name: `Delete ${other} forever` }).click();
      const confirm = page.getByRole("alertdialog");
      await expect(confirm).toContainText(`Delete "${other}" forever?`);
      await confirm.getByRole("button", { name: "Delete forever" }).click();
      await expect(trashItem(page, other)).toHaveCount(0);
      return `was HTTP 200; ${await linkBecomes(browser, second, (status) => status !== 200)}`;
    });
  },
};

export const sharedNotebook: CheckDefinition = {
  id: "4.09",
  title: "Shared notebook",
  run: async (check) => {
    const { world } = check;
    const second = world.accounts.second;
    if (!world.secondState || !second) return check.skip("no saved second account: run `npm run smoke:login -- --app <url> --account second`");
    const name = `smoke-${world.runId}`;
    const owner = world.accounts.owner;
    const title = titled(world, "shared");
    const ownerPage = await check.page(await check.ownerContext());
    const optionsFor = (page: Page) => page.getByRole("button", { name: `Options for ${name}` });

    await check.step(`the owner creates the shared notebook ${owner}/${name}`, async () => {
      await openApp(ownerPage);
      await foldPersonalNotebook(ownerPage);
      await ownerPage.getByRole("button", { name: "New shared notebook" }).click();
      const dialog = ownerPage.getByRole("dialog", { name: "New shared notebook" });
      await dialog.getByRole("textbox", { name: "Notebook name" }).fill(name);
      await expect(dialog).toContainText(`Will be created as ${owner}/${name}`);
      world.created.sharedNotebook = name;
      await dialog.getByRole("button", { name: "Create notebook" }).click();
      await expect(dialog).toHaveCount(0, { timeout: SYNC_MS });
      await expect(notebookRow(ownerPage, name)).toBeVisible({ timeout: SYNC_MS });
      const visibility = await world.github.visibility(owner, name, "main").catch(() => "unknown");
      return `on GitHub: ${visibility}`;
    });
    await check.step(`the owner invites ${second}`, async () => {
      await optionsFor(ownerPage).click();
      await ownerPage.getByRole("menuitem", { name: "Collaborators…" }).click();
      const settings = ownerPage.getByRole("dialog", { name });
      await settings.getByRole("textbox", { name: "GitHub username to invite" }).fill(second);
      world.created.invited = second;
      await settings.getByRole("button", { name: "Invite" }).click();
      await expect(settings.getByRole("status")).toHaveText(`Invited ${second}. GitHub lets them know.`, { timeout: SYNC_MS });
      await expect(settings.getByRole("region", { name: "Invited" })).toContainText(second);
      await settings.getByRole("button", { name: "Done" }).click();
    });

    const secondPage = await check.page(await check.context({ state: world.secondState }));
    await check.step(`${second}, off the allow list, can now sign in, and signing in accepted nothing`, async () => {
      await secondPage.goto("/");
      await secondPage.getByRole("link", { name: "Sign in with GitHub" }).first().click();
      await world.signIn.completeGitHub(secondPage, "second");
      await expect(secondPage).toHaveURL(/\/notes/, { timeout: 30_000 });
      const invitations = secondPage.getByRole("region", { name: "Invitations" });
      await expect(invitations).toContainText(`${owner} invited you to ${name}`, { timeout: SYNC_MS });
      const people = await ownerPage.request.get(`/api/notebooks/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/collaborators`);
      const logins = ((await people.json()) as { collaborators: { login: string }[] }).collaborators.map((person) => person.login.toLowerCase());
      expect(logins).not.toContain(second.toLowerCase());
      return `lands on /notes with the invitation waiting in the app; not yet a collaborator on GitHub (${logins.join(", ")})`;
    });
    await check.step(`${second} accepts the invitation in the app; the notebook joins their sidebar`, async () => {
      const invitations = secondPage.getByRole("region", { name: "Invitations" });
      await invitations.getByRole("button", { name: `Accept the invitation to ${name}` }).click();
      await expect(notebookRow(secondPage, name)).toBeVisible({ timeout: SYNC_MS });
      await optionsFor(ownerPage).click();
      await ownerPage.getByRole("menuitem", { name: "Collaborators…" }).click();
      const settings = ownerPage.getByRole("dialog", { name });
      await expect(settings.getByRole("region", { name: "Collaborators" })).toContainText(second, { timeout: SYNC_MS });
      await settings.getByRole("button", { name: "Done" }).click();
      return `the owner's Collaborators list shows ${second}`;
    });
    await check.step(`${second} writes a note in it; the owner sees it`, async () => {
      await optionsFor(secondPage).click();
      await secondPage.getByRole("menuitem", { name: "New note" }).click();
      await expect(titleField(secondPage)).toBeFocused();
      await titleField(secondPage).fill(title);
      await titleField(secondPage).press("Enter");
      await expect(noteText(secondPage)).toBeFocused();
      await secondPage.keyboard.type("Alpha\nBravo");
      await synced(secondPage);
      const took = await openNoteWhenItArrives(ownerPage, title);
      await expect(noteText(ownerPage)).toContainText("Bravo");
      return `after ${secondsOf(took)}`;
    });
    await check.step(`the owner edits it; ${second} sees the edit`, async () => {
      await appendTo(ownerPage, "Alpha", " from the owner");
      await synced(ownerPage);
      return `after ${secondsOf(await noteShows(secondPage, "Alpha from the owner"))}`;
    });
    await check.step(`the owner removes ${second} as a collaborator`, async () => {
      await optionsFor(ownerPage).click();
      await ownerPage.getByRole("menuitem", { name: "Collaborators…" }).click();
      const settings = ownerPage.getByRole("dialog", { name });
      await settings.getByRole("button", { name: `Remove ${second}` }).click();
      await expect(settings.getByRole("region", { name: "Collaborators" })).not.toContainText(second, { timeout: SYNC_MS });
      await settings.getByRole("button", { name: "Done" }).click();
      world.created.invited = undefined;
    });
    if (!world.waitAccess) {
      check.skipStep(`the hourly access re-check was not waited for (pass --wait-access to wait up to 65 minutes for ${second}'s sync to ask it to sign in again, then land on the invite-only screen)`);
      return;
    }
    await check.step(`within the hour, ${second}'s sync asks it to sign in again, which lands on the invite-only screen`, async () => {
      const start = Date.now();
      const prompt = secondPage.getByRole("alert").filter({ hasText: "Sign in again to sync" });
      await expect(async () => {
        await secondPage.evaluate(() => window.dispatchEvent(new Event("focus")));
        await expect(prompt).toBeVisible({ timeout: 5_000 });
      }).toPass({ timeout: 65 * 60_000, intervals: [60_000] });
      const waited = Date.now() - start;
      await prompt.getByRole("link", { name: "Sign in again" }).click();
      await world.signIn.completeGitHub(secondPage, "second");
      await expect(secondPage).toHaveURL(/\/invite-only/, { timeout: 30_000 });
      return `asked after ${Math.round(waited / 60_000)} min; signing in again lands on the invite-only screen`;
    });
  },
};

/**
 * 4.11 history restore, 4.12 trash, 4.14 v1 migration.
 */
import { expect, type Page } from "@playwright/test";
import { appendTo, deleteOpenNote, newNote, noteText, openApp, openNote, openTrash, showList, SYNC_MS, synced, trashItem } from "../ui";
import { titled, type CheckDefinition, type World } from "../world";

const versionsOf = (world: World, path: string) => world.github.versions(world.accounts.owner, "my-notes", world.branch, path);
const personalFiles = (world: World) => world.github.files(world.accounts.owner, "my-notes", world.branch);

/** The History panel: a side panel on a desktop, a full-screen sheet on a phone. */
function historyPanel(page: Page) {
  return page.getByRole("complementary", { name: "History" }).or(page.getByRole("dialog", { name: "History" }));
}

export const historyRestore: CheckDefinition = {
  id: "4.11",
  title: "History restore",
  run: async (check) => {
    const { world } = check;
    const title = titled(world, "history");
    const path = `${title}.md`;
    const page = await check.page(await check.ownerContext());
    await openApp(page);
    await check.step("a note is written and edited, each synced as a version", async () => {
      await newNote(page, title);
      await page.keyboard.type("First version");
      await synced(page);
      await appendTo(page, "First version", ", then a second");
      await synced(page);
      await expect.poll(async () => (await versionsOf(world, path)).length, { timeout: SYNC_MS }).toBeGreaterThanOrEqual(2);
      return `${(await versionsOf(world, path)).length} commits on GitHub`;
    });
    const panel = historyPanel(page);
    let preview = "";
    await check.step("History lists the versions; an older one previews read-only", async () => {
      await page.getByRole("button", { name: "History", exact: true }).click();
      await expect(panel).toBeVisible();
      const versions = panel.getByRole("list", { name: "Versions" });
      await expect(versions.getByRole("listitem").first()).toBeVisible({ timeout: SYNC_MS });
      const expand = versions.getByRole("button", { name: "Show this session's changes" }).first();
      let older;
      if (await expand.isVisible()) {
        // One editing session: its changes are listed under it, newest first.
        await expand.click();
        older = versions.getByRole("list", { name: /^Changes / }).first().getByRole("button").nth(1);
      } else {
        older = versions.getByRole("listitem").nth(1).getByRole("button").first();
      }
      await older.click();
      const document = panel.getByRole("document", { name: "Version preview" });
      await expect(document).toHaveAttribute("contenteditable", "false");
      await expect(document).not.toHaveText("");
      preview = (await document.innerText()).trim();
      await check.screenshot(page, "preview");
      return `preview: "${preview}"`;
    });
    await check.step("its diff against the note as it is shows removed and added lines", async () => {
      await panel.getByRole("button", { name: "Changes" }).click();
      const changed = panel.locator("[data-change=removed], [data-change=added]");
      await expect(changed.first()).toBeVisible();
      return `${await changed.count()} changed lines marked`;
    });
    await check.step("restoring it makes it the note's text, synced as a new version; the older ones remain", async () => {
      const before = (await versionsOf(world, path)).length;
      await panel.getByRole("button", { name: "Restore this version" }).click();
      await page.getByRole("alertdialog", { name: "Restore this version?" }).getByRole("button", { name: "Restore" }).click();
      await expect(noteText(page)).toHaveText(preview);
      await synced(page);
      await expect.poll(async () => (await versionsOf(world, path)).length, { timeout: SYNC_MS }).toBe(before + 1);
      const text = (await world.github.text(world.accounts.owner, "my-notes", world.branch, path)) ?? "";
      expect(text.trimEnd().endsWith(preview)).toBe(true);
      return `${before} commits before, ${before + 1} after; GitHub has the restored text`;
    });
  },
};

export const trash: CheckDefinition = {
  id: "4.12",
  title: "Trash",
  run: async (check) => {
    const { world } = check;
    const folder = titled(world, "folder");
    const title = titled(world, "trash");
    const inFolder = `${folder}/${title}.md`;
    const page = await check.page(await check.ownerContext());
    await openApp(page);
    await check.step(`a note in the folder "${folder}" is synced`, async () => {
      await page.getByRole("button", { name: "New folder" }).first().click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("textbox", { name: "Folder name" }).fill(folder);
      await dialog.getByRole("button", { name: "Create" }).click();
      await newNote(page, title);
      await page.keyboard.type("Kept in a folder");
      await synced(page);
      await page.getByRole("button", { name: "More" }).click();
      await page.getByRole("menuitem", { name: "Move to…" }).click();
      const sheet = page.getByRole("dialog", { name: `Move ${title} to` });
      await sheet.getByRole("button", { name: folder, exact: true }).click();
      await expect(sheet).toBeHidden();
      await synced(page);
      await expect.poll(async () => (await personalFiles(world)).has(inFolder), { timeout: SYNC_MS }).toBe(true);
      return inFolder;
    });
    await check.step("deleted, then Undo in the toast: back where it was", async () => {
      await openNote(page, title);
      const toast = await deleteOpenNote(page, title);
      await toast.getByRole("button", { name: "Undo" }).click();
      await expect(toast).toHaveCount(0);
      await expect
        .poll(async () => {
          const files = await personalFiles(world);
          return files.has(inFolder) && ![...files.keys()].some((path) => path.startsWith(".trash/") && path.endsWith(`${title}.md`));
        }, { timeout: SYNC_MS })
        .toBe(true);
      return `GitHub: ${inFolder}, nothing in .trash/`;
    });
    await check.step("deleted again: it is in the Trash on GitHub", async () => {
      await openNote(page, title);
      await deleteOpenNote(page, title);
      await expect
        .poll(async () => (await personalFiles(world)).has(`.trash/${inFolder}`), { timeout: SYNC_MS })
        .toBe(true);
      return `.trash/${inFolder}`;
    });
    await check.step("restored from the Trash view to its original folder", async () => {
      await openTrash(page);
      const item = trashItem(page, title);
      await expect(item).toBeVisible({ timeout: SYNC_MS });
      await check.screenshot(page, "trash-view");
      await item.getByRole("button", { name: `Restore ${title}` }).click();
      await expect(item).toHaveCount(0);
      await expect
        .poll(async () => {
          const files = await personalFiles(world);
          return files.has(inFolder) && !files.has(`.trash/${inFolder}`);
        }, { timeout: SYNC_MS })
        .toBe(true);
      await showList(page);
      return `GitHub: ${inFolder} again`;
    });
  },
};

export const v1Migration: CheckDefinition = {
  id: "4.14",
  title: "v1 migration",
  run: async (check) => {
    const { world } = check;
    const v1 = [...world.baseline].filter((path) => path === "metadata.json" || /^notes\/[^/]+\.json$/.test(path));
    if (v1.length === 0) return check.skip("no v1 data in my-notes (no notes/*.json or metadata.json)");
    check.manual(`my-notes holds v1 data (${v1.length} files): its conversion happens on the first sign-in of a device and can't be repeated by a script; spot-check a few converted notes against v1 by hand`);
  },
};

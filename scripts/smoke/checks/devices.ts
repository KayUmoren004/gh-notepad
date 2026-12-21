/**
 * 4.06 offline, 4.07 second device.
 */
import { expect } from "@playwright/test";
import {
  appendTo,
  deleteOpenNote,
  goOffline,
  newNote,
  noteShows,
  noteText,
  openApp,
  openNote,
  openNoteWhenItArrives,
  reconnect,
  showList,
  statusIs,
  SYNC_MS,
  synced,
  waitUntilAvailableOffline,
  writeNote,
} from "../ui";
import { titled, type CheckDefinition, type World } from "../world";

const secondsOf = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

async function personalFiles(world: World): Promise<Map<string, string>> {
  return world.github.files(world.accounts.owner, "my-notes", world.branch);
}

const personalText = (world: World, path: string) => world.github.text(world.accounts.owner, "my-notes", world.branch, path);

export const offline: CheckDefinition = {
  id: "4.06",
  title: "Offline",
  run: async (check) => {
    const { world } = check;
    const kept = titled(world, "offline edit");
    const doomed = titled(world, "offline delete");
    const created = titled(world, "offline new");
    const context = await check.ownerContext({ serviceWorkers: "allow" });
    const page = await check.page(context);

    await check.step("two notes written online are synced, and the app is stored for offline use", async () => {
      await openApp(page);
      await writeNote(page, kept, "Written online");
      await writeNote(page, doomed, "Delete me offline");
      await showList(page);
      await waitUntilAvailableOffline(page);
    });
    await check.step("offline: a note created, one edited and one deleted, all \"Saved · Offline\"", async () => {
      await goOffline(page);
      await newNote(page, created);
      await page.keyboard.type("Written offline");
      await statusIs(page, "Saved · Offline");
      await openNote(page, kept);
      await appendTo(page, "Written online", ", edited offline");
      await statusIs(page, "Saved · Offline");
      await openNote(page, doomed);
      await deleteOpenNote(page, doomed);
      // A person's pause: the device store writes a quarter second after the last change (ADR 0002), and a reload
      // in the same instant can outrun that write.
      await page.waitForTimeout(1_500);
    });
    await check.step("reloaded while offline, the app opens from the service worker with the notes", async () => {
      const response = await page.reload();
      expect(response?.fromServiceWorker()).toBe(true);
      await openNote(page, created);
      await expect(noteText(page)).toHaveText("Written offline");
      await check.screenshot(page, "offline-reload");
      return "served by the service worker; the note written offline is there";
    });
    await check.step("back online, everything syncs to GitHub", async () => {
      const start = Date.now();
      await reconnect(page);
      await synced(page);
      await expect
        .poll(async () => {
          const files = await personalFiles(world);
          return {
            created: files.has(`${created}.md`),
            deletedFromRoot: !files.has(`${doomed}.md`),
            inTrash: files.has(`.trash/${doomed}.md`),
          };
        }, { timeout: SYNC_MS })
        .toEqual({ created: true, deletedFromRoot: true, inTrash: true });
      await expect.poll(async () => (await personalText(world, `${kept}.md`)) ?? "", { timeout: SYNC_MS }).toContain("Written online, edited offline");
      return `created, edited and moved to .trash/ on GitHub ${secondsOf(Date.now() - start)} after reconnecting`;
    });
  },
};

export const installApp: CheckDefinition = {
  id: "4.06",
  title: "Install the app",
  run: async (check) =>
    check.manual(
      "Playwright can't press the browser's install button or start the installed app; the offline start was checked in a browser tab instead. By hand: install from the address bar, quit, go offline, open the app: it opens with your notes",
    ),
};

export const secondDevice: CheckDefinition = {
  id: "4.07",
  title: "Second device",
  run: async (check) => {
    const { world } = check;
    const title = titled(world, "devices");
    const laptop = await check.page(await check.ownerContext());
    const phone = await check.page(await check.ownerContext({ phone: true }));
    check.info("laptop: Desktop Chrome profile; phone: Pixel 7 profile; each with its own storage, signed in as the owner");

    await check.step("a note written on the laptop appears on the phone", async () => {
      await openApp(laptop);
      await writeNote(laptop, title, "Alpha\nBravo\nCharlie");
      await openApp(phone);
      const took = await openNoteWhenItArrives(phone, title);
      await expect(noteText(phone)).toContainText("Charlie");
      return `after ${secondsOf(took)}`;
    });
    await check.step("an edit on the phone appears on the laptop", async () => {
      await appendTo(phone, "Bravo", " from the phone");
      await synced(phone);
      return `after ${secondsOf(await noteShows(laptop, "Bravo from the phone"))}`;
    });
    await check.step("different paragraphs edited on both, the phone offline: merged everywhere, no conflict copy", async () => {
      await goOffline(phone);
      await appendTo(phone, "Charlie", " offline on the phone");
      await statusIs(phone, "Saved · Offline");
      await appendTo(laptop, "Alpha", " from the laptop");
      await synced(laptop);
      await reconnect(phone);
      await expect(noteText(phone)).toContainText("Alpha from the laptop", { timeout: SYNC_MS });
      await expect(noteText(phone)).toContainText("Charlie offline on the phone");
      await synced(phone);
      const text = (await personalText(world, `${title}.md`)) ?? "";
      expect(text).toMatch(/Alpha from the laptop\n\nBravo from the phone\n\nCharlie offline on the phone\n$/);
      expect((await personalFiles(world)).has(`${title} (conflict copy).md`)).toBe(false);
      return `laptop shows it after ${secondsOf(await noteShows(laptop, "Charlie offline on the phone"))}`;
    });
    await check.step("the same line edited on both: one version stays, the other is a conflict copy with a notice", async () => {
      await goOffline(phone);
      await appendTo(phone, "Alpha from the laptop", " and the phone");
      await statusIs(phone, "Saved · Offline");
      await appendTo(laptop, "Alpha from the laptop", ", twice");
      await synced(laptop);
      await reconnect(phone);
      await synced(phone);
      await expect(noteText(phone)).toContainText("Alpha from the laptop and the phone");
      await showList(phone);
      const notice = phone.getByRole("alert", { name: "1 note couldn't be merged" });
      await expect(notice).toBeVisible();
      await expect(notice).toContainText(title);
      await check.screenshot(phone, "conflict-notice");
      await expect
        .poll(async () => {
          const files = await personalFiles(world);
          return files.has(`${title}.md`) && files.has(`${title} (conflict copy).md`);
        }, { timeout: SYNC_MS })
        .toBe(true);
      const kept = (await personalText(world, `${title}.md`)) ?? "";
      const copy = (await personalText(world, `${title} (conflict copy).md`)) ?? "";
      expect(kept).toContain("Alpha from the laptop and the phone");
      expect(copy).toContain("Alpha from the laptop, twice");
      return "the note keeps the phone's line, the conflict copy the laptop's; the notice names the note";
    });
  },
};

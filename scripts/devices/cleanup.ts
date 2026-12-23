/**
 * Removing a run's test data through a browser that doesn't hang: Playwright's
 * desktop Chromium, signed in with the saved sign-in (`npm run devices:login`,
 * manual-results/.auth/devices.json), rather than the simulator whose session
 * may be stuck or gone by the end of a run (the owner's iPhone left both notes
 * behind: "Delete forever" not on screen, the More menu not opening).
 *
 * The same steps serve 5.99 (checks.ts), where the run knows its notes by the
 * routes they opened at, and `npm run devices -- --cleanup <run id>`, which
 * finds them in the notebook by their title prefix "Devices <run id> " first:
 *   - each note's share link is stopped from its Share dialog, and the public
 *     link is fetched from a browser context without cookies until it answers
 *     404 (or 410);
 *   - each note is opened by its route, moved to the Trash from its More menu,
 *     and deleted from the Trash for good under the name the Trash gave it (so
 *     an owner's note with the same title is never touched: app-flows.ts
 *     `removeNote`);
 *   - with `--cleanup`, anything left in the Trash under the prefix (a clean-up
 *     cut short) is deleted for good too.
 * Each step is a line in the check. 5.99 falls back to the simulator only when
 * there is no saved sign-in (or Chromium won't start), through the same steps.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { App, sidebar } from "./app-flows";
import { PlaywrightTransport } from "./playwright-transport";
import type { Spec } from "./probes";
import type { Check } from "./results";
import { probe, sleep, tapOn, waitFor } from "./transport";

/** A note to remove: by its route; `shareLink` null when it has none, undefined when unknown (read from its Share dialog). */
export interface RunNote {
  title: string;
  route: string;
  shareLink?: string | null;
}

/** Where the clean-up runs: the app, and how to read a share link's status from outside the signed-in browser. */
export interface CleanupTarget {
  /** e.g. "desktop Chromium with the saved sign-in". */
  label: string;
  app: App;
  /** The share link's status for someone without the sign-in, polled until 404 or 410 (up to `timeoutMs`); null if it never answered. */
  publicStatus(link: string, timeoutMs?: number): Promise<number | null>;
}

export interface CleanupBrowser extends CleanupTarget {
  close(): Promise<void>;
  /** The notes whose titles start with `prefix`, by route (the palette's search, each result opened). */
  findNotes(prefix: string): Promise<RunNote[]>;
  /** The names in the Trash that start with `prefix`. */
  trashedNames(prefix: string): Promise<string[]>;
}

export type SavedSignIn = string | Awaited<ReturnType<BrowserContext["storageState"]>>;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 300);

const shareLinkField: Spec = { role: "textbox", name: "Share link" };

/** A route no note has: the app says "This note isn't in your notebooks." there only once its first sync has had its say. */
const nowhere = "/notes/devices-cleanup-no-such-note";

/**
 * Desktop Chromium on the deployment, signed in with `signIn` (the saved sign-in's
 * file, or a storage state), once the notebook has synced. Throws if the sign-in
 * doesn't work or the notebook never syncs.
 */
export async function openCleanupBrowser(appUrl: string, signIn: SavedSignIn, label = "desktop Chromium with the saved sign-in"): Promise<CleanupBrowser> {
  const browser: Browser = await chromium.launch();
  try {
    const context = await browser.newContext({ storageState: signIn, viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    const page = await context.newPage();
    const transport = new PlaywrightTransport({ label, page, context, mouse: true, offline: false });
    const app = new App(transport, appUrl);
    await app.home();
    // A fresh browser has no notes on the device: wait until its first sync is done.
    await transport.goto(app.url(nowhere));
    const notHere: Spec = { selector: "p", hasText: "This note isn't in your notebooks." };
    const synced = await waitFor(async () => (await probe(transport, "locate", notHere)).found, (value) => value, 120_000, 500);
    if (!synced) {
      const shown = await page.locator("body").innerText().catch(() => "");
      throw new Error(`the notebook didn't finish its first sync in desktop Chromium within 2 minutes (the page at ${new URL(page.url()).pathname} reads ${JSON.stringify(shown.replace(/\s+/g, " ").slice(-160))})`);
    }

    const publicStatus = async (link: string, timeoutMs = 30_000) => {
      const anonymous = await browser.newContext();
      try {
        let status: number | null = null;
        const until = Date.now() + timeoutMs;
        do {
          status = await anonymous.request
            .get(link, { maxRedirects: 0, failOnStatusCode: false, headers: { "cache-control": "no-cache" } })
            .then((response) => response.status())
            .catch(() => null);
          if (status === 404 || status === 410) break;
          await sleep(1000);
        } while (Date.now() < until);
        return status;
      } finally {
        await anonymous.close();
      }
    };

    const findNotes = async (prefix: string) => {
      const titles = await searchTitles(app, page, prefix);
      const found: RunNote[] = [];
      for (const [title, count] of titles) {
        for (let index = 0; index < count; index++) {
          await app.home();
          await app.openPalette();
          await page.keyboard.type(title, { delay: 10 });
          const options = page.locator(`[role="option"][title="${cssString(title)}"], [role="option"][title^="${cssString(`${title} · `)}"]`);
          await options.nth(index).waitFor({ timeout: 10_000 });
          await options.nth(index).click();
          const route = await waitFor(() => app.path(), (path) => /^\/notes\/[^/]+$/.test(path ?? ""), 10_000);
          if (!/^\/notes\/[^/]+$/.test(route ?? "")) throw new Error(`"${title}" didn't open from the palette`);
          const shown = await waitFor(() => probe(transport, "value", { role: "textbox", name: "Title" }), (value) => value === title, 10_000);
          if (shown !== title) throw new Error(`the palette's "${title}" opened a note titled ${JSON.stringify(shown)}`);
          if (!found.some((note) => note.route === route)) found.push({ title, route: route! });
        }
      }
      return found;
    };

    const trashedNames = async (prefix: string) => {
      await app.home();
      await tapOn(transport, { role: "button", name: "Trash", within: sidebar });
      const trash = page.getByRole("region", { name: "Trash" });
      await trash.waitFor({ timeout: 10_000 });
      await sleep(500);
      const labels = await trash.getByRole("button").evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent ?? ""));
      return labels
        .map((label) => /^Delete (.*) forever$/.exec(label.trim())?.[1])
        .filter((name): name is string => !!name && name.startsWith(prefix));
    };

    return {
      label,
      app,
      publicStatus,
      findNotes,
      trashedNames,
      close: () => browser.close(),
    };
  } catch (error) {
    await browser.close().catch(() => undefined);
    throw error;
  }
}

/** A string for a CSS attribute selector in double quotes. */
const cssString = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** The palette's note results for `prefix` whose titles start with it, and how many notes have each title. */
async function searchTitles(app: App, page: Page, prefix: string) {
  await app.home();
  await app.openPalette();
  await page.keyboard.type(prefix.trim(), { delay: 10 });
  await sleep(1000);
  const titles = await page.locator('[role="option"][title]').evaluateAll((options) => options.map((option) => option.getAttribute("title") ?? ""));
  await app.closePalette();
  const counts = new Map<string, number>();
  for (const full of titles) {
    // "<title> · <folder> / <folder>" for a note in a folder (components/palette/command-palette.tsx).
    const title = full.includes(" · ") ? full.slice(0, full.lastIndexOf(" · ")) : full;
    if (title.startsWith(prefix)) counts.set(title, (counts.get(title) ?? 0) + 1);
  }
  return counts;
}

/** Stops the open note's share link, if it has one; returns the link (null when it had none) and whether it stopped. */
async function stopShare(app: App, known: string | null | undefined): Promise<{ link: string | null; stopped: boolean }> {
  let link = known ?? null;
  if (known === undefined) {
    const dialog = await app.openShareDialog();
    const createLink: Spec = { role: "button", name: "Create link", within: dialog };
    const shown = await waitFor(
      async () => ((await probe(app.t, "locate", shareLinkField)).found ? "link" : (await probe(app.t, "locate", createLink)).found ? "none" : null),
      (value) => value !== null,
      10_000,
    );
    link = shown === "link" ? await probe(app.t, "value", shareLinkField) : null;
    await app.dismiss(dialog);
    if (!link) return { link: null, stopped: true };
  }
  return { link, stopped: await app.stopSharing() };
}

/**
 * The clean-up's steps on `notes`, each a line in `check`: share links stopped and
 * checked from outside, then each note to the Trash and deleted for good.
 * `onToast` sees the Undo toast of the note named `toastFor` (5.06 measures it on
 * the device's own clean-up).
 */
export async function removeRunNotes(target: CleanupTarget, notes: RunNote[], check: Check, hooks: { toastFor?: string; onToast?: () => Promise<void> } = {}) {
  for (const note of notes) {
    if (note.shareLink === null) continue;
    try {
      await target.app.openNoteAt(note.route);
      const { link, stopped } = await stopShare(target.app, note.shareLink);
      if (!link) {
        check.info(`"${note.title}" has no share link`);
        continue;
      }
      check.expect(stopped, `stopped sharing "${note.title}"`);
      const status = await target.publicStatus(link);
      check.expect(status === 404 || status === 410, `its share link now answers ${status ?? "nothing"} to a browser without the sign-in`);
    } catch (error) {
      check.fail(`couldn't stop sharing "${note.title}" (${note.route}): ${message(error)}; stop it by hand`);
    }
  }
  for (const { title, route } of notes) {
    try {
      const removed = await target.app.removeNote(route, title === hooks.toastFor ? hooks.onToast : undefined);
      const named = removed.title === title ? `"${title}"` : `"${title}" (titled "${removed.title}": its title never took)`;
      check.ok(`${named} moved to the Trash (opened at ${route})`);
      check.expect(removed.deleted, `${named} deleted from the Trash for good${removed.trashName === removed.title ? "" : ` (as "${removed.trashName}" there)`}`);
    } catch (error) {
      check.fail(`couldn't remove "${title}" (${route}): ${message(error)}; delete it by hand`);
    }
  }
}

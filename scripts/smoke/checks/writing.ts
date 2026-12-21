/**
 * 4.03 write, 4.04 editor, 4.05 outside edit.
 */
import { expect, type Page } from "@playwright/test";
import {
  loadedImage,
  modeToggle,
  newNote,
  noteShows,
  noteText,
  openApp,
  pngBytes,
  since,
  SYNC_MS,
  synced,
  titleField,
} from "../ui";
import { titled, type CheckContext, type CheckDefinition, type World } from "../world";

const owner = (world: World) => world.accounts.owner;
const noteFile = (world: World, path: string) => world.github.text(owner(world), "my-notes", world.branch, path);
const secondsOf = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Waits for GitHub to have `path`, and returns its text. */
async function onGitHub(world: World, path: string, contains = ""): Promise<string> {
  let text = "";
  await expect
    .poll(async () => {
      text = (await noteFile(world, path)) ?? "";
      return text.includes(contains) && text.length > 0;
    }, { timeout: SYNC_MS })
    .toBe(true);
  return text;
}

export const write: CheckDefinition = {
  id: "4.03",
  title: "Write",
  run: async (check) => {
    const { world } = check;
    const title = titled(world, "write");
    const renamed = titled(world, "write renamed");
    const page = await check.page(await check.ownerContext());
    await openApp(page);
    await check.step("a new note, typed into straight away, goes Saved → Synced", async () => {
      await newNote(page, title);
      await page.keyboard.type("Typed straight away.");
      const start = Date.now();
      const sawSaved = await page
        .getByRole("status")
        .filter({ hasText: /^Saved/ })
        .first()
        .waitFor({ timeout: 5_000 })
        .then(() => since(start))
        .catch(() => null);
      const syncedAfter = await synced(page);
      return `${sawSaved === null ? "Saved not caught (it may have been brief)" : `Saved after ${secondsOf(sawSaved)}`}, Synced ${secondsOf(since(start))} after typing (${secondsOf(syncedAfter)} waiting)`;
    });
    await check.step(`GitHub has "${title}.md" with YAML frontmatter and the text`, async () => {
      const text = await onGitHub(world, `${title}.md`, "Typed straight away.");
      expect(text).toMatch(/^---\nid: [0-9a-f-]{36}\n[\s\S]*?---\n/);
      return `${text.length} bytes, frontmatter keys: ${/^---\n([\s\S]*?)\n---/.exec(text)?.[1].split("\n").map((line) => line.split(":")[0]).join(", ")}`;
    });
    await check.softStep("it arrived in one commit with a readable message", async () => {
      const versions = await world.github.versions(owner(world), "my-notes", world.branch, `${title}.md`);
      const messages = versions.map((version) => `"${version.message.split("\n")[0]}"`).join(", ");
      expect(versions.length, `commits: ${messages}`).toBe(1);
      expect(versions[0].message).toMatch(/^[A-Z][^\n]{3,120}/);
      // GitHub's commit list by path doesn't follow renames: a note first pushed as "Untitled" shows only its rename.
      expect(versions[0].message, `first committed under another title: ${messages}`).not.toMatch(/^Rename/);
      return messages;
    });
    await check.step("renaming it renames the file, without a duplicate", async () => {
      await titleField(page).fill(renamed);
      await page.keyboard.press("Enter");
      await synced(page);
      await expect
        .poll(async () => {
          const paths = [...(await world.github.files(owner(world), "my-notes", world.branch)).keys()];
          return paths.filter((path) => path.includes(`${world.runId} write`)).sort();
        }, { timeout: SYNC_MS })
        .toEqual([`${renamed}.md`]);
      const versions = await world.github.versions(owner(world), "my-notes", world.branch, `${renamed}.md`);
      return `only "${renamed}.md" on GitHub; latest commit "${versions[0]?.message.split("\n")[0]}"`;
    });
  },
};

/** Types after `/` and picks `option` from the slash menu with the keyboard. */
async function slash(page: Page, query: string, option: string) {
  await page.keyboard.type(`/${query}`);
  const menu = page.getByRole("listbox", { name: "Insert block" });
  await expect(menu.getByRole("option", { name: option })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(menu).toBeHidden();
}

export const editor: CheckDefinition = {
  id: "4.04",
  title: "Editor",
  run: async (check: CheckContext) => {
    const { world } = check;
    const title = titled(world, "editor");
    const path = `${title}.md`;
    const page = await check.page(await check.ownerContext());
    await openApp(page);
    const body = await newNote(page, title);
    await page.keyboard.type("Intro line");
    // The slash menu opens at the start of a line.
    await page.keyboard.press("Enter");

    let attachment = "";
    await check.step("an image picked from the slash menu shows in the note", async () => {
      // Listening first: the picker could open before a later listener is in place (attachments.spec.ts).
      const chooser = page.waitForEvent("filechooser");
      chooser.catch(() => undefined);
      await slash(page, "image", "Image");
      await (await chooser).setFiles({ name: "beach.png", mimeType: "image/png", buffer: Buffer.from(pngBytes) });
      await loadedImage(body);
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
    });
    await check.step("slash menu: a task list", async () => {
      await slash(page, "task", "Task list");
      await page.keyboard.type("Pack the bags");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Enter");
    });
    await check.step("slash menu: a code block", async () => {
      await slash(page, "code", "Code block");
      await page.keyboard.type("const answer = 42;");
      // Leaves the code block at the end of the note for a paragraph below it.
      await page.keyboard.press("ArrowDown");
    });
    await check.step("slash menu: a table, filled in with Tab", async () => {
      await slash(page, "table", "Table");
      for (const cell of ["Fruit", "Count", "Kind", "Apple", "3"]) {
        await page.keyboard.type(cell);
        await page.keyboard.press("Tab");
      }
      await expect(body.locator("tr").first()).toBeVisible();
    });
    let saved = "";
    await check.step("synced: the Markdown on GitHub has each block", async () => {
      await synced(page);
      saved = await onGitHub(world, path, "| Fruit | Count | Kind |");
      expect(saved).toContain("- [ ] Pack the bags");
      expect(saved).toMatch(/```[a-z]*\nconst answer = 42;\n```/);
      expect(saved).toContain("| Apple | 3 |");
      const link = /!\[[^\]]*\]\((\/attachments\/[0-9a-f-]{36}\.png)\)/.exec(saved)?.[1];
      expect(link, "an image link to /attachments/<uuid>.png").toBeDefined();
      attachment = (link as string).slice(1);
      return "task list, code block, table and image link present";
    });
    await check.step("the image is under attachments/ on GitHub, byte for byte", async () => {
      const bytes = await world.github.bytes(owner(world), "my-notes", world.branch, attachment);
      expect(bytes && Buffer.from(bytes).equals(Buffer.from(pngBytes))).toBe(true);
      return `${attachment}, ${bytes?.length} bytes`;
    });
    if (world.selfTest) {
      check.skipStep("rendering on github.com: not exercised in the self-test (the fake GitHub has no web pages)");
    } else {
      const shown = await check.softStep("the image renders on github.com (owner's saved GitHub session)", async () => {
        const github = await check.page(page.context());
        const url = `https://github.com/${owner(world)}/my-notes/blob/${world.branch}/${path.split("/").map(encodeURIComponent).join("/")}`;
        await github.goto(url);
        const image = github.locator(`article img[src*="${attachment.split("/")[1]}"], article img[data-canonical-src*="${attachment.split("/")[1]}"]`).first();
        await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth).catch(() => 0), { timeout: 30_000 }).toBeGreaterThan(0);
        await check.screenshot(github, "github-render");
        await github.close();
        return url;
      });
      if (!shown) check.manualStep(`open the note on github.com (${owner(world)}/my-notes, "${path}") and check the image renders`);
    }
    await check.step("source mode shows the same Markdown, and back to rich text", async () => {
      const rows = await noteText(page).locator("tr").count();
      await modeToggle(page).getByRole("button", { name: "Source" }).click();
      await expect(noteText(page)).toHaveClass(/cm-content/);
      await expect(noteText(page)).toContainText("| Fruit | Count | Kind |");
      await expect(noteText(page)).toContainText("- [ ] Pack the bags");
      await modeToggle(page).getByRole("button", { name: "Rich text" }).click();
      await expect(noteText(page)).toHaveClass(/rich-text/);
      await expect(noteText(page).locator("tr")).toHaveCount(rows);
      return `table of ${rows} rows back in rich text`;
    });
    await check.step("the round trip left the file on GitHub as it was", async () => {
      // Longer than sync's typing pause: a change would have been pushed by now.
      await page.waitForTimeout(8_000);
      await synced(page);
      const after = await noteFile(world, path);
      expect(after).toBe(saved);
      return "unchanged after 8 s";
    });
  },
};

export const outsideEdit: CheckDefinition = {
  id: "4.05",
  title: "Outside edit",
  run: async (check) => {
    const { world } = check;
    const title = titled(world, "outside edit");
    const path = `${title}.md`;
    const page = await check.page(await check.ownerContext());
    await openApp(page);
    await check.step("a note written in the app is synced", async () => {
      await newNote(page, title);
      await page.keyboard.type("Before the outside edit");
      await synced(page);
      await onGitHub(world, path, "Before the outside edit");
    });
    await check.step(`the file is changed on GitHub outside the app (${world.github.token ? "a commit through GitHub's API" : "stand-in: a commit through the app's own route from outside the browser"})`, async () => {
      const text = (await noteFile(world, path)) ?? "";
      await world.github.commitText(owner(world), "my-notes", world.branch, path, text.replace("Before the outside edit", "Changed on GitHub"), `Edit ${title} outside the app`);
    });
    if (!world.github.token) check.info(`for a true outside edit, install and sign in to the GitHub CLI (${world.noTokenReason})`);
    await check.step("the open note shows the change without a reload", async () => {
      const start = Date.now();
      // The app pulls every 30 s while visible; give it that long before nudging it with a focus.
      const byItself = await expect(noteText(page))
        .toContainText("Changed on GitHub", { timeout: 40_000 })
        .then(() => true)
        .catch(() => false);
      if (byItself) return `within the sync interval, ${secondsOf(since(start))} after the commit`;
      const afterFocus = await noteShows(page, "Changed on GitHub", 20_000);
      return `after a focus, ${secondsOf(since(start))} after the commit (${secondsOf(afterFocus)} after focusing)`;
    });
  },
};

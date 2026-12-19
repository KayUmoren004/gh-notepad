import type { Locator, Page } from "@playwright/test";
import type { FakeGitHubControl } from "../test/fake-github/client";
import { trashMembers } from "./support/env";
import { expect, test } from "./support/fixtures";

// The Trash: deleting a note or a folder moves it under .trash/ in the
// notebook and shows a "Deleted · Undo" toast; the Trash view (from the
// sidebar or the palette) restores things where they were, deletes them for
// good, and empties the Trash.

async function seed(fakeGitHub: FakeGitHubControl, login: string) {
  await fakeGitHub.addUser({ login });
  await fakeGitHub.addRepo({
    owner: login,
    name: "my-notes",
    files: {
      "Garden/Plan.md": "Raised beds along the south fence.\n",
      "Garden/Beds/Cedar.md": "Cedar boards.\n",
      "Groceries.md": "- Milk\n",
      "Ideas/.gitkeep": "",
    },
  });
}

const SEEDED = ["Garden/Beds/Cedar.md", "Garden/Plan.md", "Groceries.md", "Ideas/.gitkeep"];

const sidebarOf = (page: Page) => page.getByRole("complementary", { name: "Sidebar" });
const notebooksOf = (page: Page) => page.getByRole("region", { name: "Notebooks" });
const rowOf = (page: Page, name: string) => notebooksOf(page).getByRole("button", { name, exact: true });
/** The "…" of the tree row named `name`. */
const actionsOf = (page: Page, name: string) =>
  notebooksOf(page)
    .locator("[data-tree-row]", { has: page.getByRole("button", { name, exact: true }) })
    .getByRole("button", { name: "Actions" });
const toastOf = (page: Page, text: string) => page.locator("[data-sonner-toast]", { hasText: text });
const trashViewOf = (page: Page) => page.getByRole("region", { name: "Trash" });
const trashItemsOf = (page: Page) => trashViewOf(page).getByRole("list", { name: "In the Trash" }).getByRole("listitem");
const trashItemOf = (page: Page, name: string) => trashItemsOf(page).filter({ hasText: name });

/** Waits for the notebook on GitHub to hold exactly these paths (README aside), as sync lands each change. */
async function expectNotebookFiles(fakeGitHub: FakeGitHubControl, login: string, paths: string[]) {
  await expect
    .poll(async () => Object.keys(await fakeGitHub.files(login, "my-notes")).filter((path) => path !== "README.md").sort(), {
      timeout: 20_000,
    })
    .toEqual([...paths].sort());
}

async function openNotebook(page: Page, signInAs: (login: string) => Promise<void>, login: string) {
  await signInAs(login);
  await expect(page).toHaveURL("/notes");
  await expect(rowOf(page, "Groceries")).toBeVisible({ timeout: 20_000 });
}

/** Deletes the tree row named `name` from its menu: a right click on desktop, its "…" on a phone. */
async function deleteRow(page: Page, name: string, isMobile: boolean) {
  if (isMobile) await actionsOf(page, name).click();
  else await rowOf(page, name).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Delete" }).click();
}

/** Where `element` is once it has stopped moving (a toast rises into place). */
async function settledBox(element: Locator) {
  let previous = await element.boundingBox();
  for (;;) {
    await element.page().waitForTimeout(100);
    const box = await element.boundingBox();
    if (box && previous && box.x === previous.x && box.y === previous.y) return box;
    previous = box;
  }
}

/** Swipes `element` down with a finger, from its left end (clear of its buttons): real touch events, as a phone sends them. */
async function swipeDown(page: Page, element: Locator) {
  const box = await settledBox(element);
  const x = box.x + 24;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (let step = 1; step <= 8; step++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + step * 12 }] });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("a note deleted from its menu leaves the tree, and Undo in the toast puts it back", async ({ page, signInAs, fakeGitHub }, testInfo) => {
  const login = trashMembers[testInfo.project.name].undo;
  await seed(fakeGitHub, login);
  await openNotebook(page, signInAs, login);

  await rowOf(page, "Groceries").click();
  await expect(page.getByRole("textbox", { name: "Title" })).toHaveValue("Groceries");
  await page.getByRole("button", { name: "More" }).click();
  await page.getByRole("menuitem", { name: "Delete" }).click();

  // The note closes and leaves the tree; the toast rises from the bottom edge, where it also leaves.
  await expect(page).toHaveURL("/notes");
  await expect(rowOf(page, "Groceries")).toHaveCount(0);
  const toast = toastOf(page, 'Deleted "Groceries"');
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute("data-y-position", "bottom");
  await page.screenshot({ path: testInfo.outputPath("deleted-toast.png") });

  await toast.getByRole("button", { name: "Undo" }).click();
  await expect(toast).toHaveCount(0);
  await expect(rowOf(page, "Groceries")).toBeVisible();
  // Back where it was: on GitHub nothing is left in the Trash.
  await expectNotebookFiles(fakeGitHub, login, SEEDED);

  await page.reload();
  await expect(rowOf(page, "Groceries")).toBeVisible({ timeout: 20_000 });
});

test("a deleted folder is restored from the Trash view; one note is deleted for good, then the Trash is emptied", async ({
  page,
  signInAs,
  fakeGitHub,
  isMobile,
}, testInfo) => {
  const login = trashMembers[testInfo.project.name].view;
  await seed(fakeGitHub, login);
  await openNotebook(page, signInAs, login);

  // A folder goes to the Trash with everything in it, in one move on GitHub.
  await deleteRow(page, "Garden", isMobile);
  await expect(rowOf(page, "Garden")).toHaveCount(0);
  await expect(toastOf(page, 'Deleted "Garden"')).toBeVisible();
  await expectNotebookFiles(fakeGitHub, login, [
    ".trash/Garden/.gitkeep",
    ".trash/Garden/Beds/Cedar.md",
    ".trash/Garden/Plan.md",
    "Groceries.md",
    "Ideas/.gitkeep",
  ]);

  // The Trash lists it once, with what is in it and when it was deleted.
  await sidebarOf(page).getByRole("button", { name: "Trash" }).click();
  await expect(page).toHaveURL("/notes/trash");
  const garden = trashItemOf(page, "Garden");
  await expect(garden).toContainText("2 notes");
  await expect(garden).toContainText(/Deleted Today/);
  await expect(trashItemsOf(page)).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("trash-view.png") });

  // Restored where it was, folders and all.
  await garden.getByRole("button", { name: "Restore Garden" }).click();
  await expect(trashViewOf(page).getByText("The Trash is empty")).toBeVisible();
  if (isMobile) await page.getByRole("button", { name: "Notes", exact: true }).click();
  await expect(rowOf(page, "Garden")).toBeVisible();
  await expectNotebookFiles(fakeGitHub, login, [
    "Garden/.gitkeep",
    "Garden/Beds/Cedar.md",
    "Garden/Plan.md",
    "Groceries.md",
    "Ideas/.gitkeep",
  ]);

  // Two more things deleted; the Trash opens from the palette this time.
  await deleteRow(page, "Groceries", isMobile);
  await expect(rowOf(page, "Groceries")).toHaveCount(0);
  await deleteRow(page, "Ideas", isMobile);
  await expect(rowOf(page, "Ideas")).toHaveCount(0);
  await sidebarOf(page).getByRole("button", { name: "Search" }).click();
  const palette = page.getByRole("dialog", { name: "Search" });
  await page.getByRole("combobox", { name: "Search notes" }).fill("trash");
  await palette.getByRole("option", { name: "Go to Trash" }).click();
  await expect(page).toHaveURL("/notes/trash");
  await expect(trashItemsOf(page)).toHaveCount(2);

  // Deleting one thing for good asks first.
  await trashItemOf(page, "Groceries").getByRole("button", { name: "Delete Groceries forever" }).click();
  let confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText('Delete "Groceries" forever?');
  await confirm.getByRole("button", { name: "Delete forever" }).click();
  await expect(trashItemOf(page, "Groceries")).toHaveCount(0);
  await expect(trashItemsOf(page)).toHaveCount(1);

  // So does emptying the Trash.
  await trashViewOf(page).getByRole("button", { name: "Empty Trash" }).click();
  confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText("Empty the Trash?");
  await confirm.getByRole("button", { name: "Empty Trash" }).click();
  await expect(trashViewOf(page).getByText("The Trash is empty")).toBeVisible();
  await expect(trashViewOf(page).getByRole("button", { name: "Empty Trash" })).toBeDisabled();
  await expectNotebookFiles(fakeGitHub, login, ["Garden/.gitkeep", "Garden/Beds/Cedar.md", "Garden/Plan.md"]);

  await page.reload();
  await expect(trashViewOf(page).getByText("The Trash is empty")).toBeVisible({ timeout: 20_000 });
});

test("on a phone, the toast is swiped away down the edge it came from, and the note stays in the Trash", async ({
  page,
  signInAs,
  fakeGitHub,
  isMobile,
}, testInfo) => {
  test.skip(!isMobile, "swiping is for touch");
  const login = trashMembers[testInfo.project.name].swipe;
  await seed(fakeGitHub, login);
  await openNotebook(page, signInAs, login);

  await deleteRow(page, "Groceries", isMobile);
  const toast = toastOf(page, 'Deleted "Groceries"');
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute("data-y-position", "bottom");
  await swipeDown(page, toast);
  // Well before it would have closed on its own.
  await expect(toast).toHaveCount(0, { timeout: 1_500 });

  await expectNotebookFiles(fakeGitHub, login, [".trash/Groceries.md", "Garden/Beds/Cedar.md", "Garden/Plan.md", "Ideas/.gitkeep"]);
  await sidebarOf(page).getByRole("button", { name: "Trash" }).click();
  await expect(trashItemOf(page, "Groceries")).toBeVisible();
});

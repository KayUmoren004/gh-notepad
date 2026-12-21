/**
 * 4.01 sign in, 4.02 access gate, 4.10 sign in again, 4.13 sign out.
 */
import { expect } from "@playwright/test";
import { appendTo, newNote, noteText, openApp, openNote, SYNC_MS, statusIs, synced } from "../ui";
import { titled, type CheckDefinition } from "../world";

const signInLink = "Sign in with GitHub";

export const signIn: CheckDefinition = {
  id: "4.01",
  title: "Sign in",
  run: async (check) => {
    const { world } = check;
    await check.step("a browser that never signed in gets the landing page", async () => {
      const page = await check.page(await check.context());
      const response = await page.goto("/");
      await expect(page.getByRole("link", { name: signInLink }).first()).toBeVisible();
      await expect(page).toHaveURL(`${world.appUrl}/`);
      return `HTTP ${response?.status()}, "${signInLink}" shown`;
    });
    await check.step("with the saved owner sign-in the app opens at /notes", async () => {
      const page = await check.page(await check.ownerContext());
      await page.goto("/");
      await expect(page).toHaveURL(/\/notes$/, { timeout: 30_000 });
      await expect(page.getByRole("img", { name: world.accounts.owner }).first()).toBeVisible();
      return `signed in as ${world.accounts.owner}`;
    });
    await check.step(`${world.accounts.owner}/my-notes exists on GitHub and is private`, async () => {
      const visibility = await world.github.visibility(world.accounts.owner, "my-notes", world.branch);
      expect(visibility).toBe("private");
      return world.github.token ? "GitHub says private" : "the app reads it; GitHub without credentials answers 404";
    });
    check.info("the GitHub sign-in and consent screens themselves were done by a person in `smoke:login`");
  },
};

export const accessGate: CheckDefinition = {
  id: "4.02",
  title: "Access gate",
  run: async (check) => {
    const { world } = check;
    if (!world.secondState || !world.accounts.second) return check.skip("no saved second account: run `npm run smoke:login -- --app <url> --account second`");
    const second = world.accounts.second;
    await check.step(`${second} signs in and lands on the invite-only screen`, async () => {
      const page = await check.page(await check.context({ state: world.secondState }));
      await page.goto("/");
      await page.getByRole("link", { name: signInLink }).first().click();
      await world.signIn.completeGitHub(page, "second");
      await expect(page).toHaveURL(/\/invite-only/, { timeout: 30_000 });
      await expect(page.getByRole("heading", { name: "This notepad is invite-only" })).toBeVisible();
      await expect(page.getByText(`@${second}`)).toBeVisible();
      await check.screenshot(page, "invite-only");
      // Stays signed out.
      await page.goto("/notes");
      await expect(page).toHaveURL(`${world.appUrl}/`);
      return "invite-only screen names the login; /notes then redirects to the landing page";
    });
  },
};

export const signInAgain: CheckDefinition = {
  id: "4.10",
  title: "Sign in again",
  run: async (check) => {
    const { world } = check;
    const title = titled(world, "sign in again");
    const context = await check.ownerContext();
    const page = await check.page(context);
    await check.step("a note written while signed in is synced", async () => {
      await openApp(page);
      await newNote(page, title);
      await page.keyboard.type("Written while signed in");
      return `in ${((await synced(page)) / 1000).toFixed(1)} s`;
    });
    await check.step("without the gh-notepad-session cookie, /notes still opens with the notes and \"Sign in again to sync\"", async () => {
      await context.clearCookies({ name: "gh-notepad-session" });
      await page.goto("/notes");
      await expect(page).toHaveURL(/\/notes/);
      await expect(page.getByRole("alert").filter({ hasText: "Sign in again to sync" })).toBeVisible({ timeout: 30_000 });
      await openNote(page, title);
      await expect(noteText(page)).toHaveText("Written while signed in");
    });
    await check.step("an edit meanwhile is saved on the device: \"Saved · Sign in to sync\"", async () => {
      await appendTo(page, "Written while signed in", ", and after");
      await statusIs(page, "Saved · Sign in to sync");
      await expect(page.getByRole("status").filter({ hasText: "Saved · Sign in to sync" }).first()).toHaveAttribute("data-saved", "true");
    });
    await check.step("signed in again (the saved sign-in restored), the edit syncs to GitHub", async () => {
      const saved = world.ownerState.cookies.filter((cookie) => cookie.name === "gh-notepad-session");
      if (saved.length === 0) throw new Error("the saved sign-in has no gh-notepad-session cookie");
      await context.addCookies(saved);
      const start = Date.now();
      await page.goto("/notes");
      await expect(page.getByRole("alert").filter({ hasText: "Sign in again to sync" })).toHaveCount(0, { timeout: 30_000 });
      await expect
        .poll(async () => (await world.github.text(world.accounts.owner, "my-notes", world.branch, `${title}.md`)) ?? "", { timeout: SYNC_MS })
        .toContain("Written while signed in, and after");
      return `on GitHub ${((Date.now() - start) / 1000).toFixed(1)} s after signing in`;
    });
    check.info("the \"Sign in again\" link's round trip through GitHub was not taken: each one issues a new GitHub token, and GitHub keeps only the newest ten per app");
  },
};

export const signOut: CheckDefinition = {
  id: "4.13",
  title: "Sign out",
  run: async (check) => {
    const { world } = check;
    const title = titled(world, "unsynced");
    // A throwaway browser: signing out here leaves the saved owner sign-in as it was (sign-out revokes nothing on GitHub).
    const context = await check.ownerContext();
    const page = await check.page(context);
    await check.step("the sign-out dialog offers keeping or removing this device's notes", async () => {
      await openApp(page);
      await page.getByRole("button", { name: "Sign out" }).click();
      const dialog = page.getByRole("alertdialog", { name: "Sign out?" });
      await expect(dialog.getByRole("button", { name: "Keep notes on this device" })).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Remove notes from this device" })).toBeVisible();
      await check.screenshot(page, "dialog");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
    });
    await check.step("with GitHub out of reach, a new note stays unsynced on the device", async () => {
      await context.route("**/api/notebooks/**", (route) => route.abort());
      await page.goto("/notes");
      await newNote(page, title);
      await page.keyboard.type("Only on this device");
      await statusIs(page, /^Saved/);
    });
    await check.step("Remove warns and names the unsynced note", async () => {
      await page.getByRole("button", { name: "Sign out" }).click();
      await page.getByRole("alertdialog", { name: "Sign out?" }).getByRole("button", { name: "Remove notes from this device" }).click();
      const warning = page.getByRole("alertdialog", { name: "Remove unsynced changes?" });
      await expect(warning).toContainText("haven't synced to GitHub");
      await expect(warning.getByRole("listitem")).toContainText([title]);
      await check.screenshot(page, "unsynced-warning");
      const text = (await warning.innerText()).replace(/\s+/g, " ").replace(/ Cancel.*$/, "");
      await warning.getByRole("button", { name: "Remove anyway" }).click();
      await expect(page).toHaveURL(`${world.appUrl}/`);
      const left = await page.evaluate(async () =>
        (await indexedDB.databases()).filter((db) => db.name?.startsWith("gh-notepad-account-")).length,
      );
      expect(left).toBe(0);
      return `"${text}"; after Remove anyway: landing page, no account database left`;
    });
  },
};

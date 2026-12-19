import type { Page } from "@playwright/test";
import { members, signInAgainMembers } from "./support/env";
import { expect, test } from "./support/fixtures";

test("an allowed member signs in through GitHub and lands in the app", async ({ page, signInAs }) => {
  await signInAs(members.allowed);

  await expect(page).toHaveURL("/notes");
  await expect(page.getByRole("img", { name: members.allowed })).toBeVisible();

  // Signed-in visitors skip the landing page.
  await page.goto("/");
  await expect(page).toHaveURL("/notes");
});

test("a login that isn't allowed sees the invite-only screen and stays signed out", async ({ page, signInAs }) => {
  await signInAs(members.stranger);

  await expect(page).toHaveURL(`/invite-only?login=${members.stranger}`);
  await expect(page.getByRole("heading", { name: "This notepad is invite-only" })).toBeVisible();
  await expect(page.getByText(`@${members.stranger}`)).toBeVisible();

  await page.goto("/notes");
  await expect(page).toHaveURL("/");
});

test("signing out returns to the landing page", async ({ page, signInAs }) => {
  await signInAs(members.allowed);
  await expect(page).toHaveURL("/notes");

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.getByRole("button", { name: "Keep notes on this device" }).click();

  await expect(page).toHaveURL("/");
  await expect(page.getByRole("link", { name: "Sign in with GitHub" })).toBeVisible();
  await page.goto("/notes");
  await expect(page).toHaveURL("/");
});

test("a callback this browser didn't start is rejected", async ({ page }) => {
  await page.goto("/api/auth/callback?code=forged-code&state=forged-state");

  await expect(page).toHaveURL("/?sign-in=failed");
  await expect(page.getByRole("alert").filter({ hasText: "Sign-in didn't finish" })).toBeVisible();
  await page.goto("/notes");
  await expect(page).toHaveURL("/");
});

test("the GitHub token is never readable from page scripts", async ({ page, context, signInAs, fakeGitHub }) => {
  await signInAs(members.allowed);
  await expect(page).toHaveURL("/notes");

  const tokens = await fakeGitHub.accessTokensFor(members.allowed);
  expect(tokens.length).toBeGreaterThan(0);
  const readable = await page.evaluate(
    () =>
      document.cookie +
      document.documentElement.outerHTML +
      JSON.stringify({ ...localStorage }) +
      JSON.stringify({ ...sessionStorage }),
  );
  for (const token of tokens) expect(readable).not.toContain(token);

  const cookies = await context.cookies();
  expect(cookies.length).toBeGreaterThan(0);
  for (const cookie of cookies) expect(cookie.httpOnly).toBe(true);
});

test("when the session is gone, the notes on this device stay open and saved, and the member is asked to sign in again", async ({
  page,
  context,
  isMobile,
  signInAs,
  fakeGitHub,
}, testInfo) => {
  const login = signInAgainMembers[testInfo.project.name];
  const title = `Still mine ${testInfo.project.name} ${Date.now()}`;
  await signInAs(login);
  await expect(page).toHaveURL("/notes");
  await page.getByRole("button", { name: "New note" }).click();
  await expect(page.getByRole("textbox", { name: "Title" })).toBeFocused();
  await page.keyboard.type(title);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "Note text" })).toBeFocused();
  await page.keyboard.type("Written while signed in");
  await expect(page.getByRole("status")).toHaveText("Synced", { timeout: 20_000 });

  // The session cookie expired (or the server can no longer read it); nothing else on the device changed.
  await context.clearCookies({ name: "gh-notepad-session" });
  await page.goto("/notes");

  await expect(page).toHaveURL("/notes");
  const prompt = page.getByRole("alert").filter({ hasText: "Sign in again to sync" });
  await expect(prompt).toBeVisible();
  await page.getByRole("button", { name: title, exact: true }).click();
  const text = page.getByRole("textbox", { name: "Note text" });
  await expect(text).toHaveText("Written while signed in");
  await text.press("End");
  await page.keyboard.type(", and after");
  await expect(page.getByRole("status")).toHaveText("Saved · Sign in to sync");
  await expect.poll(() => savedOnDevice(page, "Written while signed in, and after")).toBe(true);

  // Still on the device when the app is opened again.
  await page.goto("/notes");
  await page.getByRole("button", { name: title, exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Note text" })).toHaveText("Written while signed in, and after");

  // Signing in again syncs what was written meanwhile.
  if (isMobile) await page.getByRole("button", { name: "Notes", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Sign in again to sync" }).getByRole("link", { name: "Sign in again" }).click();
  await page.getByRole("button", { name: `Authorize as ${login}` }).click();
  await expect(page).toHaveURL("/notes");
  await expect(page.getByRole("alert").filter({ hasText: "Sign in again to sync" })).toHaveCount(0);
  await expect
    .poll(async () => (await fakeGitHub.files(login, "my-notes"))[`${title}.md`], { timeout: 20_000 })
    .toContain("Written while signed in, and after");
});

/** Whether `text` is in this browser's IndexedDB, in any of the account databases: saved, not just on screen. */
function savedOnDevice(page: Page, text: string) {
  return page.evaluate(async (wanted) => {
    const request = <T,>(r: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => ((r.onsuccess = () => resolve(r.result)), (r.onerror = () => reject(r.error))));
    for (const { name } of await indexedDB.databases()) {
      if (!name?.startsWith("gh-notepad-account-")) continue;
      const db = await request(indexedDB.open(name));
      try {
        for (const store of db.objectStoreNames) {
          const rows = await request(db.transaction(store).objectStore(store).getAll());
          if (JSON.stringify(rows).includes(wanted)) return true;
        }
      } finally {
        db.close();
      }
    }
    return false;
  }, text);
}

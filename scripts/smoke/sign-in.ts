/**
 * Signing in: `smoke:login` lets a person sign in with GitHub in a headed
 * browser and saves the browser's storage state; the self-test clicks through
 * the fake GitHub's account chooser instead. During a run, `SignInDriver`s
 * finish GitHub's part of a sign-in the app started.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, type Browser, type Page } from "@playwright/test";
import { writeSecret, type Accounts, type SignInDriver, type StorageState } from "./world";

export type Account = "owner" | "second";

export const authFiles = (dir: string) => ({
  owner: path.join(dir, "owner.json"),
  second: path.join(dir, "second.json"),
  accounts: path.join(dir, "accounts.json"),
});

export function readAccounts(dir: string): Partial<Accounts> {
  const file = authFiles(dir).accounts;
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Partial<Accounts>) : {};
}

export function readState(file: string): StorageState | null {
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as StorageState) : null;
}

/** Waits until the page is back on the app, past its OAuth callback. */
async function backOnApp(page: Page, appUrl: string, timeout: number) {
  const origin = new URL(appUrl).origin;
  await page.waitForURL((url) => url.origin === origin && !url.pathname.startsWith("/api/auth"), { timeout });
}

/**
 * With a person's saved GitHub session, GitHub sends the browser straight back
 * to the app once the app is authorized; anything else on github.com (a sign-in
 * form, a new consent) needs the person again.
 */
export function savedSessionDriver(appUrl: string, headed: boolean): SignInDriver {
  return {
    completeGitHub: async (page, account) => {
      const timeout = headed ? 5 * 60_000 : 45_000;
      if (headed) console.log(`    (if GitHub asks for anything in the browser window, answer it as the ${account} account)`);
      try {
        await backOnApp(page, appUrl, timeout);
      } catch {
        const where = new URL(page.url());
        throw new Error(
          `GitHub kept the ${account} account on ${where.host}${where.pathname} instead of returning to the app: its saved GitHub session may have ended. Run \`npm run smoke:login -- --app ${appUrl} --account ${account}\` again`,
        );
      }
    },
  };
}

/** The fake GitHub's account chooser: one "Authorize as <login>" button per account. */
export function fakeChooserDriver(appUrl: string, logins: Record<Account, string>): SignInDriver {
  return {
    completeGitHub: async (page, account) => {
      await page.getByRole("button", { name: `Authorize as ${logins[account]}` }).click();
      await backOnApp(page, appUrl, 30_000);
    },
  };
}

/** Who signs in: a person at a headed browser, or the self-test at the fake GitHub. */
export interface Operator {
  explain(account: Account, appUrl: string): void;
  /** Does GitHub's part, returning once the page is back on the app. */
  signIn(page: Page, account: Account, appUrl: string): Promise<void>;
}

export const personAtBrowser: Operator = {
  explain: (account, appUrl) => {
    const who = account === "owner" ? "the owner (the account the deployment's OWNER_GITHUB_USER names)" : "your second GitHub account, the one NOT on ALLOWED_GITHUB_USERS";
    console.log(
      [
        "",
        `── Sign in as ${who} ──`,
        `1. A Chromium window opens at ${appUrl}.`,
        "2. Click “Sign in with GitHub”.",
        account === "second"
          ? "3. GitHub asks you to sign in: use the second account (this window has no GitHub session of its own). Password, 2FA and the consent screen are yours."
          : "3. Sign in to GitHub as the owner: password, 2FA and the consent screen are yours.",
        account === "second"
          ? "4. The app shows “This notepad is invite-only”: that is expected. The script saves the sign-in by itself and closes the window."
          : "4. Once the app opens at /notes, the script saves the sign-in by itself and closes the window.",
        "Waiting up to 15 minutes…",
      ].join("\n"),
    );
  },
  signIn: async (page, _account, appUrl) => {
    await backOnAppAfterSignIn(page, appUrl, 15 * 60_000);
  },
};

/** After the person clicked "Sign in with GitHub" and dealt with GitHub, the app has them at /notes or /invite-only. */
async function backOnAppAfterSignIn(page: Page, appUrl: string, timeout: number) {
  const origin = new URL(appUrl).origin;
  const landed = (url: URL) => !/(^|\.)github\.com$/.test(url.hostname) && (url.pathname.startsWith("/notes") || url.pathname.startsWith("/invite-only"));
  const until = Date.now() + timeout;
  let lastReport = 0;
  while (Date.now() < until) {
    if (page.isClosed()) throw new Error("The browser window was closed before the sign-in finished: nothing saved");
    const url = new URL(page.url());
    if (landed(url)) {
      if (url.origin !== origin) {
        throw new Error(
          `The sign-in came back to ${url.origin}, not ${origin}: the deployment sends sign-ins to its NEXT_PUBLIC_APP_URL. Run this again with --app ${url.origin}`,
        );
      }
      await page.waitForLoadState("domcontentloaded");
      return;
    }
    if (Date.now() - lastReport > 20_000) {
      lastReport = Date.now();
      console.log(`    …waiting; the window is at ${url.origin}${url.pathname}`);
    }
    await page.waitForTimeout(500).catch(() => undefined);
  }
  throw new Error(`Not signed in within ${Math.round(timeout / 60_000)} minutes; the window was at ${page.isClosed() ? "(closed)" : page.url()}`);
}

export function fakeOperator(logins: Record<Account, string>): Operator {
  return {
    explain: (account) => console.log(`  signing ${logins[account]} in through the fake GitHub's account chooser`),
    signIn: async (page, account, appUrl) => {
      await page.getByRole("link", { name: "Sign in with GitHub" }).first().click();
      await page.getByRole("button", { name: `Authorize as ${logins[account]}` }).click();
      await backOnAppAfterSignIn(page, appUrl, 30_000);
    },
  };
}

/**
 * Signs `account` in at the app and saves the browser's storage state (cookies
 * of the app and of GitHub, local storage) with mode 0600. The owner must land
 * at /notes; the second account at the invite-only screen. Returns the login.
 */
export async function captureSignIn(browser: Browser, appUrl: string, account: Account, dir: string, operator: Operator): Promise<string> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  operator.explain(account, appUrl);
  const context = await browser.newContext({ baseURL: appUrl, viewport: { width: 1280, height: 900 } });
  try {
    const page = await context.newPage();
    await page.goto("/");
    await operator.signIn(page, account, appUrl);
    const url = new URL(page.url());
    let login: string;
    if (account === "owner") {
      if (url.pathname.startsWith("/invite-only")) {
        throw new Error(`${url.searchParams.get("login") ?? "That account"} isn't let in (invite-only screen): sign in as the owner`);
      }
      await expect(page.getByRole("button", { name: "New note" }).first()).toBeVisible({ timeout: 60_000 });
      // The personal notebook (created if missing, as the app does on sign-in) is `<login>/my-notes`.
      const personal = await page.request.post("/api/notebooks/personal");
      login = personal.ok() ? ((await personal.json()) as { owner: string }).owner : "";
      if (!login) throw new Error(`Signed in, but the app's personal notebook route answered ${personal.status()}`);
    } else {
      if (!url.pathname.startsWith("/invite-only")) {
        throw new Error(
          "The second account got into the app: it must be an account the deployment doesn't let in (not the owner, not on ALLOWED_GITHUB_USERS, no invitation to one of the owner's notebooks). Nothing was saved for it. Without such an account, leave it out: the owner's sign-in is saved, and `npm run smoke` then skips 4.02 (access gate) and 4.09 (shared notebook); `smoke:login --no-second` signs in the owner only next time",
        );
      }
      login = url.searchParams.get("login") ?? "";
      if (!login) throw new Error("The invite-only screen didn't name the login");
      const owner = readAccounts(dir).owner;
      if (owner && owner.toLowerCase() === login.toLowerCase()) throw new Error("That is the owner's account: sign in as the second account");
    }
    const files = authFiles(dir);
    writeSecret(files[account], await context.storageState());
    const accounts = { ...readAccounts(dir), app: appUrl, [account]: login };
    writeFileSync(files.accounts, `${JSON.stringify(accounts, null, 2)}\n`, { mode: 0o600 });
    console.log(`  ✔ saved the ${account} sign-in (${login}) to ${path.relative(process.cwd(), files[account])} (readable only by you)`);
    return login;
  } finally {
    await context.close();
  }
}

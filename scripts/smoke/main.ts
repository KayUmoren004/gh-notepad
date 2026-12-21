/**
 * The smoke test with a real account (docs/release-checklist.md section 4),
 * run by a script instead of a person:
 *
 *   npm run smoke:login -- --app <url> [--account owner|second]
 *   npm run smoke -- --app <url> [--headed] [--yes] [--redeploy] [--wait-access] [--only 4.03,4.08]
 *   npm run smoke -- --app <url> --cleanup <runid>
 *   npm run smoke -- --self-test [--skip-build] [--headed] [--only …]
 *
 * `--help` says how to run it; each check in `checks/` says what it verifies.
 */
import { chromium } from "@playwright/test";
import { existsSync } from "node:fs";
import path from "node:path";
import { cleanupOnly, runSmoke } from "./run";
import { selfTest } from "./self-test";
import { captureSignIn, personAtBrowser, type Account } from "./sign-in";

const HELP = `gh-notepad smoke test (docs/release-checklist.md section 4), driven by Playwright.

One time, on your Mac:
  npm ci
  npx playwright install chromium webkit

Save the two sign-ins (a Chromium window opens; you sign in with GitHub, the script does the rest):
  npm run smoke:login -- --app https://your-app.example
      first the owner, then your second GitHub account (one NOT on ALLOWED_GITHUB_USERS)
  npm run smoke:login -- --app <url> --account owner|second     redo one of them
  npm run smoke:login -- --app <url> --no-second                 the owner only, without a second account:
      4.02 (access gate) and 4.09 (shared notebook) are then skipped

Run every check (headless; about 10–15 minutes):
  npm run smoke -- --app https://your-app.example

Options for smoke:
  --headed           show the browsers
  --yes              don't ask before creating the test data
  --redeploy         4.15: redeploy production with the Vercel CLI and watch an open app offer the update
  --vercel-scope <team>   the Vercel team, if the project isn't in your personal scope
  --wait-access      4.09: wait up to 65 minutes for the removed collaborator's access to end
  --only <ids>       run only these checks, e.g. --only 4.03,4.08
  --github-api <url> GitHub's REST API base (default https://api.github.com)
  --cleanup <runid>  only delete what the run <runid> left behind
  --self-test        run against a local build and the fake GitHub (for the maintainer)
  --skip-build       with --self-test: reuse the last build
  --without-token    with --self-test: reach GitHub through the app's routes, as without the GitHub CLI

GitHub access: with the GitHub CLI installed and signed in as the owner (gh auth login), the
checks read GitHub through its API and make the outside edit there; for the cleanup to delete the
test shared notebook, also run: gh auth refresh -s delete_repo

Results: manual-results/smoke-<time>/results.md (on macOS also copied to the clipboard).
Sign-ins: manual-results/.auth/ (readable only by you; never share these files).`;

interface Parsed {
  command: string;
  flags: Map<string, string | true>;
}

function parse(argv: string[]): Parsed {
  const [command = "help", ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const [name, inline] = arg.slice(2).split("=", 2);
    const next = rest[index + 1];
    if (inline !== undefined) flags.set(name, inline);
    else if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      index++;
    } else flags.set(name, true);
  }
  return { command, flags };
}

const KNOWN: Record<string, string[]> = {
  login: ["app", "account", "no-second", "help"],
  run: ["app", "headed", "yes", "redeploy", "vercel-scope", "wait-access", "only", "github-api", "cleanup", "self-test", "skip-build", "without-token", "help"],
};

const authDir = path.join("manual-results", ".auth");

async function main(): Promise<number> {
  const { command, flags } = parse(process.argv.slice(2));
  if (command === "help" || flags.has("help") || !KNOWN[command]) {
    console.log(HELP);
    return command === "help" || flags.has("help") ? 0 : 2;
  }
  for (const name of flags.keys()) {
    if (!KNOWN[command].includes(name)) {
      console.error(`✘ Unknown option --${name} (see --help)`);
      return 2;
    }
  }
  const text = (name: string) => (typeof flags.get(name) === "string" ? (flags.get(name) as string) : null);
  const only = text("only")?.split(",").map((id) => id.trim()) ?? null;

  if (command === "run" && flags.has("self-test")) {
    return selfTest({ headed: flags.has("headed"), only, waitAccess: flags.has("wait-access"), skipBuild: flags.has("skip-build"), withoutToken: flags.has("without-token") });
  }

  const app = text("app");
  if (!app || !/^https?:\/\//.test(app)) {
    console.error("✘ Give the app's URL: --app https://your-app.example");
    return 2;
  }

  if (command === "login") {
    if (!existsSync(chromium.executablePath())) {
      console.error("✘ Chromium for Playwright is missing: run `npx playwright install chromium`");
      return 2;
    }
    const account = text("account");
    if (account !== null && account !== "owner" && account !== "second") {
      console.error("✘ --account is owner or second");
      return 2;
    }
    const accounts: Account[] = account ? [account] : flags.has("no-second") ? ["owner"] : ["owner", "second"];
    const browser = await chromium.launch({ headless: false });
    try {
      for (const which of accounts) await captureSignIn(browser, app.replace(/\/$/, ""), which, authDir, personAtBrowser);
    } finally {
      await browser.close();
    }
    console.log(`\nDone. Now run: npm run smoke -- --app ${app}`);
    return 0;
  }

  const options = {
    app,
    authDir,
    headed: flags.has("headed"),
    yes: flags.has("yes"),
    redeploy: flags.has("redeploy"),
    waitAccess: flags.has("wait-access"),
    githubApi: text("github-api") ?? "https://api.github.com",
    vercelScope: text("vercel-scope"),
    only,
  };
  const cleanup = text("cleanup");
  if (cleanup) return cleanupOnly(options, cleanup);
  return runSmoke(options);
}

// A promise a failed check left waiting (a file chooser, a page event) mustn't end the run before its cleanup.
process.on("unhandledRejection", (reason) => console.error(`  (ignored: ${reason instanceof Error ? reason.message.split("\n")[0] : String(reason)})`));

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(`✘ ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  },
);

/**
 * A smoke test run: prerequisites, the owner's refreshed sign-in, GitHub's
 * side, the confirmation, every check on its own, then the cleanup and the
 * results, whatever happened.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { chromium, request, type APIRequestContext } from "@playwright/test";
import { accessGate, signIn, signInAgain, signOut } from "./checks/account";
import { installApp, offline, secondDevice } from "./checks/devices";
import { historyRestore, trash, v1Migration } from "./checks/history-trash";
import { sharedNotebook, shareLink } from "./checks/sharing";
import { updatePrompt } from "./checks/update";
import { editor, outsideEdit, write } from "./checks/writing";
import { cleanUp } from "./cleanup";
import { appRoutesGitHub, tokenGitHub, type GitHubSide } from "./github";
import { Results } from "./results";
import { authFiles, readAccounts, readState, savedSessionDriver } from "./sign-in";
import { vercelRedeployer } from "./vercel";
import { brief, runCheck, writeSecret, type CheckDefinition, type Redeployer, type SignInDriver, type StorageState, type World } from "./world";

export const CHECKS: CheckDefinition[] = [
  signIn,
  accessGate,
  write,
  editor,
  outsideEdit,
  offline,
  installApp,
  secondDevice,
  shareLink,
  sharedNotebook,
  signInAgain,
  historyRestore,
  trash,
  signOut,
  v1Migration,
  updatePrompt,
];

export interface RunOptions {
  app: string;
  authDir: string;
  headed: boolean;
  yes: boolean;
  redeploy: boolean;
  waitAccess: boolean;
  githubApi: string;
  vercelScope: string | null;
  only: string[] | null;
  /** Set by the self-test: the fake GitHub's token and account chooser, and a stand-in redeploy. */
  selfTest?: { token: string | null; signIn: SignInDriver; redeployer: Redeployer; environment: string[] };
}

const pad = (value: number) => String(value).padStart(2, "0");
function stamp(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** One clear line per missing prerequisite, then exit. */
function fail(lines: string[]): never {
  for (const line of lines) console.error(`✘ ${line}`);
  process.exit(2);
}

function checkout(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

/** The owner's token from the GitHub CLI, if it is installed and signed in; never printed. */
function ghToken(): { token: string } | { reason: string } {
  const which = spawnSync("gh", ["--version"], { encoding: "utf8" });
  if (which.status !== 0) return { reason: "the GitHub CLI isn't installed: install and sign in to the GitHub CLI (`gh auth login`)" };
  const token = spawnSync("gh", ["auth", "token"], { encoding: "utf8" });
  if (token.status !== 0 || !token.stdout.trim()) return { reason: "the GitHub CLI isn't signed in: install and sign in to the GitHub CLI (`gh auth login`)" };
  return { token: token.stdout.trim() };
}

async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/i.test((await prompt.question(question)).trim());
  } finally {
    prompt.close();
  }
}

/** The owner's personal notebook, through the saved sign-in (the app's route creates it if missing, as sign-in does). */
async function personalNotebook(api: APIRequestContext, app: string): Promise<{ owner: string; repo: string; branch: string }> {
  const response = await api.post("/api/notebooks/personal");
  if (response.status() === 401) fail([`The saved owner sign-in has ended: run \`npm run smoke:login -- --app ${app} --account owner\``]);
  if (!response.ok()) fail([`${app}/api/notebooks/personal answered ${response.status()}`]);
  return (await response.json()) as { owner: string; repo: string; branch: string };
}

export async function runSmoke(options: RunOptions): Promise<number> {
  const app = options.app.replace(/\/$/, "");
  const files = authFiles(options.authDir);
  const accounts = readAccounts(options.authDir);
  const ownerState = readState(files.owner);
  const secondState = readState(files.second);

  const problems: string[] = [];
  if (!existsSync(chromium.executablePath())) problems.push("Chromium for Playwright is missing: run `npx playwright install chromium`");
  if (!ownerState || !accounts.owner) problems.push(`No saved owner sign-in: run \`npm run smoke:login -- --app ${app}\` first`);
  else if (accounts.app && accounts.app.replace(/\/$/, "") !== app) problems.push(`The saved sign-ins are for ${accounts.app}, not ${app}: run \`npm run smoke:login -- --app ${app}\``);
  const reachable = await fetch(app, { redirect: "manual" }).then((response) => response.status < 500, () => false);
  if (!reachable) problems.push(`${app} doesn't answer`);
  if (problems.length > 0) fail(problems);

  const started = new Date();
  const runId = stamp(started).replace("-", "");
  const dir = path.join("manual-results", `smoke-${stamp(started)}`);
  mkdirSync(dir, { recursive: true });

  const browser = await chromium.launch({ headless: !options.headed });
  const api: APIRequestContext = await request.newContext({ baseURL: app, storageState: ownerState as StorageState });
  let world: World | null = null;
  const results = new Results(dir, {
    kind: "smoke",
    app,
    date: `${started.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "long" })}`,
    checkout: checkout(),
    environment: [],
  });

  try {
    // The owner's sign-in, refreshed once: every browser of the run starts from it, so none spends another's refresh token.
    const personal = await personalNotebook(api, app);
    const refreshed: StorageState = { cookies: (await api.storageState()).cookies, origins: (ownerState as StorageState).origins };
    writeSecret(files.owner, refreshed);

    let github: GitHubSide;
    let noTokenReason: string | null = null;
    if (options.selfTest) {
      if (options.selfTest.token) github = tokenGitHub(options.githubApi, options.selfTest.token);
      else {
        noTokenReason = "self-test of the path without the GitHub CLI";
        github = appRoutesGitHub(api, options.githubApi);
      }
    } else {
      const found = ghToken();
      if ("token" in found) {
        const candidate = tokenGitHub(options.githubApi, found.token);
        const login = await candidate.login().catch(() => null);
        if (login && login.toLowerCase() === personal.owner.toLowerCase()) github = candidate;
        else {
          noTokenReason = login ? `the GitHub CLI is signed in as ${login}, not the owner ${personal.owner}` : "the GitHub CLI's token didn't work";
          github = appRoutesGitHub(api, options.githubApi);
        }
      } else {
        noTokenReason = found.reason;
        github = appRoutesGitHub(api, options.githubApi);
      }
    }

    let redeployer: Redeployer | null = null;
    let noRedeployReason = "pass --redeploy to redeploy production with the Vercel CLI and watch an open app offer the update (off by default: it replaces the production build)";
    if (options.selfTest) redeployer = options.selfTest.redeployer;
    else if (options.redeploy) {
      const made = vercelRedeployer(app, options.vercelScope);
      if (typeof made === "string") noRedeployReason = made;
      else redeployer = made;
    }

    world = {
      appUrl: app,
      runId,
      headed: options.headed,
      selfTest: !!options.selfTest,
      waitAccess: options.waitAccess,
      browser,
      results,
      dir,
      accounts: { app, owner: personal.owner, second: secondState ? (accounts.second ?? null) : null },
      ownerState: refreshed,
      ownerStatePath: files.owner,
      secondState,
      github,
      noTokenReason,
      branch: personal.branch,
      signIn: options.selfTest?.signIn ?? savedSessionDriver(app, options.headed),
      redeployer,
      noRedeployReason,
      created: {},
      baseline: new Set((await github.files(personal.owner, "my-notes", personal.branch)).keys()),
    };
    results.header.environment.push(
      `browser: Chromium ${browser.version()} (${options.headed ? "headed" : "headless"}), Desktop Chrome and Pixel 7 profiles`,
      `owner: ${personal.owner}; second account: ${world.accounts.second ?? "none saved"}`,
      `github: ${github.via}${noTokenReason ? ` (${noTokenReason})` : ""}`,
      `run id: ${runId}`,
      `flags: ${[options.redeploy && "--redeploy", options.waitAccess && "--wait-access", options.only && `--only ${options.only.join(",")}`].filter(Boolean).join(" ") || "none"}`,
      ...(options.selfTest?.environment ?? []),
    );

    console.log(
      [
        "",
        `The smoke test signs in to ${app} as ${personal.owner} and creates, in ${personal.owner}/my-notes, notes and a folder named "Smoke ${runId} …",`,
        world.accounts.second ? `the shared notebook ${personal.owner}/smoke-${runId} with ${world.accounts.second} invited to it, ` : "",
        "share links for two of the notes, and edits made outside the app.",
        `At the end it deletes all of it for good: every path with "${runId}" in it (Trash included), the attachments those notes added${world.accounts.second ? "," : " and"} their share links${world.accounts.second ? "," : "."}`,
        world.accounts.second
          ? `the collaborator and invitation, and the repository smoke-${runId}${github.token ? "" : " (that needs the GitHub CLI; otherwise it is reported as left)"}.`
          : "",
        redeployer && !options.selfTest ? "With --redeploy it also redeploys production on Vercel." : "",
        "Nothing without the run id is touched.",
      ]
        .filter(Boolean)
        .join("\n"),
    );
    if (!options.yes && !(await confirm("Go ahead? [y/N] "))) {
      console.log("Stopped before changing anything.");
      return 1;
    }

    for (const definition of CHECKS) {
      if (options.only && !options.only.includes(definition.id)) continue;
      await runCheck(world, definition);
    }
  } catch (error) {
    results.add({ id: "run", title: "Smoke test run", status: "FAIL", steps: [{ kind: "FAIL", text: brief(error) }], files: [] });
  } finally {
    if (world) {
      console.log("\n▶ Cleanup");
      results.cleanup.push(
        ...(await cleanUp({
          api,
          github: world.github,
          owner: world.accounts.owner,
          branch: world.branch,
          runId: world.runId,
          baseline: world.baseline,
          sharedNotebook: world.created.sharedNotebook ?? null,
          invited: world.created.invited ?? null,
          selfTest: world.selfTest,
        }).catch((error) => [{ kind: "FAIL" as const, text: `cleanup stopped: ${brief(error)}` }])),
      );
      if (world.redeployer) await world.redeployer.close();
      // Keeps the owner's sign-in current, should the app have renewed it.
      writeSecret(files.owner, { cookies: (await api.storageState()).cookies, origins: world.ownerState.origins });
    }
    await api.dispose();
    await browser.close();
  }

  const file = results.write();
  const { passed, failed, skipped, manual } = results.counts();
  console.log(`\npassed: ${passed}, failed: ${failed}, skipped: ${skipped}, manual: ${manual}`);
  console.log(`Results: ${path.resolve(file)}`);
  if (process.platform === "darwin" && spawnSync("which", ["pbcopy"]).status === 0) {
    spawnSync("pbcopy", { input: results.markdown() });
    console.log("results.md is on the clipboard: paste it back to the maintainer.");
  }
  return failed > 0 || results.cleanup.some((step) => step.kind === "FAIL") ? 1 : 0;
}

/** `smoke --cleanup <runid>`: the cleanup alone, for a run that couldn't finish its own. */
export async function cleanupOnly(options: RunOptions, runId: string): Promise<number> {
  const app = options.app.replace(/\/$/, "");
  const files = authFiles(options.authDir);
  const ownerState = readState(files.owner);
  if (!ownerState) fail([`No saved owner sign-in: run \`npm run smoke:login -- --app ${app}\` first`]);
  const api = await request.newContext({ baseURL: app, storageState: ownerState });
  try {
    const personal = await personalNotebook(api, app);
    const found = ghToken();
    const github = "token" in found ? tokenGitHub(options.githubApi, found.token) : appRoutesGitHub(api, options.githubApi);
    const steps = await cleanUp({ api, github, owner: personal.owner, branch: personal.branch, runId, baseline: null, sharedNotebook: null, invited: null });
    return steps.some((step) => step.kind === "FAIL") ? 1 : 0;
  } finally {
    await api.dispose();
  }
}

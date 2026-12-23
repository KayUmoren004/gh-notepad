/**
 * `npm run devices`: the phone checks of docs/release-checklist.md section 5,
 * run by the script itself on the owner's Mac, on an iPhone and an iPad in
 * Xcode's Simulator (Safari, through safaridriver) and an Android emulator
 * (Chrome, through Playwright's `_android`). It measures each check in the page
 * (probes.ts), judges it against explicit thresholds (checks.ts) and writes
 * manual-results/devices-<time>/results.md, results.json and screenshots.
 *
 * `npm run devices -- --self-test` runs every check through Playwright's own
 * emulated devices against a local build and the fake GitHub (self-test.ts).
 * `npm run devices:login` saves a sign-in for the simulators to reuse.
 * `npm run devices -- --diagnose` runs only the input calibration and a short
 * smoke of the app flows on the simulators (diagnose.ts). Every session starts
 * with the input calibration (calibrate.ts), whose outcome heads results.md.
 * Run with `--help` for everything else.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { chromium } from "playwright";
import { AndroidEmulator, androidTools } from "./android";
import { calibrateSession } from "./calibrate";
import { openCleanupBrowser, removeRunNotes, type CleanupBrowser } from "./cleanup";
import { DeviceChecks, type DeviceProfile, type RunContext } from "./checks";
import { bootSimulator, chooseSimulator, listSimulators, SafariDriver, SafariTransport, shutdownSimulator, simctlAvailable, type SessionCookie, type Simulator } from "./ios";
import { diagnoseDevice, diagnosePlan } from "./diagnose";
import { Check, copyToClipboard, createResultsDir, writeResults, type CheckResult, type RunInfo } from "./results";
import { selfTest } from "./self-test";
import { SafariKeeper } from "./safari-keeper";
import { probe, sleep, waitFor, type Transport } from "./transport";
import { SessionLostError } from "./webdriver";

const root = resolve(__dirname, "..", "..");
const authFile = join(root, "manual-results", ".auth", "devices.json");

const help = `Usage: npm run devices -- [options]

Runs the phone checks (docs/release-checklist.md section 5) on simulators,
driving Safari and Chrome itself, and writes manual-results/devices-<time>/.

One time, on the Mac:
  npm ci
  npx playwright install chromium        (for devices:login)
  safaridriver --enable                  (asks for your password)
  Xcode with an iOS runtime (an iPhone and an iPad simulator), and in each
  simulator: Settings → Safari → Advanced → Remote Automation on
  Android Studio with an AVD whose image has Chrome ("Google APIs" or "Google
  Play"); on a Google Play image, Chrome's chrome://flags "Enable command line
  on non-rooted devices" on (the run opens it for you when it's needed)
  Optional, for landscape on iOS: allow your terminal under System Settings →
  Privacy & Security → Accessibility, so the run can press Simulator's Rotate

Then:
  npm run devices:login                  sign in once in a browser window; the
                                         simulators reuse it (or sign in on
                                         each simulator when asked)
  npm run devices -- --diagnose          first, or when taps fail: only the input
                                         calibration and a short smoke on the
                                         simulators (palette and a new note by
                                         tap, ⌘K on the iPad); results.md on the
                                         clipboard
  npm run devices                        run everything

Options:
  --url <url>        the deployment (default: DEVICES_APP_URL, or NEXT_PUBLIC_APP_URL
                     from the environment or .env.local / .env.production.local)
  --only <list>      iphone,ipad,android (default: whatever this Mac has; with
                     --self-test: pixel-7,iphone-15-pro,ipad-pro-11)
  --iphone <name>    simulator name or UDID (default: a booted iPhone, else the
                     newest large one)
  --ipad <name>      simulator name or UDID
  --avd <name>       AVD to boot when no emulator is running
  --checks <ids>     only these checks, e.g. 5.08,5.12 (test data and clean-up
                     always run)
  --yes              don't ask before creating the test notes
  --self-test        run every check on Playwright's emulated devices against a
                     local build and the fake GitHub (no simulators needed)
  --no-build         with --self-test: reuse the existing .next build
  --cleanup <run id> remove a run's test notes left behind (e.g. 20261222-2218):
                     finds the notes titled "Devices <run id> …" in your notebooks,
                     stops their share links, moves them to the Trash and deletes
                     them for good, and empties anything under that name from the
                     Trash; in desktop Chromium with the saved sign-in (run
                     devices:login first); asks first unless --yes; writes
                     manual-results/devices-cleanup-<time>/
  --diagnose         on the iPhone and iPad simulators (or --only iphone / ipad):
                     sign in, find out which input reaches the page, open the
                     palette and create (and delete) a note by tap, ⌘K on the
                     iPad; writes manual-results/devices-diagnose-<time>/
  --help             this text

The run creates two notes per device named "Devices <run id> …" (one with a
tag and a share link), and removes them at the end: share link stopped (and
checked to answer 404 from outside), notes deleted and emptied from the Trash,
in desktop Chromium with the saved sign-in (on the simulator when there is
none). It touches nothing else. If a run is cut short, --cleanup <run id>
removes what it left. --diagnose creates
one note per simulator and deletes it for good straight away.

Every session starts with an input calibration: a transparent layer over the
page records what a tap delivers, tried as touch actions, mouse actions,
WebDriver element click and a click from script; the run uses what works and
names it in results.md (e.g. "iphone input: touch actions at CSS px"). Checks
that need a held press or a swipe report MANUAL where only clicks get through.
Typing is calibrated next, on a text input and a contenteditable: WebDriver
send keys, key actions, then insertText from script (marked synthetic), and
Enter and Tab as key actions or dispatched from script; results.md names what
each field kind uses ("iphone typing: …"), and every check that types checks
the text landed, naming the method when it didn't.

Then one short swipe on that layer, with a bounded wait: on iOS 26.5 a swipe
sent through safaridriver can hang the session; if it does (or the page
doesn't see a drag), the session is replaced once there and swipes are off for
the run, so the swipe parts of 5.08, 5.09, 5.10 and 5.13 are MANUAL from the
start ("iphone swipes: off (…)" in results.md).

When Safari's session is lost (its window goes away, the session is gone, or
a request gets no answer in time), the run quits it, starts a new one on the
same simulator, signs it in and calibrates again, waits for the notebook to
be back on the device (a new session can start with empty site data), and
runs the check once more; lost twice, the check fails with both reasons and
the next check gets a new session. results.md says how many sessions each
simulator took and why ("iphone sessions: …"), and whether new sessions
started with the first session's site data ("iphone site data: …").`;

interface Options {
  url?: string;
  only?: string[];
  iphone?: string;
  ipad?: string;
  avd?: string;
  checks?: string[];
  cleanup?: string;
  yes: boolean;
  selfTest: boolean;
  diagnose: boolean;
  build: boolean;
  login: boolean;
  help: boolean;
}

function parse(argv: string[]): Options {
  const options: Options = { yes: false, selfTest: false, diagnose: false, build: true, login: false, help: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      const value = argv[++index];
      if (!value) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === "--url") options.url = next();
    else if (arg === "--only") options.only = next().split(",").map((value) => value.trim().toLowerCase());
    else if (arg === "--iphone") options.iphone = next();
    else if (arg === "--ipad") options.ipad = next();
    else if (arg === "--avd") options.avd = next();
    else if (arg === "--checks") options.checks = next().split(",").map((value) => value.trim());
    else if (arg === "--cleanup") options.cleanup = next().trim();
    else if (arg === "--yes" || arg === "-y") options.yes = true;
    else if (arg === "--self-test") options.selfTest = true;
    else if (arg === "--no-build") options.build = false;
    else if (arg === "--diagnose") options.diagnose = true;
    else if (arg === "--login") options.login = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown option ${arg} (see --help)`);
  }
  return options;
}

const log = (line: string) => console.log(line);

function appUrlFrom(options: Options): string | null {
  const fromFiles = () => {
    for (const file of [".env.local", ".env.production.local", ".env.production", ".env"]) {
      const path = join(root, file);
      if (!existsSync(path)) continue;
      const match = /^\s*NEXT_PUBLIC_APP_URL\s*=\s*["']?([^"'\s#]+)/m.exec(readFileSync(path, "utf8"));
      if (match) return match[1];
    }
    return null;
  };
  const url = options.url ?? process.env.DEVICES_APP_URL ?? process.env.NEXT_PUBLIC_APP_URL ?? fromFiles();
  if (!url) return null;
  return new URL(url).origin;
}

function runIdOf(date: Date) {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function savedCookies(appUrl: string): SessionCookie[] {
  if (!existsSync(authFile)) return [];
  try {
    const state = JSON.parse(readFileSync(authFile, "utf8")) as { cookies?: SessionCookie[] };
    const host = new URL(appUrl).hostname;
    return (state.cookies ?? []).filter((cookie) => host === cookie.domain.replace(/^\./, "") || host.endsWith(cookie.domain));
  } catch {
    return [];
  }
}

/** `devices:login`: a browser window on the deployment; the owner signs in; the sign-in is saved (mode 0600). */
async function login(appUrl: string) {
  if (!existsSync(chromium.executablePath())) {
    console.error("Playwright's Chromium isn't installed: run `npx playwright install chromium` first.");
    process.exit(1);
  }
  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(new URL("/notes", appUrl).href);
  log(`Sign in to ${appUrl} in the browser window that just opened (waiting up to 10 minutes)…`);
  const until = Date.now() + 600_000;
  let lastReport = 0;
  while (Date.now() < until && !page.isClosed()) {
    const signedIn = await page
      .evaluate(() => location.pathname.startsWith("/notes") && document.querySelector("[data-app-shell]") !== null)
      .catch(() => false);
    if (signedIn) break;
    if (Date.now() - lastReport > 20_000) {
      lastReport = Date.now();
      const at = new URL(page.url());
      log(`  …waiting; the window is at ${at.origin}${at.pathname}`);
    }
    await sleep(1000);
  }
  if (page.isClosed() || !(await page.evaluate(() => document.querySelector("[data-app-shell]") !== null).catch(() => false))) {
    await browser.close().catch(() => undefined);
    console.error(page.isClosed() ? "The browser window was closed before the sign-in finished; nothing saved." : "Not signed in within 10 minutes; nothing saved.");
    process.exit(1);
  }
  const landedOn = new URL(page.url()).origin;
  if (landedOn !== new URL(appUrl).origin) {
    await browser.close();
    console.error(`The sign-in came back to ${landedOn}, not ${new URL(appUrl).origin}: the deployment sends sign-ins to its NEXT_PUBLIC_APP_URL. Run this again with --url ${landedOn}`);
    process.exit(1);
  }
  mkdirSync(dirname(authFile), { recursive: true });
  await context.storageState({ path: authFile });
  chmodSync(authFile, 0o600);
  await browser.close();
  log(`Saved the sign-in to ${authFile} (readable only by you). Now run: npm run devices`);
}

/**
 * Signs the device in: already signed in (the simulator kept it), or with the
 * saved sign-in's cookies, or by asking the owner to sign in on the simulator
 * and waiting until they have.
 */
async function ensureSignedIn(transport: Transport, appUrl: string, device: string, inject: ((cookies: SessionCookie[]) => Promise<void>) | null) {
  const signedIn = async () =>
    !!(
      await probe(transport, "state").catch((error: unknown) => {
        // A lost session never signs in: fail now, not after the 20-minute wait.
        if (error instanceof SessionLostError) throw error;
        return null;
      })
    )?.signedIn;
  const settle = () => waitFor(signedIn, (value) => value, 10_000, 500);
  await transport.goto(new URL("/notes", appUrl).href);
  if (await settle()) return "already signed in";
  const cookies = savedCookies(appUrl);
  if (inject && cookies.length > 0) {
    await transport.goto(new URL("/invite-only", appUrl).href);
    await inject(cookies);
    await transport.goto(new URL("/notes", appUrl).href);
    if (await settle()) return "signed in with the saved sign-in (npm run devices:login)";
    log("  The saved sign-in didn't work (it may have expired): run `npm run devices:login` again, or sign in on the device now.");
  }
  log(`  >>> Sign in on ${device}: in its browser, tap "Sign in with GitHub" and finish GitHub's sign-in. Waiting up to 20 minutes…`);
  log("      (If the simulator's Safari won't take your taps while it is under automation, stop this run and use `npm run devices:login` instead.)");
  const done = await waitFor(signedIn, (value) => value, 1_200_000, 3000);
  if (!done) throw new Error(`${device} wasn't signed in within 20 minutes`);
  return "signed in on the device";
}

async function confirm(plan: string[], options: Options) {
  log("\nThe run will create, on your real account, and remove at the end:");
  for (const line of plan) log(`  - ${line}`);
  log("It touches nothing else.");
  if (options.yes) return;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await prompt.question("Go ahead? [y/N] ")).trim().toLowerCase();
  prompt.close();
  if (answer !== "y" && answer !== "yes") {
    log("Stopped; nothing was created.");
    process.exit(0);
  }
}

const iosManual = {
  landscape:
    "turn the simulator with Device → Rotate Right (⌘→) and run again, or let the run press it: allow your terminal under System Settings → Privacy & Security → Accessibility. Send a screenshot of the notes and of a note in landscape.",
  reducedMotion:
    "in the simulator turn on Settings → Accessibility → Motion → Reduce Motion, open a note and the History sheet, and check they fade instead of sliding (send a screen recording if not).",
  offline:
    "WebDriver can't take only the simulator offline (it shares the Mac's network): after Add to Home Screen, open the installed app once online, turn the Mac's Wi-Fi off, and open the app again from the home screen: the notes should show.",
  install:
    "Add to Home Screen is Safari's own share sheet, which WebDriver can't reach: in Safari tap Share → Add to Home Screen, open the app from the home screen, check its status bar and the Update available notice clear the notch and home indicator, then the offline start above.",
};

const androidManual = {
  landscape: "turn the emulator with its rotate button and run again.",
  reducedMotion: "turn on Settings → Accessibility → Remove animations, then check a note opens with a fade.",
  offline: "the emulator's Chrome went offline through Playwright above.",
  install: "Install app is Chrome's own menu, which Playwright can't press: in Chrome's ⋮ menu tap Install app (or Add to Home screen), open it from the home screen, and check it opens offline (turn on airplane mode).",
};

/** The simulators to use, and what's missing, for the iOS part of a run. */
async function iosTargets(options: Options) {
  const wants = (name: string) => !options.only || options.only.includes(name);
  const haveSimctl = process.platform === "darwin" && (await simctlAvailable());
  const haveSafariDriver = existsSync("/usr/bin/safaridriver");
  const problems: string[] = [];
  let simulators: Simulator[] = [];
  if (wants("iphone") || wants("ipad")) {
    if (!haveSimctl) problems.push("iOS: Xcode's simulator tools (xcrun simctl) aren't available: install Xcode and an iOS runtime, or pass --only android.");
    else if (!haveSafariDriver) problems.push("iOS: /usr/bin/safaridriver is missing (it comes with Safari on macOS).");
    else simulators = await listSimulators();
  }
  const iphone = haveSimctl && wants("iphone") ? chooseSimulator(simulators, "iPhone", options.iphone) : null;
  const ipad = haveSimctl && wants("ipad") ? chooseSimulator(simulators, "iPad", options.ipad) : null;
  if (haveSimctl && haveSafariDriver && wants("iphone") && !iphone) problems.push(`iOS: no iPhone simulator${options.iphone ? ` named ${options.iphone}` : ""} (Xcode → Window → Devices and Simulators).`);
  if (haveSimctl && haveSafariDriver && wants("ipad") && !ipad) problems.push(`iPadOS: no iPad simulator${options.ipad ? ` named ${options.ipad}` : ""}.`);
  return { iphone, ipad, problems };
}

/**
 * Boots the simulator, starts Safari under automation, signs it in, and runs
 * `body`; closes the session (and shuts down a simulator it booted) after.
 */
async function onSimulator(
  driver: SafariDriver,
  simulator: Simulator,
  form: "phone" | "tablet",
  appUrl: string,
  environment: string[],
  body: (transport: SafariTransport, slug: string, keeper: SafariKeeper) => Promise<void>,
) {
  log(`\n${simulator.name} (iOS ${simulator.os})`);
  const booted = await bootSimulator(simulator, log);
  const transport = new SafariTransport(driver, simulator, log);
  const slug = form === "phone" ? "iphone" : "ipad";
  try {
    await transport.open();
    const keeper = new SafariKeeper(transport, slug, environment, () =>
      ensureSignedIn(transport, appUrl, `the ${simulator.name} simulator`, async (cookies) => {
        transport.cookies = cookies;
        await transport.addCookies(cookies);
      }),
    log);
    log(`  ${await keeper.signIn()}`);
    const state = await probe(transport, "state");
    environment.push(`${slug}: ${simulator.name}, iOS ${simulator.os}, Safari (${state.userAgent.match(/Version\/[\d.]+/)?.[0] ?? "version unknown"}), viewport ${state.viewport.innerWidth}×${state.viewport.innerHeight} @${state.viewport.dpr}x, driven by safaridriver`);
    await body(transport, slug, keeper);
  } finally {
    await transport.close();
    // Rotation goes to the frontmost Simulator window: the next simulator's must be the only one.
    if (booted) await shutdownSimulator(simulator);
  }
}

const startFailure = (device: string, error: unknown): CheckResult => ({
  id: "5.00",
  title: "Start",
  device,
  status: "FAIL",
  reason: null,
  steps: [{ ok: false, text: error instanceof Error ? error.message.split("\n")[0] : String(error) }],
  screenshots: [],
});

/** `--diagnose`: the input calibration and a short smoke of the app flows, on the simulators only. */
async function diagnose(options: Options, appUrl: string) {
  const started = new Date();
  const runId = runIdOf(started);
  if (options.only?.includes("android")) console.error("✗ --diagnose runs on the iOS simulators only; leaving Android out.");
  const { iphone, ipad, problems } = await iosTargets({ ...options, only: options.only?.filter((name) => name !== "android") ?? ["iphone", "ipad"] });
  for (const problem of problems) console.error(`✗ ${problem}`);
  const targets = [iphone && ([iphone, "phone"] as const), ipad && ([ipad, "tablet"] as const)].filter((entry) => !!entry);
  if (targets.length === 0) {
    console.error("Nothing to run on.");
    process.exit(1);
  }
  log(`App: ${appUrl}\nRun id: ${runId}\nDiagnose on: ${targets.map(([simulator]) => simulator.name).join(", ")}`);
  await confirm(
    targets.flatMap(([, form]) => diagnosePlan(runId, form === "phone" ? "iphone" : "ipad")),
    options,
  );
  const dir = createResultsDir(root, started, "devices-diagnose");
  const results: CheckResult[] = [];
  const environment: string[] = [];
  const report: string[] = [];
  const driver = await SafariDriver.start(Number(process.env.DEVICES_SAFARIDRIVER_PORT ?? 4444));
  try {
    for (const [simulator, form] of targets) {
      const name = `${simulator.name} (iOS ${simulator.os}), Safari`;
      try {
        await onSimulator(driver, simulator, form, appUrl, environment, async (transport, slug) => {
          const outcome = await diagnoseDevice(transport, { name, slug, form }, { id: runId, dir, appUrl }, log);
          results.push(...outcome.results);
          if (outcome.calibration) {
            environment.push(`${slug} input: ${outcome.calibration.summary}`);
          }
          if (outcome.typing) {
            environment.push(`${slug} typing: ${outcome.typing.summary}`);
            environment.push(`${slug} typing tried: ${outcome.typing.lines.join(" | ")}`);
          }
          report.push(`${slug}: ${outcome.summary.join("; ")}`);
        });
      } catch (error) {
        console.error(`  ${error instanceof Error ? error.message : String(error)}`);
        results.push(startFailure(name, error));
        report.push(`${form === "phone" ? "iphone" : "ipad"}: didn't start (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`);
      }
    }
  } finally {
    driver.stop();
  }
  log("\nDiagnose:");
  for (const line of report) log(`  ${line}`);
  finish(dir, { app: appUrl, environment, kind: "devices-diagnose", title: "gh-notepad phone checks diagnose" }, results, started);
}

async function realRun(options: Options, appUrl: string) {
  const started = new Date();
  const runId = runIdOf(started);
  const wants = (name: string) => !options.only || options.only.includes(name);
  const tools = androidTools();

  // Prerequisites, one line each.
  const { iphone, ipad, problems } = await iosTargets(options);
  if (wants("android") && !tools) problems.push("Android: no SDK found (ANDROID_HOME, ~/Library/Android/sdk) with platform-tools/adb and emulator/emulator: install Android Studio, or pass --only iphone,ipad.");
  const targets = [iphone && "iphone", ipad && "ipad", wants("android") && tools && "android"].filter(Boolean) as string[];
  for (const problem of problems) console.error(`✗ ${problem}`);
  if (targets.length === 0) {
    console.error("Nothing to run on.");
    process.exit(1);
  }
  if (problems.length > 0 && options.only) process.exit(1);

  log(`App: ${appUrl}\nRun id: ${runId}\nDevices: ${[iphone?.name, ipad?.name, targets.includes("android") ? "Android emulator" : null].filter(Boolean).join(", ")}`);
  if (savedCookies(appUrl).length > 0) log(`Saved sign-in: ${authFile}`);
  const run: RunContext = { id: runId, dir: "", appUrl };
  const slugs = targets.map((target) => (target === "iphone" ? "iphone" : target === "ipad" ? "ipad" : "android"));
  await confirm(
    slugs.flatMap((slug) => DeviceChecks.plan(run, slug)),
    options,
  );
  run.dir = createResultsDir(root, started);

  const results: CheckResult[] = [];
  const environment: string[] = [];
  const cleanupBrowser = cleanupBrowserFor(appUrl);
  environment.push(
    cleanupBrowser
      ? `clean-up: desktop Chromium (Playwright) with the saved sign-in (${authFile})`
      : "clean-up: on each device (no saved sign-in for desktop Chromium: npm run devices:login)",
  );
  let driver: SafariDriver | null = null;
  try {
    for (const [simulator, form] of [
      [iphone, "phone"],
      [ipad, "tablet"],
    ] as const) {
      if (!simulator) continue;
      driver ??= await SafariDriver.start(Number(process.env.DEVICES_SAFARIDRIVER_PORT ?? 4444));
      const name = `${simulator.name} (iOS ${simulator.os}), Safari`;
      try {
        await onSimulator(driver, simulator, form, appUrl, environment, async (transport, slug, keeper) => {
          try {
            await keeper.start();
            const profile: DeviceProfile = {
              name,
              slug,
              platform: "ios",
              form,
              large: form === "tablet" || /Pro Max|Plus/.test(simulator.name),
              manual: iosManual,
            };
            results.push(...(await new DeviceChecks(transport, profile, run, log, options.checks ?? null, keeper, cleanupBrowser).runAll()));
          } finally {
            environment.push(keeper.summary());
            const siteData = keeper.siteData();
            if (siteData) environment.push(siteData);
          }
        });
      } catch (error) {
        console.error(`  ${error instanceof Error ? error.message : String(error)}`);
        results.push(startFailure(name, error));
      }
    }
  } finally {
    driver?.stop();
  }

  if (targets.includes("android") && tools) {
    log("\nAndroid emulator");
    let emulator: AndroidEmulator | null = null;
    try {
      emulator = await AndroidEmulator.start(tools, options.avd, log);
      const { name, buildType, chrome } = await emulator.describe();
      if (chrome === "not installed") throw new Error(`${name}: Chrome isn't installed on this AVD; use a "Google APIs" or "Google Play" system image`);
      await emulator.saveSettings();
      await emulator.launchChrome(buildType);
      const transport = emulator.transport(appUrl);
      const how = await ensureSignedIn(transport, appUrl, `the Android emulator (${name})`, async (cookies) => {
        await transport.context.addCookies(cookies.map((cookie) => ({ ...cookie, expires: cookie.expires > 0 ? cookie.expires : -1 })));
      });
      log(`  ${how}`);
      const state = await probe(transport, "state");
      environment.push(`android: ${name}, viewport ${state.viewport.innerWidth}×${state.viewport.innerHeight} @${state.viewport.dpr}x, driven by Playwright _android`);
      await calibrateSession(transport, "android", environment, log);
      const profile: DeviceProfile = { name, slug: "android", platform: "android", form: "phone", large: false, manual: androidManual };
      results.push(...(await new DeviceChecks(transport, profile, run, log, options.checks ?? null, null, cleanupBrowser).runAll()));
    } catch (error) {
      console.error(`  ${error instanceof Error ? error.message : String(error)}`);
      results.push(startFailure(emulator?.name || "Android emulator", error));
    } finally {
      await emulator?.restoreSettings().catch(() => undefined);
      await emulator?.close();
    }
  }
  finish(run.dir, { app: appUrl, environment }, results, started);
}

/** Opens desktop Chromium with the saved sign-in for the clean-up, or null when there is no saved sign-in (or no Chromium). */
function cleanupBrowserFor(appUrl: string): (() => Promise<CleanupBrowser>) | null {
  if (savedCookies(appUrl).length === 0 || !existsSync(chromium.executablePath())) return null;
  return () => openCleanupBrowser(appUrl, authFile);
}

/**
 * `--cleanup <run id>`: a run's test notes, found by their title prefix
 * "Devices <run id> " in desktop Chromium with the saved sign-in, removed as 5.99
 * removes them (cleanup.ts), then anything left in the Trash under the prefix.
 */
async function cleanupRun(options: Options, appUrl: string, runId: string) {
  if (!/^\d{8}-\d{4}$/.test(runId)) {
    console.error(`✗ --cleanup takes a run id like 20261222-2218 (the "Run id" a run prints, and its notes' titles carry), not ${JSON.stringify(runId)}.`);
    process.exit(1);
  }
  const open = cleanupBrowserFor(appUrl);
  if (!open) {
    console.error(
      savedCookies(appUrl).length === 0
        ? `✗ No saved sign-in for ${appUrl}: run \`npm run devices:login\` first.`
        : "✗ Playwright's Chromium isn't installed: run `npx playwright install chromium` first.",
    );
    process.exit(1);
  }
  const prefix = `Devices ${runId} `;
  const started = new Date();
  log(`App: ${appUrl}\nClean-up of run ${runId}: notes titled "${prefix}…", in desktop Chromium with the saved sign-in`);
  const browser = await open();
  const check = new Check("5.99", `Clean up test data of run ${runId}`, browser.label);
  try {
    const notes = await browser.findNotes(prefix);
    const trashed = await browser.trashedNames(prefix);
    if (notes.length === 0 && trashed.length === 0) {
      log(`Nothing titled "${prefix}…" in your notebooks or the Trash.`);
      check.info(`nothing titled "${prefix}…" in the notebooks or the Trash`);
    } else {
      log("\nFound:");
      for (const note of notes) log(`  - "${note.title}" (${note.route})`);
      for (const name of trashed) log(`  - "${name}" in the Trash`);
      if (!options.yes) {
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        const answer = (await prompt.question("Stop their share links and delete them for good? [y/N] ")).trim().toLowerCase();
        prompt.close();
        if (answer !== "y" && answer !== "yes") {
          log("Stopped; nothing was removed.");
          return;
        }
      }
      for (const note of notes) check.info(`found "${note.title}" at ${note.route}`);
      await removeRunNotes(browser, notes, check);
      // Left in the Trash by a clean-up cut short (and the ones above, should their deletion not have taken).
      for (const name of await browser.trashedNames(prefix)) {
        try {
          check.expect(await browser.app.deleteForever(name), `"${name}" deleted from the Trash for good`);
        } catch (error) {
          check.fail(`couldn't delete "${name}" from the Trash: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}; delete it by hand`);
        }
      }
      const left = [...(await browser.findNotes(prefix)).map((note) => `"${note.title}"`), ...(await browser.trashedNames(prefix)).map((name) => `"${name}" (Trash)`)];
      check.expect(left.length === 0, `left titled "${prefix}…": ${left.length ? left.join(", ") : "nothing"}`);
      // The deletions sync in the background; give them a moment before the browser closes.
      await sleep(5000);
    }
  } catch (error) {
    check.fail(`error: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  } finally {
    await browser.close().catch(() => undefined);
  }
  const result = check.result();
  log(`\n${result.status}`);
  for (const step of result.steps) log(`  ${step.ok === true ? "ok" : step.ok === false ? "FAIL" : "info"}: ${step.text}`);
  const dir = createResultsDir(root, started, "devices-cleanup");
  finish(dir, { app: appUrl, environment: [`clean-up of run ${runId}: desktop Chromium (Playwright) with the saved sign-in (${authFile})`], kind: "devices-cleanup", title: "gh-notepad phone checks clean-up" }, [result], started);
}

function finish(dir: string, info: RunInfo, results: CheckResult[], started: Date) {
  const markdown = writeResults(root, dir, info, results, started);
  const failed = results.filter((result) => result.status === "FAIL").length;
  log(`\nResults: ${join(dir, "results.md")}`);
  if (copyToClipboard(markdown)) log("Copied results.md to the clipboard: paste it back, with any screenshot a failure names.");
  process.exitCode = failed > 0 ? 1 : 0;
}

async function main() {
  const options = parse(process.argv.slice(2));
  if (options.help) {
    log(help);
    return;
  }
  if (options.selfTest) {
    const started = new Date();
    const dir = createResultsDir(root, started);
    const { results, environment, app } = await selfTest({ root, dir, runId: runIdOf(started), build: options.build, log, only: options.only ?? null, checks: options.checks ?? null });
    finish(dir, { app, environment }, results, started);
    return;
  }
  const appUrl = appUrlFrom(options);
  if (!appUrl) {
    console.error("✗ No app URL: pass --url https://your-deployment, or set DEVICES_APP_URL (or NEXT_PUBLIC_APP_URL in .env.local).");
    process.exit(1);
  }
  if (options.login) {
    await login(appUrl);
    return;
  }
  if (options.cleanup !== undefined) {
    await cleanupRun(options, appUrl, options.cleanup);
    return;
  }
  if (options.diagnose) {
    await diagnose(options, appUrl);
    return;
  }
  await realRun(options, appUrl);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});

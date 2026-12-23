/**
 * `npm run devices -- --self-test`: every probe, check and flow through a third
 * transport, Playwright's own browsers with device emulation (Pixel 7,
 * iPhone 15 Pro, iPad Pro 11), against a production build of this checkout
 * pointed at the fake GitHub, each on ports of their own, as
 * playwright.config.ts and e2e/support/env.ts set them up. Sign-in goes through
 * the fake GitHub's account chooser. It runs where there are no simulators
 * (the cloud container), so the simulator transports themselves aren't
 * exercised here. Uses only installed browsers: Chromium always, WebKit when
 * it is installed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { chromium, devices, webkit, type Browser, type BrowserType } from "playwright";
import { calibrateInput, calibrateSwipe, calibrateTyping } from "./calibrate";
import { DeviceChecks, type DeviceProfile, type RunContext } from "./checks";
import { openCleanupBrowser } from "./cleanup";
import { PlaywrightTransport } from "./playwright-transport";
import type { CheckResult } from "./results";
import { sleep } from "./transport";

interface Emulated {
  descriptor: string;
  login: string;
  profile: Omit<DeviceProfile, "name" | "manual">;
  insets: { portrait: Insets; landscape: Insets };
  /** Over a thousand notes, so the older-phone check has something to scroll. */
  big?: boolean;
}

interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

const emulated: Emulated[] = [
  {
    descriptor: "Pixel 7",
    login: "octo-devices-android",
    profile: { slug: "pixel-7", platform: "android", form: "phone", large: false },
    insets: { portrait: { top: 0, right: 0, bottom: 0, left: 0 }, landscape: { top: 0, right: 0, bottom: 0, left: 0 } },
    big: true,
  },
  {
    descriptor: "iPhone 15 Pro",
    login: "octo-devices-iphone",
    // Treated as the large iPhone here, so the landscape zoom checks run too.
    profile: { slug: "iphone-15-pro", platform: "ios", form: "phone", large: true },
    insets: { portrait: { top: 59, right: 0, bottom: 34, left: 0 }, landscape: { top: 0, right: 59, bottom: 21, left: 59 } },
  },
  {
    descriptor: "iPad Pro 11",
    login: "octo-devices-ipad",
    profile: { slug: "ipad-pro-11", platform: "ios", form: "tablet", large: true },
    insets: { portrait: { top: 24, right: 0, bottom: 20, left: 0 }, landscape: { top: 24, right: 0, bottom: 20, left: 0 } },
  },
];

const selfTestManual = {
  landscape: "turn the device to landscape",
  reducedMotion: "turn on reduced motion",
  offline: "the emulated browser went offline above",
  install: "Add to Home Screen is a browser button Playwright can't press; the offline start was checked instead",
};

export interface SelfTestOptions {
  root: string;
  dir: string;
  runId: string;
  build: boolean;
  log: (line: string) => void;
  /** Only these emulated devices (their slugs), and only these checks. */
  only: string[] | null;
  checks: string[] | null;
}

function playwrightVersion(root: string) {
  return (JSON.parse(readFileSync(join(root, "node_modules", "playwright", "package.json"), "utf8")) as { version: string }).version;
}

function waitForUrl(url: string, timeoutMs: number, child?: ChildProcess) {
  const until = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < until) {
      if (child && child.exitCode !== null) throw new Error(`${url}: the server exited with ${child.exitCode}`);
      try {
        const response = await fetch(url, { redirect: "manual" });
        if (response.status < 500) return;
      } catch {
        // Not up yet.
      }
      await sleep(500);
    }
    throw new Error(`${url} didn't answer within ${timeoutMs / 1000} s`);
  })();
}

/** Runs `command`, retrying once when Next.js refuses with its SecurityFatalError (AGENTS.md). */
async function exec(command: string, args: string[], env: NodeJS.ProcessEnv, cwd: string, log: (line: string) => void) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const output: string[] = [];
    const code = await new Promise<number>((resolve) => {
      const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (chunk: Buffer) => output.push(chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => output.push(chunk.toString()));
      child.on("close", (status) => resolve(status ?? 1));
    });
    if (code === 0) return;
    const text = output.join("");
    if (attempt === 1 && text.includes("SecurityFatalError")) {
      log("  Next.js refused with SecurityFatalError; running it again.");
      continue;
    }
    throw new Error(`${command} ${args.join(" ")} exited with ${code}:\n${text.slice(-2000)}`);
  }
}

export async function selfTest(options: SelfTestOptions): Promise<{ results: CheckResult[]; environment: string[]; app: string }> {
  const { root, log } = options;
  const appPort = process.env.DEVICES_APP_PORT ?? "3370";
  const fakePort = process.env.DEVICES_FAKE_GITHUB_PORT ?? "4270";
  // e2e/support/env.ts reads these when it loads.
  process.env.E2E_APP_PORT = appPort;
  process.env.E2E_FAKE_GITHUB_PORT = fakePort;
  const { appEnv, appUrl, fakeGitHubEnv, fakeGitHubUrl } = await import("../../e2e/support/env");
  const { createFakeGitHub } = await import("../../test/fake-github/index");
  const { startFakeGitHubServer } = await import("../../test/fake-github/server");
  const { connectFakeGitHub } = await import("../../test/fake-github/client");

  const children: ChildProcess[] = [];
  let browsers: Browser[] = [];
  let fakeServer: { close: () => Promise<void> } | null = null;
  try {
    log(`Self-test: fake GitHub on ${fakeGitHubUrl}, the app on ${appUrl}`);
    const fake = createFakeGitHub();
    fake.addOAuthApp({
      name: "gh-notepad (devices self-test)",
      clientId: fakeGitHubEnv.GITHUB_CLIENT_ID,
      clientSecret: fakeGitHubEnv.GITHUB_CLIENT_SECRET,
      callbackUrl: fakeGitHubEnv.FAKE_GITHUB_CALLBACK_URL,
    });
    fakeServer = await startFakeGitHubServer({ port: Number(fakePort), fake });

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...appEnv,
      // The self-test's own members, on the allow list next to the e2e ones.
      ALLOWED_GITHUB_USERS: [appEnv.ALLOWED_GITHUB_USERS, ...emulated.map((device) => device.login)].join(","),
    };
    const next = join(root, "node_modules", ".bin", "next");
    if (options.build || !existsSync(join(root, ".next", "BUILD_ID"))) {
      log("  Building the app (next build)…");
      await exec(next, ["build"], env, root, log);
    } else log("  Reusing the existing build (--no-build).");
    log("  Starting the app…");
    const app = spawn(next, ["start", "--port", appPort], { cwd: root, env, stdio: "ignore", detached: true });
    children.push(app);
    await waitForUrl(appUrl, 120_000, app);

    const control = connectFakeGitHub(fakeGitHubUrl);
    for (const device of emulated) {
      await control.addUser({ login: device.login });
      const files: Record<string, string> = { "Groceries.md": "- Milk\n", "Garden/Plan.md": "Raised beds along the south fence.\n" };
      if (device.big) {
        const folders = ["", "Work", "Work/Clients/Northwind", "日記", "Archive/2024/Q1/Weekly"];
        for (let index = 0; index < 1000; index++) files[`${folders[index % folders.length] ? `${folders[index % folders.length]}/` : ""}Note ${index}.md`] = `Note ${index}\n`;
      }
      await control.addRepo({ owner: device.login, name: "my-notes", files });
    }

    const engines: { type: BrowserType; name: string }[] = [{ type: chromium, name: "Chromium" }];
    const results: CheckResult[] = [];
    const environment = [
      `transport: Playwright ${playwrightVersion(root)} with device emulation (self-test; no simulators)`,
      "clean-up: desktop Chromium (Playwright) signed in as each device, as the saved sign-in serves the simulators",
    ];
    const run: RunContext = { id: options.runId, dir: options.dir, appUrl };
    let webkitBrowser: Browser | null = null;
    try {
      webkitBrowser = await webkit.launch();
      await webkitBrowser.close();
      engines.push({ type: webkit, name: "WebKit" });
    } catch {
      log("  WebKit isn't installed here: Chromium only (the self-test never installs browsers).");
      environment.push("touch: taps and swipes through CDP touch events; presses held longer than a tap with the mouse (Chromium's emulated touch only applies :active on release)");
      environment.push("WebKit: not installed in this environment, so every device ran on Chromium with that device's emulation");
    }

    for (const engine of engines) {
      const browser = await engine.type.launch();
      browsers.push(browser);
      environment.push(`${engine.name} ${browser.version()}`);
      for (const device of emulated) {
        // WebKit can't emulate Android, and Chromium already covers it.
        if (engine.name === "WebKit" && device.profile.platform === "android") continue;
        if (options.only && !options.only.includes(device.profile.slug)) continue;
        const descriptor = devices[device.descriptor];
        const name = `${device.descriptor} (emulated in ${engine.name})`;
        log(`\n${name}`);
        const context = await browser.newContext({ ...descriptor, baseURL: appUrl, serviceWorkers: "allow" });
        const page = await context.newPage();
        const cdp = engine.name === "Chromium" ? await context.newCDPSession(page) : null;
        let current = device.insets.portrait;
        // The override doesn't survive a navigation: it is put back after each load.
        const setInsets = async (insets: Insets) => {
          current = insets;
          if (cdp) await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
        };
        await setInsets(device.insets.portrait);
        page.on("load", () => void setInsets(current).catch(() => undefined));

        await page.goto("/");
        await page.getByRole("link", { name: "Sign in with GitHub" }).click();
        await page.getByRole("button", { name: `Authorize as ${device.login}` }).click();
        await page.waitForURL("**/notes", { timeout: 30_000 });
        log(`  signed in as ${device.login} through the fake GitHub`);

        const { width, height } = descriptor.viewport;
        const transport = new PlaywrightTransport({
          label: name,
          page,
          context,
          holdWithMouse: true,
          afterLoad: () => setInsets(current),
          rotate: async (orientation) => {
            const landscape = orientation === "landscape";
            await page.setViewportSize(landscape ? { width: Math.max(width, height), height: Math.min(width, height) } : { width, height });
            await setInsets(landscape ? device.insets.landscape : device.insets.portrait);
          },
          setReducedMotion: async (on) => {
            await page.emulateMedia({ reducedMotion: on ? "reduce" : "no-preference" });
          },
        });
        const profile: DeviceProfile = { ...device.profile, slug: `${device.profile.slug}-${engine.name.toLowerCase()}`, name, manual: selfTestManual };
        // Measured only: a Playwright transport has no `useInput`, so nothing about it changes.
        const calibration = await calibrateInput(transport);
        log(`  input: ${calibration.summary}`);
        environment.push(`${profile.slug} input: ${calibration.summary}`);
        environment.push(`${profile.slug} input tried: ${calibration.lines.join(" | ")}`);
        // The swipe test, measured only too (no `disableSwipes`).
        const swipe = await calibrateSwipe(transport);
        log(`  swipes: ${swipe.summary}`);
        environment.push(`${profile.slug} swipes: ${swipe.summary}`);
        // Likewise measured only: no `useTyping`, so it keeps typing with Playwright's keyboard.
        const typing = await calibrateTyping(transport);
        log(`  typing: ${typing.summary}`);
        environment.push(`${profile.slug} typing: ${typing.summary}`);
        environment.push(`${profile.slug} typing tried: ${typing.lines.join(" | ")}`);
        // 5.99 runs as on the simulators: in desktop Chromium, signed in as this device is (standing in for the saved sign-in).
        const cleanup = async () => openCleanupBrowser(appUrl, await context.storageState(), "desktop Chromium with the device's sign-in (as the saved sign-in)");
        const checks = new DeviceChecks(transport, profile, run, log, options.checks, null, cleanup);
        results.push(...(await checks.runAll()));
        await transport.close();
        await context.close();
      }
    }
    return { results, environment, app: `${appUrl} (self-test: a production build of this checkout against the fake GitHub on ${fakeGitHubUrl})` };
  } finally {
    for (const browser of browsers) await browser.close().catch(() => undefined);
    browsers = [];
    for (const child of children) {
      if (child.pid && child.exitCode === null) {
        try {
          // The app was started in its own process group: stop it and its workers, by that PID.
          process.kill(-child.pid, "SIGTERM");
        } catch {
          child.kill("SIGTERM");
        }
      }
    }
    await fakeServer?.close().catch(() => undefined);
  }
}

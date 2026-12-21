/**
 * Chrome on an Android emulator, driven by Playwright's `_android` API: boots
 * an AVD (or uses a running emulator), launches Chrome with Playwright's
 * command line, and turns the screen and the system's animations through
 * `adb shell settings`, putting every setting back afterwards.
 *
 * Playwright launches Chrome by writing /data/local/tmp/chrome-command-line,
 * which Chrome reads only on a debuggable build (an AVD with a "Google APIs"
 * image) or with "Enable command line on non-rooted devices" on in
 * chrome://flags (a "Google Play" image): see `launchChrome`.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { _android, type AndroidDevice, type BrowserContext, type Page } from "playwright";
import { PlaywrightTransport } from "./playwright-transport";
import { sleep, type Point } from "./transport";

const run = promisify(execFile);

export interface AndroidTools {
  adb: string;
  emulator: string;
}

export function androidTools(): AndroidTools | null {
  const candidates = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Library", "Android", "sdk"), join(homedir(), "Android", "Sdk")];
  for (const sdk of candidates) {
    if (!sdk) continue;
    const adb = join(sdk, "platform-tools", "adb");
    const emulator = join(sdk, "emulator", "emulator");
    if (existsSync(adb) && existsSync(emulator)) return { adb, emulator };
  }
  return null;
}

/** The settings the run changes, with the values to put back. */
const SETTINGS: [namespace: "global" | "system" | "secure", key: string][] = [
  ["global", "window_animation_scale"],
  ["global", "transition_animation_scale"],
  ["global", "animator_duration_scale"],
  ["system", "accelerometer_rotation"],
  ["system", "user_rotation"],
  ["secure", "show_ime_with_hard_keyboard"],
  ["global", "stay_on_while_plugged_in"],
];

export class AndroidEmulator {
  private saved = new Map<string, string>();
  private device: AndroidDevice | null = null;
  context: BrowserContext | null = null;
  page: Page | null = null;
  name = "";

  private constructor(
    readonly tools: AndroidTools,
    readonly serial: string,
    readonly log: (line: string) => void,
  ) {}

  /** Finds a running emulator, or boots `avd` (or the first AVD) and waits for it. */
  static async start(tools: AndroidTools, avd: string | undefined, log: (line: string) => void): Promise<AndroidEmulator> {
    const running = await AndroidEmulator.runningSerial(tools);
    if (running) {
      log(`  using the running emulator ${running}`);
      return new AndroidEmulator(tools, running, log);
    }
    const { stdout } = await run(tools.emulator, ["-list-avds"]);
    const avds = stdout.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("INFO"));
    const chosen = avd ?? avds[0];
    if (!chosen || (avd && !avds.includes(avd))) throw new Error(`No AVD${avd ? ` named ${avd}` : ""}; create one in Android Studio's Device Manager (a Google APIs or Google Play image, which has Chrome). AVDs: ${avds.join(", ") || "none"}`);
    log(`  booting the AVD ${chosen}…`);
    // Left running afterwards, like a simulator: Chrome's sign-in lives in its data.
    spawn(tools.emulator, ["-avd", chosen], { detached: true, stdio: "ignore" }).unref();
    const until = Date.now() + 300_000;
    while (Date.now() < until) {
      const serial = await AndroidEmulator.runningSerial(tools);
      if (serial) {
        const booted = await run(tools.adb, ["-s", serial, "shell", "getprop", "sys.boot_completed"]).then(({ stdout: value }) => value.trim() === "1", () => false);
        if (booted) return new AndroidEmulator(tools, serial, log);
      }
      await sleep(2000);
    }
    throw new Error(`The AVD ${chosen} didn't finish booting within 5 minutes`);
  }

  private static async runningSerial(tools: AndroidTools) {
    const { stdout } = await run(tools.adb, ["devices"]);
    return /^(emulator-\d+)\s+device$/m.exec(stdout)?.[1] ?? null;
  }

  async shell(...args: string[]) {
    const { stdout } = await run(this.tools.adb, ["-s", this.serial, "shell", ...args], { maxBuffer: 20_000_000 });
    return stdout.trim();
  }

  async describe() {
    const [model, release, sdk, type] = await Promise.all([
      this.shell("getprop", "ro.product.model"),
      this.shell("getprop", "ro.build.version.release"),
      this.shell("getprop", "ro.build.version.sdk"),
      this.shell("getprop", "ro.build.type"),
    ]);
    const avd = await this.shell("getprop", "ro.boot.qemu.avd_name").catch(() => "");
    const chrome = /versionName=(\S+)/.exec(await this.shell("dumpsys", "package", "com.android.chrome").catch(() => ""))?.[1] ?? "not installed";
    this.name = `${avd || model} (Android ${release}, API ${sdk}), Chrome ${chrome}`;
    return { name: this.name, buildType: type, chrome };
  }

  async saveSettings() {
    for (const [namespace, key] of SETTINGS) this.saved.set(`${namespace}/${key}`, await this.shell("settings", "get", namespace, key));
    // Keeps the screen on for screenshots (Playwright's docs ask for it), and shows the software keyboard even with the Mac's keyboard attached.
    await this.shell("settings", "put", "global", "stay_on_while_plugged_in", "7");
    await this.shell("settings", "put", "secure", "show_ime_with_hard_keyboard", "1");
    await this.shell("input", "keyevent", "KEYCODE_WAKEUP");
  }

  async restoreSettings() {
    for (const [entry, value] of this.saved) {
      const [namespace, key] = entry.split("/");
      if (value === "null" || value === "") await this.shell("settings", "delete", namespace, key).catch(() => undefined);
      else await this.shell("settings", "put", namespace, key, value).catch(() => undefined);
    }
  }

  /**
   * Launches Chrome under Playwright. On a release ("user") build Chrome ignores
   * Playwright's command line until chrome://flags' "Enable command line on
   * non-rooted devices" is on: the run opens that flag and waits for it.
   */
  async launchChrome(buildType: string) {
    const devices = await _android.devices();
    this.device = devices.find((device) => device.serial() === this.serial) ?? null;
    if (!this.device) throw new Error(`Playwright doesn't see ${this.serial} (is adb's server running? try \`adb devices\`)`);
    const attempt = async () => {
      await this.device?.shell("am force-stop com.android.chrome");
      const context = await Promise.race([
        // No viewport override: the page gets the phone's own viewport, safe areas and keyboard.
        this.device!.launchBrowser({ viewport: null }),
        sleep(45_000).then(() => {
          throw new Error("timed out");
        }),
      ]);
      return context;
    };
    let context: BrowserContext | null = null;
    try {
      context = await attempt();
    } catch (error) {
      this.log(
        [
          `  Chrome didn't start under Playwright (${error instanceof Error ? error.message : String(error)}).`,
          buildType === "user" ? "  This AVD has a release image, where Chrome ignores Playwright's command line until you allow it, once:" : "  Allow Chrome to read Playwright's command line, once:",
          "    1. In the emulator's Chrome (opened for you now at chrome://flags), find \"Enable command line on non-rooted devices\".",
          "    2. Set it to Enabled and tap Relaunch.",
          "  Waiting for it (up to 10 minutes)…",
        ].join("\n"),
      );
      await this.shell("am", "start", "-a", "android.intent.action.VIEW", "-d", "chrome://flags/#enable-command-line-on-non-rooted-devices", "com.android.chrome").catch(() => undefined);
      const until = Date.now() + 600_000;
      while (!context && Date.now() < until) {
        await sleep(20_000);
        context = await attempt().catch(() => null);
      }
      if (!context) throw new Error("Chrome never started under Playwright: turn on chrome://flags#enable-command-line-on-non-rooted-devices in the emulator's Chrome");
    }
    this.context = context;
    this.page = context.pages()[0] ?? (await context.newPage());
    return { context, page: this.page };
  }

  /** Where CSS pixels land on the screen, per viewport size (it changes when the device turns). */
  private calibrations = new Map<string, { ox: number; oy: number; dpr: number }>();

  /**
   * Finds where the page sits on the screen: taps the screen's middle with the
   * device's own input and reads where the page saw it (the tap itself is swallowed).
   */
  private async calibrate(transport: PlaywrightTransport) {
    const viewport = (await transport.execute("return { w: innerWidth, h: innerHeight, dpr: devicePixelRatio };")) as { w: number; h: number; dpr: number };
    const key = `${viewport.w}x${viewport.h}`;
    const known = this.calibrations.get(key);
    if (known) return known;
    const size = /(\d+)x(\d+)\s*$/.exec(await this.shell("wm", "size"));
    const landscape = viewport.w > viewport.h;
    const [width, height] = size ? [Number(size[1]), Number(size[2])] : [1080, 2400];
    const [screenW, screenH] = landscape ? [Math.max(width, height), Math.min(width, height)] : [Math.min(width, height), Math.max(width, height)];
    await transport.execute(`window.__devicesCalibration = null;
var types = ["touchstart", "touchend", "pointerdown", "pointerup", "mousedown", "mouseup", "click", "contextmenu"];
var swallow = function (event) {
  var point = event.touches && event.touches[0] ? event.touches[0] : event;
  if (!window.__devicesCalibration && event.type === "touchstart") window.__devicesCalibration = { x: point.clientX, y: point.clientY };
  event.preventDefault();
  event.stopImmediatePropagation();
};
types.forEach(function (type) { window.addEventListener(type, swallow, { capture: true, passive: false }); });
setTimeout(function () { types.forEach(function (type) { window.removeEventListener(type, swallow, { capture: true }); }); }, 3000);
return true;`);
    const sx = Math.round(screenW / 2);
    const sy = Math.round(screenH / 2);
    await this.shell("input", "tap", String(sx), String(sy));
    let seen: { x: number; y: number } | null = null;
    for (let attempt = 0; attempt < 20 && !seen; attempt++) {
      await sleep(100);
      seen = (await transport.execute("return window.__devicesCalibration;")) as { x: number; y: number } | null;
    }
    if (!seen) throw new Error("couldn't find where the page sits on the screen (the calibration tap never reached it)");
    const calibration = { ox: sx - seen.x * viewport.dpr, oy: sy - seen.y * viewport.dpr, dpr: viewport.dpr };
    this.calibrations.set(key, calibration);
    await sleep(3100);
    return calibration;
  }

  private async nativeTap(transport: PlaywrightTransport, point: Point, holdMs: number) {
    const { ox, oy, dpr } = await this.calibrate(transport);
    const x = String(Math.round(ox + point.x * dpr));
    const y = String(Math.round(oy + point.y * dpr));
    if (holdMs <= 100) await this.shell("input", "tap", x, y);
    else await this.shell("input", "swipe", x, y, x, y, String(holdMs));
  }

  private async nativeSwipe(transport: PlaywrightTransport, points: Point[], durationMs: number) {
    const { ox, oy, dpr } = await this.calibrate(transport);
    const [from, to] = [points[0], points[points.length - 1]];
    const screen = (point: Point) => [String(Math.round(ox + point.x * dpr)), String(Math.round(oy + point.y * dpr))];
    await this.shell("input", "swipe", ...screen(from), ...screen(to), String(Math.max(1, Math.round(durationMs))));
  }

  async screenshot(path: string) {
    if (!this.device) return false;
    await this.device.screenshot({ path });
    return true;
  }

  async rotate(orientation: "portrait" | "landscape") {
    await this.shell("settings", "put", "system", "accelerometer_rotation", "0");
    await this.shell("settings", "put", "system", "user_rotation", orientation === "landscape" ? "1" : "0");
  }

  /** "Remove animations": all three animation scales at 0, which Chrome reports as prefers-reduced-motion. */
  async setAnimations(on: boolean) {
    for (const key of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) {
      const saved = this.saved.get(`global/${key}`);
      const restore = saved && saved !== "null" ? saved : "1";
      await this.shell("settings", "put", "global", key, on ? restore : "0");
    }
  }

  transport(appUrl: string) {
    if (!this.context || !this.page) throw new Error("Chrome isn't running");
    const transport: PlaywrightTransport = new PlaywrightTransport({
      label: this.name,
      page: this.page,
      context: this.context,
      screenshot: (path) => this.screenshot(path),
      nativeTouch: {
        tap: (point, holdMs) => this.nativeTap(transport, point, holdMs),
        swipe: (points, durationMs) => this.nativeSwipe(transport, points, durationMs),
      },
      rotate: (orientation) => this.rotate(orientation),
      setReducedMotion: async (on) => {
        await this.setAnimations(!on);
        await sleep(1000);
        await transport.reload().catch(() => undefined);
        const matches = await transport.execute(`return matchMedia("(prefers-reduced-motion: reduce)").matches;`).catch(() => null);
        if (matches === on) return;
        // Chrome reads the setting when it starts: start it again, on the same page.
        this.log("    restarting Chrome so it reads the animation setting…");
        const url = transport.page.url();
        const { context, page } = await this.launchChrome("userdebug");
        await transport.attach(page, context);
        await transport.goto(url.startsWith("http") ? url : new URL("/notes", appUrl).href);
      },
    });
    return transport;
  }

  async close() {
    await this.context?.close().catch(() => undefined);
    await this.device?.close().catch(() => undefined);
  }
}

/**
 * Safari on the iOS Simulator, driven through Apple's `safaridriver` (W3C
 * WebDriver) with the client in `webdriver.ts`. Simulators are booted with
 * `xcrun simctl`; screenshots come from `simctl io screenshot` (the whole
 * screen, notch and home indicator included).
 *
 * One-time setup (printed by the run when a session can't start):
 *   - `safaridriver --enable` on the Mac (asks for an administrator's password).
 *   - In each simulator: Settings → Safari → Advanced → Remote Automation on.
 *
 * What WebDriver can't do here, and what is done instead:
 *   - Rotation: no W3C endpoint; Simulator's Device → Rotate Left/Right is
 *     pressed with System Events (⌘← / ⌘→), which needs Accessibility access
 *     for the terminal. The checks confirm it in the page and fall back to MANUAL.
 *   - Reduced motion: written to the simulator's accessibility defaults, then
 *     Safari is restarted; the checks confirm it with matchMedia.
 *   - Offline: no way to cut only the simulator's network: MANUAL.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { interpolate } from "./playwright-transport";
import { sleep, type Point, type Transport } from "./transport";
import { keys, WebDriverError, WebDriverSession, type Action } from "./webdriver";

const run = promisify(execFile);

export interface Simulator {
  udid: string;
  name: string;
  os: string;
  state: string;
}

export async function simctlAvailable() {
  return run("xcrun", ["simctl", "help"]).then(
    () => true,
    () => false,
  );
}

export async function listSimulators(): Promise<Simulator[]> {
  const { stdout } = await run("xcrun", ["simctl", "list", "devices", "available", "-j"], { maxBuffer: 10_000_000 });
  const data = JSON.parse(stdout) as { devices: Record<string, { udid: string; name: string; state: string; isAvailable?: boolean }[]> };
  const result: Simulator[] = [];
  for (const [runtime, devices] of Object.entries(data.devices)) {
    const match = /SimRuntime\.iOS-(\d+)-(\d+)/.exec(runtime);
    if (!match) continue;
    for (const device of devices) result.push({ udid: device.udid, name: device.name, os: `${match[1]}.${match[2]}`, state: device.state });
  }
  return result;
}

const version = (os: string) => os.split(".").reduce((sum, part) => sum * 100 + Number(part), 0);

/**
 * The simulator to use: the one named, a booted one of the kind, or the newest
 * of the kind, preferring a large iPhone (Pro Max, Plus) for the landscape checks.
 */
export function chooseSimulator(all: Simulator[], kind: "iPhone" | "iPad", named?: string): Simulator | null {
  if (named) return all.find((device) => device.name === named || device.udid === named) ?? null;
  const ofKind = all.filter((device) => device.name.startsWith(kind));
  const booted = ofKind.find((device) => device.state === "Booted");
  if (booted) return booted;
  const newest = Math.max(...ofKind.map((device) => version(device.os)));
  const latest = ofKind.filter((device) => version(device.os) === newest);
  const preference = kind === "iPhone" ? [/Pro Max/, /Plus/, /Pro/, /./] : [/iPad Pro.*11/, /iPad Pro/, /iPad Air/, /./];
  for (const pattern of preference) {
    const found = latest.find((device) => pattern.test(device.name));
    if (found) return found;
  }
  return null;
}

/** Boots the simulator (if it isn't), shows Simulator.app, and waits for it to finish booting. Returns whether it booted it. */
export async function bootSimulator(simulator: Simulator, log: (line: string) => void) {
  const wasBooted = simulator.state === "Booted";
  if (!wasBooted) {
    log(`  booting ${simulator.name} (iOS ${simulator.os})…`);
    await run("xcrun", ["simctl", "boot", simulator.udid]).catch(() => undefined);
  }
  await run("open", ["-a", "Simulator", "--args", "-CurrentDeviceUDID", simulator.udid]).catch(() => undefined);
  await run("xcrun", ["simctl", "bootstatus", simulator.udid, "-b"], { timeout: 300_000 });
  return !wasBooted;
}

export async function shutdownSimulator(simulator: Simulator) {
  await run("xcrun", ["simctl", "shutdown", simulator.udid]).catch(() => undefined);
}

export class SafariDriver {
  private constructor(
    readonly url: string,
    private readonly child: ChildProcess,
  ) {}

  static async start(port: number): Promise<SafariDriver> {
    const child = spawn("/usr/bin/safaridriver", ["-p", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
    const output: string[] = [];
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    const url = `http://127.0.0.1:${port}`;
    const until = Date.now() + 15_000;
    while (Date.now() < until) {
      if (child.exitCode !== null) throw new Error(`safaridriver exited: ${output.join("").trim() || `code ${child.exitCode}`}`);
      const ready = await fetch(`${url}/status`).then(
        (response) => response.ok,
        () => false,
      );
      if (ready) return new SafariDriver(url, child);
      await sleep(300);
    }
    child.kill();
    throw new Error("safaridriver didn't start listening");
  }

  stop() {
    if (this.child.exitCode === null) this.child.kill("SIGTERM");
  }
}

export const iosSetupSteps = [
  "One-time setup for Safari automation on the iOS Simulator:",
  "  1. On the Mac, run `safaridriver --enable` once (it asks for your password).",
  "  2. In the simulator: Settings → Safari → Advanced → turn on Remote Automation (and Web Inspector).",
  "  3. Optional, for landscape: System Settings → Privacy & Security → Accessibility → allow your terminal,",
  "     so the run can press Simulator's Rotate (⌘← / ⌘→) itself.",
];

export interface SessionCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

/** A Safari session on one simulator, as a transport. */
export class SafariTransport implements Transport {
  readonly label: string;
  private session: WebDriverSession | null = null;
  private orientation: "portrait" | "landscape" = "portrait";
  private lastUrl = "about:blank";
  /** Cookies put in each new session (the saved sign-in), when the run uses them. */
  cookies: SessionCookie[] = [];

  constructor(
    private readonly driver: SafariDriver,
    readonly simulator: Simulator,
    private readonly log: (line: string) => void,
  ) {
    this.label = `${simulator.name} (iOS ${simulator.os}), Safari`;
  }

  /** Starts Safari under automation on this simulator. */
  async open() {
    const capabilities = {
      browserName: "Safari",
      platformName: "iOS",
      "safari:useSimulator": true,
      "safari:deviceUDID": this.simulator.udid,
    };
    try {
      this.session = await WebDriverSession.create(this.driver.url, capabilities);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      throw new Error(`Safari on ${this.simulator.name} wouldn't start under WebDriver (${text}).\n${iosSetupSteps.join("\n")}`);
    }
    await this.session.setTimeouts({ script: 60_000, pageLoad: 120_000 }).catch(() => undefined);
  }

  private get s(): WebDriverSession {
    if (!this.session) throw new Error("No Safari session");
    return this.session;
  }

  async execute(script: string): Promise<unknown> {
    const wrapper = `var done = arguments[arguments.length - 1];
Promise.resolve().then(function () { return (async function () { ${script} })(); }).then(
  function (value) { done({ ok: value === undefined ? null : value }); },
  function (error) { done({ error: String((error && error.stack) || error) }); });`;
    const result = (await this.s.executeAsync(wrapper)) as { ok?: unknown; error?: string } | null;
    if (result && typeof result.error === "string") throw new Error(`in the page: ${result.error.split("\n")[0]}`);
    return result?.ok ?? null;
  }

  async goto(url: string) {
    this.lastUrl = url;
    await this.s.navigate(url);
  }

  async reload() {
    await this.s.refresh();
  }

  /** Puts the saved sign-in's cookies in this session: the page must be on the app's origin first. */
  async addCookies(cookies: SessionCookie[]) {
    for (const cookie of cookies) {
      await this.s.addCookie({
        name: cookie.name,
        value: cookie.value,
        path: cookie.path,
        domain: cookie.domain,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        ...(cookie.expires > 0 ? { expiry: Math.floor(cookie.expires) } : {}),
      });
    }
  }

  private finger(actions: Action[]) {
    return this.s.performActions([{ type: "pointer", id: "finger", parameters: { pointerType: "touch" }, actions }]);
  }

  async tap(point: Point, holdMs = 50) {
    await this.finger([
      { type: "pointerMove", duration: 0, origin: "viewport", x: Math.round(point.x), y: Math.round(point.y) },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: holdMs },
      { type: "pointerUp", button: 0 },
    ]);
  }

  async swipe(points: Point[], durationMs: number) {
    const path = interpolate(points, Math.max(2, Math.min(30, Math.round(durationMs / 33))));
    const step = Math.max(1, Math.round(durationMs / (path.length - 1)));
    await this.finger([
      { type: "pointerMove", duration: 0, origin: "viewport", x: Math.round(path[0].x), y: Math.round(path[0].y) },
      { type: "pointerDown", button: 0 },
      ...path.slice(1).map((point) => ({ type: "pointerMove", duration: step, origin: "viewport", x: Math.round(point.x), y: Math.round(point.y) })),
      { type: "pointerUp", button: 0 },
    ]);
  }

  async type(text: string) {
    const element = await this.s.activeElement();
    await this.s.sendKeys(element, text.replace(/\n/g, keys.Enter));
  }

  async press(chord: string) {
    const parts = chord.split("+").map((part) => keys[part] ?? part);
    const actions: Action[] = [...parts.map((value) => ({ type: "keyDown", value })), ...[...parts].reverse().map((value) => ({ type: "keyUp", value }))];
    await this.s.performActions([{ type: "key", id: "keyboard", actions }]);
  }

  async screenshot(path: string) {
    try {
      await run("xcrun", ["simctl", "io", this.simulator.udid, "screenshot", path]);
      return true;
    } catch {
      writeFileSync(path, await this.s.screenshot());
      return true;
    }
  }

  async rotate(orientation: "portrait" | "landscape") {
    if (orientation === this.orientation) return;
    // ⌘→ turns right (to landscape), ⌘← back; only the frontmost Simulator window takes it.
    const keyCode = orientation === "landscape" ? 124 : 123;
    await run("osascript", [
      "-e",
      'tell application "Simulator" to activate',
      "-e",
      "delay 0.5",
      "-e",
      `tell application "System Events" to key code ${keyCode} using command down`,
    ]).catch((error: unknown) => this.log(`    couldn't press Simulator's Rotate (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`));
    this.orientation = orientation;
    await sleep(1500);
  }

  async setReducedMotion(on: boolean) {
    const value = on ? "true" : "false";
    await run("xcrun", ["simctl", "spawn", this.simulator.udid, "defaults", "write", "com.apple.Accessibility", "ReduceMotionEnabled", "-bool", value]).catch(
      (error: unknown) => this.log(`    couldn't write the simulator's Reduce Motion setting (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`),
    );
    // Safari reads it when it starts.
    await this.session?.delete().catch(() => undefined);
    this.session = null;
    await run("xcrun", ["simctl", "terminate", this.simulator.udid, "com.apple.mobilesafari"]).catch(() => undefined);
    await sleep(1500);
    await this.open();
    if (this.cookies.length > 0) {
      await this.goto(new URL("/invite-only", this.lastUrl).href);
      await this.addCookies(this.cookies);
    }
    await this.goto(this.lastUrl);
  }

  async close() {
    await this.session?.delete().catch((error: unknown) => {
      if (!(error instanceof WebDriverError)) throw error;
    });
    this.session = null;
  }
}

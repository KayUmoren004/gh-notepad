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
 *
 * Touch input. What WebKit's own source says (github.com/WebKit/WebKit, main,
 * read 2026-12-21; Apple's safaridriver itself is closed, so this is the engine
 * side it drives through the Automation protocol, Automation.json):
 *   - Source/WTF/wtf/PlatformEnableCocoa.h: ENABLE_WEBDRIVER_TOUCH_INTERACTIONS
 *     only on PLATFORM(IOS_FAMILY), ENABLE_WEBDRIVER_MOUSE_INTERACTIONS and
 *     _WHEEL_ only on PLATFORM(MAC).
 *   - Source/WebKit/UIProcess/Automation/WebAutomationSession.cpp
 *     (performInteractionSequence): "iOS does not support mouse input sources":
 *     mouse and pen sources are aliased to touch. performMouseInteraction, which
 *     the open-source WebDriver's Element Click uses (Source/WebDriver/Session.cpp
 *     elementClick → performMouseInteraction SingleClick), fails NotImplemented
 *     without mouse interactions, so whether Element Click works on iOS is up to
 *     Apple's closed safaridriver: the calibration finds out.
 *   - SimulatedInputDispatcher.cpp: a touch source's pointerMove/Down/Up become
 *     TouchInteraction MoveTo/TouchDown/LiftUp at "locationInViewport", plus the
 *     viewport origin; a move to where the source already is is dropped.
 *   - ios/WebAutomationSessionIOS.mm platformSimulateTouchInteraction:
 *     syncRootViewToScreen, then _WKTouchEventGenerator (IOHID digitizer events
 *     sent to the window) touchDown/liftUp/moveToPoint.
 *   - API/Cocoa/_WKTouchEventGenerator.mm _updateTouchPoints: a move while no
 *     finger is down sends HandEventTouched, i.e. it puts the finger down. So the
 *     W3C tap (pointerMove, pointerDown, pause, pointerUp) on a fresh source goes
 *     down twice before it lifts, which UIKit may take for a cancelled touch. The
 *     calibration therefore also tries "move, up" (the move puts the finger down,
 *     the up lifts it), and each action sequence uses a new pointer id, so no
 *     state carries over between taps (Release Actions only after a sequence that
 *     failed part-way: see `pointer`).
 * Swipes. The owner's run on iOS 26.5 (iPhone Air, iPad Pro 11-inch M5): a touch
 * drag sent as actions never answered, nor did Release Actions after one, and the
 * session stayed stuck until it was replaced. The calibration therefore sends one
 * short swipe on its overlay with a bounded wait (calibrate.ts `calibrateSwipe`):
 * if it hangs, the session is replaced once there and swipes are off for the
 * run, so the checks' swipe parts are MANUAL from the start.
 * The owner's first run (iPhone 17 Pro Max, iOS 26.5) fits that: after a tap on
 * "New note" or "Search" the row was drawn pressed (the `pressable` scale held)
 * and nothing else happened: down delivered where intended, release never.
 * The input calibration (calibrate.ts) tries, in order: touch actions (move,
 * down, up), touch actions (move, up), with a 1 px move before the up, with a
 * pause after the up, with the up left to Release Actions, mouse actions,
 * WebDriver Element Click on the control under the point, and a click from
 * script; it reports each tap's down, up, click and :active separately, keeps
 * the first that makes a click (with a coordinate mapping if the events land
 * elsewhere), and the first pointer method that goes down and comes up for
 * holds and swipes.
 *
 * Typing. What WebKit's source says (same tree, read 2026-12-21):
 *   - Source/WebDriver/Session.cpp elementSendKeys: focuses the element from
 *     script, then sends performKeyboardInteractions with InsertByKey "text" for
 *     each character (virtual keys such as Enter as "key").
 *   - Source/WebKit/UIProcess/Automation/WebAutomationSession.cpp
 *     performKeyboardInteractions: InsertByKey text → platformSimulateKeySequence;
 *     W3C key actions go SimulatedInputDispatcher.cpp → simulateKeyboardInteraction
 *     → platformSimulateKeyboardInteraction (KeyPress/KeyRelease).
 *   - ios/WebAutomationSessionIOS.mm: both build ::WebEvent key-downs and key-ups
 *     (keyCode 0, the characters given) and hand them to
 *     page.handleKeyboardEvent(… HandledByInputMethod::No). So Send Keys and key
 *     actions arrive the same way: as a hardware keyboard's key events, which
 *     the page sees as keydown/keyup (why ⌘K works).
 *   - Inserting the character is a separate step: WebProcess/WebPage/ios/
 *     WebPageIOS.mm handleEditingKeyboardEvent asks the UI process
 *     (InterpretKeyEvent), and UIProcess/ios/WKContentViewInteraction.mm
 *     _interpretKeyEvent inserts only through UIKit's keyboard
 *     ([UIKeyboardImpl addInputString:]) or, with BrowserEngineKit, the system
 *     input delegate (shouldDeferEventHandlingToSystemForTextInput); with no
 *     input delegate it returns NO and nothing is inserted. A field focused
 *     without an active text input session can therefore get keydown/keyup and
 *     no text, which fits the owner's run (iOS 26.5): the palette's search had
 *     focus "by tap" and read "" after Send Keys.
 * The typing calibration (calibrate.ts) tries, on a text input and on a
 * contenteditable: Element Send Keys, key actions (keyDown/keyUp per
 * grapheme), and `document.execCommand("insertText")` from script (it edits
 * as the editor would and fires input, so React's onChange and ProseMirror's
 * DOM observer take it as typing; no key events, and per the Input Events spec
 * no beforeinput; reported as synthetic), and uses the first that fills each kind. Enter and Tab go as key
 * actions if their keydown reaches the field, else as KeyboardEvents
 * dispatched from script on the focused element (React's root listener handles
 * those; the browser doesn't act on them, so Tab doesn't move focus).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { interpolate } from "./playwright-transport";
import { probeScript, type Spec } from "./probes";
import {
  identity,
  sleep,
  type InputChoice,
  type InputMethod,
  type KeyMethod,
  type Mapping,
  type Point,
  type Transport,
  type TypingChoice,
  type TypingInUse,
  type TypingMethod,
} from "./transport";
import { elementIdOf, keys, SessionLostError, WebDriverError, WebDriverSession, type Action } from "./webdriver";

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
    private readonly port: number,
    private child: ChildProcess,
  ) {}

  private static async spawnOn(port: number): Promise<ChildProcess> {
    const child = spawn("/usr/bin/safaridriver", ["-p", String(port)], { stdio: ["ignore", "pipe", "pipe"] });
    const output: string[] = [];
    child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
    const url = `http://127.0.0.1:${port}`;
    const until = Date.now() + 15_000;
    while (Date.now() < until) {
      if (child.exitCode !== null) throw new Error(`safaridriver exited: ${output.join("").trim() || `code ${child.exitCode}`}`);
      const ready = await fetch(`${url}/status`, { signal: AbortSignal.timeout(3000) }).then(
        (response) => response.ok,
        () => false,
      );
      if (ready) return child;
      await sleep(300);
    }
    child.kill();
    throw new Error("safaridriver didn't start listening");
  }

  static async start(port: number): Promise<SafariDriver> {
    return new SafariDriver(`http://127.0.0.1:${port}`, port, await SafariDriver.spawnOn(port));
  }

  /** Stops safaridriver and starts it again on the same port: the last resort when no new session will start. */
  async restart() {
    this.stop();
    const until = Date.now() + 5000;
    while (this.child.exitCode === null && this.child.signalCode === null && Date.now() < until) await sleep(100);
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
    this.child = await SafariDriver.spawnOn(this.port);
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

/** How a pointer tap or swipe is sent: the W3C sequence, or WebKit-on-iOS's "move puts the finger down". */
interface PointerInput {
  pointerType: "touch" | "mouse";
  /**
   * move-down-up: the W3C tap. move-up: the move puts the finger down (WebKit on iOS).
   * nudge: a 1 px move before the up. up-pause: a pause after the up. release: no
   * pointerUp; Release Actions lifts it (some drivers only dispatch the up there).
   */
  sequence: "move-down-up" | "move-up" | "nudge" | "up-pause" | "release";
  mapping: Mapping;
}

interface SafariInput {
  tap: "pointer" | "element-click" | "script-click";
  pointer: PointerInput | null;
}

const pointerMethods: Record<string, Omit<PointerInput, "mapping"> & { label: string }> = {
  touch: { label: "touch actions", pointerType: "touch", sequence: "move-down-up" },
  "touch-move-up": { label: "touch actions (move, up)", pointerType: "touch", sequence: "move-up" },
  "touch-nudge": { label: "touch actions (1 px move before up)", pointerType: "touch", sequence: "nudge" },
  "touch-up-pause": { label: "touch actions (pause after up)", pointerType: "touch", sequence: "up-pause" },
  "touch-release": { label: "touch actions (up through release actions)", pointerType: "touch", sequence: "release" },
  mouse: { label: "mouse actions", pointerType: "mouse", sequence: "move-down-up" },
};

/** How text is typed: in the order the typing calibration tries them (see the top of this file). */
const typingMethods: Record<string, { label: string; kind: "keyboard" | "script" }> = {
  "send-keys": { label: "send keys", kind: "keyboard" },
  "key-actions": { label: "key actions", kind: "keyboard" },
  "insert-text": { label: "script insertText", kind: "script" },
};

/** How Enter and Tab are pressed, in order. */
const keyMethods: Record<string, { label: string; kind: "keyboard" | "script" }> = {
  "key-actions": { label: "key actions", kind: "keyboard" },
  dispatch: { label: "dispatched KeyboardEvent", kind: "script" },
};

/** A Safari session on one simulator, as a transport. */
export class SafariTransport implements Transport {
  readonly label: string;
  private session: WebDriverSession | null = null;
  private orientation: "portrait" | "landscape" = "portrait";
  private lastUrl = "about:blank";
  /** Cookies put in each new session (the saved sign-in), when the run uses them. */
  cookies: SessionCookie[] = [];
  /** WebDriver sessions started on this simulator so far. */
  sessionsStarted = 0;
  /** Sessions started to apply Reduce Motion (Safari reads it when it starts). */
  restartsForReducedMotion = 0;
  /**
   * Why swipes are off: the swipe test in the calibration (calibrate.ts) found a
   * swipe never answers (on iOS 26.5 it holds the session until it is replaced) or
   * doesn't reach the page, or a swipe in a check never answered. Kept across sessions.
   */
  private swipeOff: string | null = null;
  /** Why Release Actions is never sent again: once it got no answer (it can hang after a touch drag). */
  private releaseOff: string | null = null;
  /** Signs a new session in, as the start of the run did (main.ts sets it); 5.13's restart uses it. */
  signIn: (() => Promise<unknown>) | null = null;
  /** The marker left in the first session's site data, and what each new session found of it (`siteDataReport`). */
  private siteMarker: { origin: string; value: string } | null = null;
  private readonly siteDataFound: string[] = [];

  constructor(
    private readonly driver: SafariDriver,
    readonly simulator: Simulator,
    private readonly log: (line: string) => void,
  ) {
    this.label = `${simulator.name} (iOS ${simulator.os}), Safari`;
    // On iOS 26.5 a drag inside the app (5.08, 5.10) hung safaridriver, and the Release Actions after it, in
    // every owner run so far, even when the swipe test on the calibration layer had worked: each cost a lost
    // session. So swipes are off on iOS unless DEVICES_IOS_SWIPES=1 asks for them; their checks are MANUAL.
    if (process.env.DEVICES_IOS_SWIPES !== "1") {
      this.swipeOff = "Safari's driver hangs on a drag inside the app on iOS 26.5 (set DEVICES_IOS_SWIPES=1 to try them anyway)";
    }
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
      this.sessionsStarted++;
      // Release Actions completes every tap here: a hang (after a drag, before swipes were turned off) mustn't outlive its session.
      this.releaseOff = null;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      throw new Error(`Safari on ${this.simulator.name} wouldn't start under WebDriver (${text}).\n${iosSetupSteps.join("\n")}`);
    }
    await this.session.setTimeouts({ script: 60_000, pageLoad: 120_000 }).catch(() => undefined);
  }

  private get s(): WebDriverSession {
    if (!this.session) throw new SessionLostError("no Safari session");
    return this.session;
  }

  /** Why the session is gone or stuck (a call found out), or null while it works. */
  get lost(): string | null {
    return this.session ? this.session.lost : "no Safari session";
  }

  /**
   * Ends this session (best effort, bounded), quits Safari on the simulator and
   * starts a new session, checked with a harmless question: up to three tries,
   * the last after restarting safaridriver. Signing in again is the caller's
   * (main.ts), as at the start. Throws if no session answers.
   */
  async restart() {
    const failures: string[] = [];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const old = this.session;
      this.session = null;
      await old?.delete().catch(() => undefined);
      await run("xcrun", ["simctl", "terminate", this.simulator.udid, "com.apple.mobilesafari"], { timeout: 20_000 }).catch(() => undefined);
      await sleep(1500);
      try {
        if (attempt === 3) await this.driver.restart();
        await this.open();
        if (await this.s.answers(15_000)) {
          await this.readSiteData();
          return;
        }
        failures.push("the new session didn't answer");
      } catch (error) {
        failures.push(error instanceof Error ? error.message.split("\n")[0] : String(error));
      }
    }
    throw new Error(`no new Safari session would start (${failures.join("; ")})`);
  }

  /**
   * Leaves a marker in the site data of the origin the page is on (the app's: localStorage
   * and IndexedDB), so a new session can say whether it starts with the old session's data or empty.
   */
  async markSiteData() {
    const value = `session ${this.sessionsStarted}`;
    const origin = (await this.execute(probeScript("markSiteData", [value]))) as string;
    this.siteMarker = { origin, value };
  }

  /** In a new session, on the app's origin before signing in: whether the marker is still there. */
  private async readSiteData() {
    if (!this.siteMarker) return;
    try {
      await this.goto(new URL("/invite-only", this.siteMarker.origin).href);
      const found = (await this.execute(probeScript("siteData", []))) as { localStorage: string | null; indexedDB: boolean | null; databases: string[] | null };
      const kept = [found.localStorage === this.siteMarker.value ? "localStorage" : null, found.indexedDB ? "IndexedDB" : null].filter(Boolean);
      const gone = [found.localStorage === this.siteMarker.value ? null : "localStorage", found.indexedDB === false ? "IndexedDB" : null].filter(Boolean);
      const verdict = kept.length === 0 ? "empty" : gone.length === 0 ? "kept" : "partly kept";
      const detail = [
        kept.length ? `${kept.join(" and ")} marker kept` : null,
        gone.length ? `${gone.join(" and ")} marker gone` : null,
        found.indexedDB === null ? "IndexedDB not listable" : null,
        found.databases ? `${found.databases.length} other IndexedDB database${found.databases.length === 1 ? "" : "s"}` : null,
      ].filter(Boolean);
      this.siteDataFound.push(`session ${this.sessionsStarted}: ${verdict} (${detail.join(", ")})`);
    } catch (error) {
      this.siteDataFound.push(`session ${this.sessionsStarted}: couldn't read (${error instanceof Error ? error.message.split("\n")[0] : String(error)})`);
    }
  }

  /** The header's line on site data in new sessions, or null when no new session was started. */
  siteDataReport(): string | null {
    if (!this.siteMarker || this.siteDataFound.length === 0) return null;
    const empty = this.siteDataFound.every((line) => /: empty \(/.test(line));
    const kept = this.siteDataFound.every((line) => /: kept \(/.test(line));
    const verdict = empty
      ? "new sessions start with empty site data (the app signs in again and syncs the notebook from GitHub)"
      : kept
        ? "new sessions keep the first session's site data"
        : "mixed";
    return `${verdict}; marker set in ${this.siteMarker.value}; ${this.siteDataFound.join("; ")}`;
  }

  /**
   * Runs `script` in the page. The page side is bounded too: a script still
   * waiting after 45 s answers with an error (before WebDriver's own 60 s script
   * timeout and the request's 90 s), so no in-page wait can hold the session.
   */
  async execute(script: string): Promise<unknown> {
    const wrapper = `var done = arguments[arguments.length - 1];
var finished = false;
var finish = function (result) { if (!finished) { finished = true; done(result); } };
setTimeout(function () { finish({ error: "the page script didn't finish within 45 s" }); }, 45000);
Promise.resolve().then(function () { return (async function () { ${script} })(); }).then(
  function (value) { finish({ ok: value === undefined ? null : value }); },
  function (error) { finish({ error: String((error && error.stack) || error) }); });`;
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

  /** Until the calibration says otherwise: W3C touch actions at CSS pixels. */
  private input: SafariInput = { tap: "pointer", pointer: { ...pointerMethods.touch, mapping: identity } };
  private pointerCount = 0;
  private readonly fallbacksLogged = new Set<string>();

  get gestures() {
    return this.input.pointer !== null;
  }

  /** False once swipes are off (see `swipeOff`): the checks hand swipes to a person from then on. */
  get swipes() {
    return this.gestures && this.swipeOff === null;
  }

  /** Why swipes are off, for the checks' MANUAL text. */
  get swipesOff() {
    return this.swipeOff;
  }

  disableSwipes(reason: string) {
    if (this.swipeOff) return;
    this.swipeOff = reason;
    this.log(`    swipes are off from now on: ${reason}`);
  }

  inputMethods(): InputMethod[] {
    return [
      ...Object.entries(pointerMethods).map(([id, method]) => ({
        id,
        label: method.label,
        kind: "pointer" as const,
        tap: (point: Point) => this.pointerTap(point, 50, { ...method, mapping: identity }),
      })),
      { id: "element-click", label: "element click", kind: "element-click", tap: (point) => this.elementClickAt(point, false) },
      { id: "script-click", label: "script click", kind: "script-click", tap: (point) => this.scriptClickAt(point) },
    ];
  }

  useInput(choice: InputChoice) {
    const pointer = choice.pointer && pointerMethods[choice.pointer.id] ? { ...pointerMethods[choice.pointer.id], mapping: choice.pointer.mapping } : null;
    // A pointer method chosen for taps is also the pointer (calibrate.ts).
    const tap = choice.tap in pointerMethods ? "pointer" : choice.tap === "element-click" ? "element-click" : "script-click";
    this.input = { tap, pointer };
  }

  /**
   * One pointer action sequence, on a fresh pointer id, so nothing carries over to
   * the next, always followed by Release Actions (W3C: lifts whatever is still
   * pressed). On iOS 26.5 the release is what completes a tap: without it the
   * finger's down arrives and its up and click never do (owner's run at ebb2d32:
   * every pointer method "down delivered; up and click missing", except "up
   * through release actions"), while with it plain touch taps arrive whole (runs
   * at 029b720 and f826ee7). After a touch drag Release Actions never answered and
   * took the session with it, so swipes are tested once and turned off (calibrate.ts),
   * the release is bounded short, and once it gets no answer it isn't sent again in
   * that session. A sequence with no answer took the session: nothing to release.
   */
  private async pointer(input: PointerInput, actions: Action[], timeoutMs?: number) {
    const id = `finger-${++this.pointerCount}`;
    const required = input.sequence === "release";
    let lostSession = false;
    try {
      await this.s.performActions([{ type: "pointer", id, parameters: { pointerType: input.pointerType }, actions }], timeoutMs);
    } catch (error) {
      lostSession = error instanceof SessionLostError;
      throw error;
    } finally {
      if (!lostSession) await this.release(required);
    }
  }

  /** Release Actions, bounded (webdriver.ts); `required`: its failure is the caller's (the up is sent by it). */
  private async release(required: boolean) {
    if (this.releaseOff) {
      if (required) throw new Error(`Release Actions is off in this session (${this.releaseOff})`);
      return;
    }
    if (this.lost) return;
    try {
      await this.s.releaseActions();
    } catch (error) {
      if (error instanceof SessionLostError && /request timeout/.test(error.reason)) {
        this.releaseOff = `${error.reason}, and Safari's session stopped answering`;
        this.log(`    Release Actions is off for the rest of this session: ${this.releaseOff}`);
      }
      if (required) throw error;
    }
  }

  private send(point: Point, mapping: Mapping) {
    return {
      x: Math.max(0, Math.round((point.x - mapping.offsetX) / mapping.scaleX)),
      y: Math.max(0, Math.round((point.y - mapping.offsetY) / mapping.scaleY)),
    };
  }

  private pointerTap(point: Point, holdMs: number, input: PointerInput) {
    const at = this.send(point, input.mapping);
    const move = { type: "pointerMove", duration: 0, origin: "viewport", ...at };
    const down: Action = { type: "pointerDown", button: 0 };
    const up: Action = { type: "pointerUp", button: 0 };
    const hold: Action = { type: "pause", duration: holdMs };
    const sequences: Record<PointerInput["sequence"], Action[]> = {
      "move-down-up": [move, down, hold, up],
      "move-up": [move, hold, up],
      nudge: [move, down, hold, { type: "pointerMove", duration: 16, origin: "viewport", x: at.x + 1, y: at.y }, up],
      "up-pause": [move, down, hold, up, { type: "pause", duration: 100 }],
      release: [move, down, hold],
    };
    return this.pointer(input, sequences[input.sequence]);
  }

  /** The web element reference a page script returns, as an id. */
  private async elementFrom(script: string): Promise<string | null> {
    return elementIdOf(await this.s.execute(script));
  }

  private logOnce(key: string, line: string) {
    if (this.fallbacksLogged.has(key)) return;
    this.fallbacksLogged.add(key);
    this.log(line);
  }

  /** WebDriver Element Click on the control under `point` (it clicks that control's centre); a click from script if the driver refuses. */
  private async elementClickAt(point: Point, fallBack = true) {
    const element = await this.elementFrom(probeScript("elementAt", [point.x, point.y]));
    if (!element) {
      // Off screen or on nothing: a finger there would do nothing either.
      this.log(`    nothing under (${Math.round(point.x)},${Math.round(point.y)}) to click`);
      return;
    }
    try {
      await this.s.click(element);
    } catch (error) {
      if (!fallBack || !(error instanceof WebDriverError)) throw error;
      this.logOnce(`click:${error.error}`, `    element click refused (${error.message.slice(0, 120)}): clicking from script instead`);
      await this.scriptClickAt(point);
    }
  }

  private async scriptClickAt(point: Point) {
    const clicked = await this.s.execute(probeScript("scriptClickAt", [point.x, point.y]));
    if (clicked === null) this.log(`    nothing under (${Math.round(point.x)},${Math.round(point.y)}) to click`);
  }

  async clickElement(spec: Spec) {
    const element = await this.elementFrom(probeScript("element", [spec]));
    if (!element) throw new Error("not on the page");
    await this.s.click(element);
  }

  async tap(point: Point, holdMs = 50) {
    const { tap, pointer } = this.input;
    if (pointer && (tap === "pointer" || holdMs > 200)) return this.pointerTap(point, holdMs, pointer);
    if (tap === "script-click") return this.scriptClickAt(point);
    return this.elementClickAt(point);
  }

  async swipe(points: Point[], durationMs: number, options: { timeoutMs?: number } = {}) {
    const input = this.input.pointer;
    if (!input) throw new Error("no pointer input reaches the page on this device (see the input calibration): it can't swipe");
    // Never sent once off: on iOS 26.5 a swipe that hangs holds the session until it is replaced.
    if (this.swipeOff) throw new Error(`swipes are off on this simulator (${this.swipeOff})`);
    const path = interpolate(points, Math.max(2, Math.min(30, Math.round(durationMs / 33)))).map((point) => this.send(point, input.mapping));
    const step = Math.max(1, Math.round(durationMs / (path.length - 1)));
    // A swipe takes `durationMs`; one with no answer 20 s after that never will (the session is stuck with it).
    const timeoutMs = options.timeoutMs ?? durationMs + 20_000;
    try {
      await this.swipeActions(input, path, step, timeoutMs);
    } catch (error) {
      if (error instanceof SessionLostError && /request timeout/.test(error.reason))
        this.disableSwipes(`a ${durationMs} ms swipe sent as ${pointerMethods.touch.label} got no answer within ${Math.round(timeoutMs / 1000)} s and Safari's session stopped answering until it was replaced`);
      else if (error instanceof SessionLostError && /DELETE \/actions/.test(error.reason))
        this.disableSwipes(`Release Actions after a ${durationMs} ms swipe got no answer and Safari's session stopped answering until it was replaced`);
      throw error;
    }
  }

  private swipeActions(input: PointerInput, path: Point[], step: number, timeoutMs: number) {
    return this.pointer(input, [
      { type: "pointerMove", duration: 0, origin: "viewport", ...path[0] },
      ...(input.sequence === "move-up" ? [] : [{ type: "pointerDown", button: 0 }]),
      ...path.slice(1).map((point) => ({ type: "pointerMove", duration: step, origin: "viewport", ...point })),
      ...(input.sequence === "release" ? [] : [{ type: "pointerUp", button: 0 }]),
      ...(input.sequence === "up-pause" ? [{ type: "pause", duration: 100 }] : []),
    ], timeoutMs);
  }

  /** Until the typing calibration says otherwise: Element Send Keys for text, key actions for Enter and Tab. */
  private typingChoice: { input: string; editable: string; keys: string } = { input: "send-keys", editable: "send-keys", keys: "key-actions" };

  typingMethods(): TypingMethod[] {
    return Object.entries(typingMethods).map(([id, method]) => ({ id, label: method.label, kind: method.kind, type: (text: string, field: Spec) => this.typeBy(id, text, field) }));
  }

  keyMethods(): KeyMethod[] {
    return Object.entries(keyMethods).map(([id, method]) => ({ id, label: method.label, kind: method.kind, press: (key: string) => this.pressBy(id, key) }));
  }

  useTyping(choice: TypingChoice) {
    // Where nothing worked, keep what was used before: the checks' own verification names it when the text doesn't land.
    this.typingChoice = {
      input: choice.input && choice.input in typingMethods ? choice.input : this.typingChoice.input,
      editable: choice.editable && choice.editable in typingMethods ? choice.editable : this.typingChoice.editable,
      keys: choice.keys && choice.keys in keyMethods ? choice.keys : this.typingChoice.keys,
    };
  }

  get typing(): TypingInUse {
    const label = (id: string, table: Record<string, { label: string; kind: string }>) => `${table[id].label}${table[id].kind === "script" ? " (synthetic)" : ""}`;
    return { input: label(this.typingChoice.input, typingMethods), editable: label(this.typingChoice.editable, typingMethods), keys: label(this.typingChoice.keys, keyMethods) };
  }

  private async typeBy(id: string, text: string, field?: Spec) {
    if (id === "send-keys") {
      // WebDriver focuses the element itself (Source/WebDriver/Session.cpp elementSendKeys).
      const element = (field ? await this.elementFrom(probeScript("element", [field])) : null) ?? (await this.s.activeElement());
      await this.s.sendKeys(element, text);
      return;
    }
    if (field && !(await this.execute(probeScript("isFocused", [field])))) await this.execute(probeScript("focus", [field]));
    if (id === "key-actions") {
      // One key per grapheme, down then up (W3C: a key action's value is a single grapheme).
      const graphemes = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((part) => part.segment);
      await this.s.performActions([{ type: "key", id: "keyboard", actions: graphemes.flatMap((value) => [{ type: "keyDown", value }, { type: "keyUp", value }]) }]);
      return;
    }
    if (!(await this.execute(probeScript("insertText", [text])))) throw new Error("execCommand(\"insertText\") didn't run (nothing focused, or the command was refused)");
  }

  private async pressBy(id: string, chord: string) {
    const parts = chord.split("+");
    if (id === "dispatch") {
      await this.execute(probeScript("dispatchKey", [parts[parts.length - 1], parts.slice(0, -1)]));
      return;
    }
    const values = parts.map((part) => keys[part] ?? part);
    const actions: Action[] = [...values.map((value) => ({ type: "keyDown", value })), ...[...values].reverse().map((value) => ({ type: "keyUp", value }))];
    await this.s.performActions([{ type: "key", id: "keyboard", actions }]);
  }

  /** Text by the method calibrated for the field's kind; each newline is Enter, as `press` sends it. */
  async type(text: string, field?: Spec) {
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index++) {
      // After an Enter, whatever has focus now (Enter in a note's title moves to its body).
      const target = index === 0 ? field : undefined;
      if (lines[index]) {
        const kind = (await this.execute(probeScript("fieldKind", [target ?? null]))) === "editable" ? "editable" : "input";
        await this.typeBy(this.typingChoice[kind], lines[index], target);
      }
      if (index < lines.length - 1) await this.press("Enter");
    }
  }

  /** Enter and Tab by the calibrated key method; other keys and chords (Escape, the arrows, ⌘K) as key actions. */
  async press(chord: string) {
    await this.pressBy(chord === "Enter" || chord === "Tab" ? this.typingChoice.keys : "key-actions", chord);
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
    const back = this.lastUrl;
    await this.restart();
    this.restartsForReducedMotion++;
    // Signed in as the start of the run did (a new session may start with empty site data, cookies included).
    if (this.signIn) await this.signIn();
    else if (this.cookies.length > 0) {
      await this.goto(new URL("/invite-only", back).href);
      await this.addCookies(this.cookies);
    }
    await this.goto(back);
  }

  async close() {
    await this.session?.delete().catch(() => undefined);
    this.session = null;
  }
}

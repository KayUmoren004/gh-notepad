/**
 * What the checks need from a browser on a device, whichever drives it:
 * Playwright (Android Chrome through `_android`, or the self-test's emulated
 * devices) or Safari's WebDriver on the iOS Simulator. Coordinates are CSS
 * pixels in the viewport. Optional methods are what a transport may lack; a
 * check that needs one reports MANUAL or SKIP instead.
 *
 * What input actually reaches the page is found out once per session by the
 * input calibration (calibrate.ts), from the ways a transport offers
 * (`inputMethods`), and handed back with `useInput`; typing likewise, from
 * `typingMethods` and `keyMethods`, handed back with `useTyping`.
 */
import { probeScript, type ProbeLibrary, type ProbeName, type Spec } from "./probes";
import { SessionLostError } from "./webdriver";

export interface Point {
  x: number;
  y: number;
}

/** Where a sent point lands in the page: page = sent × scale + offset (per axis). */
export interface Mapping {
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}

export const identity: Mapping = { scaleX: 1, scaleY: 1, offsetX: 0, offsetY: 0 };

/** The point to send so that the page sees `point`, under `mapping`. */
export function unmap(point: Point, mapping: Mapping): Point {
  return { x: (point.x - mapping.offsetX) / mapping.scaleX, y: (point.y - mapping.offsetY) / mapping.scaleY };
}

/** One way a transport can put a tap on the page, for the input calibration to try. */
export interface InputMethod {
  /** Handed back in `InputChoice`. */
  id: string;
  /** e.g. "touch actions", "element click": the calibration's report names it. */
  label: string;
  /** Pointer methods can also hold and drag (gestures); the others only click. */
  kind: "pointer" | "element-click" | "script-click";
  /** Taps `point` as sent, without any mapping. */
  tap(point: Point): Promise<void>;
}

/** What the calibration chose: the method for taps, and the pointer method (with its mapping) for holds and swipes, if any reached the page. */
export interface InputChoice {
  tap: string;
  pointer: { id: string; mapping: Mapping } | null;
}

/** The two kinds of field typing is calibrated on: a text input (or textarea) and a contenteditable (the note body). */
export type FieldKind = "input" | "editable";

/** One way a transport can put text in a field, for the typing calibration to try. */
export interface TypingMethod {
  id: string;
  /** e.g. "send keys", "key actions": the calibration's report names it. */
  label: string;
  /** Script methods put the text in from page script (no key events); the report marks them synthetic. */
  kind: "keyboard" | "script";
  /** Types `text` (no newlines) into `field`, which has focus. */
  type(text: string, field: Spec): Promise<void>;
}

/** One way a transport can press Enter or Tab, for the typing calibration to try. */
export interface KeyMethod {
  id: string;
  label: string;
  kind: "keyboard" | "script";
  /** Presses `key` ("Enter", "Tab") on what has focus. */
  press(key: string): Promise<void>;
}

/** What the typing calibration chose (method ids): per field kind, and for Enter and Tab; null where nothing worked. */
export interface TypingChoice {
  input: string | null;
  editable: string | null;
  keys: string | null;
}

/** How a transport types now, as labels for messages. */
export interface TypingInUse {
  input: string;
  editable: string;
  keys: string;
}

export interface Transport {
  /** e.g. "Android Chrome (Pixel 7 API 35)". */
  readonly label: string;
  /** Runs `script` (a function body that may `return` a value or a promise) in the page. */
  execute(script: string): Promise<unknown>;
  goto(url: string): Promise<void>;
  reload(): Promise<void>;
  /** A touch: down, hold `holdMs`, up, where a finger would. */
  tap(point: Point, holdMs?: number): Promise<void>;
  /**
   * A finger dragged through `points` over `durationMs`, then lifted. `timeoutMs`
   * bounds how long to wait for it to finish, where a transport can hang on one.
   */
  swipe(points: Point[], durationMs: number, options?: { timeoutMs?: number }): Promise<void>;
  /**
   * Types as the keyboard would (`\n` presses Enter): into whatever has focus, or
   * into `field` when given (focused first if it isn't).
   */
  type(text: string, field?: Spec): Promise<void>;
  /** A key, or a chord like "Meta+k", "Escape", "Enter", "Tab", from a hardware keyboard. */
  press(keys: string): Promise<void>;
  /** A screenshot of the whole device screen where the transport can (simulator chrome, notch), else the page. */
  screenshot(path: string): Promise<boolean>;
  /**
   * False when no pointer input reaches the page (only element clicks do): no held
   * presses, no swipes; the checks that need them report MANUAL. Absent means true.
   */
  readonly gestures?: boolean;
  /**
   * False when swipes are off although gestures reach the page (a swipe never
   * returned earlier and took the session with it); `swipesOff` says why. Absent
   * means as `gestures`.
   */
  readonly swipes?: boolean;
  readonly swipesOff?: string | null;
  /** Turns swipes off for the rest of the run (the swipe test found they don't work), with why. */
  disableSwipes?(reason: string): void;
  /** The ways this transport can tap, in the order the calibration tries them (absent: its own `tap`). */
  inputMethods?(): InputMethod[];
  /** Uses what the calibration found from now on. */
  useInput?(choice: InputChoice): void;
  /** The ways this transport can type, in the order the typing calibration tries them (absent: its own `type`). */
  typingMethods?(): TypingMethod[];
  /** The ways this transport can press Enter and Tab, in order (absent: its own `press`). */
  keyMethods?(): KeyMethod[];
  /** Uses what the typing calibration found from now on. */
  useTyping?(choice: TypingChoice): void;
  /** How it types now; absent means its own keyboard. */
  readonly typing?: TypingInUse;
  /** Clicks the element `spec` finds the way the automation itself does (WebDriver Element Click), where it has one. */
  clickElement?(spec: Spec): Promise<void>;
  setOffline?(offline: boolean): Promise<void>;
  /** Turns the device; resolves once the request is made (the checks confirm it in the page). */
  rotate?(orientation: "portrait" | "landscape"): Promise<void>;
  /** Sets the system's reduced motion (and restarts what must restart); the checks confirm it in the page. */
  setReducedMotion?(on: boolean): Promise<void>;
  close(): Promise<void>;
}

/**
 * Keeps a device's browser session working through a run (main.ts, for Safari):
 * the checks ask it whether the session was lost during a check, and for a new
 * one, signed in and calibrated as at the start. Transports without one (the
 * Playwright ones) run the checks as they are.
 */
export interface SessionKeeper {
  /** Why the session is gone or stuck, or null while it works. */
  lost(): string | null;
  /** Replaces the session; `after` names what lost it, for the log and the header. Throws if no working session could be made. */
  recover(after: string): Promise<void>;
}

export type ProbeResult<K extends ProbeName> = Awaited<ReturnType<ProbeLibrary[K]>>;

export function probe<K extends ProbeName>(transport: Transport, name: K, ...args: Parameters<ProbeLibrary[K]>): Promise<ProbeResult<K>> {
  return transport.execute(probeScript(name, args)) as Promise<ProbeResult<K>>;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A lost session ends a wait at once: nothing read from it again will answer. */
function unlessLost<T>(fallback: T) {
  return (error: unknown) => {
    if (error instanceof SessionLostError) throw error;
    return fallback;
  };
}

/** Polls `read` until `done` holds or `timeoutMs` passes; returns the last value read. */
export async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 10_000, intervalMs = 250): Promise<T> {
  const until = Date.now() + timeoutMs;
  let value = await read().catch(unlessLost(undefined as T));
  while (!done(value) && Date.now() < until) {
    await sleep(intervalMs);
    value = await read().catch(unlessLost(value));
  }
  return value;
}

/** Waits for an element, brings it on screen, and taps its centre. Throws if it never shows. */
export async function tapOn(transport: Transport, spec: Spec, options: { holdMs?: number; timeoutMs?: number } = {}) {
  const found = await waitFor(() => probe(transport, "locate", spec), (box) => !!box?.found, options.timeoutMs ?? 10_000);
  if (!found?.found) throw new Error(`Not on screen: ${describeSpec(spec)}`);
  const box = await probe(transport, "reveal", spec);
  await sleep(150);
  const { viewport } = await probe(transport, "state");
  const visible =
    box.cx >= viewport.vvOffsetLeft &&
    box.cx <= viewport.vvOffsetLeft + viewport.vvWidth &&
    box.cy >= viewport.vvOffsetTop &&
    box.cy <= viewport.vvOffsetTop + viewport.vvHeight;
  if (visible) {
    try {
      await transport.tap({ x: box.cx, y: box.cy }, options.holdMs);
      return box;
    } catch (error) {
      // Safari refuses a point it counts as off screen ("move target out of bounds"), e.g. under its own toolbar.
      if (!/out of bounds/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
  }
  await clickUnreachable(transport, spec);
  return box;
}

/**
 * Clicks a control a finger can't reach where it is drawn (outside the visible
 * area, which a fixed menu or sheet can't be scrolled out of): through the
 * automation's own element click where it has one, else from script.
 */
async function clickUnreachable(transport: Transport, spec: Spec) {
  if (transport.clickElement) {
    try {
      await transport.clickElement(spec);
      return;
    } catch {
      // Falls through to a click from script.
    }
  }
  if ((await probe(transport, "clickSpec", spec)) === null) throw new Error(`Couldn't click ${describeSpec(spec)}: not on the page`);
}

/**
 * After a tap meant to focus `spec`: if focus didn't follow (iOS may refuse focus to
 * a simulated tap), clicks the field through the automation, then focuses it from
 * script. Returns how the field got focus, or null if it didn't.
 */
export async function ensureFocus(transport: Transport, spec: Spec, waitMs = 1500): Promise<"tap" | "element click" | "script focus" | null> {
  const focused = () => probe(transport, "isFocused", spec);
  if (await waitFor(focused, (value) => value === true, waitMs, 150)) return "tap";
  if (!(await probe(transport, "locate", spec)).found) return null;
  if (transport.clickElement) {
    await transport.clickElement(spec).catch(() => undefined);
    if (await waitFor(focused, (value) => value === true, 1500, 150)) return "element click";
  }
  if (await probe(transport, "focus", spec)) return "script focus";
  return null;
}

/** How `t` types into a field of `kind`, or presses Enter and Tab, for messages. */
export function typingLabel(t: Transport, kind: FieldKind | "keys") {
  return t.typing?.[kind] ?? "keyboard";
}

const occurrences = (haystack: string, needle: string) => (needle ? haystack.split(needle).length - 1 : 0);

/**
 * Types `text` (no newlines) into `field` and checks it landed: the field's value
 * (an editor's text) holds it once more than before. Throws, naming the typing
 * method, if it didn't.
 */
export async function typeChecked(t: Transport, text: string, field: Spec, label = describeSpec(field)) {
  const want = text.replace(/\s+/g, " ").trim();
  const before = (await probe(t, "value", field)) ?? "";
  await t.type(text, field);
  const landed = (value: string | null) => value !== null && occurrences(value, want) > occurrences(before, want);
  const after = await waitFor(() => probe(t, "value", field), landed, 3000, 150);
  if (landed(after)) return;
  const kind = await probe(t, "fieldKind", field).catch(() => "input" as const);
  throw new Error(`Typing ${JSON.stringify(text)} into ${label} didn't land (it reads ${JSON.stringify(after)}; typed by ${typingLabel(t, kind)})`);
}

export async function waitForSpec(transport: Transport, spec: Spec, timeoutMs = 10_000) {
  const box = await waitFor(() => probe(transport, "locate", spec), (value) => !!value?.found, timeoutMs);
  return box?.found ? box : null;
}

export async function waitForGone(transport: Transport, spec: Spec, timeoutMs = 10_000) {
  const box = await waitFor(() => probe(transport, "locate", spec), (value) => !value?.found, timeoutMs);
  return !box?.found;
}

export function describeSpec(spec: Spec): string {
  const self = spec.selector ?? `${spec.role ?? "element"}${spec.name !== undefined ? ` "${spec.name}"` : ""}`;
  return spec.within ? `${self} in ${describeSpec(spec.within)}` : self;
}

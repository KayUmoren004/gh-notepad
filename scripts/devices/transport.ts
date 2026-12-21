/**
 * What the checks need from a browser on a device, whichever drives it:
 * Playwright (Android Chrome through `_android`, or the self-test's emulated
 * devices) or Safari's WebDriver on the iOS Simulator. Coordinates are CSS
 * pixels in the viewport. Optional methods are what a transport may lack; a
 * check that needs one reports MANUAL or SKIP instead.
 *
 * What input actually reaches the page is found out once per session by the
 * input calibration (calibrate.ts), from the ways a transport offers
 * (`inputMethods`), and handed back with `useInput`.
 */
import { probeScript, type ProbeLibrary, type ProbeName, type Spec } from "./probes";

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

export interface Transport {
  /** e.g. "Android Chrome (Pixel 7 API 35)". */
  readonly label: string;
  /** Runs `script` (a function body that may `return` a value or a promise) in the page. */
  execute(script: string): Promise<unknown>;
  goto(url: string): Promise<void>;
  reload(): Promise<void>;
  /** A touch: down, hold `holdMs`, up, where a finger would. */
  tap(point: Point, holdMs?: number): Promise<void>;
  /** A finger dragged through `points` over `durationMs`, then lifted. */
  swipe(points: Point[], durationMs: number): Promise<void>;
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
  /** The ways this transport can tap, in the order the calibration tries them (absent: its own `tap`). */
  inputMethods?(): InputMethod[];
  /** Uses what the calibration found from now on. */
  useInput?(choice: InputChoice): void;
  /** Clicks the element `spec` finds the way the automation itself does (WebDriver Element Click), where it has one. */
  clickElement?(spec: Spec): Promise<void>;
  setOffline?(offline: boolean): Promise<void>;
  /** Turns the device; resolves once the request is made (the checks confirm it in the page). */
  rotate?(orientation: "portrait" | "landscape"): Promise<void>;
  /** Sets the system's reduced motion (and restarts what must restart); the checks confirm it in the page. */
  setReducedMotion?(on: boolean): Promise<void>;
  close(): Promise<void>;
}

export type ProbeResult<K extends ProbeName> = Awaited<ReturnType<ProbeLibrary[K]>>;

export function probe<K extends ProbeName>(transport: Transport, name: K, ...args: Parameters<ProbeLibrary[K]>): Promise<ProbeResult<K>> {
  return transport.execute(probeScript(name, args)) as Promise<ProbeResult<K>>;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `read` until `done` holds or `timeoutMs` passes; returns the last value read. */
export async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 10_000, intervalMs = 250): Promise<T> {
  const until = Date.now() + timeoutMs;
  let value = await read().catch(() => undefined as T);
  while (!done(value) && Date.now() < until) {
    await sleep(intervalMs);
    value = await read().catch(() => value);
  }
  return value;
}

/** Waits for an element, brings it on screen, and taps its centre. Throws if it never shows. */
export async function tapOn(transport: Transport, spec: Spec, options: { holdMs?: number; timeoutMs?: number } = {}) {
  const found = await waitFor(() => probe(transport, "locate", spec), (box) => !!box?.found, options.timeoutMs ?? 10_000);
  if (!found?.found) throw new Error(`Not on screen: ${describeSpec(spec)}`);
  const box = await probe(transport, "reveal", spec);
  await sleep(150);
  await transport.tap({ x: box.cx, y: box.cy }, options.holdMs);
  return box;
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

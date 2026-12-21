/**
 * What the checks need from a browser on a device, whichever drives it:
 * Playwright (Android Chrome through `_android`, or the self-test's emulated
 * devices) or Safari's WebDriver on the iOS Simulator. Coordinates are CSS
 * pixels in the viewport. Optional methods are what a transport may lack; a
 * check that needs one reports MANUAL or SKIP instead.
 */
import { probeScript, type ProbeLibrary, type ProbeName, type Spec } from "./probes";

export interface Point {
  x: number;
  y: number;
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
  /** Types into whatever has focus, as the keyboard would (`\n` presses Enter). */
  type(text: string): Promise<void>;
  /** A key, or a chord like "Meta+k", "Escape", "Enter", "Tab", from a hardware keyboard. */
  press(keys: string): Promise<void>;
  /** A screenshot of the whole device screen where the transport can (simulator chrome, notch), else the page. */
  screenshot(path: string): Promise<boolean>;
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

/**
 * A transport over a Playwright page: Chrome on an Android emulator (through
 * `_android`) and the self-test's emulated devices. Touches go through the
 * Chrome DevTools Protocol's `Input.dispatchTouchEvent`, so the page sees
 * touchstart/touchend, pointer events of type touch and the click Chrome's
 * own gesture detection makes of them; without a CDP session (WebKit in the
 * self-test, should it be installed) they fall back to Playwright's tap and
 * mouse.
 */
import type { BrowserContext, CDPSession, Page } from "playwright";
import type { Spec } from "./probes";
import { probe, sleep, type Point, type Transport } from "./transport";

export interface PlaywrightTransportOptions {
  label: string;
  page: Page;
  context: BrowserContext;
  /** A whole-screen screenshot (the Android device); the page otherwise. */
  screenshot?: (path: string) => Promise<boolean>;
  rotate?: (orientation: "portrait" | "landscape") => Promise<void>;
  setReducedMotion?: (on: boolean) => Promise<void>;
  /** Whether the context can go offline (`context.setOffline`). */
  offline?: boolean;
  /**
   * The device's own touch input in place of CDP's (Android: `adb shell input`),
   * which Chrome treats exactly as a finger: :active while held, the software keyboard.
   */
  nativeTouch?: {
    tap: (point: Point, holdMs: number) => Promise<void>;
    swipe: (points: Point[], durationMs: number) => Promise<void>;
  };
  /**
   * Presses held longer than a tap go down with the mouse: Chromium's emulated touch
   * applies :active only once the tap ends, so a held press can't be measured with it
   * (the self-test; e2e/motion.spec.ts presses with the mouse for the same reason).
   */
  holdWithMouse?: boolean;
  /** Every tap and swipe with the mouse: a desktop page (the clean-up's Chromium, cleanup.ts). */
  mouse?: boolean;
  /** Runs after every load this transport makes (the self-test puts its emulated safe-area insets back: a navigation drops them). */
  afterLoad?: () => Promise<void>;
}

export class PlaywrightTransport implements Transport {
  readonly label: string;
  page: Page;
  context: BrowserContext;
  private cdp: CDPSession | null = null;
  rotate?: (orientation: "portrait" | "landscape") => Promise<void>;
  setReducedMotion?: (on: boolean) => Promise<void>;
  setOffline?: (offline: boolean) => Promise<void>;

  constructor(private readonly options: PlaywrightTransportOptions) {
    this.label = options.label;
    this.page = options.page;
    this.context = options.context;
    this.rotate = options.rotate;
    this.setReducedMotion = options.setReducedMotion;
    if (options.offline !== false) this.setOffline = (offline) => this.context.setOffline(offline);
  }

  /** Swaps in a new page (after the browser was restarted). */
  async attach(page: Page, context: BrowserContext) {
    this.page = page;
    this.context = context;
    this.cdp = null;
  }

  private async session(): Promise<CDPSession | null> {
    if (this.cdp) return this.cdp;
    try {
      this.cdp = await this.context.newCDPSession(this.page);
    } catch {
      this.cdp = null;
    }
    return this.cdp;
  }

  async execute(script: string): Promise<unknown> {
    return this.page.evaluate(`(async () => { ${script} })()`);
  }

  async goto(url: string) {
    await this.page.goto(url, { waitUntil: "load", timeout: 60_000 });
    await this.options.afterLoad?.();
  }

  async reload() {
    await this.page.reload({ waitUntil: "load", timeout: 60_000 });
    await this.options.afterLoad?.();
  }

  async tap(point: Point, holdMs = 50) {
    if (this.options.nativeTouch) return this.options.nativeTouch.tap(point, holdMs);
    if (this.options.mouse || (this.options.holdWithMouse && holdMs > 200)) {
      await this.page.mouse.move(point.x, point.y);
      await this.page.mouse.down();
      await sleep(holdMs);
      await this.page.mouse.up();
      return;
    }
    const cdp = await this.session();
    if (!cdp) {
      if (holdMs <= 100) await this.page.touchscreen.tap(point.x, point.y).catch(() => this.page.mouse.click(point.x, point.y));
      else {
        await this.page.mouse.move(point.x, point.y);
        await this.page.mouse.down();
        await sleep(holdMs);
        await this.page.mouse.up();
      }
      return;
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: point.x, y: point.y, id: 1 }] });
    await sleep(holdMs);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  async swipe(points: Point[], durationMs: number) {
    if (this.options.nativeTouch) return this.options.nativeTouch.swipe(points, durationMs);
    const path = interpolate(points, Math.max(2, Math.round(durationMs / 16)));
    const step = durationMs / (path.length - 1);
    const cdp = this.options.mouse ? null : await this.session();
    if (!cdp) {
      await this.page.mouse.move(path[0].x, path[0].y);
      await this.page.mouse.down();
      for (const point of path.slice(1)) {
        await sleep(step);
        await this.page.mouse.move(point.x, point.y);
      }
      await this.page.mouse.up();
      return;
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...path[0], id: 1 }] });
    const started = Date.now();
    for (let index = 1; index < path.length; index++) {
      const due = started + index * step;
      const wait = due - Date.now();
      if (wait > 0) await sleep(wait);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ ...path[index], id: 1 }] });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  async type(text: string, field?: Spec) {
    if (field && !(await probe(this, "isFocused", field))) await probe(this, "focus", field);
    const parts = text.split("\n");
    for (let index = 0; index < parts.length; index++) {
      if (parts[index]) await this.page.keyboard.type(parts[index], { delay: 20 });
      if (index < parts.length - 1) await this.page.keyboard.press("Enter");
    }
  }

  async press(keys: string) {
    await this.page.keyboard.press(keys);
  }

  async screenshot(path: string) {
    if (this.options.screenshot) return this.options.screenshot(path);
    await this.page.screenshot({ path });
    return true;
  }

  async close() {
    await this.cdp?.detach().catch(() => undefined);
  }
}

/** The points along a polyline, `count` of them, evenly spaced by distance. */
export function interpolate(points: Point[], count: number): Point[] {
  if (points.length < 2) return points;
  const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index].x, point.y - points[index].y));
  const total = lengths.reduce((sum, length) => sum + length, 0) || 1;
  const result: Point[] = [];
  for (let step = 0; step <= count; step++) {
    let distance = (total * step) / count;
    let segment = 0;
    while (segment < lengths.length - 1 && distance > lengths[segment]) distance -= lengths[segment++];
    const from = points[segment];
    const to = points[segment + 1];
    const fraction = lengths[segment] ? Math.min(1, distance / lengths[segment]) : 1;
    result.push({ x: Math.round((from.x + (to.x - from.x) * fraction) * 10) / 10, y: Math.round((from.y + (to.y - from.y) * fraction) * 10) / 10 });
  }
  return result;
}

/**
 * The input calibration: once per session, before any check, find out what input
 * actually reaches the page, use it, and say what it was.
 *
 * A transparent overlay over the whole viewport (probes.ts `armInputProbe`)
 * records every pointerdown/touchstart/mousedown/…/click with its type,
 * pointerType, clientX/clientY, isTrusted and user activation. Each of the
 * transport's input methods (`Transport.inputMethods`, in order; a transport
 * without them is tried with its own `tap`) taps two known points, 30%/30% and
 * 70%/70% of the viewport, and the overlay is read after each:
 *
 * Each tap is classified by its parts, separately: down (pointerdown or
 * touchstart), up (pointerup or touchend), click, and whether the overlay is
 * left :active, so the report says e.g. "down at CSS px; up and click missing;
 * left :active" (a press delivered but never released).
 *
 * - Down, up and click at the points sent: that method, at CSS pixels.
 * - Events elsewhere: the scale and offset are derived from the two points, and
 *   their inverse is applied to every tap and swipe from then on (checked with a
 *   third tap in the middle).
 * - Down and up but no click: the method still serves holds and swipes, and
 *   taps go to the next method that produces a click (WebDriver Element Click).
 *   Down without up serves neither: a held press or swipe would never end.
 * - No pointer method reaches the page: taps go through an element click (or,
 *   failing that, a click from script), and the transport reports
 *   `gestures: false`, so the checks that need a held press or a swipe report MANUAL.
 *
 * The overlay is removed afterwards. A transport without `useInput` (the
 * Playwright ones) is only measured: nothing about it changes.
 */
import { identity, probe, sleep, unmap, type InputChoice, type InputMethod, type Mapping, type Point, type Transport } from "./transport";

export interface Calibration {
  /** One line for the terminal and results.md, e.g. "touch actions at CSS px". */
  summary: string;
  /** What each method delivered. */
  lines: string[];
  /** Whether held presses and swipes reach the page. */
  gestures: boolean;
  choice: InputChoice | null;
}

type InputEvent = Awaited<ReturnType<typeof readEvents>>["events"][number];

const readEvents = (t: Transport) => probe(t, "readInputProbe");

/** A tap, taken apart. */
export interface TapParts {
  down: boolean;
  up: boolean;
  click: boolean;
  /** The overlay still matched :active when read (600 ms after the tap). */
  stuck: boolean;
}

export function partsOf(events: InputEvent[], stuck: boolean): TapParts {
  const has = (...types: string[]) => events.some((event) => types.includes(event.type));
  return { down: has("pointerdown", "touchstart", "mousedown"), up: has("pointerup", "touchend", "mouseup"), click: has("click"), stuck };
}

/** e.g. "down at CSS px; up and click missing; left :active". */
function describeParts(parts: TapParts) {
  const got = (["down", "up", "click"] as const).filter((part) => parts[part]);
  const missing = (["down", "up", "click"] as const).filter((part) => !parts[part]);
  const text = got.length === 0 ? "nothing arrived" : `${got.join(", ")} delivered${missing.length ? `; ${missing.join(" and ")} missing` : ""}`;
  return `${text}${parts.stuck ? "; left :active" : ""}`;
}

/** Where the finger landed, as the page saw it: the first event of a tap that has coordinates. */
function landing(events: InputEvent[]): Point | null {
  for (const type of ["touchstart", "pointerdown", "mousedown", "click"]) {
    const event = events.find((entry) => entry.type === type && Number.isFinite(entry.x) && Number.isFinite(entry.y));
    if (event) return { x: event.x, y: event.y };
  }
  return null;
}

/** The scale and offset that take `sent` to `seen`, per axis (two points). */
export function deriveMapping(sent: [Point, Point], seen: [Point, Point]): Mapping {
  const axis = (a: number, b: number, c: number, d: number) => {
    const scale = b !== a ? (d - c) / (b - a) : 1;
    return { scale, offset: c - scale * a };
  };
  const x = axis(sent[0].x, sent[1].x, seen[0].x, seen[1].x);
  const y = axis(sent[0].y, sent[1].y, seen[0].y, seen[1].y);
  return { scaleX: x.scale, scaleY: y.scale, offsetX: x.offset, offsetY: y.offset };
}

/** Within rounding of the identity: CSS pixels as sent. */
export function isIdentity(mapping: Mapping, tolerancePx = 2) {
  return Math.abs(mapping.scaleX - 1) < 0.02 && Math.abs(mapping.scaleY - 1) < 0.02 && Math.abs(mapping.offsetX) <= tolerancePx && Math.abs(mapping.offsetY) <= tolerancePx;
}

const num = (value: number) => String(Math.round(value * 100) / 100);
export const describeMapping = (mapping: Mapping) =>
  mapping.scaleX === mapping.scaleY
    ? `scale ${num(mapping.scaleX)}, offset ${num(mapping.offsetX)},${num(mapping.offsetY)}`
    : `scale ${num(mapping.scaleX)}×${num(mapping.scaleY)}, offset ${num(mapping.offsetX)},${num(mapping.offsetY)}`;

const at = (point: Point | null) => (point ? `(${Math.round(point.x)},${Math.round(point.y)})` : "(?)");

function describeTap(target: Point, events: InputEvent[], stuck: boolean, error: string | null) {
  if (error) return `${at(target)}: error ${error}`;
  if (events.length === 0) return `${at(target)}: nothing arrived${stuck ? "; left :active" : ""}`;
  const types = [...new Set(events.map((event) => (event.pointerType ? `${event.type}(${event.pointerType})` : event.type)))].join(" ");
  const trusted = events.every((event) => event.trusted) ? "trusted" : events.some((event) => event.trusted) ? "partly trusted" : "untrusted";
  const click = events.find((event) => event.type === "click");
  // navigator.userActivation.isActive at the click: transient, so an earlier trusted tap can still show here.
  const activation = click?.activation === null || click === undefined ? "" : click.activation ? ", userActivation active" : ", userActivation inactive";
  return `${at(target)}: ${describeParts(partsOf(events, stuck))} (${types}) at ${at(landing(events))}, ${trusted}${activation}`;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 160);

export async function calibrateInput(t: Transport): Promise<Calibration> {
  const lines: string[] = [];
  const area = await probe(t, "armInputProbe");
  try {
    const targets: [Point, Point] = [
      { x: Math.round(area.width * 0.3), y: Math.round(area.height * 0.3) },
      { x: Math.round(area.width * 0.7), y: Math.round(area.height * 0.7) },
    ];
    const methods: InputMethod[] = t.inputMethods?.() ?? [{ id: "tap", label: "touch actions", kind: "pointer", tap: (point) => t.tap(point) }];

    const tapOnce = async (method: InputMethod, point: Point) => {
      await readEvents(t).catch(() => null);
      const error = await method.tap(point).then(
        () => null,
        (reason: unknown) => message(reason),
      );
      await sleep(600);
      const read = await readEvents(t).catch(() => ({ events: [] as InputEvent[], active: false }));
      return { events: read.events, stuck: read.active, error };
    };

    const halfPressed: string[] = [];
    let pointer: { method: InputMethod; mapping: Mapping } | null = null;
    let tap: { method: InputMethod; mapping: Mapping } | null = null;
    for (const method of methods) {
      // Pointer methods come first, so a tap found means the search for gestures is over too.
      if (tap) break;
      const taps = [];
      for (const target of targets) taps.push({ target, ...(await tapOnce(method, target)) });
      lines.push(`${method.label}: ${taps.map((entry) => describeTap(entry.target, entry.events, entry.stuck, entry.error)).join(" | ")}`);
      const seen = taps.map((entry) => landing(entry.events));
      const parts = taps.map((entry) => partsOf(entry.events, entry.stuck));
      const clicked = parts.every((part) => part.click);
      const released = parts.every((part) => part.down && part.up && !part.stuck);
      if (method.kind === "pointer") {
        // A press that goes down and never comes up serves neither taps nor gestures.
        if (!seen[0] || !seen[1] || !released) {
          if (parts.some((part) => part.down && (!part.up || part.stuck))) halfPressed.push(method.label);
          continue;
        }
        let mapping = deriveMapping(targets, [seen[0], seen[1]]);
        if (isIdentity(mapping)) mapping = identity;
        else {
          // Check the inverse with a tap in the middle.
          const middle = { x: Math.round(area.width / 2), y: Math.round(area.height / 2) };
          const check = await tapOnce(method, unmap(middle, mapping));
          const landed = landing(check.events);
          const off = landed ? Math.hypot(landed.x - middle.x, landed.y - middle.y) : Infinity;
          lines.push(`${method.label}, mapped (${describeMapping(mapping)}): a tap meant for ${at(middle)} landed at ${at(landed)}${off <= 4 ? " (inverse verified)" : " (inverse NOT verified)"}`);
          if (off > 4) continue;
        }
        // A pointer method that also clicks serves both; one that doesn't still serves holds and swipes.
        if (clicked) tap = pointer = { method, mapping };
        else pointer ??= { method, mapping };
      } else if (clicked) tap ??= { method, mapping: identity };
    }

    const choice: InputChoice | null = tap ? { tap: tap.method.id, pointer: pointer ? { id: pointer.method.id, mapping: pointer.mapping } : null } : null;
    let summary: string;
    if (!tap) summary = pointer ? `${pointer.method.label} reach the page but never make a click; no method clicked` : "no input reached the page";
    else if (tap.method.kind === "pointer") summary = isIdentity(tap.mapping) ? `${tap.method.label} at CSS px` : `${tap.method.label}, mapped (${describeMapping(tap.mapping)})`;
    else if (pointer)
      summary = `${tap.method.label} for taps; ${pointer.method.label}${isIdentity(pointer.mapping) ? "" : ` mapped (${describeMapping(pointer.mapping)})`} for holds and swipes (they make no click)`;
    else summary = `${tap.method.label} only (no gestures)${tap.method.kind === "script-click" ? ": synthetic clicks, isTrusted false" : ""}`;
    if (halfPressed.length > 0) summary += ` (${halfPressed.join(", ")}: down delivered, release missing)`;
    if (choice) t.useInput?.(choice);
    return { summary, lines, gestures: pointer !== null, choice };
  } finally {
    const after = await probe(t, "removeInputProbe").catch(() => null);
    if (after && Math.abs(after.scale - 1) > 0.01) lines.push(`the page was left zoomed (visualViewport.scale ${after.scale})`);
  }
}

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
 *
 * The swipe test (`calibrateSwipe`) follows it: one short swipe (150 ms, a third of
 * the width) on the same overlay, recording moves too, with a bounded wait. A swipe
 * that gets no answer in time (Safari on iOS 26.5: the session is stuck until it is
 * replaced; the session keeper replaces it once, there), fails, or that the page
 * doesn't see as a drag (down, moves, up, no cancel, most of the way) turns swipes
 * off for the run (`Transport.disableSwipes`), so the checks hand their swipe parts
 * to a person from the start instead of losing sessions on them. A transport
 * without `disableSwipes` (the Playwright ones) is only measured.
 *
 * The typing calibration (`calibrateTyping`) follows it, on a panel over the top
 * of the page with a text input and a contenteditable (the note body is a
 * ProseMirror contenteditable). For each field kind, the transport's typing
 * methods (`Transport.typingMethods`, in order; without them, its own `type`)
 * each type a sample into the field, focused by a tap (or, failing that, the
 * automation's click or script), and the field is read: the method counts when
 * the field then holds exactly the sample and an input event fired (what React
 * and ProseMirror listen to). The first that counts is used for that kind, so a
 * method can serve inputs and not contenteditables, or the reverse. Then Enter
 * and Tab (`Transport.keyMethods`; without them, its own `press`) are pressed in
 * the input: the first method whose keydown reaches the field with that key is
 * used for both. Every attempt is reported, with the key, beforeinput and input
 * events it caused and whether they were trusted. A transport without
 * `useTyping` (the Playwright ones) is only measured.
 */
import {
  ensureFocus,
  identity,
  probe,
  sleep,
  unmap,
  type FieldKind,
  type InputChoice,
  type InputMethod,
  type KeyMethod,
  type Mapping,
  type Point,
  type Transport,
  type TypingChoice,
  type TypingMethod,
} from "./transport";
import type { Spec } from "./probes";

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

export interface SwipeCalibration {
  /** For the header, e.g. "on (a 150 ms swipe on the test layer: down, 6 moves over 137 px, up)" or "off (…)". */
  summary: string;
  on: boolean;
}

/** The swipe test: one short drag on the overlay, with a bounded wait (see the top of this file). */
export async function calibrateSwipe(t: Transport, durationMs = 150, timeoutMs = 10_000): Promise<SwipeCalibration> {
  if (t.gestures === false) return { summary: "off (no pointer input reaches the page: see the input calibration)", on: false };
  if (t.swipes === false) return { summary: `off (${t.swipesOff ?? "turned off earlier in the run"})`, on: false };
  const off = (reason: string): SwipeCalibration => {
    if (!t.disableSwipes) return { summary: `measured only: ${reason}`, on: false };
    t.disableSwipes(reason);
    return { summary: `off (${t.swipesOff ?? reason})`, on: false };
  };
  const area = await probe(t, "armInputProbe", true);
  try {
    const y = Math.round(area.height * 0.5);
    const from = { x: Math.round(area.width * 0.25), y };
    const to = { x: Math.round(area.width * 0.6), y };
    const error = await t.swipe([from, to], durationMs, { timeoutMs }).then(
      () => null,
      (reason: unknown) => reason,
    );
    // A swipe with no answer has turned swipes off in the transport already (ios.ts), with why.
    const stillOn = (transport: Transport) => transport.swipes !== false;
    if (!stillOn(t)) return { summary: `off (${t.swipesOff ?? "the swipe got no answer"})`, on: false };
    if (error) return off(`a ${durationMs} ms swipe on the test layer failed: ${message(error)}`);
    await sleep(400);
    const { events } = await readEvents(t);
    const has = (...types: string[]) => events.some((event) => types.includes(event.type));
    const touchMoves = events.filter((event) => event.type === "touchmove");
    const moves = (touchMoves.length ? touchMoves : events.filter((event) => event.type === "pointermove")).filter((event) => Number.isFinite(event.x));
    const xs = moves.map((event) => event.x);
    const travel = xs.length ? Math.round(Math.max(...xs) - Math.min(...xs)) : 0;
    const down = has("pointerdown", "touchstart", "mousedown");
    const up = has("pointerup", "touchend", "mouseup");
    const cancelled = has("pointercancel", "touchcancel");
    const text = `${down ? "down" : "no down"}, ${moves.length} move${moves.length === 1 ? "" : "s"} over ${travel} px, ${up ? "up" : "no up"}${cancelled ? ", cancelled" : ""}`;
    const works = down && up && !cancelled && moves.length >= 2 && travel >= (to.x - from.x) * 0.5;
    if (works) return { summary: `on (a ${durationMs} ms swipe on the test layer: ${text})`, on: true };
    return off(`a ${durationMs} ms swipe on the test layer answered, but the page saw ${text} (${to.x - from.x} px sent)`);
  } finally {
    await probe(t, "removeInputProbe").catch(() => null);
  }
}

export interface TypingCalibration {
  /** One line for the terminal and results.md, e.g. "key actions for text fields and contenteditables; Enter and Tab by key actions". */
  summary: string;
  /** What each method did, per field kind. */
  lines: string[];
  choice: TypingChoice;
}

/** What the calibration types: a capital (Shift), a lower-case letter and a digit. */
const sample = "Ab1";

const fields: Record<FieldKind, { spec: Spec; label: string; plural: string }> = {
  input: { spec: { selector: "#__devices-typing-input" }, label: "text input", plural: "text fields" },
  editable: { spec: { selector: "#__devices-typing-editable" }, label: "contenteditable", plural: "contenteditables" },
};

type TypingRead = Awaited<ReturnType<typeof readTyping>>;
const readTyping = (t: Transport, kind: FieldKind) => probe(t, "readTypingProbe", kind);

const trustOf = (events: { trusted: boolean }[]) => (events.every((event) => event.trusted) ? "trusted" : events.some((event) => event.trusted) ? "partly trusted" : "untrusted");

/** e.g. `reads "Ab1": keydown A,b,1, beforeinput insertText×3, input×3 (trusted)`. */
function describeTyping(read: TypingRead, error: string | null, focus: string | null) {
  const parts: string[] = [];
  const keydowns = read.events.filter((event) => event.type === "keydown");
  const inputs = read.events.filter((event) => event.type === "input");
  const beforeinputs = read.events.filter((event) => event.type === "beforeinput");
  parts.push(keydowns.length ? `keydown ${keydowns.map((event) => event.key).join(",")}` : "no keydown");
  const types = [...new Set(beforeinputs.map((event) => event.inputType))].join("/");
  parts.push(beforeinputs.length ? `beforeinput ${types}×${beforeinputs.length}` : "no beforeinput");
  parts.push(inputs.length ? `input×${inputs.length}` : "no input event");
  const trust = read.events.length ? ` (${trustOf(read.events)})` : "";
  const focused = focus === "tap" ? "" : focus ? `; focused by ${focus}` : "; never focused";
  return `${error ? `error ${error}; ` : ""}reads ${JSON.stringify(read.value)}: ${parts.join(", ")}${trust}${focused}`;
}

/** Focuses a calibration field the way the checks focus fields: a tap, then (as ensureFocus does) the automation's click or script. */
async function focusField(t: Transport, spec: Spec) {
  const box = await probe(t, "locate", spec);
  if (box.found) await t.tap({ x: box.cx, y: box.cy }).catch(() => undefined);
  return ensureFocus(t, spec, 800);
}

export async function calibrateTyping(t: Transport): Promise<TypingCalibration> {
  const lines: string[] = [];
  const methods: TypingMethod[] = t.typingMethods?.() ?? [{ id: "type", label: "keyboard", kind: "keyboard", type: (text, field) => t.type(text, field) }];
  const keyMethods: KeyMethod[] = t.keyMethods?.() ?? [{ id: "press", label: "keyboard", kind: "keyboard", press: (key) => t.press(key) }];
  const chosen: Record<FieldKind, TypingMethod | null> = { input: null, editable: null };
  let keys: KeyMethod | null = null;
  await probe(t, "armTypingProbe");
  try {
    for (const kind of ["input", "editable"] as const) {
      const { spec, label } = fields[kind];
      for (const method of methods) {
        await probe(t, "resetTypingProbe", kind);
        const focus = await focusField(t, spec);
        const error = await method.type(sample, spec).then(
          () => null,
          (reason: unknown) => message(reason),
        );
        await sleep(400);
        const read = await readTyping(t, kind);
        const worked = read.value === sample && read.events.some((event) => event.type === "input");
        lines.push(`${label}: ${method.label}${method.kind === "script" ? " (synthetic: from script, no key events)" : ""}: ${describeTyping(read, error, focus)}`);
        if (worked) {
          chosen[kind] = method;
          break;
        }
      }
    }

    // Enter and Tab, in the text input: the keydown has to reach the field with that key.
    for (const method of keyMethods) {
      const outcome: string[] = [];
      let reached = true;
      for (const key of ["Enter", "Tab"]) {
        await probe(t, "resetTypingProbe", "input");
        const focus = await focusField(t, fields.input.spec);
        const error = await method.press(key).then(
          () => null,
          (reason: unknown) => message(reason),
        );
        await sleep(300);
        const read = await readTyping(t, "input");
        const down = read.events.find((event) => event.type === "keydown" && event.key === key);
        if (!down) reached = false;
        outcome.push(
          `${key} ${error ? `error ${error}` : down ? `keydown reached the field (${down.trusted ? "trusted" : "untrusted"})` : `no keydown for it (${read.events.length ? read.events.map((event) => `${event.type} ${event.key ?? event.inputType}`).join(", ") : "nothing"})`}${focus === "tap" ? "" : focus ? `, focused by ${focus}` : ", never focused"}`,
        );
      }
      lines.push(`Enter and Tab: ${method.label}${method.kind === "script" ? " (synthetic: dispatched from script; the browser doesn't act on them)" : ""}: ${outcome.join("; ")}`);
      if (reached) {
        keys = method;
        break;
      }
    }
  } finally {
    await probe(t, "removeTypingProbe").catch(() => null);
  }

  const choice: TypingChoice = { input: chosen.input?.id ?? null, editable: chosen.editable?.id ?? null, keys: keys?.id ?? null };
  const name = (method: TypingMethod | KeyMethod | null) => (method ? `${method.label}${method.kind === "script" ? " (synthetic)" : ""}` : null);
  const input = name(chosen.input);
  const editable = name(chosen.editable);
  let text: string;
  if (input && input === editable) text = `${input} for ${fields.input.plural} and ${fields.editable.plural}`;
  else text = [input ? `${input} for ${fields.input.plural}` : `nothing typed into ${fields.input.plural}`, editable ? `${editable} for ${fields.editable.plural}` : `nothing typed into ${fields.editable.plural}`].join(", ");
  const summary = `${text}; ${keys ? `Enter and Tab by ${name(keys)}` : "Enter and Tab reached the field by no method"}`;
  t.useTyping?.(choice);
  return { summary, lines, choice };
}

/**
 * The input and typing calibrations for one session: what they found goes to
 * the terminal (`say`) and to `environment` (results.md's header). Stops after
 * the input calibration when `stop()` holds (the session was lost: the caller
 * starts a new one and calibrates that instead).
 */
export async function calibrateSession(transport: Transport, slug: string, environment: string[], say: (line: string) => void, stop: () => boolean = () => false) {
  try {
    const calibration = await calibrateInput(transport);
    say(`  input: ${calibration.summary}`);
    for (const line of calibration.lines) say(`    ${line}`);
    environment.push(`${slug} input: ${calibration.summary}`);
    environment.push(`${slug} input tried: ${calibration.lines.join(" | ")}`);
  } catch (error) {
    const text = error instanceof Error ? error.message.split("\n")[0] : String(error);
    say(`  input calibration failed (${text}); ${stop() ? "a new session follows" : "taps stay as they were"}`);
    environment.push(`${slug} input: calibration failed (${text}); taps stay as touch actions`);
  }
  if (stop()) return;
  try {
    const swipe = await calibrateSwipe(transport);
    say(`  swipes: ${swipe.summary}`);
    environment.push(`${slug} swipes: ${swipe.summary}`);
  } catch (error) {
    const text = error instanceof Error ? error.message.split("\n")[0] : String(error);
    say(`  swipe test failed (${text}); ${stop() ? "a new session follows" : "swipes stay as they were"}`);
    environment.push(`${slug} swipes: test failed (${text})${transport.swipes === false ? `; off (${transport.swipesOff})` : ""}`);
  }
  if (stop()) return;
  try {
    const typing = await calibrateTyping(transport);
    say(`  typing: ${typing.summary}`);
    for (const line of typing.lines) say(`    ${line}`);
    environment.push(`${slug} typing: ${typing.summary}`);
    environment.push(`${slug} typing tried: ${typing.lines.join(" | ")}`);
  } catch (error) {
    const text = error instanceof Error ? error.message.split("\n")[0] : String(error);
    say(`  typing calibration failed (${text}); ${stop() ? "a new session follows" : "typing stays as it was"}`);
    environment.push(`${slug} typing: calibration failed (${text}); typing stays as it was`);
  }
}

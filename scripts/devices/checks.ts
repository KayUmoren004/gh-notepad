/**
 * The phone checks of docs/release-checklist.md section 5, measured through a
 * transport and judged against the thresholds below (from AGENTS.md's Design
 * section, app/globals.css's tokens and the checklist). Each check records its
 * sub-steps with the measured values; anything a transport can't do becomes
 * MANUAL or SKIP with the reason.
 */
import { join } from "node:path";
import {
  App,
  bodyField,
  formatBar,
  historyPanel,
  moreButton,
  noteActions,
  notesNav,
  paletteField,
  recentRow,
  richTextToggle,
  rowActionsOf,
  sidebar,
  sourceToggle,
  titleField,
  toast,
  treeRowButton,
  treeRowOf,
} from "./app-flows";
import { removeRunNotes, type CleanupBrowser, type CleanupTarget } from "./cleanup";
import type { Spec, TapRecord } from "./probes";
import { Check, type CheckResult } from "./results";
import { ensureFocus, probe, sleep, tapOn, typeChecked, waitFor, waitForGone, waitForSpec, type SessionKeeper, type Transport } from "./transport";

/** The thresholds, in one place. */
export const thresholds = {
  /** iOS zooms into a field whose text is smaller than this. */
  minInputFontPx: 16,
  /** The zoom must stay at 1 after focusing a field. */
  maxScaleDrift: 0.01,
  /** Touchend (or pointerup) to click: well under the 300 ms double-tap wait. */
  maxTapDelayMs: 100,
  /** Pressed controls scale to `--press-scale` (0.97). */
  pressScale: 0.97,
  /** Under reduced motion a pressed control fades to at most this opacity instead. */
  maxReducedPressOpacity: 0.95,
  /** The formatting bar's bottom edge within this of the visual viewport's. */
  maxBarGapPx: 2,
  /** A software keyboard is up when the visual viewport is at least this much shorter than the layout viewport. */
  keyboardPx: 120,
  /** Home screen and editor colours under the status bar (app/globals.css: --sidebar, --background). */
  homeColor: "#1f1e1c",
  editorColor: "#191817",
  /** Older phone: frame times while scrolling 1,000 notes. */
  maxMedianFrameMs: 20,
  maxP95FrameMs: 50,
  maxSlowFrameShare: 0.05,
  minNotesForScrolling: 1000,
} as const;

export interface DeviceProfile {
  /** e.g. "iPhone 16 Pro (iOS 18.2), Safari". */
  name: string;
  /** For file names. */
  slug: string;
  platform: "ios" | "android";
  form: "phone" | "tablet";
  /** The landscape zoom check names a large iPhone and an iPad. */
  large: boolean;
  /** Notes about this device's transport that a check's MANUAL text uses. */
  manual: {
    landscape: string;
    reducedMotion: string;
    offline: string;
    install: string;
  };
}

export interface RunContext {
  id: string;
  dir: string;
  appUrl: string;
}

interface Data {
  noteTitle: string;
  longTitle: string;
  tag: string;
  shareLink: string | null;
  /** The notes made, by the route they opened at: clean-up finds them by that, whatever their title became. */
  created: { title: string; route: string }[];
}

const hex = (color: string) => {
  const [red, green, blue] = [1, 3, 5].map((start) => parseInt(color.slice(start, start + 2), 16));
  return `rgb(${red}, ${green}, ${blue})`;
};
const transparent = (value: string) => value === "transparent" || /^rgba\(\s*0,\s*0,\s*0,\s*0\s*\)$/.test(value);
const px = (value: string | null | undefined) => (value ? parseFloat(value) : NaN);
const scaleOf = (value: string | undefined) => (!value || value === "none" ? 1 : parseFloat(value.split(" ")[0]));
/** Why a check that needs a held press or a swipe hands it to a person (the transport's `gestures` is false). */
const noGestures = "only clicks reach the page on this device (see the input calibration in the header), so a finger can't be held or dragged";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 300);

function translateX(value: string) {
  if (!value || value === "none") return 0;
  return parseFloat(value.split(" ")[0]) || 0;
}

/** Touchend → click, or pointerup → click where no touch events came (a mouse-like transport). */
function tapDelay(record: TapRecord | null) {
  if (!record) return { ms: null as number | null, from: "none" };
  const click = record.events.find((event) => event.type === "click");
  if (!click) return { ms: null, from: "no click" };
  const before = record.events.filter((event) => event.at <= click.at);
  const touchEnd = [...before].reverse().find((event) => event.type === "touchend");
  if (touchEnd) return { ms: Math.round((click.at - touchEnd.at) * 10) / 10, from: "touchend" };
  const up = [...before].reverse().find((event) => event.type === "pointerup");
  if (up) return { ms: Math.round((click.at - up.at) * 10) / 10, from: `pointerup (${up.pointerType ?? "?"})` };
  return { ms: null, from: "no touchend or pointerup" };
}

/** The most-pressed sample while held: the smallest scale (and the lowest opacity). */
function pressedState(record: TapRecord | null) {
  const samples = record?.pressed ?? [];
  if (samples.length === 0) return { scale: NaN, opacity: NaN, text: "not sampled" };
  const scale = Math.min(...samples.map((sample) => scaleOf(sample.styles.scale)));
  const opacity = Math.min(...samples.map((sample) => px(sample.styles.opacity)));
  const text = samples.map((sample) => `${sample.afterMs} ms: scale ${sample.styles.scale}, opacity ${sample.styles.opacity}`).join("; ");
  return { scale, opacity, text };
}

export class DeviceChecks {
  readonly app: App;
  readonly results: CheckResult[] = [];
  private data: Data;
  private safeAreas: Check | null = null;

  constructor(
    readonly t: Transport,
    readonly device: DeviceProfile,
    readonly run: RunContext,
    readonly log: (line: string) => void,
    /** Only these checks (test data and clean-up always run). */
    readonly only: string[] | null = null,
    /** Replaces a lost browser session (Safari); without one, a lost session fails the checks after it. */
    readonly keeper: SessionKeeper | null = null,
    /**
     * Opens the browser 5.99 cleans up in (desktop Chromium with the saved sign-in,
     * cleanup.ts); without one, or if it won't open, the clean-up runs on the device.
     */
    readonly cleanupBrowser: (() => Promise<CleanupBrowser>) | null = null,
  ) {
    this.app = new App(t, run.appUrl);
    const prefix = `Devices ${run.id} ${device.slug}`;
    this.data = { noteTitle: `${prefix} note`, longTitle: `${prefix} long`, tag: `devices-${run.id}`, shareLink: null, created: [] };
  }

  /** Whether held presses and swipes reach the page (see calibrate.ts). */
  private get gestures() {
    return this.t.gestures !== false;
  }

  /** Whether swipes can be sent: gestures reach the page and no swipe has hung the session (ios.ts). */
  private get swipes() {
    return this.gestures && this.t.swipes !== false;
  }

  /** Why a swipe is handed to a person. */
  private get noSwipes() {
    return this.gestures ? `swipes are off on this device (${this.t.swipesOff ?? "a swipe never returned"})` : noGestures;
  }

  /** What this device will create and remove, for the confirmation. */
  static plan(run: RunContext, slug: string) {
    const prefix = `Devices ${run.id} ${slug}`;
    return [`note "${prefix} note" (tagged devices-${run.id}, with a share link)`, `note "${prefix} long"`];
  }

  private async shot(check: Check, name: string) {
    const path = join(this.run.dir, `${check.id}-${this.device.slug}-${name}.png`);
    if (await this.t.screenshot(path).catch(() => false)) check.screenshots.push(path);
  }

  /** Why the browser session was lost (it awaits a new one before the next check), or null. */
  private lostSession: string | null = null;

  /**
   * A working session for the next check: a new one if the last was lost. Returns
   * why there is none (`unavailable`), and whether a new session was started.
   */
  private async sessionReady(id: string): Promise<{ unavailable: string | null; renewed: boolean }> {
    if (!this.keeper || !this.lostSession) return { unavailable: null, renewed: false };
    try {
      await this.keeper.recover(`during ${this.lostSession}`);
      this.lostSession = null;
      return { unavailable: null, renewed: true };
    } catch (error) {
      return { unavailable: `no working Safari session for ${id}: ${message(error)}`, renewed: false };
    }
  }

  /**
   * After a new browser session (a recovery, or 5.13's restart for Reduce Motion):
   * a new session may start with empty site data, so the app has to sync the
   * notebook again before the test notes exist on the device. Waits, bounded, until
   * it has: the test note opens by its route and reads Synced (before the test data
   * exists: until the tree shows a row). Records how long it took; returns whether
   * the notebook was back.
   */
  private async awaitNotebook(check: Check, after: string, timeoutMs = 90_000) {
    const started = Date.now();
    const seconds = () => Math.round((Date.now() - started) / 1000);
    const testNote = this.data.created.find((note) => note.title === this.data.noteTitle);
    try {
      if (testNote) {
        await this.app.openNoteAt(testNote.route, timeoutMs);
        const synced = await this.app.waitSynced(Math.max(5000, timeoutMs - (Date.now() - started)));
        check.info(`${after}: ${synced ? `the test note opened and read Synced after ${seconds()} s` : `the test note opened but didn't read Synced within ${seconds()} s`}`);
        return synced;
      }
      await this.app.home();
      const row = await waitForSpec(this.t, treeRowButton, Math.max(5000, timeoutMs - (Date.now() - started)));
      check.info(`${after}: ${row ? `the notebook showed in the tree after ${seconds()} s` : `the tree showed no notes within ${seconds()} s`}`);
      return !!row;
    } catch (error) {
      if (this.keeper?.lost()) throw error;
      check.info(`${after}: the notebook wasn't back within ${seconds()} s (${message(error)})`);
      return false;
    }
  }

  /**
   * Runs one check, turning a harness error into a FAIL step with a screenshot.
   * With a session keeper: a check during which the session was lost (gone, or
   * stuck on a request) is run once more on a new session; lost again, it FAILs
   * with both reasons, and the next check gets a new session all the same.
   */
  private async check(id: string, title: string, body: (check: Check) => Promise<void>, options: { needsDevice?: boolean } = {}) {
    const needsDevice = options.needsDevice ?? true;
    let check = new Check(id, title, this.device.name);
    if (this.only && !this.only.includes(id) && id !== "5.00" && id !== "5.99") return check;
    this.log(`  ${id} ${title}`);
    let firstLoss: string | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      check = new Check(id, title, this.device.name);
      if (needsDevice) {
        const { unavailable, renewed } = await this.sessionReady(id);
        if (unavailable) {
          check.fail(unavailable);
          break;
        }
        if (firstLoss) check.info(`Safari's session was lost during the first attempt (${firstLoss}); this is the retry on a new session`);
        if (renewed) await this.awaitNotebook(check, "new session").catch(() => undefined);
      }
      let failure: unknown = null;
      try {
        await body(check);
      } catch (error) {
        failure = error;
      }
      const lost = needsDevice ? (this.keeper?.lost() ?? null) : null;
      if (lost) {
        this.lostSession = `${id} (${lost})`;
        if (attempt === 1) {
          firstLoss = lost;
          continue;
        }
        check.fail(`Safari's session was lost twice: ${firstLoss}, then ${lost}`);
        await this.shot(check, "error");
        break;
      }
      if (failure) {
        check.fail(`error: ${message(failure)}`);
        await this.shot(check, "error");
      }
      break;
    }
    const result = check.result();
    this.results.push(result);
    this.log(`    ${result.status}${result.reason ? `: ${result.reason}` : ""}`);
    for (const step of result.steps) if (step.ok === false) this.log(`      FAIL: ${step.text}`);
    return check;
  }

  async runAll() {
    const setup = await this.check("5.00", "Test data", (check) => this.setup(check));
    if (setup.failed) {
      this.log("  Test data couldn't be created; the checks that need it will fail.");
    }
    await this.check("5.01", "No zoom on focus", (check) => this.noZoom(check));
    await this.check("5.02", "No tap flash, no stuck hover", (check) => this.tapFlash(check));
    await this.check("5.03", "Press feedback", (check) => this.pressFeedback(check));
    await this.check("5.04", "Taps feel immediate", (check) => this.tapsImmediate(check));
    await this.check("5.05", "Long press", (check) => this.longPress(check));
    this.safeAreas = await this.check("5.06", "Safe areas", (check) => this.safeAreasCheck(check));
    await this.check("5.07", "Status bar colour", (check) => this.statusBar(check));
    await this.check("5.08", "Formatting bar on the keyboard", (check) => this.formatBarCheck(check));
    await this.check("5.09", "Edge swipe back", (check) => this.edgeSwipe(check));
    await this.check("5.10", "Rubber-banding", (check) => this.rubberBanding(check));
    await this.check("5.11", "Full-height shell", (check) => this.fullHeight(check));
    await this.check("5.12", "Landscape", (check) => this.landscape(check));
    await this.check("5.13", "Reduced motion", (check) => this.reducedMotion(check));
    await this.check("5.14", "Tablet with a hardware keyboard", (check) => this.hardwareKeyboard(check));
    await this.check("5.15", "Installed app offline", (check) => this.offline(check));
    await this.check("5.16", "Older phone", (check) => this.olderPhone(check));
    // Through desktop Chromium where there is one: the device's session needn't work for it.
    await this.check("5.99", "Clean up test data", (check) => this.cleanup(check), { needsDevice: !this.cleanupBrowser });
    return this.results;
  }

  // ------------------------------------------------------------------ data

  /** A note from the sidebar, kept for clean-up by its route as soon as it opens (even if typing into it then fails). */
  private async createNote(title: string, body: string) {
    try {
      await this.app.createNote(title, body);
    } finally {
      if (this.app.lastCreated) this.data.created.push({ title, route: this.app.lastCreated });
    }
  }

  /** The tag's chip on the open note. */
  private get chip(): Spec {
    return { role: "button", name: `Remove tag ${this.data.tag}`, within: { role: "group", name: "Tags" } };
  }

  /** What the open note's Tags group holds, for a message: "chips: Remove tag a, Remove tag b (hidden: …)". */
  private async chipsText() {
    const chips = await probe(this.t, "tagChips");
    if (!chips.group) return "no Tags group on the page";
    if (chips.chips.length === 0) return "the note shows no tags";
    return `chips: ${chips.chips.map((chip) => `${chip.name || "(unnamed)"}${chip.visible ? "" : ` (not visible: ${chip.why ?? "hidden"})`}`).join(", ")}`;
  }

  /**
   * Before a retry of the test data on a new session: takes down what the lost
   * attempt made (its share link, its notes), so the notes' titles stay unique.
   */
  private async discardLostAttempt(check: Check) {
    const testNote = this.data.created.find((note) => note.title === this.data.noteTitle);
    if (this.data.shareLink && testNote) {
      await this.app.openNoteAt(testNote.route);
      check.info(`the lost attempt's share link: ${(await this.app.stopSharing()) ? "stopped" : "couldn't be stopped (clean-up tries again)"}`);
      this.data.shareLink = null;
    }
    for (const note of this.data.created.splice(0)) {
      try {
        const removed = await this.app.removeNote(note.route);
        check.info(`removed "${note.title}" (${note.route}), made by the attempt that lost its session${removed.deleted ? "" : "; still in the Trash"}`);
      } catch (error) {
        this.data.created.push(note);
        check.info(`couldn't remove "${note.title}" (${note.route}) made by the lost attempt (${message(error)}); clean-up tries again`);
      }
    }
  }

  private async setup(check: Check) {
    const { noteTitle, longTitle, tag } = this.data;
    if (this.data.created.length > 0) await this.discardLostAttempt(check);
    await this.createNote(noteTitle, "Checked on a phone by scripts/devices.");
    check.ok(`created "${noteTitle}"`);
    await this.app.addTag(tag);
    check.ok(`tagged it ${tag}`);
    await this.createNote(longTitle, "");
    const lines = Array.from({ length: 80 }, (_, index) => `Line ${index + 1} of a long note, long enough to scroll past the keyboard.`);
    await probe(this.t, "pasteText", bodyField, lines.join("\n"));
    const text = await probe(this.t, "value", bodyField);
    check.expect(!!text?.includes("Line 80"), `created "${longTitle}" with 80 lines (${text?.length ?? 0} characters)`);
    const synced = await this.app.waitSynced();
    check.expect(synced, synced ? "synced" : "didn't reach Synced within 45 s");
    await this.app.openNote(noteTitle);
    // The tag went on just before the next note was made (a navigation): the app keeps such an edit.
    const kept = !!(await waitForSpec(this.t, this.chip, 3000));
    if (!check.expect(kept, `the tag was still on "${noteTitle}" after making the next note straight after tagging it (${kept ? "chip showing" : await this.chipsText()})`)) {
      // Put it back, with time to settle, so the checks that measure the chip can.
      await this.app.addTag(tag);
      await sleep(2000);
      check.info(`tagged it ${tag} again for the checks that follow`);
    }
    await this.app.waitSynced();
    this.data.shareLink = await this.app.createShareLink();
    check.ok(`share link created (${new URL(this.data.shareLink).pathname.replace(/[A-Za-z0-9_-]{8,}$/, "…")})`);
  }

  /**
   * The test data's removal (cleanup.ts): through desktop Chromium with the saved
   * sign-in where there is one, else on the device. The notes are found by the
   * routes they opened at, so an owner's note with the same title is never touched.
   */
  private async cleanup(check: Check) {
    const { noteTitle, created, shareLink } = this.data;
    const notes = created.map((note) => ({ ...note, shareLink: note.title === noteTitle ? shareLink : null }));
    let browser: CleanupBrowser | null = null;
    if (this.cleanupBrowser) {
      if (notes.length === 0) {
        check.info("no test notes were made: nothing to remove");
        return;
      }
      // The device's edits go first: one still on its way after the deletions could bring a note back.
      if (!this.keeper?.lost()) {
        const pending = await this.deviceSynced();
        if (pending) check.info(pending);
      }
      try {
        browser = await this.cleanupBrowser();
        check.info(`clean-up in ${browser.label}`);
      } catch (error) {
        check.info(`desktop Chromium didn't open for the clean-up (${message(error)}): cleaning up on the device`);
        if (this.keeper?.lost()) {
          const { unavailable } = await this.sessionReady("5.99");
          if (unavailable) {
            check.fail(`${unavailable}; delete by hand: ${notes.map((note) => `"${note.title}"`).join(", ")}`);
            return;
          }
        }
      }
    } else check.info("clean-up on the device: no saved sign-in for desktop Chromium (npm run devices:login)");
    try {
      const target: CleanupTarget = browser ?? {
        label: this.device.name,
        app: this.app,
        publicStatus: async (link) =>
          (await this.t
            .execute(`return fetch(${JSON.stringify(link)}, { credentials: "omit", cache: "no-store" }).then((r) => r.status);`)
            .catch(() => null)) as number | null,
      };
      // The Undo toast is measured against the device's insets (5.06): only on the device's own clean-up.
      await removeRunNotes(target, notes, check, browser ? {} : { toastFor: noteTitle, onToast: () => this.measureToast() });
      // The deletions sync in the background; give them a moment before the browser closes.
      await sleep(5000);
    } finally {
      await browser?.close().catch(() => undefined);
    }
  }

  /** Before the clean-up elsewhere: waits (bounded) until the test notes read Synced on the device. Returns a line when they didn't, or null. */
  private async deviceSynced() {
    for (const note of this.data.created) {
      try {
        await this.app.openNoteAt(note.route);
        if (!(await this.app.waitSynced(30_000))) return `"${note.title}" didn't read Synced on the device within 30 s before the clean-up`;
      } catch (error) {
        return `couldn't check "${note.title}" is synced on the device before the clean-up (${message(error)})`;
      }
    }
    return null;
  }

  /** Waits until an element stops moving (a sheet or toast finishing its entrance). */
  private async settled(spec: Spec, timeoutMs = 2500) {
    let last = "";
    let same = 0;
    const until = Date.now() + timeoutMs;
    while (Date.now() < until && same < 2) {
      const box = await probe(this.t, "locate", spec);
      const key = `${box.x},${box.y},${box.width},${box.height}`;
      same = box.found && key === last ? same + 1 : 0;
      last = key;
      await sleep(150);
    }
  }

  /** The Undo toast against the insets, added to 5.06's result while it shows. */
  private async measureToast() {
    const result = this.results.find((entry) => entry.id === "5.06");
    await this.settled(toast);
    const clear = await probe(this.t, "intoInsets", toast, ["top", "bottom", "sides"]);
    const step = {
      ok: clear.found ? clear.offenders.length === 0 : null,
      text: clear.found
        ? `Undo toast: ${clear.offenders.length === 0 ? "clear of the insets" : `into the insets: ${clear.offenders.join("; ")}`} (box ${clear.box.x},${clear.box.y} ${clear.box.width}×${clear.box.height})`
        : "Undo toast: not found to measure",
    };
    if (result) {
      result.steps.push(step);
      if (step.ok === false) result.status = "FAIL";
      const path = join(this.run.dir, `5.06-${this.device.slug}-undo-toast.png`);
      if (await this.t.screenshot(path).catch(() => false)) result.screenshots.push(path);
    }
  }

  // ------------------------------------------------------------------ 5.01

  /** Taps a field for real, waits, and judges its font size and the zoom. */
  private async zoomOn(check: Check, label: string, spec: Spec) {
    const box = await waitForSpec(this.t, spec, 8000);
    if (!box) {
      check.fail(`${label}: not found`);
      return;
    }
    await tapOn(this.t, spec);
    await sleep(700);
    const how = await ensureFocus(this.t, spec, 0);
    if (how !== "tap") await sleep(700);
    if (how !== "tap") check.info(`${label}: the tap didn't focus it; ${how ? `focused by ${how}, so the zoom reading below follows that, not a finger` : "nothing focused it"}`);
    const focused = await probe(this.t, "focused");
    const style = await probe(this.t, "styles", spec, ["font-size"]);
    const fontSize = px(style?.["font-size"] ?? focused.fontSize);
    const scale = focused.viewport.scale;
    check.expect(
      fontSize >= thresholds.minInputFontPx && Math.abs(scale - 1) <= thresholds.maxScaleDrift,
      `${label}: font-size ${fontSize}px (≥ ${thresholds.minInputFontPx}), visualViewport.scale ${scale} after the tap (focus: ${focused.element ?? "none"})`,
    );
  }

  private async noZoom(check: Check, landscape = false) {
    const suffix = landscape ? " (landscape)" : "";
    await this.app.home();
    await this.app.openPalette();
    await this.zoomOn(check, `palette search${suffix}`, paletteField);
    await this.app.closePalette();

    await tapOn(this.t, { role: "button", name: "New folder", within: sidebar });
    const dialog: Spec = { role: "dialog", name: "New folder" };
    if (await waitForSpec(this.t, dialog)) {
      await this.zoomOn(check, `dialog input (New folder's name)${suffix}`, { role: "textbox", within: dialog });
      await tapOn(this.t, { role: "button", name: "Cancel", within: dialog });
      await waitForGone(this.t, dialog);
    } else check.fail("New folder dialog didn't open");

    if (await this.app.findRow(this.data.noteTitle)) {
      await tapOn(this.t, rowActionsOf(this.data.noteTitle));
      await tapOn(this.t, { role: "menuitem", name: "Rename" });
      await this.zoomOn(check, `tree rename field${suffix}`, { role: "textbox", name: "Note title" });
      await this.t.press("Escape");
      await waitForGone(this.t, { role: "textbox", name: "Note title" }, 3000);
    } else check.fail(`tree rename field: the row "${this.data.noteTitle}" never rendered`);

    await this.app.openNote(this.data.noteTitle);
    await this.zoomOn(check, `note title${suffix}`, titleField);
    if (landscape) return;
    await this.zoomOn(check, "tag field", { role: "combobox", name: "Add tag" });
    await this.zoomOn(check, "rich-text body", bodyField);
    const link = await probe(this.t, "locate", { role: "button", name: "Link", within: formatBar });
    if (link.found) {
      await this.t.tap({ x: link.cx, y: link.cy });
      await this.zoomOn(check, "link field", { role: "textbox", name: "Link address" });
      await this.t.press("Escape");
      await sleep(300);
    } else check.fail("link field: the formatting bar's Link button wasn't on screen after tapping the body");
    await this.app.openNote(this.data.noteTitle);
    await tapOn(this.t, sourceToggle);
    await this.zoomOn(check, "source mode", { selector: '.cm-content[aria-label="Note text"]' });
    await tapOn(this.t, richTextToggle);
    await this.shot(check, "note");
  }

  // ------------------------------------------------------------------ 5.02

  private async tapFlash(check: Check) {
    await this.app.openNote(this.data.noteTitle);
    await this.app.home();
    const targets: [string, Spec][] = [
      ["tree row", treeRowButton],
      ["Recent row", recentRow],
    ];
    for (const [label, spec] of targets) {
      const style = await probe(this.t, "styles", spec, ["-webkit-tap-highlight-color"]);
      if (!style) check.fail(`${label}: not found`);
      else check.expect(transparent(style["-webkit-tap-highlight-color"]), `${label}: -webkit-tap-highlight-color ${style["-webkit-tap-highlight-color"]}`);
    }
    await this.app.openNote(this.data.noteTitle);
    // The chip renders with the note, in its Tags group (on a tablet too): waited for, not read once.
    await waitForSpec(this.t, this.chip, 5000);
    for (const [label, spec] of [
      ["toolbar button (More)", moreButton],
      ["chip (tag)", this.chip],
    ] as [string, Spec][]) {
      const style = await probe(this.t, "styles", spec, ["-webkit-tap-highlight-color"]);
      if (!style) check.fail(`${label}: not found${spec === this.chip ? ` ("Remove tag ${this.data.tag}" in the note's Tags group; ${await this.chipsText()})` : ""}`);
      else check.expect(transparent(style["-webkit-tap-highlight-color"]), `${label}: -webkit-tap-highlight-color ${style["-webkit-tap-highlight-color"]}`);
    }

    const state = await this.app.state();
    check.expect(!state.hoverFine, `(hover: hover) and (pointer: fine) matches: ${state.hoverFine} (hover styles are gated behind it)`);
    const ungated = await probe(this.t, "ungatedHoverRules");
    check.expect(ungated.length === 0, `:hover rules outside the gate: ${ungated.length}${ungated.length ? ` (${ungated.slice(0, 5).join(", ")})` : ""}`);

    // Tapped, then closed: the button looks as it did before.
    await this.stuckHover(check, "toolbar button (More)", moreButton, { role: "menu" });
    await this.stuckHover(check, "History button", { role: "button", name: "History", within: noteActions }, historyPanel);
    await this.app.home();
    if (await this.app.findRow(this.data.noteTitle)) await this.stuckHover(check, `tree row "…"`, rowActionsOf(this.data.noteTitle), { role: "menu" });
    else check.fail(`tree row "…": the row "${this.data.noteTitle}" never rendered`);
  }

  private async stuckHover(check: Check, label: string, spec: Spec, opens: Spec) {
    const properties = ["background-color", "color", "opacity"];
    const before = await probe(this.t, "styles", spec, properties);
    if (!before) {
      check.fail(`${label}: not found`);
      return;
    }
    await tapOn(this.t, spec);
    await waitForSpec(this.t, opens, 3000);
    await this.app.dismiss(opens);
    await sleep(600);
    const after = await probe(this.t, "styles", spec, properties);
    const same = !!after && properties.every((property) => before[property] === after[property]);
    check.expect(
      same,
      `${label}: after a tap and close, background ${after?.["background-color"]}, colour ${after?.color} (before: ${before["background-color"]}, ${before.color})`,
    );
  }

  // ------------------------------------------------------------------ 5.03

  private async pressed(spec: Spec, holdMs = 600) {
    await probe(this.t, "armTap", spec, ["scale", "opacity", "transform"], [100, 200, 350, Math.max(400, holdMs - 100)], 50);
    await probe(this.t, "swallowNextClick", spec);
    await tapOn(this.t, spec, { holdMs });
    await sleep(300);
    return probe(this.t, "tapRecord");
  }

  private async pressFeedback(check: Check) {
    await this.app.openNote(this.data.noteTitle);
    const transition = await probe(this.t, "styles", richTextToggle, ["transition-property", "transition-duration", "-webkit-touch-callout"]);
    check.info(`pressable "Rich text" button: transition ${transition?.["transition-property"]} over ${transition?.["transition-duration"]}`);
    if (!this.gestures) {
      check.manual(`${noGestures}: in a note, press and hold "Rich text": it shrinks a little (scale ${thresholds.pressScale}) while held and comes back on release.`);
      return;
    }
    const record = await this.pressed(richTextToggle);
    const held = pressedState(record);
    check.expect(
      Math.abs(held.scale - thresholds.pressScale) < 0.005 && held.opacity === 1,
      `held 600 ms: smallest scale ${held.scale} (expected ${thresholds.pressScale}), opacity ${held.opacity} (${held.text})`,
    );
    check.info(`released: scale ${record?.after?.scale ?? "?"}; events ${record?.events.map((event) => event.type).join(" → ") ?? "none"}`);
    check.info("the fade under reduced motion is measured in 5.13");
  }

  // ------------------------------------------------------------------ 5.04

  private async tapsImmediate(check: Check) {
    await this.app.openNote(this.data.noteTitle);
    for (const [label, spec] of [["toolbar button (Rich text)", richTextToggle]] as [string, Spec][]) {
      const action = await probe(this.t, "styles", spec, ["touch-action"]);
      check.expect(action?.["touch-action"] === "manipulation", `${label}: touch-action ${action?.["touch-action"]}`);
      if (!this.gestures) continue;
      await probe(this.t, "armTap", spec, [], [], 0);
      await tapOn(this.t, spec, { holdMs: 40 });
      await sleep(500);
      const delay = tapDelay(await probe(this.t, "tapRecord"));
      check.expect(delay.ms !== null && delay.ms < thresholds.maxTapDelayMs, `${label}: ${delay.from} → click ${delay.ms ?? "?"} ms (< ${thresholds.maxTapDelayMs})`);
    }
    await this.app.home();
    const row = await this.app.findRow(this.data.noteTitle);
    if (!row) {
      check.fail(`tree row: "${this.data.noteTitle}" never rendered`);
      return;
    }
    const spec = treeRowOf(this.data.noteTitle);
    const action = await probe(this.t, "styles", spec, ["touch-action"]);
    check.expect(action?.["touch-action"] === "manipulation", `tree row: touch-action ${action?.["touch-action"]}`);
    await probe(this.t, "armTap", spec, [], [], 0);
    await tapOn(this.t, spec, { holdMs: 40 });
    await sleep(800);
    const delay = tapDelay(await probe(this.t, "tapRecord"));
    if (this.gestures)
      check.expect(delay.ms !== null && delay.ms < thresholds.maxTapDelayMs, `tree row: ${delay.from} → click ${delay.ms ?? "?"} ms (< ${thresholds.maxTapDelayMs})`);
    const path = await this.app.path();
    check.expect(path.startsWith("/notes/"), `the tap opened the note (${path})`);
    if (!this.gestures)
      check.manual(`${noGestures}, and a click alone has no touchend to time it from: tap a toolbar button and a tree row: each responds at once, with no 300 ms wait.`);
  }

  // ------------------------------------------------------------------ 5.05

  private async longPress(check: Check) {
    const callout = await probe(this.t, "supports", "-webkit-touch-callout", "none");
    check.info(`-webkit-touch-callout supported by this engine: ${callout}${callout ? "" : " (only iOS Safari has it; judged on iOS)"}`);
    const judgeStyles = (label: string, style: Record<string, string> | null, wantSelectNone: boolean) => {
      if (!style) {
        check.fail(`${label}: not found`);
        return;
      }
      const userSelect = style["user-select"] || style["-webkit-user-select"];
      if (wantSelectNone) check.expect(userSelect === "none", `${label}: user-select ${userSelect}`);
      if (callout) check.expect(style["-webkit-touch-callout"] === "none", `${label}: -webkit-touch-callout ${style["-webkit-touch-callout"]}`);
    };
    const properties = ["user-select", "-webkit-user-select", "-webkit-touch-callout"];

    await this.app.openNote(this.data.noteTitle);
    judgeStyles("button (Rich text)", await probe(this.t, "styles", richTextToggle, properties), true);
    judgeStyles("button (More)", await probe(this.t, "styles", moreButton, properties), true);
    if (this.gestures) {
      const record = await this.pressed(richTextToggle, 900);
      check.expect((record?.selection ?? "") === "", `held 900 ms on "Rich text": selected text ${JSON.stringify(record?.selection ?? "")}`);
      check.info(`context menu event during the long press: ${record?.contextMenu ?? "?"}`);
    } else check.manual(`${noGestures}: long-press "Rich text" in a note and a row in the notes list: no text gets selected and no callout menu opens.`);

    await this.app.home();
    judgeStyles("Recent row", await probe(this.t, "styles", recentRow, properties), true);
    judgeStyles("tree row", await probe(this.t, "styles", treeRowButton, properties), true);
    const landing = await probe(this.t, "landingLink", "Sign in with GitHub", properties);
    judgeStyles(`"Sign in with GitHub" link (landing page, read without its scripts)`, landing, true);
    await this.t.goto(this.app.url("/invite-only?login=devices-check"));
    const back: Spec = { role: "link", name: "Back to the start" };
    if (await waitForSpec(this.t, back)) judgeStyles(`"Back to the start" link`, await probe(this.t, "styles", back, properties), true);
    else check.fail(`"Back to the start" link: not found on /invite-only`);
  }

  // ------------------------------------------------------------------ 5.06

  private async clear(check: Check, label: string, spec: Spec | null, edges: ("top" | "bottom" | "sides")[]) {
    const result = await probe(this.t, "intoInsets", spec, edges);
    if (!result.found) {
      check.fail(`${label}: not found`);
      return;
    }
    check.expect(
      result.offenders.length === 0,
      `${label}: ${result.offenders.length === 0 ? `${result.checked} controls clear of the insets` : `into the insets: ${result.offenders.slice(0, 6).join("; ")}`} (${edges.join("/")})`,
    );
  }

  private async safeAreasCheck(check: Check, landscape = false) {
    const suffix = landscape ? " (landscape)" : "";
    await this.app.home();
    const insets = await probe(this.t, "insets");
    check.info(`env(safe-area-inset-*)${suffix}: top ${insets.top}, right ${insets.right}, bottom ${insets.bottom}, left ${insets.left} px`);
    if (!landscape) {
      const meta = await this.t.execute('var m = document.querySelector(\'meta[name="viewport"]\'); return m ? m.getAttribute("content") : null;').catch(() => null);
      check.info(
        `insets read as the app's CSS reads them (padding: env(safe-area-inset-*, 0px), app/globals.css), under viewport "${String(meta)}"; in a Safari tab the browser's own bars cover the notch and home indicator, so 0 there is expected`,
      );
    }
    await this.clear(check, `sidebar${suffix}`, sidebar, ["top", "bottom", "sides"]);
    await this.shot(check, `home${landscape ? "-landscape" : ""}`);
    await this.app.openPalette();
    await this.clear(check, `palette${suffix}`, { role: "dialog", name: "Search" }, ["top", "bottom", "sides"]);
    await this.shot(check, `palette${landscape ? "-landscape" : ""}`);
    await this.app.closePalette();

    await this.app.openNote(this.data.noteTitle);
    await this.clear(check, `top bar${suffix}`, { selector: "[data-phase] header, main header" }, ["top", "sides"]);
    await this.shot(check, `note${landscape ? "-landscape" : ""}`);
    if (landscape) return;

    await tapOn(this.t, { role: "button", name: "History", within: noteActions });
    if (await waitForSpec(this.t, historyPanel)) {
      await this.settled(historyPanel);
      await this.clear(check, "History sheet", historyPanel, ["top", "bottom", "sides"]);
      await this.shot(check, "history");
      const close: Spec = { role: "button", name: "Close history" };
      if ((await probe(this.t, "locate", close)).found) await tapOn(this.t, close);
      else await this.app.dismiss(historyPanel);
      await waitForGone(this.t, historyPanel, 3000);
    } else check.fail("History didn't open");

    await this.app.openMore();
    await tapOn(this.t, { role: "menuitem", name: "Move to…" });
    const sheet: Spec = { role: "dialog", name: "Move ", exact: false };
    if (await waitForSpec(this.t, sheet)) {
      await this.settled(sheet);
      await this.clear(check, "Move to sheet", sheet, ["top", "bottom", "sides"]);
      await this.shot(check, "move-to");
      await this.app.dismiss(sheet);
    } else check.fail("Move to sheet didn't open");

    await tapOn(this.t, bodyField);
    await ensureFocus(this.t, bodyField);
    if (await waitForSpec(this.t, formatBar, 4000)) {
      await sleep(800);
      await this.clear(check, "format bar", formatBar, ["bottom", "sides"]);
      await this.shot(check, "format-bar");
    } else check.fail("format bar didn't show after tapping the body");
    await probe(this.t, "blur");

    if (this.data.shareLink) {
      await this.t.goto(this.data.shareLink);
      const heading = await waitForSpec(this.t, { role: "heading", name: this.data.noteTitle }, 15_000);
      if (heading) {
        await this.clear(check, "share page (top)", null, ["top", "sides"]);
        await this.t.execute("scrollTo(0, document.documentElement.scrollHeight); return true;");
        await sleep(300);
        await this.clear(check, "share page (end)", null, ["bottom", "sides"]);
        await this.shot(check, "share-page");
      } else check.fail("share page didn't show the note");
    } else check.fail("share page: no share link was created");
    check.info(
      this.cleanupBrowser
        ? "Undo toast: measured only when the clean-up deletes the test note on this device (it runs in desktop Chromium unless that won't open)"
        : "Undo toast: measured while the test note is deleted at the end (below)",
    );
    check.info(
      "not measured: the Update available notice (it needs a new deployment; e2e/install.spec.ts checks it against emulated insets) and the installed app's own window (see 5.15)",
    );
  }

  // ------------------------------------------------------------------ 5.07

  private async statusBar(check: Check) {
    const phone = this.device.form === "phone";
    await this.app.home();
    const home = await probe(this.t, "statusBar");
    check.info(`apple-mobile-web-app-status-bar-style: ${home.statusBarStyle}`);
    const homeTop = phone ? home.topEdge : (await probe(this.t, "styles", sidebar, ["background-color"]))?.["background-color"];
    check.expect(homeTop === hex(thresholds.homeColor), `home screen: ${phone ? "top edge paints" : "sidebar paints"} ${homeTop} (expected ${thresholds.homeColor} = ${hex(thresholds.homeColor)}; ${home.topElement})`);
    if (phone)
      check.expect(
        home.themeColor.length > 0 && home.themeColor.every((color) => color.toLowerCase() === thresholds.homeColor),
        `home screen: meta theme-color ${home.themeColor.join(", ") || "none"} (expected ${thresholds.homeColor}, what Android Chrome's toolbar and Safari's status bar tint take)`,
      );
    else check.info(`home screen: meta theme-color ${home.themeColor.join(", ")} (a tablet shows the sidebar and the note side by side under one status bar)`);
    await this.shot(check, "home");

    await this.app.openNote(this.data.noteTitle);
    const editor = await probe(this.t, "statusBar");
    check.expect(editor.topEdge === hex(thresholds.editorColor), `editor: top edge paints ${editor.topEdge} (expected ${thresholds.editorColor}; ${editor.topElement})`);
    check.expect(
      editor.themeColor.length > 0 && editor.themeColor.every((color) => color.toLowerCase() === thresholds.editorColor),
      `editor: meta theme-color ${editor.themeColor.join(", ") || "none"} (expected ${thresholds.editorColor})`,
    );
    await this.shot(check, "editor");
  }

  // ------------------------------------------------------------------ 5.08

  private async formatBarCheck(check: Check) {
    await this.app.openNote(this.data.longTitle);
    await tapOn(this.t, bodyField);
    const how = await ensureFocus(this.t, bodyField, 300);
    if (how !== "tap") check.info(`the tap didn't focus the body; ${how ? `focused by ${how}` : "nothing focused it"}`);
    // During the keyboard's show animation: how far the bar strays from the viewport's bottom.
    let worstGap = 0;
    const started = Date.now();
    while (Date.now() - started < 900) {
      const sample = await probe(this.t, "formatBar");
      if (sample.shown && sample.barBottom !== null) worstGap = Math.max(worstGap, Math.abs(sample.barBottom - sample.vvBottom));
    }
    await sleep(600);
    const bar = await probe(this.t, "formatBar");
    if (!bar.shown) {
      check.fail("the formatting bar didn't show after tapping the body");
      await this.shot(check, "no-bar");
      return;
    }
    const keyboard = bar.keyboardHeight >= thresholds.keyboardPx;
    check.info(
      keyboard
        ? `software keyboard up: ${bar.keyboardHeight} px (visual viewport ${bar.viewport.vvHeight} of ${bar.viewport.innerHeight} px)`
        : `no software keyboard (visual viewport ${bar.viewport.vvHeight} of ${bar.viewport.innerHeight} px): a hardware keyboard is attached or the keyboard is hidden`,
    );
    const gap = (value: typeof bar) => Math.abs((value.barBottom ?? 0) - value.vvBottom);
    check.expect(gap(bar) <= thresholds.maxBarGapPx, `bar rests on the visual viewport's bottom: bar bottom ${bar.barBottom}, viewport bottom ${bar.vvBottom} (gap ${gap(bar)} px ≤ ${thresholds.maxBarGapPx})`);
    check.info(`largest gap while the keyboard came up (sampled for 0.9 s): ${Math.round(worstGap)} px`);
    await this.shot(check, keyboard ? "keyboard" : "no-keyboard");

    if (this.swipes) {
      const state = await this.app.state();
      // The finger goes down in the note's margin, beside the text, not on the focused text itself
      // (a drag that starts on focused text can be a selection or caret drag rather than a scroll).
      const scroller = await probe(this.t, "scrollerOf", bodyField);
      const body = await probe(this.t, "locate", bodyField);
      const margin = scroller.found && body.found ? scroller.x + scroller.width - (body.x + body.width) : 0;
      const x = margin >= 12 ? Math.round(body.x + body.width + margin / 2) : state.viewport.innerWidth / 2;
      const start = { x, y: state.viewport.vvHeight * 0.6 };
      await this.t.swipe([start, { x, y: start.y - 250 }], 350);
      await sleep(500);
      const scrolled = await probe(this.t, "formatBar");
      check.expect(scrolled.shown && gap(scrolled) <= thresholds.maxBarGapPx, `after scrolling the note: bar ${scrolled.shown ? `bottom ${scrolled.barBottom}, viewport bottom ${scrolled.vvBottom}` : "gone"}`);
    } else check.manual(`${this.noSwipes}: with the keyboard up in a long note, scroll the note with a finger: the formatting bar stays on the keyboard.`);

    await probe(this.t, "caretToEnd", bodyField);
    await typeChecked(this.t, " end", bodyField, "the long note's body");
    await sleep(700);
    const typing = await probe(this.t, "formatBar");
    const caretClear = !!typing.caret && typing.barTop !== null && typing.caret.bottom <= typing.barTop + 0.5;
    check.expect(caretClear, `typing at the end of the long note: caret bottom ${typing.caret?.bottom ?? "?"}, bar top ${typing.barTop ?? "?"}`);
    await this.shot(check, "typing-at-end");
    const hide = await probe(this.t, "locate", { role: "button", name: "Hide keyboard", within: formatBar });
    if (hide.found) await this.t.tap({ x: hide.cx, y: hide.cy });
    await probe(this.t, "blur");
    if (this.device.form === "tablet") check.info("with the hardware keyboard: the bar sits at the bottom edge (measured above when no software keyboard showed)");
    check.info("QuickType bar and the keyboard's hide animation: covered by the samples above only as far as the simulator shows them");
  }

  // ------------------------------------------------------------------ 5.09

  private async edgeSwipe(check: Check) {
    if (this.device.form === "tablet") {
      check.skip("on a tablet the note sits beside the sidebar: there is no swipe back");
      return;
    }
    if (!this.swipes) {
      check.manual(`${this.noSwipes}: in a note, flick from the left edge: it goes back to the notes once (no double back); drag slowly to a quarter of the width and let go: it snaps back.`);
      return;
    }
    await this.app.openNote(this.data.noteTitle);
    const opened = await this.app.path();
    const state = await this.app.state();
    const { innerWidth: width, innerHeight: height } = state.viewport;
    const y = Math.round(height * 0.55);
    // A natural flick: 55% of the width in 120 ms.
    await this.t.swipe([{ x: 6, y }, { x: width * 0.3, y }, { x: width * 0.55, y }], 120);
    const popped = await waitFor(() => this.app.state(), (value) => value?.path === "/notes", 3000);
    await sleep(1200);
    const settled = await this.app.state();
    check.expect(popped?.path === "/notes" && settled.phase === "closed", `a flick from the left edge popped the note: ${opened} → ${popped?.path} (screen ${settled.phase})`);
    check.expect(settled.path === "/notes" && settled.signedIn, `no double pop: 1.2 s later still on ${settled.path} in the app (${settled.signedIn ? "shell showing" : "shell gone"})`);

    await this.app.openNote(this.data.noteTitle);
    const before = await this.app.path();
    const steps = 12;
    const points = Array.from({ length: steps + 1 }, (_, index) => ({ x: 6 + ((width * 0.25 - 6) * index) / steps, y }));
    await this.t.swipe(points, 1500);
    await sleep(900);
    const after = await this.app.state();
    const motion = await probe(this.t, "motion", { selector: "[data-phase]" });
    check.expect(
      after.path === before && after.phase === "open" && Math.abs(translateX(motion?.translate ?? "none")) < 1,
      `a slow drag to 25% snapped back: still ${after.path} (screen ${after.phase}, translate ${motion?.translate})`,
    );
    if (this.device.platform === "ios") check.info("Safari's own edge swipe: the flick above landed on /notes once, so the two didn't both go back");
  }

  // ------------------------------------------------------------------ 5.10

  private async rubberBanding(check: Check) {
    try {
      await this.rubberBandingSteps(check);
    } finally {
      // The programmatic scroll below, or a flick, must not leave the page scrolled for the next check.
      await this.t.execute("scrollTo(0, 0); return scrollY;").catch(() => undefined);
    }
  }

  private async rubberBandingSteps(check: Check) {
    await this.app.home();
    const home = await probe(this.t, "overscroll");
    await this.t.execute("scrollTo(0, 0); return scrollY;");
    check.expect(home.html.y === "none" && home.body.y === "none", `html overscroll-behavior-y ${home.html.y}, body ${home.body.y} (none: no pull to refresh, the page never moves)`);
    const scrollText = `scrollTo(0, 200) left it at ${home.pageMovedTo} (height ${home.documentScrollHeight} of ${home.innerHeight})`;
    const engine = await probe(this.t, "engine");
    if (home.pageMovedTo !== 0 && engine === "webkit" && home.documentScrollHeight <= home.innerHeight + 1)
      // WebKit lets a script scroll the layout viewport even when the document is no taller than it
      // (the room it keeps for the visual viewport and Safari's own bars); a finger can't (judged below).
      check.info(`a script can move the document on WebKit: ${scrollText}, although it is no taller than the viewport; not a failure: judged by whether a finger moves it`);
    else check.expect(home.pageMovedTo === 0, `the document doesn't scroll: ${scrollText}`);
    const judge = (where: string, scrollers: typeof home.scrollers) => {
      for (const scroller of scrollers) {
        const axis = scroller.scrolls.includes("y") ? scroller.y : scroller.x;
        check.expect(axis !== "auto", `${where}: ${scroller.element} scrolls ${scroller.scrolls}, overscroll-behavior ${scroller.scrolls.includes("y") ? `y ${scroller.y}` : `x ${scroller.x}`}`);
      }
    };
    judge("home", home.scrollers);

    if (this.swipes) {
      await probe(this.t, "mark", "before");
      const nav = await probe(this.t, "locate", notesNav);
      const x = nav.found ? nav.cx : 100;
      const top = nav.found ? nav.y + 10 : 150;
      await probe(this.t, "scrollBy", notesNav, -100_000);
      for (let pull = 0; pull < 2; pull++) {
        await this.t.swipe([{ x, y: top }, { x, y: top + 150 }, { x, y: top + 400 }], 300);
        await sleep(400);
      }
      await sleep(1500);
      const marker = await probe(this.t, "marker").catch(() => null);
      const state = await this.app.state();
      check.expect(marker === "before", `pulling down on the tree twice didn't reload the page (marker ${marker === "before" ? "kept" : "lost"})`);
      check.expect(state.viewport.scrollY === 0, `the page stayed put: scrollY ${state.viewport.scrollY}`);
    }

    await this.app.openNote(this.data.longTitle);
    const note = await probe(this.t, "overscroll");
    await this.t.execute("scrollTo(0, 0); return scrollY;");
    judge("long note", note.scrollers);
    if (!this.swipes) {
      check.manual(`${this.noSwipes}: pull down on the notes list twice, and flick a long note up past its end a few times: the page itself never moves or reloads; only the list and the note bounce.`);
      return;
    }
    const state = await this.app.state();
    const middle = { x: state.viewport.innerWidth / 2, y: state.viewport.innerHeight * 0.7 };
    for (let flick = 0; flick < 4; flick++) await this.t.swipe([middle, { x: middle.x, y: middle.y - 400 }], 150);
    await sleep(800);
    const end = await this.app.state();
    check.expect(end.viewport.scrollY === 0, `flicking past the end of a long note: page scrollY ${end.viewport.scrollY}`);
    check.info("the bounce itself (inner scrollers rubber-band, the page doesn't) is visual: the screenshots show where things ended");
    await this.shot(check, "after-flicks");
  }

  // ------------------------------------------------------------------ 5.11

  private async fullHeight(check: Check) {
    await this.app.home();
    const shell = await probe(this.t, "shell");
    check.expect(
      shell.found && shell.top === 0 && shell.height !== null && Math.abs(shell.height - shell.innerHeight) <= 1,
      `shell top ${shell.top}, height ${shell.height} = innerHeight ${shell.innerHeight} (visual viewport ${shell.vvHeight})`,
    );
    check.expect(shell.belowViewport.length === 0, `fixed controls below the viewport: ${shell.belowViewport.length ? shell.belowViewport.join(", ") : "none"}`);
    await this.app.openNote(this.data.noteTitle);
    const note = await probe(this.t, "shell");
    check.expect(note.height !== null && Math.abs(note.height - note.innerHeight) <= 1 && note.scrollY === 0, `note open: shell height ${note.height} of ${note.innerHeight}, page scrollY ${note.scrollY}`);
    await tapOn(this.t, titleField);
    await ensureFocus(this.t, titleField, 300);
    await sleep(900);
    const typing = await probe(this.t, "shell");
    const focused = await probe(this.t, "focused");
    const title = await probe(this.t, "locate", titleField);
    const vvTop = focused.viewport.vvOffsetTop;
    const vvBottom = vvTop + focused.viewport.vvHeight;
    const keyboard = focused.viewport.innerHeight - focused.viewport.vvHeight >= thresholds.keyboardPx;
    check.info(`with the title focused: keyboard ${keyboard ? `up (visual viewport ${focused.viewport.vvHeight} of ${focused.viewport.innerHeight} px)` : "not shown"}`);
    check.expect(
      title.found && title.y >= vvTop - 0.5 && title.y + Math.min(title.height, 40) <= vvBottom + 0.5,
      `the focused title is inside the visual viewport: ${title.y}–${Math.round(title.y + title.height)} within ${vvTop}–${vvBottom}`,
    );
    check.expect(typing.belowViewport.length === 0, `fixed controls below the viewport with the keyboard up: ${typing.belowViewport.length ? typing.belowViewport.join(", ") : "none"}`);
    await this.shot(check, "keyboard");
    await probe(this.t, "blur");
    if (this.device.platform === "ios") check.info("Safari's URL bar collapsing: the page never scrolls (5.10), so the bar stays put; the shell follows 100dvh");
  }

  // ------------------------------------------------------------------ 5.12

  private async landscape(check: Check) {
    if (!this.t.rotate) {
      check.manual(this.device.manual.landscape);
      return;
    }
    await this.app.home();
    await this.t.rotate("landscape");
    const turned = await waitFor(() => this.app.state(), (value) => !!value?.viewport.landscape, 10_000);
    if (!turned?.viewport.landscape) {
      check.manual(`the device didn't turn (viewport ${turned?.viewport.innerWidth}×${turned?.viewport.innerHeight}). ${this.device.manual.landscape}`);
      await this.t.rotate("portrait").catch(() => undefined);
      return;
    }
    try {
      check.info(`landscape viewport ${turned.viewport.innerWidth}×${turned.viewport.innerHeight}`);
      await sleep(800);
      await this.app.home();
      const home = await probe(this.t, "overflow", null);
      check.expect(home.offScreen.length === 0 && home.pageWidth <= home.viewport, `home: page ${home.pageWidth} px wide in ${home.viewport}; off screen: ${home.offScreen.join(", ") || "none"}`);
      await this.app.openNote(this.data.noteTitle);
      const note = await probe(this.t, "overflow", null);
      check.expect(note.offScreen.length === 0 && note.pageWidth <= note.viewport, `note: page ${note.pageWidth} px wide in ${note.viewport}; off screen: ${note.offScreen.join(", ") || "none"}`);
      const actions = await probe(this.t, "overflow", noteActions);
      const actionsBox = await probe(this.t, "locate", noteActions);
      check.expect(actionsBox.found && actions.offScreen.length === 0, `top-bar actions within the viewport: ${actionsBox.x}–${Math.round(actionsBox.x + actionsBox.width)} of ${actions.viewport}`);
      await this.safeAreasCheck(check, true);
      if (this.device.large) await this.noZoom(check, true);
      else check.info("zoom on focus in landscape: checked on a large iPhone and on an iPad");
    } finally {
      await this.t.rotate("portrait");
      const back = await waitFor(() => this.app.state(), (value) => value?.viewport.landscape === false, 10_000);
      check.expect(back?.viewport.landscape === false, `turned back to portrait (${back?.viewport.innerWidth}×${back?.viewport.innerHeight})`);
    }
  }

  // ------------------------------------------------------------------ 5.13

  private async reducedMotion(check: Check) {
    if (!this.t.setReducedMotion) {
      check.manual(this.device.manual.reducedMotion);
      return;
    }
    await this.t.setReducedMotion(true);
    try {
      // Safari restarts for it (ios.ts): a new session, maybe with empty site data.
      if (this.device.platform === "ios" && this.keeper) await this.awaitNotebook(check, "after the restart for Reduce Motion");
      await this.app.home();
      const state = await this.app.state();
      if (!state.reducedMotion) {
        check.manual(`the system setting didn't reach the page (prefers-reduced-motion: reduce doesn't match). ${this.device.manual.reducedMotion}`);
        return;
      }
      check.ok("prefers-reduced-motion: reduce matches in the page");
      const vars = await probe(this.t, "rootVars", ["--press-scale", "--enter-offset", "--enter-scale", "--push-offset"]);
      check.expect(
        vars["--press-scale"] === "1" && vars["--enter-offset"] === "0px" && vars["--enter-scale"] === "1" && vars["--push-offset"] === "0px",
        `motion tokens: --press-scale ${vars["--press-scale"]}, --enter-offset ${vars["--enter-offset"]}, --enter-scale ${vars["--enter-scale"]}, --push-offset ${vars["--push-offset"]}`,
      );

      if (this.device.form === "phone") {
        // The note push: a fade in place. A row not there yet may still be syncing: wait, then look once more.
        let row = await this.app.findRow(this.data.noteTitle);
        if (!row) {
          const back = await this.awaitNotebook(check, `the row "${this.data.noteTitle}" wasn't in the tree yet`, 60_000);
          await this.app.home();
          row = back ? await this.app.findRow(this.data.noteTitle) : null;
        }
        if (row) {
          await probe(this.t, "watchNoteScreen");
          await tapOn(this.t, treeRowOf(this.data.noteTitle));
          await sleep(1400);
          const log = await probe(this.t, "noteScreenLog");
          const moved = log.filter((entry) => Math.abs(translateX(entry.translate)) > 0.5);
          const faded = log.some((entry) => px(entry.opacity) < 1);
          check.expect(log.length > 0 && moved.length === 0, `note push: ${log.length} frames sampled, ${moved.length} with a translate (${moved[0]?.translate ?? "none"})`);
          check.info(`note push faded: ${faded ? "yes (opacity below 1 while entering)" : "no fade frame caught"}`);
        } else check.fail(`note push: the row "${this.data.noteTitle}" never rendered`);
      } else await this.app.openNote(this.data.noteTitle);
      await this.app.openNote(this.data.noteTitle);

      if (this.gestures) {
        const held = pressedState(await this.pressed(richTextToggle));
        check.expect(
          held.scale === 1 && held.opacity <= thresholds.maxReducedPressOpacity,
          `pressed control: smallest scale ${held.scale}, lowest opacity ${held.opacity} (a fade, no scale; ${held.text})`,
        );
      } else check.manual(`${noGestures}: with Reduce Motion on, press and hold "Rich text": it fades a little instead of shrinking; flick a note back from the left edge: it fades where you let go.`);

      await tapOn(this.t, moreButton);
      if (await waitForSpec(this.t, { role: "menu" }, 3000)) {
        const menu = await probe(this.t, "motion", { role: "menu" });
        check.expect(scaleOf(menu?.scale) === 1, `menu: scale ${menu?.scale} while opening (transition ${menu?.transitionProperty})`);
        await this.app.dismiss({ role: "menu" });
      } else check.fail("the More menu didn't open");

      await tapOn(this.t, { role: "button", name: "History", within: noteActions });
      if (await waitForSpec(this.t, historyPanel, 3000)) {
        const panel = await probe(this.t, "motion", historyPanel);
        check.expect(Math.abs(translateX(panel?.translate ?? "none")) < 0.5, `History ${this.device.form === "phone" ? "sheet" : "panel"}: translate ${panel?.translate} as it opens (transition ${panel?.transitionProperty})`);
        const close: Spec = { role: "button", name: "Close history" };
        if ((await probe(this.t, "locate", close)).found) await tapOn(this.t, close);
        else await this.app.dismiss(historyPanel);
      } else check.fail("History didn't open");

      if (this.device.form === "phone") {
        await this.app.openMore();
        await tapOn(this.t, { role: "menuitem", name: "Move to…" });
        const sheet: Spec = { role: "dialog", name: "Move ", exact: false };
        if (await waitForSpec(this.t, sheet, 3000)) {
          const motion = await probe(this.t, "motion", sheet);
          check.info(`Move to sheet: translate ${motion?.translate}, transition ${motion?.transitionProperty} ${motion?.transitionDuration}`);
          await this.app.dismiss(sheet);
        }
        // A swiped note fades where it was let go.
        if (!this.swipes) {
          if (this.gestures) check.manual(`${this.noSwipes}: with Reduce Motion on, open a note and flick it back from the left edge: it fades where you let go instead of sliding.`);
          return;
        }
        const state2 = await this.app.state();
        const y = Math.round(state2.viewport.innerHeight * 0.55);
        await probe(this.t, "watchNoteScreen");
        await this.t.swipe([{ x: 6, y }, { x: state2.viewport.innerWidth * 0.55, y }], 120);
        await sleep(1300);
        const log = await probe(this.t, "noteScreenLog");
        const xs = log.map((entry) => translateX(entry.translate));
        check.info(`swiped note: translate went up to ${Math.round(Math.max(0, ...xs))} px and stayed there while it faded (width ${state2.viewport.innerWidth})`);
      }
    } finally {
      await this.t.setReducedMotion(false);
      await this.app.home().catch(() => undefined);
      const after = await this.app.state().catch(() => null);
      check.info(`reduced motion turned back off: prefers-reduced-motion now ${after?.reducedMotion ? "still reduce" : "no-preference"}`);
    }
  }

  // ------------------------------------------------------------------ 5.14

  private async hardwareKeyboard(check: Check) {
    if (this.device.form !== "tablet") {
      check.skip("a tablet check (run on the iPad)");
      return;
    }
    await this.app.home();
    const dialogOpens = async (command: string, dialog: Spec) => {
      await this.t.press("Meta+k");
      const focused = await waitFor(() => probe(this.t, "focused"), (value) => !!value?.element?.includes("Search notes"), 3000);
      if (!check.expect(!!focused?.element?.includes("Search notes"), `⌘K focused the palette's search (${focused?.element ?? "nothing"})`)) return;
      await typeChecked(this.t, command, paletteField, "the palette's search");
      const option: Spec = { role: "option", name: command };
      await waitForSpec(this.t, option, 3000);
      // The arrow keys move to the command when something else matched first.
      for (let step = 0; step < 10 && (await probe(this.t, "attribute", option, "aria-selected")) !== "true"; step++) await this.t.press("ArrowDown");
      await this.t.press("Enter");
      if (!(await waitForSpec(this.t, dialog, 3000))) {
        check.fail(`"${command}" from the palette: no dialog`);
        return;
      }
      const motion = await probe(this.t, "motion", dialog);
      const state = await this.app.state();
      check.expect(
        motion?.animationName === "none",
        `"${command}" from the palette: dialog animation ${motion?.animationName} (${motion?.animationDuration}), data-input="${state.input}"`,
      );
      await this.t.press("Escape");
      await waitForGone(this.t, dialog, 3000);
    };
    await dialogOpens("New folder", { role: "dialog", name: "New folder" });
    await this.app.openNote(this.data.noteTitle);
    await dialogOpens("Share", { role: "dialog", name: "Share" });

    await this.app.home();
    if (!(await this.app.findRow(this.data.noteTitle))) {
      check.fail(`the row "${this.data.noteTitle}" never rendered`);
      return;
    }
    const row = treeRowOf(this.data.noteTitle);
    const actions = rowActionsOf(this.data.noteTitle);
    const manual: string[] = [];
    const tab = await this.tabFromRow(row);
    if (tab.reached) check.ok(`Tab from the row reached its "…" (focus put on the row by ${tab.placedBy})`);
    else if (!tab.placedBy) manual.push(`focus couldn't be put on the row (${tab.tried.join("; ")}), so Tab from it wasn't tried`);
    else if (tab.landed !== null && tab.landed === tab.firstTabbable)
      manual.push(
        `Tab went to the first control on the page (${tab.landed}) although the row had focus (by ${tab.placedBy}, checked with document.activeElement): Safari's Tab under automation started from the top of the page, not from the focus a script or click put on the row`,
      );
    else check.fail(`Tab from the row reached its "…" (${tab.landed ?? "nothing focused"}; the row had focus by ${tab.placedBy})`);

    // Enter on "…": from Tab's focus, else from focus put on it directly.
    const onActions = tab.reached || (await this.placeFocus(actions)).placedBy !== null;
    if (!onActions) manual.push(`focus couldn't be put on the row's "…", so Enter on it wasn't tried`);
    else {
      await this.t.press("Enter");
      if (await waitForSpec(this.t, { role: "menu" }, 3000)) {
        const menu = await probe(this.t, "motion", { role: "menu" });
        check.expect(menu?.animationName === "none" && menu?.transitionDuration === "0s", `Enter on "…": menu animation ${menu?.animationName}, transition ${menu?.transitionDuration}`);
        await this.t.press("Escape");
      } else check.fail(`Enter on "…" didn't open the menu (focus: ${(await probe(this.t, "focused")).element ?? "none"})`);
    }
    if (manual.length > 0) check.manual(`${manual.join("; ")}. With a hardware keyboard on the iPad: focus a note's row in the sidebar, press Tab: its "…" gets focus; press Enter: the menu opens with no animation.`);
  }

  /**
   * Puts focus on `spec` in a way that can be checked: focus from script, then
   * WebDriver's element click and focus from script again, each checked with
   * document.activeElement. Returns how it got there, or null, with what was tried.
   */
  private async placeFocus(spec: Spec) {
    const tried: string[] = [];
    const focused = () => probe(this.t, "isFocused", spec);
    await probe(this.t, "focus", spec);
    if (await waitFor(focused, (value) => value === true, 500, 100)) return { placedBy: "script focus", tried };
    tried.push(`script focus left it on ${(await probe(this.t, "focused")).element ?? "nothing"}`);
    if (this.t.clickElement) {
      await this.t.clickElement(spec).catch((error: unknown) => tried.push(`element click: ${message(error)}`));
      await sleep(400);
      if (await focused()) return { placedBy: "element click", tried };
      await probe(this.t, "focus", spec);
      if (await waitFor(focused, (value) => value === true, 500, 100)) return { placedBy: "element click, then script focus", tried };
      tried.push(`element click, then script focus, left it on ${(await probe(this.t, "focused")).element ?? "nothing"}`);
    }
    return { placedBy: null, tried };
  }

  /** Tab from a tree row: where focus was put first (checked), and where Tab took it. */
  private async tabFromRow(row: Spec) {
    const placed = await this.placeFocus(row);
    if (!placed.placedBy) return { ...placed, reached: false, landed: null, firstTabbable: null };
    const firstTabbable = await probe(this.t, "firstTabbable");
    await this.t.press("Tab");
    const after = await waitFor(() => probe(this.t, "focused"), (value) => !!value?.element?.includes("Actions"), 2000);
    const landed = after?.element ?? null;
    return { ...placed, reached: !!landed?.includes("Actions"), landed, firstTabbable };
  }

  // ------------------------------------------------------------------ 5.15

  private async offline(check: Check) {
    await this.app.home();
    const worker = await waitFor(() => probe(this.t, "serviceWorker"), (value) => !!value?.controlled && !!value?.shellCached, 45_000, 1000);
    check.expect(!!worker?.controlled, `service worker controls the page: ${worker?.controlled} (${worker?.state ?? "no controller"})`);
    check.expect(!!worker?.shellCached, `the /notes shell is cached for offline: ${worker?.shellCached}`);
    if (this.t.setOffline) {
      await this.t.setOffline(true);
      try {
        await this.t.reload().catch(() => undefined);
        const state = await waitFor(() => this.app.state(), (value) => !!value?.signedIn, 20_000);
        const network = await this.t
          .execute(`return fetch("/api/devices-offline-probe-" + Date.now(), { cache: "no-store" }).then(() => "reachable", () => "unreachable");`)
          .catch(() => "unknown");
        check.expect(network === "unreachable", `the network is cut: a request to /api/ (which the service worker leaves to the network) is ${network}; navigator.onLine ${state?.online}`);
        check.expect(!!state?.signedIn, `offline reload opened the notes: shell ${state?.signedIn ? "showing" : "missing"}`);
        const tree = await waitForSpec(this.t, sidebar, 10_000);
        check.expect(!!tree, `the sidebar showed offline`);
        await this.shot(check, "offline");
      } finally {
        await this.t.setOffline(false);
        await this.t.reload().catch(() => undefined);
      }
    } else check.info(`offline start: ${this.device.manual.offline}`);
    check.manual(this.device.manual.install);
  }

  // ------------------------------------------------------------------ 5.16

  private async olderPhone(check: Check) {
    if (this.device.platform !== "android") {
      check.skip("Android only: the iOS Simulator runs at the Mac's speed, so its frame times say nothing about an older iPhone");
      return;
    }
    await this.app.home();
    const notes = await waitFor(() => probe(this.t, "noteCount"), (value) => value >= thresholds.minNotesForScrolling, 20_000, 1000);
    if (notes < thresholds.minNotesForScrolling) {
      check.skip(
        `the account has ${notes} notes (needs ${thresholds.minNotesForScrolling}); the development data toggle that would fake them isn't available on a production deployment`,
      );
      return;
    }
    check.info(`${notes} notes in the tree`);
    const nav = await probe(this.t, "locate", notesNav);
    await probe(this.t, "startFrames");
    let scrolled = 0;
    let position = (await probe(this.t, "scrollBy", notesNav, 0)) ?? 0;
    for (let swipe = 0; swipe < 6; swipe++) {
      const down = swipe % 3 === 2;
      const from = { x: nav.cx, y: down ? nav.y + 80 : nav.y + nav.height - 60 };
      const to = { x: nav.cx, y: down ? nav.y + nav.height - 60 : nav.y + 80 };
      await this.t.swipe([from, to], 300);
      await sleep(350);
      const now = (await probe(this.t, "scrollBy", notesNav, 0)) ?? position;
      scrolled += Math.abs(now - position);
      position = now;
    }
    const frames = await probe(this.t, "stopFrames");
    check.expect(scrolled > 500, `six swipes scrolled the tree ${Math.round(scrolled)} px in all`);
    if (!frames || frames.count < 30) {
      check.fail(`too few frames recorded (${frames?.count ?? 0})`);
      return;
    }
    check.expect(frames.median <= thresholds.maxMedianFrameMs, `median frame ${frames.median} ms (≤ ${thresholds.maxMedianFrameMs}) over ${frames.count} frames`);
    check.expect(frames.p95 <= thresholds.maxP95FrameMs, `95th percentile frame ${frames.p95} ms (≤ ${thresholds.maxP95FrameMs}); worst ${frames.worst} ms`);
    const share = frames.over50 / frames.count;
    check.expect(share <= thresholds.maxSlowFrameShare, `frames over 50 ms: ${frames.over50} (${Math.round(share * 1000) / 10}% ≤ ${thresholds.maxSlowFrameShare * 100}%)`);
    check.info(frames.longTasksSupported ? `long tasks: ${frames.longTasks}, ${frames.longTaskTotal} ms in all` : "long tasks: not reported by this engine");
    check.info("an emulator runs on the Mac's CPU: a real older phone is still the judge of smoothness");
  }
}

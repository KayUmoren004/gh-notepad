/**
 * `npm run devices -- --diagnose`: on each simulator, only the input and
 * typing calibrations (calibrate.ts) and a short smoke of the app flows the checks
 * stand on: the palette opened by a tap, a note created by a tap (and deleted
 * for good), and ⌘K on the iPad. Each step says which input did it, so one run
 * answers why taps do or don't work before the full checks are run.
 */
import { join } from "node:path";
import { App, paletteField, sidebar } from "./app-flows";
import { calibrateInput, calibrateSwipe, calibrateTyping, type Calibration, type TypingCalibration } from "./calibrate";
import type { Spec } from "./probes";
import { Check, type CheckResult } from "./results";
import { ensureFocus, probe, tapOn, typingLabel, waitFor, waitForGone, waitForSpec, type Transport } from "./transport";

export interface DiagnoseTarget {
  /** e.g. "iPhone 17 Pro Max (iOS 26.5), Safari". */
  name: string;
  slug: string;
  form: "phone" | "tablet";
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 300);

/** What the diagnose creates on this device, for the confirmation. */
export function diagnosePlan(runId: string, slug: string) {
  return [`note "${noteTitle(runId, slug)}" (deleted from the Trash for good straight after)`];
}

const noteTitle = (runId: string, slug: string) => `Devices ${runId} ${slug} diagnose`;

export async function diagnoseDevice(
  t: Transport,
  target: DiagnoseTarget,
  run: { id: string; dir: string; appUrl: string },
  log: (line: string) => void,
): Promise<{ results: CheckResult[]; calibration: Calibration | null; typing: TypingCalibration | null; summary: string[] }> {
  const app = new App(t, run.appUrl);
  const results: CheckResult[] = [];
  const summary: string[] = [];
  const step = async (id: string, title: string, body: (check: Check) => Promise<void>) => {
    const check = new Check(id, title, target.name);
    log(`  ${id} ${title}`);
    try {
      await body(check);
    } catch (error) {
      check.fail(`error: ${message(error)}`);
    }
    if (check.failed) {
      const path = join(run.dir, `${id}-${target.slug}-error.png`);
      if (await t.screenshot(path).catch(() => false)) check.screenshots.push(path);
    }
    const result = check.result();
    results.push(result);
    for (const entry of result.steps) log(`    ${entry.ok === null ? "info" : entry.ok ? "ok" : "FAIL"}: ${entry.text}`);
    log(`    ${result.status}${result.reason ? `: ${result.reason}` : ""}`);
    return result;
  };

  let calibration: Calibration | null = null;
  let typing: TypingCalibration | null = null;
  await step("D.1", "Input calibration", async (check) => {
    await app.home();
    calibration = await calibrateInput(t);
    for (const line of calibration.lines) check.info(line);
    check.expect(calibration.choice !== null, `taps: ${calibration.summary}`);
    check.info(calibration.gestures ? "held presses and swipes: through pointer actions" : "held presses and swipes: nothing reaches the page; the checks that need them report MANUAL");
    typing = await calibrateTyping(t);
    for (const line of typing.lines) check.info(`typing tried: ${line}`);
    const { input, editable, keys } = typing.choice;
    check.expect(input !== null && editable !== null && keys !== null, `typing: ${typing.summary}`);
  });
  const found = calibration as Calibration | null;
  const typingFound = typing as TypingCalibration | null;
  summary.push(`input: ${found?.summary ?? "calibration failed"}`);
  summary.push(`typing: ${typingFound?.summary ?? "calibration failed"}`);

  const search: Spec = { role: "button", name: "Search", within: sidebar };
  const palette = await step("D.2", "Palette opened by a tap", async (check) => {
    await app.home();
    await tapOn(t, search);
    let opened = !!(await waitForSpec(t, paletteField, 5000));
    check.expect(opened, opened ? "tapping Search in the sidebar opened the palette" : "tapping Search in the sidebar didn't open the palette within 5 s");
    if (!opened && t.clickElement) {
      await t.clickElement(search).catch((error: unknown) => check.info(`WebDriver element click on Search: ${message(error)}`));
      opened = !!(await waitForSpec(t, paletteField, 5000));
      check.info(`WebDriver element click on Search ${opened ? "opened" : "didn't open"} the palette`);
    }
    if (!opened) return;
    const how = await ensureFocus(t, paletteField);
    check.expect(how !== null, `the palette's search took focus${how ? ` (by ${how})` : ": no"}`);
    await t.type("zz", paletteField);
    const typed = await probe(t, "value", paletteField);
    check.expect(typed === "zz", `typing reached the search field by ${typingLabel(t, "input")} (it reads ${JSON.stringify(typed)})`);
    await app.closePalette();
    check.expect(await waitForGone(t, paletteField, 3000), "the palette closed");
  });
  summary.push(`palette by tap: ${palette.status}`);

  const title = noteTitle(run.id, target.slug);
  const note = await step("D.3", "New note by a tap, then deleted", async (check) => {
    try {
      await app.createNote(title, "Created by npm run devices -- --diagnose.");
      check.ok(`created "${title}" from the sidebar's New note, typed its title (by ${typingLabel(t, "input")}), Enter (by ${typingLabel(t, "keys")}) and its body (by ${typingLabel(t, "editable")})`);
    } catch (error) {
      check.fail(message(error));
    }
    // Whether or not typing took, the note the tap made goes, found by the route it opened at.
    const route = app.lastCreated;
    if (!route) {
      check.info("no note opened, so there is nothing to delete");
      return;
    }
    try {
      const removed = await app.removeNote(route);
      check.ok(`moved it to the Trash from its More menu (opened at ${route}, titled "${removed.title}")`);
      check.expect(removed.deleted, `deleted it from the Trash for good (as "${removed.trashName}" there)`);
    } catch (error) {
      check.fail(`couldn't delete the note at ${route}: ${message(error)}; delete it by hand`);
    }
    // The deletions sync in the background; give them a moment.
    await app.waitSynced(15_000);
  });
  summary.push(`new note by tap: ${note.status}`);

  if (target.form === "tablet") {
    const command = await step("D.4", "⌘K from the hardware keyboard", async (check) => {
      await app.home();
      await t.press("Meta+k");
      const focused = await waitFor(() => probe(t, "focused"), (value) => !!value?.element?.includes("Search notes"), 3000);
      check.expect(!!focused?.element?.includes("Search notes"), `⌘K focused the palette's search (${focused?.element ?? "nothing"})`);
      await t.press("Escape");
      await waitForGone(t, paletteField, 3000);
    });
    summary.push(`⌘K: ${command.status}`);
  }

  // Last: a swipe that hangs (Safari on iOS 26.5) holds the session, and nothing after it would answer.
  const swipe = await step(`D.${target.form === "tablet" ? 5 : 4}`, "Swipe test", async (check) => {
    await app.home();
    const outcome = await calibrateSwipe(t);
    check.info(`swipes: ${outcome.summary}`);
    if (!outcome.on) check.manual(`swipes are off: the run hands the swipe parts of 5.08, 5.09, 5.10 and 5.13 to a person (${outcome.summary})`);
  });
  summary.push(`swipes: ${swipe.steps[0]?.text.replace(/^swipes: /, "") ?? swipe.status}`);
  return { results, calibration: found, typing: typingFound, summary };
}

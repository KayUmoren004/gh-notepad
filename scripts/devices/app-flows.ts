/**
 * Getting around the app the way a person does, by touch, through any
 * transport: the home screen, the palette, opening and creating notes, the
 * note's menus, share links and the Trash. Selectors follow the app's roles
 * and names (the same ones the e2e specs use).
 */
import type { Spec } from "./probes";
import { ensureFocus, probe, sleep, tapOn, typeChecked, waitFor, waitForGone, waitForSpec, type Transport } from "./transport";

export const sidebar: Spec = { role: "complementary", name: "Sidebar" };
export const titleField: Spec = { role: "textbox", name: "Title" };
export const bodyField: Spec = { selector: '[contenteditable="true"][aria-label="Note text"]' };
export const paletteField: Spec = { role: "combobox", name: "Search notes" };
export const noteActions: Spec = { selector: '[data-slot="note-actions"]' };
export const moreButton: Spec = { role: "button", name: "More", within: noteActions };
export const richTextToggle: Spec = { role: "button", name: "Rich text", within: { role: "group", name: "Editing mode" } };
export const sourceToggle: Spec = { role: "button", name: "Source", within: { role: "group", name: "Editing mode" } };
export const formatBar: Spec = { role: "toolbar", name: "Formatting" };
export const toast: Spec = { selector: "[data-sonner-toast]" };
export const historyPanel: Spec = { selector: '[aria-label="History"]:not(button)' };
export const notesNav: Spec = { role: "navigation", name: "Notes", within: sidebar };
export const recentRow: Spec = { selector: 'section[aria-labelledby="sidebar-recent"] a' };
export const treeRowButton: Spec = { selector: "[data-tree-row] > button" };

export const treeRowOf = (title: string): Spec => ({ role: "button", name: title, within: { selector: "[data-tree-row]", hasText: title } });
export const rowActionsOf = (title: string): Spec => ({ role: "button", name: "Actions", within: { selector: "[data-tree-row]", hasText: title } });

export class App {
  /**
   * The route (`/notes/<id>`) of the note the last `createNote` opened, set as soon as
   * it opens: even when typing its title failed, clean-up can find it by that.
   */
  lastCreated: string | null = null;

  constructor(
    readonly t: Transport,
    readonly appUrl: string,
  ) {}

  url(path: string) {
    return new URL(path, this.appUrl).href;
  }

  state() {
    return probe(this.t, "state");
  }

  async path() {
    return (await this.state()).path;
  }

  /** The tree (on a phone, the home screen). */
  async home() {
    await this.t.goto(this.url("/notes"));
    const state = await waitFor(() => this.state(), (value) => value?.signedIn === true, 30_000);
    if (!state?.signedIn) throw new Error(`Not signed in at ${state?.url ?? "the app"}`);
    if (!(await waitForSpec(this.t, sidebar, 20_000))) throw new Error("The sidebar never showed");
    await sleep(500);
  }

  async openPalette() {
    await tapOn(this.t, { role: "button", name: "Search", within: sidebar });
    if (!(await waitForSpec(this.t, paletteField))) throw new Error("The palette didn't open");
    return ensureFocus(this.t, paletteField);
  }

  /** Closes whatever dialog or menu is open, with Escape, or a tap on the backdrop should Escape not reach it. */
  async dismiss(spec: Spec) {
    if (!(await probe(this.t, "locate", spec)).found) return;
    await this.t.press("Escape").catch(() => undefined);
    if (await waitForGone(this.t, spec, 1500)) return;
    const state = await this.state();
    await this.t.tap({ x: state.viewport.innerWidth / 2, y: 12 });
    if (!(await waitForGone(this.t, spec, 2000))) throw new Error(`Couldn't close ${spec.role ?? spec.selector}`);
  }

  async closePalette() {
    const close = await probe(this.t, "locate", { role: "button", name: "Close search" });
    if (close.found) {
      await this.t.tap({ x: close.cx, y: close.cy });
      if (await waitForGone(this.t, paletteField, 2000)) return;
    }
    await this.dismiss(paletteField);
  }

  /** Opens a note through the palette, by tapping its result. */
  async openNote(title: string) {
    await this.home();
    await this.openPalette();
    await typeChecked(this.t, title, paletteField, "the palette's search");
    const option: Spec = { role: "option", name: title, exact: false };
    if (!(await waitForSpec(this.t, option))) throw new Error(`The palette didn't find "${title}"`);
    await tapOn(this.t, option);
    const opened = await waitFor(() => probe(this.t, "value", titleField), (value) => value === title, 15_000);
    if (opened !== title) throw new Error(`"${title}" didn't open (title field: ${JSON.stringify(opened)})`);
    await this.t.execute("document.activeElement && document.activeElement.blur && document.activeElement.blur(); return true;");
    await sleep(400);
  }

  /** A new note from the sidebar's New note: the title, Enter, then the body. */
  async createNote(title: string, body: string) {
    await this.home();
    this.lastCreated = null;
    await tapOn(this.t, { role: "button", name: "New note", within: sidebar });
    const route = await waitFor(() => this.path(), (path) => /^\/notes\/[^/]+$/.test(path ?? ""), 10_000);
    if (route && /^\/notes\/[^/]+$/.test(route)) this.lastCreated = route;
    const focused = await waitFor(() => probe(this.t, "focused"), (value) => !!value?.element?.includes("Untitled") || !!value?.element?.includes("Title"), 10_000);
    // iOS may open the note but refuse focus to a simulated tap: focus the title through the automation.
    if (!focused?.element && !(await waitForSpec(this.t, titleField, 2000))) throw new Error("The new note didn't open (no title field)");
    if (!focused?.element && !(await ensureFocus(this.t, titleField, 0))) throw new Error("The new note's title didn't take focus (not even through an element click)");
    await typeChecked(this.t, title, titleField, "the new note's title");
    await this.t.press("Enter");
    const inBody = await waitFor(() => probe(this.t, "focused"), (value) => !!value?.element?.includes("Note text"), 5000);
    if (!inBody?.element?.includes("Note text")) throw new Error("Enter didn't move to the note's body");
    if (body) await typeChecked(this.t, body, bodyField, "the new note's body");
    const titled = await waitFor(() => probe(this.t, "value", titleField), (value) => value === title, 5000);
    if (titled !== title) throw new Error(`The title reads ${JSON.stringify(titled)}`);
    await sleep(1500);
  }

  async waitSynced(timeoutMs = 45_000) {
    return !!(await waitForSpec(this.t, { role: "status", name: "Synced" }, timeoutMs));
  }

  async addTag(tag: string) {
    const field: Spec = { role: "combobox", name: "Add tag" };
    await tapOn(this.t, field);
    await sleep(300);
    await ensureFocus(this.t, field);
    await typeChecked(this.t, tag, field, "Add tag");
    await this.t.press("Enter");
    // No wait after the chip shows: the app keeps an edit across a reload straight after it, and the checks rely on that.
    if (!(await waitForSpec(this.t, { role: "button", name: `Remove tag ${tag}` }))) throw new Error(`Tag ${tag} wasn't added`);
    await this.t.execute("document.activeElement && document.activeElement.blur && document.activeElement.blur(); return true;");
  }

  async openShareDialog() {
    await tapOn(this.t, { role: "button", name: "Share", exact: false, within: noteActions });
    const dialog: Spec = { role: "dialog", name: "Share" };
    if (!(await waitForSpec(this.t, dialog))) throw new Error("The Share dialog didn't open");
    return dialog;
  }

  /** Publishes the open note and returns its link. */
  async createShareLink() {
    const dialog = await this.openShareDialog();
    await tapOn(this.t, { role: "button", name: "Create link", within: dialog });
    const link = await waitFor(
      () => probe(this.t, "value", { role: "textbox", name: "Share link" }),
      (value) => !!value && /\/s\/[A-Za-z0-9_-]+$/.test(value),
      30_000,
    );
    if (!link || !/\/s\//.test(link)) throw new Error("No share link appeared");
    await this.dismiss(dialog);
    return link;
  }

  async stopSharing() {
    const dialog = await this.openShareDialog();
    for (let attempt = 0; attempt < 2; attempt++) {
      const stop = await probe(this.t, "locate", { role: "button", name: "Stop sharing", within: dialog });
      if (!stop.found) break;
      await this.t.tap({ x: stop.cx, y: stop.cy });
      await sleep(800);
    }
    const stopped = await waitForSpec(this.t, { role: "button", name: "Create link", within: dialog }, 20_000);
    await this.dismiss(dialog);
    return !!stopped;
  }

  async openMore() {
    await tapOn(this.t, moreButton);
    if (!(await waitForSpec(this.t, { role: "menu" }))) throw new Error("The note's More menu didn't open");
  }

  /** Deletes the open note to the Trash; `onToast` sees the Undo toast while it shows. */
  async deleteOpenNote(onToast?: () => Promise<void>) {
    await this.openMore();
    await tapOn(this.t, { role: "menuitem", name: "Delete" });
    const shown = await waitForSpec(this.t, toast, 5000);
    if (shown && onToast) await onToast();
  }

  /**
   * Removes a note from the Trash for good, by its name there. Refuses (throws) when
   * more than one thing in the Trash has that name: it can't tell which is which.
   */
  async deleteForever(title: string) {
    await this.home();
    await tapOn(this.t, { role: "button", name: "Trash", within: sidebar });
    const trash: Spec = { role: "region", name: "Trash" };
    if (!(await waitForSpec(this.t, trash, 10_000))) throw new Error("The Trash didn't open");
    const button: Spec = { role: "button", name: `Delete ${title} forever` };
    if (!(await waitForSpec(this.t, button, 10_000))) return false;
    const matches = await probe(this.t, "count", button);
    if (matches !== 1) throw new Error(`${matches} things in the Trash are named "${title}"; not deleting any of them for good`);
    await tapOn(this.t, button);
    const confirm: Spec = { role: "button", name: "Delete forever", within: { role: "dialog" } };
    await tapOn(this.t, confirm);
    return waitForGone(this.t, button, 10_000);
  }

  /**
   * Opens a note by its route (`/notes/<id>`), without typing anything; returns its
   * title as the field shows it. `timeoutMs` bounds the wait for it to open (longer
   * where the notebook may still be syncing onto the device).
   */
  async openNoteAt(route: string, timeoutMs = 20_000) {
    await this.t.goto(this.url(route));
    const state = await waitFor(() => this.state(), (value) => value?.signedIn === true, 30_000);
    if (!state?.signedIn) throw new Error(`Not signed in at ${state?.url ?? "the app"}`);
    if (!(await waitForSpec(this.t, titleField, timeoutMs))) throw new Error(`The note at ${route} didn't open within ${Math.round(timeoutMs / 1000)} s (no title field)`);
    await sleep(500);
    const title = (await probe(this.t, "value", titleField)) ?? "";
    await this.t.execute("document.activeElement && document.activeElement.blur && document.activeElement.blur(); return true;");
    await sleep(400);
    return title;
  }

  /**
   * Removes the note at `route` for good, whatever its title became (a title that
   * didn't take reads "Untitled"): to the Trash from its More menu, then deleted
   * from the Trash under the name the Trash gave it, read from the note's route
   * ("“Untitled 2” is in the Trash."): a name taken in the Trash gets a number, so
   * the title it had is not enough. Returns the title it had and its Trash name.
   */
  async removeNote(route: string, onToast?: () => Promise<void>) {
    const title = await this.openNoteAt(route);
    await this.deleteOpenNote(onToast);
    await sleep(1500);
    await this.t.goto(this.url(route));
    const notice: Spec = { selector: "p", hasText: "is in the Trash." };
    const text = await waitFor(() => probe(this.t, "value", notice), (value) => !!value, 20_000);
    const name = /^\u201c(.*)\u201d is in the Trash\.$/.exec(text ?? "")?.[1];
    if (name === undefined) throw new Error(`The note at ${route} didn't show as in the Trash (${JSON.stringify(text)})`);
    return { title, trashName: name, deleted: await this.deleteForever(name) };
  }

  /** Finds a note's row in the tree, scrolling the tree until it renders (the tree only renders rows in view). */
  async findRow(title: string) {
    const spec = treeRowOf(title);
    let previous: number | null = null;
    for (let attempt = 0; attempt < 200; attempt++) {
      const box = await probe(this.t, "locate", spec);
      if (box.found) {
        await probe(this.t, "reveal", spec);
        await sleep(200);
        return probe(this.t, "locate", spec);
      }
      const top = await probe(this.t, "scrollBy", notesNav, attempt === 0 ? -1_000_000 : 300);
      if (top === null || (attempt > 0 && top === previous)) break;
      previous = top;
      await sleep(120);
    }
    return null;
  }
}

/**
 * Keeps the keys typed right after a dialog opens for the text field it is
 * about to focus.
 *
 * Base UI moves focus into a dialog a frame after it mounts. Until then,
 * keystrokes land where focus was: lost on the page, or typed into the note
 * behind it. So from mount until focus is inside `popup`, a key pulls focus to
 * `field` first, and its character follows focus. Focus isn't moved at mount,
 * so the dialog still records where to return it on close.
 *
 * The key itself was aimed before focus moved, so the editor behind would
 * still act on it (Enter, Backspace, Tab): it is stopped before it gets
 * there, and sent again from `field`, so the dialog's own handlers act on it
 * as if it had been typed there (the palette's arrow keys and Enter). An
 * Enter nothing handled submits the field's form, as it would have; a Tab
 * stays on the field. Escape still reaches the dialog, shortcuts with a
 * modifier their listeners, and an IME's key its input; a composition
 * already under way is left where it is, since moving focus would break it.
 *
 * Returns the function that stops listening, which also happens once focus
 * is inside `popup`, or at the first key after the dialog has closed. Does
 * nothing when focus is already inside.
 */
export function claimTypeAhead(field: HTMLElement, popup: HTMLElement): () => void {
  if (popup.contains(document.activeElement)) return () => {};
  const claim = (event: KeyboardEvent) => {
    // Its own key, sent again below: never claimed twice, even if the field couldn't take focus.
    if (!event.isTrusted) return;
    if (event.isComposing || popup.contains(document.activeElement)) return;
    // Closed before focus ever came (Base UI keeps it mounted through its exit animation): the key is the page's.
    if (!popup.isConnected || popup.hasAttribute("data-closed")) return release();
    field.focus({ preventScroll: true });
    if (passesThrough(event)) return;
    event.stopPropagation();
    if (event.key === "Enter" || event.key === "Tab") event.preventDefault();
    const { key, code, location, repeat, shiftKey } = event;
    const again = new KeyboardEvent("keydown", { key, code, location, repeat, shiftKey, bubbles: true, cancelable: true, composed: true });
    const handled = !field.dispatchEvent(again);
    if (key === "Enter" && !handled && field instanceof HTMLInputElement) field.form?.requestSubmit();
  };
  const release = () => {
    document.removeEventListener("keydown", claim, true);
    popup.removeEventListener("focusin", release);
  };
  // On the document, in the capture phase: ahead of the editor and React, and after the input-modality tracker,
  // which still sees the key.
  document.addEventListener("keydown", claim, true);
  popup.addEventListener("focusin", release);
  return release;
}

const passesThrough = (event: KeyboardEvent) =>
  ["Escape", "Process", "Unidentified", "Dead"].includes(event.key) || event.ctrlKey || event.metaKey || event.altKey;

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The text field a dialog will focus when it opens (its first focusable
 * element, where Base UI puts focus by default), or `null` when that is
 * something else (a button, a read-only field).
 */
export function initialTextField(popup: HTMLElement): HTMLElement | null {
  const first = popup.querySelector<HTMLElement>(FOCUSABLE);
  if (!first || first.matches("[readonly]")) return null;
  if (first instanceof HTMLTextAreaElement) return first;
  if (first instanceof HTMLInputElement && !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"].includes(first.type)) return first;
  return null;
}

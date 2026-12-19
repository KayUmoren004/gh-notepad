let tracking = false;

/**
 * Marks the root element with how the member last acted: `data-input="keyboard"`
 * after a key press, `"pointer"` after a click or tap. Dialogs read it with
 * `in-data-[input=keyboard]:` and skip their animation, so what the keyboard
 * or the command palette opens or closes appears and goes at once.
 * Idempotent; does nothing on the server.
 */
export function trackInputModality() {
  if (typeof document === "undefined" || tracking) return;
  tracking = true;
  const root = document.documentElement;
  const mark = (input: "keyboard" | "pointer") => () => {
    if (root.dataset.input !== input) root.dataset.input = input;
  };
  document.addEventListener("keydown", mark("keyboard"), true);
  document.addEventListener("pointerdown", mark("pointer"), true);
}

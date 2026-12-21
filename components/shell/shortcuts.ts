"use client";

import { useEffect } from "react";

export interface Shortcuts {
  /** ⌥⌘N / Ctrl+Alt+N, which a browser tab leaves to the page; ⌘N / Ctrl+N too, which only the installed app gets. */
  newNote: () => void;
  /** ⌘\ / Ctrl+\. */
  toggleSidebar: () => void;
  /** ⌘K / Ctrl+K: the command palette, open or closed. */
  search: () => void;
}

/**
 * The shell's keyboard shortcuts, on the window so they work from the editor
 * too. Everything they do happens without animation: keyboard actions are
 * repeated all day, and motion would only make them feel slow.
 */
export function useShortcuts({ newNote, toggleSidebar, search }: Shortcuts) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.repeat || event.isComposing) return;
      if (event.altKey) {
        // By the key's place, since Option changes the character on a Mac. AltGr (Ctrl+Alt on Windows) types
        // letters such as ń on some layouts: those keep typing.
        if (event.code !== "KeyN" || event.getModifierState("AltGraph")) return;
        event.preventDefault();
        newNote();
        return;
      }
      const key = event.key.toLowerCase();
      const action = key === "n" ? newNote : key === "k" ? search : event.key === "\\" ? toggleSidebar : null;
      if (!action) return;
      event.preventDefault();
      action();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [newNote, toggleSidebar, search]);
}

"use client";

import { useCallback } from "react";
import { useDevicePreference } from "@/components/shell";

/**
 * How wide the note column is on this device. One choice for every note, kept
 * on the device and never synced; the widths are the `--container-note*`
 * tokens in `app/globals.css`. A phone's note fills the screen at any of them.
 */
export type NoteWidth = "default" | "mid" | "max";

export const NOTE_WIDTHS: readonly { value: NoteWidth; label: string; className: string }[] = [
  { value: "default", label: "Default", className: "max-w-note" },
  { value: "mid", label: "Mid", className: "max-w-note-mid" },
  { value: "max", label: "Max", className: "max-w-note-max" },
];

export function useNoteWidth(): [(typeof NOTE_WIDTHS)[number], (next: NoteWidth) => void] {
  const [stored, store] = useDevicePreference("note-width");
  const set = useCallback((next: NoteWidth) => store(next === "default" ? null : next), [store]);
  return [NOTE_WIDTHS.find((width) => width.value === stored) ?? NOTE_WIDTHS[0], set];
}

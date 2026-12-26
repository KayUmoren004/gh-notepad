"use client";

import { useCallback } from "react";
import { useDevicePreference } from "@/components/shell";

/**
 * Whether notes take the wide column (`max-w-note-wide`) on this device
 * instead of the centred reading column. One choice for every note, kept on
 * the device and never synced; it only shows where the window is wider than
 * the reading column.
 */
export function useFullWidth(): [boolean, (next: boolean) => void] {
  const [stored, store] = useDevicePreference("note-width");
  const set = useCallback((next: boolean) => store(next ? "full" : null), [store]);
  return [stored === "full", set];
}

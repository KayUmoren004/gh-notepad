"use client";

import { useEffect, useLayoutEffect, useState, type RefObject } from "react";

/** A motion token from `app/globals.css`. */
export type DurationToken = "--duration-press" | "--duration-fast" | "--duration-base" | "--duration-enter";

/** A duration token's value in milliseconds, as the page has it now; 0 when it can't be read. */
export function durationMs(token: DurationToken): number {
  if (typeof document === "undefined") return 0;
  const value = getComputedStyle(document.documentElement).getPropertyValue(token).trim();
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return 0;
  return value.endsWith("ms") ? amount : amount * 1000;
}

type Phase = "closed" | "entering" | "open" | "exiting";

/**
 * Keeps a surface mounted through its exit, and gives its entrance a first
 * frame to transition from. `exit` is the longest transition the surface runs
 * on its way out: it stays mounted that long (and a frame more). An `instant`
 * change (a keyboard action) skips both transitions.
 */
export function usePresence(open: boolean, instant: boolean, element: RefObject<HTMLElement | null>, exit: DurationToken) {
  const [phase, setPhase] = useState<Phase>(open ? "open" : "closed");
  const [wasOpen, setWasOpen] = useState(open);

  // `open` changed: the phase follows in this same render; an instant change skips the transition.
  if (open !== wasOpen) {
    setWasOpen(open);
    setPhase(open ? (instant ? "open" : "entering") : instant ? "closed" : "exiting");
  }

  // Entering: painted closed first, then let the transition bring it in.
  useLayoutEffect(() => {
    if (phase !== "entering") return;
    void element.current?.offsetWidth;
    const frame = requestAnimationFrame(() => setPhase("open"));
    return () => cancelAnimationFrame(frame);
  }, [phase, element]);

  useEffect(() => {
    if (phase !== "exiting") return;
    const timer = setTimeout(() => setPhase("closed"), durationMs(exit) + FRAME_MS);
    return () => clearTimeout(timer);
  }, [phase, exit]);

  return { mounted: phase !== "closed", shown: phase === "open" };
}

/** One frame at 60 Hz: the exit transition's last frame is painted before the surface goes. */
const FRAME_MS = 16;

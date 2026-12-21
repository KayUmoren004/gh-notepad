"use client";

import { useEffect } from "react";
import { DESKTOP } from "./media";

/**
 * Sets the page's `theme-color`, the colour Android Chrome paints its toolbar
 * and Safari tints the status bar with, to the colour at the top of the screen
 * shown: `phone` below `DESKTOP`, `desktop` from there up. While the calling
 * component is mounted; the root layout's colour comes back once it goes.
 * Changing the meta tag's content is what both browsers follow live; the
 * installed app's manifest colours (app/manifest.ts) don't change.
 */
export function useThemeColor({ phone, desktop }: { phone: string; desktop: string }) {
  useEffect(() => {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (!meta) return;
    const before = meta.content;
    const media = window.matchMedia(DESKTOP);
    const apply = () => {
      meta.content = media.matches ? desktop : phone;
    };
    apply();
    media.addEventListener("change", apply);
    return () => {
      media.removeEventListener("change", apply);
      meta.content = before;
    };
  }, [phone, desktop]);
}

"use client";

import type { CSSProperties } from "react";
import { Toaster as Sonner, type ToasterProps } from "sonner";

const FINE_POINTER = "(hover: hover) and (pointer: fine)";

/**
 * Hover styles apply to fine pointers only, here as everywhere (a tap must
 * not leave a hover state behind). Sonner injects its stylesheet when it is
 * imported, with a few `:hover` rules (its close button's) that aren't
 * gated; this moves them inside the fine-pointer media query.
 */
function gateSonnerHoverRules() {
  if (typeof document === "undefined") return;
  for (const sheet of document.styleSheets) {
    if (!sheet.ownerNode?.textContent?.includes("[data-sonner-toaster]")) continue;
    for (let index = sheet.cssRules.length - 1; index >= 0; index--) {
      const rule = sheet.cssRules[index];
      if (!(rule instanceof CSSStyleRule) || !rule.selectorText.includes(":hover")) continue;
      const text = rule.cssText;
      sheet.deleteRule(index);
      sheet.insertRule(`@media ${FINE_POINTER} { ${text} }`, index);
    }
  }
}
gateSonnerHoverRules();

/**
 * The app's one toaster, mounted in the root layout. Sonner's own motion is
 * kept as it is: toasts rise from the bottom edge and leave by it, their CSS
 * transitions retarget when interrupted (a new toast mid-animation), a swipe
 * down dismisses them on touch, and reduced motion turns the movement off.
 * Only the colours come from the theme's tokens.
 */
export function Toaster(props: ToasterProps) {
  return (
    <Sonner
      theme="dark"
      position="bottom-center"
      // Clear of the home indicator on phones.
      mobileOffset={{ bottom: "calc(1rem + env(safe-area-inset-bottom))" }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as CSSProperties
      }
      // Sonner sets its own font stack on the list; the app's wins.
      className="font-sans!"
      {...props}
    />
  );
}

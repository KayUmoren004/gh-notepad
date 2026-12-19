import localFont from "next/font/local";

/**
 * Geist Mono, as `geist/font/mono` declares it but not preloaded: code
 * blocks, source mode and key hints use it, the landing page hardly at all,
 * so no page waits on it. It swaps in once loaded.
 */
export const GeistMono = localFont({
  src: "../node_modules/geist/dist/fonts/geist-mono/GeistMono-Variable.woff2",
  variable: "--font-geist-mono",
  preload: false,
  adjustFontFallback: false,
  fallback: ["ui-monospace", "SFMono-Regular", "Roboto Mono", "Menlo", "Monaco", "Liberation Mono", "DejaVu Sans Mono", "Courier New", "monospace"],
  weight: "100 900",
});

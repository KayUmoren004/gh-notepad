/**
 * The palette for what can't read CSS variables: the viewport's `themeColor`
 * (app/layout.tsx) and the screens' own (`useThemeColor` in components/shell), the web app manifest (app/manifest.ts) and the link-preview
 * image (app/opengraph-image.tsx). The values repeat the tokens of the same
 * names in app/globals.css; change them together.
 */
export const themeColors = {
  background: "#191817",
  /** The phone's home screen (the sidebar), which `useThemeColor` gives the browser's toolbar there. */
  sidebar: "#1f1e1c",
  foreground: "#e7e4df",
  card: "#1f1e1c",
  muted: "#2a2826",
  mutedForeground: "#9d9890",
  border: "#2f2d2a",
  input: "#3a3733",
} as const;

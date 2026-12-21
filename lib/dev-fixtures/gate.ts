import "server-only";
import { cookies } from "next/headers";
import { isUiStateName, type UiStateName } from "./states";

/** The cookie the data toggle writes: which fixture state `/notes` shows in place of the member's notebooks. */
export const UI_STATE_COOKIE = "dev-ui-state";

/**
 * Whether development-only tools exist in this process: in `next dev`, and in a
 * production build only with `ENABLE_DEV_ROUTES=1` (the Playwright run), the
 * same gate as the `/dev` pages. Anywhere else the data toggle and its fixtures
 * can't be reached, whatever cookie a browser sends.
 *
 * Deliberately stricter than the share store's memory-store gate
 * (`lib/share-store/index.ts`), which lets any `NODE_ENV` but `production`
 * through: under Vitest (`NODE_ENV=test`) or with no `NODE_ENV` the dev tools
 * are off, while sharing still works from memory.
 */
export function devToolsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV === "development" || env.ENABLE_DEV_ROUTES === "1";
}

/**
 * The data toggle as the server sees it for this request: `null` when dev
 * tools are off. `shown` says whether to render the toggle: always under
 * `next dev`, and in a gated production build only once a state is chosen
 * (so end-to-end runs that don't use it never see it).
 */
export async function devDataToggle(): Promise<{ state: UiStateName | null; shown: boolean } | null> {
  if (!devToolsEnabled()) return null;
  const value = (await cookies()).get(UI_STATE_COOKIE)?.value;
  const state = isUiStateName(value) ? value : null;
  return { state, shown: process.env.NODE_ENV === "development" || state !== null };
}

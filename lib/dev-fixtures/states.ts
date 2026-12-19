import type { Account } from "@/lib/device-store";

/**
 * The data states the development-only toggle switches between (ticket #19,
 * break-ui), by name, and the device account each opens its store under. Kept
 * apart from the fixture data so the app can render the toggle without
 * loading the fixtures.
 */
export const UI_STATES = ["demo", "worst", "empty", "one", "thousand"] as const;
export type UiStateName = (typeof UI_STATES)[number];

export const UI_STATE_LABELS: Record<UiStateName, string> = {
  demo: "Demo data",
  worst: "Worst case",
  empty: "Empty",
  one: "One",
  thousand: "1,000 notes",
};

export function isUiStateName(value: unknown): value is UiStateName {
  return typeof value === "string" && (UI_STATES as readonly string[]).includes(value);
}

/**
 * The device account each fixture state opens its store under: negative ids
 * GitHub never gives out, and logins of their own, so a fixture's database and
 * device keys can never be the member's. The worst case's login is as long as
 * GitHub allows (39 characters).
 */
export const FIXTURE_ACCOUNTS: Record<UiStateName, Account> = {
  demo: { id: -1, login: "dev-demo" },
  worst: { id: -2, login: "dev-worst-a-very-long-login-for-testing" },
  empty: { id: -3, login: "dev-empty" },
  one: { id: -4, login: "dev-one" },
  thousand: { id: -5, login: "dev-thousand" },
};

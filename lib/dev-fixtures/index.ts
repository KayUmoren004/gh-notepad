/**
 * Development-only data fixtures (ticket #19): the states the data toggle on
 * `/notes` switches between, and a `Remote` that serves them to the sync
 * engine in place of GitHub. Loaded only behind the dev gate, as its own
 * chunk; never part of what a production deployment runs.
 */
export { createFixtureRemote, fixtureSha } from "./fixture-remote";
export { FIXTURE_ACCOUNTS, isUiStateName, UI_STATE_LABELS, UI_STATES, type UiStateName } from "./states";
export { uiState, type FixtureNotebook, type SeedCommit, type UiState } from "./ui-states";

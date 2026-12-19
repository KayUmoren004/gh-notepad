"use client";

import { UI_STATE_LABELS, UI_STATES, type UiStateName } from "@/lib/dev-fixtures/states";

/** The cookie the server reads (`lib/dev-fixtures/gate.ts`); kept here as a literal so the gate's server-only module stays out of the client. */
const UI_STATE_COOKIE = "dev-ui-state";

/**
 * Development only (ticket #19): switches `/notes` between the member's own
 * notebooks and the fixture states, for checking layouts against worst-case
 * data. The choice is a cookie, so it survives in-app navigation and reloads;
 * switching reloads the page. Rendered only behind the dev gate.
 */
export function DevDataToggle({ state }: { state: UiStateName | null }) {
  function choose(next: string) {
    document.cookie =
      next === ""
        ? `${UI_STATE_COOKIE}=; path=/; max-age=0; samesite=lax`
        : `${UI_STATE_COOKIE}=${next}; path=/; max-age=31536000; samesite=lax`;
    location.reload();
  }

  return (
    <label className="fixed top-0 left-1/2 z-60 flex -translate-x-1/2 items-center gap-1 rounded-b-md border border-t-0 bg-popover/90 px-2 py-0.5 font-mono text-xs text-muted-foreground shadow-sm">
      <span>dev</span>
      <select
        aria-label="Data"
        data-dev-data-toggle
        value={state ?? ""}
        onChange={(event) => choose(event.target.value)}
        className="bg-transparent font-mono text-xs text-foreground outline-none"
      >
        <option value="">Real data</option>
        {UI_STATES.map((name) => (
          <option key={name} value={name}>
            {UI_STATE_LABELS[name]}
          </option>
        ))}
      </select>
    </label>
  );
}

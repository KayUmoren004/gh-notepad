import type { RepoSeed } from "./state";

/**
 * What makes a seeded repository a shared notebook as the app creates it: the
 * notebook topic, and the description the app gives it, which is all GitHub
 * shows an invitee of a repository before they accept (ADR 0005). Spread it
 * into `addRepo`. Kept apart from the app's own constant on purpose, so a test
 * notices if the app starts naming its notebooks differently.
 */
export const SHARED_NOTEBOOK = {
  description: "A shared notebook, kept by gh-notepad",
  topics: ["gh-notepad-notebook"],
} satisfies Pick<RepoSeed, "description" | "topics">;

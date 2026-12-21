import { describe, expect, it } from "vitest";
import type { SyncRecord } from "@/lib/device-store";
import { reconcile } from "./reconcile";

const SHARE = "AAAAAAAAAAAAAAAAAAAAAA";
const note = (id: string, share: string | null) => `---\nid: ${id}\n${share ? `share: ${share}\n` : ""}---\nBody of ${id}\n`;
const ids = { fallback: (path: string) => `fallback-${path}`, random: () => crypto.randomUUID() };

/** A note this device and the notebook agree on, as sync sees it. */
const agreed = (id: string, path: string, text: string, sha: string): SyncRecord => ({
  id,
  path,
  text,
  revision: 1,
  base: { path, text, sha },
  dirty: false,
  deleted: false,
});

// Two notes carrying one share id, both already known here as carrying it: neither keeps it (see `shareKeepers`), so
// the pull takes it out of both. Neither may bring back a note this device deleted for good meanwhile (at the
// interface: share.test.ts, "keeps a note deleted for good deleted when it and another note both carry the link it had").
describe("reconciling notes that carry one share id", () => {
  it("sends no change for a note deleted here whose agreed version is unchanged, so its deletion still goes out", () => {
    const kept = agreed("kept", "A.md", note("kept", SHARE), "1".repeat(40));
    const deleted = { ...agreed("gone", "B.md", note("gone", SHARE), "2".repeat(40)), deleted: true };

    const { changes } = reconcile([kept, deleted], [kept.base!, deleted.base!], ids);

    expect(changes.map((change) => change.id)).toEqual(["kept"]);
  });
});

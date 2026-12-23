import type { Table } from "dexie";
import type { NotepadDatabase } from "./database";

/**
 * The journal: every change made on this device (the UI's intent-level
 * operations, and dismissing a conflict notice) is also kept in localStorage
 * until IndexedDB has it, so an edit the page shows survives a navigation,
 * reload or tab close straight after it whatever the browser does with
 * IndexedDB as the page goes. Safari on iOS loses even a committed transaction
 * the page began in `pagehide`; localStorage writes are synchronous and
 * survive the page in every browser.
 *
 * - Only marks made inside `local` are journalled. What the sync engine writes
 *   (pulls, a push's agreed versions, heads, purges) is not: losing it costs
 *   only another pull, and journalling a first sync of a thousand notes would
 *   mean a thousand synchronous writes of whole notes, and the quota.
 * - A sync write to a row with an entry leaves the entry alone: the write
 *   carries the row as it is, edit included, so the entry goes only once that
 *   write (or any later one of the row) completes.
 * - A change is journalled before the task that made it ends (a microtask
 *   later, so a burst of changes is one write per row), and at once when the
 *   write-behind flushes, before it takes its rows.
 * - An entry is the row's whole state (or its deletion), under one key per
 *   row: `notepad-journal:<GitHub id>:<table>:<row key>`, scoped to the
 *   account as its database is. It is removed once a write carrying exactly
 *   that state completes.
 * - Opening the store replays what is left into IndexedDB before reading it:
 *   a note only over an older revision. Then the entries go.
 * - A row whose entry localStorage refuses (full, or blocked) loses its older
 *   entry too, so no stale state comes back: that row rests on IndexedDB
 *   alone, as before the journal. Attachments are never journalled (their
 *   bytes are Blobs); they rest on IndexedDB alone.
 */

/** What a row's entry holds: its state to put, or the primary key to delete. */
type Entry = { put: unknown } | { delete: unknown };

/** A table's side of the journal, which its queue tells of every mark. */
export interface TableJournal {
  /** The row under `key` is to be written as `row()` returns it, then. */
  put: (key: string, row: () => unknown) => void;
  /** The row under `key` is to be deleted, by its primary key. */
  remove: (key: string, primaryKey: unknown) => void;
  /** The entries now journalled for `keys`, to hand back to `written` once a write of their rows as they are now completes. */
  current: (keys: Iterable<string>) => JournalledEntries;
}

/** Entries as journalled when a write took its rows: storage key and text. */
export type JournalledEntries = ReadonlyArray<readonly [string, string]>;

export interface Journal {
  table: (name: string) => TableJournal;
  /** Runs `change`, journalling the marks it makes: a change made on this device. */
  local: <T>(change: () => T) => T;
  /** Journals every change marked so far, at once. */
  write: () => void;
  /** Removes the entries a completed write carried, unless they changed since. */
  written: (entries: JournalledEntries) => void;
}

/** The journal's keys for an account start with this. */
export function journalPrefix(accountId: number): string {
  return `notepad-journal:${accountId}:`;
}

/** A journal that keeps nothing: where localStorage is missing or blocked. */
const noJournal: Journal = {
  table: () => ({ put: () => {}, remove: () => {}, current: () => [] }),
  local: (change) => change(),
  write: () => {},
  written: () => {},
};

export function createJournal(storage: Storage | undefined, accountId: number): Journal {
  if (!storage) return noJournal;
  const prefix = journalPrefix(accountId);
  /** Entries to journal, by storage key: the latest mark wins. */
  const pending = new Map<string, () => Entry | undefined>();
  /** What this page last journalled, by storage key. */
  const journalled = new Map<string, string>();
  let queued = false;
  /** How deep inside `local` this is: marks are journalled only inside. */
  let localDepth = 0;

  function mark(storageKey: string, entry: () => Entry | undefined) {
    if (localDepth === 0) return;
    pending.set(storageKey, entry);
    if (queued) return;
    queued = true;
    queueMicrotask(write);
  }

  function write() {
    queued = false;
    for (const [storageKey, entry] of pending) {
      const value = entry();
      if (value === undefined) {
        // Gone from memory unmarked: no write will carry it either.
        forget(storageKey);
        continue;
      }
      const text = JSON.stringify(value);
      if (journalled.get(storageKey) === text) continue;
      try {
        storage!.setItem(storageKey, text);
        journalled.set(storageKey, text);
      } catch {
        // Full or blocked: this row rests on IndexedDB alone, and an older entry must not come back in its place.
        forget(storageKey);
      }
    }
    pending.clear();
  }

  function forget(storageKey: string) {
    journalled.delete(storageKey);
    try {
      storage!.removeItem(storageKey);
    } catch {
      // Blocked: there is nothing it could have kept.
    }
  }

  return {
    table: (name) => {
      const keyOf = (key: string) => `${prefix}${name}:${encodeURIComponent(key)}`;
      return {
        put: (key, row) =>
          mark(keyOf(key), () => {
            const current = row();
            return current === undefined ? undefined : { put: current };
          }),
        remove: (key, primaryKey) => mark(keyOf(key), () => ({ delete: primaryKey })),
        current: (keys) =>
          [...keys].flatMap((key) => {
            const text = journalled.get(keyOf(key));
            return text === undefined ? [] : [[keyOf(key), text] as const];
          }),
      };
    },
    local: (change) => {
      localDepth++;
      try {
        return change();
      } finally {
        localDepth--;
      }
    },
    write,
    written: (entries) => {
      for (const [storageKey, text] of entries) {
        // Journalled again since (a later change, or another tab's): that entry waits for its own write.
        if (journalled.get(storageKey) !== text) continue;
        journalled.delete(storageKey);
        try {
          if (storage.getItem(storageKey) === text) storage.removeItem(storageKey);
        } catch {
          // Blocked since: nothing to remove.
        }
      }
    },
  };
}

/**
 * Writes what the account's journal holds into its database, a note only over
 * an older revision, then removes the entries it wrote. Corrupt entries go.
 */
export async function replayJournal(db: NotepadDatabase, storage: Storage | undefined, accountId: number): Promise<void> {
  if (!storage) return;
  const prefix = journalPrefix(accountId);
  const found: { storageKey: string; text: string; table: Table; entry: Entry }[] = [];
  const corrupt: string[] = [];
  try {
    for (let i = 0; i < storage.length; i++) {
      const storageKey = storage.key(i);
      if (!storageKey?.startsWith(prefix)) continue;
      const text = storage.getItem(storageKey);
      const name = storageKey.slice(prefix.length).split(":")[0];
      const table = db.tables.find((candidate) => candidate.name === name);
      const entry = text === null ? undefined : parseEntry(text);
      if (text === null || !table || !entry) corrupt.push(storageKey);
      else found.push({ storageKey, text, table, entry });
    }
  } catch {
    return; // Blocked: there is no journal to replay.
  }
  for (const storageKey of corrupt) storage.removeItem(storageKey);
  if (found.length === 0) return;

  const tables = [...new Set(found.map(({ table }) => table))];
  await db.transaction("rw", tables, async () => {
    for (const { table, entry } of found) {
      if ("delete" in entry) {
        await table.delete(entry.delete as never);
        continue;
      }
      if (table === db.notes) {
        const row = entry.put as { key: string; revision: number };
        const stored = await db.notes.get(row.key);
        // Another tab's edit since, which IndexedDB already has.
        if (stored && stored.revision > row.revision) continue;
      }
      await table.put(entry.put);
    }
  });
  for (const { storageKey, text } of found) {
    if (storage.getItem(storageKey) === text) storage.removeItem(storageKey);
  }
}

/** Removes every entry in the account's journal. */
export function clearJournal(storage: Storage | undefined, accountId: number): void {
  if (!storage) return;
  const prefix = journalPrefix(accountId);
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(prefix)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}

function parseEntry(text: string): Entry | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    if ("put" in value && typeof value.put === "object" && value.put !== null) return { put: value.put };
    if ("delete" in value && value.delete !== undefined) return { delete: value.delete };
  } catch {
    // Not JSON: not an entry.
  }
  return undefined;
}

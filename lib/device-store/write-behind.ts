import type { Table } from "dexie";
import type { NotepadDatabase } from "./database";
import type { Journal, JournalledEntries, TableJournal } from "./journal";

/**
 * Write-behind persistence: the store changes its rows in memory at once and
 * marks them in a table's queue; a short trailing write (or `flush`) copies
 * every marked row to IndexedDB in one transaction. A failed write keeps
 * everything marked and tries again; nothing in memory is lost.
 *
 * A write must land even when it is the last thing a page does: `flush` runs
 * from `pagehide` and `visibilitychange`, and the browser aborts any
 * transaction the page hasn't committed once it is torn down (Chromium does on
 * every reload). An IndexedDB transaction otherwise commits on its own only
 * after its requests have answered, a round trip the page no longer gets. So
 * `flush` starts its transaction, issues every request and calls `commit()`
 * before it returns, without waiting for a write before it (IndexedDB runs
 * overlapping read-write transactions in the order they began), and uses the
 * connection directly: Dexie would issue the requests a promise later.
 *
 * Safari on iOS can lose even a committed transaction as the page goes, so
 * the marks of changes made on this device are also kept in the journal
 * (`journal.ts`) until a write carrying their rows completes: `flush` journals
 * what is marked before it takes its rows.
 */

/** A table's marks: rows to write, and rows to delete from IndexedDB. */
export interface TableQueue<PrimaryKey> {
  /** Marks the row under `key` to be written, and no longer to be deleted. */
  put: (key: string) => void;
  /** Marks the row under `key` to be deleted, by its IndexedDB primary key, and no longer to be written. */
  remove: (key: string, primaryKey: PrimaryKey) => void;
}

/** One table's share of a write: what to write, how to put the marks back if it fails, what to say once it lands. */
interface Pass {
  empty: boolean;
  /** Issues the table's requests in `transaction`, at once. */
  write: (transaction: IDBTransaction) => void;
  restore: () => void;
  written: () => void;
  /** The journal entries this pass carries, removed once it lands. */
  journalled: JournalledEntries;
}

/** A queue the write-behind can take a pass from. */
export interface QueuedTable<PrimaryKey> extends TableQueue<PrimaryKey> {
  readonly table: Table;
  take: () => Pass;
}

export interface TableSpec<Row, PrimaryKey> {
  table: Table<Row, PrimaryKey>;
  /** The row now in memory under `key`, or nothing once it is gone. */
  row: (key: string) => Row | undefined;
  /** The in-memory key of a row. */
  keyOf: (row: Row) => string;
  /**
   * Deletes go before puts: for a table whose rows move between keys (a
   * renamed folder), so a row put back under a key it left survives the write.
   */
  deleteFirst?: boolean;
  /** Hears the rows a write stored, as copied when it began. */
  onWritten?: (rows: Row[]) => void;
  /** Keeps every mark until a write carrying it lands; none for a table whose rows can't be journalled (Blobs). */
  journal?: TableJournal;
}

export function queueTable<Row, PrimaryKey>({ table, row, keyOf, deleteFirst = false, onWritten, journal }: TableSpec<Row, PrimaryKey>): QueuedTable<PrimaryKey> {
  const put = new Set<string>();
  const removed = new Map<string, PrimaryKey>();
  return {
    table: table as unknown as Table,
    put: (key) => {
      put.add(key);
      removed.delete(key);
      journal?.put(key, () => row(key));
    },
    remove: (key, primaryKey) => {
      put.delete(key);
      removed.set(key, primaryKey);
      journal?.remove(key, primaryKey);
    },
    take: () => {
      const rows = [...put].flatMap((key) => {
        const current = row(key);
        return current ? [{ ...current }] : [];
      });
      const deletions = [...removed];
      const journalled = journal?.current([...put, ...removed.keys()]) ?? [];
      put.clear();
      removed.clear();
      return {
        empty: rows.length === 0 && deletions.length === 0,
        write: (transaction) => {
          // Requests in one transaction run in the order they were made.
          const store = transaction.objectStore(table.name);
          const deletes = () => {
            for (const [, primaryKey] of deletions) store.delete(primaryKey as IDBValidKey);
          };
          if (deleteFirst) deletes();
          for (const copy of rows) store.put(copy);
          if (!deleteFirst) deletes();
        },
        restore: () => {
          for (const copy of rows) put.add(keyOf(copy));
          // A row put back in memory since (and perhaps written by a later write) stays.
          for (const [key, primaryKey] of deletions) if (!put.has(key) && row(key) === undefined) removed.set(key, primaryKey);
        },
        written: () => onWritten?.(rows),
        journalled,
      };
    },
  };
}

export interface WriteBehind {
  /** Starts the trailing write, unless one is already waiting. */
  schedule: () => void;
  /**
   * Writes everything marked now, committed before it returns; resolves once
   * it (and any write before it) is done.
   */
  flush: () => Promise<void>;
}

/** Write-behind over `tables`, written in this order in one transaction, `delayMs` after the first change. */
export function createWriteBehind(
  db: NotepadDatabase,
  tables: readonly QueuedTable<never>[],
  { delayMs, journal }: { delayMs: number; journal: Journal },
): WriteBehind {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> = Promise.resolve();
  const names = tables.map((queue) => queue.table.name);

  function schedule() {
    timer ??= setTimeout(() => void flush(), delayMs);
  }

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    // The journal first, so each pass knows which entries it carries.
    journal.write();
    const passes = tables.map((queue) => queue.take());
    if (passes.every((pass) => pass.empty)) return writing;

    const written = commit(db, names, passes).then(
      () => {
        for (const pass of passes) {
          pass.written();
          journal.written(pass.journalled);
        }
      },
      (error: unknown) => {
        // Keep everything marked and try again; nothing in memory is lost.
        for (const pass of passes) pass.restore();
        schedule();
        console.error("Saving to this device failed; retrying", error);
      },
    );
    writing = Promise.all([writing, written]).then(() => undefined);
    return writing;
  }

  return { schedule, flush };
}

/**
 * Writes `passes` in one read-write transaction, committed before this
 * returns while the database is open (it always is but for a moment after
 * another tab upgraded it); resolves once the transaction completes.
 */
function commit(db: NotepadDatabase, names: string[], passes: Pass[]): Promise<void> {
  if (!db.isOpen()) return db.open().then(() => commit(db, names, passes));
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction | undefined;
    try {
      transaction = db.backendDB().transaction(names, "readwrite");
      for (const pass of passes) pass.write(transaction);
      // Not in every browser (Safari before 15): there it commits on its own, as before.
      transaction.commit?.();
    } catch (error) {
      try {
        transaction?.abort();
      } catch {
        // Already finished.
      }
      reject(error);
      return;
    }
    const started = transaction;
    started.oncomplete = () => resolve();
    started.onabort = () => reject(started.error ?? new DOMException("The write was aborted", "AbortError"));
  });
}

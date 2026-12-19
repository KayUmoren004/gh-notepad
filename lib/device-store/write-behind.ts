import type { Table } from "dexie";
import type { NotepadDatabase } from "./database";

/**
 * Write-behind persistence: the store changes its rows in memory at once and
 * marks them in a table's queue; a short trailing write (or `flush`) copies
 * every marked row to IndexedDB in one transaction. A failed write keeps
 * everything marked and tries again; nothing in memory is lost.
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
  write: () => Promise<void>;
  restore: () => void;
  written: () => void;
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
}

export function queueTable<Row, PrimaryKey>({ table, row, keyOf, deleteFirst = false, onWritten }: TableSpec<Row, PrimaryKey>): QueuedTable<PrimaryKey> {
  const put = new Set<string>();
  const removed = new Map<string, PrimaryKey>();
  return {
    table: table as unknown as Table,
    put: (key) => {
      put.add(key);
      removed.delete(key);
    },
    remove: (key, primaryKey) => {
      put.delete(key);
      removed.set(key, primaryKey);
    },
    take: () => {
      const rows = [...put].flatMap((key) => {
        const current = row(key);
        return current ? [{ ...current }] : [];
      });
      const deletions = [...removed];
      put.clear();
      removed.clear();
      const deletes = async () => {
        if (deletions.length > 0) await table.bulkDelete(deletions.map(([, primaryKey]) => primaryKey));
      };
      return {
        empty: rows.length === 0 && deletions.length === 0,
        write: async () => {
          if (deleteFirst) await deletes();
          if (rows.length > 0) await table.bulkPut(rows);
          if (!deleteFirst) await deletes();
        },
        restore: () => {
          for (const copy of rows) put.add(keyOf(copy));
          for (const [key, primaryKey] of deletions) removed.set(key, primaryKey);
        },
        written: () => onWritten?.(rows),
      };
    },
  };
}

export interface WriteBehind {
  /** Starts the trailing write, unless one is already waiting. */
  schedule: () => void;
  /** Writes everything marked now; resolves once it (and any write before it) is done. */
  flush: () => Promise<void>;
}

/** Write-behind over `tables`, written in this order in one transaction, `delayMs` after the first change. */
export function createWriteBehind(db: NotepadDatabase, tables: readonly QueuedTable<never>[], { delayMs }: { delayMs: number }): WriteBehind {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> = Promise.resolve();

  function schedule() {
    timer ??= setTimeout(() => void flush(), delayMs);
  }

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    const passes = tables.map((queue) => queue.take());
    if (passes.every((pass) => pass.empty)) return writing;

    writing = writing.then(async () => {
      try {
        await db.transaction(
          "rw",
          tables.map((queue) => queue.table),
          async () => {
            for (const pass of passes) await pass.write();
          },
        );
      } catch (error) {
        // Keep everything marked and try again; nothing in memory is lost.
        for (const pass of passes) pass.restore();
        schedule();
        console.error("Saving to this device failed; retrying", error);
        return;
      }
      for (const pass of passes) pass.written();
    });
    return writing;
  }

  return { schedule, flush };
}

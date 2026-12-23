import { folderOfPath, isTrashPath, readNote, titleOfPath, type NoteFields } from "@/lib/notebook-format";
import type { AttachmentRow, ConflictRow, FolderRow, NotebookRow, NoteRow, NotepadDatabase } from "./database";
import type { Conflict, DeviceState, FailedAttachment, Folder, FolderMove, Note, Notebook } from "./types";
import type { Journal } from "./journal";
import { createWriteBehind, queueTable } from "./write-behind";

/**
 * The device store's memory: every row it holds, the state the UI reads, and
 * the changes both of its sides make alike (publishing new views, marking rows
 * for the trailing write, dropping notes and folders for good). The UI's
 * intent operations (`store.ts`) and the sync engine's side (`ledger.ts`) are
 * built on it.
 */

/** A note as the store holds it. */
export interface Entry {
  row: NoteRow;
  /** The revision IndexedDB holds. */
  persisted: number;
  /** Parsed `row.text`, kept until the text changes. */
  parsed: { text: string; fields: NoteFields };
}

/** A file in a notebook: how attachments and folders kept on their own are found. */
export interface NotebookPath {
  notebook: string;
  path: string;
}

/** The in-memory key of an attachment or folder row. */
export function rowKey({ notebook, path }: NotebookPath): string {
  return `${notebook}\u0000${path}`;
}

export function parse(text: string): Entry["parsed"] {
  return { text, fields: readNote(text) };
}

export function isDirty(row: NoteRow): boolean {
  return row.base === null || row.base.path !== row.path || row.base.text !== row.text;
}

export type DeviceMemory = ReturnType<typeof createDeviceMemory>;

export function createDeviceMemory(
  db: NotepadDatabase,
  rows: { notes: NoteRow[]; notebooks: NotebookRow[]; attachments: AttachmentRow[]; folders: FolderRow[]; conflicts: ConflictRow[] },
  { writeDelayMs, journal }: { writeDelayMs: number; journal: Journal },
) {
  const entries = new Map<string, Entry>();
  for (const row of rows.notes) entries.set(row.key, { row, persisted: row.revision, parsed: parse(row.text) });
  const notebooks = new Map<string, NotebookRow>(rows.notebooks.map((row) => [row.id, row]));
  const attachments = new Map<string, AttachmentRow>(rows.attachments.map((row) => [rowKey(row), row]));
  const folders = new Map<string, FolderRow>(rows.folders.map((row) => [rowKey(row), row]));
  /** Folders renamed or moved since the last push, by notebook; only for naming that push. */
  const folderMoves = new Map<string, FolderMove[]>();
  /** Conflict notices by copy id, oldest first. */
  const conflicts = new Map<string, ConflictRow>([...rows.conflicts].sort((a, b) => a.order - b.order).map((row) => [row.copyId, row]));
  let conflictViews: readonly Conflict[] = conflictList();

  const listeners = new Set<() => void>();
  let state: DeviceState = {
    notes: new Map([...entries].filter(([, entry]) => !entry.row.deleted).map(([key, entry]) => [key, view(entry)])),
    notebooks: notebookViews(notebooks),
    folders: folderViews(),
    edits: 0,
    failedAttachments: failedAttachments(attachments),
  };

  const queues = {
    notes: queueTable({
      table: db.notes,
      journal: journal.table(db.notes.name),
      row: (key) => entries.get(key)?.row,
      keyOf: (row) => row.key,
      onWritten: (rows) => {
        const saved: string[] = [];
        for (const row of rows) {
          const entry = entries.get(row.key);
          if (entry && row.revision > entry.persisted) {
            entry.persisted = row.revision;
            saved.push(row.key);
          }
        }
        if (saved.length > 0) publish(saved);
      },
    }),
    notebooks: queueTable({ table: db.notebooks, journal: journal.table(db.notebooks.name), row: (id) => notebooks.get(id), keyOf: (row) => row.id }),
    // Never journalled: their bytes are Blobs, which localStorage can't hold.
    attachments: queueTable({ table: db.attachments, row: (key) => attachments.get(key), keyOf: rowKey }),
    // A renamed folder's row moves to a new key: the old one is deleted before the new one is put.
    folders: queueTable({ table: db.folders, journal: journal.table(db.folders.name), row: (key) => folders.get(key), keyOf: rowKey, deleteFirst: true }),
    conflicts: queueTable({
      table: db.conflicts,
      journal: journal.table(db.conflicts.name),
      row: (copyId) => conflicts.get(copyId),
      keyOf: (row) => row.copyId,
    }),
  };
  const { schedule, flush } = createWriteBehind(db, [queues.notes, queues.notebooks, queues.attachments, queues.folders, queues.conflicts], {
    delayMs: writeDelayMs,
    journal,
  });

  /** The notices shown: those whose conflict copy is a note outside the Trash. One whose copy is in the Trash waits there, shown again if it is restored. */
  function conflictList(): Conflict[] {
    return [...conflicts.values()]
      .filter((row) => {
        const copy = entries.get(row.copyId)?.row;
        return copy !== undefined && !copy.deleted && !isTrashPath(copy.path);
      })
      .map(({ notebook, noteId, copyId, title }) => ({ notebook, noteId, copyId, title }));
  }

  /** Lists the notices shown again, keeping the same array while they are the same. */
  function refreshConflictViews() {
    const next = conflictList();
    const same = next.length === conflictViews.length && next.every((conflict, index) => conflict.copyId === conflictViews[index].copyId);
    if (!same) conflictViews = next;
  }

  /** Keeps notices for `found`, after the ones already kept. */
  function addConflicts(found: readonly Conflict[]) {
    if (found.length === 0) return;
    let order = Math.max(0, ...[...conflicts.values()].map((row) => row.order));
    for (const { notebook, noteId, copyId, title } of found) {
      conflicts.set(copyId, { notebook, noteId, copyId, title, order: ++order });
      queues.conflicts.put(copyId);
    }
    refreshConflictViews();
    schedule();
  }

  /** Drops the notices under `copyIds`; `false` when there were none. */
  function dropConflicts(copyIds: Iterable<string>): boolean {
    let dropped = false;
    for (const copyId of copyIds) {
      if (!conflicts.delete(copyId)) continue;
      queues.conflicts.remove(copyId, copyId);
      dropped = true;
    }
    if (!dropped) return false;
    refreshConflictViews();
    schedule();
    return true;
  }

  function folderViews(): Map<string, Folder> {
    return new Map(
      [...folders]
        .filter(([, row]) => !row.deleted)
        .map(([key, row]) => [
          key,
          { notebook: row.notebook, path: row.path, synced: row.base === row.path, trashed: isTrashPath(row.path) ? (row.trashed ?? "") : null },
        ]),
    );
  }

  /** Publishes new views of the changed notes (and of the notebooks, folders or attachments, when they changed), then tells subscribers. */
  function publish(
    changed: Iterable<string>,
    edits = 0,
    { attachments: attachmentsChanged = false, notebooksChanged = false, folders: foldersChanged = false } = {},
  ) {
    const notes = new Map(state.notes);
    for (const key of changed) {
      const entry = entries.get(key);
      if (entry && !entry.row.deleted) notes.set(key, view(entry));
      else notes.delete(key);
    }
    state = {
      notes,
      notebooks: notebooksChanged ? notebookViews(notebooks) : state.notebooks,
      folders: foldersChanged ? folderViews() : state.folders,
      edits: state.edits + edits,
      failedAttachments: attachmentsChanged ? failedAttachments(attachments) : state.failedAttachments,
    };
    for (const listener of [...listeners]) listener();
  }

  /**
   * Publishes the notes under `keys` and marks them to be written (or deleted, once gone from memory). A conflict
   * notice whose copy is among them and is gone goes too: there is nothing left for it to open. One whose copy moved
   * to the Trash, or back out of it, is hidden or shown again.
   */
  function changed(keys: Iterable<string>, { edit = false, folders: foldersChanged = false } = {}) {
    const list = [...keys];
    for (const key of list) {
      if (entries.has(key)) queues.notes.put(key);
      else queues.notes.remove(key, key);
    }
    const copies = list.filter((key) => conflicts.has(key));
    const gone = copies.filter((key) => {
      const row = entries.get(key)?.row;
      return !row || row.deleted;
    });
    if (!dropConflicts(gone) && copies.length > 0) refreshConflictViews();
    publish(list, edit ? 1 : 0, { folders: foldersChanged });
    schedule();
  }

  /** Adds a folder row (or moves one to its new key), to be written. */
  function putFolder(row: FolderRow, previousPath?: string) {
    if (previousPath !== undefined && previousPath !== row.path) {
      const old = rowKey({ notebook: row.notebook, path: previousPath });
      folders.delete(old);
      queues.folders.remove(old, [row.notebook, previousPath]);
    }
    const key = rowKey(row);
    folders.set(key, row);
    queues.folders.put(key);
  }

  function dropFolder(notebook: string, path: string) {
    const key = rowKey({ notebook, path });
    if (!folders.delete(key)) return;
    queues.folders.remove(key, [notebook, path]);
  }

  /** Marks a note deleted for good: at once when the notebook never had it, otherwise until the push that removes it lands. */
  function dropNote(key: string, entry: Entry) {
    if (entry.row.base === null) {
      entries.delete(key);
      return;
    }
    entry.row.deleted = true;
    entry.row.revision++;
  }

  /** Marks a folder's marker deleted for good, the same way. */
  function dropFolderForGood(row: FolderRow) {
    if (row.base === null) {
      dropFolder(row.notebook, row.path);
      return;
    }
    row.deleted = true;
    putFolder(row);
  }

  /** Deletes for good every trashed note and folder that `expired` says is due; returns how many of each. */
  function deleteTrashed(notebook: string, expired: (trashed: string) => boolean, edit: boolean) {
    const keys: string[] = [];
    let notes = 0;
    let dropped = 0;
    for (const [key, entry] of entries) {
      const { row } = entry;
      if (row.notebook !== notebook || row.deleted || !isTrashPath(row.path)) continue;
      if (!expired(entry.parsed.fields.trashed ?? "")) continue;
      dropNote(key, entry);
      keys.push(key);
      notes++;
    }
    for (const row of [...folders.values()]) {
      if (row.notebook !== notebook || row.deleted || !isTrashPath(row.path) || !expired(row.trashed ?? "")) continue;
      dropFolderForGood(row);
      dropped++;
    }
    changed(keys, { edit: edit && (notes > 0 || dropped > 0), folders: dropped > 0 });
    return { notes, folders: dropped };
  }

  return {
    entries,
    notebooks,
    attachments,
    folders,
    folderMoves,
    conflicts,
    queues,
    getState: () => state,
    /** Runs a change made on this device, so the journal keeps it until IndexedDB has it. */
    local: journal.local,
    conflictViews: () => conflictViews,
    addConflicts,
    dropConflicts,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish,
    schedule,
    flush,
    changed,
    putFolder,
    dropFolder,
    dropNote,
    dropFolderForGood,
    deleteTrashed,
  };
}

/** The refused attachments among `rows`, in the order they were inserted. */
function failedAttachments(rows: ReadonlyMap<string, AttachmentRow>): FailedAttachment[] {
  const failed: FailedAttachment[] = [];
  for (const row of rows.values()) {
    if (row.failed && !row.synced) failed.push({ notebook: row.notebook, path: row.path, reason: row.failed });
  }
  return failed;
}

function notebookViews(rows: ReadonlyMap<string, NotebookRow>): ReadonlyMap<string, Notebook> {
  return new Map([...rows].map(([id, row]) => [id, { ...row }]));
}

function view({ row, persisted, parsed }: Entry): Note {
  const { fields } = parsed;
  return {
    id: row.key,
    notebook: row.notebook,
    path: row.path,
    title: titleOfPath(row.path),
    folder: folderOfPath(row.path),
    body: fields.body,
    tags: fields.tags,
    created: fields.created,
    updated: fields.updated,
    share: fields.share,
    trashed: isTrashPath(row.path) ? (fields.trashed ?? "") : null,
    saved: persisted >= row.revision,
    synced: !isDirty(row),
  };
}

import { attachmentLink, attachmentPath, imageProblem, removeImageLinks } from "@/lib/attachments";
import {
  folderName,
  folderOfPath,
  isInFolder,
  isInsideOrSelf,
  isTrashPath,
  movedPath,
  notebookId,
  notePath,
  originalPath,
  PERSONAL_NOTEBOOK,
  sanitizeFolderName,
  sanitizeTitle,
  titleOfPath,
  trashPath,
  uniqueFolderName,
  uniqueTitle,
  UNTITLED,
  writeNote,
  type NoteFields,
} from "@/lib/notebook-format";
import { canonicalTags, indexTags } from "@/lib/tags";
import { NotepadDatabase, type AttachmentRow, type NoteRow } from "./database";
import { createJournal, replayJournal } from "./journal";
import { createSyncLedger } from "./ledger";
import { createDeviceMemory, parse, rowKey } from "./memory";
import type { DeviceStore, DeviceStoreOptions } from "./types";
import { createVersionCache } from "./version-cache";

/**
 * Opening the device store, and the UI's side of it: the intent-level
 * operations every change to notes, folders and attachments goes through.
 * What both sides share is the store's memory (`memory.ts`), written behind to
 * IndexedDB (`write-behind.ts`); the sync engine's side is `ledger.ts`.
 */

export { notebookId } from "@/lib/notebook-format";

export function personalNotebookId(login: string): string {
  return notebookId(login, PERSONAL_NOTEBOOK);
}

/** The operations the UI changes notes, folders and attachments through. */
type LocalOperation =
  | "createNote"
  | "editBody"
  | "rename"
  | "setTags"
  | "setShare"
  | "moveNote"
  | "createFolder"
  | "renameFolder"
  | "moveFolder"
  | "trashNote"
  | "trashFolder"
  | "restoreNote"
  | "restoreFolder"
  | "deleteNoteForever"
  | "deleteFolderForever"
  | "emptyTrash"
  | "addAttachment"
  | "removeAttachment"
  | "forgetNotebook";

export async function openDeviceStore(options: DeviceStoreOptions): Promise<DeviceStore> {
  const { account } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const writeDelayMs = options.writeDelayMs ?? 250;
  const personalNotebook = personalNotebookId(account.login);

  const storage = options.storage ?? defaultStorage();
  const db = new NotepadDatabase(account.id, options);
  await db.open();
  // What the last page journalled but IndexedDB may have lost as it went.
  await replayJournal(db, storage, account.id);
  const [notes, notebookRows, attachmentRows, folderRows, conflictRows] = await Promise.all([
    db.notes.toArray(),
    db.notebooks.toArray(),
    db.attachments.toArray(),
    db.folders.toArray(),
    db.conflicts.toArray(),
  ]);

  const journal = createJournal(storage, account.id);
  const memory = createDeviceMemory(db, { notes, notebooks: notebookRows, attachments: attachmentRows, folders: folderRows, conflicts: conflictRows }, { writeDelayMs, journal });
  const { entries, notebooks, attachments, folders, folderMoves, queues } = memory;
  const { getState, subscribe, publish, schedule, flush, changed, putFolder, dropNote, dropFolderForGood, deleteTrashed } = memory;
  /** Object URLs made for showing device copies, revoked when the store closes. */
  const objectUrls = new Map<string, string>();

  // Tab switches, app switches and page unloads write at once instead of waiting for the trailing write.
  const flushOnHide = () => {
    if (document.visibilityState === "hidden") void flush();
  };
  const flushNow = () => void flush();
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", flushOnHide);
    window.addEventListener("pagehide", flushNow);
  }

  function titlesBeside(notebook: string, folder: string, except?: string): string[] {
    const titles: string[] = [];
    for (const [key, { row }] of entries) {
      if (key !== except && !row.deleted && row.notebook === notebook && folderOfPath(row.path) === folder) {
        titles.push(titleOfPath(row.path));
      }
    }
    return titles;
  }

  /** The names of the folders in `parent`, whether notes or markers make them, leaving out the folder at `except`. */
  function foldersBeside(notebook: string, parent: string, except?: string): string[] {
    const names = new Set<string>();
    const consider = (folder: string) => {
      if (folder === "" || !isInFolder(folder, parent)) return;
      const name = (parent === "" ? folder : folder.slice(parent.length + 1)).split("/")[0];
      if ((parent ? `${parent}/${name}` : name) !== except) names.add(name);
    };
    for (const { row } of entries.values()) if (row.notebook === notebook && !row.deleted) consider(folderOfPath(row.path));
    for (const row of folders.values()) if (row.notebook === notebook && !row.deleted) consider(row.path);
    return [...names];
  }

  /**
   * Moves the folder at `from` to `to`: every note and folder marker in it
   * goes along, notes keeping their ids. Into or out of the Trash, `trashed`
   * (when, or `""` for out) is written into every note and marker on the way.
   */
  function relocateFolder(notebook: string, from: string, to: string, trashed?: string): string {
    const moved: string[] = [];
    for (const [key, entry] of entries) {
      const { row } = entry;
      if (row.notebook !== notebook || row.deleted || !isInFolder(row.path, from)) continue;
      row.path = movedPath(row.path, from, to);
      row.text = writeNote(row.text, { id: row.key, trashed });
      row.revision++;
      if (entry.parsed.text !== row.text) entry.parsed = parse(row.text);
      moved.push(key);
    }
    let marked = false;
    for (const row of [...folders.values()]) {
      if (row.notebook !== notebook || row.deleted || !isInsideOrSelf(row.path, from)) continue;
      const previous = row.path;
      row.path = movedPath(row.path, from, to);
      if (trashed !== undefined) row.trashed = trashed || undefined;
      if (row.path === to) marked = true;
      putFolder(row, previous);
    }
    // Into the Trash, a folder that only its notes made gets a marker, so the Trash lists it as one thing.
    if (trashed && !marked) putFolder({ notebook, path: to, base: null, trashed });
    folderMoves.set(notebook, [...(folderMoves.get(notebook) ?? []), { from, to }]);
    changed(moved, { edit: true, folders: true });
    return to;
  }

  function iso() {
    return new Date(now()).toISOString();
  }

  function edit(id: string, change: (row: NoteRow, fields: NoteFields) => boolean) {
    const entry = entries.get(id);
    if (!entry || !change(entry.row, entry.parsed.fields)) return;
    entry.row.revision++;
    if (entry.parsed.text !== entry.row.text) entry.parsed = parse(entry.row.text);
    changed([id], { edit: true });
  }

  /** The UI's intent-level operations: every change the member makes on this device. */
  const operations: Pick<DeviceStore, LocalOperation> = {
    createNote: ({ notebook = personalNotebook, folder = "" } = {}) => {
      const id = newId();
      const created = iso();
      const row: NoteRow = {
        key: id,
        notebook,
        path: notePath(folder, uniqueTitle(UNTITLED, titlesBeside(notebook, folder))),
        text: writeNote("", { id, created, updated: created }),
        revision: 1,
        base: null,
      };
      entries.set(id, { row, persisted: 0, parsed: parse(row.text) });
      changed([id], { edit: true });
      return id;
    },

    editBody: (id, body) =>
      edit(id, (row, fields) => {
        if (fields.body === body) return false;
        // The first save of a file written elsewhere gives it frontmatter with this note's id.
        row.text = writeNote(row.text, { body, id: row.key, updated: iso() });
        return true;
      }),

    rename: (id, title) =>
      edit(id, (row) => {
        const folder = folderOfPath(row.path);
        const path = notePath(folder, uniqueTitle(sanitizeTitle(title), titlesBeside(row.notebook, folder, id)));
        if (path === row.path) return false;
        row.path = path;
        // Only the file name changes (a pure rename in git), unless the file still needs its id.
        row.text = writeNote(row.text, { id: row.key });
        return true;
      }),

    setTags: (id, tags) =>
      edit(id, (row, fields) => {
        const index = indexTags([...getState().notes.values()]);
        const next = canonicalTags(tags, index);
        if (next.length === fields.tags.length && next.every((tag, i) => tag === fields.tags[i])) return false;
        // The first save of a file written elsewhere gives it frontmatter with this note's id.
        row.text = writeNote(row.text, { tags: next, id: row.key, updated: iso() });
        return true;
      }),

    setShare: (id, share) =>
      edit(id, (row, fields) => {
        if (fields.share === share) return false;
        // Sharing isn't an edit to the note's content, so `updated` stays as it is.
        row.text = writeNote(row.text, { share: share ?? "", id: row.key });
        return true;
      }),

    moveNote: (id, folder) =>
      edit(id, (row) => {
        if (folderOfPath(row.path) === folder) return false;
        row.path = notePath(folder, uniqueTitle(titleOfPath(row.path), titlesBeside(row.notebook, folder, id)));
        row.text = writeNote(row.text, { id: row.key });
        return true;
      }),

    createFolder: (notebook, parent, name) => {
      const unique = uniqueFolderName(sanitizeFolderName(name), parent, foldersBeside(notebook, parent));
      const path = parent ? `${parent}/${unique}` : unique;
      putFolder({ notebook, path, base: null });
      publish([], 1, { folders: true });
      schedule();
      return path;
    },

    renameFolder: (notebook, path, name) => {
      const parent = folderOfPath(path);
      const unique = uniqueFolderName(sanitizeFolderName(name), parent, foldersBeside(notebook, parent, path));
      const to = parent ? `${parent}/${unique}` : unique;
      return to === path ? path : relocateFolder(notebook, path, to);
    },

    moveFolder: (notebook, path, destination) => {
      if (isInsideOrSelf(destination, path)) throw new Error("A folder can't go inside itself");
      if (destination === folderOfPath(path)) return path;
      const unique = uniqueFolderName(folderName(path), destination, foldersBeside(notebook, destination));
      return relocateFolder(notebook, path, destination ? `${destination}/${unique}` : unique);
    },

    trashNote: (id) =>
      edit(id, (row) => {
        if (isTrashPath(row.path)) return false;
        const folder = trashPath(folderOfPath(row.path));
        row.path = notePath(folder, uniqueTitle(titleOfPath(row.path), titlesBeside(row.notebook, folder, id)));
        row.text = writeNote(row.text, { id: row.key, trashed: iso() });
        return true;
      }),

    trashFolder: (notebook, path) => {
      if (isTrashPath(path)) return path;
      const parent = trashPath(folderOfPath(path));
      const unique = uniqueFolderName(folderName(path), parent, foldersBeside(notebook, parent));
      return relocateFolder(notebook, path, `${parent}/${unique}`, iso());
    },

    restoreNote: (id) =>
      edit(id, (row) => {
        if (!isTrashPath(row.path)) return false;
        const folder = folderOfPath(originalPath(row.path));
        row.path = notePath(folder, uniqueTitle(titleOfPath(row.path), titlesBeside(row.notebook, folder, id)));
        row.text = writeNote(row.text, { id: row.key, trashed: "" });
        return true;
      }),

    restoreFolder: (notebook, path) => {
      if (!isTrashPath(path)) return path;
      const parent = folderOfPath(originalPath(path));
      const unique = uniqueFolderName(folderName(path), parent, foldersBeside(notebook, parent));
      return relocateFolder(notebook, path, parent ? `${parent}/${unique}` : unique, "");
    },

    deleteNoteForever: (id) => {
      const entry = entries.get(id);
      if (!entry || entry.row.deleted || !isTrashPath(entry.row.path)) return;
      dropNote(id, entry);
      changed([id], { edit: true });
    },

    deleteFolderForever: (notebook, path) => {
      if (!isTrashPath(path)) return;
      const keys: string[] = [];
      for (const [key, entry] of entries) {
        if (entry.row.notebook !== notebook || entry.row.deleted || !isInFolder(entry.row.path, path)) continue;
        dropNote(key, entry);
        keys.push(key);
      }
      for (const row of [...folders.values()]) {
        if (row.notebook === notebook && !row.deleted && isInsideOrSelf(row.path, path)) dropFolderForGood(row);
      }
      changed(keys, { edit: true, folders: true });
    },

    emptyTrash: (notebook) => {
      deleteTrashed(notebook, () => true, true);
    },

    addAttachment: (notebook, image) => {
      const problem = imageProblem({ type: image.type, size: image.bytes.size });
      if (problem) throw new Error(problem);
      const row: AttachmentRow = {
        notebook,
        path: attachmentPath(image.type, newId()),
        type: image.type,
        bytes: image.bytes,
        sha: null,
        synced: false,
      };
      attachments.set(rowKey(row), row);
      queues.attachments.put(rowKey(row));
      // Counts as an edit: the note that embeds it changes next, and the pair goes out together.
      publish([], 1);
      schedule();
      return attachmentLink(row.path);
    },

    removeAttachment: (notebook, path) => {
      const key = rowKey({ notebook, path });
      const row = attachments.get(key);
      if (!row) return;
      attachments.delete(key);
      queues.attachments.remove(key, [row.notebook, row.path]);
      const url = objectUrls.get(key);
      if (url) {
        URL.revokeObjectURL(url);
        objectUrls.delete(key);
      }
      const updated = iso();
      const edited: string[] = [];
      for (const [id, entry] of entries) {
        if (entry.row.notebook !== notebook) continue;
        const body = removeImageLinks(entry.parsed.fields.body, path);
        if (body === entry.parsed.fields.body) continue;
        entry.row.text = writeNote(entry.row.text, { body, id, updated });
        entry.row.revision++;
        entry.parsed = parse(entry.row.text);
        edited.push(id);
      }
      for (const id of edited) queues.notes.put(id);
      // An edit only when a note changed: that is what there is to sync.
      publish(edited, edited.length > 0 ? 1 : 0, { attachments: true });
    },

    forgetNotebook: (id) => {
      if (id === personalNotebook) return;
      const keys = [...entries].filter(([, { row }]) => row.notebook === id).map(([key]) => key);
      for (const key of keys) {
        entries.delete(key);
        queues.notes.remove(key, key);
      }
      for (const [key, row] of [...attachments]) {
        if (row.notebook !== id) continue;
        attachments.delete(key);
        queues.attachments.remove(key, [row.notebook, row.path]);
        const url = objectUrls.get(key);
        if (url) {
          URL.revokeObjectURL(url);
          objectUrls.delete(key);
        }
      }
      if (notebooks.delete(id)) queues.notebooks.remove(id, id);
      memory.dropConflicts([...memory.conflicts.values()].filter((row) => row.notebook === id).map((row) => row.copyId));
      publish(keys, 0, { notebooksChanged: true });
      schedule();
    },
  };

  /** `ops`, each run inside `journal.local`, so the journal keeps what it changes until IndexedDB has it. */
  function onThisDevice<T extends object>(ops: T): T {
    return Object.fromEntries(
      Object.entries(ops).map(([name, operation]) => [name, (...args: unknown[]) => journal.local(() => (operation as (...args: unknown[]) => unknown)(...args))]),
    ) as T;
  }

  return {
    account,
    personalNotebook,
    getState,
    subscribe,
    note: (id) => getState().notes.get(id),
    notebookRef: (id) => {
      const row = notebooks.get(id);
      return row?.branch ? { owner: row.owner, repo: row.repo, branch: row.branch } : null;
    },
    notebookHead: (id) => notebooks.get(id)?.head ?? null,
    attachmentSrc: (notebook, path) => {
      const key = rowKey({ notebook, path });
      const row = attachments.get(key);
      if (!row) return null;
      let url = objectUrls.get(key);
      if (!url) {
        url = URL.createObjectURL(row.bytes);
        objectUrls.set(key, url);
      }
      return url;
    },

    // Changes made on this device: journalled until IndexedDB has them.
    ...onThisDevice(operations),

    sync: createSyncLedger(memory),
    versions: createVersionCache(db),
    flush,
    close: async () => {
      await flush();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", flushOnHide);
        window.removeEventListener("pagehide", flushNow);
      }
      for (const url of objectUrls.values()) URL.revokeObjectURL(url);
      objectUrls.clear();
      db.close();
    },
  };
}

/** The browser's localStorage, where there is one and it isn't blocked. */
function defaultStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined; // Blocked by the browser's privacy settings.
  }
}

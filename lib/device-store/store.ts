import { attachmentLink, attachmentPath, imageProblem, removeImageLinks } from "@/lib/attachments";
import {
  folderName,
  folderOfPath,
  isInFolder,
  isInsideOrSelf,
  isTrashPath,
  movedPath,
  notePath,
  originalPath,
  PERSONAL_NOTEBOOK,
  purgeTime,
  readNote,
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
import {
  NotepadDatabase,
  type AgreedVersion,
  type AttachmentRow,
  type ConflictRow,
  type DatabaseOptions,
  type FolderRow,
  type NoteRow,
  type NotebookRow,
} from "./database";
import { createVersionCache, type VersionCache } from "./version-cache";

export type { AgreedVersion } from "./database";

/** The GitHub account whose device data this is. */
export interface Account {
  id: number;
  login: string;
}

/** A note as the UI shows it. */
export interface Note {
  id: string;
  /** The notebook's id, `owner/repo` lowercased. */
  notebook: string;
  path: string;
  title: string;
  /** `""` at the top level of the notebook. */
  folder: string;
  body: string;
  tags: string[];
  created: string | null;
  updated: string | null;
  /** The note's share link id while it is shared, from its frontmatter. */
  share: string | null;
  /**
   * When the note was moved to the Trash (ISO 8601, `""` when its file doesn't
   * say) while it is there: its `path` is then under `.trash/`. `null` for a
   * note that isn't in the Trash.
   */
  trashed: string | null;
  /** Its latest edits are stored on this device and survive a reload. */
  saved: boolean;
  /** This device's version matches the notebook's on GitHub. */
  synced: boolean;
}

/** A folder kept on its own, whether or not notes are in it: made with "New folder", or marked by a `.gitkeep` in the notebook. */
export interface Folder {
  notebook: string;
  /** `Projects/Garden`, or `.trash/Projects/Garden` while in the Trash. */
  path: string;
  /** Its marker in the notebook is where this device has it. */
  synced: boolean;
  /** When the folder was moved to the Trash (ISO 8601, `""` when unknown) while it is there; `null` otherwise. */
  trashed: string | null;
}

export interface DeviceState {
  /** Every note on the device, by id. Unchanged notes keep their identity across states. */
  notes: ReadonlyMap<string, Note>;
  /** Every notebook sync has located on GitHub, by id: the personal notebook once found or created, and every shared one. */
  notebooks: ReadonlyMap<string, Notebook>;
  /** Every folder kept on its own, by notebook and path. Folders that only hold notes aren't here: the tree derives them. */
  folders: ReadonlyMap<string, Folder>;
  /** Counts local edits, so sync can tell typing from its own changes. */
  edits: number;
  /**
   * Attachments the notebook refused, oldest first: still shown from the
   * device copy, out of every push, until removed. Keeps its identity while
   * nothing about attachments changes.
   */
  failedAttachments: readonly FailedAttachment[];
}

/** An attachment inserted on this device that its notebook refused. */
export interface FailedAttachment {
  notebook: string;
  path: string;
  /** Why, in the member's words: the refusal the notebook route gave. */
  reason: string;
}

export interface NotebookLocation {
  owner: string;
  repo: string;
  branch: string;
}

export interface Notebook {
  id: string;
  owner: string;
  repo: string;
  /** `null` until the notebook has been found on GitHub. */
  branch: string | null;
  /** The head commit this device last pulled or pushed. */
  head: string | null;
}

/** A note as sync sees it: the device's file, and the version both sides last agreed on. */
export interface SyncRecord {
  id: string;
  path: string;
  text: string;
  revision: number;
  /** `null` for a note that has never reached its notebook. */
  base: AgreedVersion | null;
  /** The device's version differs from `base`: there is something to push. Never for a deleted note. */
  dirty: boolean;
  /** Deleted for good from the Trash: the push removes `base.path` (never `null` then), and the note is gone once it lands. */
  deleted: boolean;
}

/** A folder kept on its own, as sync sees it. */
export interface FolderRecord {
  path: string;
  /** Where its marker is in the notebook; `null` for one that has never reached it. */
  base: string | null;
  /** The marker must be added or moved: there is something to push. Never for a deleted folder. */
  dirty: boolean;
  /** When it was moved to the Trash while it is there (`""` when unknown), the content of its marker; `null` otherwise. */
  trashed: string | null;
  /** Deleted for good from the Trash: the push removes the marker at `base`, and the folder is gone once it lands. */
  deleted: boolean;
}

/** What a pull decided for one folder kept on its own. */
export type FolderPullChange =
  /** The folder as it now stands on the device, and where the notebook has its marker (`null`: nowhere, yet); `trashed` is what a trashed marker says. */
  | { path: string; base: string | null; trashed?: string }
  /** Its marker left the notebook and nothing changed here: the folder goes from the device too. */
  | { path: string; remove: true };

/** A folder renamed or moved on this device since the last push, for the commit message. */
export interface FolderMove {
  from: string;
  to: string;
}

/** What a pull decided for one note. */
export type PullChange =
  /** The note as it now stands on the device, and the version now agreed with the notebook. */
  | { id: string; base: AgreedVersion | null; device: { path: string; text: string } }
  /** The note left the notebook and has nothing unsynced: it goes from the device too. */
  | { id: string; remove: true };

/** An image to attach: its content type and bytes (a `File` will do). */
export interface NewAttachment {
  type: string;
  bytes: Blob;
}

/** An attachment waiting for the push that commits it. */
export interface PendingAttachment {
  path: string;
  type: string;
  bytes: Blob;
  /** The blob SHA GitHub gave its bytes, once stored there; `null` until then. */
  sha: string | null;
}

/** The sync engine's side of the store. The UI never calls these. */
/**
 * A note that changed on this device and in its notebook in ways that
 * couldn't be merged. The note kept the device's version; the notebook's is
 * in a conflict copy beside it, for the member to look at.
 */
export interface Conflict {
  notebook: string;
  noteId: string;
  /** The conflict copy. */
  copyId: string;
  /** The note's title when the conflict was found. */
  title: string;
}

export interface SyncLedger {
  notebook: (id: string) => Notebook | undefined;
  /** Records where a notebook lives on GitHub, once it has been found or created. */
  locate: (id: string, location: NotebookLocation) => void;
  records: (notebook: string) => SyncRecord[];
  /** The folders kept on their own, by path. */
  folders: (notebook: string) => FolderRecord[];
  /** Folders renamed or moved here since the last push, oldest first, so a push can say what it did. */
  folderMoves: (notebook: string) => FolderMove[];
  /**
   * Applies a pull in one step: remote versions, agreed bases, the folders
   * kept on their own and the new head commit. A `null` head leaves the head
   * as it was, for a pull whose outcome only counts once a push commits it
   * (converting v1 notes).
   */
  applyPull: (
    notebook: string,
    head: string | null,
    changes: readonly PullChange[],
    folderChanges?: readonly FolderPullChange[],
  ) => void;
  /**
   * Records a successful push: each pushed version becomes the agreed base,
   * each folder in `folders` has its marker where this device has it, and
   * the notes (by id) and folders (by path) in `removed` are gone for good.
   * Text typed while the push was in flight stays, and keeps the note unsynced.
   */
  applyPush: (
    notebook: string,
    head: string,
    pushed: readonly { id: string; base: AgreedVersion }[],
    folders?: readonly string[],
    removed?: { notes: readonly string[]; folders: readonly string[] },
  ) => void;
  /**
   * Marks for deletion, as a push would be asked to, every note and folder
   * that has been in the Trash since before `before` (a time) for the
   * retention period; returns how many of each. Not an edit: sync's own doing.
   */
  purge: (notebook: string, before: number) => { notes: number; folders: number };

  /** Attachments inserted on this device that no commit holds yet, and the notebook hasn't refused. */
  pendingAttachments: (notebook: string) => PendingAttachment[];
  /** Records that an attachment's bytes are stored on GitHub as blob `sha`, so a retried push needn't send them again. */
  recordAttachmentBlob: (notebook: string, path: string, sha: string) => void;
  /**
   * Records that the notebook refused an attachment for `reason` (it is over
   * the deployment's size limit): it leaves the pending ones for good, so the
   * notes that embed it still sync, and is listed in `failedAttachments`.
   */
  failAttachment: (notebook: string, path: string, reason: string) => void;
  /** Records that a commit added these attachments to the notebook. The device keeps its copies for showing them offline. */
  applyAttachmentPush: (notebook: string, paths: readonly string[]) => void;

  /** Conflict notices kept on the device until dismissed, oldest first; the same array until they change. */
  conflicts: () => readonly Conflict[];
  /** Keeps notices for conflicts a pull just found. */
  addConflicts: (conflicts: readonly Conflict[]) => void;
  /** Drops a notice (the conflict copy stays); `false` when there was none for `copyId`. */
  dismissConflict: (copyId: string) => boolean;
}

export interface DeviceStore {
  readonly account: Account;
  /** The member's personal notebook, `<login>/my-notes`. */
  readonly personalNotebook: string;

  getState: () => DeviceState;
  /** Calls `listener` after every change; returns the unsubscribe function. */
  subscribe: (listener: () => void) => () => void;
  note: (id: string) => Note | undefined;
  /** Where a notebook is on GitHub, for the UI's own remote calls (history, attachments, share links); `null` until sync has located it. */
  notebookRef: (id: string) => NotebookLocation | null;
  /** The notebook's head commit as this device last pulled or pushed it; `null` before the first sync. Changes are announced through `subscribe`. */
  notebookHead: (id: string) => string | null;

  /** Creates an untitled note (titles de-duplicated in its folder) and returns its id. */
  createNote: (options?: { notebook?: string; folder?: string }) => string;
  /** Replaces a note's body, as typed. */
  editBody: (id: string, body: string) => void;
  /** Renames a note: the title is sanitised and de-duplicated, and becomes its file name. */
  rename: (id: string, title: string) => void;
  /**
   * Replaces a note's tags, as typed: cleaned (`cleanTags`), each one taking
   * the casing it already has elsewhere on the device, written into the note's
   * frontmatter, so sync pushes it like any other edit.
   */
  setTags: (id: string, tags: readonly string[]) => void;
  /**
   * Marks the note shared under `share` (a share id), or not shared with
   * `null`. The frontmatter field syncs like any edit, so other devices see it.
   */
  setShare: (id: string, share: string | null) => void;
  /** Moves a note into `folder` (`""` for the top level), de-duplicating its title there; returns nothing if it is there already. */
  moveNote: (id: string, folder: string) => void;

  /**
   * Makes a folder in `parent` (`""` for the top level), kept even while empty.
   * The name is sanitised and de-duplicated among the folders beside it.
   * Returns the folder's path.
   */
  createFolder: (notebook: string, parent: string, name: string) => string;
  /** Renames a folder: everything in it moves along, notes keeping their ids. Returns the folder's new path. */
  renameFolder: (notebook: string, path: string, name: string) => string;
  /**
   * Moves a folder into `destination` (`""` for the top level), everything in
   * it along, its name de-duplicated there. Throws for a move into itself.
   * Returns the folder's new path.
   */
  moveFolder: (notebook: string, path: string, destination: string) => string;

  /**
   * Moves a note to the Trash: its file goes under `.trash/` at its original
   * path (title de-duplicated there), recording when in its frontmatter. It
   * keeps its id, and leaves the tree, tags, search and Recent.
   */
  trashNote: (id: string) => void;
  /**
   * Moves a folder to the Trash with everything in it, in one step: every
   * note under it, and its markers, go under `.trash/` (the name
   * de-duplicated there); the folder gets a marker if it had none, so the
   * Trash lists it as one thing. Returns the folder's trashed path.
   */
  trashFolder: (notebook: string, path: string) => string;
  /** Puts a trashed note back where it was, recreating its folder and de-duplicating its title there. */
  restoreNote: (id: string) => void;
  /** Puts a trashed folder (`.trash/Garden`) back where it was with everything in it, its name de-duplicated; returns its path. */
  restoreFolder: (notebook: string, path: string) => string;
  /**
   * Removes a trashed note for good: gone from the device at once, and from
   * the notebook with the next push. A note that isn't in the Trash is left alone.
   */
  deleteNoteForever: (id: string) => void;
  /** Removes a trashed folder for good with everything in it. */
  deleteFolderForever: (notebook: string, path: string) => void;
  /** Removes everything in a notebook's Trash for good. */
  emptyTrash: (notebook: string) => void;

  /**
   * Stores an image on this device, to be committed under `attachments/` with
   * the next push, and returns the root-relative link a note embeds it with.
   * Throws, storing nothing, for a file that isn't an attachable image (the
   * message is for the member: see `imageProblem`).
   */
  addAttachment: (notebook: string, image: NewAttachment) => string;
  /** A URL showing the device's copy of the attachment at `path`, or `null` if this device holds none. */
  attachmentSrc: (notebook: string, path: string) => string | null;
  /**
   * Forgets an attachment this device holds (one the notebook refused, say)
   * and takes its images out of every note in the notebook that embeds it,
   * as an edit, so the notes sync without the link.
   */
  removeAttachment: (notebook: string, path: string) => void;

  /**
   * Removes a notebook from this device with every note and attachment it
   * holds: after leaving it, or once the member can no longer open it. Edits
   * not yet synced go with it. The personal notebook can't be forgotten.
   */
  forgetNotebook: (id: string) => void;

  readonly sync: SyncLedger;
  /** Commit data the History panel has fetched, kept on the device for good: commits never change. */
  readonly versions: VersionCache;

  /** Writes everything pending to IndexedDB now. */
  flush: () => Promise<void>;
  /** Flushes and closes the database. */
  close: () => Promise<void>;
}

export interface DeviceStoreOptions extends DatabaseOptions {
  account: Account;
  /** Delay of the trailing write after a change. Default 250 ms. */
  writeDelayMs?: number;
  now?: () => number;
  newId?: () => string;
}

interface Entry {
  row: NoteRow;
  /** The revision IndexedDB holds. */
  persisted: number;
  /** Parsed `row.text`, kept until the text changes. */
  parsed: { text: string; fields: NoteFields };
}

/** A notebook's id on the device: its repository's full name, lowercased (GitHub matches names case-insensitively). */
export function notebookId(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

export function personalNotebookId(login: string): string {
  return notebookId(login, PERSONAL_NOTEBOOK);
}

export async function openDeviceStore(options: DeviceStoreOptions): Promise<DeviceStore> {
  const { account } = options;
  const now = options.now ?? Date.now;
  const newId = options.newId ?? (() => crypto.randomUUID());
  const writeDelayMs = options.writeDelayMs ?? 250;
  const personalNotebook = personalNotebookId(account.login);

  const db = new NotepadDatabase(account.id, options);
  await db.open();
  const [noteRows, notebookRows, attachmentRows, folderRows, conflictRows] = await Promise.all([
    db.notes.toArray(),
    db.notebooks.toArray(),
    db.attachments.toArray(),
    db.folders.toArray(),
    db.conflicts.toArray(),
  ]);

  const entries = new Map<string, Entry>();
  for (const row of noteRows) entries.set(row.key, { row, persisted: row.revision, parsed: parse(row.text) });
  const notebooks = new Map<string, NotebookRow>(notebookRows.map((row) => [row.id, row]));
  const attachments = new Map<string, AttachmentRow>(attachmentRows.map((row) => [attachmentKey(row), row]));
  const folders = new Map<string, FolderRow>(folderRows.map((row) => [pathKey(row), row]));
  /** Conflict notices by copy id, oldest first. */
  const conflicts = new Map<string, ConflictRow>(
    conflictRows.sort((a, b) => a.order - b.order).map((row) => [row.copyId, row]),
  );
  let conflictViews: readonly Conflict[] = conflictList();
  /** Folders renamed or moved since the last push, by notebook; only for naming that push. */
  const folderMoves = new Map<string, FolderMove[]>();
  /** Object URLs made for showing device copies, revoked when the store closes. */
  const objectUrls = new Map<string, string>();

  const listeners = new Set<() => void>();
  let state: DeviceState = {
    notes: new Map([...entries].filter(([, entry]) => !entry.row.deleted).map(([key, entry]) => [key, view(entry)])),
    notebooks: notebookViews(notebooks),
    folders: folderViews(),
    edits: 0,
    failedAttachments: failedAttachments(attachments),
  };

  const pendingNotes = new Set<string>();
  const removedNotes = new Set<string>();
  const pendingNotebooks = new Set<string>();
  const removedNotebooks = new Set<string>();
  const pendingAttachmentRows = new Set<string>();
  const removedAttachmentRows = new Map<string, [string, string]>();
  const pendingFolders = new Set<string>();
  /** `[notebook, path]` keys of folder rows to delete: a renamed folder's row moves to a new key. */
  const removedFolders = new Map<string, [string, string]>();
  const pendingConflicts = new Set<string>();
  const removedConflicts = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> = Promise.resolve();

  function conflictList(): Conflict[] {
    return [...conflicts.values()].map(({ notebook, noteId, copyId, title }) => ({ notebook, noteId, copyId, title }));
  }

  function dropConflicts(copyIds: Iterable<string>) {
    for (const copyId of copyIds) {
      conflicts.delete(copyId);
      pendingConflicts.delete(copyId);
      removedConflicts.add(copyId);
    }
    conflictViews = conflictList();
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

  function schedule() {
    timer ??= setTimeout(() => void flush(), writeDelayMs);
  }

  function changed(keys: Iterable<string>, { edit = false, folders: foldersChanged = false } = {}) {
    const list = [...keys];
    for (const key of list) {
      if (entries.has(key)) pendingNotes.add(key);
      else removedNotes.add(key);
    }
    publish(list, edit ? 1 : 0, { folders: foldersChanged });
    schedule();
  }

  function flush(): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    const notes = [...pendingNotes].flatMap((key) => {
      const entry = entries.get(key);
      return entry ? [{ ...entry.row }] : [];
    });
    const removed = [...removedNotes];
    const books = [...pendingNotebooks].flatMap((id) => {
      const row = notebooks.get(id);
      return row ? [{ ...row }] : [];
    });
    const forgotten = [...removedNotebooks];
    const images = [...pendingAttachmentRows].flatMap((key) => {
      const row = attachments.get(key);
      return row ? [{ ...row }] : [];
    });
    const removedImages = [...removedAttachmentRows];
    const kept = [...pendingFolders].flatMap((key) => {
      const row = folders.get(key);
      return row ? [{ ...row }] : [];
    });
    const unkept = [...removedFolders];
    const notices = [...pendingConflicts].flatMap((copyId) => {
      const row = conflicts.get(copyId);
      return row ? [{ ...row }] : [];
    });
    const dismissed = [...removedConflicts];
    pendingNotes.clear();
    removedNotes.clear();
    pendingNotebooks.clear();
    removedNotebooks.clear();
    pendingAttachmentRows.clear();
    removedAttachmentRows.clear();
    pendingFolders.clear();
    removedFolders.clear();
    pendingConflicts.clear();
    removedConflicts.clear();
    const nothing = [notes, removed, books, forgotten, images, removedImages, kept, unkept, notices, dismissed].every(
      (list) => list.length === 0,
    );
    if (nothing) return writing;

    writing = writing.then(async () => {
      try {
        await db.transaction("rw", [db.notes, db.notebooks, db.attachments, db.folders, db.conflicts], async () => {
          if (notes.length > 0) await db.notes.bulkPut(notes);
          if (removed.length > 0) await db.notes.bulkDelete(removed);
          if (books.length > 0) await db.notebooks.bulkPut(books);
          if (forgotten.length > 0) await db.notebooks.bulkDelete(forgotten);
          if (images.length > 0) await db.attachments.bulkPut(images);
          if (removedImages.length > 0) await db.attachments.bulkDelete(removedImages.map(([, key]) => key));
          if (unkept.length > 0) await db.folders.bulkDelete(unkept.map(([, key]) => key));
          if (kept.length > 0) await db.folders.bulkPut(kept);
          if (notices.length > 0) await db.conflicts.bulkPut(notices);
          if (dismissed.length > 0) await db.conflicts.bulkDelete(dismissed);
        });
      } catch (error) {
        // Keep everything pending and try again; nothing in memory is lost.
        for (const row of notes) pendingNotes.add(row.key);
        for (const key of removed) removedNotes.add(key);
        for (const row of books) pendingNotebooks.add(row.id);
        for (const id of forgotten) removedNotebooks.add(id);
        for (const row of images) pendingAttachmentRows.add(attachmentKey(row));
        for (const [key, id] of removedImages) removedAttachmentRows.set(key, id);
        for (const row of kept) pendingFolders.add(pathKey(row));
        for (const [key, value] of unkept) removedFolders.set(key, value);
        for (const row of notices) if (!removedConflicts.has(row.copyId)) pendingConflicts.add(row.copyId);
        for (const copyId of dismissed) if (!pendingConflicts.has(copyId)) removedConflicts.add(copyId);
        schedule();
        console.error("Saving to this device failed; retrying", error);
        return;
      }
      const saved: string[] = [];
      for (const row of notes) {
        const entry = entries.get(row.key);
        if (entry && row.revision > entry.persisted) {
          entry.persisted = row.revision;
          saved.push(row.key);
        }
      }
      if (saved.length > 0) publish(saved);
    });
    return writing;
  }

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

  /** Adds a folder row (or moves one to its new key), to be written. */
  function putFolder(row: FolderRow, previousPath?: string) {
    if (previousPath !== undefined && previousPath !== row.path) {
      const old = pathKey({ notebook: row.notebook, path: previousPath });
      folders.delete(old);
      pendingFolders.delete(old);
      removedFolders.set(old, [row.notebook, previousPath]);
    }
    const key = pathKey(row);
    folders.set(key, row);
    pendingFolders.add(key);
    removedFolders.delete(key);
  }

  function dropFolder(notebook: string, path: string) {
    const key = pathKey({ notebook, path });
    if (!folders.delete(key)) return;
    pendingFolders.delete(key);
    removedFolders.set(key, [notebook, path]);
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

  const sync: SyncLedger = {
    notebook: (id) => {
      const row = notebooks.get(id);
      return row && { ...row };
    },

    locate: (id, { owner, repo, branch }) => {
      const row = notebooks.get(id);
      if (row && row.owner === owner && row.repo === repo && row.branch === branch) return;
      notebooks.set(id, { id, owner, repo, branch, head: row?.branch === branch ? row.head : null });
      pendingNotebooks.add(id);
      removedNotebooks.delete(id);
      publish([], 0, { notebooksChanged: true });
      schedule();
    },

    records: (notebook) =>
      [...entries.values()]
        .filter(({ row }) => row.notebook === notebook)
        .map(({ row }) => ({
          id: row.key,
          path: row.path,
          text: row.text,
          revision: row.revision,
          base: row.base && { ...row.base },
          dirty: !row.deleted && isDirty(row),
          deleted: row.deleted === true,
        })),

    folders: (notebook) =>
      [...folders.values()]
        .filter((row) => row.notebook === notebook)
        .map((row) => ({
          path: row.path,
          base: row.base,
          dirty: !row.deleted && row.base !== row.path,
          trashed: isTrashPath(row.path) ? (row.trashed ?? "") : null,
          deleted: row.deleted === true,
        }))
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),

    folderMoves: (notebook) => [...(folderMoves.get(notebook) ?? [])],

    applyPull: (notebook, head, changes, folderChanges = []) => {
      for (const change of folderChanges) {
        if ("remove" in change) {
          dropFolder(notebook, change.path);
          continue;
        }
        const existing = folders.get(pathKey({ notebook, path: change.path }));
        if (existing) {
          existing.base = change.base;
          if (change.trashed !== undefined) existing.trashed = change.trashed || undefined;
          // Changed in the notebook since it was deleted here: the notebook's version wins, and the folder is back.
          delete existing.deleted;
        }
        putFolder(existing ?? { notebook, path: change.path, base: change.base, ...(change.trashed ? { trashed: change.trashed } : {}) });
      }
      for (const change of changes) {
        if ("remove" in change) {
          entries.delete(change.id);
          continue;
        }
        const existing = entries.get(change.id);
        if (existing) {
          existing.row.base = change.base;
          existing.row.path = change.device.path;
          existing.row.text = change.device.text;
          // Changed in the notebook since it was deleted here: the notebook's version wins, and the note is back.
          delete existing.row.deleted;
          if (existing.parsed.text !== existing.row.text) existing.parsed = parse(existing.row.text);
        } else {
          const row: NoteRow = {
            key: change.id,
            notebook,
            path: change.device.path,
            text: change.device.text,
            revision: 0,
            base: change.base,
          };
          entries.set(change.id, { row, persisted: 0, parsed: parse(row.text) });
        }
      }
      if (head !== null) setHead(notebook, head);
      changed(
        changes.map((change) => change.id),
        { folders: folderChanges.length > 0 },
      );
    },

    applyPush: (notebook, head, pushed, landedFolders = [], removed = { notes: [], folders: [] }) => {
      const keys: string[] = [];
      for (const { id, base } of pushed) {
        const entry = entries.get(id);
        if (!entry) continue;
        entry.row.base = { ...base };
        keys.push(id);
      }
      for (const path of landedFolders) {
        const row = folders.get(pathKey({ notebook, path }));
        if (!row) continue;
        row.base = path;
        putFolder(row);
      }
      for (const id of removed.notes) {
        if (entries.get(id)?.row.deleted) {
          entries.delete(id);
          keys.push(id);
        }
      }
      for (const path of removed.folders) {
        if (folders.get(pathKey({ notebook, path }))?.deleted) dropFolder(notebook, path);
      }
      // The push has said what it did; the next one starts its own account.
      folderMoves.delete(notebook);
      setHead(notebook, head);
      changed(keys, { folders: landedFolders.length > 0 || removed.folders.length > 0 });
    },

    purge: (notebook, before) =>
      deleteTrashed(
        notebook,
        (trashed) => {
          const due = purgeTime(trashed);
          return due !== null && due <= before;
        },
        false,
      ),

    pendingAttachments: (notebook) =>
      [...attachments.values()]
        .filter((row) => row.notebook === notebook && !row.synced && !row.failed)
        .map(({ path, type, bytes, sha }) => ({ path, type, bytes, sha })),

    recordAttachmentBlob: (notebook, path, sha) => {
      const row = attachments.get(attachmentKey({ notebook, path }));
      if (!row || row.sha === sha) return;
      row.sha = sha;
      pendingAttachmentRows.add(attachmentKey(row));
      schedule();
    },

    failAttachment: (notebook, path, reason) => {
      const row = attachments.get(attachmentKey({ notebook, path }));
      if (!row || row.synced || row.failed === reason) return;
      row.failed = reason;
      pendingAttachmentRows.add(attachmentKey(row));
      publish([], 0, { attachments: true });
      schedule();
    },

    applyAttachmentPush: (notebook, paths) => {
      for (const path of paths) {
        const row = attachments.get(attachmentKey({ notebook, path }));
        if (!row || row.synced) continue;
        row.synced = true;
        pendingAttachmentRows.add(attachmentKey(row));
      }
      schedule();
    },

    conflicts: () => conflictViews,

    addConflicts: (found) => {
      if (found.length === 0) return;
      let order = Math.max(0, ...[...conflicts.values()].map((row) => row.order));
      for (const { notebook, noteId, copyId, title } of found) {
        conflicts.set(copyId, { notebook, noteId, copyId, title, order: ++order });
        removedConflicts.delete(copyId);
        pendingConflicts.add(copyId);
      }
      conflictViews = conflictList();
      schedule();
    },

    dismissConflict: (copyId) => {
      if (!conflicts.has(copyId)) return false;
      dropConflicts([copyId]);
      schedule();
      return true;
    },
  };

  function setHead(notebook: string, head: string) {
    const row = notebooks.get(notebook);
    if (!row) return;
    row.head = head;
    pendingNotebooks.add(notebook);
  }

  return {
    account,
    personalNotebook,
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    note: (id) => state.notes.get(id),
    notebookRef: (id) => {
      const row = notebooks.get(id);
      return row?.branch ? { owner: row.owner, repo: row.repo, branch: row.branch } : null;
    },
    notebookHead: (id) => notebooks.get(id)?.head ?? null,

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
        const index = indexTags([...state.notes.values()]);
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
      attachments.set(attachmentKey(row), row);
      pendingAttachmentRows.add(attachmentKey(row));
      // Counts as an edit: the note that embeds it changes next, and the pair goes out together.
      publish([], 1);
      schedule();
      return attachmentLink(row.path);
    },

    attachmentSrc: (notebook, path) => {
      const key = attachmentKey({ notebook, path });
      const row = attachments.get(key);
      if (!row) return null;
      let url = objectUrls.get(key);
      if (!url) {
        url = URL.createObjectURL(row.bytes);
        objectUrls.set(key, url);
      }
      return url;
    },

    removeAttachment: (notebook, path) => {
      const key = attachmentKey({ notebook, path });
      const row = attachments.get(key);
      if (!row) return;
      attachments.delete(key);
      pendingAttachmentRows.delete(key);
      removedAttachmentRows.set(key, [row.notebook, row.path]);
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
      for (const id of edited) pendingNotes.add(id);
      // An edit only when a note changed: that is what there is to sync.
      publish(edited, edited.length > 0 ? 1 : 0, { attachments: true });
    },

    forgetNotebook: (id) => {
      if (id === personalNotebook) return;
      const keys = [...entries].filter(([, { row }]) => row.notebook === id).map(([key]) => key);
      for (const key of keys) {
        entries.delete(key);
        pendingNotes.delete(key);
        removedNotes.add(key);
      }
      for (const [key, row] of [...attachments]) {
        if (row.notebook !== id) continue;
        attachments.delete(key);
        pendingAttachmentRows.delete(key);
        removedAttachmentRows.set(key, [row.notebook, row.path]);
        const url = objectUrls.get(key);
        if (url) {
          URL.revokeObjectURL(url);
          objectUrls.delete(key);
        }
      }
      if (notebooks.delete(id)) removedNotebooks.add(id);
      pendingNotebooks.delete(id);
      dropConflicts([...conflicts.values()].filter((row) => row.notebook === id).map((row) => row.copyId));
      publish(keys, 0, { notebooksChanged: true });
      schedule();
    },

    sync,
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

function attachmentKey({ notebook, path }: { notebook: string; path: string }): string {
  return `${notebook}\u0000${path}`;
}

function pathKey({ notebook, path }: { notebook: string; path: string }): string {
  return `${notebook}\u0000${path}`;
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

function parse(text: string): Entry["parsed"] {
  return { text, fields: readNote(text) };
}

function isDirty(row: NoteRow): boolean {
  return row.base === null || row.base.path !== row.path || row.base.text !== row.text;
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

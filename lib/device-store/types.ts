/**
 * The device store's public types: what the UI reads and calls
 * (`DeviceStore`, `DeviceState`, `Note`, `Folder`), and the sync engine's side
 * (`SyncLedger` and the records and changes it trades in).
 */
import type { NotebookRef } from "@/lib/notebook-format";
import type { AgreedVersion, DatabaseOptions } from "./database";
import type { VersionCache } from "./version-cache";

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

/** The sync engine's side of the store. The UI never calls these. */
export interface SyncLedger {
  notebook: (id: string) => Notebook | undefined;
  /** Records where a notebook lives on GitHub, once it has been found or created. */
  locate: (id: string, location: NotebookRef) => void;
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

  /** Conflict notices kept on the device until dismissed, oldest first, for copies outside the Trash; the same array until they change. */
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
  notebookRef: (id: string) => NotebookRef | null;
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
  /**
   * Where the journal keeps changes until IndexedDB has them (`journal.ts`).
   * Default: the browser's localStorage, where there is one.
   */
  storage?: Storage;
  now?: () => number;
  newId?: () => string;
}

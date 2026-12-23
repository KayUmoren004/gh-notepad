/**
 * The device store (ADR 0002): every note this device holds, in IndexedDB
 * (one database per GitHub account), mirrored in memory for the UI.
 *
 * - The UI reads `getState()` and re-renders through `subscribe`; it changes
 *   notes only through intent-level operations (`createNote`, `editBody`,
 *   `rename`, `moveNote`), so every path follows the same rules.
 * - Folders are made and moved the same way (`createFolder`, `renameFolder`,
 *   `moveFolder`): a folder made here is kept even while empty (a `.gitkeep`
 *   in the notebook), and moving one moves every note in it, ids kept.
 * - Writes change memory at once and reach IndexedDB in a short trailing
 *   write, flushed straight away when the tab is hidden or the page unloads,
 *   and committed before the flush returns. An edit's durability rests on the
 *   journal, not on that write: before the task that made a change on this
 *   device ends (an intent-level operation, or dismissing a conflict notice),
 *   the changed row is also kept in localStorage (synchronous, and kept
 *   through unload in every browser) until a write carrying it completes, and
 *   opening the store replays what IndexedDB lacks. So an edit the page shows
 *   outlasts a navigation, reload or tab close straight after it even where
 *   the browser drops IndexedDB work as the page goes (Safari on iOS loses
 *   committed transactions begun in `pagehide`). What the sync engine writes
 *   is not journalled (a lost pull is pulled again); a row localStorage
 *   refuses (full, blocked) and attachments' bytes rest on the IndexedDB
 *   write alone.
 * - `sync` is the sync engine's side: records with their agreed versions, and
 *   applying pulls and pushes. The UI reads where a notebook is through
 *   `notebookRef` and `notebookHead`, never through `sync`.
 * - Attachments (ADR 0003) inserted on this device are stored here at once
 *   (`addAttachment`), shown from the device copy (`attachmentSrc`), and
 *   offered to sync until a push commits them. One the notebook refused is
 *   listed in `failedAttachments` and kept out of pushes until
 *   `removeAttachment` takes it, and its images, out of the notes.
 * - Conflict notices (`sync.conflicts`) are kept here until the member
 *   dismisses them, or their conflict copy is deleted (on this device or,
 *   once pulled, another), so they outlast a reload. One is shown only while
 *   its copy is outside the Trash, wherever the copy was made: a copy in the
 *   Trash hides its notice, and restoring it shows the notice again.
 * - `versions` caches what the History panel fetches (a note's version list,
 *   the text of versions looked at), for good: commits never change.
 * - Device data is scoped per account: the database and its journal by GitHub
 *   id, and anything else kept in localStorage under `deviceKey(login, name)`,
 *   so accounts sharing a browser never see each other's. `deleteDeviceData` removes all of it (what
 *   signing out with "Remove notes from this device" does); `unsyncedNotes`
 *   says what that would lose.
 *
 * Inside, the store's memory (`memory.ts`) is shared by the UI's operations
 * (`store.ts`) and the sync engine's side (`ledger.ts`), and written behind to
 * IndexedDB (`write-behind.ts`) through the journal (`journal.ts`); the public
 * types are in `types.ts`.
 */
export {
  clearDeviceKeys,
  deleteDeviceData,
  deviceKey,
  deviceKeyPrefix,
  openDeviceStore,
  unsyncedNotes,
  type DeviceDataOptions,
  type UnsyncedNote,
} from "./device-data";
export { notebookId, personalNotebookId } from "./store";
export type {
  Account,
  AgreedVersion,
  Conflict,
  DeviceState,
  DeviceStore,
  DeviceStoreOptions,
  FailedAttachment,
  Folder,
  FolderMove,
  FolderPullChange,
  FolderRecord,
  NewAttachment,
  Note,
  Notebook,
  PendingAttachment,
  PullChange,
  SyncLedger,
  SyncRecord,
} from "./types";
export type { CachedHistory, CachedVersion, VersionCache } from "./version-cache";

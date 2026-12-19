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
 *   write, flushed straight away when the tab is hidden or the page unloads.
 * - `sync` is the sync engine's side: records with their agreed versions, and
 *   applying pulls and pushes. The UI reads where a notebook is through
 *   `notebookRef` and `notebookHead`, never through `sync`.
 * - Attachments (ADR 0003) inserted on this device are stored here at once
 *   (`addAttachment`), shown from the device copy (`attachmentSrc`), and
 *   offered to sync until a push commits them. One the notebook refused is
 *   listed in `failedAttachments` and kept out of pushes until
 *   `removeAttachment` takes it, and its images, out of the notes.
 * - Conflict notices (`sync.conflicts`) are kept here until the member
 *   dismisses them, so they outlast a reload.
 * - `versions` caches what the History panel fetches (a note's version list,
 *   the text of versions looked at), for good: commits never change.
 * - Device data is scoped per account: the database by GitHub id, and anything
 *   kept in localStorage under `deviceKey(login, name)`, so accounts sharing a
 *   browser never see each other's. `deleteDeviceData` removes all of it (what
 *   signing out with "Remove notes from this device" does); `unsyncedNotes`
 *   says what that would lose.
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
export {
  notebookId,
  personalNotebookId,
  type Account,
  type Conflict,
  type AgreedVersion,
  type DeviceState,
  type DeviceStore,
  type DeviceStoreOptions,
  type FailedAttachment,
  type Folder,
  type FolderMove,
  type FolderPullChange,
  type FolderRecord,
  type NewAttachment,
  type Note,
  type Notebook,
  type NotebookLocation,
  type PendingAttachment,
  type PullChange,
  type SyncLedger,
  type SyncRecord,
} from "./store";
export type { CachedHistory, CachedVersion, VersionCache } from "./version-cache";

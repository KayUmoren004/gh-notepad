/**
 * The sync engine (ADR 0002): brings this device and its notebooks on GitHub
 * into agreement in the background, one sync at a time.
 *
 * - Pull: a conditional head check (an unchanged notebook answers 304), then
 *   the tree and only the blobs this device hasn't seen; remote notes are
 *   matched by frontmatter `id`, falling back to path.
 * - Push: one atomic commit holding every unsynced note, with a readable
 *   message, on top of the head this device last saw; if another device got
 *   there first, pull and retry. More changes than a commit can carry go as
 *   the fewest commits that keep each note's changes together (a rename's new
 *   and old file, a converted v1 note and the v1 file it replaces), numbered
 *   `(1 of 3)`, with progress in the status; a failure part-way leaves what
 *   landed, and the next sync carries on from there.
 * - A note made on this device waits for a title: until it has been pushed
 *   once, one still untitled ("Untitled", "Untitled 2") and empty (no body,
 *   tags or share link) is left out of pushes, so it lands in one commit under
 *   the title it was given (`Add "Groceries"`). Text or tags without a title
 *   push it under its untitled name; one left untitled and empty stays on this
 *   device only.
 * - Typing during a sync is never overwritten: a push only marks a note synced
 *   if its text is still the text that was pushed.
 * - A note changed on both sides is merged three ways, line by line; where
 *   the same lines changed, the device's version stays and the notebook's
 *   becomes a conflict copy beside it, announced as a `Conflict`.
 * - Offline and a signed-out session are states, not errors: sync resumes on
 *   reconnect, or once the member signs in again; other failures are retried
 *   with back-off. Device data is never touched by any of this.
 * - Attachments inserted on the device are stored on GitHub as blobs first,
 *   then named in the same commit as the notes that embed them
 *   (`attachments.ts`). One the deployment refuses for good (over its size
 *   limit) is marked failed in the store and left out, so the notes still
 *   sync; the idle status counts them (`failedAttachments`).
 * - Folders kept while empty travel as `.gitkeep` markers (`folders.ts`): a
 *   pull lists them, a push adds or moves them. A folder renamed or moved on
 *   the device is every note under it renamed (ids kept) plus its markers
 *   moved, in one push named after the move.
 * - The Trash (`trash.ts`): a trashed note or folder is a move under
 *   `.trash/`, a restore the move back, each one commit named for it
 *   (`Delete "Garden"`, `Restore "Plan"`); a pull reads `.trash/**` as
 *   trashed, fetching a trashed folder's marker for when it was trashed.
 *   What was deleted from the Trash for good goes as delete units
 *   (`Remove "Plan" from Trash`, `Empty Trash`), and every push first purges
 *   whatever has waited in the Trash for the retention period.
 * - Share links (`share.ts`, ADR 0006): a shared note republishes after each
 *   push that lands it, and after a pull that brings it changed. A link no
 *   note carries outside the Trash any more is taken down before the change
 *   is committed or applied, so a link never outlives its note: restorably
 *   when the note is in the Trash (restoring it puts the same link back up,
 *   and the link is taken down a second time once the move has landed), and
 *   stopped for good when no note carries its share id at all (deleted for
 *   good, emptied or purged, removed elsewhere, revived without its link, or
 *   given another id on another device at the same time); a push's deletion
 *   is stopped only once the push has landed. Of two notes carrying one share
 *   id, the one this device already had carrying it keeps it; with none, or
 *   more than one, none does and the link is stopped (`reconcile.ts`).
 *   `stopSharing` is the share dialog's Stop sharing.
 * - Every notebook the member can open is synced, the personal one first:
 *   the list is asked for on start, every few minutes, and on demand
 *   (`refreshNotebooks`, after creating a notebook or accepting an
 *   invitation). A notebook that appears is located and synced from then on;
 *   one the member left or was removed from is forgotten from the device,
 *   notes and all. One notebook failing doesn't hold up the rest.
 */
export {
  createSyncEngine,
  type Conflict,
  type SyncEngine,
  type SyncEngineOptions,
  type SyncStatus,
  type Timers,
} from "./engine";
export type { MigrationReport, SkippedFile } from "./migration";
export type { StopOutcome } from "./share";

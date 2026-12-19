/**
 * The Trash: deleting is always recoverable.
 *
 * - `useDelete` is how every menu deletes: the note or folder moves under
 *   `.trash/` in its notebook (the device store's `trashNote` and
 *   `trashFolder`), the note on screen closes when it went with it, and a
 *   Sonner toast offers Undo, which restores it in place.
 * - `TrashView` (at `/notes/trash`, from the sidebar's Trash or the palette's
 *   "Go to Trash") lists what is in the Trash with when it was deleted, and
 *   restores, deletes for good or empties, asking before anything is lost.
 * - Sync removes what has waited in the Trash for 30 days (`lib/sync-engine`).
 */
export { TrashView, useTrashItems } from "./trash-view";
export { useDelete, type DeleteActions } from "./use-delete";

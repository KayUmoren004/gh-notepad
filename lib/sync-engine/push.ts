import type { FolderMove, FolderRecord, SyncRecord } from "@/lib/device-store";
import { formatNumber } from "@/lib/format";
import { folderOfPath, isUntitled, readNote, titleOfPath } from "@/lib/notebook-format";
import type { FileChange } from "@/lib/remote";
import { type ChangeUnit, type PushedNote } from "./batches";
import { folderUnits, moveMessage } from "./folders";
import { deleteUnits, NO_DELETIONS, trashMessage, type Deletions } from "./trash";

export interface PushPlan {
  message: string;
  /** One unit per note or folder marker: what must land in the same commit for it. */
  units: ChangeUnit[];
  /** The version of each note the push holds. */
  pushed: PushedNote[];
}

/** The folders kept on their own whose markers must be added or moved, and the folder moves made since the last push. */
export interface FolderChanges {
  dirty: readonly FolderRecord[];
  moves: readonly FolderMove[];
}

/**
 * What a push of every note with unsynced changes consists of: each new or
 * edited file is written, and a renamed note's old path is deleted in the
 * same commit; a moved folder's marker likewise; what was deleted from the
 * Trash for good is removed. The units are packed into commits by `planBatches`.
 */
export function planPush(
  dirty: readonly SyncRecord[],
  folders: FolderChanges = { dirty: [], moves: [] },
  deletions: Deletions = NO_DELETIONS,
): PushPlan {
  const units = [...dirty.map(unitFor), ...folderUnits(folders.dirty), ...deleteUnits(deletions)];
  return {
    message:
      trashMessage(dirty, folders.dirty, folders.moves, deletions) ?? moveMessage(dirty, folders.dirty, folders.moves) ?? commitMessage(dirty),
    units,
    pushed: units.flatMap((unit) => unit.notes),
  };
}

/**
 * Whether a note waits on this device rather than being pushed: one made here
 * and never pushed that is still untitled and empty (no body, tags or share
 * link). It is pushed once it gets a title or content, so a new note lands in
 * one commit under the name it was given, and one left untitled and empty
 * never reaches the notebook.
 */
export function waitsForTitle(record: SyncRecord): boolean {
  if (record.base !== null || !isUntitled(titleOfPath(record.path))) return false;
  const { body, tags, share } = readNote(record.text);
  return body.trim() === "" && tags.length === 0 && !share;
}

/** The changes a note needs in one commit: its file, and the removal of its old path when it was renamed. */
function unitFor(record: SyncRecord): ChangeUnit {
  const changes: FileChange[] = [];
  if (record.base && record.base.path !== record.path) changes.push({ path: record.base.path, delete: true });
  changes.push({ path: record.path, content: record.text });
  return { notes: [{ id: record.id, path: record.path, text: record.text }], changes };
}

/** A readable message: `Update "Groceries"`, `Rename "A" to "B"`, `Move "X" to Recipes`, `Update 1,234 notes`. */
export function commitMessage(dirty: readonly SyncRecord[]): string {
  if (dirty.length !== 1) return `Update ${formatNumber(dirty.length)} notes`;
  const [{ path, base }] = dirty;
  const title = titleOfPath(path);
  if (!base) return `Add "${title}"`;
  if (base.path === path) return `Update "${title}"`;
  const folder = folderOfPath(path);
  if (folderOfPath(base.path) !== folder) return `Move "${title}" to ${folder || "the top level"}`;
  return `Rename "${titleOfPath(base.path)}" to "${title}"`;
}

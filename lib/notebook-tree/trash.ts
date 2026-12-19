import { folderName, folderOfPath, isInFolder, isTrashPath, originalPath } from "@/lib/notebook-format";

/** A note as the device store shows it, with the fields the Trash reads. */
export interface TrashNoteInput {
  id: string;
  notebook: string;
  path: string;
  title: string;
  /** When it was trashed while it is in the Trash (`""` when unknown); `null` otherwise. */
  trashed: string | null;
}

/** A folder kept on its own, with the fields the Trash reads. */
export interface TrashFolderInput {
  notebook: string;
  path: string;
  trashed: string | null;
}

interface TrashItemBase {
  /** Unique across notebooks: what a list keys its rows by. */
  key: string;
  notebook: string;
  /** Where it waits: under `.trash/`. */
  path: string;
  name: string;
  /** The folder it was deleted from, and goes back to (`""`: the top of the notebook). */
  from: string;
  /** When it was deleted (ISO 8601), or `""` when unknown. */
  trashed: string;
}

/** One thing the Trash lists: a note deleted on its own, or a folder deleted with everything in it. */
export type TrashItem =
  | (TrashItemBase & { kind: "note"; id: string })
  | (TrashItemBase & { kind: "folder"; noteCount: number });

/**
 * What the Trash lists: every note and folder in it, each folder once with
 * everything in it (the notes and folders inside aren't listed apart), the
 * most recently deleted first and those whose date is unknown last.
 */
export function trashItems(notes: Iterable<TrashNoteInput>, folders: Iterable<TrashFolderInput>): TrashItem[] {
  const trashedNotes = [...notes].filter((note) => note.trashed !== null && isTrashPath(note.path));
  const trashedFolders = [...folders].filter((folder) => folder.trashed !== null && isTrashPath(folder.path));
  const inside = (notebook: string, path: string, except?: string) =>
    trashedFolders.some((folder) => folder.notebook === notebook && folder.path !== except && isInFolder(path, folder.path));

  const items: TrashItem[] = [];
  for (const folder of trashedFolders) {
    if (inside(folder.notebook, folder.path, folder.path)) continue;
    items.push({
      kind: "folder",
      key: `folder:${folder.notebook}:${folder.path}`,
      notebook: folder.notebook,
      path: folder.path,
      name: folderName(folder.path),
      from: folderOfPath(originalPath(folder.path)),
      trashed: folder.trashed ?? "",
      noteCount: trashedNotes.filter((note) => note.notebook === folder.notebook && isInFolder(note.path, folder.path)).length,
    });
  }
  for (const note of trashedNotes) {
    if (inside(note.notebook, note.path)) continue;
    items.push({
      kind: "note",
      key: `note:${note.id}`,
      id: note.id,
      notebook: note.notebook,
      path: note.path,
      name: note.title,
      from: folderOfPath(originalPath(note.path)),
      trashed: note.trashed ?? "",
    });
  }

  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
  const time = (item: TrashItem) => (item.trashed ? Date.parse(item.trashed) || 0 : 0);
  return items.sort((a, b) => time(b) - time(a) || collator.compare(a.name, b.name) || a.key.localeCompare(b.key));
}

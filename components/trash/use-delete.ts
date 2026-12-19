"use client";

import { useCallback, useMemo } from "react";
import { toast } from "sonner";
import { useNotepad } from "@/components/notes/notepad-provider";
import { useNoteRoute } from "@/components/shell/note-route";
import { folderName, isInFolder } from "@/lib/notebook-format";

export interface DeleteActions {
  /** Moves a note to the Trash. */
  deleteNote: (id: string) => void;
  /** Moves a folder to the Trash with everything in it. */
  deleteFolder: (notebook: string, path: string) => void;
}

/** How long the toast offers Undo: long enough to reach for it. */
const UNDO_MS = 6000;

/**
 * Deleting, as every menu does it: the note or folder goes to the Trash, the
 * note on screen closes when it went with it, and a "Deleted · Undo" toast
 * puts it back where it was.
 */
export function useDelete(): DeleteActions {
  const { store } = useNotepad();
  const { noteId, close } = useNoteRoute();

  const deleteNote = useCallback(
    (id: string) => {
      const note = store.note(id);
      if (!note || note.trashed !== null) return;
      store.trashNote(id);
      if (noteId === id) close();
      toast(`Deleted "${note.title}"`, {
        duration: UNDO_MS,
        action: { label: "Undo", onClick: () => store.restoreNote(id) },
      });
    },
    [store, noteId, close],
  );

  const deleteFolder = useCallback(
    (notebook: string, path: string) => {
      const open = noteId === null ? undefined : store.note(noteId);
      const trashed = store.trashFolder(notebook, path);
      if (open && open.notebook === notebook && isInFolder(open.path, path)) close();
      toast(`Deleted "${folderName(path)}"`, {
        duration: UNDO_MS,
        action: { label: "Undo", onClick: () => void store.restoreFolder(notebook, trashed) },
      });
    },
    [store, noteId, close],
  );

  return useMemo(() => ({ deleteNote, deleteFolder }), [deleteNote, deleteFolder]);
}

"use client";

import { FileText, Folder, Trash2, Undo2 } from "lucide-react";
import { useMemo, useState, useSyncExternalStore } from "react";
import { whenLabel } from "@/components/history/format";
import { useNotepad } from "@/components/notes/notepad-provider";
import { TopBar } from "@/components/shell/top-bar";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { TRASH_RETENTION_DAYS } from "@/lib/notebook-format";
import { formatNoteCount, notebookName, trashItems, type TrashItem } from "@/lib/notebook-tree";

/** What is in the Trash across the device's notebooks, the latest first. */
export function useTrashItems(): TrashItem[] {
  const { store } = useNotepad();
  const { notes, folders } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  return useMemo(() => trashItems(notes.values(), folders.values()), [notes, folders]);
}

type Confirming = { kind: "item"; item: TrashItem } | { kind: "empty" } | null;

/**
 * The Trash: every note and folder deleted from the device's notebooks, with
 * when, and where it goes back to. Restore puts a thing back where it was
 * (recreating its folders); deleting for good and emptying the Trash ask
 * first. Shown where a note would be: beside the sidebar on desktop, pushed
 * over it on a phone.
 */
export function TrashView({ onBack }: { onBack?: () => void }) {
  const { store } = useNotepad();
  const items = useTrashItems();
  const [confirming, setConfirming] = useState<Confirming>(null);
  // Kept while the dialog closes, so its words don't change mid-fade.
  const [shown, setShown] = useState<Confirming>(null);
  if (confirming !== null && confirming !== shown) setShown(confirming);

  function restore(item: TrashItem) {
    if (item.kind === "note") store.restoreNote(item.id);
    else store.restoreFolder(item.notebook, item.path);
  }

  function deleteForGood(target: Exclude<Confirming, null>) {
    if (target.kind === "empty") {
      for (const notebook of new Set(items.map((item) => item.notebook))) store.emptyTrash(notebook);
    } else if (target.item.kind === "note") store.deleteNoteForever(target.item.id);
    else store.deleteFolderForever(target.item.notebook, target.item.path);
    setConfirming(null);
  }

  return (
    <section aria-label="Trash" className="flex h-full min-h-0 flex-col">
      <TopBar crumbs={["Trash"]} onBack={onBack}>
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={items.length === 0}
          onClick={() => setConfirming({ kind: "empty" })}
        >
          Empty Trash
        </Button>
      </TopBar>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-safe">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-6 pt-3 pb-24 md:pt-14">
          <h1 className="text-3xl font-semibold tracking-tight text-foreground">Trash</h1>
          <p className="text-sm text-pretty text-muted-foreground">
            Deleted notes and folders wait here for {TRASH_RETENTION_DAYS} days, then are removed for good.
          </p>
          {items.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">The Trash is empty.</p>
          ) : (
            <ul aria-label="In the Trash" className="-mx-2 flex flex-col gap-px">
              {items.map((item) => (
                <TrashRow key={item.key} item={item} onRestore={() => restore(item)} onDelete={() => setConfirming({ kind: "item", item })} />
              ))}
            </ul>
          )}
        </div>
      </div>

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent className="duration-200 ease-out motion-reduce:data-open:zoom-in-100 motion-reduce:data-closed:zoom-out-100">
          <AlertDialogHeader>
            <AlertDialogTitle>
              <span className="break-words">
                {shown?.kind === "item" ? `Delete "${shown.item.name}" forever?` : "Empty the Trash?"}
              </span>
            </AlertDialogTitle>
            <AlertDialogDescription>
              {shown?.kind === "item" && shown.item.kind === "folder"
                ? "The folder and everything in it are removed from the notebook. This can't be undone."
                : shown?.kind === "item"
                  ? "The note is removed from the notebook. This can't be undone."
                  : "Everything in the Trash is removed from your notebooks. This can't be undone."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel autoFocus>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => confirming && deleteForGood(confirming)}>
              {shown?.kind === "item" ? "Delete forever" : "Empty Trash"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function TrashRow({ item, onRestore, onDelete }: { item: TrashItem; onRestore: () => void; onDelete: () => void }) {
  const Icon = item.kind === "folder" ? Folder : FileText;
  const from = [notebookName(item.notebook), ...(item.from ? item.from.split("/") : [])].join(" / ");
  const details = [
    item.trashed ? `Deleted ${whenLabel(item.trashed)}` : "Deleted earlier",
    `from ${from}`,
    ...(item.kind === "folder" ? [formatNoteCount(item.noteCount)] : []),
  ];

  return (
    <li className="flex min-h-14 items-center gap-3 rounded-md px-2 py-2">
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        {/* Up to two lines, so a long name says enough to tell it apart; the whole name on hover. */}
        <p title={item.name} className="line-clamp-2 text-base wrap-anywhere text-foreground md:text-sm">
          {item.name}
        </p>
        <p className="line-clamp-2 text-xs break-words text-muted-foreground">{details.join(" · ")}</p>
      </div>
      <Button variant="ghost" size="sm" aria-label={`Restore ${item.name}`} className="text-muted-foreground pointer-coarse:h-10" onClick={onRestore}>
        <Undo2 aria-hidden />
        {/* An icon on a phone, where the name needs the room; the button keeps its name either way. */}
        <span className="max-md:hidden">Restore</span>
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Delete ${item.name} forever`}
        title="Delete forever"
        className="text-muted-foreground pointer-coarse:size-10"
        onClick={onDelete}
      >
        <Trash2 aria-hidden />
      </Button>
    </li>
  );
}

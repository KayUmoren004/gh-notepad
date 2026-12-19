"use client";

import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useNotepad } from "@/components/notes/notepad-provider";
import { useDelete } from "@/components/trash/use-delete";
import { folderKey, type DragSource, type TreeRow } from "@/lib/notebook-tree";
import { cn } from "@/lib/utils";
import { NewFolderDialog, type FolderPlace } from "./folder-dialogs";
import { DESKTOP, useMediaQuery } from "./media";
import { MoveToSheet } from "./move-to-sheet";
import { sourceOf, useTreeDrag, type DragState } from "./tree-drag";
import { TreeRowView } from "./tree-row";
import { RowMenu, type RowAction } from "./tree-row-menu";

/** Rows are dense on desktop and finger-sized on a phone. */
const ROW_HEIGHT = { desktop: 28, phone: 44 };
export interface NotebookTreeProps {
  rows: readonly TreeRow[];
  /** The scrolling ancestor; the list positions its rows inside it. */
  scroller: RefObject<HTMLElement | null>;
  openId: string | null;
  onOpen: (id: string, event: React.MouseEvent) => void;
  onToggle: (key: string) => void;
  /** Creates a note in a notebook, from the notebook row's menu; a keyboard activation has `event.detail === 0`. */
  onCreateIn?: (notebook: string, event: React.MouseEvent) => void;
}

/** Where a new folder goes, and the row to expand so it shows. */
interface Creating extends FolderPlace {
  expandKey: string | null;
}

/**
 * The notebook tree as a list, virtualised: a notebook with thousands of
 * notes renders only the rows in view, so scrolling stays smooth. Rows are
 * renamed in place, given folders and moved from their menu; on desktop,
 * notes and folders are also dragged into folders.
 */
export function NotebookTree({ rows, scroller, openId, onOpen, onToggle, onCreateIn }: NotebookTreeProps) {
  const { store } = useNotepad();
  const { deleteNote, deleteFolder } = useDelete();
  const list = useRef<HTMLUListElement>(null);
  const desktop = useMediaQuery(DESKTOP);
  const rowHeight = desktop ? ROW_HEIGHT.desktop : ROW_HEIGHT.phone;
  const [offset, setOffset] = useState(0);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [menuKey, setMenuKey] = useState<string | null>(null);
  const [moving, setMoving] = useState<DragSource | null>(null);
  const [creating, setCreating] = useState<Creating | null>(null);

  const expand = (key: string) => {
    const row = rows.find((candidate) => candidate.key === key);
    if (row && row.kind !== "note" && !row.expanded) onToggle(key);
  };
  const drag = useTreeDrag({
    rows,
    scroller,
    enabled: desktop,
    onExpand: expand,
    onDrop: (source, target) => {
      if (source.kind === "note") store.moveNote(source.id, target.folder);
      else store.moveFolder(source.notebook, source.path, target.folder);
      if (target.folder) expand(folderKey(target.notebook, target.folder));
    },
  });

  // The virtualiser hands out functions the React Compiler can't memoise, so it leaves this component alone.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => rowHeight,
    getItemKey: (index) => rows[index].key,
    scrollMargin: offset,
    overscan: 12,
  });

  // Whatever is above the list in the scroller (the Recent section, say) moves as the notes change.
  useLayoutEffect(() => {
    const top = list.current?.offsetTop ?? 0;
    if (top !== offset) setOffset(top);
  }, [rows, offset]);
  useEffect(() => virtualizer.measure(), [rowHeight, virtualizer]);

  // The open note scrolls into view when it is opened from elsewhere (a link, the Recent list).
  useEffect(() => {
    if (!openId) return;
    const index = rows.findIndex((row) => row.kind === "note" && row.note.id === openId);
    if (index !== -1) virtualizer.scrollToIndex(index, { align: "auto" });
    // Only when the open note changes: a tree edit must not yank the scroll position.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId]);

  /** Puts the keyboard back on a row once an edit has replaced it. */
  function focusRow(key: string) {
    requestAnimationFrame(() => {
      list.current?.querySelector<HTMLElement>(`[data-tree-row="${CSS.escape(key)}"] button`)?.focus();
    });
  }

  function createIn(row: TreeRow) {
    if (row.kind === "notebook") setCreating({ notebook: row.notebook.id, parent: "", expandKey: row.expanded ? null : row.key });
    else if (row.kind === "folder") {
      setCreating({ notebook: row.folder.notebook, parent: row.folder.path, expandKey: row.expanded ? null : row.key });
    }
  }

  function act(row: TreeRow, action: RowAction) {
    if (action === "rename") setRenaming(row.key);
    else if (action === "move") setMoving(sourceOf(row));
    else if (action === "delete") {
      if (row.kind === "note") deleteNote(row.note.id);
      else if (row.kind === "folder") deleteFolder(row.folder.notebook, row.folder.path);
    } else createIn(row);
  }

  function commitRename(row: TreeRow, name: string) {
    setRenaming(null);
    if (row.kind === "note") {
      store.rename(row.note.id, name);
      focusRow(row.key);
    } else if (row.kind === "folder") {
      const path = store.renameFolder(row.folder.notebook, row.folder.path, name);
      focusRow(folderKey(row.folder.notebook, path));
    }
  }

  return (
    <>
      <RowMenu rows={rows} disabled={drag.drag !== null} onOpenChange={setMenuKey} onAction={act}>
        <ul ref={list} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const row = rows[item.index];
            return (
              <li
                key={item.key}
                className="absolute inset-x-0 top-0"
                style={{ height: item.size, transform: `translateY(${item.start - virtualizer.options.scrollMargin}px)` }}
              >
                <TreeRowView
                  row={row}
                  current={row.kind === "note" && row.note.id === openId}
                  renaming={renaming === row.key}
                  menuOpen={menuKey === row.key}
                  drag={drag}
                  onOpen={onOpen}
                  onToggle={onToggle}
                  onCreateIn={onCreateIn}
                  onCreateFolder={() => createIn(row)}
                  onRename={() => setRenaming(row.key)}
                  onRenameCommit={(name) => commitRename(row, name)}
                  onRenameCancel={() => {
                    setRenaming(null);
                    focusRow(row.key);
                  }}
                />
              </li>
            );
          })}
        </ul>
      </RowMenu>
      {/* What a drop would do, for assistive technology; the ghost shows it to everyone else. */}
      <p aria-live="polite" className="sr-only">
        {drag.drag?.problem ?? ""}
      </p>
      {drag.drag && <DragGhost drag={drag.drag} rows={rows} />}
      <MoveToSheet
        source={moving}
        onClose={() => setMoving(null)}
        onMoved={(folder) => {
          if (moving && folder) expand(folderKey(moving.notebook, folder));
        }}
      />
      <NewFolderDialog
        place={creating}
        onClose={() => setCreating(null)}
        onCreated={() => {
          if (creating?.expandKey) onToggle(creating.expandKey);
        }}
      />
    </>
  );
}

/** The dragged item's name beside the pointer, and where it is going or why it can't. */
function DragGhost({ drag, rows }: { drag: DragState; rows: readonly TreeRow[] }) {
  const over = drag.overKey ? rows.find((row) => row.key === drag.overKey) : undefined;
  const destination = drag.target
    ? drag.target.folder
      ? drag.target.folder.slice(drag.target.folder.lastIndexOf("/") + 1)
      : over?.kind === "notebook"
        ? over.label
        : "the top level"
    : null;
  const line = drag.problem ?? (destination !== null ? `Move to ${destination}` : null);
  return createPortal(
    <div
      aria-hidden
      className="pointer-events-none fixed top-0 left-0 z-50 max-w-64 rounded-md bg-popover px-2 py-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 select-none"
      style={{ transform: `translate(${drag.x + 14}px, ${drag.y + 10}px)` }}
    >
      <div className="truncate">{drag.label}</div>
      {line && <div className={cn("truncate text-xs", drag.problem ? "text-destructive" : "text-muted-foreground")}>{line}</div>}
    </div>,
    document.body,
  );
}

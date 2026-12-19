"use client";

import { ChevronDown, ChevronRight, Ellipsis, FileText, Folder, FolderOpen, Notebook } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { NotebookRowMenu } from "@/components/notebooks";
import { formatNoteCount, type TreeRow } from "@/lib/notebook-tree";
import { cn } from "@/lib/utils";
import type { TreeDrag } from "./tree-drag";
import { openRowMenuFrom } from "./tree-row-menu";

/** Folders keep indenting this deep, then stop: a path 12 folders deep still leaves room for its names. */
const MAX_INDENT_DEPTH = 6;
const INDENT_PX = 14;

const number = new Intl.NumberFormat("en");

/** One row of the notebook tree: a notebook, folder or note, its rename field in place, and its "…". */
export function TreeRowView({
  row,
  current,
  renaming,
  menuOpen,
  drag,
  onOpen,
  onToggle,
  onCreateIn,
  onCreateFolder,
  onRename,
  onRenameCommit,
  onRenameCancel,
}: {
  row: TreeRow;
  current: boolean;
  renaming: boolean;
  menuOpen: boolean;
  drag: TreeDrag;
  onOpen: (id: string, event: MouseEvent) => void;
  onToggle: (key: string) => void;
  onCreateIn?: (notebook: string, event: MouseEvent) => void;
  onCreateFolder: () => void;
  onRename: () => void;
  onRenameCommit: (name: string) => void;
  onRenameCancel: () => void;
}) {
  const labelId = useId();
  const expandable = row.kind !== "note";
  const expanded = expandable ? row.expanded : undefined;
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const Icon = row.kind === "notebook" ? Notebook : row.kind === "note" ? FileText : expanded ? FolderOpen : Folder;
  const count = row.kind === "notebook" ? row.notebook.noteCount : null;
  const title = count === null ? row.label : `${row.label}: ${formatNoteCount(count)}`;
  const paddingLeft = 8 + Math.min(row.depth, MAX_INDENT_DEPTH) * INDENT_PX;
  const dragging = drag.drag;
  const dropState = dragging?.overKey === row.key ? (dragging.problem ? "invalid" : "valid") : undefined;
  const isSource =
    !!dragging &&
    (row.kind === "note"
      ? dragging.source.kind === "note" && dragging.source.id === row.note.id
      : row.kind === "folder" && dragging.source.kind === "folder" && dragging.source.path === row.folder.path);
  // A notebook row's "…" is the notebook menu (new note, collaborators, leaving), which sits beside the row.
  const notebookMenu = row.kind === "notebook" && onCreateIn ? row.notebook.id : null;

  const leading = (
    <>
      {expandable ? (
        <Chevron aria-hidden className="size-3.5 shrink-0 text-muted-foreground/70" />
      ) : (
        <span aria-hidden className="size-3.5 shrink-0" />
      )}
      <Icon aria-hidden className="size-4 shrink-0" />
    </>
  );

  return (
    <div
      data-tree-row={row.key}
      data-renaming={renaming || undefined}
      data-drop={dropState}
      className="group group/notebook relative flex h-full items-center gap-0.5"
    >
      {renaming ? (
        <div
          style={{ paddingLeft }}
          className="flex h-full w-full min-w-0 items-center gap-1.5 rounded-md bg-sidebar-accent pr-2 text-base text-sidebar-foreground md:text-sm"
        >
          {leading}
          <RenameField
            label={row.kind === "note" ? "Note title" : "Folder name"}
            initial={row.label}
            onCommit={onRenameCommit}
            onCancel={onRenameCancel}
          />
        </div>
      ) : (
        <button
          type="button"
          title={title}
          aria-expanded={expanded}
          aria-current={current ? "page" : undefined}
          onPointerDown={(event) => drag.onPointerDown(event, row)}
          onClick={(event) => {
            if (drag.consumeClick()) return;
            if (row.kind === "note") onOpen(row.note.id, event);
            else onToggle(row.key);
          }}
          onKeyDown={(event) => {
            if (event.key === "F2" && row.kind !== "notebook") {
              event.preventDefault();
              onRename();
            }
          }}
          style={{ paddingLeft }}
          className={cn(
            "pressable flex h-full w-full min-w-0 items-center gap-1.5 rounded-md text-left text-base outline-none hover:bg-sidebar-accent/60 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring/50 md:text-sm",
            // Room for the row's "…", which overlays the end of the row (always on a phone, on hover on desktop).
            notebookMenu ? "pr-2" : "pr-10 md:pr-2",
            row.kind === "notebook" ? "font-medium text-sidebar-foreground" : "text-muted-foreground",
            current && "bg-sidebar-accent text-sidebar-accent-foreground",
            isSource && "opacity-50",
            dropState === "valid" && "bg-sidebar-accent text-sidebar-foreground ring-1 ring-ring/60 ring-inset",
            dropState === "invalid" && "ring-1 ring-destructive/50 ring-inset",
          )}
        >
          {leading}
          <span id={labelId} className="min-w-0 flex-1 truncate">
            {row.label}
          </span>
          {count !== null && (
            <span aria-hidden className="shrink-0 text-xs text-muted-foreground/70 tabular-nums">
              {number.format(count)}
            </span>
          )}
        </button>
      )}
      {!renaming && notebookMenu && (
        <NotebookRowMenu
          notebookId={notebookMenu}
          name={row.label}
          onCreateNote={(event) => onCreateIn?.(notebookMenu, event)}
          onCreateFolder={onCreateFolder}
        />
      )}
      {!renaming && !notebookMenu && (
        // The row's "…": named "Actions" and described by the row, so a note called "Old" isn't matched twice.
        <button
          type="button"
          data-row-menu
          aria-label="Actions"
          aria-describedby={labelId}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title="Actions"
          onClick={(event: MouseEvent<HTMLButtonElement>) => openRowMenuFrom(event.currentTarget, { instant: event.detail === 0 })}
          className={cn(
            "pressable absolute inset-y-0 right-0 flex w-10 items-center justify-center text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            "md:inset-y-auto md:right-1 md:h-5 md:w-5 md:rounded-sm md:hover:bg-sidebar-accent md:hover:text-sidebar-foreground",
            // Desktop: only while the row is hovered or holds focus, or the menu is open; coarse pointers see it always.
            "md:hidden md:group-hover:flex md:group-focus-within:flex md:pointer-coarse:flex",
            menuOpen && "md:flex",
          )}
        >
          <Ellipsis aria-hidden className="size-4" />
        </button>
      )}
    </div>
  );
}

/** The row's label as an input: Enter keeps the new name, Escape the old one, and so does leaving. */
function RenameField({
  label,
  initial,
  onCommit,
  onCancel,
}: {
  label: string;
  initial: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);

  useLayoutEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  function finish(commit: boolean) {
    if (done.current) return;
    done.current = true;
    if (commit && value.trim() !== "" && value !== initial) onCommit(value);
    else onCancel();
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  }

  return (
    <input
      ref={input}
      aria-label={label}
      value={value}
      onChange={(event) => setValue(event.currentTarget.value)}
      onKeyDown={onKeyDown}
      onBlur={() => finish(true)}
      autoComplete="off"
      enterKeyHint="done"
      className="h-7 min-w-0 flex-1 rounded-sm bg-background px-1 text-base text-foreground ring-1 ring-ring/60 outline-none md:pointer-fine:h-5 md:pointer-fine:text-sm"
    />
  );
}

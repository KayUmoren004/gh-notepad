"use client";

import { MoveHorizontal } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { HistoryButton, HistoryPanel, useHistoryPanel } from "@/components/history";
import { usePaletteAction } from "@/components/palette";
import { RichTextMode, type RichTextModeHandle } from "@/components/rich-text-mode";
import { ShareButton } from "@/components/share";
import { DESKTOP, TopBar, useMediaQuery, type BackHandler } from "@/components/shell";
import { ModeToggle, SourceMode } from "@/components/source-mode";
import {
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { breadcrumbOf } from "@/lib/notebook-tree";
import { NOTE_WIDTHS, useNoteWidth, type NoteWidth } from "./note-width";
import { MoreMenu } from "./more-menu";
import { useNoteImages } from "./note-images";
import {
  cursorAnchor,
  deviceStorage,
  findAnchor,
  initialMode,
  rememberMode,
  type CursorAnchor,
  type EditingMode,
} from "@/lib/source-mode";
import { useNote, useNotepad } from "./notepad-provider";
import { SyncIndicator } from "./sync-indicator";
import { TagField } from "./tag-field";

/** What either mode's editor offers: focus, and the cursor's place for carrying it across a switch. */
type BodyHandle = Pick<RichTextModeHandle, "focus" | "selection" | "placeCursor">;

/** Mod+Shift+M switches between rich text mode and source mode. */
const isModeShortcut = (event: KeyboardEvent) =>
  (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "m";

/** The palette lists a note width while a note is open on a desktop. */
function WidthPaletteAction({ width, label, onChange }: { width: NoteWidth; label: string; onChange: (next: NoteWidth) => void }) {
  usePaletteAction({
    id: `note-width-${width}`,
    label: `Note width: ${label}`,
    keywords: "wide narrow full column layout",
    icon: MoveHorizontal,
    run: () => onChange(width),
  });
  return null;
}

/**
 * The editor for one note, given its id: a title (the note's file name) and its
 * body in rich text mode or source mode, saved to the device as they change. A
 * sync that changes the body is merged into the open mode in place. The mode
 * is remembered per note on this device, and switching carries the cursor to
 * near the same place. On a desktop the column's width is a choice of three,
 * one for every note on this device. Self-contained, so layouts can place it anywhere.
 */
export function NoteEditor({
  noteId,
  focusTitle = false,
  onBack,
}: {
  noteId: string;
  /** Puts the cursor in the title with it selected, for a note just created. */
  focusTitle?: boolean;
  /** On a phone, where the note covers the tree, the top bar's back button calls this. */
  onBack?: BackHandler;
}) {
  const { store } = useNotepad();
  const note = useNote(noteId);
  const { login } = store.account;
  const article = useRef<HTMLElement>(null);
  const title = useRef<HTMLTextAreaElement>(null);
  const body = useRef<BodyHandle | null>(null);
  // What the member is typing into the title: the stored title is sanitised, and mustn't fight the keyboard.
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  const images = useNoteImages(note);
  const [mode, setMode] = useState<EditingMode>(() => initialMode(deviceStorage(), login, noteId, note?.body ?? ""));
  // After a switch: the cursor to put in the other mode as soon as it exists.
  const carried = useRef<{ anchor: CursorAnchor; focus: boolean } | null>(null);
  const history = useHistoryPanel();
  const [width, setWidth] = useNoteWidth();
  // A phone's note already fills the screen: the choice is offered where it changes something.
  const desktop = useMediaQuery(DESKTOP);

  useEffect(() => {
    if (!focusTitle) return;
    title.current?.focus();
    title.current?.select();
  }, [focusTitle, noteId]);

  // A pull can re-title the note while its title is focused but not yet typed into (a fresh "Untitled"
  // becomes "Untitled 2" when another device created one at the same moment). The new value drops the
  // selection, so keystrokes would be appended to it: select the whole title again, so the next keystroke
  // still replaces it. A draft is left alone: the member sees what they typed, and renames go on from it.
  const storedTitle = note?.title;
  useLayoutEffect(() => {
    const input = title.current;
    if (titleDraft !== null || !input || document.activeElement !== input) return;
    input.select();
  }, [storedTitle, titleDraft]);

  // The title wraps to show all of itself; `field-sizing: content` grows its field, and where a browser lacks it, this does.
  const shownTitle = titleDraft ?? storedTitle;
  useLayoutEffect(() => {
    const field = title.current;
    if (!field || CSS.supports("field-sizing", "content")) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [shownTitle]);

  function switchMode(next: EditingMode) {
    if (next === mode) return;
    const location = body.current?.selection();
    const active = document.activeElement;
    const focus = !!active && active !== title.current && (article.current?.contains(active) ?? false);
    carried.current = location ? { anchor: cursorAnchor(location), focus } : null;
    rememberMode(deviceStorage(), login, noteId, next);
    setMode(next);
  }

  /** Both modes attach here; after a switch, the new one receives the carried cursor once its editor exists. */
  const attachBody = useCallback((handle: BodyHandle | null) => {
    body.current = handle;
    const pending = carried.current;
    if (!handle || !pending) return;
    const location = handle.selection();
    if (!location) return;
    carried.current = null;
    const { block, offset } = findAnchor(location.blocks, pending.anchor);
    // The handle attaches while React is still committing, and the editor behind it may still be mounting
    // (rich text mode reconfigures its state as its content mounts): place the cursor once that has settled.
    requestAnimationFrame(() => {
      if (body.current === handle) handle.placeCursor(block, offset, pending.focus);
    });
  }, []);

  // The palette lists the switch to the other mode while this note is open.
  usePaletteAction({
    id: "switch-mode",
    label: mode === "source" ? "Switch to rich text mode" : "Switch to source mode",
    keywords: "toggle editing markdown",
    run: () => switchMode(mode === "source" ? "rich-text" : "source"),
  });

  if (!note) return null;

  return (
    <article
      ref={article}
      className="flex h-full min-h-0 flex-col"
      onKeyDown={(event) => {
        if (!isModeShortcut(event)) return;
        event.preventDefault();
        switchMode(mode === "source" ? "rich-text" : "source");
      }}
    >
      <TopBar
        crumbs={breadcrumbOf(note)}
        onBack={onBack}
        backLabel={note.folder ? note.folder.slice(note.folder.lastIndexOf("/") + 1) : "Notes"}
      >
        <SyncIndicator note={note} className="px-2" />
        {/* The note's actions: the mode toggle now, history, share and more as their tickets land. */}
        <div data-slot="note-actions" className="flex shrink-0 items-center gap-0.5">
          <ModeToggle mode={mode} onChange={switchMode} />
          <HistoryButton open={history.open} onToggle={history.toggle} />
          <ShareButton noteId={noteId} />
          <MoreMenu note={note} onRename={() => (title.current?.focus(), title.current?.select())}>
            {desktop && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuGroup>
                  <DropdownMenuLabel>Width</DropdownMenuLabel>
                  <DropdownMenuRadioGroup value={width.value} onValueChange={(next) => setWidth(next as NoteWidth)}>
                    {NOTE_WIDTHS.map(({ value, label }) => (
                      <DropdownMenuRadioItem key={value} value={value}>
                        {label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuGroup>
              </>
            )}
          </MoreMenu>
        </div>
      </TopBar>

      {desktop &&
        NOTE_WIDTHS.filter(({ value }) => value !== width.value).map(({ value, label }) => (
          <WidthPaletteAction key={value} width={value} label={label} onChange={setWidth} />
        ))}
      <div className="flex min-h-0 flex-1">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-safe">
        <div className={cn("mx-auto flex w-full flex-col gap-4 px-6 pt-3 pb-24 md:pt-14", width.className)}>
          {/* A textarea so a long title wraps in full; it stays one line of text: Enter moves to the body, pasted line breaks become spaces. */}
          <textarea
            ref={title}
            aria-label="Title"
            placeholder="Untitled"
            rows={1}
            value={titleDraft ?? note.title}
            onChange={(event) => {
              const value = event.currentTarget.value.replace(/[\r\n]+/g, " ");
              setTitleDraft(value);
              store.rename(noteId, value);
            }}
            onBlur={() => setTitleDraft(null)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                body.current?.focus();
              }
            }}
            enterKeyHint="next"
            autoComplete="off"
            className="field-sizing-content w-full min-w-0 resize-none overflow-hidden bg-transparent text-3xl font-semibold tracking-tight wrap-anywhere text-foreground outline-none placeholder:text-muted-foreground"
          />
          <TagField noteId={noteId} className="-mt-2" />
          {images.element}
          {mode === "source" ? (
            <SourceMode
              key={noteId}
              ref={attachBody}
              label="Note text"
              value={note.body}
              onChange={(text) => store.editBody(noteId, text)}
            />
          ) : (
            <RichTextMode
              key={noteId}
              ref={attachBody}
              label="Note text"
              value={note.body}
              onChange={(text) => store.editBody(noteId, text)}
              {...images.editorProps}
            />
          )}
        </div>
      </div>
      <HistoryPanel note={note} open={history.open} instant={history.instant} onClose={history.close} imageSrc={images.editorProps.imageSrc} />
      </div>
    </article>
  );
}

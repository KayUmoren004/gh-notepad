"use client";

import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { DESKTOP, newNoteShortcutLabel, NoteScreen, Sidebar, SidebarProvider, TopBar, useMediaQuery, useNoteRoute, useShortcuts, useSidebar, useThemeColor, type BackHandler, type ScreenPhase } from "@/components/shell";
import { themeColors } from "@/app/theme-colors";
import { CommandPalette, usePaletteAction } from "@/components/palette";
import { SharingAvailableProvider } from "@/components/share";
import { TrashView } from "@/components/trash";
import { Button } from "@/components/ui/button";
import type { Member } from "@/lib/auth";
import { FIXTURE_ACCOUNTS, type UiStateName } from "@/lib/dev-fixtures/states";
import { cn } from "@/lib/utils";
import { DevDataToggle } from "./dev-data-toggle";
import { NoteEditor } from "./note-editor";
import { NotepadProvider, useNote, useNotepad, useSyncStatus } from "./notepad-provider";

/**
 * The signed-in member as the shell shows them: the profile fields of `Member`.
 * A type-only import, erased before bundling, so the server-only `@/lib/auth`
 * never reaches the client.
 */
export type ShellMember = Pick<Member, "id" | "login" | "avatarUrl">;

/** What the note screen shows: a note, or the Trash. */
type Screen = { kind: "note"; id: string } | { kind: "trash" };

function sameScreen(a: Screen, b: Screen | null): boolean {
  return a.kind === b?.kind && (a.kind === "trash" || (b.kind === "note" && a.id === b.id));
}

/**
 * The notes screen: the sidebar's notebook tree and the note the URL names.
 * Everything reads from the device store; sync runs in the background.
 * `devData` (development only, `lib/dev-fixtures/gate.ts`) swaps the member's
 * notebooks for a fixture state and shows the toggle that picks it.
 * `sharing` is whether this deployment can publish share links.
 */
export function NotesApp({
  member,
  devData = null,
  sharing = true,
}: {
  member: ShellMember;
  devData?: { state: UiStateName | null; shown: boolean } | null;
  sharing?: boolean;
}) {
  const fixture = devData?.state ?? null;
  const account = fixture ? FIXTURE_ACCOUNTS[fixture] : { id: member.id, login: member.login };
  // A fixture is someone else's notebooks: the sidebar names its account, not the member's.
  const shown = fixture ? { ...account, avatarUrl: "" } : member;
  return (
    <>
      <NotepadProvider
        key={fixture ?? "member"}
        account={account}
        fixture={fixture}
        fallback={<p className="m-auto text-sm text-muted-foreground">Opening your notes…</p>}
      >
        <SharingAvailableProvider value={sharing}>
          <SidebarProvider>
            <Shell member={shown} />
          </SidebarProvider>
        </SharingAvailableProvider>
      </NotepadProvider>
      {devData?.shown && <DevDataToggle state={fixture} />}
    </>
  );
}

function Shell({ member }: { member: ShellMember }) {
  const { store, engine } = useNotepad();
  const route = useNoteRoute();
  const sidebar = useSidebar();
  const desktop = useMediaQuery(DESKTOP);
  const [createdId, setCreatedId] = useState<string | null>(null);
  // Whether the next push or pop of the note screen slides: taps do, keyboard actions never.
  const [animate, setAnimate] = useState(true);
  const [screenPhase, setScreenPhase] = useState<ScreenPhase>("closed");
  const noteOpen = route.noteId !== null;
  // A note or the Trash: what the note screen shows.
  const screenOpen = noteOpen || route.trash;
  // The browser's toolbar and status bar blend with the top of the screen: on a phone the sidebar at home, the page in a note.
  useThemeColor({ phone: screenOpen ? themeColors.background : themeColors.sidebar, desktop: themeColors.background });

  const show = useCallback(
    (id: string, { instant = false } = {}) => {
      setAnimate(!instant);
      if (id === route.noteId) return;
      // Switching notes is a good moment to sync what was just written.
      engine.requestSync();
      route.open(id);
    },
    [engine, route],
  );
  const create = useCallback(
    ({ instant = false, notebook }: { instant?: boolean; notebook?: string } = {}) => {
      const id = store.createNote({ notebook });
      setCreatedId(id);
      setAnimate(!instant);
      // No sync asked for here: one running while the title is typed would push the part typed so far.
      // The edit itself schedules the next sync, after typing pauses (the sync engine's typing pause).
      route.open(id);
    },
    [store, route],
  );
  const back = useCallback(({ instant = false }: { instant?: boolean } = {}) => {
    setAnimate(!instant);
    engine.requestSync();
    route.close();
  }, [engine, route]);
  const openTrash = useCallback(
    ({ instant = false } = {}) => {
      setAnimate(!instant);
      if (!route.trash) route.openTrash();
    },
    [route],
  );

  const newNote = useCallback(() => create({ instant: true }), [create]);
  const toggleSidebar = useCallback(() => sidebar.toggle({ instant: true }), [sidebar]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const search = useCallback(() => setPaletteOpen((open) => !open), []);
  useShortcuts({ newNote, toggleSidebar, search });
  const openFromPalette = useCallback((id: string) => show(id, { instant: true }), [show]);
  usePaletteAction({ id: "go-to-trash", label: "Go to Trash", keywords: "deleted restore bin", icon: Trash2, run: () => openTrash({ instant: true }) });

  // What was last on the note screen (a note, or the Trash) stays there while a phone's note screen slides out.
  const current: Screen | null = route.trash ? { kind: "trash" } : route.noteId !== null ? { kind: "note", id: route.noteId } : null;
  const [lastScreen, setLastScreen] = useState(current);
  if (current !== null && !sameScreen(current, lastScreen)) setLastScreen(current);
  const closing = !screenOpen && !desktop && animate && screenPhase !== "closed";
  const viewed = current ?? (closing ? lastScreen : null);

  // Under a settled note screen the tree goes invisible: it keeps its scroll position, takes no taps.
  const treeCovered = !desktop && screenOpen && screenPhase === "open";

  return (
    <div className="flex h-full w-full">
      <div
        inert={desktop ? sidebar.collapsed : screenOpen}
        data-collapsed={sidebar.collapsed || undefined}
        data-instant={sidebar.instant || undefined}
        className={cn(
          "relative w-full shrink-0 overflow-hidden md:w-68",
          "md:transition-[width] md:duration-(--duration-base) md:ease-out motion-reduce:md:transition-none data-[instant]:md:transition-none",
          "data-[collapsed]:md:w-0",
          treeCovered && "max-md:invisible",
        )}
      >
        <Sidebar
          member={member}
          openId={route.noteId}
          onOpen={show}
          onCreate={(options) => create(options)}
          onSearch={search}
          trashOpen={route.trash}
          onOpenTrash={(options) => openTrash(options)}
          className={cn(
            "md:transition-[translate,opacity] md:duration-(--duration-base) md:ease-out motion-reduce:md:transition-[opacity] in-data-[instant]:md:transition-none",
            sidebar.collapsed && "md:-translate-x-full md:opacity-0",
          )}
        />
      </div>

      <NoteScreen open={screenOpen} animate={!desktop && animate} onBack={back} onPhaseChange={setScreenPhase}>
        {viewed?.kind === "trash" ? (
          <TrashView onBack={back} />
        ) : viewed ? (
          // Keyed by note: the editor's per-note state (mode, title draft) starts afresh with each note.
          <NoteView key={viewed.id} id={viewed.id} focusTitle={viewed.id === createdId} onBack={back} />
        ) : (
          <NothingOpen />
        )}
      </NoteScreen>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} onOpenNote={openFromPalette} onNewNote={newNote} />
    </div>
  );
}

/** The note the URL names, or what stands in for it while sync looks, or when it never arrives. */
function NoteView({ id, focusTitle, onBack }: { id: string; focusTitle: boolean; onBack: BackHandler }) {
  const { store } = useNotepad();
  const note = useNote(id);
  const status = useSyncStatus();
  const title = note?.title;

  useEffect(() => {
    if (title === undefined) return;
    document.title = `${title} · Notepad`;
    return () => {
      document.title = "Notes · Notepad";
    };
  }, [title]);

  // Deleted elsewhere (another device, or with its folder) while open, or opened from an old link.
  if (note?.trashed != null) {
    return (
      <div className="flex h-full flex-col">
        <TopBar onBack={onBack} />
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6">
          <p className="max-w-xs text-center text-sm text-pretty text-muted-foreground">&ldquo;{note.title}&rdquo; is in the Trash.</p>
          <Button variant="secondary" size="sm" onClick={() => store.restoreNote(id)}>
            Restore
          </Button>
        </div>
      </div>
    );
  }
  if (note) return <NoteEditor noteId={id} focusTitle={focusTitle} onBack={onBack} />;

  // Until the first sync has had its say, the note may still be on its way.
  const looking = status.state === "syncing" || (status.state === "idle" && status.lastSyncedAt === null);
  return (
    <div className="flex h-full flex-col">
      <TopBar onBack={onBack} />
      <div className="flex flex-1 items-center justify-center px-6">
        <p aria-live="polite" className="max-w-xs text-center text-sm text-pretty text-muted-foreground">
          {looking ? "Opening…" : "This note isn't in your notebooks."}
        </p>
      </div>
    </div>
  );
}

/** Desktop, with nothing open: the sidebar is where to go. */
function NothingOpen() {
  return (
    <div className="flex h-full flex-col">
      <TopBar />
      <div className="flex flex-1 items-center justify-center px-6">
        <p className="max-w-xs text-center text-sm text-pretty text-muted-foreground">
          Pick a note from the sidebar, or press{" "}
          <kbd className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">{newNoteShortcutLabel()}</kbd> to
          start a new one.
        </p>
      </div>
    </div>
  );
}

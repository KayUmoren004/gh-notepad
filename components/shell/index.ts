/**
 * The app shell: the sidebar with the notebook tree, the note's top bar with
 * its breadcrumb, the phone's push/pop note screen, and the note URL.
 *
 * - `/notes/<id>` names the open note by id (`useNoteRoute`); opening a note
 *   is a history entry made with pushState, so the device store stays open
 *   and nothing is fetched. `/notes/trash` shows the Trash view there instead.
 * - Desktop (`DESKTOP`): the sidebar beside a centred editor, collapsible and
 *   remembered per device (`SidebarProvider`). Other per-device choices go
 *   through `useDevicePreference` (localStorage, never synced). Phone: the sidebar is the home
 *   screen and `NoteScreen` pushes the note over it.
 * - On a phone the browser's toolbar and status bar take the colour of the
 *   screen shown (`useThemeColor`): the sidebar's at home, the page's in a note.
 * - The tree is virtualised, so notebooks with thousands of notes scroll smoothly.
 * - Folders: "New folder" (`NewFolderDialog`), inline renames, and moving by
 *   drag and drop on desktop (`tree-drag.ts`) or the Move to… sheet
 *   (`MoveToSheet`), with the row menu (`tree-row-menu.tsx`) offering all of
 *   it on a right click or the row's "…".
 * - Motion: tap-initiated pushes and the sidebar's collapse use the motion
 *   tokens; keyboard actions (`useShortcuts`) never animate.
 *
 * Extra entry file: `@/components/shell/media` (media queries, `matchesMedia`,
 * `newNoteShortcutLabel`), for the callers that can't take this barrel. The
 * command palette, because the shell imports the palette (a cycle); and the
 * rich text editor's format bar and input-modality check, which would
 * otherwise pull the sidebar and the notepad provider into every chunk the
 * editor is in (the `/dev/rich-text` harness has neither).
 */
export { Breadcrumb } from "./breadcrumb";
export { useDevicePreference } from "./device-preferences";
export { NewFolderAction, NewFolderDialog, type FolderPlace, type NewFolderDialogProps } from "./folder-dialogs";
export { DESKTOP, newNoteShortcutLabel, useMediaQuery } from "./media";
export { MoveToSheet, type MoveToSheetProps } from "./move-to-sheet";
export { noteIdOfPath, pathOfNote, TRASH_PATH, useNoteRoute, type NoteRoute } from "./note-route";
export { durationMs, usePresence, type DurationToken } from "./presence";
export { NoteScreen, type NoteScreenProps, type ScreenPhase } from "./note-screen";
export { useShortcuts } from "./shortcuts";
export { Sidebar, type SidebarProps } from "./sidebar";
export { SidebarProvider, useOptionalSidebar, useSidebar, type SidebarState } from "./sidebar-state";
export { useThemeColor } from "./theme-color";
export { TopBar, type BackHandler, type TopBarProps } from "./top-bar";

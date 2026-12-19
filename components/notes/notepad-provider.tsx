"use client";

import { createContext, use, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { deleteDeviceData, openDeviceStore, type Account, type DeviceStore, type FailedAttachment, type Note } from "@/lib/device-store";
import { buildNotebookTrees, notebookName, recentNotes, type NotebookTree } from "@/lib/notebook-tree";
import type { UiStateName } from "@/lib/dev-fixtures/states";
import { createRemote, type Remote } from "@/lib/remote";
import { createSyncEngine, type SyncEngine, type SyncStatus } from "@/lib/sync-engine";
import { filterByTags, indexTags, type TagIndex } from "@/lib/tags";

/** The app's client side for one signed-in member: their device store, its sync engine, and the remote both reach GitHub through. */
export interface Notepad {
  store: DeviceStore;
  engine: SyncEngine;
  /** For calls that aren't part of sync: a note's history, and shared notebooks' collaborators and invitations. */
  remote: Remote;
}

/** A notebook on this device, as the shell names it. */
export interface NotebookSummary {
  id: string;
  /** The repository's name: what the sidebar shows. */
  name: string;
  owner: string;
  repo: string;
  kind: "personal" | "shared";
  /** Whether the member owns it (and manages its collaborators) or collaborates on it. */
  role: "owner" | "collaborator";
}

const NotepadContext = createContext<Notepad | null>(null);

/** The device store and remote for the member's own notebooks. */
async function openMemberNotepad(account: Account): Promise<{ store: DeviceStore; remote: Remote }> {
  return { store: await openDeviceStore({ account }), remote: createRemote() };
}

/**
 * The device store and remote for a fixture state of the development-only
 * data toggle: the fixture module loads as its own chunk, only here, and the
 * store is the fixture account's own, emptied first so every load starts from
 * the fixture as it is. The member's notes are never touched.
 */
async function openFixtureNotepad(account: Account, state: UiStateName): Promise<{ store: DeviceStore; remote: Remote }> {
  const { createFixtureRemote, uiState } = await import("@/lib/dev-fixtures");
  await deleteDeviceData(account);
  return { store: await openDeviceStore({ account }), remote: createFixtureRemote(uiState(state, { member: account.login })) };
}

/**
 * Opens the member's device store, starts background sync, and provides both
 * to everything inside. Renders `fallback` until the device's notes are loaded.
 * With `fixture` (development only), `account` is the fixture's and the
 * remote serves that fixture state instead of GitHub.
 */
export function NotepadProvider({
  account,
  fixture = null,
  fallback,
  children,
}: {
  account: Account;
  fixture?: UiStateName | null;
  fallback: ReactNode;
  children: ReactNode;
}) {
  const [notepad, setNotepad] = useState<Notepad | null>(null);
  const [failed, setFailed] = useState(false);
  const { id, login } = account;

  useEffect(() => {
    let cancelled = false;
    let opened: Notepad | null = null;
    (fixture ? openFixtureNotepad({ id, login }, fixture) : openMemberNotepad({ id, login })).then(
      ({ store, remote }) => {
        if (cancelled) {
          void store.close();
          return;
        }
        const engine = createSyncEngine({ store, remote });
        engine.start();
        opened = { store, engine, remote };
        setNotepad(opened);
      },
      (error: unknown) => {
        console.error("Opening this device's notes failed", error);
        if (!cancelled) setFailed(true);
      },
    );
    return () => {
      cancelled = true;
      if (opened) {
        opened.engine.stop();
        void opened.store.close();
      }
      setNotepad(null);
    };
  }, [id, login, fixture]);

  if (failed) {
    return (
      <p role="alert" className="m-auto max-w-sm px-6 text-center text-sm text-muted-foreground">
        This browser won&apos;t let the notepad store notes on this device. Private browsing modes sometimes block it.
      </p>
    );
  }
  if (!notepad) return fallback;
  return <NotepadContext value={notepad}>{children}</NotepadContext>;
}

export function useNotepad(): Notepad {
  const notepad = use(NotepadContext);
  if (!notepad) throw new Error("useNotepad needs a NotepadProvider");
  return notepad;
}

/** Every note on the device, by title. */
export function useNotes(): Note[] {
  const { store } = useNotepad();
  const { notes } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  return useMemo(
    () =>
      [...notes.values()].sort((a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" })),
    [notes],
  );
}

/** Narrows the notes a list shows: with `tags`, only the notes carrying every one of them. */
export interface NoteListOptions {
  tags?: readonly string[];
}

/** The tag option as a stable value, so a caller passing a fresh array each render doesn't recompute. */
function useTagSelection(tags: readonly string[] | undefined): readonly string[] {
  const joined = tags?.join("\u0000") ?? "";
  return useMemo(() => (joined ? joined.split("\u0000") : []), [joined]);
}

/**
 * Every notebook on the device as a tree of folders and notes: the personal
 * notebook first (always there), then the shared ones by name. With `tags`,
 * only the matching notes and the folders holding them.
 */
export function useNotebookTrees({ tags }: NoteListOptions = {}): NotebookTree[] {
  const { store } = useNotepad();
  const { notes, notebooks, folders } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const selected = useTagSelection(tags);
  return useMemo(() => {
    const trees = buildNotebookTrees(filterByTags(notes.values(), selected), {
      notebooks: [store.personalNotebook, ...notebooks.keys()],
      // Folders kept while empty hold no matching notes, so a tag filter leaves them out.
      folders: selected.length === 0 ? folders.values() : [],
    });
    return [...trees.filter((tree) => tree.id === store.personalNotebook), ...trees.filter((tree) => tree.id !== store.personalNotebook)];
  }, [notes, notebooks, folders, selected, store.personalNotebook]);
}

/** Every notebook on the device: the personal notebook first, then the shared ones by name. */
export function useNotebooks(): NotebookSummary[] {
  const { store } = useNotepad();
  const { notebooks } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  return useMemo(() => {
    const { login } = store.account;
    const [personalOwner] = store.personalNotebook.split("/");
    const summaries = new Map<string, NotebookSummary>();
    summaries.set(store.personalNotebook, {
      id: store.personalNotebook,
      name: notebookName(store.personalNotebook),
      owner: personalOwner,
      repo: notebookName(store.personalNotebook),
      kind: "personal",
      role: "owner",
    });
    for (const notebook of notebooks.values()) {
      if (summaries.has(notebook.id)) continue;
      summaries.set(notebook.id, {
        id: notebook.id,
        name: notebookName(notebook.id),
        owner: notebook.owner,
        repo: notebook.repo,
        kind: "shared",
        role: notebook.owner.toLowerCase() === login.toLowerCase() ? "owner" : "collaborator",
      });
    }
    const [personal, ...shared] = summaries.values();
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    shared.sort((a, b) => collator.compare(a.name, b.name) || a.id.localeCompare(b.id));
    return [personal, ...shared];
  }, [notebooks, store.account, store.personalNotebook]);
}

/** One notebook by id, or `undefined` once it has left the device. */
export function useNotebook(id: string): NotebookSummary | undefined {
  const notebooks = useNotebooks();
  return notebooks.find((notebook) => notebook.id === id);
}

/** The last edited notes, newest first, at most `limit`; with `tags`, among the matching notes only. */
export function useRecentNotes(limit: number, { tags }: NoteListOptions = {}): Note[] {
  const { store } = useNotepad();
  const { notes } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const selected = useTagSelection(tags);
  return useMemo(() => recentNotes(filterByTags(notes.values(), selected), limit), [notes, selected, limit]);
}

/** Every tag across the device's notebooks, with how many notes carry each. */
export function useTagIndex(): TagIndex {
  const { store } = useNotepad();
  const { notes } = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  return useMemo(() => indexTags(notes.values()), [notes]);
}

/** One note, re-rendering only when that note changes. */
export function useNote(id: string): Note | undefined {
  const { store } = useNotepad();
  const read = () => store.note(id);
  return useSyncExternalStore(store.subscribe, read, read);
}

/** Attachments on this device that the notebook refused, oldest first; re-rendering only when they change. */
export function useFailedAttachments(): readonly FailedAttachment[] {
  const { store } = useNotepad();
  const read = () => store.getState().failedAttachments;
  return useSyncExternalStore(store.subscribe, read, read);
}

export function useSyncStatus(): SyncStatus {
  const { engine } = useNotepad();
  return useSyncExternalStore(engine.subscribe, engine.getStatus, engine.getStatus);
}

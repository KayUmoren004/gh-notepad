import { attachmentContentType } from "@/lib/attachments";
import type { MemberGitHub, NotebookFile } from "@/lib/github-gateway";
import { isTrashPath, readNote, titleOfPath, type NoteFields, type NotebookRef } from "@/lib/notebook-format";
import { ShareStoreConflict, type ShareStore } from "@/lib/share-store";
import { copyFileKey, copyKeys, jsonFile, parseJson, readRecord, replaceRecord, type ReadRecord, type ShareRecord } from "./record";
import { renderShareHtml } from "./render";
import { sharePath } from "./urls";

/** The file of a published copy that holds the rendered note. */
export const SHARE_NOTE_FILE = "note.json";

/** What `note.json` holds: what the public page shows. */
export interface PublishedNote {
  title: string;
  html: string;
  /** The note's `updated` timestamp for the page's "Updated" line, when the note has one. */
  updated: string | null;
}

/** One file of a published copy: the rendered note, or an attachment it shows. */
export interface ShareFile {
  /** Relative to the copy: `note.json`, `attachments/<id>.png`. */
  path: string;
  contentType: string;
  bytes: Uint8Array;
}

export type PublishOutcome =
  | { status: "published"; id: string }
  /**
   * The notebook's head has no note at that path: it hasn't synced yet, or
   * moved. Also when the link was taken down (the note moved to the Trash, or
   * deleted) after this publish started: nothing went up.
   */
  | { status: "no-such-note" }
  /** The note at head carries no share id, or another one, so there is nothing to publish under it. */
  | { status: "not-shared" }
  /** The id belongs to another notebook. */
  | { status: "other-notebook" }
  /** Sharing under that id was stopped: it is never published again. */
  | { status: "stopped" };

export type TakeDownOutcome = { status: "taken-down" } | { status: "stopped" } | { status: "other-notebook" };

/** How many times a publish or take-down reads the record again after losing a race to another one. */
const MAX_ATTEMPTS = 3;

/** Why `notebookKey` may not change the record, if it may not. */
function refusal(read: ReadRecord | null, notebookKey: string): "other-notebook" | "stopped" | null {
  if (!read) return null;
  if (read.record.notebook !== notebookKey) return "other-notebook";
  return read.record.state === "stopped" ? "stopped" : null;
}

/** The note at `path` at the notebook's head, with every file there; `null` when head has no such note. */
async function noteAtHead(gitHub: MemberGitHub, notebook: NotebookRef, path: string): Promise<{ fields: NoteFields; files: NotebookFile[] } | null> {
  const { commit } = await gitHub.getHead(notebook, null);
  const files = await gitHub.listFiles(notebook, commit);
  const note = files.find((file) => file.path === path);
  if (!note) return null;
  const text = (await gitHub.readTextBlobs(notebook, [note.sha]))[note.sha] ?? "";
  return { fields: readNote(text), files };
}

/** The copy's files: the title and rendered body in `note.json`, and each attachment of the notebook the body shows. */
async function renderCopy(gitHub: MemberGitHub, notebook: NotebookRef, path: string, id: string, note: { fields: NoteFields; files: NotebookFile[] }): Promise<ShareFile[]> {
  const inNotebook = new Map(note.files.map((file) => [file.path, file.sha]));
  const { html, attachments } = renderShareHtml(note.fields.body, {
    // Served by the share page's own attachments route, never through the notebook routes.
    attachmentSrc: (attachment) => (inNotebook.has(attachment) ? `${sharePath(id)}/${attachment}` : null),
  });
  const published: PublishedNote = { title: titleOfPath(path), html, updated: note.fields.updated };
  const copy: ShareFile[] = [{ path: SHARE_NOTE_FILE, ...jsonFile(published) }];
  for (const attachment of attachments) {
    const blob = await gitHub.readBlob(notebook, attachment, inNotebook.get(attachment) ?? null);
    if (blob) copy.push({ path: attachment, contentType: attachmentContentType(attachment), bytes: new Uint8Array(blob.bytes) });
  }
  return copy;
}

/**
 * Publishes the note at `path` as it stands at the notebook's head on GitHub,
 * under its share id `id` (the device names it, and the note's frontmatter
 * must carry it; `null` from a tab older than that takes the id the note
 * carries). A note in the Trash is never published, and neither is an id that
 * belongs to another notebook or was stopped.
 *
 * The copy goes up under a key of its own, then the share record is switched
 * to it with a conditional write over the record as read before the note.
 * So a take-down that came after that read wins: the record changed, the
 * switch fails, and this publish removes only the copy it wrote. Losing to
 * another publish instead, it starts again from the record, so the newest
 * note at head goes up. The copy the record named before is removed once it
 * no longer does.
 */
export async function publishShare({
  gitHub,
  notebook,
  notebookKey,
  path,
  id,
  store,
}: {
  gitHub: MemberGitHub;
  notebook: NotebookRef;
  /** Names the notebook for good, through renames and transfers: GitHub's repository id. */
  notebookKey: string;
  path: string;
  id: string | null;
  store: ShareStore;
}): Promise<PublishOutcome> {
  if (isTrashPath(path)) return { status: "not-shared" };
  if (id === null) {
    const carried = (await noteAtHead(gitHub, notebook, path))?.fields.share;
    return carried ? publishShare({ gitHub, notebook, notebookKey, path, id: carried, store }) : { status: "not-shared" };
  }
  for (let attempt = 1; ; attempt++) {
    // Read before the note: a take-down after this point may have come after the note was read, and wins below.
    const read = await readRecord(store, id);
    const refused = refusal(read, notebookKey);
    if (refused) return { status: refused };
    const note = await noteAtHead(gitHub, notebook, path);
    if (!note) return { status: "no-such-note" };
    if (note.fields.share !== id) return { status: "not-shared" };

    const files = await renderCopy(gitHub, notebook, path, id, note);
    const copy = { key: crypto.randomUUID(), files: files.map((file) => file.path) };
    for (const file of files) await store.write(copyFileKey(id, copy.key, file.path), file);
    const record: ShareRecord = { notebook: notebookKey, state: "published", copy };
    if (await replaceRecord(store, id, read, record)) {
      if (read?.record.copy) await store.delete(copyKeys(id, read.record.copy));
      return { status: "published", id };
    }
    await store.delete(copyKeys(id, copy));
    const now = await readRecord(store, id);
    const refusedNow = refusal(now, notebookKey);
    if (refusedNow) return { status: refusedNow };
    if (now?.record.state === "taken-down") return { status: "no-such-note" };
    if (attempt >= MAX_ATTEMPTS) throw new ShareStoreConflict(id);
  }
}

/**
 * Takes the link under `id` down, if the id is this notebook's (or no
 * notebook's yet): the share record says so first, and only then is the copy
 * removed, so from the moment this returns nothing is served under the id,
 * and a publish already on its way can't switch the record back (see
 * `publishShare`). `forGood` stops sharing: nothing is published under the id
 * again. Without it (a shared note moved to the Trash) restoring the note
 * publishes it again under the same id. A link already down stays as it is,
 * and nothing is written.
 *
 * The device takes a trashed note's link down again once the move has landed
 * (`lib/sync-engine/share.ts`): a publish that read the note before the move
 * but started after the first take-down is caught by the second.
 */
export async function takeDownShare({
  notebookKey,
  id,
  store,
  forGood = false,
}: {
  notebookKey: string;
  id: string;
  store: ShareStore;
  forGood?: boolean;
}): Promise<TakeDownOutcome> {
  for (let attempt = 1; ; attempt++) {
    const read = await readRecord(store, id);
    if (read && read.record.notebook !== notebookKey) return { status: "other-notebook" };
    const state = forGood || read?.record.state === "stopped" ? "stopped" : "taken-down";
    if (read?.record.state === state) return { status: state };
    if (await replaceRecord(store, id, read, { notebook: notebookKey, state, copy: null })) {
      if (read?.record.copy) await store.delete(copyKeys(id, read.record.copy));
      return { status: state };
    }
    if (attempt >= MAX_ATTEMPTS) throw new ShareStoreConflict(id);
  }
}

const isPublishedNote = (value: unknown): value is PublishedNote =>
  typeof value === "object" &&
  value !== null &&
  "title" in value &&
  typeof value.title === "string" &&
  "html" in value &&
  typeof value.html === "string" &&
  "updated" in value &&
  (value.updated === null || typeof value.updated === "string");

/** The file at `path` of the copy published under `id`, or `null` when nothing is published there. */
export async function readSharedFile(store: ShareStore, id: string, path: string): Promise<ShareFile | null> {
  const copy = (await readRecord(store, id))?.record.copy;
  if (!copy || !copy.files.includes(path)) return null;
  const file = await store.read(copyFileKey(id, copy.key, path));
  return file ? { path, contentType: file.contentType, bytes: file.bytes } : null;
}

/** The note published under `id`, as the public page shows it, or `null` when nothing is published there. */
export async function readSharedNote(store: ShareStore, id: string): Promise<PublishedNote | null> {
  const value = parseJson(await readSharedFile(store, id, SHARE_NOTE_FILE));
  return isPublishedNote(value) ? value : null;
}

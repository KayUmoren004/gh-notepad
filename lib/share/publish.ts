import { attachmentContentType } from "@/lib/attachments";
import type { MemberGitHub } from "@/lib/github-gateway";
import { isTrashPath, notebookId, readNote, titleOfPath, type NotebookRef, type NotebookRepository } from "@/lib/notebook-format";
import type { ShareFile, ShareStore } from "@/lib/share-store";
import { renderShareHtml } from "./render";
import { sharePath } from "./urls";

/** The file of a published copy that holds the rendered note. */
export const SHARE_NOTE_FILE = "note.json";

/** What `note.json` holds: what the public page shows, and who may replace it. */
export interface PublishedNote {
  title: string;
  html: string;
  /** The note's `updated` timestamp for the page's "Updated" line, when the note has one. */
  updated: string | null;
  /** `owner/repo`, lowercased: only this notebook may republish or revoke the copy. Never shown. */
  notebook: string;
}

export type PublishOutcome =
  | { status: "published"; id: string }
  /**
   * The notebook's head has no note at that path: it hasn't synced yet, or
   * moved. Also when the note left (moved to the Trash, deleted) while it was
   * being published: the copy was taken back down.
   */
  | { status: "no-such-note" }
  /** The note at head (or in the Trash) carries no share id, or another one, so there is nothing to publish under it. */
  | { status: "not-shared" }
  /** Another notebook's copy already lives under that id. */
  | { status: "taken" }
  /** The member stopped sharing under that id: it is never published again. */
  | { status: "revoked" };

export type RevokeOutcome = { status: "revoked" } | { status: "taken" };

/** Which notebook a published copy came from: the notebook's id. */
const notebookKey = ({ owner, repo }: NotebookRepository) => notebookId(owner, repo);

/**
 * Marks the store keeps beside a copy, never inside it (publishing replaces
 * the copy's files), under keys no share link can name:
 *
 * - `<id>.down`: the latest take-down of the copy, by which notebook, with a
 *   token of its own. A publish that started before it (it read the note
 *   while it was still in place) takes its own copy back down, and another
 *   notebook can't publish under the id or mark it while the copy is down.
 * - `<id>.stopped/<owner>/<repo>`: that notebook stopped sharing under the
 *   id, so it never publishes there again. Kept per notebook, so a member who
 *   learns an id can't stop someone else's link.
 */
const downKey = (id: string) => `${id}.down`;
const DOWN_FILE = "down.json";
const stoppedKey = (id: string, notebook: string) => `${id}.stopped/${notebook}`;
const STOPPED_FILE = "stopped.json";

interface DownMark {
  notebook: string;
  token: string;
}

async function readJson(store: ShareStore, key: string, path: string): Promise<Record<string, unknown> | null> {
  const file = await store.get(key, path);
  if (!file) return null;
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(file.bytes));
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function downMark(store: ShareStore, id: string): Promise<DownMark | null> {
  const mark = await readJson(store, downKey(id), DOWN_FILE);
  return mark && typeof mark.notebook === "string" && typeof mark.token === "string" ? { notebook: mark.notebook, token: mark.token } : null;
}

async function isStopped(store: ShareStore, id: string, notebook: string): Promise<boolean> {
  return (await store.get(stoppedKey(id, notebook), STOPPED_FILE)) !== null;
}

const jsonFile = (path: string, value: unknown): ShareFile => ({
  path,
  contentType: "application/json",
  bytes: new TextEncoder().encode(JSON.stringify(value)),
});

/** The notebook that owns `id`: the one its copy came from, or the one that last took it down. `null` when neither is known. */
async function ownerOf(store: ShareStore, id: string, down: DownMark | null): Promise<string | null> {
  return (await publishedNote(store, id))?.notebook ?? down?.notebook ?? null;
}

async function publishedNote(store: ShareStore, id: string): Promise<PublishedNote | null> {
  const file = await store.get(id, SHARE_NOTE_FILE);
  if (!file) return null;
  try {
    return JSON.parse(new TextDecoder().decode(file.bytes)) as PublishedNote;
  } catch {
    return null;
  }
}

/**
 * Publishes the note at `path` as it stands at the notebook's head on GitHub,
 * under its share id `id` (the device names it, and the note's frontmatter
 * must carry it): the title and rendered body in `note.json`, and a copy of
 * each attachment the body shows. A copy already under that id is replaced,
 * unless the id belongs to another notebook. A note in the Trash is never
 * published.
 *
 * A publish never outlives a take-down that came after it read the note: an
 * id the member stopped sharing under is never published again, and when the
 * copy was taken down (the note moved to the Trash or deleted) while this
 * publish was on its way, it takes its own copy back down.
 */
export async function publishShare({
  gitHub,
  notebook,
  path,
  id,
  store,
}: {
  gitHub: MemberGitHub;
  notebook: NotebookRef;
  path: string;
  id: string;
  store: ShareStore;
}): Promise<PublishOutcome> {
  if (isTrashPath(path)) return { status: "not-shared" };
  const self = notebookKey(notebook);
  // Read before the note: a take-down after this point may have come after the note was read, and is honoured below.
  const before = await downMark(store, id);
  const { commit } = await gitHub.getHead(notebook, null);
  const files = await gitHub.listFiles(notebook, commit);
  const note = files.find((file) => file.path === path);
  if (!note) return { status: "no-such-note" };
  const text = (await gitHub.readTextBlobs(notebook, [note.sha]))[note.sha] ?? "";
  const fields = readNote(text);
  if (fields.share !== id) return { status: "not-shared" };
  if (await isStopped(store, id, self)) return { status: "revoked" };
  const owner = await ownerOf(store, id, before);
  if (owner !== null && owner !== self) return { status: "taken" };

  const inNotebook = new Map(files.map((file) => [file.path, file.sha]));
  const { html, attachments } = renderShareHtml(fields.body, {
    // Served by the share page's own attachments route, never through the notebook routes.
    attachmentSrc: (attachment) => (inNotebook.has(attachment) ? `${sharePath(id)}/${attachment}` : null),
  });
  const published: PublishedNote = {
    title: titleOfPath(path),
    html,
    updated: fields.updated,
    notebook: self,
  };
  const copies: ShareFile[] = [jsonFile(SHARE_NOTE_FILE, published)];
  for (const attachment of attachments) {
    const blob = await gitHub.readBlob(notebook, attachment, inNotebook.get(attachment) ?? null);
    if (blob) copies.push({ path: attachment, contentType: attachmentContentType(attachment), bytes: new Uint8Array(blob.bytes) });
  }
  await store.put(id, copies);
  if (await isStopped(store, id, self)) {
    await store.delete(id);
    return { status: "revoked" };
  }
  const after = await downMark(store, id);
  if (after && after.token !== before?.token) {
    await store.delete(id);
    return { status: "no-such-note" };
  }
  return { status: "published", id };
}

/**
 * Deletes the copy under `id`, if the id is this notebook's (or no
 * notebook's yet). A copy already gone counts as revoked. Every take-down is
 * marked, so a publish already in flight takes its own copy back down, and
 * another notebook can't take the id over while the copy is down. `forGood`
 * (the member stopped sharing, or the note was deleted) also marks the id for
 * this notebook so it never publishes under it again; without it (a shared
 * note moved to the Trash) restoring the note publishes the copy again under
 * the same id.
 *
 * The device takes a trashed note's copy down again once the move has landed
 * (`lib/sync-engine/share.ts`): a publish that read the note before the move
 * but started after the first take-down is caught by the second.
 */
export async function revokeShare({
  notebook,
  id,
  store,
  forGood = false,
}: {
  notebook: NotebookRepository;
  id: string;
  store: ShareStore;
  forGood?: boolean;
}): Promise<RevokeOutcome> {
  const self = notebookKey(notebook);
  const owner = await ownerOf(store, id, await downMark(store, id));
  if (owner !== null && owner !== self) return { status: "taken" };
  // Marked before the copy goes, so a publish that finishes in between sees the mark and takes its copy down.
  if (forGood) await store.put(stoppedKey(id, self), [jsonFile(STOPPED_FILE, { notebook: self })]);
  await store.put(downKey(id), [jsonFile(DOWN_FILE, { notebook: self, token: crypto.randomUUID() } satisfies DownMark)]);
  await store.delete(id);
  return { status: "revoked" };
}

import { ShareStoreConflict, type ShareStore, type StoredFile } from "@/lib/share-store";

/**
 * What lives in the share store, by key (ADR 0006). For each share id:
 *
 * - `<id>/share.json`: the share record, the one file that says whether
 *   anything is public under the id, and which notebook it belongs to. Every
 *   change to it is a conditional write over the version last read.
 * - `<id>/<copy>/note.json` and `<id>/<copy>/attachments/…`: one published
 *   copy, under a key of its own (`copy`) that is never reused. Only the copy
 *   the record names is ever served; the others are removed once the record
 *   no longer names them.
 */

/**
 * The notebook a share id belongs to, for good: GitHub's numeric id of its
 * repository, which a rename or transfer doesn't change (`notebookKey`).
 */
export type NotebookKey = string & { readonly brand: "NotebookKey" };

export const notebookKey = (repositoryId: number) => String(repositoryId) as NotebookKey;

export interface ShareRecord {
  /** Only this notebook may publish under the id or take it down. */
  notebookKey: NotebookKey;
  state:
    /** The record names a published copy, which `/s/<id>` serves. */
    | "published"
    /** Taken down: nothing is served; the notebook may publish under the id again (its note was restored). */
    | "taken-down"
    /** Sharing stopped: nothing is served, and nothing is ever published under the id again. */
    | "stopped";
  /** The published copy while `published`: its key, and its files' paths within it. `null` otherwise. */
  copy: { key: string; files: string[] } | null;
}

/**
 * A share record and the version it was read at, for the conditional write
 * that changes it. A record that can't be read is `unreadable`: it still
 * claims the id, which counts as stopped by no notebook (nothing is served
 * under it, nothing is published under it again, and taking it down has
 * nothing to do).
 */
export interface ReadRecord {
  record: ShareRecord | "unreadable";
  version: string;
}

/** The record `read` holds, or `null` when there is none or it can't be read (which `refusal` in `publish.ts` tells apart). */
export const readable = (read: ReadRecord | null): ShareRecord | null => (read && read.record !== "unreadable" ? read.record : null);

const recordKey = (id: string) => `${id}/share.json`;

/** The store key of the file at `path` in the copy `copy` of share `id`. */
export const copyFileKey = (id: string, copy: string, path: string) => `${id}/${copy}/${path}`;

/** Every store key of a copy's files. */
export const copyKeys = (id: string, copy: NonNullable<ShareRecord["copy"]>) => copy.files.map((path) => copyFileKey(id, copy.key, path));

export const jsonFile = (value: unknown): StoredFile => ({
  contentType: "application/json",
  bytes: new TextEncoder().encode(JSON.stringify(value)),
});

/** A stored JSON file as a value, or `null` when it is missing or isn't JSON. */
export function parseJson(file: StoredFile | null): unknown {
  if (!file) return null;
  try {
    return JSON.parse(new TextDecoder().decode(file.bytes)) as unknown;
  } catch {
    return null;
  }
}

const isRecordObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function isShareRecord(value: unknown): value is ShareRecord {
  if (!isRecordObject(value) || typeof value.notebookKey !== "string") return false;
  if (value.state !== "published" && value.state !== "taken-down" && value.state !== "stopped") return false;
  // A copy while published, and only then.
  if (value.state !== "published") return value.copy === null;
  return isRecordObject(value.copy) && typeof value.copy.key === "string" && isStringArray(value.copy.files);
}

/** The share record of `id`, or `null` when nothing was ever published or taken down under it. */
export async function readRecord(store: ShareStore, id: string): Promise<ReadRecord | null> {
  const file = await store.read(recordKey(id));
  if (!file) return null;
  const record = parseJson(file);
  return { record: isShareRecord(record) ? record : "unreadable", version: file.version };
}

/**
 * Replaces the share record of `id`, if it is still the version `read` (or
 * still missing, for `null`). `false` when someone changed it meanwhile.
 *
 * Every write's bytes are new (a fresh `nonce`), though a record often comes
 * back to the same fields (taken down, published, taken down again): the
 * store promises a new version only for bytes the key never held, and a
 * repeated version would let a write over a stale read through.
 */
export async function replaceRecord(store: ShareStore, id: string, read: ReadRecord | null, record: ShareRecord): Promise<boolean> {
  try {
    await store.write(recordKey(id), jsonFile({ ...record, nonce: crypto.randomUUID() }), { ifVersion: read?.version ?? null });
    return true;
  } catch (error) {
    if (error instanceof ShareStoreConflict) return false;
    throw error;
  }
}

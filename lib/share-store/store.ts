/** What the store holds under one key: bytes and how to serve them. */
export interface StoredFile {
  contentType: string;
  bytes: Uint8Array;
}

/** A stored file with the version it was read at, for a conditional `write` after it. */
export interface VersionedFile extends StoredFile {
  version: string;
}

/**
 * When a `write` happens:
 *
 * - left out: always, replacing whatever is there;
 * - `null`: only if nothing is stored under the key yet;
 * - a version from `read` or `write`: only if the key still holds that version.
 */
export interface WriteCondition {
  ifVersion?: string | null;
}

/** A conditional `write` whose condition no longer held: someone else wrote, or deleted, the key since it was read. */
export class ShareStoreConflict extends Error {
  constructor(key: string) {
    super(`The share store changed under ${key}`);
    this.name = "ShareStoreConflict";
  }
}

/**
 * A small store of files by key, for share links. Keys are opaque here:
 * `lib/share` decides what lives under which key. What every implementation
 * guarantees, and what `lib/share` relies on and nothing more:
 *
 * - A `read` after a `write` or `delete` of the same key has returned sees it
 *   (read-after-write on one key, from any server instance).
 * - A conditional `write` is atomic on its key: of two writes made with the
 *   same version, at most one succeeds; the other throws `ShareStoreConflict`.
 * - A write of bytes the key never held before gives it a version it never
 *   had, so a write over a stale version can't succeed. Writes of bytes it
 *   held before may give an old version again (Vercel Blob's ETags may be
 *   hashes of the content): a caller that writes conditionally makes each
 *   write's bytes new (`lib/share` puts a nonce in every share record).
 *
 * There is no listing: nothing may depend on finding keys it didn't name.
 */
export interface ShareStore {
  /** The file under `key` and its version, or `null` when there is none. */
  read: (key: string) => Promise<VersionedFile | null>;
  /** Stores `file` under `key`, if `condition` holds (`ShareStoreConflict` otherwise); returns the new version. */
  write: (key: string, file: StoredFile, condition?: WriteCondition) => Promise<string>;
  /** Removes the files under `keys`. A key with nothing under it is fine. */
  delete: (keys: readonly string[]) => Promise<void>;
}

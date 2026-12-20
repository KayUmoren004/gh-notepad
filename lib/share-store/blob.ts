import "server-only";
import { BlobNotFoundError, BlobPreconditionFailedError, del, get, put } from "@vercel/blob";
import { ShareStoreConflict, type ShareStore, type WriteCondition } from "./store";

/**
 * A share store on Vercel Blob (`@vercel/blob` 2.9). Every key is a private
 * blob at `shares/<key>`, so nothing is reachable at a Blob URL: the app reads
 * it with its token. What `ShareStore` promises comes from the SDK as follows
 * (its type declarations; nothing here relies on behaviour they don't state):
 *
 * - Read-after-write on one key: `get` with `useCache: false` "fetches
 *   directly from origin storage, guaranteeing the latest content".
 * - Conditional writes: `put` with `ifMatch` (the ETag a read or write
 *   returned) writes only if the blob still has it, and fails with
 *   `BlobPreconditionFailedError` otherwise; `allowOverwrite: false` fails if
 *   the blob exists. The SDK doesn't name the error for that one, so any
 *   failure of a create is checked by reading the key again.
 * - `list` is never used: the SDK says nothing about how soon it shows a write
 *   or a delete, and nothing here needs it.
 */
export function createBlobShareStore({ token }: { token: string }): ShareStore {
  const pathname = (key: string) => `shares/${key}`;

  const store: ShareStore = {
    read: async (key) => {
      let result;
      try {
        result = await get(pathname(key), { access: "private", token, useCache: false });
      } catch (error) {
        if (error instanceof BlobNotFoundError) return null;
        throw error;
      }
      if (!result || result.statusCode !== 200) return null;
      return {
        contentType: result.blob.contentType,
        bytes: new Uint8Array(await new Response(result.stream).arrayBuffer()),
        version: result.blob.etag,
      };
    },

    write: async (key, file, condition: WriteCondition = {}) => {
      const { ifVersion } = condition;
      try {
        const stored = await put(pathname(key), Buffer.from(file.bytes), {
          access: "private",
          token,
          contentType: file.contentType,
          addRandomSuffix: false,
          ...(ifVersion === undefined ? { allowOverwrite: true } : ifVersion === null ? { allowOverwrite: false } : { ifMatch: ifVersion }),
        });
        return stored.etag;
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) throw new ShareStoreConflict(key);
        if (ifVersion === null && (await store.read(key)) !== null) throw new ShareStoreConflict(key);
        throw error;
      }
    },

    delete: async (keys) => {
      if (keys.length > 0) await del(keys.map(pathname), { token });
    },
  };
  return store;
}

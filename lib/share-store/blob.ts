import "server-only";
import { BlobNotFoundError, BlobPreconditionFailedError, del, get, put } from "@vercel/blob";
import { ShareStoreConflict, type ShareStore, type WriteCondition } from "./store";

/**
 * A share store on Vercel Blob (`@vercel/blob` 2.9). Every key is a private
 * blob at `shares/<key>`, so nothing is reachable at a Blob URL: the app reads
 * it with its token. What `ShareStore` promises comes from the SDK as follows:
 *
 * - Read-after-write on one key: `get` with `useCache: false` "fetches
 *   directly from origin storage, guaranteeing the latest content" (its type
 *   declarations).
 * - Conditional writes: `put` with `ifMatch` writes only if the blob still
 *   has that ETag, and fails with `BlobPreconditionFailedError` otherwise;
 *   `allowOverwrite: false` fails if the blob exists. The SDK doesn't name the
 *   error for that one, so any failure of a create is checked by reading the
 *   key again.
 * - Versions are ETags. `put` takes its ETag from the API's answer, `get`
 *   from the blob host's `ETag` header, and nothing documents that the two
 *   have the same form, so both are brought to one (`"<tag>"`, quoted as RFC
 *   7232 and the SDK's changelog have it), and a missing one is an error, not
 *   a version (`ifMatch: ""` would be no condition at all).
 * - `list` is never used: the SDK says nothing about how soon it shows a write
 *   or a delete, and nothing here needs it.
 *
 * What the SDK doesn't state (atomic `ifMatch`, the two ETag sources agreeing
 * once normalised, deleting a missing key, private access) is checked against
 * the real store by `npm run check:share-store` before a release (ADR 0006).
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
        version: versionOf(result.blob.etag, key),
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
        return versionOf(stored.etag, key);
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

/** An ETag in one form, quoted and strong: `W/"tag"`, `"tag"` and `tag` are all `"tag"`. */
function versionOf(etag: string | undefined, key: string): string {
  const tag = (etag ?? "").trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
  if (!tag) throw new Error(`Vercel Blob gave no ETag for ${key}`);
  return `"${tag}"`;
}

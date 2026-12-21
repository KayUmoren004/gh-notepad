import "server-only";
import { BlobNotFoundError, BlobPreconditionFailedError, del, get, put } from "@vercel/blob";
import { ShareStoreConflict, type ShareStore, type WriteCondition } from "./store";

/**
 * A share store on Vercel Blob (`@vercel/blob` 3.x). Every key is a private
 * blob at `shares/<key>`, so nothing is reachable at a Blob URL: the app reads
 * it with its token. What `ShareStore` promises comes from the SDK as follows:
 *
 * - Read-after-write on one key: `get` with `useCache: false` "fetches
 *   directly from origin storage, guaranteeing the latest content" (its type
 *   declarations).
 * - Conditional writes: `put` with `ifMatch` writes only if the blob still
 *   has that ETag, and fails with `BlobPreconditionFailedError` otherwise;
 *   `allowOverwrite: false` fails if the blob exists. The SDK doesn't name the
 *   error for that one, and the service answers a write over a key deleted
 *   since its read with a plain "key does not exist" error, so any other
 *   failure of a conditional write is checked by reading the key again.
 * - Versions are ETags. `put` takes its ETag from the API's answer, `get`
 *   from the blob host's `ETag` header, and nothing documents that the two
 *   have the same form, so both are brought to one (`"<tag>"`, quoted as RFC
 *   7232 and the SDK's changelog have it), and a missing one is an error, not
 *   a version (`ifMatch: ""` would be no condition at all).
 * - `list` is never used: the SDK says nothing about how soon it shows a write
 *   or a delete, and nothing here needs it.
 * - Every call has a time limit (`timeoutMs`), a read's body included: the
 *   SDK retries some failures up to ten times with backoff, which could hold a
 *   route for minutes.
 *
 * What the SDK doesn't state is checked against the real store by
 * `npm run check:share-store`, required before turning sharing on, and again
 * after any `@vercel/blob` upgrade; ADR 0006 lists what it checks.
 */
export function createBlobShareStore({ token, timeoutMs = 15_000 }: { token: string; timeoutMs?: number }): ShareStore {
  /**
   * Runs one SDK call with the time limit. Aborted with a plain `abort()`: the
   * SDK gives up at once on an `AbortError`, but goes on retrying after the
   * `TimeoutError` that `AbortSignal.timeout` would give. The SDK calls
   * `scripts/check-share-store.ts` makes directly follow the same rule.
   */
  async function limited<T>(call: (options: { token: string; abortSignal: AbortSignal }) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await call({ token, abortSignal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  const store: ShareStore = {
    read: async (key) => {
      try {
        // The body is read within the time limit too: aborting the call errors its stream.
        return await limited(async (options) => {
          const result = await get(blobPathname(key), { ...options, access: "private", useCache: false });
          if (!result || result.statusCode !== 200) return null;
          return {
            contentType: result.blob.contentType,
            bytes: new Uint8Array(await new Response(result.stream).arrayBuffer()),
            version: versionOf(result.blob.etag, key),
          };
        });
      } catch (error) {
        if (error instanceof BlobNotFoundError) return null;
        throw error;
      }
    },

    write: async (key, file, condition: WriteCondition = {}) => {
      const { ifVersion } = condition;
      try {
        const stored = await limited((options) =>
          put(blobPathname(key), Buffer.from(file.bytes), {
            ...options,
            access: "private",
            contentType: file.contentType,
            addRandomSuffix: false,
            ...(ifVersion === undefined ? { allowOverwrite: true } : ifVersion === null ? { allowOverwrite: false } : { ifMatch: ifVersion }),
          }),
        );
        return versionOf(stored.etag, key);
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) throw new ShareStoreConflict(key);
        if (ifVersion !== undefined && (await changedFrom(key, ifVersion))) throw new ShareStoreConflict(key);
        throw error;
      }
    },

    delete: async (keys) => {
      if (keys.length > 0) await limited((options) => del(keys.map(blobPathname), options));
    },
  };

  /**
   * Whether `key` no longer holds what a conditional write was conditioned on
   * (`null`: nothing), read again after the write failed with something other
   * than `BlobPreconditionFailedError`. The service answers a write over a key
   * deleted since its read with a plain error, and names no error for a create
   * over an existing blob. A read that fails too leaves the write's own error.
   */
  async function changedFrom(key: string, ifVersion: string | null): Promise<boolean> {
    const now = await store.read(key).catch(() => undefined);
    if (now === undefined) return false;
    return ifVersion === null ? now !== null : now?.version !== ifVersion;
  }
  return store;
}

/** Where the store keeps `key` in Vercel Blob; `npm run check:share-store` reaches its blobs there through the SDK. */
export const blobPathname = (key: string) => `shares/${key}`;

/** An ETag in one form, quoted and strong: `W/"tag"`, `"tag"` and `tag` are all `"tag"`. */
function versionOf(etag: string | undefined, key: string): string {
  const tag = (etag ?? "").trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
  if (!tag) throw new Error(`Vercel Blob gave no ETag for ${key}`);
  return `"${tag}"`;
}

import "server-only";
import { createBlobShareStore } from "./blob";
import { createMemoryShareStore } from "./memory";
import type { ShareStore } from "./store";

/**
 * The share store (ticket #14, ADR 0004, ADR 0006): where share links' published
 * copies and share records live. A small store of files by opaque key, with
 * read-after-write on a key and conditional writes, and no listing
 * (`store.ts` states the contract); `lib/share` owns what lives under which
 * key. Two implementations: Vercel Blob (private blobs, chosen when
 * `BLOB_READ_WRITE_TOKEN` is set) and memory (tests, and development or
 * end-to-end runs without Vercel). Nothing else in the app knows which is in
 * use. A production deployment without a token has neither: sharing is
 * unavailable there (`sharingAvailable`), and the app says so. `blobPathname`
 * (where a key lives in Vercel Blob) is exported only for
 * `scripts/check-share-store.ts`, which reaches the blobs through the SDK.
 */
export { blobPathname, createBlobShareStore } from "./blob";
export { createMemoryShareStore } from "./memory";
export { ShareStoreConflict, type ShareStore, type StoredFile, type VersionedFile, type WriteCondition } from "./store";

const MEMORY_STORE = Symbol.for("gh-notepad.share-store");

type Env = Record<string, string | undefined>;

/**
 * Whether a memory store may stand in for Vercel Blob: under `next dev` and in
 * tests, and in a production build only with `ENABLE_DEV_ROUTES=1` (the
 * end-to-end run). A real deployment never gets one: its copies would live in
 * one instance's memory and vanish on the next cold start.
 *
 * Deliberately looser than `devToolsEnabled` (`lib/dev-fixtures/gate.ts`),
 * which wants `NODE_ENV=development`: here any `NODE_ENV` but `production`
 * counts, so Vitest (`test`) and an environment without `NODE_ENV` get a
 * memory store while the dev tools stay off there.
 */
function memoryAllowed(env: Env): boolean {
  return env.NODE_ENV !== "production" || env.ENABLE_DEV_ROUTES === "1";
}

/** Whether this deployment can publish share links: it has a Blob token, or isn't a real deployment. */
export function sharingAvailable(env: Env = process.env): boolean {
  return Boolean(env.BLOB_READ_WRITE_TOKEN) || memoryAllowed(env);
}

/**
 * The store the environment calls for, or `null` when sharing is unavailable
 * (a production deployment without `BLOB_READ_WRITE_TOKEN`). Without a token
 * elsewhere it is one memory store per process, kept on the global so every
 * route and page of a dev or test server sees the same copies.
 */
export function shareStoreFromEnv(env: Env = process.env): ShareStore | null {
  const token = env.BLOB_READ_WRITE_TOKEN;
  if (token) return createBlobShareStore({ token });
  if (!memoryAllowed(env)) return null;
  const global = globalThis as { [MEMORY_STORE]?: ShareStore };
  global[MEMORY_STORE] ??= createMemoryShareStore();
  return global[MEMORY_STORE];
}

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createBlobShareStore,
  createMemoryShareStore,
  shareStoreFromEnv,
  sharingAvailable,
  ShareStoreConflict,
  type ShareStore,
  type StoredFile,
} from ".";

/**
 * Vercel Blob as `@vercel/blob` 2.9 describes it in its type declarations and
 * changelog: `put` refuses an existing pathname unless `allowOverwrite`, and
 * with `ifMatch` writes only over that ETag, quoted as RFC 7232 has it
 * (`BlobPreconditionFailedError` otherwise); `put` answers the ETag from the
 * API's JSON, `get` from the blob host's `ETag` header (`""` without one), in
 * whatever form that header has (`headerForm`: not documented); `get`
 * answers `null` for nothing there. `list` is refused: the store must never
 * need it.
 */
const blob = vi.hoisted(() => ({
  files: new Map<string, { bytes: Uint8Array<ArrayBuffer>; contentType: string; etag: string }>(),
  etags: 0,
  headerForm: (etag: string) => etag,
}));
vi.mock("@vercel/blob", async (importActual) => {
  const actual = await importActual<typeof import("@vercel/blob")>();
  return {
    ...actual,
    list: async () => {
      throw new Error("The share store must not list");
    },
    put: async (pathname: string, body: Buffer, options: { contentType: string; allowOverwrite?: boolean; ifMatch?: string }) => {
      const current = blob.files.get(pathname);
      if (options.ifMatch !== undefined && current?.etag !== options.ifMatch) throw new actual.BlobPreconditionFailedError();
      // Not one of the SDK's named errors: the store must tell this case apart without one.
      if (options.ifMatch === undefined && !options.allowOverwrite && current) throw new actual.BlobError("This blob already exists");
      const etag = `"${++blob.etags}"`;
      blob.files.set(pathname, { bytes: new Uint8Array(body), contentType: options.contentType, etag });
      return { pathname, url: `https://store.example/${pathname}`, downloadUrl: "", contentType: options.contentType, contentDisposition: "", etag };
    },
    get: async (pathname: string, options: { useCache?: boolean }) => {
      if (options.useCache !== false) throw new Error("Reads must bypass the CDN cache");
      const file = blob.files.get(pathname);
      if (!file) return null;
      return {
        statusCode: 200,
        stream: new Blob([file.bytes]).stream(),
        headers: new Headers(),
        blob: { contentType: file.contentType, etag: blob.headerForm(file.etag), size: file.bytes.length },
      };
    },
    del: async (pathnames: string[]) => {
      for (const pathname of pathnames) blob.files.delete(pathname);
    },
  };
});

const text = (body: string): StoredFile => ({ contentType: "application/json", bytes: new TextEncoder().encode(body) });
const textOf = (file: StoredFile | null) => (file ? new TextDecoder().decode(file.bytes) : null);

describe.each([
  { name: "memory", create: () => createMemoryShareStore() },
  { name: "Vercel Blob", create: () => createBlobShareStore({ token: "vercel_blob_rw_test" }) },
])("the $name share store", ({ create }) => {
  let store: ShareStore;
  beforeEach(() => {
    blob.files.clear();
    blob.headerForm = (etag) => etag;
    store = create();
  });

  it("reads what was written, by key, with its content type, and nothing for a key never written", async () => {
    await store.write("one/note.json", text("{}"));
    await store.write("one/a.png", { contentType: "image/png", bytes: new Uint8Array([1, 2]) });

    expect(await store.read("one/note.json")).toMatchObject({ contentType: "application/json" });
    expect(textOf(await store.read("one/note.json"))).toBe("{}");
    expect([...((await store.read("one/a.png"))?.bytes ?? [])]).toEqual([1, 2]);
    expect(await store.read("one/b.png")).toBeNull();
  });

  it("keeps its own copy of the bytes", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    await store.write("a.bin", { contentType: "application/octet-stream", bytes });
    bytes[0] = 9;
    expect([...((await store.read("a.bin"))?.bytes ?? [])]).toEqual([1, 2, 3]);
  });

  it("writes unconditionally over whatever is there, and gives each write a new version", async () => {
    const first = await store.write("key", text("v1"));
    const second = await store.write("key", text("v2"));
    expect(second).not.toBe(first);
    expect(await store.read("key")).toMatchObject({ version: second });
    expect(textOf(await store.read("key"))).toBe("v2");
  });

  it("creates only where nothing is stored yet", async () => {
    await store.write("key", text("first"), { ifVersion: null });
    await expect(store.write("key", text("second"), { ifVersion: null })).rejects.toBeInstanceOf(ShareStoreConflict);
    expect(textOf(await store.read("key"))).toBe("first");
  });

  it("writes over a version only while the key still holds it: of two writers who read the same version, one wins", async () => {
    const read = await store.write("key", text("read"));
    const winner = await store.write("key", text("winner"), { ifVersion: read });
    await expect(store.write("key", text("loser"), { ifVersion: read })).rejects.toBeInstanceOf(ShareStoreConflict);
    expect(await store.read("key")).toMatchObject({ version: winner });
    expect(textOf(await store.read("key"))).toBe("winner");

    await store.delete(["key"]);
    await expect(store.write("key", text("late"), { ifVersion: winner })).rejects.toBeInstanceOf(ShareStoreConflict);
    expect(await store.read("key")).toBeNull();
  });

  it("deletes the keys named, and deleting nothing or a key never written is fine", async () => {
    await store.write("one", text("1"));
    await store.write("two", text("2"));
    await store.delete(["one", "never"]);
    expect(await store.read("one")).toBeNull();
    expect(textOf(await store.read("two"))).toBe("2");
    await expect(store.delete([])).resolves.toBeUndefined();
  });
});

describe("the Vercel Blob share store, whatever form a read's ETag header takes", () => {
  beforeEach(() => blob.files.clear());

  it.each([
    { form: "quoted, as put answers", headerForm: (etag: string) => etag },
    { form: "weak", headerForm: (etag: string) => `W/${etag}` },
    { form: "bare", headerForm: (etag: string) => etag.replaceAll('"', "") },
  ])("writes over a version a read gave ($form), and refuses a stale one", async ({ headerForm }) => {
    blob.headerForm = headerForm;
    const store = createBlobShareStore({ token: "vercel_blob_rw_test" });
    await store.write("key", text("first"), { ifVersion: null });
    const read = await store.read("key");
    const written = await store.write("key", text("second"), { ifVersion: read?.version });
    expect(await store.read("key")).toMatchObject({ version: written });
    await expect(store.write("key", text("stale"), { ifVersion: read?.version })).rejects.toBeInstanceOf(ShareStoreConflict);
    expect(textOf(await store.read("key"))).toBe("second");
  });

  it("fails a read without an ETag rather than taking it for a version", async () => {
    blob.headerForm = () => "";
    const store = createBlobShareStore({ token: "vercel_blob_rw_test" });
    await store.write("key", text("first"));
    await expect(store.read("key")).rejects.toThrow(/ETag/);
  });
});

describe("choosing a store from the environment", () => {
  it("is one memory store for the whole process without a Blob token, so a dev server's routes share it", async () => {
    const first = shareStoreFromEnv({});
    const second = shareStoreFromEnv({ BLOB_READ_WRITE_TOKEN: "" });
    await first?.write("one", text("{}"));
    expect(textOf((await second?.read("one")) ?? null)).toBe("{}");
    await first?.delete(["one"]);
  });

  it("is no store at all in a production deployment without a Blob token: sharing is unavailable there, not lost on the next cold start", () => {
    expect(shareStoreFromEnv({ NODE_ENV: "production" })).toBeNull();
    expect(shareStoreFromEnv({ NODE_ENV: "production", BLOB_READ_WRITE_TOKEN: "" })).toBeNull();
    expect(sharingAvailable({ NODE_ENV: "production" })).toBe(false);
  });

  it("is Vercel Blob in production with a token, and memory in a production build made for end-to-end runs", () => {
    expect(shareStoreFromEnv({ NODE_ENV: "production", BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_test" })).not.toBeNull();
    expect(sharingAvailable({ NODE_ENV: "production", BLOB_READ_WRITE_TOKEN: "vercel_blob_rw_test" })).toBe(true);
    expect(shareStoreFromEnv({ NODE_ENV: "production", ENABLE_DEV_ROUTES: "1" })).toBe(shareStoreFromEnv({}));
    expect(sharingAvailable({ NODE_ENV: "development" })).toBe(true);
  });
});

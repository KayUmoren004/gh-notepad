import { ShareStoreConflict, type ShareStore, type StoredFile, type VersionedFile } from "./store";

/**
 * A share store in memory: for tests, and for running without Vercel Blob
 * (development, end-to-end runs). Every read sees the latest write, and a
 * conditional write checks and writes in one step, as `ShareStore` promises.
 */
export function createMemoryShareStore(): ShareStore {
  const files = new Map<string, VersionedFile>();
  const copy = <T extends StoredFile>(file: T): T => ({ ...file, bytes: new Uint8Array(file.bytes) });
  return {
    read: async (key) => {
      const file = files.get(key);
      return file ? copy(file) : null;
    },
    write: async (key, file, condition = {}) => {
      const current = files.get(key)?.version ?? null;
      if (condition.ifVersion !== undefined && condition.ifVersion !== current) throw new ShareStoreConflict(key);
      const version = crypto.randomUUID();
      files.set(key, { contentType: file.contentType, bytes: new Uint8Array(file.bytes), version });
      return version;
    },
    delete: async (keys) => {
      for (const key of keys) files.delete(key);
    },
  };
}

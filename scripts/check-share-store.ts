/**
 * Checks the real Vercel Blob store against what the share store relies on
 * and the SDK doesn't state (ADR 0006): run by the owner before a release
 * and after any `@vercel/blob` upgrade, with the deployment's token:
 *
 *   BLOB_READ_WRITE_TOKEN=… npm run check:share-store
 *
 * It writes a few small blobs under `shares/smoke-check/<random>/`, removes
 * them, and prints one line per check. The token is read from the
 * environment and never printed. Exits non-zero if any check fails.
 */
import { BlobError, del, put } from "@vercel/blob";
import { createBlobShareStore, ShareStoreConflict } from "../lib/share-store";

const token = process.env.BLOB_READ_WRITE_TOKEN ?? "";
if (!token) {
  console.error("Set BLOB_READ_WRITE_TOKEN to the deployment's Blob token first.");
  process.exit(1);
}

/** An error's message with the token taken out, should a message ever carry it. */
const safe = (error: unknown) => (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).split(token).join("[token]");

const store = createBlobShareStore({ token });
const prefix = `smoke-check/${crypto.randomUUID()}`;
const written = new Set<string>();
const file = (text: string) => ({ contentType: "application/json", bytes: new TextEncoder().encode(text) });
const textOf = async (key: string) => {
  const read = await store.read(key);
  return read && new TextDecoder().decode(read.bytes);
};
async function write(key: string, text: string, condition?: { ifVersion?: string | null }) {
  written.add(key);
  return store.write(key, file(text), condition);
}
async function conflicts(attempt: Promise<unknown>) {
  try {
    await attempt;
    return false;
  } catch (error) {
    if (error instanceof ShareStoreConflict) return true;
    throw error;
  }
}

let failed = 0;
async function check(name: string, run: () => Promise<string | true>) {
  try {
    const outcome = await run();
    if (outcome === true) console.log(`ok    ${name}`);
    else {
      failed++;
      console.log(`FAIL  ${name}: ${outcome}`);
    }
  } catch (error) {
    failed++;
    console.log(`FAIL  ${name}: ${safe(error)}`);
  }
}

/** Runs every check (no top-level await: tsx runs this as CommonJS). */
async function main() {
  const key = `${prefix}/record.json`;

  await check("a create-only write creates, and a second one is refused", async () => {
    await write(key, "one", { ifVersion: null });
    if (!(await conflicts(write(key, "two", { ifVersion: null })))) return "the second create overwrote the blob";
    return (await textOf(key)) === "one" || "the blob changed";
  });

  await check("a read right after a write sees it (useCache: false), with the version the write answered", async () => {
    const version = await write(key, "three");
    const read = await store.read(key);
    if (!read || new TextDecoder().decode(read.bytes) !== "three") return "the read didn't see the write";
    return read.version === version || `the read's version ${read.version} isn't the write's ${version}`;
  });

  await check("a write over the version a read gave goes through, and one over a stale version is refused", async () => {
    const stale = (await store.read(key))?.version;
    if (!stale) return "nothing to read";
    await write(key, "four", { ifVersion: stale });
    if (!(await conflicts(write(key, "five", { ifVersion: stale })))) return "a write over a stale version went through";
    return (await textOf(key)) === "four" || "the blob changed";
  });

  await check("of several writes over one version at once, exactly one goes through", async () => {
    const version = (await store.read(key))?.version;
    if (!version) return "nothing to read";
    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, (_, index) => write(key, `racer ${index}`, { ifVersion: version })));
    const winners = outcomes.filter((outcome) => outcome.status === "fulfilled").length;
    const others = outcomes.filter((outcome) => outcome.status === "rejected" && !(outcome.reason instanceof ShareStoreConflict));
    if (others.length > 0) return `a write failed otherwise: ${safe((others[0] as PromiseRejectedResult).reason)}`;
    return winners === 1 || `${winners} writes went through`;
  });

  await check("a write over a key deleted since its read is refused", async () => {
    const gone = `${prefix}/gone.json`;
    const version = await write(gone, "here");
    await store.delete([gone]);
    if ((await store.read(gone)) !== null) return "the deleted key still reads";
    return (await conflicts(write(gone, "back", { ifVersion: version }))) || "the write recreated the key";
  });

  await check("deleting a key that was never written is fine", async () => {
    await store.delete([`${prefix}/never.json`]);
    return true;
  });

  await check("a private blob can't be fetched at its URL without the token", async () => {
    const pathname = `shares/${prefix}/private.json`;
    const blob = await put(pathname, "secret", { access: "private", token, addRandomSuffix: false, contentType: "application/json" });
    written.add(`${prefix}/private.json`);
    const response = await fetch(blob.url);
    return !response.ok || `fetching ${pathname} without the token answered ${response.status}`;
  });

  await check("which error the SDK throws for a create over an existing blob (informational)", async () => {
    try {
      await put(`shares/${key}`, "again", { access: "private", token, addRandomSuffix: false, allowOverwrite: false });
      return "the create overwrote the blob";
    } catch (error) {
      if (!(error instanceof BlobError)) return `it failed otherwise: ${safe(error)}`;
      console.log(`      ${error.constructor.name}: ${safe(error)}`);
      return true;
    }
  });

  await check("whether writing the same bytes again gives a new version (informational; share records never repeat bytes)", async () => {
    const same = `${prefix}/same.json`;
    const first = await write(same, "same");
    const second = await write(same, "same");
    console.log(`      ${first === second ? "the same version: ETags follow the content" : "a new version"}`);
    return true;
  });

  try {
    await del([...written].map((written) => `shares/${written}`), { token });
  } catch (error) {
    console.log(`Couldn't remove the test blobs under shares/${prefix}/: ${safe(error)}`);
  }
  console.log(failed === 0 ? "All checks passed." : `${failed} check(s) failed: don't rely on share links with this store.`);
  process.exit(failed === 0 ? 0 : 1);
}

void main();
